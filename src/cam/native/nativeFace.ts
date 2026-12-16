/**
 * Native TypeScript + manifold-3d (Clipper2) facing operation (`face`, [R147], [E78], [R132], [R159]).
 *
 * Port of `build_face_op` in `scripts/touchnc_cam.py` (FreeCAD `Path.Op.MillFace`):
 * - tools: `FLAT`, `BULL`, `FACE` or untyped tools of known diameter (everything else is refused);
 * - targets: horizontal up-facing planar `faceIds` (faced from the stock top down to their Z) or, with
 *   no `faceIds`, the whole stock top (down to the model top); `depthMm` overrides the final depth
 *   (matching the step height from the model top when facing a lower shelf) and axial
 *   `stockToLeaveMm` raises it;
 * - region: the target faces' outer outlines (or the box / round stock outline) grown by `R + 0.2 mm`,
 *   minus the XY shadow of the part solid above the final Z (raised bosses and walls, sliced at the
 *   vertex Z bands like FreeCAD's `raised_slices`), minus the empty centre of a `tube` stock's bore
 *   (with FreeCAD's fallback when that leaves nothing to cut); the tool centre stays `R` inside it;
 * - pattern: `ZigZag` rows (angle 0, `stepoverPercent` default 60 %) when clear of islands, concentric
 *   `Offset` rings when raised areas or the tube skip shape the region; `cutDirection` picks climb or
 *   conventional (ZigZag: the first row, the rows alternating after it; Offset: every ring by its
 *   uncut side, rings along raised walls keeping the wall on the cutter's right for climb); `side` is
 *   ignored;
 * - links ([R132]): with `keepToolDown` (default) links shorter than 2 tool diameters stay at depth
 *   when they run over already-faced area or air, longer or blocked links retract to the safe height;
 *   `keepToolDown: false` retracts after every pass. Each level is entered from the air beside the
 *   stock when possible, else through already-faced area, else on a shallow ramp along the first pass.
 */
import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  circlePoly, countMotionMoves, crossSectionToPolys, distPointToPolys, ensureCcw, estimateLinesCycleTime,
  getWorkFaces, isHorizontalPlane, loadManifold, NativeOpInput, NativeOpResult, Path2DSegment, Poly2, polyArea, Pt2,
  sliceWorkMeshAtZ, stockOutlinePoly, toWorkPoint, tubeBorePoly, unionCrossSections, WorkFaceInfo,
} from './nativeCamCommon';
import {
  AdaptiveGCodeEmitter, BBox2, cleanPolyline, closestPointOnPolys, pointInPolysFast, polysBBox,
} from './nativeAdaptive';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

/** Tool types a `face` operation accepts ([R147]); `''` is an untyped tool (treated as FLAT). */
const FACE_TOOL_TYPES = new Set(['', 'FLAT', 'BULL', 'FACE']);
/** Default stepover in % of the tool diameter (FreeCAD `FACE_DEFAULT_STEPOVER`). */
export const FACE_DEFAULT_STEPOVER = 60;
/** Links shorter than this many tool diameters may stay at depth ([R132], `KEEP_TOOL_DOWN_FACTOR`). */
const KEEP_TOOL_DOWN_FACTOR = 2.0;
/** The face region grows by `R + REGION_EXTRA` so open edges and corners clear completely. */
const REGION_EXTRA = 0.2;
/** Part solid more than this above the final Z is a raised area the cutter must avoid. */
const RAISED_TOL = 0.05;
/** Region pieces smaller than this (mm²) are dropped, like FreeCAD's `f.Area > 0.1` filter. */
const MIN_REGION_AREA = 0.1;
/** The tube bore skip disk is only used when its radius exceeds this (mm). */
const TUBE_SKIP_MIN_R = 2.0;
/** Ramp angle of the fallback entry when no air or faced area is reachable. */
const RAMP_ANGLE_DEG = 5.0;
const ARC_TOL = 0.015;
/** Longest arc emitted as one G2/G3 (rings are split into several arcs). */
const MAX_ARC_SWEEP = Math.PI * 0.94;
/** Max vertices examined per arc run (bounds the fitting cost). */
const MAX_ARC_RUN = 600;
/** Tool centres whose disc overlaps uncut material by at most this much count as cleared (mm). */
const CLEAR_TOL = 0.05;
/** Preferred clearance between a plunge in the air and the stock (mm). */
const AIR_MARGIN = 0.5;
/** Consecutive passes closer than this many stepovers are linked by a direct feed at depth. */
const ADJ_STEP_FACTOR = 1.5;
const MAX_RINGS = 4000;
const MAX_ROWS = 20000;
/** Most horizontal slices taken for the raised-area shadow. */
const MAX_RAISED_SLICES = 160;

interface ClearedSet {
  polys: Poly2[]
  bbox: BBox2
}

/** Tool centres whose disc is wholly in air or already-faced area. */
interface ClearedSets {
  /** Where the tool may travel at depth (it may touch, never cut into, raised walls). */
  link: ClearedSet
  /** Where the tool may plunge (also keeps a margin from raised walls). */
  plunge: ClearedSet
}

interface FacePath {
  /** Tool-centre polyline; closed rings start (and end) at `pts[0]` without repeating it. */
  pts: Pt2[]
  closed: boolean
  segs: Path2DSegment[]
}

/** How the tool gets to the start of a path at the level's depth. */
type FaceEntry =
  /** Feed straight from the previous path end (stepover move or link over faced area). */
  | { kind: 'direct' }
  /** Feed at depth to a faced point `via` near the start, then into the start. */
  | { kind: 'staged', via: Pt2 }
  /** Retract, plunge in air or faced area at `via`, then feed into the start. */
  | { kind: 'plunge', via: Pt2 }
  /** Retract and ramp down along the path itself (no air or faced area within reach). */
  | { kind: 'ramp' };

interface FacePlan {
  paths: FacePath[]
  entries: FaceEntry[]
  /** Tool centres that are clear (air or faced area) once the whole level has been cut. */
  endCleared: ClearedSet
}

interface FaceContext {
  wasm: ManifoldToplevel
  R: number
  toolDia: number
  climb: boolean
  keepToolDown: boolean
  /** Circular segments per 360° for tool-radius offsets. */
  segs: number
  /** Half-circle segments of swept tool discs. */
  capSegs: number
  /** Tool-centre region (the cutter stays inside it). */
  cPolys: Poly2[]
  cBBox: BBox2
  airCS: CrossSection
  /** Raised part solid grown by `R + 0.05`: never a plunge position. */
  obstaclePadCS: CrossSection | null
  /** Raised part solid grown by `R - 0.005`: tool centres that would cut into the part. */
  obstacleTouchCS: CrossSection | null
  obstacleTouchPolys: Poly2[]
  obstacleTouchBBox: BBox2 | null
  /** Raised part solid grown by `R + 0.1`: ring vertices here run along a raised wall. */
  obstacleNearPolys: Poly2[]
  obstacleNearBBox: BBox2 | null
  maxLeadIn: number
  adjDist: number
  keepDist: number
  sampleStep: number
}

interface RingNode {
  level: number
  /** Densified ring in its Clipper orientation (region interior on the left). */
  pts: Poly2
  area: number
  bbox: BBox2
  adj: number[]
  /** Level-0 ring running mostly along raised walls (bosses, islands, walls bounding the face). */
  wall: boolean
}

// ------------------------------------------------------------------ Small geometry helpers

/**
 * Empty CrossSection. `new CrossSection([])` throws in manifold-3d 3.1.1 (`polygons2vec` reads
 * `polygons[0].length`), so every empty result here is built this way instead.
 */
function emptyCS(wasm: ManifoldToplevel): CrossSection {
  const sq = wasm.CrossSection.square(1);
  const e = sq.subtract(sq);
  sq.delete();
  return e;
}

/** CrossSection of the valid rings of `polys` (empty-safe `crossSectionFromPolys`). */
function csFromPolys(
  wasm: ManifoldToplevel, polys: Poly2[], fillRule: 'EvenOdd' | 'NonZero' | 'Positive' = 'Positive',
): CrossSection {
  const valid = polys.filter(p => p.length >= 3 && Math.abs(polyArea(p)) > 1e-6);
  return valid.length == 0 ? emptyCS(wasm) : new wasm.CrossSection(valid as SimplePolygon[], fillRule);
}

/** Union of `parts` as a new CrossSection (inputs untouched; empty-safe). */
function csUnion(wasm: ManifoldToplevel, parts: CrossSection[]): CrossSection {
  if (parts.length == 0) return emptyCS(wasm);
  if (parts.length == 1) return parts[0].offset(0);
  return unionCrossSections(wasm, parts.slice());
}

/** Circular segments per 360° keeping the chord sagitta of radius `radius` within `tol`. */
function roundSegs(radius: number, tol = 0.002): number {
  if (!(radius > 2 * tol)) return 32;
  const half = Math.acos(Math.max(-1, Math.min(1, 1 - tol / radius)));
  return Math.max(32, Math.min(256, Math.ceil(Math.PI / Math.max(half, 1e-4))));
}

