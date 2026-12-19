import type {CrossSection, ManifoldToplevel} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  countMotionMoves, crossSectionFromPolys, crossSectionToPolys, distPointToPolys,
  distPointToSegment2D, ensureCcw, estimateLinesCycleTime, faceToCrossSection2D, fitArcs2D, fmt,
  getWorkEdges, getWorkFaces, isHorizontalEdge, isHorizontalPlane, isVerticalWall, loadManifold,
  NativeOpInput, NativeOpResult, overhangShadowCrossSection, Path2DSegment, pointInPolys, Poly2,
  polyArea, Pt2, resolveOpEdges, sliceCrossSectionAtZ, stitchSegmentsToLoops, stockOutlinePoly,
  tubeBorePoly, unionCrossSections, WorkEdgeInfo, WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

const ADAPTIVE_TOOL_TYPES = new Set(['', 'FLAT', 'BULL']);
const ADAPTIVE_DEFAULT_STEPOVER = 20.0;
const ADAPTIVE_KEEP_DOWN_RATIO = 25.0;
const ADAPTIVE_KEEP_DOWN_MIN_MM = 200.0;
const ADAPTIVE_HELIX_RAMP_ANGLE_DEG = 5.0;
const ADAPTIVE_LIFT_DISTANCE = 0.25;
const ARC_TOL = 0.015;
const ROUND_SEGS = 36;

export function round3(n: number): number {
  const v = Math.round(n * 1000) / 1000;
  return Math.abs(v) < 5e-4 ? 0 : v;
}

interface ActiveChain {
  closed: boolean
  pts: Pt2[]
}

interface ComponentPlan {
  compPolys: Poly2[]
  openAirEntry: boolean
  entryPt: Pt2
  helixCenter?: Pt2
  helixRadius?: number
  peelSteps: Array<{
    clearedPolys: Poly2[]
    clearedPadPolys: Poly2[]
    routePolys: Poly2[]
    nextPolys: Poly2[]
    chains: ActiveChain[]
  }>
  finishRings: Poly2[]
  /** Index of the valid-region component this plan clears (same XY walls at every Z level). */
  compIdx?: number
  finalClearedPolys: Poly2[]
  finalClearedPadPolys: Poly2[]
  finalRoutePolys: Poly2[]
}

// ------------------------------------------------------------------ 2D geometry helpers

export interface BBox2 {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export function polysBBox(polys: Poly2[]): BBox2 {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polys) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return {minX, minY, maxX, maxY};
}

export function pointInPolysFast(x: number, y: number, polys: Poly2[], bbox?: BBox2): boolean {
  if (polys.length == 0) return false;
  if (bbox && (x < bbox.minX - 1e-6 || x > bbox.maxX + 1e-6 || y < bbox.minY - 1e-6 || y > bbox.maxY + 1e-6)) {
    return false;
  }
  return pointInPolys(x, y, polys);
}

/** Signed distance from (x, y) to polygon boundary (> 0 inside, < 0 outside). */
export function signedDistToPolys(x: number, y: number, polys: Poly2[]): number {
  const d = distPointToPolys(x, y, polys);
  return pointInPolys(x, y, polys) ? d : -d;
}

/**
 * Pole of inaccessibility (deepest interior point) of a 2D polygon with optional holes.
 * Uses quadtree branch-and-bound (polylabel) for fast, exact placement of helical ramp entries.
 */
export function findPoleOfInaccessibility(polys: Poly2[], precision = 0.02): { x: number, y: number, dist: number } {
  const bb = polysBBox(polys);
  const width = bb.maxX - bb.minX;
  const height = bb.maxY - bb.minY;
  const cellSize = Math.min(width, height);
  if (!isFinite(cellSize) || cellSize <= 1e-6) {
    return {x: 0.5 * (bb.minX + bb.maxX), y: 0.5 * (bb.minY + bb.maxY), dist: 0};
  }

  interface Cell {
    x: number
    y: number
    h: number
    d: number
    maxD: number
  }
  const makeCell = (x: number, y: number, h: number): Cell => {
    const d = signedDistToPolys(x, y, polys);
    return {x, y, h, d, maxD: d + h * Math.SQRT2};
  };

  let best = makeCell(0.5 * (bb.minX + bb.maxX), 0.5 * (bb.minY + bb.maxY), 0);
  // Also try centroid of largest outer ring as initial candidate
  let largestOuter: Poly2 | null = null;
  let largestArea = 0;
  for (const p of polys) {
    const a = polyArea(p);
    if (a > largestArea) {
      largestArea = a;
      largestOuter = p;
    }
  }
  if (largestOuter && largestOuter.length >= 3) {
    let cx = 0, cy = 0;
    for (const [px, py] of largestOuter) {
      cx += px;
      cy += py;
    }
    const cCell = makeCell(cx / largestOuter.length, cy / largestOuter.length, 0);
    if (cCell.d > best.d) best = cCell;
  }

  const queue: Cell[] = [];
  const initStep = Math.max(cellSize / 4, Math.max(width, height) / 16);
  const h0 = initStep * 0.5;
  for (let x = bb.minX; x < bb.maxX; x += initStep) {
    for (let y = bb.minY; y < bb.maxY; y += initStep) {
      const c = makeCell(x + h0, y + h0, h0);
      if (c.d > best.d) best = c;
      queue.push(c);
    }
  }

  let iter = 0;
  while (queue.length > 0 && iter++ < 600) {
    // Pop cell with maximum upper bound `maxD`
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i].maxD > queue[bestIdx].maxD) bestIdx = i;
    }
    const cell = queue[bestIdx];
    queue[bestIdx] = queue[queue.length - 1];
    queue.pop();

    if (cell.maxD - best.d <= precision) break;
    const h = cell.h * 0.5;
    if (h < 1e-4) continue;
    const children = [
      makeCell(cell.x - h, cell.y - h, h),
      makeCell(cell.x + h, cell.y - h, h),
      makeCell(cell.x - h, cell.y + h, h),
      makeCell(cell.x + h, cell.y + h, h),
    ];
    for (const ch of children) {
      if (ch.d > best.d) best = ch;
      if (ch.maxD > best.d + precision) queue.push(ch);
    }
  }
  return {x: best.x, y: best.y, dist: Math.max(0, best.d)};
}

/** Closest point on polygon boundary to (px, py). */
export function closestPointOnPolys(px: number, py: number, polys: Poly2[]): { pt: Pt2, dist: number } {
  let bestDist = Infinity;
  let bestPt: Pt2 = [px, py];
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const ax = poly[j][0], ay = poly[j][1];
      const bx = poly[i][0], by = poly[i][1];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
      const qx = ax + t * dx, qy = ay + t * dy;
      const d = Math.hypot(px - qx, py - qy);
      if (d < bestDist) {
        bestDist = d;
        bestPt = [qx, qy];
      }
    }
  }
  return {pt: bestPt, dist: bestDist};
}

/** Finds a safe interior point strictly inside `clearedPolys` and `compPolys` closest to `(tx, ty)`. */
function safeClearedPointNear(tx: number, ty: number, clearedPolys: Poly2[], compPolys: Poly2[], margin = 0.05): Pt2 {
  if (clearedPolys.length == 0) return [tx, ty];
  const insideBoth = pointInPolys(tx, ty, clearedPolys) && pointInPolys(tx, ty, compPolys);
  if (insideBoth && distPointToPolys(tx, ty, clearedPolys) >= margin && distPointToPolys(tx, ty, compPolys) >= margin * 0.5) {
    return [tx, ty];
  }
  const {pt} = closestPointOnPolys(tx, ty, clearedPolys);
  // First try nudging along the inward direction from (tx, ty) -> pt when far enough from boundary
  const dx = pt[0] - tx, dy = pt[1] - ty;
  const len = Math.hypot(dx, dy);
  if (len > 0.02) {
    const ux = dx / len, uy = dy / len;
    for (const nudge of [Math.max(margin, 0.15), 0.06, 0.02]) {
      const nx = pt[0] + ux * nudge;
      const ny = pt[1] + uy * nudge;
      if (pointInPolys(nx, ny, clearedPolys) && pointInPolys(nx, ny, compPolys)) {
        return [nx, ny];
      }
    }
  }
  // Probe 16 directions around `pt` to find the deepest interior point strictly inside clearedPolys ∩ compPolys
  for (const r of [Math.max(margin, 0.2), 0.1, 0.04]) {
    let best: Pt2 | null = null;
    let bestD = -1;
    for (let k = 0; k < 16; k++) {
      const a = (k * Math.PI) / 8;
      const nx = pt[0] + r * Math.cos(a);
      const ny = pt[1] + r * Math.sin(a);
      if (pointInPolys(nx, ny, clearedPolys) && pointInPolys(nx, ny, compPolys)) {
        const d = Math.min(distPointToPolys(nx, ny, clearedPolys), distPointToPolys(nx, ny, compPolys));
        if (d > bestD) {
          bestD = d;
          best = [nx, ny];
        }
      }
    }
    if (best) return best;
  }
  return insideBoth ? [tx, ty] : pt;
}

function isPointInPolysTol(
  x: number, y: number, polys: Poly2[], bbox: BBox2 | undefined, tol: number,
): boolean {
  if (pointInPolysFast(x, y, polys, bbox)) return true;
  if (tol <= 0 || polys.length == 0) return false;
  if (bbox && (x < bbox.minX - tol - 1e-6 || x > bbox.maxX + tol + 1e-6 || y < bbox.minY - tol - 1e-6 || y > bbox.maxY + tol + 1e-6)) {
    return false;
  }
  return distPointToPolys(x, y, polys) <= tol;
}

