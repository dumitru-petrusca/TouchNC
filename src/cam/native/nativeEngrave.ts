import type {CamGenerateOpPayload} from '../camGenerator';
import {
  assembleNativeProgram,
  countMotionMoves,
  estimateLinesCycleTime,
  fitArcs2D,
  fmt,
  getWorkEdges,
  getWorkFaces,
  isHorizontalEdge,
  isVerticalHoleAxis,
  NativeOpFailure,
  NativeOpInput,
  NativeOpResult,
  NativeOpSuccess,
  Pt2,
  Pt3,
  resolveOpEdges,
  WorkEdgeInfo,
} from './nativeCamCommon';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

export {assembleNativeProgram};

const ENGRAVE_ALLOWED_TOOL_TYPES = new Set([
  '',
  'ENGRAVER',
  'V',
  'CHAMFER',
  'SPOT_DRILL',
  'BALL',
  'FLAT',
  'TAPER_BALL',
  'TAPER_FLAT',
]);

const ENGRAVE_POINTED_TOOL_TYPES = new Set([
  'ENGRAVER',
  'V',
  'CHAMFER',
  'SPOT_DRILL',
]);

const ENGRAVE_DEFAULT_DEPTH_MM = 0.2;
const ENGRAVE_MAX_DEPTH_MM = 50.0;
const ENGRAVE_DEFAULT_FEED = 300;
const ENGRAVE_DEFAULT_RPM = 12000;
const CHAIN_TOL = 0.02; // mm

type EngraveSeg =
  | {
      kind: 'line'
      x0: number
      y0: number
      z0: number
      x1: number
      y1: number
      z1: number
    }
  | {
      kind: 'arc'
      x0: number
      y0: number
      z0: number
      x1: number
      y1: number
      z1: number
      cx: number
      cy: number
      r: number
      ccw: boolean
      full?: boolean
    };

interface EngraveChain {
  segs: EngraveSeg[]
  isClosed: boolean
  maxZ: number
  minZ: number
}

// ------------------------------------------------------------------ Helpers

function fail(op: CamGenerateOpPayload, error: string): NativeOpFailure {
  return {
    ok: false,
    opId: op.id,
    name: op.name || `Engrave ${op.id}`,
    type: op.type || 'engrave',
    error,
  };
}

function round3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return Math.abs(r) < 5e-4 ? 0 : r;
}

