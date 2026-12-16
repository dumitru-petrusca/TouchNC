import type {CrossSection, ManifoldToplevel} from 'manifold-3d';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  circlePoly, countMotionMoves, crossSectionFromPolys, crossSectionToPolys, distPointToPolys, distPointToSegment2D,
  ensureCcw, estimateLinesCycleTime, fmt, getWorkEdges, getWorkFaces, isHorizontalPlane, isVerticalWall,
  loadManifold, NativeOpInput, NativeOpResult, Path2DSegment, Poly2, polyArea, Pt2, resolveOpEdges,
  stitchSegmentsToLoops, stockOutlinePoly, tubeBorePoly, WorkEdgeInfo, WorkFaceInfo,
} from './nativeCamCommon';
import {
  AdaptiveGCodeEmitter, BBox2, buildInsideClearableCS, closestPointOnPolys, computeInsideDepths,
  findPoleOfInaccessibility, pointInPolysFast, polysBBox,
} from './nativeAdaptive';

/**
 * Native TypeScript + manifold-3d (Clipper2) `pocket` operation ([R121], [R132], [E59], [E69]).
 *
 * Mirrors `build_pocket_op` in scripts/touchnc_cam.py (FreeCAD `Path.Op.PocketShape`, `Offset` clearing
 * pattern, `StartAt = Center`):
 *  - targets: horizontal floor faces (redundant sidewalls of selected floors ignored), vertical walls
 *    (blind or through) or closed edge loops; region extraction reuses the adaptive op's
 *    `computeInsideDepths` / `buildInsideClearableCS` (open downward bores, keep rising islands, clip
 *    overhang shadows) plus FreeCAD's tube-bore skip disk (with its fallback); floors selected at
 *    several heights are pocketed one height at a time, top first, so none is cut below its own floor;
 *  - clearing: concentric offset rings of `validRegion = region.offset(-(R + stockToLeave))`, stepping
 *    inward by `stepoverPercent` of the tool diameter, cut from the centre (or the pre-cleared air)
 *    outward so every ring only engages one stepover of material; the outermost ring leaves exactly
 *    `stockToLeaveMm` on the walls; climb keeps the ring's uncut material on the right (M3 spindle),
 *    rings with nothing left to cut (e.g. the plunge band inside a tube bore) are skipped;
 *  - entries: never a straight plunge into solid: plunge in pre-cleared air (tube bore / outside the
 *    stock), helical ramp at the deepest point of each new centre, or a ramp along the ring when the
 *    tool barely fits;
 *  - links ([R132]): with `keepToolDown` (default) links shorter than 2 tool diameters stay down
 *    through already-cleared material (a level whose first ring is out of reach is re-planned from
 *    where the tool is), longer ones retract; `keepToolDown: false` retracts after every ring.
 */

const POCKET_TOOL_TYPES = new Set(['', 'FLAT', 'BULL', 'BALL']);
const POCKET_DEFAULT_STEPOVER = 50;
/** FreeCAD `RetractThreshold` = KEEP_TOOL_DOWN_FACTOR tool diameters (touchnc_cam.py, [R132]). */
const KEEP_TOOL_DOWN_FACTOR = 2.0;
const HELIX_RAMP_ANGLE_DEG = 5.0;
const MAX_RAMP_LAPS = 20;
/** Lift over the stock top for links at the first level when the pocket starts at the stock top (mm). */
const LIFT = 0.25;
const ROUND_SEGS = 36;
const MIN_COMPONENT_AREA = 1e-3;
/** Region faces smaller than this are dropped, like FreeCAD's helper faces (`f.Area > 0.5`). */
const MIN_REGION_FACE_AREA = 0.5;
/** Tool-centre slack used to turn swept (exactly 2R wide) bands into cleared centre areas (mm). */
const CLEARED_SLACK = 0.05;
const MAX_RING_NODES = 4000;

// ------------------------------------------------------------------ Small 2D helpers

function dist2(a: Pt2, b: Pt2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Number of round-join segments per full circle keeping the chord error under `tol` at radius `r`. */
function roundSegsFor(r: number, tol = 0.004): number {
  if (!(r > tol)) return ROUND_SEGS;
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r)));
  return Math.max(ROUND_SEGS, Math.min(720, Math.ceil((2 * Math.PI) / Math.max(step, 1e-3))));
}

/** Closest point on a closed loop, with the index of the segment `[i, i + 1]` it lies on. */
function closestOnLoop(loop: Poly2, p: Pt2): { pt: Pt2, seg: number, dist: number } {
  let best = Infinity;
  let bestPt: Pt2 = loop[0];
  let bestSeg = 0;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i], b = loop[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
    const q: Pt2 = [a[0] + t * dx, a[1] + t * dy];
    const d = dist2(q, p);
    if (d < best) {
      best = d;
      bestPt = q;
      bestSeg = i;
    }
  }
  return {pt: bestPt, seg: bestSeg, dist: best};
}

/** Rotates a closed loop so it starts at the point of the loop closest to `p` (inserted when needed). */
function rotateLoopToPoint(loop: Poly2, p: Pt2): Poly2 {
  const n = loop.length;
  if (n < 2) return loop;
  const {pt, seg} = closestOnLoop(loop, p);
  const a = loop[seg], b = loop[(seg + 1) % n];
  if (dist2(pt, a) <= 1e-4) return [...loop.slice(seg), ...loop.slice(0, seg)];
  if (dist2(pt, b) <= 1e-4) {
    const j = (seg + 1) % n;
    return [...loop.slice(j), ...loop.slice(0, j)];
  }
  const j = seg + 1;
  return [pt, ...loop.slice(j), ...loop.slice(0, j)];
}

/**
 * True when the straight segment a -> b stays inside every region of `regions` (sampled). Points within
 * 5 µm of a region's boundary count as inside: the outermost ring lies exactly on the valid region's
 * boundary.
 */
function segmentInside(a: Pt2, b: Pt2, regions: Array<{ polys: Poly2[], bbox: BBox2 }>, step: number): boolean {
  const d = dist2(a, b);
  const n = Math.max(2, Math.ceil(d / Math.max(step, 0.05)));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    for (const r of regions) {
      if (!pointInPolysFast(x, y, r.polys, r.bbox) && !(r.polys.length > 0 && distPointToPolys(x, y, r.polys) <= 0.005)) {
        return false;
      }
    }
  }
  return true;
}

/** Nearest point of the cleared tool-centre area to `p`, nudged slightly inside it. */
function nearestClearedPoint(p: Pt2, cleared: Poly2[], bbox: BBox2): Pt2 | null {
  if (cleared.length == 0) return null;
  if (pointInPolysFast(p[0], p[1], cleared, bbox)) return p;
  const {pt} = closestPointOnPolys(p[0], p[1], cleared);
  const dx = pt[0] - p[0], dy = pt[1] - p[1];
  const len = Math.hypot(dx, dy);
  if (len > 1e-6) {
    for (const nudge of [CLEARED_SLACK, 0.02, 0.005]) {
      const q: Pt2 = [pt[0] + (dx / len) * nudge, pt[1] + (dy / len) * nudge];
      if (pointInPolysFast(q[0], q[1], cleared, bbox)) return q;
    }
  }
  return pt;
}

