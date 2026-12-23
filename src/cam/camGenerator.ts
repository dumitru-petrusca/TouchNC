import {Coordinate} from '../events/eventbus';
import type {StepModel} from '../step/stepModel';
import {buildModel, GCodeModel} from '../toolpath/gcodeModel';
import {simulateGrid} from '../toolpath/heightGrid';
import {materialKc} from '../toolpath/cutLoad';
import type {StockBox, StockMesh} from '../toolpath/stockBox';
import {loadManifold, simulateStock, simulateStockWith} from '../toolpath/stockSim';
import {EvaluatedSetup, evaluateSetup} from './camSetup';
import {MachiningPlan, PlanOperation, SUPPORTED_GENERATE_TYPES} from './machiningPlan';
import {buildDeviations, CamLeftoverReport, OpDeviation, planDeviation, PlanDeviation} from './camDeviation';
import type {StartSolidMesh} from './native/nativeStartSolid';
import {inProcessKey, manifoldOfMesh, setupStart, SetupStart} from './inProcessStock';
import {
  baseRequestKey, buildContourRequests, CamGenerateOpResult, CamGougeReport, generateContourGCode,
  pickOpSimMethod, setupOperations, stockBoxForSetup,
} from './camGenerateCore';

export * from './camGenerateCore';

/**
 * CAM toolpath generation and multi-setup stock simulation ([R115], [R116], [R119], [R159], [R190]):
 * re-exports the single-setup generation core (`camGenerateCore.ts`) and adds in-process-stock-aware
 * simulation and verification request keys on top of `inProcessStock.ts`.
 */

/** Result of generating and simulating material removal for one or more plan operations ([R119]). */
export type OpSimOutcome = {
  ok: true
  opIds: number[]
  opNames: string[]
  label: string
  gcode: string
  gcodeModel: GCodeModel
  stockBox: StockBox
  stockMesh: StockMesh
  evalSetup: EvaluatedSetup
  warnings: string[]
  /** Per-operation generation status (moves, cycle time) ([R123]). */
  opResults?: CamGenerateOpResult[]
  /** Simulation method used. */
  method?: 'layers' | 'grid'
  /** CAD gouge check, when requested ([R124]). */
  gouge?: CamGougeReport
  /** Leftover check on target faces, when the deviation analysis was requested ([R126]). */
  leftover?: CamLeftoverReport
  /** Per-operation deviation verdicts, when the deviation analysis was requested ([R126]). */
  deviations?: OpDeviation[]
  /** Plan-level verdict of the setup after all its operations ([R130]). */
  planDeviation?: PlanDeviation
  /** With the deviation analysis: every op result of the setup (selected and context), so the
   *  verdicts can be rebuilt for a later plan ([R127], [R133]). */
  setupOpResults?: CamGenerateOpResult[]
} | {
  ok: false
  error: string
  opResults?: CamGenerateOpResult[]
};

export interface SimulateOpOptions {
  /** `'starting'`: earlier setups are simulated for the setup's starting stock ([R190]), with a status line. */
  onStage?: (stage: 'starting' | 'generating' | 'simulating', detail?: string) => void
  simulate?: (gcodeModel: GCodeModel, stock: StockBox, method: 'layers' | 'grid') => Promise<StockMesh>
  /** Also run the CAD gouge check ([R124]). */
  gougeCheck?: boolean
  /**
   * Run the deviation analysis (gouge + leftover, [R126]). Earlier supported ops of the same setup
   * that are not selected are sent as context-only ops so leftover is cumulative in plan order.
   */
  deviationCheck?: boolean
  /** Cancels the run: resolves `{ok: false, error: 'Cancelled.'}` and discards late results. */
  signal?: AbortSignal
  /** `false` starts from the plain placed stock box, ignoring in-process stock ([R190]); default on. */
  inProcess?: boolean
}

/**
 * Generates G-code for one or more selected plan operations (in plan order, within one setup) and
 * simulates their combined material removal on the setup's raw stock ([R119]).
 */
