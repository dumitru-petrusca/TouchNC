import {Coordinate} from '../events/eventbus';
import type {StepModel} from '../step/stepModel';
import {buildModel, GCodeModel} from '../toolpath/gcodeModel';
import {simulateGrid} from '../toolpath/heightGrid';
import {materialKc} from '../toolpath/cutLoad';
import {jobStats, MAX_GRID_CELL, MAX_GRID_CELLS, MAX_LAYER_LEVELS, MAX_RISING_FRACTION} from '../toolpath/simMethod';
import type {StockBox, StockMesh} from '../toolpath/stockBox';
import {loadManifold, simulateStock, simulateStockWith} from '../toolpath/stockSim';
import {EvaluatedSetup, evaluateSetup, isRoundStock, OrientedBounds, StockShape, Vec3} from './camSetup';
import {ReplaceToolSpec, ToolParams} from '../machine/tools';
import {sameToolGeometry, ToolTableView} from './camEmbed';
import {
  ADAPTIVE_TOOL_TYPES, BORE_TOOL_TYPES, CHAMFER_TOOL_TYPES, CutDirection, DRILL_TOOL_TYPES, ENGRAVE_TOOL_TYPES,
  FACE_TOOL_TYPES, MachiningPlan, PlanOperation, REAM_TOOL_TYPES, SPOT_DRILL_TOOL_TYPES, SUPPORTED_GENERATE_TYPES,
  SURFACE_3D_TOOL_TYPES, THREAD_MILL_TOOL_TYPES,
} from './machiningPlan';
import {buildDeviations, CamLeftoverReport, mergeLeftoverReports, OpDeviation, planDeviation, PlanDeviation} from './camDeviation';
import {canRunRequestNatively, generateHybridRequest, generateNativeRequest, hasNativeOpsToRun, NATIVE_CAM_OPS} from './native/nativeCamEngine';
import type {StartSolidMesh} from './native/nativeStartSolid';
import {inProcessKey, manifoldOfMesh, setupStart, SetupStart} from './inProcessStock';
import {CamHoldingPayload, holdingPayload} from './camHolding';

export {NATIVE_CAM_OPS};

/**
 * Client for Electron's FreeCAD CAM contour toolpath generator ([R115], [R116]).
 * Pure payload builder + IPC invoker; never runs or saves G-code to the machine automatically.
 */

export interface CamGenerateSetupPayload {
  name: string
  wcs: string
  basis: [Vec3, Vec3, Vec3]
  originOriented: Vec3
  /** Shape the placed stock acts as in this setup (round only while upright in it, [R189]). */
  stockShape: StockShape
  stockInnerDiameterMm?: number
  /** Bounding box of the placed shared stock in work coordinates ([R189]). */
  workStockBounds: OrientedBounds
  workModelBounds: OrientedBounds
  /**
   * The plan's shared stock solid in model coordinates ([R188]): stock frame axes (`basis`, model
   * coordinates), its bounds in that frame and round diameters. Part of every cache key ([R133]).
   */
  stock?: CamStockSolidPayload
  /**
   * In-process stock ([R190]): key of the earlier setups whose result this setup starts from (absent
   * when it starts from the shared stock). Part of every cache key ([R133]); the solid itself is the
   * request's `startSolid`, and `workStockBounds` is then its bounding box.
   */
  startKey?: string
  /**
   * Vise keep-out ([R191]) in work coordinates: below the jaw top, the volume outside each clamped
   * face. Part of every cache key ([R133]); native generation refuses an operation entering it.
   */
  holding?: CamHoldingPayload
}

/** Where a setup starts when it is not the plain placed stock ([R190], [R198]). */
export interface CamStartSolid {
  setupName: string
  /** Key of the earlier setups it carries ('' for the shared stock itself, e.g. a tilted setup). */
  key: string
  /** Bounding box of the starting solid in work coordinates (within the placed stock's). */
  workStockBounds: OrientedBounds
  /** The starting solid in work coordinates. */
  mesh: StartSolidMesh
}

export interface CamStockSolidPayload {
  shape: StockShape
  basis: [Vec3, Vec3, Vec3]
  min: Vec3
  max: Vec3
  diameterMm?: number
  innerDiameterMm?: number
}

/** The shared stock of an evaluated setup as a request payload ([R188], [R133]). */
export function stockSolidPayload(ev: EvaluatedSetup): CamStockSolidPayload {
  const es = ev.stock;
  return {
    shape: es.stock.shape,
    basis: es.basis,
    min: es.frameBounds.min,
    max: es.frameBounds.max,
    ...(es.diameter != undefined ? {diameterMm: es.diameter} : {}),
    ...(es.innerDiameter != undefined ? {innerDiameterMm: es.innerDiameter} : {}),
  };
}

export interface CamGenerateToolPayload {
  number: number
  name: string
  type: string
  diameterMm: number
  fluteLengthMm?: number
  shankDiameterMm?: number
  cornerRadiusMm?: number
  flutes?: number
  tipAngleDeg?: number
  taperAngleDeg?: number
  material?: string
}