function dist3(a: Readonly<Pt3>, b: Readonly<Pt3>): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function ccwSweep(a0: number, a1: number): number {
  let d = a1 - a0;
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

function reverseSeg(s: EngraveSeg): EngraveSeg {
  if (s.kind == 'line') {
    return {
      kind: 'line',
      x0: s.x1, y0: s.y1, z0: s.z1,
      x1: s.x0, y1: s.y0, z1: s.z0,
    };
  }
  return {
    kind: 'arc',
    x0: s.x1, y0: s.y1, z0: s.z1,
    x1: s.x0, y1: s.y0, z1: s.z0,
    cx: s.cx, cy: s.cy, r: s.r,
    ccw: !s.ccw,
    full: s.full,
  };
}

function reverseSegs(segs: EngraveSeg[]): EngraveSeg[] {
  return segs.slice().reverse().map(reverseSeg);
}

function segTangentXY(s: EngraveSeg, atEnd: boolean): Pt2 {
  if (s.kind == 'line') {
    const dx = s.x1 - s.x0;
    const dy = s.y1 - s.y0;
    const len = Math.hypot(dx, dy);
    return len > 1e-12 ? [dx / len, dy / len] : [1, 0];
  }
  const px = atEnd ? s.x1 : s.x0;
  const py = atEnd ? s.y1 : s.y0;
  const a = Math.atan2(py - s.cy, px - s.cx);
  return s.ccw ? [-Math.sin(a), Math.cos(a)] : [Math.sin(a), -Math.cos(a)];
}

// ------------------------------------------------------------------ Edge -> EngraveSeg[] conversion

function isHorizontalCircularEdge(edge: WorkEdgeInfo): boolean {
  if (edge.kind != 'circular' || !edge.center || !edge.radius || edge.radius <= 1e-4) {
    return false;
  }
  if (!isHorizontalEdge(edge)) return false;
  if (edge.axis && !isVerticalHoleAxis(edge.axis)) return false;
  return true;
}

function edgeToEngraveSegs(edge: WorkEdgeInfo): EngraveSeg[] {
  // 1. Horizontal circular arc / full circle -> exact G2/G3 arc segment
  if (isHorizontalCircularEdge(edge)) {
    const z = 0.5 * (edge.bounds.min[2] + edge.bounds.max[2]);
    let cx = edge.center![0];
    let cy = edge.center![1];
    let r = edge.radius!;

    if (edge.closed) {
      const sx = cx + r;
      const sy = cy;
      return [{
        kind: 'arc',
        x0: sx, y0: sy, z0: z,
        x1: sx, y1: sy, z1: z,
        cx, cy, r,
        ccw: true,
        full: true,
      }];
    }

    const x0 = edge.start[0], y0 = edge.start[1];
    const x1 = edge.end[0], y1 = edge.end[1];
    if (Math.hypot(x1 - x0, y1 - y0) < 1e-4) {
      const sx = cx + r;
      const sy = cy;
      return [{
        kind: 'arc',
        x0: sx, y0: sy, z0: z,
        x1: sx, y1: sy, z1: z,
        cx, cy, r,
        ccw: true,
        full: true,
      }];
    }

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

    return [{
      kind: 'arc',
      x0, y0, z0: z,
      x1, y1, z1: z,
      cx, cy, r,
      ccw,
    }];
  }

  // 2. Straight edge (horizontal or 3D sloped)
  if (edge.kind == 'straight') {
    const [x0, y0, z0] = edge.start;
    const [x1, y1, z1] = edge.end;
    // Skip purely vertical or degenerate zero-XY edges
    if (Math.hypot(x1 - x0, y1 - y0) < 1e-4) return [];
    return [{kind: 'line', x0, y0, z0, x1, y1, z1}];
  }

  // 3. Horizontal curved edge: fit 2D arcs where circular, otherwise polyline lines
  if (isHorizontalEdge(edge)) {
    const z = 0.5 * (edge.bounds.min[2] + edge.bounds.max[2]);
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
    const fitted = fitArcs2D(pts2, edge.closed, 0.015);
    return fitted.map<EngraveSeg>(s =>
      s.kind == 'line'
        ? {kind: 'line', x0: s.x0, y0: s.y0, z0: z, x1: s.x1, y1: s.y1, z1: z}
        : {kind: 'arc', x0: s.x0, y0: s.y0, z0: z, x1: s.x1, y1: s.y1, z1: z, cx: s.cx, cy: s.cy, r: s.r, ccw: s.ccw},
    );
  }

  // 4. 3D sloped / non-horizontal curved edge: follow actual 3D polyline vertices
  const rawPts: Pt3[] = edge.points.length >= 2 ? edge.points : [edge.start, edge.end];
  const pts3: Pt3[] = [];
  for (const p of rawPts) {
    if (pts3.length == 0 || dist3(p, pts3[pts3.length - 1]) > 1e-4) {
      pts3.push(p);
    }
  }
  if (pts3.length < 2) return [];

  // Check total XY extent so purely vertical edges are ignored
  let xySpan = 0;
  for (let i = 1; i < pts3.length; i++) {
    xySpan += Math.hypot(pts3[i][0] - pts3[i - 1][0], pts3[i][1] - pts3[i - 1][1]);
  }
  if (xySpan < 1e-4) return [];

  const segs: EngraveSeg[] = [];
  for (let i = 0; i < pts3.length - 1; i++) {
    const a = pts3[i];
    const b = pts3[i + 1];
    if (dist3(a, b) > 1e-4) {
      segs.push({kind: 'line', x0: a[0], y0: a[1], z0: a[2], x1: b[0], y1: b[1], z1: b[2]});
    }
  }
  if (edge.closed && pts3.length >= 3) {
    const last = pts3[pts3.length - 1];
    const first = pts3[0];
    if (dist3(last, first) > 1e-4) {
      segs.push({kind: 'line', x0: last[0], y0: last[1], z0: last[2], x1: first[0], y1: first[1], z1: first[2]});
    }
  }
  return segs;
}

// ------------------------------------------------------------------ 3D Edge Chaining & Ordering

function chainBoundsZ(segs: EngraveSeg[]): { minZ: number, maxZ: number } {
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const s of segs) {
    if (s.z0 < minZ) minZ = s.z0;
    if (s.z1 < minZ) minZ = s.z1;
    if (s.z0 > maxZ) maxZ = s.z0;
    if (s.z1 > maxZ) maxZ = s.z1;
  }
  return {minZ, maxZ};
}

