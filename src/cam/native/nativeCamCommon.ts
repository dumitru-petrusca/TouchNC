import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepEdge, StepFace, StepModel, StepPart} from '../../step/stepModel';
import {solidTopNear, StartSolidMesh} from './nativeStartSolid';
import {loadManifold} from '../../toolpath/stockSim';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import type {Vec3} from '../camSetup';
import type {NativeVerifyMeta} from './nativeVerifyTypes';
import type {NativeIpw} from './nativeIpw';
import {WORK_OFFSET} from '../../machine/workOffset';

export {loadManifold};

/** 2D point [x, y] in work coordinates (mm). */
export type Pt2 = [number, number];
/** 3D point [x, y, z] in work coordinates (mm). */
export type Pt3 = [number, number, number];
/** Closed 2D polygon ring without repeating the first vertex. */
export type Poly2 = Pt2[];

export interface NativeOpInput {
  op: CamGenerateOpPayload
  tool: CamGenerateToolPayload
  setup: CamGenerateSetupPayload
  model: StepModel
  /** Optional cumulative same-setup in-process stock tracker for rest machining ([R159]). */
  ipw?: NativeIpw
  /** The solid the setup starts from (in-process or turned stock, work coordinates), when it does
   *  not start from the plain stock box ([R200]). */
  startSolid?: StartSolidMesh
}

export interface NativeOpSuccess {
  ok: true
  opId: number
  name: string
  type: string
  toolNumber: number
  spindleRpm: number
  gcodeLines: string[]
  moves: number
  cycleTime: string
  message?: string
  /** Verification metadata for the native gouge/leftover checks (targets, chamfer design, ...). */
  verify?: NativeVerifyMeta
}

export interface NativeOpFailure {
  ok: false
  opId: number
  name: string
  type: string
  error: string
}

export type NativeOpResult = NativeOpSuccess | NativeOpFailure;

export interface WorkBounds {
  min: Pt3
  max: Pt3
}

export interface WorkFaceInfo {
  id: number
  raw: StepFace
  part: StepPart
  bounds: WorkBounds
  centroid: Pt3
  area: number
  planar: boolean
  surfaceType: StepFace['surfaceType']
  normal?: Pt3
  axis?: Pt3
  center?: Pt3
  radius?: number
  edgeIds: number[]
  adjacentFaceIds: number[]
}

export interface WorkEdgeInfo {
  id: number
  raw: StepEdge
  faceIds: number[]
  kind: StepEdge['kind']
  closed: boolean
  length: number
  points: Pt3[]
  bounds: WorkBounds
  start: Pt3
  end: Pt3
  direction?: Pt3
  center?: Pt3
  radius?: number
  axis?: Pt3
}

export type Path2DSegment =
  | { kind: 'line', x0: number, y0: number, x1: number, y1: number }
  | { kind: 'arc', x0: number, y0: number, x1: number, y1: number, cx: number, cy: number, r: number, ccw: boolean };

// ------------------------------------------------------------------ Coordinate transforms

/** Transforms a model-space point into oriented work coordinates (mm). */
export function toWorkPoint(p: Readonly<Vec3>, setup: CamGenerateSetupPayload): Pt3 {
  const [uX, uY, uZ] = setup.basis;
  const [ox, oy, oz] = setup.originOriented;
  return [
    uX[0] * p[0] + uX[1] * p[1] + uX[2] * p[2] - ox,
    uY[0] * p[0] + uY[1] * p[1] + uY[2] * p[2] - oy,
    uZ[0] * p[0] + uZ[1] * p[1] + uZ[2] * p[2] - oz,
  ];
}

/** Rotates a model-space direction/normal vector into oriented work coordinates. */
export function toWorkDir(d: Readonly<Vec3>, setup: CamGenerateSetupPayload): Pt3 {
  const [uX, uY, uZ] = setup.basis;
  return [
    uX[0] * d[0] + uX[1] * d[1] + uX[2] * d[2],
    uY[0] * d[0] + uY[1] * d[1] + uY[2] * d[2],
    uZ[0] * d[0] + uZ[1] * d[1] + uZ[2] * d[2],
  ];
}

/** Computes oriented work-coordinate metadata for every 1-based face in `model`. */
export function getWorkFaces(model: StepModel, setup: CamGenerateSetupPayload): WorkFaceInfo[] {
  return model.faces.map(f => {
    const part = model.parts[f.meshIndex];
    const pos = part.positions;
    const idx = part.indexBuffer;
    let xMin = Infinity, yMin = Infinity, zMin = Infinity;
    let xMax = -Infinity, yMax = -Infinity, zMax = -Infinity;
    for (let t = f.firstTriangle; t <= f.lastTriangle; t++) {
      for (let k = 0; k < 3; k++) {
        const vi = idx[t * 3 + k] * 3;
        const wp = toWorkPoint([pos[vi], pos[vi + 1], pos[vi + 2]], setup);
        if (wp[0] < xMin) xMin = wp[0];
        if (wp[1] < yMin) yMin = wp[1];
        if (wp[2] < zMin) zMin = wp[2];
        if (wp[0] > xMax) xMax = wp[0];
        if (wp[1] > yMax) yMax = wp[1];
        if (wp[2] > zMax) zMax = wp[2];
      }
    }
    if (!isFinite(xMin)) {
      const c = toWorkPoint(f.centroid, setup);
      xMin = xMax = c[0]; yMin = yMax = c[1]; zMin = zMax = c[2];
    }
    return {
      id: f.id,
      raw: f,
      part,
      bounds: {min: [xMin, yMin, zMin], max: [xMax, yMax, zMax]},
      centroid: toWorkPoint(f.centroid, setup),
      area: f.area,
      planar: f.planar,
      surfaceType: f.surfaceType,
      normal: f.normal ? toWorkDir(f.normal, setup) : undefined,
      axis: f.axis ? toWorkDir(f.axis, setup) : undefined,
      center: f.center ? toWorkPoint(f.center, setup) : undefined,
      radius: f.radius,
      edgeIds: f.edgeIds,
      adjacentFaceIds: f.adjacentFaceIds,
    };
  });
}

/** Computes oriented work-coordinate polylines and metadata for every 1-based edge in `model`. */
export function getWorkEdges(model: StepModel, setup: CamGenerateSetupPayload): WorkEdgeInfo[] {
  return model.edges.map(e => {
    const pts: Pt3[] = [];
    let xMin = Infinity, yMin = Infinity, zMin = Infinity;
    let xMax = -Infinity, yMax = -Infinity, zMax = -Infinity;
    for (let i = 0; i < e.points.length; i += 3) {
      const wp = toWorkPoint([e.points[i], e.points[i + 1], e.points[i + 2]], setup);
      pts.push(wp);
      if (wp[0] < xMin) xMin = wp[0];
      if (wp[1] < yMin) yMin = wp[1];
      if (wp[2] < zMin) zMin = wp[2];
      if (wp[0] > xMax) xMax = wp[0];
      if (wp[1] > yMax) yMax = wp[1];
      if (wp[2] > zMax) zMax = wp[2];
    }
    const start: Pt3 = pts.length > 0 ? pts[0] : toWorkPoint(e.start, setup);
    const end: Pt3 = pts.length > 0 ? pts[pts.length - 1] : toWorkPoint(e.end, setup);
    if (!isFinite(xMin)) {
      xMin = Math.min(start[0], end[0]); xMax = Math.max(start[0], end[0]);
      yMin = Math.min(start[1], end[1]); yMax = Math.max(start[1], end[1]);
      zMin = Math.min(start[2], end[2]); zMax = Math.max(start[2], end[2]);
    }
    return {
      id: e.id,
      raw: e,
      faceIds: e.faceIds,
      kind: e.kind,
      closed: e.closed,
      length: e.length,
      points: pts,
      bounds: {min: [xMin, yMin, zMin], max: [xMax, yMax, zMax]},
      start,
      end,
      direction: e.direction ? toWorkDir(e.direction, setup) : undefined,
      center: e.center ? toWorkPoint(e.center, setup) : undefined,
      radius: e.radius,
      axis: e.axis ? toWorkDir(e.axis, setup) : undefined,
    };
  });
}

