/**
 * Selection measurement for the CAM Inspect card ([R178], [R98], [R103]).
 *
 * Pure and DOM-free: converts selected STEP faces/edges into work-coordinate measurement items,
 * analyses single items (plane level, cylinder diameter/axis/arc, edge geometry), relates pairs
 * (distance, angle, axis offsets, wall gaps) and summarises larger selections (totals, bounding
 * box, diameters, bolt circle, plane span). {@link describeMeasurement} formats the result as
 * labelled rows in active units for the panel to render.
 */
import {
  describeNormal, formatStepArea, formatStepLength, StepEdge, StepEdgeKind, StepFace, StepModel, StepSurfaceType,
} from './stepModel';

export type Vec3 = [number, number, number];
export type Tri = [Vec3, Vec3, Vec3];

// ---- Vector helpers

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const norm = (a: Vec3): Vec3 | undefined => {
  const l = len(a);
  return l > 1e-12 ? scale(a, 1 / l) : undefined;
};
const clamp1 = (x: number) => Math.max(-1, Math.min(1, x));
const DEG = 180 / Math.PI;

/** Angular tolerance (degrees) for parallel / perpendicular decisions. */
export const ANGLE_TOL_DEG = 0.1;
const SIN_TOL = Math.sin(ANGLE_TOL_DEG / DEG);
const COS_TOL = Math.cos(ANGLE_TOL_DEG / DEG);

/** Unit vector perpendicular to `d`. */
function perpendicular(d: Vec3): Vec3 {
  const ref: Vec3 = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  return norm(cross(ref, d))!;
}

// ---- Frames

/** Model → work transform: `point` for positions, `dir` for directions (rigid, right-handed). */
export interface MeasureFrame {
  point(p: Vec3): Vec3
  dir(d: Vec3): Vec3
}

/** Identity frame (measure in model coordinates). */
export const MODEL_FRAME: MeasureFrame = {point: p => [p[0], p[1], p[2]], dir: d => [d[0], d[1], d[2]]};

/** Frame of an evaluated CAM setup: `basis` = [uX, uY, uZ] in model coordinates. */
export function setupFrame(basis: [Vec3, Vec3, Vec3], modelToWork: (p: Vec3) => Vec3): MeasureFrame {
  return {
    point: modelToWork,
    dir: d => [dot(d, basis[0]), dot(d, basis[1]), dot(d, basis[2])],
  };
}

// ---- Items

/** A circle (hole, boss or arc) bounded by a planar face, grouped from its circular edges. */
export interface FaceCircle {
  center: Vec3
  axis: Vec3
  radius: number
  arcDeg: number
  full: boolean
  /** `hole` / `boss` from the neighbouring cylinder's convexity, `circle` when unknown. */
  type: 'hole' | 'boss' | 'circle'
  edgeIds: number[]
}

/** Shape of a cylindrical face derived from its triangles. */
export interface CylinderShape {
  /** Angular coverage around the axis (degrees, 360 for a full hole/boss). */
  arcDeg?: number
  /** `true` convex (boss/shaft), `false` concave (hole/bore), undefined when undeterminable. */
  convex?: boolean
  /** Axial range of the face relative to `center` along `axis`. */
  axialMin: number
  axialMax: number
}

/** A selected face or edge expressed in work coordinates. */
export interface MeasureItem {
  kind: 'face' | 'edge'
  id: number
  part: string
  surface?: StepSurfaceType
  edgeKind?: StepEdgeKind
  /** Area-weighted centroid (faces) or polyline midpoint (edges). */
  centroid: Vec3
  /** Reference point for centre distances: cylinder/circle centre, else centroid. */
  refPoint: Vec3
  area?: number
  length?: number
  normal?: Vec3
  axis?: Vec3
  center?: Vec3
  radius?: number
  direction?: Vec3
  start?: Vec3
  end?: Vec3
  closed?: boolean
  /** Arc angle of a circular edge (degrees). */
  arcDeg?: number
  /** Unique vertices (faces) or polyline points (edges). */
  points: Vec3[]
  /** Face triangles (winding preserved). */
  tris: Tri[]
  /** Edge polyline segments. */
  segs: [Vec3, Vec3][]
  edgeIds: number[]
  faceIds: number[]
  /** Sum of bounding edge lengths (faces, when the model is known). */
  perimeter?: number
  circles?: FaceCircle[]
  cylinder?: CylinderShape
}

function faceTriangles(model: StepModel | undefined, face: StepFace, frame: MeasureFrame): { tris: Tri[], points: Vec3[] } {
  const part = model?.parts[face.meshIndex];
  if (!part) {
    return {tris: [], points: []};
  }
  const tris: Tri[] = [];
  const points: Vec3[] = [];
  const seen = new Map<number, Vec3>();
  const vert = (vi: number): Vec3 => {
    let p = seen.get(vi);
    if (!p) {
      const o = vi * 3;
      p = frame.point([part.positions[o], part.positions[o + 1], part.positions[o + 2]]);
      seen.set(vi, p);
      points.push(p);
    }
    return p;
  };
  for (let t = face.firstTriangle; t <= face.lastTriangle; t++) {
    const i = 3 * t;
    if (i + 2 >= part.indexBuffer.length) break;
    tris.push([vert(part.indexBuffer[i]), vert(part.indexBuffer[i + 1]), vert(part.indexBuffer[i + 2])]);
  }
  return {tris, points};
}

function bboxCorners(b: { min: Vec3, max: Vec3 }): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [b.min[0], b.max[0]]) {
    for (const y of [b.min[1], b.max[1]]) {
      for (const z of [b.min[2], b.max[2]]) {
        out.push([x, y, z]);
      }
    }
  }
  return out;
}

/** Arc angle (degrees) swept by a polyline around `center` / `axis`. */
export function polylineArcDeg(points: Vec3[], center: Vec3, axis: Vec3): number {
  let total = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = sub(points[i], center);
    const b = sub(points[i + 1], center);
    const pa = sub(a, scale(axis, dot(a, axis)));
    const pb = sub(b, scale(axis, dot(b, axis)));
    if (len(pa) < 1e-9 || len(pb) < 1e-9) continue;
    total += Math.abs(Math.atan2(dot(cross(pa, pb), axis), dot(pa, pb)));
  }
  return Math.min(360, total * DEG);
}

/**
 * Analyses a cylindrical face's triangles: angular coverage around the axis (union of each
 * triangle's angular span, 0.5° bins), convexity (triangle normals vs radial direction, area
 * weighted) and axial range.
 */