function dist2(a: Pt2, b: Pt2): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function unitDir(a: Pt2, b: Pt2): Pt2 | null {
  const d = dist2(a, b);
  return d > 1e-9 ? [(b[0] - a[0]) / d, (b[1] - a[1]) / d] : null;
}

/** True when `pred` holds at samples at most `step` apart along a → b (both ends included). */
function everyOnSegment(a: Pt2, b: Pt2, step: number, pred: (x: number, y: number) => boolean): boolean {
  const n = Math.max(1, Math.ceil(dist2(a, b) / Math.max(step, 1e-3)));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    if (!pred(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
}

function densifyClosed(poly: Poly2, maxSeg: number): Poly2 {
  const out: Poly2 = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    out.push(a);
    const d = dist2(a, b);
    if (d > maxSeg) {
      const k = Math.ceil(d / maxSeg);
      for (let j = 1; j < k; j++) out.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
    }
  }
  return out;
}

/** Drops duplicate and collinear vertices of a closed ring, keeping `ring[0]` as its start. */
function cleanClosedRing(ring: Poly2): Poly2 {
  if (ring.length < 3) return ring;
  const open = cleanPolyline([...ring, ring[0]], 0.002);
  if (open.length >= 2 && dist2(open[0], open[open.length - 1]) < 1e-4) open.pop();
  return open.length >= 3 ? open : ring;
}

/** X intervals of the horizontal line `y` inside `polys` (even-odd). */
function lineIntervals(polys: Poly2[], y: number): Array<[number, number]> {
  const xs: number[] = [];
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [x0, y0] = poly[j];
      const [x1, y1] = poly[i];
      if ((y0 > y) !== (y1 > y)) xs.push(x0 + ((y - y0) * (x1 - x0)) / (y1 - y0));
    }
  }
  xs.sort((a, b) => a - b);
  const out: Array<[number, number]> = [];
  for (let k = 0; k + 1 < xs.length; k += 2) out.push([xs[k], xs[k + 1]]);
  return out;
}

/** CCW area swept by a disc of radius `r` moving from a to b. */
function stadiumPoly(a: Pt2, b: Pt2, r: number, halfSegs: number): SimplePolygon {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const out: SimplePolygon = [];
  if (Math.hypot(dx, dy) < 1e-6) {
    const n = 2 * halfSegs;
    for (let i = 0; i < n; i++) {
      const t = (2 * Math.PI * i) / n;
      out.push([b[0] + r * Math.cos(t), b[1] + r * Math.sin(t)]);
    }
    return out;
  }
  const phi = Math.atan2(dy, dx);
  for (let i = 0; i <= halfSegs; i++) {
    const t = phi - Math.PI / 2 + (Math.PI * i) / halfSegs;
    out.push([b[0] + r * Math.cos(t), b[1] + r * Math.sin(t)]);
  }
  for (let i = 0; i <= halfSegs; i++) {
    const t = phi + Math.PI / 2 + (Math.PI * i) / halfSegs;
    out.push([a[0] + r * Math.cos(t), a[1] + r * Math.sin(t)]);
  }
  return out;
}

function unionPolygonsCS(wasm: ManifoldToplevel, polys: SimplePolygon[]): CrossSection {
  if (polys.length == 0) return emptyCS(wasm);
  const parts: CrossSection[] = [];
  for (let i = 0; i < polys.length; i += 24) {
    parts.push(new wasm.CrossSection(polys.slice(i, i + 24), 'Positive'));
  }
  if (parts.length == 1) return parts[0];
  const u = unionCrossSections(wasm, parts);
  for (const p of parts) if (p !== u) p.delete();
  return u;
}

/** Area swept by the tool disc along an open tool-centre polyline. */
function pathBandCS(wasm: ManifoldToplevel, pts: Pt2[], R: number, capSegs: number): CrossSection {
  const polys: SimplePolygon[] = [];
  if (pts.length == 1) polys.push(stadiumPoly(pts[0], pts[0], R, capSegs));
  for (let i = 0; i + 1 < pts.length; i++) polys.push(stadiumPoly(pts[i], pts[i + 1], R, capSegs));
  return unionPolygonsCS(wasm, polys);
}

/** Area swept by the tool disc along a closed tool-centre ring. */
function ringBandCS(wasm: ManifoldToplevel, ring: Poly2, R: number, segs: number, capSegs: number): CrossSection {
  const fill = csFromPolys(wasm, [ensureCcw(ring)], 'Positive');
  if (fill.isEmpty()) {
    fill.delete();
    return pathBandCS(wasm, [...ring, ring[0]], R, capSegs);
  }
  const outer = fill.offset(R, 'Round', 2, segs);
  const inner = fill.offset(-R, 'Round', 2, segs);
  fill.delete();
  if (inner.isEmpty()) {
    inner.delete();
    return outer;
  }
  const band = outer.subtract(inner);
  outer.delete();
  inner.delete();
  return band;
}

/** Keeps only the pieces of `cs` larger than `minArea` (consumes `cs`). */
function dropTinyPieces(wasm: ManifoldToplevel, cs: CrossSection, minArea: number): CrossSection {
  const comps = cs.decompose();
  cs.delete();
  const kept = comps.filter(c => !c.isEmpty() && c.area() > minArea);
  const res = kept.length == 0
    ? emptyCS(wasm)
    : kept.length == 1 ? kept[0] : wasm.CrossSection.union(kept);
  for (const c of comps) if (c !== res) c.delete();
  return res;
}

/** Outer outline(s) of a planar face in XY (FreeCAD `Part.Face(f.OuterWire)`). */
function faceOuterPolys(wasm: ManifoldToplevel, face: WorkFaceInfo, setup: CamGenerateSetupPayload): Poly2[] {
  const pos = face.part.positions;
  const idx = face.part.indexBuffer;
  const tris: SimplePolygon[] = [];
  for (let t = face.raw.firstTriangle; t <= face.raw.lastTriangle; t++) {
    const a = toWorkPoint([pos[idx[t * 3] * 3], pos[idx[t * 3] * 3 + 1], pos[idx[t * 3] * 3 + 2]], setup);
    const b = toWorkPoint([pos[idx[t * 3 + 1] * 3], pos[idx[t * 3 + 1] * 3 + 1], pos[idx[t * 3 + 1] * 3 + 2]], setup);
    const c = toWorkPoint([pos[idx[t * 3 + 2] * 3], pos[idx[t * 3 + 2] * 3 + 1], pos[idx[t * 3 + 2] * 3 + 2]], setup);
    const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area2) > 1e-6) {
      tris.push(area2 > 0 ? [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]] : [[a[0], a[1]], [c[0], c[1]], [b[0], b[1]]]);
    }
  }
  const cs = unionPolygonsCS(wasm, tris);
  const polys = crossSectionToPolys(cs).filter(p => polyArea(p) > 0);
  cs.delete();
  return polys;
}

/**
 * XY shadow of all part solid above `z0` (up to `z1`): horizontal slices at the middle of every
 * vertex Z band and just above `z0` (FreeCAD `raised_slices`), plus the projection of every surface
 * triangle lying wholly above `z0` (catches thin raised areas and overhang ceilings). Null when empty.
 */
function raisedShadowCS(
  wasm: ManifoldToplevel, model: StepModel, setup: CamGenerateSetupPayload, z0: number, z1: number,
): CrossSection | null {
  const zs = new Set<number>([Math.round(z0 * 1000) / 1000]);
  const tris: SimplePolygon[] = [];
  let topZ = -Infinity;
  for (const part of model.parts) {
    const pos = part.positions;
    const idx = part.indexBuffer;
    for (let t = 0; t < idx.length / 3; t++) {
      const a = toWorkPoint([pos[idx[t * 3] * 3], pos[idx[t * 3] * 3 + 1], pos[idx[t * 3] * 3 + 2]], setup);
      const b = toWorkPoint([pos[idx[t * 3 + 1] * 3], pos[idx[t * 3 + 1] * 3 + 1], pos[idx[t * 3 + 1] * 3 + 2]], setup);
      const c = toWorkPoint([pos[idx[t * 3 + 2] * 3], pos[idx[t * 3 + 2] * 3 + 1], pos[idx[t * 3 + 2] * 3 + 2]], setup);
      const tMin = Math.min(a[2], b[2], c[2]), tMax = Math.max(a[2], b[2], c[2]);
      if (tMax <= z0 + 1e-4 || tMin >= z1) continue;
      topZ = Math.max(topZ, Math.min(tMax, z1));
      for (const p of [a, b, c]) if (p[2] > z0 && p[2] < z1) zs.add(Math.round(p[2] * 1000) / 1000);
      if (tMin >= z0 - 1e-3) {
        const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (Math.abs(area2) > 1e-6) {
          tris.push(area2 > 0 ? [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]] : [[a[0], a[1]], [c[0], c[1]], [b[0], b[1]]]);
        }
      }
    }
  }
  if (!isFinite(topZ)) return null;
  zs.add(Math.round(topZ * 1000) / 1000);
  const sorted = [...zs].sort((p, q) => p - q);
  let samples: number[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i + 1] - sorted[i] > 0.05) samples.push(0.5 * (sorted[i] + sorted[i + 1]));
  }
  // Finely tessellated curved parts: keep the slice count bounded (projections cover the rest)
  if (samples.length > MAX_RAISED_SLICES) {
    const step = samples.length / MAX_RAISED_SLICES;
    samples = Array.from({length: MAX_RAISED_SLICES}, (_, k) => samples[Math.floor(k * step)]);
  }
  if (z0 + 0.02 < topZ - 0.01) samples.push(z0 + 0.02);
  if (samples.length == 0) samples.push(0.5 * (z0 + topZ));
  const parts: CrossSection[] = [];
  for (const sz of samples) {
    const loops = sliceWorkMeshAtZ(model, setup, sz);
    if (loops.length > 0) parts.push(csFromPolys(wasm, loops, 'EvenOdd'));
  }
  if (tris.length > 0) parts.push(unionPolygonsCS(wasm, tris));
  const res = csUnion(wasm, parts);
  for (const p of parts) p.delete();
  if (res.isEmpty()) {
    res.delete();
    return null;
  }
  return res;
}

