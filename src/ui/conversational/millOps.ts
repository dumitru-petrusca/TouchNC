import {StockBox} from '../../toolpath/stockBox';
import {Values} from './op';

/**
 * Conversational milling operations (Facing, Circular Pocket, Rectangular Pocket, Slot).
 *
 * All linear/feed parameter values in `Values` are stored canonically in **mm** (and mm/min) so
 * switching between G21 (mm) and G20 (inch) never silently rescales depths or tool diameters by
 * 25.4x. The UI converts length/feed values for display/editing in the active units, and the
 * G-code emitter outputs in the active units (`G21` or `G20`) with matching `(TOOL ...)` and
 * `(STOCK ...)` header comments for TouchNC's 3D viewer and stock simulator.
 */

export type MillParamKind = 'length' | 'angle' | 'percent' | 'feed' | 'rpm' | 'choice';
export type MillParamSection = 'geometry' | 'cutting';

export interface MillParam {
  key: string
  label: string
  section: MillParamSection
  kind: MillParamKind
  /** Default value (mm for length, mm/min for feed, degrees for angle, 0-based index for choice). */
  def: number
  min?: number
  max?: number
  choices?: string[]
  /** When true, can share a compact two-column row in the Cutting tab. */
  compact?: boolean
}

export interface MillGenerateOptions {
  /** Emit G20 (inch) instead of G21 (mm). */
  inches: boolean
  /** Active tool number for the `(TOOL T<n> ...)` comment (defaults to 1). */
  toolNumber?: number
}

export interface MillProgramResult {
  gcode: string
  /** Exact stock box in mm (work coordinates) for instant 3D preview alignment. */
  stock: StockBox
  /** Number of Z depth passes. */
  passes: number
  /** Parameter errors that prevent generating valid/safe G-code. */
  errors: string[]
}

export interface MillOp {
  name: string
  label: string
  title: string
  /** Default base filename (without extension) for Save As. */
  filePrefix: string
  /** SVG interior markup (24x24 viewBox, drawn in currentColor). */
  icon: string
  params: MillParam[]
  generate(values: Values, opts: MillGenerateOptions): MillProgramResult
}

const MM_PER_INCH = 25.4;

const commonCuttingParams = (opts: {
  stepdown: number
  stepover: number
  finishLabel: string
  finishDef: number
  extras: MillParam[]
}): MillParam[] => [
  {key: 'toolDia', label: 'Tool Ø', section: 'cutting', kind: 'length', def: 6.35, min: 0.1, max: 200},
  {key: 'rpm', label: 'RPM', section: 'cutting', kind: 'rpm', def: 12000, min: 0, max: 60000, compact: true},
  {key: 'feed', label: 'Feed', section: 'cutting', kind: 'feed', def: 800, min: 1, max: 20000, compact: true},
  {key: 'plunge', label: 'Plunge', section: 'cutting', kind: 'feed', def: 250, min: 1, max: 10000, compact: true},
  {key: 'safeZ', label: 'Safe Z', section: 'cutting', kind: 'length', def: 5, min: 0.5, max: 200, compact: true},
  {key: 'stepdown', label: 'Stepdown', section: 'cutting', kind: 'length', def: opts.stepdown, min: 0.05, max: 100, compact: true},
  {key: 'stepover', label: 'Stepover', section: 'cutting', kind: 'percent', def: opts.stepover, min: 5, max: 95, compact: true},
  {key: 'finish', label: opts.finishLabel, section: 'cutting', kind: 'length', def: opts.finishDef, min: 0, max: 50, compact: true},
  ...opts.extras,
];

export const faceOp: MillOp = {
  name: 'face',
  label: 'Face',
  title: 'Facing',
  filePrefix: 'face',
  icon: '<rect x="3" y="4" width="18" height="16" rx="1.5" fill="none"/><path d="M5 8 H19 M19 12 H5 M5 16 H19" stroke-linecap="round"/><path d="M17 6.5 L19 8 L17 9.5" fill="none"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Corner', 'Center']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'width', label: 'Width X', section: 'geometry', kind: 'length', def: 60, min: 1, max: 2000, compact: true},
    {key: 'length', label: 'Length Y', section: 'geometry', kind: 'length', def: 40, min: 1, max: 2000, compact: true},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 1.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 0.5,
      stepover: 65,
      finishLabel: 'Finish Z',
      finishDef: 0,
      extras: [
        {key: 'dir', label: 'Axis', section: 'cutting', kind: 'choice', def: 0, choices: ['Along X', 'Along Y']},
        {key: 'pattern', label: 'Passes', section: 'cutting', kind: 'choice', def: 0, choices: ['Zig-Zag', 'One-Way']},
      ],
    }),
  ],
  generate: generateFace,
};