export async function simulatePlanOperations(
    plan: MachiningPlan,
    ops: PlanOperation[],
    model: StepModel,
    stepBytes: Uint8Array,
    options: SimulateOpOptions = {},
): Promise<OpSimOutcome> {
  if (ops.length == 0) {
    return {ok: false, error: 'No operations selected.'};
  }
  const supported = ops.filter(o => SUPPORTED_GENERATE_TYPES.has(o.type));
  if (supported.length == 0) {
    return {ok: false, error: `Stock preview is not yet supported for "${ops[0].type}" operations.`};
  }
  const setupNames = [...new Set(supported.map(o => o.setup))];
  if (setupNames.length > 1) {
    return {ok: false, error: 'Select operations from the same setup to preview combined stock removal.'};
  }
  const selectedIds = new Set(supported.map(o => o.id));
  let sent = supported;
  let contextOpIds: Set<number> | undefined;
  if (options.deviationCheck) {
    // every supported op of the setup is sent: earlier ones make leftover cumulative, later ones
    // let leftover be attributed to the op that removes it, and all of them give the plan-level
    // result after all operations ([R126], [R129], [R130]); non-selected ops are context only
    const context = plan.operations.filter(o =>
      !selectedIds.has(o.id) && o.setup == setupNames[0] && SUPPORTED_GENERATE_TYPES.has(o.type));
    if (context.length > 0) {
      contextOpIds = new Set(context.map(o => o.id));
      sent = plan.operations.filter(o => selectedIds.has(o.id) || contextOpIds!.has(o.id));
    }
  } else if (supported.some(o => o.restMachining !== false)) {
    // For rest-aware previews of later ops, include preceding same-setup ops as contextOnly
    // so IPW reflects prior stock removal without adding those earlier ops to the preview G-code.
    const setupOps = plan.operations.filter(o => o.setup == setupNames[0] && SUPPORTED_GENERATE_TYPES.has(o.type));
    let lastSelIdx = -1;
    setupOps.forEach((o, idx) => {
      if (selectedIds.has(o.id)) lastSelIdx = idx;
    });
    const preceding = lastSelIdx > 0 ? setupOps.slice(0, lastSelIdx + 1).filter(o => !selectedIds.has(o.id)) : [];
    if (preceding.length > 0) {
      const candidateSent = setupOps.slice(0, lastSelIdx + 1);
      const candCtx = new Set(preceding.map(o => o.id));
      const testBuilt = buildContourRequests({...plan, operations: candidateSent}, model, new Uint8Array(0), {contextOpIds: candCtx});
      if (testBuilt.ok) {
        contextOpIds = candCtx;
        sent = candidateSent;
      }
    }
  }
  const setup = plan.setups.find(s => s.name == setupNames[0]) ?? plan.setups[0];
  if (!setup) {
    return {ok: false, error: `Setup "${setupNames[0]}" not found.`};
  }

  const cancelled = () => !!options.signal?.aborted;
  // in-process stock: where this setup starts after the earlier setups ([R190], [R198])
  let start: SetupStart | undefined;
  if (options.inProcess !== false) {
    try {
      start = await setupStart(plan, model, stepBytes, setup.name, {
        signal: options.signal,
        onProgress: text => {
          if (text) options.onStage?.('starting', text);
        },
      });
    } catch (e) {
      console.warn('In-process stock unavailable', e);
    }
    if (cancelled()) {
      return {ok: false, error: 'Cancelled.'};
    }
  }

  options.onStage?.('generating');
  const gen = await raceAbort(
      generateContourGCode({...plan, operations: sent}, model, stepBytes, {
        gougeCheck: options.gougeCheck, deviationCheck: options.deviationCheck, contextOpIds,
        planCheck: options.deviationCheck,
        ...(start?.request ? {startSolid: start.request} : {}),
      }),
      options.signal,
  );
  if (!gen || cancelled()) {
    return {ok: false, error: 'Cancelled.'};
  }
  const opResults = gen.operations.filter(o => o.status != 'skipped' && !o.context && (o.id == null || selectedIds.has(o.id)));
  if (!gen.ok) {
    return {ok: false, error: gen.error || 'Failed to generate toolpath.', opResults};
  }

  options.onStage?.('simulating');
  const evalSetup = evaluateSetup(setup, model, plan.stock);
  const startWork = start && !start.plain ? start.work : undefined;
  const stockBox = startWork ? start!.stockBox : stockBoxForSetup(evalSetup);
  const gcodeModel = buildModel(gen.gcode, new Coordinate(0, 0, stockBox.top + 5));
  if (gcodeModel.usesRotaryAxes) {
    return {ok: false, error: 'Rotary axes (A/B/C) are not supported by stock simulation.', opResults};
  }

  const method = pickOpSimMethod(gcodeModel, stockBox);
  const simFn = options.simulate ?? ((m, s, kind) => kind == 'grid'
      ? simulateGrid(m, s, {material: materialKc(plan.material)})  // loads: [R160], [R161]
      : startWork ? simulateLayersFrom(m, s, startWork) : simulateStock(m, s));
  let stockMesh: StockMesh;
  try {
    const mesh = await raceAbort(simFn(gcodeModel, stockBox, method), options.signal);
    if (!mesh || cancelled()) {
      return {ok: false, error: 'Cancelled.'};
    }
    stockMesh = mesh;
  } catch (e) {
    return {ok: false, error: `Stock simulation failed: ${e instanceof Error ? e.message : String(e)}`, opResults};
  }

  const warnings = [...(start?.message ? [start.message] : []), ...stockMesh.warnings];
  if (stockMesh.issues) {
    for (const iss of stockMesh.issues) {
      warnings.push(iss.message);
    }
  }
  const hasCuts = gcodeModel.moves.some(m => Math.min(m.z0, m.z1) < stockBox.top - 1e-6);
  if (!hasCuts) {
    warnings.push('Toolpath makes no cuts below stock top.');
  }

  const opNames = supported.map(o => o.name);
  return {
    ok: true,
    opIds: supported.map(o => o.id),
    opNames,
    label: opNames.length == 1 ? opNames[0] : `${opNames.length} operations`,
    gcode: gen.gcode,
    gcodeModel,
    stockBox,
    stockMesh,
    evalSetup,
    warnings,
    opResults,
    method,
    ...(gen.gouge ? {gouge: gen.gouge} : {}),
    ...(gen.leftover ? {leftover: gen.leftover} : {}),
    ...(options.deviationCheck ? {
      // verdicts of every op of the setup (selected and context) and the plan-level result
      deviations: buildDeviations(sent.filter(o => SUPPORTED_GENERATE_TYPES.has(o.type)),
          gen.operations.filter(o => o.status != 'skipped'), gen.gouge, gen.leftover, plan.operations),
      planDeviation: planDeviation(setupNames[0], gen.gouge, gen.leftover),
      setupOpResults: gen.operations.filter(o => o.status != 'skipped'),
    } : {}),
  };
}

