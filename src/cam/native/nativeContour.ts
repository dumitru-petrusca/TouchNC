import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateOpPayload, CamGenerateSetupPayload} from '../camGenerator';
import {
  chordCountForArc, countMotionMoves, crossSectionFromPolys, crossSectionToPolys, distPointToPolys, distPointToSegment2D, ensureCcw,
  estimateLinesCycleTime, faceToCrossSection2D, fitArcs2D, fmt, getWorkEdges, getWorkFaces, isHorizontalPlane,
  isVerticalHoleAxis, isVerticalWall, loadManifold, NativeOpInput, NativeOpResult, Path2DSegment, pointInPolys, Poly2, polyArea, Pt2,
  resolveOpEdges, segmentsForArc, sliceWorkMeshAtZ, stockOutlinePoly, toWorkPoint, tubeBorePoly, unionCrossSections,
  WorkEdgeInfo, WorkFaceInfo, Pt3,
} from './nativeCamCommon';
import {buildInsideClearableCS, fitSafeArcs2D} from './nativeAdaptive';
import {stadiumPoly, unionSweepPolys} from './nativeSweep';
import {solidTopNear} from './nativeStartSolid';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

/**
 * Native TypeScript + manifold-3d (Clipper2 `CrossSection`) `contour` (profile) operation ([R115], [R116],
 * [R132], [R159], [E52], [E53]).
 *
 * The 2D geometry is planned once for all Z levels:
 *  - target regions T, filled perimeter envelopes (holes inside a target are not profiled): the union of the targeted
 *    faces' outlines, each closed edge loop or vertical-wall loop, the open-sky region of coplanar pocket floors with
 *    rising outer walls (downward bores opened, overhang shadows clipped), or the whole part silhouette when nothing
 *    is targeted (inside without targets: each through-hole); open edge chains and single walls give open passes on
 *    their air side;
 *  - obstacle S: the exact XY shadow of all part solid above the final depth, so no level can gouge the part;
 *  - allowed tool-centre region A: outside `offset(T ∪ S, R + leave)` (outside) or `erode(T − S, R + leave)`
 *    (inside, round joins roll the tool around sharp corners); the boundary loops of A reached from the target
 *    boundary on the cut side are profiled, with exact `G2`/`G3` arcs.
 * Climb keeps the part on the cutter's right (outside CW, inside CCW), conventional the reverse. Entries plunge only
 * in known air (outside the stock or inside a tube bore, directly or through a short collision-free lead-in),
 * otherwise they ramp along the profile. With `keepToolDown`, links up to 2 tool diameters stay at depth when they
 * run through air or over toolpaths already cut at that depth ([R132]); otherwise the tool retracts to safe Z.
 */

const KEEP_TOOL_DOWN_FACTOR = 2.0;
const RAMP_ANGLE_DEG = 5.0;
const ARC_TOL = 0.015;
const CHAIN_TOL = 0.05;
const AIR_TOL = 0.02;
const ON_BOUNDARY_TOL = 0.02;
const FLOOR_EPS = 0.05;
const MIN_REGION_AREA = 0.5;
const CIRCLE_FIT_TOL = 0.01;
const CIRCLE_SNAP_TOL = 0.02;
/** Upper bound of the tessellation-aware arc-fit tolerance ([R351]). */
const MAX_FIT_TOL = 0.05;
/** Largest turn (rad) at a vertex of a tessellated curved edge that is offset as a smooth curve point. */
const SMOOTH_JOINT_MAX = 0.35;
const CUT_PATH_TOL = 0.05;
const LINK_SAMPLE_MM = 0.25;
/** Loops shorter than this are not profiled (the tool fills the feature; use bore or drill instead). */
const MIN_LOOP_LENGTH = 0.5;
/** Helical ramps on small loops steepen so they need at most this many laps per level. */
const MAX_RAMP_LAPS = 50;

type Mode = 'edges' | 'pocketFloor' | 'faces' | 'model';
type Side = 'outside' | 'inside';

// ------------------------------------------------------------------ Small 2D helpers

function dist2(a: Pt2, b: Pt2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function round3(n: number): number {
  const v = Math.round(n * 1000) / 1000;
  return Math.abs(v) < 5e-4 ? 0 : v;
}

function normAngle(a: number): number {
  let d = a % (2 * Math.PI);
  if (d < 0) d += 2 * Math.PI;
  return d;
}

interface BBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

function ringBBox(ring: Pt2[]): BBox {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {minX, minY, maxX, maxY};
}

function bboxDist(b: BBox, x: number, y: number): number {
  const dx = Math.max(b.minX - x, 0, x - b.maxX);
  const dy = Math.max(b.minY - y, 0, y - b.maxY);
  return Math.hypot(dx, dy);
}

function distToPolyline(x: number, y: number, pts: Pt2[], closed: boolean): number {
  const n = pts.length;
  if (n == 0) return Infinity;
  if (n == 1) return Math.hypot(x - pts[0][0], y - pts[0][1]);
  let best = Infinity;
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const d = distPointToSegment2D(x, y, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
  }
  return best;
}

function polylineLength(pts: Pt2[], closed: boolean): number {
  let len = 0;
  const n = pts.length;
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) len += dist2(pts[i], pts[(i + 1) % n]);
  return len;
}

function dedupePolyline(pts: Pt2[], tol = 1e-4): Pt2[] {
  const out: Pt2[] = [];
  for (const p of pts) {
    if (out.length == 0 || dist2(out[out.length - 1], p) > tol) out.push([p[0], p[1]]);
  }
  return out;
}

/** A set of rings (even-odd) with bounding boxes for fast distance / containment queries. */
class RingSet {
  readonly bbs: BBox[];

  constructor(readonly rings: Poly2[]) {
    this.bbs = rings.map(ringBBox);
  }

  contains(x: number, y: number): boolean {
    let parity = false;
    for (let i = 0; i < this.rings.length; i++) {
      const b = this.bbs[i];
      if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) continue;
      if (pointInPolys(x, y, [this.rings[i]])) parity = !parity;
    }
    return parity;
  }

  nearest(x: number, y: number): { i: number, d: number } {
    let best = Infinity, bi = -1;
    for (let i = 0; i < this.rings.length; i++) {
      if (bboxDist(this.bbs[i], x, y) >= best) continue;
      const d = distToPolyline(x, y, this.rings[i], true);
      if (d < best) {
        best = d;
        bi = i;
      }
    }
    return {i: bi, d: best};
  }

  dist(x: number, y: number): number {
    return this.nearest(x, y).d;
  }
}

/** Algebraic (Kasa) least-squares circle fit with the max radial deviation of the points. */
function fitCircle(pts: Pt2[]): { cx: number, cy: number, r: number, maxErr: number } | null {
  const n = pts.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (const [x, y] of pts) {
    mx += x;
    my += y;
  }
  mx /= n;
  my /= n;
  let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    suuu += u * u * u;
    svvv += v * v * v;
    suvv += u * v * v;
    svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det;
  const vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  const cx = mx + uc, cy = my + vc;
  let maxErr = 0;
  for (const [x, y] of pts) maxErr = Math.max(maxErr, Math.abs(Math.hypot(x - cx, y - cy) - r));
  return {cx, cy, r, maxErr};
}

function circleSegments(r: number): number {
  const tol = 0.002;
  const step = r > tol ? 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r))) : Math.PI / 8;
  return Math.max(64, Math.min(512, Math.ceil((2 * Math.PI) / Math.max(step, 1e-3))));
}

// ------------------------------------------------------------------ Path segments (lines & arcs)

function arcSweep(s: Extract<Path2DSegment, { kind: 'arc' }>): number {
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  const a1 = Math.atan2(s.y1 - s.cy, s.x1 - s.cx);
  return s.ccw ? normAngle(a1 - a0) : normAngle(a0 - a1);
}

function segLength(s: Path2DSegment): number {
  if (s.kind == 'line') return Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
  return s.r * arcSweep(s);
}

function segPoint(s: Path2DSegment, t: number): Pt2 {
  if (t <= 0) return [s.x0, s.y0];
  if (t >= 1) return [s.x1, s.y1];
  if (s.kind == 'line') return [s.x0 + (s.x1 - s.x0) * t, s.y0 + (s.y1 - s.y0) * t];
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  const a = a0 + (s.ccw ? 1 : -1) * arcSweep(s) * t;
  return [s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)];
}

function subSegment(s: Path2DSegment, t0: number, t1: number): Path2DSegment {
  const p0 = segPoint(s, t0), p1 = segPoint(s, t1);
  if (s.kind == 'line') return {kind: 'line', x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1]};
  return {kind: 'arc', x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1], cx: s.cx, cy: s.cy, r: s.r, ccw: s.ccw};
}

function reverseSegment(s: Path2DSegment): Path2DSegment {
  if (s.kind == 'line') return {kind: 'line', x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0};
  return {kind: 'arc', x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0, cx: s.cx, cy: s.cy, r: s.r, ccw: !s.ccw};
}

interface SegPath {
  segs: Path2DSegment[]
  cum: number[]
  length: number
  closed: boolean
}

function makeSegPath(segs: Path2DSegment[], closed: boolean): SegPath {
  const kept = segs.filter(s => segLength(s) > 1e-6);
  const cum: number[] = [0];
  for (const s of kept) cum.push(cum[cum.length - 1] + segLength(s));
  return {segs: kept, cum, length: cum[cum.length - 1], closed};
}

function locate(path: SegPath, s: number): { i: number, t: number } {
  let lo = 0, hi = path.segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (path.cum[mid] <= s) lo = mid;
    else hi = mid - 1;
  }
  const len = path.cum[lo + 1] - path.cum[lo];
  const t = len > 1e-12 ? Math.max(0, Math.min(1, (s - path.cum[lo]) / len)) : 0;
  return {i: lo, t};
}

function pathPoint(path: SegPath, s: number): Pt2 {
  if (path.segs.length == 0) return [0, 0];
  let ss = s;
  if (path.closed && path.length > 0) ss = ((s % path.length) + path.length) % path.length;
  ss = Math.max(0, Math.min(path.length, ss));
  const {i, t} = locate(path, ss);
  return segPoint(path.segs[i], t);
}

/** Forward pieces of `path` between arc-length parameters `s0 < s1` (no wrap-around). */
function forwardPieces(path: SegPath, s0: number, s1: number): Path2DSegment[] {
  const out: Path2DSegment[] = [];
  const n = path.segs.length;
  if (n == 0) return out;
  const a = Math.max(0, s0), b = Math.min(path.length, s1);
  if (b <= a + 1e-9) return out;
  const {i: i0, t: t0} = locate(path, a);
  for (let i = i0; i < n; i++) {
    const segStart = path.cum[i], segEnd = path.cum[i + 1];
    if (segStart >= b - 1e-9) break;
    const len = segEnd - segStart;
    const ta = i == i0 ? t0 : 0;
    const tb = segEnd <= b + 1e-9 ? 1 : (b - segStart) / len;
    if (tb > ta + 1e-9) out.push(ta <= 0 && tb >= 1 ? path.segs[i] : subSegment(path.segs[i], ta, tb));
  }
  return out;
}

/** Pieces from `s0` covering `len` along a closed path (wrapping around as often as needed). */
function loopPieces(path: SegPath, s0: number, len: number): Path2DSegment[] {
  const out: Path2DSegment[] = [];
  if (path.length <= 1e-9 || len <= 1e-9) return out;
  let s = ((s0 % path.length) + path.length) % path.length;
  let remaining = len;
  let guard = 0;
  while (remaining > 1e-9 && guard++ < 100000) {
    const take = Math.min(remaining, path.length - s);
    out.push(...forwardPieces(path, s, s + take));
    remaining -= take;
    s = 0;
  }
  return out;
}

function piecesLength(pieces: Path2DSegment[]): number {
  return pieces.reduce((acc, p) => acc + segLength(p), 0);
}

// ------------------------------------------------------------------ G-code emitter (F on every feed move)

class ContourEmitter {
  readonly lines: string[] = [];
  x = 0;
  y = 0;
  z: number;
  hasXY = false;

  constructor(
    readonly safeZ: number,
    readonly clearZ: number,
    readonly cutFeed: number,
    readonly plungeFeed: number,
  ) {
    this.z = round3(safeZ);
    this.lines.push(`G0 Z${fmt(this.z)}`);
  }

  private f(rate: number): string {
    return ` F${Math.max(1, Math.round(rate))}`;
  }

  retract(): void {
    const sz = round3(this.safeZ);
    if (this.z < sz - 1e-4) {
      this.lines.push(`G0 Z${fmt(sz)}`);
      this.z = sz;
    }
  }

  rapidXY(x: number, y: number): void {
    this.retract();
    const rx = round3(x), ry = round3(y);
    if (!this.hasXY || Math.abs(rx - this.x) > 1e-4 || Math.abs(ry - this.y) > 1e-4) {
      this.lines.push(`G0 X${fmt(rx)} Y${fmt(ry)}`);
      this.x = rx;
      this.y = ry;
      this.hasXY = true;
    }
  }