export interface CamGenerateOpPayload {
  id: number
  name: string
  type: string
  toolNumber: number
  faceIds: number[]
  edgeFaces: [number, number][]
  side: 'outside' | 'inside'
  cutDirection: CutDirection
  entryPoint?: [number, number]
  entryFaceId?: number
  depthMm?: number
  stepdownMm?: number
  stepoverPercent?: number
  stockToLeaveMm?: number
  /** Verification tolerance (mm) for the gouge and leftover checks ([R126]). */
  toleranceMm?: number
  /** Chamfer width from the (virtual) sharp edge, mm (`chamfer`, [R131]). */
  chamferWidthMm?: number
  /** Chamfer tool tip depth below the chamfer, mm (`chamfer`, default 0.1, [R131]). */
  extraDepthMm?: number
  /** Peck drilling depth increment in mm (`drill`, [R149]). */
  peckDepthMm?: number
  /** Work Z (mm) where a `drill` / `spot_drill` cycle starts instead of the automatic start ([R230]). */
  startZ?: number
  /** Thread pitch in mm (`thread_mill`). */
  threadPitchMm?: number
  /** Nominal major diameter in mm (`thread_mill`; defaults to cylinder diameter when omitted). */
  threadMajorDiameterMm?: number
  /** Thread handedness (`thread_mill`, default `'right'`). */
  threadHand?: 'right' | 'left'
  /** Thread milling axial travel (`thread_mill`, default `'bottom_up'`). */
  threadDirection?: 'bottom_up' | 'top_down'
  /** Parallel raster pass angle in degrees (`surface_3d`, optional; auto-aligned when omitted). */
  surfaceAngleDeg?: number
  /** `false` retracts between every pass and Z level; default keeps the tool down ([R132]). */
  keepToolDown?: boolean
  /** `false` machines the full target ignoring earlier operations; default skips already-cleared stock ([R159]). */
  restMachining?: boolean
  /** Undercut `slot` only ([R118]): morphological concave-corner rounding & peeling; default false. */
  cornerPeel?: boolean
  /** `adaptive` only ([R153]): `false` skips the perimeter finishing profile; default true. */
  finishPass?: boolean
  /** Load-based feed optimization of native ops ([R172]); default off. */
  feedOptimize?: boolean
  /** Feed-optimization target: the op's time-weighted `median` or `p75` segment power (default `p75`). */
  feedOptTarget?: 'median' | 'p75'
  /** Feed-optimization target power in watts; overrides `feedOptTarget`. */
  feedOptTargetW?: number
  /** Lowest feed as a percentage of the programmed feed (default 50). */
  feedOptMinPercent?: number
  /** Highest feed as a percentage (default 100: reduce only; up to 300 also speeds light cuts up). */
  feedOptMaxPercent?: number
  /** Specific cutting energy (W·s/mm³) of the plan material ([R161]) for watt targets and reports. */
  feedOptKc?: number
  spindleRpm?: number
  feedMmPerMin?: number
  /** Earlier op of the setup generated only for the cumulative leftover check (not in the G-code, [R126]). */
  contextOnly?: boolean
}

export interface CamGenerateRequest {
  stepBytes: Uint8Array
  setup: CamGenerateSetupPayload
  tools: CamGenerateToolPayload[]
  operations: CamGenerateOpPayload[]
  /** Opt-in CAD gouge check of the generated toolpaths against the part solid ([R124], [C6]). */
  gougeCheck?: boolean
  /** Opt-in deviation analysis: gouge check plus leftover on target faces ([R126], [C6]). */
  deviationCheck?: boolean
  /** Also return the plan-level result after all operations of the request ([R130], [C6]). */
  planCheck?: boolean
  /**
   * In-process stock ([R190]): the setup's starting solid in work coordinates. The native engine
   * treats the space outside it as cleared (rest machining, air-cut avoidance) and ends leftover
   * rays where they leave it; not part of cache keys (`setup.startKey` is).
   */
  startSolid?: StartSolidMesh
}

export interface CamGenerateOpResult {
  id: number | null
  name: string
  type?: string
  status: 'ok' | 'skipped' | 'empty' | 'error'
  message?: string
  moves?: number
  cycleTime?: string
  seconds?: number
  /** A context-only op ([R126]): generated for the leftover check, not part of the G-code. */
  context?: boolean
  /** Served from the per-operation toolpath cache without regenerating ([R133]). */
  cached?: boolean
}

/** One region where the cutter's swept volume penetrates the finished part ([R124]). */
export interface CamGougeLocation {
  opId: number
  opName: string
  xMm: number
  yMm: number
  zMm: number
  zMinMm: number
  zMaxMm: number
  volumeMm3: number
  /** Estimated max penetration depth into the part (mm, [R126]). */
  depthMm?: number
  /** 1-based G-code line of the nearest cutting move, added by the agent tool ([R126]). */
  line?: number
}

/** Result of the CAD gouge check (work coordinates, mm) ([R124], [C6]). */
export interface CamGougeReport {
  checked: boolean
  error?: string
  toleranceMm?: number
  ok?: boolean
  volumeMm3?: number
  locationCount?: number
  locations?: CamGougeLocation[]
  /** Deepest penetration over all operations (mm, [R126]). */
  maxDepthMm?: number
  operations?: Array<{ id: number, name: string, volumeMm3: number, maxDepthMm?: number, toleranceMm?: number }>
  seconds?: number
  /** Every operation's result came from the toolpath cache ([R133]). */
  cached?: boolean
}