function nearestVertex(pts: Pt2[], p: Pt2 | null): { idx: number, dist: number } {
  if (!p) return {idx: 0, dist: 0};
  let idx = 0, best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - p[0], pts[i][1] - p[1]);
    if (d < best) {
      best = d;
      idx = i;
    }
  }
  return {idx, dist: best};
}

/** Tube stock bore disk the cutter keeps away from (FreeCAD `make_tube_skip_disk`, stock leave 0). */
function tubeSkipDiskPoly(setup: CamGenerateSetupPayload, toolDia: number): Poly2 | null {
  if (String(setup.stockShape || '').toLowerCase() != 'tube' || !setup.stockInnerDiameterMm || setup.stockInnerDiameterMm <= 0) {
    return null;
  }
  const skipR = setup.stockInnerDiameterMm / 2 - toolDia - 2.0;
  if (skipR <= TUBE_SKIP_MIN_R) return null;
  const {min, max} = setup.workStockBounds;
  return circlePoly(0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), skipR, 0.01, true);
}

/** Z levels from `startZ` (excluded) down to `finalZ` (included), FreeCAD `depth_params` fixed steps. */
export function faceZLevels(startZ: number, finalZ: number, stepdown: number): number[] {
  const total = startZ - finalZ;
  if (total <= 1e-4) return [finalZ];
  const levels: number[] = [];
  const full = Math.floor(total / stepdown + 1e-9);
  for (let k = 1; k <= full; k++) {
    const z = startZ - k * stepdown;
    if (z > finalZ + 1e-4) levels.push(z);
  }
  levels.push(finalZ);
  return levels;
}

// ------------------------------------------------------------------ Context predicates

function inC(ctx: FaceContext, x: number, y: number): boolean {
  return pointInPolysFast(x, y, ctx.cPolys, ctx.cBBox) || distPointToPolys(x, y, ctx.cPolys) <= 0.01;
}

function segmentObstacleFree(ctx: FaceContext, a: Pt2, b: Pt2): boolean {
  if (ctx.obstacleTouchPolys.length == 0 || !ctx.obstacleTouchBBox) return true;
  const polys = ctx.obstacleTouchPolys, bb = ctx.obstacleTouchBBox;
  return everyOnSegment(a, b, ctx.sampleStep, (x, y) => !pointInPolysFast(x, y, polys, bb));
}

function inSet(set: ClearedSet, x: number, y: number): boolean {
  return set.polys.length > 0 && pointInPolysFast(x, y, set.polys, set.bbox);
}

// ------------------------------------------------------------------ Arc fitting

function circleThrough(a: Pt2, b: Pt2, c: Pt2): { cx: number, cy: number, r: number } | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a[0] * a[0] + a[1] * a[1], b2 = b[0] * b[0] + b[1] * b[1], c2 = c[0] * c[0] + c[1] * c[1];
  const cx = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const cy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  return {cx, cy, r: Math.hypot(a[0] - cx, a[1] - cy)};
}

/** Direction (+1 CCW / -1 CW) when vertices i..j follow the circle within `tol`, else 0. */
function arcRunDirection(v: Pt2[], i: number, j: number, c: { cx: number, cy: number, r: number }, tol: number): number {
  let dirSign = 0, sweep = 0;
  let prev = Math.atan2(v[i][1] - c.cy, v[i][0] - c.cx);
  for (let k = i + 1; k <= j; k++) {
    if (Math.abs(Math.hypot(v[k][0] - c.cx, v[k][1] - c.cy) - c.r) > tol) return 0;
    const a = Math.atan2(v[k][1] - c.cy, v[k][0] - c.cx);
    let d = a - prev;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d <= -Math.PI) d += 2 * Math.PI;
    if (Math.abs(d) < 1e-9 || Math.abs(d) > Math.PI / 4) return 0;
    const s = d > 0 ? 1 : -1;
    if (dirSign == 0) dirSign = s;
    else if (s != dirSign) return 0;
    // The arc may not bulge far from the chord between two vertices
    if (c.r * (1 - Math.cos(d / 2)) > 0.05) return 0;
    sweep += Math.abs(d);
    if (sweep > MAX_ARC_SWEEP) return 0;
    prev = a;
  }
  return dirSign;
}

/**
 * Fits G2/G3 arcs to a tool-centre polyline: greedily takes the longest run of vertices lying within
 * `tol` of the circle through its first, middle and last vertex (one direction, sweep < 170°, at most
 * 0.05 mm from any chord) whose arc keeps clear of raised areas; all other spans stay lines. Unlike a
 * 3-point local fit, this turns Clipper's offsets of polygonal circles (short edges + tiny round
 * joins) into long arcs.
 */
function fitPathArcs(ctx: FaceContext, pts: Pt2[], closed: boolean, tol = ARC_TOL): Path2DSegment[] {
  const v = closed && pts.length > 1 ? [...pts, pts[0]] : pts;
  const n = v.length;
  const out: Path2DSegment[] = [];
  type Fit = { j: number, cx: number, cy: number, r: number, dir: number };
  const fitTo = (i: number, j: number): Fit | null => {
    const c = circleThrough(v[i], v[(i + j) >> 1], v[j]);
    if (!c || c.r < 0.1 || c.r > 5000) return null;
    const dir = arcRunDirection(v, i, j, c, tol);
    return dir == 0 ? null : {j, ...c, dir};
  };
  // The arc may bulge a little past the polygonal region (towards air or stock), never into raised
  // areas: checked at every vertex angle and sub-arc midpoint
  const clearOfRaised = (i: number, f: Fit): boolean => {
    if (ctx.obstacleTouchPolys.length == 0 || !ctx.obstacleTouchBBox) return true;
    const polys = ctx.obstacleTouchPolys, bb = ctx.obstacleTouchBBox;
    const hits = (a: number) => pointInPolysFast(f.cx + f.r * Math.cos(a), f.cy + f.r * Math.sin(a), polys, bb);
    for (let k = i; k < f.j; k++) {
      const a0 = Math.atan2(v[k][1] - f.cy, v[k][0] - f.cx);
      let d = Math.atan2(v[k + 1][1] - f.cy, v[k + 1][0] - f.cx) - a0;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d <= -Math.PI) d += 2 * Math.PI;
      if (hits(a0) || hits(a0 + d / 2)) return false;
    }
    return true;
  };
  let i = 0;
  while (i < n - 1) {
    let best: Fit | null = null;
    for (let j = i + 3; j < n && j - i <= MAX_ARC_RUN; j++) {
      const f = fitTo(i, j);
      if (!f) break;
      best = f;
    }
    // Shorten (halving) until the arc keeps clear of raised areas
    while (best && !clearOfRaised(i, best)) {
      const j = i + ((best.j - i) >> 1);
      best = j >= i + 3 ? fitTo(i, j) : null;
    }
    if (best) {
      out.push({
        kind: 'arc', x0: v[i][0], y0: v[i][1], x1: v[best.j][0], y1: v[best.j][1],
        cx: best.cx, cy: best.cy, r: best.r, ccw: best.dir > 0,
      });
      i = best.j;
    } else {
      if (dist2(v[i], v[i + 1]) > 1e-6) out.push({kind: 'line', x0: v[i][0], y0: v[i][1], x1: v[i + 1][0], y1: v[i + 1][1]});
      i++;
    }
  }
  return out;
}

// ------------------------------------------------------------------ Cleared-area tracking

/**
 * Tracks the area swept by the tool at one level (plus the air outside the stock material) and
 * derives the tool centres whose whole disc is in air or already-faced area.
 */
class ClearedTracker {
  private swept: CrossSection | null = null;
  private pending: CrossSection[] = [];
  private cache: ClearedSets | null = null;

  constructor(private readonly ctx: FaceContext) {}

  add(cs: CrossSection) {
    if (cs.isEmpty()) {
      cs.delete();
      return;
    }
    this.pending.push(cs);
    this.cache = null;
  }

