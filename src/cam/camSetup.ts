import {formatStepLength, StepModel} from '../step/stepModel';
import {
  cloneOriginRefs, describeOriginOffset, describeOriginRefs, OriginRefs, solveOriginRefs,
} from './originRefs';
import {cloneHolding, SetupHolding} from './camHolding';
import {lostOriginError} from './planRefs';

/**
 * CAM setups and work coordinate systems ([R109]-[R114]).
 * Pure geometry: computes the oriented right-handed frame, auto or fixed box/cylinder stock,
 * work origin (X0 Y0 Z0), and model <-> work coordinate transforms.
 */

export type Vec3 = [number, number, number];

export const WCS_OPTIONS = ['G54', 'G55', 'G56', 'G57', 'G58', 'G59'] as const;
export type WcsName = typeof WCS_OPTIONS[number];

/** A plan has at most one setup per work offset; G59 is the last ([R110]). */
export const MAX_SETUPS = WCS_OPTIONS.length;

/** The work offset of the setup at `index` (0-based): Setup 1 → G54 … 6th → G59 ([R110]). */
export function wcsForIndex(index: number): WcsName {
  return WCS_OPTIONS[Math.min(Math.max(index, 0), WCS_OPTIONS.length - 1)];
}

/** Assigns each setup the work offset of its position; returns `setups` itself when already right. */
export function withIndexWcs(setups: CamSetup[]): CamSetup[] {
  if (setups.every((s, i) => s.wcs == wcsForIndex(i))) return setups;
  return setups.map((s, i) => s.wcs == wcsForIndex(i) ? s : {...s, wcs: wcsForIndex(i)});
}

export const TOO_MANY_SETUPS =
    `A plan has at most ${MAX_SETUPS} setups: work offsets are assigned by position (Setup 1 = G54) and G59 is the last.`;

export const UP_AXES = ['+Z', '-Z', '+X', '-X', '+Y', '-Y'] as const;
export type UpAxis = typeof UP_AXES[number];

export const ROTATION_DEGS = [0, 90, 180, 270] as const;
export type RotationDeg = typeof ROTATION_DEGS[number];

/** Axes of the setup's oriented frame a part can be tilted about ([R179]). */
export const TILT_AXES = ['X', 'Y'] as const;
export type TiltAxis = typeof TILT_AXES[number];

/** Largest tilt magnitude (degrees) a setup accepts ([R179]). */
export const MAX_TILT_DEG = 45;

/**
 * Free tilt of the part about the setup's X or Y axis, applied after up and rotation ([R179]):
 * the part is turned by `deg` (right-hand rule) as when clamped on a sine plate. `deg == 0` is no tilt.
 */
export interface SetupTilt {
  axis: TiltAxis
  deg: number
}

export const STOCK_SHAPES = ['box', 'cylinder', 'tube'] as const;
export type StockShape = typeof STOCK_SHAPES[number];

export function isRoundStock(shape: StockShape): boolean {
  return shape == 'cylinder' || shape == 'tube';
}

export const STOCK_MODES = ['auto', 'fixed'] as const;
export type StockMode = typeof STOCK_MODES[number];

export const ORIGIN_XY_OPTIONS = [
  'front-left', 'front-right', 'back-left', 'back-right', 'centre', 'back', 'front', 'left', 'right',
] as const;
export type OriginXY = typeof ORIGIN_XY_OPTIONS[number];

export const ORIGIN_Z_OPTIONS = ['stock-top', 'model-top', 'stock-bottom'] as const;
export type OriginZ = typeof ORIGIN_Z_OPTIONS[number];

export type SetupUp =
    | { kind: 'axis', axis: UpAxis }
    | { kind: 'face', faceId: number };

/**
 * The plan's one stock, shared by all setups, in model coordinates ([R188]). Its frame is
 * {@link stockBasis}: `axis` is the model direction of the stock top (the height; round stock: the
 * cylinder axis), and length/width run along the frame's X/Y (model axes, e.g. X and Y for `+Z`).
 */
export interface CamStock {
  shape: StockShape
  mode: StockMode
  /** Model direction of the stock top: height (and round stock's axis) runs along it ([R188]). */
  axis: UpAxis
  marginSideMm: number
  marginTopMm: number
  marginBottomMm: number
  /** Fixed box size along the stock frame's X (mm) when mode == 'fixed' and shape == 'box'. */
  lengthMm?: number
  /** Fixed box size along the stock frame's Y (mm) when mode == 'fixed' and shape == 'box'. */
  widthMm?: number
  /** Fixed cylinder or tube outer diameter (mm) when mode == 'fixed' and shape is round. */
  diameterMm?: number
  /** Fixed tube inner bore diameter (mm) when mode == 'fixed' and shape == 'tube'. */
  innerDiameterMm?: number
  /** Fixed height along `axis` (mm) when mode == 'fixed'. */
  heightMm?: number
}

/** Tight auto box stock with its top along model +Z. */
export function defaultStock(): CamStock {
  return {shape: 'box', mode: 'auto', axis: '+Z', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0};
}

