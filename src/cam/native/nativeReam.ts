import type {StepFace, StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  countMotionMoves,
  estimateLinesCycleTime,
  fmt,
  getWorkEdges,
  getWorkFaces,
  isHorizontalEdge,
  isVerticalHoleAxis,
  offVerticalHoleReason,
  NativeOpFailure,
  NativeOpInput,
  NativeOpResult,
  NativeOpSuccess,
  Pt2,
  Pt3,
  resolveOpEdges,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

/**
 * Native TypeScript `ream` CAM operation: precision hole-finishing reaming with FluidNC-safe
 * pure `G0`/`G1` motion (no canned cycles, no pecking, smooth single plunge, short bottom dwell,
 * and controlled feed-out retract to avoid scoring reamed walls).
 */

/** Tool types a `ream` operation accepts; untyped tools default to `FLAT`. */
export const REAM_TOOL_TYPES: ReadonlySet<string> = new Set(['REAMER', 'FLAT']);

/** Default plunge feed rate (mm/min) when the operation specifies none. */
const DEFAULT_REAM_FEED = 150;
/** Upper cap on feed-out retract rate (mm/min). */
const MAX_RETRACT_FEED = 400;
/** Short bottom dwell (seconds) to clean the bottom finish before feeding out. */
const BOTTOM_DWELL_SEC = 0.3;
/** Maximum allowed tool oversize above nominal hole diameter (mm). */
const MAX_OVERSIZE_MM = 0.05;
/** Maximum allowed tool undersize below nominal hole diameter (mm). */
const MAX_UNDERSIZE_MM = 0.5;
/** Coaxial matching tolerance for rim edges and split cylinder halves (mm). */
const COAXIAL_TOL = 0.05;
/** Hole centre merge tolerance for split coaxial cylindrical faces (mm). */
const MERGE_TOL = 0.01;
/** Distance from part bottom Z within which a hole is treated as a through-hole (mm). */
const THROUGH_Z_TOL = 0.05;
/** Margin below cylinder bottom before checking for a solid blind floor (mm). */
const BLIND_FLOOR_TOL = 0.02;

// ------------------------------------------------------------------ Work-space triangle mesh

/**
 * Part triangles transformed once into work coordinates, with cached horizontal slices for
 * solid-centre, overhead-obstruction, and blind-floor checks.
 */
class WorkMesh {
  readonly parts: Array<{ pos: Float64Array, idx: Uint32Array }>;
  readonly minZ: number;
  readonly maxZ: number;
  private readonly slices = new Map<number, Float64Array>();

  constructor(model: StepModel, setup: CamGenerateSetupPayload) {
    const [uX, uY, uZ] = setup.basis;
    const [ox, oy, oz] = setup.originOriented;
    let minZ = Infinity, maxZ = -Infinity;
    this.parts = model.parts.map(part => {
      const src = part.positions;
      const pos = new Float64Array(src.length);
      for (let i = 0; i < src.length; i += 3) {
        const x = src[i], y = src[i + 1], z = src[i + 2];
        pos[i] = uX[0] * x + uX[1] * y + uX[2] * z - ox;
        pos[i + 1] = uY[0] * x + uY[1] * y + uY[2] * z - oy;
        const wz = uZ[0] * x + uZ[1] * y + uZ[2] * z - oz;
        pos[i + 2] = wz;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      }
      return {pos, idx: part.indexBuffer};
    });
    this.minZ = minZ;
    this.maxZ = maxZ;
  }

  forFaceTriangles(face: StepFace, cb: (a: Pt3, b: Pt3, c: Pt3) => void): void {
    const part = this.parts[face.meshIndex];
    if (!part) return;
    const {pos, idx} = part;
    for (let t = face.firstTriangle; t <= face.lastTriangle; t++) {
      const i0 = idx[3 * t] * 3, i1 = idx[3 * t + 1] * 3, i2 = idx[3 * t + 2] * 3;
      cb(
        [pos[i0], pos[i0 + 1], pos[i0 + 2]],
        [pos[i1], pos[i1 + 1], pos[i1 + 2]],
        [pos[i2], pos[i2 + 1], pos[i2 + 2]],
      );
    }
  }

  private segmentsAt(z: number): Float64Array {
    const key = Math.round(z * 1e6);
    const cached = this.slices.get(key);
    if (cached) return cached;
    const out: number[] = [];
    for (const {pos, idx} of this.parts) {
      for (let k = 0; k + 2 < idx.length; k += 3) {
        const a = idx[k] * 3, b = idx[k + 1] * 3, c = idx[k + 2] * 3;
        const da = pos[a + 2] - z, db = pos[b + 2] - z, dc = pos[c + 2] - z;
        if ((da > 0 && db > 0 && dc > 0) || (da < 0 && db < 0 && dc < 0)) continue;
        let n = 0;
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        const cross = (p: number, dp: number, q: number, dq: number) => {
          if ((dp < 0 && dq >= 0) || (dq < 0 && dp >= 0)) {
            const u = dp / (dp - dq);
            const x = pos[p] + u * (pos[q] - pos[p]);
            const y = pos[p + 1] + u * (pos[q + 1] - pos[p + 1]);
            if (n == 0) {
              x0 = x;
              y0 = y;
            } else {
              x1 = x;
              y1 = y;
            }
            n++;
          }
        };
        cross(a, da, b, db);
        cross(b, db, c, dc);
        cross(c, dc, a, da);
        if (n == 2 && (x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0) > 1e-14) out.push(x0, y0, x1, y1);
      }
    }
    const segs = Float64Array.from(out);
    this.slices.set(key, segs);
    return segs;
  }

  /** Three-ray majority vote even-odd point-in-solid test at work point (x, y, z). */
  solidAt(x: number, y: number, z: number): boolean {
    const segs = this.segmentsAt(z);
    if (segs.length == 0) return false;
    let votes = 0;
    for (const ang of [0.3711, 2.4567, 4.1416]) {
      const c = Math.cos(ang), s = Math.sin(ang);
      let inside = false;
      for (let i = 0; i < segs.length; i += 4) {
        const ax = segs[i] - x, ay = segs[i + 1] - y, bx = segs[i + 2] - x, by = segs[i + 3] - y;
        const ya = -s * ax + c * ay, yb = -s * bx + c * by;
        if ((ya > 0) == (yb > 0)) continue;
        const xa = c * ax + s * ay, xb = c * bx + s * by;
        if (xa + (xb - xa) * (ya / (ya - yb)) > 0) inside = !inside;
      }
      if (inside) votes++;
    }
    return votes >= 2;
  }

  /** True when part material enters the vertical cylinder `(cx, cy, r)` over `(zLo, zHi)`. */
  columnBlocked(cx: number, cy: number, r: number, zLo: number, zHi: number): boolean {
    if (zHi <= zLo + 1e-4 || r <= 0) return false;
    const r2 = r * r;
    for (const {pos, idx} of this.parts) {
      for (let k = 0; k + 2 < idx.length; k += 3) {
        const a = idx[k] * 3, b = idx[k + 1] * 3, c = idx[k + 2] * 3;
        const za = pos[a + 2], zb = pos[b + 2], zc = pos[c + 2];
        if (Math.max(za, zb, zc) <= zLo + 1e-4 || Math.min(za, zb, zc) >= zHi - 1e-4) continue;
        if (Math.max(pos[a], pos[b], pos[c]) < cx - r || Math.min(pos[a], pos[b], pos[c]) > cx + r) continue;
        if (Math.max(pos[a + 1], pos[b + 1], pos[c + 1]) < cy - r || Math.min(pos[a + 1], pos[b + 1], pos[c + 1]) > cy + r) continue;
        const poly = clipTriangleToSlab([pos[a], pos[a + 1], za], [pos[b], pos[b + 1], zb], [pos[c], pos[c + 1], zc], zLo, zHi);
        if (poly.length < 2) continue;
        if (poly.length >= 3 && pointInPolygon(cx, cy, poly)) return true;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          if (distToSegmentSq(cx, cy, poly[j][0], poly[j][1], poly[i][0], poly[i][1]) < r2 - 1e-6) return true;
        }
      }
    }
    return this.solidAt(cx, cy, Math.min(zHi, zLo + 0.05)) || this.solidAt(cx, cy, 0.5 * (zLo + zHi));
  }
}

