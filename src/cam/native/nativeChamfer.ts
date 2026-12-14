import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {
  assembleNativeProgram,
  countMotionMoves,
  crossSectionToPolys,
  distPointToPolys,
  ensureCcw,
  ensureCw,
  estimateLinesCycleTime,
  fitArcs2D,
  fmt,
  getWorkEdges,
  getWorkFaces,
  isHorizontalEdge,
  isHorizontalPlane,
  isVerticalWall,
  loadManifold,
  NativeOpFailure,
  NativeOpInput,
  NativeOpResult,
  NativeOpSuccess,
  overhangShadowCrossSection,
  Path2DSegment,
  pointInPolys,
  Poly2,
  polyArea,
  Pt2,
  resolveOpEdges,
  segmentsForArc,
  sliceWorkMeshAtZ,
  toWorkPoint,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

export {assembleNativeProgram};

const CHAMFER_TOOL_TYPES = new Set(['CHAMFER', 'V', 'SPOT_DRILL', 'COUNTER']);
const CHAMFER_DEFAULT_ANGLE = 90.0;
const CHAMFER_DEFAULT_EXTRA = 0.1;
const CHAMFER_ANGLE_TOL = 1.0; // deg
const CHAMFER_WIDTH_TOL = 0.05; // mm
const CHAIN_TOL = 0.05; // mm
const Z_GROUP_TOL = 0.05; // mm
const COLLISION_TOL = 0.05; // mm

interface ChamferFaceInfo {
  faceId: number
  w: number
  h: number
  angleDeg: number
  slopeRad: number
  zTop: number
  zBot: number
  onFloor: boolean
  topEdges: WorkEdgeInfo[]
  bottomEdges: WorkEdgeInfo[]
  /** Outward XY air normal for planar chamfer faces (if available). */
  planarAirNormal?: Pt2
}

type GeomSeg =
  | { kind: 'line', x0: number, y0: number, x1: number, y1: number }
  | { kind: 'arc', x0: number, y0: number, x1: number, y1: number, cx: number, cy: number, r: number, ccw: boolean, full?: boolean };

interface TargetEdgeItem {
  edge: WorkEdgeInfo
  zEdge: number
  zTop: number
  zCut: number
  radialOffset: number
  onFace: boolean
  hFace: number
  sideHeight: number
  faceId?: number
  planarAirNormal?: Pt2
}

interface EdgeChain {
  items: TargetEdgeItem[]
  segs: GeomSeg[]
  isClosed: boolean
  zEdge: number
  zTop: number
  zCut: number
  radialOffset: number
  onFace: boolean
  hFace: number
  sideHeight: number
  planarAirNormal?: Pt2
}

// ------------------------------------------------------------------ Geometry & vector helpers

function fail(op: CamGenerateOpPayload, error: string): NativeOpFailure {
  return {
    ok: false,
    opId: op.id,
    name: op.name || `Chamfer ${op.id}`,
    type: op.type || 'chamfer',
    error,
  };
}

function round3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return Math.abs(r) < 5e-4 ? 0 : r;
}

function ccwSweep(a0: number, a1: number): number {
  let d = a1 - a0;
  while (d < 0) d += 2 * Math.PI;
  while (d >= 2 * Math.PI) d -= 2 * Math.PI;
  return d;
}

function arcSweep(a0: number, a1: number, ccw: boolean): number {
  let d = ccw ? (a1 - a0) : (a0 - a1);
  while (d < 0) d += 2 * Math.PI;
  while (d >= 2 * Math.PI) d -= 2 * Math.PI;
  return d;
}

function circleFrom3Pts2D(a: Pt2, b: Pt2, c: Pt2): { cx: number, cy: number, r: number } | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a[0] * a[0] + a[1] * a[1];
  const b2 = b[0] * b[0] + b[1] * b[1];
  const c2 = c[0] * c[0] + c[1] * c[1];
  const cx = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const cy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  if (!isFinite(cx) || !isFinite(cy) || !isFinite(r) || r < 1e-5) return null;
  return {cx, cy, r};
}

function segLength(s: GeomSeg): number {
  if (s.kind == 'line') {
    return Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
  }
  if (s.full) return 2 * Math.PI * s.r;
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  const a1 = Math.atan2(s.y1 - s.cy, s.x1 - s.cx);
  const sw = arcSweep(a0, a1, s.ccw);
  return s.r * (sw < 1e-7 && Math.hypot(s.x1 - s.x0, s.y1 - s.y0) < 1e-4 ? 2 * Math.PI : sw);
}

function segTangentAt(s: GeomSeg, atEnd: boolean): Pt2 {
  if (s.kind == 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
    const l = Math.hypot(dx, dy);
    return l > 1e-12 ? [dx / l, dy / l] : [1, 0];
  }
  const px = atEnd ? s.x1 : s.x0;
  const py = atEnd ? s.y1 : s.y0;
  const a = Math.atan2(py - s.cy, px - s.cx);
  return s.ccw ? [-Math.sin(a), Math.cos(a)] : [Math.sin(a), -Math.cos(a)];
}

function segMidpointAndTangent(s: GeomSeg): { pt: Pt2, tan: Pt2 } {
  if (s.kind == 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
    const l = Math.hypot(dx, dy) || 1;
    return {pt: [0.5 * (s.x0 + s.x1), 0.5 * (s.y0 + s.y1)], tan: [dx / l, dy / l]};
  }
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  let sw: number;
  if (s.full) {
    sw = Math.PI * 2;
  } else {
    const a1 = Math.atan2(s.y1 - s.cy, s.x1 - s.cx);
    sw = arcSweep(a0, a1, s.ccw);
  }
  const am = a0 + (s.ccw ? 0.5 * sw : -0.5 * sw);
  return {
    pt: [s.cx + s.r * Math.cos(am), s.cy + s.r * Math.sin(am)],
    tan: s.ccw ? [-Math.sin(am), Math.cos(am)] : [Math.sin(am), -Math.cos(am)],
  };
}

function reverseSeg(s: GeomSeg): GeomSeg {
  if (s.kind == 'line') {
    return {kind: 'line', x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0};
  }
  return {
    kind: 'arc',
    x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0,
    cx: s.cx, cy: s.cy, r: s.r, ccw: !s.ccw, full: s.full,
  };
}

function reverseSegs(segs: GeomSeg[]): GeomSeg[] {
  return segs.slice().reverse().map(reverseSeg);
}

