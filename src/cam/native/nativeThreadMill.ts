import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  countMotionMoves,
  distPointToSegment2D,
  estimateLinesCycleTime,
  fmt,
  getWorkEdges,
  getWorkFaces,
  isCylinderClearOfMesh,
  isHorizontalEdge,
  isVerticalHoleAxis,
  offVerticalHoleReason,
  NativeOpFailure,
  NativeOpInput,
  NativeOpResult,
  NativeOpSuccess,
  pointInPolys,
  Poly2,
  resolveOpEdges,
  sliceWorkMeshAtZ,
  toWorkPoint,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

/**
 * Native TS `thread_mill` CAM operation for FluidNC: single- or multi-pass helical internal and
 * external thread milling using pure G0/G1/G2/G3 moves (no canned cycles), smooth tangential arc
 * lead-in/lead-out, C¹-continuous helical Z ramps, and internal perimeter feed-rate compensation.
 */

/** Tool types accepted for thread milling; untyped tools default to `THREAD_MILL`. */
const THREAD_MILL_TOOL_TYPES = new Set(['THREAD_MILL', 'THREAD_SP', 'THREAD_MP', 'CHAMFER', 'V', 'FLAT']);
/** ISO 60° metric thread radial height factor: H_thread = 0.6134 * pitch. */
const ISO_THREAD_HEIGHT_FACTOR = 0.6134;
/** Retract height above stock/feature top between passes and features (mm). */
const SAFE_HEIGHT_OFFSET = 3.0;
/** Clearance height at op start/end and rapid transitions (mm). */
const CLEARANCE_HEIGHT_OFFSET = 5.0;
/** Geometric matching tolerance for centres, radii and Z ranges (mm). */
const MATCH_TOL = 0.05;

type CylinderSide = 'internal' | 'external' | 'unknown';

interface ThreadFeature {
  cx: number
  cy: number
  diam: number
  zTop: number
  zBot: number
  wallIds: Set<number>
  hasWall: boolean
  wallSag: number
  // Resolved per-feature parameters populated during validation
  majorDia: number
  minorOrBoreDia: number
  hThread: number
  isMajorExplicitlyLarger: boolean
  isBlind: boolean
  zBottom: number
  entryAngle: number
  passRadii: number[]
  leadRadius: number
}

// ------------------------------------------------------------------ Numeric helpers

function round3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return Math.abs(r) < 5e-4 ? 0 : r;
}

function fmtG(v: number): string {
  return isFinite(v) ? String(Number(v.toPrecision(6))) : String(v);
}

function fmtFixed(v: number, digits: number): string {
  const s = v.toFixed(digits);
  return /^-0\.?0*$/.test(s) ? s.slice(1) : s;
}

/**
 * Centerline feed compensation for internal threads so the cutter outer periphery advances at
 * `feed` mm/min, clamped to `[0.15 * feed, feed]`. External threads run at programmed `feed`.
 */
export function threadMillCenterFeed(
  rPath: number,
  majorDia: number,
  feed: number,
  side: 'inside' | 'outside',
): number {
  if (side == 'outside') return feed;
  const majorR = majorDia / 2;
  if (!(majorR > 1e-6)) return feed;
  return Math.max(0.15 * feed, Math.min(feed, feed * (rPath / majorR)));
}

// ------------------------------------------------------------------ Model topology queries

class SliceCache {
  private readonly cache = new Map<number, Poly2[]>();

  constructor(private readonly model: StepModel, private readonly setup: CamGenerateSetupPayload) {}

  at(z: number): Poly2[] {
    const key = Math.round(z * 1e4);
    let loops = this.cache.get(key);
    if (!loops) {
      loops = sliceWorkMeshAtZ(this.model, this.setup, key / 1e4);
      this.cache.set(key, loops);
    }
    return loops;
  }
}

class ThreadModel {
  readonly faces: WorkFaceInfo[];
  readonly edges: WorkEdgeInfo[];
  readonly slices: SliceCache;
  private readonly sideCache = new Map<number, CylinderSide>();
  private readonly sagCache = new Map<number, number>();
  private readonly windingSign: number;

  constructor(readonly model: StepModel, readonly setup: CamGenerateSetupPayload) {
    this.faces = getWorkFaces(model, setup);
    this.edges = getWorkEdges(model, setup);
    this.slices = new SliceCache(model, setup);
    const [uX, uY, uZ] = setup.basis;
    const det = uX[0] * (uY[1] * uZ[2] - uY[2] * uZ[1])
      - uX[1] * (uY[0] * uZ[2] - uY[2] * uZ[0])
      + uX[2] * (uY[0] * uZ[1] - uY[1] * uZ[0]);
    this.windingSign = det < 0 ? -1 : 1;
  }

  face(id: number): WorkFaceInfo | undefined {
    return this.faces[id - 1];
  }

  isVerticalCylinder(f: WorkFaceInfo): boolean {
    return f.surfaceType == 'cylindrical' && !!f.axis && !!f.center
      && f.radius != undefined && f.radius > 0 && isVerticalHoleAxis(f.axis);
  }

  cylinderSide(f: WorkFaceInfo): CylinderSide {
    const cached = this.sideCache.get(f.id);
    if (cached) return cached;
    const side = this.computeCylinderSide(f);
    this.sideCache.set(f.id, side);
    return side;
  }

