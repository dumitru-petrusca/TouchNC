/**
 * Pure data model and geometry helpers for STEP CAD models imported via occt-import-js.
 * Kept free of DOM and WebGL dependencies so parsing, bounds, B-rep face & edge analysis,
 * cylinder/arc detection, boundary-edge extraction, and measurements can be unit tested directly.
 */

export interface OcctNode {
  name?: string
  meshes?: number[]
  children?: OcctNode[]
}

export interface OcctBrepFace {
  first: number
  last: number
  color?: number[] | null
}

export interface OcctMesh {
  name?: string
  color?: number[] | null
  brep_faces?: OcctBrepFace[]
  attributes: {
    position: { array: ArrayLike<number> }
    normal?: { array: ArrayLike<number> }
  }
  index: { array: ArrayLike<number> }
}

export interface OcctResult {
  success: boolean
  root?: OcctNode
  meshes: OcctMesh[]
}

export interface StepBounds {
  min: [number, number, number]
  max: [number, number, number]
}

export type StepSurfaceType = 'planar' | 'cylindrical' | 'curved';
export type StepEdgeKind = 'straight' | 'circular' | 'curved';

export interface StepFace {
  /** 1-based face number across the entire STEP model. */
  id: number
  meshIndex: number
  meshName: string
  /** Inclusive triangle index range inside the owning part's indexBuffer. */
  firstTriangle: number
  lastTriangle: number
  triangleCount: number
  color?: [number, number, number]
  bounds: StepBounds
  /** Area-weighted centroid in mm. */
  centroid: [number, number, number]
  /** Surface area in mm². */
  area: number
  surfaceType: StepSurfaceType
  planar: boolean
  /** Average outward unit normal when `surfaceType == 'planar'`. */
  normal?: [number, number, number]
  /** Cylinder axis unit vector when `surfaceType == 'cylindrical'`. */
  axis?: [number, number, number]
  /** Point on the cylinder axis (at axial midpoint of the face) when `surfaceType == 'cylindrical'`. */
  center?: [number, number, number]
  /** Cylinder radius in mm when `surfaceType == 'cylindrical'`. */
  radius?: number
  /** 1-based IDs of B-rep edges bounding this face. */
  edgeIds: number[]
  /** 1-based IDs of B-rep faces sharing an edge with this face. */
  adjacentFaceIds: number[]
}

export interface StepEdge {
  /** 1-based edge number across the entire STEP model. */
  id: number
  meshIndex: number
  meshName: string
  /** 1-based IDs of incident B-rep faces. */
  faceIds: number[]
  kind: StepEdgeKind
  closed: boolean
  /** Total polyline length in mm. */
  length: number
  /** Ordered 3D polyline vertices [x0,y0,z0, x1,y1,z1, ...] in mm. */
  points: Float32Array
  bounds: StepBounds
  start: [number, number, number]
  end: [number, number, number]
  /** Unit direction vector when `kind == 'straight'`. */
  direction?: [number, number, number]
  /** Circle/arc centre in mm when `kind == 'circular'`. */
  center?: [number, number, number]
  /** Circle/arc radius in mm when `kind == 'circular'`. */
  radius?: number
  /** Circle/arc plane unit normal when `kind == 'circular'`. */
  axis?: [number, number, number]
}

export interface StepPart {
  index: number
  name: string
  positions: Float32Array
  normals?: Float32Array
  indexBuffer: Uint32Array
  color?: [number, number, number]
  faces: StepFace[]
  edges: StepEdge[]
  triangleCount: number
  bounds: StepBounds
}

/** Where a STEP file was opened from: this device, the controller's SD card or Dropbox ([R96], [R175]). */
export type StepSource = 'local' | 'sd' | 'dropbox'

export interface StepModel {
  fileName: string
  source: StepSource
  sourcePath?: string
  parts: StepPart[]
  /** Flat list of all faces, ordered by 1-based `id` (`faces[id - 1]`). */
  faces: StepFace[]
  /** Flat list of all B-rep edges, ordered by 1-based `id` (`edges[id - 1]`). */
  edges: StepEdge[]
  bounds: StepBounds
  /** Overall extents [dx, dy, dz] in mm. */
  size: [number, number, number]
  triangleCount: number
}

export type MeasureTarget =
    | { kind: 'face', id: number }
    | { kind: 'edge', id: number }
    | { kind: 'point', point: [number, number, number] };

export interface MeasureResult {
  minDistanceMm: number
  centerDistanceMm: number
  deltaMm: [number, number, number]
  closestPointA: [number, number, number]
  closestPointB: [number, number, number]
  angleDeg?: number
}

/** Returns true if `name` has a `.step` or `.stp` extension (case-insensitive). */
export function isStepFileName(name: string): boolean {
  return /\.(step|stp)$/i.test(name.trim());
}

function normalizeColor(c?: number[] | null): [number, number, number] | undefined {
  if (!c || c.length < 3 || !isFinite(c[0]) || !isFinite(c[1]) || !isFinite(c[2])) {
    return undefined;
  }
  return [
    Math.max(0, Math.min(1, c[0])),
    Math.max(0, Math.min(1, c[1])),
    Math.max(0, Math.min(1, c[2])),
  ];
}

function emptyBounds(): StepBounds {
  return {min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity]};
}

function expandPoint(b: StepBounds, x: number, y: number, z: number) {
  if (x < b.min[0]) b.min[0] = x;
  if (y < b.min[1]) b.min[1] = y;
  if (z < b.min[2]) b.min[2] = z;
  if (x > b.max[0]) b.max[0] = x;
  if (y > b.max[1]) b.max[1] = y;
  if (z > b.max[2]) b.max[2] = z;
}

function expandBounds(target: StepBounds, src: StepBounds) {
  if (!isFinite(src.min[0])) {
    return;
  }
  expandPoint(target, src.min[0], src.min[1], src.min[2]);
  expandPoint(target, src.max[0], src.max[1], src.max[2]);
}

type Vec3 = [number, number, number];

function vSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vScale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function vDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function vNorm(a: Vec3): Vec3 | undefined {
  const l = vLen(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : undefined;
}

function circumcircle2D(
    ax: number, ay: number,
    bx: number, by: number,
    cx: number, cy: number,
): { x: number, y: number, r: number } | undefined {
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-10) {
    return undefined;
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  if (!isFinite(ux) || !isFinite(uy) || !isFinite(r) || r <= 1e-6) {
    return undefined;
  }
  return {x: ux, y: uy, r};
}

/** Normalizes and fills any gaps in `brep_faces` so every triangle belongs to a face. */
function normalizeFaceRanges(
    rawFaces: OcctBrepFace[] | undefined,
    triangleCount: number,
): Array<{ first: number, last: number, color?: [number, number, number] }> {
  if (triangleCount <= 0) {
    return [];
  }
  const valid = (rawFaces ?? [])
      .map(f => ({
        first: Math.max(0, Math.min(triangleCount - 1, Math.floor(f.first))),
        last: Math.max(0, Math.min(triangleCount - 1, Math.floor(f.last))),
        color: normalizeColor(f.color),
      }))
      .filter(f => f.first <= f.last)
      .sort((a, b) => a.first - b.first);

  if (valid.length == 0) {
    return [{first: 0, last: triangleCount - 1}];
  }

  const out: Array<{ first: number, last: number, color?: [number, number, number] }> = [];
  let cursor = 0;
  for (const f of valid) {
    if (f.first > cursor) {
      out.push({first: cursor, last: f.first - 1});
    }
    const first = Math.max(cursor, f.first);
    if (first <= f.last) {
      out.push({first, last: f.last, color: f.color});
      cursor = f.last + 1;
    }
  }
  if (cursor < triangleCount) {
    out.push({first: cursor, last: triangleCount - 1});
  }
  return out;
}

/** Least-squares circle fit (Kåsa) in 2D; eliminates Float32 short-arc jitter vs 3-point circumcircle. */
function fitCircleLeastSquares2D(pts: Array<{ x: number, y: number }>): { x: number, y: number, r: number } | undefined {
  if (pts.length < 3) return undefined;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length;
  my /= pts.length;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of pts) {
    const u = p.x - mx, v = p.y - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12) return undefined;
  const rhs1 = 0.5 * (suuu + suvv);
  const rhs2 = 0.5 * (svvv + svuu);
  const uc = (rhs1 * svv - rhs2 * suv) / det;
  const vc = (suu * rhs2 - suv * rhs1) / det;
  const cx = mx + uc, cy = my + vc;
  let rSum = 0;
  for (const p of pts) rSum += Math.hypot(p.x - cx, p.y - cy);
  const r = rSum / pts.length;
  return isFinite(r) && r > 1e-6 ? {x: cx, y: cy, r} : undefined;
}

/** Smallest-eigenvalue unit eigenvector of a 3x3 real symmetric matrix via Jacobi rotations. */
function minEigenvectorSym3(
    m00: number, m01: number, m02: number,
    m11: number, m12: number, m22: number,
): Vec3 {
  const a = [
    [m00, m01, m02],
    [m01, m11, m12],
    [m02, m12, m22],
  ];
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const pairs: Array<[number, number]> = [[0, 1], [0, 2], [1, 2]];
  for (let iter = 0; iter < 15; iter++) {
    let maxOff = 0;
    for (const [p, q] of pairs) {
      const apq = a[p][q];
      if (Math.abs(apq) > maxOff) maxOff = Math.abs(apq);
      if (Math.abs(apq) < 1e-15) continue;
      const tau = (a[q][q] - a[p][p]) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;
      const app = a[p][p], aqq = a[q][q];
      a[p][p] = app - t * apq;
      a[q][q] = aqq + t * apq;
      a[p][q] = a[q][p] = 0;
      for (let r = 0; r < 3; r++) {
        if (r == p || r == q) continue;
        const arp = a[r][p], arq = a[r][q];
        a[r][p] = a[p][r] = c * arp - s * arq;
        a[r][q] = a[q][r] = s * arp + c * arq;
      }
      for (let r = 0; r < 3; r++) {
        const vrp = v[r][p], vrq = v[r][q];
        v[r][p] = c * vrp - s * vrq;
        v[r][q] = s * vrp + c * vrq;
      }
    }
    if (maxOff < 1e-14) break;
  }
  let minIdx = 0;
  if (a[1][1] < a[minIdx][minIdx]) minIdx = 1;
  if (a[2][2] < a[minIdx][minIdx]) minIdx = 2;
  return vNorm([v[0][minIdx], v[1][minIdx], v[2][minIdx]]) ?? [0, 0, 1];
}

/** Solves an n×n linear system A x = b via Gaussian elimination with partial pivoting. */
function solveLinearSystem(A: number[][], b: number[]): number[] | undefined {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) { maxVal = v; piv = r; }
    }
    if (maxVal < 1e-14) return undefined;
    if (piv != col) [M[col], M[piv]] = [M[piv], M[col]];
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r == col) continue;
      const f = M[r][col];
      if (f == 0) continue;
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map(row => row[n]);
}

/**
 * Geometric nonlinear least-squares (Levenberg-Marquardt) refinement of a cylinder (axis, center, radius)
 * against its 3D vertices. Eliminates normal-tilt error from staggered/oblique triangulation on short arcs.
 */
function refineCylinderGeometric(
    pts: Vec3[],
    initAxis: Vec3,
    initCenter: Vec3,
    initRadius: number,
): { axis: Vec3, center: Vec3, radius: number } {
  if (pts.length < 6) return {axis: initAxis, center: initCenter, radius: initRadius};
  const evalRms = (ax: Vec3, c: Vec3, rad: number): number => {
    let sumSq = 0;
    for (const p of pts) {
      const qx = p[0] - c[0], qy = p[1] - c[1], qz = p[2] - c[2];
      const z = qx * ax[0] + qy * ax[1] + qz * ax[2];
      const dx = qx - z * ax[0], dy = qy - z * ax[1], dz = qz - z * ax[2];
      const e = Math.hypot(dx, dy, dz) - rad;
      sumSq += e * e;
    }
    return Math.sqrt(sumSq / pts.length);
  };

  let axis: Vec3 = [...initAxis];
  let center: Vec3 = [...initCenter];
  let radius = initRadius;
  let rms = evalRms(axis, center, radius);
  if (rms < 1e-7) return {axis, center, radius};
  let lambda = 1e-6;

  for (let iter = 0; iter < 12; iter++) {
    const ref: Vec3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const u = vNorm(vCross(axis, ref))!;
    const v = vCross(axis, u);

    const JTJ = Array.from({length: 5}, () => [0, 0, 0, 0, 0]);
    const JTe = [0, 0, 0, 0, 0];
    for (const p of pts) {
      const q: Vec3 = [p[0] - center[0], p[1] - center[1], p[2] - center[2]];
      const x = vDot(q, u), y = vDot(q, v), z = vDot(q, axis);
      const r = Math.hypot(x, y);
      if (r < 1e-9) continue;
      const rx = x / r, ry = y / r;
      const e = r - radius;
      const J = [-rx, -ry, -z * rx, -z * ry, -1];
      for (let i = 0; i < 5; i++) {
        JTe[i] -= J[i] * e;
        for (let j = i; j < 5; j++) JTJ[i][j] += J[i] * J[j];
      }
    }
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < i; j++) JTJ[i][j] = JTJ[j][i];
      JTJ[i][i] += lambda * Math.max(1, JTJ[i][i]);
    }
    const delta = solveLinearSystem(JTJ, JTe);
    if (!delta) break;
    const candCenter: Vec3 = [
      center[0] + delta[0] * u[0] + delta[1] * v[0],
      center[1] + delta[0] * u[1] + delta[1] * v[1],
      center[2] + delta[0] * u[2] + delta[1] * v[2],
    ];
    const candAxis = vNorm([
      axis[0] + delta[2] * u[0] + delta[3] * v[0],
      axis[1] + delta[2] * u[1] + delta[3] * v[1],
      axis[2] + delta[2] * u[2] + delta[3] * v[2],
    ]);
    const candRadius = radius + delta[4];
    if (!candAxis || !(candRadius > 1e-4) || candRadius > 1e5) {
      lambda *= 10;
      continue;
    }
    const candRms = evalRms(candAxis, candCenter, candRadius);
    if (candRms < rms) {
      const impr = rms - candRms;
      axis = candAxis;
      center = candCenter;
      radius = candRadius;
      rms = candRms;
      lambda = Math.max(1e-9, lambda * 0.3);
      if (impr < 1e-9 || rms < 1e-7) break;
    } else {
      lambda *= 10;
      if (lambda > 1e6) break;
    }
  }
  return {axis, center, radius};
}

