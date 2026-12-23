import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  countMotionMoves,
  crossSectionFromPolys,
  crossSectionToPolys,
  distPointToPolys,
  distPointToSegment2D,
  estimateLinesCycleTime,
  fitArcs2D,
  fmt,
  getWorkEdges,
  getWorkFaces,
  isCylinderClearOfMesh,
  isHorizontalEdge,
  isHorizontalPlane,
  isVerticalWall,
  loadManifold,
  NativeOpFailure,
  NativeOpInput,
  NativeOpResult,
  Path2DSegment,
  pointInPoly,
  pointInPolys,
  Poly2,
  Pt2,
  Pt3,
  rectPoly,
  resolveOpEdges,
  segmentsForArc,
  sliceWorkMeshAtZ,
  stockOutlinePoly,
  toWorkPoint,
  tubeBorePoly,
  unionCrossSections,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeIpw} from './nativeIpw';

interface CutEdgeInfo {
  edge: WorkEdgeInfo
  kind: WorkEdgeInfo['kind']
  mid: Pt2
  tan: Pt2
  airNormal: Pt2
  center?: Pt2
  inward?: boolean
}

interface WorkTri {
  a: Pt3
  b: Pt3
  c: Pt3
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

interface TargetEdge2D {
  pts: Pt2[]
  segAirNormals: Pt2[]
  startShared: boolean
  endShared: boolean
  minX: number
  maxX: number
  minY: number
  maxY: number
}

function round3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return Math.abs(r) < 5e-4 ? 0 : r;
}

function extractWorkTriangles(model: StepModel, setup: CamGenerateSetupPayload): WorkTri[] {
  const tris: WorkTri[] = [];
  for (const part of model.parts) {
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
      tris.push({
        a, b, c,
        minX: Math.min(a[0], b[0], c[0]),
        maxX: Math.max(a[0], b[0], c[0]),
        minY: Math.min(a[1], b[1], c[1]),
        maxY: Math.max(a[1], b[1], c[1]),
        minZ: Math.min(a[2], b[2], c[2]),
        maxZ: Math.max(a[2], b[2], c[2]),
      });
    }
  }
  return tris;
}

function clipTriangleToZSlab2D(a: Pt3, b: Pt3, c: Pt3, zLo: number, zHi: number): Poly2 {
  const clipHalf = (pts: Pt3[], keep: (z: number) => boolean, planeZ: number): Pt3[] => {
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

/**
 * Builds a fast reusable cylinder-vs-mesh clearance checker for a fixed Z band `[zLo, zHi]`,
 * matching `isCylinderClearOfMesh` semantics without re-transforming or re-slicing the mesh per point.
 */
function buildBandCylinderChecker(
  allTris: WorkTri[],
  model: StepModel,
  setup: CamGenerateSetupPayload,
  zLo: number,
  zHi: number,
): (cx: number, cy: number, r: number) => boolean {
  if (zHi <= zLo + 1e-4) {
    return () => true;
  }
  const clippedPolys: Array<{ pts: Poly2, minX: number, maxX: number, minY: number, maxY: number }> = [];
  let gMinX = Infinity, gMaxX = -Infinity, gMinY = Infinity, gMaxY = -Infinity;
  for (let ti = 0; ti < allTris.length; ti++) {
    const tri = allTris[ti];
    if (tri.maxZ <= zLo + 1e-4 || tri.minZ >= zHi - 1e-4) continue;
    const clipped = clipTriangleToZSlab2D(tri.a, tri.b, tri.c, zLo, zHi);
    if (clipped.length < 2) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let k = 0; k < clipped.length; k++) {
      const px = clipped[k][0], py = clipped[k][1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (minX < gMinX) gMinX = minX;
    if (maxX > gMaxX) gMaxX = maxX;
    if (minY < gMinY) gMinY = minY;
    if (maxY > gMaxY) gMaxY = maxY;
    clippedPolys.push({pts: clipped, minX, maxX, minY, maxY});
  }
  const midZ = 0.5 * (zLo + zHi);
  const midLoops = sliceWorkMeshAtZ(model, setup, midZ);

  // Build a lightweight 16x16 spatial grid over `clippedPolys` so shank/entry checks skip distant triangles
  const GRID = 16;
  const useGrid = clippedPolys.length > 32 && gMaxX > gMinX + 1e-3 && gMaxY > gMinY + 1e-3;
  const invW = useGrid ? GRID / (gMaxX - gMinX) : 0;
  const invH = useGrid ? GRID / (gMaxY - gMinY) : 0;
  const cells: number[][] = useGrid ? Array.from({length: GRID * GRID}, () => []) : [];
  if (useGrid) {
    for (let ti = 0; ti < clippedPolys.length; ti++) {
      const cp = clippedPolys[ti];
      const x0 = Math.max(0, Math.min(GRID - 1, Math.floor((cp.minX - gMinX) * invW)));
      const x1 = Math.max(0, Math.min(GRID - 1, Math.floor((cp.maxX - gMinX) * invW)));
      const y0 = Math.max(0, Math.min(GRID - 1, Math.floor((cp.minY - gMinY) * invH)));
      const y1 = Math.max(0, Math.min(GRID - 1, Math.floor((cp.maxY - gMinY) * invH)));
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          cells[gy * GRID + gx].push(ti);
        }
      }
    }
  }
  const seenStamp = useGrid ? new Int32Array(clippedPolys.length) : null;
  let queryId = 0;

  const hitsPoly = (ti: number, cx: number, cy: number, loX: number, hiX: number, loY: number, hiY: number, r2: number): boolean => {
    const cp = clippedPolys[ti];
    if (cp.maxX < loX || cp.minX > hiX || cp.maxY < loY || cp.minY > hiY) return false;
    const clipped = cp.pts;
    if (clipped.length >= 3 && pointInPoly(cx, cy, clipped)) return true;
    for (let i = 0, j = clipped.length - 1; i < clipped.length; j = i++) {
      const d = distPointToSegment2D(cx, cy, clipped[j][0], clipped[j][1], clipped[i][0], clipped[i][1]);
      if (d * d < r2 - 1e-6) return true;
    }
    return false;
  };

  return (cx: number, cy: number, r: number): boolean => {
    if (r <= 0) return true;
    const r2 = r * r;
    const loX = cx - r, hiX = cx + r;
    const loY = cy - r, hiY = cy + r;
    if (useGrid && seenStamp) {
      if (hiX >= gMinX && loX <= gMaxX && hiY >= gMinY && loY <= gMaxY) {
        const q = ++queryId;
        const x0 = Math.max(0, Math.min(GRID - 1, Math.floor((loX - gMinX) * invW)));
        const x1 = Math.max(0, Math.min(GRID - 1, Math.floor((hiX - gMinX) * invW)));
        const y0 = Math.max(0, Math.min(GRID - 1, Math.floor((loY - gMinY) * invH)));
        const y1 = Math.max(0, Math.min(GRID - 1, Math.floor((hiY - gMinY) * invH)));
        for (let gy = y0; gy <= y1; gy++) {
          for (let gx = x0; gx <= x1; gx++) {
            const bucket = cells[gy * GRID + gx];
            for (let bi = 0; bi < bucket.length; bi++) {
              const ti = bucket[bi];
              if (seenStamp[ti] == q) continue;
              seenStamp[ti] = q;
              if (hitsPoly(ti, cx, cy, loX, hiX, loY, hiY, r2)) return false;
            }
          }
        }
      }
    } else {
      for (let ti = 0; ti < clippedPolys.length; ti++) {
        if (hitsPoly(ti, cx, cy, loX, hiX, loY, hiY, r2)) return false;
      }
    }
    if (midLoops.length > 0 && pointInPolys(cx, cy, midLoops)) {
      return false;
    }
    return true;
  };
}

/** Computes XY midpoint and unit tangent along a horizontal `WorkEdgeInfo`. */
function edgeMidAndTangent2D(edge: WorkEdgeInfo): { mid: Pt2, tan: Pt2 } {
  const pts = edge.points;
  if (pts.length >= 2) {
    const cum: number[] = [0];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      cum.push(total);
    }
    if (total > 1e-9) {
      const half = 0.5 * total;
      for (let i = 1; i < pts.length; i++) {
        if (cum[i] >= half || i == pts.length - 1) {
          const segLen = cum[i] - cum[i - 1];
          const p0 = pts[i - 1];
          const p1 = pts[i];
          const u = segLen > 1e-12 ? (half - cum[i - 1]) / segLen : 0.5;
          const mid: Pt2 = [p0[0] + u * (p1[0] - p0[0]), p0[1] + u * (p1[1] - p0[1])];
          const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
          const l = Math.hypot(dx, dy);
          if (l > 1e-9) {
            return {mid, tan: [dx / l, dy / l]};
          }
        }
      }
    }
  }
  const mx = 0.5 * (edge.start[0] + edge.end[0]);
  const my = 0.5 * (edge.start[1] + edge.end[1]);
  const dx = edge.end[0] - edge.start[0];
  const dy = edge.end[1] - edge.start[1];
  const l = Math.hypot(dx, dy);
  return {
    mid: [mx, my],
    tan: l > 1e-9 ? [dx / l, dy / l] : [1, 0],
  };
}

function buildTargetEdges2D(cutEdges: CutEdgeInfo[]): TargetEdge2D[] {
  const items = cutEdges.map(ce => {
    const pts: Pt2[] = ce.edge.points.length >= 2
      ? ce.edge.points.map(p => [p[0], p[1]] as Pt2)
      : [[ce.edge.start[0], ce.edge.start[1]], [ce.edge.end[0], ce.edge.end[1]]];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    // Determine whether left normal (-dy, dx) or right normal (dy, -dx) matches ce.airNormal at ce.mid
    const leftDot = -ce.tan[1] * ce.airNormal[0] + ce.tan[0] * ce.airNormal[1];
    const useLeft = leftDot >= 0;
    const segAirNormals: Pt2[] = [];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0];
      const dy = pts[i][1] - pts[i - 1][1];
      const len = Math.hypot(dx, dy);
      if (len > 1e-9) {
        segAirNormals.push(useLeft ? [-dy / len, dx / len] : [dy / len, -dx / len]);
      } else {
        segAirNormals.push(ce.airNormal);
      }
    }
    const closed = ce.edge.closed ||
      Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.05;
    return {pts, segAirNormals, startShared: closed, endShared: closed, minX, maxX, minY, maxY};
  });

  // Mark endpoints shared with another selected target edge so convex corners between two
  // selected walls keep full roll-around arcs, while free open ends stop cleanly at the wall end.
  for (let i = 0; i < items.length; i++) {
    const aStart = items[i].pts[0];
    const aEnd = items[i].pts[items[i].pts.length - 1];
    for (let j = i + 1; j < items.length; j++) {
      const bStart = items[j].pts[0];
      const bEnd = items[j].pts[items[j].pts.length - 1];
      if (Math.hypot(aStart[0] - bStart[0], aStart[1] - bStart[1]) < 0.05) {
        items[i].startShared = true;
        items[j].startShared = true;
      }
      if (Math.hypot(aStart[0] - bEnd[0], aStart[1] - bEnd[1]) < 0.05) {
        items[i].startShared = true;
        items[j].endShared = true;
      }
      if (Math.hypot(aEnd[0] - bStart[0], aEnd[1] - bStart[1]) < 0.05) {
        items[i].endShared = true;
        items[j].startShared = true;
      }
      if (Math.hypot(aEnd[0] - bEnd[0], aEnd[1] - bEnd[1]) < 0.05) {
        items[i].endShared = true;
        items[j].endShared = true;
      }
    }
  }
  return items;
}

function closestTargetEdgeInfo(
  px: number,
  py: number,
  targets: TargetEdge2D[],
  limit = Infinity,
): { dist: number, airDot: number, atFreeEnd: boolean } {
  let best = limit;
  let bestAirDot = -Infinity;
  let bestFreeEnd = false;
  for (let ti = 0; ti < targets.length; ti++) {
    const t = targets[ti];
    if (px < t.minX - best || px > t.maxX + best || py < t.minY - best || py > t.maxY + best) {
      continue;
    }
    const pts = t.pts;
    const lastSeg = pts.length - 1;
    for (let i = 1; i <= lastSeg; i++) {
      const ax = pts[i - 1][0], ay = pts[i - 1][1];
      const bx = pts[i][0], by = pts[i][1];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const u = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
      const qx = ax + u * dx, qy = ay + u * dy;
      const vx = px - qx, vy = py - qy;
      const d = Math.hypot(vx, vy);
      const isFreeEnd = (i == 1 && u < 1e-4 && !t.startShared) || (i == lastSeg && u > 1 - 1e-4 && !t.endShared);
      if (d < best - 1e-6) {
        best = d;
        const an = t.segAirNormals[i - 1];
        bestAirDot = vx * an[0] + vy * an[1];
        bestFreeEnd = isFreeEnd;
      } else if (Math.abs(d - best) <= 1e-6) {
        const an = t.segAirNormals[i - 1];
        const dot = vx * an[0] + vy * an[1];
        if (dot > bestAirDot || (bestFreeEnd && !isFreeEnd)) {
          bestAirDot = dot;
          bestFreeEnd = isFreeEnd;
        }
      }
    }
  }
  return {dist: best, airDot: bestAirDot, atFreeEnd: bestFreeEnd};
}