  /** Rapids down to the clearance height, or to `z` when given (never above where the tool is). */
  rapidDownToClearance(z = this.clearZ): void {
    const cz = round3(Math.min(z, this.clearZ));
    if (this.z > cz + 1e-4) {
      this.lines.push(`G0 Z${fmt(cz)}`);
      this.z = cz;
    }
  }

  feedZ(z: number, rate = this.plungeFeed): void {
    const rz = round3(z);
    if (Math.abs(rz - this.z) <= 1e-4) return;
    this.lines.push(`G1 Z${fmt(rz)}${this.f(rate)}`);
    this.z = rz;
  }

  feedTo(x: number, y: number, z: number = this.z, rate = this.cutFeed): void {
    const rx = round3(x), ry = round3(y), rz = round3(z);
    const sameXY = this.hasXY && Math.abs(rx - this.x) <= 1e-4 && Math.abs(ry - this.y) <= 1e-4;
    const sameZ = Math.abs(rz - this.z) <= 1e-4;
    if (sameXY && sameZ) return;
    const words = ['G1'];
    if (!sameXY) words.push(`X${fmt(rx)}`, `Y${fmt(ry)}`);
    if (!sameZ) words.push(`Z${fmt(rz)}`);
    this.lines.push(words.join(' ') + this.f(rate));
    this.x = rx;
    this.y = ry;
    this.z = rz;
    this.hasXY = true;
  }

  /**
   * FluidNC-safe `G2`/`G3` (helical when `z` changes): the centre is projected onto the perpendicular bisector of
   * the rounded end points so both radii agree; degenerate or inexact arcs fall back to `G1` chords within
   * CHORD_TOL of the arc, at most MAX_CHORD_MM long ([R351]).
   */
  arcTo(x1: number, y1: number, cx: number, cy: number, ccw: boolean, z: number = this.z, rate = this.cutFeed): void {
    const rx1 = round3(x1), ry1 = round3(y1), rz1 = round3(z);
    const x0 = this.x, y0 = this.y;
    const chord = Math.hypot(rx1 - x0, ry1 - y0);
    if (chord < 0.004) {
      this.feedTo(rx1, ry1, rz1, rate);
      return;
    }
    const mx = 0.5 * (x0 + rx1), my = 0.5 * (y0 + ry1);
    const nx = -(ry1 - y0) / chord, ny = (rx1 - x0) / chord;
    const proj = (cx - mx) * nx + (cy - my) * ny;
    const ri = round3(mx + proj * nx - x0), rj = round3(my + proj * ny - y0);
    const rStart = Math.hypot(ri, rj);
    const rEnd = Math.hypot(rx1 - (x0 + ri), ry1 - (y0 + rj));
    if (rStart < 0.02 || Math.abs(rEnd - rStart) > 0.003) {
      this.chordsTo(x1, y1, cx, cy, ccw, z, rate);
      return;
    }
    const zPart = Math.abs(rz1 - this.z) > 1e-4 ? ` Z${fmt(rz1)}` : '';
    this.lines.push(`${ccw ? 'G3' : 'G2'} X${fmt(rx1)} Y${fmt(ry1)}${zPart} I${fmt(ri)} J${fmt(rj)}${this.f(rate)}`);
    this.x = rx1;
    this.y = ry1;
    this.z = rz1;
    this.hasXY = true;
  }

  /** An arc from the current position as `G1` chords (sagitta <= CHORD_TOL, length <= MAX_CHORD_MM). */
  private chordsTo(x1: number, y1: number, cx: number, cy: number, ccw: boolean, z: number, rate: number): void {
    const x0 = this.x, y0 = this.y, z0 = this.z;
    const r = Math.hypot(x0 - cx, y0 - cy);
    const a0 = Math.atan2(y0 - cy, x0 - cx);
    let sw = Math.atan2(y1 - cy, x1 - cx) - a0;
    if (ccw) while (sw <= 0) sw += 2 * Math.PI;
    else while (sw >= 0) sw -= 2 * Math.PI;
    const n = r < 1e-6 ? 1 : chordCountForArc(r, sw);
    for (let k = 1; k < n; k++) {
      const a = a0 + (sw * k) / n;
      this.feedTo(cx + r * Math.cos(a), cy + r * Math.sin(a), z0 + ((z - z0) * k) / n, rate);
    }
    this.feedTo(x1, y1, z, rate);
  }

  /** Emits `pieces` with Z interpolated linearly by length from `z0` to `z1`. */
  pieces(pieces: Path2DSegment[], z0: number, z1: number, rate = this.cutFeed): void {
    const total = piecesLength(pieces);
    let done = 0;
    for (const p of pieces) {
      done += segLength(p);
      const z = total > 1e-9 ? z0 + (z1 - z0) * (done / total) : z1;
      if (p.kind == 'arc') this.arcTo(p.x1, p.y1, p.cx, p.cy, p.ccw, z, rate);
      else this.feedTo(p.x1, p.y1, z, rate);
    }
  }
}

// ------------------------------------------------------------------ Mesh (work coordinates) & exact XY shadows

interface WorkMesh {
  parts: Array<{ v: Float64Array, idx: Uint32Array }>
  zMin: number
  zMax: number
}

function buildWorkMesh(model: StepModel, setup: CamGenerateSetupPayload): WorkMesh {
  let zMin = Infinity, zMax = -Infinity;
  const parts = model.parts.map(part => {
    const pos = part.positions;
    const v = new Float64Array(pos.length);
    for (let i = 0; i < pos.length; i += 3) {
      const w = toWorkPoint([pos[i], pos[i + 1], pos[i + 2]], setup);
      v[i] = w[0];
      v[i + 1] = w[1];
      v[i + 2] = w[2];
      if (w[2] < zMin) zMin = w[2];
      if (w[2] > zMax) zMax = w[2];
    }
    return {v, idx: part.indexBuffer};
  });
  return {parts, zMin, zMax};
}

