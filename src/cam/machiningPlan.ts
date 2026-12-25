import {angleFromText, diameterFromDescription} from '../toolpath/gcodeModel';
import {parseToolDimensions, ToolParams} from '../machine/tools';
import type {StepModel} from '../step/stepModel';

export {parseToolDimensions};
import {
  CamSetup, CamStock, cloneSetup, defaultSetup, defaultStock, describeOrigin, describeUp, evaluateSetup,
  evaluateStock, guessSetupForModel, guessStockForModel, isRoundStock, MAX_TILT_DEG, ORIGIN_XY_OPTIONS, ORIGIN_Z_OPTIONS, OriginXY, OriginZ, ROTATION_DEGS, RotationDeg,
  MAX_SETUPS, STOCK_MODES, STOCK_SHAPES, StockMode, StockShape, TILT_AXES, TiltAxis, tiltDeg, TOO_MANY_SETUPS,
  UP_AXES, UpAxis, describeOrientation,
} from './camSetup';
import {cleanReason, parseAgentRefs, parseOffset, refLabel} from './originRefs';
import {describeHolding, holdingError, holdingForAgent, parseAgentHolding} from './camHolding';
import {getFixture, getFixtures} from './fixtureLibrary';
import {probingStepTexts} from './originProbe';
import {clearSetupReview} from './planRefs';
import {MachineCuttingProfile, suggestFeedsSpeeds} from './feedsSpeeds';

/**
 * The CAM machining plan ([R106], [R107]): a stub, ordered list of planned operations for the
 * loaded STEP model, with the tool each one needs. No toolpaths or G-code ([X8]). Pure functions:
 * every edit validates and returns a new plan, or an error and leaves the plan as it was.
 */

/** Operation types the CAM generator supports ([R115]-[R118], [R121], [R131], [R147], [R149], [R151], [R153]). */
export const SUPPORTED_GENERATE_TYPES = new Set([
  'face', 'adaptive', 'contour', 'pocket', 'slot', 'chamfer', 'drill', 'spot_drill', 'bore',
  'thread_mill', 'ream', 'engrave', 'surface_3d',
]);

/** Tool types a `face` operation can use ([R147]); untyped tools default to `FLAT`. */
export const FACE_TOOL_TYPES = ['FLAT', 'BULL', 'FACE'];

/** Tool types a `chamfer` operation can use ([R131]); all but `V` default to a 90° tip. */
export const CHAMFER_TOOL_TYPES = ['CHAMFER', 'V', 'SPOT_DRILL', 'COUNTER'];

/** Tool types a `drill` operation can use ([R149]); untyped tools are also accepted. */
export const DRILL_TOOL_TYPES = ['DRILL', 'CENTER', 'SPOT_DRILL', 'FLAT'];

/** Tool types a `spot_drill` operation can use ([R149]); `V` requires `tipAngleDeg`. */
export const SPOT_DRILL_TOOL_TYPES = ['SPOT_DRILL', 'CENTER', 'CHAMFER', 'V', 'COUNTER', 'DRILL'];

/** Tool types a `bore` operation can use ([R151]); untyped tools default to `FLAT`. */
export const BORE_TOOL_TYPES = ['FLAT', 'BULL', 'BALL'];

/** Tool types an `adaptive` operation can use ([R153]); untyped tools are treated as flat endmills. */
export const ADAPTIVE_TOOL_TYPES = ['FLAT', 'BULL'];

/** Tool types a `thread_mill` operation can use; untyped tools are also accepted. */
export const THREAD_MILL_TOOL_TYPES = ['THREAD_MILL', 'THREAD_SP', 'THREAD_MP', 'CHAMFER', 'V', 'FLAT'];

/** Tool types a `ream` operation can use; untyped tools default to `FLAT`. */
export const REAM_TOOL_TYPES = ['REAMER', 'FLAT'];

/** Tool types an `engrave` operation can use; untyped tools are also accepted. */
export const ENGRAVE_TOOL_TYPES = ['ENGRAVER', 'V', 'CHAMFER', 'SPOT_DRILL', 'BALL', 'FLAT', 'TAPER_BALL', 'TAPER_FLAT'];

/** Tool types a `surface_3d` operation can use; untyped tools default to `FLAT`. */
export const SURFACE_3D_TOOL_TYPES = ['BALL', 'BULL', 'FLAT', 'TAPER_BALL', 'TAPER_BULL'];

/** Pointed tool types whose included tip angle may appear in the tool name. */
const POINTED_TOOL_TYPES = ['CHAMFER', 'V', 'ENGRAVER', 'SPOT_DRILL', 'COUNTER', 'DRILL', 'CENTER'];

export const OPERATION_TYPES = [
  {value: 'face', label: 'Face'},
  {value: 'adaptive', label: 'Adaptive clearing'},
  {value: 'pocket', label: 'Pocket'},
  {value: 'contour', label: 'Contour'},
  {value: 'slot', label: 'Slot'},
  {value: 'bore', label: 'Bore'},
  {value: 'drill', label: 'Drill'},
  {value: 'spot_drill', label: 'Spot drill'},
  {value: 'tap', label: 'Tap'},
  {value: 'ream', label: 'Ream'},
  {value: 'chamfer', label: 'Chamfer'},
  {value: 'fillet', label: 'Fillet'},
  {value: 'thread_mill', label: 'Thread mill'},
  {value: 'engrave', label: 'Engrave'},
  {value: 'surface_3d', label: '3D surface'},
  {value: 'other', label: 'Other'},
] as const;

export type OperationType = typeof OPERATION_TYPES[number]['value'];

export const operationTypeLabel = (t: string) => OPERATION_TYPES.find(o => o.value == t)?.label ?? t;

/** One non-exact geometry difference on a partial global tool match ([R139]). */
export type ToolDiffField = 'fluteLengthMm' | 'shankDiameterMm' | 'cornerRadiusMm' | 'flutes' | 'tipAngleDeg';

export interface ToolGeometryDiff {
  field: ToolDiffField
  modelValue?: number
  tableValue?: number
}

/**
 * The tool an operation uses ([R106], [R139], [R268]): its immutable model-local cutting geometry
 * plus its live runtime binding to a global tool-table slot (`T1`–`T15`) when matched.
 */
export interface PlanTool {
  /** Model-local tool ID (1, 2, ...), independent of the global tool table. */
  modelNumber?: number
  /** Global tool-table slot (1-15) currently matched geometrically, when available. */
  number?: number
  /** The model tool's name/description (e.g. "3mm drill"). */
  description: string
  diameterMm?: number
  /** Cutter flute height / thickness in mm (e.g. 4 mm on a "12mm woodruff 4mm" cutter, [R117]). */
  fluteLengthMm?: number
  /** Shank diameter in mm (for narrow-neck / Woodruff clearance and simulation, [R117]). */
  shankDiameterMm?: number
  /** Standard tool type parsed from the name (FLAT, BALL, DRILL, WOODRUFF, ...). */
  type?: string
  /** Corner radius in mm (bullnose / tapered bullnose, [R122]). */
  cornerRadiusMm?: number
  /** Number of flutes ([R122]). */
  flutes?: number
  /** Included tip angle in degrees (drills, chamfers, V-bits, [R122]). */
  tipAngleDeg?: number
  /** Side taper angle per side in degrees ([R122]). */
  taperAngleDeg?: number
  /** Cutter material (e.g. Carbide, HSS, [R122]). */
  material?: string
  /** Runtime tool stickout pulled from the matched global slot (never saved in the model, [R259], [R268]). */
  stickoutMm?: number
  /** Runtime tool holder ID pulled from the matched global slot (never saved in the model, [R258], [R268]). */
  holderId?: string
  /** True when no global tool-table slot matches this model tool geometrically ([R139]). */
  missing: boolean
  /** Live geometric match status against the global tool table ([R139], [R268]). */
  matchStatus?: 'exact' | 'partial' | 'missing'
  /** Partial-match geometry differences (flute length, shank, corner radius, flutes; [R139]). */
  matchDiffs?: ToolGeometryDiff[]
  /** Matched global tool-table display name (runtime only, [R268]). */
  boundName?: string
  /** Matched global tool-table physical parameters (runtime only, [R268]). */
  boundParams?: ToolParams
}

export const CONTOUR_SIDES = ['outside', 'inside'] as const;
export type ContourSide = typeof CONTOUR_SIDES[number];