/** Checks whether the straight segment a -> b stays 100% inside both `regionA` and `regionB` (with optional boundary tolerance). */
function isSegmentInsideBoth(
  ax: number, ay: number, bx: number, by: number,
  regionA: Poly2[], regionB: Poly2[], stepMm: number,
  bboxA?: BBox2, bboxB?: BBox2, boundaryTol = 0,
): boolean {
  const dist = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(2, Math.ceil(dist / Math.max(stepMm, 0.1)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    if (!isPointInPolysTol(x, y, regionA, bboxA, boundaryTol) || !isPointInPolysTol(x, y, regionB, bboxB, boundaryTol)) {
      return false;
    }
  }
  return true;
}

/**
 * Finds a collision-free stay-down route from `fromPt` to `toPt` staying 100% inside
 * `clearedPadPolys ∩ compPolys`:
 * - Uses a direct chord when unobstructed.
 * - Otherwise walks the shorter arc along a polygon ring of `clearedPolys` and applies
 *   line-of-sight string-pulling so the tool glides smoothly around islands or curved pockets
 *   at depth instead of retracting to safeZ.
 */
function routeStayDownPath(
  fromPt: Pt2,
  toPt: Pt2,
  routePolys: Poly2[],
  clearedPadPolys: Poly2[],
  compPolys: Poly2[],
  stepSample: number,
  maxDist: number,
): Pt2[] | null {
  if (clearedPadPolys.length == 0) return null;
  const directDist = Math.hypot(toPt[0] - fromPt[0], toPt[1] - fromPt[1]);
  if (directDist <= 0.01) return [fromPt, toPt];
  if (directDist > maxDist) return null;

  const clearedBBox = polysBBox(clearedPadPolys);
  const compBBox = polysBBox(compPolys);

  if (isSegmentInsideBoth(fromPt[0], fromPt[1], toPt[0], toPt[1], clearedPadPolys, compPolys, stepSample, clearedBBox, compBBox)) {
    return [fromPt, toPt];
  }

  let bestRoute: Pt2[] | null = null;
  let bestLen = maxDist;
  const maxSeg = Math.max(1.0, stepSample * 4);

  for (const rawPoly of routePolys) {
    if (rawPoly.length < 3) continue;
    const poly = subdivideClosedPoly(rawPoly, maxSeg);
    const n = poly.length;

    let iStart = 0, dStart = Infinity;
    let iEnd = 0, dEnd = Infinity;
    for (let i = 0; i < n; i++) {
      const ds = Math.hypot(poly[i][0] - fromPt[0], poly[i][1] - fromPt[1]);
      if (ds < dStart) {
        dStart = ds;
        iStart = i;
      }
      const de = Math.hypot(poly[i][0] - toPt[0], poly[i][1] - toPt[1]);
      if (de < dEnd) {
        dEnd = de;
        iEnd = i;
      }
    }

    if (!isSegmentInsideBoth(fromPt[0], fromPt[1], poly[iStart][0], poly[iStart][1], clearedPadPolys, compPolys, stepSample, clearedBBox, compBBox)) {
      continue;
    }
    if (!isSegmentInsideBoth(poly[iEnd][0], poly[iEnd][1], toPt[0], toPt[1], clearedPadPolys, compPolys, stepSample, clearedBBox, compBBox)) {
      continue;
    }

    // Try both forward and backward walks around `poly`
    for (const dir of [1, -1] as const) {
      const walk: Pt2[] = [fromPt];
      let idx = iStart;
      let steps = 0;
      while (steps <= n) {
        walk.push(poly[idx]);
        if (idx == iEnd) break;
        idx = (idx + dir + n) % n;
        steps++;
      }
      walk.push(toPt);

      // Line-of-sight string-pulling to turn boundary walk into smooth shortest path
      const pulled: Pt2[] = [walk[0]];
      let cur = 0;
      let valid = true;
      while (cur < walk.length - 1) {
        let next = cur + 1;
        for (let k = walk.length - 1; k > cur + 1; k--) {
          if (isSegmentInsideBoth(walk[cur][0], walk[cur][1], walk[k][0], walk[k][1], clearedPadPolys, compPolys, stepSample, clearedBBox, compBBox)) {
            next = k;
            break;
          }
        }
        if (next == cur + 1 && !isSegmentInsideBoth(walk[cur][0], walk[cur][1], walk[next][0], walk[next][1], clearedPadPolys, compPolys, stepSample, clearedBBox, compBBox)) {
          valid = false;
          break;
        }
        pulled.push(walk[next]);
        cur = next;
      }
      if (!valid) continue;

      const len = polylineLength(pulled, false);
      if (len <= bestLen) {
        bestLen = len;
        bestRoute = pulled;
      }
    }
  }
  return bestRoute;
}

/** Subdivides any segment of a closed polygon longer than `maxSeg`. */
export function subdivideClosedPoly(poly: Poly2, maxSeg: number): Poly2 {
  const out: Poly2 = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    out.push(a);
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d > maxSeg) {
      const k = Math.ceil(d / maxSeg);
      for (let j = 1; j < k; j++) {
        const t = j / k;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  return out;
}

/** Removes nearly collinear intermediate points from an open polyline without distorting arcs. */
export function cleanPolyline(pts: Pt2[], tol = 0.003): Pt2[] {
  if (pts.length <= 2) return pts;
  const out: Pt2[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = out[out.length - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) < 1e-4) continue;
    const d = distPointToSegment2D(cur[0], cur[1], prev[0], prev[1], next[0], next[1]);
    if (d > tol) out.push(cur);
  }
  const last = pts[pts.length - 1];
  if (Math.hypot(last[0] - out[out.length - 1][0], last[1] - out[out.length - 1][1]) > 1e-4) {
    out.push(last);
  }
  return out;
}

export function polylineLength(pts: Pt2[], closed: boolean): number {
  let total = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    total += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  if (closed && pts.length >= 2) {
    total += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  }
  return total;
}

/** Rotates a closed polygon so index 0 is the vertex closest to `(rx, ry)`. */
export function rotateClosedPolyToNearest(poly: Poly2, rx: number, ry: number): Poly2 {
  if (poly.length <= 1) return poly;
  let bestIdx = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const dx = poly[i][0] - rx, dy = poly[i][1] - ry;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
    }
  }
  if (bestIdx == 0) return poly;
  return [...poly.slice(bestIdx), ...poly.slice(0, bestIdx)];
}

/**
 * Wraps `fitArcs2D` so no fitted arc can ever bulge across a long straight chord (e.g., bridging
 * a flat pocket wall) or exceed `compPolys` bounds.
 */
export function fitSafeArcs2D(pts: Pt2[], closed: boolean, compPolys: Poly2[], tol = ARC_TOL): Path2DSegment[] {
  const rawSegs = fitArcs2D(pts, closed, tol);
  const verts = closed && pts.length > 1 ? [...pts, pts[0]] : pts;
  const out: Path2DSegment[] = [];
  let vCursor = 0;

  for (const seg of rawSegs) {
    // Advance vCursor to find matching start/end indices in verts
    let startIdx = vCursor;
    while (startIdx < verts.length && Math.hypot(verts[startIdx][0] - seg.x0, verts[startIdx][1] - seg.y0) > 1e-4) {
      startIdx++;
    }
    let endIdx = startIdx + 1;
    while (endIdx < verts.length && Math.hypot(verts[endIdx][0] - seg.x1, verts[endIdx][1] - seg.y1) > 1e-4) {
      endIdx++;
    }
    if (startIdx < verts.length && endIdx < verts.length) {
      vCursor = endIdx;
    }

    if (seg.kind == 'line') {
      out.push(seg);
      continue;
    }

    // Validate arc: every sub-chord arc midpoint must stay within 0.15 mm of its chord AND never
    // bulge outside compPolys by more than 0.008 mm (prevents bridging across flat pocket walls).
    let arcOk = true;
    const a0 = Math.atan2(seg.y0 - seg.cy, seg.x0 - seg.cx);
    const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
    let sw = seg.ccw ? (a1 - a0) : (a0 - a1);
    while (sw <= 0) sw += 2 * Math.PI;
    if (!seg.ccw) sw = -sw;

    if (startIdx < verts.length && endIdx < verts.length) {
      for (let k = startIdx; k < endIdx; k++) {
        const halfChord = 0.5 * Math.hypot(verts[k + 1][0] - verts[k][0], verts[k + 1][1] - verts[k][1]);
        if (halfChord >= seg.r) {
          arcOk = false;
          break;
        }
        const sag = seg.r - Math.sqrt(seg.r * seg.r - halfChord * halfChord);
        if (sag > 0.15) {
          arcOk = false;
          break;
        }
        const ak0 = Math.atan2(verts[k][1] - seg.cy, verts[k][0] - seg.cx);
        const ak1 = Math.atan2(verts[k + 1][1] - seg.cy, verts[k + 1][0] - seg.cx);
        let dsw = seg.ccw ? (ak1 - ak0) : (ak0 - ak1);
        while (dsw <= 0) dsw += 2 * Math.PI;
        if (dsw > Math.PI) {
          arcOk = false;
          break;
        }
        const midAng = seg.ccw ? ak0 + 0.5 * dsw : ak0 - 0.5 * dsw;
        const mx = seg.cx + seg.r * Math.cos(midAng);
        const my = seg.cy + seg.r * Math.sin(midAng);
        if (signedDistToPolys(mx, my, compPolys) < -0.002) {
          arcOk = false;
          break;
        }
      }
    }

    if (arcOk) {
      for (const u of [0.25, 0.5, 0.75]) {
        const a = a0 + sw * u;
        const qx = seg.cx + seg.r * Math.cos(a);
        const qy = seg.cy + seg.r * Math.sin(a);
        if (signedDistToPolys(qx, qy, compPolys) < -0.002) {
          arcOk = false;
          break;
        }
      }
    }

    if (arcOk) {
      out.push(seg);
    } else if (startIdx < verts.length && endIdx < verts.length) {
      for (let k = startIdx; k < endIdx; k++) {
        const a = verts[k], b = verts[k + 1];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-5) {
          out.push({kind: 'line', x0: a[0], y0: a[1], x1: b[0], y1: b[1]});
        }
      }
    } else {
      out.push({kind: 'line', x0: seg.x0, y0: seg.y0, x1: seg.x1, y1: seg.y1});
    }
  }
  return out;
}
/**
 * Extracts only the active cutting chains from `nextPolys` (segments whose midpoints are NOT
 * already inside `clearedPadPolys`). Preserves Clipper2's climb-milling winding order.
 */
function extractActiveChains(
  nextPolys: Poly2[],
  clearedPadPolys: Poly2[],
  woc: number,
): ActiveChain[] {
  const chains: ActiveChain[] = [];
  const clearedBBox = polysBBox(clearedPadPolys);
  const maxSeg = Math.max(0.25, Math.min(0.6, woc * 0.45));

  for (const rawPoly of nextPolys) {
    if (rawPoly.length < 3) continue;
    const dense = subdivideClosedPoly(rawPoly, maxSeg);
    const n = dense.length;
    const active = new Uint8Array(n);
    let activeCount = 0;

    for (let i = 0; i < n; i++) {
      const a = dense[i];
      const b = dense[(i + 1) % n];
      const mx = 0.5 * (a[0] + b[0]);
      const my = 0.5 * (a[1] + b[1]);
      if (!pointInPolysFast(mx, my, clearedPadPolys, clearedBBox)) {
        active[i] = 1;
        activeCount++;
      }
    }

    if (activeCount == 0) continue;
    if (activeCount == n) {
      // Entire ring is active (e.g., concentric spiral ring or outside clearing loop)
      chains.push({closed: true, pts: rawPoly});
      continue;
    }

    // Find first inactive edge so we don't split an active run across index 0
    let firstInactive = 0;
    while (firstInactive < n && active[firstInactive]) firstInactive++;

    let idx = 0;
    while (idx < n) {
      const e = (firstInactive + idx) % n;
      if (!active[e]) {
        idx++;
        continue;
      }
      const run: Pt2[] = [dense[e]];
      while (idx < n && active[(firstInactive + idx) % n]) {
        const curE = (firstInactive + idx) % n;
        run.push(dense[(curE + 1) % n]);
        idx++;
      }
      const cleaned = cleanPolyline(run, 0.003);
      if (cleaned.length >= 2 && polylineLength(cleaned, false) >= 0.05) {
        chains.push({closed: false, pts: cleaned});
      }
    }
  }
  return chains;
}

/**
 * Estimates radial cutter engagement angle (radians) at position `p` traveling in unit direction `t`
 * against uncut stock (`inStock && !inClearedMaterial`).
 */
function estimateEngagementAngle(
  px: number, py: number, tx: number, ty: number, R: number,
  clearedCentersPolys: Poly2[], clearedBBox: BBox2,
  stockPolys: Poly2[], stockBBox: BBox2,
): number {
  const baseAng = Math.atan2(ty, tx);
  const samples = 32;
  const probeR = R * 0.96;
  let engaged = 0;
  for (let i = 0; i <= samples; i++) {
    const a = baseAng - Math.PI * 0.5 + (Math.PI * i) / samples;
    const qx = px + probeR * Math.cos(a);
    const qy = py + probeR * Math.sin(a);
    if (!pointInPolysFast(qx, qy, stockPolys, stockBBox)) continue;
    const inCleared = pointInPolysFast(qx, qy, clearedCentersPolys, clearedBBox)
      || distPointToPolys(qx, qy, clearedCentersPolys) <= R + 0.02;
    if (!inCleared) engaged++;
  }
  return (engaged / samples) * Math.PI;
}

// ------------------------------------------------------------------ Depth & region extraction

export function computeOutsideDepths(
  op: NativeOpInput['op'],
  setup: CamGenerateSetupPayload,
  faceById: Map<number, WorkFaceInfo>,
  selectedFaces: WorkFaceInfo[],
  selectedEdges: WorkEdgeInfo[],
): { startZ: number, finalZ: number, targetZMin?: number } {
  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  const modelBottom = setup.workModelBounds.min[2];

  let refTop = modelTop;
  if (selectedEdges.length > 0) {
    refTop = Math.max(...selectedEdges.map(e => e.bounds.max[2]));
  } else if (selectedFaces.length > 0) {
    refTop = Math.max(...selectedFaces.map(f => f.bounds.max[2]));
  }

  const startZ = Math.abs(refTop - modelTop) < 0.05 ? stockTop : refTop;
  let finalZ: number | undefined;
  let targetZMin: number | undefined;

  if (op.depthMm != undefined && op.depthMm > 0) {
    finalZ = refTop - op.depthMm;
    targetZMin = finalZ;
  } else if (selectedEdges.length > 0 && selectedFaces.length > 0) {
    const floorZ = Math.min(...selectedFaces.map(f => f.bounds.min[2]));
    if (floorZ < refTop - 0.05) finalZ = floorZ;
  } else if (selectedFaces.length > 0) {
    const wallMins: number[] = [];
    for (const f of selectedFaces) {
      if (isHorizontalPlane(f)) {
        const fz = f.bounds.max[2];
        for (const adjId of f.adjacentFaceIds) {
          const gf = faceById.get(adjId);
          if (gf && !isHorizontalPlane(gf) && gf.bounds.min[2] < fz - 0.05) {
            wallMins.push(gf.bounds.min[2]);
          }
        }
      } else if (isVerticalWall(f)) {
        wallMins.push(f.bounds.min[2]);
      }
    }
    finalZ = wallMins.length > 0 ? Math.min(...wallMins) : modelBottom;
  } else {
    finalZ = modelBottom;
  }

  if (finalZ == undefined || finalZ >= startZ - 1e-4) {
    finalZ = modelBottom;
  }
  return {startZ, finalZ, targetZMin};
}