function polylineLength(pts: Pt2[], closed: boolean): number {
  let total = 0;
  for (let i = 0; i + 1 < pts.length; i++) total += dist2(pts[i], pts[i + 1]);
  if (closed && pts.length > 1) total += dist2(pts[pts.length - 1], pts[0]);
  return total;
}

function segmentLength(seg: Path2DSegment): number {
  if (seg.kind == 'line') return Math.hypot(seg.x1 - seg.x0, seg.y1 - seg.y0);
  const a0 = Math.atan2(seg.y0 - seg.cy, seg.x0 - seg.cx);
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  let sw = seg.ccw ? a1 - a0 : a0 - a1;
  while (sw <= 1e-9) sw += 2 * Math.PI;
  while (sw > 2 * Math.PI) sw -= 2 * Math.PI;
  return sw * seg.r;
}

function deleteAll(list: Array<CrossSection | null | undefined>) {
  for (const cs of list) cs?.delete();
}

// ------------------------------------------------------------------ Arc fitting

/** Max radial deviation of ring vertices from a fitted arc (mm). */
const ARC_FIT_TOL = 0.015;
/**
 * Max bulge of a fitted arc beyond each polyline chord it replaces (mm). Ring vertices come from the
 * STEP tessellation, whose vertices lie on the true curved walls while its chords cut inside them
 * (about 0.03 mm for OCCT's default on a Ø80 bore): an arc through the vertices follows the real wall.
 */
const ARC_MAX_SAG = 0.03;

interface ArcFit {
  cx: number
  cy: number
  r: number
  ccw: boolean
}

/** Least-squares (Kasa) circle through `v[i..j]`, in centred coordinates for numerical stability. */
function lsqCircle(v: Pt2[], i: number, j: number): { cx: number, cy: number, r: number } | null {
  const n = j - i + 1;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (let k = i; k <= j; k++) {
    mx += v[k][0];
    my += v[k][1];
  }
  mx /= n;
  my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (let k = i; k <= j; k++) {
    const u = v[k][0] - mx, w = v[k][1] - my;
    suu += u * u;
    svv += w * w;
    suv += u * w;
    suuu += u * u * u;
    svvv += w * w * w;
    suvv += u * w * w;
    svuu += w * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-18) return null;
  const bu = 0.5 * (suuu + suvv), bv = 0.5 * (svvv + svuu);
  const uc = (bu * svv - bv * suv) / det;
  const vc = (bv * suu - bu * suv) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  return isFinite(r) ? {cx: uc + mx, cy: vc + my, r} : null;
}

/**
 * Least-squares circle of `v[i..j]` when every vertex lies within ARC_FIT_TOL of it, the vertices
 * advance monotonically around it (< 352 deg) and no chord bulges more than ARC_MAX_SAG. Robust to the
 * dense, slightly noisy vertices of Clipper offset rings.
 */
function tryFitArc(v: Pt2[], i: number, j: number): ArcFit | null {
  if (j - i < 3) return null;
  const c = lsqCircle(v, i, j);
  if (!c || c.r < 0.2 || c.r > 5000) return null;
  if (Math.abs(Math.hypot(v[i][0] - c.cx, v[i][1] - c.cy) - c.r) > ARC_FIT_TOL) return null;
  let prev = Math.atan2(v[i][1] - c.cy, v[i][0] - c.cx);
  let sign = 0;
  let sweep = 0;
  for (let k = i + 1; k <= j; k++) {
    if (Math.abs(Math.hypot(v[k][0] - c.cx, v[k][1] - c.cy) - c.r) > ARC_FIT_TOL) return null;
    const a = Math.atan2(v[k][1] - c.cy, v[k][0] - c.cx);
    let da = a - prev;
    while (da <= -Math.PI) da += 2 * Math.PI;
    while (da > Math.PI) da -= 2 * Math.PI;
    if (Math.abs(da) <= 1e-9 || Math.abs(da) > Math.PI / 2) return null;
    const sg = da > 0 ? 1 : -1;
    if (sign == 0) sign = sg;
    else if (sg != sign) return null;
    const half = 0.5 * dist2(v[k], v[k - 1]);
    if (half >= c.r || c.r - Math.sqrt(c.r * c.r - half * half) > ARC_MAX_SAG) return null;
    sweep += Math.abs(da);
    prev = a;
  }
  if (sweep > 2 * Math.PI * 0.98) return null;
  return {cx: c.cx, cy: c.cy, r: c.r, ccw: sign > 0};
}

/**
 * Drops ring vertices lying within `tol` of the chord between their neighbours (Clipper keeps the
 * collinear T-junction points of the face triangulation), never the start vertex.
 */
function removeCollinearClosed(pts: Poly2, tol = 0.002): Poly2 {
  if (pts.length <= 3) return pts;
  const out: Poly2 = [pts[0]];
  for (let k = 1; k < pts.length; k++) {
    const prev = out[out.length - 1];
    const next = pts[(k + 1) % pts.length];
    const cur = pts[k];
    if (dist2(prev, cur) < 1e-5) continue;
    if (distPointToSegment2D(cur[0], cur[1], prev[0], prev[1], next[0], next[1]) > tol) out.push(cur);
  }
  return out.length >= 3 ? out : pts;
}

/**
 * Replaces runs of ring vertices by G2/G3 arcs (split below 175 deg) and keeps the rest as lines.
 */
function fitRingArcs(ring: Pt2[], closed: boolean): Path2DSegment[] {
  const pts = closed ? removeCollinearClosed(ring) : ring;
  const v = closed && pts.length > 1 ? [...pts, pts[0]] : pts;
  const n = v.length;
  const out: Path2DSegment[] = [];
  const pushLines = (a: number, b: number) => {
    for (let k = a; k < b; k++) {
      if (dist2(v[k], v[k + 1]) > 1e-5) out.push({kind: 'line', x0: v[k][0], y0: v[k][1], x1: v[k + 1][0], y1: v[k + 1][1]});
    }
  };
  let i = 0;
  while (i < n - 1) {
    // longest arc from vertex i: grow the window by doubling (short windows of zig-zagging vertices
    // may not fit while longer ones do), then binary-search the end between the last fit and a miss
    let lo = -1;
    let fit: ArcFit | null = null;
    let hi = -1;
    for (let len = 3; i + 3 < n; len *= 2) {
      const jj = Math.min(n - 1, i + len);
      const f = tryFitArc(v, i, jj);
      if (f) {
        lo = jj;
        fit = f;
      } else if (lo >= 0) {
        hi = jj;
        break;
      }
      if (jj == n - 1 || len > 1 << 14) break;
    }
    if (fit && hi > lo) {
      while (hi > lo + 1) {
        const mid = (lo + hi) >> 1;
        const f = tryFitArc(v, i, mid);
        if (f) {
          lo = mid;
          fit = f;
        } else {
          hi = mid;
        }
      }
    }
    if (!fit || lo < 0) {
      pushLines(i, i + 1);
      i++;
      continue;
    }
    // split into pieces below 175 deg at vertices
    const angleOf = (k: number) => Math.atan2(v[k][1] - fit!.cy, v[k][0] - fit!.cx);
    const cum: number[] = [0];
    for (let k = i + 1; k <= lo; k++) {
      let da = fit.ccw ? angleOf(k) - angleOf(k - 1) : angleOf(k - 1) - angleOf(k);
      while (da < 0) da += 2 * Math.PI;
      cum.push(cum[cum.length - 1] + da);
    }
    const total = cum[cum.length - 1];
    const parts = Math.max(1, Math.ceil(total / (Math.PI * 0.97)));
    let a = i;
    for (let pIdx = 1; pIdx <= parts; pIdx++) {
      let b = lo;
      if (pIdx < parts) {
        const target = (total * pIdx) / parts;
        b = a + 1;
        while (b < lo && cum[b - i] < target) b++;
      }
      if (b <= a) continue;
      if (b - a >= 2) {
        out.push({kind: 'arc', x0: v[a][0], y0: v[a][1], x1: v[b][0], y1: v[b][1], cx: fit.cx, cy: fit.cy, r: fit.r, ccw: fit.ccw});
      } else {
        pushLines(a, b);
      }
      a = b;
    }
    i = lo;
  }
  return out;
}