  private computeCylinderSide(f: WorkFaceInfo): CylinderSide {
    if (!this.isVerticalCylinder(f)) return 'unknown';
    const cx = f.center![0], cy = f.center![1], r = f.radius!;
    const zMid = 0.5 * (f.bounds.min[2] + f.bounds.max[2]);
    const pos = f.part.positions;
    const idx = f.part.indexBuffer;
    const first = f.raw.firstTriangle, last = f.raw.lastTriangle;
    const stride = Math.max(1, Math.floor((last - first + 1) / 16));
    const dirs: Array<[number, number]> = [];
    let vote = 0, total = 0;

    for (let t = first; t <= last; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const a = toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], this.setup);
      const b = toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], this.setup);
      const c = toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], this.setup);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const gx = (a[0] + b[0] + c[0]) / 3 - cx;
      const gy = (a[1] + b[1] + c[1]) / 3 - cy;
      const gl = Math.hypot(gx, gy);
      if (gl > 1e-9) {
        vote += (nx * gx + ny * gy) / gl;
        total += Math.hypot(nx, ny);
      }
      if ((t - first) % stride == 0 && dirs.length < 48
        && Math.min(a[2], b[2], c[2]) <= zMid + 1e-6 && Math.max(a[2], b[2], c[2]) >= zMid - 1e-6) {
        for (const p of [a, b, c]) {
          const dx = p[0] - cx, dy = p[1] - cy;
          const l = Math.hypot(dx, dy);
          if (l > 1e-9) dirs.push([dx / l, dy / l]);
        }
      }
    }

    const loops = this.slices.at(zMid);
    if (loops.length > 0 && dirs.length > 0) {
      const delta = Math.min(Math.max(0.1, 0.03 * r), 0.45 * r);
      let airInside = 0, solidInside = 0;
      for (const [ux, uy] of dirs) {
        const inSolid = pointInPolys(cx + (r - delta) * ux, cy + (r - delta) * uy, loops);
        const outSolid = pointInPolys(cx + (r + delta) * ux, cy + (r + delta) * uy, loops);
        if (!inSolid && outSolid) airInside++;
        else if (inSolid && !outSolid) solidInside++;
      }
      if (airInside > solidInside) return 'internal';
      if (solidInside > airInside) return 'external';
    }
    const normalVote = total > 1e-12 ? (-this.windingSign * vote) / total : 0;
    if (normalVote > 0.3) return 'internal';
    if (normalVote < -0.3) return 'external';
    return 'unknown';
  }

  wallSag(f: WorkFaceInfo): number {
    const cached = this.sagCache.get(f.id);
    if (cached != undefined) return cached;
    const cx = f.center![0], cy = f.center![1];
    const pos = f.part.positions;
    const idx = f.part.indexBuffer;
    let minD = Infinity;
    for (let t = f.raw.firstTriangle; t <= f.raw.lastTriangle; t++) {
      const p = [0, 1, 2].map(k => {
        const i = idx[t * 3 + k] * 3;
        return toWorkPoint([pos[i], pos[i + 1], pos[i + 2]], this.setup);
      });
      for (let k = 0; k < 3; k++) {
        const a = p[k], b = p[(k + 1) % 3];
        const d = distPointToSegment2D(cx, cy, a[0], a[1], b[0], b[1]);
        if (d < minD) minD = d;
      }
    }
    const sag = isFinite(minD) ? Math.max(0, f.radius! - minD) : 0;
    this.sagCache.set(f.id, sag);
    return sag;
  }

  siblingWalls(cx: number, cy: number, rad: number, zBot: number, zTop: number, expectedSide: CylinderSide): number[] {
    const out: number[] = [];
    for (const f of this.faces) {
      if (!this.isVerticalCylinder(f)) continue;
      if (Math.abs(f.radius! - rad) >= MATCH_TOL) continue;
      if (Math.hypot(f.center![0] - cx, f.center![1] - cy) >= MATCH_TOL) continue;
      if (f.bounds.max[2] < zBot - MATCH_TOL || f.bounds.min[2] > zTop + MATCH_TOL) continue;
      if (this.cylinderSide(f) == expectedSide) out.push(f.id);
    }
    return out;
  }

  isBossLikeRim(cx: number, cy: number, r: number, z: number): boolean {
    const loops = this.slices.at(z);
    if (loops.length == 0) return false;
    const delta = Math.min(Math.max(0.1, 0.03 * r), 0.45 * r);
    let boss = 0, other = 0;
    for (let k = 0; k < 16; k++) {
      const a = (2 * Math.PI * (k + 0.5)) / 16;
      const ux = Math.cos(a), uy = Math.sin(a);
      const inSolid = pointInPolys(cx + (r - delta) * ux, cy + (r - delta) * uy, loops);
      const outSolid = pointInPolys(cx + (r + delta) * ux, cy + (r + delta) * uy, loops);
      if (inSolid && !outSolid) boss++;
      else other++;
    }
    return boss > other;
  }
}

// ------------------------------------------------------------------ G-code emitter

/** Minimal FluidNC emitter: mm, absolute, I/J relative arc centres, `F` on every feed move. */
class ThreadEmitter {
  readonly lines: string[] = [];
  private x = NaN;
  private y = NaN;
  private z: number;

  constructor(startZ: number) {
    this.z = round3(startZ);
    this.lines.push(`G0 Z${fmt(this.z)}`);
  }

  comment(text: string) {
    this.lines.push(`(${text.replace(/[()]/g, '')})`);
  }

  rapidZ(z: number) {
    const rz = round3(z);
    if (Math.abs(rz - this.z) > 1e-4) {
      this.lines.push(`G0 Z${fmt(rz)}`);
      this.z = rz;
    }
  }