export function computeInsideDepths(
  op: NativeOpInput['op'],
  setup: CamGenerateSetupPayload,
  workFaces: WorkFaceInfo[],
  faceById: Map<number, WorkFaceInfo>,
  selectedFaces: WorkFaceInfo[],
  selectedEdges: WorkEdgeInfo[],
): {
  startZ: number
  finalZ: number
  floorFaces: WorkFaceInfo[]
  wallFaces: WorkFaceInfo[]
  coplanarFloors: boolean
  targetZMin?: number
} {
  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  const modelBottom = setup.workModelBounds.min[2];

  const floorFaces = selectedFaces.filter(f => isHorizontalPlane(f, +1));
  const wallFaces = selectedFaces.filter(f => isVerticalWall(f));
  const floorIdSet = new Set(floorFaces.map(f => f.id));
  const floorEdgeIds = new Set(floorFaces.flatMap(f => f.edgeIds));
  const extraNonFloorFaces: WorkFaceInfo[] = [];

  if (floorFaces.length > 0) {
    for (const f of selectedFaces) {
      if (floorIdSet.has(f.id)) continue;
      if (isVerticalWall(f) && f.edgeIds.some(eid => floorEdgeIds.has(eid))) {
        continue; // redundant sidewall of an already-selected floor face
      }
      extraNonFloorFaces.push(f);
    }
  }

  const coplanarFloors = floorFaces.length > 0
    && extraNonFloorFaces.length == 0
    && (Math.max(...floorFaces.map(f => f.bounds.max[2])) - Math.min(...floorFaces.map(f => f.bounds.min[2]))) < 0.05;

  let pocketTop: number;
  if (wallFaces.length > 0) {
    pocketTop = Math.max(...wallFaces.map(f => f.bounds.max[2]));
  } else if (floorFaces.length > 0) {
    const floorZ = Math.min(...floorFaces.map(f => f.bounds.min[2]));
    let frontier = [...floorFaces];
    const seenIds = new Set(floorFaces.map(f => f.id));
    const risingTops: number[] = [];
    for (let hop = 0; hop < 2 && frontier.length > 0; hop++) {
      const next: WorkFaceInfo[] = [];
      for (const f of frontier) {
        for (const adjId of f.adjacentFaceIds) {
          if (seenIds.has(adjId)) continue;
          const af = faceById.get(adjId);
          if (!af) continue;
          if (af.bounds.max[2] > floorZ + 0.05 && !isHorizontalPlane(af, +1) && !isHorizontalPlane(af, -1)) {
            seenIds.add(adjId);
            risingTops.push(af.bounds.max[2]);
            next.push(af);
          }
        }
      }
      frontier = next;
    }
    pocketTop = risingTops.length > 0 ? Math.max(...risingTops) : stockTop;
  } else if (selectedEdges.length > 0) {
    pocketTop = Math.max(...selectedEdges.map(e => e.bounds.max[2]));
  } else {
    pocketTop = modelTop;
  }

  let startZ = pocketTop;
  let finalZ: number;
  let targetZMin: number | undefined;

  if (coplanarFloors) {
    const floorZ = Math.min(...floorFaces.map(f => f.bounds.min[2]));
    finalZ = floorZ;
    if (op.depthMm != undefined && op.depthMm > 0) {
      const candStart = Math.min(stockTop, floorZ + op.depthMm);
      startZ = candStart > floorZ + 0.01 ? candStart : Math.max(pocketTop, stockTop);
    } else {
      startZ = Math.max(pocketTop, floorZ + 0.1);
    }
  } else if (op.depthMm != undefined && op.depthMm > 0) {
    finalZ = pocketTop - op.depthMm;
    if (floorFaces.length > 0 && stockTop > pocketTop + 0.05) {
      const floorZ = Math.min(...floorFaces.map(f => f.bounds.min[2]));
      if (Math.abs((stockTop - op.depthMm) - floorZ) < 0.05) {
        finalZ = floorZ;
      }
    }
    if (floorFaces.length == 0) {
      targetZMin = finalZ;
    }
  } else if (wallFaces.length > 0) {
    finalZ = Math.min(...wallFaces.map(f => f.bounds.min[2]));
  } else if (selectedFaces.length == 0 && selectedEdges.length > 0) {
    const selEdgeFaceIds = new Set(selectedEdges.flatMap(e => e.faceIds));
    const adjWallBots = workFaces
      .filter(f => selEdgeFaceIds.has(f.id) && isVerticalWall(f) && f.bounds.min[2] < pocketTop - 0.05)
      .map(f => f.bounds.min[2]);
    finalZ = adjWallBots.length > 0 ? Math.min(...adjWallBots) : modelBottom;
  } else {
    finalZ = selectedFaces.length > 0 ? Math.min(...selectedFaces.map(f => f.bounds.min[2])) : modelBottom;
  }

  return {startZ, finalZ, floorFaces, wallFaces, coplanarFloors, targetZMin};
}

/**
 * Builds the 2D clearable region for inside adaptive clearing:
 * - For coplanar floors: opens downward bores, preserves solid islands rising above floorZ + 0.05,
 *   and subtracts overhang shadows between floorZ + 0.05 and max(startZ, stockTop) + 0.05.
 * - For vertical walls or edge loops: stitches closed horizontal boundary loops and subtracts overhangs.
 */
export function buildInsideClearableCS(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  workEdges: WorkEdgeInfo[],
  faceById: Map<number, WorkFaceInfo>,
  floorFaces: WorkFaceInfo[],
  wallFaces: WorkFaceInfo[],
  selectedEdges: WorkEdgeInfo[],
  coplanarFloors: boolean,
  startZ: number,
  finalZ: number,
): CrossSection | null {
  const stockTop = setup.workStockBounds.max[2];
  const overhangTop = Math.max(startZ, stockTop) + 0.05;
  const edgeById = new Map(workEdges.map(e => [e.id, e]));

  if (coplanarFloors) {
    const floorZ = Math.min(...floorFaces.map(f => f.bounds.min[2]));
    const outerPolys: Poly2[] = [];
    const islandPolys: Poly2[] = [];

    for (const ff of floorFaces) {
      const fcs = faceToCrossSection2D(wasm, ff, setup, edgeById);
      const polys = crossSectionToPolys(fcs);
      fcs.delete();
      const risingEdges: WorkEdgeInfo[] = [];
      for (const eid of ff.edgeIds) {
        const e = edgeById.get(eid);
        if (!e) continue;
        const rises = e.faceIds.some(fid => {
          if (fid == ff.id) return false;
          const af = faceById.get(fid);
          return af != undefined && af.bounds.max[2] > floorZ + 0.05;
        });
        if (rises) risingEdges.push(e);
      }

      for (const p of polys) {
        if (polyArea(p) > 0) {
          outerPolys.push(p);
        } else {
          // Inner hole: keep as solid island only if an adjacent wall rises above floorZ + 0.05
          const isIsland = risingEdges.some(re => {
            const mp = re.points.length > 0 ? re.points[Math.floor(re.points.length / 2)] : re.start;
            return distPointToPolys(mp[0], mp[1], [p]) < 0.15;
          });
          if (isIsland) {
            islandPolys.push(ensureCcw(p));
          }
        }
      }
    }

    let baseCS = crossSectionFromPolys(wasm, outerPolys, 'Positive');
    if (islandPolys.length > 0) {
      const islandCS = crossSectionFromPolys(wasm, islandPolys, 'Positive');
      const next = baseCS.subtract(islandCS);
      baseCS.delete();
      islandCS.delete();
      baseCS = next;
    }
    const overhangCS = overhangShadowCrossSection(wasm, model, setup, floorZ + 0.05, overhangTop);
    if (!overhangCS.isEmpty()) {
      const next = baseCS.subtract(overhangCS);
      baseCS.delete();
      baseCS = next;
    }
    overhangCS.delete();
    return baseCS;
  }

  // Vertical walls or edge loops
  let baseCS: CrossSection | null = null;
  if (selectedEdges.length > 0 && wallFaces.length == 0 && floorFaces.length == 0) {
    const segs: Array<[Pt2, Pt2]> = [];
    for (const e of selectedEdges) {
      for (let i = 0; i + 1 < e.points.length; i++) {
        const a: Pt2 = [e.points[i][0], e.points[i][1]];
        const b: Pt2 = [e.points[i + 1][0], e.points[i + 1][1]];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-4) segs.push([a, b]);
      }
    }
    const loops = stitchSegmentsToLoops(segs, 0.05);
    if (loops.length > 0) baseCS = crossSectionFromPolys(wasm, loops, 'EvenOdd');
  } else if (wallFaces.length > 0) {
    // Collect horizontal boundary edges of selected walls, grouped by Z
    const byZ = new Map<number, Array<[Pt2, Pt2]>>();
    const seenEdges = new Set<number>();
    for (const wf of wallFaces) {
      for (const eid of wf.edgeIds) {
        if (seenEdges.has(eid)) continue;
        const e = edgeById.get(eid);
        if (!e || !isHorizontalEdge(e)) continue;
        seenEdges.add(eid);
        const zKey = Math.round(e.bounds.min[2] * 10);
        let list = byZ.get(zKey);
        if (!list) {
          list = [];
          byZ.set(zKey, list);
        }
        for (let i = 0; i + 1 < e.points.length; i++) {
          const a: Pt2 = [e.points[i][0], e.points[i][1]];
          const b: Pt2 = [e.points[i + 1][0], e.points[i + 1][1]];
          if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-4) list.push([a, b]);
        }
      }
    }
    // Try Z groups closest to finalZ first, then startZ
    const sortedZKeys = [...byZ.keys()].sort((a, b) => Math.abs(a / 10 - finalZ) - Math.abs(b / 10 - finalZ));
    for (const zk of sortedZKeys) {
      const loops = stitchSegmentsToLoops(byZ.get(zk)!, 0.05);
      if (loops.length > 0) {
        const cand = crossSectionFromPolys(wasm, loops, 'EvenOdd');
        if (!cand.isEmpty()) {
          baseCS = cand;
          break;
        }
        cand.delete();
      }
    }
    // Fallback: extract pocket cavity hole from mid-height slice
    if (!baseCS || baseCS.isEmpty()) {
      const sliceCS = sliceCrossSectionAtZ(wasm, model, setup, 0.5 * (startZ + finalZ));
      const slicePolys = crossSectionToPolys(sliceCS);
      sliceCS.delete();
      const holes = slicePolys.filter(p => polyArea(p) < 0);
      const matched = holes.filter(h =>
        wallFaces.some(wf => distPointToPolys(wf.centroid[0], wf.centroid[1], [h]) < 0.5));
      if (matched.length > 0) {
        baseCS?.delete();
        baseCS = crossSectionFromPolys(wasm, matched.map(ensureCcw), 'Positive');
      }
    }
  } else if (floorFaces.length > 0) {
    const sections = floorFaces.map(f => faceToCrossSection2D(wasm, f, setup, edgeById)).filter(s => {
      if (s.isEmpty()) { s.delete(); return false; }
      return true;
    });
    if (sections.length > 0) {
      baseCS = unionCrossSections(wasm, sections);
      for (const s of sections) if (s !== baseCS) s.delete();
    }
  }

  if (baseCS && !baseCS.isEmpty()) {
    const overhangCS = overhangShadowCrossSection(wasm, model, setup, finalZ + 0.05, overhangTop);
    if (!overhangCS.isEmpty()) {
      const next = baseCS.subtract(overhangCS);
      baseCS.delete();
      baseCS = next;
    }
    overhangCS.delete();
  }
  return baseCS;
}

// ------------------------------------------------------------------ 2D Adaptive Planner