/** Fits a cylinder to a non-planar face when triangle normals are orthogonal to a shared axis. */
function detectCylinder(
    triNormals: Vec3[],
    uniqueVerts: Vec3[],
): { axis: Vec3, center: Vec3, radius: number } | undefined {
  if (triNormals.length < 2 || uniqueVerts.length < 4) {
    return undefined;
  }
  // Reject planar/near-planar faces quickly before fitting the least-squares axis.
  const n0 = triNormals[0];
  let bestMag = 0;
  for (let i = 1; i < triNormals.length; i++) {
    const m = vLen(vCross(n0, triNormals[i]));
    if (m > bestMag) bestMag = m;
  }
  if (bestMag < 0.08) {
    return undefined;
  }
  // Initial least-squares cylinder axis from triangle normals.
  let m00 = 0, m01 = 0, m02 = 0, m11 = 0, m12 = 0, m22 = 0;
  for (const n of triNormals) {
    m00 += n[0] * n[0];
    m01 += n[0] * n[1];
    m02 += n[0] * n[2];
    m11 += n[1] * n[1];
    m12 += n[1] * n[2];
    m22 += n[2] * n[2];
  }
  const axis = minEigenvectorSym3(m00, m01, m02, m11, m12, m22);
  // Canonicalize axis sign so +Z/+Y/+X is preferred for readability.
  const canonicalAxis: Vec3 =
      (Math.abs(axis[2]) >= Math.abs(axis[0]) && Math.abs(axis[2]) >= Math.abs(axis[1]))
          ? (axis[2] < 0 ? vScale(axis, -1) : axis)
          : (Math.abs(axis[1]) >= Math.abs(axis[0])
              ? (axis[1] < 0 ? vScale(axis, -1) : axis)
              : (axis[0] < 0 ? vScale(axis, -1) : axis));

  // Every face triangle normal must be nearly perpendicular to the cylinder axis.
  for (const n of triNormals) {
    if (Math.abs(vDot(n, canonicalAxis)) > 0.035) {
      return undefined;
    }
  }

  // Project vertices onto a 2D orthonormal frame perpendicular to the axis.
  const ref: Vec3 = Math.abs(canonicalAxis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = vNorm(vCross(canonicalAxis, ref))!;
  const v = vCross(canonicalAxis, u);

  const proj = uniqueVerts.map(p => ({
    x: vDot(p, u),
    y: vDot(p, v),
    z: vDot(p, canonicalAxis),
  }));

  // Deduplicate 2D projected points to pick 3 well-separated points on the circular cross-section.
  const pts2d: Array<{ x: number, y: number }> = [];
  const seen2d = new Set<string>();
  let minZ = Infinity, maxZ = -Infinity;
  for (const p of proj) {
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
    const k = `${Math.round(p.x * 200)},${Math.round(p.y * 200)}`;
    if (!seen2d.has(k)) {
      seen2d.add(k);
      pts2d.push({x: p.x, y: p.y});
    }
  }
  if (pts2d.length < 3) {
    return undefined;
  }

  // Fit least-squares circle over all unique 2D points (falls back to max-area 3-point circumcircle).
  let circle = fitCircleLeastSquares2D(pts2d);
  if (!circle) {
    const p0 = pts2d[0];
    let p1 = pts2d[1];
    let maxD = -1;
    for (const p of pts2d) {
      const d = Math.hypot(p.x - p0.x, p.y - p0.y);
      if (d > maxD) {
        maxD = d;
        p1 = p;
      }
    }
    let p2 = pts2d[2];
    let maxArea2 = -1;
    for (const p of pts2d) {
      const area2 = Math.abs((p1.x - p0.x) * (p.y - p0.y) - (p1.y - p0.y) * (p.x - p0.x));
      if (area2 > maxArea2) {
        maxArea2 = area2;
        p2 = p;
      }
    }
    circle = circumcircle2D(p0.x, p0.y, p1.x, p1.y, p2.x, p2.y);
  }
  if (!circle || circle.r > 1e5) {
    return undefined;
  }

  const tol = Math.max(0.03, circle.r * 0.02);
  for (const p of pts2d) {
    if (Math.abs(Math.hypot(p.x - circle.x, p.y - circle.y) - circle.r) > tol) {
      return undefined;
    }
  }

  const midZ = 0.5 * (minZ + maxZ);
  const initCenter = vAdd(
      vAdd(vScale(u, circle.x), vScale(v, circle.y)),
      vScale(canonicalAxis, midZ),
  );
  const refined = refineCylinderGeometric(uniqueVerts, canonicalAxis, initCenter, circle.r);
  // Re-canonicalize axis sign and re-center along the refined axis's axial midpoint.
  const rAxis: Vec3 =
      (Math.abs(refined.axis[2]) >= Math.abs(refined.axis[0]) && Math.abs(refined.axis[2]) >= Math.abs(refined.axis[1]))
          ? (refined.axis[2] < 0 ? vScale(refined.axis, -1) : refined.axis)
          : (Math.abs(refined.axis[1]) >= Math.abs(refined.axis[0])
              ? (refined.axis[1] < 0 ? vScale(refined.axis, -1) : refined.axis)
              : (refined.axis[0] < 0 ? vScale(refined.axis, -1) : refined.axis));
  let rMinZ = Infinity, rMaxZ = -Infinity;
  for (const p of uniqueVerts) {
    const z = vDot(p, rAxis);
    if (z < rMinZ) rMinZ = z;
    if (z > rMaxZ) rMaxZ = z;
  }
  const cAxial = vDot(refined.center, rAxis);
  const rCenter = vAdd(refined.center, vScale(rAxis, 0.5 * (rMinZ + rMaxZ) - cAxial));
  return {axis: rAxis, center: rCenter, radius: refined.radius};
}

/** Computes face bounds, centroid, area (mm²), and surface classification. */
function analyzeFace(
    positions: Float32Array,
    indexBuffer: Uint32Array,
    firstTri: number,
    lastTri: number,
): {
  bounds: StepBounds
  centroid: Vec3
  area: number
  surfaceType: StepSurfaceType
  planar: boolean
  normal?: Vec3
  axis?: Vec3
  center?: Vec3
  radius?: number
} {
  const bounds = emptyBounds();
  let nxSum = 0, nySum = 0, nzSum = 0;
  let area = 0;
  let cxSum = 0, cySum = 0, czSum = 0;
  let refX = 0, refY = 0, refZ = 0;
  let hasRef = false;
  const triNormals: Vec3[] = [];
  const uniqueVerts: Vec3[] = [];
  const seenVertIdx = new Set<number>();

  for (let t = firstTri; t <= lastTri; t++) {
    const vi0 = indexBuffer[3 * t];
    const vi1 = indexBuffer[3 * t + 1];
    const vi2 = indexBuffer[3 * t + 2];
    const i0 = vi0 * 3, i1 = vi1 * 3, i2 = vi2 * 3;
    const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
    const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
    const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];

    if (!hasRef) {
      refX = x0;
      refY = y0;
      refZ = z0;
      hasRef = true;
    }
    expandPoint(bounds, x0, y0, z0);
    expandPoint(bounds, x1, y1, z1);
    expandPoint(bounds, x2, y2, z2);

    for (const [vi, x, y, z] of [[vi0, x0, y0, z0], [vi1, x1, y1, z1], [vi2, x2, y2, z2]] as const) {
      if (!seenVertIdx.has(vi)) {
        seenVertIdx.add(vi);
        uniqueVerts.push([x, y, z]);
      }
    }

    const ex1 = x1 - x0, ey1 = y1 - y0, ez1 = z1 - z0;
    const ex2 = x2 - x0, ey2 = y2 - y0, ez2 = z2 - z0;
    const cx = ey1 * ez2 - ez1 * ey2;
    const cy = ez1 * ex2 - ex1 * ez2;
    const cz = ex1 * ey2 - ey1 * ex2;
    const len = Math.hypot(cx, cy, cz);
    if (len > 1e-12) {
      const triArea = 0.5 * len;
      area += triArea;
      cxSum += triArea * (x0 + x1 + x2) / 3;
      cySum += triArea * (y0 + y1 + y2) / 3;
      czSum += triArea * (z0 + z1 + z2) / 3;
      nxSum += cx;
      nySum += cy;
      nzSum += cz;
      triNormals.push([cx / len, cy / len, cz / len]);
    }
  }

  const centroid: Vec3 = area > 1e-12
      ? [cxSum / area, cySum / area, czSum / area]
      : [
        0.5 * (bounds.min[0] + bounds.max[0]),
        0.5 * (bounds.min[1] + bounds.max[1]),
        0.5 * (bounds.min[2] + bounds.max[2]),
      ];

  const nLen = Math.hypot(nxSum, nySum, nzSum);
  if (nLen > 1e-12) {
    const nx = nxSum / nLen, ny = nySum / nLen, nz = nzSum / nLen;
    const maxExtent = Math.max(
        bounds.max[0] - bounds.min[0],
        bounds.max[1] - bounds.min[1],
        bounds.max[2] - bounds.min[2],
        1,
    );
    const planeTol = Math.max(1e-3, maxExtent * 2e-4);

    let planar = true;
    for (const p of uniqueVerts) {
      if (Math.abs((p[0] - refX) * nx + (p[1] - refY) * ny + (p[2] - refZ) * nz) > planeTol) {
        planar = false;
        break;
      }
    }
    if (planar) {
      for (const tn of triNormals) {
        if (tn[0] * nx + tn[1] * ny + tn[2] * nz < 0.9985) {
          planar = false;
          break;
        }
      }
    }
    if (planar) {
      return {bounds, centroid, area, surfaceType: 'planar', planar: true, normal: [nx, ny, nz]};
    }
  }

  const cyl = detectCylinder(triNormals, uniqueVerts);
  if (cyl) {
    return {
      bounds,
      centroid,
      area,
      surfaceType: 'cylindrical',
      planar: false,
      axis: cyl.axis,
      center: cyl.center,
      radius: cyl.radius,
    };
  }

  return {bounds, centroid, area, surfaceType: 'curved', planar: false};
}