  rapidXY(x: number, y: number) {
    const rx = round3(x), ry = round3(y);
    if (!(Math.abs(rx - this.x) <= 1e-4 && Math.abs(ry - this.y) <= 1e-4)) {
      this.lines.push(`G0 X${fmt(rx)} Y${fmt(ry)}`);
      this.x = rx;
      this.y = ry;
    }
  }

  feedZ(z: number, feed: number) {
    const rz = round3(z);
    if (Math.abs(rz - this.z) > 1e-4) {
      this.lines.push(`G1 Z${fmt(rz)} F${fmt(feed)}`);
      this.z = rz;
    }
  }

  /**
   * Helical or planar `G2`/`G3` arc of at most 180° to `(x1, y1, z1)` around `(cx, cy)`.
   * Projects `(cx, cy)` onto the perpendicular bisector of the rounded chord so start and end
   * radii agree within FluidNC's arc tolerance after 3-decimal rounding.
   */
  arc(x1: number, y1: number, cx: number, cy: number, ccw: boolean, z1: number, feed: number) {
    const rx1 = round3(x1), ry1 = round3(y1), rz1 = round3(z1);
    const x0 = this.x, y0 = this.y;
    const dx = rx1 - x0, dy = ry1 - y0;
    const chord = Math.hypot(dx, dy);
    let ucx = cx, ucy = cy;
    if (chord > 1e-4) {
      const mx = 0.5 * (x0 + rx1), my = 0.5 * (y0 + ry1);
      const nx = -dy / chord, ny = dx / chord;
      const proj = (cx - mx) * nx + (cy - my) * ny;
      ucx = mx + proj * nx;
      ucy = my + proj * ny;
    }
    const ri = round3(ucx - x0), rj = round3(ucy - y0);
    const r0 = Math.hypot(ri, rj);
    const r1 = Math.hypot(rx1 - (x0 + ri), ry1 - (y0 + rj));
    const zPart = Math.abs(rz1 - this.z) > 1e-4 ? ` Z${fmt(rz1)}` : '';
    if (chord <= 1e-4 || r0 < 0.002 || Math.abs(r1 - r0) > 0.003) {
      if (chord > 1e-4 || zPart) {
        this.lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)}${zPart} F${fmt(feed)}`);
      }
    } else {
      this.lines.push(`${ccw ? 'G3' : 'G2'} X${fmt(rx1)} Y${fmt(ry1)}${zPart} I${fmt(ri)} J${fmt(rj)} F${fmt(feed)}`);
    }
    this.x = rx1;
    this.y = ry1;
    this.z = rz1;
  }
}

function nearestNeighbourOrder(features: ThreadFeature[], x0: number, y0: number): ThreadFeature[] {
  const rest = [...features];
  const out: ThreadFeature[] = [];
  let x = x0, y = y0;
  while (rest.length > 0) {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const d = Math.hypot(rest[i].cx - x, rest[i].cy - y);
      if (d < bestD - 1e-9) {
        bestD = d;
        best = i;
      }
    }
    const f = rest.splice(best, 1)[0];
    out.push(f);
    x = f.cx;
    y = f.cy;
  }
  return out;
}

/**
 * Computes the external 90° tangential arc lead-in/lead-out points for a boss at `(cx, cy)`.
 * The outward-curving quarter-circles are centred at `M = C + (rPath + rLead) * u`, keeping the
 * cutter strictly outside `rPath` everywhere except at the tangency point `P_engage`.
 */
function externalLeadGeometry(
  cx: number,
  cy: number,
  rPath: number,
  rLead: number,
  angle: number,
  mainCcw: boolean,
): {
  engage: [number, number]
  leadCenter: [number, number]
  entry: [number, number]
  exit: [number, number]
  leadCcw: boolean
} {
  const cosA = Math.cos(angle), sinA = Math.sin(angle);
  // Tangent direction along the main helix at angle `angle`
  const tx = mainCcw ? -sinA : sinA;
  const ty = mainCcw ? cosA : -cosA;
  const engage: [number, number] = [cx + rPath * cosA, cy + rPath * sinA];
  const leadCenter: [number, number] = [cx + (rPath + rLead) * cosA, cy + (rPath + rLead) * sinA];
  // Entry is 90° behind the tangent (approaches `engage` along `(tx, ty)`); exit is 90° ahead.
  const entry: [number, number] = [leadCenter[0] - rLead * tx, leadCenter[1] - rLead * ty];
  const exit: [number, number] = [leadCenter[0] + rLead * tx, leadCenter[1] + rLead * ty];
  // Outward-curving arc has opposite sense to the main circle so it meets `engage` tangentially.
  return {engage, leadCenter, entry, exit, leadCcw: !mainCcw};
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native FluidNC helical thread milling G-code (`G2`/`G3` with `Z`, no canned cycles)
 * for internal cylindrical holes (`side: 'inside'`) and external cylindrical bosses (`side: 'outside'`).
 */
export async function generateNativeThreadMill(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpFailure => ({
    ok: false,
    opId: op.id,
    name: op.name || `Thread mill ${op.id}`,
    type: op.type || 'thread_mill',
    error,
  });

  // 1. Tool & thread parameter validation
  const D = Number(tool?.diameterMm);
  if (!tool || !isFinite(D) || !(D > 0)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const toolType = String(tool.type || 'THREAD_MILL').trim().toUpperCase() || 'THREAD_MILL';
  if (!THREAD_MILL_TOOL_TYPES.has(toolType)) {
    return fail(`Thread mill needs a thread mill, chamfer, V-bit or flat cutter; T${tool.number} (${tool.name}) is ${toolType}.`);
  }
  const pitch = Number(op.threadPitchMm);
  if (!isFinite(pitch) || !(pitch > 0)) {
    return fail('Thread mill operation requires a positive threadPitchMm.');
  }

  const side: 'inside' | 'outside' = String(op.side || 'inside').toLowerCase() == 'outside' ? 'outside' : 'inside';
  const expectedCylSide: CylinderSide = side == 'outside' ? 'external' : 'internal';
  const threadHand: 'right' | 'left' = String(op.threadHand || 'right').toLowerCase() == 'left' ? 'left' : 'right';
  const threadDirection: 'bottom_up' | 'top_down' =
    String(op.threadDirection || 'bottom_up').toLowerCase() == 'top_down' ? 'top_down' : 'bottom_up';
  const isBottomUp = threadDirection == 'bottom_up';
  const isRightHand = threadHand == 'right';
  // Right-hand helix: dZ/dθ > 0 → bottom-up is CCW (G3), top-down is CW (G2).
  // Left-hand helix:  dZ/dθ < 0 → bottom-up is CW (G2),  top-down is CCW (G3).
  const ccw = isRightHand ? isBottomUp : !isBottomUp;

  const stockLeave = Math.max(0, Number(op.stockToLeaveMm) || 0);
  const depthOverride = op.depthMm != undefined && Number(op.depthMm) > 0 ? Number(op.depthMm) : undefined;
  const majorOverride = op.threadMajorDiameterMm != undefined && Number(op.threadMajorDiameterMm) > 0
    ? Number(op.threadMajorDiameterMm)
    : undefined;
  const feed = op.feedMmPerMin != undefined && Number(op.feedMmPerMin) > 0 ? Number(op.feedMmPerMin) : 400;
  const plungeFeed = Math.max(feed * 0.5, 50);
  const spindleRpm = Math.max(100, Math.round(Number(op.spindleRpm) || 12000));
  const rawStepover = op.stepoverPercent != undefined && isFinite(Number(op.stepoverPercent))
    ? Math.max(1, Math.min(100, Number(op.stepoverPercent)))
    : undefined;

  // 2. Feature extraction (vertical cylindrical faces and/or horizontal circular rim edges)
  const tm = new ThreadModel(model, setup);
  const faceIds = (op.faceIds ?? []).map(Number).filter(i => Number.isInteger(i) && i >= 1 && i <= tm.faces.length);
  const edgeObjs = resolveOpEdges(tm.edges, op.edgeFaces ?? []);
  if (faceIds.length == 0 && edgeObjs.length == 0) {
    return fail('Thread mill operation requires target cylindrical face(s) or circular rim edge(s).');
  }

  const features: ThreadFeature[] = [];
  const addFeature = (
    cx: number,
    cy: number,
    diam: number,
    zTop: number,
    zBot: number,
    wallIds: number[],
    rimSag = 0,
  ) => {
    for (const f of features) {
      if (Math.hypot(f.cx - cx, f.cy - cy) < MATCH_TOL && Math.abs(f.diam - diam) < MATCH_TOL
        && f.zTop >= zBot - MATCH_TOL && zTop >= f.zBot - MATCH_TOL) {
        f.zTop = Math.max(f.zTop, zTop);
        f.zBot = Math.min(f.zBot, zBot);
        for (const w of wallIds) f.wallIds.add(w);
        if (wallIds.length > 0) f.hasWall = true;
        return;
      }
    }
    const sibs = new Set(wallIds);
    if (wallIds.length > 0) {
      for (const s of tm.siblingWalls(cx, cy, diam / 2, zBot, zTop, expectedCylSide)) sibs.add(s);
      for (const s of sibs) {
        const wf = tm.face(s)!;
        zTop = Math.max(zTop, wf.bounds.max[2]);
        zBot = Math.min(zBot, wf.bounds.min[2]);
      }
    }
    const wallSag = sibs.size > 0
      ? Math.max(...[...sibs].map(id => tm.wallSag(tm.face(id)!)))
      : rimSag;
    features.push({
      cx, cy, diam, zTop, zBot,
      wallIds: sibs,
      hasWall: sibs.size > 0,
      wallSag,
      majorDia: 0,
      minorOrBoreDia: 0,
      hThread: 0,
      isMajorExplicitlyLarger: false,
      isBlind: false,
      zBottom: zBot,
      entryAngle: 0,
      passRadii: [],
      leadRadius: 0,
    });
  };

  for (const fid of faceIds) {
    const f = tm.face(fid)!;
    const offAxis = f.surfaceType == 'cylindrical' && f.axis ? offVerticalHoleReason(f.axis, 'thread-mill') : null;
    if (offAxis) return fail(`Face #${fid}: ${offAxis}.`);  // [R181]
    if (!tm.isVerticalCylinder(f)) {
      return fail(`Face #${fid} is not a vertical cylindrical face.`);
    }
    const cylSide = tm.cylinderSide(f);
    if (cylSide != expectedCylSide) {
      if (side == 'inside' && cylSide == 'external') {
        return fail(`Face #${fid} is an external boss; set side to "outside" for external thread milling.`);
      }
      if (side == 'outside' && cylSide == 'internal') {
        return fail(`Face #${fid} is an internal bore; set side to "inside" for internal thread milling.`);
      }
      return fail(`Face #${fid}: cannot determine whether cylinder is internal or external.`);
    }
    addFeature(f.center![0], f.center![1], 2 * f.radius!, f.bounds.max[2], f.bounds.min[2], [fid]);
  }