function sampleSegs(segs: GeomSeg[], stepMm = 0.5): Pt2[] {
  const out: Pt2[] = [];
  for (const s of segs) {
    if (s.kind == 'line') {
      const l = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
      const n = Math.max(1, Math.ceil(l / stepMm));
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        out.push([s.x0 + t * (s.x1 - s.x0), s.y0 + t * (s.y1 - s.y0)]);
      }
    } else {
      const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
      const sw = s.full ? 2 * Math.PI : arcSweep(a0, Math.atan2(s.y1 - s.cy, s.x1 - s.cx), s.ccw);
      const n = Math.max(4, Math.ceil((s.r * sw) / stepMm));
      for (let i = 0; i <= n; i++) {
        const a = a0 + (s.ccw ? 1 : -1) * (sw * i / n);
        out.push([s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)]);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ Mesh slice cache

class SliceCache {
  private map = new Map<number, Poly2[]>();
  constructor(private model: StepModel, private setup: CamGenerateSetupPayload) {}
  at(z: number): Poly2[] {
    const k = Math.round(z * 1000);
    let polys = this.map.get(k);
    if (!polys) {
      polys = sliceWorkMeshAtZ(this.model, this.setup, z);
      this.map.set(k, polys);
    }
    return polys;
  }
}

// ------------------------------------------------------------------ Target classification

/**
 * Detects a planar or conical (constant-slope vertical-axis) chamfer face whose outward normal
 * points up and sideways, matching `chamfer_face_info` in `touchnc_cam.py`.
 */
function analyzeChamferFace(
  face: WorkFaceInfo,
  workEdges: WorkEdgeInfo[],
  workFaces: WorkFaceInfo[],
  setup: CamGenerateSetupPayload,
): ChamferFaceInfo | null {
  const zMin = face.bounds.min[2];
  const zMax = face.bounds.max[2];
  const h = zMax - zMin;
  if (h < 1e-3) return null;

  let slopeRad: number | null = null;
  let planarAirNormal: Pt2 | undefined;

  if (face.planar && face.normal) {
    const [nx, ny, nz] = face.normal;
    const nxy = Math.hypot(nx, ny);
    if (nz < 0.02 || nxy < 0.02) return null;
    slopeRad = Math.atan2(nz, nxy);
    planarAirNormal = [nx / nxy, ny / nxy];
  } else if (face.surfaceType == 'curved') {
    // Check whether all face triangles share a constant upward-and-sideways slope (cone / constant bevel)
    const pos = face.part.positions;
    const idx = face.part.indexBuffer;
    let sumSlope = 0;
    let sumArea = 0;
    let minSlope = Infinity;
    let maxSlope = -Infinity;

    for (let t = face.raw.firstTriangle; t <= face.raw.lastTriangle; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup);
      const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup);
      const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const cx = uy * vz - uz * vy;
      const cy = uz * vx - ux * vz;
      const cz = ux * vy - uy * vx;
      const len = Math.hypot(cx, cy, cz);
      if (len < 1e-8) continue;
      const nx = cx / len, ny = cy / len, nz = cz / len;
      const nxy = Math.hypot(nx, ny);
      if (nz < 0.02 || nxy < 0.02) return null;
      const sl = Math.atan2(nz, nxy);
      const area = 0.5 * len;
      sumSlope += sl * area;
      sumArea += area;
      if (sl < minSlope) minSlope = sl;
      if (sl > maxSlope) maxSlope = sl;
    }
    if (sumArea < 1e-6) return null;
    // Reject fillets, spheres, and tori whose slope varies across the face
    if ((maxSlope - minSlope) * (180 / Math.PI) > 3.5) return null;
    slopeRad = sumSlope / sumArea;
  } else {
    return null;
  }

  const faceEdges = face.edgeIds.map(id => workEdges[id - 1]).filter(Boolean);
  const bottomEdges = faceEdges.filter(e => isHorizontalEdge(e) && Math.abs(e.bounds.max[2] - zMin) < 0.05);
  const topEdges = faceEdges.filter(e => isHorizontalEdge(e) && Math.abs(e.bounds.max[2] - zMax) < 0.05);

  // Refine conical slope analytically from concentric circular top/bottom edges to eliminate
  // mesh chord-angle bias (a 48-gon cone normal reads ~89.9° instead of exact 90.0°).
  if (!face.planar && topEdges.length > 0 && bottomEdges.length > 0) {
    const circTop = topEdges.find(e => e.kind == 'circular' && e.center && e.radius != undefined);
    const circBot = bottomEdges.find(e => e.kind == 'circular' && e.center && e.radius != undefined);
    if (circTop && circBot) {
      const dc = Math.hypot(circTop.center![0] - circBot.center![0], circTop.center![1] - circBot.center![1]);
      const dr = Math.abs(circTop.radius! - circBot.radius!);
      if (dc < 0.05 && dr > 1e-3) {
        const analyticalSlope = Math.atan2(dr, h);
        if (Math.abs(analyticalSlope - slopeRad) * (180 / Math.PI) < 2.0) {
          slopeRad = analyticalSlope;
        }
      }
    }
  }

  let onFloor = false;
  for (const be of bottomEdges) {
    for (const adjId of be.faceIds) {
      if (adjId == face.id) continue;
      const adj = workFaces[adjId - 1];
      if (adj && isHorizontalPlane(adj, +1)) {
        onFloor = true;
        break;
      }
    }
    if (onFloor) break;
  }

  return {
    faceId: face.id,
    w: h * Math.tan(slopeRad),
    h,
    angleDeg: (2 * slopeRad * 180) / Math.PI,
    slopeRad,
    zTop: zMax,
    zBot: zMin,
    onFloor,
    topEdges,
    bottomEdges,
    planarAirNormal,
  };
}

/**
 * Checks whether `edge` is a convex top horizontal edge reachable from above:
 * horizontal, lying between an up-facing horizontal face at its Z and a non-horizontal face
 * hanging down from it (not rising above it), with solid on one side and air on the other below Z.
 */
function checkConvexTopEdge(
  edge: WorkEdgeInfo,
  workFaces: WorkFaceInfo[],
  slices: SliceCache,
  workModelMaxZ: number,
): { ok: true, sideHeight: number } | { ok: false } {
  if (!isHorizontalEdge(edge)) return {ok: false};
  const ez = 0.5 * (edge.bounds.min[2] + edge.bounds.max[2]);
  if (edge.faceIds.length < 2) return {ok: false};

  let hasTop = false;
  let sideHeight = 0;
  let hasHangingSide = false;
  for (const fid of edge.faceIds) {
    const f = workFaces[fid - 1];
    if (!f) continue;
    if (isHorizontalPlane(f, +1) && Math.abs(f.bounds.max[2] - ez) < 0.05) {
      hasTop = true;
    } else if (!isHorizontalPlane(f) && f.bounds.max[2] <= ez + 0.05 && f.bounds.min[2] < ez - 0.05) {
      hasHangingSide = true;
      sideHeight = Math.max(sideHeight, ez - f.bounds.min[2]);
    } else if (f.bounds.max[2] > ez + 0.05) {
      // Rising wall above the edge: concave corner, not convex top edge
      return {ok: false};
    }
  }
  if (!hasTop || !hasHangingSide) return {ok: false};

  // Geometric verification at zEdge - dz (solid on one side, air on the other) and zEdge + 0.25 (open above)
  const segs = edgeToGeomSegs(edge);
  if (segs.length == 0) return {ok: false};
  const {pt, tan} = segMidpointAndTangent(segs[Math.floor(segs.length / 2)]);
  const rx = tan[1], ry = -tan[0];
  const dz = Math.max(0.02, Math.min(0.25, sideHeight * 0.4));
  const belowPolys = slices.at(ez - dz);
  if (belowPolys.length > 0) {
    let foundSide: number | null = null;
    for (const d of [0.15, 0.05, 0.35]) {
      const rIn = pointInPolys(pt[0] + rx * d, pt[1] + ry * d, belowPolys);
      const lIn = pointInPolys(pt[0] - rx * d, pt[1] - ry * d, belowPolys);
      if (rIn !== lIn) {
        foundSide = rIn ? -1 : 1; // direction toward air along R: -1 means -R (left) is air
        break;
      }
    }
    if (foundSide !== null && ez + 0.25 < workModelMaxZ - 0.01) {
      const abovePolys = slices.at(ez + 0.25);
      if (abovePolys.length > 0) {
        // Check open air directly above the air side of the edge
        const ax = pt[0] + foundSide * rx * 0.1;
        const ay = pt[1] + foundSide * ry * 0.1;
        if (pointInPolys(ax, ay, abovePolys)) {
          return {ok: false};
        }
      }
    }
  }
  return {ok: true, sideHeight};
}

// ------------------------------------------------------------------ Edge -> GeomSeg[] conversion