export const CUT_DIRECTIONS = ['climb', 'conventional', 'both'] as const;
export type CutDirection = typeof CUT_DIRECTIONS[number];

export interface PlanOperation {
  /** Unique within the plan; stays the same when operations move. */
  id: number
  name: string
  type: OperationType
  setup: string
  tool: PlanTool
  faceIds: number[]
  edgeIds: number[]
  /** Contour cut side ([R115]); defaults to 'outside'. */
  side?: ContourSide
  /** Milling cut direction ([R115]); defaults to 'climb'. */
  cutDirection?: CutDirection
  /** Clear vertical plunge/retract XY point in work mm for undercut slots ([R117]). */
  entryPoint?: [number, number]
  /** Clear entry bore/pocket 1-based face ID for undercut slots ([R117]). */
  entryFaceId?: number
  depthMm?: number
  stepdownMm?: number
  stepoverPercent?: number
  stockToLeaveMm?: number
  /** Verification tolerance in mm for gouge and leftover checks ([R126]); default 0.02. */
  toleranceMm?: number
  /** Chamfer width in mm from the (virtual) sharp edge ([R131]); a targeted chamfer face gives its own. */
  chamferWidthMm?: number
  /** How far the chamfer tool's tip goes below the chamfer, mm ([R131]); default 0.1. */
  extraDepthMm?: number
  /** Peck drilling depth increment in mm (`drill`, [R149]); omit for a single plunge. */
  peckDepthMm?: number
  /** Work Z in mm where the `drill` / `spot_drill` cycle starts, overriding the automatic start ([R230]). */
  startZ?: number
  /** Thread pitch in mm (`thread_mill`). */
  threadPitchMm?: number
  /** Nominal major diameter in mm (`thread_mill`; defaults to hole/boss cylinder diameter when omitted). */
  threadMajorDiameterMm?: number
  /** Thread handedness (`thread_mill`, default `'right'`). */
  threadHand?: 'right' | 'left'
  /** Thread milling axial travel (`thread_mill`, default `'bottom_up'`). */
  threadDirection?: 'bottom_up' | 'top_down'
  /** Parallel raster pass angle in degrees (`surface_3d`, optional; auto-aligned when omitted). */
  surfaceAngleDeg?: number
  /** Stay at depth between passes and Z levels when the link is collision-free ([R132]); default true. */
  keepToolDown?: boolean
  /** Skip stock already removed by earlier operations in the same setup ([R159]); default true for adaptive, pocket, face and contour air-Z levels. */
  restMachining?: boolean
  /** Undercut `slot` only ([R118]): morphologically round concave corners on main passes and peel remaining corners at constant engagement; default off. */
  cornerPeel?: boolean
  /** `adaptive` only ([R153]): run the perimeter finishing profile around the clearing region; default true. */
  finishPass?: boolean
  /** Load-based feed optimization ([R172]): keep the path, slow (or, opt-in, speed) segments to a target power; default off. */
  feedOptimize?: boolean
  /** Feed-optimization target: the op's time-weighted `median` or `p75` segment power (default `p75`). */
  feedOptTarget?: 'median' | 'p75'
  /** Feed-optimization target power in watts; overrides `feedOptTarget`. */
  feedOptTargetW?: number
  /** Lowest optimized feed, % of the programmed feed (5–100, default 50). */
  feedOptMinPercent?: number
  /** Highest optimized feed, % (100–300, default 100 = reduce only). */
  feedOptMaxPercent?: number
  spindleRpm?: number
  feedMmPerMin?: number
  notes?: string
  /**
   * Targets lost when the model changed ([R246]), e.g. `face #31`; cleared when the targets
   * (faces, edges or entry face) are set again.
   */
  unresolvedRefs?: string[]
}

export interface MachiningPlan {
  name: string
  material?: string
  /** Free-text note about the stock (supplier, condition); its shape and size are `stock`. */
  stockNote?: string
  notes?: string
  /** The one stock all setups share, in model coordinates ([R188]). */
  stock: CamStock
  /** Machining setups ([R109]); always at least one. */
  setups: CamSetup[]
  operations: PlanOperation[]
  /** The id the next new operation gets. */
  nextId: number
}

export const emptyPlan = (model?: StepModel): MachiningPlan => ({
  name: '',
  stock: model ? guessStockForModel(model) : defaultStock(),
  setups: [model ? guessSetupForModel(model) : defaultSetup()],
  operations: [],
  nextId: 1,
});

/** What validation needs to know about the world: the model and the tool table. */
export interface PlanEnvironment {
  model: StepModel | undefined
  /** The name in a used tool-table slot, or undefined for an empty slot / no such slot. */
  toolName(n: number): string | undefined
  /** Standard tool type from a tool name (FLAT, BALL, ...), if any. */
  toolType(name: string): string | undefined
  /** Optional structured parameters for a used tool-table slot ([R122]). */
  toolParams?(n: number): ToolParams | undefined
  /** Optional: true when slot n is a touch probe excluded from cutting operations ([R283]). */
  isProbe?(n: number): boolean
  /** Optional machine cutting profile for automatic feeds & speeds defaults ([R271]). */
  machineProfile?: MachineCuttingProfile
}

export type PlanResult = { ok: true, plan: MachiningPlan, operation?: PlanOperation, setup?: CamSetup } | { ok: false, error: string };

const MAX_OPERATIONS = 100;
const MAX_TEXT = 200;