  for (const e of edgeObjs) {
    const offAxis = e.kind == 'circular' && e.axis ? offVerticalHoleReason(e.axis, 'thread-mill') : null;
    if (offAxis) return fail(`Edge at Z${fmtFixed(e.bounds.max[2], 3)}: ${offAxis}.`);  // [R181]
    if (!isHorizontalEdge(e) || e.kind != 'circular' || !e.center || !(e.radius! > 0)
      || !e.axis || !isVerticalHoleAxis(e.axis)) {
      return fail(`Edge at Z${fmtFixed(e.bounds.max[2], 3)} is not a horizontal circular rim.`);
    }
    const cx = e.center[0], cy = e.center[1], rad = e.radius!;
    const diam = 2 * rad;
    const ez = e.bounds.max[2];
    const matchingWalls = e.faceIds.filter(g => {
      const gf = tm.face(g);
      return !!gf && tm.isVerticalCylinder(gf) && tm.cylinderSide(gf) == expectedCylSide
        && Math.abs(gf.radius! - rad) < MATCH_TOL
        && Math.hypot(gf.center![0] - cx, gf.center![1] - cy) < MATCH_TOL;
    });
    if (matchingWalls.length > 0) {
      const zTop = Math.max(...matchingWalls.map(g => tm.face(g)!.bounds.max[2]));
      const zBot = Math.min(...matchingWalls.map(g => tm.face(g)!.bounds.min[2]));
      addFeature(cx, cy, diam, zTop, zBot, matchingWalls);
      continue;
    }
    const oppositeWalls = e.faceIds.filter(g => {
      const gf = tm.face(g);
      return !!gf && tm.isVerticalCylinder(gf) && tm.cylinderSide(gf) != expectedCylSide;
    });
    const bossLike = tm.isBossLikeRim(cx, cy, rad, ez - MATCH_TOL);
    if (side == 'inside' && (oppositeWalls.length > 0 || bossLike)) {
      return fail(`Circular edge at (${fmtFixed(cx, 2)}, ${fmtFixed(cy, 2)}) belongs to an external boss, not an internal hole.`);
    }
    if (side == 'outside' && oppositeWalls.length > 0) {
      return fail(`Circular edge at (${fmtFixed(cx, 2)}, ${fmtFixed(cy, 2)}) belongs to an internal hole, not an external boss.`);
    }
    if (depthOverride == undefined) {
      return fail(`Circular edge at (${fmtFixed(cx, 2)}, ${fmtFixed(cy, 2)}) has no cylindrical wall; specify depthMm.`);
    }
    let rimD = Infinity;
    for (let k = 1; k < e.points.length; k++) {
      const a = e.points[k - 1], b = e.points[k];
      rimD = Math.min(rimD, distPointToSegment2D(cx, cy, a[0], a[1], b[0], b[1]));
    }
    addFeature(cx, cy, diam, ez, ez - depthOverride, [], isFinite(rimD) ? Math.max(0, rad - rimD) : 0);
  }