export const circPocketOp: MillOp = {
  name: 'circ-pocket',
  label: 'Circ Pocket',
  title: 'Circular Pocket',
  filePrefix: 'circ_pocket',
  icon: '<circle cx="12" cy="12" r="9" fill="none"/><circle cx="12" cy="12" r="5.5" fill="none" stroke-dasharray="2.5 2"/><circle cx="12" cy="12" r="2" fill="none"/>',
  params: [
    {key: 'cx', label: 'Center X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'cy', label: 'Center Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'dia', label: 'Diameter', section: 'geometry', kind: 'length', def: 30, min: 1, max: 2000},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Helix', 'Plunge']},
      ],
    }),
  ],
  generate: generateCircPocket,
};

export const rectPocketOp: MillOp = {
  name: 'rect-pocket',
  label: 'Rect Pocket',
  title: 'Rect Pocket',
  filePrefix: 'rect_pocket',
  icon: '<rect x="3" y="4" width="18" height="16" rx="2" fill="none"/><rect x="6.5" y="7.5" width="11" height="9" rx="1" fill="none" stroke-dasharray="2.5 2"/><rect x="10" y="10.5" width="4" height="3" fill="none"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Center', 'Corner']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'width', label: 'Width X', section: 'geometry', kind: 'length', def: 50, min: 1, max: 2000, compact: true},
    {key: 'length', label: 'Length Y', section: 'geometry', kind: 'length', def: 30, min: 1, max: 2000, compact: true},
    {key: 'cornerR', label: 'Corner R', section: 'geometry', kind: 'length', def: 0, min: 0, max: 1000},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Ramp', 'Helix', 'Plunge']},
      ],
    }),
  ],
  generate: generateRectPocket,
};

export const slotOp: MillOp = {
  name: 'slot',
  label: 'Slot',
  title: 'Slot',
  filePrefix: 'slot',
  icon: '<rect x="3" y="7" width="18" height="10" rx="5" fill="none"/><line x1="8" y1="12" x2="16" y2="12" stroke-dasharray="2.5 2"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Center', 'Start']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'length', label: 'Length', section: 'geometry', kind: 'length', def: 40, min: 1, max: 2000, compact: true},
    {key: 'width', label: 'Width', section: 'geometry', kind: 'length', def: 10, min: 0.5, max: 2000, compact: true},
    {key: 'angle', label: 'Angle °', section: 'geometry', kind: 'angle', def: 0, min: -360, max: 360},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Ramp', 'Plunge']},
      ],
    }),
  ],
  generate: generateSlot,
};

export const MILL_OPS: MillOp[] = [faceOp, circPocketOp, rectPocketOp, slotOp];

export function withMillDefaults(op: MillOp, v: Values | undefined): Values {
  const out: Values = {...(v ?? {})};
  for (const p of op.params) {
    if (typeof out[p.key] != 'number' || !isFinite(out[p.key])) {
      out[p.key] = p.def;
    }
  }
  return out;
}

// ------------------------------------------------------------------ Emitter helper

class Emitter {
  readonly lines: string[] = [];
  private readonly scale: number;
  private readonly dec: number;
  private readonly feedDec: number;
  private curX = 0;
  private curY = 0;
  private curZ = 0;
  private targetFeed = 0;
  private emittedFeed = 0;

  constructor(private readonly inches: boolean) {
    this.scale = inches ? 1 / MM_PER_INCH : 1;
    this.dec = inches ? 4 : 3;
    this.feedDec = inches ? 1 : 0;
  }

  private feedSuffix(feedMm?: number): string {
    if (feedMm != undefined) {
      this.targetFeed = feedMm;
    }
    if (this.targetFeed > 0 && Math.abs(this.targetFeed - this.emittedFeed) > 1e-3) {
      this.emittedFeed = this.targetFeed;
      return ` F${this.fmtFeed(this.targetFeed)}`;
    }
    return '';
  }

  /** Round a mm value to the emitted unit grid and return the exact formatted string. */
  fmt(mm: number): string {
    const v = mm * this.scale;
    const rounded = Math.abs(v) < Math.pow(10, -(this.dec + 1)) ? 0 : v;
    return Number(rounded.toFixed(this.dec)).toString();
  }

  /** Quantize a mm value to the exact emitted grid (in mm) so arc centers and endpoints agree. */
  q(mm: number): number {
    const u = Number((mm * this.scale).toFixed(this.dec));
    return u / this.scale;
  }

  fmtFeed(mmPerMin: number): string {
    const v = mmPerMin * this.scale;
    return Number(Math.max(0.1, v).toFixed(this.feedDec)).toString();
  }

  raw(line: string) {
    this.lines.push(line);
  }