export interface CamGenerateResponse {
  ok: boolean
  gcode: string
  operations: CamGenerateOpResult[]
  error?: string
  seconds?: number
  /** Present when the request set `gougeCheck` or `deviationCheck` ([R124]). */
  gouge?: CamGougeReport
  /** Present when the request set `deviationCheck` ([R126]). */
  leftover?: CamLeftoverReport
  /** Assembled from the toolpath cache without running FreeCAD ([R133]). */
  cached?: boolean
}

export interface TouchNcCamBridge {
  generateGCode(req: CamGenerateRequest): Promise<CamGenerateResponse>
  /** The response only when every operation and check is cached (no FreeCAD run), else null ([R133]). */
  cachedResult?(req: CamGenerateRequest): Promise<CamGenerateResponse | null>
}

export interface CamGenerateOutcome {
  ok: boolean
  gcode: string
  fileName: string
  operations: CamGenerateOpResult[]
  tools: ReplaceToolSpec[]
  error?: string
  seconds?: number
  gouge?: CamGougeReport
  leftover?: CamLeftoverReport
}

/** CAM toolpath engine selection ([R159]): `'auto'` uses native TS/WASM (including 3D gouge & leftover verification), `'native'` forces TS/WASM, `'freecad'` forces the FreeCAD reference backend. */
export type CamEngine = 'auto' | 'native' | 'freecad';

export interface GenerateOptions {
  /** Ask FreeCAD to run the CAD gouge check ([R124]). */
  gougeCheck?: boolean
  /** Ask FreeCAD for the deviation analysis (gouge + leftover, [R126]). */
  deviationCheck?: boolean
  /** Ops sent only as earlier context for the cumulative leftover check ([R126]). */
  contextOpIds?: Set<number>
  /** Also return the plan-level result after all operations of the request ([R130]). */
  planCheck?: boolean
  /** Toolpath engine: `'auto'` (default), `'native'` (TS/WASM), or `'freecad'` (FreeCAD reference). */
  engine?: CamEngine
  /** In-process stock ([R190]): where the request's setup starts, from {@link setupStart}. */
  startSolid?: CamStartSolid
}

/** Combines the gouge reports of several per-setup requests into one. */
export function mergeGougeReports(reports: CamGougeReport[]): CamGougeReport | undefined {
  if (reports.length == 0) return undefined;
  if (reports.length == 1) return reports[0];
  const failed = reports.find(r => !r.checked);
  if (failed) return failed;
  const locations = reports.flatMap(r => r.locations ?? []).sort((a, b) => b.volumeMm3 - a.volumeMm3);
  const volume = reports.reduce((s, r) => s + (r.volumeMm3 ?? 0), 0);
  return {
    checked: true,
    toleranceMm: reports[0].toleranceMm,
    ok: reports.every(r => r.ok !== false),
    volumeMm3: Math.round(volume * 10000) / 10000,
    maxDepthMm: Math.max(0, ...reports.map(r => r.maxDepthMm ?? 0)),
    locationCount: reports.reduce((s, r) => s + (r.locationCount ?? 0), 0),
    locations: locations.slice(0, 8),
    operations: reports.flatMap(r => r.operations ?? []),
    seconds: Math.round(reports.reduce((s, r) => s + (r.seconds ?? 0), 0) * 100) / 100,
  };
}

/** Returns the Electron CAM bridge when running in the desktop app, else undefined. */
export function getCamBridge(): TouchNcCamBridge | undefined {
  const g = (typeof window !== 'undefined' ? (window as any).touchncCam : undefined) as TouchNcCamBridge | undefined;
  return g && typeof g.generateGCode == 'function' ? g : undefined;
}

/** Operation types supported by the FreeCAD Electron generator ([R115]-[R118], [R121], [R131], [R153]). */
export {SUPPORTED_GENERATE_TYPES};