export interface CamSetup {
  name: string
  wcs: WcsName
  up: SetupUp
  rotationDeg: RotationDeg
  /** Free tilt after up and rotation; absent means no tilt ([R179]). */
  tilt?: SetupTilt
  originXY: OriginXY
  originZ: OriginZ
  /** Origin defined by model features; absent means the stock-box origin ([R182]). */
  originRefs?: OriginRefs
  /** How the part is held (vise jaws or a note); absent means not set ([R191]). */
  holding?: SetupHolding
  /**
   * References lost when the model changed ([R246]), e.g. `origin face #12`, `clamp face #7`,
   * `up face #3`; cleared when the reference is set again.
   */
  unresolvedRefs?: string[]
}

export interface OrientedBounds {
  min: Vec3
  max: Vec3
}

/** The shared stock resolved against the model, in model coordinates ([R188]). */
export interface EvaluatedStock {
  stock: CamStock
  /** Stock frame [sX, sY, sZ] in model coordinates; sZ is the stock axis ({@link stockBasis}). */
  basis: [Vec3, Vec3, Vec3]
  /** The stock (round stock: its bounding box) in stock-frame coordinates (mm). */
  frameBounds: OrientedBounds
  /** [length, width, height] in the stock frame; round stock: [outer Ø, outer Ø, height] (mm). */
  size: Vec3
  /** Outer diameter (mm) of cylinder or tube stock. */
  diameter?: number
  /** Inner bore diameter (mm) of tube stock. */
  innerDiameter?: number
  /** Height along the stock axis (mm). */
  height: number
  /** Stock centre in model coordinates (mm). */
  centerModel: Vec3
  /** The 8 corners of the stock box (round stock: of its bounding box) in model coordinates. */
  cornersModel: Vec3[]
  /** Axis-aligned bounding box of the stock in model coordinates (mm). */
  modelBounds: OrientedBounds
}

export interface EvaluatedSetup {
  setup: CamSetup
  /** The shared plan stock in model coordinates ([R188]); this setup places it by `basis` ([R189]). */
  stock: EvaluatedStock
  /**
   * Shape the placed stock acts as in this setup: round stock stays round only while its axis is
   * vertical in the setup's frame; otherwise its bounding box (`box`) is used for now ([R189]).
   */
  stockShape: StockShape
  /** Right-handed orthonormal basis [uX, uY, uZ] expressed in model coordinates. */
  basis: [Vec3, Vec3, Vec3]
  /** Model bounds in the oriented frame (mm). */
  modelOriented: OrientedBounds
  /** Bounding box of the placed (turned) shared stock in the oriented frame (mm, [R189]). */
  stockOriented: OrientedBounds
  /** The 8 corners of the placed stock (round stock: of its own bounding box) in work coordinates. */
  stockCornersWork: Vec3[]
  /** Work origin in the oriented frame (mm). */
  originOriented: Vec3
  /** Work origin in model coordinates (mm). */
  originModel: Vec3
  /** Stock centre in model coordinates (mm). */
  stockCenterModel: Vec3
  /** Extents [dx, dy, dz] of the placed stock's bounding box in the oriented frame (mm). */
  stockSize: Vec3
  /** Outer diameter (mm) when `stockShape` is 'cylinder' or 'tube' (axis vertical in this setup). */
  stockDiameter?: number
  /** Inner bore diameter (mm) when `stockShape` is 'tube'. */
  stockInnerDiameter?: number
  /** Height of the placed stock's bounding box along the setup's Z (mm). */
  stockHeight: number
  /** Model bounds in work coordinates (mm). */
  workModelBounds: OrientedBounds
  /** Bounding box of the placed stock in work coordinates (mm, [R189]). */
  workStockBounds: OrientedBounds
  /** Human description of the origin, e.g. "front-left corner, stock top". */
  zeroAt: string
  /** Why the setup's origin references do not solve (the stock-box origin is used instead, [R183]). */
  originRefError?: string
  modelToWork(p: Vec3): Vec3
  workToModel(w: Vec3): Vec3
}

export function defaultSetup(name = 'Setup 1'): CamSetup {
  return {
    name,
    wcs: 'G54',
    up: {kind: 'axis', axis: '+Z'},
    rotationDeg: 0,
    originXY: 'centre',
    originZ: 'stock-top',
  };
}

/**
 * Guesses Setup 1's orientation from a loaded STEP model's geometry: the axis of a round part, else
 * `+Z` (or `+Y`/`+X` when its holes all lie along that axis), origin at the centre of the stock
 * top ([R109]). {@link guessStockForModel} gives the matching shared stock.
 */
export function guessSetupForModel(model: StepModel, name = 'Setup 1'): CamSetup {
  return {...guessForModel(model).setup, name};
}

/** The guessed shared stock ([R109], [R188]): tube, cylinder or box along Setup 1's up axis, tight. */
export function guessStockForModel(model: StepModel): CamStock {
  return guessForModel(model).stock;
}