  header(title: string, toolNum: number, toolDiaMm: number, stock: StockBox, rpm: number, safeZMm: number) {
    this.raw(`(Conversational: ${title})`);
    // Emit units BEFORE (TOOL ...) and (STOCK ...) because gcodeModel.ts scales them using active G20/G21.
    this.raw(this.inches ? 'G20 G90 G17 G94' : 'G21 G90 G17 G94');
    this.raw(`(TOOL T${toolNum} D=${this.fmt(toolDiaMm)} TYPE=FLAT)`);
    this.raw(`(STOCK L=${this.fmt(stock.x1 - stock.x0)} W=${this.fmt(stock.y1 - stock.y0)} H=${this.fmt(stock.top - stock.bottom)})`);
    this.rapidZ(safeZMm);
    this.raw(`M3 S${Math.round(rpm)}`);
  }

  footer(safeZMm: number) {
    this.rapidZ(safeZMm);
    this.raw('M5');
    this.raw('M30');
  }

  rapidZ(zMm: number) {
    const qz = this.q(zMm);
    this.raw(`G0 Z${this.fmt(qz)}`);
    this.curZ = qz;
  }

  rapidXY(xMm: number, yMm: number) {
    const qx = this.q(xMm), qy = this.q(yMm);
    this.raw(`G0 X${this.fmt(qx)} Y${this.fmt(qy)}`);
    this.curX = qx;
    this.curY = qy;
  }

  feedZ(zMm: number, feedMm?: number) {
    const qz = this.q(zMm);
    const f = this.feedSuffix(feedMm);
    this.raw(`G1 Z${this.fmt(qz)}${f}`);
    this.curZ = qz;
  }

  feedXY(xMm: number, yMm: number, feedMm?: number) {
    if (feedMm != undefined) {
      this.targetFeed = feedMm;
    }
    const qx = this.q(xMm), qy = this.q(yMm);
    if (Math.abs(qx - this.curX) < 1e-6 && Math.abs(qy - this.curY) < 1e-6) {
      return;
    }
    const f = this.feedSuffix();
    this.raw(`G1 X${this.fmt(qx)} Y${this.fmt(qy)}${f}`);
    this.curX = qx;
    this.curY = qy;
  }

  feedXYZ(xMm: number, yMm: number, zMm: number, feedMm?: number) {
    const qx = this.q(xMm), qy = this.q(yMm), qz = this.q(zMm);
    const f = this.feedSuffix(feedMm);
    this.raw(`G1 X${this.fmt(qx)} Y${this.fmt(qy)} Z${this.fmt(qz)}${f}`);
    this.curX = qx;
    this.curY = qy;
    this.curZ = qz;
  }

  /**
   * Emits an XY (or helical XYZ) arc using incremental I/J computed from the quantized start point.
   * For 180° semicircles and 90° orthogonal quarter arcs, start and end radii match identically.
   */
  arc(ccw: boolean, xMm: number, yMm: number, cxMm: number, cyMm: number, zMm?: number, feedMm?: number) {
    const qx = this.q(xMm), qy = this.q(yMm);
    const i = cxMm - this.curX;
    const j = cyMm - this.curY;
    const code = ccw ? 'G3' : 'G2';
    const zPart = zMm != undefined ? ` Z${this.fmt(this.q(zMm))}` : '';
    const fPart = this.feedSuffix(feedMm);
    this.raw(`${code} X${this.fmt(qx)} Y${this.fmt(qy)}${zPart} I${this.fmt(i)} J${this.fmt(j)}${fPart}`);
    this.curX = qx;
    this.curY = qy;
    if (zMm != undefined) {
      this.curZ = this.q(zMm);
    }
  }

  /**
   * Emits a full 360° circle (or helical descent turn) split into two exact 180° semicircles,
   * starting at `(cx + r, cy)` and returning to `(cx + r, cy)`.
   */
  fullCircle(ccw: boolean, cxMm: number, cyMm: number, rMm: number, zMidMm?: number, zEndMm?: number, feedMm?: number) {
    const qcx = this.q(cxMm), qcy = this.q(cyMm), qr = this.q(rMm);
    // Start point is assumed to be (qcx + qr, qcy); first half goes to (qcx - qr, qcy), second returns.
    this.arc(ccw, qcx - qr, qcy, qcx, qcy, zMidMm, feedMm);
    this.arc(ccw, qcx + qr, qcy, qcx, qcy, zEndMm);
  }