/** Resolves `[faceA, faceB]` edge descriptors from `CamGenerateOpPayload.edgeFaces` to work edges. */
export function resolveOpEdges(workEdges: WorkEdgeInfo[], edgeFaces: [number, number][]): WorkEdgeInfo[] {
  const seen = new Set<number>();
  const out: WorkEdgeInfo[] = [];
  for (const pair of edgeFaces) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const a = pair[0], b = pair[1];
    for (const e of workEdges) {
      if (seen.has(e.id)) continue;
      if (e.faceIds.includes(a) && e.faceIds.includes(b)) {
        seen.add(e.id);
        out.push(e);
      }
    }
  }
  return out;
}

export function isHorizontalPlane(f: WorkFaceInfo, sign: -1 | 0 | 1 = 0): boolean {
  if (!f.planar || !f.normal) return false;
  if (sign > 0) return f.normal[2] > 0.95;
  if (sign < 0) return f.normal[2] < -0.95;
  return Math.abs(f.normal[2]) > 0.95;
}

export function isVerticalWall(f: WorkFaceInfo): boolean {
  if (f.planar && f.normal) return Math.abs(f.normal[2]) < 0.05;
  if (f.surfaceType == 'cylindrical' && f.axis) return Math.abs(f.axis[2]) > 0.95;
  return false;
}

export function isHorizontalEdge(e: WorkEdgeInfo): boolean {
  return Math.abs(e.bounds.max[2] - e.bounds.min[2]) < 0.05 && e.length > 1e-4;
}

// ------------------------------------------------------------------ Hole axis tolerance ([R181])

/** A hole (cylinder or circular rim) is vertical when its axis is within this angle of work Z ([R181]). */
export const HOLE_AXIS_TOL_DEG = 0.5;
/** `cos(HOLE_AXIS_TOL_DEG)`: the smallest |axis · Z| of a vertical hole axis. */
export const HOLE_AXIS_MIN_COS = Math.cos(HOLE_AXIS_TOL_DEG * Math.PI / 180);
/** Axes leaning more than this are not reported as off-vertical holes (they are sideways features). */
const OFF_AXIS_REPORT_MAX_DEG = 45;

const toDeg = (rad: number) => rad * 180 / Math.PI;

/** True when the work-space `axis` is within {@link HOLE_AXIS_TOL_DEG} of work Z (either sign, [R181]). */
export function isVerticalHoleAxis(axis: Readonly<Pt3>): boolean {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  return len > 1e-12 && Math.abs(axis[2]) / len >= HOLE_AXIS_MIN_COS;
}

/**
 * Why a hole whose work-space `axis` leans more than {@link HOLE_AXIS_TOL_DEG} (and at most 45°) from
 * work Z cannot be cut straight down, with the setup tilt that would make it vertical ([R181], [R179]):
 * e.g. `hole axis 10.0° off vertical; tilt the setup Y 10.0° to drill it`. The suggested tilt is
 * relative to the current setup frame. Returns null for vertical axes and for steeper (sideways) ones.
 */
export function offVerticalHoleReason(axis: Readonly<Pt3>, verb: string): string | null {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (len <= 1e-12) return null;
  const s = axis[2] < 0 ? -1 / len : 1 / len;  // the upward axis direction
  const ax = axis[0] * s, ay = axis[1] * s, az = axis[2] * s;
  const off = toDeg(Math.acos(Math.min(1, az)));
  if (off <= HOLE_AXIS_TOL_DEG || off > OFF_AXIS_REPORT_MAX_DEG) return null;
  const head = `hole axis ${off.toFixed(1)}\u00b0 off vertical`;
  // A tilt about Y turns (x, y, z) into (x·cos + z·sin, y, −x·sin + z·cos); about X into (x, y·cos − z·sin, y·sin + z·cos).
  // What is left of the lean after the best tilt about Y (or X):
  const restY = toDeg(Math.atan2(Math.abs(ay), Math.hypot(ax, az)));
  const restX = toDeg(Math.atan2(Math.abs(ax), Math.hypot(ay, az)));
  if (restY <= HOLE_AXIS_TOL_DEG && restY <= restX) {
    return `${head}; tilt the setup Y ${toDeg(Math.atan2(-ax, az)).toFixed(1)}\u00b0 to ${verb} it`;
  }
  if (restX <= HOLE_AXIS_TOL_DEG) {
    return `${head}; tilt the setup X ${toDeg(Math.atan2(ay, az)).toFixed(1)}\u00b0 to ${verb} it`;
  }
  const leanX = toDeg(Math.atan2(Math.abs(ax), az)), leanY = toDeg(Math.atan2(Math.abs(ay), az));
  return `${head} (leaning ${leanX.toFixed(1)}\u00b0 in X and ${leanY.toFixed(1)}\u00b0 in Y); no single setup tilt makes it `
    + `vertical: use a setup with the hole axis up to ${verb} it`;
}

// ------------------------------------------------------------------ 2D polygon & Clipper2 helpers

export function segmentsForArc(radius: number, sweepRad: number, tol = 0.02): number {
  const step = radius > tol ? 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / radius))) : Math.PI / 4;
  return Math.max(4, Math.ceil(Math.abs(sweepRad) / Math.max(step, 1e-3)));
}

/** Max chord error (sagitta, mm) when an exact arc has to be emitted as `G1` chords ([R351]). */
export const CHORD_TOL = 0.005;
/** Max chord length (mm) when an exact arc has to be emitted as `G1` chords ([R351]). */
export const MAX_CHORD_MM = 1.0;

/** Number of `G1` chords for an exact arc: sagitta <= CHORD_TOL and chords <= MAX_CHORD_MM ([R351]). */
export function chordCountForArc(radius: number, sweepRad: number): number {
  const sw = Math.abs(sweepRad);
  if (!(radius > 0) || sw < 1e-12) return 1;
  const step = radius > CHORD_TOL ? 2 * Math.acos(Math.max(-1, Math.min(1, 1 - CHORD_TOL / radius))) : Math.PI;
  return Math.max(1, Math.ceil(sw / Math.max(step, 1e-4)), Math.ceil((radius * sw) / MAX_CHORD_MM));
}

export function circlePoly(cx: number, cy: number, r: number, tol = 0.02, ccw = true): Poly2 {
  const n = Math.max(16, segmentsForArc(r, 2 * Math.PI, tol));
  const out: Poly2 = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i / n) * (ccw ? 1 : -1);
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