function quantizeCoord(x: number, y: number, z: number): string {
  return `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
}

function quantizeVertex(positions: Float32Array, vertexIndex: number): string {
  const o = vertexIndex * 3;
  return quantizeCoord(positions[o], positions[o + 1], positions[o + 2]);
}

function classifyPolyline(pts: Vec3[], closed: boolean): {
  kind: StepEdgeKind
  length: number
  direction?: Vec3
  center?: Vec3
  radius?: number
  axis?: Vec3
} {
  let length = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    length += vLen(vSub(pts[i + 1], pts[i]));
  }
  if (!closed && pts.length >= 2) {
    const chord = vSub(pts[pts.length - 1], pts[0]);
    const chordLen = vLen(chord);
    const dir = vNorm(chord);
    if (dir && chordLen > 1e-6 && length <= chordLen * 1.003) {
      const tol = Math.max(0.01, chordLen * 1e-3);
      let straight = true;
      for (let i = 1; i + 1 < pts.length; i++) {
        const rel = vSub(pts[i], pts[0]);
        const perp = vLen(vCross(rel, dir));
        if (perp > tol) {
          straight = false;
          break;
        }
      }
      if (straight) {
        return {kind: 'straight', length, direction: dir};
      }
    }
  }

  // Test for a planar circular arc or closed circle.
  const sample = closed && pts.length > 3 ? pts.slice(0, pts.length - 1) : pts;
  if (sample.length >= 3) {
    const p0 = sample[0];
    const p1 = sample[Math.floor(sample.length / 3)];
    const p2 = sample[Math.floor((2 * sample.length) / 3)];
    const normal = vNorm(vCross(vSub(p1, p0), vSub(p2, p0)));
    if (normal) {
      const axis: Vec3 =
          (Math.abs(normal[2]) >= Math.abs(normal[0]) && Math.abs(normal[2]) >= Math.abs(normal[1]))
              ? (normal[2] < 0 ? vScale(normal, -1) : normal)
              : (Math.abs(normal[1]) >= Math.abs(normal[0])
                  ? (normal[1] < 0 ? vScale(normal, -1) : normal)
                  : (normal[0] < 0 ? vScale(normal, -1) : normal));
      const u = vNorm(vSub(p1, p0))!;
      const v = vCross(axis, u);
      const pts2d = sample.map(p => {
        const rel = vSub(p, p0);
        return {x: vDot(rel, u), y: vDot(rel, v)};
      });
      const ax = 0, ay = 0;
      const bx = vDot(vSub(p1, p0), u), by = vDot(vSub(p1, p0), v);
      const cx = vDot(vSub(p2, p0), u), cy = vDot(vSub(p2, p0), v);
      const circle = fitCircleLeastSquares2D(pts2d) ?? circumcircle2D(ax, ay, bx, by, cx, cy);
      if (circle && circle.r < 1e5) {
        const planeTol = Math.max(0.02, circle.r * 5e-3);
        const radTol = Math.max(0.03, circle.r * 0.02);
        let ok = true;
        for (const p of sample) {
          const rel = vSub(p, p0);
          if (Math.abs(vDot(rel, axis)) > planeTol) {
            ok = false;
            break;
          }
          const px = vDot(rel, u), py = vDot(rel, v);
          if (Math.abs(Math.hypot(px - circle.x, py - circle.y) - circle.r) > radTol) {
            ok = false;
            break;
          }
        }
        if (ok) {
          const center = vAdd(p0, vAdd(vScale(u, circle.x), vScale(v, circle.y)));
          return {kind: 'circular', length, center, radius: circle.r, axis};
        }
      }
    }
  }

  return {kind: 'curved', length};
}

/** Reconstructs numbered B-rep edges by chaining boundary segments grouped by incident faces. */
function buildEdgesForPart(
    partIndex: number,
    partName: string,
    positions: Float32Array,
    indexBuffer: Uint32Array,
    faces: StepFace[],
    startingEdgeId: number,
): StepEdge[] {
  interface RawSeg {
    qa: string
    qb: string
    pa: Vec3
    pb: Vec3
    faces: Set<number>
  }

  const segMap = new Map<string, RawSeg>();

  for (const face of faces) {
    const localCount = new Map<string, [number, number, number]>();
    for (let t = face.firstTriangle; t <= face.lastTriangle; t++) {
      const a = indexBuffer[3 * t];
      const b = indexBuffer[3 * t + 1];
      const c = indexBuffer[3 * t + 2];
      for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
        if (u == v) continue;
        const lo = u < v ? u : v;
        const hi = u < v ? v : u;
        const k = `${lo}:${hi}`;
        const cur = localCount.get(k);
        if (cur) cur[2]++;
        else localCount.set(k, [lo, hi, 1]);
      }
    }

    for (const [u, v, count] of localCount.values()) {
      if (count != 1) continue;
      const qa = quantizeVertex(positions, u);
      const qb = quantizeVertex(positions, v);
      if (qa == qb) continue;
      const ou = u * 3, ov = v * 3;
      const pu: Vec3 = [positions[ou], positions[ou + 1], positions[ou + 2]];
      const pv: Vec3 = [positions[ov], positions[ov + 1], positions[ov + 2]];
      const [k1, k2, p1, p2] = qa < qb ? [qa, qb, pu, pv] : [qb, qa, pv, pu];
      const segKey = `${k1}|${k2}`;
      let seg = segMap.get(segKey);
      if (!seg) {
        seg = {qa: k1, qb: k2, pa: p1, pb: p2, faces: new Set<number>()};
        segMap.set(segKey, seg);
      }
      seg.faces.add(face.id);
    }
  }

  // Group boundary segments by their sorted incident face IDs.
  const byFaceSig = new Map<string, { faceIds: number[], segs: RawSeg[] }>();
  for (const seg of segMap.values()) {
    const faceIds = [...seg.faces].sort((a, b) => a - b);
    const sig = faceIds.join(',');
    let grp = byFaceSig.get(sig);
    if (!grp) {
      grp = {faceIds, segs: []};
      byFaceSig.set(sig, grp);
    }
    grp.segs.push(seg);
  }

  const edges: StepEdge[] = [];
  let nextId = startingEdgeId;
  const SHARP_COS = Math.cos((25 * Math.PI) / 180);

  for (const {faceIds, segs} of byFaceSig.values()) {
    const adj = new Map<string, number[]>();
    const addAdj = (q: string, idx: number) => {
      const list = adj.get(q);
      if (list) list.push(idx);
      else adj.set(q, [idx]);
    };
    segs.forEach((s, idx) => {
      addAdj(s.qa, idx);
      addAdj(s.qb, idx);
    });

    const used = new Uint8Array(segs.length);

    const otherEnd = (segIdx: number, q: string): { nextQ: string, nextP: Vec3, prevP: Vec3 } => {
      const s = segs[segIdx];
      return s.qa == q
          ? {nextQ: s.qb, nextP: s.pb, prevP: s.pa}
          : {nextQ: s.qa, nextP: s.pa, prevP: s.pb};
    };

    const walkFrom = (startSeg: number, startQ: string) => {
      used[startSeg] = 1;
      const first = otherEnd(startSeg, startQ);
      const pts: Vec3[] = [first.prevP, first.nextP];
      let curQ = first.nextQ;

      while (true) {
        const neighbors = (adj.get(curQ) ?? []).filter(idx => !used[idx]);
        if (neighbors.length == 0) {
          break;
        }
        const prevDir = vNorm(vSub(pts[pts.length - 1], pts[pts.length - 2]));
        let bestIdx = -1;
        let bestDot = SHARP_COS;
        for (const cand of neighbors) {
          const step = otherEnd(cand, curQ);
          const nextDir = vNorm(vSub(step.nextP, pts[pts.length - 1]));
          const dot = prevDir && nextDir ? vDot(prevDir, nextDir) : -1;
          if (dot > bestDot) {
            bestDot = dot;
            bestIdx = cand;
          }
        }
        if (bestIdx < 0) {
          break;
        }
        used[bestIdx] = 1;
        const step = otherEnd(bestIdx, curQ);
        pts.push(step.nextP);
        curQ = step.nextQ;
        if (curQ == startQ) {
          break;
        }
      }

      const closed = pts.length >= 4 && curQ == startQ;
      const bounds = emptyBounds();
      const flat = new Float32Array(pts.length * 3);
      pts.forEach((p, i) => {
        flat[3 * i] = p[0];
        flat[3 * i + 1] = p[1];
        flat[3 * i + 2] = p[2];
        expandPoint(bounds, p[0], p[1], p[2]);
      });

      const info = classifyPolyline(pts, closed);
      edges.push({
        id: nextId++,
        meshIndex: partIndex,
        meshName: partName,
        faceIds,
        kind: info.kind,
        closed,
        length: info.length,
        points: flat,
        bounds,
        start: pts[0],
        end: pts[pts.length - 1],
        direction: info.direction,
        center: info.center,
        radius: info.radius,
        axis: info.axis,
      });
    };

    // Pass 1: start from endpoints or sharp corners so open curves/lines start cleanly.
    for (const [q, inc] of adj.entries()) {
      const isCorner = inc.length != 2 || (() => {
        const e0 = otherEnd(inc[0], q);
        const e1 = otherEnd(inc[1], q);
        const d0 = vNorm(vSub(e0.prevP, e0.nextP));
        const d1 = vNorm(vSub(e1.nextP, e1.prevP));
        return !(d0 && d1 && vDot(d0, d1) > SHARP_COS);
      })();
      if (!isCorner) continue;
      for (const segIdx of inc) {
        if (!used[segIdx]) {
          walkFrom(segIdx, q);
        }
      }
    }

    // Pass 2: remaining unused segments form smooth closed loops (e.g. circles).
    for (let i = 0; i < segs.length; i++) {
      if (!used[i]) {
        walkFrom(i, segs[i].qa);
      }
    }
  }

  // Wire face <-> edge and face <-> adjacent-face topology.
  const faceById = new Map(faces.map(f => [f.id, f]));
  for (const edge of edges) {
    for (const fid of edge.faceIds) {
      const f = faceById.get(fid);
      if (f && !f.edgeIds.includes(edge.id)) {
        f.edgeIds.push(edge.id);
      }
    }
    for (let i = 0; i < edge.faceIds.length; i++) {
      for (let j = i + 1; j < edge.faceIds.length; j++) {
        const fa = faceById.get(edge.faceIds[i]);
        const fb = faceById.get(edge.faceIds[j]);
        if (fa && fb) {
          if (!fa.adjacentFaceIds.includes(fb.id)) fa.adjacentFaceIds.push(fb.id);
          if (!fb.adjacentFaceIds.includes(fa.id)) fb.adjacentFaceIds.push(fa.id);
        }
      }
    }
  }

  return edges;
}

/** Collects display names from the OCCT node hierarchy as fallback labels for unnamed meshes. */
function collectNodeMeshNames(node: OcctNode | undefined, out: Map<number, string>) {
  if (!node) {
    return;
  }
  if (node.name && node.meshes) {
    for (const idx of node.meshes) {
      if (!out.has(idx)) {
        out.set(idx, node.name);
      }
    }
  }
  for (const child of node.children ?? []) {
    collectNodeMeshNames(child, out);
  }
}

/**
 * Converts a raw `occt-import-js` `ReadStepFile` result into a TouchNC `StepModel` (mm).
 * Throws a descriptive Error if import failed or produced no triangles.
 */
export function buildStepModel(
    result: OcctResult,
    fileName: string,
    source: StepSource,
    sourcePath?: string,
): StepModel {
  if (!result || !result.success) {
    throw new Error('Could not parse STEP file');
  }
  const rawMeshes = Array.isArray(result.meshes) ? result.meshes : [];
  const nodeNames = new Map<number, string>();
  collectNodeMeshNames(result.root, nodeNames);

  const parts: StepPart[] = [];
  const allFaces: StepFace[] = [];
  const allEdges: StepEdge[] = [];
  const modelBounds = emptyBounds();
  let totalTriangles = 0;

  rawMeshes.forEach((raw, rawIndex) => {
    const posArr = raw?.attributes?.position?.array;
    const idxArr = raw?.index?.array;
    if (!posArr || !idxArr || posArr.length < 9 || idxArr.length < 3) {
      return;
    }
    const positions = posArr instanceof Float32Array ? new Float32Array(posArr) : Float32Array.from(posArr);
    const normArr = raw.attributes.normal?.array;
    const normals = normArr && normArr.length == positions.length
        ? (normArr instanceof Float32Array ? new Float32Array(normArr) : Float32Array.from(normArr))
        : undefined;
    const triangleCount = Math.floor(idxArr.length / 3);
    const indexBuffer = idxArr instanceof Uint32Array
        ? new Uint32Array(idxArr.subarray(0, triangleCount * 3))
        : Uint32Array.from(Array.from({length: triangleCount * 3}, (_, i) => idxArr[i]));

    const partIndex = parts.length;
    const name = (raw.name || nodeNames.get(rawIndex) || '').trim() || `Part ${partIndex + 1}`;
    const color = normalizeColor(raw.color);
    const partBounds = emptyBounds();
    const partFaces: StepFace[] = [];

    for (const range of normalizeFaceRanges(raw.brep_faces, triangleCount)) {
      const info = analyzeFace(positions, indexBuffer, range.first, range.last);
      const face: StepFace = {
        id: allFaces.length + 1,
        meshIndex: partIndex,
        meshName: name,
        firstTriangle: range.first,
        lastTriangle: range.last,
        triangleCount: range.last - range.first + 1,
        color: range.color ?? color,
        bounds: info.bounds,
        centroid: info.centroid,
        area: info.area,
        surfaceType: info.surfaceType,
        planar: info.planar,
        normal: info.normal,
        axis: info.axis,
        center: info.center,
        radius: info.radius,
        edgeIds: [],
        adjacentFaceIds: [],
      };
      partFaces.push(face);
      allFaces.push(face);
      expandBounds(partBounds, info.bounds);
    }

    if (!isFinite(partBounds.min[0])) {
      return;
    }

    const partEdges = buildEdgesForPart(partIndex, name, positions, indexBuffer, partFaces, allEdges.length + 1);
    allEdges.push(...partEdges);

    expandBounds(modelBounds, partBounds);
    totalTriangles += triangleCount;
    parts.push({
      index: partIndex,
      name,
      positions,
      normals,
      indexBuffer,
      color,
      faces: partFaces,
      edges: partEdges,
      triangleCount,
      bounds: partBounds,
    });
  });

  if (parts.length == 0 || totalTriangles == 0 || !isFinite(modelBounds.min[0])) {
    throw new Error('STEP file contains no 3D geometry');
  }

  return {
    fileName,
    source,
    sourcePath,
    parts,
    faces: allFaces,
    edges: allEdges,
    bounds: modelBounds,
    size: [
      modelBounds.max[0] - modelBounds.min[0],
      modelBounds.max[1] - modelBounds.min[1],
      modelBounds.max[2] - modelBounds.min[2],
    ],
    triangleCount: totalTriangles,
  };
}

/** Finds the B-rep face containing `triangleIndex` inside `part`. */
export function findFaceForTriangle(part: StepPart, triangleIndex: number): StepFace | undefined {
  let lo = 0, hi = part.faces.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = part.faces[mid];
    if (triangleIndex < f.firstTriangle) {
      hi = mid - 1;
    } else if (triangleIndex > f.lastTriangle) {
      lo = mid + 1;
    } else {
      return f;
    }
  }
  return undefined;
}

/**
 * Extracts B-rep face boundary edges for a part as flat line-segment vertex pairs (`x0,y0,z0,x1,y1,z1,...`).
 */
export function extractBrepEdgePositions(part: StepPart): Float32Array {
  let segCount = 0;
  for (const edge of part.edges) {
    const n = edge.points.length / 3;
    if (n >= 2) {
      segCount += n - 1;
    }
  }
  const out = new Float32Array(segCount * 6);
  let offset = 0;
  for (const edge of part.edges) {
    const p = edge.points;
    const n = p.length / 3;
    for (let i = 0; i + 1 < n; i++) {
      out[offset++] = p[3 * i];
      out[offset++] = p[3 * i + 1];
      out[offset++] = p[3 * i + 2];
      out[offset++] = p[3 * (i + 1)];
      out[offset++] = p[3 * (i + 1) + 1];
      out[offset++] = p[3 * (i + 1) + 2];
    }
  }
  return out;
}

/** Samples vertices of a face/edge/point target for distance measurement. */
function targetPointsAndInfo(
    model: StepModel,
    target: MeasureTarget,
): { points: Vec3[], center: Vec3, dir?: Vec3 } {
  if (target.kind == 'point') {
    return {points: [target.point], center: target.point};
  }
  if (target.kind == 'face') {
    const face = model.faces[target.id - 1];
    if (!face) {
      throw new Error(`Face #${target.id} does not exist (model has ${model.faces.length} faces)`);
    }
    const part = model.parts[face.meshIndex];
    const seen = new Set<number>();
    const pts: Vec3[] = [];
    for (let t = face.firstTriangle; t <= face.lastTriangle; t++) {
      for (let k = 0; k < 3; k++) {
        const vi = part.indexBuffer[3 * t + k];
        if (!seen.has(vi)) {
          seen.add(vi);
          const o = vi * 3;
          pts.push([part.positions[o], part.positions[o + 1], part.positions[o + 2]]);
        }
      }
    }
    // Also include the centroid so parallel planar faces report exact perpendicular distance even if offset.
    pts.push(face.centroid);
    return {points: pts, center: face.centroid, dir: face.normal ?? face.axis};
  }
  const edge = model.edges[target.id - 1];
  if (!edge) {
    throw new Error(`Edge #${target.id} does not exist (model has ${model.edges.length} edges)`);
  }
  const pts: Vec3[] = [];
  for (let i = 0; i < edge.points.length; i += 3) {
    pts.push([edge.points[i], edge.points[i + 1], edge.points[i + 2]]);
  }
  const center: Vec3 = edge.center ?? [
    0.5 * (edge.bounds.min[0] + edge.bounds.max[0]),
    0.5 * (edge.bounds.min[1] + edge.bounds.max[1]),
    0.5 * (edge.bounds.min[2] + edge.bounds.max[2]),
  ];
  return {points: pts, center, dir: edge.direction ?? edge.axis};
}