  if (features.length == 0) {
    return fail('No vertical cylindrical holes or bosses found on the selected faces/edges.');
  }

  // 3. Per-feature geometry, fit, depth, multi-pass planning, and mesh clearance safety checks
  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  const modelBottom = setup.workModelBounds.min[2];
  const toolR = D / 2;

  for (const f of features) {
    const at = `(${fmtFixed(f.cx, 2)}, ${fmtFixed(f.cy, 2)})`;
    f.majorDia = majorOverride ?? f.diam;
    if (!(f.majorDia > 0)) {
      return fail(`Thread feature at ${at} has invalid major diameter.`);
    }

    if (side == 'inside') {
      if (majorOverride != undefined && majorOverride < f.diam - MATCH_TOL) {
        return fail(
          `Thread major diameter Ø${fmtG(majorOverride)} mm is smaller than the Ø${fmtFixed(f.diam, 2)} mm bore at ${at}.`,
        );
      }
      f.isMajorExplicitlyLarger = majorOverride != undefined && majorOverride > f.diam + 1e-4;
      const isoMinorDia = f.majorDia - 2 * ISO_THREAD_HEIGHT_FACTOR * pitch;
      f.hThread = f.isMajorExplicitlyLarger ? (f.majorDia - f.diam) / 2 : ISO_THREAD_HEIGHT_FACTOR * pitch;
      f.minorOrBoreDia = f.isMajorExplicitlyLarger ? f.diam : Math.min(f.diam, isoMinorDia);

      if (f.minorOrBoreDia <= 0.1) {
        return fail(`Thread pitch ${fmtG(pitch)} mm is too coarse for Ø${fmtFixed(f.majorDia, 2)} mm hole at ${at}.`);
      }
      if (D >= f.minorOrBoreDia - 0.1 || D >= f.majorDia - 0.1) {
        return fail(
          `Tool Ø${fmtG(D)} mm is too large for internal thread at ${at} (bore/minor Ø${fmtFixed(f.minorOrBoreDia, 2)} mm, major Ø${fmtFixed(f.majorDia, 2)} mm).`,
        );
      }
      const finalMajorR = f.majorDia / 2 - stockLeave;
      const startWallR = f.isMajorExplicitlyLarger ? f.diam / 2 : f.majorDia / 2 - f.hThread;
      if (stockLeave > 0 && finalMajorR <= startWallR + 1e-4) {
        return fail(
          `Stock to leave ${fmtG(stockLeave)} mm exceeds internal thread radial depth ${fmtFixed(f.hThread, 3)} mm at ${at}.`,
        );
      }
      const rFinal = finalMajorR - toolR;
      if (rFinal <= 0.05) {
        return fail(
          `Tool Ø${fmtG(D)} mm with ${fmtG(stockLeave)} mm stock to leave leaves insufficient helical clearance at ${at}.`,
        );
      }

      // Detect blind floor: solid material directly beneath cylinder bottom
      const rFloorProbe = Math.max(0.05, Math.min(toolR - 0.02, f.diam / 2 - 0.05));
      f.isBlind = f.hasWall && f.zBot > modelBottom + MATCH_TOL
        && !isCylinderClearOfMesh(model, setup, f.cx, f.cy, rFloorProbe, f.zBot - 0.5, f.zBot - 0.01);

      if (depthOverride != undefined) {
        f.zBottom = f.zTop - depthOverride;
        if (f.isBlind && f.zBottom < f.zBot - 0.01) {
          return fail(
            `Thread depth ${fmtG(depthOverride)} mm (Z${fmtFixed(f.zBottom, 3)}) plunges past the blind hole floor at Z${fmtFixed(f.zBot, 3)} at ${at}.`,
          );
        }
      } else {
        f.zBottom = f.isBlind ? f.zBot + 0.5 * pitch : f.zBot;
      }

      if (f.zTop <= f.zBottom + 1e-4) {
        return fail(
          `Internal thread at ${at} has non-positive depth (top Z${fmtFixed(f.zTop, 3)}, bottom Z${fmtFixed(f.zBottom, 3)}).`,
        );
      }

      // Safety check: central plunge corridor must be clear from above the part down to zBottom
      const cylR = f.diam / 2;
      const rCorridor = Math.max(0.05, Math.min(toolR - 0.02, cylR - f.wallSag - Math.max(0.05, 0.005 * cylR)));
      const zLoCheck = f.zBottom + 0.02;
      const zHiCheck = f.zTop - 0.02;
      if (zHiCheck > zLoCheck + 1e-3 && !isCylinderClearOfMesh(model, setup, f.cx, f.cy, rCorridor, zLoCheck, zHiCheck)) {
        return fail(
          `Internal thread hole at ${at} is blocked by part material between Z${fmtFixed(f.zBottom, 3)} and Z${fmtFixed(f.zTop, 3)} (solid or obstructed centre).`,
        );
      }
      const midLoops = tm.slices.at(0.5 * (f.zBottom + f.zTop));
      if (midLoops.length > 0 && pointInPolys(f.cx, f.cy, midLoops)) {
        return fail(
          `Internal thread hole at ${at} has a solid centre at Z${fmtFixed(0.5 * (f.zBottom + f.zTop), 3)}; cannot plunge.`,
        );
      }
      if (modelTop > f.zTop + MATCH_TOL && !isCylinderClearOfMesh(model, setup, f.cx, f.cy, rCorridor, f.zTop + 0.02, modelTop)) {
        return fail(
          `Internal thread hole at ${at} is covered by part material above Z${fmtFixed(f.zTop, 3)}: the tool cannot reach it from above.`,
        );
      }

      // Multi-pass radial schedule (progressively outward to finalMajorR)
      const hCut = Math.max(0, finalMajorR - startWallR);
      const nRad = radialPassCount(hCut, rawStepover);
      f.passRadii = [];
      for (let k = 1; k <= nRad; k++) {
        const frac = nRad == 1 ? 1 : Math.sqrt(k / nRad);
        const passMajorR = nRad == 1 ? finalMajorR : startWallR + frac * hCut;
        f.passRadii.push(passMajorR - toolR);
      }
      f.leadRadius = f.passRadii[f.passRadii.length - 1] / 2;
    } else {
      // External boss thread (`side === 'outside'`)
      f.hThread = ISO_THREAD_HEIGHT_FACTOR * pitch;
      const minorDia = f.majorDia - 2 * f.hThread;
      f.minorOrBoreDia = minorDia;
      if (minorDia <= 0.1) {
        return fail(`Thread pitch ${fmtG(pitch)} mm is too coarse for Ø${fmtFixed(f.majorDia, 2)} mm external thread at ${at}.`);
      }
      const finalMinorR = minorDia / 2 + stockLeave;
      const startWallR = f.majorDia / 2;
      if (finalMinorR >= startWallR - 1e-4) {
        return fail(
          `Stock to leave ${fmtG(stockLeave)} mm exceeds external thread radial depth ${fmtFixed(f.hThread, 3)} mm at ${at}.`,
        );
      }

      f.zBottom = depthOverride != undefined ? f.zTop - depthOverride : f.zBot;
      if (f.zTop <= f.zBottom + 1e-4) {
        return fail(
          `External thread at ${at} has non-positive depth (top Z${fmtFixed(f.zTop, 3)}, bottom Z${fmtFixed(f.zBottom, 3)}).`,
        );
      }

      // Multi-pass radial schedule (progressively inward from boss OD to finalMinorR)
      const hCut = Math.max(0, startWallR - finalMinorR);
      const nRad = radialPassCount(hCut, rawStepover);
      f.passRadii = [];
      for (let k = 1; k <= nRad; k++) {
        const frac = nRad == 1 ? 1 : Math.sqrt(k / nRad);
        const passMinorR = nRad == 1 ? finalMinorR : startWallR - frac * hCut;
        f.passRadii.push(passMinorR + toolR);
      }
      f.leadRadius = Math.max(f.hThread + 1.0, 1.5);

      // Safety check: find a clear entry/exit angle around the boss and verify orbital clearance
      const rOuterMost = f.passRadii[0];
      const rCheck = Math.max(0.05, toolR - 0.02);
      const zLoCheck = f.zBottom + 0.02;
      const zHiCheck = Math.max(modelTop, f.zTop);
      const candidateAngles = [0, Math.PI / 2, Math.PI, 1.5 * Math.PI, Math.PI / 4, 0.75 * Math.PI, 1.25 * Math.PI, 1.75 * Math.PI];
      let chosenAngle: number | undefined;
      for (const ang of candidateAngles) {
        const g = externalLeadGeometry(f.cx, f.cy, rOuterMost, f.leadRadius, ang, ccw);
        const entryClear = isCylinderClearOfMesh(model, setup, g.entry[0], g.entry[1], rCheck, zLoCheck, zHiCheck);
        const exitClear = entryClear
          && isCylinderClearOfMesh(model, setup, g.exit[0], g.exit[1], rCheck, zLoCheck, zHiCheck);
        if (entryClear && exitClear) {
          chosenAngle = ang;
          break;
        }
      }
      if (chosenAngle == undefined) {
        return fail(
          `External thread boss at ${at} has obstructed entry/lead-in between Z${fmtFixed(f.zBottom, 3)} and Z${fmtFixed(zHiCheck, 3)}.`,
        );
      }
      // Verify the cutter sweep outside the boss is not blocked by surrounding walls
      const zMid = 0.5 * (f.zBottom + f.zTop);
      const midLoops = tm.slices.at(zMid);
      if (midLoops.length > 0) {
        const bossR = Math.max(f.diam, f.majorDia) / 2;
        const rChecks = [Math.max(bossR + 0.15, rOuterMost), rOuterMost + toolR - 0.1];
        for (const rChk of rChecks) {
          for (let k = 0; k < 16; k++) {
            const a = (2 * Math.PI * k) / 16;
            if (pointInPolys(f.cx + rChk * Math.cos(a), f.cy + rChk * Math.sin(a), midLoops)) {
              return fail(
                `External thread boss at ${at} has surrounding part material obstructing the tool path at Z${fmtFixed(zMid, 3)}.`,
              );
            }
          }
        }
      }
      f.entryAngle = chosenAngle;
    }
  }