  sweptCS(): CrossSection | null {
    if (this.pending.length > 0) {
      const parts = this.swept ? [this.swept, ...this.pending] : [...this.pending];
      const u = parts.length == 1 ? parts[0] : unionCrossSections(this.ctx.wasm, parts);
      for (const p of parts) if (p !== u) p.delete();
      this.swept = u;
      this.pending = [];
    }
    return this.swept;
  }

  cleared(): ClearedSets {
    if (this.cache) return this.cache;
    const {wasm, airCS, R, segs, obstaclePadCS, obstacleTouchCS} = this.ctx;
    const swept = this.sweptCS();
    const base = swept ? wasm.CrossSection.union([airCS, swept]) : null;
    const eroded = (base ?? airCS).offset(-(R - CLEAR_TOL), 'Round', 2, segs);
    base?.delete();
    const toSet = (cs: CrossSection): ClearedSet => {
      const polys = crossSectionToPolys(cs);
      return {polys, bbox: polysBBox(polys)};
    };
    let link: ClearedSet, plunge: ClearedSet;
    if (obstacleTouchCS && obstaclePadCS) {
      const l = eroded.subtract(obstacleTouchCS);
      const p = eroded.subtract(obstaclePadCS);
      link = toSet(l);
      plunge = toSet(p);
      l.delete();
      p.delete();
    } else {
      link = plunge = toSet(eroded);
    }
    eroded.delete();
    this.cache = {link, plunge};
    return this.cache;
  }

  dispose() {
    this.swept?.delete();
    this.swept = null;
    for (const p of this.pending) p.delete();
    this.pending = [];
  }
}

// ------------------------------------------------------------------ Entry planning

/** Point of `set` nearest to `v`, nudged inside (prefers `AIR_MARGIN` clearance). */
function nearestInside(v: Pt2, set: ClearedSet): Pt2 | null {
  if (set.polys.length == 0) return null;
  if (inSet(set, v[0], v[1])) return v;
  const near = closestPointOnPolys(v[0], v[1], set.polys);
  if (!isFinite(near.dist)) return null;
  const ux = near.dist > 1e-9 ? (near.pt[0] - v[0]) / near.dist : 0;
  const uy = near.dist > 1e-9 ? (near.pt[1] - v[1]) / near.dist : 0;
  for (const nudge of [AIR_MARGIN, 0.2, 0.05, 0.01]) {
    const q: Pt2 = [near.pt[0] + ux * nudge, near.pt[1] + uy * nudge];
    if (inSet(set, q[0], q[1])) return q;
  }
  return null;
}

/**
 * Plunge position (air or faced area) for a path starting at `v` in direction `dir`: a tangent lead-in
 * behind the start when it is not much longer than the shortest one; null when nothing is within
 * `maxLeadIn` of the start (or every lead-in would touch the part).
 */
function findPlungePoint(ctx: FaceContext, v: Pt2, dir: Pt2 | null, set: ClearedSet): Pt2 | null {
  if (set.polys.length == 0) return null;
  if (inSet(set, v[0], v[1])) return v;
  let best: { pt: Pt2, len: number } | null = null;
  if (dir) {
    const ds = 0.25;
    for (let t = ds; t <= ctx.maxLeadIn + 1e-9; t += ds) {
      if (!inSet(set, v[0] - dir[0] * t, v[1] - dir[1] * t)) continue;
      const t2 = t + AIR_MARGIN;
      const tt = t2 <= ctx.maxLeadIn && inSet(set, v[0] - dir[0] * t2, v[1] - dir[1] * t2) ? t2 : t;
      const cand: Pt2 = [v[0] - dir[0] * tt, v[1] - dir[1] * tt];
      if (segmentObstacleFree(ctx, v, cand)) best = {pt: cand, len: tt};
      break;
    }
  }
  const near = nearestInside(v, set);
  if (near) {
    const len = dist2(v, near);
    if (len <= ctx.maxLeadIn && segmentObstacleFree(ctx, v, near) && (!best || best.len > len + ctx.R)) {
      best = {pt: near, len};
    }
  }
  return best ? best.pt : null;
}

/** Decides how to reach the start `v` of the next path from the current position `cur`. */
function planEntry(ctx: FaceContext, tracker: ClearedTracker, cur: Pt2 | null, v: Pt2, dir: Pt2 | null): FaceEntry {
  if (cur && ctx.keepToolDown) {
    const d = dist2(cur, v);
    if (d <= 1e-6) return {kind: 'direct'};
    // Stepover to the neighbouring pass: a short feed inside the region
    if (d <= ctx.adjDist && everyOnSegment(cur, v, ctx.sampleStep, (x, y) => inC(ctx, x, y))) {
      return {kind: 'direct'};
    }
    // Keep the tool down over faced area / air when the link is short enough ([R132])
    if (d <= ctx.keepDist) {
      const set = tracker.cleared().link;
      const staging = nearestInside(v, set);
      if (
        staging
        && dist2(staging, v) <= ctx.adjDist
        && everyOnSegment(cur, staging, ctx.sampleStep, (x, y) => inSet(set, x, y))
        && segmentObstacleFree(ctx, staging, v)
      ) {
        return dist2(staging, v) <= 1e-6 ? {kind: 'direct'} : {kind: 'staged', via: staging};
      }
    }
  }
  const q = findPlungePoint(ctx, v, dir, tracker.cleared().plunge);
  return q ? {kind: 'plunge', via: q} : {kind: 'ramp'};
}

/** Records the material an entry move cuts (lead-ins and stepovers) in the tracker. */
function trackEntry(ctx: FaceContext, tracker: ClearedTracker, cur: Pt2 | null, entry: FaceEntry, v: Pt2) {
  const pts: Pt2[] = [];
  if (entry.kind == 'direct' && cur) pts.push(cur, v);
  else if (entry.kind == 'staged') pts.push(entry.via, v);
  else if (entry.kind == 'plunge' && dist2(entry.via, v) > 1e-6) pts.push(entry.via, v);
  if (pts.length >= 2) tracker.add(pathBandCS(ctx.wasm, pts, ctx.R, ctx.capSegs));
}

// ------------------------------------------------------------------ ZigZag pattern

interface ZigRow {
  y: number
  iv: Array<[number, number]>
}

/** Evenly spaced rows (spacing <= `step`) across the region, touching its bottom and top. */
function buildZigRows(cPolys: Poly2[], step: number): ZigRow[] {
  const bb = polysBBox(cPolys);
  const h = bb.maxY - bb.minY;
  const eps = Math.min(0.01, h / 4);
  const span = h - 2 * eps;
  const n = span > 1e-6 ? Math.min(MAX_ROWS, Math.max(1, Math.ceil(span / step - 1e-9))) : 0;
  const rows: ZigRow[] = [];
  for (let j = 0; j <= n; j++) {
    const y = n > 0 ? bb.minY + eps + (span * j) / n : 0.5 * (bb.minY + bb.maxY);
    const iv = lineIntervals(cPolys, y);
    if (iv.length > 0) rows.push({y, iv});
  }
  return rows;
}

/**
 * Chains the row intervals into zigzag polylines: row `r` runs in `firstDir` (+1 = +X) when `r` is
 * even, the next row back, linked along the region side when the link stays inside the region.
 */
function buildZigZagChains(ctx: FaceContext, rows: ZigRow[], firstDir: number): Pt2[][] {
  const visited = rows.map(r => new Uint8Array(r.iv.length));
  const dirOf = (r: number) => (r % 2 == 0 ? firstDir : -firstDir);
  const chains: Pt2[][] = [];
  const push = (chain: Pt2[], p: Pt2) => {
    const last = chain[chain.length - 1];
    if (!last || dist2(last, p) > 1e-6) chain.push(p);
  };
  let curPt: Pt2 | null = null;
  for (;;) {
    let r0 = -1, i0 = -1;
    for (let r = 0; r < rows.length && r0 < 0; r++) {
      let best = -1, bestKey = Infinity;
      for (let i = 0; i < rows[r].iv.length; i++) {
        if (visited[r][i]) continue;
        const [xa, xb] = rows[r].iv[i];
        const sx = dirOf(r) > 0 ? xa : xb;
        const key = curPt ? Math.hypot(sx - curPt[0], rows[r].y - curPt[1]) : (dirOf(r) > 0 ? xa : -xb);
        if (key < bestKey) {
          bestKey = key;
          best = i;
        }
      }
      if (best >= 0) {
        r0 = r;
        i0 = best;
      }
    }
    if (r0 < 0) break;
    const chain: Pt2[] = [];
    let r = r0, i = i0;
    for (;;) {
      visited[r][i] = 1;
      const [xa, xb] = rows[r].iv[i];
      const d = dirOf(r);
      const e: Pt2 = [d > 0 ? xb : xa, rows[r].y];
      push(chain, [d > 0 ? xa : xb, rows[r].y]);
      push(chain, e);
      if (r + 1 >= rows.length) break;
      const d1 = dirOf(r + 1);
      let next = -1, nextD = Infinity;
      for (let j = 0; j < rows[r + 1].iv.length; j++) {
        if (visited[r + 1][j]) continue;
        const [xa1, xb1] = rows[r + 1].iv[j];
        if (Math.min(xb, xb1) < Math.max(xa, xa1) - 1e-6) continue; // rows must overlap in X
        const s1: Pt2 = [d1 > 0 ? xa1 : xb1, rows[r + 1].y];
        const dd = dist2(e, s1);
        if (dd < nextD && everyOnSegment(e, s1, ctx.sampleStep, (x, y) => inC(ctx, x, y))) {
          nextD = dd;
          next = j;
        }
      }
      if (next < 0) break;
      r += 1;
      i = next;
    }
    chains.push(chain);
    curPt = chain[chain.length - 1];
  }
  return chains;
}