/** Drops region components smaller than `minArea` (FreeCAD keeps helper faces with `Area > 0.5`). */
function dropSmallComponents(wasm: ManifoldToplevel, cs: CrossSection, minArea: number): CrossSection {
  const parts = cs.decompose();
  const keep = parts.filter(p => !p.isEmpty() && p.area() > minArea);
  const out = wasm.CrossSection.compose(keep); // compose([]) is empty; `new CrossSection([])` throws
  deleteAll(parts);
  return out;
}

// ------------------------------------------------------------------ Offset ring tree

interface RingNode {
  cs: CrossSection
  polys: Poly2[]
  children: RingNode[]
  loops: RingLoop[]
  complete: boolean
}

interface RingLoop {
  node: RingNode
  /** Closed loop in Clipper orientation (CCW outer contour, CW contour around an island). */
  pts: Poly2
  done: boolean
}

/**
 * Builds the tree of concentric offset rings of one connected valid region: a node's children are the
 * components of the node region offset inward by the stepover `s`. With a stepover above 50 % an extra
 * ring at offset R covers cores the next ring would miss (FreeCAD reduces the stepover likewise unless
 * `ForceMaxStepOver`).
 */
function buildRingTree(
  comp: CrossSection, s: number, R: number,
): { root: RingNode, all: RingNode[] } {
  const all: RingNode[] = [];
  const make = (cs: CrossSection): RingNode => {
    const polys = crossSectionToPolys(cs);
    const node: RingNode = {cs, polys, children: [], loops: [], complete: false};
    node.loops = polys.map(pts => ({node, pts, done: false}));
    all.push(node);
    return node;
  };
  const root = make(comp.translate(0, 0));
  const stack = [root];
  while (stack.length > 0 && all.length < MAX_RING_NODES) {
    const node = stack.pop()!;
    const raw = node.cs.offset(-s, 'Round', 2, ROUND_SEGS);
    const next = raw.simplify(0.002);
    raw.delete();
    if (!next.isEmpty()) {
      for (const c of next.decompose()) {
        if (c.isEmpty() || c.area() < MIN_COMPONENT_AREA) {
          c.delete();
          continue;
        }
        const child = make(c);
        node.children.push(child);
        stack.push(child);
      }
    }
    if (s > R + 1e-6) insertCoreRings(node, next, R, make);
    next.delete();
  }
  return {root, all};
}

/** Stepover above 50 %: inserts a ring at offset R where the next ring would leave an uncut core. */
function insertCoreRings(node: RingNode, next: CrossSection, R: number, make: (cs: CrossSection) => RingNode) {
  const core = node.cs.offset(-R, 'Round', 2, ROUND_SEGS);
  if (core.isEmpty()) {
    core.delete();
    return;
  }
  const covered = next.isEmpty() ? null : next.offset(R + 0.01, 'Round', 2, ROUND_SEGS);
  const uncovered = covered ? core.subtract(covered) : core.translate(0, 0);
  covered?.delete();
  if (uncovered.isEmpty() || uncovered.area() < 0.01) {
    deleteAll([core, uncovered]);
    return;
  }
  for (const k of core.decompose()) {
    const hit = k.intersect(uncovered);
    const a = hit.isEmpty() ? 0 : hit.area();
    hit.delete();
    if (a < 0.01) {
      k.delete();
      continue;
    }
    const kNode = make(k);
    const inside = node.children.filter(ch => {
      const ix = ch.cs.intersect(k);
      const ia = ix.isEmpty() ? 0 : ix.area();
      ix.delete();
      return ia > 1e-4;
    });
    kNode.children = inside;
    node.children = node.children.filter(ch => !inside.includes(ch));
    node.children.push(kNode);
  }
  deleteAll([core, uncovered]);
}

function refreshComplete(node: RingNode): boolean {
  let ok = true;
  for (const ch of node.children) {
    if (!refreshComplete(ch)) ok = false;
  }
  node.complete = ok && node.loops.every(l => l.done);
  return node.complete;
}

// ------------------------------------------------------------------ Component plan

type PlanStep =
  | { kind: 'helix', cx: number, cy: number, r: number }
  | { kind: 'ramp', pts: Poly2, segs: Path2DSegment[] }
  | { kind: 'loop', pts: Poly2, segs: Path2DSegment[], lead: Pt2, cleared: Poly2[], clearedBBox: BBox2 };

interface ComponentPlan {
  compPolys: Poly2[]
  compBBox: BBox2
  steps: PlanStep[]
  /** XY where the plan's first step starts (lead point or helix start). */
  firstPt: Pt2
}

/**
 * Plans one connected valid region once for all Z levels: the ring order (children before parents,
 * nearest first), helix/ramp entries where no ring touches cleared material, and for every ring the
 * cleared tool-centre area it can be reached through and its lead-in point. `startPt` (the tool's XY
 * when the level begins, uncut at the new depth) only steers the nearest-first choices.
 */