function isTargetMatch(
  info: { dist: number, airDot: number, atFreeEnd: boolean },
  offsetDist: number,
  threshold: number,
): boolean {
  if (info.dist > threshold) return false;
  // At an open end where a selected wall meets an unselected wall, stop cleanly near the tangent
  // endpoint rather than wrapping around behind the unselected face.
  const minDot = info.atFreeEnd ? 0.96 * offsetDist : Math.min(0.15 * offsetDist, 0.5);
  return info.airDot > minDot;
}

function isPointOnTargetOffset(
  px: number,
  py: number,
  targets: TargetEdge2D[],
  offsetDist: number,
  threshold: number,
): boolean {
  return isTargetMatch(closestTargetEdgeInfo(px, py, targets, threshold + 0.01), offsetDist, threshold);
}

function signedArcSweep(a0: number, a1: number, ccw: boolean): number {
  let d = ccw ? (a1 - a0) : (a0 - a1);
  while (d < 0) d += 2 * Math.PI;
  while (d >= 2 * Math.PI) d -= 2 * Math.PI;
  return ccw ? d : -d;
}

function segMidAndTangent(seg: Path2DSegment): { mid: Pt2, tan: Pt2, len: number } {
  if (seg.kind == 'line') {
    const dx = seg.x1 - seg.x0, dy = seg.y1 - seg.y0;
    const len = Math.hypot(dx, dy);
    return {
      mid: [0.5 * (seg.x0 + seg.x1), 0.5 * (seg.y0 + seg.y1)],
      tan: len > 1e-9 ? [dx / len, dy / len] : [0, 0],
      len,
    };
  }
  const a0 = Math.atan2(seg.y0 - seg.cy, seg.x0 - seg.cx);
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  const sweep = signedArcSweep(a0, a1, seg.ccw);
  const am = a0 + 0.5 * sweep;
  return {
    mid: [seg.cx + seg.r * Math.cos(am), seg.cy + seg.r * Math.sin(am)],
    tan: seg.ccw ? [-Math.sin(am), Math.cos(am)] : [Math.sin(am), -Math.cos(am)],
    len: Math.abs(sweep) * seg.r,
  };
}

function reverseChain(chain: Path2DSegment[]): Path2DSegment[] {
  const out: Path2DSegment[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const seg = chain[i];
    if (seg.kind == 'line') {
      out.push({kind: 'line', x0: seg.x1, y0: seg.y1, x1: seg.x0, y1: seg.y0});
    } else {
      out.push({
        kind: 'arc',
        x0: seg.x1, y0: seg.y1,
        x1: seg.x0, y1: seg.y0,
        cx: seg.cx, cy: seg.cy,
        r: seg.r,
        ccw: !seg.ccw,
      });
    }
  }
  return out;
}

/**
 * Builds a fast exact point-to-polygon-boundary distance evaluator over fixed `polys` using a
 * lightweight 16x16 spatial grid, matching `distPointToPolys` while avoiding linear scans on
 * high-vertex curved cavities.
 */
function buildFastPolyDist(polys: Poly2[]): (px: number, py: number) => number {
  const segs: Array<[number, number, number, number]> = [];
  let gMinX = Infinity, gMaxX = -Infinity, gMinY = Infinity, gMaxY = -Infinity;
  for (const poly of polys) {
    const n = poly.length;
    if (n < 2) continue;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = poly[j][0], ay = poly[j][1];
      const bx = poly[i][0], by = poly[i][1];
      segs.push([ax, ay, bx, by]);
      if (ax < gMinX) gMinX = ax;
      if (ax > gMaxX) gMaxX = ax;
      if (ay < gMinY) gMinY = ay;
      if (ay > gMaxY) gMaxY = ay;
    }
  }
  if (segs.length <= 48 || gMaxX <= gMinX + 1e-3 || gMaxY <= gMinY + 1e-3) {
    return (px: number, py: number) => distPointToPolys(px, py, polys);
  }
  const GRID = 16;
  const cellW = (gMaxX - gMinX) / GRID;
  const cellH = (gMaxY - gMinY) / GRID;
  const invW = 1 / cellW;
  const invH = 1 / cellH;
  const cells: number[][] = Array.from({length: GRID * GRID}, () => []);
  for (let si = 0; si < segs.length; si++) {
    const [ax, ay, bx, by] = segs[si];
    const x0 = Math.max(0, Math.min(GRID - 1, Math.floor((Math.min(ax, bx) - gMinX) * invW)));
    const x1 = Math.max(0, Math.min(GRID - 1, Math.floor((Math.max(ax, bx) - gMinX) * invW)));
    const y0 = Math.max(0, Math.min(GRID - 1, Math.floor((Math.min(ay, by) - gMinY) * invH)));
    const y1 = Math.max(0, Math.min(GRID - 1, Math.floor((Math.max(ay, by) - gMinY) * invH)));
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        cells[gy * GRID + gx].push(si);
      }
    }
  }
  const seen = new Int32Array(segs.length);
  let qId = 0;

  return (px: number, py: number): number => {
    const q = ++qId;
    const cx = Math.max(0, Math.min(GRID - 1, Math.floor((px - gMinX) * invW)));
    const cy = Math.max(0, Math.min(GRID - 1, Math.floor((py - gMinY) * invH)));
    let best = Infinity;
    for (let ring = 0; ring < GRID; ring++) {
      if (ring > 0) {
        // Lower bound on distance from (px, py) to any cell at Chebyshev distance >= ring
        const dxMin = Math.max(0, (ring - 1) * cellW);
        const dyMin = Math.max(0, (ring - 1) * cellH);
        if (Math.min(dxMin, dyMin) >= best) break;
      }
      const x0 = Math.max(0, cx - ring), x1 = Math.min(GRID - 1, cx + ring);
      const y0 = Math.max(0, cy - ring), y1 = Math.min(GRID - 1, cy + ring);
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          if (ring > 0 && gx > cx - ring && gx < cx + ring && gy > cy - ring && gy < cy + ring) continue;
          const bucket = cells[gy * GRID + gx];
          for (let bi = 0; bi < bucket.length; bi++) {
            const si = bucket[bi];
            if (seen[si] == q) continue;
            seen[si] = q;
            const s = segs[si];
            const d = distPointToSegment2D(px, py, s[0], s[1], s[2], s[3]);
            if (d < best) best = d;
          }
        }
      }
    }
    return best;
  };
}

/**
 * Fits 2D arcs via `fitArcs2D` while rejecting any fitted arc that bulges closer than `minOffset`
 * to the cavity boundary or deviates beyond chord tolerance from the source polyline (e.g. a
 * circumscribed circle mistakenly fitted across the 4 corners of a square cavity).
 */
function fitSafeArcs2D(
  pts: Pt2[],
  closed: boolean,
  tol: number,
  distToCav: (x: number, y: number) => number,
  minOffset: number,
): Path2DSegment[] {
  const fitted = fitArcs2D(pts, closed, tol);
  if (fitted.length == 0) return fitted;
  const verts = closed ? [...pts, pts[0]] : pts;
  const maxPolyDev = Math.max(0.15, tol * 20);

  const distToSubPoly = (px: number, py: number, i0: number, i1: number): number => {
    let best = Infinity;
    for (let k = i0; k < i1; k++) {
      const d = distPointToSegment2D(px, py, verts[k][0], verts[k][1], verts[k + 1][0], verts[k + 1][1]);
      if (d < best) best = d;
    }
    return best;
  };

  const out: Path2DSegment[] = [];
  let vi = 0;
  for (const seg of fitted) {
    let startIdx = vi;
    while (startIdx < verts.length - 1 && Math.hypot(verts[startIdx][0] - seg.x0, verts[startIdx][1] - seg.y0) > 1e-4) {
      startIdx++;
    }
    let endIdx = Math.min(verts.length - 1, startIdx + 1);
    while (endIdx < verts.length - 1 && Math.hypot(verts[endIdx][0] - seg.x1, verts[endIdx][1] - seg.y1) > 1e-4) {
      endIdx++;
    }
    vi = endIdx;

    if (seg.kind != 'arc') {
      out.push(seg);
      continue;
    }
    const a0 = Math.atan2(seg.y0 - seg.cy, seg.x0 - seg.cx);
    const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
    const sweep = signedArcSweep(a0, a1, seg.ccw);
    let bulges = false;
    for (const frac of [0.25, 0.5, 0.75]) {
      const ang = a0 + sweep * frac;
      const sx = seg.cx + seg.r * Math.cos(ang);
      const sy = seg.cy + seg.r * Math.sin(ang);
      if (distToCav(sx, sy) < minOffset - 0.008 || distToSubPoly(sx, sy, startIdx, endIdx) > maxPolyDev) {
        bulges = true;
        break;
      }
    }
    if (!bulges) {
      out.push(seg);
    } else {
      for (let k = startIdx; k < endIdx; k++) {
        if (Math.hypot(verts[k + 1][0] - verts[k][0], verts[k + 1][1] - verts[k][1]) > 1e-5) {
          out.push({kind: 'line', x0: verts[k][0], y0: verts[k][1], x1: verts[k + 1][0], y1: verts[k + 1][1]});
        }
      }
    }
  }
  return out;
}

/** Orients a closed polygon for climb (open air on left, solid on right) or conventional milling. */
function orientPoly(
  poly: Poly2,
  distToCav: (x: number, y: number) => number,
  cutDir: string,
): Poly2 {
  const wantClimb = cutDir == 'climb';
  let votesClimb = 0;
  const eps = 0.2;
  const n = poly.length;
  const step = Math.max(1, Math.floor(n / 24));
  for (let i = 0; i < n; i += step) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len, ty = dy / len;
    const mx = 0.5 * (a[0] + b[0]), my = 0.5 * (a[1] + b[1]);
    const dLeft = distToCav(mx - ty * eps, my + tx * eps);
    const dRight = distToCav(mx + ty * eps, my - tx * eps);
    if (Math.abs(dLeft - dRight) > 1e-4) {
      votesClimb += dLeft > dRight ? len : -len;
    }
  }
  if (votesClimb != 0 && (votesClimb > 0) != wantClimb) {
    return [...poly].reverse();
  }
  return poly;
}

function chainLength(segs: Path2DSegment[]): number {
  let tot = 0;
  for (const s of segs) tot += segMidAndTangent(s).len;
  return tot;
}

interface SlotChainRun {
  segs: Path2DSegment[]
  isAir: boolean
}

interface SlotPassPlan {
  offsetDist: number
  loops: SlotChainRun[][]
  /** Remaining uncut cut-zone BEFORE this pass runs (`null` when rest machining is off). */
  cutZoneBefore: Poly2[] | null
}

interface CornerStepPlan {
  chain: Path2DSegment[]
  /** Previous opened boundary already cleared before this step (interior is guaranteed cleared air). */
  prevOpenedPolys: Poly2[]
}

interface CornerGroupPlan {
  centroid: Pt2
  steps: CornerStepPlan[]
}

interface ZLevelPlan {
  passes: SlotPassPlan[]
  cornerGroups: CornerGroupPlan[]
  /** Cutter-center region still containing uncut stock after the main `opened0` pass (`null` when unknown). */
  postFinalCutZonePolys: Poly2[] | null
  /** True when the entire swept interior of `opened0` is proven cleared air (prior IPW or stock bore + radial passes). */
  opened0InteriorCleared: boolean
  /** Full `finalOffCs` polygons (available when `opened0InteriorCleared` for cleared-air linking after corners finish). */
  finalOffPolys: Poly2[] | null
}

/** Collapses consecutive polyline vertices closer than `minDist` (keeping endpoints intact). */
function dedupePolyline(pts: Pt2[], minDist = 0.04, closed = false): Pt2[] {
  if (pts.length <= 2) return pts;
  const out: Pt2[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = out[out.length - 1];
    const p = pts[i];
    const isLast = i == pts.length - 1;
    if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) >= minDist) {
      out.push(p);
    } else if (!closed && isLast) {
      out[out.length - 1] = p;
    }
  }
  if (closed && out.length > 2) {
    const first = out[0], last = out[out.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) < minDist) {
      out.pop();
    }
  }
  return out;
}

/** Morphological opening `(cs ⊖ B_r) ⊕ B_r ∩ cs`: rounds concave corners of `cs` to radius `r` and strictly stays inside `cs`. */
function morphOpenCrossSection(cs: CrossSection, r: number, segs: number): CrossSection | null {
  if (!(r > 1e-4)) return cs.translate(0, 0);
  let eroded: CrossSection | null = null;
  let opened: CrossSection | null = null;
  let clipped: CrossSection | null = null;
  try {
    eroded = cs.offset(-r, 'Round', 2, segs);
    if (eroded.isEmpty()) return null;
    opened = eroded.offset(r, 'Round', 2, segs);
    if (opened.isEmpty()) return null;
    // Intersect back with `cs` so polygonal arc approximation of `offset(+r)` can never overshoot `cs`
    clipped = opened.intersect(cs);
    if (clipped.isEmpty()) return null;
    const simp = clipped.simplify(1e-4);
    if (simp.isEmpty()) {
      simp.delete();
      return null;
    }
    return simp;
  } finally {
    if (clipped) clipped.delete();
    if (opened) opened.delete();
    if (eroded) eroded.delete();
  }
}

/**
 * Picks the largest concave-corner rounding radius `r0` that smoothly fillets concave corners on
 * `finalOffCs` without pinching off channels or discarding target branches, together with the
 * measured corner depth coefficient `c = maxPocketDepth / r0`. Returns `null` when the offset
 * cavity has no significant concave corners on selected targets (e.g. straight T-slots or pure
 * circular grooves).
 */