/**
 * ZigZag plan for the given chains, with an outline pass when the rows miss stock near the outline.
 * The "down" variant is the exact reverse of the "up" chains: every row keeps its climb or
 * conventional sense (travel and progression both flip), so consecutive levels can serpentine.
 */
function planZigZag(
  ctx: FaceContext,
  chains: Pt2[][],
  coverageTarget: CrossSection | null,
): FacePlan {
  const tracker = new ClearedTracker(ctx);
  try {
    const paths: FacePath[] = [];
    const entries: FaceEntry[] = [];
    let cur: Pt2 | null = null;
    const addPath = (pts: Pt2[], closed: boolean, dir: Pt2 | null) => {
      const v = pts[0];
      const entry = planEntry(ctx, tracker, cur, v, dir);
      trackEntry(ctx, tracker, cur, entry, v);
      // Rows and their links stay straight lines; outline rings get G2/G3 arcs
      const segs: Path2DSegment[] = closed
        ? fitPathArcs(ctx, pts, true)
        : pts.slice(1).map((p, k) => ({kind: 'line', x0: pts[k][0], y0: pts[k][1], x1: p[0], y1: p[1]}));
      paths.push({pts, closed, segs});
      entries.push(entry);
      tracker.add(closed
        ? ringBandCS(ctx.wasm, pts, ctx.R, ctx.segs, ctx.capSegs)
        : pathBandCS(ctx.wasm, pts, ctx.R, ctx.capSegs));
      cur = closed ? v : pts[pts.length - 1];
    };
    for (const chain of chains) {
      addPath(chain, false, chain.length > 1 ? unitDir(chain[0], chain[1]) : null);
    }

    // Rows only reach the region outline at their ends: add an outline pass where they miss stock
    if (coverageTarget && paths.length > 0) {
      const swept = tracker.sweptCS();
      const unc = swept ? coverageTarget.subtract(swept) : coverageTarget.offset(0);
      const er = unc.offset(-0.01, 'Round', 2, 16);
      const missing = !er.isEmpty() && er.area() > 1e-3;
      er.delete();
      unc.delete();
      if (missing) {
        for (const poly of ctx.cPolys) {
          const dense = densifyClosed(poly, 2.0);
          const {idx} = nearestVertex(dense, cur);
          const rotated = [...dense.slice(idx), ...dense.slice(0, idx)];
          // Missed stock lies outside the rows, towards the outline (its right in Clipper order)
          const reverse = !ctx.climb;
          const ring = cleanClosedRing(reverse ? [rotated[0], ...rotated.slice(1).reverse()] : rotated);
          addPath(ring, true, unitDir(ring[0], ring[1]));
        }
      }
    }
    return {paths, entries, endCleared: tracker.cleared().link};
  } finally {
    tracker.dispose();
  }
}

// ------------------------------------------------------------------ Offset pattern

/** Concentric offsets of the region, step reduced (like FreeCAD) when rings would leave stock uncut. */
function buildOffsetRings(
  wasm: ManifoldToplevel,
  cCS: CrossSection,
  step: number,
  R: number,
  segs: number,
  materialCS: CrossSection,
): { rings: Array<{ level: number, pts: Poly2 }>, step: number } {
  const levelsFor = (s: number): CrossSection[] => {
    const out: CrossSection[] = [cCS];
    for (let k = 1; k < MAX_RINGS; k++) {
      const ck = cCS.offset(-k * s, 'Round', 2, segs);
      if (ck.isEmpty() || ck.area() < 1e-6) {
        ck.delete();
        break;
      }
      out.push(ck);
    }
    return out;
  };
  const covered = (levels: CrossSection[]): boolean => {
    const r = R - 0.02;
    for (let k = 0; k < levels.length; k++) {
      const inner = levels[k].offset(-r, 'Round', 2, segs);
      if (inner.isEmpty()) {
        inner.delete();
        continue;
      }
      let unc = inner;
      if (k + 1 < levels.length) {
        const next = levels[k + 1].offset(r, 'Round', 2, segs);
        unc = inner.subtract(next);
        next.delete();
        inner.delete();
      }
      const um = unc.intersect(materialCS);
      unc.delete();
      const er = um.offset(-0.01, 'Round', 2, 16);
      um.delete();
      const bad = !er.isEmpty() && er.area() > 1e-3;
      er.delete();
      if (bad) return false;
    }
    return true;
  };
  const candidates = [step];
  if (step > 0.98 * R) {
    for (let i = 1; i <= 4; i++) candidates.push(step - ((step - 0.95 * R) * i) / 4);
  }
  for (let ci = 0; ci < candidates.length; ci++) {
    const s = candidates[ci];
    const levels = levelsFor(s);
    const ok = ci == candidates.length - 1 || s <= 0.98 * R || covered(levels);
    if (ok) {
      const rings: Array<{ level: number, pts: Poly2 }> = [];
      levels.forEach((cs, k) => {
        for (const p of crossSectionToPolys(cs)) rings.push({level: k, pts: p});
      });
      for (const cs of levels) if (cs !== cCS) cs.delete();
      return {rings, step: s};
    }
    for (const cs of levels) if (cs !== cCS) cs.delete();
  }
  return {rings: [], step};
}

/** Plunge-free lead from the air (initial cleared set) to the ring: best start vertex and length. */
function airLeadFor(ctx: FaceContext, node: RingNode, airSet: ClearedSet): { vIdx: number, len: number } | null {
  if (airSet.polys.length == 0) return null;
  const n = node.pts.length;
  const dist = new Map<number, { d: number, pt: Pt2 }>();
  const evalAt = (i: number) => {
    if (dist.has(i)) return;
    const p = node.pts[i];
    if (inSet(airSet, p[0], p[1])) {
      dist.set(i, {d: 0, pt: p});
    } else {
      const near = closestPointOnPolys(p[0], p[1], airSet.polys);
      dist.set(i, {d: near.dist, pt: near.pt});
    }
  };
  // Coarse pass over every k-th vertex, then the neighbourhood of the best few
  const k = Math.max(1, Math.floor(n / 64));
  for (let i = 0; i < n; i += k) evalAt(i);
  const coarse = [...dist.entries()].sort((a, b) => a[1].d - b[1].d).slice(0, 4);
  for (const [i] of coarse) for (let o = -k + 1; o < k; o++) evalAt((i + o + n) % n);
  const cand = [...dist.entries()].filter(([, e]) => e.d <= ctx.maxLeadIn).sort((a, b) => a[1].d - b[1].d || a[0] - b[0]);
  for (const [i, e] of cand.slice(0, 16)) {
    if (e.d == 0 || segmentObstacleFree(ctx, node.pts[i], e.pt)) return {vIdx: i, len: e.d};
  }
  return null;
}

/** True when some vertex of `pts` lies within `thr` of the closed ring `ring` (squared math, no hypot). */
function verticesNearRing(pts: Pt2[], ring: Pt2[], bb: BBox2, thr: number): boolean {
  const t2 = thr * thr;
  for (const [px, py] of pts) {
    if (px < bb.minX - thr || px > bb.maxX + thr || py < bb.minY - thr || py > bb.maxY + thr) continue;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const ax = ring[j][0], ay = ring[j][1];
      const dx = ring[i][0] - ax, dy = ring[i][1] - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 1e-18 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + t * dx - px, qy = ay + t * dy - py;
      if (qx * qx + qy * qy <= t2) return true;
    }
  }
  return false;
}

function ringsWithin(a: RingNode, b: RingNode, thr: number): boolean {
  if (a.bbox.minX > b.bbox.maxX + thr || b.bbox.minX > a.bbox.maxX + thr
    || a.bbox.minY > b.bbox.maxY + thr || b.bbox.minY > a.bbox.maxY + thr) {
    return false;
  }
  return verticesNearRing(a.pts, b.pts, b.bbox, thr) || verticesNearRing(b.pts, a.pts, a.bbox, thr);
}

/**
 * Orders the offset rings so each one is cut next to already-faced area: from rings reachable from the
 * air beside the stock (or the innermost ring when none is), through neighbouring rings, oriented so
 * the uncut side is on the cutter's right for climb milling.
 */