export function analyzeCylinder(tris: Tri[], points: Vec3[], center: Vec3, axis: Vec3): CylinderShape {
  const u = perpendicular(axis);
  const v = cross(axis, u);
  const angle = (p: Vec3) => {
    const r = sub(p, center);
    const a = Math.atan2(dot(r, v), dot(r, u)) * DEG;
    return a < 0 ? a + 360 : a;
  };
  let axialMin = Infinity, axialMax = -Infinity;
  for (const p of points) {
    const h = dot(sub(p, center), axis);
    axialMin = Math.min(axialMin, h);
    axialMax = Math.max(axialMax, h);
  }
  if (!isFinite(axialMin)) {
    axialMin = axialMax = 0;
  }
  if (tris.length == 0) {
    return {axialMin, axialMax};
  }
  const BINS = 720;
  const covered = new Uint8Array(BINS);
  let convexScore = 0;
  for (const t of tris) {
    const angs = t.map(angle).sort((a, b) => a - b);
    // Smallest arc containing the three angles: complement of the largest circular gap.
    const gaps = [angs[1] - angs[0], angs[2] - angs[1], angs[0] + 360 - angs[2]];
    const g = gaps.indexOf(Math.max(...gaps));
    const from = g == 0 ? angs[1] : g == 1 ? angs[2] : angs[0];
    const span = 360 - gaps[g];
    // Round both ends so neighbouring triangles sharing a vertex angle tile the bins exactly.
    const b0 = Math.round(from * BINS / 360);
    const b1 = Math.round((from + span) * BINS / 360);
    for (let k = b0; k < b1; k++) {
      covered[k % BINS] = 1;
    }
    const n = cross(sub(t[1], t[0]), sub(t[2], t[0]));
    const c = scale(add(add(t[0], t[1]), t[2]), 1 / 3);
    const rc = sub(c, center);
    const radial = norm(sub(rc, scale(axis, dot(rc, axis))));
    if (radial) {
      convexScore += dot(n, radial);  // |n| = 2·area → area-weighted
    }
  }
  let count = 0;
  for (let k = 0; k < BINS; k++) count += covered[k];
  const arcDeg = count >= BINS - 2 ? 360 : count * 360 / BINS;
  const convex = Math.abs(convexScore) > 1e-9 ? convexScore > 0 : undefined;
  return {arcDeg, convex, axialMin, axialMax};
}

function groupFaceCircles(model: StepModel, face: StepFace, frame: MeasureFrame,
                          cylCache: Map<number, CylinderShape | undefined>): FaceCircle[] {
  const circles: FaceCircle[] = [];
  for (const eid of face.edgeIds) {
    const e = model.edges[eid - 1];
    if (!e || e.kind != 'circular' || !e.center || !e.axis || e.radius == undefined) continue;
    const center = frame.point(e.center);
    const axis = norm(frame.dir(e.axis)) ?? [0, 0, 1];
    const pts = edgePoints(e, frame);
    const arc = e.closed ? 360 : polylineArcDeg(pts, center, axis);
    const tol = Math.max(0.01, e.radius * 1e-3);
    const other = e.faceIds.find(id => id != face.id);
    let type: FaceCircle['type'] = 'circle';
    if (other != undefined) {
      if (!cylCache.has(other)) {
        const nf = model.faces[other - 1];
        if (nf?.surfaceType == 'cylindrical' && nf.center && nf.axis) {
          const {tris, points} = faceTriangles(model, nf, frame);
          cylCache.set(other, analyzeCylinder(tris, points, frame.point(nf.center), norm(frame.dir(nf.axis)) ?? axis));
        } else {
          cylCache.set(other, undefined);
        }
      }
      const shape = cylCache.get(other);
      if (shape?.convex != undefined) {
        type = shape.convex ? 'boss' : 'hole';
      }
    }
    const same = circles.find(c => Math.abs(c.radius - e.radius!) <= tol && len(sub(c.center, center)) <= tol);
    if (same) {
      same.arcDeg = Math.min(360, same.arcDeg + arc);
      same.full = same.arcDeg >= 359;
      same.edgeIds.push(e.id);
      if (same.type == 'circle') same.type = type;
    } else {
      circles.push({center, axis, radius: e.radius, arcDeg: arc, full: arc >= 359, type, edgeIds: [e.id]});
    }
  }
  return circles;
}

function edgePoints(e: StepEdge, frame: MeasureFrame): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i + 2 < e.points.length; i += 3) {
    pts.push(frame.point([e.points[i], e.points[i + 1], e.points[i + 2]]));
  }
  return pts;
}

/** Converts a face into a work-coordinate {@link MeasureItem}. `model` supplies triangles and bounding edges. */
export function faceItem(face: StepFace, model: StepModel | undefined, frame: MeasureFrame = MODEL_FRAME,
                         cylCache: Map<number, CylinderShape | undefined> = new Map()): MeasureItem {
  const {tris, points} = faceTriangles(model, face, frame);
  const pts = points.length > 0 ? points : bboxCorners(face.bounds).map(p => frame.point(p));
  const centroid = frame.point(face.centroid);
  const item: MeasureItem = {
    kind: 'face',
    id: face.id,
    part: face.meshName,
    surface: face.surfaceType,
    centroid,
    refPoint: centroid,
    area: face.area,
    points: pts,
    tris,
    segs: [],
    edgeIds: face.edgeIds,
    faceIds: [],
  };
  if (face.surfaceType == 'planar' && face.normal) {
    item.normal = norm(frame.dir(face.normal));
  }
  if (face.surfaceType == 'cylindrical' && face.axis && face.center && face.radius != undefined) {
    item.axis = norm(frame.dir(face.axis));
    item.center = frame.point(face.center);
    item.radius = face.radius;
    item.refPoint = item.center;
    if (item.axis) {
      item.cylinder = cylCache.get(face.id) ?? analyzeCylinder(tris, points, item.center, item.axis);
      cylCache.set(face.id, item.cylinder);
    }
  }
  if (model) {
    let perimeter = 0;
    let known = false;
    for (const id of face.edgeIds) {
      const e = model.edges[id - 1];
      if (e) {
        perimeter += e.length;
        known = true;
      }
    }
    if (known) item.perimeter = perimeter;
    if (face.surfaceType == 'planar') {
      item.circles = groupFaceCircles(model, face, frame, cylCache);
    }
  }
  return item;
}

/** Converts an edge into a work-coordinate {@link MeasureItem}. */
export function edgeItem(edge: StepEdge, frame: MeasureFrame = MODEL_FRAME): MeasureItem {
  let pts = edgePoints(edge, frame);
  if (pts.length == 0) {
    pts = [frame.point(edge.start), frame.point(edge.end)];
  }
  const segs: [Vec3, Vec3][] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    segs.push([pts[i], pts[i + 1]]);
  }
  const start = frame.point(edge.start);
  const end = frame.point(edge.end);
  // Polyline midpoint by arc length.
  let centroid: Vec3 = scale(add(start, end), 0.5);
  const total = segs.reduce((acc, s) => acc + len(sub(s[1], s[0])), 0);
  if (total > 1e-12) {
    let walked = 0;
    for (const [a, b] of segs) {
      const l = len(sub(b, a));
      if (walked + l >= total / 2) {
        centroid = add(a, scale(sub(b, a), l > 0 ? (total / 2 - walked) / l : 0));
        break;
      }
      walked += l;
    }
  }
  const item: MeasureItem = {
    kind: 'edge',
    id: edge.id,
    part: edge.meshName,
    edgeKind: edge.kind,
    centroid,
    refPoint: centroid,
    length: edge.length,
    start,
    end,
    closed: edge.closed,
    points: pts,
    tris: [],
    segs,
    edgeIds: [],
    faceIds: edge.faceIds,
  };
  if (edge.kind == 'straight' && edge.direction) {
    item.direction = norm(frame.dir(edge.direction));
  }
  if (edge.kind == 'circular' && edge.center && edge.axis && edge.radius != undefined) {
    item.center = frame.point(edge.center);
    item.axis = norm(frame.dir(edge.axis));
    item.radius = edge.radius;
    item.refPoint = item.center;
    item.arcDeg = edge.closed || !item.axis ? 360 : polylineArcDeg(pts, item.center, item.axis);
  }
  return item;
}