function planComponent2D(
  wasm: ManifoldToplevel,
  comp: CrossSection,
  initialClearedCenters: CrossSection | null,
  stockPolys: Poly2[],
  side: 'inside' | 'outside',
  R: number,
  woc: number,
  mixed: boolean,
): ComponentPlan | null {
  const compPolys = crossSectionToPolys(comp);
  if (compPolys.length == 0) return null;

  const toolDia = 2 * R;
  const stockBBox = polysBBox(stockPolys);
  const rampProfile = buildRampProfile(R, woc);
  const maxEngageAngle = Math.acos(Math.max(-1, Math.min(1, 1 - ADAPTIVE_MAX_ENGAGE_FACTOR * woc / R)));
  // chain starts are entered by lead-in ramps at emission, so the check skips them
  const rampSkip = rampLength(rampProfile, rampProfile.maxD) + woc;

  // Determine entry mode: open-air plunge inside initialClearedCenters vs helical G3 ramp entry
  const airEntry = initialClearedCenters && !initialClearedCenters.isEmpty()
    ? initialClearedCenters.intersect(comp)
    : null;
  const hasOpenAir = airEntry != null && !airEntry.isEmpty() && airEntry.area() > 0.01;

  let openAirEntry = false;
  let airCandPolys: Poly2[] = [];
  let entryPt: Pt2;
  let helixCenter: Pt2 | undefined;
  let helixRadius: number | undefined;
  let clearedCenters: CrossSection;

  if (hasOpenAir && airEntry && initialClearedCenters) {
    openAirEntry = true;
    const airPolys = crossSectionToPolys(airEntry);
    // Prefer plunging slightly inside airEntry (0.2 mm clear of stock edge) near the first cut frontier
    const erodedAir = airEntry.offset(-0.2, 'Round', 2, 16);
    const erodedPolys = crossSectionToPolys(erodedAir);
    erodedAir.delete();
    airCandPolys = erodedPolys.length > 0 ? erodedPolys : airPolys;

    // Pick a point on airCandPolys closest to the remaining uncut region
    const uncutPreview = comp.subtract(airEntry);
    const uncutPolys = crossSectionToPolys(uncutPreview);
    uncutPreview.delete();
    if (uncutPolys.length > 0 && airCandPolys.length > 0) {
      const refPt = uncutPolys[0][0];
      const nearest = closestPointOnPolys(refPt[0], refPt[1], airCandPolys);
      entryPt = nearest.pt;
    } else {
      const pole = findPoleOfInaccessibility(airCandPolys, 0.05);
      entryPt = [pole.x, pole.y];
    }
    // Start clearedCenters from initialClearedCenters intersected with comp (padded slightly for exterior stock)
    const compPadded = comp.offset(0.1, 'Round', 2, 16);
    clearedCenters = initialClearedCenters.intersect(compPadded);
    compPadded.delete();
    airEntry.delete();
  } else {
    airEntry?.delete();
    const pole = findPoleOfInaccessibility(compPolys, 0.02);
    const maxR = pole.dist;
    const minHelixR = 0.05 * toolDia; // 10% of tool diameter
    const maxHelixR = 0.45 * toolDia; // <= 90% of tool diameter (guaranteed no uncut center core)
    if (maxR >= minHelixR + 0.02) {
      helixRadius = Math.min(maxHelixR, maxR - 0.03);
      helixCenter = [pole.x, pole.y];
      entryPt = [pole.x + helixRadius, pole.y];
    } else if (maxR >= 0.03) {
      helixRadius = Math.max(0.02, maxR - 0.01);
      helixCenter = [pole.x, pole.y];
      entryPt = [pole.x + helixRadius, pole.y];
    } else {
      entryPt = [pole.x, pole.y];
    }
    const seedR = Math.max(helixRadius ?? 0.05, 0.05);
    const seedDisk = wasm.CrossSection.circle(seedR, ROUND_SEGS).translate(pole.x, pole.y);
    clearedCenters = seedDisk.intersect(comp);
    seedDisk.delete();
    if (clearedCenters.isEmpty()) {
      clearedCenters.delete();
      clearedCenters = wasm.CrossSection.circle(0.02, 12).translate(pole.x, pole.y);
    }
  }

  // Constant-engagement outward peeling loop with depth-first local lobe/corner clearing:
  // whenever the remaining uncut region splits into disconnected lobes (e.g. bayonet recesses
  // or rectangular pocket corners), each lobe is cleared completely before moving to the next.
  const peelSteps: ComponentPlan['peelSteps'] = [];
  const maxIter = 400;
  let lastPt: Pt2 = [...entryPt];

  const advanceLastPt = (chains: ActiveChain[]) => {
    // Track approximate chain execution end point so nearest-lobe selection starts locally
    const rem = [...chains];
    while (rem.length > 0) {
      let bestIdx = 0;
      let bestD = Infinity;
      let bestReversed = false;
      for (let i = 0; i < rem.length; i++) {
        const ch = rem[i];
        let d = Infinity;
        let rev = false;
        if (ch.closed) {
          for (const p of ch.pts) {
            const pd = Math.hypot(p[0] - lastPt[0], p[1] - lastPt[1]);
            if (pd < d) d = pd;
          }
        } else {
          const dStart = Math.hypot(ch.pts[0][0] - lastPt[0], ch.pts[0][1] - lastPt[1]);
          d = dStart;
          if (mixed && ch.pts.length >= 2) {
            const last = ch.pts[ch.pts.length - 1];
            const dEnd = Math.hypot(last[0] - lastPt[0], last[1] - lastPt[1]);
            if (dEnd < dStart) {
              d = dEnd;
              rev = true;
            }
          }
        }
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
          bestReversed = rev;
        }
      }
      const ch = rem.splice(bestIdx, 1)[0];
      if (ch.closed) {
        const rot = rotateClosedPolyToNearest(ch.pts, lastPt[0], lastPt[1]);
        lastPt = [...rot[0]];
      } else {
        lastPt = bestReversed ? [...ch.pts[0]] : [...ch.pts[ch.pts.length - 1]];
      }
    }
  };

  const peelInto = (targetRegion: CrossSection, depth: number) => {
    for (let iter = 0; iter < maxIter; iter++) {
      const rem = targetRegion.subtract(clearedCenters);
      const remArea = rem.isEmpty() ? 0 : rem.area();
      if (remArea < 1e-3) {
        rem.delete();
        break;
      }

      // If uncut material has split into multiple disconnected lobes/corners, finish each locally
      if (depth < 6) {
        const rawSubs = rem.decompose();
        rem.delete();
        const subs: CrossSection[] = [];
        for (const s of rawSubs) {
          if (!s.isEmpty() && s.area() >= 1e-3) {
            subs.push(s);
          } else {
            s.delete();
          }
        }
        if (subs.length > 1) {
          const subPolys = subs.map(s => crossSectionToPolys(s));
          try {
            while (subs.length > 0) {
              let bestIdx = 0;
              let bestD = Infinity;
              for (let i = 0; i < subs.length; i++) {
                const d = closestPointOnPolys(lastPt[0], lastPt[1], subPolys[i]).dist;
                if (d < bestD) {
                  bestD = d;
                  bestIdx = i;
                }
              }
              const sub = subs.splice(bestIdx, 1)[0];
              subPolys.splice(bestIdx, 1);
              const localTarget = unionCrossSections(wasm, [clearedCenters, sub]);
              try {
                peelInto(localTarget, depth + 1);
              } finally {
                localTarget.delete();
                sub.delete();
              }
            }
          } finally {
            for (const s of subs) s.delete();
          }
          break;
        }
        for (const s of subs) s.delete();
      } else {
        rem.delete();
      }

      const expanded = clearedCenters.offset(woc, 'Round', 2, ROUND_SEGS);
      const rawNext = expanded.intersect(targetRegion);
      expanded.delete();
      const nextCleared = rawNext.simplify(0.008);
      rawNext.delete();

      const prevArea = clearedCenters.area();
      const nextArea = nextCleared.isEmpty() ? 0 : nextCleared.area();
      if (nextArea <= prevArea + 1e-5) {
        nextCleared.delete();
        break;
      }

      const clearedPolys = crossSectionToPolys(clearedCenters);
      const clearedPad = clearedCenters.offset(0.03, 'Round', 2, 16);
      const clearedPadPolys = crossSectionToPolys(clearedPad);
      clearedPad.delete();
      const routeCS = clearedCenters.offset(-0.35, 'Round', 2, 24);
      const erodedPolys = crossSectionToPolys(routeCS);
      routeCS.delete();
      const routePolys = erodedPolys.length > 0 ? erodedPolys : clearedPolys;
      const nextPolys = crossSectionToPolys(nextCleared);

      let chains = extractActiveChains(nextPolys, clearedPadPolys, woc);

      // Check for high-engagement pinch zones (corners / narrow lobes) on open chains;
      // if an open chain over-engages against uncut stock, split the step with a half-WOC sub-peel
      // so radial engagement stays engagement-limited instead of slotting full-width.
      if (chains.length > 0 && woc > 0.12 && stockPolys.length > 0) {
        const clearedBBox = polysBBox(clearedPolys);
        let overEngaged = false;
        for (const ch of chains) {
          if (ch.closed) continue;
          const pts = ch.pts;
          let sAlong = 0;
          for (let i = 0; i + 1 < pts.length; i++) {
            const dx = pts[i + 1][0] - pts[i][0];
            const dy = pts[i + 1][1] - pts[i][1];
            const len = Math.hypot(dx, dy);
            sAlong += len;
            if (len < 0.05) continue;
            if (sAlong < rampSkip) continue;
            const mx = 0.5 * (pts[i][0] + pts[i + 1][0]);
            const my = 0.5 * (pts[i][1] + pts[i + 1][1]);
            const ang = estimateEngagementAngle(
              mx, my, dx / len, dy / len, R, clearedPolys, clearedBBox, stockPolys, stockBBox,
            );
            if (ang > maxEngageAngle) {
              overEngaged = true;
              break;
            }
          }
          if (overEngaged) break;
        }

        if (overEngaged) {
          // Sub-peel with a half-WOC intermediate crescent before advancing to full WOC
          const halfExp = clearedCenters.offset(woc * 0.5, 'Round', 2, ROUND_SEGS);
          const halfRaw = halfExp.intersect(targetRegion);
          halfExp.delete();
          const halfNext = halfRaw.simplify(0.008);
          halfRaw.delete();
          if (!halfNext.isEmpty() && halfNext.area() > prevArea + 1e-4) {
            const halfPolys = crossSectionToPolys(halfNext);
            const halfChains = extractActiveChains(halfPolys, clearedPadPolys, woc * 0.5);
            if (halfChains.length > 0) {
              peelSteps.push({
                clearedPolys,
                clearedPadPolys,
                routePolys,
                nextPolys: halfPolys,
                chains: halfChains,
              });
              advanceLastPt(halfChains);
              const halfPad = halfNext.offset(0.03, 'Round', 2, 16);
              const halfPadPolys = crossSectionToPolys(halfPad);
              halfPad.delete();
              const halfRouteCS = halfNext.offset(-0.35, 'Round', 2, 24);
              const halfErodedPolys = crossSectionToPolys(halfRouteCS);
              halfRouteCS.delete();
              const halfRoutePolys = halfErodedPolys.length > 0 ? halfErodedPolys : halfPolys;
              chains = extractActiveChains(nextPolys, halfPadPolys, woc * 0.5);
              if (chains.length > 0) {
                peelSteps.push({
                  clearedPolys: halfPolys,
                  clearedPadPolys: halfPadPolys,
                  routePolys: halfRoutePolys,
                  nextPolys,
                  chains,
                });
                advanceLastPt(chains);
              }
              halfNext.delete();
              clearedCenters.delete();
              clearedCenters = nextCleared;
              continue;
            }
          }
          halfNext.delete();
        }
      }

      if (chains.length > 0) {
        peelSteps.push({clearedPolys, clearedPadPolys, routePolys, nextPolys, chains});
        advanceLastPt(chains);
      }

      clearedCenters.delete();
      clearedCenters = nextCleared;
    }
  };

  try {
    peelInto(comp, 0);

    // For open-air plunge entries, snap entryPt onto airCandPolys right next to the first chain's
    // actual start point so the cutter never plunges at an arbitrary bore point and flies across air.
    if (openAirEntry && airCandPolys.length > 0 && peelSteps.length > 0 && peelSteps[0].chains.length > 0) {
      const firstChains = peelSteps[0].chains;
      const hasClosed = firstChains.some(ch => ch.closed);
      if (!hasClosed) {
        let bestStart: Pt2 | null = null;
        let bestDist = Infinity;
        for (const ch of firstChains) {
          if (ch.pts.length == 0) continue;
          const candidates: Pt2[] = mixed && ch.pts.length >= 2
            ? [ch.pts[0], ch.pts[ch.pts.length - 1]]
            : [ch.pts[0]];
          for (const pt of candidates) {
            const d = Math.hypot(pt[0] - entryPt[0], pt[1] - entryPt[1]);
            if (d < bestDist) {
              bestDist = d;
              bestStart = pt;
            }
          }
        }
        if (bestStart) {
          entryPt = closestPointOnPolys(bestStart[0], bestStart[1], airCandPolys).pt;
        }
      }
    }

    const finalClearedPolys = crossSectionToPolys(clearedCenters);
    const finalPad = clearedCenters.offset(0.03, 'Round', 2, 16);
    const finalClearedPadPolys = crossSectionToPolys(finalPad);
    finalPad.delete();
    const finalRouteCS = clearedCenters.offset(-0.35, 'Round', 2, 24);
    const finalErodedPolys = crossSectionToPolys(finalRouteCS);
    finalRouteCS.delete();
    const finalRoutePolys = finalErodedPolys.length > 0 ? finalErodedPolys : finalClearedPolys;

    // Finishing profile pass around validRegion boundaries (leaving exact stockToLeaveMm):
    // For outside clearing, only finish the inner hole rings (the boss/part walls), skipping the
    // artificial outer air boundary outside the stock.
    const finishRings = side == 'outside'
      ? compPolys.filter(p => polyArea(p) < 0)
      : compPolys;

    return {
      compPolys,
      openAirEntry,
      entryPt,
      helixCenter,
      helixRadius,
      peelSteps,
      finishRings,
      finalClearedPolys,
      finalClearedPadPolys,
      finalRoutePolys,
    };
  } finally {
    clearedCenters.delete();
  }
}