function text(v: unknown, field: string, max = MAX_TEXT): string | undefined {
  if (v == undefined) return undefined;
  if (typeof v != 'string') throw new Error(`${field} must be text.`);
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

function num(v: unknown, field: string, min: number, max: number): number | undefined {
  if (v == undefined) return undefined;
  const n = typeof v == 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${field} must be a number from ${min} to ${max}.`);
  }
  return n;
}

function ids(v: unknown, field: string, count: number, kind: string): number[] {
  if (v == undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${field} must be an array of integers.`);
  const out: number[] = [];
  for (const x of v) {
    const n = typeof x == 'number' ? x : Number(x);
    if (!Number.isInteger(n)) throw new Error(`${field} must be an array of integers.`);
    if (n < 1 || n > count) throw new Error(`${kind} #${n} does not exist (the model has ${count} ${kind.toLowerCase()}s).`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Parses diameter/flute height from names like "12mm woodruff 4mm" or "12x4 woodruff" ([R117]). */
function finalizeTool(
    base: Omit<PlanTool, 'fluteLengthMm' | 'shankDiameterMm'>,
    explicit: Partial<ToolParams>,
    stored?: ToolParams,
): PlanTool {
  const parsed = parseToolDimensions(base.description);
  const type = explicit.type ?? base.type ?? stored?.type;
  const diameterMm = explicit.diameterMm ?? stored?.diameterMm ?? base.diameterMm ?? parsed.diameterMm;
  const fluteLengthMm = explicit.fluteLengthMm ?? stored?.fluteLengthMm ?? parsed.fluteLengthMm;
  const shankDiameterMm = explicit.shankDiameterMm
      ?? stored?.shankDiameterMm
      ?? (type == 'WOODRUFF' && diameterMm != undefined ? Math.min(diameterMm / 2, 8) : undefined);
  const cornerRadiusMm = explicit.cornerRadiusMm ?? stored?.cornerRadiusMm;
  const flutes = explicit.flutes ?? stored?.flutes;
  // pointed tools: tip angle from explicit/table, else from the name ("12mm 90deg chamfer", "6mm 135deg drill", [R131], [R149])
  const namedAngle = type != undefined && POINTED_TOOL_TYPES.includes(type) ? angleFromText(base.description) : undefined;
  const tipAngleDeg = explicit.tipAngleDeg ?? stored?.tipAngleDeg
      ?? (namedAngle != undefined && namedAngle >= 1 && namedAngle < 180 ? namedAngle : undefined);
  const taperAngleDeg = explicit.taperAngleDeg ?? stored?.taperAngleDeg;
  return {
    ...base,
    ...(type != undefined ? {type} : {}),
    diameterMm,
    ...(fluteLengthMm != undefined ? {fluteLengthMm} : {}),
    ...(shankDiameterMm != undefined ? {shankDiameterMm} : {}),
    ...(cornerRadiusMm != undefined ? {cornerRadiusMm} : {}),
    ...(flutes != undefined ? {flutes} : {}),
    ...(tipAngleDeg != undefined ? {tipAngleDeg} : {}),
    ...(taperAngleDeg != undefined ? {taperAngleDeg} : {}),
    ...(stored?.material != undefined ? {material: stored.material} : {}),
    ...(stored?.stickoutMm != undefined ? {stickoutMm: stored.stickoutMm} : {}),
    ...(stored?.holderId != undefined ? {holderId: stored.holderId} : {}),
  };
}

function resolveTool(args: Record<string, unknown>, env: PlanEnvironment, previous?: PlanTool): PlanTool {
  const hasNumber = args.toolNumber != undefined;
  const description = text(args.toolDescription, 'toolDescription', 31);
  const explicit: Partial<ToolParams> = {};
  if (args.toolType !== undefined) {
    const t = text(args.toolType, 'toolType', 24);
    if (t) {
      if (t.toUpperCase() == 'PROBE') {
        throw new Error('A touch probe cannot be used for cutting operations.');
      }
      explicit.type = t.toUpperCase();
    }
  }
  if (args.toolDiameterMm !== undefined) explicit.diameterMm = posNum(args.toolDiameterMm, 'toolDiameterMm');
  if (args.toolFluteLengthMm !== undefined) explicit.fluteLengthMm = posNum(args.toolFluteLengthMm, 'toolFluteLengthMm');
  if (args.toolShankDiameterMm !== undefined) explicit.shankDiameterMm = posNum(args.toolShankDiameterMm, 'toolShankDiameterMm');
  if (args.toolCornerRadiusMm !== undefined) explicit.cornerRadiusMm = num(args.toolCornerRadiusMm, 'toolCornerRadiusMm', 0, 500);
  if (args.toolFlutes !== undefined) {
    const f = num(args.toolFlutes, 'toolFlutes', 1, 32);
    if (f != undefined && !Number.isInteger(f)) throw new Error('toolFlutes must be an integer.');
    explicit.flutes = f;
  }
  if (args.toolTipAngleDeg !== undefined) explicit.tipAngleDeg = num(args.toolTipAngleDeg, 'toolTipAngleDeg', 1, 179);
  if (args.toolTaperAngleDeg !== undefined) explicit.taperAngleDeg = num(args.toolTaperAngleDeg, 'toolTaperAngleDeg', 0.01, 89);

  if (hasNumber) {
    const n = typeof args.toolNumber == 'number' ? args.toolNumber : Number(args.toolNumber);
    if (!Number.isInteger(n)) throw new Error('toolNumber must be an integer.');
    if (env.isProbe?.(n)) {
      throw new Error(`T${n} is a touch probe and cannot be used for cutting operations.`);
    }
    const name = env.toolName(n);
    if (name == undefined) {
      throw new Error(`T${n} is not in the tool table. Use a used slot from get_tool_table, or toolDescription for a tool the table lacks.`);
    }
    const stored = env.toolParams?.(n);
    if (stored?.type == 'PROBE') {
      throw new Error(`T${n} is a touch probe and cannot be used for cutting operations.`);
    }
    return finalizeTool(
        {
          number: n,
          description: name,
          diameterMm: stored?.diameterMm ?? diameterFromDescription(name),
          type: stored?.type ?? env.toolType(name),
          missing: false,
        },
        explicit, stored,
    );
  }
  if (description) {
    const descType = env.toolType(description);
    if (descType == 'PROBE') {
      throw new Error('A touch probe cannot be used for cutting operations.');
    }
    return finalizeTool(
        {description, diameterMm: diameterFromDescription(description), type: descType, missing: true},
        explicit,
    );
  }
  if (previous) {
    return {
      ...previous,
      ...(explicit.type !== undefined ? {type: explicit.type} : {}),
      ...(explicit.diameterMm !== undefined ? {diameterMm: explicit.diameterMm} : {}),
      ...(explicit.fluteLengthMm !== undefined ? {fluteLengthMm: explicit.fluteLengthMm} : {}),
      ...(explicit.shankDiameterMm !== undefined ? {shankDiameterMm: explicit.shankDiameterMm} : {}),
      ...(explicit.cornerRadiusMm !== undefined ? {cornerRadiusMm: explicit.cornerRadiusMm} : {}),
      ...(explicit.flutes !== undefined ? {flutes: explicit.flutes} : {}),
      ...(explicit.tipAngleDeg !== undefined ? {tipAngleDeg: explicit.tipAngleDeg} : {}),
      ...(explicit.taperAngleDeg !== undefined ? {taperAngleDeg: explicit.taperAngleDeg} : {}),
    };
  }
  throw new Error('Each operation needs a tool: toolNumber (a used tool-table slot) or toolDescription (a tool the table lacks).');
}

function parseEntryPoint(v: unknown): [number, number] | undefined {
  if (v == undefined) return undefined;
  if (!Array.isArray(v) || v.length != 2) throw new Error('entryPoint must be [x, y] in work mm.');
  const x = typeof v[0] == 'number' ? v[0] : Number(v[0]);
  const y = typeof v[1] == 'number' ? v[1] : Number(v[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 100000 || Math.abs(y) > 100000) {
    throw new Error('entryPoint coordinates must be finite numbers.');
  }
  return [x, y];
}

function parseEntryFaceId(v: unknown, faceCount: number): number | undefined {
  if (v == undefined) return undefined;
  const n = typeof v == 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > faceCount) {
    throw new Error(`entryFaceId #${String(v)} does not exist (the model has ${faceCount} faces).`);
  }
  return n;
}

function parseContourSide(v: unknown): ContourSide | undefined {
  if (v == undefined) return undefined;
  if (typeof v != 'string') throw new Error(`side must be one of: ${CONTOUR_SIDES.join(', ')}.`);
  const s = v.trim().toLowerCase();
  if (!(CONTOUR_SIDES as readonly string[]).includes(s)) {
    throw new Error(`side must be one of: ${CONTOUR_SIDES.join(', ')}.`);
  }
  return s as ContourSide;
}

function parseCutDirection(v: unknown, opType: OperationType): CutDirection | undefined {
  if (v == undefined) return undefined;
  const allowed = opType == 'adaptive' ? CUT_DIRECTIONS : (['climb', 'conventional'] as const);
  if (typeof v != 'string') throw new Error(`cutDirection must be one of: ${allowed.join(', ')}.`);
  const s = v.trim().toLowerCase();
  if (s == 'both' && opType != 'adaptive') {
    throw new Error('cutDirection "both" is only supported for adaptive operations (use climb or conventional).');
  }
  if (!(CUT_DIRECTIONS as readonly string[]).includes(s)) {
    throw new Error(`cutDirection must be one of: ${allowed.join(', ')}.`);
  }
  return s as CutDirection;
}

/** Builds an operation from tool arguments; `base` is the operation being updated, if any. */
function buildOperation(
    args: Record<string, unknown>,
    env: PlanEnvironment,
    id: number,
    setups: CamSetup[],
    base?: PlanOperation,
    planMaterial?: string,
): PlanOperation {
  const model = env.model!;
  const typeArg = args.type ?? base?.type;
  if (!OPERATION_TYPES.some(o => o.value == typeArg)) {
    throw new Error(`type must be one of: ${OPERATION_TYPES.map(o => o.value).join(', ')}.`);
  }
  const name = text(args.name, 'name') ?? base?.name ?? operationTypeLabel(String(typeArg));
  if (!base && args.setup == undefined && setups.length > 1) {
    // with several setups every new operation names its setup ([R196])
    throw new Error(`setup is required: the plan has ${setups.length} setups (${setups.map(s => s.name).join(', ')}).`);
  }
  const setupName = text(args.setup, 'setup', 60) ?? base?.setup ?? setups[0].name;
  if (!setups.some(s => s.name == setupName)) {
    throw new Error(`Setup "${setupName}" does not exist (available: ${setups.map(s => s.name).join(', ')}). Create it with set_setup first.`);
  }
  const opType = typeArg as OperationType;
  const pick = <T>(key: string, parsed: T | undefined, prev: T | undefined): T | undefined =>
      args[key] !== undefined ? parsed : prev;
  const usesStepover = opType != 'contour' && opType != 'chamfer' && opType != 'drill' && opType != 'spot_drill'
      && opType != 'ream' && opType != 'engrave';
  const usesStepdown = opType != 'drill' && opType != 'spot_drill' && opType != 'chamfer' && opType != 'ream'
      && opType != 'tap';
  const usesSide = opType != 'chamfer' && opType != 'face' && opType != 'drill' && opType != 'spot_drill'
      && opType != 'bore' && opType != 'ream' && opType != 'engrave' && opType != 'surface_3d';
  const usesCutDir = opType != 'drill' && opType != 'spot_drill' && opType != 'ream' && opType != 'engrave';
  const prevCutDir = base?.cutDirection == 'both' && opType != 'adaptive' ? undefined : base?.cutDirection;
  const tool = resolveTool(args, env, base?.tool);
  const autoFeeds = !base && env.machineProfile
      ? suggestFeedsSpeeds(env.machineProfile, {
          materialName: planMaterial,
          tool: {
            type: tool.type,
            diameterMm: tool.diameterMm,
            fluteLengthMm: tool.fluteLengthMm,
            flutes: tool.flutes,
            material: tool.material,
          },
          opType,
        })
      : undefined;
  const parsedDepth = pick('depthMm', num(args.depthMm, 'depthMm', 0, 10000), base?.depthMm);
  const autoStepdown = usesStepdown && autoFeeds && (parsedDepth == undefined || parsedDepth > autoFeeds.stepdownMm)
      ? autoFeeds.stepdownMm : undefined;
  return {
    id,
    name,
    type: opType,
    setup: setupName,
    tool,
    faceIds: args.faceIds !== undefined ? ids(args.faceIds, 'faceIds', model.faces.length, 'Face') : base?.faceIds ?? [],
    edgeIds: args.edgeIds !== undefined ? ids(args.edgeIds, 'edgeIds', model.edges.length, 'Edge') : base?.edgeIds ?? [],
    side: usesSide ? pick('side', parseContourSide(args.side), base?.side) : undefined,
    cutDirection: usesCutDir ? pick('cutDirection', parseCutDirection(args.cutDirection, opType), prevCutDir) : undefined,
    entryPoint: pick('entryPoint', parseEntryPoint(args.entryPoint), base?.entryPoint),
    entryFaceId: pick('entryFaceId', parseEntryFaceId(args.entryFaceId, model.faces.length), base?.entryFaceId),
    depthMm: parsedDepth,
    stepdownMm: pick('stepdownMm', num(args.stepdownMm, 'stepdownMm', 0, 1000), base?.stepdownMm ?? autoStepdown),
    stepoverPercent: usesStepover ? pick('stepoverPercent', num(args.stepoverPercent, 'stepoverPercent', 1, 100), base?.stepoverPercent ?? autoFeeds?.stepoverPct) : undefined,
    stockToLeaveMm: pick('stockToLeaveMm', num(args.stockToLeaveMm, 'stockToLeaveMm', 0, 100), base?.stockToLeaveMm),
    toleranceMm: pick('toleranceMm', num(args.toleranceMm, 'toleranceMm', 0.001, 5), base?.toleranceMm),
    chamferWidthMm: opType == 'chamfer' ? pick('chamferWidthMm', num(args.chamferWidthMm, 'chamferWidthMm', 0.01, 100), base?.chamferWidthMm) : undefined,
    extraDepthMm: opType == 'chamfer' ? pick('extraDepthMm', num(args.extraDepthMm, 'extraDepthMm', 0, 10), base?.extraDepthMm) : undefined,
    peckDepthMm: opType == 'drill' ? pick('peckDepthMm', num(args.peckDepthMm, 'peckDepthMm', 0.05, 1000), base?.peckDepthMm ?? autoFeeds?.peckDepthMm) : undefined,
    startZ: opType == 'drill' || opType == 'spot_drill' ? pick('startZ', num(args.startZ, 'startZ', -10000, 10000), base?.startZ) : undefined,
    threadPitchMm: opType == 'thread_mill' ? pick('threadPitchMm', num(args.threadPitchMm, 'threadPitchMm', 0.1, 25), base?.threadPitchMm) : undefined,
    threadMajorDiameterMm: opType == 'thread_mill' ? pick('threadMajorDiameterMm', num(args.threadMajorDiameterMm, 'threadMajorDiameterMm', 0.5, 500), base?.threadMajorDiameterMm) : undefined,
    threadHand: opType == 'thread_mill' ? pick('threadHand', parseThreadHand(args.threadHand), base?.threadHand) : undefined,
    threadDirection: opType == 'thread_mill' ? pick('threadDirection', parseThreadDirection(args.threadDirection), base?.threadDirection) : undefined,
    surfaceAngleDeg: opType == 'surface_3d' ? pick('surfaceAngleDeg', num(args.surfaceAngleDeg, 'surfaceAngleDeg', -360, 360), base?.surfaceAngleDeg) : undefined,
    keepToolDown: pick('keepToolDown', parseBool(args.keepToolDown, 'keepToolDown'), base?.keepToolDown),
    restMachining: pick('restMachining', parseBool(args.restMachining, 'restMachining'), base?.restMachining),
    cornerPeel: opType == 'slot' ? pick('cornerPeel', parseBool(args.cornerPeel, 'cornerPeel'), base?.cornerPeel) : undefined,
    finishPass: opType == 'adaptive' ? pick('finishPass', parseBool(args.finishPass, 'finishPass'), base?.finishPass) : undefined,
    feedOptimize: pick('feedOptimize', parseBool(args.feedOptimize, 'feedOptimize'), base?.feedOptimize),
    feedOptTarget: pick('feedOptTarget', parseFeedOptTarget(args.feedOptTarget), base?.feedOptTarget),
    feedOptTargetW: pick('feedOptTargetW', num(args.feedOptTargetW, 'feedOptTargetW', 0.1, 100000), base?.feedOptTargetW),
    feedOptMinPercent: pick('feedOptMinPercent', num(args.feedOptMinPercent, 'feedOptMinPercent', 5, 100), base?.feedOptMinPercent),
    feedOptMaxPercent: pick('feedOptMaxPercent', num(args.feedOptMaxPercent, 'feedOptMaxPercent', 100, 300), base?.feedOptMaxPercent),
    spindleRpm: pick('spindleRpm', num(args.spindleRpm, 'spindleRpm', 0, 100000), base?.spindleRpm ?? autoFeeds?.spindleRpm),
    feedMmPerMin: pick('feedMmPerMin', num(args.feedMmPerMin, 'feedMmPerMin', 0, 100000), base?.feedMmPerMin ?? autoFeeds?.feedMmPerMin),
    notes: pick('notes', text(args.notes, 'notes', 500), base?.notes),
    // targets lost in a model change stay listed until the targets are set again ([R246])
    unresolvedRefs: args.faceIds !== undefined || args.edgeIds !== undefined || args.entryFaceId !== undefined
        ? undefined : base?.unresolvedRefs,
  };
}

function parseFeedOptTarget(v: unknown): 'median' | 'p75' | undefined {
  if (v == undefined) return undefined;
  const s = typeof v == 'string' ? v.trim().toLowerCase() : '';
  if (s != 'median' && s != 'p75') throw new Error('feedOptTarget must be "median" or "p75".');
  return s;
}

function parseThreadHand(v: unknown): 'right' | 'left' | undefined {
  if (v == undefined) return undefined;
  if (typeof v != 'string') throw new Error('threadHand must be "right" or "left".');
  const s = v.trim().toLowerCase();
  if (s != 'right' && s != 'left') throw new Error('threadHand must be "right" or "left".');
  return s;
}

function parseThreadDirection(v: unknown): 'bottom_up' | 'top_down' | undefined {
  if (v == undefined) return undefined;
  if (typeof v != 'string') throw new Error('threadDirection must be "bottom_up" or "top_down".');
  const s = v.trim().toLowerCase();
  if (s != 'bottom_up' && s != 'top_down') throw new Error('threadDirection must be "bottom_up" or "top_down".');
  return s;
}

function parseBool(v: unknown, field: string): boolean | undefined {
  if (v == undefined) return undefined;
  if (typeof v == 'boolean') return v;
  if (v === 'true' || v === 'false') return v === 'true';
  throw new Error(`${field} must be true or false.`);
}

function guard(fn: () => PlanResult): PlanResult {
  try {
    return fn();
  } catch (e) {
    return {ok: false, error: e instanceof Error ? e.message : String(e)};
  }
}

function needModel(env: PlanEnvironment) {
  if (!env.model) throw new Error('No STEP model is loaded: open one before planning.');
}

/**
 * The 1-based number of an operation within its setup ([R108]): plan order filtered to the op's
 * setup, restarting at 1 on every setup. `undefined` when the id is not in `ops`.
 */
export function setupOpNumber(ops: readonly PlanOperation[], id: number): number | undefined {
  const op = ops.find(o => o.id == id);
  if (!op) return undefined;
  return ops.filter(o => o.setup == op.setup).findIndex(o => o.id == id) + 1;
}

/** The setup a plan edit works in ([R107]): the call's `setup`, else the active one, else the first. */
function editSetupName(plan: MachiningPlan, args: Record<string, unknown>, activeSetupName?: string): string {
  const named = typeof args.setup == 'string' && args.setup.trim() ? args.setup.trim() : undefined;
  return named ?? (activeSetupName && plan.setups.some(s => s.name == activeSetupName) ? activeSetupName : plan.setups[0]?.name ?? '');
}

function find(plan: MachiningPlan, id: unknown): number {
  const n = typeof id == 'number' ? id : Number(id);
  const i = plan.operations.findIndex(o => o.id == n);
  if (i < 0) throw new Error(`Operation id ${String(id)} is not in the plan (ids: ${plan.operations.map(o => o.id).join(', ') || 'none'}).`);
  return i;
}

const STOCK_IS_SHARED = 'The stock (shape, size, margins) is shared by all setups: set it with set_stock; use stockNote for a free-text note.';

/** Replaces the whole plan (all or nothing), preserving the stock and configured setups. */
export function setPlan(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    if (args.stock !== undefined) throw new Error(STOCK_IS_SHARED);
    const setups = plan.setups.length > 0 ? plan.setups : [defaultSetup()];
    const ops = args.operations ?? [];
    if (!Array.isArray(ops)) throw new Error('operations must be an array.');
    if (ops.length > MAX_OPERATIONS) throw new Error(`A plan has at most ${MAX_OPERATIONS} operations.`);
    const planMaterial = text(args.material, 'material') ?? plan.material;
    const operations = ops.map((o, i) => {
      if (!o || typeof o != 'object') throw new Error(`Operation ${i + 1} must be an object.`);
      try {
        return buildOperation(o as Record<string, unknown>, env, i + 1, setups, undefined, planMaterial);
      } catch (e) {
        throw new Error(`Operation ${i + 1}: ${e instanceof Error ? e.message : e}`);
      }
    });
    return {
      ok: true,
      plan: {
        name: text(args.name, 'name') ?? '',
        material: text(args.material, 'material'),
        stockNote: text(args.stockNote, 'stockNote'),
        notes: text(args.notes, 'notes', 500),
        stock: plan.stock,
        setups,
        operations,
        nextId: operations.length + 1,
      },
    };
  });
}

export function updatePlanInfo(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    const next = {...plan};
    if (args.name !== undefined) next.name = text(args.name, 'name') ?? '';
    if (args.material !== undefined) next.material = text(args.material, 'material');
    if (args.stock !== undefined) throw new Error(STOCK_IS_SHARED);
    if (args.stockNote !== undefined) next.stockNote = text(args.stockNote, 'stockNote');
    if (args.notes !== undefined) next.notes = text(args.notes, 'notes', 500);
    return {ok: true, plan: next};
  });
}