/** Builds validated per-setup FreeCAD request payloads for supported plan operations ([R115]-[R118], [R121], [R131], [R153]). */
export function buildContourRequests(
    plan: MachiningPlan,
    model: StepModel,
    stepBytes: Uint8Array,
    options: GenerateOptions = {},
): { ok: true, requests: CamGenerateRequest[], skipped: CamGenerateOpResult[] } | { ok: false, error: string } {
  const activeOps = plan.operations.filter(op => SUPPORTED_GENERATE_TYPES.has(op.type));
  if (activeOps.length == 0) {
    return {ok: false, error: 'The plan has no supported operations to generate.'};
  }

  // Assign stable tool numbers: real tool-table slot when present, else lowest free placeholder >= 1.
  const usedNumbers = new Set<number>();
  for (const op of activeOps) {
    if (op.tool.number != undefined) usedNumbers.add(op.tool.number);
  }
  const placeholderByKey = new Map<string, number>();
  let nextPlaceholder = 1;
  const toolNumberFor = (op: PlanOperation): number => {
    if (op.tool.number != undefined) return op.tool.number;
    const key = `${op.tool.description.toLowerCase()}|${op.tool.diameterMm ?? ''}|${op.tool.fluteLengthMm ?? ''}|${op.tool.shankDiameterMm ?? ''}`;
    const existing = placeholderByKey.get(key);
    if (existing != undefined) return existing;
    while (usedNumbers.has(nextPlaceholder)) nextPlaceholder++;
    usedNumbers.add(nextPlaceholder);
    placeholderByKey.set(key, nextPlaceholder);
    return nextPlaceholder++;
  };

  // Validate tool diameters (and Woodruff flute height) before spawning FreeCAD ([E52], [R117]).
  const toolMap = new Map<number, CamGenerateToolPayload>();
  const opPayloads = new Map<number, CamGenerateOpPayload>();
  for (const op of activeOps) {
    const dia = op.tool.diameterMm;
    if (dia == undefined || !Number.isFinite(dia) || dia <= 0) {
      return {
        ok: false,
        error: `Operation "${op.name}" has no tool diameter (name the tool like "6mm flat 3FL" or set toolDiameterMm).`,
      };
    }
    if (op.type == 'face' && op.tool.type != undefined && !FACE_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a flat, bullnose or face mill tool (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'slot' && op.tool.type == 'WOODRUFF' && (op.tool.fluteLengthMm == undefined || op.tool.fluteLengthMm <= 0)) {
      return {
        ok: false,
        error: `Operation "${op.name}" uses a Woodruff cutter without flute thickness (name it like "12mm woodruff 4mm" or set toolFluteLengthMm).`,
      };
    }
    if (op.type == 'chamfer' && !CHAMFER_TOOL_TYPES.includes(op.tool.type ?? '')) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a chamfer, V-bit, spot drill or countersink tool (it uses ${op.tool.type ?? 'an untyped tool'}).`,
      };
    }
    if (op.type == 'chamfer' && op.tool.type == 'V' && op.tool.tipAngleDeg == undefined) {
      return {
        ok: false,
        error: `Operation "${op.name}" uses a V-bit without a tip angle (set tipAngleDeg in the tool table or name it like "6mm 60deg v-bit").`,
      };
    }
    if (op.type == 'drill' && op.tool.type != undefined && !DRILL_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a drill, center drill, spot drill or flat tool (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'spot_drill' && !SPOT_DRILL_TOOL_TYPES.includes(op.tool.type ?? '')) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a spot drill, center drill, chamfer, V-bit, countersink or drill tool (it uses ${op.tool.type ?? 'an untyped tool'}).`,
      };
    }
    if (op.type == 'spot_drill' && op.tool.type == 'V' && op.tool.tipAngleDeg == undefined) {
      return {
        ok: false,
        error: `Operation "${op.name}" uses a V-bit without a tip angle (set tipAngleDeg in the tool table or name it like "6mm 60deg v-bit").`,
      };
    }
    if (op.type == 'bore' && op.tool.type != undefined && !BORE_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a flat, bull-nose or ball endmill (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'adaptive' && op.tool.type != undefined && !ADAPTIVE_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a flat or bullnose endmill for adaptive clearing (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'thread_mill' && op.tool.type != undefined && !THREAD_MILL_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a thread mill, chamfer, V-bit or flat tool (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'thread_mill' && (op.threadPitchMm == undefined || !(op.threadPitchMm > 0))) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs threadPitchMm (> 0) for thread milling.`,
      };
    }
    if (op.type == 'ream' && op.tool.type != undefined && !REAM_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a reamer or flat tool (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'engrave' && op.tool.type != undefined && !ENGRAVE_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs an engraver, V-bit, chamfer, ball or flat tool (it uses ${op.tool.type}).`,
      };
    }
    if (op.type == 'surface_3d' && op.tool.type != undefined && !SURFACE_3D_TOOL_TYPES.includes(op.tool.type)) {
      return {
        ok: false,
        error: `Operation "${op.name}" needs a ball, bullnose or flat endmill for 3D surfacing (it uses ${op.tool.type}).`,
      };
    }
    const num = toolNumberFor(op);
    if (!toolMap.has(num)) {
      toolMap.set(num, {
        number: num,
        name: op.tool.description,
        type: op.tool.type ?? 'FLAT',
        diameterMm: dia,
        ...(op.tool.fluteLengthMm != undefined ? {fluteLengthMm: op.tool.fluteLengthMm} : {}),
        ...(op.tool.shankDiameterMm != undefined ? {shankDiameterMm: op.tool.shankDiameterMm} : {}),
        ...(op.tool.cornerRadiusMm != undefined ? {cornerRadiusMm: op.tool.cornerRadiusMm} : {}),
        ...(op.tool.flutes != undefined ? {flutes: op.tool.flutes} : {}),
        ...(op.tool.tipAngleDeg != undefined ? {tipAngleDeg: op.tool.tipAngleDeg} : {}),
        ...(op.tool.taperAngleDeg != undefined ? {taperAngleDeg: op.tool.taperAngleDeg} : {}),
        ...(op.tool.material != undefined ? {material: op.tool.material} : {}),
      });
    }
    const edgeFaces: [number, number][] = [];
    for (const eid of op.edgeIds) {
      const edge = model.edges[eid - 1];
      if (edge && edge.faceIds.length >= 2) {
        edgeFaces.push([edge.faceIds[0], edge.faceIds[1]]);
      }
    }
    opPayloads.set(op.id, {
      id: op.id,
      name: op.name,
      type: op.type,
      toolNumber: num,
      faceIds: [...op.faceIds],
      edgeFaces,
      side: op.side ?? (op.type == 'adaptive' || op.type == 'thread_mill' ? 'inside' : 'outside'),
      cutDirection: op.cutDirection ?? 'climb',
      ...(op.entryPoint ? {entryPoint: [...op.entryPoint] as [number, number]} : {}),
      ...(op.entryFaceId != undefined ? {entryFaceId: op.entryFaceId} : {}),
      depthMm: op.depthMm,
      stepdownMm: op.stepdownMm,
      stepoverPercent: op.stepoverPercent,
      stockToLeaveMm: op.stockToLeaveMm,
      ...(op.toleranceMm != undefined ? {toleranceMm: op.toleranceMm} : {}),
      ...(op.type == 'chamfer' && op.chamferWidthMm != undefined ? {chamferWidthMm: op.chamferWidthMm} : {}),
      ...(op.type == 'chamfer' && op.extraDepthMm != undefined ? {extraDepthMm: op.extraDepthMm} : {}),
      ...(op.type == 'drill' && op.peckDepthMm != undefined ? {peckDepthMm: op.peckDepthMm} : {}),
      ...((op.type == 'drill' || op.type == 'spot_drill') && op.startZ != undefined ? {startZ: op.startZ} : {}),
      ...(op.type == 'thread_mill' && op.threadPitchMm != undefined ? {threadPitchMm: op.threadPitchMm} : {}),
      ...(op.type == 'thread_mill' && op.threadMajorDiameterMm != undefined ? {threadMajorDiameterMm: op.threadMajorDiameterMm} : {}),
      ...(op.type == 'thread_mill' && op.threadHand != undefined ? {threadHand: op.threadHand} : {}),
      ...(op.type == 'thread_mill' && op.threadDirection != undefined ? {threadDirection: op.threadDirection} : {}),
      ...(op.type == 'surface_3d' && op.surfaceAngleDeg != undefined ? {surfaceAngleDeg: op.surfaceAngleDeg} : {}),
      ...(op.keepToolDown != undefined ? {keepToolDown: op.keepToolDown} : {}),
      ...(op.restMachining != undefined ? {restMachining: op.restMachining} : {}),
      ...(op.type == 'slot' && op.cornerPeel ? {cornerPeel: true} : {}),
      ...(op.type == 'adaptive' && op.finishPass === false ? {finishPass: false} : {}),
      ...(op.feedOptimize ? {
        feedOptimize: true,
        ...(op.feedOptTarget ? {feedOptTarget: op.feedOptTarget} : {}),
        ...(op.feedOptTargetW != undefined ? {feedOptTargetW: op.feedOptTargetW} : {}),
        ...(op.feedOptMinPercent != undefined ? {feedOptMinPercent: op.feedOptMinPercent} : {}),
        ...(op.feedOptMaxPercent != undefined ? {feedOptMaxPercent: op.feedOptMaxPercent} : {}),
        feedOptKc: materialKc(plan.material).kc,
      } : {}),
      ...(options.contextOpIds?.has(op.id) ? {contextOnly: true} : {}),
      spindleRpm: op.spindleRpm,
      feedMmPerMin: op.feedMmPerMin,
    });
  }

  // One request per setup (plan order within it) so each setup uses its own work coordinate transform.
  const groups: Array<{ setupName: string, ops: CamGenerateOpPayload[] }> = [];
  const skipped: CamGenerateOpResult[] = [];
  for (const op of plan.operations) {
    if (!SUPPORTED_GENERATE_TYPES.has(op.type)) {
      skipped.push({id: op.id, name: op.name, type: op.type, status: 'skipped', message: `Skipped ("${op.type}" is not supported for G-code generation)`});
      continue;
    }
    const payload = opPayloads.get(op.id)!;
    const group = groups.find(g => g.setupName == op.setup);
    if (group) {
      group.ops.push(payload);
    } else {
      groups.push({setupName: op.setup, ops: [payload]});
    }
  }

  const requests: CamGenerateRequest[] = [];
  for (const g of groups) {
    const setup = plan.setups.find(s => s.name == g.setupName) ?? plan.setups[0];
    if (!setup) {
      return {ok: false, error: `Setup "${g.setupName}" not found.`};
    }
    const ev = evaluateSetup(setup, model, plan.stock);
    const groupToolNums = new Set(g.ops.map(o => o.toolNumber));
    const start = options.startSolid?.setupName == setup.name ? options.startSolid : undefined;
    // the jaw top is measured from the bottom of the setup's starting stock ([R191], [R190])
    const holding = holdingPayload(setup, model, ev, (start ? start.workStockBounds : ev.workStockBounds).min[2]);
    requests.push({
      stepBytes,
      setup: {
        name: setup.name,
        wcs: setup.wcs,
        basis: ev.basis,
        originOriented: ev.originOriented,
        stockShape: ev.stockShape,
        ...(ev.stockShape == 'tube' && ev.stockInnerDiameter != undefined ? {stockInnerDiameterMm: ev.stockInnerDiameter} : {}),
        workStockBounds: start ? start.workStockBounds : ev.workStockBounds,
        workModelBounds: ev.workModelBounds,
        stock: stockSolidPayload(ev),
        ...(start?.key ? {startKey: start.key} : {}),
        ...(holding ? {holding} : {}),
      },
      ...(start ? {startSolid: start.mesh} : {}),
      tools: [...toolMap.values()].filter(t => groupToolNums.has(t.number)),
      operations: g.ops,
      ...(options.gougeCheck || options.deviationCheck ? {gougeCheck: true} : {}),
      ...(options.deviationCheck ? {deviationCheck: true} : {}),
      ...(options.planCheck ? {planCheck: true} : {}),
    });
  }

  return {ok: true, requests, skipped};
}