/** Measures minimum distance, centre distance, axis deltas, and optional angle between two model entities. */
export function measureEntities(model: StepModel, a: MeasureTarget, b: MeasureTarget): MeasureResult {
  const ta = targetPointsAndInfo(model, a);
  const tb = targetPointsAndInfo(model, b);

  // Subsample very dense meshes to keep measurement fast (< 1 ms).
  const cap = (arr: Vec3[]): Vec3[] => {
    if (arr.length <= 250) return arr;
    const step = Math.ceil(arr.length / 250);
    return arr.filter((_, i) => i % step == 0 || i == arr.length - 1);
  };
  const pa = cap(ta.points);
  const pb = cap(tb.points);

  let bestD2 = Infinity;
  let closestA: Vec3 = ta.center;
  let closestB: Vec3 = tb.center;

  // Special case: two parallel planar faces -> exact plane-to-plane distance if their projections overlap.
  const fa = a.kind == 'face' ? model.faces[a.id - 1] : undefined;
  const fb = b.kind == 'face' ? model.faces[b.id - 1] : undefined;
  if (fa?.planar && fb?.planar && fa.normal && fb.normal && Math.abs(vDot(fa.normal, fb.normal)) > 0.999) {
    const planeDist = Math.abs(vDot(vSub(fb.centroid, fa.centroid), fa.normal));
    const projB = vSub(fb.centroid, vScale(fa.normal, vDot(vSub(fb.centroid, fa.centroid), fa.normal)));
    const eps = 1e-3;
    const overlaps =
        projB[0] >= fa.bounds.min[0] - eps && projB[0] <= fa.bounds.max[0] + eps &&
        projB[1] >= fa.bounds.min[1] - eps && projB[1] <= fa.bounds.max[1] + eps &&
        projB[2] >= fa.bounds.min[2] - eps && projB[2] <= fa.bounds.max[2] + eps;
    if (overlaps) {
      bestD2 = planeDist * planeDist;
      closestA = projB;
      closestB = fb.centroid;
    }
  }

  for (const p1 of pa) {
    for (const p2 of pb) {
      const dx = p2[0] - p1[0], dy = p2[1] - p1[1], dz = p2[2] - p1[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        closestA = p1;
        closestB = p2;
      }
    }
  }

  const centerDelta = vSub(tb.center, ta.center);
  let angleDeg: number | undefined;
  if (ta.dir && tb.dir) {
    const dot = Math.max(-1, Math.min(1, vDot(ta.dir, tb.dir)));
    angleDeg = (Math.acos(dot) * 180) / Math.PI;
  }

  return {
    minDistanceMm: Math.sqrt(bestD2),
    centerDistanceMm: vLen(centerDelta),
    deltaMm: centerDelta,
    closestPointA: closestA,
    closestPointB: closestB,
    angleDeg,
  };
}