export function rectPoly(x0: number, y0: number, x1: number, y1: number): Poly2 {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

export function stockOutlinePoly(setup: CamGenerateSetupPayload, tol = 0.02): Poly2 {
  const {min, max} = setup.workStockBounds;
  const shape = String(setup.stockShape || 'box').toLowerCase();
  if (shape == 'cylinder' || shape == 'tube') {
    const cx = 0.5 * (min[0] + max[0]);
    const cy = 0.5 * (min[1] + max[1]);
    const r = 0.5 * Math.max(max[0] - min[0], max[1] - min[1]);
    return circlePoly(cx, cy, r, tol, true);
  }
  return rectPoly(min[0], min[1], max[0], max[1]);
}

export function tubeBorePoly(setup: CamGenerateSetupPayload, tol = 0.02): Poly2 | null {
  if (String(setup.stockShape || '').toLowerCase() != 'tube' || !setup.stockInnerDiameterMm || setup.stockInnerDiameterMm <= 0) {
    return null;
  }
  const {min, max} = setup.workStockBounds;
  const cx = 0.5 * (min[0] + max[0]);
  const cy = 0.5 * (min[1] + max[1]);
  return circlePoly(cx, cy, setup.stockInnerDiameterMm / 2, tol, true);
}

/** Signed polygon area: > 0 for CCW outer ring, < 0 for CW hole. */
export function polyArea(poly: Poly2): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  }
  return 0.5 * a;
}

export function ensureCcw(poly: Poly2): Poly2 {
  return polyArea(poly) < 0 ? [...poly].reverse() : poly;
}

export function ensureCw(poly: Poly2): Poly2 {
  return polyArea(poly) > 0 ? [...poly].reverse() : poly;
}

export function pointInPoly(x: number, y: number, poly: Poly2): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Even-odd point-in-polygon test across a polygon set with holes. */
export function pointInPolys(x: number, y: number, polys: Poly2[]): boolean {
  let parity = false;
  for (const p of polys) {
    if (pointInPoly(x, y, p)) parity = !parity;
  }
  return parity;
}

export function distPointToSegment2D(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-18) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function distPointToPolys(px: number, py: number, polys: Poly2[]): number {
  let best = Infinity;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const d = distPointToSegment2D(px, py, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
      if (d < best) best = d;
    }
  }
  return best;
}

const UNION_CHUNK = 16;

/** Hierarchically unions an array of CrossSections (avoids Clipper2 flat-union O(N²) slowdown). */
export function unionCrossSections(wasm: ManifoldToplevel, sections: CrossSection[]): CrossSection {
  const {CrossSection: CS} = wasm;
  if (sections.length == 0) return CS.compose([]);
  let cur = sections;
  const owned = new Set<CrossSection>();
  while (cur.length > 1) {
    const next: CrossSection[] = [];
    for (let i = 0; i < cur.length; i += UNION_CHUNK) {
      const slice = cur.slice(i, i + UNION_CHUNK);
      const u = slice.length == 1 ? slice[0] : CS.union(slice);
      if (slice.length > 1) {
        owned.add(u);
        for (const s of slice) {
          if (owned.has(s)) {
            s.delete();
            owned.delete(s);
          }
        }
      }
      next.push(u);
    }
    cur = next;
  }
  return cur[0];
}

export function crossSectionFromPolys(
  wasm: ManifoldToplevel,
  polys: Poly2[],
  fillRule: 'EvenOdd' | 'NonZero' | 'Positive' | 'Negative' = 'EvenOdd',
): CrossSection {
  const valid = polys.filter(p => p.length >= 3 && Math.abs(polyArea(p)) > 1e-6);
  // NOTE: `new CrossSection([])` throws in manifold-3d (polygons2vec reads polygons[0]); compose([]) is a safe empty section.
  if (valid.length == 0) return wasm.CrossSection.compose([]);
  return new wasm.CrossSection(valid as SimplePolygon[], fillRule);
}

export function crossSectionToPolys(cs: CrossSection): Poly2[] {
  return (cs.toPolygons() as Poly2[]).filter(p => p.length >= 3 && Math.abs(polyArea(p)) > 1e-6);
}

// ------------------------------------------------------------------ Mesh slicing & overhang projection

/**
 * Slices all work-space part triangles at exact horizontal plane `z` and stitches intersection
 * segments into closed 2D polygon rings. Vertical cylindrical faces are analytically projected
 * and subdivided onto their exact circle (chord error <= 0.002 mm) so coarse STEP tessellation
 * never introduces ~0.03–0.05 mm chord sag on curved walls.
 */
export function sliceWorkMeshAtZ(model: StepModel, setup: CamGenerateSetupPayload, z: number): Poly2[] {
  interface VertCyl { cx: number, cy: number, r: number }
  // Map (meshIndex, triIndex) -> analytical vertical cylinder when applicable
  const cylByMesh: Array<Array<VertCyl | undefined> | undefined> = model.parts.map(() => undefined);
  for (const f of model.faces) {
    if (f.surfaceType != 'cylindrical' || !f.axis || !f.center || !(f.radius && f.radius > 0.1)) continue;
    const wAxis = toWorkDir(f.axis, setup);
    if (!isVerticalHoleAxis(wAxis)) continue;  // only exactly vertical cylinders slice as circles ([R181])
    const wCenter = toWorkPoint(f.center, setup);
    const cyl: VertCyl = {cx: wCenter[0], cy: wCenter[1], r: f.radius};
    let arr = cylByMesh[f.meshIndex];
    if (!arr) {
      arr = new Array(model.parts[f.meshIndex].indexBuffer.length / 3);
      cylByMesh[f.meshIndex] = arr;
    }
    for (let t = f.firstTriangle; t <= f.lastTriangle; t++) {
      arr[t] = cyl;
    }
  }

  const segs: Array<[Pt2, Pt2]> = [];
  // Perturb z slightly if exact coplanar vertices cause degeneracies
  const eps = 1e-7;
  for (let mIdx = 0; mIdx < model.parts.length; mIdx++) {
    const part = model.parts[mIdx];
    const cylArr = cylByMesh[mIdx];
    const pos = part.positions;
    const idx = part.indexBuffer;
    const triCount = idx.length / 3;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx[t * 3] * 3;
      const i1 = idx[t * 3 + 1] * 3;
      const i2 = idx[t * 3 + 2] * 3;
      const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup);
      const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup);
      const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup);
      const za = a[2] - z, zb = b[2] - z, zc = c[2] - z;
      if ((za > eps && zb > eps && zc > eps) || (za < -eps && zb < -eps && zc < -eps)) continue;

      const hits: Pt2[] = [];
      const edges: Array<[Pt3, number, Pt3, number]> = [[a, za, b, zb], [b, zb, c, zc], [c, zc, a, za]];
      for (const [p0, d0, p1, d1] of edges) {
        if ((d0 < 0 && d1 >= 0) || (d1 < 0 && d0 >= 0)) {
          const denom = d1 - d0;
          if (Math.abs(denom) > 1e-12) {
            const u = -d0 / denom;
            hits.push([p0[0] + u * (p1[0] - p0[0]), p0[1] + u * (p1[1] - p0[1])]);
          }
        }
      }
      if (hits.length == 2) {
        const dx = hits[1][0] - hits[0][0], dy = hits[1][1] - hits[0][1];
        if (dx * dx + dy * dy > 1e-10) {
          // Orient segment using triangle XY outward normal so solid is on the left
          const nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
          const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
          // Tangent for CCW outer ring (solid on left) has cross(tangent, outNormal) < 0 -> dx*ny - dy*nx < 0
          let s0: Pt2 = dx * ny - dy * nx > 0 ? hits[1] : hits[0];
          let s1: Pt2 = dx * ny - dy * nx > 0 ? hits[0] : hits[1];

          const cyl = cylArr?.[t];
          if (cyl) {
            const r0 = Math.hypot(s0[0] - cyl.cx, s0[1] - cyl.cy);
            const r1 = Math.hypot(s1[0] - cyl.cx, s1[1] - cyl.cy);
            if (r0 > 1e-4 && r1 > 1e-4 && Math.abs(r0 - cyl.r) < 0.2 && Math.abs(r1 - cyl.r) < 0.2) {
              const a0 = Math.atan2(s0[1] - cyl.cy, s0[0] - cyl.cx);
              const a1 = Math.atan2(s1[1] - cyl.cy, s1[0] - cyl.cx);
              let dAng = a1 - a0;
              while (dAng > Math.PI) dAng -= 2 * Math.PI;
              while (dAng < -Math.PI) dAng += 2 * Math.PI;
              s0 = [cyl.cx + cyl.r * Math.cos(a0), cyl.cy + cyl.r * Math.sin(a0)];
              s1 = [cyl.cx + cyl.r * Math.cos(a1), cyl.cy + cyl.r * Math.sin(a1)];
              const maxAng = cyl.r > 0.004 ? 2 * Math.acos(Math.max(-1, 1 - 0.002 / cyl.r)) : Math.PI / 4;
              const steps = Math.max(1, Math.min(16, Math.ceil(Math.abs(dAng) / Math.max(maxAng, 0.02))));
              let prev = s0;
              for (let k = 1; k <= steps; k++) {
                const next: Pt2 = k == steps
                  ? s1
                  : [cyl.cx + cyl.r * Math.cos(a0 + (dAng * k) / steps), cyl.cy + cyl.r * Math.sin(a0 + (dAng * k) / steps)];
                segs.push([prev, next]);
                prev = next;
              }
              continue;
            }
          }
          segs.push([s0, s1]);
        }
      }
    }
  }
  return stitchSegmentsToLoops(segs, 1e-3);
}