function chooseCornerRollRadius(
  finalOffCs: CrossSection,
  targets: TargetEdge2D[],
  cutEdges: CutEdgeInfo[],
  finalOffset: number,
  R: number,
  preferredScale = 1.0,
): { r0: number, cornerCoeff: number } | null {
  const basePolys = crossSectionToPolys(finalOffCs);
  const baseRingCount = basePolys.length;
  const baseComps = finalOffCs.decompose();
  const baseCompCount = baseComps.length;
  for (const c of baseComps) c.delete();
  const baseArea = finalOffCs.area();
  if (!(baseArea > 0.1)) return null;

  const targetTol = finalOffset + 0.65;
  const candidates = [preferredScale * R, preferredScale * 0.75 * R, preferredScale * 0.5 * R];
  for (const r of candidates) {
    if (r < 0.5) continue;
    const segs = Math.max(32, Math.min(128, segmentsForArc(r, 2 * Math.PI, 0.015)));
    const opened = morphOpenCrossSection(finalOffCs, r, segs);
    if (!opened) continue;
    let diff: CrossSection | null = null;
    try {
      const openedPolys = crossSectionToPolys(opened);
      // Reject if opening pinched off a channel or merged/dropped any hole ring
      if (openedPolys.length != baseRingCount) continue;
      const comps = opened.decompose();
      const compCount = comps.length;
      for (const c of comps) c.delete();
      if (compCount != baseCompCount) continue;
      if (opened.area() < baseArea * 0.72) continue;

      // Reject if any long selected wall's offset midpoint disappeared from `opened`
      let lostTargetWall = false;
      for (const ce of cutEdges) {
        if (ce.edge.length <= 2 * r) continue;
        const px = ce.mid[0] + ce.airNormal[0] * (finalOffset + 0.05);
        const py = ce.mid[1] + ce.airNormal[1] * (finalOffset + 0.05);
        if (pointInPolys(px, py, basePolys) && !pointInPolys(px, py, openedPolys)) {
          lostTargetWall = true;
          break;
        }
      }
      if (lostTargetWall) continue;

      diff = finalOffCs.subtract(opened);
      if (diff.isEmpty() || diff.area() < 0.05) {
        // No concave corners exist on this offset shape
        return null;
      }

      const diffComps = diff.decompose();
      let maxTargetPocketDepth = 0;
      let maxAnyPocketDepth = 0;
      let hasTargetCorner = false;
      for (const dc of diffComps) {
        const dPolys = crossSectionToPolys(dc);
        dc.delete();
        let compDepth = 0;
        let compOnTarget = false;
        for (const dp of dPolys) {
          for (const p of dp) {
            const d = distPointToPolys(p[0], p[1], openedPolys);
            if (d > compDepth) compDepth = d;
            if (!compOnTarget && d > 0.05 && isPointOnTargetOffset(p[0], p[1], targets, finalOffset, targetTol)) {
              compOnTarget = true;
            }
          }
        }
        if (compDepth > maxAnyPocketDepth) maxAnyPocketDepth = compDepth;
        if (compOnTarget) {
          hasTargetCorner = true;
          if (compDepth > maxTargetPocketDepth) maxTargetPocketDepth = compDepth;
        }
      }
      if (!hasTargetCorner || maxTargetPocketDepth < 0.08) return null;
      // Reject radii that collapsed a full channel branch rather than rolling a concave corner
      if (maxTargetPocketDepth > r * 0.85 || maxAnyPocketDepth > r * 1.2) continue;
      return {r0: r, cornerCoeff: Math.max(0.05, maxTargetPocketDepth / r)};
    } finally {
      if (diff) diff.delete();
      opened.delete();
    }
  }
  return null;
}

/**
 * Inserts exact boundary-crossing points only where polygon edges cross into/out of `regionPolys`,
 * leaving interior circular-arc chords untouched so `fitArcs2D` preserves clean `G2`/`G3` arcs.
 */
function refinePolygonForRegion(poly: Poly2, regionPolys: Poly2[]): Pt2[] {
  const out: Pt2[] = [];
  const n = poly.length;
  const bisectCrossing = (ax: number, ay: number, bx: number, by: number, inA: boolean): Pt2 => {
    let lo = 0, hi = 1;
    for (let k = 0; k < 8; k++) {
      const mid = 0.5 * (lo + hi);
      if (pointInPolys(ax + mid * (bx - ax), ay + mid * (by - ay), regionPolys) == inA) lo = mid;
      else hi = mid;
    }
    const u = 0.5 * (lo + hi);
    return [ax + u * (bx - ax), ay + u * (by - ay)];
  };

  const pushIfApart = (pt: Pt2, a: Pt2, b: Pt2) => {
    if (Math.hypot(pt[0] - a[0], pt[1] - a[1]) > 0.03 && Math.hypot(pt[0] - b[0], pt[1] - b[1]) > 0.03) {
      out.push(pt);
    }
  };

  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    out.push(a);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.06) continue;
    const inA = pointInPolys(a[0], a[1], regionPolys);
    const inB = pointInPolys(b[0], b[1], regionPolys);
    if (inA != inB) {
      pushIfApart(bisectCrossing(a[0], a[1], b[0], b[1], inA), a, b);
    } else if (len > 2.0) {
      // Long straight segment that might dip across the region boundary and back out
      const mx = 0.5 * (a[0] + b[0]), my = 0.5 * (a[1] + b[1]);
      if (pointInPolys(mx, my, regionPolys) != inA) {
        pushIfApart(bisectCrossing(a[0], a[1], mx, my, inA), a, [mx, my]);
        out.push([mx, my]);
        pushIfApart(bisectCrossing(mx, my, b[0], b[1], !inA), [mx, my], b);
      }
    }
  }
  return out;
}

/**
 * Extracts open corner-peel polylines from `nextPolys` where the boundary steps outside `prevPolys`,
 * padded tangentially along `nextPolys` by `padMm` at both ends for smooth zero-thickness entry/exit.
 */
function extractCornerPeelPolylines(
  prevPolys: Poly2[],
  nextPolys: Poly2[],
  targets: TargetEdge2D[],
  finalOffset: number,
  distToCav: (x: number, y: number) => number,
  cutDir: string,
  padMm = 0.5,
): Pt2[][] {
  const runs: Pt2[][] = [];
  const targetTol = finalOffset + 0.65;
  const distToPrev = buildFastPolyDist(prevPolys);

  for (const rawPoly of nextPolys) {
    if (rawPoly.length < 3) continue;
    const oriented = orientPoly(rawPoly, distToCav, cutDir);
    const poly = refinePolygonForRegion(oriented, prevPolys);
    const n = poly.length;
    const outside: boolean[] = new Array(n).fill(false);
    let anyOut = false;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const mx = 0.5 * (a[0] + b[0]);
      const my = 0.5 * (a[1] + b[1]);
      if (!pointInPolys(mx, my, prevPolys) && distToPrev(mx, my) > 0.004) {
        outside[i] = true;
        anyOut = true;
      }
    }
    if (!anyOut) continue;

    // Extract each contiguous run of `outside` edges, trimming exact `padMm` tangential lead-in/out
    // along the adjacent boundary edges (without pulling in entire multi-mm neighbor segments).
    let startOffset = 0;
    if (outside[0] && outside[n - 1]) {
      for (let idx = 0; idx < n; idx++) {
        if (!outside[idx]) {
          startOffset = idx;
          break;
        }
      }
    }

    const prependPad = (pts: Pt2[], firstEdgeIdx: number): Pt2[] => {
      if (padMm <= 1e-4) return pts;
      const prefix: Pt2[] = [];
      let rem = padMm;
      for (let k = 1; k < n && rem > 1e-4; k++) {
        const j = (firstEdgeIdx - k + n) % n;
        if (outside[j]) break;
        const a = poly[j], b = poly[(j + 1) % n];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-6) continue;
        if (len <= rem) {
          prefix.push(a);
          rem -= len;
        } else {
          const u = rem / len;
          prefix.push([b[0] + u * (a[0] - b[0]), b[1] + u * (a[1] - b[1])]);
          rem = 0;
        }
      }
      if (prefix.length == 0) return pts;
      prefix.reverse();
      return [...prefix, ...pts];
    };

    const appendPad = (pts: Pt2[], lastEdgeIdx: number): Pt2[] => {
      if (padMm <= 1e-4) return pts;
      let rem = padMm;
      for (let k = 1; k < n && rem > 1e-4; k++) {
        const j = (lastEdgeIdx + k) % n;
        if (outside[j]) break;
        const a = poly[j], b = poly[(j + 1) % n];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-6) continue;
        if (len <= rem) {
          pts.push(b);
          rem -= len;
        } else {
          const u = rem / len;
          pts.push([a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]);
          rem = 0;
        }
      }
      return pts;
    };

    let curPts: Pt2[] = [];
    let curFirstIdx = -1;
    let curLastIdx = -1;
    let curOnTarget = false;
    const flush = () => {
      if (curPts.length >= 2 && curOnTarget) {
        const padded = appendPad(prependPad(curPts, curFirstIdx), curLastIdx);
        runs.push(padded);
      }
      curPts = [];
      curFirstIdx = -1;
      curLastIdx = -1;
      curOnTarget = false;
    };
    for (let stepK = 0; stepK < n; stepK++) {
      const idx = (startOffset + stepK) % n;
      if (outside[idx]) {
        const a = poly[idx];
        const b = poly[(idx + 1) % n];
        if (curPts.length == 0) {
          curPts.push(a);
          curFirstIdx = idx;
        }
        curPts.push(b);
        curLastIdx = idx;
        if (!curOnTarget) {
          const mx = 0.5 * (a[0] + b[0]), my = 0.5 * (a[1] + b[1]);
          if (isPointOnTargetOffset(mx, my, targets, finalOffset, targetTol)) {
            curOnTarget = true;
          }
        }
      } else {
        flush();
      }
    }
    flush();
  }
  return runs;
}

/** True when no sample point along a polyline lies inside `cutZonePolys` (pure cleared air). */
function isPolylineOutsideCutZone(pts: Pt2[], cutZonePolys: Poly2[]): boolean {
  for (let i = 0; i < pts.length; i++) {
    if (pointInPolys(pts[i][0], pts[i][1], cutZonePolys)) return false;
    if (i + 1 < pts.length) {
      const mx = 0.5 * (pts[i][0] + pts[i + 1][0]);
      const my = 0.5 * (pts[i][1] + pts[i + 1][1]);
      if (pointInPolys(mx, my, cutZonePolys)) return false;
    }
  }
  return true;
}

/**
 * Generates progressive concave-corner peel arcs from `opened0` (radius `r0`) down until the
 * remaining corner cusp is `<= 0.008 mm` (well inside 0.02 mm tolerance), using the exact
 * closed-form radius decay `c * (r_{j-1} - r_j) * (1 + R / r_j) = wCap` so instantaneous radial
 * engagement stays bounded at `<= wCap` on every step with only a handful of WASM operations.
 */
function planCornerPeels(
  finalOffCs: CrossSection,
  opened0: CrossSection,
  r0: number,
  cornerCoeff: number,
  targets: TargetEdge2D[],
  finalOffset: number,
  R: number,
  wCap: number,
  distToCav: (x: number, y: number) => number,
  cutDir: string,
  checkShankClear: (x: number, y: number) => boolean,
  cutZonePolys: Poly2[] | null,
): CornerGroupPlan[] {
  const diff0 = finalOffCs.subtract(opened0);
  const pocketComps = diff0.decompose();
  diff0.delete();
  const groups: CornerGroupPlan[] = [];
  for (const comp of pocketComps) {
    const polys = crossSectionToPolys(comp);
    comp.delete();
    if (polys.length == 0 || polys[0].length == 0) continue;
    let sx = 0, sy = 0, cnt = 0;
    for (const p of polys[0]) {
      sx += p[0];
      sy += p[1];
      cnt++;
    }
    if (cnt > 0) {
      groups.push({centroid: [sx / cnt, sy / cnt], steps: []});
    }
  }
  if (groups.length == 0) return [];

  // Closed-form constant-engagement radius schedule for a tapering corner crescent
  // (thickness tapers 0 -> c*(rPrev - rNext) -> 0, so effective curvature load is ~1 + 0.45*R/rNext):
  // c * (rPrev - rNext) * (1 + 0.45 * R / rNext) = wCap
  const radii: number[] = [];
  let rCur = r0;
  const rEff = 0.45 * R;
  const rMinStop = Math.max(0.025, Math.min(0.08, 0.010 / Math.max(cornerCoeff, 0.05)));
  for (let step = 0; step < 12 && rCur > rMinStop; step++) {
    const b = rEff - rCur + wCap / cornerCoeff;
    const rNext = 0.5 * (-b + Math.sqrt(Math.max(0, b * b + 4 * rEff * rCur)));
    const clamped = Math.min(rCur * 0.85, Math.max(rMinStop * 0.8, rNext));
    if (clamped <= rMinStop) {
      radii.push(rMinStop);
      break;
    }
    radii.push(clamped);
    rCur = clamped;
  }

  let prevOpenedCs = opened0.translate(0, 0);
  let prevOpenedPolys = crossSectionToPolys(prevOpenedCs);

  try {
    for (const rVal of radii) {
      const segs = Math.max(24, Math.min(96, segmentsForArc(Math.max(rVal, 0.15), 2 * Math.PI, 0.015)));
      const nextCs = morphOpenCrossSection(finalOffCs, rVal, segs);
      if (!nextCs) continue;
      const nextPolys = crossSectionToPolys(nextCs);
      const padMm = Math.min(0.25, Math.max(0.05, rVal * 0.12));
      const runs = extractCornerPeelPolylines(
        prevOpenedPolys, nextPolys, targets, finalOffset, distToCav, cutDir, padMm,
      );

      for (const rawRun of runs) {
        const minDedupe = Math.min(0.035, Math.max(0.022, rVal * 0.18));
        const run = dedupePolyline(rawRun, minDedupe, false);
        if (run.length < 2) continue;
        if (cutZonePolys && isPolylineOutsideCutZone(run, cutZonePolys)) continue;
        // Sample shank clearance every ~2 mm along the corner-peel run (endpoints always checked)
        let shankOk = checkShankClear(run[0][0], run[0][1]) && checkShankClear(run[run.length - 1][0], run[run.length - 1][1]);
        if (shankOk) {
          let acc = 0;
          for (let ri = 1; ri < run.length - 1; ri++) {
            acc += Math.hypot(run[ri][0] - run[ri - 1][0], run[ri][1] - run[ri - 1][1]);
            if (acc >= 2.0) {
              acc = 0;
              if (!checkShankClear(run[ri][0], run[ri][1])) {
                shankOk = false;
                break;
              }
            }
          }
        }
        if (!shankOk) continue;
        const fitted = fitSafeArcs2D(run, false, 0.003, distToCav, finalOffset);
        if (fitted.length == 0) continue;
        const midPt = run[Math.floor(run.length / 2)];
        let bestG = -1;
        let bestD2 = (r0 * 1.5) ** 2;
        for (let gi = 0; gi < groups.length; gi++) {
          const dx = midPt[0] - groups[gi].centroid[0];
          const dy = midPt[1] - groups[gi].centroid[1];
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestG = gi;
          }
        }
        if (bestG < 0) {
          bestG = groups.length;
          groups.push({centroid: [midPt[0], midPt[1]], steps: []});
        }
        groups[bestG].steps.push({chain: fitted, prevOpenedPolys});
      }

      prevOpenedCs.delete();
      prevOpenedCs = nextCs;
      prevOpenedPolys = nextPolys;
    }
  } finally {
    prevOpenedCs.delete();
  }

  return groups.filter(g => g.steps.length > 0);
}