/**
 * File name of a generated program ([R116]): the plan (or STEP) name, suffixed with the setup name
 * when the plan has more than one setup (e.g. `/Body_Setup_2.nc`).
 */
export function generatedFileName(plan: MachiningPlan, model: StepModel, setupName?: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  const base = clean(plan.name || model.fileName.replace(/\.(step|stp)$/i, '') || 'cam-plan').slice(0, 48) || 'cam-plan';
  const suffix = setupName != undefined && plan.setups.length > 1 ? clean(setupName).slice(0, 32) : '';
  return suffix ? `/${base}_${suffix}.nc` : `/${base}.nc`;
}

/** The plan restricted to one setup's operations: the scope of one generated program ([R116]). */
export function setupPlan(plan: MachiningPlan, setupName: string): MachiningPlan {
  return {...plan, operations: plan.operations.filter(o => o.setup == setupName)};
}

export type ProgramToolMismatch =
    | { kind: 'empty', tool: ReplaceToolSpec }
    | { kind: 'different', tool: ReplaceToolSpec, currentName: string, currentParams: ToolParams };

/** Extracts the deduplicated, slot-sorted tool specs used by a list of built CAM requests. */
export function programToolsFromRequests(requests: CamGenerateRequest[]): ReplaceToolSpec[] {
  const allToolsMap = new Map<number, ReplaceToolSpec>();
  for (const req of requests) {
    for (const t of req.tools) {
      if (!allToolsMap.has(t.number)) {
        allToolsMap.set(t.number, {
          number: t.number,
          name: t.name,
          type: t.type,
          diameterMm: t.diameterMm,
          ...(t.fluteLengthMm != undefined ? {fluteLengthMm: t.fluteLengthMm} : {}),
          ...(t.shankDiameterMm != undefined ? {shankDiameterMm: t.shankDiameterMm} : {}),
          ...(t.cornerRadiusMm != undefined ? {cornerRadiusMm: t.cornerRadiusMm} : {}),
          ...(t.flutes != undefined ? {flutes: t.flutes} : {}),
          ...(t.tipAngleDeg != undefined ? {tipAngleDeg: t.tipAngleDeg} : {}),
          ...(t.taperAngleDeg != undefined ? {taperAngleDeg: t.taperAngleDeg} : {}),
          ...(t.material != undefined ? {material: t.material} : {}),
        });
      }
    }
  }
  return [...allToolsMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, spec]) => spec);
}

