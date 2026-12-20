import {formatStepLength, StepModel} from '../step/stepModel';
import {
  cloneOriginRefs, describeOriginOffset, describeOriginRefs, OriginRefs, solveOriginRefs,
} from './originRefs';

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

export interface CamStock {
  shape: StockShape
  mode: StockMode
  marginSideMm: number
  marginTopMm: number
  marginBottomMm: number
  /** Fixed box X size (mm) when mode == 'fixed' and shape == 'box'. */
  lengthMm?: number
  /** Fixed box Y size (mm) when mode == 'fixed' and shape == 'box'. */
  widthMm?: number
  /** Fixed cylinder or tube outer diameter (mm) when mode == 'fixed' and shape is round. */
  diameterMm?: number
  /** Fixed tube inner bore diameter (mm) when mode == 'fixed' and shape == 'tube'. */
  innerDiameterMm?: number
  /** Fixed height along Z (mm) when mode == 'fixed'. */
  heightMm?: number
}

export interface CamSetup {
  name: string
  wcs: WcsName
  up: SetupUp
  rotationDeg: RotationDeg
  /** Free tilt after up and rotation; absent means no tilt ([R179]). */
  tilt?: SetupTilt
  stock: CamStock
  originXY: OriginXY
  originZ: OriginZ
  /** Origin defined by model features; absent means the stock-box origin ([R182]). */
  originRefs?: OriginRefs
}

export interface OrientedBounds {
  min: Vec3
  max: Vec3
}

export interface EvaluatedSetup {
  setup: CamSetup
  /** Right-handed orthonormal basis [uX, uY, uZ] expressed in model coordinates. */
  basis: [Vec3, Vec3, Vec3]
  /** Model bounds in the oriented frame (mm). */
  modelOriented: OrientedBounds
  /** Stock bounds in the oriented frame (mm). */
  stockOriented: OrientedBounds
  /** Work origin in the oriented frame (mm). */
  originOriented: Vec3
  /** Work origin in model coordinates (mm). */
  originModel: Vec3
  /** Stock centre in model coordinates (mm). */
  stockCenterModel: Vec3
  /** Stock extents [dx, dy, dz] in oriented frame (mm). For cylinder/tube: [outerDiameter, outerDiameter, height]. */
  stockSize: Vec3
  /** Outer diameter (mm) when shape == 'cylinder' or 'tube'. */
  stockDiameter?: number
  /** Inner bore diameter (mm) when shape == 'tube'. */
  stockInnerDiameter?: number
  /** Stock height along up axis (mm). */
  stockHeight: number
  /** Model bounds in work coordinates (mm). */
  workModelBounds: OrientedBounds
  /** Stock bounds in work coordinates (mm). */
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
    stock: {
      shape: 'box',
      mode: 'auto',
      marginSideMm: 0,
      marginTopMm: 0,
      marginBottomMm: 0,
    },
    originXY: 'centre',
    originZ: 'stock-top',
  };
}

/**
 * Guesses the most likely stock shape (cylinder vs box) and machining Z-up axis from a loaded
 * STEP model's geometry, defaulting to centre of the stock top ([R109]).
 */
export function guessSetupForModel(model: StepModel, name = 'Setup 1'): CamSetup {
  const setup = defaultSetup(name);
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
    setup.stock.shape = bestCyl.isTube ? 'tube' : 'cylinder';
    setup.originXY = 'centre';
    setup.originZ = 'stock-top';
    return setup;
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
  setup.stock.shape = 'box';
  setup.originXY = 'centre';
  setup.originZ = 'stock-top';
  return setup;
}

