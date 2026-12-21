import type {StepViewName} from '../step/stepViewer3d';
import {GCodeModel, Move, MoveKind} from '../toolpath/gcodeModel';
import {validateProgram} from '../toolpath/validate';
import type {CamGenerateOpResult, CamGougeReport, OpSimOutcome} from './camGenerator';
import {deviationForAgent, OpDeviation, planDeviationForAgent} from './camDeviation';
import type {CamAgentContext, CamToolOutput} from './camTools';
import {PlanOperation, SUPPORTED_GENERATE_TYPES} from './machiningPlan';

/**
 * The CAM agent's asynchronous `simulate_operations` verification tool ([R123], [R124]): generates
 * G-code for supported operations (native TS/WASM engine), validates it, simulates the
 * stock, reports the optional CAD gouge check and returns a compact JSON summary plus a PNG of the
 * simulated stock. Read-only: never touches the machine, the plan, the tool table or the live view.
 */

/** Agent tools that run asynchronously (awaited by runCamAgentTurn, cancellable via its AbortSignal). */
export const CAM_ASYNC_TOOLS = new Set(['simulate_operations']);

export const SIM_MAX_SETUPS = 3;
const SIM_VIEWS = new Set<StepViewName>(['iso', 'top', 'front', 'left', 'right']);
const MAX_ISSUES = 8;
const MAX_WARNINGS = 6;
const MAX_Z_LEVELS = 16;

export const NO_SIMULATOR_ERROR = 'Simulating operations needs a loaded STEP file.';

const r2 = (n: number) => Math.round(n * 100) / 100 || 0;  // no -0
const r1 = (n: number) => Math.round(n * 10) / 10 || 0;

function abortError(): DOMException {
  return new DOMException('Cancelled', 'AbortError');
}

/** Executes `simulate_operations` ([R123]). Throws an AbortError when `signal` aborts. */
export async function executeSimulateOperations(
    args: Record<string, unknown>,
    ctx: CamAgentContext,
    signal?: AbortSignal,
): Promise<CamToolOutput> {
  const err = (message: string): CamToolOutput => ({data: {error: message}, isError: true});
  if (!ctx.model) return err('No STEP model is loaded.');

  let ids: number[] | undefined;
  if (args.operationIds !== undefined && args.operationIds !== null) {
    if (!Array.isArray(args.operationIds) || args.operationIds.some(v => !Number.isInteger(typeof v == 'number' ? v : Number(v)))) {
      return err('operationIds must be an array of integer operation ids.');
    }
    ids = args.operationIds.map(v => Number(v));
    if (ids.length == 0) ids = undefined;
  }
  let view: StepViewName = 'iso';
  if (args.view !== undefined) {
    if (typeof args.view != 'string' || !SIM_VIEWS.has(args.view as StepViewName)) {
      return err(`Invalid view "${String(args.view)}". Use iso, top, front, left or right.`);
    }
    view = args.view as StepViewName;
  }
  const flag = (name: string, def: boolean): boolean | string => {
    const v = args[name];
    if (v === undefined) return def;
    return typeof v == 'boolean' ? v : `${name} must be true or false.`;
  };
  const showToolpath = flag('showToolpath', false);
  const includeImage = flag('includeImage', true);
  const gougeCheck = flag('gougeCheck', true);
  for (const f of [showToolpath, includeImage, gougeCheck]) {
    if (typeof f == 'string') return err(f);
  }

  if (!ctx.simulateOperations) return err(NO_SIMULATOR_ERROR);

  const plan = ctx.plan;
  let ops: PlanOperation[];
  if (ids) {
    const known = new Set(plan.operations.map(o => o.id));
    const unknown = ids.filter(id => !known.has(id));
    if (unknown.length > 0) {
      return err(`Operation id(s) not in the plan: ${unknown.join(', ')}.`);
    }
    ops = plan.operations.filter(o => ids!.includes(o.id));
  } else {
    if (plan.operations.length == 0) return err('The plan has no operations to simulate.');
    const active = ctx.activeSetupName ?? plan.setups[0]?.name;
    ops = plan.operations.filter(o => o.setup == active && SUPPORTED_GENERATE_TYPES.has(o.type));
    if (ops.length == 0) {
      return err(`Setup "${active}" has no face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill or bore operations to simulate; pass operationIds for another setup.`);
    }
  }

  const skipped = ops.filter(o => !SUPPORTED_GENERATE_TYPES.has(o.type)).map(o => ({
    id: o.id, name: o.name, type: o.type, status: 'skipped',
    message: `"${o.type}" operations are stubs without toolpaths and cannot be simulated.`,
  }));
  const supported = ops.filter(o => SUPPORTED_GENERATE_TYPES.has(o.type));
  if (supported.length == 0) {
    return {data: {error: 'None of these operations can be simulated (only face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill and bore generate G-code).', skipped}, isError: true};
  }

  const groups: Array<{ setup: string, ops: PlanOperation[] }> = [];
  for (const op of supported) {
    const g = groups.find(x => x.setup == op.setup);
    if (g) g.ops.push(op); else groups.push({setup: op.setup, ops: [op]});
  }
  if (groups.length > SIM_MAX_SETUPS) {
    return err(`Operations span ${groups.length} setups; simulate at most ${SIM_MAX_SETUPS} setups per call.`);
  }

  const results: Record<string, unknown>[] = [];
  const images: string[] = [];
  let anyOk = false;
  for (const g of groups) {
    if (signal?.aborted) throw abortError();
    const outcome = await ctx.simulateOperations(g.ops, {gougeCheck: gougeCheck as boolean, deviationCheck: gougeCheck as boolean, signal});
    if (signal?.aborted) throw abortError();
    results.push(summarizeSimulation(outcome, g.ops, g.setup, gougeCheck as boolean));
    if (outcome.ok) {
      anyOk = true;
      if (includeImage && ctx.captureSimulation) {
        let png: string | undefined;
        try {
          png = ctx.captureSimulation(outcome, {view, showToolpath: showToolpath as boolean});
        } catch {
          png = undefined;
        }
        if (png) images.push(png);
      }
    }
  }

  const image = !includeImage ? 'not requested'
      : images.length > 0 ? {view, showToolpath, count: images.length}
          : anyOk ? 'unavailable (3D rendering not available)' : 'none (simulation failed)';
  const data: Record<string, unknown> = results.length == 1
      ? {...results[0], image}
      : {setups: results, image};
  if (skipped.length > 0) data.skipped = skipped;
  return {
    data,
    ...(anyOk ? {} : {isError: true}),
    ...(images.length > 0 ? {imagePngBase64: images[0]} : {}),
    ...(images.length > 1 ? {extraImagesPngBase64: images.slice(1)} : {}),
  };
}