/**
 * Compares the tools a CAM program needs against the controller's tool table ([R116]).
 * Returns every slot where the table is empty or does not hold an identical tool (same name,
 * geometry and material). An empty array means every program tool is already identical in its slot
 * and all measured length offsets can be preserved.
 */
export function mismatchedProgramTools(
    programTools: ReplaceToolSpec[],
    table: ToolTableView,
): ProgramToolMismatch[] {
  const out: ProgramToolMismatch[] = [];
  for (const tool of programTools) {
    const n = tool.number;
    if (table.isEmpty(n)) {
      out.push({kind: 'empty', tool});
      continue;
    }
    const currentName = table.name(n);
    const currentParams = table.params(n);
    const normalizedCur: ToolParams = {
      ...currentParams,
      type: currentParams.type ?? (currentParams.diameterMm != undefined ? 'FLAT' : undefined),
    };
    const normalizedProg: ToolParams = {
      ...tool,
      type: tool.type ?? 'FLAT',
    };
    const identical = sameToolGeometry(normalizedProg, normalizedCur)
        && (tool.material ?? undefined) === (currentParams.material ?? undefined);
    if (!identical) {
      out.push({kind: 'different', tool, currentName, currentParams});
    }
  }
  return out;
}

/**
 * Generates one FluidNC program for the supported operations of ONE setup using native TS/WASM
 * ([R159]) and/or Electron's FreeCAD reference bridge ([R116], [R118], [R121]). Operations from more
 * than one setup are refused, never concatenated: each setup is a separate program with its own safe
 * start and end, so the operator can re-fixture the part between setups ([E120]).
 */