/** Stitches unordered directed 2D segments into closed loops using quantized endpoint hashing. */
export function stitchSegmentsToLoops(segs: Array<[Pt2, Pt2]>, snapTol = 1e-3): Poly2[] {
  if (segs.length == 0) return [];
  const scale = 1 / snapTol;
  const keyOf = (p: Pt2) => `${Math.round(p[0] * scale)},${Math.round(p[1] * scale)}`;

  // Build adjacency list on both endpoints (robust to occasional inverted normals)
  const adj = new Map<string, number[]>();
  const addAdj = (k: string, idx: number) => {
    let list = adj.get(k);
    if (!list) { list = []; adj.set(k, list); }
    list.push(idx);
  };
  for (let i = 0; i < segs.length; i++) {
    addAdj(keyOf(segs[i][0]), i);
    addAdj(keyOf(segs[i][1]), i);
  }

  const used = new Uint8Array(segs.length);
  const loops: Poly2[] = [];

  for (let start = 0; start < segs.length; start++) {
    if (used[start]) continue;
    used[start] = 1;
    const poly: Poly2 = [segs[start][0], segs[start][1]];
    let cur = segs[start][1];
    const startPt = segs[start][0];

    for (let guard = 0; guard < segs.length + 2; guard++) {
      if (poly.length >= 3 && Math.hypot(cur[0] - startPt[0], cur[1] - startPt[1]) <= snapTol * 2.5) {
        poly.pop(); // closed back to startPt
        break;
      }
      const k = keyOf(cur);
      const cands = adj.get(k);
      let nextIdx = -1;
      let nextPt: Pt2 | null = null;
      let bestDist = snapTol * 3;
      if (cands) {
        for (const ci of cands) {
          if (used[ci]) continue;
          const d0 = Math.hypot(segs[ci][0][0] - cur[0], segs[ci][0][1] - cur[1]);
          const d1 = Math.hypot(segs[ci][1][0] - cur[0], segs[ci][1][1] - cur[1]);
          if (d0 < bestDist) { bestDist = d0; nextIdx = ci; nextPt = segs[ci][1]; }
          if (d1 < bestDist) { bestDist = d1; nextIdx = ci; nextPt = segs[ci][0]; }
        }
      }
      if (nextIdx < 0) {
        // Fallback linear scan within slightly wider tolerance (handles rare bucket boundary splits)
        for (let ci = 0; ci < segs.length; ci++) {
          if (used[ci]) continue;
          const d0 = Math.hypot(segs[ci][0][0] - cur[0], segs[ci][0][1] - cur[1]);
          const d1 = Math.hypot(segs[ci][1][0] - cur[0], segs[ci][1][1] - cur[1]);
          if (d0 < bestDist) { bestDist = d0; nextIdx = ci; nextPt = segs[ci][1]; }
          if (d1 < bestDist) { bestDist = d1; nextIdx = ci; nextPt = segs[ci][0]; }
        }
      }
      if (nextIdx < 0 || !nextPt) break;
      used[nextIdx] = 1;
      poly.push(nextPt);
      cur = nextPt;
    }

    if (poly.length >= 3 && Math.abs(polyArea(poly)) > 1e-4) {
      loops.push(poly);
    }
  }
  return loops;
}

/** Exact 2D CrossSection of the solid part at horizontal plane `z` (uses EvenOdd fill rule). */
export function sliceCrossSectionAtZ(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  z: number,
): CrossSection {
  const loops = sliceWorkMeshAtZ(model, setup, z);
  return crossSectionFromPolys(wasm, loops, 'EvenOdd');
}

/**
 * Exact 2D XY shadow (`CrossSection`) of all solid part material strictly overlapping `(zLo, zHi)`.
 * Uses multi-Z horizontal slicing at all unique vertex Z midpoints inside `(zLo, zHi)` plus
 * upward-facing triangle projections.
 */