/** Builds measurement items for a selection (faces first, then edges). */
export function buildMeasureItems(faces: StepFace[], edges: StepEdge[], model: StepModel | undefined,
                                  frame: MeasureFrame = MODEL_FRAME): MeasureItem[] {
  const cache = new Map<number, CylinderShape | undefined>();
  return [...faces.map(f => faceItem(f, model, frame, cache)), ...edges.map(e => edgeItem(e, frame))];
}

// ---- Single-item analysis

export interface PlaneInfo {
  normal: Vec3
  /** Work axis index when the normal is axis-aligned. */
  axisIndex?: number
  /** Level along the aligned axis, or signed offset of the plane from the work origin along `normal`. */
  offset: number
  /** In-plane extents [u, v] and the axis labels when aligned (e.g. `['Y', 'Z']`). */
  size: [number, number]
  sizeAxes?: [string, string]
}

const AXES = ['X', 'Y', 'Z'];

/** Index of the work axis `d` is aligned with (within 0.0005 cos), or undefined. */
export function alignedAxis(d: Vec3): number | undefined {
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) >= 0.9995) return i;
  }
  return undefined;
}

/** Plane level, in-plane size and orientation of a planar face item. */
export function planeInfo(item: MeasureItem): PlaneInfo | undefined {
  const n = item.normal;
  if (!n) return undefined;
  const ai = alignedAxis(n);
  let u: Vec3, v: Vec3;
  let sizeAxes: [string, string] | undefined;
  if (ai != undefined) {
    const others = [0, 1, 2].filter(i => i != ai);
    u = [0, 0, 0];
    v = [0, 0, 0];
    u[others[0]] = 1;
    v[others[1]] = 1;
    sizeAxes = [AXES[others[0]], AXES[others[1]]];
  } else {
    u = norm(cross([0, 0, 1], n)) ?? perpendicular(n);
    v = cross(n, u);
  }
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const p of item.points) {
    const pu = dot(p, u), pv = dot(p, v);
    uMin = Math.min(uMin, pu);
    uMax = Math.max(uMax, pu);
    vMin = Math.min(vMin, pv);
    vMax = Math.max(vMax, pv);
  }
  const size: [number, number] = isFinite(uMin) ? [uMax - uMin, vMax - vMin] : [0, 0];
  const offset = ai != undefined ? item.centroid[ai] : dot(item.centroid, n);
  return {normal: n, axisIndex: ai, offset, size, sizeAxes};
}

/** Axis-aligned bounding box of points. */
export function boundsOf(points: Vec3[]): { min: Vec3, max: Vec3 } | undefined {
  if (points.length == 0) return undefined;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  }
  return {min, max};
}

// ---- Distances

function closestOnSegment(p: Vec3, a: Vec3, b: Vec3): Vec3 {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 < 1e-18) return a;
  const t = Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2));
  return add(a, scale(ab, t));
}