/** Snaps tiny <= CHAIN_TOL endpoint gaps between consecutive segments without disturbing arc geometry. */
function snapChainEndpoints(segs: EngraveSeg[], isClosed: boolean): void {
  const n = segs.length;
  if (n == 0) return;
  const joinCount = isClosed ? n : n - 1;
  for (let i = 0; i < joinCount; i++) {
    const a = segs[i];
    const b = segs[(i + 1) % n];
    if (a === b) continue;
    const gap = dist3([a.x1, a.y1, a.z1], [b.x0, b.y0, b.z0]);
    if (gap <= 1e-9 || gap > CHAIN_TOL) continue;
    if (a.kind == 'line' && b.kind == 'arc') {
      a.x1 = b.x0; a.y1 = b.y0; a.z1 = b.z0;
    } else if (a.kind == 'arc' && b.kind == 'line') {
      b.x0 = a.x1; b.y0 = a.y1; b.z0 = a.z1;
    } else if (a.kind == 'line' && b.kind == 'line') {
      const mx = 0.5 * (a.x1 + b.x0);
      const my = 0.5 * (a.y1 + b.y0);
      const mz = 0.5 * (a.z1 + b.z0);
      a.x1 = mx; a.y1 = my; a.z1 = mz;
      b.x0 = mx; b.y0 = my; b.z0 = mz;
    }
  }
}

function chainEngraveEdges(edges: WorkEdgeInfo[]): EngraveChain[] {
  interface Frag {
    segs: EngraveSeg[]
    start: Pt3
    end: Pt3
    closed: boolean
  }

  const frags: Frag[] = [];
  for (const edge of edges) {
    const segs = edgeToEngraveSegs(edge);
    if (segs.length == 0) continue;
    const first = segs[0];
    const last = segs[segs.length - 1];
    const start: Pt3 = [first.x0, first.y0, first.z0];
    const end: Pt3 = [last.x1, last.y1, last.z1];
    const closed = edge.closed ||
      (segs.length == 1 && first.kind == 'arc' && !!first.full) ||
      (segs.length > 1 && dist3(start, end) <= CHAIN_TOL);
    frags.push({segs, start, end, closed});
  }

  const used = new Uint8Array(frags.length);
  const chains: EngraveChain[] = [];

  // 1. Self-closed single edges become closed chains immediately
  for (let i = 0; i < frags.length; i++) {
    if (!frags[i].closed) continue;
    used[i] = 1;
    const segs = frags[i].segs.map(s => ({...s}));
    snapChainEndpoints(segs, true);
    const {minZ, maxZ} = chainBoundsZ(segs);
    chains.push({segs, isClosed: true, minZ, maxZ});
  }

  // 2. Stitch remaining open fragments end-to-end in 3D within CHAIN_TOL
  const endpointDegree = (pt: Pt3): number => {
    let deg = 0;
    for (let i = 0; i < frags.length; i++) {
      if (used[i]) continue;
      if (dist3(frags[i].start, pt) <= CHAIN_TOL) deg++;
      if (dist3(frags[i].end, pt) <= CHAIN_TOL) deg++;
    }
    return deg;
  };

  while (true) {
    // Prefer an unused fragment with a degree-1 endpoint (true open stroke start)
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
    let chainSegs: EngraveSeg[] = flipSeed
      ? reverseSegs(frags[seed].segs)
      : frags[seed].segs.map(s => ({...s}));

    const findMatch = (pt: Pt3, refTan: Pt2, growForward: boolean): { idx: number, matchEnd: boolean } | null => {
      let bestIdx = -1;
      let bestEnd = false;
      let bestScore = -Infinity;
      for (let i = 0; i < frags.length; i++) {
        if (used[i]) continue;
        const candidates: Array<{ dist: number, matchEnd: boolean }> = [];
        const ds = dist3(frags[i].start, pt);
        if (ds <= CHAIN_TOL) candidates.push({dist: ds, matchEnd: false});
        const de = dist3(frags[i].end, pt);
        if (de <= CHAIN_TOL) candidates.push({dist: de, matchEnd: true});

        for (const c of candidates) {
          // Outgoing tangent from pt along candidate fragment
          const fragSegs = c.matchEnd ? reverseSegs(frags[i].segs) : frags[i].segs;
          const outTan = growForward
            ? segTangentXY(fragSegs[0], false)
            : segTangentXY(fragSegs[fragSegs.length - 1], true);
          const align = refTan[0] * outTan[0] + refTan[1] * outTan[1];
          // Prioritize tighter endpoint match, break ties by tangent smoothness
          const score = -c.dist * 100 + align;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
            bestEnd = c.matchEnd;
          }
        }
      }
      return bestIdx >= 0 ? {idx: bestIdx, matchEnd: bestEnd} : null;
    };

    // Grow forward
    while (true) {
      const tail = chainSegs[chainSegs.length - 1];
      const tan = segTangentXY(tail, true);
      const m = findMatch([tail.x1, tail.y1, tail.z1], tan, true);
      if (!m) break;
      used[m.idx] = 1;
      const addSegs = m.matchEnd
        ? reverseSegs(frags[m.idx].segs)
        : frags[m.idx].segs.map(s => ({...s}));
      chainSegs.push(...addSegs);
    }

    // Grow backward
    while (true) {
      const head = chainSegs[0];
      const tan = segTangentXY(head, false);
      const m = findMatch([head.x0, head.y0, head.z0], [-tan[0], -tan[1]], false);
      if (!m) break;
      used[m.idx] = 1;
      // To prepend before head.start, the added fragment's END must meet head.start
      const addSegs = m.matchEnd
        ? frags[m.idx].segs.map(s => ({...s}))
        : reverseSegs(frags[m.idx].segs);
      chainSegs = [...addSegs, ...chainSegs];
    }

    const first = chainSegs[0];
    const last = chainSegs[chainSegs.length - 1];
    const isClosed = dist3([last.x1, last.y1, last.z1], [first.x0, first.y0, first.z0]) <= CHAIN_TOL;
    snapChainEndpoints(chainSegs, isClosed);
    const {minZ, maxZ} = chainBoundsZ(chainSegs);
    chains.push({segs: chainSegs, isClosed, minZ, maxZ});
  }

  return chains;
}