function clipTriToSlab(a: number[], b: number[], c: number[], zLo: number, zHi: number): Pt2[] {
  const clip = (pts: number[][], keep: (z: number) => boolean, planeZ: number): number[][] => {
    const out: number[][] = [];
    for (let i = 0; i < pts.length; i++) {
      const p0 = pts[i], p1 = pts[(i + 1) % pts.length];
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
  let poly = [a, b, c];
  poly = clip(poly, z => z >= zLo, zLo);
  if (poly.length < 3) return [];
  poly = clip(poly, z => z <= zHi, zHi);
  return poly.map(p => [p[0], p[1]] as Pt2);
}

/**
 * Exact XY shadow of all part solid between `zLo` and `zHi`: the projections of every boundary triangle clipped to
 * the slab plus one horizontal section inside it (a vertical line through the shadow either crosses the boundary
 * within the slab or stays inside the solid over the whole slab).
 */
function exactShadowCS(
  wasm: ManifoldToplevel,
  mesh: WorkMesh,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  zLo: number,
  zHi: number,
): CrossSection {
  const tris: SimplePolygon[] = [];
  for (const {v, idx} of mesh.parts) {
    const triCount = idx.length / 3;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const z0 = v[i0 + 2], z1 = v[i1 + 2], z2 = v[i2 + 2];
      const tMin = Math.min(z0, z1, z2), tMax = Math.max(z0, z1, z2);
      if (tMax < zLo - 1e-6 || tMin > zHi + 1e-6) continue;
      let poly: Pt2[];
      if (tMin >= zLo - 1e-9 && tMax <= zHi + 1e-9) {
        poly = [[v[i0], v[i0 + 1]], [v[i1], v[i1 + 1]], [v[i2], v[i2 + 1]]];
      } else {
        poly = clipTriToSlab([v[i0], v[i0 + 1], z0], [v[i1], v[i1 + 1], z1], [v[i2], v[i2 + 1], z2], zLo, zHi);
      }
      if (poly.length < 3) continue;
      const a = polyArea(poly);
      if (Math.abs(a) < 1e-7) continue;
      tris.push((a > 0 ? poly : [...poly].reverse()) as SimplePolygon);
    }
  }
  const sections: CrossSection[] = [];
  for (let i = 0; i < tris.length; i += 128) {
    const cs = new wasm.CrossSection(tris.slice(i, i + 128), 'Positive');
    if (!cs.isEmpty()) sections.push(cs);
    else cs.delete();
  }
  const za = Math.max(zLo, mesh.zMin), zb = Math.min(zHi, mesh.zMax);
  if (zb > za + 1e-6) {
    const loops = sliceWorkMeshAtZ(model, setup, za + 0.4137 * (zb - za));
    if (loops.length > 0) {
      const cs = crossSectionFromPolys(wasm, loops, 'EvenOdd');
      if (!cs.isEmpty()) sections.push(cs);
      else cs.delete();
    }
  }
  if (sections.length == 0) return wasm.CrossSection.compose([]);
  const merged = unionCrossSections(wasm, sections);
  for (const s of sections) if (s !== merged) s.delete();
  return merged;
}

// ------------------------------------------------------------------ Target classification

interface FloorInfo {
  floorFaces: WorkFaceInfo[]
  floorZ: number
  risingTop: number
}

/** Edges of a horizontal face lying on its outer projected boundary (outer wire). */
function outerEdgesOfFace(
  wasm: ManifoldToplevel,
  face: WorkFaceInfo,
  setup: CamGenerateSetupPayload,
  edgeById: Map<number, WorkEdgeInfo>,
): WorkEdgeInfo[] {
  const cs = faceToCrossSection2D(wasm, face, setup);
  const outer = crossSectionToPolys(cs).filter(p => polyArea(p) > 0);
  cs.delete();
  const out: WorkEdgeInfo[] = [];
  if (outer.length == 0) return out;
  for (const eid of face.edgeIds) {
    const e = edgeById.get(eid);
    if (!e || e.points.length == 0) continue;
    const mp = e.points[Math.floor(e.points.length / 2)];
    if (distPointToPolys(mp[0], mp[1], outer) < 0.15) out.push(e);
  }
  return out;
}

/**
 * Max Z of non-horizontal faces rising above `floorZ` within 2 topological hops of the floors' outer boundary,
 * or null when nothing rises from the outer perimeter.
 */
function findRisingOuterWallTop(
  wasm: ManifoldToplevel,
  floors: WorkFaceInfo[],
  floorZ: number,
  setup: CamGenerateSetupPayload,
  faceById: Map<number, WorkFaceInfo>,
  edgeById: Map<number, WorkEdgeInfo>,
): number | null {
  const seen = new Set(floors.map(f => f.id));
  const rising: number[] = [];
  let frontier: WorkEdgeInfo[] = floors.flatMap(f => outerEdgesOfFace(wasm, f, setup, edgeById));
  for (let hop = 0; hop < 2; hop++) {
    const next: WorkFaceInfo[] = [];
    for (const e of frontier) {
      for (const fid of e.faceIds) {
        if (seen.has(fid)) continue;
        const f = faceById.get(fid);
        if (!f) continue;
        if (f.bounds.max[2] > floorZ + 0.05 && !isHorizontalPlane(f, +1) && !isHorizontalPlane(f, -1)) {
          seen.add(fid);
          rising.push(f.bounds.max[2]);
          next.push(f);
        }
      }
    }
    if (next.length == 0) break;
    frontier = next.flatMap(f => f.edgeIds.map(id => edgeById.get(id)).filter((e): e is WorkEdgeInfo => e != undefined));
  }
  return rising.length > 0 ? Math.max(...rising) : null;
}

/** Coplanar up-facing pocket floor(s) of an inside contour. */
function detectPocketFloor(
  wasm: ManifoldToplevel,
  selectedFaces: WorkFaceInfo[],
  setup: CamGenerateSetupPayload,
  faceById: Map<number, WorkFaceInfo>,
  edgeById: Map<number, WorkEdgeInfo>,
): FloorInfo | null {
  const floors = selectedFaces.filter(f => isHorizontalPlane(f, +1));
  if (floors.length == 0) return null;
  const floorIds = new Set(floors.map(f => f.id));
  const floorEdgeIds = new Set(floors.flatMap(f => f.edgeIds));
  const extra = selectedFaces.filter(f =>
    !floorIds.has(f.id) && !(isVerticalWall(f) && f.edgeIds.some(id => floorEdgeIds.has(id))));
  const zSpan = Math.max(...floors.map(f => f.bounds.max[2])) - Math.min(...floors.map(f => f.bounds.min[2]));
  if (extra.length > 0 || zSpan >= 0.05) return null;
  const floorZ = Math.min(...floors.map(f => f.bounds.min[2]));
  const risingTop = findRisingOuterWallTop(wasm, floors, floorZ, setup, faceById, edgeById);
  if (risingTop == null) return null;
  return {floorFaces: floors, floorZ, risingTop};
}

// ------------------------------------------------------------------ Depths

/** Default final depth contributed by one depth-reference sub-element (edge or face). */
function defaultSubZmin(subMin: number, subMax: number, modelMin: number, modelMax: number): number {
  const flat = Math.abs(subMax - subMin) < 1e-3;
  const atTop = Math.abs(subMax - modelMax) < 1e-3;
  if (flat && atTop) return subMin; // top face
  if (!flat && atTop) return subMin; // vertical face, full cut
  if (!flat && subMin > modelMin + 1e-3) return subMin; // internal vertical wall
  if (flat && subMax > modelMin + 1e-3) return subMin; // face / shelf
  return modelMin;
}

function computeDepths(
  op: CamGenerateOpPayload,
  setup: CamGenerateSetupPayload,
  floor: FloorInfo | null,
  selectedFaces: WorkFaceInfo[],
  selectedEdges: WorkEdgeInfo[],
  stepdown: number,
): { startZ: number, finalZ: number, targetZMin?: number, refTop?: number } {
  const stockTop = setup.workStockBounds.max[2];
  const stockBottom = setup.workStockBounds.min[2];
  const modelTop = setup.workModelBounds.max[2];
  const modelBottom = setup.workModelBounds.min[2];
  const depth = op.depthMm != undefined && Number(op.depthMm) > 0 ? Number(op.depthMm) : undefined;

  if (floor) {
    // Pocket floor: depthMm is measured up from the floor, clamped to the stock top.
    let refTop: number;
    if (depth != undefined) {
      const cand = Math.min(stockTop, floor.floorZ + depth);
      refTop = cand > floor.floorZ + 0.01 ? cand : Math.max(floor.risingTop, stockTop);
    } else {
      refTop = Math.max(floor.risingTop, floor.floorZ + 0.1);
    }
    return {startZ: refTop, finalZ: floor.floorZ, targetZMin: op.depthMm != undefined ? floor.floorZ : undefined};
  }

  let refTop: number;
  if (selectedEdges.length > 0) refTop = Math.max(...selectedEdges.map(e => e.bounds.max[2]));
  else if (selectedFaces.length > 0) refTop = Math.max(...selectedFaces.map(f => f.bounds.max[2]));
  else refTop = modelTop;

  let target: number | undefined;
  if (depth != undefined) {
    target = refTop - depth;
  } else if (selectedEdges.length > 0 && selectedFaces.length > 0) {
    const floorZ = Math.min(...selectedFaces.map(f => f.bounds.min[2]));
    if (floorZ < refTop - 0.05) target = floorZ; // faces act as a depth reference for edge loops
  }

  // Default depths: referenced by the edges when given, else the faces; without either, the stock.
  const subs = selectedEdges.length > 0
    ? selectedEdges.map(e => ({min: e.bounds.min[2], max: e.bounds.max[2]}))
    : selectedFaces.map(f => ({min: f.bounds.min[2], max: f.bounds.max[2]}));
  let defFinal = stockBottom;
  let defStart = stockTop;
  if (subs.length > 0) {
    for (const s of subs) defFinal = Math.max(defFinal, defaultSubZmin(s.min, s.max, modelBottom, modelTop));
    defStart = Math.max(stockTop, modelTop, ...subs.map(s => s.max));
  }
  const finalZ = target ?? defFinal;
  let startZ = defStart;
  if (target == undefined && startZ - 1e-4 <= finalZ) startZ = finalZ + stepdown;
  if (target != undefined && startZ < refTop) startZ = refTop;
  return {
    startZ, finalZ, targetZMin: op.depthMm != undefined && target != undefined ? target : undefined,
    ...(target != undefined ? {refTop} : {}),
  };
}

/** Height (mm) above the starting solid's material near a plunge where its feed starts ([R211]). */
const ENTRY_CLEARANCE = 2.0;
/** How far (mm) beyond the tool radius the material near a plunge is looked for ([R211]). */
const ENTRY_MARGIN = 3.0;

/** Fixed depth steps: `start − k·stepdown` down to the final depth (smaller last step). */
function zLevels(startZ: number, finalZ: number, stepdown: number): number[] {
  if (startZ <= finalZ + 1e-6) return [finalZ];
  const levels: number[] = [];
  for (let k = 1; k < 100000; k++) {
    const z = startZ - k * stepdown;
    if (z <= finalZ + 0.01) break;
    levels.push(z);
  }
  levels.push(finalZ);
  return levels;
}

/**
 * Steps of `stepdown` anchored at the depth reference `refTop` ([R210]): `refTop − k·stepdown` from
 * below `startZ` down to the final depth (smaller last step). Levels at or above `refTop` are kept
 * for material standing above it; the air-Z skip drops them where the stock is already clear.
 */
function anchoredZLevels(startZ: number, refTop: number, finalZ: number, stepdown: number): number[] {
  if (startZ <= finalZ + 1e-6) return [finalZ];
  const levels: number[] = [];
  for (let k = Math.ceil((refTop - startZ) / stepdown + 1e-6); k < 100000; k++) {
    const z = refTop - k * stepdown;
    if (z >= startZ - 0.01) continue;
    if (z <= finalZ + 0.01) break;
    levels.push(z);
  }
  levels.push(finalZ);
  return levels;
}

// ------------------------------------------------------------------ Polyline chaining, wall traces, air sides

interface Chain2D {
  pts: Pt2[]
  closed: boolean
  /** Source polyline indices in chain order, and whether each was reversed. */
  src: number[]
  rev: boolean[]
}

function chainPolylines(lines: Pt2[][], tol = CHAIN_TOL): Chain2D[] {
  const out: Chain2D[] = [];
  const openIdx: number[] = [];
  lines.forEach((pl, i) => {
    if (pl.length < 2 || polylineLength(pl, false) < 1e-3) return;
    if (pl.length >= 4 && dist2(pl[0], pl[pl.length - 1]) <= tol && polylineLength(pl, false) > 4 * tol) {
      out.push({pts: pl.slice(0, -1), closed: true, src: [i], rev: [false]});
    } else {
      openIdx.push(i);
    }
  });
  const used = new Set<number>();
  const degree = (p: Pt2): number => {
    let d = 0;
    for (const i of openIdx) {
      if (used.has(i)) continue;
      const pl = lines[i];
      if (dist2(pl[0], p) <= tol) d++;
      if (dist2(pl[pl.length - 1], p) <= tol) d++;
    }
    return d;
  };
  const match = (p: Pt2): { i: number, atEnd: boolean } | null => {
    let best: { i: number, atEnd: boolean } | null = null;
    let bestD = tol;
    for (const i of openIdx) {
      if (used.has(i)) continue;
      const pl = lines[i];
      const ds = dist2(pl[0], p), de = dist2(pl[pl.length - 1], p);
      if (ds <= bestD) {
        bestD = ds;
        best = {i, atEnd: false};
      }
      if (de <= bestD) {
        bestD = de;
        best = {i, atEnd: true};
      }
    }
    return best;
  };
  for (let guardOuter = 0; guardOuter <= openIdx.length; guardOuter++) {
    let seed = -1;
    let flip = false;
    for (const i of openIdx) {
      if (used.has(i)) continue;
      const pl = lines[i];
      if (degree(pl[0]) == 1) {
        seed = i;
        flip = false;
        break;
      }
      if (degree(pl[pl.length - 1]) == 1) {
        seed = i;
        flip = true;
        break;
      }
    }
    if (seed < 0) seed = openIdx.find(i => !used.has(i)) ?? -1;
    if (seed < 0) break;
    used.add(seed);
    let pts = flip ? [...lines[seed]].reverse() : [...lines[seed]];
    const src = [seed];
    const rev = [flip];
    const isClosed = () => pts.length >= 4 && dist2(pts[0], pts[pts.length - 1]) <= tol;
    for (let guard = 0; guard < openIdx.length && !isClosed(); guard++) {
      const m = match(pts[pts.length - 1]);
      if (!m) break;
      used.add(m.i);
      const add = m.atEnd ? [...lines[m.i]].reverse() : lines[m.i];
      pts = pts.concat(add.slice(1));
      src.push(m.i);
      rev.push(m.atEnd);
    }
    for (let guard = 0; guard < openIdx.length && !isClosed(); guard++) {
      const m = match(pts[0]);
      if (!m) break;
      used.add(m.i);
      const add = m.atEnd ? lines[m.i] : [...lines[m.i]].reverse();
      pts = add.slice(0, -1).concat(pts);
      src.unshift(m.i);
      rev.unshift(!m.atEnd);
    }
    const closed = isClosed();
    out.push({pts: closed ? pts.slice(0, -1) : pts, closed, src, rev});
  }
  return out;
}

interface WallTrace {
  pts: Pt2[]
  /** Unit air-side (outward from the material) direction at the trace's middle. */
  airDir: Pt2
}

/** 2D trace of a vertical wall face: a segment (planar wall) or an arc (vertical cylinder). */
function wallTrace(face: WorkFaceInfo, setup: CamGenerateSetupPayload): WallTrace | null {
  const pos = face.part.positions;
  const idx = face.part.indexBuffer;
  const tris: Array<[number, number, number][]> = [];
  const verts: Pt2[] = [];
  for (let t = face.raw.firstTriangle; t <= face.raw.lastTriangle; t++) {
    const p = [0, 1, 2].map(k => {
      const vi = idx[t * 3 + k] * 3;
      return toWorkPoint([pos[vi], pos[vi + 1], pos[vi + 2]], setup);
    });
    tris.push(p);
    for (const q of p) verts.push([q[0], q[1]]);
  }
  if (verts.length == 0) return null;

  if (face.planar && face.normal) {
    const nl = Math.hypot(face.normal[0], face.normal[1]);
    if (nl < 1e-6) return null;
    const n: Pt2 = [face.normal[0] / nl, face.normal[1] / nl];
    const tng: Pt2 = [-n[1], n[0]];
    const o = verts[0];
    let tMin = Infinity, tMax = -Infinity, off = 0;
    for (const v of verts) {
      const t = (v[0] - o[0]) * tng[0] + (v[1] - o[1]) * tng[1];
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
      off += (v[0] - o[0]) * n[0] + (v[1] - o[1]) * n[1];
    }
    off /= verts.length;
    if (tMax - tMin < 1e-3) return null;
    const base: Pt2 = [o[0] + n[0] * off, o[1] + n[1] * off];
    return {
      pts: [[base[0] + tng[0] * tMin, base[1] + tng[1] * tMin], [base[0] + tng[0] * tMax, base[1] + tng[1] * tMax]],
      airDir: n,
    };
  }

  if (face.surfaceType == 'cylindrical' && face.center && face.radius) {
    const [cx, cy] = face.center;
    const R = face.radius;
    const angles = verts.map(v => normAngle(Math.atan2(v[1] - cy, v[0] - cx))).sort((a, b) => a - b);
    let gap = angles[0] + 2 * Math.PI - angles[angles.length - 1];
    let gapEnd = angles[0];
    for (let i = 1; i < angles.length; i++) {
      const g = angles[i] - angles[i - 1];
      if (g > gap) {
        gap = g;
        gapEnd = angles[i];
      }
    }
    const full = gap < 0.2;
    const a0 = full ? 0 : gapEnd;
    const sweep = full ? 2 * Math.PI : 2 * Math.PI - gap;
    const n = Math.max(4, segmentsForArc(R, sweep, 0.003));
    const pts: Pt2[] = [];
    for (let i = 0; i <= n; i++) {
      const a = a0 + (sweep * i) / n;
      pts.push([cx + R * Math.cos(a), cy + R * Math.sin(a)]);
    }
    const am = a0 + 0.5 * sweep;
    const radial: Pt2 = [Math.cos(am), Math.sin(am)];
    // Outward triangle normals point away from the material: away from the axis on a boss, towards it in a hole.
    let outward = 0;
    for (const p of tris) {
      const ux = p[1][0] - p[0][0], uy = p[1][1] - p[0][1], uz = p[1][2] - p[0][2];
      const vx = p[2][0] - p[0][0], vy = p[2][1] - p[0][1], vz = p[2][2] - p[0][2];
      const tnx = uy * vz - uz * vy, tny = uz * vx - ux * vz;
      const mxp = (p[0][0] + p[1][0] + p[2][0]) / 3 - cx, myp = (p[0][1] + p[1][1] + p[2][1]) / 3 - cy;
      outward += tnx * mxp + tny * myp;
    }
    const s = outward >= 0 ? 1 : -1;
    return {pts, airDir: [radial[0] * s, radial[1] * s]};
  }
  return null;
}

/** Whether the air (open) side lies left of `dir` at `p`, probing part sections just below / above `z`. */
function airLeftBySlices(
  sliceAt: (z: number) => Poly2[],
  p: Pt2,
  dir: Pt2,
  z: number,
  modelBottom: number,
): boolean | null {
  const ln: Pt2 = [-dir[1], dir[0]];
  for (const zz of [z - 0.2, z + 0.2]) {
    if (zz < modelBottom + 1e-3) continue;
    const polys = sliceAt(zz);
    if (polys.length == 0) continue;
    for (const d of [0.15, 0.05, 0.35]) {
      const lIn = pointInPolys(p[0] + ln[0] * d, p[1] + ln[1] * d, polys);
      const rIn = pointInPolys(p[0] - ln[0] * d, p[1] - ln[1] * d, polys);
      if (lIn !== rIn) return rIn;
    }
  }
  return null;
}

/**
 * Re-samples the tessellated polyline of an exact circular edge (axis along the work Z) from its exact centre and
 * radius, with chords within 0.001 mm of the circle, keeping its end points and direction; other edges unchanged
 * ([R350]). The part's exact shadow follows the true circle, so offsets of the coarse chords would graze it.
 */
function resampleExactCircle(e: WorkEdgeInfo, pl: Pt2[]): Pt2[] {
  if (e.kind != 'circular' || !e.center || !(e.radius! > 0.05) || !e.axis || !isVerticalHoleAxis(e.axis) || pl.length < 3) return pl;
  const [cx, cy] = e.center, r = e.radius!;
  if (pl.some(p => Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r) > 0.05)) return pl;
  const ang = (p: Pt2) => Math.atan2(p[1] - cy, p[0] - cx);
  let sweep = 0;
  for (let i = 0; i + 1 < pl.length; i++) sweep += wrapPi(ang(pl[i + 1]) - ang(pl[i]));
  const closed = dist2(pl[0], pl[pl.length - 1]) < 1e-3;
  if (closed) sweep = Math.sign(sweep) * 2 * Math.PI;
  const step = 2 * Math.acos(Math.max(-1, 1 - 0.001 / r));
  const n = Math.min(2048, Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-4))));
  const a0 = ang(pl[0]);
  const out: Pt2[] = [pl[0]];
  for (let k = 1; k < n; k++) {
    const a = a0 + (sweep * k) / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  out.push(pl[pl.length - 1]);
  return out;
}