export function overhangShadowCrossSection(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  zLo: number,
  zHi: number,
): CrossSection {
  const zVals = new Set<number>();
  zVals.add(Math.round(zLo * 1000) / 1000);
  zVals.add(Math.round(zHi * 1000) / 1000);
  const triPolys: Poly2[] = [];

  // Identify horizontal planar faces fully inside [zLo, zHi] (refined via faceToCrossSection2D)
  // and vertical cylindrical walls (already captured analytically by sliceCrossSectionAtZ — their
  // staggered triangle XY projections are pure chord-sag slivers that would jut inward by ~0.03 mm).
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const edgeById = new Map(workEdges.map(e => [e.id, e]));
  const skipFaceTris: Array<Uint8Array | undefined> = model.parts.map(() => undefined);
  const markFaceTris = (wf: WorkFaceInfo) => {
    let mask = skipFaceTris[wf.raw.meshIndex];
    if (!mask) {
      mask = new Uint8Array(wf.part.indexBuffer.length / 3);
      skipFaceTris[wf.raw.meshIndex] = mask;
    }
    for (let t = wf.raw.firstTriangle; t <= wf.raw.lastTriangle; t++) {
      mask[t] = 1;
    }
  };
  const horizFacesInSlab: WorkFaceInfo[] = [];
  for (const wf of workFaces) {
    if (wf.surfaceType == 'cylindrical' && wf.axis && Math.abs(wf.axis[2]) >= 0.995) {
      markFaceTris(wf);
      continue;
    }
    if (!wf.planar || !wf.normal || Math.abs(wf.normal[2]) < 0.995) continue;
    if (wf.bounds.max[2] <= zLo + 1e-4 || wf.bounds.min[2] >= zHi - 1e-4) continue;
    if (wf.bounds.min[2] >= zLo - 1e-3 && wf.bounds.max[2] <= zHi + 1e-3) {
      horizFacesInSlab.push(wf);
      markFaceTris(wf);
    }
  }

  for (let mIdx = 0; mIdx < model.parts.length; mIdx++) {
    const part = model.parts[mIdx];
    const skipMask = skipFaceTris[mIdx];
    const pos = part.positions;
    const idx = part.indexBuffer;
    const triCount = idx.length / 3;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup);
      const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup);
      const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup);
      const tMinZ = Math.min(a[2], b[2], c[2]);
      const tMaxZ = Math.max(a[2], b[2], c[2]);
      if (tMaxZ <= zLo + 1e-4 || tMinZ >= zHi - 1e-4) continue;
      for (const zz of [a[2], b[2], c[2]]) {
        if (zz > zLo + 0.02 && zz < zHi - 0.02) {
          zVals.add(Math.round(zz * 20) / 20);
        }
      }
      // Project non-horizontal (sloped) triangles fully inside the Z slab; horizontal planar faces
      // are added below via analytically refined faceToCrossSection2D.
      if (!skipMask?.[t] && tMinZ >= zLo - 1e-3 && tMaxZ <= zHi + 1e-3) {
        const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (Math.abs(area2) > 1e-5) {
          triPolys.push(area2 > 0 ? [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]] : [[a[0], a[1]], [c[0], c[1]], [b[0], b[1]]]);
        }
      }
    }
  }

  const sortedZ = [...zVals].sort((x, y) => x - y);
  const sampleZs: number[] = [];
  for (let i = 0; i < sortedZ.length - 1; i++) {
    if (sortedZ[i + 1] - sortedZ[i] > 0.05) {
      sampleZs.push(0.5 * (sortedZ[i] + sortedZ[i + 1]));
    }
  }
  if (sampleZs.length == 0 && zHi > zLo + 1e-3) {
    sampleZs.push(0.5 * (zLo + zHi));
  }

  const sections: CrossSection[] = [];
  for (const sz of sampleZs) {
    const cs = sliceCrossSectionAtZ(wasm, model, setup, sz);
    if (!cs.isEmpty()) sections.push(cs);
    else cs.delete();
  }
  for (const wf of horizFacesInSlab) {
    const cs = faceToCrossSection2D(wasm, wf, setup, edgeById);
    if (!cs.isEmpty()) sections.push(cs);
    else cs.delete();
  }
  if (triPolys.length > 0) {
    // Union triangles in chunks so sloped overhanging faces are never missed
    const chunkSize = 128;
    for (let i = 0; i < triPolys.length; i += chunkSize) {
      const cs = new wasm.CrossSection(triPolys.slice(i, i + chunkSize) as SimplePolygon[], 'Positive');
      if (!cs.isEmpty()) sections.push(cs);
      else cs.delete();
    }
  }
  if (sections.length == 0) return wasm.CrossSection.compose([]);
  const merged = unionCrossSections(wasm, sections);
  for (const s of sections) {
    if (s !== merged) s.delete();
  }
  return merged;
}

/**
 * Extracts closed 2D loops for a planar horizontal face directly from its triangles' union in Clipper2,
 * giving exact outer boundary (CCW) and inner holes (CW). When `edgeById` is provided, boundary
 * chords belonging to circular edges of the face are analytically projected and subdivided onto
 * their exact circles (chord error <= 0.002 mm).
 */
export function faceToCrossSection2D(
  wasm: ManifoldToplevel,
  face: WorkFaceInfo,
  setup: CamGenerateSetupPayload,
  edgeById?: ReadonlyMap<number, WorkEdgeInfo>,
): CrossSection {
  const pos = face.part.positions;
  const idx = face.part.indexBuffer;
  const tris: Poly2[] = [];
  for (let t = face.raw.firstTriangle; t <= face.raw.lastTriangle; t++) {
    const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
    const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup);
    const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup);
    const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup);
    const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area2) > 1e-6) {
      tris.push(area2 > 0 ? [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]] : [[a[0], a[1]], [c[0], c[1]], [b[0], b[1]]]);
    }
  }
  if (tris.length == 0) return wasm.CrossSection.compose([]);
  const chunks: CrossSection[] = [];
  for (let i = 0; i < tris.length; i += 128) {
    const cs = new wasm.CrossSection(tris.slice(i, i + 128) as SimplePolygon[], 'Positive');
    if (!cs.isEmpty()) chunks.push(cs);
    else cs.delete();
  }
  if (chunks.length == 0) return wasm.CrossSection.compose([]);
  const res = unionCrossSections(wasm, chunks);
  for (const c of chunks) {
    if (c !== res) c.delete();
  }
  if (!edgeById) return res;

  // Collect analytical circular boundary edges of this face for chord refinement
  const circEdges: Array<{ cx: number, cy: number, r: number, pts: Pt2[] }> = [];
  for (const eid of face.edgeIds) {
    const e = edgeById.get(eid);
    if (!e || e.kind != 'circular' || !e.center || !(e.radius && e.radius > 0.1)) continue;
    circEdges.push({
      cx: e.center[0],
      cy: e.center[1],
      r: e.radius,
      pts: e.points.map(p => [p[0], p[1]]),
    });
  }
  if (circEdges.length == 0) return res;

  const rawPolys = crossSectionToPolys(res);
  let refinedAny = false;
  const refinedPolys: Poly2[] = rawPolys.map(poly => {
    const out: Poly2 = [];
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const p0 = poly[i];
      const p1 = poly[(i + 1) % n];
      const segLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      out.push(p0);
      if (segLen < 0.05) continue;
      const mx = 0.5 * (p0[0] + p1[0]), my = 0.5 * (p0[1] + p1[1]);
      for (const ce of circEdges) {
        const r0 = Math.hypot(p0[0] - ce.cx, p0[1] - ce.cy);
        const r1 = Math.hypot(p1[0] - ce.cx, p1[1] - ce.cy);
        if (Math.abs(r0 - ce.r) > 0.04 || Math.abs(r1 - ce.r) > 0.04) continue;
        // Confirm the segment midpoint lies near this specific circular edge's polyline
        let nearEdge = false;
        for (let k = 0; k + 1 < ce.pts.length; k++) {
          if (distPointToSegment2D(mx, my, ce.pts[k][0], ce.pts[k][1], ce.pts[k + 1][0], ce.pts[k + 1][1]) < 0.08) {
            nearEdge = true;
            break;
          }
        }
        if (!nearEdge) continue;
        const a0 = Math.atan2(p0[1] - ce.cy, p0[0] - ce.cx);
        const a1 = Math.atan2(p1[1] - ce.cy, p1[0] - ce.cx);
        let dAng = a1 - a0;
        while (dAng > Math.PI) dAng -= 2 * Math.PI;
        while (dAng < -Math.PI) dAng += 2 * Math.PI;
        const maxAng = ce.r > 0.004 ? 2 * Math.acos(Math.max(-1, 1 - 0.002 / ce.r)) : Math.PI / 4;
        const steps = Math.max(1, Math.min(16, Math.ceil(Math.abs(dAng) / Math.max(maxAng, 0.02))));
        if (steps > 1) {
          refinedAny = true;
          for (let k = 1; k < steps; k++) {
            const ang = a0 + (dAng * k) / steps;
            out.push([ce.cx + ce.r * Math.cos(ang), ce.cy + ce.r * Math.sin(ang)]);
          }
        }
        break;
      }
    }
    return out;
  });

  if (!refinedAny) return res;
  res.delete();
  return crossSectionFromPolys(wasm, refinedPolys, 'EvenOdd');
}

