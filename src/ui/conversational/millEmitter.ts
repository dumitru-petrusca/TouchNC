import {StockBox} from '../../toolpath/stockBox';

/**
 * G-code emission primitives for the conversational milling operations (millToolpaths.ts).
 *
 * Positions are given in mm (work coordinates) and written in the program's units (G21 or G20),
 * quantized to the emitted number grid so that arc start/end/centre points agree exactly.
 */

export const MM_PER_INCH = 25.4;

// ------------------------------------------------------------------ Emitter helper

export class Emitter {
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
export function lanePositions(start: number, end: number, maxStep: number): number[] {
  const span = Math.abs(end - start);
  if (span <= 1e-6) {
    return [start];
  }
  const n = Math.max(1, Math.ceil(span / maxStep));
  return Array.from({length: n + 1}, (_, i) => start + (end - start) * (i / n));
}