function clipTriangleToSlab(a: Pt3, b: Pt3, c: Pt3, zLo: number, zHi: number): Pt2[] {
  const clip = (pts: Pt3[], keep: (z: number) => boolean, planeZ: number): Pt3[] => {
    const out: Pt3[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      const inP = keep(p[2]), inQ = keep(q[2]);
      if (inP) out.push(p);
      if (inP != inQ) {
        const dz = q[2] - p[2];
        const t = Math.abs(dz) > 1e-12 ? (planeZ - p[2]) / dz : 0;
        out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), planeZ]);
      }
    }
    return out;
  };
  let poly: Pt3[] = [a, b, c];
  poly = clip(poly, z => z >= zLo, zLo);
  if (poly.length) poly = clip(poly, z => z <= zHi, zHi);
  return poly.map(p => [p[0], p[1]] as Pt2);
}

function pointInPolygon(x: number, y: number, poly: Pt2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) != (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  const ex = ax + t * dx - px, ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

function fix2(v: number): string {
  return (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);
}

// ------------------------------------------------------------------ Hole geometry & ordering

interface CylinderInfo {
  cx: number
  cy: number
  r: number
  zMin: number
  zMax: number
  /** True when face normals point toward the cylinder axis (internal hole wall). */
  isHole: boolean
}

interface ReamHole {
  cx: number
  cy: number
  r: number
  zMin: number
  zMax: number
  faceIds: number[]
}

interface PlannedReamHole extends ReamHole {
  zStart: number
  zClear: number
  zFinal: number
}

class HoleGeometry {
  private readonly cylinders = new Map<number, CylinderInfo | null>();

  constructor(
    readonly faces: WorkFaceInfo[],
    readonly edges: WorkEdgeInfo[],
    readonly mesh: WorkMesh,
  ) {}

  face(id: number): WorkFaceInfo | undefined {
    return this.faces[id - 1];
  }

  /** Vertical cylindrical face info; null for non-vertical or non-cylindrical faces. */
  cylinder(id: number): CylinderInfo | null {
    if (this.cylinders.has(id)) return this.cylinders.get(id)!;
    const f = this.face(id);
    let info: CylinderInfo | null = null;
    if (
      f &&
      f.surfaceType == 'cylindrical' &&
      f.axis &&
      f.center &&
      f.radius != undefined &&
      f.radius > 0 &&
      isVerticalHoleAxis(f.axis)
    ) {
      const cx = f.center[0], cy = f.center[1];
      let vote = 0;
      this.mesh.forFaceTriangles(f.raw, (a, b, c) => {
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz;
        const px = (a[0] + b[0] + c[0]) / 3, py = (a[1] + b[1] + c[1]) / 3;
        vote += nx * (cx - px) + ny * (cy - py) > 0 ? Math.hypot(nx, ny) : -Math.hypot(nx, ny);
      });
      info = {cx, cy, r: f.radius, zMin: f.bounds.min[2], zMax: f.bounds.max[2], isHole: vote > 0};
    }
    this.cylinders.set(id, info);
    return info;
  }

  /** Finds coaxial same-radius internal hole faces overlapping `cyl` in Z (e.g. split half-cylinders). */
  coaxialWallSiblings(cyl: CylinderInfo): number[] {
    const ids: number[] = [];
    for (let id = 1; id <= this.faces.length; id++) {
      const other = this.cylinder(id);
      if (!other || !other.isHole) continue;
      if (
        Math.hypot(other.cx - cyl.cx, other.cy - cyl.cy) < MERGE_TOL &&
        Math.abs(other.r - cyl.r) < COAXIAL_TOL &&
        other.zMax > cyl.zMin - 0.05 &&
        other.zMin < cyl.zMax + 0.05
      ) {
        ids.push(id);
      }
    }
    return ids;
  }
}

/** Merges split coaxial cylindrical faces sharing centre and radius into one hole. */
function addHole(holes: ReamHole[], h: ReamHole): void {
  const same = holes.find(
    o => Math.hypot(o.cx - h.cx, o.cy - h.cy) < MERGE_TOL && Math.abs(o.r - h.r) < COAXIAL_TOL,
  );
  if (!same) {
    holes.push(h);
    return;
  }
  same.zMax = Math.max(same.zMax, h.zMax);
  same.zMin = Math.min(same.zMin, h.zMin);
  for (const id of h.faceIds) {
    if (!same.faceIds.includes(id)) same.faceIds.push(id);
  }
}

/** Deterministic nearest-neighbour ordering starting from `start` (ties keep selection order). */
function orderHolesNearestNeighbor<T extends { cx: number, cy: number }>(holes: T[], start: Pt2): T[] {
  const rest = [...holes];
  const ordered: T[] = [];
  let px = start[0], py = start[1];
  while (rest.length > 0) {
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const d = Math.hypot(rest[i].cx - px, rest[i].cy - py);
      if (d < bestDist - 1e-9) {
        bestDist = d;
        best = i;
      }
    }
    const next = rest.splice(best, 1)[0];
    ordered.push(next);
    px = next.cx;
    py = next.cy;
  }
  return ordered;
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates FluidNC-ready `ream` G-code natively:
 * - Accepts `REAMER`, `FLAT`, or untyped tools.
 * - Verifies tool diameter against each target hole (`holeDia - 0.5 <= D <= holeDia + 0.05`).
 * - Refuses outer bosses, solid centres, covered/obstructed holes, and blind-floor breakthrough.
 * - Emits pure `G0`/`G1` moves (no canned cycles, no peck, single continuous plunge, short bottom
 *   dwell `G4 P0.3`, and controlled `G1` feed-out retract above the hole top before rapiding).
 */
export async function generateNativeReam(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpFailure => ({ok: false, opId: op.id, name: op.name, type: op.type, error});

  if (op.type != 'ream') {
    return fail(`The native ream generator does not handle "${op.type}" operations.`);
  }

  // 1. Tool validation
  const toolNum = tool?.number ?? op.toolNumber;
  const toolD = Number(tool?.diameterMm);
  if (!tool || !isFinite(toolD) || toolD <= 0) {
    return fail(`Tool T${toolNum} has no valid diameter.`);
  }
  const toolType = String(tool.type || 'FLAT').toUpperCase();
  if (!REAM_TOOL_TYPES.has(toolType)) {
    return fail(`Ream needs a reamer or flat tool; T${tool.number} (${tool.name}) is ${toolType}.`);
  }
  const toolR = toolD / 2;

  const explicitDepth = op.depthMm != undefined && isFinite(Number(op.depthMm)) && Number(op.depthMm) > 0
    ? Number(op.depthMm)
    : undefined;
  const feed = op.feedMmPerMin != undefined && isFinite(Number(op.feedMmPerMin)) && Number(op.feedMmPerMin) > 0
    ? Number(op.feedMmPerMin)
    : DEFAULT_REAM_FEED;
  const retractFeed = Math.min(feed * 1.5, MAX_RETRACT_FEED);
  const spindleRpm = Math.max(100, Math.round(Number(op.spindleRpm) || 12000));
  const stockTop = setup.workStockBounds.max[2];

  // 2. Hole extraction from vertical cylindrical faces and circular top/bottom hole-rim edges
  const mesh = new WorkMesh(model, setup);
  const geo = new HoleGeometry(getWorkFaces(model, setup), getWorkEdges(model, setup), mesh);
  const holes: ReamHole[] = [];

  const checkOpenHoleInterior = (what: string, cyl: CylinderInfo): string | null => {
    const height = cyl.zMax - cyl.zMin;
    if (!(height > 0.01)) {
      return `${what} has no usable cylindrical depth.`;
    }
    const probeTop = cyl.zMax - Math.max(1e-3, Math.min(0.05, 0.25 * height));
    const probeMid = 0.5 * (cyl.zMax + cyl.zMin);
    if (mesh.solidAt(cyl.cx, cyl.cy, probeTop) || mesh.solidAt(cyl.cx, cyl.cy, probeMid)) {
      return `${what} is not an open hole: its centre X${fmt(cyl.cx)} Y${fmt(cyl.cy)} is solid material.`;
    }
    return null;
  };

  for (const fid of op.faceIds ?? []) {
    if (!Number.isInteger(fid) || fid < 1 || fid > geo.faces.length) continue;
    const wf = geo.face(fid);
    const offAxis = wf?.surfaceType == 'cylindrical' && wf.axis ? offVerticalHoleReason(wf.axis, 'ream') : null;
    if (offAxis) return fail(`Face #${fid}: ${offAxis}.`);  // [R181]
    const cyl = geo.cylinder(fid);
    if (!cyl) {
      return fail(`Face #${fid} is not a vertical cylindrical hole face (select hole wall faces or circular hole-rim edges).`);
    }
    if (!cyl.isHole) {
      return fail(`Face #${fid} is an outer cylindrical boss, not a hole.`);
    }
    const err = checkOpenHoleInterior(`Face #${fid}`, cyl);
    if (err) return fail(err);
    addHole(holes, {
      cx: cyl.cx,
      cy: cyl.cy,
      r: cyl.r,
      zMin: cyl.zMin,
      zMax: cyl.zMax,
      faceIds: [fid],
    });
  }

  for (const e of resolveOpEdges(geo.edges, op.edgeFaces ?? [])) {
    const offAxis = e.kind == 'circular' && e.axis ? offVerticalHoleReason(e.axis, 'ream') : null;
    if (offAxis) return fail(`Edge at Z${e.bounds.max[2].toFixed(3)}: ${offAxis}.`);  // [R181]
    if (
      e.kind != 'circular' ||
      !e.center ||
      !(e.radius! > 0) ||
      !e.axis ||
      !isVerticalHoleAxis(e.axis) ||
      !isHorizontalEdge(e)
    ) {
      return fail(`Edge at Z${e.bounds.max[2].toFixed(3)} is not a horizontal circular hole rim edge.`);
    }
    const ex = e.center[0], ey = e.center[1], ez = e.bounds.max[2];
    let belowMatch: { id: number, cyl: CylinderInfo } | null = null;
    let aboveMatch: { id: number, cyl: CylinderInfo } | null = null;
    let bossEdge = false;
    for (const g of e.faceIds) {
      const cyl = geo.cylinder(g);
      if (!cyl || Math.hypot(cyl.cx - ex, cyl.cy - ey) >= COAXIAL_TOL) continue;
      if (!cyl.isHole) {
        bossEdge = true;
        continue;
      }
      if (Math.abs(cyl.r - e.radius!) >= COAXIAL_TOL) continue;
      if (cyl.zMin < ez - 0.05) {
        belowMatch = {id: g, cyl};
        break;
      }
      if (cyl.zMax > ez + 0.05 && !aboveMatch) {
        aboveMatch = {id: g, cyl};
      }
    }
    const found = belowMatch ?? aboveMatch;
    if (!found) {
      if (bossEdge) {
        return fail(`Circular edge at (${fix2(ex)}, ${fix2(ey)}) belongs to an outer boss, not a hole.`);
      }
      return fail(`Circular edge at (${fix2(ex)}, ${fix2(ey)}) does not belong to an existing cylindrical hole: reamers only finish existing holes.`);
    }
    const {id, cyl} = found;
    const err = checkOpenHoleInterior(`The hole of the edge at (${fix2(ex)}, ${fix2(ey)})`, cyl);
    if (err) return fail(err);
    const siblings = geo.coaxialWallSiblings(cyl);
    const faceIds = siblings.length > 0 ? siblings : [id];
    addHole(holes, {
      cx: cyl.cx,
      cy: cyl.cy,
      r: cyl.r,
      zMin: cyl.zMin,
      zMax: cyl.zMax,
      faceIds,
    });
  }

  if (holes.length == 0) {
    return fail('Ream operation requires cylindrical hole face(s) or circular hole-rim edge(s).');
  }

  // 3. Per-hole diameter, reach/obstruction, and depth validation
  const topZ = Math.max(stockTop, mesh.maxZ);
  const modelMinZ = mesh.minZ;
  const planned: PlannedReamHole[] = [];

  for (const h of holes) {
    const holeDia = 2 * h.r;
    if (toolD > holeDia + MAX_OVERSIZE_MM) {
      return fail(
        `Tool T${tool.number} (Ø${toolD.toFixed(3)} mm) is larger than hole Ø${holeDia.toFixed(3)} mm at X${fmt(h.cx)} Y${fmt(h.cy)} (max +${MAX_OVERSIZE_MM.toFixed(2)} mm): reaming would gouge the hole.`,
      );
    }
    if (toolD < holeDia - MAX_UNDERSIZE_MM) {
      return fail(
        `Tool T${tool.number} (Ø${toolD.toFixed(3)} mm) is too small for hole Ø${holeDia.toFixed(3)} mm at X${fmt(h.cx)} Y${fmt(h.cy)} (min -${MAX_UNDERSIZE_MM.toFixed(2)} mm): use bore or pocket instead.`,
      );
    }

    const rCheck = Math.max(0.05, 0.9 * Math.min(h.r, toolR));
    if (mesh.columnBlocked(h.cx, h.cy, rCheck, h.zMax + 0.02, topZ + 0.01)) {
      return fail(
        `The hole at X${fmt(h.cx)} Y${fmt(h.cy)} (top Z${fmt(h.zMax)}) is covered by the part above it: it cannot be reamed from the top of this setup.`,
      );
    }

    const zStart = h.zMax;
    const zClear = Math.max(stockTop + 2.0, h.zMax + 1.0);
    let zFinal: number;
    if (explicitDepth != undefined) {
      zFinal = zStart - explicitDepth;
      if (zFinal < h.zMin - BLIND_FLOOR_TOL) {
        const floorBlocked =
          mesh.columnBlocked(h.cx, h.cy, rCheck, zFinal, h.zMin - 0.01) ||
          mesh.solidAt(h.cx, h.cy, Math.max(zFinal, h.zMin - 0.05));
        if (floorBlocked) {
          return fail(
            `Requested depth ${explicitDepth.toFixed(3)} mm (Z${fmt(zFinal)}) plunges through the blind hole floor at Z${fmt(h.zMin)} (X${fmt(h.cx)} Y${fmt(h.cy)}).`,
          );
        }
      }
    } else {
      const isThrough = h.zMin <= modelMinZ + THROUGH_Z_TOL;
      const breakthrough = isThrough ? Math.min(1.0, toolD * 0.15) : 0;
      zFinal = h.zMin - breakthrough;
    }

    // Confirm the hole bore itself is unobstructed down to the reamed depth
    const boreCheckLo = Math.max(h.zMin, zFinal) + 0.05;
    const boreCheckHi = h.zMax - 0.05;
    if (boreCheckHi > boreCheckLo + 1e-3 && mesh.columnBlocked(h.cx, h.cy, rCheck, boreCheckLo, boreCheckHi)) {
      return fail(
        `The hole at X${fmt(h.cx)} Y${fmt(h.cy)} is obstructed inside: reamers only finish open cylindrical holes.`,
      );
    }

    planned.push({...h, zStart, zClear, zFinal});
  }

  // 4. Nearest-neighbour ordering from work origin [0, 0]
  const ordered = orderHolesNearestNeighbor(planned, [0, 0]);

  // 5. Pure G0/G1 FluidNC reaming motion (single smooth feed plunge, dwell, feed-out retract)
  const safeZ = Math.max(stockTop + 5.0, ...ordered.map(h => h.zMax + 5.0));
  const lines: string[] = [`G0 Z${fmt(safeZ)}`];
  for (const h of ordered) {
    lines.push(
      `G0 X${fmt(h.cx)} Y${fmt(h.cy)}`,
      `G0 Z${fmt(h.zClear)}`,
      `G1 Z${fmt(h.zFinal)} F${fmt(feed)}`,
      `G4 P${BOTTOM_DWELL_SEC}`,
      `G1 Z${fmt(h.zClear)} F${fmt(retractFeed)}`,
      `G0 Z${fmt(safeZ)}`,
    );
  }

  const allHoleWallFaceIds = [...new Set(ordered.flatMap(h => h.faceIds))].sort((a, b) => a - b);
  const minZFinal = Math.min(...ordered.map(h => h.zFinal));
  const verify: NativeVerifyMeta = {
    targets: allHoleWallFaceIds,
    targetZMin: minZFinal,
  };

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `Ream ${op.id}`,
    type: op.type,
    toolNumber: tool.number,
    spindleRpm,
    gcodeLines: lines,
    moves: countMotionMoves(lines),
    cycleTime: estimateLinesCycleTime(lines),
    message: `Ream ${ordered.length} hole(s), deepest Z${minZFinal.toFixed(3)}`,
    verify,
  };
  return res;
}