  // 4. Plan helical Z ranges across all features so safeZ / clearanceZ stay above every arc
  const ordered = nearestNeighbourOrder(features, 0, 0);
  interface PassZPlan {
    zLeadInStart: number
    zHelixStart: number
    zHelixEnd: number
    zLeadOutEnd: number
    nTurns: number
  }
  const zPlans = new Map<ThreadFeature, PassZPlan>();
  let maxCutZ = Math.max(stockTop, ...ordered.map(f => f.zTop));

  for (const f of ordered) {
    const rRef = f.passRadii[f.passRadii.length - 1];
    const dzLead = side == 'inside'
      ? 0.25 * pitch
      : pitch * Math.min(0.25, f.leadRadius / Math.max(1e-3, 4 * rRef));

    let zLeadInStart: number, zHelixStart: number, zHelixEnd: number, zLeadOutEnd: number, nTurns: number;
    if (isBottomUp) {
      zLeadInStart = f.zBottom;
      zHelixStart = f.zBottom + dzLead;
      // Full 360° turns until exiting cleanly above zTop (reaching >= zTop + 0.5 * pitch after lead-out)
      nTurns = Math.max(1, Math.ceil((f.zTop + 0.5 * pitch - dzLead - zHelixStart) / pitch - 1e-9));
      zHelixEnd = zHelixStart + nTurns * pitch;
      zLeadOutEnd = zHelixEnd + dzLead;
    } else {
      // Top-down: work backwards from zLeadOutEnd = zBottom so the cutter never plunges below zBottom
      zLeadOutEnd = f.zBottom;
      zHelixEnd = f.zBottom + dzLead;
      nTurns = Math.max(1, Math.ceil((f.zTop + 0.5 * pitch - dzLead - zHelixEnd) / pitch - 1e-9));
      zHelixStart = zHelixEnd + nTurns * pitch;
      zLeadInStart = zHelixStart + dzLead;
    }
    maxCutZ = Math.max(maxCutZ, zLeadInStart, zLeadOutEnd);
    zPlans.set(f, {zLeadInStart, zHelixStart, zHelixEnd, zLeadOutEnd, nTurns});
  }

