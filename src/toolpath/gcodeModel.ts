import {parseLine} from './parser';
import {Toolpath} from './toolpath';
import {Modal2} from './types';
import {Coordinate} from '../events/eventbus';
import {HolderSegment, parseHolderComment} from '../machine/toolHolders';
import type {FixtureSpec} from '../cam/camHolding';

/**
 * Geometry extracted from a G-code program, shared by the 3D viewer (line segments)
 * and the stock simulation (moves with exact arcs and the tool diameter in use).
 * All values are in mm, in work coordinates.
 */

export enum MoveKind {
  Rapid = 0,
  Feed = 1,
  Plunge = 2,
  /** Non-cutting feed link through cleared air, marked by an inline `(LINK)` comment ([P4]). */
  Link = 3,
}

/** Inline comment marking a non-cutting feed link move (stay-down transit through cleared air). */
const LINK_RE = /\(\s*LINK\s*\)/i;

/** flat end mill, ball nose, bull nose (flat with a corner radius), V (pointed: V bit, drill, countersink) */
export type ToolShape = 'flat' | 'ball' | 'bull' | 'v';

export type ToolSource = 'comment' | 'description' | 'override' | 'default';

/** The cutter: diameter (mm), shape, and for V bits the included angle (degrees). */
export interface Tool {
  diameter: number
  shape: ToolShape
  angle: number
  source: ToolSource
  /** Corner radius (mm): the radius for 'bull', diameter / 2 for 'ball', otherwise 0. */
  cornerRadius?: number
  /** Flute (cutting) length (mm), if the file gives it. Only this length of the tool cuts. */
  fluteLength?: number
  /** Shank diameter (mm), if the file gives it; the shank never cuts. Narrower than `diameter` for
   *  Woodruff / keyway cutters, which cut undercuts. See shankDiameterOf and hasNarrowNeck. */
  shankDiameter?: number
  /** Taper of the sides of a tapered tool (degrees per side), if any. `diameter` is then at the tip. */
  taper?: number
  /** Tool number (T word of the tool comment). */
  number?: number
  /** Standard tool type (docs/gcode-comments.md), e.g. FLAT, BALL, DRILL, WOODRUFF. */
  kind?: string
  /** The tool's description in the file, e.g. "1/4 end mill" (the comment before its (TOOL ...) line). */
  description?: string
  /** Tool stickout from tool tip to holder nose (mm), if specified ([R260]). */
  stickout?: number
  /** Revolved tool holder segments ordered bottom-up from holder nose (mm), if specified ([R260]). */
  holder?: HolderSegment[]
  /** Optional holder display name (when resolved from the tool table). */
  holderName?: string
}

/** Resolved holder + stickout for 3D rendering and simulation ([R260], [R261]). */
export interface ResolvedToolHolder {
  stickoutMm: number
  segments: HolderSegment[]
  holderName?: string
  /** True when stickout was explicitly configured (comment or tool table) vs defaulted from flute length. */
  stickoutExplicit?: boolean
}

export type ToolHolderFallback = (toolNumber: number) => ResolvedToolHolder | undefined;

let toolHolderFallback: ToolHolderFallback | undefined;

/** Registers a fallback provider (the tool table) for G-code files without `HOLDER=`/`SO=` ([R260]). */
export function setToolHolderFallback(fn: ToolHolderFallback | undefined) {
  toolHolderFallback = fn;
}

/**
 * Resolves a tool's holder profile and stickout: uses the G-code `(TOOL ...)` `HOLDER=`/`SO=` when
 * present, else falls back to the configured `T<n>` slot in the tool table ([R260]).
 */
export function resolveToolHolder(
    tool: Tool | undefined,
    fallback: ToolHolderFallback | undefined = toolHolderFallback,
): ResolvedToolHolder | undefined {
  if (!tool) return undefined;
  const fallbackInfo = tool.number != undefined && fallback ? fallback(tool.number) : undefined;
  const defaultStickout = Math.max((tool.fluteLength ?? 0) + 5, tool.diameter * 2, 15);
  if (tool.holder && tool.holder.length > 0) {
    const hasExplicit = tool.stickout != undefined && Number.isFinite(tool.stickout) && tool.stickout > 0;
    const stickoutMm = hasExplicit
        ? tool.stickout!
        : (fallbackInfo && fallbackInfo.stickoutMm > 0 ? fallbackInfo.stickoutMm : defaultStickout);
    return {
      stickoutMm,
      segments: tool.holder,
      ...(tool.holderName ? {holderName: tool.holderName} : fallbackInfo?.holderName ? {holderName: fallbackInfo.holderName} : {}),
      stickoutExplicit: hasExplicit || Boolean(fallbackInfo?.stickoutExplicit),
    };
  }
  if (fallbackInfo && fallbackInfo.segments.length > 0) {
    const hasExplicit = tool.stickout != undefined && Number.isFinite(tool.stickout) && tool.stickout > 0;
    const stickoutMm = hasExplicit ? tool.stickout! : fallbackInfo.stickoutMm;
    return {
      stickoutMm,
      segments: fallbackInfo.segments,
      ...(fallbackInfo.holderName ? {holderName: fallbackInfo.holderName} : {}),
      stickoutExplicit: hasExplicit || Boolean(fallbackInfo.stickoutExplicit),
    };
  }
  return undefined;
}

/** One motion command. Arcs in the XY plane (G17) keep their exact geometry for the simulation. */
export interface Move {
  kind: MoveKind
  /** 1-based line number in the program. */
  line: number
  tool: Tool
  /** Same as tool.diameter. */
  toolDiameter: number
  x0: number, y0: number, z0: number
  x1: number, y1: number, z1: number
  /** XY arc: centre, radius, start angle and signed sweep (CCW positive), Z varies linearly (helix). */
  arc?: { cx: number, cy: number, r: number, a0: number, sweep: number }
  /** Feed rate in mm/min (0 if none was given yet); for the time estimate. */
  feed?: number
  /** Character offset of the end of the move's line, to match the controller's progress. */
  end?: number
}