export async function generateContourGCode(
    plan: MachiningPlan,
    model: StepModel,
    stepBytes: Uint8Array,
    bridge?: TouchNcCamBridge,
    options: GenerateOptions = {},
): Promise<CamGenerateOutcome> {
  const opSetups = [...new Set(plan.operations.filter(o => SUPPORTED_GENERATE_TYPES.has(o.type)).map(o => o.setup))];
  const fileName = generatedFileName(plan, model, opSetups.length == 1 ? opSetups[0] : undefined);
  if (opSetups.length > 1) {
    return {
      ok: false, gcode: '', fileName, operations: [], tools: [],
      error: `G-code is generated one setup at a time; the operations span ${opSetups.map(s => `"${s}"`).join(', ')}.`,
    };
  }
  const explicitBridge = bridge !== undefined;
  const resolvedBridge = bridge ?? getCamBridge();
  const engine: CamEngine = options.engine ?? 'auto';

  const built = buildContourRequests(plan, model, stepBytes, options);
  if (!built.ok) {
    if (!resolvedBridge && engine != 'native') {
      return {ok: false, gcode: '', fileName, operations: [], tools: [], error: 'G-code generation requires the Electron desktop app.'};
    }
    return {ok: false, gcode: '', fileName, operations: [], tools: [], error: built.error};
  }

  const allNative = engine == 'native'
      || (engine == 'auto' && !explicitBridge && built.requests.every(canRunRequestNatively));
  if (!resolvedBridge && !allNative) {
    return {ok: false, gcode: '', fileName, operations: [], tools: [], error: 'G-code generation requires the Electron desktop app.'};
  }

  const usedTools = programToolsFromRequests(built.requests);

  const allOps: CamGenerateOpResult[] = [...built.skipped];
  const gcodeParts: string[] = [];
  const gougeReports: CamGougeReport[] = [];
  const leftoverReports: CamLeftoverReport[] = [];
  let totalSec = 0;

  for (const req of built.requests) {
    let res: CamGenerateResponse;
    try {
      if (engine == 'native') {
        res = await generateNativeRequest(req, model);
      } else if (engine == 'freecad' || explicitBridge) {
        res = await resolvedBridge!.generateGCode(req);
      } else if (canRunRequestNatively(req)) {
        res = await generateNativeRequest(req, model);
      } else if (hasNativeOpsToRun(req) && resolvedBridge) {
        res = await generateHybridRequest(req, model, resolvedBridge);
      } else {
        res = await resolvedBridge!.generateGCode(req);
      }
    } catch (e) {
      return {
        ok: false,
        gcode: '',
        fileName,
        operations: allOps,
        tools: usedTools,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    if (res.seconds) totalSec += res.seconds;
    if (Array.isArray(res.operations)) allOps.push(...res.operations);
    if (res.gouge) gougeReports.push(res.gouge);
    if (res.leftover) leftoverReports.push(res.leftover);
    if (!res.ok || !res.gcode.trim()) {
      const opErr = (res.operations ?? []).find(o => !o.context && (o.status == 'error' || o.status == 'empty'));
      return {
        ok: false,
        gcode: '',
        fileName,
        operations: allOps,
        tools: usedTools,
        error: res.error || (opErr ? `${opErr.name}: ${opErr.message}` : 'FreeCAD produced no G-code.'),
        seconds: Math.round(totalSec * 100) / 100,
      };
    }
    gcodeParts.push(res.gcode.trim());
  }

  // One setup → one request → one complete program (never merged across setups).
  const gcode = gcodeParts.join('\n') + '\n';

  return {
    ok: true,
    gcode,
    fileName,
    operations: allOps,
    tools: usedTools,
    seconds: Math.round(totalSec * 100) / 100,
    ...(gougeReports.length > 0 ? {gouge: mergeGougeReports(gougeReports)} : {}),
    ...(leftoverReports.length > 0 ? {leftover: mergeLeftoverReports(leftoverReports)} : {}),
  };
}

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
  /** Per-operation FreeCAD status (moves, cycle time) ([R123]). */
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
  bridge?: TouchNcCamBridge
  /** `'starting'`: earlier setups are simulated for the setup's starting stock ([R190]), with a status line. */
  onStage?: (stage: 'starting' | 'generating' | 'simulating', detail?: string) => void
  simulate?: (gcodeModel: GCodeModel, stock: StockBox, method: 'layers' | 'grid') => Promise<StockMesh>
  /** Also run the CAD gouge check in FreeCAD ([R124]). */
  gougeCheck?: boolean
  /**
   * Run the deviation analysis (gouge + leftover, [R126]). Earlier supported ops of the same setup
   * that are not selected are sent as context-only ops so leftover is cumulative in plan order.
   */
  deviationCheck?: boolean
  /** Cancels the run: resolves `{ok: false, error: 'Cancelled.'}` and discards late results. */
  signal?: AbortSignal
  /** Toolpath engine: `'auto'` (default), `'native'` (TS/WASM), or `'freecad'` (FreeCAD reference). */
  engine?: CamEngine
  /** `false` starts from the plain placed stock box, ignoring in-process stock ([R190]); default on. */
  inProcess?: boolean
}

/** Converts an evaluated CamSetup's stock bounds and shape into a StockBox in work coordinates. */
export function stockBoxForSetup(ev: EvaluatedSetup): StockBox {
  const b = ev.workStockBounds;
  const round = isRoundStock(ev.stockShape);
  return {
    x0: b.min[0],
    y0: b.min[1],
    x1: b.max[0],
    y1: b.max[1],
    top: b.max[2],
    bottom: b.min[2],
    round,
    ...(ev.stockShape == 'tube' && ev.stockInnerDiameter != undefined ? {inner: ev.stockInnerDiameter} : {}),
  };
}

/** Picks 'layers' vs 'grid' simulation for a work-coordinate GCodeModel and explicit StockBox. */
export function pickOpSimMethod(gcodeModel: GCodeModel, stock: StockBox): 'layers' | 'grid' {
  const s = jobStats(gcodeModel, stock.top);
  // undercuts (Woodruff) only show in the layers, which draw ball / V tips as fine steps
  const wantGrid = !s.narrowNeckTool && (s.nonFlatTool || (
      s.levels > MAX_LAYER_LEVELS
      || (s.cutLength > 0 && s.risingLength / s.cutLength > MAX_RISING_FRACTION)
  ));
  if (wantGrid) {
    const area = (stock.x1 - stock.x0) * (stock.y1 - stock.y0);
    if (Math.sqrt(area / MAX_GRID_CELLS) <= MAX_GRID_CELL) {
      return 'grid';
    }
  }
  return 'layers';
}

/**
 * Generates G-code for one or more selected plan operations (in plan order, within one setup) via
 * Electron/FreeCAD and simulates their combined material removal on the setup's raw stock ([R119]).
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
  const engine: CamEngine = options.engine ?? 'auto';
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
  } else if (engine != 'freecad' && options.bridge === undefined && supported.some(o => o.restMachining !== false)) {
    // For native rest-aware previews of later ops, include preceding same-setup ops as contextOnly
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
      if (testBuilt.ok && (engine == 'native' || testBuilt.requests.every(canRunRequestNatively))) {
        contextOpIds = candCtx;
        sent = candidateSent;
      }
    }
  }
  const canAllNative = engine == 'native'
      || (engine == 'auto' && options.bridge === undefined && sent.every(o => NATIVE_CAM_OPS.has(o.type)));
  const bridge = options.bridge ?? getCamBridge();
  if (!bridge && !canAllNative) {
    return {ok: false, error: 'Stock preview requires the Electron desktop app.'};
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
        bridge: options.bridge, engine: options.engine, signal: options.signal,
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
      generateContourGCode({...plan, operations: sent}, model, stepBytes, options.bridge, {
        gougeCheck: options.gougeCheck, deviationCheck: options.deviationCheck, contextOpIds,
        planCheck: options.deviationCheck,
        engine: options.engine,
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
 * Identity of the FreeCAD requests for `ops` (setup, tools and operation payloads, no STEP bytes or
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

/** {@link requestKey} without the earlier setups (the requests as built from the plain stock). */
export function baseRequestKey(plan: MachiningPlan, model: StepModel, ops: PlanOperation[]): string | undefined {
  if (ops.length == 0) return undefined;
  const built = buildContourRequests({...plan, operations: ops}, model, new Uint8Array(0));
  if (!built.ok) return undefined;
  return JSON.stringify(built.requests.map(r => ({setup: r.setup, tools: r.tools, operations: r.operations})));
}

/** Supported operations of one setup, in plan order (the scope of its deviation analysis, [R126]). */
export function setupOperations(plan: MachiningPlan, setupName: string): PlanOperation[] {
  return plan.operations.filter(o => o.setup == setupName && SUPPORTED_GENERATE_TYPES.has(o.type));
}

/**
 * Operations that determine `op`'s toolpath for caching/estimation: `op` alone when
 * `restMachining === false`, else all preceding supported operations in the same setup up through `op`.
 */
export function opContextOps(plan: MachiningPlan, op: PlanOperation): PlanOperation[] {
  if (op.restMachining === false) return [op];
  const setupOps = setupOperations(plan, op.setup);
  const idx = setupOps.findIndex(o => o.id == op.id);
  return idx >= 0 ? setupOps.slice(0, idx + 1) : [op];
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

/**
 * The setup's deviation analysis from the Electron toolpath cache only ([R133]): resolves undefined
 * unless every operation, gouge result and leftover verdict of the setup is cached (FreeCAD never runs).
 */
export async function cachedSetupVerification(
    plan: MachiningPlan,
    model: StepModel,
    stepBytes: Uint8Array,
    setupName: string,
    bridge = getCamBridge(),
): Promise<SetupCheckResults | undefined> {
  const ops = setupOperations(plan, setupName);
  if (!bridge?.cachedResult || ops.length == 0) return undefined;
  const built = buildContourRequests({...plan, operations: ops}, model, stepBytes, {deviationCheck: true, planCheck: true});
  if (!built.ok || built.requests.length != 1) return undefined;
  let res: CamGenerateResponse | null;
  try {
    res = await bridge.cachedResult(built.requests[0]);
  } catch {
    return undefined;
  }
  if (!res || !Array.isArray(res.operations) || !res.gouge || !res.leftover) return undefined;
  return {opResults: res.operations.filter(o => o.status != 'skipped'), gouge: res.gouge, leftover: res.leftover};
}