/**
 * Checks whether a vertical cylinder `(cx, cy, r)` spanning `[zLo, zHi]` is completely clear of
 * the 3D part mesh (neither touching any triangle nor lying inside the solid).
 */
export function isCylinderClearOfMesh(
  model: StepModel,
  setup: CamGenerateSetupPayload,
  cx: number,
  cy: number,
  r: number,
  zLo: number,
  zHi: number,
): boolean {
  if (zHi <= zLo + 1e-4 || r <= 0) return true;
  const r2 = r * r;
  // 1. Check triangle-cylinder intersection within [zLo, zHi]
  for (const part of model.parts) {
    const pos = part.positions;
    const idx = part.indexBuffer;
    const triCount = idx.length / 3;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup);
      const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup);
      const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup);
      if (Math.max(a[2], b[2], c[2]) <= zLo + 1e-4 || Math.min(a[2], b[2], c[2]) >= zHi - 1e-4) continue;
      if (Math.max(a[0], b[0], c[0]) < cx - r || Math.min(a[0], b[0], c[0]) > cx + r) continue;
      if (Math.max(a[1], b[1], c[1]) < cy - r || Math.min(a[1], b[1], c[1]) > cy + r) continue;

      // Clip triangle to slab [zLo, zHi] in 2D XY and check distance to (cx, cy)
      const clipped = clipTriangleToZSlab2D(a, b, c, zLo, zHi);
      if (clipped.length < 2) continue;
      if (clipped.length >= 3 && pointInPoly(cx, cy, clipped)) return false;
      for (let i = 0, j = clipped.length - 1; i < clipped.length; j = i++) {
        const d = distPointToSegment2D(cx, cy, clipped[j][0], clipped[j][1], clipped[i][0], clipped[i][1]);
        if (d * d < r2 - 1e-6) return false;
      }
    }
  }
  // 2. Check if cylinder axis midpoint is strictly inside the solid part
  const midZ = 0.5 * (zLo + zHi);
  const midLoops = sliceWorkMeshAtZ(model, setup, midZ);
  if (midLoops.length > 0 && pointInPolys(cx, cy, midLoops)) {
    return false;
  }
  return true;
}

function clipTriangleToZSlab2D(a: Pt3, b: Pt3, c: Pt3, zLo: number, zHi: number): Poly2 {
  const clipHalf = (pts: Pt3[], keep: (z: number) => boolean, planeZ: number): Pt3[] => {
    if (pts.length == 0) return [];
    const out: Pt3[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % pts.length];
      const in0 = keep(p0[2]), in1 = keep(p1[2]);
      if (in0) out.push(p0);
      if (in0 !== in1) {
        const dz = p1[2] - p0[2];
        const t = Math.abs(dz) > 1e-12 ? (planeZ - p0[2]) / dz : 0;
        out.push([p0[0] + t * (p1[0] - p0[0]), p0[1] + t * (p1[1] - p0[1]), planeZ]);
      }
    }
    return out;
  };
  let poly: Pt3[] = [a, b, c];
  poly = clipHalf(poly, z => z >= zLo, zLo);
  poly = clipHalf(poly, z => z <= zHi, zHi);
  return poly.map(p => [p[0], p[1]]);
}

// ------------------------------------------------------------------ Arc fitting

/**
 * Fits circular G2/G3 arcs to runs of >= 4 points on a 2D polyline where every point lies within
 * `tol` mm of a consistent circle, keeping straight segments as lines.
 */
export function fitArcs2D(pts: Pt2[], closed = false, tol = 0.015): Path2DSegment[] {
  const verts = closed && pts.length > 1
    ? [...pts, pts[0]]
    : [...pts];
  const n = verts.length;
  if (n < 2) return [];
  const segs: Path2DSegment[] = [];
  let i = 0;

  while (i < n - 1) {
    // Try fitting a circle starting at i across at least 3 consecutive segments (4 points)
    let fitted: Path2DSegment | null = null;
    let bestEnd = i + 1;
    if (i + 3 < n) {
      const p0 = verts[i], p1 = verts[i + 1], p2 = verts[i + 2];
      const circ = circleFrom3Pts(p0, p1, p2);
      if (circ && circ.r >= 0.2 && circ.r <= 5000) {
        const {cx, cy, r} = circ;
        const cross0 = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
        const ccw = cross0 > 0;
        let end = i + 2;
        let totalSweep = 0;
        let prevAng = Math.atan2(p0[1] - cy, p0[0] - cx);
        let okArc = true;
        // Validate initial two chords
        for (let k = i + 1; k <= i + 2; k++) {
          const ang = Math.atan2(verts[k][1] - cy, verts[k][0] - cx);
          const da = signedAngleStep(prevAng, ang, ccw);
          if (da <= 1e-6 || da > Math.PI * 0.5) { okArc = false; break; }
          totalSweep += da;
          prevAng = ang;
        }
        if (okArc) {
          for (let k = i + 3; k < n; k++) {
            const pk = verts[k];
            const rk = Math.hypot(pk[0] - cx, pk[1] - cy);
            if (Math.abs(rk - r) > tol) break;
            const ang = Math.atan2(pk[1] - cy, pk[0] - cx);
            const da = signedAngleStep(prevAng, ang, ccw);
            if (da <= 1e-6 || da > Math.PI * 0.5 || totalSweep + da > Math.PI * 1.95) break;
            // Check chord midpoint deviation
            const pm = verts[k - 1];
            const mx = 0.5 * (pm[0] + pk[0]), my = 0.5 * (pm[1] + pk[1]);
            const sag = r - Math.hypot(mx - cx, my - cy);
            if (sag < -tol) break;
            totalSweep += da;
            prevAng = ang;
            end = k;
          }
          if (end >= i + 3 && totalSweep >= 0.08) {
            // Re-fit circle using start, mid, end for tighter center accuracy
            const pm = verts[Math.floor((i + end) / 2)];
            const pe = verts[end];
            const refined = circleFrom3Pts(p0, pm, pe);
            if (refined && refined.r >= 0.2 && refined.r <= 5000) {
              let maxErr = 0;
              for (let k = i; k <= end; k++) {
                maxErr = Math.max(maxErr, Math.abs(Math.hypot(verts[k][0] - refined.cx, verts[k][1] - refined.cy) - refined.r));
              }
              if (maxErr <= tol) {
                // Split > 175 deg arcs into two halves for FluidNC robustness
                const aStart = Math.atan2(p0[1] - refined.cy, p0[0] - refined.cx);
                const aEnd = Math.atan2(pe[1] - refined.cy, pe[0] - refined.cx);
                const sweep = signedAngleStep(aStart, aEnd, ccw);
                if (sweep <= Math.PI * 0.97) {
                  fitted = {
                    kind: 'arc',
                    x0: p0[0], y0: p0[1], x1: pe[0], y1: pe[1],
                    cx: refined.cx, cy: refined.cy, r: refined.r, ccw,
                  };
                  bestEnd = end;
                } else {
                  const midIdx = Math.floor((i + end) / 2);
                  const midPt = verts[midIdx];
                  segs.push({
                    kind: 'arc',
                    x0: p0[0], y0: p0[1], x1: midPt[0], y1: midPt[1],
                    cx: refined.cx, cy: refined.cy, r: refined.r, ccw,
                  });
                  fitted = {
                    kind: 'arc',
                    x0: midPt[0], y0: midPt[1], x1: pe[0], y1: pe[1],
                    cx: refined.cx, cy: refined.cy, r: refined.r, ccw,
                  };
                  bestEnd = end;
                }
              }
            }
          }
        }
      }
    }

    if (fitted) {
      segs.push(fitted);
      i = bestEnd;
    } else {
      const a = verts[i], b = verts[i + 1];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-5) {
        segs.push({kind: 'line', x0: a[0], y0: a[1], x1: b[0], y1: b[1]});
      }
      i++;
    }
  }
  return segs;
}