function planComponent(
  wasm: ManifoldToplevel,
  comp: CrossSection,
  airMat: CrossSection | null,
  s: number,
  R: number,
  toolDia: number,
  climb: boolean,
  startPt: Pt2 | null = null,
): ComponentPlan | null {
  const compPolys = crossSectionToPolys(comp);
  if (compPolys.length == 0) return null;
  const compBBox = polysBBox(compPolys);
  const {root, all} = buildRingTree(comp, s, R);
  const loops = all.flatMap(n => n.loops);
  const leadThresh = 2 * s + 0.05;
  const steps: PlanStep[] = [];
  const bandSegs = roundSegsFor(R);

  const compPad = comp.offset(R + 1, 'Round', 2, ROUND_SEGS);
  let clearedMat: CrossSection = airMat ? airMat.intersect(compPad) : wasm.CrossSection.compose([]);
  compPad.delete();
  let cleared: Poly2[] = [];
  let clearedBBox: BBox2 = polysBBox([]);
  const refreshCleared = () => {
    const er = clearedMat.offset(-(R - CLEARED_SLACK), 'Round', 2, ROUND_SEGS);
    const c = er.intersect(comp);
    er.delete();
    cleared = crossSectionToPolys(c);
    c.delete();
    clearedBBox = polysBBox(cleared);
  };
  const addMaterial = (cs: CrossSection) => {
    const u = clearedMat.add(cs);
    clearedMat.delete();
    cs.delete();
    const simp = u.simplify(0.001);
    u.delete();
    clearedMat = simp;
  };
  /** The band a ring's tool disc sweeps, split into its two sides (`pts` CCW: inner side on the left). */
  const loopBands = (pts: Poly2) => {
    const inside = crossSectionFromPolys(wasm, [ensureCcw(pts)], 'Positive');
    const grown = inside.offset(R, 'Round', 2, bandSegs);
    const shrunk = inside.offset(-R, 'Round', 2, bandSegs);
    return {inside, grown, shrunk};
  };
  const clearedShare = (band: CrossSection): number => {
    const a = band.isEmpty() ? 0 : band.area();
    if (a < 1e-6) return 0;
    const c = band.intersect(clearedMat);
    const ca = c.isEmpty() ? 0 : c.area();
    c.delete();
    return ca / a;
  };
  /**
   * Orients a ring for the cut direction from the side its material is on. Climb milling with a
   * clockwise (M3) spindle keeps the material on the right of the travel: rings cut outward from the
   * cleared centre (or from pre-cleared air inside them, such as a tube bore) run CCW, rings closing in
   * on an island run CW. When neither side is cleared yet, the Clipper orientation (CCW outer, CW
   * around islands) is used. Conventional reverses the ring. Then adds its swath to the cleared stock.
   * Returns null for a ring whose whole swath is already cleared (e.g. the plunge band inside a tube
   * bore): it would cut nothing.
   */
  const orientAndSweep = (clipperPts: Poly2): Poly2 | null => {
    const ccw = ensureCcw(clipperPts);
    const {inside, grown, shrunk} = loopBands(ccw);
    const band = grown.subtract(shrunk);
    const bandArea = band.isEmpty() ? 0 : band.area();
    const fresh = band.subtract(clearedMat);
    const freshArea = fresh.isEmpty() ? 0 : fresh.area();
    fresh.delete();
    if (freshArea < Math.max(0.02, 0.002 * bandArea)) {
      deleteAll([inside, grown, shrunk, band]);
      return null;
    }
    const inBand = inside.subtract(shrunk);
    const outBand = grown.subtract(inside);
    const fi = clearedShare(inBand), fo = clearedShare(outBand);
    deleteAll([inBand, outBand, inside, grown, shrunk]);
    const materialOutside = Math.abs(fi - fo) < 0.05 ? polyArea(clipperPts) > 0 : fi > fo;
    const climbPts = materialOutside ? ccw : [...ccw].reverse();
    addMaterial(band);
    return climb ? climbPts : [...climbPts].reverse();
  };

  try {
    refreshComplete(root);
    refreshCleared();

    // `cur`: where the tool is, at depth in cleared material; `ref`: steers the nearest-first choices
    let cur: Pt2 | null = null;
    let ref: Pt2 | null = startPt;
    let forcedNode: RingNode | null = null;
    const entered = new Set<RingNode>();
    const sampleStep = Math.min(0.5, R * 0.25);
    const guardMax = loops.length * 3 + 10;

    for (let guard = 0; guard < guardMax; guard++) {
      const ready = loops.filter(l => !l.done && l.node.children.every(c => c.complete));
      if (ready.length == 0) break;

      // 1. A ready ring that touches cleared material (or air): nearest to the tool first.
      let best: { loop: RingLoop, start: Pt2, lead: Pt2, score: number } | null = null;
      for (const l of ready) {
        const forced = forcedNode != null && l.node === forcedNode;
        const cands: Pt2[] = [];
        if (ref) cands.push(closestOnLoop(l.pts, ref).pt);
        const n = l.pts.length;
        const stride = Math.max(1, Math.floor(n / 24));
        for (let i = 0; i < n; i += stride) cands.push(l.pts[i]);
        let pick: { start: Pt2, lead: Pt2, score: number } | null = null;
        for (let ci = 0; ci < cands.length; ci++) {
          const start = cands[ci];
          let lead = nearestClearedPoint(start, cleared, clearedBBox);
          if (!lead && forced && cur) lead = cur;
          if (!lead) continue;
          const adj = dist2(lead, start);
          if (adj > leadThresh && !forced) continue;
          const score = (ref ? dist2(ref, start) : 0) + adj;
          if (!pick || score < pick.score - 1e-9) pick = {start, lead, score};
          if (ci == 0 && ref && adj <= leadThresh) break; // the nearest point already touches cleared stock
        }
        if (pick && (!best || pick.score < best.score - 1e-9)) best = {loop: l, ...pick};
      }

      if (best) {
        // A straight stepover from where the tool is beats a detour to a slightly nearer cleared point.
        if (cur && dist2(cur, best.start) <= Math.min(leadThresh, dist2(best.lead, best.start) + 0.5 * s)) {
          best.lead = cur;
        }
        // Lead-in must stay inside the valid region; otherwise start the ring at its point nearest the lead.
        const oriented = orientAndSweep(best.loop.pts);
        best.loop.done = true;
        refreshComplete(root);
        if (!oriented) continue; // already cleared: nothing to cut
        let rotated = rotateLoopToPoint(oriented, best.start);
        let start = rotated[0];
        if (!segmentInside(best.lead, start, [{polys: compPolys, bbox: compBBox}], sampleStep)) {
          rotated = rotateLoopToPoint(oriented, best.lead);
          start = rotated[0];
        }
        steps.push({
          kind: 'loop',
          pts: rotated,
          segs: fitRingArcs(rotated, true),
          lead: best.lead,
          cleared,
          clearedBBox,
        });
        refreshCleared();
        cur = start;
        ref = start;
        forcedNode = null;
        continue;
      }

      // 2. No ring touches cleared material: enter at the deepest point of the nearest ready centre.
      let target = ready[0];
      if (ref) {
        let bd = Infinity;
        for (const l of ready) {
          const d = closestOnLoop(l.pts, ref).dist;
          if (d < bd) {
            bd = d;
            target = l;
          }
        }
      } else {
        let bestDepth = -Infinity;
        for (const l of ready) {
          const pole = findPoleOfInaccessibility(l.node.polys, 0.05);
          const depth = distPointToPolys(pole.x, pole.y, compPolys);
          if (depth > bestDepth) {
            bestDepth = depth;
            target = l;
          }
        }
      }
      const node = target.node;
      if (entered.has(node)) {
        // Already entered here (numerical corner case): accept the closest ring of this centre.
        forcedNode = node;
        continue;
      }
      entered.add(node);
      const pole = findPoleOfInaccessibility(node.polys, 0.02);
      const P: Pt2 = [pole.x, pole.y];
      const rMax = distPointToPolys(P[0], P[1], compPolys) - 0.03;
      if (rMax >= 0.1 * toolDia) {
        const r = Math.min(0.45 * toolDia, rMax);
        steps.push({kind: 'helix', cx: P[0], cy: P[1], r});
        addMaterial(wasm.CrossSection.circle(r + R, roundSegsFor(r + R)).translate(P[0], P[1]));
        refreshCleared();
        cur = [P[0] + r, P[1]];
        ref = cur;
        forcedNode = node;
      } else {
        // The tool barely fits: ramp down along the ring itself, then cut it at depth.
        let nearest = target;
        let nd = Infinity;
        for (const l of node.loops) {
          if (l.done) continue;
          const d = closestOnLoop(l.pts, P).dist;
          if (d < nd) {
            nd = d;
            nearest = l;
          }
        }
        const oriented = orientAndSweep(nearest.pts);
        nearest.done = true;
        refreshComplete(root);
        if (!oriented) continue;
        const rotated = rotateLoopToPoint(oriented, P);
        const segs = fitRingArcs(rotated, true);
        steps.push({kind: 'ramp', pts: rotated, segs});
        steps.push({kind: 'loop', pts: rotated, segs, lead: rotated[0], cleared, clearedBBox});
        refreshCleared();
        cur = rotated[0];
        ref = cur;
        forcedNode = node;
      }
    }

    if (!steps.some(st => st.kind == 'loop')) return null;
    const first = steps[0];
    const firstPt: Pt2 = first.kind == 'helix'
      ? [first.cx + first.r, first.cy]
      : first.kind == 'ramp' ? first.pts[0] : first.lead;
    return {compPolys, compBBox, steps, firstPt};
  } finally {
    clearedMat.delete();
    for (const n of all) n.cs.delete();
  }
}