// ------------------------------------------------------------------ Open-chain offsetting & clipping

/**
 * Offsets an open polyline by `d` to its left (`airLeft`) or right, rolling around convex joints with arcs. A convex
 * vertex flagged `smooth` (inside a tessellated curved edge) with a small turn gets the single mitre vertex instead
 * (at most 0.025 mm outside the round join, never closer to the chords), so the offset stays arc-fittable ([R351]).
 */
function offsetOpenPolyline(pts: Pt2[], d: number, airLeft: boolean, smooth?: boolean[]): Pt2[] {
  const n = pts.length;
  if (n < 2) return [];
  const s = airLeft ? 1 : -1;
  const dirs: Pt2[] = [];
  for (let i = 0; i + 1 < n; i++) {
    const L = dist2(pts[i], pts[i + 1]);
    dirs.push([(pts[i + 1][0] - pts[i][0]) / L, (pts[i + 1][1] - pts[i][1]) / L]);
  }
  const nrm = (i: number): Pt2 => [-dirs[i][1] * s, dirs[i][0] * s];
  const out: Pt2[] = [[pts[0][0] + nrm(0)[0] * d, pts[0][1] + nrm(0)[1] * d]];
  for (let i = 1; i + 1 < n; i++) {
    const v = pts[i];
    const d0 = dirs[i - 1], d1 = dirs[i];
    const turn = d0[0] * d1[1] - d0[1] * d1[0];
    const n0 = nrm(i - 1), n1 = nrm(i);
    const a: Pt2 = [v[0] + n0[0] * d, v[1] + n0[1] * d];
    const b: Pt2 = [v[0] + n1[0] * d, v[1] + n1[1] * d];
    if (s * turn < -1e-9) {
      const ccw = turn > 0;
      const a0 = Math.atan2(a[1] - v[1], a[0] - v[0]);
      const a1 = Math.atan2(b[1] - v[1], b[0] - v[0]);
      const sweep = ccw ? normAngle(a1 - a0) : normAngle(a0 - a1);
      if (smooth?.[i] && sweep <= SMOOTH_JOINT_MAX && d * (1 / Math.cos(0.5 * sweep) - 1) <= 0.5 * MAX_FIT_TOL) {
        const det = d0[0] * d1[1] - d0[1] * d1[0];
        const t = ((b[0] - a[0]) * d1[1] - (b[1] - a[1]) * d1[0]) / det;
        out.push([a[0] + d0[0] * t, a[1] + d0[1] * t]);
        continue;
      }
      // join chords within 0.002 mm of the round join (no minimum count: the tiny joints of a tessellated smooth
      // curve stay single short chords, so the offset still arc-fits instead of zig-zagging between chord lengths)
      const k = d > 0.002 ? Math.max(1, Math.ceil(sweep / (2 * Math.acos(1 - 0.002 / d)))) : 1;
      out.push(a);
      for (let j = 1; j < k; j++) {
        const ang = a0 + (ccw ? 1 : -1) * (sweep * j) / k;
        out.push([v[0] + d * Math.cos(ang), v[1] + d * Math.sin(ang)]);
      }
      out.push(b);
    } else if (s * turn > 1e-9) {
      const det = d0[0] * d1[1] - d0[1] * d1[0];
      const t = ((b[0] - a[0]) * d1[1] - (b[1] - a[1]) * d1[0]) / det;
      out.push([a[0] + d0[0] * t, a[1] + d0[1] * t]);
    } else {
      out.push(a);
    }
  }
  const last = n - 2;
  out.push([pts[n - 1][0] + nrm(last)[0] * d, pts[n - 1][1] + nrm(last)[1] * d]);
  return dedupePolyline(out);
}

/** Splits an open polyline into the pieces lying outside the even-odd region `forbidden`. */
function clipPolylineOutside(pts: Pt2[], forbidden: RingSet): Pt2[][] {
  const pieces: Pt2[][] = [];
  let cur: Pt2[] = [];
  const flush = () => {
    if (cur.length >= 2 && polylineLength(cur, false) > 1e-3) pieces.push(cur);
    cur = [];
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    const ts: number[] = [0, 1];
    const sMinX = Math.min(a[0], b[0]), sMaxX = Math.max(a[0], b[0]);
    const sMinY = Math.min(a[1], b[1]), sMaxY = Math.max(a[1], b[1]);
    forbidden.rings.forEach((ring, ri) => {
      const bb = forbidden.bbs[ri];
      if (bb.maxX < sMinX || bb.minX > sMaxX || bb.maxY < sMinY || bb.minY > sMaxY) return;
      for (let j = 0; j < ring.length; j++) {
        const c = ring[j], d = ring[(j + 1) % ring.length];
        const rx = b[0] - a[0], ry = b[1] - a[1], sx = d[0] - c[0], sy = d[1] - c[1];
        const den = rx * sy - ry * sx;
        if (Math.abs(den) < 1e-14) continue;
        const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den;
        const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
        if (t > 1e-9 && t < 1 - 1e-9 && u >= 0 && u <= 1) ts.push(t);
      }
    });
    ts.sort((x, y) => x - y);
    for (let k = 0; k + 1 < ts.length; k++) {
      const t0 = ts[k], t1 = ts[k + 1];
      if (t1 - t0 < 1e-12) continue;
      const tm = 0.5 * (t0 + t1);
      const outside = !forbidden.contains(a[0] + (b[0] - a[0]) * tm, a[1] + (b[1] - a[1]) * tm);
      const p0: Pt2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
      const p1: Pt2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
      if (outside) {
        if (cur.length == 0) cur.push(p0);
        else if (dist2(cur[cur.length - 1], p0) > 1e-6) {
          flush();
          cur.push(p0);
        }
        cur.push(p1);
      } else {
        flush();
      }
    }
  }
  flush();
  return pieces;
}

// ------------------------------------------------------------------ Passes

interface CircleFeature {
  cx: number
  cy: number
  r: number
  /** Snap tolerance: the circle's tessellation sagitta with margin. */
  tol: number
}

type Entry =
  | { kind: 'air', P: Pt2 }
  | { kind: 'lead', P: Pt2, Q: Pt2 }
  | { kind: 'ramp', P: Pt2 };

interface LoopPass {
  kind: 'loop'
  /** Boundary ring of the allowed region A, with A on its left. */
  ring: Poly2
  /** The ring oriented for the cut direction. */
  cutRing: Poly2
  /** The allowed tool-centre region the ring bounds. */
  allowed: RingSet
  bb: BBox
  path?: SegPath
  entry?: Entry
  lastS: number
  lastZ: number | null
}

interface OpenPass {
  kind: 'open'
  pts: Pt2[]
  path: SegPath
  lastZ: number | null
}

/** Rotates a closed ring so it starts at the point of the ring nearest to `p` (inserted if mid-edge). */
function rotateRingToPoint(ring: Poly2, p: Pt2): Poly2 {
  const n = ring.length;
  let best = Infinity, bi = 0, bt = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
    const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
    if (d < best) {
      best = d;
      bi = i;
      bt = t;
    }
  }
  const a = ring[bi], b = ring[(bi + 1) % n];
  const segLen = dist2(a, b);
  if (bt * segLen < 1e-4) return [...ring.slice(bi), ...ring.slice(0, bi)];
  if ((1 - bt) * segLen < 1e-4) {
    const j = (bi + 1) % n;
    return [...ring.slice(j), ...ring.slice(0, j)];
  }
  const q: Pt2 = [a[0] + bt * (b[0] - a[0]), a[1] + bt * (b[1] - a[1])];
  const after = (bi + 1) % n;
  return [q, ...ring.slice(after), ...ring.slice(0, after)];
}

/** Closed loop → exact arcs: a full circle (snapped to an analytic model circle when it matches) or fitted arcs. */
function loopSegments(
  ring: Poly2,
  allowed: Poly2[],
  circles: CircleFeature[],
  rOff: number,
  fitTol = ARC_TOL,
): Path2DSegment[] {
  const clean = cleanRing(ring);
  const offsetCircles = offsetSnapCircles(circles, rOff);
  const fit = clean.length >= 12 ? fitCircle(clean) : null;
  if (fit && fit.maxErr <= CIRCLE_FIT_TOL && fit.r > 0.05) {
    let {cx, cy, r} = fit;
    let bestErr = Infinity;
    for (const c of offsetCircles) {
      const dc = Math.hypot(c.cx - cx, c.cy - cy);
      const e = Math.abs(c.r - fit.r);
      if (dc <= 0.05 && e < Math.max(CIRCLE_SNAP_TOL, c.tol) && e + dc < bestErr) {
        bestErr = e + dc;
        cx = c.cx;
        cy = c.cy;
        r = c.r;
      }
    }
    const ccw = polyArea(clean) > 0;
    const a0 = Math.atan2(clean[0][1] - cy, clean[0][0] - cx);
    const s: Pt2 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)];
    const m: Pt2 = [cx + r * Math.cos(a0 + Math.PI), cy + r * Math.sin(a0 + Math.PI)];
    return [
      {kind: 'arc', x0: s[0], y0: s[1], x1: m[0], y1: m[1], cx, cy, r, ccw},
      {kind: 'arc', x0: m[0], y0: m[1], x1: s[0], y1: s[1], cx, cy, r, ccw},
    ];
  }
  return mergeCollinear(snapRingToCircles(clean, offsetCircles, allowed, true, fitTol));
}

interface SnapCircle {
  cx: number
  cy: number
  r: number
  tol: number
}

/** The tool-centre circles of the model's exact circles: radius `R ± (toolR + leave)` about the exact centre. */
function offsetSnapCircles(circles: CircleFeature[], rOff: number): SnapCircle[] {
  const out: SnapCircle[] = [];
  for (const c of circles) {
    out.push({cx: c.cx, cy: c.cy, r: c.r + rOff, tol: c.tol});
    if (c.r - rOff > 0.05) out.push({cx: c.cx, cy: c.cy, r: c.r - rOff, tol: c.tol});
  }
  return out;
}

/**
 * Chord sagitta of a tessellated curve (largest over its vertices, from the circle through each three
 * consecutive points); 0 for straight polylines.
 */
function polylineSag(pts: ReadonlyArray<Readonly<Pt2 | Pt3>>): number {
  let sag = 0;
  for (let i = 1; i + 1 < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const ab = Math.hypot(b[0] - a[0], b[1] - a[1]), bc = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const ac = Math.hypot(c[0] - a[0], c[1] - a[1]);
    const cross = Math.abs((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]));
    if (cross < 1e-12 || ab < 1e-6 || bc < 1e-6) continue;
    const r = (ab * bc * ac) / (2 * cross);
    const L = Math.max(ab, bc);
    if (r <= 0.5 * L) continue;
    sag = Math.max(sag, r - Math.sqrt(r * r - 0.25 * L * L));
  }
  return sag;
}

/**
 * Arc-fit tolerance for toolpaths that follow tessellated curves ([R351]): the source's chord sagitta (points
 * split off a chord lie up to that far from the true curve) with margin, at least ARC_TOL and at most
 * MAX_FIT_TOL so fitted arcs stay within the stated accuracy.
 */
function curveFitTol(edges: ReadonlyArray<{ kind: string, points: ReadonlyArray<Readonly<Pt3>> }>): number {
  let sag = 0;
  for (const e of edges) {
    if (e.kind == 'straight') continue;
    sag = Math.max(sag, polylineSag(e.points));
  }
  return Math.min(MAX_FIT_TOL, Math.max(ARC_TOL, 1.25 * sag + 0.002));
}