/** Orients a chain for climb (open air on left, solid on right) or conventional milling. */
function orientChain(
  chain: Path2DSegment[],
  distToCav: (x: number, y: number) => number,
  cutDir: string,
): Path2DSegment[] {
  const wantClimb = cutDir == 'climb';
  let votesClimb = 0;
  const eps = 0.2;
  for (const seg of chain) {
    const {mid, tan, len} = segMidAndTangent(seg);
    if (len < 1e-6) continue;
    const dLeft = distToCav(mid[0] - tan[1] * eps, mid[1] + tan[0] * eps);
    const dRight = distToCav(mid[0] + tan[1] * eps, mid[1] - tan[0] * eps);
    if (Math.abs(dLeft - dRight) > 1e-4) {
      votesClimb += dLeft > dRight ? len : -len;
    }
  }
  if (votesClimb != 0 && (votesClimb > 0) != wantClimb) {
    return reverseChain(chain);
  }
  return chain;
}

/**
 * Refines a closed polygon's edges only where a long straight edge transitions between matching
 * and non-matching regions relative to `targets`, preventing collinear unselected walls from
 * absorbing or hiding selected target edges.
 */
function refinePolygonForTargets(
  poly: Poly2,
  targets: TargetEdge2D[],
  offsetDist: number,
  threshold: number,
): Pt2[] {
  const out: Pt2[] = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    out.push(a);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > 1.5) {
      const ca = closestTargetEdgeInfo(a[0], a[1], targets, threshold + len * 0.5 + 1);
      const cb = closestTargetEdgeInfo(b[0], b[1], targets, threshold + len * 0.5 + 1);
      const cm = closestTargetEdgeInfo(0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), targets, threshold + len * 0.5 + 1);
      const inA = isTargetMatch(ca, offsetDist, threshold);
      const inB = isTargetMatch(cb, offsetDist, threshold);
      const inM = isTargetMatch(cm, offsetDist, threshold);
      const anyNear = inA || inB || inM || Math.min(ca.dist, cb.dist, cm.dist) < threshold + len * 0.5;
      if (anyNear && !(inA && inB && inM)) {
        const steps = Math.max(2, Math.ceil(len / 0.5));
        for (let s = 1; s < steps; s++) {
          const u = s / steps;
          out.push([a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]);
        }
      }
    }
  }
  return out;
}

function buildOffsetLoopsFromPolys(
  offsetPolys: Poly2[],
  distToCav: (x: number, y: number) => number,
  targets: TargetEdge2D[],
  offsetDist: number,
  ex: number,
  ey: number,
  cutDir: string,
  maxBridgeLen = 0,
  checkBridgeClear?: (x: number, y: number) => boolean,
  cutZonePolys?: Poly2[] | null,
): SlotChainRun[][] {
  // When rest machining proves zero uncut stock remains at this pass (`[]`), skip the pass completely
  if (cutZonePolys != null && cutZonePolys.length == 0) return [];
  const tol = 0.65;
  const threshold = offsetDist + tol;
  const loops: SlotChainRun[][] = [];

  for (const rawPoly of offsetPolys) {
    if (rawPoly.length < 3) continue;
    let poly = refinePolygonForTargets(rawPoly, targets, offsetDist, threshold);
    if (cutZonePolys && cutZonePolys.length > 0) {
      poly = refinePolygonForRegion(poly, cutZonePolys);
    }
    const n = poly.length;
    const flags: boolean[] = new Array(n);
    let anyMatch = false;
    let allMatch = true;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const mx = 0.5 * (a[0] + b[0]);
      const my = 0.5 * (a[1] + b[1]);
      const hit = isPointOnTargetOffset(mx, my, targets, offsetDist, threshold);
      flags[i] = hit;
      if (hit) anyMatch = true;
      else allMatch = false;
    }
    if (!anyMatch) continue;

    // Bridge tiny shank-clear gaps (e.g. short unselected corner fillets between adjacent walls)
    // directly along the already-offset cavity loop instead of splitting into jagged pull-in links.
    if (!allMatch && maxBridgeLen > 0 && checkBridgeClear) {
      let firstTrue = -1;
      for (let i = 0; i < n; i++) {
        if (flags[i]) {
          firstTrue = i;
          break;
        }
      }
      if (firstTrue >= 0) {
        let stepK = 0;
        while (stepK < n) {
          const idx = (firstTrue + stepK) % n;
          if (flags[idx]) {
            stepK++;
            continue;
          }
          const gapIndices: number[] = [];
          let gapLen = 0;
          while (stepK < n) {
            const gi = (firstTrue + stepK) % n;
            if (flags[gi]) break;
            const a = poly[gi];
            const b = poly[(gi + 1) % n];
            gapLen += Math.hypot(b[0] - a[0], b[1] - a[1]);
            gapIndices.push(gi);
            stepK++;
          }
          if (gapIndices.length > 0 && gapLen <= maxBridgeLen) {
            let bridgeOk = true;
            for (const gi of gapIndices) {
              const a = poly[gi];
              const b = poly[(gi + 1) % n];
              const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
              const samples = Math.max(2, Math.ceil(segLen / 1.0));
              for (let s = 0; s <= samples; s++) {
                const u = s / samples;
                if (!checkBridgeClear(a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]))) {
                  bridgeOk = false;
                  break;
                }
              }
              if (!bridgeOk) break;
            }
            if (bridgeOk) {
              for (const gi of gapIndices) flags[gi] = true;
            }
          }
        }
        allMatch = flags.every(Boolean);
      }
    }

    if (allMatch) {
      // Orient polygon in cutDir first so cut/air runs walk monotonically in the cut direction
      const oriented = orientPoly(poly, distToCav, cutDir);
      const m = oriented.length;

      if (cutZonePolys && cutZonePolys.length > 0) {
        const active: boolean[] = new Array(m);
        const edgeLens: number[] = new Array(m);
        let anyActive = false;
        let allActive = true;
        for (let i = 0; i < m; i++) {
          const a = oriented[i], b = oriented[(i + 1) % m];
          edgeLens[i] = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const mx = 0.5 * (a[0] + b[0]), my = 0.5 * (a[1] + b[1]);
          const touchesUncut = pointInPolys(a[0], a[1], cutZonePolys)
            || pointInPolys(b[0], b[1], cutZonePolys)
            || pointInPolys(mx, my, cutZonePolys);
          active[i] = touchesUncut;
          if (active[i]) anyActive = true;
          else allActive = false;
        }
        if (!anyActive) continue; // Entire loop is already cleared air

        if (!allActive) {
          // Pad active cutting runs by 0.5 mm into cleared air on both ends for clean feed transitions
          const leadPad = 0.5;
          const padded = [...active];
          for (let i = 0; i < m; i++) {
            if (!active[i]) continue;
            if (!active[(i - 1 + m) % m]) {
              let acc = 0;
              for (let k = 1; k < m && acc < leadPad; k++) {
                const j = (i - k + m) % m;
                padded[j] = true;
                acc += edgeLens[j];
              }
            }
            if (!active[(i + 1) % m]) {
              let acc = 0;
              for (let k = 1; k < m && acc < leadPad; k++) {
                const j = (i + k) % m;
                padded[j] = true;
                acc += edgeLens[j];
              }
            }
          }
          allActive = padded.every(Boolean);
          if (!allActive) {
            // Find an air -> cut transition to start the alternating run sequence
            let startIdx = 0;
            for (let i = 0; i < m; i++) {
              if (padded[i] && !padded[(i - 1 + m) % m]) {
                startIdx = i;
                break;
              }
            }
            const runs: SlotChainRun[] = [];
            let stepK = 0;
            while (stepK < m) {
              const curIsCut = padded[(startIdx + stepK) % m];
              const runPts: Pt2[] = [];
              while (stepK < m && padded[(startIdx + stepK) % m] == curIsCut) {
                const idx = (startIdx + stepK) % m;
                const a = oriented[idx];
                const b = oriented[(idx + 1) % m];
                if (runPts.length == 0) runPts.push(a);
                runPts.push(b);
                stepK++;
              }
              const cleanPts = dedupePolyline(runPts, 0.03, false);
              if (cleanPts.length >= 2) {
                const fitted = fitSafeArcs2D(cleanPts, false, 0.006, distToCav, offsetDist);
                if (fitted.length > 0) {
                  runs.push({segs: fitted, isAir: !curIsCut});
                }
              }
            }
            if (runs.length > 0) {
              loops.push(runs);
            }
            continue;
          }
        }
      }

      const cleanClosed = dedupePolyline(oriented, 0.03, true);
      let chain = fitSafeArcs2D(cleanClosed, true, 0.006, distToCav, offsetDist);
      if (chain.length == 0) continue;
      chain = orientChain(chain, distToCav, cutDir);
      // Rotate closed loop to begin at the vertex closest to entry (ex, ey)
      let bestIdx = 0;
      let bestD2 = Infinity;
      for (let i = 0; i < chain.length; i++) {
        const dx = chain[i].x0 - ex;
        const dy = chain[i].y0 - ey;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIdx = i;
        }
      }
      if (bestIdx > 0) {
        chain = [...chain.slice(bestIdx), ...chain.slice(0, bestIdx)];
      }
      loops.push([{segs: chain, isAir: false}]);
    } else {
      // Group contiguous matching edges (wrapping around closed polygon) into connected open chains
      let startOffset = 0;
      if (flags[0] && flags[n - 1]) {
        for (let idx = 0; idx < n; idx++) {
          if (!flags[idx]) {
            startOffset = idx;
            break;
          }
        }
      }
      let runPts: Pt2[] = [];
      const flushRun = () => {
        const cleanPts = dedupePolyline(runPts, 0.03, false);
        if (cleanPts.length >= 2) {
          if (cutZonePolys && cutZonePolys.length > 0 && isPolylineOutsideCutZone(cleanPts, cutZonePolys)) {
            runPts = [];
            return;
          }
          const fitted = fitSafeArcs2D(cleanPts, false, 0.006, distToCav, offsetDist);
          if (fitted.length > 0) {
            loops.push([{segs: orientChain(fitted, distToCav, cutDir), isAir: false}]);
          }
        }
        runPts = [];
      };
      for (let stepK = 0; stepK < n; stepK++) {
        const idx = (startOffset + stepK) % n;
        if (flags[idx]) {
          const a = poly[idx];
          const b = poly[(idx + 1) % n];
          if (runPts.length == 0) runPts.push(a);
          runPts.push(b);
        } else {
          flushRun();
        }
      }
      flushRun();
    }
  }

  return loops;
}

/**
 * Generates collision-checked FluidNC G-code for a Woodruff / undercut slot (`slot`, [R117], [R118], [E55])
 * natively in TypeScript + `manifold-3d` WASM.
 */