// ------------------------------------------------------------------ Regions & depths

interface TargetGroup {
  faces: WorkFaceInfo[]
  edges: WorkEdgeInfo[]
}

/**
 * Floors selected at several heights (alone or with their own sidewalls) are pocketed as one group per
 * floor height, top first, so no region is cut below its own selected floor ([R121] floor clamping).
 */
function splitTargetGroups(selectedFaces: WorkFaceInfo[], selectedEdges: WorkEdgeInfo[]): TargetGroup[] {
  const single = [{faces: selectedFaces, edges: selectedEdges}];
  if (selectedEdges.length > 0) return single;
  const floors = selectedFaces.filter(f => isHorizontalPlane(f, +1));
  if (floors.length < 2) return single;
  const floorEdgeIds = new Set(floors.flatMap(f => f.edgeIds));
  const others = selectedFaces.filter(f => !floors.includes(f));
  if (others.some(f => !(isVerticalWall(f) && f.edgeIds.some(e => floorEdgeIds.has(e))))) return single;
  const sorted = [...floors].sort((a, b) => b.bounds.min[2] - a.bounds.min[2]);
  const clusters: WorkFaceInfo[][] = [];
  for (const f of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(last[0].bounds.min[2] - f.bounds.min[2]) < 0.05
      && Math.abs(last[0].bounds.max[2] - f.bounds.max[2]) < 0.05) {
      last.push(f);
    } else {
      clusters.push([f]);
    }
  }
  if (clusters.length < 2) return single;
  return clusters.map(c => ({faces: c, edges: []}));
}

/** FreeCAD `make_tube_skip_disk`: the empty bore centre, shrunk to keep a (D + 2 mm) plunge band. */
function tubeSkipDisk(setup: CamGenerateSetupPayload, toolDia: number, leave: number): Poly2 | null {
  if (String(setup.stockShape || '').toLowerCase() != 'tube' || !setup.stockInnerDiameterMm) return null;
  const innerR = setup.stockInnerDiameterMm / 2;
  const skipR = innerR - toolDia - 2 * leave - 2;
  if (skipR <= 2) return null;
  const {min, max} = setup.workStockBounds;
  return circlePoly(0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), skipR, 0.01, true);
}

/** FreeCAD `build_edge_loop_air_skip_faces` precondition: exactly one closed, flat edge loop. */
function isSingleFlatEdgeLoop(edges: WorkEdgeInfo[]): boolean {
  if (edges.length == 0) return false;
  const zMin = Math.min(...edges.map(e => e.bounds.min[2]));
  const zMax = Math.max(...edges.map(e => e.bounds.max[2]));
  if (zMax - zMin > 0.05) return false;
  const segs: Array<[Pt2, Pt2]> = [];
  for (const e of edges) {
    for (let i = 0; i + 1 < e.points.length; i++) {
      const a: Pt2 = [e.points[i][0], e.points[i][1]];
      const b: Pt2 = [e.points[i + 1][0], e.points[i + 1][1]];
      if (dist2(a, b) > 1e-4) segs.push([a, b]);
    }
  }
  return stitchSegmentsToLoops(segs, 0.05).length == 1;
}

/** Pre-cleared air at every depth: the tube stock's bore and anything outside the stock outline. */
function buildAirMaterial(wasm: ManifoldToplevel, setup: CamGenerateSetupPayload, near: CrossSection): CrossSection | null {
  const parts: CrossSection[] = [];
  const bore = tubeBorePoly(setup, 0.01);
  if (bore) parts.push(crossSectionFromPolys(wasm, [bore], 'Positive'));
  const bb = near.bounds();
  const pad = 50;
  const big = crossSectionFromPolys(wasm, [[
    [bb.min[0] - pad, bb.min[1] - pad], [bb.max[0] + pad, bb.min[1] - pad],
    [bb.max[0] + pad, bb.max[1] + pad], [bb.min[0] - pad, bb.max[1] + pad],
  ]], 'Positive');
  const outline = crossSectionFromPolys(wasm, [stockOutlinePoly(setup, 0.01)], 'Positive');
  const outside = big.subtract(outline);
  deleteAll([big, outline]);
  if (!outside.isEmpty()) parts.push(outside);
  else outside.delete();
  if (parts.length == 0) return null;
  if (parts.length == 1) return parts[0];
  const u = wasm.CrossSection.union(parts);
  deleteAll(parts);
  return u;
}

interface GroupRegion {
  startZ: number
  finalZ: number
  floorZ: number | null
  /** Tool-centre region (`clearable.offset(-(R + stockToLeave))`), owned. */
  valid: CrossSection
  /** Pre-cleared air (tube bore, outside the stock), owned. */
  air: CrossSection | null
}

// ------------------------------------------------------------------ G-code emission

interface EmitConfig {
  stockTop: number
  safeZ: number
  clearanceZ: number
  cutFeed: number
  plungeFeed: number
  toolDia: number
  keepToolDown: boolean
  maxKeepDown: number
  climb: boolean
}

/** Pocket linking on top of the adaptive op's FluidNC-safe emitter (G0 only above the stock). */
class PocketLinker {
  readonly e: AdaptiveGCodeEmitter;
  private started = false;

  constructor(private readonly c: EmitConfig) {
    this.e = new AdaptiveGCodeEmitter(c.stockTop, c.safeZ, c.clearanceZ, c.cutFeed, c.plungeFeed, c.cutFeed);
  }