export interface StockComment {
  length: number
  width: number
  height: number
  shape?: 'box' | 'cylinder' | 'tube'
  innerDiameter?: number
  /** The stock's lowest corner in work coordinates (`X= Y= Z=`, all three), when the file gives it. */
  min?: [number, number, number]
}

export interface Bounds {
  min: [number, number, number]
  max: [number, number, number]
}

/** One logical machining operation within a G-code program (for playback & op skipping). */
export interface ProgramOperation {
  /** 0-based index in GCodeModel.operations. */
  index: number
  /** Human-readable name from an op comment, tool number, or 'Program'. */
  name: string
  /** First move index (inclusive) in GCodeModel.moves. */
  startMove: number
  /** End move index (exclusive) in GCodeModel.moves. */
  endMove: number
  /** Estimated start time in seconds (at 5,000 mm/min rapid rate). */
  startTimeSec: number
  /** Estimated end time in seconds (at 5,000 mm/min rapid rate). */
  endTimeSec: number
  /** Primary tool used by this operation. */
  tool?: Tool
}

export interface ModelOptions {
  /** Forces this tool diameter for every move (mm). */
  toolDiameterOverride?: number
  /** Forces this tool shape (and V angle, degrees) for every move. */
  toolShapeOverride?: ToolShape
  toolAngleOverride?: number
  /** Used when the file has no tool information (mm). */
  defaultToolDiameter?: number
  /** Max chord error used to draw arcs (mm). */
  arcTolerance?: number
}

const DEFAULT_TOOL_DIAMETER = 6.35;
const DEFAULT_V_ANGLE = 90;

export class GCodeModel {
  /** Line-segment end points for drawing, 6 floats per segment. */
  positions: Float32Array = new Float32Array(0)
  /** MoveKind of each drawn segment. */
  kinds: Uint8Array = new Uint8Array(0)
  /** Character offset (≈ byte offset) of the end of the source line of each drawn segment. */
  offsets: Uint32Array = new Uint32Array(0)
  /** Total characters in the program. */
  length = 0
  moves: Move[] = []
  /** Bounds of all drawn motion (excluding the move from the initial machine position). */
  bounds: Bounds = emptyBounds()
  /** Bounds of the cutting (non-rapid) moves: the part of the drawing worth framing. */
  feedBounds: Bounds = emptyBounds()
  /** Bounds of moves below Z0, expanded by the tool radius in XY. */
  cutBounds: Bounds = emptyBounds()
  /** Bounds of the tool centre for cutting (non-rapid) moves below Z0. */
  cutCenterBounds: Bounds = emptyBounds()
  /** The program uses inches (G20). */
  inches = false
  stock?: StockComment
  /** The workholding vise or chuck of `(FIXTURE …)` comments, in work coordinates ([R280]). */
  fixture?: FixtureSpec
  /** Tools used by the moves, in order of appearance. */
  tools: Tool[] = []
  /** Contiguous logical operations partitioning `moves`, in program order. */
  operations: ProgramOperation[] = []
  /** The program moves rotary axes (A, B or C). */
  usesRotaryAxes = false
  /** Arcs whose end point is not on the circle (FluidNC rejects these): line and radius error (mm). */
  badArcs: { line: number, error: number }[] = []
  warnings: string[] = []

  get segmentCount() {
    return this.kinds.length;
  }

  hasCuts() {
    return this.cutBounds.min[0] <= this.cutBounds.max[0];
  }
}

export function emptyBounds(): Bounds {
  return {min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity]};
}

function extend(b: Bounds, x: number, y: number, z: number, r = 0) {
  b.min[0] = Math.min(b.min[0], x - r);
  b.min[1] = Math.min(b.min[1], y - r);
  b.min[2] = Math.min(b.min[2], z);
  b.max[0] = Math.max(b.max[0], x + r);
  b.max[1] = Math.max(b.max[1], y + r);
  b.max[2] = Math.max(b.max[2], z);
}

// Tool comments, in the format of docs/gcode-comments.md:
// (TOOL T1 TYPE=FLAT D=6.35 CR=0 FL=19. SD=6.35 [ANGLE=118.] [TAPER=1.5])
const TOOL_RE = /\(\s*TOOL\b[^)]*?\bD\s*=\s*([-+]?\d*\.?\d+)[^)]*\)/i;
const TOOL_TYPE_RE = /\bTYPE\s*=\s*([A-Z0-9_.-]+)/i;
const TOOL_NUMBER_RE = /\bT\s*(\d+)/i;
/** Numeric keys of the tool, stock and fixture comments: lengths (converted from inches in G20) and angles. */
const TOOL_KEY_RE = (key: string) => new RegExp(`\\b${key}\\s*=\\s*([-+]?\\d*\\.?\\d+)`, 'i');
const TOOL_CR_RE = TOOL_KEY_RE('CR'), TOOL_FL_RE = TOOL_KEY_RE('FL'), TOOL_SD_RE = TOOL_KEY_RE('SD');
const TOOL_ANGLE_RE = TOOL_KEY_RE('ANGLE'), TOOL_TAPER_RE = TOOL_KEY_RE('TAPER');
const TOOL_SO_RE = TOOL_KEY_RE('SO');
const TOOL_HOLDER_RE = /\bHOLDER\s*=\s*([^\s)]+)/i;
// Earlier GRBL-Post versions wrote these after the (TOOL ...) line: (TOOL_CR=0) (TOOL_FL=19.)
// (TOOL_SD=6.35) (TOOL_TYPE=201.) (TOOL_SHAPE=ENDMILL) (TOOL_ANGLE=0.)
const TOOL_PROPERTY_RE = /\(\s*TOOL_(CR|FL|SD|TYPE|SHAPE|ANGLE)\s*=\s*([^)\s]*)\s*\)/i;

/**
 * Standard tool types (docs/gcode-comments.md): the simulated tip shape, the included angle of
 * pointed tools when the file gives none, and whether the sides are tapered (TAPER).
 */