export function addOperation(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    if (plan.operations.length >= MAX_OPERATIONS) throw new Error(`A plan has at most ${MAX_OPERATIONS} operations.`);
    const setups = plan.setups.length > 0 ? plan.setups : [defaultSetup()];
    const op = buildOperation(args, env, plan.nextId, setups, undefined, plan.material);
    // the position is within the op's setup ([R107]); the global plan order is kept internally
    const same = plan.operations.filter(o => o.setup == op.setup);
    const p = num(args.position, 'position', 1, same.length + 1);
    if (p != undefined && !Number.isInteger(p)) throw new Error('position must be an integer.');
    // no position: the end of the plan (also the end of its setup)
    const at = p == undefined || same.length == 0 ? plan.operations.length
        : p <= same.length ? plan.operations.indexOf(same[p - 1]) : plan.operations.indexOf(same[same.length - 1]) + 1;
    const operations = [...plan.operations];
    operations.splice(at, 0, op);
    return {ok: true, plan: {...plan, setups, operations, nextId: plan.nextId + 1}, operation: op};
  });
}

/** Recomputes RPM, feed, stepdown, stepover/peck for every operation from the machine profile ([R271]). */
export function applyMachineFeedsToPlan(plan: MachiningPlan, profile: MachineCuttingProfile): MachiningPlan {
  const operations = plan.operations.map(op => {
    const bp = op.tool.boundParams;
    const s = suggestFeedsSpeeds(profile, {
      materialName: plan.material,
      tool: {
        type: bp?.type ?? op.tool.type,
        diameterMm: bp?.diameterMm ?? op.tool.diameterMm,
        fluteLengthMm: bp?.fluteLengthMm ?? op.tool.fluteLengthMm,
        flutes: bp?.flutes ?? op.tool.flutes,
        material: bp?.material ?? op.tool.material,
      },
      opType: op.type,
    });
    const usesStepover = op.type != 'contour' && op.type != 'chamfer' && op.type != 'drill'
        && op.type != 'spot_drill' && op.type != 'ream' && op.type != 'engrave';
    const usesStepdown = op.type != 'drill' && op.type != 'spot_drill' && op.type != 'chamfer'
        && op.type != 'ream' && op.type != 'tap';
    return {
      ...op,
      spindleRpm: s.spindleRpm,
      feedMmPerMin: s.feedMmPerMin,
      ...(usesStepdown ? {stepdownMm: s.stepdownMm} : {}),
      ...(usesStepover ? {stepoverPercent: s.stepoverPct} : {}),
      ...(op.type == 'drill' && s.peckDepthMm != undefined ? {peckDepthMm: s.peckDepthMm} : {}),
    };
  });
  return {...plan, operations};
}