function guessForModel(model: StepModel): { setup: CamSetup, stock: CamStock } {
  const setup = defaultSetup();
  const stock = defaultStock();
  const axes: Array<{ k: 0 | 1 | 2, a: 0 | 1 | 2, b: 0 | 1 | 2, label: UpAxis }> = [
    {k: 2, a: 0, b: 1, label: '+Z'},
    {k: 1, a: 0, b: 2, label: '+Y'},
    {k: 0, a: 1, b: 2, label: '+X'},
  ];

  // Check whether the part has a circular cross-section around a principal axis (cylinder or tube stock).
  let bestCyl: { axis: UpAxis, score: number, isTube: boolean } | undefined;
  for (const {k, a, b, label} of axes) {
    const da = model.size[a];
    const db = model.size[b];
    const halfMax = Math.max(da, db) / 2;
    if (halfMax <= 1e-6) continue;
    const aspect = Math.min(da, db) / Math.max(da, db);
    if (aspect < 0.85) continue;

    const ca = (model.bounds.min[a] + model.bounds.max[a]) / 2;
    const cb = (model.bounds.min[b] + model.bounds.max[b]) / 2;
    let maxR2 = 0;
    let minR2 = Infinity;
    let hasVerts = false;
    for (const part of model.parts) {
      const pos = part.positions;
      if (!pos || pos.length < 3) continue;
      hasVerts = true;
      for (let i = 0; i < pos.length; i += 3) {
        const ra = pos[i + a] - ca;
        const rb = pos[i + b] - cb;
        const r2 = ra * ra + rb * rb;
        if (r2 > maxR2) maxR2 = r2;
        if (r2 < minR2) minR2 = r2;
      }
    }
    if (!hasVerts) {
      maxR2 = (da / 2) * (da / 2) + (db / 2) * (db / 2);
      minR2 = 0;
    }
    const rRatio = Math.sqrt(maxR2) / halfMax;
    if (rRatio > 1.08) continue;

    const minR = hasVerts ? Math.sqrt(minR2) : 0;
    let cylArea = 0;
    let hasCircEvidence = false;
    let hasInnerBoreFace = false;
    for (const f of model.faces) {
      if (f.surfaceType == 'cylindrical' && f.axis && Math.abs(f.axis[k]) >= 0.98) {
        const concentric = f.center ? Math.hypot(f.center[a] - ca, f.center[b] - cb) <= 0.15 * halfMax : false;
        if ((f.radius != undefined && f.radius >= 0.2 * halfMax) || concentric) {
          cylArea += f.area;
          hasCircEvidence = true;
        }
        if (concentric && f.radius != undefined && f.radius > 0.1 * halfMax && f.radius < 0.95 * halfMax) {
          hasInnerBoreFace = true;
        }
      }
    }
    if (!hasCircEvidence) {
      for (const e of model.edges) {
        if (e.kind == 'circular' && e.axis && Math.abs(e.axis[k]) >= 0.98 && (e.radius ?? 0) >= 0.25 * halfMax) {
          hasCircEvidence = true;
          break;
        }
      }
    }
    if (!hasCircEvidence) continue;

    const isTube = hasInnerBoreFace && minR > 0.1 * halfMax && minR < 0.95 * halfMax;

    // Prefer axes with more cylindrical area, tighter circularity, and +Z on ties.
    const score = cylArea + (1.1 - rRatio) * 1000 + (k == 2 ? 10 : 0);
    if (!bestCyl || score > bestCyl.score) {
      bestCyl = {axis: label, score, isTube};
    }
  }

  if (bestCyl) {
    setup.up = {kind: 'axis', axis: bestCyl.axis};
    stock.shape = bestCyl.isTube ? 'tube' : 'cylinder';
    stock.axis = bestCyl.axis;
    return {setup, stock};
  }

  // Box stock: default +Z up, unless closed circular holes lie exclusively along Y or X (e.g. Y-up CAD export).
  const holeCount = [0, 0, 0];
  for (const e of model.edges) {
    if (e.kind == 'circular' && e.closed && e.axis) {
      for (let k = 0; k < 3; k++) {
        if (Math.abs(e.axis[k]) >= 0.98) holeCount[k]++;
      }
    }
  }
  if (holeCount[2] == 0) {
    if (holeCount[1] > 0 && holeCount[1] >= holeCount[0]) {
      setup.up = {kind: 'axis', axis: '+Y'};
    } else if (holeCount[0] > 0) {
      setup.up = {kind: 'axis', axis: '+X'};
    }
  }
  if (setup.up.kind == 'axis') stock.axis = setup.up.axis;
  return {setup, stock};
}

export function cloneSetup(src: CamSetup, name: string): CamSetup {
  return {
    name,
    wcs: src.wcs,
    up: src.up.kind == 'face' ? {kind: 'face', faceId: src.up.faceId} : {kind: 'axis', axis: src.up.axis},
    rotationDeg: src.rotationDeg,
    ...(src.tilt ? {tilt: {axis: src.tilt.axis, deg: src.tilt.deg}} : {}),
    originXY: src.originXY,
    originZ: src.originZ,
    ...(src.originRefs ? {originRefs: cloneOriginRefs(src.originRefs)} : {}),
    ...(src.holding ? {holding: cloneHolding(src.holding)} : {}),
    ...(src.unresolvedRefs?.length ? {unresolvedRefs: [...src.unresolvedRefs]} : {}),
  };
}