/** Closest point on triangle `abc` to `p` (Ericson, Real-Time Collision Detection 5.1.5). */
export function closestOnTriangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b);
  const d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, scale(ab, d1 / (d1 - d3)));
  const cp = sub(p, c);
  const d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, scale(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    return add(b, scale(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
  }
  const denom = 1 / (va + vb + vc);
  return add(a, add(scale(ab, vb * denom), scale(ac, vc * denom)));
}

/** Closest points between segments `p1q1` and `p2q2`. */
export function closestSegmentSegment(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): [Vec3, Vec3] {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s: number, t: number;
  if (a <= 1e-18 && e <= 1e-18) return [p1, p2];
  if (a <= 1e-18) {
    s = 0;
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = dot(d1, r);
    if (e <= 1e-18) {
      t = 0;
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = dot(d1, d2);
      const denom = a * e - b * b;
      s = denom > 1e-18 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  return [add(p1, scale(d1, s)), add(p2, scale(d2, t))];
}

function capList<T>(arr: T[], max: number): T[] {
  if (arr.length <= max) return arr;
  const step = Math.ceil(arr.length / max);
  return arr.filter((_, i) => i % step == 0 || i == arr.length - 1);
}

/** Closest point on item geometry (triangles, segments or points) to `p`. */
function closestOnItem(item: MeasureItem, tris: Tri[], segs: [Vec3, Vec3][], p: Vec3): Vec3 {
  let best: Vec3 = item.points[0] ?? item.centroid;
  let bestD = Infinity;
  const consider = (q: Vec3) => {
    const d = len(sub(q, p));
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  };
  if (tris.length > 0) {
    for (const t of tris) consider(closestOnTriangle(p, t[0], t[1], t[2]));
  } else if (segs.length > 0) {
    for (const s of segs) consider(closestOnSegment(p, s[0], s[1]));
  } else {
    for (const q of item.points) consider(q);
  }
  return best;
}

/**
 * Minimum distance between two items' geometry: vertices of each against the other's triangles /
 * segments, plus segment–segment for two edges. Dense geometry is subsampled (≤ 400 elements).
 */
export function minDistance(a: MeasureItem, b: MeasureItem): { distance: number, pointA: Vec3, pointB: Vec3 } {
  const cap = 400;
  const trisA = capList(a.tris, cap), trisB = capList(b.tris, cap);
  const segsA = capList(a.segs, cap), segsB = capList(b.segs, cap);
  const ptsA = capList(a.points, cap), ptsB = capList(b.points, cap);
  let best = {distance: Infinity, pointA: a.centroid, pointB: b.centroid};
  const consider = (pa: Vec3, pb: Vec3) => {
    const d = len(sub(pb, pa));
    if (d < best.distance) best = {distance: d, pointA: pa, pointB: pb};
  };
  for (const p of ptsA) consider(p, closestOnItem(b, trisB, segsB, p));
  for (const p of ptsB) consider(closestOnItem(a, trisA, segsA, p), p);
  if (segsA.length > 0 && segsB.length > 0 && segsA.length * segsB.length <= 40000) {
    for (const s of segsA) {
      for (const t of segsB) {
        const [pa, pb] = closestSegmentSegment(s[0], s[1], t[0], t[1]);
        consider(pa, pb);
      }
    }
  }
  return best;
}

// ---- Pair relations

type Prim =
    | { type: 'plane', p: Vec3, n: Vec3 }
    | { type: 'axis', p: Vec3, d: Vec3, r: number, circle: boolean, axialMin: number, axialMax: number }
    | { type: 'line', p: Vec3, d: Vec3, a: Vec3, b: Vec3 }
    | { type: 'none' };

function primOf(item: MeasureItem): Prim {
  if (item.kind == 'face' && item.surface == 'planar' && item.normal) {
    return {type: 'plane', p: item.centroid, n: item.normal};
  }
  if (item.axis && item.center && item.radius != undefined) {
    return {
      type: 'axis', p: item.center, d: item.axis, r: item.radius, circle: item.kind == 'edge',
      axialMin: item.cylinder?.axialMin ?? 0, axialMax: item.cylinder?.axialMax ?? 0,
    };
  }
  if (item.kind == 'edge' && item.edgeKind == 'straight' && item.direction && item.start && item.end) {
    return {type: 'line', p: item.start, d: item.direction, a: item.start, b: item.end};
  }
  return {type: 'none'};
}

export type RelationKind =
    'plane-plane' | 'plane-axis' | 'plane-line' | 'axis-axis' | 'axis-line' | 'line-line' | 'generic';

/** Geometric relationship between two selected items (all lengths mm, work coordinates). */
export interface PairRelation {
  kind: RelationKind
  /** Items in relation order (plane < axis < line < other); `swapped` when reordered from the selection. */
  first: MeasureItem
  second: MeasureItem
  swapped: boolean
  parallel?: boolean
  perpendicular?: boolean
  coaxial?: boolean
  /** plane–plane: normals point in opposite directions (e.g. two walls of a slot or opposite sides). */
  opposed?: boolean
  /** Angle between plane normals (0–180), or between axes/lines/line–plane (0–90). */
  angleDeg?: number
  /** Parallel distance: plane–plane, plane–axis/line, axis–axis (⟂ axis), line–line, axis–line. */
  distance?: number
  /** Signed distance along the first item's normal (plane cases). */
  signedDistance?: number
  /** plane–axis: plane to nearest / farthest cylinder surface (∥) or cylinder end (⟂). */
  near?: number
  far?: number
  /** plane–axis/line: distance from the plane to the circle/cylinder centre or segment endpoints. */
  centerToPlane?: number
  /** axis–axis ∥: vector between the axes perpendicular to them (first → second). */
  perpDelta?: Vec3
  /** axis–axis ∥: wall gap (distance − r1 − r2) and outer span (distance + r1 + r2). */
  gap?: number
  span?: number
  /** axis–line ∥: line to cylinder surface (distance − r). */
  toSurface?: number
  /** Coaxial: radial difference |r1 − r2| (wall thickness) and axial centre offset. */
  radialDiff?: number
  axialOffset?: number
  /** Non-parallel axes/lines: minimum distance between the infinite lines. */
  skewDistance?: number
  minDistance: number
  minPointA: Vec3
  minPointB: Vec3
  /** Reference-point (centroid / centre) distance and delta, first → second in selection order. */
  refDistance: number
  refDelta: Vec3
}

const PRIM_ORDER: Record<Prim['type'], number> = {plane: 0, axis: 1, line: 2, none: 3};

function skewLineDistance(p1: Vec3, d1: Vec3, p2: Vec3, d2: Vec3): number {
  const c = cross(d1, d2);
  const cl = len(c);
  if (cl < 1e-12) return len(sub(sub(p2, p1), scale(d1, dot(sub(p2, p1), d1))));
  return Math.abs(dot(sub(p2, p1), c)) / cl;
}

/** Relates two items: parallel/perpendicular/coaxial tests, distances, angles and wall gaps. */
export function relatePair(a: MeasureItem, b: MeasureItem): PairRelation {
  let pa = primOf(a), pb = primOf(b);
  let first = a, second = b;
  const swapped = PRIM_ORDER[pa.type] > PRIM_ORDER[pb.type];
  if (swapped) {
    [pa, pb] = [pb, pa];
    [first, second] = [second, first];
  }
  const md = minDistance(a, b);
  const refDelta = sub(b.refPoint, a.refPoint);
  const rel: PairRelation = {
    kind: 'generic', first, second, swapped,
    minDistance: md.distance, minPointA: md.pointA, minPointB: md.pointB,
    refDistance: len(refDelta), refDelta,
  };

  if (pa.type == 'plane' && pb.type == 'plane') {
    rel.kind = 'plane-plane';
    const dn = dot(pa.n, pb.n);
    rel.parallel = Math.abs(dn) >= COS_TOL;
    if (rel.parallel) {
      rel.opposed = dn < 0;
      rel.signedDistance = dot(sub(pb.p, pa.p), pa.n);
      rel.distance = Math.abs(rel.signedDistance);
    } else {
      rel.angleDeg = Math.acos(clamp1(dn)) * DEG;
      rel.perpendicular = Math.abs(dn) <= SIN_TOL;
    }
  } else if (pa.type == 'plane' && pb.type == 'axis') {
    rel.kind = 'plane-axis';
    const s = dot(pb.d, pa.n);
    rel.centerToPlane = dot(sub(pb.p, pa.p), pa.n);
    if (Math.abs(s) <= SIN_TOL) {
      rel.parallel = true;
      rel.signedDistance = rel.centerToPlane;
      rel.distance = Math.abs(rel.signedDistance);
      rel.near = rel.distance - pb.r;
      rel.far = rel.distance + pb.r;
    } else {
      rel.angleDeg = Math.asin(Math.min(1, Math.abs(s))) * DEG;
      if (Math.abs(s) >= COS_TOL) {
        rel.perpendicular = true;
        rel.signedDistance = rel.centerToPlane;
        rel.distance = Math.abs(rel.centerToPlane);
        if (!pb.circle && pb.axialMax > pb.axialMin) {
          const e1 = rel.centerToPlane + s * pb.axialMin;
          const e2 = rel.centerToPlane + s * pb.axialMax;
          const crosses = e1 * e2 < 0;
          rel.near = crosses ? 0 : Math.min(Math.abs(e1), Math.abs(e2));
          rel.far = Math.max(Math.abs(e1), Math.abs(e2));
        }
      }
    }
  } else if (pa.type == 'plane' && pb.type == 'line') {
    rel.kind = 'plane-line';
    const s = dot(pb.d, pa.n);
    const e1 = dot(sub(pb.a, pa.p), pa.n);
    const e2 = dot(sub(pb.b, pa.p), pa.n);
    if (Math.abs(s) <= SIN_TOL) {
      rel.parallel = true;
      rel.signedDistance = 0.5 * (e1 + e2);
      rel.distance = Math.abs(rel.signedDistance);
    } else {
      rel.angleDeg = Math.asin(Math.min(1, Math.abs(s))) * DEG;
      rel.perpendicular = Math.abs(s) >= COS_TOL;
      rel.near = e1 * e2 < 0 ? 0 : Math.min(Math.abs(e1), Math.abs(e2));
      rel.far = Math.max(Math.abs(e1), Math.abs(e2));
    }
  } else if (pa.type == 'axis' && pb.type == 'axis') {
    rel.kind = 'axis-axis';
    const c = cross(pa.d, pb.d);
    const w = sub(pb.p, pa.p);
    if (len(c) <= SIN_TOL) {
      rel.parallel = true;
      const perp = sub(w, scale(pa.d, dot(w, pa.d)));
      const dist = len(perp);
      const tol = Math.max(0.01, 1e-3 * Math.max(pa.r, pb.r));
      if (dist <= tol) {
        rel.coaxial = true;
        rel.radialDiff = Math.abs(pa.r - pb.r);
        rel.axialOffset = Math.abs(dot(w, pa.d));
      } else {
        rel.distance = dist;
        rel.perpDelta = perp;
        rel.gap = dist - pa.r - pb.r;
        rel.span = dist + pa.r + pb.r;
      }
    } else {
      rel.angleDeg = Math.acos(Math.min(1, Math.abs(dot(pa.d, pb.d)))) * DEG;
      rel.perpendicular = Math.abs(dot(pa.d, pb.d)) <= SIN_TOL;
      rel.skewDistance = skewLineDistance(pa.p, pa.d, pb.p, pb.d);
    }
  } else if (pa.type == 'axis' && pb.type == 'line') {
    rel.kind = 'axis-line';
    if (len(cross(pa.d, pb.d)) <= SIN_TOL) {
      rel.parallel = true;
      const w = sub(pb.a, pa.p);
      rel.distance = len(sub(w, scale(pa.d, dot(w, pa.d))));
      rel.toSurface = rel.distance - pa.r;
    } else {
      rel.angleDeg = Math.acos(Math.min(1, Math.abs(dot(pa.d, pb.d)))) * DEG;
      rel.perpendicular = Math.abs(dot(pa.d, pb.d)) <= SIN_TOL;
      rel.skewDistance = skewLineDistance(pa.p, pa.d, pb.p, pb.d);
    }
  } else if (pa.type == 'line' && pb.type == 'line') {
    rel.kind = 'line-line';
    if (len(cross(pa.d, pb.d)) <= SIN_TOL) {
      rel.parallel = true;
      const w = sub(pb.a, pa.a);
      rel.distance = len(sub(w, scale(pa.d, dot(w, pa.d))));
    } else {
      rel.angleDeg = Math.acos(Math.min(1, Math.abs(dot(pa.d, pb.d)))) * DEG;
      rel.perpendicular = Math.abs(dot(pa.d, pb.d)) <= SIN_TOL;
      rel.skewDistance = skewLineDistance(pa.p, pa.d, pb.p, pb.d);
    }
  }
  return rel;
}

// ---- Multi-selection summary

export interface DiameterCount {
  diameter: number
  count: number
}

export interface SelectionSummary {
  faceCount: number
  edgeCount: number
  totalArea: number
  totalLength: number
  planar: number
  cylindrical: number
  curvedFaces: number
  straight: number
  circular: number
  curvedEdges: number
  bounds?: { min: Vec3, max: Vec3 }
  /** All items are cylinders/circles: unique diameters with feature counts (coaxial duplicates merged). */
  diameters?: DiameterCount[]
  /** Shared axis direction of all cylinders/circles, when parallel. */
  commonAxis?: Vec3
  /** Number of distinct feature centres (⟂ the common axis). */
  centerCount?: number
  /** Min / max pairwise centre distance ⟂ the common axis. */
  pitchMin?: number
  pitchMax?: number
  /** Circle through ≥ 3 distinct centres (within tolerance). */
  boltCircle?: { center: Vec3, diameter: number, count: number }
  /** All planar faces parallel: distance between the outermost planes along `planeNormal`. */
  planeSpan?: number
  planeNormal?: Vec3
}

/** Least-squares circle fit (Kåsa) through 2D points; undefined when degenerate. */
export function fitCircle2D(pts: [number, number][]): { x: number, y: number, r: number } | undefined {
  const n = pts.length;
  if (n < 3) return undefined;
  let mx = 0, my = 0;
  for (const [x, y] of pts) {
    mx += x / n;
    my += y / n;
  }
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u;
    svv += v * v;
    suv += u * v;
    suuu += u * u * u;
    svvv += v * v * v;
    suvv += u * v * v;
    svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12 * Math.max(1, suu * svv)) return undefined;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det;
  const vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  return {x: uc + mx, y: vc + my, r};
}

/** Summarises a selection of any size: totals, counts, bounding box, diameters, bolt circle, plane span. */
export function summarizeSelection(items: MeasureItem[]): SelectionSummary {
  const faces = items.filter(i => i.kind == 'face');
  const edges = items.filter(i => i.kind == 'edge');
  const s: SelectionSummary = {
    faceCount: faces.length,
    edgeCount: edges.length,
    totalArea: faces.reduce((acc, f) => acc + (f.area ?? 0), 0),
    totalLength: edges.reduce((acc, e) => acc + (e.length ?? 0), 0),
    planar: faces.filter(f => f.surface == 'planar').length,
    cylindrical: faces.filter(f => f.surface == 'cylindrical').length,
    curvedFaces: faces.filter(f => f.surface != 'planar' && f.surface != 'cylindrical').length,
    straight: edges.filter(e => e.edgeKind == 'straight').length,
    circular: edges.filter(e => e.edgeKind == 'circular').length,
    curvedEdges: edges.filter(e => e.edgeKind != 'straight' && e.edgeKind != 'circular').length,
    bounds: boundsOf(items.flatMap(i => i.points)),
  };

  const round = items.filter(i => i.axis && i.center && i.radius != undefined);
  if (round.length == items.length && round.length > 0) {
    const axis = round[0].axis!;
    const allParallel = round.every(i => len(cross(i.axis!, axis)) <= SIN_TOL);
    // Distinct features: merge items that share a diameter and an axis line (face + its rims, split arcs).
    const features: { center: Vec3, radius: number }[] = [];
    for (const i of round) {
      const tol = Math.max(0.01, i.radius! * 1e-3);
      const same = features.find(f => {
        if (Math.abs(f.radius - i.radius!) > tol) return false;
        const w = sub(i.center!, f.center);
        return len(sub(w, scale(i.axis!, dot(w, i.axis!)))) <= tol && len(cross(i.axis!, axis)) <= SIN_TOL;
      });
      if (!same) features.push({center: i.center!, radius: i.radius!});
    }
    const dias: DiameterCount[] = [];
    for (const f of features) {
      const d = 2 * f.radius;
      const hit = dias.find(x => Math.abs(x.diameter - d) <= Math.max(0.01, d * 1e-3));
      if (hit) hit.count++;
      else dias.push({diameter: d, count: 1});
    }
    s.diameters = dias.sort((x, y) => x.diameter - y.diameter);

    if (allParallel) {
      s.commonAxis = axis;
      const u = perpendicular(axis);
      const v = cross(axis, u);
      const centers: Vec3[] = [];
      for (const f of features) {
        const w = f.center;
        if (!centers.some(c => {
          const dw = sub(w, c);
          return len(sub(dw, scale(axis, dot(dw, axis)))) <= 0.01;
        })) {
          centers.push(w);
        }
      }
      s.centerCount = centers.length;
      if (centers.length >= 2) {
        let mn = Infinity, mx = 0;
        for (let i = 0; i < centers.length; i++) {
          for (let j = i + 1; j < centers.length; j++) {
            const dw = sub(centers[j], centers[i]);
            const d = len(sub(dw, scale(axis, dot(dw, axis))));
            mn = Math.min(mn, d);
            mx = Math.max(mx, d);
          }
        }
        s.pitchMin = mn;
        s.pitchMax = mx;
      }
      if (centers.length >= 3) {
        const pts2 = centers.map(c => [dot(c, u), dot(c, v)] as [number, number]);
        const fit = fitCircle2D(pts2);
        if (fit && fit.r < 1e5) {
          const tol = Math.max(0.02, fit.r * 2e-3);
          if (pts2.every(([x, y]) => Math.abs(Math.hypot(x - fit.x, y - fit.y) - fit.r) <= tol)) {
            const h = centers.reduce((acc, c) => acc + dot(c, axis), 0) / centers.length;
            const center = add(add(scale(u, fit.x), scale(v, fit.y)), scale(axis, h));
            s.boltCircle = {center, diameter: 2 * fit.r, count: centers.length};
          }
        }
      }
    }
  }

  const planes = faces.filter(f => f.surface == 'planar' && f.normal);
  if (planes.length >= 2 && planes.length == items.length) {
    const n = planes[0].normal!;
    if (planes.every(p => Math.abs(dot(p.normal!, n)) >= COS_TOL)) {
      const offs = planes.map(p => dot(p.centroid, n));
      s.planeSpan = Math.max(...offs) - Math.min(...offs);
      s.planeNormal = n;
    }
  }
  return s;
}

// ---- Formatting

export interface MeasureRow {
  label: string
  value: string
}

export interface MeasureSection {
  /** Small subheader (e.g. `Face #9 · Planar +Z`, `Relationship`); untitled for single items. */
  title?: string
  rows: MeasureRow[]
}

export interface MeasurePanel {
  title: string
  sections: MeasureSection[]
}

/** Maximum list entries before a list is truncated with `(+n)`. */
export const MEASURE_LIST_MAX = 8;

class Fmt {
  readonly unit: string

  constructor(readonly inches: boolean) {
    this.unit = inches ? 'in' : 'mm';
  }

  num(mm: number): string {
    const s = formatStepLength(mm, this.inches);
    return /^-0\.0+$/.test(s) ? s.slice(1) : s;
  }

  len(mm: number): string {
    return `${this.num(mm)} ${this.unit}`;
  }

  area(mm2: number): string {
    return formatStepArea(mm2, this.inches);
  }

  coord(mm: number): string {
    const d = this.inches ? 4 : 3;
    const s = (this.inches ? mm / 25.4 : mm).toFixed(d);
    return s == `-${(0).toFixed(d)}` ? (0).toFixed(d) : s;
  }

  point(p: Vec3): string {
    return `X${this.coord(p[0])} Y${this.coord(p[1])} Z${this.coord(p[2])}`;
  }

  delta(d: Vec3): string {
    return `\u0394X ${this.num(d[0])} \u0394Y ${this.num(d[1])} \u0394Z ${this.num(d[2])} ${this.unit}`;
  }

  dir(d: Vec3): string {
    return describeNormal(d);
  }

  angle(deg: number): string {
    return `${deg.toFixed(2)}\u00b0`;
  }

  /** Axis line location: the two coordinates ⟂ an aligned axis, else a point on it. */
  axisAt(center: Vec3, axis: Vec3): string {
    const ai = alignedAxis(axis);
    if (ai == undefined) return this.point(center);
    return [0, 1, 2].filter(i => i != ai).map(i => `${AXES[i]}${this.coord(center[i])}`).join(' ');
  }
}

function idList(prefix: string, ids: number[]): string {
  const shown = ids.slice(0, MEASURE_LIST_MAX).map(id => `${prefix}${id}`).join(', ');
  return ids.length > MEASURE_LIST_MAX ? `${shown} (+${ids.length - MEASURE_LIST_MAX})` : shown;
}

function itemName(i: MeasureItem): string {
  return `${i.kind == 'face' ? 'Face' : 'Edge'} #${i.id}`;
}

/** Short type text, e.g. `Planar +Z`, `Hole Ø6.00`, `Straight +X`, `Arc 90.00°`. */
function itemType(i: MeasureItem, f: Fmt): string {
  if (i.kind == 'face') {
    if (i.surface == 'planar' && i.normal) return `Planar ${f.dir(i.normal)}`;
    if (i.surface == 'cylindrical' && i.radius != undefined) return `${cylinderKind(i)} \u00d8${f.num(2 * i.radius)}`;
    return 'Curved';
  }
  if (i.edgeKind == 'straight' && i.direction) return `Straight ${f.dir(i.direction)}`;
  if (i.edgeKind == 'circular' && i.radius != undefined) {
    return (i.arcDeg ?? 360) >= 359 ? `Circle \u00d8${f.num(2 * i.radius)}` : `Arc R${f.num(i.radius)}`;
  }
  return 'Curved';
}

/** `Hole`, `Boss`, `Concave arc`, `Convex arc` or `Cylindrical` for a cylindrical face. */
export function cylinderKind(i: MeasureItem): string {
  const c = i.cylinder;
  if (!c || c.convex == undefined) return 'Cylindrical';
  const full = (c.arcDeg ?? 0) >= 359;
  if (full) return c.convex ? 'Boss' : 'Hole';
  return c.convex ? 'Convex arc' : 'Concave arc';
}

function circleRows(circles: FaceCircle[], f: Fmt): MeasureRow[] {
  const rows: MeasureRow[] = [];
  const groups: { label: string, items: FaceCircle[] }[] = [
    {label: 'Holes', items: circles.filter(c => c.full && c.type == 'hole')},
    {label: 'Bosses', items: circles.filter(c => c.full && c.type == 'boss')},
    {label: 'Circles', items: circles.filter(c => c.full && c.type == 'circle')},
    {label: 'Arcs', items: circles.filter(c => !c.full)},
  ];
  for (const g of groups) {
    if (g.items.length == 0) continue;
    const counts: { key: string, n: number }[] = [];
    for (const c of g.items) {
      const key = g.label == 'Arcs' ? `R${f.num(c.radius)}` : `\u00d8${f.num(2 * c.radius)}`;
      const hit = counts.find(x => x.key == key);
      if (hit) hit.n++;
      else counts.push({key, n: 1});
    }
    const shown = counts.slice(0, MEASURE_LIST_MAX).map(x => x.n > 1 ? `${x.key} \u00d7${x.n}` : x.key).join(', ');
    rows.push({label: g.label, value: `${g.items.length}: ${shown}${counts.length > MEASURE_LIST_MAX ? ', \u2026' : ''}`});
  }
  return rows;
}

function sizeText(p: PlaneInfo, f: Fmt): string {
  const base = `${f.num(p.size[0])} \u00d7 ${f.num(p.size[1])} ${f.unit}`;
  return p.sizeAxes ? `${base} (${p.sizeAxes[0]} \u00d7 ${p.sizeAxes[1]})` : base;
}

function levelText(p: PlaneInfo, f: Fmt): MeasureRow {
  return p.axisIndex != undefined
      ? {label: 'Level', value: `${AXES[p.axisIndex]} = ${f.coord(p.offset)} ${f.unit}`}
      : {label: 'Offset', value: `${f.len(p.offset)} along ${f.dir(p.normal)}`};
}

function boundsSize(points: Vec3[], f: Fmt): string | undefined {
  const b = boundsOf(points);
  if (!b) return undefined;
  return `${f.num(b.max[0] - b.min[0])} \u00d7 ${f.num(b.max[1] - b.min[1])} \u00d7 ${f.num(b.max[2] - b.min[2])} ${f.unit}`;
}

/** Full detail rows for a single face. */
function faceRows(i: MeasureItem, f: Fmt): MeasureRow[] {
  const rows: MeasureRow[] = [{label: 'Part', value: i.part}];
  if (i.surface == 'planar' && i.normal) {
    const p = planeInfo(i)!;
    rows.push(
        {label: 'Surface', value: `Planar \u00b7 normal ${f.dir(i.normal)}`},
        {label: 'Area', value: f.area(i.area ?? 0)},
        {label: 'Size', value: sizeText(p, f)},
        levelText(p, f),
        {label: 'Centroid', value: f.point(i.centroid)},
    );
  } else if (i.surface == 'cylindrical' && i.radius != undefined && i.axis && i.center) {
    const c = i.cylinder;
    const ai = alignedAxis(i.axis);
    rows.push(
        {label: 'Surface', value: `Cylindrical \u00b7 ${cylinderKind(i)}`},
        {label: 'Diameter', value: `\u00d8${f.num(2 * i.radius)} ${f.unit} (R${f.num(i.radius)})`},
        {label: 'Axis', value: `${f.dir(i.axis)} at ${f.axisAt(i.center, i.axis)}`},
    );
    if (c) {
      rows.push({label: ai == 2 ? 'Height' : 'Length', value: f.len(c.axialMax - c.axialMin)});
      if (ai != undefined) {
        const lo = i.center[ai] + i.axis[ai] * (i.axis[ai] > 0 ? c.axialMin : c.axialMax);
        const hi = i.center[ai] + i.axis[ai] * (i.axis[ai] > 0 ? c.axialMax : c.axialMin);
        rows.push({label: `${AXES[ai]} range`, value: `${f.coord(lo)} .. ${f.coord(hi)} ${f.unit}`});
      }
      if (c.arcDeg != undefined) {
        rows.push({label: 'Arc', value: c.arcDeg >= 359 ? '360\u00b0 (full)' : f.angle(c.arcDeg)});
      }
    }
    rows.push({label: 'Area', value: f.area(i.area ?? 0)});
  } else {
    rows.push(
        {label: 'Surface', value: 'Curved'},
        {label: 'Area', value: f.area(i.area ?? 0)},
        {label: 'Size', value: boundsSize(i.points, f) ?? '\u2013'},
        {label: 'Centroid', value: f.point(i.centroid)},
    );
  }
  if (i.perimeter != undefined) {
    rows.push({label: 'Perimeter', value: `${f.len(i.perimeter)} \u00b7 ${i.edgeIds.length} ${i.edgeIds.length == 1 ? 'edge' : 'edges'}`});
  }
  if (i.circles && i.circles.length > 0) {
    rows.push(...circleRows(i.circles, f));
  }
  if (i.edgeIds.length > 0) {
    rows.push({label: 'Edges', value: idList('#', i.edgeIds)});
  }
  return rows;
}

/** Full detail rows for a single edge. */
function edgeRows(i: MeasureItem, f: Fmt): MeasureRow[] {
  const rows: MeasureRow[] = [{label: 'Part', value: i.part}];
  if (i.edgeKind == 'straight' && i.direction && i.start && i.end) {
    rows.push(
        {label: 'Geometry', value: `Straight \u00b7 ${f.dir(i.direction)}`},
        {label: 'Length', value: f.len(i.length ?? 0)},
        {label: 'Start', value: f.point(i.start)},
        {label: 'End', value: f.point(i.end)},
        {label: 'Delta', value: f.delta(sub(i.end, i.start))},
    );
  } else if (i.edgeKind == 'circular' && i.radius != undefined && i.center && i.axis) {
    const full = (i.arcDeg ?? 360) >= 359;
    rows.push(
        {label: 'Geometry', value: full ? 'Circle' : `Arc \u00b7 ${f.angle(i.arcDeg ?? 0)}`},
        {label: 'Diameter', value: `\u00d8${f.num(2 * i.radius)} ${f.unit} (R${f.num(i.radius)})`},
        {label: 'Center', value: f.point(i.center)},
        {label: 'Axis', value: f.dir(i.axis)},
        {label: full ? 'Circumf.' : 'Arc length', value: f.len(i.length ?? 0)},
    );
    if (!full && i.start && i.end) {
      rows.push({label: 'Start', value: f.point(i.start)}, {label: 'End', value: f.point(i.end)});
    }
  } else {
    rows.push(
        {label: 'Geometry', value: i.closed ? 'Curved (closed)' : 'Curved'},
        {label: 'Length', value: f.len(i.length ?? 0)},
    );
    if (i.start && i.end) {
      rows.push(
          {label: 'Start', value: f.point(i.start)},
          {label: 'End', value: f.point(i.end)},
          {label: 'Chord', value: f.len(len(sub(i.end, i.start)))},
      );
    }
  }
  rows.push({label: 'Faces', value: i.faceIds.length > 0 ? idList('#', i.faceIds) : 'none'});
  return rows;
}

/** One key row for an item in a pair view. */
function briefRow(i: MeasureItem, f: Fmt): MeasureRow {
  if (i.kind == 'face' && i.surface == 'planar' && i.normal) {
    const p = planeInfo(i)!;
    const lv = levelText(p, f);
    return {label: lv.label, value: `${lv.value} \u00b7 ${f.area(i.area ?? 0)}`};
  }
  if (i.axis && i.center && i.radius != undefined) {
    return {label: 'Axis', value: `${f.dir(i.axis)} at ${f.axisAt(i.center, i.axis)}`};
  }
  if (i.kind == 'edge') {
    return {label: 'Length', value: f.len(i.length ?? 0)};
  }
  return {label: 'Centroid', value: f.point(i.centroid)};
}

function relationRows(r: PairRelation, f: Fmt): MeasureRow[] {
  const rows: MeasureRow[] = [];
  const along = (d: Vec3) => {
    const ai = alignedAxis(d);
    return ai != undefined ? ` along ${AXES[ai]}` : '';
  };
  const angleRow = (supplement: boolean) => {
    if (r.angleDeg == undefined) return;
    const v = supplement
        ? `${f.angle(r.angleDeg)} / ${f.angle(180 - r.angleDeg)}`
        : f.angle(r.angleDeg);
    rows.push({label: 'Angle', value: r.perpendicular ? `${v} (perpendicular)` : v});
  };
  switch (r.kind) {
    case 'plane-plane':
      if (r.parallel) {
        rows.push(
            {label: 'Relation', value: r.opposed ? 'Parallel, opposed' : 'Parallel, same facing'},
            {label: 'Distance', value: `${f.len(r.distance!)}${along(r.first.normal!)}`},
        );
      } else {
        angleRow(true);
      }
      break;
    case 'plane-axis': {
      const circle = r.second.kind == 'edge';
      if (r.parallel) {
        rows.push(
            {label: 'Relation', value: `Axis \u2225 plane`},
            {label: circle ? 'To center' : 'To axis', value: `${f.len(r.distance!)}${along(r.first.normal!)}`},
        );
        if (!circle) {
          rows.push(
              {label: 'Near side', value: f.len(r.near!)},
              {label: 'Far side', value: f.len(r.far!)},
          );
        }
      } else if (r.perpendicular) {
        rows.push(
            {label: 'Relation', value: 'Axis \u27c2 plane'},
            {label: 'To center', value: f.len(r.distance!)},
        );
        if (r.near != undefined && r.far != undefined) {
          rows.push({label: 'Ends', value: `${f.len(r.near)} .. ${f.len(r.far)}`});
        }
      } else {
        rows.push({label: 'Axis angle', value: f.angle(r.angleDeg!)});
        rows.push({label: 'To center', value: f.len(Math.abs(r.centerToPlane!))});
      }
      break;
    }
    case 'plane-line':
      if (r.parallel) {
        rows.push(
            {label: 'Relation', value: 'Edge \u2225 plane'},
            {label: 'Distance', value: `${f.len(r.distance!)}${along(r.first.normal!)}`},
        );
      } else {
        angleRow(false);
        rows.push({label: 'Ends', value: `${f.len(r.near!)} .. ${f.len(r.far!)}`});
      }
      break;
    case 'axis-axis':
      if (r.coaxial) {
        rows.push(
            {label: 'Relation', value: 'Coaxial'},
            {label: 'Radial diff', value: f.len(r.radialDiff!)},
            {label: 'Axial offs', value: f.len(r.axialOffset!)},
        );
      } else if (r.parallel) {
        rows.push(
            {label: 'Relation', value: 'Axes parallel'},
            {label: 'Axis dist', value: f.len(r.distance!)},
            {label: 'Axis delta', value: axisDelta(r.perpDelta!, r.first.axis!, f)},
            {label: 'Wall gap', value: f.len(r.gap!)},
            {label: 'Outer span', value: f.len(r.span!)},
        );
      } else {
        angleRow(false);
        rows.push({label: 'Axis dist', value: `${f.len(r.skewDistance!)} (min)`});
      }
      break;
    case 'axis-line':
    case 'line-line':
      if (r.parallel) {
        rows.push(
            {label: 'Relation', value: r.kind == 'axis-line' ? 'Edge \u2225 axis' : 'Parallel'},
            {label: r.kind == 'axis-line' ? 'To axis' : 'Distance', value: f.len(r.distance!)},
        );
        if (r.toSurface != undefined) {
          rows.push({label: 'To surface', value: f.len(r.toSurface)});
        }
      } else {
        angleRow(false);
        rows.push({label: 'Line dist', value: `${f.len(r.skewDistance!)} (min)`});
      }
      break;
    default:
      break;
  }
  rows.push(
      {label: 'Min dist', value: f.len(r.minDistance)},
      {label: 'Center dist', value: f.len(r.refDistance)},
      {label: 'Delta', value: f.delta(r.refDelta)},
  );
  return rows;
}

/** Δ between parallel axes in the plane ⟂ to them: drops the axis component when aligned. */
function axisDelta(d: Vec3, axis: Vec3, f: Fmt): string {
  const ai = alignedAxis(axis);
  if (ai == undefined) return f.delta(d);
  return [0, 1, 2].filter(i => i != ai).map(i => `\u0394${AXES[i]} ${f.num(d[i])}`).join(' ') + ` ${f.unit}`;
}

function summaryRows(items: MeasureItem[], s: SelectionSummary, f: Fmt): MeasureSection[] {
  const rows: MeasureRow[] = [];
  const faces = items.filter(i => i.kind == 'face');
  const edges = items.filter(i => i.kind == 'edge');
  const typeParts = (pairs: [number, string][]) => pairs.filter(([n]) => n > 0).map(([n, l]) => `${n} ${l}`).join(', ');
  if (faces.length > 0) {
    rows.push(
        {label: 'Faces', value: idList('#', faces.map(i => i.id))},
        {label: 'Types', value: typeParts([[s.planar, 'planar'], [s.cylindrical, 'cylindrical'], [s.curvedFaces, 'curved']])},
        {label: 'Total area', value: f.area(s.totalArea)},
    );
  }
  if (edges.length > 0) {
    rows.push(
        {label: 'Edges', value: idList('#', edges.map(i => i.id))},
        {label: faces.length > 0 ? 'Edge types' : 'Types', value: typeParts([[s.straight, 'straight'], [s.circular, 'circular'], [s.curvedEdges, 'curved']])},
        {label: 'Total len', value: f.len(s.totalLength)},
    );
  }
  if (s.bounds) {
    const b = s.bounds;
    rows.push(
        {label: 'Extent', value: `${f.num(b.max[0] - b.min[0])} \u00d7 ${f.num(b.max[1] - b.min[1])} \u00d7 ${f.num(b.max[2] - b.min[2])} ${f.unit}`},
        {label: 'Min', value: f.point(b.min)},
        {label: 'Max', value: f.point(b.max)},
    );
  }
  const sections: MeasureSection[] = [{rows}];
  const extra: MeasureRow[] = [];
  if (s.diameters) {
    const shown = s.diameters.slice(0, MEASURE_LIST_MAX).map(d => `\u00d8${f.num(d.diameter)}${d.count > 1 ? ` \u00d7${d.count}` : ''}`).join(', ');
    extra.push({label: 'Diameters', value: shown + (s.diameters.length > MEASURE_LIST_MAX ? `, \u2026 (+${s.diameters.length - MEASURE_LIST_MAX})` : '')});
  }
  if (s.commonAxis) {
    extra.push({label: 'Axes', value: `all \u2225 ${f.dir(s.commonAxis)} \u00b7 ${s.centerCount} ${s.centerCount == 1 ? 'center' : 'centers'}`});
  }
  if (s.pitchMin != undefined && s.pitchMax != undefined) {
    extra.push({label: 'Pitch', value: `${f.num(s.pitchMin)} .. ${f.num(s.pitchMax)} ${f.unit}`});
  }
  if (s.boltCircle) {
    extra.push(
        {label: 'Bolt circle', value: `\u00d8${f.num(s.boltCircle.diameter)} ${f.unit} \u00b7 ${s.boltCircle.count} holes`},
        {label: 'BC center', value: f.point(s.boltCircle.center)},
    );
  }
  if (s.planeSpan != undefined && s.planeNormal) {
    const ai = alignedAxis(s.planeNormal);
    extra.push(
        {label: 'Planes', value: `all \u2225 (${ai != undefined ? AXES[ai] : f.dir(s.planeNormal)})`},
        {label: 'Plane span', value: f.len(s.planeSpan)},
    );
  }
  if (extra.length > 0) {
    sections.push({title: s.diameters ? 'Round features' : 'Planes', rows: extra});
  }
  return sections;
}

/** Card title: `Face #n`, `Edge #n`, or `2 Faces & 1 Edge`. */
export function selectionTitle(items: MeasureItem[]): string {
  if (items.length == 1) return itemName(items[0]);
  const fc = items.filter(i => i.kind == 'face').length;
  const ec = items.length - fc;
  const parts: string[] = [];
  if (fc > 0) parts.push(`${fc} ${fc == 1 ? 'Face' : 'Faces'}`);
  if (ec > 0) parts.push(`${ec} ${ec == 1 ? 'Edge' : 'Edges'}`);
  return parts.join(' & ');
}

/**
 * Formats the measurement panel for any selection in active units ([R178]): full details for one
 * item, both items plus a `Relationship` section for two, and a summary for three or more.
 */
export function describeMeasurement(items: MeasureItem[], inches: boolean): MeasurePanel {
  const f = new Fmt(inches);
  const title = selectionTitle(items);
  if (items.length == 0) return {title: 'Selection', sections: []};
  if (items.length == 1) {
    const i = items[0];
    return {title, sections: [{rows: i.kind == 'face' ? faceRows(i, f) : edgeRows(i, f)}]};
  }
  if (items.length == 2) {
    const r = relatePair(items[0], items[1]);
    return {
      title,
      sections: [
        ...items.map(i => ({title: `${itemName(i)} \u00b7 ${itemType(i, f)}`, rows: [briefRow(i, f)]})),
        {title: 'Relationship', rows: relationRows(r, f)},
      ],
    };
  }
  return {title, sections: summaryRows(items, summarizeSelection(items), f)};
}