/**
 * Orders separate chains by nearest-neighbor travel in XY, flipping open chains when their end
 * is closer than their start while preserving closed-loop orientation.
 */
function orderChainsNearestNeighbor(chains: EngraveChain[]): EngraveChain[] {
  if (chains.length <= 1) return chains;

  const remaining = chains.slice();
  const ordered: EngraveChain[] = [];
  let curX = 0;
  let curY = 0;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    let flipBest = false;

    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      const first = c.segs[0];
      const last = c.segs[c.segs.length - 1];
      const dStart = Math.hypot(first.x0 - curX, first.y0 - curY);
      if (dStart < bestDist - 1e-6) {
        bestDist = dStart;
        bestIdx = i;
        flipBest = false;
      }
      if (!c.isClosed) {
        const dEnd = Math.hypot(last.x1 - curX, last.y1 - curY);
        if (dEnd < bestDist - 1e-6) {
          bestDist = dEnd;
          bestIdx = i;
          flipBest = true;
        }
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0];
    if (flipBest) {
      chosen.segs = reverseSegs(chosen.segs);
    }
    ordered.push(chosen);
    const lastSeg = chosen.segs[chosen.segs.length - 1];
    curX = lastSeg.x1;
    curY = lastSeg.y1;
  }

  return ordered;
}

// ------------------------------------------------------------------ G-code emission