const cleanZero = (n: number) => Math.abs(n) < 1e-12 ? 0 : n;
const cleanVec = (v: Vec3): Vec3 => [cleanZero(v[0]), cleanZero(v[1]), cleanZero(v[2])];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

export function axisVector(axis: UpAxis): Vec3 {
  switch (axis) {
    case '+Z': return [0, 0, 1];
    case '-Z': return [0, 0, -1];
    case '+X': return [1, 0, 0];
    case '-X': return [-1, 0, 0];
    case '+Y': return [0, 1, 0];
    case '-Y': return [0, -1, 0];
  }
}

/**
 * Builds a right-handed orthonormal basis [uX, uY, uZ] in model space whose +Z is `upVec`,
 * then rotates X and Y counter-clockwise about +Z by `rotationDeg`.
 *
 * Uses the shortest-arc rotation from (0,0,1) to `upVec`, except for antipodal -Z which turns the
 * part over about the X axis (uX = +X, uY = -Y, uZ = -Z) per [R110]. Finally applies the optional
 * free `tilt` ({@link applyTilt}).
 */
export function computeBasis(upVec: Vec3, rotationDeg: RotationDeg, tilt?: SetupTilt): [Vec3, Vec3, Vec3] {
  return applyTilt(computeUntiltedBasis(upVec, rotationDeg), tilt);
}

/** Tilt angle of `setup` in degrees (0 when absent or not finite). */
export function tiltDeg(setup: CamSetup): number {
  const d = setup.tilt?.deg;
  return typeof d == 'number' && Number.isFinite(d) ? d : 0;
}

/**
 * Turns the part by `tilt.deg` about the frame's X or Y axis (right-hand rule, [R179]): a direction
 * (x, y, z) of the untilted frame becomes, for `Y`, (x·cos + z·sin, y, −x·sin + z·cos) and for `X`,
 * (x, y·cos − z·sin, y·sin + z·cos). Returns the tilted basis (still right-handed, orthonormal).
 */
export function applyTilt(basis: [Vec3, Vec3, Vec3], tilt?: SetupTilt): [Vec3, Vec3, Vec3] {
  const deg = tilt && Number.isFinite(tilt.deg) ? tilt.deg : 0;
  if (!tilt || deg == 0) return basis;
  const t = deg * Math.PI / 180;
  const c = Math.cos(t), s = Math.sin(t);
  const [uX, uY, uZ] = basis;
  const comb = (a: Vec3, ka: number, b: Vec3, kb: number): Vec3 =>
      cleanVec(normalize([a[0] * ka + b[0] * kb, a[1] * ka + b[1] * kb, a[2] * ka + b[2] * kb]));
  if (tilt.axis == 'Y') {
    return [comb(uX, c, uZ, s), uY, comb(uX, -s, uZ, c)];
  }
  return [uX, comb(uY, c, uZ, -s), comb(uY, s, uZ, c)];
}

function computeUntiltedBasis(upVec: Vec3, rotationDeg: RotationDeg): [Vec3, Vec3, Vec3] {
  const n = normalize(upVec);
  let uX: Vec3;
  let uY: Vec3;
  if (n[2] < -1 + 1e-6) {
    // Turned over about X
    uX = [1, 0, 0];
    uY = [0, -1, 0];
  } else {
    const k = 1 / (1 + n[2]);
    uX = [1 - n[0] * n[0] * k, -n[0] * n[1] * k, -n[0]];
    uY = [-n[0] * n[1] * k, 1 - n[1] * n[1] * k, -n[1]];
  }

  let rX: Vec3 = uX;
  let rY: Vec3 = uY;
  switch (rotationDeg) {
    case 90:
      rX = uY;
      rY = [-uX[0], -uX[1], -uX[2]];
      break;
    case 180:
      rX = [-uX[0], -uX[1], -uX[2]];
      rY = [-uY[0], -uY[1], -uY[2]];
      break;
    case 270:
      rX = [-uY[0], -uY[1], -uY[2]];
      rY = uX;
      break;
  }
  return [cleanVec(normalize(rX)), cleanVec(normalize(rY)), cleanVec(n)];
}

export function describeOriginXY(xy: OriginXY): string {
  switch (xy) {
    case 'front-left': return 'front-left corner';
    case 'front-right': return 'front-right corner';
    case 'back-left': return 'back-left corner';
    case 'back-right': return 'back-right corner';
    case 'centre': return 'centre';
    case 'back': return 'back edge centre';
    case 'front': return 'front edge centre';
    case 'left': return 'left edge centre';
    case 'right': return 'right edge centre';
  }
}

export function describeOriginZ(setup: CamSetup): string {
  if (setup.up.kind == 'face') {
    return `Face #${setup.up.faceId}`;
  }
  switch (setup.originZ) {
    case 'stock-top': return 'stock top';
    case 'model-top': return 'model top';
    case 'stock-bottom': return 'stock bottom';
  }
}