function circleFrom3Pts(a: Pt2, b: Pt2, c: Pt2): {cx: number, cy: number, r: number} | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a[0] * a[0] + a[1] * a[1];
  const b2 = b[0] * b[0] + b[1] * b[1];
  const c2 = c[0] * c[0] + c[1] * c[1];
  const cx = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const cy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  return {cx, cy, r: Math.hypot(a[0] - cx, a[1] - cy)};
}

function signedAngleStep(a0: number, a1: number, ccw: boolean): number {
  let d = ccw ? (a1 - a0) : (a0 - a1);
  while (d < 0) d += 2 * Math.PI;
  while (d >= 2 * Math.PI) d -= 2 * Math.PI;
  return d;
}

// ------------------------------------------------------------------ G-code program assembly

export function fmt(n: number): string {
  const v = Math.abs(n) < 5e-4 ? 0 : n;
  return v.toFixed(3);
}

export function toolComment(t: CamGenerateToolPayload): string {
  let s = `(TOOL T${t.number} TYPE=${String(t.type || 'FLAT').toUpperCase()} D=${t.diameterMm.toFixed(3)}`;
  if (t.cornerRadiusMm != undefined && t.cornerRadiusMm > 0) s += ` CR=${t.cornerRadiusMm.toFixed(3)}`;
  if (t.fluteLengthMm != undefined) s += ` FL=${t.fluteLengthMm.toFixed(3)}`;
  if (t.shankDiameterMm != undefined) s += ` SD=${t.shankDiameterMm.toFixed(3)}`;
  if (t.tipAngleDeg != undefined) s += ` ANGLE=${t.tipAngleDeg.toFixed(2)}`;
  if (t.taperAngleDeg != undefined) s += ` TAPER=${t.taperAngleDeg.toFixed(2)}`;
  if (t.stickoutMm != undefined && t.stickoutMm > 0) s += ` SO=${t.stickoutMm.toFixed(3)}`;
  return s + ')';
}

export function stockComment(setup: CamGenerateSetupPayload): string {
  const {min, max} = setup.workStockBounds;
  const shape = String(setup.stockShape || 'box').toLowerCase();
  let s = `(STOCK L=${(max[0] - min[0]).toFixed(3)} W=${(max[1] - min[1]).toFixed(3)} H=${(max[2] - min[2]).toFixed(3)}`;
  if (shape == 'tube' && setup.stockInnerDiameterMm) {
    s += ` SHAPE=TUBE ID=${setup.stockInnerDiameterMm.toFixed(3)}`;
  } else if (shape == 'cylinder') {
    s += ' SHAPE=CYLINDER';
  }
  // the stock's lowest corner in work coordinates, so the Program tab places it exactly ([R282], [R54])
  return s + ` X=${fmt(min[0])} Y=${fmt(min[1])} Z=${fmt(min[2])})`;
}

/**
 * The setup's vise or chuck ([R191]) as `(FIXTURE …)` comments in work coordinates ([R282],
 * docs/gcode-comments.md): a `VISE` or `CHUCK` line, then one `JAW` line per jaw; none without one.
 */
export function fixtureComment(setup: CamGenerateSetupPayload): string[] {
  const f = setup.fixture;
  if (!f || f.jaws.length == 0) return [];
  let head: string;
  if (f.kind == 'chuck' && f.chuck) {
    const c = f.chuck;
    // body height, chuck face and jaw steps only when not the defaults ([R282])
    const extra = (c.bodyHeightMm != undefined ? ` BH=${fmt(c.bodyHeightMm)}` : '')
      + (c.faceZ != undefined ? ` JZ=${fmt(c.faceZ)}` : '')
      + (c.jawSteps != undefined && c.jawSteps != 2 ? ` STEPS=${c.jawSteps}` : '');
    head = `(FIXTURE CHUCK X=${fmt(c.center[0])} Y=${fmt(c.center[1])} D=${fmt(c.diameterMm)} Z=${fmt(f.bottomZ)} H=${fmt(f.jawHeightMm)}${extra})`;
  } else {
    const v = f.vise;
    const body = f.preset ? ` PRESET=${f.preset.toUpperCase()}`
      : v ? ` STYLE=${v.style.toUpperCase()} JH=${fmt(v.plateHeightMm)} BH=${fmt(v.bodyHeightMm)} HD=${fmt(v.housingDepthMm)}`
        + ` BW=${fmt(v.bodyWidthMm)} FW=${fmt(v.baseWidthMm)} FH=${fmt(v.baseHeightMm)}`
        : '';
    head = `(FIXTURE VISE Z=${fmt(f.bottomZ)} H=${fmt(f.jawHeightMm)}${body})`;
  }
  return [head, ...f.jaws.map(j => {
    // direction from the gripping face into the jaw, degrees counterclockwise from +X in [0, 360)
    let a = Math.round(Math.atan2(j.normal[1], j.normal[0]) * 180 / Math.PI * 1000) / 1000;
    if (a < 0) a += 360;
    if (a >= 360) a -= 360;
    return `(FIXTURE JAW X=${fmt(j.point[0])} Y=${fmt(j.point[1])} A=${fmt(a)} W=${fmt(j.widthMm)} T=${fmt(j.thicknessMm)})`;
  })];
}

export function countMotionMoves(lines: string[]): number {
  let n = 0;
  for (const ln of lines) {
    if (/^G0?[0123]\b/.test(ln.trim())) n++;
  }
  return n;
}

export function formatCycleTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