/** Formats a unit normal as an axis label (`+Z`, `-X`, ...) when axis-aligned, else `(x, y, z)`. */
export function describeNormal(n: [number, number, number]): string {
  const [x, y, z] = n;
  const eps = 0.9995;
  if (Math.abs(x) >= eps) return x > 0 ? '+X' : '-X';
  if (Math.abs(y) >= eps) return y > 0 ? '+Y' : '-Y';
  if (Math.abs(z) >= eps) return z > 0 ? '+Z' : '-Z';
  return `(${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`;
}

/** Formats a length (stored in mm) in mm (2 decimals) or inches (3 decimals). */
export function formatStepLength(mm: number, inches: boolean): string {
  return inches ? (mm / 25.4).toFixed(3) : mm.toFixed(2);
}

/** Formats an area (stored in mm²) in mm² or in². */
export function formatStepArea(mm2: number, inches: boolean): string {
  return inches
      ? `${(mm2 / (25.4 * 25.4)).toFixed(3)} in\u00b2`
      : `${mm2.toFixed(2)} mm\u00b2`;
}

function edgeTangentAt(edge: StepEdge, end: 'start' | 'end'): Vec3 | undefined {
  const pts = edge.points;
  const n = Math.floor(pts.length / 3);
  if (n < 2) return undefined;
  if (end == 'start') {
    const x0 = pts[0], y0 = pts[1], z0 = pts[2];
    for (let i = 1; i < n; i++) {
      const dx = pts[i * 3] - x0, dy = pts[i * 3 + 1] - y0, dz = pts[i * 3 + 2] - z0;
      const len = Math.hypot(dx, dy, dz);
      if (len > 1e-4) return [dx / len, dy / len, dz / len];
    }
    return undefined;
  }
  const last = (n - 1) * 3;
  const x1 = pts[last], y1 = pts[last + 1], z1 = pts[last + 2];
  for (let i = n - 2; i >= 0; i--) {
    const dx = x1 - pts[i * 3], dy = y1 - pts[i * 3 + 1], dz = z1 - pts[i * 3 + 2];
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-4) return [dx / len, dy / len, dz / len];
  }
  return undefined;
}