export const TOOL_TYPES: { [type: string]: { shape: ToolShape, angle?: number, tapered?: boolean } } = {
  FLAT: {shape: 'flat'}, BALL: {shape: 'ball'}, BULL: {shape: 'bull'},
  TAPER_FLAT: {shape: 'flat', tapered: true}, TAPER_BALL: {shape: 'ball', tapered: true},
  TAPER_BULL: {shape: 'bull', tapered: true},
  DRILL: {shape: 'v', angle: 118}, CENTER: {shape: 'v', angle: 90}, SPOT_DRILL: {shape: 'v', angle: 90},
  COUNTER: {shape: 'v', angle: 90}, CHAMFER: {shape: 'v', angle: 90}, V: {shape: 'v'}, ENGRAVER: {shape: 'v', angle: 60},
  COUNTERBORE: {shape: 'flat'}, REAMER: {shape: 'flat'}, BORE: {shape: 'flat'}, TAP: {shape: 'flat'},
  RADIUS: {shape: 'flat'}, THREAD_SP: {shape: 'flat'}, THREAD_MP: {shape: 'flat'}, THREAD_MILL: {shape: 'flat'},
  DOVETAIL: {shape: 'flat'}, WOODRUFF: {shape: 'flat'}, LOLLIPOP: {shape: 'ball'}, FACE: {shape: 'flat'},
  PROBE: {shape: 'ball'},
};

/** CAMWorks milling tool type codes (TOOL_TYPE in older GRBL-Post files) as standard types. */
export const CAM_TOOL_TYPES: { [code: number]: string } = {
  201: 'FLAT', 202: 'BALL', 203: 'BULL', 221: 'TAPER_FLAT', 222: 'TAPER_BALL', 223: 'TAPER_BULL',
  204: 'DRILL', 205: 'BORE', 206: 'REAMER', 207: 'TAP', 208: 'CENTER', 209: 'RADIUS',
  210: 'COUNTER', 211: 'THREAD_SP', 212: 'THREAD_MP', 213: 'DOVETAIL', 214: 'WOODRUFF',
  216: 'LOLLIPOP', 217: 'FACE',
};

/** Names written by older GRBL-Post versions in (TOOL_SHAPE=...), as standard types. */
const OLD_TOOL_NAMES: { [name: string]: string } = {
  ENDMILL: 'FLAT', BALLNOSE: 'BALL', HOGNOSE: 'BULL', TAPERED_ENDMILL: 'TAPER_FLAT',
  TAPERED_BALLNOSE: 'TAPER_BALL', TAPERED_HOGNOSE: 'TAPER_BULL', REAM: 'REAMER',
  TAPERED_FLAT: 'TAPER_FLAT', TAPERED_BALL: 'TAPER_BALL', TAPERED_BULL: 'TAPER_BULL',
  CORNER_ROUND: 'RADIUS', SP_THREAD_MILL: 'THREAD_SP', MP_THREAD_MILL: 'THREAD_MP',
  THREAD_MILL: 'THREAD_SP', THREAD_MILL_MULTI: 'THREAD_MP', CENTER_DRILL: 'CENTER',
  COUNTERSINK: 'COUNTER',
  KEYWAY: 'WOODRUFF', FACEMILL: 'FACE',
};

/** The standard tool type for a TYPE value: a standard name, an older name, or a CAMWorks code. */
export function standardToolType(value: string): string | undefined {
  const v = value.toUpperCase().replace(/\.$/, '');
  if (/^\d+$/.test(v)) {
    return CAM_TOOL_TYPES[parseInt(v)];
  }
  return TOOL_TYPES[v] ? v : OLD_TOOL_NAMES[v];
}

/** What the file says about a tool; turned into a Tool by toolFromProps. */
export interface ToolProps {
  diameter: number
  number?: number
  shape?: ToolShape
  angle?: number
  cornerRadius?: number
  fluteLength?: number
  shankDiameter?: number
  taper?: number
  kind?: string
  description?: string
  stickout?: number
  holder?: HolderSegment[]
}

/** The tool described by `p`: shape from the tool type, refined by the corner radius. */
export function toolFromProps(p: ToolProps, source: ToolSource): Tool {
  const byKind = p.kind ? TOOL_TYPES[p.kind] : undefined;
  let shape: ToolShape = byKind?.shape ?? p.shape ?? 'flat';
  const r = p.diameter / 2;
  const cr = p.cornerRadius ?? 0;
  if (shape == 'flat' && cr > 0) {
    shape = 'bull';
  }
  if (shape == 'bull') {
    shape = cr <= 1e-6 ? 'flat' : cr >= r - 1e-6 ? 'ball' : 'bull';
  }
  const angle = p.angle && p.angle > 0 ? p.angle : byKind?.angle ?? DEFAULT_V_ANGLE;
  return {
    diameter: p.diameter, shape, angle, source,
    cornerRadius: shape == 'ball' ? r : shape == 'bull' ? cr : 0,
    fluteLength: p.fluteLength && p.fluteLength > 0 ? p.fluteLength : undefined,
    shankDiameter: p.shankDiameter && p.shankDiameter > 0 ? p.shankDiameter : undefined,
    taper: byKind?.tapered && p.taper && p.taper > 0 && p.taper < 45 ? p.taper : undefined,
    number: p.number,
    kind: p.kind,
    description: p.description,
    ...(p.stickout && p.stickout > 0 ? {stickout: p.stickout} : {}),
    ...(p.holder && p.holder.length > 0 ? {holder: p.holder} : {}),
  };
}
/** Diameter of the tool's shank: the file's TOOL_SD, or the cutting diameter when it gives none. */
export function shankDiameterOf(tool: Tool): number {
  return tool.shankDiameter ?? tool.diameter;
}

/**
 * True for tools whose shank is narrower than the cutter and whose flute length is known (Woodruff /
 * keyway / T-slot cutters): they cut a band of `fluteLength` under the material, leaving an undercut.
 */