/** Layer simulation from a starting solid in work coordinates ([R198]). */
async function simulateLayersFrom(model: GCodeModel, stock: StockBox, start: StartSolidMesh): Promise<StockMesh> {
  const wasm = await loadManifold();
  const solid = manifoldOfMesh(wasm, start);
  try {
    return simulateStockWith(wasm, model, stock, {start: solid});
  } finally {
    solid.delete();
  }
}

/** Resolves with the promise's value, or undefined as soon as `signal` aborts (the late value is dropped). */
function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, {once: true});
    p.then(v => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    }, e => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) resolve(undefined); else reject(e);
    });
  });
}

/** Convenience wrapper to simulate a single plan operation ([R119]). */
export function simulatePlanOperation(
    plan: MachiningPlan,
    op: PlanOperation,
    model: StepModel,
    stepBytes: Uint8Array,
    options: SimulateOpOptions = {},
): Promise<OpSimOutcome> {
  return simulatePlanOperations(plan, [op], model, stepBytes, options);
}

/**
 * Identity of the generation requests for `ops` (setup, tools and operation payloads, no STEP bytes or
 * check flags): equal keys mean equal toolpaths, so results stay valid across unrelated plan edits
 * ([R119], [R133]). Undefined when the ops cannot be generated.
 */
export function requestKey(plan: MachiningPlan, model: StepModel, ops: PlanOperation[]): string | undefined {
  const base = baseRequestKey(plan, model, ops);
  if (base == undefined) return undefined;
  // in-process stock: the earlier setups each setup starts from ([R190])
  const starts = [...new Set(ops.map(o => o.setup))].map(s => inProcessKey(plan, model, s));
  return starts.some(k => k != '') ? `${base}|start:${starts.join(',')}` : base;
}

/** Key of a setup's verification results: every supported operation of it ([R127], [R133]). */
export function setupVerifyKey(plan: MachiningPlan, model: StepModel, setupName: string): string | undefined {
  return requestKey(plan, model, setupOperations(plan, setupName));
}

/** Raw verification results of one setup (rebuilt into verdicts for the current plan). */
export interface SetupCheckResults {
  opResults: CamGenerateOpResult[]
  gouge?: CamGougeReport
  leftover?: CamLeftoverReport
}