// ------------------------------------------------------------------ Engagement-limited lead-in ramps

/** Lead-in ramps keep the cutter's modelled radial width within this multiple of the stepover ([R153]). */
export const ADAPTIVE_RAMP_ENGAGE_FACTOR = 1.0;
/** Open peel chains whose radial width exceeds this multiple of the stepover get a half-WOC sub-peel ([R153]). */
export const ADAPTIVE_MAX_ENGAGE_FACTOR = 1.2;
/** Sample spacing (mm) along lead-in ramps. */
const RAMP_SAMPLE = 0.2;

/** Thickness δ(u) of a lead-in ramp at path length u (tabulated every `du` mm), rising to `maxD`. */
export interface RampProfile {
  du: number
  d: Float64Array
  maxD: number
}

/**
 * The steepest lead-in that keeps the cutter's radial width ≤ `factor · woc` ([R153]): cutting a
 * layer of thickness δ at angle θ to it, the width is R·(1 − sin(φ0 − θ)) with sin φ0 = 1 − δ/R,
 * so at each thickness the ramp rises at the largest θ that stays within the target. A straight
 * radial push into a wall (θ = 90°) is several times the stepover; this profile reaches full
 * stepover thickness after about 3·woc of travel.
 */
export function buildRampProfile(R: number, woc: number, factor = ADAPTIVE_RAMP_ENGAGE_FACTOR): RampProfile {
  const target = Math.min(factor * woc, 1.9 * R);
  const b = Math.asin(Math.max(-1, Math.min(1, 1 - target / R)));
  const limit = 0.97 * target;
  const du = 0.05;
  const d: number[] = [0];
  let cur = 0;
  while (cur < limit && d.length < 4000) {
    const p0 = Math.asin(Math.max(-1, Math.min(1, 1 - cur / R)));
    const th = Math.max(0.02, Math.min(1.2, p0 - b));
    cur = Math.min(limit, cur + du * Math.tan(th));
    d.push(cur);
  }
  return {du, d: Float64Array.from(d), maxD: cur};
}

/** Ramp thickness after `u` mm of travel. */
export function rampDelta(p: RampProfile, u: number): number {
  if (u <= 0) return 0;
  const x = u / p.du;
  const i = Math.floor(x);
  if (i >= p.d.length - 1) return p.maxD;
  return p.d[i] + (p.d[i + 1] - p.d[i]) * (x - i);
}

/** Travel (mm) a ramp needs to reach thickness `delta` (capped at the profile's `maxD`). */
export function rampLength(p: RampProfile, delta: number): number {
  for (let i = 1; i < p.d.length; i++) {
    if (p.d[i] >= delta) {
      const span = p.d[i] - p.d[i - 1];
      return (i - 1 + (span > 1e-12 ? (delta - p.d[i - 1]) / span : 1)) * p.du;
    }
  }
  return (p.d.length - 1) * p.du;
}

/** Resamples an open polyline at ≤ `step` spacing up to `maxLen` mm; returns the points and their arc lengths. */
function resamplePolyline(pts: Pt2[], step: number, maxLen = Infinity): { pts: Pt2[], s: number[] } {
  const out: Pt2[] = [[pts[0][0], pts[0][1]]];
  const s: number[] = [0];
  let acc = 0;
  for (let i = 0; i + 1 < pts.length && acc < maxLen; i++) {
    const a = pts[i], b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-9) continue;
    const k = Math.max(1, Math.ceil(len / step));
    for (let j = 1; j <= k; j++) {
      const t = j / k;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      s.push(acc + len * t);
      if (acc + len * t >= maxLen) break;
    }
    acc += len;
  }
  return {pts: out, s};
}

/** Thickness of uncut stock between a tool-centre point and the cleared-centre region (0 inside it). */
function uncutThickness(p: Pt2, clearedPolys: Poly2[], clearedBBox: BBox2): number {
  return pointInPolysFast(p[0], p[1], clearedPolys, clearedBBox) ? 0 : distPointToPolys(p[0], p[1], clearedPolys);
}

/** The ramp point at thickness `thick` between the cleared region and chain point `c` (uncut thickness `t`). */
function rampPointToward(c: Pt2, t: number, thick: number, clearedPolys: Poly2[]): Pt2 {
  if (t < 1e-6 || thick >= t) return [c[0], c[1]];
  const b = closestPointOnPolys(c[0], c[1], clearedPolys).pt;
  const f = Math.max(0, thick) / t;
  return [b[0] + (c[0] - b[0]) * f, b[1] + (c[1] - b[1]) * f];
}

function rampInsideComp(pts: Pt2[], compPolys: Poly2[]): boolean {
  return pts.every(p => pointInPolys(p[0], p[1], compPolys) || distPointToPolys(p[0], p[1], compPolys) <= 0.01);
}

/** Largest wall-side sliver (mm) a lead-in may leave by not re-tracing a chain's start up a wall. */
const RAMP_SKIP_SLIVER = 0.05;

/**
 * Where an open chain starts with a push into thick stock (a straight radial step-out, or a
 * corner where the chain runs up a wall into the new band), a lead-in ramp ([R153]): from the
 * cleared region `L` mm along the chain, the cutter runs back toward the chain start while the
 * stock it takes grows along the ramp profile, then turns and cuts the chain forward, so its
 * radial width stays within `ADAPTIVE_RAMP_ENGAGE_FACTOR · woc`. When the chain's thin start runs
 * up a wall (at most a `RAMP_SKIP_SLIVER` sliver between the cutter's two ends), the ramp turns at
 * the top of that run and the chain is cut from there. Returns the ramp and the chain to cut after
 * it, or null when the chain already enters gently or no safe ramp fits.
 */
export function buildOpenChainLeadIn(
  pts: Pt2[], clearedPolys: Poly2[], compPolys: Poly2[], prof: RampProfile, R: number,
): { ramp: Pt2[], chain: Pt2[] } | null {
  if (clearedPolys.length == 0 || pts.length < 2) return null;
  const clearedBBox = polysBBox(clearedPolys);
  const uMax = rampLength(prof, prof.maxD);
  const total = polylineLength(pts, false);
  const scan = resamplePolyline(pts, RAMP_SAMPLE, Math.min(total, 2 * uMax + 2));
  const tCache = new Float64Array(scan.pts.length).fill(-1);
  const t = (i: number) => tCache[i] >= 0 ? tCache[i] : (tCache[i] = uncutThickness(scan.pts[i], clearedPolys, clearedBBox));
  let need = false;
  let v = 0;  // thickness of the steepest allowed entry along the chain so far
  for (let i = 1; i < scan.pts.length && scan.s[i] <= uMax + 1; i++) {
    // the chain climbs into the stock faster than the ramp profile allows
    v = Math.min(t(i), rampDelta(prof, rampLength(prof, v) + scan.s[i] - scan.s[i - 1]));
    if (t(i) > v + 0.03) {
      need = true;
      break;
    }
  }
  if (!need) return null;
  // the ramp merges where the chain first reaches (nearly) its full thickness
  let tmax = 0;
  for (let i = 0; i < scan.pts.length && scan.s[i] <= uMax + 1; i++) tmax = Math.max(tmax, t(i));
  const tCap = Math.min(tmax, prof.maxD);
  let iFull = 0;
  while (iFull < scan.pts.length - 1 && t(iFull) < 0.95 * tCap) iFull++;
  const sFull = scan.s[iFull];
  const L = sFull + rampLength(prof, tCap);
  if (L > scan.s[scan.s.length - 1] + 1e-6) return null;
  const maxSkip = 2 * Math.sqrt(Math.max(0, 2 * R * RAMP_SKIP_SLIVER - RAMP_SKIP_SLIVER * RAMP_SKIP_SLIVER));
  const iEnd = sFull <= maxSkip ? iFull : 0;
  let iStart = 0;  // first sample at or beyond L: the ramp starts there on the cleared boundary
  while (iStart < scan.s.length - 1 && scan.s[iStart] < L - 1e-9) iStart++;
  const ramp: Pt2[] = [];
  for (let i = iStart; i >= iEnd; i--) {
    ramp.push(rampPointToward(scan.pts[i], t(i), rampDelta(prof, Math.max(0, L - scan.s[i])), clearedPolys));
  }
  if (ramp.length < 2 || !rampInsideComp(ramp, compPolys)) return null;
  const turn = scan.pts[iEnd];
  ramp[ramp.length - 1] = [turn[0], turn[1]];
  // the chain from the turn point on
  let chain = pts;
  if (iEnd > 0) {
    let acc = 0;
    let j = 0;
    for (; j + 1 < pts.length; j++) {
      const len = Math.hypot(pts[j + 1][0] - pts[j][0], pts[j + 1][1] - pts[j][1]);
      if (acc + len > sFull + 1e-9) break;
      acc += len;
    }
    chain = [[turn[0], turn[1]], ...pts.slice(j + 1)];
  }
  return {ramp: simplifyPolyline(ramp, RAMP_SIMPLIFY_TOL), chain: cleanPolyline(chain, 0.001)};
}

/** Chord tolerance (mm) when thinning lead-in ramp points. */
const RAMP_SIMPLIFY_TOL = 0.003;