/** `centre, stock top` style text of the stock-box origin; round stock always uses `centre` ([R110]). */
export function describeOrigin(setup: CamSetup, stockShape: StockShape): string {
  const xy: OriginXY = isRoundStock(stockShape) ? 'centre' : setup.originXY;
  return `${describeOriginXY(xy)}, ${describeOriginZ(setup)}`;
}

export function describeUp(setup: CamSetup): string {
  return setup.up.kind == 'face' ? `Face #${setup.up.faceId}` : setup.up.axis;
}

/** `tilt Y 10°` style text, or '' when the setup is not tilted ([R180]). */
export function describeTilt(setup: CamSetup): string {
  const deg = tiltDeg(setup);
  if (deg == 0) return '';
  return `tilt ${setup.tilt!.axis} ${Number(deg.toFixed(3))}\u00b0`;
}

/** Full orientation, e.g. `+Z · 90° · tilt Y 10°` (rotation and tilt omitted when zero, [R180]). */
export function describeOrientation(setup: CamSetup): string {
  const parts = [describeUp(setup)];
  if (setup.rotationDeg) parts.push(`${setup.rotationDeg}\u00b0`);
  const tilt = describeTilt(setup);
  if (tilt) parts.push(tilt);
  return parts.join(' \u00b7 ');
}

/** The placed stock's size in a setup: Ø for round stock upright in it, else its bounding box ([R114], [R189]). */
export function formatStockSize(ev: EvaluatedSetup, inches: boolean): string {
  const unit = inches ? 'in' : 'mm';
  if (ev.stockShape == 'tube' && ev.stockDiameter != undefined && ev.stockInnerDiameter != undefined) {
    return `OD \u00d8${formatStepLength(ev.stockDiameter, inches)} / ID \u00d8${formatStepLength(ev.stockInnerDiameter, inches)} \u00d7 ${formatStepLength(ev.stockHeight, inches)} ${unit}`;
  }
  if (ev.stockShape == 'cylinder' && ev.stockDiameter != undefined) {
    return `\u00d8${formatStepLength(ev.stockDiameter, inches)} \u00d7 ${formatStepLength(ev.stockHeight, inches)} ${unit}`;
  }
  return `${formatStepLength(ev.stockSize[0], inches)} \u00d7 ${formatStepLength(ev.stockSize[1], inches)} \u00d7 ${formatStepLength(ev.stockSize[2], inches)} ${unit}`;
}