export function hasNarrowNeck(tool: Tool): boolean {
  return !!tool.fluteLength && shankDiameterOf(tool) < tool.diameter - 1e-6;
}

const FEED_RE = /F\s*(\d*\.?\d+)/i;
const ROTARY_RE = /(^|[^A-Z])[ABC]\s*[-+]?\d*\.?\d/i;
// Explicit operation markers: (OP Rough), (OP: Pocket 1), (begin operation: Contour), (Operation: Face)
const EXPLICIT_OP_RE = /^\(\s*(?:OP(?:\s*:|\s+)|begin\s+operation\s*:|operation\s*:?)\s*([^)]+?)\s*\)$/i;
// Standalone single comment line, e.g. "(Pocket)" or Fusion "(2D Adaptive1)"
const STANDALONE_COMMENT_RE = /^\(\s*([^()]+?)\s*\)$/;
// Metadata / non-operation comments to exclude from standalone operation labels
const NON_OP_COMMENT_RE = /^(?:T\d+\s*=|TOOL\b|TOOL_|STOCK\b|FIXTURE\s+(?:VISE|CHUCK|JAW)\s+\S*=|Machine\s*:|Document\s*:|Output\s+Time|Fixture\s*:|MSG\b|End\s+of\b|finish\s+operation|end\s+operation|Exported|Generated|Post\b|Material\b|Workpiece\b|Setup\b|WCS\b|Units\b|G\d+\b|M\d+\b)/i;
const TOOL_CHANGE_RE = /\b(?:T(\d+)\s+M0?6|M0?6\s+T(\d+))\b/i;
const DEFAULT_RAPID_MM_MIN = 5000;

function estimateMoveSec(m: Move): number {
  if (m.kind == MoveKind.Rapid) {
    return Math.max(Math.abs(m.x1 - m.x0), Math.abs(m.y1 - m.y0), Math.abs(m.z1 - m.z0)) / DEFAULT_RAPID_MM_MIN * 60;
  }
  const f = m.feed ?? 0;
  if (!(f > 0)) {
    return 0;
  }
  const dz = m.z1 - m.z0;
  const len = m.arc ? Math.hypot(Math.abs(m.arc.sweep) * m.arc.r, dz) : Math.hypot(m.x1 - m.x0, m.y1 - m.y0, dz);
  return len / f * 60;
}
// (STOCK L=100 W=80 H=25.4) or (STOCK L=84.8 W=84.8 H=27 SHAPE=TUBE ID=69.8), optionally with the
// lowest corner in work coordinates: (STOCK L=80 W=30 H=20 X=-40 Y=-15 Z=-20)
const STOCK_RE = /\(\s*STOCK\b[^)]*?\bL\s*=\s*([\d.]+)[^)]*?\bW\s*=\s*([\d.]+)[^)]*?\bH\s*=\s*([\d.]+)[^)]*\)/i;
const STOCK_SHAPE_RE = /\bSHAPE\s*=\s*(BOX|CYLINDER|TUBE)\b/i;
const STOCK_ID_RE = /\bID\s*=\s*([\d.]+)/i;
const KEY_X_RE = TOOL_KEY_RE('X'), KEY_Y_RE = TOOL_KEY_RE('Y'), KEY_Z_RE = TOOL_KEY_RE('Z'), KEY_H_RE = TOOL_KEY_RE('H');
const KEY_D_RE = TOOL_KEY_RE('D'), KEY_A_RE = TOOL_KEY_RE('A'), KEY_W_RE = TOOL_KEY_RE('W'), KEY_T_RE = TOOL_KEY_RE('T');
// Workholding in work coordinates (docs/gcode-comments.md): (FIXTURE VISE Z=-20 H=10 [PRESET=KURT-4]) or
// (FIXTURE CHUCK X=0 Y=0 D=100 Z=-20 H=8), then one (FIXTURE JAW X=40 Y=0 A=0 W=101.6 T=15.88) per jaw
const FIXTURE_RE = /\(\s*FIXTURE\s+(VISE|CHUCK|JAW)\s+(\S*=[^)]*)\)/i;
const FIXTURE_PRESET_RE = /\bPRESET\s*=\s*(KURT-4|KURT-6)\b/i;
const FIXTURE_STYLE_RE = /\bSTYLE\s*=\s*(KURT|PLAIN)\b/i;
const FIXTURE_STEPS_RE = /\bSTEPS\s*=\s*([123])\b/i;
const KEY_JH_RE = TOOL_KEY_RE('JH'), KEY_BH_RE = TOOL_KEY_RE('BH'), KEY_HD_RE = TOOL_KEY_RE('HD');
const KEY_BW_RE = TOOL_KEY_RE('BW'), KEY_FW_RE = TOOL_KEY_RE('FW'), KEY_FH_RE = TOOL_KEY_RE('FH'), KEY_JZ_RE = TOOL_KEY_RE('JZ');
// Free-text tool descriptions such as (1/4 end mill), (6mm flat endmill), (20mm woodruff 3mm)
const DESCRIPTION_RE = /\(([^)]*\b(?:end\s*-?\s*mill|endmill|flat|ball|bull|bit|cutter|router|drill|em|v-?bit|vee|engrav\w*|chamfer|woodruff|keyway|t-?slot|dovetail|lollipop|reamer|tap|bore|counterbore|countersink|face\s*-?\s*mill|facemill)\b[^)]*)\)/i;

/** Tool shape named in a TYPE= value or a free-text description, or undefined. */
export function shapeFromText(text: string): ToolShape | undefined {
  if (/\bball/i.test(text)) {
    return 'ball';
  }
  if (/\b(v|v-?bit|vee|v-?groove|engrav\w*|chamfer)\b/i.test(text) || /\bv\s*-?\s*bit/i.test(text)) {
    return 'v';
  }
  if (/\b(flat|end\s*-?\s*mill|endmill|em|square)\b/i.test(text)) {
    return 'flat';
  }
  return undefined;
}