function emitArcOrLine(
  lines: string[],
  curX: number,
  curY: number,
  seg: Extract<EngraveSeg, { kind: 'arc' }>,
  z: number,
  feed: number,
): { x: number, y: number, z: number } {
  const x0r = round3(curX);
  const y0r = round3(curY);
  const x1r = seg.full ? x0r : round3(seg.x1);
  const y1r = seg.full ? y0r : round3(seg.y1);
  const zr = round3(z);

  if (!seg.full) {
    const chord = Math.hypot(x1r - x0r, y1r - y0r);
    if (chord < 0.004 || seg.r < 0.02) {
      if (chord >= 0.001) {
        lines.push(`G1 X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(zr)} F${fmt(feed)}`);
      }
      return {x: x1r, y: y1r, z: zr};
    }
  }

  let ir = round3(seg.cx - x0r);
  let jr = round3(seg.cy - y0r);
  const rStart = Math.hypot(ir, jr);
  const rEnd = Math.hypot(x1r - (x0r + ir), y1r - (y0r + jr));

  if (seg.full) {
    if (rStart < 0.015) {
      return {x: x0r, y: y0r, z: zr};
    }
  } else if (rStart < 0.015 || Math.abs(rEnd - rStart) > 0.003) {
    // Re-project center onto perpendicular bisector of rounded endpoints so FluidNC arc error is ~0
    const mx = 0.5 * (x0r + x1r);
    const my = 0.5 * (y0r + y1r);
    const dx = x1r - x0r;
    const dy = y1r - y0r;
    const ch = Math.hypot(dx, dy);
    if (ch > 1e-4) {
      const px = -dy / ch;
      const py = dx / ch;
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
        lines.push(`G1 X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(zr)} F${fmt(feed)}`);
        return {x: x1r, y: y1r, z: zr};
      }
    } else {
      lines.push(`G1 X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(zr)} F${fmt(feed)}`);
      return {x: x1r, y: y1r, z: zr};
    }
  }

  const g = seg.ccw ? 'G3' : 'G2';
  lines.push(`${g} X${fmt(x1r)} Y${fmt(y1r)} Z${fmt(zr)} I${fmt(ir)} J${fmt(jr)} F${fmt(feed)}`);
  return {x: x1r, y: y1r, z: zr};
}

function emitChainGcode(
  lines: string[],
  chain: EngraveChain,
  passDepths: number[],
  stockTop: number,
  safeZ: number,
  feed: number,
  plungeFeed: number,
  keepToolDown: boolean,
  alreadyAtSafeZ: boolean,
): number {
  const segs = chain.segs;
  if (segs.length == 0) return Infinity;

  const sx = round3(segs[0].x0);
  const sy = round3(segs[0].y0);
  const sz = segs[0].z0;
  const zApproach = Math.max(stockTop + 1.0, sz + 1.0);
  let deepestZ = Infinity;

  if (!alreadyAtSafeZ) {
    lines.push(`G0 Z${fmt(safeZ)}`);
  }
  lines.push(`G0 X${fmt(sx)} Y${fmt(sy)}`);
  lines.push(`G0 Z${fmt(zApproach)}`);

  for (let pIdx = 0; pIdx < passDepths.length; pIdx++) {
    const passDepth = passDepths[pIdx];
    const startCutZ = round3(sz - passDepth);

    if (pIdx > 0) {
      if (chain.isClosed && keepToolDown) {
        // Stay down on closed loop and step axially to the next pass depth
      } else {
        lines.push(`G0 Z${fmt(safeZ)}`);
        if (!chain.isClosed) {
          lines.push(`G0 X${fmt(sx)} Y${fmt(sy)}`);
        }
        lines.push(`G0 Z${fmt(zApproach)}`);
      }
    }

    lines.push(`G1 Z${fmt(startCutZ)} F${fmt(plungeFeed)}`);
    if (startCutZ < deepestZ) deepestZ = startCutZ;

    let curX = sx;
    let curY = sy;
    let curZ = startCutZ;

    for (const s of segs) {
      if (s.kind == 'line') {
        const nx = round3(s.x1);
        const ny = round3(s.y1);
        const nz = round3(s.z1 - passDepth);
        if (Math.hypot(nx - curX, ny - curY, nz - curZ) >= 0.001) {
          lines.push(`G1 X${fmt(nx)} Y${fmt(ny)} Z${fmt(nz)} F${fmt(feed)}`);
          curX = nx;
          curY = ny;
          curZ = nz;
          if (nz < deepestZ) deepestZ = nz;
        }
      } else {
        const az = round3(s.z1 - passDepth);
        const end = emitArcOrLine(lines, curX, curY, s, az, feed);
        curX = end.x;
        curY = end.y;
        curZ = end.z;
        if (curZ < deepestZ) deepestZ = curZ;
      }
    }

    // Close tiny residual rounding gap on closed chains so multi-pass keepToolDown stays aligned
    if (chain.isClosed && Math.hypot(curX - sx, curY - sy, curZ - startCutZ) >= 0.001) {
      lines.push(`G1 X${fmt(sx)} Y${fmt(sy)} Z${fmt(startCutZ)} F${fmt(feed)}`);
    }
  }

  lines.push(`G0 Z${fmt(safeZ)}`);
  return deepestZ;
}