/** Removes near-duplicate and collinear vertices (keeping vertex 0, the loop start). */
function cleanRing(ring: Poly2, tol = 0.002): Poly2 {
  let out: Poly2 = [];
  for (const p of ring) {
    if (out.length == 0 || dist2(out[out.length - 1], p) > tol) out.push(p);
  }
  while (out.length > 3 && dist2(out[0], out[out.length - 1]) <= tol) out.pop();
  for (let pass = 0; pass < 4 && out.length > 3; pass++) {
    const res: Poly2 = [out[0]];
    let changed = false;
    for (let i = 1; i < out.length; i++) {
      const a = res[res.length - 1], b = out[i], c = out[(i + 1) % out.length];
      const dev = distPointToSegment2D(b[0], b[1], a[0], a[1], c[0], c[1]);
      const fwd = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) > 0;
      if (dev < 1e-5 && fwd) {
        changed = true;
        continue;
      }
      res.push(b);
    }
    out = res;
    if (!changed) break;
  }
  return out;
}

function wrapPi(a: number): number {
  let d = a % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/**
 * Replaces runs of loop vertices that follow an offset model circle (a cylinder wall's exact circle ± R + leave)
 * with exact arcs on that circle; the remaining stretches get fitted arcs (round-join corners) and lines.
 */
function snapRingToCircles(
  ring: Poly2, circles: SnapCircle[], allowed: Poly2[], closed = true, fitTol = ARC_TOL,
): Path2DSegment[] {
  const n = ring.length;
  if (n < (closed ? 3 : 2)) return [];
  /** Segments of the polyline: the closing one too for rings. */
  const nSeg = closed ? n : n - 1;
  const bb = ringBBox(ring);
  const cands = circles.filter(c =>
    c.cx + c.r >= bb.minX - c.tol && c.cx - c.r <= bb.maxX + c.tol
    && c.cy + c.r >= bb.minY - c.tol && c.cy - c.r <= bb.maxY + c.tol);
  const V = (k: number): Pt2 => ring[k % n];
  const matches: number[][] = ring.map(v => {
    const m: number[] = [];
    cands.forEach((c, ci) => {
      if (Math.abs(Math.hypot(v[0] - c.cx, v[1] - c.cy) - c.r) <= c.tol) m.push(ci);
    });
    return m;
  });
  const M = (k: number) => matches[k % n];
  const proj = (p: Pt2, c: SnapCircle): Pt2 => {
    const d = Math.hypot(p[0] - c.cx, p[1] - c.cy);
    return d > 1e-9 ? [c.cx + ((p[0] - c.cx) * c.r) / d, c.cy + ((p[1] - c.cy) * c.r) / d] : p;
  };
  const out: Path2DSegment[] = [];
  let stretch: Pt2[] = [V(0)];
  const flushStretch = () => {
    if (stretch.length >= 2) out.push(...fitStretch(stretch, allowed, fitTol));
  };
  let prevCircle: SnapCircle | null = null;
  let i = 0;
  while (i < nSeg) {
    let bestC = -1, bestJ = i;
    for (const ci of M(i)) {
      const c = cands[ci];
      const ang = (k: number) => Math.atan2(V(k)[1] - c.cy, V(k)[0] - c.cx);
      let j = i, dir = 0, sweep = 0;
      while (j < nSeg && M(j + 1).includes(ci)) {
        const step = wrapPi(ang(j + 1) - ang(j));
        if (Math.abs(step) < 1e-9 || Math.abs(step) > Math.PI / 3) break;
        const sg = Math.sign(step);
        if (dir != 0 && sg != dir) break;
        const L = dist2(V(j), V(j + 1));
        const sag = c.r - Math.sqrt(Math.max(0, c.r * c.r - 0.25 * L * L));
        if (sag > 0.12) break;
        const mid: Pt2 = [0.5 * (V(j)[0] + V(j + 1)[0]), 0.5 * (V(j)[1] + V(j + 1)[1])];
        if (Math.abs(Math.hypot(mid[0] - c.cx, mid[1] - c.cy) - (c.r - sag)) > c.tol) break;
        if (sweep + Math.abs(step) > 2 * Math.PI - 0.05) break;
        dir = sg;
        sweep += Math.abs(step);
        j++;
      }
      if (j - i >= 2 && j > bestJ) {
        bestC = ci;
        bestJ = j;
      }
    }
    if (bestC < 0) {
      stretch.push(V(i + 1));
      i++;
      continue;
    }
    const c = cands[bestC];
    let p0 = proj(V(i), c);
    if (prevCircle && out.length > 0 && out[out.length - 1].kind == 'arc' && polylineLength(stretch, false) < 0.25) {
      // Adjacent arcs (with at most a tiny connector): meet at the exact junction of both offset circles, i.e.
      // their intersection or, for tangent fillets, their tangent point.
      const jp = circleJunction(prevCircle, c, V(i));
      const prev = out[out.length - 1] as Extract<Path2DSegment, { kind: 'arc' }>;
      if (jp && dist2(jp, V(i)) <= 1.0 && Math.abs(Math.hypot(jp[0] - c.cx, jp[1] - c.cy) - c.r) <= c.tol
        && Math.abs(Math.hypot(jp[0] - prevCircle.cx, jp[1] - prevCircle.cy) - prevCircle.r) <= prevCircle.tol) {
        const oldSweep = arcSweep(prev);
        const moved = {...prev, x1: jp[0], y1: jp[1]};
        const newSweep = arcSweep(moved);
        const p1Try = proj(V(bestJ), c);
        const nextPlanned = arcSweep({kind: 'arc', x0: p0[0], y0: p0[1], x1: p1Try[0], y1: p1Try[1], cx: c.cx, cy: c.cy, r: c.r,
          ccw: wrapPi(Math.atan2(V(i + 1)[1] - c.cy, V(i + 1)[0] - c.cx) - Math.atan2(V(i)[1] - c.cy, V(i)[0] - c.cx)) > 0});
        const nextNew = arcSweep({kind: 'arc', x0: jp[0], y0: jp[1], x1: p1Try[0], y1: p1Try[1], cx: c.cx, cy: c.cy, r: c.r,
          ccw: wrapPi(Math.atan2(V(i + 1)[1] - c.cy, V(i + 1)[0] - c.cx) - Math.atan2(V(i)[1] - c.cy, V(i)[0] - c.cx)) > 0});
        if (newSweep > 1e-4 && newSweep < oldSweep + 0.5 && nextNew > 1e-4 && nextNew < nextPlanned + 0.5) {
          out[out.length - 1] = moved;
          stretch = [jp];
          p0 = jp;
        }
      }
    }
    const p1 = proj(V(bestJ), c);
    if (stretch.length >= 2) {
      stretch[stretch.length - 1] = p0;
      flushStretch();
    } else if (dist2(stretch[0], p0) > 1e-6 && (closed || i > 0)) {
      // (an open path starting on the circle starts on its exact projection instead)
      out.push({kind: 'line', x0: stretch[0][0], y0: stretch[0][1], x1: p0[0], y1: p0[1]});
    }
    const ccw = wrapPi(Math.atan2(V(i + 1)[1] - c.cy, V(i + 1)[0] - c.cx) - Math.atan2(V(i)[1] - c.cy, V(i)[0] - c.cx)) > 0;
    const arc: Path2DSegment = {kind: 'arc', x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1], cx: c.cx, cy: c.cy, r: c.r, ccw};
    const sw = arcSweep(arc);
    if (sw > 0.97 * Math.PI) {
      const pm = segPoint(arc, 0.5);
      out.push({...arc, x1: pm[0], y1: pm[1]}, {...arc, x0: pm[0], y0: pm[1]});
    } else {
      out.push(arc);
    }
    stretch = [p1];
    prevCircle = c;
    i = bestJ;
  }
  flushStretch();
  if (!closed) return out;
  // Start on the first circle when the loop start was projected onto it at the end of the last run.
  if (out.length >= 2) {
    const first = out[0], last = out[out.length - 1];
    if (first.kind == 'line' && segLength(first) < 0.06 && Math.hypot(last.x1 - first.x1, last.y1 - first.y1) < 1e-6) {
      out.shift();
    }
  }
  // Close the loop exactly (vertex 0 may have been projected onto a circle at the end of the last run).
  if (out.length > 0) {
    const first = out[0], last = out[out.length - 1];
    if (Math.hypot(last.x1 - first.x0, last.y1 - first.y0) > 1e-6) {
      out.push({kind: 'line', x0: last.x1, y0: last.y1, x1: first.x0, y1: first.y0});
    }
  }
  return out;
}

/**
 * Junction of two offset circles next to `near`: their intersection, or their tangent point when they only touch
 * (offset fillets stay tangent), or null for concentric circles.
 */
function circleJunction(c1: SnapCircle, c2: SnapCircle, near: Pt2): Pt2 | null {
  const dx = c2.cx - c1.cx, dy = c2.cy - c1.cy;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9) return null;
  const ux = dx / d, uy = dy / d;
  const a = (c1.r * c1.r - c2.r * c2.r + d * d) / (2 * d);
  const h2 = c1.r * c1.r - a * a;
  const cands: Pt2[] = [];
  if (h2 >= 0) {
    const h = Math.sqrt(h2);
    const mx = c1.cx + ux * a, my = c1.cy + uy * a;
    cands.push([mx - uy * h, my + ux * h], [mx + uy * h, my - ux * h]);
  } else {
    // Nearly tangent: the point on c1 along the line of centres (towards or away from c2)
    cands.push([c1.cx + ux * c1.r, c1.cy + uy * c1.r], [c1.cx - ux * c1.r, c1.cy - uy * c1.r]);
  }
  let best: Pt2 | null = null, bd = Infinity;
  for (const p of cands) {
    const dd = dist2(p, near);
    if (dd < bd) {
      bd = dd;
      best = p;
    }
  }
  return best;
}

/**
 * Fits arcs to an open stretch of a toolpath polyline; segments much longer than a neighbour (straight walls next
 * to arcs) are kept as lines so no arc can bridge a straight wall.
 */
function fitStretch(pts: Pt2[], allowed: Poly2[], tol = ARC_TOL): Path2DSegment[] {
  const n = pts.length;
  if (n < 2) return [];
  const L: number[] = [];
  for (let i = 0; i + 1 < n; i++) L.push(dist2(pts[i], pts[i + 1]));
  const out: Path2DSegment[] = [];
  let start = 0;
  const fitRange = (a: number, b: number) => {
    if (b - a >= 1) out.push(...fitSafeArcs2D(pts.slice(a, b + 1), false, allowed, tol));
  };
  for (let i = 0; i + 1 < n; i++) {
    // Compare with the longest of up to 4 neighbours on each side (arcs start and end with partial chords, and the
    // offset of a tessellated curve alternates source-chord offsets with short round-join chords).
    let left = i > 0 ? 0 : Infinity, right = i + 2 < n ? 0 : Infinity;
    for (let k = 1; k <= 4; k++) {
      if (i - k >= 0) left = Math.max(left, L[i - k]);
      if (i + k < n - 1) right = Math.max(right, L[i + k]);
    }
    if (L[i] > 0.2 && (L[i] > 3 * left || L[i] > 3 * right)) {
      fitRange(start, i);
      out.push({kind: 'line', x0: pts[i][0], y0: pts[i][1], x1: pts[i + 1][0], y1: pts[i + 1][1]});
      start = i + 1;
    }
  }
  fitRange(start, n - 1);
  return out;
}

/**
 * Re-aims an open path's end extension (a line into air, see `extendEnd`) along the exact tangent of the arc it
 * continues, so the path enters and leaves tangentially; keeps the original line when the tangent ray is blocked.
 */
function retangentEnd(
  segs: Path2DSegment[], atHead: boolean, extendEnd: (a: Pt2, b: Pt2) => Pt2 | null,
): void {
  const k = atHead ? 0 : segs.length - 1;
  const line = segs[k], arc = segs[atHead ? 1 : segs.length - 2];
  if (line.kind != 'line' || arc.kind != 'arc') return;
  const b: Pt2 = atHead ? [arc.x0, arc.y0] : [arc.x1, arc.y1];
  const joined: Pt2 = atHead ? [line.x1, line.y1] : [line.x0, line.y0];
  if (dist2(b, joined) > 1e-6) return;
  const rx = (b[0] - arc.cx) / arc.r, ry = (b[1] - arc.cy) / arc.r;
  const t: Pt2 = arc.ccw ? [-ry, rx] : [ry, -rx];
  const sgn = atHead ? -1 : 1;
  const q = extendEnd([b[0] - sgn * t[0], b[1] - sgn * t[1]], b);
  if (!q) return;
  segs[k] = atHead
    ? {kind: 'line', x0: q[0], y0: q[1], x1: b[0], y1: b[1]}
    : {kind: 'line', x0: b[0], y0: b[1], x1: q[0], y1: q[1]};
}