  get pos(): Pt2 {
    return [this.e.curX, this.e.curY];
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** True when a keep-tool-down link from the tool to `target` would stay in the pocket ([R132]). */
  canReach(target: Pt2, comp: { polys: Poly2[], bbox: BBox2 }): boolean {
    return this.canStayDown(target) && segmentInside(this.pos, target, [comp], Math.min(0.5, this.c.toolDia * 0.125));
  }

  private canStayDown(target: Pt2): boolean {
    return this.c.keepToolDown && this.started && this.e.curZ < this.c.safeZ - 0.5
      && dist2(this.pos, target) <= this.c.maxKeepDown;
  }

  private retractTo(target: Pt2) {
    this.e.retractToSafe();
    this.e.rapidXYAtSafe(target[0], target[1]);
    this.started = true;
  }

  /**
   * Brings the tool to `target` at `passZ`, where `target` is a tool-centre position already cleared at
   * `passZ` (pre-cleared air or an earlier ring): through material cleared at this depth, else at the
   * previous level (`prevZ`), else via the safe height. The final descent is always in cleared space.
   */
  toClearedPoint(
    target: Pt2, passZ: number, prevZ: number,
    cleared: { polys: Poly2[], bbox: BBox2 }, comp: { polys: Poly2[], bbox: BBox2 },
    afterEntry = false,
  ) {
    const {e, c} = this;
    const atDepth = Math.abs(e.curZ - passZ) <= 0.02;
    if (this.started && atDepth && dist2(this.pos, target) <= 0.005) return;
    const step = Math.min(0.5, c.toolDia * 0.125);
    // Right after a helix/ramp entry the first ring is reached through the entry's own cleared disc,
    // even when every pass retracts (`keepToolDown: false` retracts after passes, not entries).
    const down = this.canStayDown(target)
      || (afterEntry && this.started && atDepth && dist2(this.pos, target) <= c.maxKeepDown);
    if (down) {
      if (atDepth && segmentInside(this.pos, target, [cleared, comp], step)) {
        // through material already cut at this depth: stay on the floor (FreeCAD links at depth too)
        e.feedXY(target[0], target[1], c.cutFeed);
        return;
      }
      if (this.canStayDown(target) && segmentInside(this.pos, target, [comp], step)) {
        const upZ = this.upperLinkZ(prevZ);
        if (e.curZ < upZ - 1e-4) e.feedZ(upZ, c.cutFeed);
        e.feedXY(target[0], target[1], c.cutFeed);
        e.feedZ(passZ, c.plungeFeed);
        return;
      }
    }
    this.retractTo(target);
    e.rapidToClearance();
    e.feedZ(passZ, c.plungeFeed);
  }

  /** Brings the tool above `target` (a ramp/helix start) at the previous level or at the safe height. */
  toRampStart(target: Pt2, prevZ: number, comp: { polys: Poly2[], bbox: BBox2 }) {
    const {e, c} = this;
    const step = Math.min(0.5, c.toolDia * 0.125);
    if (this.canStayDown(target) && segmentInside(this.pos, target, [comp], step)) {
      const upZ = this.upperLinkZ(prevZ);
      if (e.curZ < upZ - 1e-4) e.feedZ(upZ, c.cutFeed);
      e.feedXY(target[0], target[1], c.cutFeed);
      return;
    }
    this.retractTo(target);
  }

  /**
   * Height of links over the previous level: its floor, which the whole region cleared (the pocket
   * start for the first level), lifted clear of the stock top when that is the stock top itself.
   */
  private upperLinkZ(prevZ: number): number {
    return prevZ >= this.c.stockTop - 1e-3 ? prevZ + LIFT : prevZ;
  }

  private descendTo(rampStartZ: number) {
    const {e, c} = this;
    if (e.curZ > rampStartZ + 1e-4) {
      if (e.curZ > c.clearanceZ + 1e-4) e.rapidToClearance();
      e.feedZ(rampStartZ, c.plungeFeed);
    } else if (e.curZ < rampStartZ - 1e-4) {
      e.feedZ(rampStartZ, c.cutFeed);
    }
  }

  /** Helical ramp (<= 5 deg) from `rampStartZ` to `passZ`, then a flat clean-up circle; turns with the cut direction. */
  helix(cx: number, cy: number, r: number, rampStartZ: number, passZ: number) {
    const {e, c} = this;
    this.descendTo(rampStartZ);
    const sx = cx + r, sy = cy, ox = cx - r, oy = cy;
    const drop = Math.max(0, rampStartZ - passZ);
    const pitch = Math.max(0.15, 2 * Math.PI * r * Math.tan((HELIX_RAMP_ANGLE_DEG * Math.PI) / 180));
    const halfTurns = 2 * Math.max(1, Math.ceil(drop / pitch));
    for (let h = 1; h <= halfTurns; h++) {
      const z = rampStartZ - (drop * h) / halfTurns;
      const toOpp = h % 2 == 1;
      e.emitArc(toOpp ? ox : sx, toOpp ? oy : sy, cx, cy, c.climb, z, c.plungeFeed);
    }
    e.emitArc(ox, oy, cx, cy, c.climb, passZ, c.cutFeed);
    e.emitArc(sx, sy, cx, cy, c.climb, passZ, c.cutFeed);
  }

  /** Ramps down along a closed ring (<= 5 deg, at most MAX_RAMP_LAPS laps) ending at its start at `passZ`. */
  ramp(pts: Poly2, segs: Path2DSegment[], rampStartZ: number, passZ: number) {
    const {e, c} = this;
    this.descendTo(rampStartZ);
    const drop = Math.max(0, rampStartZ - passZ);
    const perim = segs.reduce((s, g) => s + segmentLength(g), 0) || polylineLength(pts, true);
    if (perim < 0.5 || segs.length == 0) {
      e.feedZ(passZ, c.plungeFeed); // ring is a point: nothing to ramp along
      return;
    }
    const tanA = Math.tan((HELIX_RAMP_ANGLE_DEG * Math.PI) / 180);
    const laps = Math.min(MAX_RAMP_LAPS, Math.max(1, Math.ceil(drop / (perim * tanA))));
    const total = laps * perim;
    let travelled = 0;
    for (let lap = 0; lap < laps; lap++) {
      for (const g of segs) {
        travelled += segmentLength(g);
        const z = rampStartZ - drop * Math.min(1, travelled / total);
        if (g.kind == 'arc') e.emitArc(g.x1, g.y1, g.cx, g.cy, g.ccw, z, c.plungeFeed);
        else e.feedXYZ(g.x1, g.y1, z, c.plungeFeed);
      }
    }
    e.feedZ(passZ, c.plungeFeed);
  }

  cut(segs: Path2DSegment[], start: Pt2, lead: Pt2) {
    const {e, c} = this;
    if (dist2(lead, start) > 0.005) e.feedXY(start[0], start[1], c.cutFeed);
    e.emitSegments2D(segs, c.cutFeed);
    if (!c.keepToolDown) e.retractToSafe();
  }

  finish(): string[] {
    this.e.retractToSafe();
    return this.e.lines;
  }
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native TypeScript/WASM concentric offset pocket clearing G-code (`pocket`, [R121], [E59],
 * [R132], [E69]): the op's body only (mm, absolute, relative arc centres), starting and ending at the
 * safe height; `assembleNativeProgram` adds the header, tool change and spindle blocks.
 */
export async function generateNativePocket(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpResult => ({ok: false, opId: op.id, name: op.name, type: op.type, error});

  // 1. Tool & parameters (camGenerator's flat / bull-nose / ball validation)
  const toolDia = Number(tool?.diameterMm ?? 0);
  if (!(toolDia > 0) || !isFinite(toolDia)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const rawType = String(tool.type || '').trim().toUpperCase();
  if (!POCKET_TOOL_TYPES.has(rawType)) {
    return fail(`Pocket needs a flat, bull-nose or ball endmill; T${tool.number} (${tool.name}) is ${rawType}.`);
  }
  const R = toolDia / 2;
  const stockLeave = Math.max(0, Number(op.stockToLeaveMm ?? 0) || 0);
  const rawStepover = Number(op.stepoverPercent);
  // FreeCAD: StepOver = clamp(round(stepoverPercent), 1, 100), PocketShape default 50 %
  const stepoverPct = op.stepoverPercent != undefined && isFinite(rawStepover)
    ? Math.max(1, Math.min(100, Math.round(rawStepover)))
    : POCKET_DEFAULT_STEPOVER;
  const s = toolDia * (stepoverPct / 100);
  const climb = String(op.cutDirection || 'climb').toLowerCase() != 'conventional';
  const keepToolDown = op.keepToolDown !== false;
  const spindleRpm = Math.max(100, Math.round(op.spindleRpm || 12000));
  const cutFeed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0 ? op.feedMmPerMin : 800;
  const plungeFeed = Math.max(cutFeed / 3, 50);

  // 2. Targets
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const faceById = new Map(workFaces.map(f => [f.id, f]));
  const selectedFaces = [...new Set(op.faceIds ?? [])]
    .map(id => faceById.get(id))
    .filter((f): f is WorkFaceInfo => f != undefined);
  const selectedEdges = resolveOpEdges(workEdges, op.edgeFaces ?? []);
  if (selectedFaces.length == 0 && selectedEdges.length == 0) {
    return fail('Pocket operation requires target face(s) or edge loop(s).');
  }

  const stockTop = setup.workStockBounds.max[2];
  const wasm = await loadManifold();
  const regions: GroupRegion[] = [];
  const problems: string[] = [];

  try {
    // 3. Regions, depths and the tube-bore skip per target group
    for (const group of splitTargetGroups(selectedFaces, selectedEdges)) {
      const d = computeInsideDepths(op, setup, workFaces, faceById, group.faces, group.edges);
      let finalZ = d.finalZ;
      const floorZ = d.floorFaces.length > 0 ? Math.min(...d.floorFaces.map(f => f.bounds.min[2])) : null;
      if (floorZ != null) finalZ = Math.max(finalZ, floorZ); // never below a selected floor
      if (!(finalZ < d.startZ - 1e-4)) {
        problems.push(`final depth Z${fmt(finalZ)} is not below the start depth Z${fmt(d.startZ)}`);
        continue;
      }
      let clearableRaw: CrossSection | null;
      try {
        clearableRaw = buildInsideClearableCS(
          wasm, model, setup, workEdges, faceById,
          d.floorFaces, d.wallFaces, group.edges, d.coplanarFloors, d.startZ, finalZ,
        );
      } catch (e) {
        problems.push(`the pocket region could not be extracted (${e instanceof Error ? e.message : String(e)})`);
        continue;
      }
      if (!clearableRaw || clearableRaw.isEmpty()) {
        clearableRaw?.delete();
        problems.push('no closed pocket region found for the targets');
        continue;
      }
      const clearable = dropSmallComponents(wasm, clearableRaw, MIN_REGION_FACE_AREA);
      clearableRaw.delete();
      if (clearable.isEmpty()) {
        clearable.delete();
        problems.push('the pocket region is empty');
        continue;
      }

      // FreeCAD skips the empty centre of a tube stock's bore for coplanar floors and single edge loops.
      let skipped: CrossSection | null = null;
      const useSkip = d.coplanarFloors || (group.faces.length == 0 && isSingleFlatEdgeLoop(group.edges));
      const disk = useSkip ? tubeSkipDisk(setup, toolDia, stockLeave) : null;
      if (disk) {
        const diskCS = crossSectionFromPolys(wasm, [disk], 'Positive');
        const inter = diskCS.intersect(clearable);
        const inside = !inter.isEmpty() && inter.area() >= diskCS.area() * 0.98;
        inter.delete();
        if (inside) {
          const sub = clearable.subtract(diskCS);
          skipped = dropSmallComponents(wasm, sub, MIN_REGION_FACE_AREA);
          sub.delete();
        }
        diskCS.delete();
      }

      const offsetOf = (cs: CrossSection) => {
        const raw = cs.offset(-(R + stockLeave), 'Round', 2, roundSegsFor(R + stockLeave));
        const simp = raw.simplify(0.001);
        raw.delete();
        return simp;
      };
      let valid: CrossSection | null = null;
      if (skipped && !skipped.isEmpty()) {
        valid = offsetOf(skipped);
        if (valid.isEmpty() || valid.area() < 1e-4) {
          // ring too narrow for the cutter: fall back to the full region (FreeCAD's retry without the skip)
          valid.delete();
          valid = null;
        }
      }
      skipped?.delete();
      if (!valid) valid = offsetOf(clearable);
      if (valid.isEmpty() || valid.area() < 1e-4) {
        valid.delete();
        clearable.delete();
        problems.push(`tool T${tool.number} (Ø${toolDia.toFixed(2)} mm) with ${stockLeave.toFixed(2)} mm stock to leave does not fit in the target region`);
        continue;
      }
      const air = buildAirMaterial(wasm, setup, clearable);
      clearable.delete();
      regions.push({startZ: d.startZ, finalZ, floorZ, valid, air});
    }

    if (regions.length == 0) {
      return fail(`Pocket produced no cutting moves: ${problems[0] ?? 'no pocket region'}.`);
    }

    // 4. Plan every connected valid region once (ring order, entries, cleared areas)
    regions.sort((a, b) => (b.floorZ ?? b.finalZ) - (a.floorZ ?? a.finalZ));
    const maxStart = Math.max(...regions.map(r => r.startZ));
    const cfg: EmitConfig = {
      stockTop,
      safeZ: Math.max(stockTop, maxStart) + 5.0,
      clearanceZ: Math.max(stockTop, maxStart) + 1.0,
      cutFeed,
      plungeFeed,
      toolDia,
      keepToolDown,
      maxKeepDown: KEEP_TOOL_DOWN_FACTOR * toolDia,
      climb,
    };
    const linker = new PocketLinker(cfg);
    const useRest = op.restMachining !== false && input.ipw != null && !input.ipw.isEmpty();
    let planned = 0;
    let skippedByRest = 0;

    for (const reg of regions) {
      const stepdown = op.stepdownMm != undefined && op.stepdownMm > 0 ? op.stepdownMm : toolDia;
      const zLevels: number[] = [];
      let zCur = reg.startZ;
      while (zCur > reg.finalZ + 1e-4) {
        const zNext = zCur - stepdown;
        if (zNext <= reg.finalZ + 0.01) {
          zLevels.push(reg.finalZ);
          break;
        }
        zLevels.push(zNext);
        zCur = zNext;
      }
      if (zLevels.length == 0) zLevels.push(reg.finalZ);

      // Group consecutive Z levels sharing the same IPW slice key so 2D ring trees are planned once per distinct stock state
      const zGroups: Array<{ key: string, levels: Array<{ passZ: number, prevZ: number }> }> = [];
      for (let k = 0; k < zLevels.length; k++) {
        const passZ = zLevels[k];
        const prevZ = k == 0 ? reg.startZ : zLevels[k - 1];
        const key = useRest ? input.ipw!.clearedKeyAtZ(passZ) : '';
        const last = zGroups[zGroups.length - 1];
        if (last && last.key == key) {
          last.levels.push({passZ, prevZ});
        } else {
          zGroups.push({key, levels: [{passZ, prevZ}]});
        }
      }

      const reachableMat = useRest ? reg.valid.offset(R, 'Round', 2, roundSegsFor(R)) : null;
      const reachableArea = reachableMat && !reachableMat.isEmpty() ? reachableMat.area() : 0;

      try {
        for (const zg of zGroups) {
          let levelValid: CrossSection = reg.valid;
          let ownedValid: CrossSection | null = null;
          let levelAir: CrossSection | null = reg.air;
          let ownedAir: CrossSection | null = null;
          let skipGroup = false;

          if (useRest && zg.key != '' && reachableMat && reachableArea > 1e-4) {
            const priorCleared = input.ipw!.clearedAtZ(zg.levels[0].passZ);
            if (priorCleared) {
              try {
                const uncut = reachableMat.subtract(priorCleared);
                const uncutArea = uncut.isEmpty() ? 0 : uncut.area();
                if (uncutArea < 0.02) {
                  uncut.delete();
                  skipGroup = true;
                  skippedByRest += zg.levels.length;
                } else {
                  ownedAir = reg.air
                    ? wasm.CrossSection.union([reg.air, priorCleared])
                    : priorCleared.translate(0, 0);
                  levelAir = ownedAir;
                  if (uncutArea < reachableArea * 0.98) {
                    // Dilate remaining uncut stock by R + 0.25*D and clip to reg.valid:
                    // walls keep exact stockToLeaveMm, no thin slivers remain, and cleared interior is skipped.
                    const overlap = 0.25 * toolDia;
                    const dilated = uncut.offset(R + overlap, 'Round', 2, roundSegsFor(R + overlap));
                    const clipped = dilated.intersect(reg.valid);
                    dilated.delete();
                    const simp = clipped.simplify(0.001);
                    clipped.delete();
                    ownedValid = simp;
                    levelValid = simp;
                  }
                  uncut.delete();
                }
              } finally {
                priorCleared.delete();
              }
            }
          }

          if (skipGroup) {
            ownedValid?.delete();
            ownedAir?.delete();
            continue;
          }

          const comps: CrossSection[] = [];
          const plans: ComponentPlan[] = [];
          try {
            if (!levelValid.isEmpty() && levelValid.area() >= 1e-4) {
              for (const comp of levelValid.decompose()) {
                const plan = !comp.isEmpty() && comp.area() >= 1e-4
                  ? planComponent(wasm, comp, levelAir, s, R, toolDia, climb)
                  : null;
                if (plan) {
                  comps.push(comp);
                  plans.push(plan);
                } else {
                  comp.delete();
                }
              }
            }
            if (plans.length == 0) {
              if (ownedValid) skippedByRest += zg.levels.length;
              continue;
            }
            planned += plans.length;

            // 5. Emit: each connected region through this group's Z levels, nearest region first
            const pending = plans.map((_, i) => i);
            while (pending.length > 0) {
              let bi = 0;
              let bd = Infinity;
              for (let i = 0; i < pending.length; i++) {
                const d = dist2(plans[pending[i]].firstPt, linker.pos);
                if (d < bd) {
                  bd = d;
                  bi = i;
                }
              }
              const idx = pending.splice(bi, 1)[0];
              const basePlan = plans[idx];
              const comp = {polys: basePlan.compPolys, bbox: basePlan.compBBox};
              const replans = new Map<string, ComponentPlan | null>();
              for (const {passZ, prevZ} of zg.levels) {
                let plan = basePlan;
                if (keepToolDown && linker.isStarted && !linker.canReach(plan.firstPt, comp)
                  && segmentInside(linker.pos, linker.pos, [comp], 1)) {
                  const at = linker.pos;
                  const key = `${at[0].toFixed(2)},${at[1].toFixed(2)}`;
                  if (!replans.has(key)) replans.set(key, planComponent(wasm, comps[idx], levelAir, s, R, toolDia, climb, at));
                  const alt = replans.get(key);
                  if (alt && linker.canReach(alt.firstPt, comp)) plan = alt;
                }
                const rampStartZ = Math.min(cfg.clearanceZ, prevZ + 0.2);
                let afterEntry = false;
                for (const st of plan.steps) {
                  if (st.kind == 'helix') {
                    linker.toRampStart([st.cx + st.r, st.cy], prevZ, comp);
                    linker.helix(st.cx, st.cy, st.r, rampStartZ, passZ);
                    afterEntry = true;
                  } else if (st.kind == 'ramp') {
                    linker.toRampStart(st.pts[0], prevZ, comp);
                    linker.ramp(st.pts, st.segs, rampStartZ, passZ);
                    afterEntry = true;
                  } else {
                    linker.toClearedPoint(st.lead, passZ, prevZ, {polys: st.cleared, bbox: st.clearedBBox}, comp, afterEntry);
                    linker.cut(st.segs, st.pts[0], st.lead);
                    afterEntry = false;
                  }
                }
              }
            }
          } finally {
            deleteAll(comps);
            ownedValid?.delete();
            ownedAir?.delete();
          }
        }
      } finally {
        reachableMat?.delete();
      }
    }

    if (planned == 0) {
      if (skippedByRest > 0) {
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
      return fail('Pocket produced no cutting moves: no ring fits in the target region.');
    }
    const gcodeLines = linker.finish();
    const moves = countMotionMoves(gcodeLines);
    const cutMoves = gcodeLines.filter(l => /^G0?[123]\b/.test(l.trim())).length;
    if (moves == 0 || cutMoves == 0) {
      return fail('Pocket produced no cutting moves (check targets, tool diameter, and depths).');
    }
    const notes: string[] = [];
    if (problems.length > 0) notes.push(`Skipped ${problems.length} target region(s): ${problems[0]}.`);
    return {
      ok: true,
      opId: op.id,
      name: op.name,
      type: op.type,
      toolNumber: tool.number,
      spindleRpm,
      gcodeLines,
      moves,
      cycleTime: estimateLinesCycleTime(gcodeLines),
      ...(notes.length > 0 ? {message: notes.join(' ')} : {}),
    };
  } finally {
    for (const r of regions) {
      r.valid.delete();
      r.air?.delete();
    }
  }
}