  const topRef = Math.max(stockTop, ...ordered.map(f => f.zTop));
  const safeZ = Math.max(topRef + SAFE_HEIGHT_OFFSET, maxCutZ + 2.0);
  const clearanceZ = Math.max(topRef + CLEARANCE_HEIGHT_OFFSET, safeZ + 2.0);

  // 5. Emit FluidNC helical thread milling G-code
  const em = new ThreadEmitter(clearanceZ);
  let idx = 0;

  for (const f of ordered) {
    idx++;
    const zp = zPlans.get(f)!;
    const zSign = isBottomUp ? 1 : -1;
    em.comment(
      `thread ${idx}: ${side == 'outside' ? 'external' : 'internal'} M${fmtG(f.majorDia)}x${fmtG(pitch)} `
      + `${threadHand}-hand ${isBottomUp ? 'bottom-up' : 'top-down'} X${fmt(f.cx)} Y${fmt(f.cy)}`,
    );

    for (let p = 0; p < f.passRadii.length; p++) {
      const rPath = f.passRadii[p];
      const fCenter = threadMillCenterFeed(rPath, f.majorDia, feed, side);

      if (side == 'inside') {
        // Internal: rapid to hole centre → plunge in clear centre → 180° tangential arc lead-in
        // → nTurns × two 180° helical half-turns → 180° tangential arc lead-out back to centre → retract
        const cosA = Math.cos(f.entryAngle), sinA = Math.sin(f.entryAngle);
        const engageX = f.cx + rPath * cosA, engageY = f.cy + rPath * sinA;
        const oppX = f.cx - rPath * cosA, oppY = f.cy - rPath * sinA;
        const leadCx = f.cx + 0.5 * rPath * cosA, leadCy = f.cy + 0.5 * rPath * sinA;

        em.rapidZ(p == 0 && idx == 1 ? clearanceZ : safeZ);
        em.rapidXY(f.cx, f.cy);
        em.rapidZ(safeZ);
        em.feedZ(zp.zLeadInStart, plungeFeed);

        // Tangential 180° arc lead-in from hole centre to thread circle
        em.arc(engageX, engageY, leadCx, leadCy, ccw, zp.zHelixStart, fCenter);

        // Full 360° helical turns emitted as 180° half-turns advancing ±pitch/2 each
        for (let t = 1; t <= zp.nTurns; t++) {
          const zHalf = zp.zHelixStart + zSign * pitch * (t - 0.5);
          const zFull = zp.zHelixStart + zSign * pitch * t;
          em.arc(oppX, oppY, f.cx, f.cy, ccw, zHalf, fCenter);
          em.arc(engageX, engageY, f.cx, f.cy, ccw, zFull, fCenter);
        }

        // Tangential 180° arc lead-out from thread circle back to hole centre
        em.arc(f.cx, f.cy, leadCx, leadCy, ccw, zp.zLeadOutEnd, fCenter);
        em.rapidZ(safeZ);
      } else {
        // External: rapid to outside clearance entry point → feed to start Z → 90° tangential arc lead-in
        // → nTurns × two 180° helical half-turns → 90° tangential arc lead-out away from boss → retract
        const g = externalLeadGeometry(f.cx, f.cy, rPath, f.leadRadius, f.entryAngle, ccw);
        const cosA = Math.cos(f.entryAngle), sinA = Math.sin(f.entryAngle);
        const oppX = f.cx - rPath * cosA, oppY = f.cy - rPath * sinA;

        em.rapidZ(p == 0 && idx == 1 ? clearanceZ : safeZ);
        em.rapidXY(g.entry[0], g.entry[1]);
        em.rapidZ(safeZ);
        em.feedZ(zp.zLeadInStart, plungeFeed);

        // Tangential 90° arc lead-in from outside clearance point to thread circle
        em.arc(g.engage[0], g.engage[1], g.leadCenter[0], g.leadCenter[1], g.leadCcw, zp.zHelixStart, fCenter);

        // Full 360° helical turns emitted as 180° half-turns advancing ±pitch/2 each
        for (let t = 1; t <= zp.nTurns; t++) {
          const zHalf = zp.zHelixStart + zSign * pitch * (t - 0.5);
          const zFull = zp.zHelixStart + zSign * pitch * t;
          em.arc(oppX, oppY, f.cx, f.cy, ccw, zHalf, fCenter);
          em.arc(g.engage[0], g.engage[1], f.cx, f.cy, ccw, zFull, fCenter);
        }

        // Tangential 90° arc lead-out away from the boss
        em.arc(g.exit[0], g.exit[1], g.leadCenter[0], g.leadCenter[1], g.leadCcw, zp.zLeadOutEnd, fCenter);
        em.rapidZ(safeZ);
      }
    }
  }
  em.rapidZ(clearanceZ);