function edgeToGeomSegs(edge: WorkEdgeInfo): GeomSeg[] {
  if (edge.kind == 'straight') {
    const x0 = edge.start[0], y0 = edge.start[1];
    const x1 = edge.end[0], y1 = edge.end[1];
    if (Math.hypot(x1 - x0, y1 - y0) < 1e-5) return [];
    return [{kind: 'line', x0, y0, x1, y1}];
  }

  if (edge.kind == 'circular' && edge.center && edge.radius && edge.radius > 1e-4) {
    let cx = edge.center[0];
    let cy = edge.center[1];
    let r = edge.radius;

    if (edge.closed) {
      const sx = cx + r, sy = cy;
      return [{kind: 'arc', x0: sx, y0: sy, x1: sx, y1: sy, cx, cy, r, ccw: true, full: true}];
    }

    const x0 = edge.start[0], y0 = edge.start[1];
    const x1 = edge.end[0], y1 = edge.end[1];
    if (Math.hypot(x1 - x0, y1 - y0) < 1e-4) {
      const sx = cx + r, sy = cy;
      return [{kind: 'arc', x0: sx, y0: sy, x1: sx, y1: sy, cx, cy, r, ccw: true, full: true}];
    }

    // Refine center through exact start, mid, end so rStart == rEnd to machine precision
    const pts = edge.points;
    let midPt: Pt2 | null = null;
    if (pts.length >= 3) {
      const mp = pts[Math.floor(pts.length / 2)];
      midPt = [mp[0], mp[1]];
      const refined = circleFrom3Pts2D([x0, y0], midPt, [x1, y1]);
      if (refined && Math.abs(refined.r - r) <= Math.max(0.05, r * 0.05)) {
        cx = refined.cx;
        cy = refined.cy;
        r = refined.r;
      }
    }

    const a0 = Math.atan2(y0 - cy, x0 - cx);
    const a1 = Math.atan2(y1 - cy, x1 - cx);
    let ccw = true;
    if (midPt) {
      const am = Math.atan2(midPt[1] - cy, midPt[0] - cx);
      ccw = ccwSweep(a0, am) < ccwSweep(a0, a1);
    } else {
      ccw = ccwSweep(a0, a1) <= Math.PI;
    }
    return [{kind: 'arc', x0, y0, x1, y1, cx, cy, r, ccw}];
  }

  // General curved edge: extract 2D polyline and fit arcs
  const pts2: Pt2[] = [];
  for (const p of edge.points) {
    if (pts2.length == 0 || Math.hypot(p[0] - pts2[pts2.length - 1][0], p[1] - pts2[pts2.length - 1][1]) > 1e-5) {
      pts2.push([p[0], p[1]]);
    }
  }
  if (edge.closed && pts2.length > 2 && Math.hypot(pts2[0][0] - pts2[pts2.length - 1][0], pts2[0][1] - pts2[pts2.length - 1][1]) < 1e-3) {
    pts2.pop();
  }
  if (pts2.length < 2) return [];
  return fitArcs2D(pts2, edge.closed, 0.015).map(pathSegToGeomSeg);
}

function pathSegToGeomSeg(s: Path2DSegment): GeomSeg {
  if (s.kind == 'line') return s;
  return {kind: 'arc', x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, cx: s.cx, cy: s.cy, r: s.r, ccw: s.ccw};
}

// ------------------------------------------------------------------ Edge chaining