/** Included angle of a V bit in a description such as "60 deg V-bit" or "90° engraver". */
export function angleFromText(text: string): number | undefined {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(?:°|deg\w*)/i);
  return m ? parseFloat(m[1]) : undefined;
}

/** Extracts a diameter in mm from a free-text tool description, or undefined. */
export function diameterFromDescription(text: string): number | undefined {
  let m = text.match(/(\d+(?:\.\d+)?)\s*mm\b/i);
  if (m) {
    return parseFloat(m[1]);
  }
  m = text.match(/(?:(\d+)\s*[- ]\s*)?(\d+)\s*\/\s*(\d+)\s*(?:"|in\b|inch)?/i);  // 1/4, 1-1/2", 3/8in
  if (m && parseInt(m[3]) > 0) {
    return ((m[1] ? parseInt(m[1]) : 0) + parseInt(m[2]) / parseInt(m[3])) * 25.4;
  }
  m = text.match(/(\d*\.\d+|\d+)\s*(?:"|in\b|inch)/i);
  if (m) {
    return parseFloat(m[1]) * 25.4;
  }
  return undefined;
}

/** A fixture being read ([R280]): the last `(FIXTURE VISE|CHUCK …)` line and the JAW lines after it. */
interface FixtureDraft {
  spec?: FixtureSpec
  /** False once a line of the current fixture misses a key or has a non-positive size. */
  valid: boolean
}

/** Reads one `(FIXTURE …)` line (`kind`, `body` after it) into `draft`; lengths × `inch` give mm. */
function readFixtureLine(draft: FixtureDraft, kind: string, body: string, inch: number) {
  const num = (re: RegExp, scale = inch): number | undefined => {
    const k = body.match(re);
    const v = k ? parseFloat(k[1]) * scale : NaN;
    return isFinite(v) ? v : undefined;
  };
  const x = num(KEY_X_RE), y = num(KEY_Y_RE), z = num(KEY_Z_RE), h = num(KEY_H_RE);
  const kindUpper = kind.toUpperCase();
  if (kindUpper == 'VISE') {
    const preset = body.match(FIXTURE_PRESET_RE)?.[1].toLowerCase() as 'kurt-4' | 'kurt-6' | undefined;
    // a library vise's body ([R282]): STYLE with every body key, else no body
    const style = body.match(FIXTURE_STYLE_RE)?.[1].toLowerCase() as 'kurt' | 'plain' | undefined;
    const sizes = [num(KEY_JH_RE), num(KEY_BH_RE), num(KEY_HD_RE), num(KEY_BW_RE), num(KEY_FW_RE), num(KEY_FH_RE)];
    const vise = !preset && style && sizes.every(v => v != undefined && v > 0)
      ? {style, plateHeightMm: sizes[0]!, bodyHeightMm: sizes[1]!, housingDepthMm: sizes[2]!, bodyWidthMm: sizes[3]!, baseWidthMm: sizes[4]!, baseHeightMm: sizes[5]!}
      : undefined;
    draft.spec = {kind: 'vise', ...(preset ? {preset} : {}), ...(vise ? {vise} : {}), bottomZ: z ?? 0, jawHeightMm: h ?? 0, jaws: []};
    draft.valid = z != undefined && h != undefined && h > 0;
  } else if (kindUpper == 'CHUCK') {
    const d = num(KEY_D_RE);
    const bh = num(KEY_BH_RE), jz = num(KEY_JZ_RE);
    const steps = body.match(FIXTURE_STEPS_RE)?.[1];
    const chuck = {
      center: [x ?? 0, y ?? 0] as [number, number], diameterMm: d ?? 0,
      ...(bh != undefined && bh > 0 ? {bodyHeightMm: bh} : {}),
      ...(jz != undefined && z != undefined && jz < z ? {faceZ: jz} : {}),
      ...(steps ? {jawSteps: Number(steps)} : {}),
    };
    draft.spec = {kind: 'chuck', bottomZ: z ?? 0, jawHeightMm: h ?? 0, jaws: [], chuck};
    draft.valid = x != undefined && y != undefined && z != undefined && h != undefined && h > 0 && d != undefined && d > 0;
  } else if (draft.spec) {  // JAW: ignored before any VISE or CHUCK line
    const a = num(KEY_A_RE, 1), w = num(KEY_W_RE), t = num(KEY_T_RE);
    if (x == undefined || y == undefined || a == undefined || w == undefined || t == undefined || !(w > 0) || !(t > 0)) {
      draft.valid = false;
      return;
    }
    const c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180);
    draft.spec.jaws.push({
      point: [x, y], normal: [Math.abs(c) < 1e-12 ? 0 : c, Math.abs(s) < 1e-12 ? 0 : s], widthMm: w, thicknessMm: t,
    });
  }
}

/** The fixture read from the file when complete ([R280]): a vise with 2 jaws, a chuck with at least 2. */
function finishFixture(draft: FixtureDraft): FixtureSpec | undefined {
  const f = draft.spec;
  if (!f || !draft.valid) {
    return undefined;
  }
  return (f.kind == 'vise' ? f.jaws.length == 2 : f.jaws.length >= 2) ? f : undefined;
}

/**
 * Parses G-code into a GCodeModel.
 * @param initialPosition current work position; the first move starts there
 */
export function buildModel(gcode: string, initialPosition: Coordinate, options: ModelOptions = {}): GCodeModel {
  const model = new GCodeModel();
  const arcTol = options.arcTolerance ?? 0.01;
  const pos: number[] = [];
  const kinds: number[] = [];
  const offsets: number[] = [];
  let lineEnd = 0;
  let lineNumber = 0;
  let firstSegment = true;

  const applyOverrides = (t: Tool): Tool => {
    if (options.toolDiameterOverride) {
      t.diameter = options.toolDiameterOverride;
      t.source = 'override';
    }
    if (options.toolShapeOverride) {
      t.shape = options.toolShapeOverride;
      t.angle = options.toolAngleOverride || t.angle;
    }
    if (t.shape == 'ball') {
      t.cornerRadius = t.diameter / 2;
    } else if (t.shape != 'bull') {
      t.cornerRadius = 0;
    } else if (!(t.cornerRadius! < t.diameter / 2)) {
      t.shape = 'ball';
      t.cornerRadius = t.diameter / 2;
    }
    return t;
  };
  let tool: Tool = applyOverrides({
    diameter: options.defaultToolDiameter ?? DEFAULT_TOOL_DIAMETER, shape: 'flat', angle: DEFAULT_V_ANGLE, source: 'default'
  });
  // the (TOOL ...) comment being read, amended by the TOOL_xx lines after it
  let toolProps: ToolProps | undefined;
  let toolRecorded = false;
  let explicitTools = false;
  let defaultToolCut = false;
  let toolDiameter = tool.diameter;

  const recordTool = () => {
    if (!toolRecorded) {
      model.tools.push(tool);
      toolRecorded = true;
    }
  };

  const setTool = (props: ToolProps, source: ToolSource) => {
    if (!(props.diameter > 0)) {
      return;
    }
    if (source == 'comment') {
      explicitTools = true;
      toolProps = props;
    } else if (source == 'description' && explicitTools) {
      return;  // the file has (TOOL ... D=) comments: ignore free-text descriptions
    } else {
      toolProps = undefined;
    }
    tool = applyOverrides(toolFromProps(props, source));
    toolDiameter = tool.diameter;
    toolRecorded = false;
  };

  /** A TOOL_xx line: amends the tool of the (TOOL ...) comment before it. */
  const amendTool = (key: string, value: string, inch: number) => {
    if (!toolProps) {
      return;
    }
    const n = parseFloat(value);
    switch (key.toUpperCase()) {
      case 'CR':
        toolProps.cornerRadius = isFinite(n) ? n * inch : undefined;
        break;
      case 'FL':
        toolProps.fluteLength = isFinite(n) ? n * inch : undefined;
        break;
      case 'SD':
        toolProps.shankDiameter = isFinite(n) ? n * inch : undefined;
        break;
      case 'TYPE':
        if (!toolProps.kind && CAM_TOOL_TYPES[Math.round(n)]) {
          toolProps.kind = CAM_TOOL_TYPES[Math.round(n)];
        }
        break;
      case 'SHAPE':
        toolProps.kind = standardToolType(value) ?? toolProps.kind;
        break;
      case 'ANGLE':
        toolProps.angle = isFinite(n) ? n : undefined;
        break;
    }
    const props = toolProps;
    setTool({...props}, 'comment');
    toolProps = props;
  };

  let lineIsLink = false;  // the current line carries an inline (LINK) comment

  const addSegment = (kind: MoveKind, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
    pos.push(x0, y0, z0, x1, y1, z1);
    kinds.push(kind);
    offsets.push(lineEnd);
    if (!(firstSegment && kind == MoveKind.Rapid)) {
      extend(model.bounds, x0, y0, z0);
    }
    extend(model.bounds, x1, y1, z1);
    if (kind != MoveKind.Rapid) {
      extend(model.feedBounds, x0, y0, z0);
      extend(model.feedBounds, x1, y1, z1);
    }
    if (Math.min(z0, z1) < 0) {
      const r = tool.diameter / 2;
      extend(model.cutBounds, x0, y0, z0, r);
      extend(model.cutBounds, x1, y1, z1, r);
      if (kind != MoveKind.Rapid) {
        extend(model.cutCenterBounds, x0, y0, z0);
        extend(model.cutCenterBounds, x1, y1, z1);
      }
    }
    firstSegment = false;
  };

  const noteCut = (m: Move) => {
    if (Math.min(m.z0, m.z1) < 0) {
      if (tool.source == 'default') {
        defaultToolCut = true;
      }
    }
  };

  const addLine = (modal: Modal2, start: Coordinate, end: Coordinate) => {
    let kind = MoveKind.Feed;
    if (modal.motion == 'G0') {
      kind = MoveKind.Rapid;
    } else if (lineIsLink) {
      kind = MoveKind.Link;
    } else if (start.x == end.x && start.y == end.y && end.z < start.z) {
      kind = MoveKind.Plunge;
    }
    addSegment(kind, start.x, start.y, start.z, end.x, end.y, end.z);
    recordTool();
    const m: Move = {kind, line: lineNumber, tool, toolDiameter, x0: start.x, y0: start.y, z0: start.z, x1: end.x, y1: end.y, z1: end.z};
    model.moves.push(m);
    noteCut(m);
  };

  // start/end/center arrive permuted so that the arc lies in the first two coordinates
  // (G17: XY, G18: ZX, G19: YZ); see Toolpath.handlers.G2
  const addArc = (modal: Modal2, start: Coordinate, end: Coordinate, center: Coordinate, rotations: number) => {
    const unpermute = (u: number, v: number, w: number): [number, number, number] => {
      switch (modal.plane) {
        case 'G18':
          return [v, w, u];
        case 'G19':
          return [w, u, v];
        default:
          return [u, v, w];
      }
    };
    const r = Math.hypot(start.x - center.x, start.y - center.y);
    // like GRBL/FluidNC: the end point must be on the same circle (0.005 mm and 0.1% tolerance)
    const rEnd = Math.hypot(end.x - center.x, end.y - center.y);
    if (Math.abs(rEnd - r) > 0.005 && Math.abs(rEnd - r) > 0.001 * r) {
      model.badArcs.push({line: lineNumber, error: Math.abs(rEnd - r)});
    }
    const a0 = Math.atan2(start.y - center.y, start.x - center.x);
    let a1 = Math.atan2(end.y - center.y, end.x - center.x);
    const cw = modal.motion == 'G2';
    if (cw) {
      if (a1 >= a0 - 1e-12) {
        a1 -= 2 * Math.PI;
      }
    } else if (a1 <= a0 + 1e-12) {
      a1 += 2 * Math.PI;
    }
    let sweep = a1 - a0;
    if (rotations > 1) {
      sweep += (rotations - 1) * 2 * Math.PI * (cw ? -1 : 1);
    }

    const arcKind = lineIsLink ? MoveKind.Link : MoveKind.Feed;
    const step = r > arcTol ? 2 * Math.acos(1 - arcTol / r) : Math.PI / 4;
    const n = Math.min(10000, Math.max(2, Math.ceil(Math.abs(sweep) / step)));
    let [px, py, pz] = unpermute(start.x, start.y, start.z);
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const a = a0 + sweep * t;
      let [qx, qy, qz] = (i == n)
          ? unpermute(end.x, end.y, end.z)
          : unpermute(center.x + r * Math.cos(a), center.y + r * Math.sin(a), start.z + (end.z - start.z) * t);
      addSegment(arcKind, px, py, pz, qx, qy, qz);
      if (modal.plane != 'G17') {  // the simulation only knows XY arcs: use the chords
        recordTool();
        const m: Move = {kind: arcKind, line: lineNumber, tool, toolDiameter, x0: px, y0: py, z0: pz, x1: qx, y1: qy, z1: qz};
        model.moves.push(m);
        noteCut(m);
      }
      [px, py, pz] = [qx, qy, qz];
    }
    if (modal.plane == 'G17') {
      recordTool();
      const m: Move = {
        kind: arcKind, line: lineNumber, tool, toolDiameter,
        x0: start.x, y0: start.y, z0: start.z, x1: end.x, y1: end.y, z1: end.z,
        arc: {cx: center.x, cy: center.y, r, a0, sweep}
      };
      model.moves.push(m);
      noteCut(m);
    }
  };

  const toolpath = new Toolpath(initialPosition, new Modal2(), addLine, addArc);
  const t0 = performance.now();
  let lineStart = 0;
  let feed = 0;  // mm/min
  let description: string | undefined;  // the last tool description comment

  interface RawOp {
    startMove: number
    name?: string
    named: boolean
    toolNum?: number
    hasMotion: boolean
    hasCut: boolean
  }
  const rawOps: RawOp[] = [];
  let pendingLabel: string | undefined;
  const fixtureDraft: FixtureDraft = {valid: false};

  const openOp = (startMove: number, name: string | undefined, toolNum: number | undefined, isExplicitOp: boolean) => {
    if (rawOps.length == 0) {
      rawOps.push({startMove, name, named: !!name, toolNum, hasMotion: false, hasCut: false});
      return;
    }
    const cur = rawOps[rawOps.length - 1];
    if (isExplicitOp) {
      if (!cur.named && !cur.hasCut) {
        if (name) {
          cur.name = name;
          cur.named = true;
        }
        return;
      }
    } else {
      if ((!cur.hasMotion && cur.startMove == startMove)
          || (!cur.hasCut && (cur.toolNum == undefined || cur.toolNum == toolNum))) {
        if (toolNum != undefined) {
          cur.toolNum = toolNum;
        }
        if (name && !cur.named) {
          cur.name = name;
        }
        return;
      }
    }
    rawOps.push({startMove, name, named: !!name, toolNum, hasMotion: false, hasCut: false});
  };

  while (lineStart <= gcode.length) {
    let nl = gcode.indexOf('\n', lineStart);
    if (nl < 0) {
      nl = gcode.length;
    }
    const raw = gcode.substring(lineStart, nl);
    lineEnd = nl;
    lineNumber++;
    lineStart = nl + 1;
    const trimmed = raw.trim();

    if (raw.indexOf('(') >= 0) {
      const inch = toolpath.modal.units == 'G20' ? 25.4 : 1;
      let m = raw.match(TOOL_RE);
      if (m) {
        pendingLabel = undefined;  // preceding comment was this tool's label, not an op
        const type = m[0].match(TOOL_TYPE_RE);
        const kind = type ? standardToolType(type[1]) : undefined;
        const number = m[0].match(TOOL_NUMBER_RE);
        const toolNum = number ? parseInt(number[1]) : undefined;
        const num = (re: RegExp, scale = 1) => {
          const k = m![0].match(re);
          return k ? parseFloat(k[1]) * scale : undefined;
        };
        const holderMatch = m[0].match(TOOL_HOLDER_RE);
        const holderSegs = holderMatch ? parseHolderComment(holderMatch[1], inch) : [];
        setTool({
          diameter: parseFloat(m[1]) * inch,
          kind,
          shape: type && !kind ? shapeFromText(type[1]) : undefined,  // TYPE=FLAT|BALL|V, or a free word
          angle: num(TOOL_ANGLE_RE),
          cornerRadius: num(TOOL_CR_RE, inch),
          fluteLength: num(TOOL_FL_RE, inch),
          shankDiameter: num(TOOL_SD_RE, inch),
          taper: num(TOOL_TAPER_RE),
          stickout: num(TOOL_SO_RE, inch),
          holder: holderSegs.length > 0 ? holderSegs : undefined,
          number: toolNum,
          description,
        }, 'comment');
        description = undefined;
        openOp(model.moves.length, undefined, toolNum, false);
      } else if ((m = raw.match(TOOL_PROPERTY_RE))) {
        pendingLabel = undefined;
        amendTool(m[1], m[2], inch);
      } else if ((m = raw.match(STOCK_RE))) {
        const shapeMatch = m[0].match(STOCK_SHAPE_RE);
        const idMatch = m[0].match(STOCK_ID_RE);
        const inner = idMatch ? parseFloat(idMatch[1]) * inch : undefined;
        const corner = [KEY_X_RE, KEY_Y_RE, KEY_Z_RE].map(re => {
          const k = m![0].match(re);
          return k ? parseFloat(k[1]) * inch : NaN;
        });
        const s: StockComment = {
          length: parseFloat(m[1]) * inch,
          width: parseFloat(m[2]) * inch,
          height: parseFloat(m[3]) * inch,
          ...(shapeMatch ? {shape: shapeMatch[1].toLowerCase() as 'box' | 'cylinder' | 'tube'} : {}),
          ...(inner && inner > 0 ? {innerDiameter: inner} : {}),
          ...(corner.every(v => isFinite(v)) ? {min: corner as [number, number, number]} : {}),
        };
        if (s.length > 0 && s.width > 0) {
          model.stock = s;
        }
      } else if ((m = raw.match(FIXTURE_RE))) {
        readFixtureLine(fixtureDraft, m[1], m[2], inch);
      } else if ((m = trimmed.match(EXPLICIT_OP_RE))) {
        pendingLabel = undefined;
        openOp(model.moves.length, m[1].trim(), undefined, true);
      } else if ((m = raw.match(DESCRIPTION_RE))) {
        description = m[1].trim();  // GRBL-Post writes it just before the (TOOL ...) line
        const d = diameterFromDescription(m[1]);
        if (d && !explicitTools) {
          pendingLabel = undefined;
          setTool({diameter: d, shape: shapeFromText(m[1]), angle: angleFromText(m[1])}, 'description');
        } else {
          // May be an op label like "(Chamfer)" / "(Drill)" / "(Face)" after M6, or a tool label
          // immediately before (TOOL ...) — if (TOOL ...) or M6 follows, pendingLabel is cleared.
          const standalone = trimmed.match(STANDALONE_COMMENT_RE);
          const label = standalone ? standalone[1].trim() : '';
          if (label && !NON_OP_COMMENT_RE.test(label) && !/^[\d.\s-]+$/.test(label)) {
            pendingLabel = label;
          }
        }
      } else if ((m = trimmed.match(STANDALONE_COMMENT_RE))) {
        const label = m[1].trim();
        if (label && !NON_OP_COMMENT_RE.test(label) && !/^[\d.\s-]+$/.test(label)) {
          pendingLabel = label;
        }
      }
    }
    const line = trimmed;
    const codeOnly = raw.replace(/\(.*?\)|;.*$/g, '');
    if (!model.usesRotaryAxes && ROTARY_RE.test(codeOnly.toUpperCase())) {
      model.usesRotaryAxes = true;
    }
    const tc = codeOnly.match(TOOL_CHANGE_RE);
    if (tc) {
      pendingLabel = undefined;  // preceding comment before M6 was a tool label
      const toolNum = parseInt(tc[1] || tc[2]);
      openOp(model.moves.length, undefined, toolNum, false);
    }
    if (line.length != 0) {
      const first = model.moves.length;
      lineIsLink = raw.indexOf('(') >= 0 && LINK_RE.test(raw);
      parseLine(line, toolpath);
      lineIsLink = false;
      if (toolpath.modal.units == 'G20') {
        model.inches = true;
      }
      const f = codeOnly.match(FEED_RE);
      if (f) {
        feed = parseFloat(f[1]) * (toolpath.modal.units == 'G20' ? 25.4 : 1);
      }
      if (model.moves.length > first) {
        if (pendingLabel) {
          openOp(first, pendingLabel, undefined, true);
          pendingLabel = undefined;
        }
        const cur = rawOps[rawOps.length - 1];
        for (let k = first; k < model.moves.length; k++) {
          const mv = model.moves[k];
          mv.feed = feed;
          mv.end = lineEnd;
          if (cur) {
            cur.hasMotion = true;
            if (mv.kind != MoveKind.Rapid || Math.min(mv.z0, mv.z1) < 0) {
              cur.hasCut = true;
            }
          }
        }
      }
    }
  }
  model.length = gcode.length;
  model.positions = new Float32Array(pos);
  model.kinds = new Uint8Array(kinds);
  model.offsets = new Uint32Array(offsets);
  const fixture = finishFixture(fixtureDraft);
  if (fixture) {
    model.fixture = fixture;
  }

  // Finalize contiguous operations partitioning [0, model.moves.length)
  if (model.moves.length > 0) {
    const cumTime = new Float64Array(model.moves.length + 1);
    for (let i = 0; i < model.moves.length; i++) {
      cumTime[i + 1] = cumTime[i] + estimateMoveSec(model.moves[i]);
    }
    const valid = rawOps.filter(o => o.startMove < model.moves.length);
    // Deduplicate identical startMove (keeping the last/most specific name)
    const dedup: RawOp[] = [];
    for (const o of valid) {
      if (dedup.length > 0 && dedup[dedup.length - 1].startMove == o.startMove) {
        const prev = dedup[dedup.length - 1];
        if (o.name) {
          prev.name = o.name;
        }
        if (o.toolNum != undefined) {
          prev.toolNum = o.toolNum;
        }
      } else {
        dedup.push(o);
      }
    }
    if (dedup.length == 0) {
      dedup.push({startMove: 0, named: false, hasMotion: true, hasCut: true});
    } else {
      dedup[0].startMove = 0;  // leading setup moves belong to the first operation
    }
    model.operations = dedup.map((o, idx) => {
      const startMove = o.startMove;
      const endMove = idx + 1 < dedup.length ? dedup[idx + 1].startMove : model.moves.length;
      let opTool: Tool | undefined;
      for (let k = startMove; k < endMove; k++) {
        if (model.moves[k].kind != MoveKind.Rapid) {
          opTool = model.moves[k].tool;
          break;
        }
      }
      opTool ??= model.moves[startMove]?.tool;
      const toolNum = o.toolNum ?? opTool?.number;
      const defaultName = toolNum != undefined && dedup.length > 1 ? `T${toolNum}` : (dedup.length > 1 ? `Op ${idx + 1}` : 'Program');
      return {
        index: idx,
        name: o.name || defaultName,
        startMove,
        endMove,
        startTimeSec: cumTime[startMove],
        endTimeSec: cumTime[endMove],
        tool: opTool,
      };
    });
  }

  if (defaultToolCut) {
    model.warnings.push(`No tool size in file, assuming Ø${(options.defaultToolDiameter ?? DEFAULT_TOOL_DIAMETER).toFixed(2)} mm`);
  }
  console.log(`G-code model: ${model.segmentCount} segments, ${model.moves.length} moves in ${(performance.now() - t0).toFixed(0)} ms`);
  return model;
}