function planOffset(ctx: FaceContext, rings: RingNode[]): FacePlan {
  const tracker = new ClearedTracker(ctx);
  try {
    const airSet = tracker.cleared().plunge;
    const n = rings.length;
    const visited = new Uint8Array(n);
    const frontier = new Set<number>(); // unvisited rings next to a cut ring
    const airLeads = new Map<number, { vIdx: number, len: number } | null>();
    const paths: FacePath[] = [];
    const entries: FaceEntry[] = [];
    const penalty = 2 * ctx.toolDia;
    let cur: Pt2 | null = null;
    let curNode = -1;
    for (let count = 0; count < n; count++) {
      let pick = -1, pickCost = Infinity, fromLevel = -1, vIdx = 0;
      for (const i of frontier) {
        let lvl: number | undefined;
        let adjCur = false;
        for (const j of rings[i].adj) {
          if (!visited[j]) continue;
          if (j == curNode) {
            adjCur = true;
            lvl = rings[j].level;
          } else if (lvl == undefined) {
            lvl = rings[j].level;
          }
        }
        if (lvl == undefined) continue;
        const nv = nearestVertex(rings[i].pts, cur);
        const cost = nv.dist + (adjCur ? 0 : penalty);
        if (cost < pickCost) {
          pickCost = cost;
          pick = i;
          fromLevel = lvl;
          vIdx = nv.idx;
        }
      }
      if (pick < 0) {
        // A ring reachable from the air beside the stock (shortest lead first)
        let bestLen = Infinity;
        for (let i = 0; i < n; i++) {
          if (visited[i]) continue;
          if (!airLeads.has(i)) airLeads.set(i, airLeadFor(ctx, rings[i], airSet));
          const lead = airLeads.get(i);
          if (!lead) continue;
          const better = lead.len < bestLen - 0.05
            || (Math.abs(lead.len - bestLen) <= 0.05 && pick >= 0
              && (rings[i].level < rings[pick].level
                || (rings[i].level == rings[pick].level && Math.abs(rings[i].area) > Math.abs(rings[pick].area))));
          if (better) {
            bestLen = Math.min(bestLen, lead.len);
            pick = i;
            vIdx = lead.vIdx;
            fromLevel = -1;
          }
        }
      }
      if (pick < 0) {
        // Enclosed region: start at the innermost ring and work outwards
        let bestLevel = -1, bestD = Infinity;
        for (let i = 0; i < n; i++) {
          if (visited[i]) continue;
          const nv = nearestVertex(rings[i].pts, cur);
          if (rings[i].level > bestLevel || (rings[i].level == bestLevel && nv.dist < bestD)) {
            bestLevel = rings[i].level;
            bestD = nv.dist;
            pick = i;
            vIdx = nv.idx;
          }
        }
        fromLevel = Infinity;
      }
      const node = rings[pick];
      // Clipper rings keep the region interior (higher offset levels) on their left. A ring along a
      // raised wall finishes that wall: climb keeps the wall on the cutter's right. Other rings have
      // their uncut side towards the rings not yet cut (inwards unless reached from inside).
      const uncutOnLeft = node.level == 0 && node.wall ? false : fromLevel <= node.level;
      const reverse = ctx.climb ? uncutOnLeft : !uncutOnLeft;
      const rotated = [...node.pts.slice(vIdx), ...node.pts.slice(0, vIdx)];
      const ring = cleanClosedRing(reverse ? [rotated[0], ...rotated.slice(1).reverse()] : rotated);
      const v = ring[0];
      const entry = planEntry(ctx, tracker, cur, v, unitDir(ring[0], ring[1]));
      trackEntry(ctx, tracker, cur, entry, v);
      paths.push({pts: ring, closed: true, segs: fitPathArcs(ctx, ring, true)});
      entries.push(entry);
      tracker.add(ringBandCS(ctx.wasm, ring, ctx.R, ctx.segs, ctx.capSegs));
      visited[pick] = 1;
      frontier.delete(pick);
      for (const j of node.adj) if (!visited[j]) frontier.add(j);
      cur = v;
      curNode = pick;
    }
    return {paths, entries, endCleared: tracker.cleared().link};
  } finally {
    tracker.dispose();
  }
}

// ------------------------------------------------------------------ Emission helpers

/**
 * Ramps from `zTop` to `zBot` along `path` (looping a ring, back and forth along an open path), then
 * returns to the path start at `zBot` so the path is cut in full afterwards.
 */
function emitRampEntry(
  em: AdaptiveGCodeEmitter, path: FacePath, zTop: number, zBot: number, plungeFeed: number, cutFeed: number,
) {
  const pts = path.closed ? [...path.pts, path.pts[0]] : path.pts;
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist2(pts[i - 1], pts[i]));
  const L = cum[cum.length - 1];
  const drop = zTop - zBot;
  if (drop <= 1e-4 || L < 0.5) {
    em.feedZ(zBot, plungeFeed);
    return;
  }
  if (em.curZ > zTop + 1e-4) em.feedZ(zTop, plungeFeed);
  const rampLen = drop / Math.tan((RAMP_ANGLE_DEG * Math.PI) / 180);
  const last = pts.length - 1;
  let idx = 0, step = 1, t = 0, guard = 0;
  while (t < rampLen - 1e-9 && guard++ < 200000) {
    let next = idx + step;
    if (path.closed) {
      if (next > last) {
        idx = 0;
        next = 1;
      }
    } else if (next > last || next < 0) {
      step = -step;
      next = idx + step;
    }
    const segLen = dist2(pts[idx], pts[next]);
    if (t + segLen >= rampLen - 1e-9) {
      const f = segLen > 1e-12 ? (rampLen - t) / segLen : 1;
      em.feedXYZ(pts[idx][0] + (pts[next][0] - pts[idx][0]) * f, pts[idx][1] + (pts[next][1] - pts[idx][1]) * f, zBot, plungeFeed);
      t = rampLen;
      break;
    }
    t += segLen;
    em.feedXYZ(pts[next][0], pts[next][1], zTop - (drop * t) / rampLen, plungeFeed);
    idx = next;
  }
  em.feedZ(zBot, plungeFeed);
  // Back to the start at depth along the path (the shorter way round a ring)
  let u: number;
  if (path.closed) {
    u = rampLen % L;
  } else {
    const m = rampLen % (2 * L);
    u = m <= L ? m : 2 * L - m;
  }
  if (path.closed && L - u < u) {
    for (let k = 1; k <= last; k++) if (cum[k] > u + 1e-9) em.feedXY(pts[k][0], pts[k][1], cutFeed);
  } else {
    for (let k = last; k >= 0; k--) if (cum[k] < u - 1e-9) em.feedXY(pts[k][0], pts[k][1], cutFeed);
  }
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native TS/WASM facing G-code (`face`, [R147], [E78]) for one operation body (no header,
 * tool change or spindle start; see `assembleNativeProgram`).
 */