export function updateOperation(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    const setups = plan.setups.length > 0 ? plan.setups : [defaultSetup()];
    const i = find(plan, args.id);
    const op = buildOperation(args, env, plan.operations[i].id, setups, plan.operations[i]);
    const operations = [...plan.operations];
    operations[i] = op;
    return {ok: true, plan: {...plan, setups, operations}, operation: op};
  });
}

export function removeOperation(plan: MachiningPlan, args: Record<string, unknown>): PlanResult {
  return guard(() => {
    const i = find(plan, args.id);
    return {ok: true, plan: {...plan, operations: plan.operations.filter((_, k) => k != i)}};
  });
}

/** Moves an operation to a 1-based position within its own setup ([R107]); never across setups. */
export function moveOperation(plan: MachiningPlan, args: Record<string, unknown>): PlanResult {
  return guard(() => {
    const i = find(plan, args.id);
    const op = plan.operations[i];
    const named = typeof args.setup == 'string' && args.setup.trim() ? args.setup.trim() : undefined;
    if (named != undefined && named != op.setup) {
      throw new Error(`Operation id ${op.id} is in ${op.setup}, not ${named}: move_operation moves within its setup (use update_operation setup to change it).`);
    }
    const count = plan.operations.filter(o => o.setup == op.setup).length;
    const p = num(args.position, 'position', 1, count);
    if (p == undefined || !Number.isInteger(p)) throw new Error('position must be an integer.');
    const operations = [...plan.operations];
    operations.splice(i, 1);
    const rest = operations.filter(o => o.setup == op.setup);
    const at = rest.length == 0 ? i
        : p <= rest.length ? operations.indexOf(rest[p - 1]) : operations.indexOf(rest[rest.length - 1]) + 1;
    operations.splice(at, 0, op);
    return {ok: true, plan: {...plan, operations}, operation: op};
  });
}