function collectModelOrientedBounds(model: StepModel, basis: [Vec3, Vec3, Vec3]): {
  bounds: OrientedBounds
  maxCylRadius: number
  autoInnerRadius?: number
} {
  const [uX, uY, uZ] = basis;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let hasVertices = false;

  for (const part of model.parts) {
    const pos = part.positions;
    if (!pos || pos.length < 3) continue;
    hasVertices = true;
    for (let i = 0; i < pos.length; i += 3) {
      const px = pos[i], py = pos[i + 1], pz = pos[i + 2];
      const qx = px * uX[0] + py * uX[1] + pz * uX[2];
      const qy = px * uY[0] + py * uY[1] + pz * uY[2];
      const qz = px * uZ[0] + py * uZ[1] + pz * uZ[2];
      if (qx < minX) minX = qx;
      if (qx > maxX) maxX = qx;
      if (qy < minY) minY = qy;
      if (qy > maxY) maxY = qy;
      if (qz < minZ) minZ = qz;
      if (qz > maxZ) maxZ = qz;
    }
  }

  // Fallback for synthetic test models without vertex buffers: use the 8 corners of model.bounds.
  const fallbackCorners: Vec3[] = [];
  if (!hasVertices) {
    const {min, max} = model.bounds;
    for (const x of [min[0], max[0]]) {
      for (const y of [min[1], max[1]]) {
        for (const z of [min[2], max[2]]) {
          fallbackCorners.push([x, y, z]);
          const qx = x * uX[0] + y * uX[1] + z * uX[2];
          const qy = x * uY[0] + y * uY[1] + z * uY[2];
          const qz = x * uZ[0] + y * uZ[1] + z * uZ[2];
          if (qx < minX) minX = qx;
          if (qx > maxX) maxX = qx;
          if (qy < minY) minY = qy;
          if (qy > maxY) maxY = qy;
          if (qz < minZ) minZ = qz;
          if (qz > maxZ) maxZ = qz;
        }
      }
    }
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  let maxR2 = 0;
  let minR2 = Infinity;
  if (hasVertices) {
    for (const part of model.parts) {
      const pos = part.positions;
      if (!pos || pos.length < 3) continue;
      for (let i = 0; i < pos.length; i += 3) {
        const px = pos[i], py = pos[i + 1], pz = pos[i + 2];
        const dx = px * uX[0] + py * uX[1] + pz * uX[2] - cx;
        const dy = px * uY[0] + py * uY[1] + pz * uY[2] - cy;
        const r2 = dx * dx + dy * dy;
        if (r2 > maxR2) maxR2 = r2;
        if (r2 < minR2) minR2 = r2;
      }
    }
  } else {
    minR2 = 0;
    for (const c of fallbackCorners) {
      const dx = dot(c, uX) - cx;
      const dy = dot(c, uY) - cy;
      const r2 = dx * dx + dy * dy;
      if (r2 > maxR2) maxR2 = r2;
    }
  }

  const maxCylRadius = Math.sqrt(maxR2);
  const minCylRadius = hasVertices && isFinite(minR2) ? Math.sqrt(minR2) : 0;
  let autoInnerRadius: number | undefined;
  if (minCylRadius > 0.1 * maxCylRadius && minCylRadius < 0.95 * maxCylRadius) {
    const hasInnerBore = model.faces.some(f =>
      f.surfaceType == 'cylindrical'
      && f.axis && Math.abs(dot(f.axis, uZ)) >= 0.98
      && f.center && Math.hypot(dot(f.center, uX) - cx, dot(f.center, uY) - cy) <= 0.15 * maxCylRadius
      && f.radius != undefined && f.radius > 0.1 * maxCylRadius && f.radius < 0.95 * maxCylRadius,
    );
    if (hasInnerBore) {
      autoInnerRadius = minCylRadius;
    }
  }

  return {
    bounds: {min: cleanVec([minX, minY, minZ]), max: cleanVec([maxX, maxY, maxZ])},
    maxCylRadius,
    autoInnerRadius,
  };
}

/** The stock frame [sX, sY, sZ] in model coordinates for a stock whose top points along `axis` ([R188]). */
export function stockBasis(axis: UpAxis): [Vec3, Vec3, Vec3] {
  return computeBasis(axisVector(axis), 0);
}

/** The signed model axis closest to direction `v`. */
export function nearestAxis(v: Vec3): UpAxis {
  const k = [0, 1, 2].reduce((best, i) => Math.abs(v[i]) > Math.abs(v[best]) ? i : best, 2);
  return `${v[k] < 0 ? '-' : '+'}${'XYZ'[k]}` as UpAxis;
}

const stockCache = new WeakMap<StepModel, Map<string, EvaluatedStock>>();

/**
 * Resolves the shared stock against the model in its own frame ([R188], [R113]): auto size is the
 * model's bounding box (round stock: the smallest circle about the box centre holding the model; a
 * tube's bore follows the model's coaxial through-bore) plus the margins; a fixed size is centred
 * on the model across the axis with its top `marginTopMm` above the model.
 */
export function evaluateStock(stock: CamStock, model: StepModel): EvaluatedStock {
  const key = JSON.stringify(stock);
  let perModel = stockCache.get(model);
  const hit = perModel?.get(key);
  if (hit) return hit;
  const basis = stockBasis(stock.axis ?? '+Z');
  const [sX, sY, sZ] = basis;
  const {bounds: mb, maxCylRadius, autoInnerRadius} = collectModelOrientedBounds(model, basis);
  const mMin = mb.min, mMax = mb.max;
  const cx = (mMin[0] + mMax[0]) / 2;
  const cy = (mMin[1] + mMax[1]) / 2;
  const st = stock;
  const fixed = st.mode == 'fixed';
  const fixedHeight = fixed && st.heightMm != undefined && st.heightMm > 0 ? st.heightMm : undefined;
  const maxZ = mMax[2] + st.marginTopMm;
  const minZ = fixedHeight != undefined ? maxZ - fixedHeight : mMin[2] - st.marginBottomMm;
  let min: Vec3, max: Vec3;
  let diameter: number | undefined;
  let innerDiameter: number | undefined;
  if (isRoundStock(st.shape)) {
    const autoDia = 2 * (maxCylRadius + st.marginSideMm);
    const dia = fixed && st.diameterMm != undefined && st.diameterMm > 0 ? st.diameterMm : autoDia;
    diameter = dia;
    if (st.shape == 'tube') {
      const autoInner = autoInnerRadius != undefined ? Math.max(0.1, 2 * (autoInnerRadius - st.marginSideMm)) : dia / 2;
      const rawInner = fixed && st.innerDiameterMm != undefined && st.innerDiameterMm > 0 ? st.innerDiameterMm : autoInner;
      innerDiameter = Math.max(0.1, Math.min(rawInner, Math.max(0.1, dia - 0.1)));
    }
    min = [cx - dia / 2, cy - dia / 2, minZ];
    max = [cx + dia / 2, cy + dia / 2, maxZ];
  } else if (fixed) {
    const lx = st.lengthMm != undefined && st.lengthMm > 0 ? st.lengthMm : (mMax[0] - mMin[0]) + 2 * st.marginSideMm;
    const wy = st.widthMm != undefined && st.widthMm > 0 ? st.widthMm : (mMax[1] - mMin[1]) + 2 * st.marginSideMm;
    min = [cx - lx / 2, cy - wy / 2, minZ];
    max = [cx + lx / 2, cy + wy / 2, maxZ];
  } else {
    min = [mMin[0] - st.marginSideMm, mMin[1] - st.marginSideMm, minZ];
    max = [mMax[0] + st.marginSideMm, mMax[1] + st.marginSideMm, maxZ];
  }
  min = cleanVec(min);
  max = cleanVec(max);
  const toModel = (q: Vec3): Vec3 => cleanVec([
    q[0] * sX[0] + q[1] * sY[0] + q[2] * sZ[0],
    q[0] * sX[1] + q[1] * sY[1] + q[2] * sZ[1],
    q[0] * sX[2] + q[1] * sY[2] + q[2] * sZ[2],
  ]);
  const cornersModel: Vec3[] = [];
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) cornersModel.push(toModel([x, y, z]));
    }
  }
  const modelBounds: OrientedBounds = {
    min: [0, 1, 2].map(i => Math.min(...cornersModel.map(c => c[i]))) as Vec3,
    max: [0, 1, 2].map(i => Math.max(...cornersModel.map(c => c[i]))) as Vec3,
  };
  const size = cleanVec([max[0] - min[0], max[1] - min[1], max[2] - min[2]]);
  const ev: EvaluatedStock = {
    stock,
    basis,
    frameBounds: {min, max},
    size,
    ...(diameter != undefined ? {diameter} : {}),
    ...(innerDiameter != undefined ? {innerDiameter} : {}),
    height: size[2],
    centerModel: toModel([(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]),
    cornersModel,
    modelBounds,
  };
  if (!perModel) {
    perModel = new Map();
    stockCache.set(model, perModel);
  }
  if (perModel.size > 32) perModel.clear();
  perModel.set(key, ev);
  return ev;
}