export async function generateNativeFace(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpResult => ({ok: false, opId: op.id, name: op.name, type: op.type, error});

  // 1. Tool validation ([R147])
  const toolDia = Number(tool?.diameterMm ?? 0);
  if (!(toolDia > 0) || !isFinite(toolDia)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const toolType = String(tool.type || '').trim().toUpperCase();
  if (!FACE_TOOL_TYPES.has(toolType)) {
    return fail(`Face needs a flat, bullnose or face mill tool; T${tool.number} (${tool.name}) is ${toolType}.`);
  }
  const R = toolDia / 2;

  // 2. Parameters (FreeCAD `tc_for` feeds, `FACE_DEFAULT_STEPOVER`, StepDown = tool diameter)
  const leave = Math.max(0, Number(op.stockToLeaveMm ?? 0) || 0);
  const depth = op.depthMm != undefined && Number(op.depthMm) > 0 ? Number(op.depthMm) : undefined;
  const soRaw = op.stepoverPercent != undefined ? Number(op.stepoverPercent) : FACE_DEFAULT_STEPOVER;
  const stepoverPct = Math.max(1, Math.min(100, Math.round(isFinite(soRaw) ? soRaw : FACE_DEFAULT_STEPOVER)));
  const stepover = (toolDia * stepoverPct) / 100;
  const stepdown = op.stepdownMm != undefined && Number(op.stepdownMm) > 0 ? Number(op.stepdownMm) : toolDia;
  const keepToolDown = op.keepToolDown !== false;
  const climb = String(op.cutDirection || 'climb').toLowerCase() != 'conventional';
  const spindleRpm = Math.max(100, Math.round(op.spindleRpm || 12000));
  const cutFeed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0 ? op.feedMmPerMin : 800;
  const plungeFeed = Math.max(cutFeed / 3, 50);

  // 3. Targets and depths
  const workFaces = getWorkFaces(model, setup);
  const faceById = new Map(workFaces.map(f => [f.id, f]));
  const selected: WorkFaceInfo[] = [];
  for (const raw of op.faceIds ?? []) {
    const f = faceById.get(Math.trunc(Number(raw)));
    if (f && !selected.includes(f)) selected.push(f);
  }
  for (const f of selected) {
    if (!isHorizontalPlane(f, +1)) return fail(`Face #${f.id} is not a horizontal upward-facing planar face.`);
  }

  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  let startZ = stockTop;
  let baseFinalZ: number;
  if (selected.length > 0) {
    const faceZ = Math.min(...selected.map(f => f.bounds.min[2]));
    if (depth != undefined) {
      if (faceZ < modelTop - 0.05 && stockTop > modelTop + 0.05 && Math.abs((modelTop - depth) - faceZ) < 0.05) {
        startZ = modelTop; // depth = step height below the model top: face the shelf from there
        baseFinalZ = faceZ;
      } else {
        baseFinalZ = stockTop - depth;
      }
    } else {
      baseFinalZ = faceZ;
    }
  } else {
    baseFinalZ = depth != undefined ? stockTop - depth : modelTop;
  }
  const finalZ = baseFinalZ + leave;
  if (finalZ > startZ + 1e-4) {
    return fail(
      `Face final depth (Z${finalZ.toFixed(3)}) is above stock top (Z${startZ.toFixed(3)}); `
      + 'reduce stockToLeaveMm or increase top stock margin.',
    );
  }
  const zLevels = faceZLevels(startZ, finalZ, stepdown);
  const safeZ = Math.max(stockTop, startZ) + 5.0;
  const clearanceZ = Math.max(stockTop, startZ) + 1.0;

  // 4. Regions (Clipper2 via manifold CrossSection)
  const wasm = await loadManifold();
  const owned = new Set<CrossSection>();
  const own = <T extends CrossSection>(cs: T): T => {
    owned.add(cs);
    return cs;
  };
  const segs = roundSegs(R);
  const capSegs = Math.max(8, Math.ceil(roundSegs(R, 0.005) / 2));

  try {
    const stockOutlineCS = own(csFromPolys(wasm, [stockOutlinePoly(setup, 0.01)], 'Positive'));
    const borePoly = tubeBorePoly(setup, 0.01);
    const materialCS = borePoly
      ? own(stockOutlineCS.subtract(own(csFromPolys(wasm, [borePoly], 'Positive'))))
      : stockOutlineCS;

    // Base region: target faces' outer outlines (FreeCAD `OuterWire`) or the stock outline
    let baseCS: CrossSection;
    if (selected.length > 0) {
      const outer: Poly2[] = [];
      for (const f of selected) outer.push(...faceOuterPolys(wasm, f, setup));
      baseCS = own(csFromPolys(wasm, outer, 'Positive'));
    } else {
      baseCS = stockOutlineCS;
    }
    if (baseCS.isEmpty()) return fail('Face operation has no clearable area above the target depth.');
    const expandedCS = own(baseCS.offset(R + REGION_EXTRA, 'Round', 2, roundSegs(R + REGION_EXTRA)));

    // Raised areas: XY shadow of all part solid above finalZ + 0.05 (FreeCAD `raised_slices`).
    // Also done for whole-stock facing so a `depthMm` below the model top never gouges the part.
    let raisedCS: CrossSection | null = null;
    if (modelTop > finalZ + RAISED_TOL) {
      raisedCS = raisedShadowCS(wasm, model, setup, finalZ + RAISED_TOL, Math.max(startZ, modelTop) + 1.0);
      if (raisedCS) own(raisedCS);
    }
    let helperBase = expandedCS;
    let raisedTouches = false;
    if (raisedCS) {
      const common = expandedCS.intersect(raisedCS);
      raisedTouches = !common.isEmpty() && common.area() > 1e-4;
      common.delete();
      if (raisedTouches) helperBase = own(expandedCS.subtract(raisedCS));
    }

    const skipPoly = selected.length == 0 ? tubeSkipDiskPoly(setup, toolDia) : null;
    const buildRegion = (useSkip: boolean): { helper: CrossSection, cCS: CrossSection, appliedSkip: boolean } => {
      let helper = helperBase.offset(0);
      let appliedSkip = false;
      if (useSkip && skipPoly && !helper.isEmpty()) {
        const disk = csFromPolys(wasm, [skipPoly], 'Positive');
        const common = disk.intersect(helper);
        if (common.area() >= disk.area() * 0.98) {
          const next = helper.subtract(disk);
          helper.delete();
          helper = next;
          appliedSkip = true;
        }
        common.delete();
        disk.delete();
      }
      helper = own(dropTinyPieces(wasm, helper, MIN_REGION_AREA));
      const cCS = own(dropTinyPieces(wasm, helper.offset(-R, 'Round', 2, segs), 1e-4));
      return {helper, cCS, appliedSkip};
    };

    let region = buildRegion(true);
    if (region.cCS.isEmpty() && region.appliedSkip) region = buildRegion(false);
    if (region.helper.isEmpty()) return fail('Face operation has no clearable area above the target depth.');
    if (region.cCS.isEmpty()) {
      return fail(`Tool T${tool.number} (Ø${toolDia.toFixed(2)} mm) does not fit the face region above the target depth.`);
    }

    // Air (outside the stock material, inside a tube bore) for plunge-free entries
    const maxLeadIn = 2 * toolDia + 1.0;
    const eb = expandedCS.bounds();
    const sb = stockOutlineCS.bounds();
    const pad = maxLeadIn + 2 * toolDia + 10;
    const bigBox = own(csFromPolys(wasm, [[
      [Math.min(eb.min[0], sb.min[0]) - pad, Math.min(eb.min[1], sb.min[1]) - pad],
      [Math.max(eb.max[0], sb.max[0]) + pad, Math.min(eb.min[1], sb.min[1]) - pad],
      [Math.max(eb.max[0], sb.max[0]) + pad, Math.max(eb.max[1], sb.max[1]) + pad],
      [Math.min(eb.min[0], sb.min[0]) - pad, Math.max(eb.max[1], sb.max[1]) + pad],
    ]], 'Positive'));
    const airCS = own(bigBox.subtract(materialCS));
    const obstaclePadCS = raisedCS ? own(raisedCS.offset(R + CLEAR_TOL, 'Round', 2, segs)) : null;
    const obstacleTouchCS = raisedCS ? own(raisedCS.offset(R - 0.005, 'Round', 2, segs)) : null;
    const obstacleTouchPolys = obstacleTouchCS ? crossSectionToPolys(obstacleTouchCS) : [];
    const obstacleNearPolys = raisedCS ? crossSectionToPolys(own(raisedCS.offset(R + 0.1, 'Round', 2, segs))) : [];

    const makeCtx = (cCS: CrossSection, levelAirCS: CrossSection = airCS): FaceContext => {
      const cPolys = crossSectionToPolys(cCS);
      return {
        wasm, R, toolDia, climb, keepToolDown, segs, capSegs,
        cPolys,
        cBBox: polysBBox(cPolys),
        airCS: levelAirCS,
        obstaclePadCS,
        obstacleTouchCS,
        obstacleTouchPolys,
        obstacleTouchBBox: obstacleTouchPolys.length > 0 ? polysBBox(obstacleTouchPolys) : null,
        obstacleNearPolys,
        obstacleNearBBox: obstacleNearPolys.length > 0 ? polysBBox(obstacleNearPolys) : null,
        maxLeadIn,
        adjDist: ADJ_STEP_FACTOR * stepover + 0.05,
        keepDist: KEEP_TOOL_DOWN_FACTOR * toolDia,
        sampleStep: Math.max(0.05, Math.min(0.5, R / 4)),
      };
    };

    // 5. Plan the passes of one level (cached per IPW Z-slice key)
    const planRegion = (
      cCS: CrossSection,
      offsetMode: boolean,
      levelAirCS: CrossSection = airCS,
      levelMaterialCS: CrossSection = materialCS,
    ): FacePlan[] => {
      const ctx = makeCtx(cCS, levelAirCS);
      if (!offsetMode) {
        const rows = buildZigRows(ctx.cPolys, stepover);
        if (rows.length == 0) return [];
        // Rows progress towards +Y, so the uncut stock is on the +Y side: climb (stock on the
        // cutter's right) runs the first row towards -X ([R147])
        const upChains = buildZigZagChains(ctx, rows, climb ? -1 : 1);
        const downChains = upChains.map(c => [...c].reverse()).reverse();
        const reach = cCS.offset(R - 0.02, 'Round', 2, segs);
        const target = own(reach.intersect(levelMaterialCS));
        reach.delete();
        return [planZigZag(ctx, upChains, target), planZigZag(ctx, downChains, target)]
          .filter(p => p.paths.length > 0);
      }
      const {rings: rawRings, step} = buildOffsetRings(wasm, cCS, stepover, R, segs, levelMaterialCS);
      ctx.adjDist = ADJ_STEP_FACTOR * step + 0.05;
      // Rings whose swept band stays in the air (e.g. inside a tube bore) cut nothing: skip them
      const airTracker = new ClearedTracker(ctx);
      const airSet = airTracker.cleared().link;
      airTracker.dispose();
      const nodes: RingNode[] = [];
      for (const r of rawRings) {
        const pts = densifyClosed(r.pts, 2.0);
        if (pts.length < 3) continue;
        if (pts.every(p => inSet(airSet, p[0], p[1]))) continue;
        let wall = false;
        if (r.level == 0 && ctx.obstacleNearBBox) {
          const nb = ctx.obstacleNearBBox, np = ctx.obstacleNearPolys;
          wall = pts.filter(p => pointInPolysFast(p[0], p[1], np, nb)).length >= 0.5 * pts.length;
        }
        nodes.push({level: r.level, pts, area: polyArea(r.pts), bbox: polysBBox([pts]), adj: [], wall});
      }
      const thr = ctx.adjDist;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          if (Math.abs(nodes[i].level - nodes[j].level) > 1) continue;
          if (ringsWithin(nodes[i], nodes[j], thr)) {
            nodes[i].adj.push(j);
            nodes[j].adj.push(i);
          }
        }
      }
      if (nodes.length == 0) return [];
      return [planOffset(ctx, nodes)];
    };

    let plans = planRegion(region.cCS, raisedTouches || region.appliedSkip);
    if (plans.length == 0 && region.appliedSkip) {
      // FreeCAD fallback: the bore skip left nothing to cut, face the full stock instead
      region = buildRegion(false);
      if (!region.cCS.isEmpty()) plans = planRegion(region.cCS, raisedTouches);
    }
    if (plans.length == 0) return fail('Face operation produced no cutting moves above the target depth.');

    const useRest = op.restMachining !== false && input.ipw != null && !input.ipw.isEmpty();
    const baseTargetMat = useRest
      ? own(own(region.cCS.offset(R, 'Round', 2, segs)).intersect(materialCS))
      : null;
    const baseTargetArea = baseTargetMat && !baseTargetMat.isEmpty() ? baseTargetMat.area() : 0;
    const plansByKey = new Map<string, FacePlan[]>([['', plans]]);

    const getPlansForZ = (z: number, ipwKey: string): FacePlan[] => {
      const hit = plansByKey.get(ipwKey);
      if (hit) return hit;
      if (!useRest || !baseTargetMat || baseTargetArea <= 1e-4) return plans;
      const priorCleared = input.ipw!.clearedAtZ(z);
      if (!priorCleared) {
        plansByKey.set(ipwKey, plans);
        return plans;
      }
      try {
        const uncut = baseTargetMat.subtract(priorCleared);
        const uncutArea = uncut.isEmpty() ? 0 : uncut.area();
        if (uncutArea < 0.02) {
          uncut.delete();
          plansByKey.set(ipwKey, []);
          return [];
        }
        const levelAir = own(wasm.CrossSection.union([airCS, priorCleared]));
        const levelMat = own(materialCS.subtract(priorCleared));
        let levelPlans: FacePlan[];
        if (uncutArea >= baseTargetArea * 0.98) {
          levelPlans = planRegion(region.cCS, raisedTouches || region.appliedSkip, levelAir, levelMat);
        } else {
          // Restrict facing passes to remaining uncut material with small overlap for clean blending
          const overlap = Math.max(REGION_EXTRA, 0.25 * toolDia);
          const restRaw = uncut.offset(R + overlap, 'Round', 2, segs);
          const restClip = restRaw.intersect(region.helper);
          restRaw.delete();
          const restHelper = own(dropTinyPieces(wasm, restClip, MIN_REGION_AREA));
          const restC0 = restHelper.offset(-R, 'Round', 2, segs);
          const restC1 = restC0.intersect(region.cCS);
          restC0.delete();
          const restCCS = own(dropTinyPieces(wasm, restC1, 1e-4));
          levelPlans = restCCS.isEmpty()
            ? []
            : planRegion(restCCS, raisedTouches || region.appliedSkip, levelAir, levelMat);
        }
        uncut.delete();
        plansByKey.set(ipwKey, levelPlans);
        return levelPlans;
      } finally {
        priorCleared.delete();
      }
    };

    // 6. Emit every Z level
    const emitter = new AdaptiveGCodeEmitter(stockTop, safeZ, clearanceZ, cutFeed, plungeFeed, cutFeed);
    const keepDist = KEEP_TOOL_DOWN_FACTOR * toolDia;
    const stepSample = Math.max(0.05, Math.min(0.5, R / 4));
    const entryTarget = (plan: FacePlan): Pt2 => {
      const e = plan.entries[0];
      return e.kind == 'plunge' || e.kind == 'staged' ? e.via : plan.paths[0].pts[0];
    };
    let prevPlan: FacePlan | null = null;
    let started = false;
    let emittedLevels = 0;

    for (let li = 0; li < zLevels.length; li++) {
      const z = zLevels[li];
      const materialTop = li == 0 ? Math.max(startZ, stockTop) : zLevels[li - 1];
      const ipwKey = useRest ? input.ipw!.clearedKeyAtZ(z) : '';
      const levelPlans = getPlansForZ(z, ipwKey);
      if (levelPlans.length == 0) {
        prevPlan = null;
        continue;
      }

      // Level start: the variant whose entry is nearest (ZigZag runs up and down alternately)
      let plan = levelPlans[0];
      if (levelPlans.length > 1) {
        const ramps = (p: FacePlan) => p.entries[0].kind == 'ramp';
        let best = Infinity;
        for (const p of levelPlans) {
          const tgt = entryTarget(p);
          const d = (started ? Math.hypot(tgt[0] - emitter.curX, tgt[1] - emitter.curY) : 0) + (ramps(p) ? 1e6 : 0);
          if (d < best - 1e-9) {
            best = d;
            plan = p;
          }
        }
      }

      for (let pi = 0; pi < plan.paths.length; pi++) {
        const path = plan.paths[pi];
        const entry = plan.entries[pi];
        const v = path.pts[0];
        if (pi == 0) {
          const target = entryTarget(plan);
          const isRamp = entry.kind == 'ramp';
          const prev: FacePlan | null = prevPlan;
          const stayDown = started && keepToolDown && prev != null
            && emitter.curZ < safeZ - 0.5
            && Math.hypot(target[0] - emitter.curX, target[1] - emitter.curY, materialTop - z) <= keepDist
            && everyOnSegment([emitter.curX, emitter.curY], target, stepSample, (x, y) => inSet(prev.endCleared, x, y));
          if (stayDown) {
            emitter.feedXY(target[0], target[1], cutFeed);
            if (isRamp) {
              emitRampEntry(emitter, path, emitter.curZ, z, plungeFeed, cutFeed);
            } else {
              emitter.feedZ(z, plungeFeed);
              emitter.feedXY(v[0], v[1], cutFeed);
            }
          } else {
            emitter.retractToSafe();
            emitter.rapidXYAtSafe(target[0], target[1]);
            emitter.rapidToClearance();
            if (isRamp) {
              emitter.feedZ(materialTop + 0.2, plungeFeed);
              emitRampEntry(emitter, path, materialTop + 0.2, z, plungeFeed, cutFeed);
            } else {
              emitter.feedZ(z, plungeFeed);
              emitter.feedXY(v[0], v[1], cutFeed);
            }
          }
        } else if (entry.kind == 'direct') {
          emitter.feedXY(v[0], v[1], cutFeed);
        } else if (entry.kind == 'staged') {
          emitter.feedXY(entry.via[0], entry.via[1], cutFeed);
          emitter.feedXY(v[0], v[1], cutFeed);
        } else if (entry.kind == 'plunge') {
          emitter.retractToSafe();
          emitter.rapidXYAtSafe(entry.via[0], entry.via[1]);
          emitter.rapidToClearance();
          emitter.feedZ(z, plungeFeed);
          emitter.feedXY(v[0], v[1], cutFeed);
        } else {
          emitter.retractToSafe();
          emitter.rapidXYAtSafe(v[0], v[1]);
          emitter.rapidToClearance();
          emitter.feedZ(materialTop + 0.2, plungeFeed);
          emitRampEntry(emitter, path, materialTop + 0.2, z, plungeFeed, cutFeed);
        }
        emitter.emitSegments2D(path.segs, cutFeed);
        started = true;
      }
      prevPlan = plan;
      emittedLevels++;
    }
    if (emittedLevels == 0) {
      return {
        ok: true,
        opId: op.id,
        name: op.name,
        type: op.type,
        toolNumber: tool.number,
        spindleRpm,
        gcodeLines: [],
        moves: 0,
        cycleTime: '00:00:00',
        message: 'All material was already cleared by earlier operations.',
      };
    }
    emitter.retractToSafe();

    const gcodeLines = emitter.lines;
    // Leftover targets matching touchnc_cam.py's `_targets` (selected faces, or all upward faces at baseFinalZ)
    const verifyTargets = selected.length > 0
      ? selected.map(f => f.id).sort((a, b) => a - b)
      : workFaces
        .filter(f => isHorizontalPlane(f, +1) && Math.abs(f.bounds.max[2] - baseFinalZ) < 0.05)
        .map(f => f.id)
        .sort((a, b) => a - b);
    const verify: NativeVerifyMeta = {targets: verifyTargets};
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
      verify,
    };
  } finally {
    for (const cs of owned) {
      try {
        cs.delete();
      } catch {
        // already deleted
      }
    }
  }
}