/** Rough cycle time estimate from G0/G1/G2/G3 lines in mm and mm/min. */
export function estimateLinesCycleTime(lines: string[], rapidMmPerMin = 5000): string {
  let x = 0, y = 0, z = 0, feed = 500, sec = 0;
  const wordRe = /([XYZIJF])(-?\d+(?:\.\d+)?)/g;
  for (const raw of lines) {
    const s = raw.trim();
    const gm = /^G0?([0123])\b/.exec(s);
    if (!gm) continue;
    const code = Number(gm[1]);
    const w: Record<string, number> = {};
    let m: RegExpExecArray | null;
    wordRe.lastIndex = 0;
    while ((m = wordRe.exec(s)) !== null) w[m[1]] = Number(m[2]);
    if (w.F != undefined && w.F > 0) feed = w.F;
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    let dist = Math.hypot(nx - x, ny - y, nz - z);
    if ((code == 2 || code == 3) && (w.I != undefined || w.J != undefined)) {
      const cx = x + (w.I ?? 0), cy = y + (w.J ?? 0);
      const r = Math.hypot(x - cx, y - cy);
      if (r > 1e-6) {
        const a0 = Math.atan2(y - cy, x - cx);
        const a1 = Math.atan2(ny - cy, nx - cx);
        let sw = signedAngleStep(a0, a1, code == 3);
        if (sw < 1e-6 && Math.hypot(nx - x, ny - y) < 1e-4) sw = 2 * Math.PI;
        dist = Math.hypot(r * sw, nz - z);
      }
    }
    const rate = code == 0 ? rapidMmPerMin : feed;
    if (rate > 0) sec += (dist / rate) * 60;
    x = nx; y = ny; z = nz;
  }
  return formatCycleTime(sec);
}

/** A rapid descent below the stock top stays rapid when it stops this far (mm) above a starting
 *  solid's material within {@link RAPID_MARGIN} beyond the tool radius ([R211]). */
const RAPID_CLEARANCE = 2.0;
const RAPID_MARGIN = 3.0;

/**
 * The lowest Z a straight-down rapid at (x, y) may stop at with a starting solid ([R211], [R230]):
 * {@link RAPID_CLEARANCE} above the solid's highest point within the tool radius + {@link RAPID_MARGIN}
 * (-Infinity where it has no material there). The post keeps such a rapid; native ops use it to
 * decide how far down they may rapid before feeding.
 */
export function startSolidRapidFloor(startSolid: StartSolidMesh, x: number, y: number, toolRadius: number): number {
  return solidTopNear(startSolid, [{pts: [[x, y]], closed: false}], toolRadius + RAPID_MARGIN) + RAPID_CLEARANCE;
}

/**
 * Assembles one or more native operation bodies into a complete FluidNC program in TouchNC's
 * program layout ([R116], [R154]).
 */
export function assembleNativeProgram(
  setup: CamGenerateSetupPayload,
  tools: CamGenerateToolPayload[],
  ops: NativeOpSuccess[],
  startSolid?: StartSolidMesh,
): string {
  const toolByNum = new Map(tools.map(t => [t.number, t]));
  const stockTop = setup.workStockBounds.max[2];
  const toolChangeZ = stockTop + 25.0;

  const out: string[] = [
    stockComment(setup),
    // every setup's program runs in G54, the only work offset TouchNC uses ([R116], [D18])
    `G0 ${WORK_OFFSET} G17 G21 G40 G90 G94`,
  ];
  out.splice(1, 0, ...fixtureComment(setup));  // right after (STOCK …) ([R282])

  let currentTool: number | null = null;
  let currentRpm: number | null = null;
  let spindleOn = false;
  let posX = 0, posY = 0, posZ = toolChangeZ;
  let lastFeed: number | null = null;
  const wordRe = /([XYZF])(-?\d+(?:\.\d+)?)/g;

  for (const op of ops) {
    const tool = toolByNum.get(op.toolNumber);
    const needToolChange = currentTool !== op.toolNumber;
    if (needToolChange) {
      const isFirstTool = currentTool === null;
      currentTool = op.toolNumber;
      const cleanLabel = tool ? String(tool.name || '').replace(/[()]/g, '').trim() : `T${op.toolNumber}`;
      if (cleanLabel) out.push(`(${cleanLabel})`);
      if (tool) out.push(toolComment(tool));
      // Never emit a work-Z rapid before the first T<n> M6: a stale G43.1 or different physical
      // tool may still be in the spindle ([R116]). Retract before M6 only on subsequent changes.
      if (!isFirstTool) out.push(`G90 G0 Z${fmt(toolChangeZ)}`);
      out.push('M9');
      out.push('M5');
      out.push(`T${op.toolNumber} M6`);
      out.push(`G90 ${WORK_OFFSET}`);
      if (isFirstTool) out.push(`G90 G0 Z${fmt(toolChangeZ)}`);
      spindleOn = false;
      currentRpm = null;
      posZ = toolChangeZ;
      lastFeed = null;
    }

    const rpm = Math.max(100, Math.round(op.spindleRpm || 12000));
    if (!spindleOn || currentRpm !== rpm) {
      const wasOff = !spindleOn;
      out.push(`M3 S${rpm}`);
      if (wasOff) out.push('G4 P3');
      spindleOn = true;
      currentRpm = rpm;
    }

    const cleanOpName = String(op.name || `Op ${op.opId}`).replace(/[()]/g, '').trim();
    const hasLeadingOp = op.gcodeLines.some(l => /^\(OP\b/i.test(l.trim()));
    if (!hasLeadingOp) {
      out.push(`(OP ${cleanOpName})`);
    }

    for (const raw of op.gcodeLines) {
      let s = raw.trim();
      if (!s) continue;
      if (s.startsWith('(')) {
        out.push(s);
        continue;
      }
      const w: Record<string, number> = {};
      let m: RegExpExecArray | null;
      wordRe.lastIndex = 0;
      while ((m = wordRe.exec(s)) !== null) w[m[1]] = Number(m[2]);

      if (/^G0?[123]\b/.test(s) && w.F != undefined) {
        lastFeed = w.F;
      }
      // Safety fixups: sub-surface G0 -> G1, split diagonal retracts
      if (/^G0?0\b/.test(s)) {
        const nx = w.X ?? posX, ny = w.Y ?? posY, nz = w.Z ?? posZ;
        const sameXY = Math.abs(nx - posX) < 1e-6 && Math.abs(ny - posY) < 1e-6;
        // with a starting solid, a straight-down rapid that stops RAPID_CLEARANCE above all its material
        // within RAPID_MARGIN beyond the tool stays rapid ([R211])
        const clearDescent = (): boolean => {
          if (!startSolid || !sameXY || nz >= posZ) return false;
          const r = (tool?.diameterMm ?? 0) / 2;
          return nz >= startSolidRapidFloor(startSolid, nx, ny, r) - 1e-6;
        };
        if (sameXY && nz >= posZ - 1e-6) {
          // pure upward retract stays rapid
        } else if (nz < stockTop - 1e-6 && lastFeed && !clearDescent()) {
          s = 'G1' + s.replace(/^G0?0/, '') + (w.F == undefined ? ` F${fmt(lastFeed)}` : '');
        } else if (posZ < stockTop - 1e-6 && !sameXY && nz >= stockTop - 1e-6) {
          out.push(`G0 Z${fmt(nz)}`);
          s = `G0 X${fmt(nx)} Y${fmt(ny)}`;
        }
        posX = nx; posY = ny; posZ = nz;
      } else {
        if (w.X != undefined) posX = w.X;
        if (w.Y != undefined) posY = w.Y;
        if (w.Z != undefined) posZ = w.Z;
      }
      out.push(s);
    }
  }

  out.push(`G90 G0 Z${fmt(toolChangeZ)}`, 'M9', 'M5', 'M30');
  return out.join('\n') + '\n';
}