interface OpStats {
  cutMoves: number
  zLevelsMm: number[]
  zLevelCount: number
  deepestZMm: number
  cutBoundsMm: { x: [number, number], y: [number, number], z: [number, number] }
}

function moveXYBounds(m: Move): [number, number, number, number] {
  let x0 = Math.min(m.x0, m.x1), x1 = Math.max(m.x0, m.x1);
  let y0 = Math.min(m.y0, m.y1), y1 = Math.max(m.y0, m.y1);
  if (m.arc) {
    const {cx, cy, r, a0, sweep} = m.arc;
    // include the arc's axis-aligned extreme points that lie within the sweep
    for (let k = -8; k <= 8; k++) {
      const a = k * Math.PI / 2;
      const t = sweep >= 0 ? a - a0 : a0 - a;
      const norm = ((t % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      if (norm <= Math.abs(sweep) + 1e-9) {
        const px = cx + r * Math.cos(a), py = cy + r * Math.sin(a);
        x0 = Math.min(x0, px); x1 = Math.max(x1, px);
        y0 = Math.min(y0, py); y1 = Math.max(y1, py);
      }
    }
  }
  return [x0, x1, y0, y1];
}

/** Z levels, bounds and counts of the cutting moves (below stock top) in `moves`. */
export function cutStats(moves: Move[], stockTop: number): OpStats | undefined {
  const cuts = moves.filter(m => m.kind != MoveKind.Rapid && Math.min(m.z0, m.z1) < stockTop - 1e-3);
  if (cuts.length == 0) return undefined;
  const levels = new Set<number>();
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const m of cuts) {
    const flat = Math.abs(m.z1 - m.z0) < 1e-4;
    if ((flat && m.kind != MoveKind.Link && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4))
        || (m.kind == MoveKind.Plunge && m.z1 < stockTop - 1e-3)) {
      levels.add(r2(m.z1));
    }
    const [bx0, bx1, by0, by1] = moveXYBounds(m);
    x0 = Math.min(x0, bx0); x1 = Math.max(x1, bx1);
    y0 = Math.min(y0, by0); y1 = Math.max(y1, by1);
    z0 = Math.min(z0, m.z0, m.z1); z1 = Math.max(z1, Math.min(Math.max(m.z0, m.z1), stockTop));
  }
  const sorted = [...levels].sort((a, b) => b - a);
  return {
    cutMoves: cuts.length,
    zLevelsMm: sorted.length > MAX_Z_LEVELS
        ? [...sorted.slice(0, MAX_Z_LEVELS / 2), ...sorted.slice(-MAX_Z_LEVELS / 2)]
        : sorted,
    zLevelCount: sorted.length,
    deepestZMm: r2(z0),
    cutBoundsMm: {x: [r2(x0), r2(x1)], y: [r2(y0), r2(y1)], z: [r2(z0), r2(z1)]},
  };
}

const labelKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** The `OP` marker of an `(OP <operation name>)` comment. */
const OP_MARKER_RE = /^\(\s*OP(?:\s*:|\s+)/i;

/**
 * Splits the program's moves per operation using the `(<operation name>)` or `(OP <operation name>)`
 * comment at the start of each operation (in plan order). Returns undefined entries when an op isn't
 * found.
 */
export function movesByOperation(gcode: string, model: GCodeModel, opNames: string[]): Array<Move[] | undefined> {
  const lines = gcode.split('\n');
  const starts: Array<number | undefined> = [];
  let from = 0;
  for (const name of opNames) {
    const key = labelKey(name);
    let found: number | undefined;
    for (let i = from; i < lines.length && key; i++) {
      const t = lines[i].trim();
      if (t.startsWith('(') && t.endsWith(')') && (labelKey(t) == key || labelKey(t.replace(OP_MARKER_RE, '(')) == key)) {
        found = i + 1;  // 1-based line of the label
        break;
      }
    }
    starts.push(found);
    if (found != undefined) from = found;
  }
  if (opNames.length == 1 && starts[0] == undefined) {
    return [model.moves];
  }
  return starts.map((start, i) => {
    if (start == undefined) return undefined;
    const next = starts.slice(i + 1).find(s => s != undefined) ?? Infinity;
    return model.moves.filter(m => m.line > start && m.line < next);
  });
}

function dedupe(list: string[], cap: number): string[] {
  return [...new Set(list)].slice(0, cap);
}

/** Compact, model-friendly summary of one setup's simulation ([R123]). */
export function summarizeSimulation(
    outcome: OpSimOutcome,
    ops: PlanOperation[],
    setup: string,
    gougeRequested: boolean,
): Record<string, unknown> {
  const resultFor = (op: PlanOperation): CamGenerateOpResult | undefined =>
    (outcome.opResults ?? []).find(r => r.id == op.id);
  const baseOp = (op: PlanOperation) => {
    const r = resultFor(op);
    return {
      id: op.id,
      name: op.name,
      type: op.type,
      status: r?.status ?? (outcome.ok ? 'ok' : 'error'),
      ...(r?.message ? {message: r.message} : {}),
      ...(r?.moves != undefined ? {moves: r.moves} : {}),
      ...(r?.cycleTime ? {cycleTime: r.cycleTime} : {}),
    };
  };

  if (!outcome.ok) {
    return {
      setup,
      ok: false,
      error: outcome.error,
      operations: ops.map(baseOp),
    };
  }

  const stockTop = outcome.stockBox.top;
  const okOps = ops.filter(op => (resultFor(op)?.status ?? 'ok') == 'ok');
  const perOpMoves = movesByOperation(outcome.gcode, outcome.gcodeModel, okOps.map(o => o.name));
  const operations = ops.map(op => {
    const base = baseOp(op);
    const idx = okOps.indexOf(op);
    const moves = idx >= 0 ? perOpMoves[idx] : undefined;
    const stats = moves ? cutStats(moves, stockTop) : undefined;
    const dev = outcome.deviations?.find(d => d.opId == op.id);
    const deviation = dev ? deviationForAgent(withGougeLines(dev, moves ?? outcome.gcodeModel.moves)) : undefined;
    if (base.status == 'ok' && moves && !stats) {
      return {...base, status: 'empty', message: 'No cutting moves below the stock top.', ...(deviation ? {deviation} : {})};
    }
    return {...base, ...(stats ?? {}), ...(deviation ? {deviation} : {})};
  });
  const verdicts: Record<string, number> = {};
  for (const d of outcome.deviations ?? []) {
    if (ops.some(o => o.id == d.opId)) verdicts[d.verdict] = (verdicts[d.verdict] ?? 0) + 1;
  }

  const issues = validateProgram(outcome.gcode, outcome.gcodeModel, outcome.stockBox);
  const errors = issues.filter(i => i.severity == 'error');
  const mesh = outcome.stockMesh;
  const sb = outcome.stockBox;
  return {
    setup,
    ok: true,
    stock: {
      shape: outcome.evalSetup.stockShape,
      xMm: [r2(sb.x0), r2(sb.x1)],
      yMm: [r2(sb.y0), r2(sb.y1)],
      zMm: [r2(sb.bottom), r2(sb.top)],
      ...(sb.inner != undefined ? {innerDiameterMm: r2(sb.inner)} : {}),
    },
    operations,
    validator: {
      errors: errors.length,
      warnings: issues.length - errors.length,
      issues: issues.slice(0, MAX_ISSUES).map(i => ({
        severity: i.severity,
        message: i.message,
        ...(i.lines.length > 0 ? {lines: i.lines.slice(0, 3)} : {}),
      })),
    },
    simulation: {
      ...(outcome.method ? {method: outcome.method} : {}),
      removedVolumeMm3: r1(mesh.removedVolume),
      remainingVolumeMm3: r1(mesh.volume),
      warnings: dedupe(outcome.warnings, MAX_WARNINGS),
    },
    ...(outcome.deviations ? {verdicts} : {}),
    ...(outcome.planDeviation ? {afterAllOperations: planDeviationForAgent(outcome.planDeviation)} : {}),
    gouge: outcome.gouge ? compactGouge(outcome.gouge) : (gougeRequested
        ? {checked: false, error: 'The generator did not report a gouge check.'}
        : {checked: false, reason: 'not requested'}),
    ...(outcome.leftover && !outcome.leftover.checked ? {leftover: {checked: false, error: outcome.leftover.error}} : {}),
  };
}

function compactGouge(g: CamGougeReport): Record<string, unknown> {
  return {
    checked: g.checked,
    ...(g.error ? {error: g.error} : {}),
    ...(g.ok != undefined ? {ok: g.ok} : {}),
    ...(g.volumeMm3 != undefined ? {volumeMm3: g.volumeMm3} : {}),
    ...(g.maxDepthMm != undefined ? {maxDepthMm: g.maxDepthMm} : {}),
    ...(g.holderCollision ? {holderCollision: true} : {}),
    ...(g.locationCount != undefined ? {locationCount: g.locationCount} : {}),
    ...(g.seconds != undefined ? {seconds: g.seconds} : {}),
  };
}

/** Adds the 1-based G-code line of the move nearest to each gouge location ([R126], [R262]). */
export function withGougeLines(d: OpDeviation, moves: Move[]): OpDeviation {
  if (!d.gouge || d.gouge.locations.length == 0) return d;
  const cuts = moves.filter(m => m.kind != MoveKind.Rapid);
  if (cuts.length == 0 && moves.length == 0) return d;
  const locations = d.gouge.locations.map(l => {
    const candidates = l.holder ? moves : cuts;
    let best = Infinity;
    let line: number | undefined;
    for (const m of candidates) {
      const dist = pointSegmentDistance([l.xMm, l.yMm, l.zMinMm], [m.x0, m.y0, m.z0], [m.x1, m.y1, m.z1]);
      if (dist < best) {
        best = dist;
        line = m.line;
      }
    }
    return line != undefined ? {...l, line} : l;
  });
  return {...d, gouge: {...d.gouge, locations}};
}

function pointSegmentDistance(p: number[], a: number[], b: number[]): number {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
  const t = len2 > 0 ? Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2)) : 0;
  const d = [ap[0] - t * ab[0], ap[1] - t * ab[1], ap[2] - t * ab[2]];
  return Math.hypot(d[0], d[1], d[2]);
}