  const lines = em.lines;
  const majors = [...new Set(ordered.map(f => Math.round(f.majorDia * 100) / 100))].sort((a, b) => a - b);
  const dStr = majors.length == 1
    ? `M${fmtG(majors[0])}×${fmtG(pitch)}`
    : `M${fmtG(majors[0])}–M${fmtG(majors[majors.length - 1])}×${fmtG(pitch)}`;
  const deepest = Math.min(...ordered.map(f => f.zBottom));
  const passCount = ordered[0].passRadii.length;
  const message = `Thread mill ${ordered.length} ${side == 'outside' ? 'external' : 'internal'} thread(s) (${dStr}, `
    + `${threadHand}-hand ${isBottomUp ? 'bottom-up' : 'top-down'}`
    + `${passCount > 1 ? `, ${passCount} radial passes` : ''}), deepest Z${fmtFixed(deepest, 3)}`
    + (stockLeave > 0 ? `, ${fmtG(stockLeave)} mm stock` : '');

  // Threads intentionally cut radially into the modeled bore/boss wall; leftover against smooth cylinders is N/A.
  const verify: NativeVerifyMeta = {targets: []};

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `Thread mill ${op.id}`,
    type: op.type || 'thread_mill',
    toolNumber: tool.number,
    spindleRpm,
    gcodeLines: lines,
    moves: countMotionMoves(lines),
    cycleTime: estimateLinesCycleTime(lines),
    message,
    verify,
  };
  return res;
}

function radialPassCount(hCut: number, stepoverPercent?: number): number {
  if (!(hCut > 1e-4)) return 1;
  if (stepoverPercent != undefined) {
    if (stepoverPercent >= 100) return 1;
    const radialStep = Math.max(0.15, (hCut * stepoverPercent) / 100);
    return Math.max(2, Math.ceil(hCut / radialStep - 1e-6));
  }
  if (hCut > 1.5) {
    return Math.ceil(hCut / 1.0);
  }
  return 1;
}