/** Ramer–Douglas–Peucker thinning of an open polyline, keeping its end points. */
export function simplifyPolyline(pts: Pt2[], tol: number): Pt2[] {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    let best = -1;
    let bestD = tol;
    for (let i = a + 1; i < b; i++) {
      const d = distPointToSegment2D(pts[i][0], pts[i][1], pts[a][0], pts[a][1], pts[b][0], pts[b][1]);
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/**
 * Lead-in for a closed peel ring entered by a radial step from the cleared region ([R153]): the
 * cutter spirals from the cleared region onto the ring along the ramp profile, runs the ring, and
 * overlaps the ramp section so its wedge is cut too. Returns the open path to cut (start on the
 * cleared region), or null when the ring already starts in the cleared region or no safe ramp fits.
 */
export function buildClosedRingLeadIn(
  ring: Pt2[], clearedPolys: Poly2[], compPolys: Poly2[], prof: RampProfile,
): Pt2[] | null {
  if (clearedPolys.length == 0 || ring.length < 3) return null;
  const clearedBBox = polysBBox(clearedPolys);
  const loop = [...ring, ring[0]];
  const perimeter = polylineLength(loop, false);
  const uMax = rampLength(prof, prof.maxD);
  const scan = resamplePolyline(loop, RAMP_SAMPLE, Math.min(perimeter * 0.5, 2 * uMax + 2));
  const t = scan.pts.map(p => uncutThickness(p, clearedPolys, clearedBBox));
  if (t[0] <= 0.05) return null;
  let tmax = 0;
  for (const v of t) tmax = Math.max(tmax, v);
  const L = rampLength(prof, Math.min(tmax, prof.maxD));
  if (L > scan.s[scan.s.length - 1] + 1e-6) return null;
  const ramp: Pt2[] = [];
  let k = 0;
  for (; k < scan.s.length && scan.s[k] <= L + 1e-9; k++) {
    ramp.push(rampPointToward(scan.pts[k], t[k], rampDelta(prof, scan.s[k]), clearedPolys));
  }
  if (ramp.length < 2 || !rampInsideComp(ramp, compPolys)) return null;
  const end = scan.pts[k - 1];
  const thinRamp = simplifyPolyline(ramp, RAMP_SIMPLIFY_TOL);
  // the rest of the ring from the ramp end, around to the start, then the overlap up to the ramp end
  let acc = 0;
  const rest: Pt2[] = [];
  const overlap: Pt2[] = [];
  for (let i = 0; i + 1 < loop.length; i++) {
    const len = Math.hypot(loop[i + 1][0] - loop[i][0], loop[i + 1][1] - loop[i][1]);
    if (acc + len > scan.s[k - 1] + 1e-9) {
      rest.push(loop[i + 1]);
    } else {
      overlap.push(loop[i + 1]);
    }
    acc += len;
  }
  return cleanPolyline([...thinRamp, ...rest, ...overlap, end], 0.002);
}

// ------------------------------------------------------------------ Safe FluidNC G-code Emitter

export class AdaptiveGCodeEmitter {
  readonly lines: string[] = [];
  curX = 0;
  curY = 0;
  curZ: number;
  private hasXY = false;
  private lastFeed: number | null = null;

  constructor(
    private readonly stockTop: number,
    private readonly safeZ: number,
    private readonly clearanceZ: number,
    private readonly cutFeed: number,
    private readonly plungeFeed: number,
    private readonly linkFeed: number,
  ) {
    this.curZ = safeZ;
    this.lines.push(`G0 Z${fmt(safeZ)}`);
  }

  retractToSafe() {
    const rz = round3(this.safeZ);
    if (Math.abs(this.curZ - rz) > 1e-4) {
      this.lines.push(`G0 Z${fmt(rz)}`);
      this.curZ = rz;
    }
  }

  rapidXYAtSafe(x: number, y: number) {
    if (this.curZ < this.safeZ - 1e-4) {
      this.retractToSafe();
    }
    const rx = round3(x), ry = round3(y);
    if (!this.hasXY || Math.abs(rx - this.curX) > 1e-4 || Math.abs(ry - this.curY) > 1e-4) {
      this.lines.push(`G0 X${fmt(rx)} Y${fmt(ry)}`);
      this.curX = rx;
      this.curY = ry;
      this.hasXY = true;
    }
  }

  rapidToClearance() {
    const cz = round3(Math.max(this.clearanceZ, this.stockTop + 0.5));
    if (this.curZ > cz + 1e-4) {
      this.lines.push(`G0 Z${fmt(cz)}`);
      this.curZ = cz;
    }
  }

  feedZ(z: number, rate = this.plungeFeed) {
    const rz = round3(z);
    if (Math.abs(rz - this.curZ) <= 1e-4) return;
    const fStr = this.feedWord(rate);
    this.lines.push(`G1 Z${fmt(rz)}${fStr}${this.linkTag(rate)}`);
    this.curZ = rz;
  }

  feedXY(x: number, y: number, rate = this.cutFeed) {
    const rx = round3(x), ry = round3(y);
    if (this.hasXY && Math.abs(rx - this.curX) <= 1e-4 && Math.abs(ry - this.curY) <= 1e-4) return;
    const fStr = this.feedWord(rate);
    this.lines.push(`G1 X${fmt(rx)} Y${fmt(ry)}${fStr}${this.linkTag(rate)}`);
    this.curX = rx;
    this.curY = ry;
    this.hasXY = true;
  }

  feedXYZ(x: number, y: number, z: number, rate = this.cutFeed) {
    const rx = round3(x), ry = round3(y), rz = round3(z);
    const sameXY = this.hasXY && Math.abs(rx - this.curX) <= 1e-4 && Math.abs(ry - this.curY) <= 1e-4;
    const sameZ = Math.abs(rz - this.curZ) <= 1e-4;
    if (sameXY && sameZ) return;
    const fStr = this.feedWord(rate);
    const parts = ['G1'];
    if (!sameXY) parts.push(`X${fmt(rx)}`, `Y${fmt(ry)}`);
    if (!sameZ) parts.push(`Z${fmt(rz)}`);
    this.lines.push(parts.join(' ') + fStr + this.linkTag(rate));
    this.curX = rx;
    this.curY = ry;
    this.curZ = rz;
    this.hasXY = true;
  }

  /**
   * Emits a FluidNC-safe G2/G3 arc (optionally helical with target Z).
   * Projects center onto perpendicular bisector when rounding introduces radius mismatch,
   * falling back to G1 if the arc would ever violate FluidNC's 0.005 mm arc tolerance.
   */
  emitArc(x1: number, y1: number, cx: number, cy: number, ccw: boolean, z1?: number, rate = this.cutFeed) {
    const rx1 = round3(x1), ry1 = round3(y1);
    const rz1 = z1 != undefined ? round3(z1) : this.curZ;
    const x0 = this.curX, y0 = this.curY;
    const dx = rx1 - x0, dy = ry1 - y0;
    const chord = Math.hypot(dx, dy);

    let useCx = cx, useCy = cy;
    if (chord > 1e-4) {
      // Project (cx, cy) onto perpendicular bisector of (x0, y0)-(rx1, ry1) for exact equal radii
      const mx = 0.5 * (x0 + rx1), my = 0.5 * (y0 + ry1);
      const nx = -dy / chord, ny = dx / chord;
      const proj = (cx - mx) * nx + (cy - my) * ny;
      useCx = mx + proj * nx;
      useCy = my + proj * ny;
    }

    const ri = round3(useCx - x0);
    const rj = round3(useCy - y0);
    const rStart = Math.hypot(ri, rj);
    const rEnd = Math.hypot(rx1 - (x0 + ri), ry1 - (y0 + rj));

    if (rStart < 0.02 || (Math.abs(rEnd - rStart) > 0.003 && Math.abs(rEnd - rStart) > 0.0005 * rStart)) {
      // Degenerate or tiny arc -> safe linear move
      this.feedXYZ(rx1, ry1, rz1, rate);
      return;
    }

    const gCode = ccw ? 'G3' : 'G2';
    const fStr = this.feedWord(rate);
    const zPart = Math.abs(rz1 - this.curZ) > 1e-4 ? ` Z${fmt(rz1)}` : '';
    this.lines.push(`${gCode} X${fmt(rx1)} Y${fmt(ry1)}${zPart} I${fmt(ri)} J${fmt(rj)}${fStr}${this.linkTag(rate)}`);
    this.curX = rx1;
    this.curY = ry1;
    this.curZ = rz1;
    this.hasXY = true;
  }

  emitSegments2D(segs: Path2DSegment[], rate = this.cutFeed) {
    for (const seg of segs) {
      if (seg.kind == 'arc') {
        this.emitArc(seg.x1, seg.y1, seg.cx, seg.cy, seg.ccw, undefined, rate);
      } else {
        this.feedXY(seg.x1, seg.y1, rate);
      }
    }
  }

  /** Emits a CCW helical G3 ramp entry from `rampStartZ` down to `passZ`, plus a flat floor cleanup circle. */
  emitHelixEntry(cx: number, cy: number, helixR: number, rampStartZ: number, passZ: number) {
    const rcx = round3(cx), rcy = round3(cy);
    const r = Math.max(0.02, round3(helixR));
    const sx = round3(rcx + r), sy = rcy;
    const ox = round3(rcx - r), oy = rcy;

    // Descend to rampStartZ at helix start point
    if (this.curZ > rampStartZ + 1e-4) {
      if (this.curZ > this.clearanceZ + 1e-4) this.rapidToClearance();
      this.feedZ(rampStartZ, this.plungeFeed);
    } else if (Math.abs(this.curZ - rampStartZ) > 1e-4) {
      this.feedZ(rampStartZ, this.linkFeed);
    }

    const drop = Math.max(0, rampStartZ - passZ);
    const tanAng = Math.tan((ADAPTIVE_HELIX_RAMP_ANGLE_DEG * Math.PI) / 180);
    const maxPitch = Math.max(0.15, 2 * Math.PI * r * tanAng);
    const fullTurns = Math.max(1, Math.ceil(drop / maxPitch));
    const halfTurns = fullTurns * 2;

    for (let h = 1; h <= halfTurns; h++) {
      const zNext = rampStartZ - (drop * h) / halfTurns;
      const toOpp = h % 2 == 1;
      const tx = toOpp ? ox : sx;
      const ty = toOpp ? oy : sy;
      this.emitArc(tx, ty, rcx, rcy, true, zNext, this.plungeFeed);
    }
    // Flat cleanup circle at passZ
    this.emitArc(ox, oy, rcx, rcy, true, passZ, this.cutFeed);
    this.emitArc(sx, sy, rcx, rcy, true, passZ, this.cutFeed);
  }

  /**
   * Smart adaptive link from current position to `(tx, ty)` at `passZ`:
   * - For smooth outward stepover (`<= woc * 1.35` inside `nextPolys`), feeds directly at `passZ`.
   * - When `keepToolDown` is enabled: eases smoothly off the cut wall into `clearedPolys` while
   *   lifting `+0.25 mm` off the floor, routes collision-free inside `clearedPadPolys ∩ compPolys`
   *   (direct chord or string-pulled arc around islands/rings) at `linkFeed`, drops back to `passZ`
   *   in cleared air, and leads horizontally into `(tx, ty)`.
   * - Only retracts to `safeZ` when `keepToolDown` is disabled or no stay-down route fits within
   *   `maxKeepDownDist`.
   */
  linkToCutStart(
    tx: number, ty: number, passZ: number,
    keepToolDown: boolean, maxKeepDownDist: number,
    woc: number, toolR: number,
    clearedPolys: Poly2[], clearedPadPolys: Poly2[], routePolys: Poly2[],
    nextPolys: Poly2[], compPolys: Poly2[],
  ) {
    const directDist = this.hasXY ? Math.hypot(tx - this.curX, ty - this.curY) : Infinity;

    // Case 1: Already at target XY and passZ
    if (directDist <= 0.01 && Math.abs(this.curZ - passZ) <= 0.01) {
      return;
    }

    const stepSample = Math.min(0.5, toolR * 0.25);

    // Case 2: Smooth short outward stepover at cutting depth (e.g., concentric spiral rings or mixed zig-zag).
    // Allow up to 0.01 mm boundary quantization (from 3-decimal G-code rounding / polygon simplify) so
    // zig-zag stepovers along walls stay at passZ without needlessly lifting +0.25 mm.
    if (
      keepToolDown
      && this.hasXY
      && Math.abs(this.curZ - passZ) <= 0.02
      && directDist <= woc * 1.35
      && isSegmentInsideBoth(this.curX, this.curY, tx, ty, nextPolys, compPolys, stepSample, undefined, undefined, 0.01)
    ) {
      this.feedXY(tx, ty, this.cutFeed);
      return;
    }

    // Compute a safe cleared lead-in point near (tx, ty) so we never plunge vertically into uncut stock
    const leadPt = safeClearedPointNear(tx, ty, clearedPolys, compPolys, 0.05);

    // Case 3: Ease off the cut wall + stay down at micro-lift height through cleared air
    if (
      keepToolDown
      && this.hasXY
      && this.curZ < this.safeZ - 0.5
      && clearedPadPolys.length > 0
    ) {
      const easeMargin = Math.min(0.25, Math.max(0.08, woc * 0.2));
      const easeOutPt = safeClearedPointNear(this.curX, this.curY, clearedPolys, compPolys, easeMargin);
      const easeDist = Math.hypot(easeOutPt[0] - this.curX, easeOutPt[1] - this.curY);
      // Allow up to 0.01 mm boundary quantization at curX/curY (from 3-decimal G-code rounding)
      const curNearComp = pointInPolys(this.curX, this.curY, compPolys)
        || distPointToPolys(this.curX, this.curY, compPolys) <= 0.01;
      const easeMidX = 0.5 * (this.curX + easeOutPt[0]);
      const easeMidY = 0.5 * (this.curY + easeOutPt[1]);
      const easeInComp = curNearComp
        && (pointInPolys(easeMidX, easeMidY, compPolys) || distPointToPolys(easeMidX, easeMidY, compPolys) <= 0.01)
        && pointInPolys(easeOutPt[0], easeOutPt[1], compPolys);
      const easeSafe = easeDist <= Math.max(woc * 1.75, 0.5) && easeInComp;
      const route = easeSafe
        ? routeStayDownPath(easeOutPt, leadPt, routePolys, clearedPadPolys, compPolys, stepSample, maxKeepDownDist)
        : null;

      if (easeSafe && route) {
        {
          const liftZ = Math.max(this.curZ, passZ) + ADAPTIVE_LIFT_DISTANCE;
          // Smoothly ease off the cut wall into cleared air while lifting +0.25 mm off the floor
          if (easeDist > 0.01) {
            this.feedXYZ(easeOutPt[0], easeOutPt[1], liftZ, this.linkFeed);
          } else if (this.curZ < liftZ - 1e-4) {
            this.feedZ(liftZ, this.linkFeed);
          }
          // Glide along cleared stay-down route at liftZ
          if (route.length >= 2) {
            const routeSegs = fitSafeArcs2D(route, false, compPolys, ARC_TOL);
            this.emitSegments2D(routeSegs, this.linkFeed);
          }
          // Descend back to passZ in cleared air and lead horizontally into the cut start
          this.feedZ(passZ, this.plungeFeed);
          if (Math.hypot(tx - leadPt[0], ty - leadPt[1]) > 0.01) {
            this.feedXY(tx, ty, this.cutFeed);
          }
          return;
        }
      }
    }

    // Case 4: Full safe retract to safeZ, rapid to cleared plunge point, plunge in air, lead-in to cut start
    this.retractToSafe();
    this.rapidXYAtSafe(leadPt[0], leadPt[1]);
    this.rapidToClearance();
    this.feedZ(passZ, this.plungeFeed);
    if (Math.hypot(tx - leadPt[0], ty - leadPt[1]) > 0.01) {
      this.feedXY(tx, ty, this.cutFeed);
    }
  }

  /** Inline `(LINK)` marker for non-cutting stay-down links at `linkFeed` (drawn grey, [P4]). */
  private linkTag(rate: number): string {
    return rate === this.linkFeed ? ' (LINK)' : '';
  }

  private feedWord(rate: number): string {
    const rf = Math.max(1, Math.round(rate));
    if (this.lastFeed === rf) return '';
    this.lastFeed = rf;
    return ` F${rf}`;
  }
}

// ------------------------------------------------------------------ Main Entry Point

/**
 * Generates native TypeScript/WASM constant-engagement adaptive clearing G-code
 * (`adaptive`, [R153], [E84]), supporting climb-only (default) or mixed/bidirectional roughing
 * (`cutDirection: 'both'`) with a climb-only final perimeter profile pass.
 */
export async function generateNativeAdaptive(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpResult => ({
    ok: false,
    opId: op.id,
    name: op.name,
    type: op.type,
    error,
  });

  // 1. Tool validation ([R153])
  const toolDia = Number(tool?.diameterMm ?? 0);
  if (!(toolDia > 0) || !isFinite(toolDia)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const rawType = String(tool.type || '').trim().toUpperCase();
  if (!ADAPTIVE_TOOL_TYPES.has(rawType)) {
    return fail(`Adaptive clearing needs a flat or bullnose endmill; T${tool.number} (${tool.name}) is ${rawType}.`);
  }

  const R = toolDia / 2;
  const stockLeave = Math.max(0, Number(op.stockToLeaveMm ?? 0));
  const side: 'inside' | 'outside' = String(op.side || 'inside').toLowerCase() == 'outside' ? 'outside' : 'inside';
  const stepoverPct = Math.max(1, Math.min(100, Number(op.stepoverPercent ?? ADAPTIVE_DEFAULT_STEPOVER)));
  const woc = Math.max(0.05, toolDia * (stepoverPct / 100));
  const rampProfile = buildRampProfile(R, woc);
  const keepToolDown = op.keepToolDown !== false;
  const maxKeepDownDist = keepToolDown
    ? Math.max(ADAPTIVE_KEEP_DOWN_RATIO * toolDia, ADAPTIVE_KEEP_DOWN_MIN_MM)
    : 0;
  const cutDir = String(op.cutDirection || 'climb').toLowerCase();
  const mixed = cutDir == 'both';
  const message = cutDir == 'conventional'
    ? 'Adaptive clearing always uses climb milling.'
    : undefined;

  const spindleRpm = Math.max(100, Math.round(op.spindleRpm || 12000));
  const cutFeed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0 ? op.feedMmPerMin : 800;
  const plungeFeed = Math.max(cutFeed / 3, 50);
  const linkFeed = Math.max(cutFeed * 2, 1600);

  // 2. Analyze work faces & edges
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const faceById = new Map(workFaces.map(f => [f.id, f]));
  const selectedFaces = [...new Set(op.faceIds ?? [])]
    .map(id => faceById.get(id))
    .filter((f): f is WorkFaceInfo => f != undefined);
  const selectedEdges = resolveOpEdges(workEdges, op.edgeFaces ?? []);

  if (side == 'inside' && selectedFaces.length == 0 && selectedEdges.length == 0) {
    return fail('Adaptive clearing requires target face(s) or edge loop(s).');
  }

  const stockTop = setup.workStockBounds.max[2];

  // 3. Compute startZ, finalZ, and Z levels
  let startZ: number;
  let finalZ: number;
  let targetZMin: number | undefined;
  let floorFaces: WorkFaceInfo[] = [];
  let wallFaces: WorkFaceInfo[] = [];
  let coplanarFloors = false;

  if (side == 'outside') {
    const d = computeOutsideDepths(op, setup, faceById, selectedFaces, selectedEdges);
    startZ = d.startZ;
    finalZ = d.finalZ;
    targetZMin = d.targetZMin;
  } else {
    const d = computeInsideDepths(op, setup, workFaces, faceById, selectedFaces, selectedEdges);
    startZ = d.startZ;
    finalZ = d.finalZ;
    targetZMin = d.targetZMin;
    floorFaces = d.floorFaces;
    wallFaces = d.wallFaces;
    coplanarFloors = d.coplanarFloors;
  }

  if (finalZ >= startZ - 1e-4) {
    return fail(`Adaptive clearing final depth (Z${fmt(finalZ)}) is not below start depth (Z${fmt(startZ)}).`);
  }

  const totalDepth = startZ - finalZ;
  const stepdown = op.stepdownMm != undefined && op.stepdownMm > 0
    ? op.stepdownMm
    : Math.min(toolDia * 0.5, totalDepth);

  const zLevels: number[] = [];
  let zCur = startZ;
  while (zCur > finalZ + 1e-4) {
    const zNext = zCur - stepdown;
    if (zNext <= finalZ + 0.01) {
      zLevels.push(finalZ);
      break;
    }
    zLevels.push(zNext);
    zCur = zNext;
  }
  if (zLevels.length == 0) zLevels.push(finalZ);

  const safeZ = Math.max(stockTop, startZ) + 5.0;
  const clearanceZ = Math.max(stockTop, startZ) + 1.0;

  // 4. Build 2D clearable region, pre-cleared air, and stock material in Clipper2
  const wasm = await loadManifold();
  const stockOutline = stockOutlinePoly(setup, 0.02);
  const stockOutlineCS = crossSectionFromPolys(wasm, [stockOutline], 'Positive');
  const borePoly = tubeBorePoly(setup, 0.02);
  let baseStockMaterialCS: CrossSection;
  if (borePoly) {
    const boreCS = crossSectionFromPolys(wasm, [borePoly], 'Positive');
    baseStockMaterialCS = stockOutlineCS.subtract(boreCS);
    boreCS.delete();
  } else {
    baseStockMaterialCS = stockOutlineCS.offset(0);
  }
  const baseStockPolys = crossSectionToPolys(baseStockMaterialCS);

  let clearableCS: CrossSection | null = null;
  let baseAirMaterialCS: CrossSection | null = null;
  let initialClearedCenters: CrossSection | null = null;
  let validRegion: CrossSection | null = null;
  const validComponents: CrossSection[] = [];

  try {
    if (side == 'outside') {
      const outerPad = toolDia + Math.max(stockLeave, 1.0) + 3.0;
      const outerBoundCS = stockOutlineCS.offset(outerPad, 'Round', 2, ROUND_SEGS);

      // Obstacle: exact 2D shadow of all part solid between finalZ + 0.02 and max(startZ, stockTop) + 0.05
      let obstacleCS = overhangShadowCrossSection(
        wasm, model, setup, finalZ + 0.02, Math.max(startZ, stockTop) + 0.05,
      );
      if (obstacleCS.isEmpty() && selectedFaces.length > 0) {
        const fcsList = selectedFaces.map(f => faceToCrossSection2D(wasm, f, setup));
        obstacleCS.delete();
        obstacleCS = unionCrossSections(wasm, fcsList);
        for (const s of fcsList) if (s !== obstacleCS) s.delete();
      }
      if (obstacleCS.isEmpty()) {
        outerBoundCS.delete();
        obstacleCS.delete();
        return fail('No part geometry found to clear around for outside adaptive clearing.');
      }

      // Keep only the filled outer silhouette(s) (UseOutline = true, [R153]) so hollow rings/tubes
      // never create bogus interior clearing regions inside the part's bore.
      const obstacleOuters = crossSectionToPolys(obstacleCS).filter(p => polyArea(p) > 0);
      if (obstacleOuters.length > 0) {
        const filledObstacle = crossSectionFromPolys(wasm, obstacleOuters, 'Positive');
        obstacleCS.delete();
        obstacleCS = filledObstacle;
      }

      clearableCS = outerBoundCS.subtract(obstacleCS);
      obstacleCS.delete();

      // Air outside the stock (and any hollow tube bore) is already pre-cleared!
      const airOuter = outerBoundCS.offset(R + 2.0, 'Round', 2, ROUND_SEGS);
      baseAirMaterialCS = airOuter.subtract(baseStockMaterialCS);
      airOuter.delete();
      outerBoundCS.delete();
      initialClearedCenters = baseAirMaterialCS.offset(-R, 'Round', 2, ROUND_SEGS);
    } else {
      clearableCS = buildInsideClearableCS(
        wasm, model, setup, workEdges, faceById,
        floorFaces, wallFaces, selectedEdges, coplanarFloors, startZ, finalZ,
      );
      if (!clearableCS || clearableCS.isEmpty()) {
        return fail('No clearable pocket region found for inside adaptive clearing.');
      }
      if (borePoly) {
        const boreCS = crossSectionFromPolys(wasm, [borePoly], 'Positive');
        const boreClearable = boreCS.intersect(clearableCS);
        boreCS.delete();
        if (!boreClearable.isEmpty()) {
          baseAirMaterialCS = boreClearable;
          initialClearedCenters = baseAirMaterialCS.offset(-R, 'Round', 2, ROUND_SEGS);
        } else {
          boreClearable.delete();
        }
      }
    }

    const rawValid = clearableCS.offset(-(R + stockLeave), 'Round', 2, 48);
    validRegion = rawValid.simplify(0.001);
    rawValid.delete();
    if (validRegion.isEmpty() || validRegion.area() < 1e-4) {
      return fail(
        `Tool T${tool.number} (Ø${toolDia.toFixed(2)} mm) with ${stockLeave.toFixed(2)} mm stock to leave does not fit in the target region.`,
      );
    }

    // 5. Decompose validRegion into connected components and cache 2D plans per IPW Z-slice key
    for (const comp of validRegion.decompose()) {
      if (!comp.isEmpty() && comp.area() >= 1e-4) {
        validComponents.push(comp);
      } else {
        comp.delete();
      }
    }
    if (validComponents.length == 0) {
      return fail('Adaptive clearing produced no valid cutting regions.');
    }

    const useRest = op.restMachining !== false && input.ipw != null && !input.ipw.isEmpty();
    const planCache = new Map<string, ComponentPlan[]>();

    const chainCuts = new WeakMap<ActiveChain, Map<string, { start: Pt2, segs: Path2DSegment[] }>>();
    const chainCut = (ch: ActiveChain, key: string, make: () => { start: Pt2, segs: Path2DSegment[] }) => {
      let byKey = chainCuts.get(ch);
      if (!byKey) chainCuts.set(ch, byKey = new Map());
      let cut = byKey.get(key);
      if (!cut) byKey.set(key, cut = make());
      return cut;
    };
    const getPlansForLevel = (ipwKey: string, passZ: number): ComponentPlan[] => {
      const hit = planCache.get(ipwKey);
      if (hit) return hit;

      const priorCleared = useRest && ipwKey ? input.ipw!.clearedAtZ(passZ) : null;
      let levelClearedCenters: CrossSection | null = initialClearedCenters;
      let ownedCleared: CrossSection | null = null;
      let levelStockPolys = baseStockPolys;

      try {
        if (priorCleared) {
          // Union prior-cleared material with pre-existing air BEFORE eroding by R so no seam forms
          const totalAir = baseAirMaterialCS
            ? wasm.CrossSection.union([baseAirMaterialCS, priorCleared])
            : priorCleared.translate(0, 0);
          try {
            const eroded = totalAir.offset(-(R - 0.02), 'Round', 2, ROUND_SEGS);
            ownedCleared = eroded;
            levelClearedCenters = eroded;
          } finally {
            totalAir.delete();
          }

          // Subtract prior-cleared stock from stockMaterialCS so engagement checks know cleared space is air
          const remStock = baseStockMaterialCS.subtract(priorCleared);
          levelStockPolys = crossSectionToPolys(remStock);
          remStock.delete();
        }

        const plans: ComponentPlan[] = [];
        for (let ci = 0; ci < validComponents.length; ci++) {
          const comp = validComponents[ci];
          if (levelClearedCenters) {
            const uncut = comp.subtract(levelClearedCenters);
            const uncutArea = uncut.isEmpty() ? 0 : uncut.area();
            uncut.delete();
            if (uncutArea < 0.02) continue;
          }
          const plan = planComponent2D(wasm, comp, levelClearedCenters, levelStockPolys, side, R, woc, mixed);
          if (plan) plans.push({...plan, compIdx: ci});
        }
        planCache.set(ipwKey, plans);
        return plans;
      } finally {
        priorCleared?.delete();
        ownedCleared?.delete();
      }
    };

    // 6. Emit G-code across all Z levels
    const emitter = new AdaptiveGCodeEmitter(stockTop, safeZ, clearanceZ, cutFeed, plungeFeed, linkFeed);
    let emittedLevels = 0;
    let lastEmittedKey: string | null = null;

    // The finishing profile follows the same XY walls at every level, and one pass at a deeper level
    // cleans the whole wall up to its flute length: finish each component only at its deepest level,
    // plus at higher levels only where the wall band above would be out of the flutes' reach ([R153]).
    const fluteLen = Number(tool.fluteLengthMm) > 0 ? Number(tool.fluteLengthMm) : Infinity;
    const levelPlans = zLevels.map(z => getPlansForLevel(useRest ? input.ipw!.clearedKeyAtZ(z) : '', z));
    const finishAt = new Set<string>();
    for (let ci = 0; op.finishPass !== false && ci < validComponents.length; ci++) {
      let coverTop = -Infinity;
      for (let zIdx = zLevels.length - 1; zIdx >= 0; zIdx--) {
        if (!levelPlans[zIdx].some(p => p.compIdx == ci)) continue;
        const bandTop = zIdx == 0 ? startZ : zLevels[zIdx - 1];
        if (bandTop > coverTop + 1e-3) {
          finishAt.add(`${zIdx}:${ci}`);
          coverTop = zLevels[zIdx] + fluteLen;
        }
      }
    }

    for (let zIdx = 0; zIdx < zLevels.length; zIdx++) {
      const passZ = zLevels[zIdx];
      const prevLevelZ = zIdx == 0 ? startZ : zLevels[zIdx - 1];
      const ipwKey = useRest ? input.ipw!.clearedKeyAtZ(passZ) : '';
      const plans = levelPlans[zIdx];
      if (plans.length == 0) continue;

      // Order components by nearest entry point from current XY
      const remaining = [...plans];
      while (remaining.length > 0) {
        let bestIdx = 0;
        let bestD = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const [ex, ey] = remaining[i].entryPt;
          const d = Math.hypot(ex - emitter.curX, ey - emitter.curY);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        const plan = remaining.splice(bestIdx, 1)[0];

        // --- Entry into component ---
        const levelStepSample = Math.min(0.5, R * 0.25);
        const tryLevelStayDown = (ex: number, ey: number, liftZ: number): boolean => {
          if (
            !keepToolDown || emittedLevels == 0 || lastEmittedKey !== ipwKey
            || plans.length != 1 || emitter.curZ >= safeZ - 0.5
          ) {
            return false;
          }
          const easeOutPt = safeClearedPointNear(
            emitter.curX, emitter.curY, plan.finalClearedPolys, plan.compPolys, Math.min(0.25, Math.max(0.08, woc * 0.2)),
          );
          const route = routeStayDownPath(
            easeOutPt, [ex, ey], plan.finalRoutePolys, plan.finalClearedPadPolys, plan.compPolys,
            levelStepSample, maxKeepDownDist,
          );
          if (!route) return false;
          if (Math.hypot(easeOutPt[0] - emitter.curX, easeOutPt[1] - emitter.curY) > 0.01) {
            emitter.feedXYZ(easeOutPt[0], easeOutPt[1], liftZ, linkFeed);
          } else if (emitter.curZ < liftZ - 1e-4) {
            emitter.feedZ(liftZ, linkFeed);
          }
          const segs = fitSafeArcs2D(route, false, plan.compPolys, ARC_TOL);
          emitter.emitSegments2D(segs, linkFeed);
          return true;
        };

        if (plan.openAirEntry) {
          const [ex, ey] = plan.entryPt;
          const liftZ = prevLevelZ + ADAPTIVE_LIFT_DISTANCE;
          if (tryLevelStayDown(ex, ey, liftZ)) {
            emitter.feedZ(passZ, plungeFeed);
          } else {
            emitter.retractToSafe();
            emitter.rapidXYAtSafe(ex, ey);
            emitter.rapidToClearance();
            emitter.feedZ(passZ, plungeFeed);
          }
        } else if (plan.helixCenter && plan.helixRadius != undefined) {
          const [ex, ey] = plan.entryPt;
          const rampStartZ = Math.min(clearanceZ, prevLevelZ + 0.2);
          const liftZ = Math.max(prevLevelZ + ADAPTIVE_LIFT_DISTANCE, rampStartZ);
          if (!tryLevelStayDown(ex, ey, liftZ)) {
            emitter.retractToSafe();
            emitter.rapidXYAtSafe(ex, ey);
          }
          emitter.emitHelixEntry(plan.helixCenter[0], plan.helixCenter[1], plan.helixRadius, rampStartZ, passZ);
        } else {
          // Tiny fallback plunge
          const [ex, ey] = plan.entryPt;
          emitter.retractToSafe();
          emitter.rapidXYAtSafe(ex, ey);
          emitter.rapidToClearance();
          emitter.feedZ(passZ, plungeFeed);
        }

        // --- Constant-engagement outward peeling passes ---
        for (const step of plan.peelSteps) {
          // Order active chains within this peel ring greedily by nearest start point
          // (or nearest endpoint when mixed/bidirectional roughing is enabled on open chains).
          const pending = [...step.chains];
          while (pending.length > 0) {
            let pickIdx = 0;
            let pickDist = Infinity;
            let pickReversed = false;
            for (let i = 0; i < pending.length; i++) {
              const ch = pending[i];
              let d: number;
              let rev = false;
              if (ch.closed) {
                d = Infinity;
                for (const p of ch.pts) {
                  const pd = Math.hypot(p[0] - emitter.curX, p[1] - emitter.curY);
                  if (pd < d) d = pd;
                }
              } else {
                const dStart = Math.hypot(ch.pts[0][0] - emitter.curX, ch.pts[0][1] - emitter.curY);
                d = dStart;
                if (mixed && ch.pts.length >= 2) {
                  const last = ch.pts[ch.pts.length - 1];
                  const dEnd = Math.hypot(last[0] - emitter.curX, last[1] - emitter.curY);
                  if (dEnd < dStart) {
                    d = dEnd;
                    rev = true;
                  }
                }
              }
              if (d < pickDist) {
                pickDist = d;
                pickIdx = i;
                pickReversed = rev;
              }
            }
            const ch = pending.splice(pickIdx, 1)[0];
            if (ch.closed) {
              const rotated = rotateClosedPolyToNearest(ch.pts, emitter.curX, emitter.curY);
              // Z levels sharing a plan cut the same chains: lead-ins and arc fits are computed once
              const key = `c${ch.pts.indexOf(rotated[0])}`;
              const cut = chainCut(ch, key, () => {
                const lead = buildClosedRingLeadIn(rotated, step.clearedPolys, plan.compPolys, rampProfile);
                const path = lead ?? rotated;
                return {start: path[0], segs: fitSafeArcs2D(path, !lead, plan.compPolys, 0.006)};
              });
              emitter.linkToCutStart(
                cut.start[0], cut.start[1], passZ,
                keepToolDown, maxKeepDownDist, woc, R,
                step.clearedPolys, step.clearedPadPolys, step.routePolys, step.nextPolys, plan.compPolys,
              );
              emitter.emitSegments2D(cut.segs, cutFeed);
            } else {
              const cut = chainCut(ch, pickReversed ? 'r' : 'f', () => {
                const pts = pickReversed ? [...ch.pts].reverse() : ch.pts;
                const lead = buildOpenChainLeadIn(pts, step.clearedPolys, plan.compPolys, rampProfile, R);
                const chainSegs = fitSafeArcs2D(lead ? lead.chain : pts, false, plan.compPolys, ARC_TOL);
                return {
                  start: lead ? lead.ramp[0] : pts[0],
                  segs: lead ? [...fitSafeArcs2D(lead.ramp, false, plan.compPolys, ARC_TOL), ...chainSegs] : chainSegs,
                };
              });
              emitter.linkToCutStart(
                cut.start[0], cut.start[1], passZ,
                keepToolDown, maxKeepDownDist, woc, R,
                step.clearedPolys, step.clearedPadPolys, step.routePolys, step.nextPolys, plan.compPolys,
              );
              emitter.emitSegments2D(cut.segs, cutFeed);
            }
          }
        }

        // --- Finishing profile pass around validRegion (exact stockToLeaveMm), deepest level only ---
        const pendingFinish = finishAt.has(`${zIdx}:${plan.compIdx}`) ? [...plan.finishRings] : [];
        while (pendingFinish.length > 0) {
          let bestF = 0;
          let bestFD = Infinity;
          for (let i = 0; i < pendingFinish.length; i++) {
            for (const p of pendingFinish[i]) {
              const d = Math.hypot(p[0] - emitter.curX, p[1] - emitter.curY);
              if (d < bestFD) {
                bestFD = d;
                bestF = i;
              }
            }
          }
          const ring = pendingFinish.splice(bestF, 1)[0];
          const rotated = rotateClosedPolyToNearest(ring, emitter.curX, emitter.curY);
          const startPt = rotated[0];
          emitter.linkToCutStart(
            startPt[0], startPt[1], passZ,
            keepToolDown, maxKeepDownDist, woc, R,
            plan.finalClearedPolys, plan.finalClearedPadPolys, plan.finalRoutePolys, plan.compPolys, plan.compPolys,
          );
          const segs = fitSafeArcs2D(rotated, true, plan.compPolys, 0.006);
          emitter.emitSegments2D(segs, cutFeed);
        }

        if (!keepToolDown) {
          emitter.retractToSafe();
        }
      }
      emittedLevels++;
      lastEmittedKey = ipwKey;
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
    const moves = countMotionMoves(gcodeLines);
    const cycleTime = estimateLinesCycleTime(gcodeLines);

    const verify: NativeVerifyMeta | undefined = targetZMin != undefined ? {targetZMin} : undefined;
    return {
      ok: true,
      opId: op.id,
      name: op.name,
      type: op.type,
      toolNumber: tool.number,
      spindleRpm,
      gcodeLines,
      moves,
      cycleTime,
      ...(message ? {message} : {}),
      ...(verify ? {verify} : {}),
    };
  } finally {
    stockOutlineCS.delete();
    baseStockMaterialCS.delete();
    clearableCS?.delete();
    baseAirMaterialCS?.delete();
    initialClearedCenters?.delete();
    validRegion?.delete();
    for (const c of validComponents) c.delete();
  }
}
