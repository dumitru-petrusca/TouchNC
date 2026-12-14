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
  toWorkPoint,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';

interface CutEdgeInfo {
  edge: WorkEdgeInfo
  kind: WorkEdgeInfo['kind']
  mid: Pt2
  tan: Pt2
  airNormal: Pt2
  center?: Pt2
  radius?: number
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
  const bandTris = allTris.filter(t => t.maxZ > zLo + 1e-4 && t.minZ < zHi - 1e-4);
  const midZ = 0.5 * (zLo + zHi);
  const midLoops = sliceWorkMeshAtZ(model, setup, midZ);

  return (cx: number, cy: number, r: number): boolean => {
    if (r <= 0) return true;
    const r2 = r * r;
    const loX = cx - r, hiX = cx + r;
    const loY = cy - r, hiY = cy + r;
    for (let ti = 0; ti < bandTris.length; ti++) {
      const tri = bandTris[ti];
      if (tri.maxX < loX || tri.minX > hiX || tri.maxY < loY || tri.minY > hiY) continue;
      const clipped = clipTriangleToZSlab2D(tri.a, tri.b, tri.c, zLo, zHi);
      if (clipped.length < 2) continue;
      if (clipped.length >= 3 && pointInPoly(cx, cy, clipped)) return false;
      for (let i = 0, j = clipped.length - 1; i < clipped.length; j = i++) {
        const d = distPointToSegment2D(cx, cy, clipped[j][0], clipped[j][1], clipped[i][0], clipped[i][1]);
        if (d * d < r2 - 1e-6) return false;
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

/** Orients a chain for climb (open air on left, solid on right) or conventional milling. */
function orientChain(
  chain: Path2DSegment[],
  cavBoundaryPolys: Poly2[],
  cutDir: string,
): Path2DSegment[] {
  const wantClimb = cutDir == 'climb';
  let votesClimb = 0;
  const eps = 0.2;
  for (const seg of chain) {
    const {mid, tan, len} = segMidAndTangent(seg);
    if (len < 1e-6) continue;
    const dLeft = distPointToPolys(mid[0] - tan[1] * eps, mid[1] + tan[0] * eps, cavBoundaryPolys);
    const dRight = distPointToPolys(mid[0] + tan[1] * eps, mid[1] - tan[0] * eps, cavBoundaryPolys);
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

function buildOffsetChainsForDist(
  cavCs: CrossSection,
  cavBoundaryPolys: Poly2[],
  targets: TargetEdge2D[],
  offsetDist: number,
  ex: number,
  ey: number,
  cutDir: string,
  maxBridgeLen = 0,
  checkBridgeClear?: (x: number, y: number) => boolean,
): Path2DSegment[][] {
  const circSegs = Math.max(32, Math.min(180, segmentsForArc(offsetDist, 2 * Math.PI, 0.01)));
  let rawOff: CrossSection | null = null;
  let offCs: CrossSection | null = null;
  let offsetPolys: Poly2[] = [];
  try {
    rawOff = cavCs.offset(-offsetDist, 'Round', 2, circSegs);
    if (rawOff.isEmpty()) return [];
    offCs = rawOff.simplify(1e-4);
    if (offCs.isEmpty()) return [];
    offsetPolys = crossSectionToPolys(offCs);
  } finally {
    if (offCs) offCs.delete();
    if (rawOff) rawOff.delete();
  }

  const tol = 0.65;
  const threshold = offsetDist + tol;
  const chains: Path2DSegment[][] = [];

  for (const rawPoly of offsetPolys) {
    if (rawPoly.length < 3) continue;
    const poly = refinePolygonForTargets(rawPoly, targets, offsetDist, threshold);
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
      let chain = fitArcs2D(poly, true, 0.015);
      if (chain.length == 0) continue;
      chain = orientChain(chain, cavBoundaryPolys, cutDir);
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
      chains.push(chain);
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
        if (runPts.length >= 2) {
          const fitted = fitArcs2D(runPts, false, 0.015);
          if (fitted.length > 0) {
            chains.push(orientChain(fitted, cavBoundaryPolys, cutDir));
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

  return chains;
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
    if (e.kind == 'circular' && e.center && e.radius != undefined) {
      const cx = e.center[0], cy = e.center[1];
      const inward = (cx - mid[0]) * airNormal[0] + (cy - mid[1]) * airNormal[1] > 0;
      info.center = [cx, cy];
      info.radius = e.radius;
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
  let passChainSets: Array<{ offsetDist: number, chains: Path2DSegment[][] }> = [];
  const finalOffset = R + leave;
  const zShankBot = zHigh + fl + 0.05;
  const zShankTop = stockTop + 2.0;
  const shankR = sd / 2 + 0.05;
  const checkShankBand = buildBandCylinderChecker(allTris, model, setup, zShankBot, zShankTop);

  try {
    const slabCs = new wasm.CrossSection([rectPoly(bxMin, byMin, bxMax, byMax) as SimplePolygon], 'Positive');
    const rawPartCs = crossSectionFromPolys(wasm, midSlicePolys, 'EvenOdd');
    // Simplify collinear diagonal-edge midpoints produced by horizontal triangle slicing so
    // curved walls stay smooth for Clipper2 offsetting and G2/G3 arc fitting.
    const partCs = rawPartCs.simplify(0.005);
    rawPartCs.delete();
    const airCs = slabCs.subtract(partCs);
    slabCs.delete();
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

    const targets2D = buildTargetEdges2D(cutEdges);
    const maxBridgeLen = Math.max(D, 16.0);
    const checkBridgeClear = (x: number, y: number) => checkShankBand(x, y, shankR);
    const finalChains = buildOffsetChainsForDist(
      cavCs, cavBoundaryPolys, targets2D, finalOffset, ex, ey, cutDir, maxBridgeLen, checkBridgeClear,
    );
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

    // 7. Measure radial undercut overhang depth above zCeiling + 0.3 & build progressive roughing passes
    const zAboveOv = zCeiling + 0.3;
    const overhangPolys = zAboveOv <= modelBounds.max[2] + 1e-6
      ? sliceWorkMeshAtZ(model, setup, zAboveOv)
      : [];

    const measureRadialDepth = (ce: CutEdgeInfo): number => {
      if (overhangPolys.length == 0) return 0;
      let maxOverhang = 0;
      for (let stepI = 1; stepI <= 160; stepI++) {
        const d = stepI * 0.25;
        const px = ce.mid[0] + ce.airNormal[0] * d;
        const py = ce.mid[1] + ce.airNormal[1] * d;
        if (pointInPolys(px, py, overhangPolys)) {
          maxOverhang = d;
        } else if (maxOverhang > 0) {
          break;
        }
      }
      return maxOverhang;
    };

    const soPct = op.stepoverPercent != undefined && op.stepoverPercent > 0 ? op.stepoverPercent : 25.0;
    const radialStep = Math.max(0.2, D * (soPct / 100.0));
    let uDepth = 0;
    for (const ce of cutEdges) {
      const d = measureRadialDepth(ce);
      if (d > uDepth) uDepth = d;
    }

    passChainSets = [];
    if (uDepth > radialStep + 0.05) {
      const nRad = Math.max(1, Math.ceil(uDepth / radialStep));
      for (let k = 1; k < nRad; k++) {
        const roughOff = finalOffset + (uDepth * (nRad - k)) / nRad;
        const roughChains = buildOffsetChainsForDist(
          cavCs, cavBoundaryPolys, targets2D, roughOff, ex, ey, cutDir, maxBridgeLen, checkBridgeClear,
        );
        if (roughChains.length > 0) {
          passChainSets.push({offsetDist: roughOff, chains: roughChains});
        }
      }
    }
    passChainSets.push({offsetDist: finalOffset, chains: finalChains});
  } finally {
    if (cavCs) cavCs.delete();
  }

  // 8. Emit collision-free FluidNC G-code lines (mm, mm/min) with fail-safe open-cavity linking
  // Only use the full-height entry corridor (ex, ey) for initial plunge, final retract, and as
  // fallback whenever a direct / short pull-in link cannot be proven clear of part walls & overhangs.
  const LINK_CLEARANCE = 0.12; // extra margin beyond R+leave so transit never grazes analytic curved walls

  const isSafeLinkPt = (x: number, y: number, minWallDist: number): boolean =>
    pointInPolys(x, y, cavBoundaryPolys)
    && distPointToPolys(x, y, cavBoundaryPolys) >= minWallDist
    && checkShankBand(x, y, shankR);

  /**
   * Checks a transit segment `(x0, y0) -> (x1, y1)`. `allowEndpointMargin` relaxes the wall check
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
    const d0 = distPointToPolys(x0, y0, cavBoundaryPolys);
    const d1 = distPointToPolys(x1, y1, cavBoundaryPolys);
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
  const fCut = fmt(feed);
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

  const moveXY = (tx: number, ty: number) => {
    const rx = round3(tx);
    const ry = round3(ty);
    if (Math.hypot(rx - curX, ry - curY) > 1e-4) {
      lines.push(`G1 X${fmt(rx)} Y${fmt(ry)} F${fCut}`);
      curX = rx;
      curY = ry;
    }
  };

  const linkTo = (tx: number, ty: number, minWallDist: number) => {
    for (const [wx, wy] of safeLinkWaypoints(curX, curY, tx, ty, minWallDist)) {
      moveXY(wx, wy);
    }
  };

  for (let zi = 0; zi < zLevels.length; zi++) {
    const z = zLevels[zi];
    if (zi > 0) {
      // Step down axially only in a verified full-height open-air corridor (never plunge under an overhang)
      const [zx, zy] = nearestVerticalClearPoint(curX, curY);
      linkTo(zx, zy, finalOffset);
    }
    lines.push(`G1 Z${fmt(z)} F${fVert}`);

    let prevOff = Infinity;
    for (const pass of passChainSets) {
      const remaining = [...pass.chains];
      while (remaining.length > 0) {
        // Pick the closest chain start to the current position so multi-slot passes walk around the perimeter
        let bestIdx = 0;
        let bestD2 = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const dx = remaining[i][0].x0 - curX;
          const dy = remaining[i][0].y0 - curY;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = i;
          }
        }
        let chain = remaining.splice(bestIdx, 1)[0];
        // If this chain is a closed 360° loop, rotate it to start at the vertex closest to (curX, curY)
        // so consecutive radial passes step smoothly outward without lateral jumps.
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
        const linkMinOff = Math.max(finalOffset, Math.min(prevOff, pass.offsetDist));
        linkTo(chain[0].x0, chain[0].y0, linkMinOff);

        for (const seg of chain) {
          const rx1 = round3(seg.x1);
          const ry1 = round3(seg.y1);
          if (Math.hypot(rx1 - curX, ry1 - curY) < 1e-4) continue;
          if (seg.kind == 'line') {
            lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)} F${fCut}`);
          } else {
            const ci = round3(seg.cx - curX);
            const cj = round3(seg.cy - curY);
            const rStart = Math.hypot(ci, cj);
            const rEnd = Math.hypot(rx1 - (curX + ci), ry1 - (curY + cj));
            if (rStart > 0.05 && Math.abs(rEnd - rStart) <= Math.max(0.004, 0.0008 * rStart)) {
              const cmd = seg.ccw ? 'G3' : 'G2';
              lines.push(`${cmd} X${fmt(rx1)} Y${fmt(ry1)} I${fmt(ci)} J${fmt(cj)} F${fCut}`);
            } else {
              lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)} F${fCut}`);
            }
          }
          curX = rx1;
          curY = ry1;
        }
        prevOff = pass.offsetDist;
      }
    }
  }

  // Return to the verified vertical corridor (ex, ey) once at the end before retracting to safeZ
  linkTo(rxEx, ryEy, finalOffset);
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