function chainTargetEdges(items: TargetEdgeItem[]): EdgeChain[] {
  // Group items by (zEdge within Z_GROUP_TOL, radialOffset, zCut, onFace)
  const groups: TargetEdgeItem[][] = [];
  for (const item of items) {
    let placed = false;
    for (const g of groups) {
      const ref = g[0];
      if (
        Math.abs(item.zEdge - ref.zEdge) < Z_GROUP_TOL &&
        Math.abs(item.radialOffset - ref.radialOffset) < 1e-4 &&
        Math.abs(item.zCut - ref.zCut) < 1e-4 &&
        item.onFace == ref.onFace
      ) {
        g.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([item]);
  }

  const chains: EdgeChain[] = [];

  for (const group of groups) {
    interface Frag {
      item: TargetEdgeItem
      segs: GeomSeg[]
      start: Pt2
      end: Pt2
      closed: boolean
    }
    const frags: Frag[] = [];
    for (const item of group) {
      const segs = edgeToGeomSegs(item.edge);
      if (segs.length == 0) continue;
      const start: Pt2 = [segs[0].x0, segs[0].y0];
      const end: Pt2 = [segs[segs.length - 1].x1, segs[segs.length - 1].y1];
      const closed = item.edge.closed || (segs.length == 1 && segs[0].kind == 'arc' && !!segs[0].full) ||
        (segs.length > 1 && Math.hypot(end[0] - start[0], end[1] - start[1]) <= CHAIN_TOL);
      frags.push({item, segs, start, end, closed});
    }

    const used = new Uint8Array(frags.length);

    // 1. Self-closed single edges become closed chains immediately
    for (let i = 0; i < frags.length; i++) {
      if (!frags[i].closed) continue;
      used[i] = 1;
      const it = frags[i].item;
      chains.push({
        items: [it],
        segs: frags[i].segs,
        isClosed: true,
        zEdge: it.zEdge,
        zTop: it.zTop,
        zCut: it.zCut,
        radialOffset: it.radialOffset,
        onFace: it.onFace,
        hFace: it.hFace,
        sideHeight: it.sideHeight,
        planarAirNormal: it.planarAirNormal,
      });
    }

    // 2. Chain remaining open fragments end-to-end within CHAIN_TOL
    const endpointDegree = (pt: Pt2): number => {
      let deg = 0;
      for (let i = 0; i < frags.length; i++) {
        if (used[i]) continue;
        if (Math.hypot(frags[i].start[0] - pt[0], frags[i].start[1] - pt[1]) <= CHAIN_TOL) deg++;
        if (Math.hypot(frags[i].end[0] - pt[0], frags[i].end[1] - pt[1]) <= CHAIN_TOL) deg++;
      }
      return deg;
    };

    while (true) {
      // Prefer an unused fragment with a degree-1 endpoint (true open chain start)
      let seed = -1;
      let flipSeed = false;
      for (let i = 0; i < frags.length; i++) {
        if (used[i]) continue;
        if (endpointDegree(frags[i].start) == 1) {
          seed = i;
          flipSeed = false;
          break;
        }
        if (endpointDegree(frags[i].end) == 1) {
          seed = i;
          flipSeed = true;
          break;
        }
      }
      if (seed < 0) {
        for (let i = 0; i < frags.length; i++) {
          if (!used[i]) { seed = i; break; }
        }
      }
      if (seed < 0) break;

      used[seed] = 1;
      const chainItems: TargetEdgeItem[] = [frags[seed].item];
      let chainSegs: GeomSeg[] = flipSeed ? reverseSegs(frags[seed].segs) : [...frags[seed].segs];

      const findMatch = (pt: Pt2): { idx: number, matchEnd: boolean } | null => {
        let bestIdx = -1;
        let bestEnd = false;
        let bestDist = CHAIN_TOL;
        for (let i = 0; i < frags.length; i++) {
          if (used[i]) continue;
          const ds = Math.hypot(frags[i].start[0] - pt[0], frags[i].start[1] - pt[1]);
          if (ds <= bestDist) { bestDist = ds; bestIdx = i; bestEnd = false; }
          const de = Math.hypot(frags[i].end[0] - pt[0], frags[i].end[1] - pt[1]);
          if (de <= bestDist) { bestDist = de; bestIdx = i; bestEnd = true; }
        }
        return bestIdx >= 0 ? {idx: bestIdx, matchEnd: bestEnd} : null;
      };

      // Grow forward
      while (true) {
        const tail = chainSegs[chainSegs.length - 1];
        const m = findMatch([tail.x1, tail.y1]);
        if (!m) break;
        used[m.idx] = 1;
        chainItems.push(frags[m.idx].item);
        const addSegs = m.matchEnd ? reverseSegs(frags[m.idx].segs) : frags[m.idx].segs;
        chainSegs.push(...addSegs);
      }

      // Grow backward
      while (true) {
        const head = chainSegs[0];
        const m = findMatch([head.x0, head.y0]);
        if (!m) break;
        used[m.idx] = 1;
        chainItems.unshift(frags[m.idx].item);
        // To prepend before head.start, the added fragment's END must meet head.start
        const addSegs = m.matchEnd ? frags[m.idx].segs : reverseSegs(frags[m.idx].segs);
        chainSegs = [...addSegs, ...chainSegs];
      }

      const first = chainSegs[0];
      const last = chainSegs[chainSegs.length - 1];
      const isClosed = Math.hypot(last.x1 - first.x0, last.y1 - first.y0) <= CHAIN_TOL;
      const ref = chainItems[0];
      chains.push({
        items: chainItems,
        segs: chainSegs,
        isClosed,
        zEdge: Math.max(...chainItems.map(it => it.zEdge)),
        zTop: Math.max(...chainItems.map(it => it.zTop)),
        zCut: ref.zCut,
        radialOffset: ref.radialOffset,
        onFace: ref.onFace,
        hFace: Math.max(...chainItems.map(it => it.hFace)),
        sideHeight: Math.max(...chainItems.map(it => it.sideHeight)),
        planarAirNormal: ref.planarAirNormal,
      });
    }
  }

  return chains;
}

// ------------------------------------------------------------------ Air-side & orientation detection

/**
 * Determines which side of `chain`'s current direction contains solid material ('right' or 'left').
 */
function detectSolidSide(
  chain: EdgeChain,
  slices: SliceCache,
  tanHalf: number,
  workFaces: WorkFaceInfo[],
): 'right' | 'left' | null {
  const dz = chain.onFace
    ? Math.max(0.02, Math.min(0.05, chain.hFace * 0.25))
    : Math.max(0.02, Math.min(0.25, chain.sideHeight * 0.4));
  const zProbe = chain.onFace ? chain.zEdge + dz : chain.zEdge - dz;
  const polys = slices.at(zProbe);

  const probeDists = chain.onFace
    ? [Math.max(0.15, dz * tanHalf + 0.08), Math.max(0.06, dz * tanHalf + 0.03), 0.35]
    : [0.15, 0.05, 0.35];

  if (polys.length > 0) {
    let rightScore = 0;
    let leftScore = 0;
    for (const s of chain.segs) {
      const len = segLength(s);
      if (len < 1e-4) continue;
      const {pt, tan} = segMidpointAndTangent(s);
      const rx = tan[1], ry = -tan[0];
      for (const d of probeDists) {
        const rIn = pointInPolys(pt[0] + rx * d, pt[1] + ry * d, polys);
        const lIn = pointInPolys(pt[0] - rx * d, pt[1] - ry * d, polys);
        if (rIn !== lIn) {
          if (rIn) rightScore += len;
          else leftScore += len;
          break;
        }
      }
    }
    if (rightScore > leftScore + 1e-6) return 'right';
    if (leftScore > rightScore + 1e-6) return 'left';
  }

  // Fallback 1: planar chamfer face outward normal points toward air (opposite of solid)
  if (chain.planarAirNormal) {
    const [ax, ay] = chain.planarAirNormal;
    let rightScore = 0, leftScore = 0;
    for (const s of chain.segs) {
      const len = segLength(s);
      const {tan} = segMidpointAndTangent(s);
      const rx = tan[1], ry = -tan[0];
      const dotAirRight = ax * rx + ay * ry;
      if (dotAirRight > 0.1) leftScore += len; // air is on right => solid is on left
      else if (dotAirRight < -0.1) rightScore += len;
    }
    if (rightScore > leftScore + 1e-6) return 'right';
    if (leftScore > rightScore + 1e-6) return 'left';
  }

  // Fallback 2: incident planar vertical side face normal points toward air
  let rightScore = 0, leftScore = 0;
  for (const item of chain.items) {
    for (const fid of item.edge.faceIds) {
      const f = workFaces[fid - 1];
      if (f && f.planar && f.normal && Math.abs(f.normal[2]) < 0.2) {
        const nxy = Math.hypot(f.normal[0], f.normal[1]);
        if (nxy < 0.2) continue;
        const ax = f.normal[0] / nxy, ay = f.normal[1] / nxy;
        const eSegs = edgeToGeomSegs(item.edge);
        if (eSegs.length == 0) continue;
        // Find matching oriented segment in chain
        const {pt} = segMidpointAndTangent(eSegs[0]);
        let bestS = chain.segs[0];
        let bestD = Infinity;
        for (const cs of chain.segs) {
          const m = segMidpointAndTangent(cs);
          const d = Math.hypot(m.pt[0] - pt[0], m.pt[1] - pt[1]);
          if (d < bestD) { bestD = d; bestS = cs; }
        }
        const {tan} = segMidpointAndTangent(bestS);
        const rx = tan[1], ry = -tan[0];
        const dotAirRight = ax * rx + ay * ry;
        if (dotAirRight > 0.1) leftScore += item.edge.length;
        else if (dotAirRight < -0.1) rightScore += item.edge.length;
      }
    }
  }
  if (rightScore > leftScore + 1e-6) return 'right';
  if (leftScore > rightScore + 1e-6) return 'left';
  return null;
}

// ------------------------------------------------------------------ Analytical 2D segment offsetting & joining

function offsetSingleSeg(s: GeomSeg, delta: number, airSign: 1 | -1): GeomSeg | null {
  if (Math.abs(delta) < 1e-7) return {...s};
  if (s.kind == 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
    const l = Math.hypot(dx, dy);
    if (l < 1e-9) return null;
    const nx = airSign * (-dy / l);
    const ny = airSign * (dx / l);
    return {
      kind: 'line',
      x0: s.x0 + nx * delta,
      y0: s.y0 + ny * delta,
      x1: s.x1 + nx * delta,
      y1: s.y1 + ny * delta,
    };
  }
  // Arc: left normal is inward for CCW, outward for CW
  const inward = s.ccw == (airSign > 0);
  const rNew = s.r + (inward ? -delta : delta);
  if (rNew <= 1e-4) return null;
  if (s.full) {
    const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
    const sx = s.cx + rNew * Math.cos(a0);
    const sy = s.cy + rNew * Math.sin(a0);
    return {kind: 'arc', x0: sx, y0: sy, x1: sx, y1: sy, cx: s.cx, cy: s.cy, r: rNew, ccw: s.ccw, full: true};
  }
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  const a1 = Math.atan2(s.y1 - s.cy, s.x1 - s.cx);
  return {
    kind: 'arc',
    x0: s.cx + rNew * Math.cos(a0),
    y0: s.cy + rNew * Math.sin(a0),
    x1: s.cx + rNew * Math.cos(a1),
    y1: s.cy + rNew * Math.sin(a1),
    cx: s.cx, cy: s.cy, r: rNew, ccw: s.ccw,
  };
}

function pointOnSegParam(s: GeomSeg, px: number, py: number, tol = 1e-3): number | null {
  if (s.kind == 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-12) return null;
    const t = ((px - s.x0) * dx + (py - s.y0) * dy) / l2;
    const l = Math.sqrt(l2);
    const perp = Math.abs((px - s.x0) * (-dy) + (py - s.y0) * dx) / l;
    if (perp > tol) return null;
    if (t < -tol / l || t > 1 + tol / l) return null;
    return Math.max(0, Math.min(1, t));
  }
  const r = Math.hypot(px - s.cx, py - s.cy);
  if (Math.abs(r - s.r) > tol) return null;
  if (s.full) return 0.5;
  const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
  const a1 = Math.atan2(s.y1 - s.cy, s.x1 - s.cx);
  const ap = Math.atan2(py - s.cy, px - s.cx);
  const total = arcSweep(a0, a1, s.ccw);
  const part = arcSweep(a0, ap, s.ccw);
  const angTol = tol / Math.max(s.r, 0.1);
  if (part <= total + angTol) {
    return Math.max(0, Math.min(1, part / Math.max(total, 1e-9)));
  }
  if (2 * Math.PI - part <= angTol) {
    return 0;
  }
  return null;
}

function intersectGeomSegs(a: GeomSeg, b: GeomSeg, nearPt: Pt2): Pt2 | null {
  const cands: Pt2[] = [];

  if (a.kind == 'line' && b.kind == 'line') {
    const dax = a.x1 - a.x0, day = a.y1 - a.y0;
    const dbx = b.x1 - b.x0, dby = b.y1 - b.y0;
    const det = dax * dby - day * dbx;
    if (Math.abs(det) > 1e-10) {
      const t = ((b.x0 - a.x0) * dby - (b.y0 - a.y0) * dbx) / det;
      cands.push([a.x0 + t * dax, a.y0 + t * day]);
    }
  } else if (a.kind == 'line' && b.kind == 'arc') {
    cands.push(...intersectLineCircle(a.x0, a.y0, a.x1, a.y1, b.cx, b.cy, b.r));
  } else if (a.kind == 'arc' && b.kind == 'line') {
    cands.push(...intersectLineCircle(b.x0, b.y0, b.x1, b.y1, a.cx, a.cy, a.r));
  } else if (a.kind == 'arc' && b.kind == 'arc') {
    cands.push(...intersectCircleCircle(a.cx, a.cy, a.r, b.cx, b.cy, b.r));
  }

  let best: Pt2 | null = null;
  let bestDist = Infinity;
  for (const p of cands) {
    const ta = pointOnSegParam(a, p[0], p[1], 1e-2);
    const tb = pointOnSegParam(b, p[0], p[1], 1e-2);
    if (ta === null || tb === null) continue;
    // Reject trims that collapse either segment past its far end
    if (ta < 1e-4 || tb > 1 - 1e-4) continue;
    const d = Math.hypot(p[0] - nearPt[0], p[1] - nearPt[1]);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

function intersectLineCircle(
  x0: number, y0: number, x1: number, y1: number,
  cx: number, cy: number, r: number,
): Pt2[] {
  const dx = x1 - x0, dy = y1 - y0;
  const fx = x0 - cx, fy = y0 - cy;
  const A = dx * dx + dy * dy;
  if (A < 1e-12) return [];
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  let disc = B * B - 4 * A * C;
  if (disc < -1e-7) return [];
  if (disc < 0) disc = 0;
  const s = Math.sqrt(disc);
  const t1 = (-B - s) / (2 * A);
  const t2 = (-B + s) / (2 * A);
  const out: Pt2[] = [[x0 + t1 * dx, y0 + t1 * dy]];
  if (Math.abs(t2 - t1) > 1e-9) out.push([x0 + t2 * dx, y0 + t2 * dy]);
  return out;
}

function intersectCircleCircle(
  x0: number, y0: number, r0: number,
  x1: number, y1: number, r1: number,
): Pt2[] {
  const dx = x1 - x0, dy = y1 - y0;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9 || d > r0 + r1 + 1e-6 || d < Math.abs(r0 - r1) - 1e-6) return [];
  const a = (r0 * r0 - r1 * r1 + d * d) / (2 * d);
  const h2 = Math.max(0, r0 * r0 - a * a);
  const h = Math.sqrt(h2);
  const mx = x0 + (a * dx) / d;
  const my = y0 + (a * dy) / d;
  if (h < 1e-9) return [[mx, my]];
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;
  return [[mx + rx, my + ry], [mx - rx, my - ry]];
}

function segsToPoly2(segs: GeomSeg[], tol = 0.01): Poly2 {
  const pts: Poly2 = [];
  const push = (p: Pt2) => {
    if (pts.length == 0 || Math.hypot(p[0] - pts[pts.length - 1][0], p[1] - pts[pts.length - 1][1]) > 1e-5) {
      pts.push(p);
    }
  };
  for (const s of segs) {
    if (s.kind == 'line') {
      push([s.x0, s.y0]);
      push([s.x1, s.y1]);
    } else {
      const a0 = Math.atan2(s.y0 - s.cy, s.x0 - s.cx);
      const sw = s.full ? 2 * Math.PI : arcSweep(a0, Math.atan2(s.y1 - s.cy, s.x1 - s.cx), s.ccw);
      const n = segmentsForArc(s.r, sw, tol);
      for (let i = 0; i <= n; i++) {
        const a = a0 + (s.ccw ? 1 : -1) * (sw * i / n);
        push([s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)]);
      }
    }
  }
  if (pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-3) {
    pts.pop();
  }
  return pts;
}

/**
 * Offsets a closed loop via Clipper2 WASM `CrossSection.offset` (fallback for self-intersecting
 * or collapsed analytical offsets on complex closed loops).
 */
function offsetClosedLoopViaClipper(
  wasm: ManifoldToplevel,
  segs: GeomSeg[],
  delta: number,
  airSign: 1 | -1,
): GeomSeg[][] {
  const poly = segsToPoly2(segs, 0.01);
  if (poly.length < 3) return [];
  const origArea = polyArea(poly);
  if (Math.abs(origArea) < 1e-5) return [];
  const isAirInward = (origArea > 0) == (airSign > 0);
  const csDelta = isAirInward ? -delta : delta;
  const ccwPoly = ensureCcw(poly);

  const cs: CrossSection = new wasm.CrossSection([ccwPoly as SimplePolygon], 'EvenOdd');
  let off: CrossSection | null = null;
  let simp: CrossSection | null = null;
  try {
    off = cs.offset(csDelta, 'Round', 2, 32);
    simp = off.simplify(0.002);
    const outPolys = crossSectionToPolys(simp);
    const outLoops: GeomSeg[][] = [];
    for (const p of outPolys) {
      const oriented = origArea > 0 ? ensureCcw(p) : ensureCw(p);
      const fitted = fitArcs2D(oriented, true, 0.015).map(pathSegToGeomSeg);
      if (fitted.length > 0) outLoops.push(fitted);
    }
    return outLoops;
  } finally {
    if (simp) simp.delete();
    if (off) off.delete();
    cs.delete();
  }
}

/**
 * Offsets an oriented chain (closed or open) onto the air side (`airSign = +1` for LEFT / climb,
 * `-1` for RIGHT / conventional) preserving exact lines, circular arcs, and smooth corner arcs.
 */
function offsetChainToPaths(
  wasm: ManifoldToplevel,
  chain: EdgeChain,
  airSign: 1 | -1,
): GeomSeg[][] {
  const delta = chain.radialOffset;
  const orig = chain.segs;
  if (orig.length == 0) return [];

  // Single full circle: exact analytical circle offset
  if (orig.length == 1 && orig[0].kind == 'arc' && orig[0].full) {
    const off = offsetSingleSeg(orig[0], delta, airSign);
    return off ? [[off]] : [];
  }

  // Zero offset: return original segments directly
  if (Math.abs(delta) < 1e-6) {
    return [orig.map(s => ({...s}))];
  }

  // Offset every segment analytically
  const offSegs: Array<GeomSeg | null> = orig.map(s => offsetSingleSeg(s, delta, airSign));

  // If any segment collapsed on a closed loop, delegate to Clipper2
  if (offSegs.some(s => s === null)) {
    if (chain.isClosed) {
      return offsetClosedLoopViaClipper(wasm, orig, delta, airSign);
    }
    // For open chain, drop collapsed tiny fillets and keep remaining segments
    const kept = offSegs.filter((s): s is GeomSeg => s !== null);
    if (kept.length == 0) return [];
    const bridged: GeomSeg[] = [kept[0]];
    for (let i = 1; i < kept.length; i++) {
      const prev = bridged[bridged.length - 1];
      const cur = kept[i];
      if (Math.hypot(prev.x1 - cur.x0, prev.y1 - cur.y0) > 1e-4) {
        bridged.push({kind: 'line', x0: prev.x1, y0: prev.y1, x1: cur.x0, y1: cur.y0});
      }
      bridged.push(cur);
    }
    return [bridged];
  }

  const working: GeomSeg[] = (offSegs as GeomSeg[]).map(s => ({...s}));
  const n = working.length;
  const joinCount = chain.isClosed ? n : n - 1;
  const cornerInserts: Array<GeomSeg | null> = new Array(joinCount).fill(null);

  let analyticalOk = true;

  for (let i = 0; i < joinCount; i++) {
    const j = (i + 1) % n;
    const origA = orig[i];
    const origB = orig[j];
    const segA = working[i];
    const segB = working[j];
    const vx = 0.5 * (origA.x1 + origB.x0);
    const vy = 0.5 * (origA.y1 + origB.y0);

    const gap = Math.hypot(segA.x1 - segB.x0, segA.y1 - segB.y0);
    if (gap <= 1e-4) {
      // Snap tiny floating-point gap
      const mx = 0.5 * (segA.x1 + segB.x0);
      const my = 0.5 * (segA.y1 + segB.y0);
      segA.x1 = mx; segA.y1 = my;
      segB.x0 = mx; segB.y0 = my;
      continue;
    }

    const t0 = segTangentAt(origA, true);
    const t1 = segTangentAt(origB, false);
    const turn = t0[0] * t1[1] - t0[1] * t1[0];
    const dot = t0[0] * t1[0] + t0[1] * t1[1];

    if (turn * airSign < -1e-5 || (Math.abs(turn) <= 1e-5 && dot < -0.5)) {
      // Convex corner (turning away from air): insert exact roll-around circular arc centered at V
      const ccw = Math.abs(turn) > 1e-5 ? (turn > 0) : (airSign < 0);
      cornerInserts[i] = {
        kind: 'arc',
        x0: segA.x1, y0: segA.y1,
        x1: segB.x0, y1: segB.y0,
        cx: vx, cy: vy,
        r: delta,
        ccw,
      };
    } else if (turn * airSign > 1e-5) {
      // Concave corner (turning toward air): trim both segments at their intersection
      const inter = intersectGeomSegs(segA, segB, [vx, vy]);
      if (inter) {
        segA.x1 = inter[0]; segA.y1 = inter[1];
        segB.x0 = inter[0]; segB.y0 = inter[1];
      } else {
        analyticalOk = false;
        break;
      }
    } else {
      // Nearly collinear with small offset step: connect with a short line
      cornerInserts[i] = {kind: 'line', x0: segA.x1, y0: segA.y1, x1: segB.x0, y1: segB.y0};
    }
  }

  // Verify no segment inverted or vanished during trimming
  if (analyticalOk) {
    for (let i = 0; i < n; i++) {
      const s = working[i];
      if (segLength(s) < 1e-4) {
        analyticalOk = false;
        break;
      }
      if (s.kind == 'line') {
        const o = orig[i];
        if (o.kind == 'line') {
          const dot = (s.x1 - s.x0) * (o.x1 - o.x0) + (s.y1 - s.y0) * (o.y1 - o.y0);
          if (dot <= 0) {
            analyticalOk = false;
            break;
          }
        }
      } else if (!s.full) {
        const o = orig[i];
        if (o.kind == 'arc' && !o.full) {
          const newSw = arcSweep(Math.atan2(s.y0 - s.cy, s.x0 - s.cx), Math.atan2(s.y1 - s.cy, s.x1 - s.cx), s.ccw);
          const origSw = arcSweep(Math.atan2(o.y0 - o.cy, o.x0 - o.cx), Math.atan2(o.y1 - o.cy, o.x1 - o.cx), o.ccw);
          if (newSw > origSw + 0.05) {
            analyticalOk = false;
            break;
          }
        }
      }
    }
  }

  if (!analyticalOk) {
    if (chain.isClosed) {
      return offsetClosedLoopViaClipper(wasm, orig, delta, airSign);
    }
    // Open chain fallback: bridge adjacent offset segments directly without inversion
    const rawOff = (offSegs as GeomSeg[]).map(s => ({...s}));
    const bridged: GeomSeg[] = [rawOff[0]];
    for (let i = 1; i < rawOff.length; i++) {
      const prev = bridged[bridged.length - 1];
      const cur = rawOff[i];
      if (Math.hypot(prev.x1 - cur.x0, prev.y1 - cur.y0) > 1e-4) {
        bridged.push({kind: 'line', x0: prev.x1, y0: prev.y1, x1: cur.x0, y1: cur.y0});
      }
      bridged.push(cur);
    }
    return [bridged];
  }

  const out: GeomSeg[] = [];
  for (let i = 0; i < n; i++) {
    out.push(working[i]);
    if (i < joinCount && cornerInserts[i]) {
      out.push(cornerInserts[i]!);
    }
  }
  return [out];
}

// ------------------------------------------------------------------ Collision check

function checkPathCollisions(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  slices: SliceCache,
  tool: CamGenerateToolPayload,
  tanHalf: number,
  chain: EdgeChain,
  paths: GeomSeg[][],
): string | null {
  const rTool = tool.diameterMm / 2;
  const rShank = (tool.shankDiameterMm != undefined && tool.shankDiameterMm > 0)
    ? tool.shankDiameterMm / 2
    : rTool;
  const coneHeight = rTool / tanHalf;
  const zMaxModel = setup.workModelBounds.max[2];
  const zTop = chain.zTop;
  const zCut = chain.zCut;
  const fluteTopZ = zCut + Math.max(coneHeight, tool.fluteLengthMm ?? coneHeight);

  const samplePts: Pt2[] = [];
  for (const p of paths) {
    samplePts.push(...sampleSegs(p, 0.5));
  }
  if (samplePts.length == 0) return null;

  // 1. Check raised walls / overhangs strictly above chamfer top Z
  if (zMaxModel > zTop + 0.08) {
    const zConeTop = Math.min(zMaxModel, zCut + coneHeight);
    // Check along the expanding cone above zTop
    if (zConeTop > zTop + 0.08) {
      const span = zConeTop - (zTop + 0.06);
      const steps = Math.max(1, Math.min(6, Math.ceil(span / 1.5)));
      for (let k = 1; k <= steps; k++) {
        const zs = zTop + 0.06 + (span * k) / steps;
        const rAtZ = Math.min(rTool, (zs - zCut) * tanHalf) - COLLISION_TOL;
        if (rAtZ <= 0.02) continue;
        const polys = slices.at(zs);
        if (polys.length == 0) continue;
        for (const [px, py] of samplePts) {
          if (pointInPolys(px, py, polys) || distPointToPolys(px, py, polys) < rAtZ) {
            return `Chamfer path at Z${zCut.toFixed(3)} collides with raised geometry at Z${zs.toFixed(2)} (tool radius ${rTool.toFixed(2)} mm does not clear adjacent walls/overhangs).`;
          }
        }
      }
    }

    // Check full overhang shadow above cone top up to model top (flute band at rTool, shank band at rShank)
    if (zMaxModel > zConeTop + 0.08) {
      const bands: Array<{ lo: number, hi: number, r: number }> = [];
      if (fluteTopZ > zConeTop + 0.08 && fluteTopZ < zMaxModel - 0.04 && Math.abs(rShank - rTool) > 0.01) {
        bands.push({lo: zConeTop + 0.04, hi: Math.min(fluteTopZ, zMaxModel + 0.05), r: rTool - COLLISION_TOL});
        bands.push({lo: fluteTopZ + 0.04, hi: zMaxModel + 0.05, r: rShank - COLLISION_TOL});
      } else {
        const rBand = (zConeTop + 0.04 >= fluteTopZ ? rShank : rTool) - COLLISION_TOL;
        bands.push({lo: zConeTop + 0.04, hi: zMaxModel + 0.05, r: rBand});
      }
      for (const band of bands) {
        if (band.hi <= band.lo + 0.02 || band.r <= 0.02) continue;
        const overhangCs = overhangShadowCrossSection(wasm, model, setup, band.lo, band.hi);
        try {
          if (!overhangCs.isEmpty()) {
            const overhangPolys = crossSectionToPolys(overhangCs);
            for (const [px, py] of samplePts) {
              if (pointInPolys(px, py, overhangPolys) || distPointToPolys(px, py, overhangPolys) < band.r) {
                return `Chamfer path at Z${zCut.toFixed(3)} collides with raised walls/overhangs above Z${band.lo.toFixed(2)}.`;
              }
            }
          }
        } finally {
          overhangCs.delete();
        }
      }
    }
  }

  // 2. Check tip does not plunge deep inside solid material at zCut (e.g., hitting a floor or opposite wall)
  if (chain.radialOffset > 0.02) {
    const zTipProbe = zCut + 0.02;
    if (zTipProbe > setup.workModelBounds.min[2] + 0.02) {
      const tipPolys = slices.at(zTipProbe);
      if (tipPolys.length > 0) {
        for (const [px, py] of samplePts) {
          if (pointInPolys(px, py, tipPolys) && distPointToPolys(px, py, tipPolys) > 0.08) {
            return `Chamfer tool tip at Z${zCut.toFixed(3)} collides with solid geometry below the edge (check extraDepthMm or nearby floor/wall).`;
          }
        }
      }
    }
  }

  return null;
}

// ------------------------------------------------------------------ G-code emission

function computeZPasses(zStart: number, zCut: number, stepdown?: number): number[] {
  if (!stepdown || stepdown <= 0 || zStart - zCut <= stepdown + 1e-6) {
    return [zCut];
  }
  const passes: number[] = [];
  const total = zStart - zCut;
  const count = Math.ceil(total / stepdown);
  for (let i = 1; i <= count; i++) {
    const z = i == count ? zCut : Math.max(zCut, zStart - i * stepdown);
    passes.push(z);
  }
  return passes;
}

function emitArcOrLine(
  lines: string[],
  curX: number,
  curY: number,
  seg: Extract<GeomSeg, { kind: 'arc' }>,
  z: number,
  feed: number,
): { x: number, y: number } {
  const x0r = round3(curX);
  const y0r = round3(curY);
  const x1r = seg.full ? x0r : round3(seg.x1);
  const y1r = seg.full ? y0r : round3(seg.y1);

  if (!seg.full) {
    const chord = Math.hypot(x1r - x0r, y1r - y0r);
    if (chord < 0.004 || seg.r < 0.02) {
      if (chord >= 0.001) {
        lines.push(`G1 X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(z)} F${fmt(feed)}`);
      }
      return {x: x1r, y: y1r};
    }
  }

  let ir = round3(seg.cx - x0r);
  let jr = round3(seg.cy - y0r);
  const rStart = Math.hypot(ir, jr);
  const rEnd = Math.hypot(x1r - (x0r + ir), y1r - (y0r + jr));

  if (!seg.full && (rStart < 0.015 || Math.abs(rEnd - rStart) > 0.003)) {
    // Re-project center onto perpendicular bisector of rounded endpoints so FluidNC arc error is ~0
    const mx = 0.5 * (x0r + x1r);
    const my = 0.5 * (y0r + y1r);
    const dx = x1r - x0r, dy = y1r - y0r;
    const ch = Math.hypot(dx, dy);
    if (ch > 1e-4) {
      const px = -dy / ch, py = dx / ch;
      const proj = (seg.cx - mx) * px + (seg.cy - my) * py;
      const ncx = mx + proj * px;
      const ncy = my + proj * py;
      const nir = round3(ncx - x0r);
      const njr = round3(ncy - y0r);
      const nr0 = Math.hypot(nir, njr);
      const nr1 = Math.hypot(x1r - (x0r + nir), y1r - (y0r + njr));
      if (nr0 >= 0.015 && Math.abs(nr1 - nr0) <= 0.003) {
        ir = nir;
        jr = njr;
      } else {
        lines.push(`G1 X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(z)} F${fmt(feed)}`);
        return {x: x1r, y: y1r};
      }
    }
  }

  const g = seg.ccw ? 'G3' : 'G2';
  lines.push(`${g} X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(z)} I${fmt(ir)} J${fmt(jr)} F${fmt(feed)}`);
  return {x: x1r, y: y1r};
}

function emitPathGcode(
  lines: string[],
  segs: GeomSeg[],
  isClosed: boolean,
  zPasses: number[],
  clearanceZ: number,
  safeZ: number,
  horizFeed: number,
  vertFeed: number,
): void {
  if (segs.length == 0) return;
  const startX = round3(segs[0].x0);
  const startY = round3(segs[0].y0);

  lines.push(`G0 X${fmt(startX)} Y${fmt(startY)}`);
  lines.push(`G0 Z${fmt(safeZ)}`);

  for (let pIdx = 0; pIdx < zPasses.length; pIdx++) {
    const zPass = zPasses[pIdx];
    if (pIdx > 0 && !isClosed) {
      lines.push(`G0 Z${fmt(clearanceZ)}`);
      lines.push(`G0 X${fmt(startX)} Y${fmt(startY)}`);
      lines.push(`G0 Z${fmt(safeZ)}`);
    }
    lines.push(`G1 Z${fmt(zPass)} F${fmt(vertFeed)}`);
    let curX = startX;
    let curY = startY;

    for (const s of segs) {
      if (s.kind == 'line') {
        const nx = round3(s.x1);
        const ny = round3(s.y1);
        if (Math.hypot(nx - curX, ny - curY) >= 0.001) {
          lines.push(`G1 X${fmt(nx)} Y${fmt(ny)} Z${fmt(zPass)} F${fmt(horizFeed)}`);
          curX = nx;
          curY = ny;
        }
      } else {
        const end = emitArcOrLine(lines, curX, curY, s, zPass, horizFeed);
        curX = end.x;
        curY = end.y;
      }
    }
  }

  lines.push(`G0 Z${fmt(clearanceZ)}`);
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native TypeScript/WASM chamfer G-code (`[R131]`, `[E68]`) for sharp convex top edges,
 * horizontal/vertical faces, and modelled planar/conical chamfer faces.
 */
export async function generateNativeChamfer(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;

  // 1. Tool validation
  if (!tool || !isFinite(tool.diameterMm) || tool.diameterMm <= 0) {
    return fail(op, `Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const toolType = String(tool.type || '').toUpperCase();
  if (!CHAMFER_TOOL_TYPES.has(toolType)) {
    return fail(
      op,
      `Chamfer needs a chamfer, V-bit, spot drill or countersink tool; T${tool.number} (${tool.name}) is ${toolType || 'unknown'}.`,
    );
  }

  let angle: number;
  if (tool.tipAngleDeg != undefined) {
    const a = Number(tool.tipAngleDeg);
    if (!isFinite(a) || a <= 1.0 || a >= 179.0) {
      return fail(op, `T${tool.number} (${tool.name}) has invalid tip angle ${tool.tipAngleDeg}°: must be between 1° and 179°.`);
    }
    angle = a;
  } else if (toolType == 'V') {
    return fail(op, `T${tool.number} (${tool.name}) has no tip angle: set tipAngleDeg in the tool table.`);
  } else {
    angle = CHAMFER_DEFAULT_ANGLE;
  }

  const halfAngle = (angle / 2) * (Math.PI / 180);
  const tanHalf = Math.tan(halfAngle);
  const rTool = tool.diameterMm / 2;
  const extra = op.extraDepthMm == undefined ? CHAMFER_DEFAULT_EXTRA : Math.max(0, Number(op.extraDepthMm));
  const width = op.chamferWidthMm != undefined && Number(op.chamferWidthMm) > 0
    ? Number(op.chamferWidthMm)
    : undefined;
  const stepdown = op.stepdownMm != undefined && Number(op.stepdownMm) > 0
    ? Number(op.stepdownMm)
    : undefined;
  const wantSide: 'right' | 'left' = String(op.cutDirection || 'climb').toLowerCase() == 'conventional' ? 'left' : 'right';
  const airSign: 1 | -1 = wantSide == 'right' ? 1 : -1;

  // 2. Build work-coordinate topology
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);
  const slices = new SliceCache(model, setup);
  const workModelMaxZ = setup.workModelBounds.max[2];

  // 3. Resolve targets (explicit edges, horizontal/wall faces, modelled chamfer faces)
  const sharpEdges: Array<{ edge: WorkEdgeInfo, sideHeight: number }> = [];
  const sharpSeen = new Set<number>();
  const chamferFaces: ChamferFaceInfo[] = [];

  if (op.edgeFaces && op.edgeFaces.length > 0) {
    const resolved = resolveOpEdges(workEdges, op.edgeFaces);
    if (resolved.length == 0) {
      return fail(op, 'None of the targeted edges were found in the model.');
    }
    for (const e of resolved) {
      const chk = checkConvexTopEdge(e, workFaces, slices, workModelMaxZ);
      if (!chk.ok) {
        return fail(
          op,
          `The edge at Z${e.bounds.max[2].toFixed(3)} is not a convex top edge a chamfer tool can reach from above (pick the top edge of a wall, pocket or hole).`,
        );
      }
      if (!sharpSeen.has(e.id)) {
        sharpSeen.add(e.id);
        sharpEdges.push({edge: e, sideHeight: chk.sideHeight});
      }
    }
  }

  for (const fid of op.faceIds || []) {
    const face = workFaces[fid - 1];
    if (!face) {
      return fail(op, `Face #${fid} not found in the model.`);
    }
    const chInfo = analyzeChamferFace(face, workEdges, workFaces, setup);
    if (chInfo) {
      if (Math.abs(chInfo.angleDeg - angle) > CHAMFER_ANGLE_TOL) {
        return fail(
          op,
          `Chamfer face #${fid} needs a ${chInfo.angleDeg.toFixed(1)}° tool; T${tool.number} (${tool.name}) is ${angle.toFixed(1)}°.`,
        );
      }
      if (chInfo.bottomEdges.length == 0) {
        return fail(op, `Chamfer face #${fid} has no horizontal bottom edge.`);
      }
      // Concave bevel check: refuse if any face sharing a top horizontal edge rises above zTop
      for (const te of chInfo.topEdges) {
        for (const adjId of te.faceIds) {
          if (adjId == fid) continue;
          const adj = workFaces[adjId - 1];
          if (adj && adj.bounds.max[2] > chInfo.zTop + 1e-3) {
            return fail(
              op,
              `Chamfer face #${fid} is a concave bevel under a wall (face #${adjId} rises above it): a chamfer tool cannot cut it from above.`,
            );
          }
        }
      }
      chamferFaces.push(chInfo);
      continue;
    }

    let candidateEdges: WorkEdgeInfo[] = [];
    if (isHorizontalPlane(face, +1)) {
      candidateEdges = face.edgeIds.map(id => workEdges[id - 1]).filter(Boolean);
    } else if (isVerticalWall(face)) {
      candidateEdges = face.edgeIds
        .map(id => workEdges[id - 1])
        .filter(e => e && Math.abs(e.bounds.min[2] - face.bounds.max[2]) < 0.05);
    } else {
      return fail(
        op,
        `Face #${fid} cannot be chamfered: target top edges, a horizontal face, a wall, or a planar or conical chamfer face.`,
      );
    }

    const tops: Array<{ edge: WorkEdgeInfo, sideHeight: number }> = [];
    for (const e of candidateEdges) {
      const chk = checkConvexTopEdge(e, workFaces, slices, workModelMaxZ);
      if (chk.ok) tops.push({edge: e, sideHeight: chk.sideHeight});
    }
    if (tops.length == 0) {
      return fail(op, `Face #${fid} has no convex top edges to chamfer.`);
    }
    for (const t of tops) {
      if (!sharpSeen.has(t.edge.id)) {
        sharpSeen.add(t.edge.id);
        sharpEdges.push(t);
      }
    }
  }

  if (sharpEdges.length == 0 && chamferFaces.length == 0) {
    return fail(op, 'Chamfer operation requires target edge(s) or face(s).');
  }
  if (sharpEdges.length > 0 && width == undefined) {
    return fail(op, 'Chamfering edges needs chamferWidthMm (or target a chamfer face of the model to use its width).');
  }

  // 4. Validate cutting radius against cone geometry
  const radiusChecks: Array<{ wTop: number, x: number }> = [];
  if (sharpEdges.length > 0) {
    radiusChecks.push({wTop: width!, x: extra});
  }
  for (const cf of chamferFaces) {
    radiusChecks.push({wTop: width ?? cf.w, x: cf.onFloor ? 0 : extra});
  }
  for (const {wTop, x} of radiusChecks) {
    const need = wTop + x * tanHalf;
    if (need > rTool + 1e-6) {
      return fail(
        op,
        `Chamfer width ${wTop.toFixed(3)} mm with ${x.toFixed(3)} mm extra depth needs a cutting radius of ${need.toFixed(3)} mm; T${tool.number} (${tool.name}) reaches ${rTool.toFixed(3)} mm.`,
      );
    }
  }

  // 5. Build TargetEdgeItem list with exact zCut and radialOffset
  const targetItems: TargetEdgeItem[] = [];
  if (sharpEdges.length > 0) {
    const w = width!;
    const hCut = w / tanHalf;
    const radOff = extra * tanHalf;
    for (const {edge, sideHeight} of sharpEdges) {
      const zEdge = 0.5 * (edge.bounds.min[2] + edge.bounds.max[2]);
      targetItems.push({
        edge,
        zEdge,
        zTop: zEdge,
        zCut: zEdge - hCut - extra,
        radialOffset: radOff,
        onFace: false,
        hFace: hCut,
        sideHeight,
      });
    }
  }

  for (const cf of chamferFaces) {
    const wTarget = width ?? cf.w;
    const xFace = cf.onFloor ? 0 : extra;
    const dw = wTarget - cf.w;
    const zCut = cf.zBot - dw / tanHalf - xFace;
    const radOff = xFace * tanHalf;
    for (const be of cf.bottomEdges) {
      targetItems.push({
        edge: be,
        zEdge: cf.zBot,
        zTop: cf.zTop,
        zCut,
        radialOffset: radOff,
        onFace: true,
        hFace: cf.h,
        sideHeight: cf.h,
        faceId: cf.faceId,
        planarAirNormal: cf.planarAirNormal,
      });
    }
  }

  // 6. Chain connected edges into continuous closed loops and open chains
  const chains = chainTargetEdges(targetItems);
  if (chains.length == 0) {
    return fail(op, 'No valid chamfer edge chains could be constructed.');
  }

  // Sort chains top-down by Z, then deterministic spatial order
  chains.sort((a, b) => (b.zEdge - a.zEdge) || (a.segs[0].x0 - b.segs[0].x0) || (a.segs[0].y0 - b.segs[0].y0));

  // 7. Load manifold-3d WASM (used for Clipper2 fallback offsetting and overhang collision checks)
  const wasm = await loadManifold();

  // 8. Orient each chain for climb/conventional, offset onto air side, and check collisions
  const stockTop = setup.workStockBounds.max[2];
  const clearanceZ = stockTop + 5.0;
  const safeZ = stockTop + 2.0;
  const horizFeed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0 ? op.feedMmPerMin : 600;
  const vertFeed = Math.max(horizFeed / 3, 50);
  const spindleRpm = op.spindleRpm != undefined && op.spindleRpm > 0 ? Math.round(op.spindleRpm) : 12000;

  const gcodeLines: string[] = [`G0 Z${fmt(clearanceZ)}`];
  let deepestZ = Infinity;
  let emittedChains = 0;

  for (const chain of chains) {
    const solidSide = detectSolidSide(chain, slices, tanHalf, workFaces);
    if (!solidSide) {
      return fail(
        op,
        `Could not find the open side of the chamfer edges at Z${chain.zEdge.toFixed(3)} (is the edge between a top face and a wall?).`,
      );
    }
    if (solidSide !== wantSide) {
      chain.segs = reverseSegs(chain.segs);
    }

    const offsetPaths = offsetChainToPaths(wasm, chain, airSign);
    if (offsetPaths.length == 0) {
      return fail(
        op,
        `Chamfer offset (${chain.radialOffset.toFixed(3)} mm) collapsed the feature at Z${chain.zEdge.toFixed(3)} (feature is too small for extraDepthMm).`,
      );
    }

    const collisionErr = checkPathCollisions(wasm, model, setup, slices, tool, tanHalf, chain, offsetPaths);
    if (collisionErr) {
      return fail(op, collisionErr);
    }

    const zPasses = computeZPasses(chain.zTop, chain.zCut, stepdown);
    if (chain.zCut < deepestZ) deepestZ = chain.zCut;

    for (const pathSegs of offsetPaths) {
      emitPathGcode(gcodeLines, pathSegs, chain.isClosed, zPasses, clearanceZ, safeZ, horizFeed, vertFeed);
      emittedChains++;
    }
  }

  const widths: string[] = [];
  if (sharpEdges.length > 0) {
    widths.push(`${width!.toFixed(3)} mm`);
  }
  for (const cf of chamferFaces) {
    const wt = width ?? cf.w;
    const diffNote = Math.abs(wt - cf.w) > CHAMFER_WIDTH_TOL ? ` is ${cf.w.toFixed(3)} mm)` : ')';
    widths.push(`${wt.toFixed(3)} mm (face #${cf.faceId}${diffNote}`);
  }

  const message = `Chamfer ${widths.join(', ')} with a ${angle}° tool, ${emittedChains} edge chain(s)` +
    (isFinite(deepestZ) ? `, deepest Z${deepestZ.toFixed(3)}` : '');

  // Verification metadata like touchnc_cam.py's `_chamferDesign` / `_targets` / `_coneFineMm` ([R131]):
  // sharp edges are chamfered by design (the gouge check removes the wedges), leftover is measured
  // on the modelled chamfer faces, and the cone is sliced finely within the chamfer's own depth.
  const coneDepths = [
    ...(sharpEdges.length > 0 ? [width! / tanHalf + extra] : []),
    ...chamferFaces.map(cf => cf.h + ((width ?? cf.w) - cf.w) / tanHalf + (cf.onFloor ? 0 : extra)),
  ];
  const verify: NativeVerifyMeta = {
    targets: chamferFaces.map(cf => cf.faceId),
    coneFineMm: Math.min(2.0, Math.max(...coneDepths) + 0.05),
    ...(sharpEdges.length > 0
      ? {chamferDesign: [{edgeIds: sharpEdges.map(s => s.edge.id), widthMm: width!, depthMm: width! / tanHalf}]}
      : {}),
  };

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `Chamfer ${op.id}`,
    type: 'chamfer',
    toolNumber: tool.number,
    spindleRpm,
    gcodeLines,
    moves: countMotionMoves(gcodeLines),
    cycleTime: estimateLinesCycleTime(gcodeLines),
    message,
    verify,
  };
  return res;
}