/** Verifies every rapid move's target Z stays at or above `minRapidZ` (never sub-surface rapids). */
function verifyRapidSafety(lines: string[], minRapidZ: number): string | null {
  let z = minRapidZ + 10;
  const wordRe = /([XYZ])(-?\d+(?:\.\d+)?)/g;
  for (const raw of lines) {
    const s = raw.trim();
    const gm = /^G0?([0123])\b/.exec(s);
    if (!gm) continue;
    const code = Number(gm[1]);
    let nx: number | undefined;
    let ny: number | undefined;
    let nz: number | undefined;
    let m: RegExpExecArray | null;
    wordRe.lastIndex = 0;
    while ((m = wordRe.exec(s)) !== null) {
      if (m[1] == 'X') nx = Number(m[2]);
      else if (m[1] == 'Y') ny = Number(m[2]);
      else if (m[1] == 'Z') nz = Number(m[2]);
    }
    const nextZ = nz ?? z;
    if (code == 0) {
      const pureUp = nx == undefined && ny == undefined && nextZ >= z - 1e-6;
      if (!pureUp && nextZ < minRapidZ - 1e-4) {
        return `Internal safety check failed: rapid move "${s}" drops below safe approach Z${minRapidZ.toFixed(3)}.`;
      }
      if (pureUp && nextZ < minRapidZ - 1e-4) {
        return `Internal safety check failed: retract "${s}" ends below safe approach Z${minRapidZ.toFixed(3)}.`;
      }
    }
    z = nextZ;
  }
  return null;
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native TypeScript engraving G-code following selected 2D/3D edges or face boundary
 * outlines, chaining connected edges continuously without mid-path retracts and emitting exact
 * G2/G3 arcs for horizontal circular edges.
 */
export async function generateNativeEngrave(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;

  // 1. Tool validation
  if (!tool || !isFinite(tool.diameterMm) || tool.diameterMm <= 0) {
    return fail(op, `Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const toolType = String(tool.type || '').trim().toUpperCase();
  if (!ENGRAVE_ALLOWED_TOOL_TYPES.has(toolType)) {
    return fail(
      op,
      `Engrave cannot use ${toolType} tool T${tool.number} (${tool.name}); use an engraver, V-bit, chamfer, spot drill, ball, flat, or tapered tool.`,
    );
  }

  // 2. Depth & stepdown validation
  if (op.depthMm != undefined) {
    const rawDepth = Number(op.depthMm);
    if (!isFinite(rawDepth) || rawDepth < 0) {
      return fail(op, `Engrave depthMm (${op.depthMm}) must be non-negative.`);
    }
    if (rawDepth > ENGRAVE_MAX_DEPTH_MM) {
      return fail(
        op,
        `Engrave depthMm (${rawDepth.toFixed(3)} mm) exceeds maximum allowed engraving depth of ${ENGRAVE_MAX_DEPTH_MM} mm.`,
      );
    }
  }
  const depthMm = op.depthMm != undefined && Number(op.depthMm) > 0
    ? Number(op.depthMm)
    : ENGRAVE_DEFAULT_DEPTH_MM;

  let stepdownMm: number | undefined;
  if (op.stepdownMm != undefined) {
    const sd = Number(op.stepdownMm);
    if (!isFinite(sd) || sd < 0) {
      return fail(op, `Engrave stepdownMm (${op.stepdownMm}) must be non-negative.`);
    }
    if (sd > 0) stepdownMm = sd;
  }

  // 3. Target geometry resolution
  const workFaces = getWorkFaces(model, setup);
  const workEdges = getWorkEdges(model, setup);

  const hasEdgeFaces = Array.isArray(op.edgeFaces) && op.edgeFaces.length > 0;
  const hasFaceIds = Array.isArray(op.faceIds) && op.faceIds.length > 0;
  if (!hasEdgeFaces && !hasFaceIds) {
    return fail(op, 'Engrave operation requires target edge(s) or face(s).');
  }

  let targetEdges: WorkEdgeInfo[] = [];
  if (hasEdgeFaces) {
    targetEdges = resolveOpEdges(workEdges, op.edgeFaces);
    if (targetEdges.length == 0) {
      return fail(op, 'None of the targeted edges were found in the model.');
    }
  } else if (hasFaceIds) {
    const seen = new Set<number>();
    for (const fid of op.faceIds) {
      const face = workFaces[fid - 1];
      if (!face) {
        return fail(op, `Face #${fid} not found in the model.`);
      }
      for (const eid of face.edgeIds) {
        if (seen.has(eid)) continue;
        const edge = workEdges[eid - 1];
        if (edge) {
          seen.add(eid);
          targetEdges.push(edge);
        }
      }
    }
  }

  // 4. Chain connected edges into continuous paths and order by nearest-neighbor
  const rawChains = chainEngraveEdges(targetEdges);
  if (rawChains.length == 0) {
    return fail(op, 'No engravable edges were found in the selected geometry.');
  }
  const chains = orderChainsNearestNeighbor(rawChains);

  // 5. Axial multi-pass depths
  const nPasses = stepdownMm != undefined && stepdownMm < depthMm - 1e-6
    ? Math.ceil(depthMm / stepdownMm - 1e-9)
    : 1;
  const passDepths: number[] = [];
  for (let i = 1; i <= nPasses; i++) {
    passDepths.push(i == nPasses ? depthMm : (depthMm * i) / nPasses);
  }

  // 6. Feeds, speeds, and safe Z heights
  const feed = op.feedMmPerMin != undefined && op.feedMmPerMin > 0
    ? Number(op.feedMmPerMin)
    : ENGRAVE_DEFAULT_FEED;
  const plungeFeed = Math.max(50, Math.min(feed * 0.5, 200));
  const spindleRpm = op.spindleRpm != undefined && op.spindleRpm > 0
    ? Math.round(op.spindleRpm)
    : ENGRAVE_DEFAULT_RPM;
  const keepToolDown = op.keepToolDown !== false;

  const stockTop = setup.workStockBounds.max[2];
  const maxEdgeZ = Math.max(...chains.map(c => c.maxZ));
  const safeZ = Math.max(stockTop, maxEdgeZ) + 5.0;

  // 7. Emit G-code
  const gcodeLines: string[] = [];
  let deepestZ = Infinity;
  for (let i = 0; i < chains.length; i++) {
    const chainDeepest = emitChainGcode(
      gcodeLines,
      chains[i],
      passDepths,
      stockTop,
      safeZ,
      feed,
      plungeFeed,
      keepToolDown,
      i > 0, // previous chain ended at safeZ
    );
    if (chainDeepest < deepestZ) deepestZ = chainDeepest;
  }

  const safetyErr = verifyRapidSafety(gcodeLines, stockTop + 1.0);
  if (safetyErr) {
    return fail(op, safetyErr);
  }

  // 8. Verification metadata: engraving intentionally scores into the surface, so no leftover targets
  const isPointed = ENGRAVE_POINTED_TOOL_TYPES.has(toolType) ||
    (tool.tipAngleDeg != undefined && tool.tipAngleDeg > 0 && tool.tipAngleDeg < 180);
  const coneFineMm = isPointed ? Math.min(2.0, depthMm + 0.05) : undefined;
  const verify: NativeVerifyMeta = {
    targets: [],
    ...(coneFineMm != undefined ? {coneFineMm} : {}),
  };

  const passNote = nPasses > 1 ? ` in ${nPasses} passes` : '';
  const message = `Engrave ${chains.length} chain(s) (${targetEdges.length} edge(s)) at ${depthMm.toFixed(3)} mm depth${passNote}` +
    (isFinite(deepestZ) ? `, deepest Z${deepestZ.toFixed(3)}` : '');

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `Engrave ${op.id}`,
    type: 'engrave',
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