export function cloneSetup(src: CamSetup, name: string): CamSetup {
  return {
    name,
    wcs: src.wcs,
    up: src.up.kind == 'face' ? {kind: 'face', faceId: src.up.faceId} : {kind: 'axis', axis: src.up.axis},
    rotationDeg: src.rotationDeg,
    ...(src.tilt ? {tilt: {axis: src.tilt.axis, deg: src.tilt.deg}} : {}),
    stock: {...src.stock},
    originXY: src.originXY,
    originZ: src.originZ,
    ...(src.originRefs ? {originRefs: cloneOriginRefs(src.originRefs)} : {}),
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

export function describeOrigin(setup: CamSetup): string {
  const xy: OriginXY = isRoundStock(setup.stock.shape) ? 'centre' : setup.originXY;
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

export function formatStockSize(ev: EvaluatedSetup, inches: boolean): string {
  const unit = inches ? 'in' : 'mm';
  if (ev.setup.stock.shape == 'tube' && ev.stockDiameter != undefined && ev.stockInnerDiameter != undefined) {
    return `OD \u00d8${formatStepLength(ev.stockDiameter, inches)} / ID \u00d8${formatStepLength(ev.stockInnerDiameter, inches)} \u00d7 ${formatStepLength(ev.stockHeight, inches)} ${unit}`;
  }
  if (ev.setup.stock.shape == 'cylinder' && ev.stockDiameter != undefined) {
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

/** Evaluates a setup against the loaded STEP model: basis, stock geometry, origin, and transforms. */
export function evaluateSetup(setup: CamSetup, model: StepModel): EvaluatedSetup {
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
  const {bounds: modelOriented, maxCylRadius, autoInnerRadius} = collectModelOrientedBounds(model, basis);
  const mMin = modelOriented.min;
  const mMax = modelOriented.max;
  const cx = (mMin[0] + mMax[0]) / 2;
  const cy = (mMin[1] + mMax[1]) / 2;

  const st = setup.stock;
  const autoBoxX = (mMax[0] - mMin[0]) + 2 * st.marginSideMm;
  const autoBoxY = (mMax[1] - mMin[1]) + 2 * st.marginSideMm;
  const autoHeight = (mMax[2] - mMin[2]) + st.marginTopMm + st.marginBottomMm;
  const autoDia = 2 * (maxCylRadius + st.marginSideMm);

  let sMinX: number, sMaxX: number, sMinY: number, sMaxY: number, sMinZ: number, sMaxZ: number;
  let stockDiameter: number | undefined;
  let stockInnerDiameter: number | undefined;

  if (isRoundStock(st.shape)) {
    const dia = st.mode == 'fixed' && st.diameterMm != undefined && st.diameterMm > 0 ? st.diameterMm : autoDia;
    const h = st.mode == 'fixed' && st.heightMm != undefined && st.heightMm > 0 ? st.heightMm : autoHeight;
    const r = dia / 2;
    stockDiameter = dia;
    if (st.shape == 'tube') {
      const autoInner = autoInnerRadius != undefined
          ? Math.max(0.1, 2 * (autoInnerRadius - st.marginSideMm))
          : dia / 2;
      const rawInner = st.mode == 'fixed' && st.innerDiameterMm != undefined && st.innerDiameterMm > 0
          ? st.innerDiameterMm
          : autoInner;
      stockInnerDiameter = Math.max(0.1, Math.min(rawInner, Math.max(0.1, dia - 0.1)));
    }
    sMinX = cx - r;
    sMaxX = cx + r;
    sMinY = cy - r;
    sMaxY = cy + r;
    sMaxZ = mMax[2] + st.marginTopMm;
    sMinZ = st.mode == 'fixed' && st.heightMm != undefined && st.heightMm > 0 ? sMaxZ - h : mMin[2] - st.marginBottomMm;
  } else {
    const lx = st.mode == 'fixed' && st.lengthMm != undefined && st.lengthMm > 0 ? st.lengthMm : autoBoxX;
    const wy = st.mode == 'fixed' && st.widthMm != undefined && st.widthMm > 0 ? st.widthMm : autoBoxY;
    const h = st.mode == 'fixed' && st.heightMm != undefined && st.heightMm > 0 ? st.heightMm : autoHeight;
    if (st.mode == 'fixed') {
      sMinX = cx - lx / 2;
      sMaxX = cx + lx / 2;
      sMinY = cy - wy / 2;
      sMaxY = cy + wy / 2;
      sMaxZ = mMax[2] + st.marginTopMm;
      sMinZ = sMaxZ - h;
    } else {
      sMinX = mMin[0] - st.marginSideMm;
      sMaxX = mMax[0] + st.marginSideMm;
      sMinY = mMin[1] - st.marginSideMm;
      sMaxY = mMax[1] + st.marginSideMm;
      sMaxZ = mMax[2] + st.marginTopMm;
      sMinZ = mMin[2] - st.marginBottomMm;
    }
  }

  const stockOriented: OrientedBounds = {
    min: cleanVec([sMinX, sMinY, sMinZ]),
    max: cleanVec([sMaxX, sMaxY, sMaxZ]),
  };
  const stockSize: Vec3 = cleanVec([sMaxX - sMinX, sMaxY - sMinY, sMaxZ - sMinZ]);

  const effectiveXY: OriginXY = isRoundStock(st.shape) ? 'centre' : setup.originXY;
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
  let zeroAt = describeOrigin(setup);
  if (setup.originRefs && setup.originRefs.refs.length > 0) {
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
  const stockCenterModel = orientedToModel([
    (sMinX + sMaxX) / 2,
    (sMinY + sMaxY) / 2,
    (sMinZ + sMaxZ) / 2,
  ]);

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
    basis,
    modelOriented,
    stockOriented,
    originOriented,
    originModel,
    stockCenterModel,
    stockSize,
    stockDiameter,
    stockInnerDiameter,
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