/** The distinct tools the plan needs, in order of first use. */
export function requiredTools(plan: MachiningPlan): PlanTool[] {
  const seen = new Map<string, PlanTool>();
  for (const op of plan.operations) {
    const key = op.tool.number != undefined ? `T${op.tool.number}` : `new:${op.tool.description.toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, op.tool);
  }
  return [...seen.values()];
}

function parseUpAxis(v: unknown): UpAxis {
  if (typeof v != 'string') throw new Error(`upAxis must be one of: ${UP_AXES.join(', ')}.`);
  const s = v.trim().replace(/\u2212/g, '-').toUpperCase();
  if (!(UP_AXES as readonly string[]).includes(s)) {
    throw new Error(`upAxis must be one of: ${UP_AXES.join(', ')}.`);
  }
  return s as UpAxis;
}

function parseRotationDeg(v: unknown): RotationDeg {
  const n = typeof v == 'number' ? v : Number(v);
  if (!(ROTATION_DEGS as readonly number[]).includes(n)) {
    throw new Error(`rotationDeg must be one of: ${ROTATION_DEGS.join(', ')}.`);
  }
  return n as RotationDeg;
}

function parseTiltAxis(v: unknown): TiltAxis {
  const s = typeof v == 'string' ? v.trim().replace(/^[+]/, '').toUpperCase() : '';
  if (!(TILT_AXES as readonly string[]).includes(s)) {
    throw new Error(`tiltAxis must be one of: ${TILT_AXES.join(', ')}.`);
  }
  return s as TiltAxis;
}

/** Tilt in degrees: any finite number from −45 to 45 ([R179]). */
export function parseTiltDeg(v: unknown): number {
  const n = typeof v == 'number' ? v : typeof v == 'string' && v.trim() ? Number(v.replace(/\u00b0/g, '').replace(/\u2212/g, '-')) : NaN;
  if (!Number.isFinite(n) || Math.abs(n) > MAX_TILT_DEG) {
    throw new Error(`tiltDeg must be a number from -${MAX_TILT_DEG} to ${MAX_TILT_DEG} degrees.`);
  }
  return n == 0 ? 0 : n;
}

function parseStockShape(v: unknown): StockShape {
  if (typeof v != 'string') throw new Error(`shape must be one of: ${STOCK_SHAPES.join(', ')}.`);
  const s = v.trim().toLowerCase();
  if (!(STOCK_SHAPES as readonly string[]).includes(s)) {
    throw new Error(`shape must be one of: ${STOCK_SHAPES.join(', ')}.`);
  }
  return s as StockShape;
}

function parseStockMode(v: unknown): StockMode {
  if (typeof v != 'string') throw new Error(`mode must be one of: ${STOCK_MODES.join(', ')}.`);
  const s = v.trim().toLowerCase();
  if (!(STOCK_MODES as readonly string[]).includes(s)) {
    throw new Error(`mode must be one of: ${STOCK_MODES.join(', ')}.`);
  }
  return s as StockMode;
}

/** Stock axis: a signed model axis; a bare `X`/`Y`/`Z` means `+` ([R188]). */
function parseStockAxis(v: unknown): UpAxis {
  const s = typeof v == 'string' ? v.trim().replace(/\u2212/g, '-').toUpperCase() : '';
  const axis = /^[XYZ]$/.test(s) ? `+${s}` : s;
  if (!(UP_AXES as readonly string[]).includes(axis)) {
    throw new Error(`axis must be one of: X, Y, Z, ${UP_AXES.join(', ')}.`);
  }
  return axis as UpAxis;
}

/** set_setup arguments that belong to the shared stock ([R196]). */
const SETUP_STOCK_ARGS = ['stock', 'stockShape', 'stockMode', 'marginSideMm', 'marginTopMm', 'marginBottomMm',
  'lengthMm', 'widthMm', 'diameterMm', 'innerDiameterMm', 'heightMm'];

/**
 * Replaces the plan's stock with `stock`: round stock puts every setup's XY origin at `centre`
 * ([R110]); refused when a setup's origin references would no longer solve ([R183]).
 */
export function withStock(plan: MachiningPlan, stock: CamStock, model: StepModel | undefined): MachiningPlan {
  const round = isRoundStock(stock.shape);
  const setups = plan.setups.map(s => round && s.originXY != 'centre' ? {...s, originXY: 'centre' as OriginXY} : s);
  if (model) {
    for (const s of setups) {
      const err = s.originRefs ? evaluateSetup(s, model, stock).originRefError : undefined;
      if (err) throw new Error(`${s.name}'s origin references no longer solve with this stock: ${err}`);
    }
  }
  return {...plan, stock, setups};
}

/** Sets the plan's shared stock ([R188], [R196]): shape, axis, auto or fixed size, margins. */
export function setStock(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    const model = env.model!;
    const st: CamStock = {...plan.stock};
    const shape = args.shape ?? args.stockShape;
    const mode = args.mode ?? args.stockMode;
    if (shape !== undefined) st.shape = parseStockShape(shape);
    if (mode !== undefined) st.mode = parseStockMode(mode);
    if (args.axis !== undefined) st.axis = parseStockAxis(args.axis);
    if (args.marginSideMm !== undefined) st.marginSideMm = num(args.marginSideMm, 'marginSideMm', 0, 10000)!;
    if (args.marginTopMm !== undefined) st.marginTopMm = num(args.marginTopMm, 'marginTopMm', 0, 10000)!;
    if (args.marginBottomMm !== undefined) st.marginBottomMm = num(args.marginBottomMm, 'marginBottomMm', 0, 10000)!;
    let gaveFixedDim = false;
    for (const k of ['lengthMm', 'widthMm', 'diameterMm', 'innerDiameterMm', 'heightMm'] as const) {
      if (args[k] !== undefined) {
        st[k] = posNum(args[k], k);
        gaveFixedDim = true;
      }
    }
    if (gaveFixedDim && mode === undefined) st.mode = 'fixed';
    if (st.shape == 'tube' && st.innerDiameterMm != undefined && st.mode == 'fixed') {
      const outerDia = st.diameterMm ?? evaluateStock({...st, innerDiameterMm: undefined}, model).diameter!;
      if (st.innerDiameterMm >= outerDia) {
        throw new Error(`innerDiameterMm (${st.innerDiameterMm}) must be smaller than outer diameter (${Math.round(outerDia * 100) / 100} mm).`);
      }
    }
    return {ok: true, plan: withStock(plan, st, model)};
  });
}

function parseOriginXY(v: unknown): OriginXY {
  if (typeof v != 'string') throw new Error(`xy must be one of: ${ORIGIN_XY_OPTIONS.join(', ')}.`);
  let s = v.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-corner$/, '');
  if (s == 'center' || s == 'middle') s = 'centre';
  // Edge-centre aliases: 'back-centre', 'centre-back', 'back-edge', 'back-edge-centre', ... ([R110]).
  const edge = /^(?:(?:centre|center|middle|mid)-(?:of-)?(?:the-)?)?(back|front|left|right)(?:-edge)?(?:-(?:centre|center|middle|mid))?(?:-edge)?$/.exec(s);
  if (edge) s = edge[1];
  if (!(ORIGIN_XY_OPTIONS as readonly string[]).includes(s)) {
    throw new Error(`xy must be one of: ${ORIGIN_XY_OPTIONS.join(', ')}.`);
  }
  return s as OriginXY;
}

function parseOriginZ(v: unknown): OriginZ {
  if (typeof v != 'string') throw new Error(`z must be one of: ${ORIGIN_Z_OPTIONS.join(', ')}.`);
  const s = v.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!(ORIGIN_Z_OPTIONS as readonly string[]).includes(s)) {
    throw new Error(`z must be one of: ${ORIGIN_Z_OPTIONS.join(', ')}.`);
  }
  return s as OriginZ;
}

function posNum(v: unknown, field: string): number {
  const n = typeof v == 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 10000) {
    throw new Error(`${field} must be a number greater than 0 and at most 10000.`);
  }
  return n;
}