/**
 * Converts a setup's legacy per-setup stock (sizes and margins in its oriented frame) into the
 * shared model-frame stock ([R197]): an axis-up untilted setup keeps its shape, mode, margins and
 * sizes (length and width swap at 90°/270°); a tilted or face-up setup falls back to auto stock with
 * its margins along the model axis nearest its up direction (`upModel`).
 */
export function stockFromLegacySetupStock(
    setup: CamSetup,
    legacy: Omit<CamStock, 'axis'>,
    upModel: Vec3,
): CamStock {
  const margins = {marginSideMm: legacy.marginSideMm, marginTopMm: legacy.marginTopMm, marginBottomMm: legacy.marginBottomMm};
  if (setup.up.kind == 'axis' && tiltDeg(setup) == 0) {
    const swap = setup.rotationDeg == 90 || setup.rotationDeg == 270;
    const {lengthMm, widthMm, ...rest} = legacy;
    const length = swap ? widthMm : lengthMm;
    const width = swap ? lengthMm : widthMm;
    return {
      ...rest, ...margins, axis: setup.up.axis,
      ...(length != undefined ? {lengthMm: length} : {}),
      ...(width != undefined ? {widthMm: width} : {}),
    };
  }
  return {shape: legacy.shape, mode: 'auto', axis: nearestAxis(upModel), ...margins};
}

/**
 * Evaluates a setup against the loaded STEP model and the plan's shared stock ([R188], [R189]):
 * basis, the stock placed in the setup's frame (the same solid turned; its bounding box drives
 * stock-box origins and every consumer of stock bounds), origin, and transforms.
 */