  /**
   * Helical descent from `zStart` to `zTarget` at radius `rMm`, followed by a flat circle at `zTarget`.
   * Assumes tool is already at `(q(cx)+q(r), q(cy), zStart)` or moves radially there first.
   */
  helixTo(ccw: boolean, cxMm: number, cyMm: number, rMm: number, zStart: number, zTarget: number, rampDeg: number, plungeFeed: number) {
    const qcx = this.q(cxMm), qcy = this.q(cyMm), qr = this.q(rMm);
    const dz = zStart - zTarget;
    if (dz <= 1e-6 || qr <= 1e-4) {
      this.feedZ(zTarget, plungeFeed);
      return;
    }
    const tanA = Math.tan(Math.max(0.5, Math.min(20, rampDeg)) * Math.PI / 180);
    const dzPerTurn = Math.max(0.05, 2 * Math.PI * qr * tanA);
    const turns = Math.max(1, Math.ceil(dz / dzPerTurn));
    const step = dz / turns;
    let z = zStart;
    for (let t = 0; t < turns; t++) {
      const zMid = z - step / 2;
      const zNext = t == turns - 1 ? zTarget : z - step;
      this.fullCircle(ccw, qcx, qcy, qr, zMid, zNext, t == 0 ? plungeFeed : undefined);
      z = zNext;
    }
    // Flatten the bottom of the helix at zTarget
    this.fullCircle(ccw, qcx, qcy, qr, undefined, undefined);
  }

  /**
   * Zig-zag linear ramp between two XY endpoints `p0` and `p1` from `zStart` down to `zTarget`,
   * finishing with a flat pass along the ramp segment at `zTarget`.
   */
  linearRamp(p0: [number, number], p1: [number, number], zStart: number, zTarget: number, rampDeg: number, plungeFeed: number) {
    const dz = zStart - zTarget;
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (dz <= 1e-6 || len <= 1e-3) {
      this.feedZ(zTarget, plungeFeed);
      return;
    }
    const tanA = Math.tan(Math.max(0.5, Math.min(20, rampDeg)) * Math.PI / 180);
    const dzPerLeg = Math.max(0.05, len * tanA);
    const legs = Math.max(1, Math.ceil(dz / dzPerLeg));
    const step = dz / legs;
    let z = zStart;
    let atEnd = false;
    for (let k = 0; k < legs; k++) {
      const zNext = k == legs - 1 ? zTarget : z - step;
      const dest = atEnd ? p0 : p1;
      this.feedXYZ(dest[0], dest[1], zNext, k == 0 ? plungeFeed : undefined);
      atEnd = !atEnd;
      z = zNext;
    }
    // Clean up the wedge left by the final ramp leg at zTarget
    const back = atEnd ? p0 : p1;
    this.feedXY(back[0], back[1]);
  }
}

function validateCommon(v: Values): string[] {
  const errors: string[] = [];
  if (!(v.toolDia > 0)) errors.push('Tool diameter must be > 0');
  if (!(v.depth > 0)) errors.push('Depth must be > 0');
  if (!(v.stepdown > 0)) errors.push('Stepdown must be > 0');
  if (!(v.stepover >= 5 && v.stepover <= 95)) errors.push('Stepover must be 5%–95%');
  if (!(v.feed > 0) || !(v.plunge > 0)) errors.push('Feed and plunge rates must be > 0');
  if (!(v.rpm > 0)) errors.push('Spindle RPM must be > 0');
  if (!(v.safeZ > Math.max(0, v.zTop))) errors.push('Safe Z must be above Top Z and 0');
  if (v.finish < 0) errors.push('Finish allowance cannot be negative');
  return errors;
}

/** Computes evenly spaced Z pass levels descending from `zTop` to `zTop - depth`. */
export function zLevels(zTop: number, depth: number, stepdown: number, finishZ = 0): number[] {
  const levels: number[] = [];
  const hasFinish = finishZ > 1e-4 && finishZ < depth - 1e-4;
  const roughDepth = hasFinish ? depth - finishZ : depth;
  const n = Math.max(1, Math.ceil(roughDepth / stepdown));
  for (let i = 1; i <= n; i++) {
    levels.push(zTop - roughDepth * (i / n));
  }
  if (hasFinish) {
    levels.push(zTop - depth);
  }
  return levels;
}

/** Evenly spaced step positions from `start` to `end` (either direction) with stride `<= maxStep`. */
function lanePositions(start: number, end: number, maxStep: number): number[] {
  const span = Math.abs(end - start);
  if (span <= 1e-6) {
    return [start];
  }
  const n = Math.max(1, Math.ceil(span / maxStep));
  return Array.from({length: n + 1}, (_, i) => start + (end - start) * (i / n));
}

function emptyResult(errors: string[], stock?: StockBox): MillProgramResult {
  return {
    gcode: '',
    stock: stock ?? {x0: -25, y0: -25, x1: 25, y1: 25, top: 0, bottom: -10},
    passes: 0,
    errors,
  };
}

// ------------------------------------------------------------------ 1. Facing