/** Creates or updates a setup by name ([R109], [R110], [R112], [R113]). */
export function setSetup(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  return guard(() => {
    needModel(env);
    const model = env.model!;
    const name = text(args.name, 'name', 60);
    if (!name) throw new Error('Setup name is required.');
    const stockArgs = SETUP_STOCK_ARGS.filter(k => args[k] !== undefined);
    if (stockArgs.length > 0) {
      throw new Error(`set_setup does not take stock parameters (${stockArgs.join(', ')}): the stock is shared by all setups; set it with set_stock.`);
    }

    const setups = plan.setups.length > 0 ? [...plan.setups] : [defaultSetup()];
    const existingIdx = setups.findIndex(s => s.name == name);
    if (existingIdx < 0 && setups.length >= MAX_SETUPS) throw new Error(TOO_MANY_SETUPS);
    const base = existingIdx >= 0 ? cloneSetup(setups[existingIdx], name) : defaultSetup(name);
    // every setup uses G54 ([R110], [D18]); a supplied wcs is ignored

    const hasUpAxis = args.upAxis !== undefined || args.up !== undefined;
    const hasUpFace = args.upFaceId !== undefined;
    if (hasUpAxis && hasUpFace) {
      throw new Error('Specify either upAxis or upFaceId, not both.');
    }
    if (hasUpAxis || hasUpFace) clearSetupReview(base, 'up');  // set again ([R246])
    if (args.holding !== undefined) clearSetupReview(base, 'clamp');
    if (hasUpAxis) {
      base.up = {kind: 'axis', axis: parseUpAxis(args.upAxis ?? args.up)};
    } else if (hasUpFace) {
      const fid = typeof args.upFaceId == 'number' ? args.upFaceId : Number(args.upFaceId);
      if (!Number.isInteger(fid) || fid < 1 || fid > model.faces.length) {
        throw new Error(`Face #${String(args.upFaceId)} does not exist (the model has ${model.faces.length} faces).`);
      }
      const face = model.faces[fid - 1];
      if (!face.planar || !face.normal) {
        throw new Error(`Face #${fid} is not planar (${face.surfaceType}); choose a planar face for up.`);
      }
      base.up = {kind: 'face', faceId: fid};
    }

    if (args.rotationDeg !== undefined) base.rotationDeg = parseRotationDeg(args.rotationDeg);

    if (args.tiltAxis !== undefined || args.tiltDeg !== undefined) {
      const deg = args.tiltDeg !== undefined ? parseTiltDeg(args.tiltDeg) : tiltDeg(base);
      const axis = args.tiltAxis !== undefined ? parseTiltAxis(args.tiltAxis) : base.tilt?.axis;
      if (axis == undefined && deg != 0) throw new Error('tiltAxis (X or Y) is required with a non-zero tiltDeg.');
      base.tilt = {axis: axis ?? 'X', deg};
    }

    if (args.originXY !== undefined || args.xy !== undefined) {
      const xy = parseOriginXY(args.originXY ?? args.xy);
      if (isRoundStock(plan.stock.shape) && xy != 'centre') {
        throw new Error(`${plan.stock.shape == 'tube' ? 'Tube' : 'Cylinder'} stock origin must be "centre" (corners and edge centres are only available for box stock).`);
      }
      base.originXY = xy;
    }

    if (args.originZ !== undefined || args.z !== undefined) {
      if (base.up.kind == 'face') {
        throw new Error(`Z0 is fixed to Face #${base.up.faceId} while that face defines up.`);
      }
      base.originZ = parseOriginZ(args.originZ ?? args.z);
    }

    if (base.originRefs) {
      // a change must not leave the setup's origin references unsolvable ([R183])
      const err = evaluateSetup(base, model, plan.stock).originRefError;
      if (err) {
        throw new Error(`The origin references no longer solve after this change: ${err} Clear them (set_origin clearRefs) or set new ones first.`);
      }
    }
    // workholding ([R191]): validated against the setup as changed; null clears it
    if (args.holding !== undefined) {
      if (args.holding === null || (typeof args.holding == 'object' && (args.holding as Record<string, unknown>).kind == 'none')) delete base.holding;
      else base.holding = parseAgentHolding(args.holding, model, getFixtures());
    }
    if (base.holding) {
      const err = holdingError(base, model, evaluateSetup(base, model, plan.stock));
      if (err) {
        throw new Error(args.holding !== undefined ? err
            : `The holding no longer fits after this change: ${err} Pass a new holding (or holding: null) with the change.`);
      }
    }
    if (existingIdx >= 0) {
      setups[existingIdx] = base;
    } else {
      setups.push(base);
    }
    return {ok: true, plan: {...plan, setups}, setup: setups[existingIdx >= 0 ? existingIdx : setups.length - 1]};
  });
}

/** Moves the work origin (XY corner/centre and/or Z) of a setup ([R110], [R112]). */
export function setOrigin(
    plan: MachiningPlan,
    args: Record<string, unknown>,
    env: PlanEnvironment,
    defaultSetupName?: string,
): PlanResult {
  return guard(() => {
    needModel(env);
    const setups = plan.setups.length > 0 ? [...plan.setups] : [defaultSetup()];
    const name = text(args.setup ?? args.name, 'setup', 60) ?? defaultSetupName ?? setups[0].name;
    const idx = setups.findIndex(s => s.name == name);
    if (idx < 0) {
      throw new Error(`Setup "${name}" does not exist (available: ${setups.map(s => s.name).join(', ')}).`);
    }
    const rawXY = args.xy ?? args.originXY;
    const rawZ = args.z ?? args.originZ;
    const hasRefs = args.refs !== undefined && args.refs !== null;
    const clearRefs = args.clearRefs === true;
    const hasOffset = args.offsetMm !== undefined && args.offsetMm !== null;
    if (rawXY === undefined && rawZ === undefined && !hasRefs && !clearRefs && !hasOffset && args.reason === undefined) {
      throw new Error('Specify xy and/or z, or origin refs (or clearRefs).');
    }
    if (hasRefs && clearRefs) throw new Error('Specify refs or clearRefs, not both.');
    const next = cloneSetup(setups[idx], setups[idx].name);
    // origin references ([R182], [R184])
    if (clearRefs || hasRefs) clearSetupReview(next, 'origin');  // set again ([R246])
    if (clearRefs) {
      delete next.originRefs;
    } else if (hasRefs) {
      const offsetMm = parseOffset(args.offsetMm);
      const reason = cleanReason(args.reason);
      next.originRefs = {refs: parseAgentRefs(args.refs), ...(offsetMm ? {offsetMm} : {}), ...(reason ? {reason} : {})};
    } else if (hasOffset || args.reason !== undefined) {
      if (!next.originRefs) throw new Error('offsetMm and reason apply to origin refs; pass refs too.');
      const offsetMm = hasOffset ? parseOffset(args.offsetMm) : next.originRefs.offsetMm;
      const reason = args.reason !== undefined ? cleanReason(args.reason) : next.originRefs.reason;
      next.originRefs = {refs: next.originRefs.refs, ...(offsetMm ? {offsetMm} : {}), ...(reason ? {reason} : {})};
    }
    if (rawXY !== undefined) {
      const xy = parseOriginXY(rawXY);
      if (isRoundStock(plan.stock.shape) && xy != 'centre') {
        throw new Error(`${plan.stock.shape == 'tube' ? 'Tube' : 'Cylinder'} stock origin must be "centre" (corners and edge centres are only available for box stock).`);
      }
      next.originXY = xy;
    }
    if (rawZ !== undefined) {
      if (next.up.kind == 'face') {
        throw new Error(`Z0 is fixed to Face #${next.up.faceId} while that face defines up.`);
      }
      next.originZ = parseOriginZ(rawZ);
    }
    if (next.originRefs) {
      const err = evaluateSetup(next, env.model!, plan.stock).originRefError;
      if (err) throw new Error(err);
    }
    setups[idx] = next;
    return {ok: true, plan: {...plan, setups}, setup: next};
  });
}

/** Removes a setup if it is not the last one and no operation uses it ([R112]). */
export function removeSetup(plan: MachiningPlan, args: Record<string, unknown>): PlanResult {
  return guard(() => {
    const name = text(args.name ?? args.setup, 'name', 60);
    if (!name) throw new Error('Setup name is required.');
    const idx = plan.setups.findIndex(s => s.name == name);
    if (idx < 0) {
      throw new Error(`Setup "${name}" does not exist (available: ${plan.setups.map(s => s.name).join(', ')}).`);
    }
    if (plan.setups.length <= 1) {
      throw new Error('Cannot remove the last setup.');
    }
    if (plan.operations.some(op => op.setup == name)) {
      throw new Error(`Setup "${name}" is used by one or more operations.`);
    }
    return {ok: true, plan: {...plan, setups: plan.setups.filter((_, k) => k != idx)}};
  });
}