export async function generateNativeSlot(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpFailure => ({
    ok: false,
    opId: op.id,
    name: op.name,
    type: op.type,
    error,
  });

  // 0. Tool validation
  const D = Number(tool.diameterMm);
  if (!(D > 0)) {
    return fail(`Woodruff cutter "${tool.name}" needs a positive diameter.`);
  }
  const R = D / 2;
  const fl = tool.fluteLengthMm;
  if (fl == undefined || !(fl > 0)) {
    return fail(
      `Woodruff cutter "${tool.name}" needs a flute height/thickness ` +
      '(name it like "12mm woodruff 4mm" or set toolFluteLengthMm).',
    );
  }
  const sd = tool.shankDiameterMm != undefined && tool.shankDiameterMm > 0
    ? tool.shankDiameterMm
    : Math.min(D / 2, 8.0);
  const leave = Math.max(0, op.stockToLeaveMm ?? 0);
  const feed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0 ? op.feedMmPerMin : 300.0;
  const vertFeed = Math.max(Math.min(feed * 0.5, 250.0), 50.0);
  const stockTop = setup.workStockBounds.max[2];
  const safeZ = stockTop + 5.0;
  const cutDir = String(op.cutDirection || 'climb').toLowerCase();

  // 1. Determine zFloor and zCeiling from target faces, adjacent walls, target edges, or depthMm
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const faceById = new Map<number, WorkFaceInfo>(workFaces.map(f => [f.id, f]));
  const edgeById = new Map<number, WorkEdgeInfo>(workEdges.map(e => [e.id, e]));

  const targetFaces = (op.faceIds ?? [])
    .map(id => faceById.get(id))
    .filter((f): f is WorkFaceInfo => !!f);
  const edgeObjs = resolveOpEdges(workEdges, op.edgeFaces ?? []);

  const floorZs = targetFaces.filter(f => isHorizontalPlane(f, 1)).map(f => f.bounds.min[2]);
  const ceilZs = targetFaces.filter(f => isHorizontalPlane(f, -1)).map(f => f.bounds.max[2]);
  const wallFaces = targetFaces.filter(f => isVerticalWall(f));
  const horizEdges = edgeObjs.filter(e => isHorizontalEdge(e));

  const zCandidates: number[] = [
    ...floorZs,
    ...ceilZs,
    ...wallFaces.flatMap(f => [f.bounds.min[2], f.bounds.max[2]]),
    ...horizEdges.map(e => e.bounds.min[2]),
  ];
  if (zCandidates.length == 0) {
    return fail('Undercut slot needs target floor/ceiling/wall faces or undercut wall edges.');
  }

  const zFloor = floorZs.length > 0 ? Math.min(...floorZs) : Math.min(...zCandidates);
  let zCeiling = ceilZs.length > 0 ? Math.max(...ceilZs) : Math.max(...zCandidates);

  // If only floor faces/edges were given, inspect adjacent vertical wall faces in the solid to find ceiling Z
  if (zCeiling <= zFloor + 0.05) {
    const refEdgeIds = new Set<number>(horizEdges.map(e => e.id));
    for (const f of targetFaces) {
      if (isHorizontalPlane(f, 1)) {
        for (const eid of f.edgeIds) {
          const e = edgeById.get(eid);
          if (e && isHorizontalEdge(e)) refEdgeIds.add(eid);
        }
      }
    }
    for (const f of workFaces) {
      if (!isVerticalWall(f)) continue;
      if (f.edgeIds.some(eid => refEdgeIds.has(eid))) {
        if (Math.abs(f.bounds.min[2] - zFloor) < 0.05 && f.bounds.max[2] > zCeiling) {
          zCeiling = f.bounds.max[2];
        }
      }
    }
  }

  if (zCeiling <= zFloor + 0.05 && op.depthMm != undefined && op.depthMm > 0) {
    zCeiling = zFloor + op.depthMm;
  }

  const slotHeight = zCeiling - zFloor;
  if (slotHeight <= 0.01) {
    return fail('Could not determine undercut slot height (include floor & ceiling/wall faces or depthMm).');
  }
  if (fl > slotHeight + 0.02) {
    return fail(`Woodruff cutter height (${fl.toFixed(2)} mm) exceeds slot height (${slotHeight.toFixed(2)} mm).`);
  }

  // 2. Collect horizontal wall edges to cut and determine solid vs open air side at zMid
  const rawEdges: WorkEdgeInfo[] = [...horizEdges];
  if (rawEdges.length == 0) {
    for (const f of wallFaces) {
      for (const eid of f.edgeIds) {
        const e = edgeById.get(eid);
        if (e && isHorizontalEdge(e) && Math.abs(e.bounds.min[2] - zFloor) < 0.05) {
          rawEdges.push(e);
        }
      }
    }
  }
  if (rawEdges.length == 0) {
    for (const f of targetFaces) {
      if (isHorizontalPlane(f, 1)) {
        for (const eid of f.edgeIds) {
          const e = edgeById.get(eid);
          if (e && isHorizontalEdge(e)) {
            rawEdges.push(e);
          }
        }
      }
    }
  }

  const zMid = 0.5 * (zFloor + zCeiling);
  const midSlicePolys = sliceWorkMeshAtZ(model, setup, zMid);

  const seenEdgeIds = new Set<number>();
  const cutEdges: CutEdgeInfo[] = [];
  for (const e of rawEdges) {
    if (seenEdgeIds.has(e.id)) continue;
    seenEdgeIds.add(e.id);
    const {mid, tan} = edgeMidAndTangent2D(e);
    const nLeft: Pt2 = [-tan[1], tan[0]];
    const nRight: Pt2 = [tan[1], -tan[0]];
    const eps = 0.25;
    const inLeft = pointInPolys(mid[0] + eps * nLeft[0], mid[1] + eps * nLeft[1], midSlicePolys);
    const inRight = pointInPolys(mid[0] + eps * nRight[0], mid[1] + eps * nRight[1], midSlicePolys);
    if (inLeft == inRight) continue;
    const airNormal: Pt2 = inLeft ? nRight : nLeft;
    const info: CutEdgeInfo = {
      edge: e,
      kind: e.kind,
      mid,
      tan,
      airNormal,
    };
    if (e.kind == 'circular' && e.center) {
      const cx = e.center[0], cy = e.center[1];
      const inward = (cx - mid[0]) * airNormal[0] + (cy - mid[1]) * airNormal[1] > 0;
      info.center = [cx, cy];
      info.inward = inward;
    }
    cutEdges.push(info);
  }

  if (cutEdges.length == 0) {
    return fail('No straight or circular undercut wall edges found on the selected faces/edges.');
  }

  // Pre-extract work triangles once for fast 3D entry & shank collision checks
  const allTris = extractWorkTriangles(model, setup);

  // 3. 3D collision-free vertical entry/retract corridor (ex, ey)
  const entryZLo = zFloor - 0.05;
  const entryZHi = stockTop + 5.0;
  const entryR = R + 0.15;
  const checkEntryBand = buildBandCylinderChecker(allTris, model, setup, entryZLo, entryZHi);
  const isEntryClear = (x: number, y: number): boolean => checkEntryBand(x, y, entryR);

  let entry: Pt2 | null = null;
  if (op.entryPoint != undefined) {
    const ex = Number(op.entryPoint[0]);
    const ey = Number(op.entryPoint[1]);
    if (!isEntryClear(ex, ey) || !isCylinderClearOfMesh(model, setup, ex, ey, entryR, entryZLo, entryZHi)) {
      return fail(
        `Entry point (${ex.toFixed(2)}, ${ey.toFixed(2)}) collides with the part; choose a clear plunge location.`,
      );
    }
    entry = [ex, ey];
  } else if (op.entryFaceId != undefined) {
    const ef = faceById.get(op.entryFaceId);
    if (!ef) {
      return fail(`entryFaceId #${op.entryFaceId} does not exist.`);
    }
    const cands: Pt2[] = [];
    if (ef.surfaceType == 'cylindrical' && ef.center) {
      cands.push([ef.center[0], ef.center[1]]);
    }
    cands.push([ef.centroid[0], ef.centroid[1]]);
    for (const [cx, cy] of cands) {
      if (isEntryClear(cx, cy) && isCylinderClearOfMesh(model, setup, cx, cy, entryR, entryZLo, entryZHi)) {
        entry = [cx, cy];
        break;
      }
    }
    if (!entry) {
      return fail(
        `Entry face #${op.entryFaceId} does not provide a collision-free vertical corridor for Ø${D.toFixed(2)} mm cutter.`,
      );
    }
  } else {
    const isSegmentOpenAtMid = (x0: number, y0: number, x1: number, y1: number): boolean => {
      const len = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(4, Math.ceil(len / 1.0));
      for (let k = 1; k <= steps; k++) {
        const u = k / steps;
        if (pointInPolys(x0 + u * (x1 - x0), y0 + u * (y1 - y0), midSlicePolys)) return false;
      }
      return true;
    };
    const cands: Pt2[] = [];
    for (const ce of cutEdges) {
      const [mx, my] = ce.mid;
      const [ax, ay] = ce.airNormal;
      const startX = mx + ax * 0.5;
      const startY = my + ay * 0.5;
      for (const dist of [R + 1.0, R + 2.5, R + 5.0, D + 2.0, D + 6.0, D * 2.0, D * 3.0]) {
        const cx = mx + ax * dist;
        const cy = my + ay * dist;
        if (!isSegmentOpenAtMid(startX, startY, cx, cy)) break;
        cands.push([cx, cy]);
      }
      if (ce.kind == 'circular' && ce.inward && ce.center) {
        cands.push([ce.center[0], ce.center[1]]);
      }
      if (ce.kind == 'straight') {
        const p0 = ce.edge.start;
        const p1 = ce.edge.end;
        const [tx, ty] = ce.tan;
        for (const dist of [R + 1.0, R + 3.0, D + 2.0]) {
          cands.push([p0[0] - tx * dist + ax * (R + 0.5), p0[1] - ty * dist + ay * (R + 0.5)]);
          cands.push([p1[0] + tx * dist + ax * (R + 0.5), p1[1] + ty * dist + ay * (R + 0.5)]);
        }
      }
    }
    let refX = 0, refY = 0;
    for (const ce of cutEdges) {
      refX += ce.mid[0];
      refY += ce.mid[1];
    }
    refX /= cutEdges.length;
    refY /= cutEdges.length;
    cands.sort((a, b) =>
      ((a[0] - refX) ** 2 + (a[1] - refY) ** 2) - ((b[0] - refX) ** 2 + (b[1] - refY) ** 2),
    );
    for (const [cx, cy] of cands) {
      if (isEntryClear(cx, cy) && isCylinderClearOfMesh(model, setup, cx, cy, entryR, entryZLo, entryZHi)) {
        entry = [cx, cy];
        break;
      }
    }
    if (!entry) {
      return fail(
        `No collision-free vertical entry corridor found for Ø${D.toFixed(2)} mm Woodruff cutter; ` +
        'specify entryPoint or entryFaceId.',
      );
    }
  }

  const [ex, ey] = entry;

  // 4. Axial Z levels (cutter bottom Z: top-down from zCeiling - fl down to zFloor)
  const zLow = zFloor;
  const zHigh = Math.max(zFloor, zCeiling - fl);
  let zLevels: number[];
  if (zHigh - zLow <= 0.01) {
    zLevels = [zLow];
  } else {
    const reqStep = op.stepdownMm != undefined && op.stepdownMm > 0 ? op.stepdownMm : fl * 0.75;
    const maxStep = Math.max(Math.min(reqStep, fl * 0.95), 0.05);
    const nSteps = Math.max(1, Math.ceil((zHigh - zLow) / maxStep));
    zLevels = [];
    for (let i = 0; i <= nSteps; i++) {
      zLevels.push(zHigh - ((zHigh - zLow) * i) / nSteps);
    }
  }

  // 5. Build exact 2D air cavity at zMid containing (ex, ey) and offset inward by -(R + leave)
  const wasm: ManifoldToplevel = await loadManifold();
  const modelBounds = setup.workModelBounds;
  const pad = Math.max(4.0 * D, 40.0);
  const bxMin = Math.min(modelBounds.min[0], ex) - pad;
  const bxMax = Math.max(modelBounds.max[0], ex) + pad;
  const byMin = Math.min(modelBounds.min[1], ey) - pad;
  const byMax = Math.max(modelBounds.max[1], ey) + pad;

  let cavCs: CrossSection | null = null;
  let cavBoundaryPolys: Poly2[] = [];
  let distToCav!: (x: number, y: number) => number;
  const zLevelPlans: ZLevelPlan[] = [];
  const finalOffset = R + leave;
  const zShankBot = zHigh + fl + 0.05;
  const zShankTop = stockTop + 2.0;
  const shankR = sd / 2 + 0.05;
  const checkShankBand = buildBandCylinderChecker(allTris, model, setup, zShankBot, zShankTop);
  const useRest = op.restMachining !== false && input.ipw != null && !input.ipw.isEmpty();

  // Compute radial stepover per Z level: when multiple Z levels exist and lower levels take a
  // shallower axial stepdown `zStep < fl`, scale down the full-flute top level's radial stepover
  // by `zStep / fl` so spindle cutting power stays balanced across all Z levels (never exceeding
  // `op.stepoverPercent`).
  const soPct = op.stepoverPercent != undefined && op.stepoverPercent > 0 ? op.stepoverPercent : 25.0;
  const baseRadialStep = Math.max(0.2, D * (soPct / 100.0));
  const radialStepForZ = (zi: number): number => {
    if (zi == 0 && zLevels.length > 1) {
      const zStep = zLevels[0] - zLevels[1];
      if (zStep > 0.05 && zStep < fl * 0.95) {
        return Math.max(0.2, baseRadialStep * Math.min(1, (zStep / fl) * 1.22));
      }
    }
    return baseRadialStep;
  };

  let slabCs: CrossSection | null = null;
  let stockOuterAirCs: CrossSection | null = null;
  let stockCutZonePolys: Poly2[] | null = null;
  let finalOffCs: CrossSection | null = null;
  const rollCache = new Map<string, { r0: number, cornerCoeff: number, opened0: CrossSection | null }>();
  const ipwCache = new Map<string, {
    clearedPolys: Poly2[] | null,
    realUncutCs: CrossSection | null,
    cutZonePolys: Poly2[] | null,
  }>();

  try {
    slabCs = new wasm.CrossSection([rectPoly(bxMin, byMin, bxMax, byMax) as SimplePolygon], 'Positive');
    const rawPartCs = crossSectionFromPolys(wasm, midSlicePolys, 'EvenOdd');
    // Simplify collinear diagonal-edge midpoints produced by horizontal triangle slicing so
    // curved walls stay smooth for Clipper2 offsetting and G2/G3 arc fitting.
    const partCs = rawPartCs.simplify(0.001);
    rawPartCs.delete();
    const airCs = slabCs.subtract(partCs);
    partCs.delete();

    const comps = airCs.decompose();
    airCs.delete();

    for (const comp of comps) {
      if (!cavCs) {
        const polys = crossSectionToPolys(comp);
        if (pointInPolys(ex, ey, polys)) {
          cavCs = comp;
          cavBoundaryPolys = polys;
          continue;
        }
      }
      comp.delete();
    }

    if (!cavCs) {
      return fail(
        `Entry point (${ex.toFixed(2)}, ${ey.toFixed(2)}) is not inside the open cavity at slot mid-height.`,
      );
    }
    distToCav = buildFastPolyDist(cavBoundaryPolys);

    // Build exterior-of-stock + tube-bore air CrossSection for accurate IPW / engagement modeling
    {
      const stockOutPoly = stockOutlinePoly(setup, 0.02);
      const stockOutCs = new wasm.CrossSection([stockOutPoly as SimplePolygon], 'Positive');
      const outsideCs = slabCs.subtract(stockOutCs);
      stockOutCs.delete();
      const borePoly = tubeBorePoly(setup, 0.02);
      if (borePoly) {
        const boreCs = new wasm.CrossSection([borePoly as SimplePolygon], 'Positive');
        stockOuterAirCs = unionCrossSections(wasm, [outsideCs, boreCs]);
        outsideCs.delete();
        boreCs.delete();
      } else {
        stockOuterAirCs = outsideCs;
      }
      if (!useRest && stockOuterAirCs) {
        const initStock = cavCs.subtract(stockOuterAirCs);
        if (!initStock.isEmpty()) {
          const zCs = initStock.offset(R + 0.1, 'Round', 2, 48);
          if (!zCs.isEmpty()) stockCutZonePolys = crossSectionToPolys(zCs);
          zCs.delete();
        }
        initStock.delete();
      }
    }

    const targets2D = buildTargetEdges2D(cutEdges);
    const maxBridgeLen = Math.max(D, 16.0);
    const checkBridgeClear = (x: number, y: number) => checkShankBand(x, y, shankR);

    const finalCircSegs = Math.max(32, Math.min(180, segmentsForArc(finalOffset, 2 * Math.PI, 0.01)));
    const rawFinalOff = cavCs.offset(-finalOffset, 'Round', 2, finalCircSegs);
    if (!rawFinalOff.isEmpty()) {
      finalOffCs = rawFinalOff.simplify(1e-4);
    }
    rawFinalOff.delete();
    if (!finalOffCs || finalOffCs.isEmpty()) {
      return fail(`Cutter Ø${D.toFixed(2)} mm does not fit inside the selected undercut cavity.`);
    }

    const finalOffPolys = crossSectionToPolys(finalOffCs);
    const finalLoopsAll = buildOffsetLoopsFromPolys(
      finalOffPolys, distToCav, targets2D, finalOffset, ex, ey, cutDir, maxBridgeLen, checkBridgeClear,
    );
    const finalChains = finalLoopsAll.flatMap(loop => loop.filter(r => !r.isAir).map(r => r.segs));
    if (finalChains.length == 0) {
      return fail(`Cutter Ø${D.toFixed(2)} mm does not fit inside the selected undercut cavity.`);
    }

    // 6. 3D shank-clearance verification along every cutting segment of finalChains
    const checkedShank = new Set<string>();

    for (const chain of finalChains) {
      for (const seg of chain) {
        const samplePts: Pt2[] = [[seg.x0, seg.y0], [seg.x1, seg.y1]];
        if (seg.kind == 'line') {
          const segLen = Math.hypot(seg.x1 - seg.x0, seg.y1 - seg.y0);
          const nSub = Math.max(2, Math.ceil(segLen / 2.0));
          for (let k = 1; k < nSub; k++) {
            const u = k / nSub;
            samplePts.push([seg.x0 + u * (seg.x1 - seg.x0), seg.y0 + u * (seg.y1 - seg.y0)]);
          }
        } else {
          const a0 = Math.atan2(seg.y0 - seg.cy, seg.x0 - seg.cx);
          const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
          const sweep = signedArcSweep(a0, a1, seg.ccw);
          const arcLen = Math.abs(sweep) * seg.r;
          const nSub = Math.max(4, Math.ceil(arcLen / 2.0));
          for (let k = 1; k < nSub; k++) {
            const ang = a0 + (sweep * k) / nSub;
            samplePts.push([seg.cx + seg.r * Math.cos(ang), seg.cy + seg.r * Math.sin(ang)]);
          }
        }
        for (const [px, py] of samplePts) {
          const key = `${Math.round(px * 1e4)},${Math.round(py * 1e4)}`;
          if (checkedShank.has(key)) continue;
          checkedShank.add(key);
          if (!checkShankBand(px, py, shankR)) {
            return fail(
              `Shank (Ø${sd.toFixed(2)} mm) collides with the overhang along the undercut path ` +
              `at (${px.toFixed(2)}, ${py.toFixed(2)}); use a larger cutter diameter or narrower shank.`,
            );
          }
        }
      }
    }

    // 7. Measure radial undercut overhang depth above zCeiling + 0.3 & choose concave-corner roll radius
    const zAboveOv = zCeiling + 0.3;
    const overhangPolys = zAboveOv <= modelBounds.max[2] + 1e-6
      ? sliceWorkMeshAtZ(model, setup, zAboveOv)
      : [];

    const measureRadialDepth = (ce: CutEdgeInfo): number => {
      if (overhangPolys.length == 0) return 0;
      const pts = ce.edge.points;
      const probes: Array<{ p: Pt2, n: Pt2 }> = [{p: ce.mid, n: ce.airNormal}];
      if (pts.length >= 2) {
        const leftDot = -ce.tan[1] * ce.airNormal[0] + ce.tan[0] * ce.airNormal[1];
        const useLeft = leftDot >= 0;
        for (const frac of [0.2, 0.8]) {
          const idx = Math.min(pts.length - 2, Math.max(0, Math.floor(frac * (pts.length - 1))));
          const a = pts[idx], b = pts[idx + 1];
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const l = Math.hypot(dx, dy);
          if (l > 1e-6) {
            const n: Pt2 = useLeft ? [-dy / l, dx / l] : [dy / l, -dx / l];
            probes.push({p: [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])], n});
          }
        }
      }
      let best = 0;
      for (const {p, n} of probes) {
        let lastIn = 0;
        let firstOut = 0;
        for (let stepI = 1; stepI <= 160; stepI++) {
          const d = stepI * 0.25;
          if (pointInPolys(p[0] + n[0] * d, p[1] + n[1] * d, overhangPolys)) {
            lastIn = d;
          } else if (lastIn > 0) {
            firstOut = d;
            break;
          }
        }
        if (lastIn > 0 && firstOut > lastIn) {
          // Refine the exact exit edge within the 0.25 mm bracket (5 steps -> < 0.008 mm precision)
          let lo = lastIn, hi = firstOut;
          for (let b = 0; b < 5; b++) {
            const mid = 0.5 * (lo + hi);
            if (pointInPolys(p[0] + n[0] * mid, p[1] + n[1] * mid, overhangPolys)) lo = mid;
            else hi = mid;
          }
          lastIn = lo;
        }
        if (lastIn > best) best = lastIn;
      }
      return Math.max(0, best - leave);
    };

    let geomDepth = 0;
    for (const ce of cutEdges) {
      const d = measureRadialDepth(ce);
      if (d > geomDepth) geomDepth = d;
    }

    // Cache corner-roll geometry by preferred scale (full-flute top Z uses wider roll radius than shallower stepdowns)
    const getCornerRoll = (preferredScale: number) => {
      const key = preferredScale.toFixed(2);
      const hit = rollCache.get(key);
      if (hit) return hit;
      const roll = chooseCornerRollRadius(finalOffCs!, targets2D, cutEdges, finalOffset, R, preferredScale);
      let opened: CrossSection | null = null;
      if (roll && roll.r0 > 0) {
        const r0Segs = Math.max(32, Math.min(144, segmentsForArc(roll.r0, 2 * Math.PI, 0.015)));
        opened = morphOpenCrossSection(finalOffCs!, roll.r0, r0Segs);
      }
      const val = {r0: roll ? roll.r0 : 0, cornerCoeff: roll ? roll.cornerCoeff : 0, opened0: opened};
      rollCache.set(key, val);
      return val;
    };

    // Helper: query conservative IPW cleared region covering the full Woodruff cutter slab [z, z + fl]
    const getIpwForZ = (z: number): {
      key: string,
      clearedPolys: Poly2[] | null,
      realUncutCs: CrossSection | null,
      cutZonePolys: Poly2[] | null,
    } => {
      if (!useRest || !input.ipw) {
        return {key: '', clearedPolys: null, realUncutCs: null, cutZonePolys: null};
      }
      const ipw: NativeIpw = input.ipw;
      const sampleZs = [z + 0.03, z + 0.5 * fl, z + fl - 0.03];
      const keys = sampleZs.map(zs => ipw.clearedKeyAtZ(zs));
      if (keys.some(k => !k)) {
        return {key: '', clearedPolys: null, realUncutCs: null, cutZonePolys: null};
      }
      const combKey = keys.join(';');
      const cached = ipwCache.get(combKey);
      if (cached) return {key: combKey, ...cached};

      // Intersect cleared regions across unique Z keys so only fully-cleared slabs count as air
      const seenKeys = new Set<string>();
      let inter: CrossSection | null = null;
      for (let i = 0; i < sampleZs.length; i++) {
        if (seenKeys.has(keys[i])) continue;
        seenKeys.add(keys[i]);
        const cs = ipw.clearedAtZ(sampleZs[i]);
        if (!cs) {
          if (inter) inter.delete();
          inter = null;
          break;
        }
        if (!inter) {
          inter = cs;
        } else {
          const next: CrossSection = inter.intersect(cs);
          inter.delete();
          cs.delete();
          inter = next;
          if (next.isEmpty()) break;
        }
      }

      if (!inter || inter.isEmpty()) {
        if (inter) inter.delete();
        const empty = {clearedPolys: null, realUncutCs: null, cutZonePolys: null};
        ipwCache.set(combKey, empty);
        return {key: combKey, ...empty};
      }

      const clearedCs = stockOuterAirCs ? unionCrossSections(wasm, [inter, stockOuterAirCs]) : inter.translate(0, 0);
      inter.delete();
      const clearedPolys = crossSectionToPolys(clearedCs);
      // Pad cleared IPW by +0.05 mm before subtracting from cavCs so sub-tolerance skins along
      // already-finished prior walls (e.g. Op 1's bayonet posts) are not treated as uncut stock.
      const ipwPad = clearedCs.offset(0.05, 'Round', 2, 24);
      clearedCs.delete();
      const realUncutCs = cavCs!.subtract(ipwPad);
      ipwPad.delete();
      let cutZonePolys: Poly2[] = [];
      if (!realUncutCs.isEmpty()) {
        const cutZone = realUncutCs.offset(R + 0.05, 'Round', 2, 48);
        if (!cutZone.isEmpty()) cutZonePolys = crossSectionToPolys(cutZone);
        cutZone.delete();
      }
      const entry = {clearedPolys, realUncutCs, cutZonePolys};
      ipwCache.set(combKey, entry);
      return {key: combKey, ...entry};
    };

    const planCache = new Map<string, ZLevelPlan>();
    for (let zi = 0; zi < zLevels.length; zi++) {
      const z = zLevels[zi];
      const radialStepZ = radialStepForZ(zi);
      const isFullFluteTop = zi == 0 && zLevels.length > 1 && (zLevels[0] - zLevels[1]) < fl * 0.95;
      const isShallowStep = zi > 0 && zLevels.length > 1 && (zLevels[zi - 1] - zLevels[zi]) < fl * 0.85;
      const rollScale = isFullFluteTop ? 1.25 : (isShallowStep ? 0.62 : 1.0);
      const ipwInfo = getIpwForZ(z);
      const planKey = `${Math.round(radialStepZ * 1000)}|${rollScale.toFixed(2)}|${ipwInfo.key}`;
      const cachedPlan = planCache.get(planKey);
      if (cachedPlan) {
        zLevelPlans.push(cachedPlan);
        continue;
      }
      const {r0: cornerRollR0, cornerCoeff, opened0: zOpened0Cs} = op.cornerPeel === true
        ? getCornerRoll(rollScale)
        : {r0: 0, cornerCoeff: 0, opened0: null};

      // Determine exact radial cut depth for this Z level
      let uDepthZ = geomDepth;
      if (ipwInfo.cutZonePolys && ipwInfo.clearedPolys && ipwInfo.clearedPolys.length > 0) {
        let maxProtrusion = 0;
        for (const chain of finalChains) {
          for (const seg of chain) {
            const {mid} = segMidAndTangent(seg);
            for (const pt of [[seg.x0, seg.y0] as Pt2, mid, [seg.x1, seg.y1] as Pt2]) {
              if (pointInPolys(pt[0], pt[1], ipwInfo.cutZonePolys)) {
                const d = distPointToPolys(pt[0], pt[1], ipwInfo.clearedPolys);
                const prot = pointInPolys(pt[0], pt[1], ipwInfo.clearedPolys) ? Math.max(0, R - d) : R + d;
                if (prot > maxProtrusion) maxProtrusion = prot;
              }
            }
          }
        }
        if (maxProtrusion > 0.05) {
          uDepthZ = maxProtrusion;
        }
      }

      const nRad = uDepthZ > radialStepZ + 0.05 ? Math.max(1, Math.ceil(uDepthZ / radialStepZ)) : 1;
      const drZ = nRad > 1 ? uDepthZ / nRad : Math.min(uDepthZ || radialStepZ, radialStepZ);

      const passes: SlotPassPlan[] = [];
      let workUncutCs: CrossSection | null = useRest && ipwInfo.realUncutCs ? ipwInfo.realUncutCs.translate(0, 0) : null;
      let linkUncutCs: CrossSection | null = !useRest && stockOuterAirCs ? cavCs.subtract(stockOuterAirCs) : null;
      let curCutZonePolys: Poly2[] | null = ipwInfo.cutZonePolys;
      try {
        for (let k = 1; k <= nRad; k++) {
          const isFinal = k == nRad;
          const offDist = isFinal ? finalOffset : finalOffset + (uDepthZ * (nRad - k)) / nRad;
          let passCs: CrossSection | null = null;
          let ownPassCs = false;
          try {
            if (isFinal) {
              passCs = zOpened0Cs ?? finalOffCs;
            } else {
              const segs = Math.max(32, Math.min(180, segmentsForArc(offDist, 2 * Math.PI, 0.01)));
              const rawOff = cavCs.offset(-offDist, 'Round', 2, segs);
              if (!rawOff.isEmpty()) {
                const simp = rawOff.simplify(1e-4);
                rawOff.delete();
                if (!simp.isEmpty()) {
                  if (cornerRollR0 > 0) {
                    const rSegs = Math.max(32, Math.min(144, segmentsForArc(cornerRollR0, 2 * Math.PI, 0.015)));
                    const opK = morphOpenCrossSection(simp, cornerRollR0, rSegs);
                    if (opK && opK.area() >= simp.area() * 0.7) {
                      simp.delete();
                      passCs = opK;
                    } else {
                      if (opK) opK.delete();
                      passCs = simp;
                    }
                  } else {
                    passCs = simp;
                  }
                  ownPassCs = true;
                } else {
                  simp.delete();
                }
              } else {
                rawOff.delete();
              }
            }
            if (!passCs || passCs.isEmpty()) continue;
            const passPolys = crossSectionToPolys(passCs);
            const loops = buildOffsetLoopsFromPolys(
              passPolys, distToCav, targets2D, offDist, ex, ey, cutDir,
              maxBridgeLen, checkBridgeClear, curCutZonePolys,
            );
            if (loops.length > 0) {
              const linkZoneForPass = useRest
                ? curCutZonePolys
                : (k == 1 ? stockCutZonePolys : null);
              passes.push({offsetDist: offDist, loops, cutZoneBefore: linkZoneForPass});
              if (workUncutCs && !isFinal) {
                const swept = passCs.offset(R + 0.04, 'Round', 2, 48);
                const nextUncut = workUncutCs.subtract(swept);
                swept.delete();
                workUncutCs.delete();
                workUncutCs = nextUncut;
                if (workUncutCs.isEmpty()) {
                  curCutZonePolys = [];
                } else {
                  const nextZone = workUncutCs.offset(R + 0.04, 'Round', 2, 48);
                  curCutZonePolys = nextZone.isEmpty() ? [] : crossSectionToPolys(nextZone);
                  nextZone.delete();
                }
              } else if (linkUncutCs) {
                // Subtract the actual swept annulus of this pass's boundary to track cleared air without prior IPW
                const outer = passCs.offset(R + 0.02, 'Round', 2, 36);
                const inner = passCs.offset(-R + 0.02, 'Round', 2, 36);
                const annulus = inner.isEmpty() ? outer : outer.subtract(inner);
                if (annulus != outer) outer.delete();
                inner.delete();
                const nextLink = linkUncutCs.subtract(annulus);
                annulus.delete();
                linkUncutCs.delete();
                linkUncutCs = nextLink;
              }
            }
          } finally {
            if (ownPassCs && passCs) passCs.delete();
          }
        }

        let cornerGroups: CornerGroupPlan[] = [];
        let postFinalCutZonePolys: Poly2[] | null = ipwInfo.cutZonePolys;
        let opened0InteriorCleared = false;
        if (cornerRollR0 > 0 && zOpened0Cs) {
          const wCap = Math.max(0.35, (isFullFluteTop ? 1.05 : (isShallowStep ? 1.68 : 1.35)) * drZ);
          cornerGroups = planCornerPeels(
            finalOffCs, zOpened0Cs, cornerRollR0, cornerCoeff, targets2D, finalOffset, R, wCap,
            distToCav, cutDir, checkBridgeClear, ipwInfo.cutZonePolys,
          );
          if (useRest && ipwInfo.realUncutCs) {
            const openedSweep = zOpened0Cs.offset(R + 0.04, 'Round', 2, 48);
            const postUncut = ipwInfo.realUncutCs.subtract(openedSweep);
            openedSweep.delete();
            opened0InteriorCleared = true;
            if (postUncut.isEmpty()) {
              postFinalCutZonePolys = [];
            } else {
              const postZone = postUncut.offset(R + 0.04, 'Round', 2, 48);
              postFinalCutZonePolys = postZone.isEmpty() ? [] : crossSectionToPolys(postZone);
              postZone.delete();
            }
            postUncut.delete();
          } else if (linkUncutCs) {
            const openedSweep = zOpened0Cs.offset(R - 0.02, 'Round', 2, 36);
            const remInside = linkUncutCs.intersect(openedSweep);
            openedSweep.delete();
            opened0InteriorCleared = remInside.isEmpty() || remInside.area() < 0.05;
            remInside.delete();
            if (linkUncutCs.isEmpty()) {
              postFinalCutZonePolys = [];
            } else {
              const remZone = linkUncutCs.offset(R + 0.04, 'Round', 2, 48);
              postFinalCutZonePolys = remZone.isEmpty() ? [] : crossSectionToPolys(remZone);
              remZone.delete();
            }
          }
        }

        const plan: ZLevelPlan = {
          passes,
          cornerGroups,
          postFinalCutZonePolys,
          opened0InteriorCleared,
          finalOffPolys: opened0InteriorCleared ? finalOffPolys : null,
        };
        planCache.set(planKey, plan);
        zLevelPlans.push(plan);
      } finally {
        if (workUncutCs) workUncutCs.delete();
        if (linkUncutCs) linkUncutCs.delete();
      }
    }
  } finally {
    for (const rEntry of rollCache.values()) {
      if (rEntry.opened0) rEntry.opened0.delete();
    }
    rollCache.clear();
    for (const entry of ipwCache.values()) {
      if (entry.realUncutCs) entry.realUncutCs.delete();
    }
    ipwCache.clear();
    if (finalOffCs) finalOffCs.delete();
    if (stockOuterAirCs) stockOuterAirCs.delete();
    if (slabCs) slabCs.delete();
    if (cavCs) cavCs.delete();
  }

  // 8. Emit collision-free FluidNC G-code lines (mm, mm/min) with fail-safe open-cavity linking
  // Only use the full-height entry corridor (ex, ey) for initial plunge, final retract, and as
  // fallback whenever a direct / short pull-in link cannot be proven clear of part walls & overhangs.
  const LINK_CLEARANCE = 0.12; // extra margin beyond R+leave so transit never grazes analytic curved walls

  const isSafeLinkPt = (x: number, y: number, minWallDist: number): boolean =>
    pointInPolys(x, y, cavBoundaryPolys)
    && distToCav(x, y) >= minWallDist
    && checkShankBand(x, y, shankR);

  /**
   * Checks a transit segment `(x0, y0) -> (x1, y1)`. `endpointMode` relaxes the wall check
   * only at the exact start/end endpoints (which lie on an offset chain) while enforcing full
   * clearance (`minWallDist + LINK_CLEARANCE`) on interior transit samples.
   */
  const isSafeLinkSeg = (
    x0: number, y0: number, x1: number, y1: number,
    minWallDist: number,
    endpointMode: 'both' | 'start' | 'end' | 'none' = 'none',
  ): boolean => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) return true;
    const steps = Math.max(2, Math.ceil(len / 0.5));
    const d0 = distToCav(x0, y0);
    const d1 = distToCav(x1, y1);
    const fullClear = minWallDist + LINK_CLEARANCE;
    for (let i = 1; i < steps; i++) {
      const u = i / steps;
      const px = x0 + u * (x1 - x0);
      const py = y0 + u * (y1 - y0);
      const distFromStart = u * len;
      const distFromEnd = (1 - u) * len;
      let req = fullClear;
      if ((endpointMode == 'start' || endpointMode == 'both') && distFromStart < 1.0) {
        // Pulling off a chain endpoint: must stay at least as far from walls as the endpoint itself
        req = Math.min(fullClear, Math.max(finalOffset - 0.01, d0 + 0.01));
      } else if ((endpointMode == 'end' || endpointMode == 'both') && distFromEnd < 1.0) {
        req = Math.min(fullClear, Math.max(finalOffset - 0.01, d1 + 0.01));
      }
      if (!isSafeLinkPt(px, py, req)) return false;
    }
    const endReq = (endpointMode == 'end' || endpointMode == 'both') ? minWallDist - 0.02 : fullClear;
    return isSafeLinkPt(x1, y1, endReq);
  };

  const isSegInClearedAir = (
    x0: number, y0: number, x1: number, y1: number,
    cutZonePolys: Poly2[] | null,
    relaxEndpoints = false,
  ): boolean => {
    if (cutZonePolys == null) return false;
    if (cutZonePolys.length == 0) return true;
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(2, Math.ceil(len / 0.5));
    const startI = relaxEndpoints ? 1 : 0;
    const endI = relaxEndpoints ? steps - 1 : steps;
    for (let i = startI; i <= endI; i++) {
      const u = i / steps;
      if (pointInPolys(x0 + u * (x1 - x0), y0 + u * (y1 - y0), cutZonePolys)) return false;
    }
    return true;
  };

  const pointTowardEntry = (x: number, y: number, pullMm: number): Pt2 => {
    const dx = ex - x;
    const dy = ey - y;
    const d = Math.hypot(dx, dy);
    if (d <= pullMm || d < 1e-9) return [ex, ey];
    return [x + (dx * pullMm) / d, y + (dy * pullMm) / d];
  };

  /**
   * Computes a collision-checked XY link from `(x0, y0)` to `(x1, y1)` keeping disc clearance
   * `>= minWallDist + LINK_CLEARANCE` and shank clearance at every interior sample; tries direct
   * link, then minimal single-waypoint transitions (`x0 -> a -> x1` or `x0 -> b -> x1`), then
   * two-waypoint pull-in (`x0 -> a -> b -> x1`), and falls back to routing via `(ex, ey)`.
   */
  const safeLinkWaypoints = (x0: number, y0: number, x1: number, y1: number, minWallDist: number): Pt2[] => {
    if (Math.hypot(x1 - x0, y1 - y0) < 1e-4) return [];
    if (isSafeLinkSeg(x0, y0, x1, y1, minWallDist, 'both')) {
      return [[x1, y1]];
    }
    const pulls = [0.5, 1, 2, 4, 6, 10, 15];
    for (const pull of pulls) {
      const a = pointTowardEntry(x0, y0, pull);
      const b = pointTowardEntry(x1, y1, pull);
      const okA = isSafeLinkSeg(x0, y0, a[0], a[1], minWallDist, 'start')
        && isSafeLinkSeg(a[0], a[1], x1, y1, minWallDist, 'end');
      const okB = isSafeLinkSeg(x0, y0, b[0], b[1], minWallDist, 'start')
        && isSafeLinkSeg(b[0], b[1], x1, y1, minWallDist, 'end');
      if (okA && okB) {
        const lenA = Math.hypot(a[0] - x0, a[1] - y0) + Math.hypot(x1 - a[0], y1 - a[1]);
        const lenB = Math.hypot(b[0] - x0, b[1] - y0) + Math.hypot(x1 - b[0], y1 - b[1]);
        return lenA <= lenB ? [a, [x1, y1]] : [b, [x1, y1]];
      }
      if (okA) return [a, [x1, y1]];
      if (okB) return [b, [x1, y1]];
      if (
        isSafeLinkSeg(x0, y0, a[0], a[1], minWallDist, 'start')
        && isSafeLinkSeg(a[0], a[1], b[0], b[1], minWallDist, 'none')
        && isSafeLinkSeg(b[0], b[1], x1, y1, minWallDist, 'end')
      ) {
        return [a, b, [x1, y1]];
      }
    }
    return [[ex, ey], [x1, y1]];
  };

  /**
   * Finds the nearest point along `(x, y) -> (ex, ey)` that has full-height vertical clearance
   * (`isEntryClear` + exact 3D mesh check) so axial Z step-downs always happen in open air.
   */
  const nearestVerticalClearPoint = (x: number, y: number): Pt2 => {
    const distToEntry = Math.hypot(ex - x, ey - y);
    const maxSteps = Math.max(1, Math.ceil(distToEntry / 1.0));
    for (let s = 0; s < maxSteps; s++) {
      const u = s / maxSteps;
      const px = x + u * (ex - x);
      const py = y + u * (ey - y);
      if (
        isEntryClear(px, py)
        && isCylinderClearOfMesh(model, setup, px, py, entryR, entryZLo, entryZHi)
        && isSafeLinkSeg(x, y, px, py, finalOffset, 'start')
      ) {
        return [px, py];
      }
    }
    return [ex, ey];
  };

  const safeName = String(op.name || 'Undercut slot').replace(/[()]/g, '').trim();
  const linkFeed = Math.max(feed * 3, 2000);
  const fCut = fmt(feed);
  const fLink = fmt(linkFeed);
  const fVert = fmt(vertFeed);
  const rxEx = round3(ex);
  const ryEy = round3(ey);

  const lines: string[] = [
    `(OP ${safeName})`,
    `G0 Z${fmt(safeZ)}`,
    `G0 X${fmt(rxEx)} Y${fmt(ryEy)}`,
  ];

  let curX = rxEx;
  let curY = ryEy;

  const moveXY = (tx: number, ty: number, asLink = false) => {
    const rx = round3(tx);
    const ry = round3(ty);
    if (Math.hypot(rx - curX, ry - curY) > 1e-4) {
      lines.push(`G1 X${fmt(rx)} Y${fmt(ry)} F${asLink ? fLink : fCut}${asLink ? ' (LINK)' : ''}`);
      curX = rx;
      curY = ry;
    }
  };

  const emitSegs = (segs: Path2DSegment[], asLink = false) => {
    const fStr = asLink ? fLink : fCut;
    const tag = asLink ? ' (LINK)' : '';
    for (const seg of segs) {
      const rx1 = round3(seg.x1);
      const ry1 = round3(seg.y1);
      if (Math.hypot(rx1 - curX, ry1 - curY) < 1e-4) continue;
      if (seg.kind == 'line') {
        lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)} F${fStr}${tag}`);
      } else {
        const ci = round3(seg.cx - curX);
        const cj = round3(seg.cy - curY);
        const rStart = Math.hypot(ci, cj);
        const rEnd = Math.hypot(rx1 - (curX + ci), ry1 - (curY + cj));
        if (rStart > 0.05 && Math.abs(rEnd - rStart) <= Math.max(0.004, 0.0008 * rStart)) {
          const cmd = seg.ccw ? 'G3' : 'G2';
          lines.push(`${cmd} X${fmt(rx1)} Y${fmt(ry1)} I${fmt(ci)} J${fmt(cj)} F${fStr}${tag}`);
        } else {
          lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)} F${fStr}${tag}`);
        }
      }
      curX = rx1;
      curY = ry1;
    }
  };

  const isSegInsideRegion = (
    x0: number, y0: number, x1: number, y1: number,
    regionPolys: Poly2[] | null,
    relaxEndpoints = true,
  ): boolean => {
    if (!regionPolys || regionPolys.length == 0) return false;
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(2, Math.ceil(len / 0.5));
    const startI = relaxEndpoints ? 1 : 0;
    const endI = relaxEndpoints ? steps - 1 : steps;
    for (let i = startI; i <= endI; i++) {
      const u = i / steps;
      if (!pointInPolys(x0 + u * (x1 - x0), y0 + u * (y1 - y0), regionPolys)) return false;
    }
    return true;
  };

  const linkTo = (
    tx: number, ty: number, minWallDist: number,
    cutZonePolys: Poly2[] | null,
    relaxEndpoints = false,
    extraClearedPolys: Poly2[] | null = null,
    extraClearedPt?: (x: number, y: number) => boolean,
  ) => {
    const wps = safeLinkWaypoints(curX, curY, tx, ty, minWallDist);
    for (let wi = 0; wi < wps.length; wi++) {
      const [wx, wy] = wps[wi];
      let inAir = isSegInClearedAir(curX, curY, wx, wy, cutZonePolys, relaxEndpoints)
        || isSegInsideRegion(curX, curY, wx, wy, extraClearedPolys, true);
      if (!inAir && extraClearedPt) {
        const len = Math.hypot(wx - curX, wy - curY);
        const steps = Math.max(2, Math.ceil(len / 0.5));
        inAir = true;
        for (let s = 1; s < steps; s++) {
          const u = s / steps;
          if (!extraClearedPt(curX + u * (wx - curX), curY + u * (wy - curY))) {
            inAir = false;
            break;
          }
        }
      }
      if (!inAir && cutZonePolys && cutZonePolys.length > 0 && !pointInPolys(curX, curY, cutZonePolys)) {
        // Approach from open air (e.g. tube bore center) into uncut stock: fast-link across the
        // cleared air span up to 0.5 mm before stock contact, then engage at cutting feed.
        const segLen = Math.hypot(wx - curX, wy - curY);
        if (segLen > 3.5) {
          const steps = Math.max(8, Math.ceil(segLen / 0.5));
          let firstHit = -1;
          for (let s = 1; s <= steps; s++) {
            const u = s / steps;
            if (pointInPolys(curX + u * (wx - curX), curY + u * (wy - curY), cutZonePolys)) {
              firstHit = s;
              break;
            }
          }
          if (firstHit > 1) {
            const safeDist = ((firstHit - 1) / steps) * segLen - 0.5;
            if (safeDist >= 2.5) {
              const uSafe = safeDist / segLen;
              moveXY(curX + uSafe * (wx - curX), curY + uSafe * (wy - curY), true);
            }
          }
        }
      }
      moveXY(wx, wy, inAir);
    }
  };

  const waypointsLength = (x0: number, y0: number, wps: Pt2[]): number => {
    let tot = 0, px = x0, py = y0;
    for (const [wx, wy] of wps) {
      tot += Math.hypot(wx - px, wy - py);
      px = wx;
      py = wy;
    }
    return tot;
  };

  const waypointsAllInAir = (
    x0: number, y0: number, wps: Pt2[], cutZonePolys: Poly2[] | null, relaxEndpoints = false,
  ): boolean => {
    if (cutZonePolys == null) return false;
    let px = x0, py = y0;
    for (const [wx, wy] of wps) {
      if (!isSegInClearedAir(px, py, wx, wy, cutZonePolys, relaxEndpoints)) return false;
      px = wx;
      py = wy;
    }
    return true;
  };

  for (let zi = 0; zi < zLevels.length; zi++) {
    const z = zLevels[zi];
    const zPlan = zLevelPlans[zi];
    if (zi > 0) {
      // Step down axially only in a verified full-height open-air corridor (never plunge under an overhang)
      const [zx, zy] = nearestVerticalClearPoint(curX, curY);
      const prevPlan = zLevelPlans[zi - 1];
      linkTo(zx, zy, finalOffset, prevPlan.postFinalCutZonePolys, true, prevPlan.finalOffPolys);
    }
    lines.push(`G1 Z${fmt(z)} F${fVert}`);

    let prevOff = Infinity;
    for (const pass of zPlan.passes) {
      const passCutZone = pass.cutZoneBefore;
      const remaining = [...pass.loops];
      while (remaining.length > 0) {
        // Pick the loop whose closest cutting-run start is nearest to (curX, curY)
        let bestIdx = 0;
        let bestRunIdx = 0;
        let bestD2 = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const runs = remaining[i];
          for (let ri = 0; ri < runs.length; ri++) {
            if (runs[ri].isAir) continue;
            const dx = runs[ri].segs[0].x0 - curX;
            const dy = runs[ri].segs[0].y0 - curY;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
              bestD2 = d2;
              bestIdx = i;
              bestRunIdx = ri;
            }
          }
        }
        let runs = remaining.splice(bestIdx, 1)[0];
        const linkMinOff = Math.max(finalOffset, Math.min(prevOff, pass.offsetDist));

        if (runs.length == 1 && !runs[0].isAir) {
          let chain = runs[0].segs;
          // If this chain is a closed 360° loop, rotate it to start at the vertex closest to (curX, curY)
          const lastSeg = chain[chain.length - 1];
          if (chain.length > 1 && Math.hypot(chain[0].x0 - lastSeg.x1, chain[0].y0 - lastSeg.y1) < 1e-2) {
            let rotIdx = 0;
            let rotD2 = Infinity;
            for (let i = 0; i < chain.length; i++) {
              const dx = chain[i].x0 - curX;
              const dy = chain[i].y0 - curY;
              const d2 = dx * dx + dy * dy;
              if (d2 < rotD2) {
                rotD2 = d2;
                rotIdx = i;
              }
            }
            if (rotIdx > 0) {
              chain = [...chain.slice(rotIdx), ...chain.slice(0, rotIdx)];
            }
          }
          linkTo(chain[0].x0, chain[0].y0, linkMinOff, passCutZone, true);
          emitSegs(chain, false);
        } else {
          // Rotate alternating cut/air runs to start at the nearest cutting run
          if (bestRunIdx > 0) {
            runs = [...runs.slice(bestRunIdx), ...runs.slice(0, bestRunIdx)];
          }
          // Drop trailing pure-air run at the end of the loop (no need to return to loop start)
          while (runs.length > 0 && runs[runs.length - 1].isAir) {
            runs.pop();
          }
          for (let ri = 0; ri < runs.length; ri++) {
            const run = runs[ri];
            if (!run.isAir) {
              if (Math.hypot(run.segs[0].x0 - curX, run.segs[0].y0 - curY) > 1e-2) {
                linkTo(run.segs[0].x0, run.segs[0].y0, linkMinOff, passCutZone, true);
              }
              emitSegs(run.segs, false);
            } else if (ri + 1 < runs.length) {
              const nxt = runs[ri + 1].segs[0];
              const wps = safeLinkWaypoints(curX, curY, nxt.x0, nxt.y0, linkMinOff);
              if (waypointsAllInAir(curX, curY, wps, passCutZone, true) && waypointsLength(curX, curY, wps) < chainLength(run.segs)) {
                for (const [wx, wy] of wps) moveXY(wx, wy, true);
              } else {
                emitSegs(run.segs, true);
              }
            }
          }
        }
        prevOff = pass.offsetDist;
      }
    }

    // Progressive concave-corner peeling: finish each corner pocket locally before moving to the next
    if (zPlan.cornerGroups.length > 0) {
      const postCutZone = zPlan.postFinalCutZonePolys;
      const remCorners = [...zPlan.cornerGroups];
      const doneCentroids: Pt2[] = [];
      const finalPolysForAir = zPlan.finalOffPolys;
      while (remCorners.length > 0) {
        let bestC = 0;
        let bestD2 = Infinity;
        for (let i = 0; i < remCorners.length; i++) {
          const p0 = remCorners[i].steps[0].chain[0];
          const d2 = (p0.x0 - curX) ** 2 + (p0.y0 - curY) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestC = i;
          }
        }
        const grp = remCorners.splice(bestC, 1)[0];
        for (let si = 0; si < grp.steps.length; si++) {
          const step = grp.steps[si];
          const isShortIntraCorner = si > 0 && Math.hypot(step.chain[0].x0 - curX, step.chain[0].y0 - curY) <= R * 1.5;
          const extraAir = (zPlan.opened0InteriorCleared || isShortIntraCorner) ? step.prevOpenedPolys : null;
          // When leaving a previously finished corner pocket, points inside `finalOffPolys` that are
          // inside `prevOpenedPolys` OR closer to an already-finished corner than any unpeeled corner
          // are mathematically cleared air.
          const extraPt = (si == 0 && zPlan.opened0InteriorCleared && finalPolysForAir && doneCentroids.length > 0)
            ? (px: number, py: number): boolean => {
              if (pointInPolys(px, py, step.prevOpenedPolys)) return true;
              if (!pointInPolys(px, py, finalPolysForAir)) return false;
              let minDoneD2 = Infinity;
              for (const dc of doneCentroids) {
                const d2 = (px - dc[0]) ** 2 + (py - dc[1]) ** 2;
                if (d2 < minDoneD2) minDoneD2 = d2;
              }
              let minRemD2 = (px - grp.centroid[0]) ** 2 + (py - grp.centroid[1]) ** 2;
              for (const rc of remCorners) {
                const d2 = (px - rc.centroid[0]) ** 2 + (py - rc.centroid[1]) ** 2;
                if (d2 < minRemD2) minRemD2 = d2;
              }
              return minDoneD2 < minRemD2;
            }
            : undefined;
          linkTo(step.chain[0].x0, step.chain[0].y0, finalOffset, postCutZone, true, extraAir, extraPt);
          emitSegs(step.chain, false);
        }
        doneCentroids.push(grp.centroid);
      }
    }
  }

  // Return to the verified vertical corridor (ex, ey) once at the end before retracting to safeZ
  const lastPlan = zLevelPlans.length > 0 ? zLevelPlans[zLevelPlans.length - 1] : null;
  linkTo(rxEx, ryEy, finalOffset, lastPlan?.postFinalCutZonePolys ?? null, true, lastPlan?.finalOffPolys ?? null);
  lines.push(`G0 Z${fmt(safeZ)}`);

  return {
    ok: true,
    opId: op.id,
    name: op.name,
    type: op.type,
    toolNumber: tool.number,
    spindleRpm: Math.max(100, Math.round(op.spindleRpm || 12000)),
    gcodeLines: lines,
    moves: countMotionMoves(lines),
    cycleTime: estimateLinesCycleTime(lines),
  };
}