function generateFace(raw: Values, opts: MillGenerateOptions): MillProgramResult {
  const v = withMillDefaults(faceOp, raw);
  const errors = validateCommon(v);
  if (!(v.width > 0) || !(v.length > 0)) {
    errors.push('Width and Length must be > 0');
  }
  if (v.finish >= v.depth) {
    errors.push('Finish Z must be less than Depth');
  }
  const centerOrigin = Math.round(v.origin) == 1;
  const x0 = centerOrigin ? v.x - v.width / 2 : v.x;
  const y0 = centerOrigin ? v.y - v.length / 2 : v.y;
  const x1 = x0 + v.width;
  const y1 = y0 + v.length;
  const stockH = Math.max(v.depth + 6, v.depth * 2, 10);
  const stock: StockBox = {x0, y0, x1, y1, top: Math.max(0, v.zTop), bottom: v.zTop - stockH};
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const lead = toolR + Math.max(1.5, 0.2 * v.toolDia);
  const edgeOverhang = Math.min(2, 0.1 * v.toolDia);
  const alongY = Math.round(v.dir) == 1;
  const oneWay = Math.round(v.pattern) == 1;
  const levels = zLevels(v.zTop, v.depth, v.stepdown, v.finish);
  const hopZ = Math.max(v.safeZ, v.zTop + 2);

  // Lane coordinates along the transverse axis.
  // For CW spindle (M3) climb facing: moving +X steps -Y (yMax -> yMin); moving +Y steps +X (xMin -> xMax).
  let lanes: number[];
  if (!alongY) {
    const low = y0 + toolR - edgeOverhang;
    const high = y1 - toolR + edgeOverhang;
    lanes = low >= high ? [(y0 + y1) / 2] : lanePositions(high, low, maxStep);
  } else {
    const low = x0 + toolR - edgeOverhang;
    const high = x1 - toolR + edgeOverhang;
    lanes = low >= high ? [(x0 + x1) / 2] : lanePositions(low, high, maxStep);
  }

  const cutA = alongY ? y0 - lead : x0 - lead;
  const cutB = alongY ? y1 + lead : x1 + lead;
  const em = new Emitter(opts.inches);
  em.header('Facing', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);
    let forward = true;
    for (let li = 0; li < lanes.length; li++) {
      const lane = lanes[li];
      const startAlong = oneWay || forward ? cutA : cutB;
      const endAlong = oneWay || forward ? cutB : cutA;
      const sx = alongY ? lane : startAlong;
      const sy = alongY ? startAlong : lane;
      const ex = alongY ? lane : endAlong;
      const ey = alongY ? endAlong : lane;

      if (li == 0) {
        em.rapidZ(hopZ);
        em.rapidXY(sx, sy);
        em.feedZ(z, v.plunge);
      } else if (oneWay) {
        em.rapidZ(hopZ);
        em.rapidXY(sx, sy);
        em.feedZ(z, v.plunge);
      } else {
        // Already outside stock in open air: link smoothly to next lane
        em.feedXY(sx, sy, v.feed);
      }
      em.feedXY(ex, ey, v.feed);
      if (!oneWay) {
        forward = !forward;
      }
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 2. Circular Pocket

function generateCircPocket(raw: Values, opts: MillGenerateOptions): MillProgramResult {
  const v = withMillDefaults(circPocketOp, raw);
  const errors = validateCommon(v);
  if (!(v.dia > v.toolDia + 1e-3)) {
    errors.push('Pocket diameter must be larger than Tool Ø');
  }
  const margin = Math.max(10, 0.25 * Math.max(v.dia, 10));
  const halfStock = Math.max(v.dia, 10) / 2 + margin;
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: v.cx - halfStock, y0: v.cy - halfStock,
    x1: v.cx + halfStock, y1: v.cy + halfStock,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const rFinal = v.dia / 2 - toolR;
  const effFinish = v.finish > 1e-4 ? Math.min(v.finish, rFinal * 0.45) : 0;
  const rRough = Math.max(0, rFinal - effFinish);
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const ccw = Math.round(v.cutDir) == 0; // internal climb = CCW (G3)
  const useHelix = Math.round(v.entry) == 0 && rRough >= 0.08 * v.toolDia;
  const levels = zLevels(v.zTop, v.depth, v.stepdown);

  const em = new Emitter(opts.inches);
  const cx = em.q(v.cx), cy = em.q(v.cy);
  em.header('Circular Pocket', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  const rHelix = useHelix ? Math.min(rRough, Math.max(0.15 * v.toolDia, Math.min(rRough, 0.4 * v.toolDia))) : 0;
  const approachZ = v.zTop + 1;

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    let curR = 0;
    if (useHelix) {
      const qr = em.q(rHelix);
      if (zi == 0) {
        em.rapidXY(cx + qr, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        // Retract slightly off previous floor/wall before repositioning to helix start
        em.feedZ(zStart, v.feed);
        em.feedXY(cx + qr, cy, v.feed);
      }
      em.helixTo(ccw, cx, cy, qr, zStart, z, v.rampAngle, v.plunge);
      curR = qr;
    } else {
      if (zi == 0) {
        em.rapidXY(cx, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx, cy, v.feed);
      }
      em.feedZ(z, v.plunge);
      curR = 0;
    }

    // Concentric outward roughing rings
    const rings: number[] = [];
    if (rRough > curR + 1e-4) {
      const count = Math.max(1, Math.ceil((rRough - curR) / maxStep));
      for (let i = 1; i <= count; i++) {
        rings.push(curR + (rRough - curR) * (i / count));
      }
    }
    for (const r of rings) {
      const qr = em.q(r);
      em.feedXY(cx + qr, cy, v.feed);
      em.fullCircle(ccw, cx, cy, qr, undefined, undefined, v.feed);
    }

    // Wall finish pass
    if (effFinish > 1e-4) {
      const qr = em.q(rFinal);
      em.feedXY(cx + qr, cy, v.feed);
      em.fullCircle(ccw, cx, cy, qr, undefined, undefined, v.feed);
      // Spring off wall slightly before lifting
      const pull = Math.max(0, qr - Math.min(1, toolR * 0.25));
      em.feedXY(cx + pull, cy, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 3. Rectangular Pocket

/** Emits a closed rounded (or sharp) rectangle loop centered at (cx, cy) with half-extents (hx, hy). */
function emitRectLoop(em: Emitter, cx: number, cy: number, hx: number, hy: number, cornerPathR: number, ccw: boolean, feed: number) {
  const qcx = em.q(cx), qcy = em.q(cy);
  const qhx = em.q(Math.max(0, hx)), qhy = em.q(Math.max(0, hy));
  const qr = em.q(Math.max(0, Math.min(cornerPathR, qhx, qhy)));

  // Start at bottom-edge midpoint (qcx, qcy - qhy)
  em.feedXY(qcx, qcy - qhy, feed);

  if (qr <= 1e-4) {
    // Sharp toolpath corners (naturally leaves toolR fillet in pocket corners)
    if (ccw) {
      em.feedXY(qcx + qhx, qcy - qhy);
      em.feedXY(qcx + qhx, qcy + qhy);
      em.feedXY(qcx - qhx, qcy + qhy);
      em.feedXY(qcx - qhx, qcy - qhy);
      em.feedXY(qcx, qcy - qhy);
    } else {
      em.feedXY(qcx - qhx, qcy - qhy);
      em.feedXY(qcx - qhx, qcy + qhy);
      em.feedXY(qcx + qhx, qcy + qhy);
      em.feedXY(qcx + qhx, qcy - qhy);
      em.feedXY(qcx, qcy - qhy);
    }
    return;
  }

  // Rounded toolpath corners: exact orthogonal 90° arcs around each corner center
  const ix = qhx - qr;
  const iy = qhy - qr;
  if (ccw) {
    em.feedXY(qcx + ix, qcy - qhy);
    em.arc(true, qcx + qhx, qcy - iy, qcx + ix, qcy - iy);
    em.feedXY(qcx + qhx, qcy + iy);
    em.arc(true, qcx + ix, qcy + qhy, qcx + ix, qcy + iy);
    em.feedXY(qcx - ix, qcy + qhy);
    em.arc(true, qcx - qhx, qcy + iy, qcx - ix, qcy + iy);
    em.feedXY(qcx - qhx, qcy - iy);
    em.arc(true, qcx - ix, qcy - qhy, qcx - ix, qcy - iy);
    em.feedXY(qcx, qcy - qhy);
  } else {
    em.feedXY(qcx - ix, qcy - qhy);
    em.arc(false, qcx - qhx, qcy - iy, qcx - ix, qcy - iy);
    em.feedXY(qcx - qhx, qcy + iy);
    em.arc(false, qcx - ix, qcy + qhy, qcx - ix, qcy + iy);
    em.feedXY(qcx + ix, qcy + qhy);
    em.arc(false, qcx + qhx, qcy + iy, qcx + ix, qcy + iy);
    em.feedXY(qcx + qhx, qcy - iy);
    em.arc(false, qcx + ix, qcy - qhy, qcx + ix, qcy - iy);
    em.feedXY(qcx, qcy - qhy);
  }
}

function generateRectPocket(raw: Values, opts: MillGenerateOptions): MillProgramResult {
  const v = withMillDefaults(rectPocketOp, raw);
  const errors = validateCommon(v);
  if (!(v.width > v.toolDia + 1e-3) || !(v.length > v.toolDia + 1e-3)) {
    errors.push('Width and Length must be larger than Tool Ø');
  }
  if (v.cornerR < 0) {
    errors.push('Corner radius cannot be negative');
  } else if (v.cornerR > Math.min(v.width, v.length) / 2 + 1e-6) {
    errors.push('Corner radius exceeds half of Width or Length');
  }
  const cornerOrigin = Math.round(v.origin) == 1;
  const cxRaw = cornerOrigin ? v.x + v.width / 2 : v.x;
  const cyRaw = cornerOrigin ? v.y + v.length / 2 : v.y;
  const margin = Math.max(10, 0.2 * Math.max(v.width, v.length, 10));
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: cxRaw - v.width / 2 - margin, y0: cyRaw - v.length / 2 - margin,
    x1: cxRaw + v.width / 2 + margin, y1: cyRaw + v.length / 2 + margin,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const hxFin = v.width / 2 - toolR;
  const hyFin = v.length / 2 - toolR;
  const minHalf = Math.min(hxFin, hyFin);
  const effFinish = v.finish > 1e-4 ? Math.min(v.finish, minHalf * 0.45) : 0;
  const hxRough = Math.max(0, hxFin - effFinish);
  const hyRough = Math.max(0, hyFin - effFinish);
  // Clamp internal radial stepover to <= 0.68 * D so 90° diagonal corners never leave uncut islands (1/sqrt(2) = 0.707).
  const maxStep = Math.max(0.1, Math.min(v.stepover / 100, 0.68) * v.toolDia);
  const ccw = Math.round(v.cutDir) == 0;
  const entryMode = Math.round(v.entry); // 0=Ramp, 1=Helix, 2=Plunge
  const levels = zLevels(v.zTop, v.depth, v.stepdown);
  const cornerPathRFin = Math.max(0, v.cornerR - toolR);

  // Build outward concentric roughing offsets by marching inward from (hxRough, hyRough) then reversing.
  const roughLoops: [number, number][] = [];
  const steps = Math.max(1, Math.ceil(Math.min(hxRough, hyRough) / maxStep));
  for (let i = 1; i <= steps; i++) {
    const shrink = Math.min(hxRough, hyRough) * (1 - i / steps);
    roughLoops.push([Math.max(0, hxRough - shrink), Math.max(0, hyRough - shrink)]);
  }

  const em = new Emitter(opts.inches);
  const cx = em.q(cxRaw), cy = em.q(cyRaw);
  em.header('Rectangular Pocket', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  const approachZ = v.zTop + 1;
  const [innerHx, innerHy] = roughLoops[0];
  const canHelix = entryMode == 1 && Math.min(hxRough, hyRough) >= 0.12 * v.toolDia;
  const rHelix = canHelix ? Math.min(hxRough, hyRough, Math.max(0.15 * v.toolDia, 0.4 * v.toolDia)) : 0;
  const useRamp = entryMode == 0 || (entryMode == 1 && !canHelix);

  // Ramp endpoints along the longer inner center line (or a short safe segment within the rough pocket)
  const rampX = hxRough >= hyRough ? Math.max(innerHx, Math.min(hxRough, v.toolDia * 0.75)) : 0;
  const rampY = hxRough < hyRough ? Math.max(innerHy, Math.min(hyRough, v.toolDia * 0.75)) : 0;

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    if (canHelix) {
      const qr = em.q(rHelix);
      if (zi == 0) {
        em.rapidXY(cx + qr, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx + qr, cy, v.feed);
      }
      em.helixTo(ccw, cx, cy, qr, zStart, z, v.rampAngle, v.plunge);
    } else if (useRamp && (rampX > 1e-3 || rampY > 1e-3)) {
      const p0: [number, number] = [cx - rampX, cy - rampY];
      const p1: [number, number] = [cx + rampX, cy + rampY];
      if (zi == 0) {
        em.rapidXY(p0[0], p0[1]);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(p0[0], p0[1], v.feed);
      }
      em.linearRamp(p0, p1, zStart, z, v.rampAngle, v.plunge);
    } else {
      if (zi == 0) {
        em.rapidXY(cx, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx, cy, v.feed);
      }
      em.feedZ(z, v.plunge);
    }

    // Concentric roughing loops outward
    for (const [lhx, lhy] of roughLoops) {
      const shrinkFromFin = Math.max(hxFin - lhx, hyFin - lhy);
      const rLoop = Math.max(0, cornerPathRFin - shrinkFromFin);
      emitRectLoop(em, cx, cy, lhx, lhy, rLoop, ccw, v.feed);
    }

    // Wall finish pass
    if (effFinish > 1e-4) {
      emitRectLoop(em, cx, cy, hxFin, hyFin, cornerPathRFin, ccw, v.feed);
      // Pull off bottom wall toward center before lifting
      const pull = Math.min(1, hyFin * 0.25, toolR * 0.25);
      em.feedXY(cx, cy - hyFin + pull, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 4. Slot

function generateSlot(raw: Values, opts: MillGenerateOptions): MillProgramResult {
  const v = withMillDefaults(slotOp, raw);
  const errors = validateCommon(v);
  if (v.width < v.toolDia - 1e-4) {
    errors.push('Slot width must be at least Tool Ø');
  }
  if (v.length < v.width - 1e-4) {
    errors.push('Slot length must be at least Slot width');
  }

  const rad = v.angle * Math.PI / 180;
  const ux = Math.cos(rad), uy = Math.sin(rad);
  const nx = -uy, ny = ux;
  const halfLen = Math.max(0, (v.length - v.width) / 2);
  const startOrigin = Math.round(v.origin) == 1;
  // When Origin == Start, (x, y) is the center of the starting semicircle (so slot runs halfLen*2 along Angle)
  const cxRaw = startOrigin ? v.x + ux * halfLen : v.x;
  const cyRaw = startOrigin ? v.y + uy * halfLen : v.y;

  const end0x = cxRaw - ux * halfLen, end0y = cyRaw - uy * halfLen;
  const end1x = cxRaw + ux * halfLen, end1y = cyRaw + uy * halfLen;
  const slotR = v.width / 2;
  const minX = Math.min(end0x, end1x) - slotR;
  const maxX = Math.max(end0x, end1x) + slotR;
  const minY = Math.min(end0y, end1y) - slotR;
  const maxY = Math.max(end0y, end1y) + slotR;
  const margin = Math.max(10, 0.2 * Math.max(v.length, v.width, 10));
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: minX - margin, y0: minY - margin,
    x1: maxX + margin, y1: maxY + margin,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const rwFin = Math.max(0, (v.width - v.toolDia) / 2);
  const isWide = rwFin > 1e-3;
  const effFinish = isWide && v.finish > 1e-4 ? Math.min(v.finish, rwFin * 0.45) : 0;
  const rwRough = Math.max(0, rwFin - effFinish);
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const ccw = Math.round(v.cutDir) == 0;
  const useRamp = Math.round(v.entry) == 0 && halfLen > 1e-3;
  const levels = zLevels(v.zTop, v.depth, v.stepdown);

  const em = new Emitter(opts.inches);
  const c0x = em.q(end0x), c0y = em.q(end0y);
  const c1x = em.q(end1x), c1y = em.q(end1y);
  const approachZ = v.zTop + 1;
  em.header('Slot', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  /** Emits one closed stadium/obround loop at radial offset `r` around segment c0->c1. */
  const emitObround = (r: number) => {
    // Quantize normal offset (dx, dy) so start and end of each 180° cap are exact reflections around c0 / c1 -> zero arc error.
    const dx = em.q(nx * r), dy = em.q(ny * r);
    if (Math.hypot(dx, dy) <= 1e-4) {
      return;
    }
    if (ccw) {
      em.feedXY(c0x - dx, c0y - dy, v.feed);
      if (halfLen > 1e-4) {
        em.feedXY(c1x - dx, c1y - dy);
      }
      em.arc(true, c1x + dx, c1y + dy, c1x, c1y);
      if (halfLen > 1e-4) {
        em.feedXY(c0x + dx, c0y + dy);
      }
      em.arc(true, c0x - dx, c0y - dy, c0x, c0y);
    } else {
      em.feedXY(c0x + dx, c0y + dy, v.feed);
      if (halfLen > 1e-4) {
        em.feedXY(c1x + dx, c1y + dy);
      }
      em.arc(false, c1x - dx, c1y - dy, c1x, c1y);
      if (halfLen > 1e-4) {
        em.feedXY(c0x - dx, c0y - dy);
      }
      em.arc(false, c0x + dx, c0y + dy, c0x, c0y);
    }
  };

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    // Centerline entry (ramp along centerline, or plunge at c0 and sweep to c1)
    if (zi == 0) {
      em.rapidXY(c0x, c0y);
      em.feedZ(approachZ, v.plunge);
    } else if (isWide || useRamp) {
      em.feedZ(zStart, v.feed);
      em.feedXY(c0x, c0y, v.feed);
    }

    if (useRamp) {
      em.linearRamp([c0x, c0y], [c1x, c1y], zStart, z, v.rampAngle, v.plunge);
      // Ensure full centerline is clean at z
      em.feedXY(c1x, c1y, v.feed);
      em.feedXY(c0x, c0y, v.feed);
    } else {
      em.feedZ(z, v.plunge);
      if (halfLen > 1e-4) {
        em.feedXY(c1x, c1y, v.feed);
        if (isWide) {
          em.feedXY(c0x, c0y, v.feed);
        }
      }
    }

    if (isWide) {
      if (rwRough > 1e-4) {
        const count = Math.max(1, Math.ceil(rwRough / maxStep));
        for (let i = 1; i <= count; i++) {
          emitObround(rwRough * (i / count));
        }
      }
      if (effFinish > 1e-4) {
        emitObround(rwFin);
        // Pull off wall back to centerline before lifting
        em.feedXY(c0x, c0y, v.feed);
      }
    } else if (halfLen > 1e-4 && !useRamp && zi < levels.length - 1) {
      // Exact-width plunge slot: return to c0 on next pass automatically or stay at c1; bring back at current Z
      em.feedXY(c0x, c0y, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}