export function evaluateSetup(setup: CamSetup, model: StepModel, stock: CamStock): EvaluatedSetup {
  let upVec: Vec3;
  let upFaceZ: number | undefined;
  if (setup.up.kind == 'face') {
    const face = model.faces[setup.up.faceId - 1];
    upVec = face?.normal ? face.normal : [0, 0, 1];
    const basisTmp = computeBasis(upVec, setup.rotationDeg, setup.tilt);
    if (face) {
      upFaceZ = dot(face.centroid, basisTmp[2]);
    }
  } else {
    upVec = axisVector(setup.up.axis);
  }

  const basis = computeBasis(upVec, setup.rotationDeg, setup.tilt);
  const [uX, uY, uZ] = basis;
  const {bounds: modelOriented} = collectModelOrientedBounds(model, basis);
  const mMin = modelOriented.min;
  const mMax = modelOriented.max;

  // the shared stock, turned into this setup's frame ([R189])
  const es = evaluateStock(stock, model);
  const toOriented = (p: Vec3): Vec3 => [dot(p, uX), dot(p, uY), dot(p, uZ)];
  const axisO = toOriented(es.basis[2]);
  const round = isRoundStock(stock.shape) && es.diameter != undefined;
  let sMin: Vec3, sMax: Vec3;
  if (round) {
    const c = toOriented(es.centerModel);
    const r = es.diameter! / 2;
    const half = axisO.map(a => Math.abs(a) * es.height / 2 + r * Math.sqrt(Math.max(0, 1 - a * a))) as Vec3;
    sMin = [c[0] - half[0], c[1] - half[1], c[2] - half[2]];
    sMax = [c[0] + half[0], c[1] + half[1], c[2] + half[2]];
  } else {
    const cs = es.cornersModel.map(toOriented);
    sMin = [0, 1, 2].map(i => Math.min(...cs.map(c => c[i]))) as Vec3;
    sMax = [0, 1, 2].map(i => Math.max(...cs.map(c => c[i]))) as Vec3;
  }
  sMin = cleanVec(sMin);
  sMax = cleanVec(sMax);
  const [sMinX, sMinY, sMinZ] = sMin;
  const [sMaxX, sMaxY, sMaxZ] = sMax;
  const upright = round && Math.abs(axisO[2]) >= 1 - 1e-9;
  const stockShape: StockShape = upright ? stock.shape : 'box';

  const stockOriented: OrientedBounds = {min: sMin, max: sMax};
  const stockSize: Vec3 = cleanVec([sMaxX - sMinX, sMaxY - sMinY, sMaxZ - sMinZ]);

  const effectiveXY: OriginXY = isRoundStock(stock.shape) ? 'centre' : setup.originXY;
  let ox: number;
  let oy: number;
  switch (effectiveXY) {
    case 'front-left': ox = sMinX; oy = sMinY; break;
    case 'front-right': ox = sMaxX; oy = sMinY; break;
    case 'back-left': ox = sMinX; oy = sMaxY; break;
    case 'back-right': ox = sMaxX; oy = sMaxY; break;
    case 'centre': ox = (sMinX + sMaxX) / 2; oy = (sMinY + sMaxY) / 2; break;
    case 'back': ox = (sMinX + sMaxX) / 2; oy = sMaxY; break;
    case 'front': ox = (sMinX + sMaxX) / 2; oy = sMinY; break;
    case 'left': ox = sMinX; oy = (sMinY + sMaxY) / 2; break;
    case 'right': ox = sMaxX; oy = (sMinY + sMaxY) / 2; break;
  }

  let oz: number;
  if (upFaceZ != undefined) {
    oz = upFaceZ;
  } else {
    switch (setup.originZ) {
      case 'stock-top': oz = sMaxZ; break;
      case 'model-top': oz = mMax[2]; break;
      case 'stock-bottom': oz = sMinZ; break;
    }
  }

  // Origin references override the stock-box choice for the axes they fix ([R182], [R183]).
  let originRefError: string | undefined;
  let zeroAt = describeOrigin(setup, stock.shape);
  const lostOrigin = lostOriginError(setup);
  if (lostOrigin) {
    // origin references lost when the model changed ([R246]): the stock-box origin, flagged
    originRefError = lostOrigin;
  } else if (setup.originRefs && setup.originRefs.refs.length > 0) {
    const stockXY = describeOriginXY(effectiveXY);
    const stockZ = describeOriginZ(setup);
    const solved = solveOriginRefs(setup.originRefs, model, basis, [ox, oy, oz],
        {X: `stock ${stockXY}`, Y: `stock ${stockXY}`, Z: stockZ});
    if (solved.ok) {
      [ox, oy, oz] = solved.origin;
      zeroAt = [describeOriginRefs(setup.originRefs, model, stockXY, stockZ), describeOriginOffset(setup.originRefs)]
          .filter(Boolean).join(' \u00b7 ');
    } else {
      originRefError = solved.error;
    }
  }

  const originOriented: Vec3 = cleanVec([ox, oy, oz]);
  const orientedToModel = (q: Vec3): Vec3 => cleanVec([
    q[0] * uX[0] + q[1] * uY[0] + q[2] * uZ[0],
    q[0] * uX[1] + q[1] * uY[1] + q[2] * uZ[1],
    q[0] * uX[2] + q[1] * uY[2] + q[2] * uZ[2],
  ]);

  const originModel = orientedToModel(originOriented);

  const modelToWork = (p: Vec3): Vec3 => cleanVec([
    dot(p, uX) - originOriented[0],
    dot(p, uY) - originOriented[1],
    dot(p, uZ) - originOriented[2],
  ]);
  const workToModel = (w: Vec3): Vec3 => orientedToModel([
    w[0] + originOriented[0],
    w[1] + originOriented[1],
    w[2] + originOriented[2],
  ]);

  return {
    setup,
    stock: es,
    stockShape,
    basis,
    modelOriented,
    stockOriented,
    stockCornersWork: es.cornersModel.map(modelToWork),
    originOriented,
    originModel,
    stockCenterModel: es.centerModel,
    stockSize,
    ...(upright ? {stockDiameter: es.diameter} : {}),
    ...(upright && es.innerDiameter != undefined ? {stockInnerDiameter: es.innerDiameter} : {}),
    stockHeight: stockSize[2],
    workModelBounds: {
      min: cleanVec([mMin[0] - ox, mMin[1] - oy, mMin[2] - oz]),
      max: cleanVec([mMax[0] - ox, mMax[1] - oy, mMax[2] - oz]),
    },
    workStockBounds: {
      min: cleanVec([sMinX - ox, sMinY - oy, sMinZ - oz]),
      max: cleanVec([sMaxX - ox, sMaxY - oy, sMaxZ - oz]),
    },
    zeroAt,
    ...(originRefError ? {originRefError} : {}),
    modelToWork,
    workToModel,
  };
}

/** Tight auto box stock (with `overrides`) whose top points along `setup`'s up axis (`+Z` for a face). */
export function stockAlong(setup: CamSetup, overrides: Partial<CamStock> = {}): CamStock {
  return {...defaultStock(), ...(setup.up.kind == 'axis' ? {axis: setup.up.axis} : {}), ...overrides};
}