/** Merges consecutive collinear line segments. */
function mergeCollinear(segs: Path2DSegment[]): Path2DSegment[] {
  const out: Path2DSegment[] = [];
  for (const s of segs) {
    const prev = out[out.length - 1];
    if (prev && prev.kind == 'line' && s.kind == 'line') {
      const dev = distPointToSegment2D(prev.x1, prev.y1, prev.x0, prev.y0, s.x1, s.y1);
      const fwd = (prev.x1 - prev.x0) * (s.x1 - s.x0) + (prev.y1 - prev.y0) * (s.y1 - s.y0) > 0;
      if (dev < 1e-4 && fwd) {
        out[out.length - 1] = {kind: 'line', x0: prev.x0, y0: prev.y0, x1: s.x1, y1: s.y1};
        continue;
      }
    }
    out.push(s);
  }
  return out;
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native TypeScript/WASM `contour` (profile) G-code ([R115], [R116], [R132], [R159], [R350], [E52], [E53]).
 */
export async function generateNativeContour(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpResult => ({ok: false, opId: op.id, name: op.name, type: op.type, error});

  // 1. Tool & parameters ([R115]: any tool with a known diameter, like buildContourRequests)
  const toolDia = Number(tool?.diameterMm ?? 0);
  if (!(toolDia > 0) || !isFinite(toolDia)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const R = toolDia / 2;
  const leaveRaw = op.stockToLeaveMm != undefined ? Number(op.stockToLeaveMm) : 0;
  const leave = isFinite(leaveRaw) && leaveRaw >= 0 ? leaveRaw : 0;
  const rOff = R + leave;
  const side: Side = String(op.side || 'outside').toLowerCase() == 'inside' ? 'inside' : 'outside';
  const climb = String(op.cutDirection || 'climb').toLowerCase() != 'conventional';
  const keepToolDown = op.keepToolDown !== false;
  const keepDownDist = KEEP_TOOL_DOWN_FACTOR * toolDia;
  const spindleRpm = Math.max(100, Math.round(Number(op.spindleRpm) || 12000));
  const cutFeed = Number(op.feedMmPerMin) > 0 ? Number(op.feedMmPerMin) : 800;
  const plungeFeed = Math.max(cutFeed / 3, 50);
  const stepdown = Number(op.stepdownMm) > 0 ? Number(op.stepdownMm) : toolDia;

  // 2. Targets
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const faceById = new Map(workFaces.map(f => [f.id, f]));
  const edgeById = new Map(workEdges.map(e => [e.id, e]));
  const selectedFaces = [...new Set((op.faceIds ?? []).map(Number))]
    .map(id => faceById.get(id))
    .filter((f): f is WorkFaceInfo => f != undefined);
  const selectedEdges = resolveOpEdges(workEdges, op.edgeFaces ?? []);
  if ((op.edgeFaces?.length ?? 0) > 0 && selectedEdges.length == 0 && selectedFaces.length == 0) {
    return fail('None of the targeted edges were found in the model.');
  }
  if ((op.faceIds?.length ?? 0) > 0 && selectedFaces.length == 0 && selectedEdges.length == 0) {
    return fail('None of the targeted faces were found in the model.');
  }

  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  const modelBottom = setup.workModelBounds.min[2];
  const wasm = await loadManifold();

  let floor: FloorInfo | null = null;
  let mode: Mode;
  if (selectedEdges.length > 0) {
    mode = 'edges';
  } else if (selectedFaces.length > 0) {
    floor = side == 'inside' ? detectPocketFloor(wasm, selectedFaces, setup, faceById, edgeById) : null;
    mode = floor ? 'pocketFloor' : 'faces';
  } else {
    mode = 'model';
  }

  // 3. Depths & Z levels
  const {startZ, finalZ, targetZMin, refTop: depthRef} = computeDepths(op, setup, floor, selectedFaces, selectedEdges, stepdown);
  // a setup starting from a starting solid steps from the depth reference, not the (turned) stock
  // box top, so the passes are the ones the depth and stepdown ask for ([R210])
  const anchored = !!input.startSolid && depthRef != undefined && depthRef < startZ - 1e-6;
  let levels = anchored ? anchoredZLevels(startZ, depthRef!, finalZ, stepdown) : zLevels(startZ, finalZ, stepdown);
  const topRef = Math.max(stockTop, modelTop);
  const startEff = Math.min(startZ, topRef);
  const safeZ = Math.max(stockTop, startEff) + 5.0;
  const clearZ = Math.max(stockTop, startEff) + 1.0;
  const rampTopFirst = Math.min(startEff, stockTop);
  const notes: string[] = [];

  // Known air: outside the stock outline or inside a tube bore (constant over Z).
  const {min: sMin, max: sMax} = setup.workStockBounds;
  const shape = String(setup.stockShape || 'box').toLowerCase();
  const round = shape == 'cylinder' || shape == 'tube';
  const scx = 0.5 * (sMin[0] + sMax[0]), scy = 0.5 * (sMin[1] + sMax[1]);
  const stockR = 0.5 * Math.max(sMax[0] - sMin[0], sMax[1] - sMin[1]);
  const boreR = shape == 'tube' && setup.stockInnerDiameterMm && setup.stockInnerDiameterMm > 0
    ? setup.stockInnerDiameterMm / 2
    : 0;
  const stockAir = (x: number, y: number): boolean => {
    if (round) {
      const d = Math.hypot(x - scx, y - scy);
      return d >= stockR + R - AIR_TOL || (boreR > 0 && d <= boreR - R + AIR_TOL);
    }
    const dx = Math.max(sMin[0] - x, 0, x - sMax[0]);
    const dy = Math.max(sMin[1] - y, 0, y - sMax[1]);
    return Math.hypot(dx, dy) >= R - AIR_TOL;
  };

  const mesh = buildWorkMesh(model, setup);
  const owned: CrossSection[] = [];
  const own = (cs: CrossSection): CrossSection => {
    owned.push(cs);
    return cs;
  };

  try {
    // 4. Target regions (filled outlines: perimeters only, inner holes not profiled) and open chains
    const targets: Array<{ region: CrossSection, side: Side }> = [];
    let silhouette: CrossSection | null = null;
    const holesOnly = mode == 'model' && side == 'inside';
    const openChains: Array<{ pts: Pt2[], airLeft: boolean, smooth: boolean[] }> = [];
    const sliceCache = new Map<number, Poly2[]>();
    const sliceAt = (z: number): Poly2[] => {
      const k = Math.round(z * 1000);
      let p = sliceCache.get(k);
      if (!p) {
        p = sliceWorkMeshAtZ(model, setup, z);
        sliceCache.set(k, p);
      }
      return p;
    };
    const filled = (polys: Poly2[]): CrossSection | null => {
      const outer = polys.filter(p => polyArea(p) > 0);
      if (outer.length == 0) return null;
      const cs = crossSectionFromPolys(wasm, outer, 'Positive');
      if (cs.isEmpty()) {
        cs.delete();
        return null;
      }
      return own(cs);
    };

    if (mode == 'model') {
      silhouette = own(exactShadowCS(wasm, mesh, model, setup, mesh.zMin - 1, mesh.zMax + 1));
      const polys = crossSectionToPolys(silhouette);
      if (holesOnly) {
        // Inside without targets: each through-hole of the part silhouette, profiled from inside.
        for (const h of polys.filter(p => polyArea(p) < 0)) {
          const cs = filled([[...h].reverse()]);
          if (cs) targets.push({region: cs, side: 'inside'});
        }
        notes.push('Inside contour without target faces or edges finishes the part\'s through-holes only.');
      } else {
        const cs = filled(polys);
        if (cs) targets.push({region: cs, side: 'outside'});
      }
    } else if (mode == 'pocketFloor' && floor) {
      const raw = buildInsideClearableCS(
        wasm, model, setup, workEdges, faceById, floor.floorFaces, [], [], true, startZ, finalZ,
      );
      if (raw && !raw.isEmpty()) {
        const comps = raw.decompose();
        const outer: Poly2[] = [];
        for (const c of comps) {
          if (c.area() > MIN_REGION_AREA) outer.push(...crossSectionToPolys(c));
          c.delete();
        }
        const cs = filled(outer);
        if (cs) targets.push({region: cs, side: 'inside'});
      }
      raw?.delete();
    } else {
      const facePolys: Poly2[] = [];
      const lines: Pt2[][] = [];
      /** Whether each line follows a curved (tessellated) edge or wall, i.e. its interior vertices are smooth. */
      const lineCurved: boolean[] = [];
      const lineAir: Array<(dir: Pt2) => boolean | null> = [];
      if (mode == 'edges') {
        for (const e of selectedEdges) {
          let pl = dedupePolyline(e.points.map(p => [p[0], p[1]] as Pt2));
          if (pl.length < 2 || polylineLength(pl, false) < 1e-3) continue;
          pl = resampleExactCircle(e, pl);
          lines.push(pl);
          lineCurved.push(e.kind != 'straight');
          lineAir.push((dir: Pt2) => {
            for (const fid of e.faceIds) {
              const f = faceById.get(fid);
              if (f && f.planar && f.normal && isVerticalWall(f)) {
                return dir[0] * f.normal[1] - dir[1] * f.normal[0] > 0;
              }
            }
            const mp = pl[Math.floor(pl.length / 2)];
            return airLeftBySlices(sliceAt, mp, dir, 0.5 * (e.bounds.min[2] + e.bounds.max[2]), modelBottom);
          });
        }
      } else {
        for (const f of selectedFaces) {
          if (isVerticalWall(f)) {
            const tr = wallTrace(f, setup);
            if (!tr) continue;
            lines.push(tr.pts);
            lineCurved.push(!f.planar);
            const air = tr.airDir;
            lineAir.push((dir: Pt2) => dir[0] * air[1] - dir[1] * air[0] > 0);
          } else {
            const cs = faceToCrossSection2D(wasm, f, setup);
            facePolys.push(...crossSectionToPolys(cs));
            cs.delete();
          }
        }
        // Faces are handled collectively: the union of their outlines.
        const cs = filled(facePolys);
        if (cs) targets.push({region: cs, side});
      }
      const chains = chainPolylines(lines);
      // Each closed edge / wall loop is its own filled target region (one envelope per wire).
      for (const c of chains) {
        if (!c.closed || c.pts.length < 3) continue;
        const ring = polyArea(c.pts) > 0 ? c.pts : [...c.pts].reverse();
        const cs = filled([ring]);
        if (cs) targets.push({region: cs, side});
      }
      for (const c of chains) {
        if (c.closed) continue;
        let left = 0, right = 0;
        c.src.forEach((si, k) => {
          const pl = lines[si];
          const mid = Math.max(0, Math.floor((pl.length - 1) / 2));
          const a = pl[mid], b = pl[Math.min(pl.length - 1, mid + 1)];
          const L = dist2(a, b);
          if (L < 1e-9) return;
          let dir: Pt2 = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
          if (c.rev[k]) dir = [-dir[0], -dir[1]];
          const v = lineAir[si](dir);
          const w = polylineLength(pl, false);
          if (v === true) left += w;
          else if (v === false) right += w;
        });
        if (left == 0 && right == 0) {
          return fail('Could not find the open side of the selected open edge chain (select edges between a top face and a wall).');
        }
        // interior vertices of curved sources are smooth; junctions between sources are corners
        const smooth: boolean[] = [];
        c.src.forEach((si, k) => {
          const m = lines[si].length;
          if (k == 0) smooth.push(false);
          for (let j = 1; j < m - 1; j++) smooth.push(lineCurved[si]);
          smooth.push(false);
        });
        openChains.push({pts: c.pts, airLeft: left >= right, smooth: smooth.length == c.pts.length ? smooth : []});
      }
    }

    // 5. Obstacle S: exact shadow of all part solid above the final depth
    const sLo = finalZ + FLOOR_EPS;
    const sHi = Math.max(startZ, topRef) + 0.05;
    const S = silhouette && sLo <= mesh.zMin + 1e-6
      ? silhouette
      : own(exactShadowCS(wasm, mesh, model, setup, sLo, sHi));
    const sRings = new RingSet(crossSectionToPolys(S));

    // 6. Allowed tool-centre region A of each target and the profiled loops
    const segsR = circleSegments(rOff);
    const loopPasses: LoopPass[] = [];
    for (const tg of targets) {
      let A: CrossSection;
      if (tg.side == 'outside') {
        const O = own(tg.region.add(S));
        const Oo = own(O.offset(rOff, 'Round', 2, segsR));
        const bb = Oo.bounds();
        const M = 2 * toolDia + 10;
        const box = own(crossSectionFromPolys(wasm, [[
          [bb.min[0] - M, bb.min[1] - M], [bb.max[0] + M, bb.min[1] - M],
          [bb.max[0] + M, bb.max[1] + M], [bb.min[0] - M, bb.max[1] + M],
        ]], 'Positive'));
        A = own(box.subtract(Oo));
      } else {
        const TS = own(tg.region.subtract(S));
        A = own(TS.offset(-rOff, 'Round', 2, segsR));
      }
      const aRings = new RingSet(crossSectionToPolys(A));
      const marked = markLoops(crossSectionToPolys(tg.region), aRings, tg.side == 'outside', rOff, toolDia);
      aRings.rings.forEach((ring, i) => {
        if (!marked[i]) return;
        const len = polylineLength(ring, true);
        if (len < MIN_LOOP_LENGTH || Math.abs(polyArea(ring)) < 1e-4) return;
        const bb = ringBBox(ring);
        const dup = loopPasses.some(lp => Math.abs(polylineLength(lp.ring, true) - len) < 1e-3
          && Math.abs(lp.bb.minX - bb.minX) < 1e-3 && Math.abs(lp.bb.minY - bb.minY) < 1e-3
          && Math.abs(lp.bb.maxX - bb.maxX) < 1e-3 && Math.abs(lp.bb.maxY - bb.maxY) < 1e-3);
        if (dup) return;
        loopPasses.push({
          kind: 'loop', ring, cutRing: climb ? ring : [...ring].reverse(), allowed: aRings, bb, lastS: 0, lastZ: null,
        });
      });
    }

    // Open chains: offset to the air side, clipped clear of the part
    const openPasses: OpenPass[] = [];
    // Analytic circles of the model (circular edges whose axis is the work Z after the setup transform) for exact
    // G2/G3 snapping: the tool centre runs on R ± (toolR + leave) about the exact centre ([R350]).
    const circles: CircleFeature[] = [];
    const circleKeys = new Set<string>();
    for (const e of workEdges) {
      if (e.kind != 'circular' || !e.center || !e.radius || !e.axis || !isVerticalHoleAxis(e.axis)) continue;
      const key = `${Math.round(e.center[0] * 1000)},${Math.round(e.center[1] * 1000)},${Math.round(e.radius * 1000)}`;
      if (circleKeys.has(key)) continue;
      circleKeys.add(key);
      let sag = 0;
      for (let i = 0; i + 1 < e.points.length; i++) {
        const L = Math.hypot(e.points[i + 1][0] - e.points[i][0], e.points[i + 1][1] - e.points[i][1]);
        sag = Math.max(sag, e.radius - Math.sqrt(Math.max(0, e.radius * e.radius - 0.25 * L * L)));
      }
      circles.push({cx: e.center[0], cy: e.center[1], r: e.radius, tol: Math.min(0.15, Math.max(0.02, 1.5 * sag + 0.01))});
    }
    const snapCircles = offsetSnapCircles(circles, rOff);
    // Arc-fit tolerance of the remaining curves (B-splines, ellipses, tilted circles): their tessellation sag.
    const fitEdges = mode == 'edges'
      ? selectedEdges
      : mode == 'model'
        ? workEdges
        : [...new Set([...selectedFaces, ...(floor?.floorFaces ?? [])].flatMap(f => f.edgeIds))]
          .map(id => edgeById.get(id)).filter((e): e is WorkEdgeInfo => e != undefined);
    const fitTol = curveFitTol(fitEdges);
    if (openChains.length > 0) {
      const F = own(S.offset(Math.max(0.001, rOff - AIR_TOL), 'Round', 2, segsR));
      const fRings = new RingSet(crossSectionToPolys(F));
      const fb = F.bounds();
      const M = 2 * toolDia + 20;
      const big: Poly2 = [
        [Math.min(fb.min[0], -1e4) - M, Math.min(fb.min[1], -1e4) - M], [Math.max(fb.max[0], 1e4) + M, Math.min(fb.min[1], -1e4) - M],
        [Math.max(fb.max[0], 1e4) + M, Math.max(fb.max[1], 1e4) + M], [Math.min(fb.min[0], -1e4) - M, Math.max(fb.max[1], 1e4) + M],
      ];
      const allowedOpen = [big, ...fRings.rings];
      // Open edges usually end where the wall meets the stock side: extend the offset path along its end
      // tangents until the whole cutter is outside the stock, so it enters and leaves in air ([R115]).
      const extendEnd = (a: Pt2, b: Pt2): Pt2 | null => {
        const L = dist2(a, b);
        if (L < 1e-9) return null;
        const u: Pt2 = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
        const step = Math.max(0.1, Math.min(0.25, R / 4));
        for (let t = step; t <= 2 * toolDia + 10; t += step) {
          const q: Pt2 = [b[0] + u[0] * t, b[1] + u[1] * t];
          if (fRings.contains(q[0], q[1])) return null;   // the part is in the way: keep the edge end
          if (stockAir(q[0], q[1])) return t <= step + 1e-9 && stockAir(b[0], b[1]) ? null : q;
        }
        return null;
      };
      for (const ch of openChains) {
        // climb: material on the right, i.e. air on the left of travel
        const fwd = ch.airLeft == climb;
        const pts = fwd ? ch.pts : [...ch.pts].reverse();
        const off = offsetOpenPolyline(pts, rOff, climb, fwd ? ch.smooth : [...ch.smooth].reverse());
        let head: Pt2 | null = null, tail: Pt2 | null = null;
        if (off.length >= 2) {
          head = extendEnd(off[1], off[0]);
          tail = extendEnd(off[off.length - 2], off[off.length - 1]);
          if (head) off.unshift(head);
          if (tail) off.push(tail);
        }
        // Re-join pieces split by a sliver where a polyline chord grazes the clearance band: the bridge is
        // kept when it stays within the gouge tolerance of the part (no gouge deeper than AIR_TOL).
        const rawPieces = clipPolylineOutside(off, fRings);
        const pieces: Pt2[][] = [];
        const bridgeOK = (a: Pt2, b: Pt2): boolean => {
          const L = dist2(a, b);
          if (L > toolDia) return false;
          const k = Math.max(2, Math.ceil(L / 0.05));
          for (let j = 0; j <= k; j++) {
            const x = a[0] + ((b[0] - a[0]) * j) / k, y = a[1] + ((b[1] - a[1]) * j) / k;
            if (sRings.contains(x, y) || sRings.dist(x, y) < rOff - 2 * AIR_TOL) return false;
          }
          return true;
        };
        for (const pc of rawPieces) {
          const prev = pieces[pieces.length - 1];
          if (prev && bridgeOK(prev[prev.length - 1], pc[0])) prev.push(...pc);
          else pieces.push([...pc]);
        }
        for (const piece of pieces) {
          if (polylineLength(piece, false) < 0.1) continue;
          const segs = mergeCollinear(snapRingToCircles(piece, snapCircles, allowedOpen, false, fitTol));
          // The end extensions leave along the exact tangent of the arc they continue.
          if (head && segs.length >= 2 && dist2(piece[0], head) < 1e-9) retangentEnd(segs, true, extendEnd);
          if (tail && segs.length >= 2 && dist2(piece[piece.length - 1], tail) < 1e-9) retangentEnd(segs, false, extendEnd);
          const path = makeSegPath(segs.length > 0 ? segs : fitArcs2D(piece, false, fitTol), false);
          if (path.length < 0.1) continue;
          // The polyline (entry point, cut registration) starts and ends where the exact path does.
          const ps = path.segs[0], pe = path.segs[path.segs.length - 1];
          const ptsOut: Pt2[] = [[ps.x0, ps.y0], ...piece.slice(1, -1), [pe.x1, pe.y1]];
          openPasses.push({kind: 'open', pts: ptsOut, path, lastZ: null});
        }
      }
    }

    if (loopPasses.length == 0 && openPasses.length == 0) {
      if (holesOnly) {
        return fail(`Inside contour without target faces or edges finishes the part's through-holes, but none fits Tool T${tool.number} (Ø${toolDia.toFixed(2)} mm).`);
      }
      if (targets.length == 0 && openChains.length == 0) {
        return fail('The contour target has no usable outline (select horizontal faces, walls or edge loops).');
      }
      return fail(
        `Tool T${tool.number} (Ø${toolDia.toFixed(2)} mm) with ${leave.toFixed(2)} mm stock to leave does not fit the contour target, `
        + `or the target is covered by part material above Z${fmt(finalZ)}.`,
      );
    }

    // 6a. Starting solid: levels at or above its highest point within reach of the passes cut nothing ([R210])
    if (anchored && levels.length > 1) {
      const paths = [
        ...loopPasses.map(lp => ({pts: lp.ring as Array<[number, number]>, closed: true})),
        ...openPasses.map(opp => ({pts: opp.pts as Array<[number, number]>, closed: false})),
      ];
      const matTop = paths.length > 0 ? solidTopNear(input.startSolid!, paths, R) : Infinity;
      const kept = levels.filter((z, i) => i == levels.length - 1 || z < matTop - 1e-4);
      if (kept.length < levels.length) levels = kept;
    }

    // 6b. Air-Z skip for intermediate upper Z levels already 100% cleared by prior ops (e.g. top face).
    // Never clip contour loops or skip the final Z level so finish walls & spring passes stay continuous.
    let emittedLevels = levels;
    let rampTopEff = rampTopFirst;
    if (op.restMachining !== false && input.ipw != null && !input.ipw.isEmpty() && levels.length > 1) {
      const bandParts: CrossSection[] = [];
      const bandSegs = circleSegments(R);
      try {
        for (const lp of loopPasses) {
          const fill = crossSectionFromPolys(wasm, [ensureCcw(lp.ring)], 'Positive');
          if (!fill.isEmpty()) {
            const outer = fill.offset(R, 'Round', 2, bandSegs);
            const inner = fill.offset(-R, 'Round', 2, bandSegs);
            const band = inner.isEmpty() ? outer.translate(0, 0) : outer.subtract(inner);
            outer.delete();
            inner.delete();
            if (!band.isEmpty()) bandParts.push(band);
            else band.delete();
          }
          fill.delete();
        }
        if (openPasses.length > 0) {
          const openPolys: Poly2[] = [];
          for (const opPass of openPasses) {
            for (let i = 0; i + 1 < opPass.pts.length; i++) {
              openPolys.push(stadiumPoly(opPass.pts[i][0], opPass.pts[i][1], opPass.pts[i + 1][0], opPass.pts[i + 1][1], R));
            }
          }
          if (openPolys.length > 0) {
            const ob = unionSweepPolys(wasm, openPolys);
            if (!ob.isEmpty()) bandParts.push(ob);
            else ob.delete();
          }
        }
        if (bandParts.length > 0) {
          const fullBand = bandParts.length == 1 ? bandParts[0].translate(0, 0) : unionCrossSections(wasm, bandParts);
          const stockOutline = crossSectionFromPolys(wasm, [stockOutlinePoly(setup, 0.02)], 'Positive');
          const borePoly = tubeBorePoly(setup, 0.02);
          let stockMat: CrossSection;
          if (borePoly) {
            const boreCS = crossSectionFromPolys(wasm, [borePoly], 'Positive');
            stockMat = stockOutline.subtract(boreCS);
            boreCS.delete();
            stockOutline.delete();
          } else {
            stockMat = stockOutline;
          }
          const contourStockBand = fullBand.intersect(stockMat);
          fullBand.delete();
          stockMat.delete();
          try {
            if (!contourStockBand.isEmpty()) {
              const kept: number[] = [];
              let lastSkippedZ: number | null = null;
              for (let i = 0; i < levels.length; i++) {
                const z = levels[i];
                // Always keep finalZ (never skip finish or spring passes!)
                if (i == levels.length - 1 || z <= finalZ + 1e-4) {
                  kept.push(z);
                  continue;
                }
                const priorCleared = input.ipw.clearedAtZ(z);
                if (!priorCleared) {
                  kept.push(z);
                  continue;
                }
                const uncut = contourStockBand.subtract(priorCleared);
                const uncutArea = uncut.isEmpty() ? 0 : uncut.area();
                uncut.delete();
                priorCleared.delete();
                if (uncutArea < 0.02) {
                  lastSkippedZ = z;
                } else {
                  kept.push(z);
                }
              }
              if (kept.length > 0) {
                emittedLevels = kept;
                if (lastSkippedZ != null && kept[0] < lastSkippedZ - 1e-4) {
                  rampTopEff = Math.min(rampTopFirst, lastSkippedZ);
                }
              }
            }
          } finally {
            contourStockBand.delete();
          }
        }
      } finally {
        for (const bp of bandParts) bp.delete();
      }
    }

    // 7. Emission (level by level, nearest pass first)
    const emitter = new ContourEmitter(safeZ, clearZ, cutFeed, plungeFeed);
    const cutPaths: Array<{ z: number, pts: Pt2[], closed: boolean, bb: BBox }> = [];
    const clearOfPart = (x: number, y: number) => !sRings.contains(x, y) && sRings.dist(x, y) >= R - AIR_TOL;
    const airAt = (x: number, y: number, z: number) => z >= stockTop - 1e-6 || stockAir(x, y);
    const nearCut = (x: number, y: number, z: number): boolean => {
      for (const cp of cutPaths) {
        if (cp.z > z + 1e-3 || bboxDist(cp.bb, x, y) > CUT_PATH_TOL) continue;
        if (distToPolyline(x, y, cp.pts, cp.closed) <= CUT_PATH_TOL) return true;
      }
      return false;
    };
    const linkOK = (from: Pt2, to: Pt2, z: number): boolean => {
      if (z >= topRef - 1e-6) return true;
      const L = dist2(from, to);
      const k = Math.max(1, Math.ceil(L / LINK_SAMPLE_MM));
      for (let j = 1; j <= k; j++) {
        const x = from[0] + ((to[0] - from[0]) * j) / k, y = from[1] + ((to[1] - from[1]) * j) / k;
        if (!((stockAir(x, y) && clearOfPart(x, y)) || nearCut(x, y, z))) return false;
      }
      return true;
    };
    const registerCut = (pts: Pt2[], closed: boolean, z: number) => {
      if (pts.length >= 2) cutPaths.push({z, pts, closed, bb: ringBBox(pts)});
    };
    // With a starting solid the plunge rapids to ENTRY_CLEARANCE above the higher of the plunge depth and
    // the solid's material within ENTRY_MARGIN beyond the tool at the entry (the real blank may be bigger
    // than the modelled one), not to the stock box top ([R211]); the post checks the same rule
    const entryClearance = (target: Pt2, zDescend: number): number => {
      if (!input.startSolid) return clearZ;
      const top = solidTopNear(input.startSolid, [{pts: [[round3(target[0]), round3(target[1])]], closed: false}],
          R + ENTRY_MARGIN);
      return Math.ceil((Math.max(zDescend, top) + ENTRY_CLEARANCE) * 1000) / 1000;
    };
    const goTo = (target: Pt2, zDescend: number) => {
      const cur: Pt2 = [emitter.x, emitter.y];
      if (
        keepToolDown && emitter.hasXY && emitter.z < safeZ - 0.5
        && dist2(cur, target) <= keepDownDist && linkOK(cur, target, emitter.z)
      ) {
        emitter.feedTo(target[0], target[1], emitter.z, cutFeed);
        return;
      }
      emitter.retract();
      emitter.rapidXY(target[0], target[1]);
      emitter.rapidDownToClearance(entryClearance(target, zDescend));
      emitter.feedZ(zDescend, plungeFeed);
    };
    const tanRamp = Math.tan((RAMP_ANGLE_DEG * Math.PI) / 180);
    let ramped = 0, leadIns = 0;

    const planLoop = (pass: LoopPass, z: number) => {
      const ring = pass.ring;
      const n = ring.length;
      const cur: Pt2 = [emitter.x, emitter.y];
      const inA = (x: number, y: number) => pass.allowed.contains(x, y) || pass.allowed.dist(x, y) <= ON_BOUNDARY_TOL;
      let entry: Entry | null = null;
      // a) plunge directly on the profile where the tool is in known air (checked for the deepest level, since the
      //    entry is reused on every level; profile vertices lie on the allowed region's boundary by construction)
      const airZ = Math.min(z, levels[levels.length - 1]);
      let bestD = Infinity;
      for (const v of ring) {
        if (!airAt(v[0], v[1], airZ)) continue;
        const d = dist2(v, cur);
        if (d < bestD) {
          bestD = d;
          entry = {kind: 'air', P: v};
        }
      }
      // b) plunge in known air next to the profile and lead in straight (≤ 2 tool diameters)
      if (!entry) {
        const stepT = Math.max(0.05, Math.min(0.25, R / 4));
        let best: { P: Pt2, Q: Pt2, t: number, d: number } | null = null;
        const tryCandidate = (P: Pt2, nrm: Pt2) => {
          for (let t = stepT; t <= keepDownDist + 1e-9; t += stepT) {
            if (best && t > best.t + 1e-9) return;
            const Q: Pt2 = [P[0] + nrm[0] * t, P[1] + nrm[1] * t];
            if (!stockAir(Q[0], Q[1])) continue;
            const k = Math.max(2, Math.ceil(t / 0.2));
            let ok = true;
            for (let j = 1; j <= k && ok; j++) {
              const x = P[0] + (nrm[0] * t * j) / k, y = P[1] + (nrm[1] * t * j) / k;
              ok = inA(x, y);
            }
            if (ok) {
              const d = dist2(Q, cur);
              if (!best || t < best.t - 1e-9 || (Math.abs(t - best.t) <= 1e-9 && d < best.d)) best = {P, Q, t, d};
            }
            return;
          }
        };
        for (let i = 0; i < n; i++) {
          const pv = ring[(i + n - 1) % n], v = ring[i], nx = ring[(i + 1) % n];
          const l0 = dist2(pv, v), l1 = dist2(v, nx);
          if (l0 < 1e-9 || l1 < 1e-9) continue;
          const n0: Pt2 = [-(v[1] - pv[1]) / l0, (v[0] - pv[0]) / l0];
          const n1: Pt2 = [-(nx[1] - v[1]) / l1, (nx[0] - v[0]) / l1];
          let bx = n0[0] + n1[0], by = n0[1] + n1[1];
          const bl = Math.hypot(bx, by);
          if (bl < 1e-9) continue;
          bx /= bl;
          by /= bl;
          tryCandidate(v, [bx, by]);
          if (l1 > 1.0) tryCandidate([0.5 * (v[0] + nx[0]), 0.5 * (v[1] + nx[1])], n1);
        }
        const b = best as { P: Pt2, Q: Pt2, t: number, d: number } | null;
        if (b) entry = {kind: 'lead', P: b.P, Q: b.Q};
      }
      // c) otherwise ramp along the profile, starting at the point nearest to the tool
      if (!entry) {
        let bi = 0, bd = Infinity;
        ring.forEach((v, i) => {
          const d = dist2(v, cur);
          if (d < bd) {
            bd = d;
            bi = i;
          }
        });
        entry = {kind: 'ramp', P: ring[bi]};
      }
      const chosen: Entry = entry;
      const rotated = rotateRingToPoint(pass.cutRing, chosen.P);
      const path = makeSegPath(loopSegments(rotated, pass.allowed.rings, circles, rOff, fitTol), true);
      const start: Pt2 = path.segs.length > 0 ? [path.segs[0].x0, path.segs[0].y0] : chosen.P;
      pass.path = path;
      pass.entry = chosen.kind == 'lead'
        ? {kind: 'lead', P: start, Q: chosen.Q}
        : chosen.kind == 'air' ? {kind: 'air', P: start} : {kind: 'ramp', P: start};
      pass.lastS = 0;
    };

    const startPointOf = (pass: LoopPass | OpenPass): Pt2 => {
      if (pass.kind == 'open') return pass.pts[0];
      if (!pass.entry || !pass.path) {
        const cur: Pt2 = [emitter.x, emitter.y];
        let best = pass.ring[0], bd = Infinity;
        for (const v of pass.ring) {
          const d = dist2(v, cur);
          if (d < bd) {
            bd = d;
            best = v;
          }
        }
        return best;
      }
      if (pass.entry.kind == 'lead') return pass.entry.Q;
      if (pass.entry.kind == 'air') return pass.entry.P;
      return pathPoint(pass.path, pass.lastS);
    };

    const emitLoop = (pass: LoopPass, z: number) => {
      if (!pass.entry || !pass.path) planLoop(pass, z);
      const path = pass.path!;
      const entry = pass.entry!;
      const L = path.length;
      if (L <= 1e-6) return;
      if (entry.kind != 'ramp') {
        const start = entry.kind == 'lead' ? entry.Q : entry.P;
        goTo(start, z);
        if (emitter.z > z + 1e-6) emitter.feedZ(z, plungeFeed); // plunge in known air
        if (entry.kind == 'lead') {
          emitter.feedTo(entry.P[0], entry.P[1], z, cutFeed);
          registerCut([entry.Q, entry.P], false, z);
          if (pass.lastZ == null) leadIns++;
        }
        emitter.pieces(loopPieces(path, 0, L), z, z);
        pass.lastS = 0;
      } else {
        const s0 = pass.lastS;
        goTo(pathPoint(path, s0), pass.lastZ ?? rampTopEff);
        const zFrom = emitter.z;
        let s = s0;
        if (zFrom > z + 1e-6) {
          const rampLen = Math.min((zFrom - z) / tanRamp, MAX_RAMP_LAPS * L);
          emitter.pieces(loopPieces(path, s0, rampLen), zFrom, z);
          s = s0 + rampLen;
          ramped++;
        } else if (zFrom < z - 1e-6) {
          emitter.feedZ(z, plungeFeed);
        }
        emitter.pieces(loopPieces(path, s, L), z, z);
        pass.lastS = ((s % L) + L) % L;
      }
      registerCut(pass.ring, true, z);
      pass.lastZ = z;
      if (!keepToolDown) emitter.retract();
    };

    const emitOpen = (pass: OpenPass, z: number) => {
      const path = pass.path;
      const L = path.length;
      const p0 = pass.pts[0];
      if (airAt(p0[0], p0[1], z) && clearOfPart(p0[0], p0[1])) {
        goTo(p0, z);
        if (emitter.z > z + 1e-6) emitter.feedZ(z, plungeFeed);
      } else {
        goTo(p0, pass.lastZ ?? rampTopEff);
        const zFrom = emitter.z;
        if (zFrom > z + 1e-6) {
          // Ramp back and forth along the start of the open path
          const Lr = (zFrom - z) / tanRamp;
          const d = Math.min(L, Math.max(0.5 * Lr, 0.2));
          const m = Math.min(MAX_RAMP_LAPS, Math.max(1, Math.ceil(Lr / (2 * d))));
          const dz = (zFrom - z) / (2 * m);
          let zc = zFrom;
          for (let k = 0; k < m; k++) {
            emitter.pieces(forwardPieces(path, 0, d), zc, zc - dz);
            zc -= dz;
            emitter.pieces(forwardPieces(path, 0, d).reverse().map(reverseSegment), zc, k == m - 1 ? z : zc - dz);
            zc -= dz;
          }
          ramped++;
        }
      }
      emitter.pieces(forwardPieces(path, 0, L), z, z);
      registerCut(pass.pts, false, z);
      pass.lastZ = z;
      if (!keepToolDown) emitter.retract();
    };

    const allPasses: Array<LoopPass | OpenPass> = [...loopPasses, ...openPasses];
    for (const z of emittedLevels) {
      const pending = [...allPasses];
      while (pending.length > 0) {
        let bi = 0, bd = Infinity;
        const cur: Pt2 = [emitter.x, emitter.y];
        pending.forEach((p, i) => {
          const d = emitter.hasXY ? dist2(startPointOf(p), cur) : i;
          if (d < bd) {
            bd = d;
            bi = i;
          }
        });
        const pass = pending.splice(bi, 1)[0];
        if (pass.kind == 'loop') emitLoop(pass, z);
        else emitOpen(pass, z);
      }
    }
    emitter.retract();

    const gcodeLines = emitter.lines;
    const parts = [
      `${side == 'inside' ? 'Inside' : 'Outside'} contour: ${loopPasses.length} loop(s)`
      + (openPasses.length > 0 ? ` + ${openPasses.length} open path(s)` : '')
      + ` × ${emittedLevels.length} level(s) to Z${fmt(finalZ)}`,
    ];
    if (leadIns > 0) parts.push(`${leadIns} air lead-in(s)`);
    if (ramped > 0) parts.push(`${ramped} ramped entr${ramped == 1 ? 'y' : 'ies'}`);
    const message = [parts.join(', ') + '.', ...notes].join(' ');
    const verify: NativeVerifyMeta | undefined = targetZMin != undefined ? {targetZMin} : undefined;
    return {
      ok: true,
      opId: op.id,
      name: op.name,
      type: op.type,
      toolNumber: tool.number,
      spindleRpm,
      gcodeLines,
      moves: countMotionMoves(gcodeLines),
      cycleTime: estimateLinesCycleTime(gcodeLines),
      message,
      ...(verify ? {verify} : {}),
    };
  } finally {
    for (const cs of owned) cs.delete();
  }
}

/**
 * Marks the boundary rings of the allowed region reached from the target boundary on the cut side: from samples
 * on `sampleRings` (Clipper orientation, region on the left), march along the cut-side normal from `rOff` up to
 * `rOff + D + 1` until entering the allowed region (or touching its boundary); the nearest ring is profiled.
 */
function markLoops(sampleRings: Poly2[], allowed: RingSet, cutOutward: boolean, rOff: number, toolDia: number): boolean[] {
  const marked = allowed.rings.map(() => false);
  if (allowed.rings.length == 0) return marked;
  const h = Math.max(0.2, Math.min(1.0, rOff / 2));
  const maxD = rOff + toolDia + 1;
  const stepD = Math.max(0.05, Math.min(0.25, rOff / 8));
  for (const ring of sampleRings) {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i], b = ring[(i + 1) % n];
      const L = dist2(a, b);
      if (L < 1e-6) continue;
      let nx = -(b[1] - a[1]) / L, ny = (b[0] - a[0]) / L;
      if (cutOutward) {
        nx = -nx;
        ny = -ny;
      }
      const k = Math.max(1, Math.ceil(L / h));
      for (let j = 0; j < k; j++) {
        const t = (j + 0.5) / k;
        const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
        for (let d = rOff; d <= maxD + 1e-9; d += stepD) {
          const qx = px + nx * d, qy = py + ny * d;
          const near = allowed.nearest(qx, qy);
          if (near.i >= 0 && (near.d <= 0.05 || allowed.contains(qx, qy))) {
            marked[near.i] = true;
            break;
          }
        }
      }
    }
  }
  return marked;
}