/** Copies a setup under the next available name ("Setup 2", "Setup 3", ...) for the Setup UI ([R114]). */
export function addSetupCopy(plan: MachiningPlan, sourceName: string): PlanResult {
  return guard(() => {
    const setups = plan.setups.length > 0 ? [...plan.setups] : [defaultSetup()];
    if (setups.length >= MAX_SETUPS) throw new Error(TOO_MANY_SETUPS);
    const src = setups.find(s => s.name == sourceName) ?? setups[0];
    let n = setups.length + 1;
    while (setups.some(s => s.name == `Setup ${n}`)) n++;
    setups.push(cloneSetup(src, `Setup ${n}`));
    return {ok: true, plan: {...plan, setups}, setup: setups[setups.length - 1]};
  });
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const rVec = (v: [number, number, number]) => [r3(v[0]), r3(v[1]), r3(v[2])];

/** The shared stock as the agent sees it ([R188], [R196]): settings plus its resolved size. */
export function stockForAgent(stock: CamStock, model: StepModel | undefined) {
  const out: Record<string, unknown> = {
    shape: stock.shape,
    mode: stock.mode,
    axis: stock.axis,
    marginSideMm: stock.marginSideMm,
    marginTopMm: stock.marginTopMm,
    marginBottomMm: stock.marginBottomMm,
    ...(stock.mode == 'fixed' ? {
      ...(stock.lengthMm != undefined ? {lengthMm: stock.lengthMm} : {}),
      ...(stock.widthMm != undefined ? {widthMm: stock.widthMm} : {}),
      ...(stock.diameterMm != undefined ? {diameterMm: stock.diameterMm} : {}),
      ...(stock.innerDiameterMm != undefined ? {innerDiameterMm: stock.innerDiameterMm} : {}),
      ...(stock.heightMm != undefined ? {heightMm: stock.heightMm} : {}),
    } : {}),
  };
  if (model) {
    const es = evaluateStock(stock, model);
    out.computedMm = stock.shape == 'tube'
        ? {outerDiameterMm: r3(es.diameter!), innerDiameterMm: r3(es.innerDiameter!), heightMm: r3(es.height)}
        : stock.shape == 'cylinder'
            ? {diameterMm: r3(es.diameter!), heightMm: r3(es.height)}
            : {lengthMm: r3(es.size[0]), widthMm: r3(es.size[1]), heightMm: r3(es.size[2])};
    out.modelBoundsMm = {min: rVec(es.modelBounds.min), max: rVec(es.modelBounds.max)};
  }
  return out;
}

/** One-line stock text for summaries, e.g. `box along +Z, auto (margins side 0, top 1, bottom 0 mm), 40 × 20 × 11 mm`. */
export function describeStock(stock: CamStock, model: StepModel | undefined): string {
  const how = stock.mode == 'auto'
      ? `auto (margins side ${stock.marginSideMm}, top ${stock.marginTopMm}, bottom ${stock.marginBottomMm} mm)`
      : 'fixed';
  let size = '';
  if (model) {
    const es = evaluateStock(stock, model);
    const f = (n: number) => String(r3(n));
    size = stock.shape == 'tube' ? `, OD \u00d8${f(es.diameter!)} / ID \u00d8${f(es.innerDiameter!)} \u00d7 ${f(es.height)} mm`
        : stock.shape == 'cylinder' ? `, \u00d8${f(es.diameter!)} \u00d7 ${f(es.height)} mm`
            : `, ${f(es.size[0])} \u00d7 ${f(es.size[1])} \u00d7 ${f(es.size[2])} mm`;
  }
  return `${stock.shape} along ${stock.axis}, ${how}${size}`;
}

export function setupForAgent(setup: CamSetup, model: StepModel | undefined, stock: CamStock) {
  const round = isRoundStock(stock.shape);
  const base: Record<string, unknown> = {
    name: setup.name,
    up: describeUp(setup),
    upAxis: setup.up.kind == 'axis' ? setup.up.axis : null,
    upFaceId: setup.up.kind == 'face' ? setup.up.faceId : null,
    rotationDeg: setup.rotationDeg,
    tiltAxis: tiltDeg(setup) != 0 ? setup.tilt!.axis : null,
    tiltDeg: tiltDeg(setup),
    orientation: describeOrientation(setup),
    originXY: round ? 'centre' : setup.originXY,
    originZ: setup.up.kind == 'face' ? `Face #${setup.up.faceId}` : setup.originZ,
    zeroAt: describeOrigin(setup, stock.shape),
    holding: holdingForAgent(setup, undefined, undefined, getFixture),
  };
  if (model) {
    const ev = evaluateSetup(setup, model, stock);
    // the shared stock turned into this setup: its bounding box in work coordinates ([R189])
    base.placedStock = {
      shapeInSetup: ev.stockShape,
      sizeMm: rVec(ev.stockSize),
      ...(ev.stockDiameter != undefined ? {diameterMm: r3(ev.stockDiameter)} : {}),
      ...(ev.stockInnerDiameter != undefined ? {innerDiameterMm: r3(ev.stockInnerDiameter)} : {}),
    };
    base.originModelMm = rVec(ev.originModel);
    base.workModelBoundsMm = {min: rVec(ev.workModelBounds.min), max: rVec(ev.workModelBounds.max)};
    base.workStockBoundsMm = {min: rVec(ev.workStockBounds.min), max: rVec(ev.workStockBounds.max)};
    base.zeroAt = ev.zeroAt;
    base.holding = holdingForAgent(setup, model, ev, getFixture);
    if (setup.originRefs) {
      base.originRefs = {
        refs: setup.originRefs.refs.map(r => ({
          axes: r.axes.join(''),
          ...(r.kind == 'face' ? {faceId: r.id} : {edgeId: r.id}),
          ...(r.kind == 'vertex' ? {vertex: r.end ?? 'start'} : {}),
          label: refLabel(r, model),
        })),
        offsetMm: setup.originRefs.offsetMm ?? null,
        reason: setup.originRefs.reason ?? null,
        error: ev.originRefError ?? null,
        probing: probingStepTexts(setup, model, stock),
      };
    }
  }
  return base;
}

export function setupsForAgent(plan: MachiningPlan, model: StepModel | undefined, activeSetupName?: string) {
  return {
    activeSetup: activeSetupName ?? plan.setups[0]?.name ?? null,
    stock: stockForAgent(plan.stock, model),
    setups: plan.setups.map(s => setupForAgent(s, model, plan.stock)),
  };
}

/** The plan as the agent sees it (get_plan and every plan edit's result). */
export function planForAgent(plan: MachiningPlan, model?: StepModel, activeSetupName?: string) {
  const activeSetup = editSetupName(plan, {}, activeSetupName) || null;
  // grouped by setup, numbered within each setup ([R107], [R108])
  const setupOrder = [...plan.setups.map(s => s.name), ...plan.operations.map(o => o.setup)]
      .filter((s, k, all) => all.indexOf(s) == k);
  const operations = setupOrder.flatMap(name => plan.operations.filter(o => o.setup == name)
      .map((op, k) => ({position: k + 1, ...op})));
  return {
    activeSetup,
    name: plan.name || null,
    material: plan.material ?? null,
    stockNote: plan.stockNote ?? null,
    notes: plan.notes ?? null,
    stock: stockForAgent(plan.stock, model),
    setups: plan.setups.map(s => ({
      name: s.name,
      up: describeUp(s),
      rotationDeg: s.rotationDeg,
      tiltAxis: tiltDeg(s) != 0 ? s.tilt!.axis : null,
      tiltDeg: tiltDeg(s),
      orientation: describeOrientation(s),
      zeroAt: s.originRefs ? 'origin references (see get_setups)' : describeOrigin(s, plan.stock.shape),
      holding: describeHolding(s.holding),
      // references lost when the model changed, to set again ([R248])
      ...(s.unresolvedRefs?.length ? {unresolvedRefs: s.unresolvedRefs} : {}),
    })),
    operationCount: plan.operations.length,
    operations,
    toolsRequired: requiredTools(plan).map(t => ({
      ...(t.modelNumber != undefined ? {modelToolNumber: t.modelNumber} : {}),
      toolNumber: t.number ?? null,
      description: t.boundName ?? t.description,
      diameterMm: t.diameterMm ?? null,
      fluteLengthMm: t.fluteLengthMm ?? null,
      shankDiameterMm: t.shankDiameterMm ?? null,
      type: t.type ?? null,
      missing: t.missing,
      ...(t.matchStatus ? {matchStatus: t.matchStatus} : {}),
      ...(t.matchDiffs?.length ? {matchDiffs: t.matchDiffs} : {}),
    })),
  };
}