function edgeMidpoint(edge: StepEdge): Vec3 {
  const pts = edge.points;
  const n = Math.floor(pts.length / 3);
  const mid = Math.floor(n / 2) * 3;
  return [pts[mid], pts[mid + 1], pts[mid + 2]];
}

function edgePlaneHeightRange(edge: StepEdge, up: Vec3): [number, number] {
  const pts = edge.points;
  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i + 2 < pts.length; i += 3) {
    const h = pts[i] * up[0] + pts[i + 1] * up[1] + pts[i + 2] * up[2];
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  return [minH, maxH];
}

/**
 * Smart edge contour tracer ([R103]): starting from `seedEdgeId`, traces the connected contour
 * loop on the same part. Priority:
 *  1. Connected loop on an incident planar face perpendicular to `upAxis` (machining plane).
 *  2. Connected horizontal contour at the seed edge's height perpendicular to `upAxis`.
 *  3. Tangent-continuous edge chain across the part.
 *  4. Connected loop on the best incident planar face (tilted/vertical wall).
 * Returns ordered 1-based edge IDs (always starting with `[seedEdgeId]` when alone or closed).
 */
export function traceEdgeContour(
    model: StepModel,
    seedEdgeId: number,
    upAxis: Vec3 = [0, 0, 1],
): number[] {
  const seed = model.edges[seedEdgeId - 1];
  if (!seed) return [];
  if (seed.closed) return [seed.id];

  const upLen = vLen(upAxis);
  const up: Vec3 = upLen > 1e-9 ? [upAxis[0] / upLen, upAxis[1] / upLen, upAxis[2] / upLen] : [0, 0, 1];
  const tol = Math.max(0.05, Math.max(...model.size, 1) * 1e-4);
  const planeTol = Math.max(0.08, tol);
  const ptClose = (a: Vec3, b: Vec3) => vLen(vSub(a, b)) <= tol;

  const walkChain = (candidates: StepEdge[], opts: { minDot?: number, preferFaceId?: number } = {}): number[] => {
    const visited = new Set<number>([seed.id]);

    const stepFrom = (
        startPt: Vec3,
        stopPt: Vec3,
        initialDir: Vec3 | undefined,
        initialEdge: StepEdge,
    ): { ids: number[], closed: boolean } => {
      const ids: number[] = [];
      let curPt = startPt;
      let curDir = initialDir;
      let curEdge = initialEdge;

      while (true) {
        let best: {
          edge: StepEdge
          nextPt: Vec3
          nextDir: Vec3 | undefined
          score: number
        } | undefined;

        for (const c of candidates) {
          if (visited.has(c.id) || c.closed) continue;
          const matches: Array<{ nextPt: Vec3, depDir: Vec3 | undefined, nextDir: Vec3 | undefined }> = [];
          if (ptClose(c.start, curPt)) {
            matches.push({
              nextPt: c.end,
              depDir: edgeTangentAt(c, 'start'),
              nextDir: edgeTangentAt(c, 'end'),
            });
          } else if (ptClose(c.end, curPt)) {
            const endTan = edgeTangentAt(c, 'end');
            const startTan = edgeTangentAt(c, 'start');
            matches.push({
              nextPt: c.start,
              depDir: endTan ? [-endTan[0], -endTan[1], -endTan[2]] : undefined,
              nextDir: startTan ? [-startTan[0], -startTan[1], -startTan[2]] : undefined,
            });
          }
          for (const m of matches) {
            const dot = curDir && m.depDir ? vDot(curDir, m.depDir) : 0;
            if (opts.minDot != undefined && dot < opts.minDot) continue;
            const sharedFace = curEdge.faceIds.some(fid => c.faceIds.includes(fid)) ? 1 : 0;
            const prefFace = opts.preferFaceId != undefined && c.faceIds.includes(opts.preferFaceId) ? 2 : 0;
            const score = prefFace * 10 + sharedFace * 2 + dot;
            if (!best || score > best.score) {
              best = {edge: c, nextPt: m.nextPt, nextDir: m.nextDir, score};
            }
          }
        }

        if (!best) {
          return {ids, closed: false};
        }
        visited.add(best.edge.id);
        ids.push(best.edge.id);
        curPt = best.nextPt;
        curDir = best.nextDir;
        curEdge = best.edge;
        if (ptClose(curPt, stopPt)) {
          return {ids, closed: true};
        }
      }
    };

    const fwd = stepFrom(seed.end, seed.start, edgeTangentAt(seed, 'end'), seed);
    if (fwd.closed) {
      return [seed.id, ...fwd.ids];
    }
    const startTan = edgeTangentAt(seed, 'start');
    const bwdDir: Vec3 | undefined = startTan ? [-startTan[0], -startTan[1], -startTan[2]] : undefined;
    const bwd = stepFrom(seed.start, seed.end, bwdDir, seed);
    return [...bwd.ids.reverse(), seed.id, ...fwd.ids];
  };

  const part = model.parts[seed.meshIndex];
  const partEdges = part ? part.edges : model.edges;
  const faceEdges = (f: StepFace) => f.edgeIds.map(id => model.edges[id - 1]).filter(Boolean);

  // 1. Planar face perpendicular to upAxis (machining plane)
  const planarFaces = seed.faceIds
      .map(id => model.faces[id - 1])
      .filter((f): f is StepFace => !!f && f.planar && !!f.normal);
  const horizPlanarFaces = planarFaces
      .filter(f => Math.abs(vDot(f.normal!, up)) >= 0.98)
      .sort((a, b) => {
        const upA = vDot(a.normal!, up) > 0 ? 1 : 0;
        const upB = vDot(b.normal!, up) > 0 ? 1 : 0;
        if (upA != upB) return upB - upA;
        return b.area - a.area;
      });
  for (const f of horizPlanarFaces) {
    const loop = walkChain(faceEdges(f), {preferFaceId: f.id});
    if (loop.length >= 2) return loop;
  }

  // 2. Horizontal contour at the seed edge's height perpendicular to upAxis
  const [seedMinH, seedMaxH] = edgePlaneHeightRange(seed, up);
  if (seedMaxH - seedMinH <= planeTol) {
    const seedH = 0.5 * (seedMinH + seedMaxH);
    const horizEdges = partEdges.filter(e => {
      if (e.closed) return false;
      const hs = vDot(e.start, up), he = vDot(e.end, up), hm = vDot(edgeMidpoint(e), up);
      return Math.abs(hs - seedH) <= planeTol
          && Math.abs(he - seedH) <= planeTol
          && Math.abs(hm - seedH) <= planeTol;
    });
    const loop = walkChain(horizEdges);
    if (loop.length >= 2) return loop;
  }

  // 3. Tangent-continuous chain across the part
  const tangentChain = walkChain(partEdges, {minDot: 0.95});
  if (tangentChain.length >= 2) return tangentChain;

  // 4. Best incident planar face loop (vertical/tilted face)
  const otherPlanar = planarFaces
      .filter(f => !horizPlanarFaces.includes(f))
      .sort((a, b) => {
        const alignDiff = Math.abs(vDot(b.normal!, up)) - Math.abs(vDot(a.normal!, up));
        if (Math.abs(alignDiff) > 0.05) return alignDiff;
        return b.area - a.area;
      });
  for (const f of otherPlanar) {
    const loop = walkChain(faceEdges(f), {preferFaceId: f.id});
    if (loop.length >= 2) return loop;
  }

  return [seed.id];
}
