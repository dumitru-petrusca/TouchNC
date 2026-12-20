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
  isHorizontalPlane,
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
 * Native TS port of the `bore` operation ([R151], [E82]): helical boring of circular holes, matching
 * `build_bore_ops` in `scripts/touchnc_cam.py` (the FreeCAD reference) and FreeCAD's `Path.Op.Helix`
 * + `Path.Base.Generator.helix` with the settings TouchNC uses (`Side = Inside`, `StartAt = Inside`,
 * `FinishHelixCircle = true`, `RetractFromWall = false`, `OverrideArcFeedRate = true`, automatic
 * `RotationAngle`). Pure TypeScript: no Clipper2 / WASM objects are needed.
 */

/** Tool types a `bore` can use ([R151]); untyped tools default to `FLAT` (mirrors `machiningPlan.BORE_TOOL_TYPES`). */
const BORE_TOOL_TYPES = new Set(['FLAT', 'BULL', 'BALL']);
/** Default `stepoverPercent` (FreeCAD Helix `StepOver`). */
const BORE_DEFAULT_STEPOVER = 50;
/** FreeCAD SetupSheet `SafeHeightOffset`: retract height between radial passes and holes (stock top + 3 mm). */
const SAFE_HEIGHT_OFFSET = 3.0;
/** FreeCAD SetupSheet `ClearanceHeightOffset`: clearance height at the op start/end (stock top + 5 mm). */
const CLEARANCE_HEIGHT_OFFSET = 5.0;
/** Matching tolerance of `build_bore_ops` (centres, radii, Z ranges), mm. */
const MATCH_TOL = 0.05;
/** `Path.Geom.Tolerance`. */
const FC_TOL = 1e-6;
/** Below this helix radius arcs are degenerate: plunge-drill like FreeCAD's zero-radius mode. */
const MIN_HELIX_RADIUS = 0.01;

type CylinderSide = 'internal' | 'external' | 'unknown';

interface BoreHole {
  cx: number
  cy: number
  diam: number
  zTop: number
  zBot: number
  wallIds: Set<number>
  floorIds: Set<number>
  /** Inward chord sag of the targeted rim edge's tessellation (holes without a cylindrical wall). */
  rimSag: number
  startZ: number
  finalZ: number
}

interface BoreGroup {
  startZ: number
  finalZ: number
  holes: BoreHole[]
}

// ------------------------------------------------------------------ Small numeric helpers

function round3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return Math.abs(r) < 5e-4 ? 0 : r;
}

/** Python `int(round(v))` (round half to even). */
function pyRoundInt(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 == 0 ? f : f + 1;
}

/** `Path.Geom.ceil`: ceiling after rounding to 6 decimals (excludes float noise). */
function fcCeil(v: number): number {
  return Math.ceil(Math.round(v * 1e6) / 1e6);
}

/** `numpy.linspace(a, b, n)`. */
function linspace(a: number, b: number, n: number): number[] {
  if (n <= 1) return [a];
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i == n - 1 ? b : a + ((b - a) * i) / (n - 1));
  return out;
}

/** Python `format(v, 'g')` for messages (6 significant digits, no trailing zeros). */
function fmtG(v: number): string {
  return isFinite(v) ? String(Number(v.toPrecision(6))) : String(v);
}

/** Fixed-decimals message number without a `-0.00` from mesh float noise. */
function fmtFixed(v: number, digits: number): string {
  const s = v.toFixed(digits);
  return /^-0\.?0*$/.test(s) ? s.slice(1) : s;
}

/** Feed with 3 decimals rounded half to even, like FreeCAD's Python `%.3f` (`400.5625` → `400.562`). */
function fmtFeed(v: number): string {
  const x = v * 1000;
  let r = Math.round(x);
  if (Math.abs(x - Math.trunc(x)) == 0.5) r = 2 * Math.round(x / 2);
  return fmt(r / 1000);
}

/**
 * FreeCAD `ObjectHelix.overrideArcFeed` (`OverrideArcFeedRate = true`, `Side = Inside`): feed of a
 * half-turn helix arc of toolpath radius `r` descending `dz` so the cutting edge (radius `r + D/2`)
 * moves at the tool controller's horizontal feed and the descent stays within its vertical feed.
 */
export function boreArcFeedRate(r: number, toolDiameter: number, dz: number, horizFeed: number, vertFeed: number): number {
  const horizLen = Math.PI * (r + toolDiameter / 2);
  const angle = Math.atan(dz / horizLen);
  const factorH = Math.max(Math.abs(Math.cos(angle)), 0.1);
  const major = 2 * r + toolDiameter;
  const feedH = (horizFeed / factorH) * ((major - toolDiameter) / major);
  const factorV = Math.max(Math.abs(Math.sin(angle)), 0.1);
  const feedV = vertFeed / factorV;
  return Math.max(1, Math.min(feedH, feedV));
}

// ------------------------------------------------------------------ Model queries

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

/** Work-coordinate face/edge topology plus cached internal-vs-external cylinder classification. */
class BoreModel {
  readonly faces: WorkFaceInfo[];
  readonly edges: WorkEdgeInfo[];
  readonly slices: SliceCache;
  private readonly sideCache = new Map<number, CylinderSide>();
  private readonly sagCache = new Map<number, number>();
  /** -1 when the setup basis mirrors (flips triangle winding), else +1. */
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

  edge(id: number): WorkEdgeInfo | undefined {
    return this.edges[id - 1];
  }

  /** Vertical cylinder (axis within 0.5° of work Z, [R181]) with a known centre and radius. */
  isVerticalCylinder(f: WorkFaceInfo): boolean {
    return f.surfaceType == 'cylindrical' && !!f.axis && !!f.center
      && f.radius != undefined && f.radius > 0 && isVerticalHoleAxis(f.axis);
  }

  /** `is_internal_cylinder`: a vertical cylindrical bore wall (air inside the circle). */
  isInternalCylinder(f: WorkFaceInfo): boolean {
    return this.isVerticalCylinder(f) && this.cylinderSide(f) == 'internal';
  }

  /**
   * Internal bore wall vs external boss. Primary test: in a slice at the face's mid height, points
   * just inside the wall must be air and just outside solid (and vice versa for a boss). Falls back
   * to FreeCAD's criterion (the face's outward triangle normals point toward the axis) when the
   * slice is inconclusive.
   */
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
        // Tessellation vertices lie exactly on the cylinder: probe along their directions.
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
    // FreeCAD is_internal_cylinder: the face normal points toward the cylinder axis.
    const normalVote = total > 1e-12 ? (-this.windingSign * vote) / total : 0;
    if (normalVote > 0.3) return 'internal';
    if (normalVote < -0.3) return 'external';
    return 'unknown';
  }

  /**
   * Inward chord sag of a vertical cylinder face's tessellation: its true radius minus the closest XY
   * approach of its triangles to the axis. Faces sharing the wall's rim vertices sag the same.
   */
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

  /** `sibling_cyl_walls`: all internal vertical cylinder faces of the same bore (split STEP cylinders). */
  siblingWalls(cx: number, cy: number, rad: number, zBot: number, zTop: number): number[] {
    const out: number[] = [];
    for (const f of this.faces) {
      if (!this.isVerticalCylinder(f)) continue;
      if (Math.abs(f.radius! - rad) >= MATCH_TOL) continue;
      if (Math.hypot(f.center![0] - cx, f.center![1] - cy) >= MATCH_TOL) continue;
      if (f.bounds.max[2] < zBot - MATCH_TOL || f.bounds.min[2] > zTop + MATCH_TOL) continue;
      if (this.cylinderSide(f) == 'internal') out.push(f.id);
    }
    return out;
  }

  /**
   * Material layout just below a circular edge without a cylindrical wall: `boss` when the circle's
   * inside is solid and its outside air (e.g. a chamfered or filleted boss rim).
   */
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

// ------------------------------------------------------------------ G-code emission

/** Minimal FluidNC emitter: mm, absolute, I/J relative arc centres, `F` on every feed move. */
class BoreEmitter {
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
      this.lines.push(`G1 Z${fmt(rz)} F${fmtFeed(feed)}`);
      this.z = rz;
    }
  }

  /**
   * Helical (or planar) `G2`/`G3` arc of at most 180° to `(x1, y1, z1)` around `(cx, cy)`. The centre
   * is projected onto the perpendicular bisector of the rounded chord so the start and end radii
   * agree within FluidNC's arc tolerance after 3-decimal rounding.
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
        this.lines.push(`G1 X${fmt(rx1)} Y${fmt(ry1)}${zPart} F${fmtFeed(feed)}`);
      }
    } else {
      this.lines.push(`${ccw ? 'G3' : 'G2'} X${fmt(rx1)} Y${fmt(ry1)}${zPart} I${fmt(ri)} J${fmt(rj)} F${fmtFeed(feed)}`);
    }
    this.x = rx1;
    this.y = ry1;
    this.z = rz1;
  }
}

// ------------------------------------------------------------------ Helix planning (FreeCAD Helix)

/** Concentric helix radii from inside out (`Path.Base.Generator.helix`, `StartAt = Inside`). */
function helixRadii(boreDiam: number, toolDiam: number, stockLeave: number, stepoverPct: number): number[] {
  const toolR = toolDiam / 2;
  const outer = boreDiam / 2 - toolR - stockLeave;
  let inner = toolR;
  if (inner > outer) inner = outer;
  const step = (stepoverPct * toolDiam) / 100;
  let radii: number[];
  if (outer < inner || Math.abs(outer - inner) <= FC_TOL || !(step > 0)) {
    radii = [outer];
  } else {
    const nr = fcCeil((outer - inner) / step) + 1;
    radii = linspace(outer, inner, nr);
  }
  return radii.reverse();
}

/**
 * FreeCAD `getDirAngle` (`RotationAngle = -1`, `StartAt = Inside`): the helix start point of each hole
 * faces the next hole, the last one the previous hole, and a lone hole the work origin.
 */
function helixDirAngle(holes: BoreHole[], i: number): number {
  const p = holes[i];
  const coincide = (h: BoreHole) => Math.abs(h.cx - p.cx) <= FC_TOL && Math.abs(h.cy - p.cy) <= FC_TOL;
  let tx = 0, ty = 0;
  let found = false;
  for (let j = i; j < holes.length && !found; j++) {
    if (!coincide(holes[j])) {
      tx = holes[j].cx;
      ty = holes[j].cy;
      found = true;
    }
  }
  for (let j = i; j >= 0 && !found; j--) {
    if (!coincide(holes[j])) {
      tx = holes[j].cx;
      ty = holes[j].cy;
      found = true;
    }
  }
  const vx = tx - p.cx, vy = ty - p.cy;
  if (Math.hypot(vx, vy) < 1e-12) return 0;
  if (vy == 0) return vx < 0 ? Math.PI : 0;
  return Math.atan2(vy, vx);
}

function nearestNeighbourOrder(holes: BoreHole[], x0: number, y0: number): BoreHole[] {
  const rest = [...holes];
  const out: BoreHole[] = [];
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
    const h = rest.splice(best, 1)[0];
    out.push(h);
    x = h.cx;
    y = h.cy;
  }
  return out;
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates native helical bore G-code ([R151], [E82]) for internal vertical cylindrical bore walls,
 * circular blind-bore floors and horizontal circular hole-rim edges, with the FreeCAD `Path.Op.Helix`
 * toolpath TouchNC's FreeCAD backend produces: concentric inside-out helices (pitch `stepdownMm`,
 * default tool diameter), a finishing full circle at the bottom, vertical retracts and per-arc feed
 * override, holes grouped top-down by `(startZ, finalZ)` and ordered nearest-neighbour.
 */
export async function generateNativeBore(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpFailure => ({
    ok: false,
    opId: op.id,
    name: op.name || `Bore ${op.id}`,
    type: op.type || 'bore',
    error,
  });

  // 1. Tool validation (before any geometry work)
  const D = Number(tool?.diameterMm);
  if (!tool || !isFinite(D) || !(D > 0)) {
    return fail(`Tool T${tool?.number ?? op.toolNumber} has no valid diameter.`);
  }
  const toolType = String(tool.type || 'FLAT').trim().toUpperCase() || 'FLAT';
  if (!BORE_TOOL_TYPES.has(toolType)) {
    return fail(`Bore needs a flat, bull-nose or ball endmill; T${tool.number} (${tool.name}) is ${toolType}.`);
  }

  // 2. Parameters (touchnc_cam.py build_bore_ops + tc_for)
  const stockLeave = Math.max(0, Number(op.stockToLeaveMm) || 0);
  const depthOverride = op.depthMm != undefined && Number(op.depthMm) > 0 ? Number(op.depthMm) : undefined;
  const pitch = op.stepdownMm != undefined && Number(op.stepdownMm) > 0 ? Number(op.stepdownMm) : D;
  const stepoverPct = op.stepoverPercent != undefined && isFinite(Number(op.stepoverPercent))
    ? Math.max(1, Math.min(100, pyRoundInt(Number(op.stepoverPercent))))
    : BORE_DEFAULT_STEPOVER;
  const ccw = String(op.cutDirection || 'climb').toLowerCase() != 'conventional';
  const feed = op.feedMmPerMin != undefined && Number(op.feedMmPerMin) > 0 ? Number(op.feedMmPerMin) : 800;
  const vertFeed = Math.max(feed / 3, 50);
  const spindleRpm = Math.max(100, Math.round(Number(op.spindleRpm) || 12000));

  // 3. Targets
  const bm = new BoreModel(model, setup);
  const faceIds = (op.faceIds ?? []).map(Number).filter(i => Number.isInteger(i) && i >= 1 && i <= bm.faces.length);
  const edgeObjs = resolveOpEdges(bm.edges, op.edgeFaces ?? []);
  if (faceIds.length == 0 && edgeObjs.length == 0) {
    return fail('Bore operation requires target cylindrical bore face(s) or circular hole edge(s).');
  }

  const holes: BoreHole[] = [];
  const addHole = (
    cx: number, cy: number, diam: number, zTop: number, zBot: number, wallIds: number[], rimSag = 0, floorFid?: number,
  ) => {
    // Snap to 0.1 µm: removes float32 mesh-fit noise so arc feeds match FreeCAD's exact B-rep radius
    diam = Math.round(diam * 1e4) / 1e4;
    for (const h of holes) {
      if (Math.hypot(h.cx - cx, h.cy - cy) < MATCH_TOL && Math.abs(h.diam - diam) < MATCH_TOL
        && h.zTop >= zBot - MATCH_TOL && zTop >= h.zBot - MATCH_TOL) {
        h.zTop = Math.max(h.zTop, zTop);
        h.zBot = Math.min(h.zBot, zBot);
        for (const w of wallIds) h.wallIds.add(w);
        if (floorFid != undefined) h.floorIds.add(floorFid);
        return;
      }
    }
    const sibs = new Set(wallIds);
    if (wallIds.length > 0) {
      for (const s of bm.siblingWalls(cx, cy, diam / 2, zBot, zTop)) sibs.add(s);
      for (const s of sibs) {
        const f = bm.face(s)!;
        zTop = Math.max(zTop, f.bounds.max[2]);
        zBot = Math.min(zBot, f.bounds.min[2]);
      }
    }
    holes.push({
      cx, cy, diam, zTop, zBot,
      wallIds: sibs,
      floorIds: new Set(floorFid != undefined ? [floorFid] : []),
      rimSag,
      startZ: zTop,
      finalZ: zBot,
    });
  };

  // 3a. Cylindrical wall faces first, then circular bore floor faces
  const deferredFloors: number[] = [];
  for (const fid of faceIds) {
    const f = bm.face(fid)!;
    const offAxis = f.surfaceType == 'cylindrical' && f.axis ? offVerticalHoleReason(f.axis, 'bore') : null;
    if (offAxis) return fail(`Face #${fid}: ${offAxis}.`);  // [R181]
    if (bm.isVerticalCylinder(f)) {
      const side = bm.cylinderSide(f);
      if (side == 'external') {
        return fail(`Face #${fid} is an external cylinder (boss), not an internal bore.`);
      }
      if (side != 'internal') {
        return fail(`Face #${fid}: cannot tell whether this cylinder is an internal bore or an external boss.`);
      }
      addHole(f.center![0], f.center![1], 2 * f.radius!, f.bounds.max[2], f.bounds.min[2], [fid]);
    } else if (isHorizontalPlane(f, +1)) {
      deferredFloors.push(fid);
    } else {
      return fail(`Face #${fid} is not a vertical cylindrical bore face.`);
    }
  }

  for (const fid of deferredFloors) {
    const f = bm.face(fid)!;
    const fz = f.bounds.max[2];
    const rising: number[] = [];
    for (const eid of f.edgeIds) {
      const e = bm.edge(eid);
      if (!e) continue;
      for (const g of e.faceIds) {
        if (g == fid || rising.includes(g)) continue;
        const gf = bm.face(g);
        if (gf && Math.abs(gf.bounds.min[2] - fz) < MATCH_TOL && gf.bounds.max[2] > fz + MATCH_TOL && bm.isInternalCylinder(gf)) {
          rising.push(g);
        }
      }
    }
    if (rising.length == 0) {
      return fail(`Face #${fid} is not a circular bore floor (no vertical cylindrical bore wall rises from it).`);
    }
    const wf = bm.face(rising[0])!;
    const c = wf.center!, rad = wf.radius!;
    if (rising.some(g => {
      const gf = bm.face(g)!;
      return Math.hypot(gf.center![0] - c[0], gf.center![1] - c[1]) > MATCH_TOL || Math.abs(gf.radius! - rad) > MATCH_TOL;
    })) {
      return fail(`Face #${fid} borders multiple distinct cylinders; select the bore wall face(s) directly.`);
    }
    const zTop = Math.max(...rising.map(g => bm.face(g)!.bounds.max[2]));
    addHole(c[0], c[1], 2 * rad, zTop, fz, rising, 0, fid);
  }

  // 3b. Horizontal circular hole-rim edges
  for (const e of edgeObjs) {
    const offAxis = e.kind == 'circular' && e.axis ? offVerticalHoleReason(e.axis, 'bore') : null;
    if (offAxis) return fail(`Edge at Z${fmtFixed(e.bounds.max[2], 3)}: ${offAxis}.`);  // [R181]
    if (!isHorizontalEdge(e) || e.kind != 'circular' || !e.center || !(e.radius! > 0) || !e.axis || !isVerticalHoleAxis(e.axis)) {
      return fail(`Edge at Z${fmtFixed(e.bounds.max[2], 3)} is not a horizontal circular hole rim.`);
    }
    const cx = e.center[0], cy = e.center[1], rad = e.radius!;
    const diam = 2 * rad;
    const ez = e.bounds.max[2];
    const walls = e.faceIds.filter(g => {
      const gf = bm.face(g);
      return !!gf && bm.isInternalCylinder(gf) && Math.abs(gf.radius! - rad) < MATCH_TOL
        && Math.hypot(gf.center![0] - cx, gf.center![1] - cy) < MATCH_TOL;
    });
    if (walls.length > 0) {
      const zTop = Math.max(...walls.map(g => bm.face(g)!.bounds.max[2]));
      const zBot = Math.min(...walls.map(g => bm.face(g)!.bounds.min[2]));
      addHole(cx, cy, diam, zTop, zBot, walls);
      continue;
    }
    const bosses = e.faceIds.filter(g => {
      const gf = bm.face(g);
      return !!gf && bm.isVerticalCylinder(gf) && bm.cylinderSide(gf) != 'internal';
    });
    if (bosses.length > 0 || bm.isBossLikeRim(cx, cy, rad, ez - MATCH_TOL)) {
      return fail(`Circular edge at (${fmtFixed(cx, 2)}, ${fmtFixed(cy, 2)}) belongs to an external boss, not an internal bore.`);
    }
    if (depthOverride == undefined) {
      return fail(`Circular edge at (${fmtFixed(cx, 2)}, ${fmtFixed(cy, 2)}) has no cylindrical wall; specify depthMm.`);
    }
    let rimD = Infinity;
    for (let k = 1; k < e.points.length; k++) {
      const a = e.points[k - 1], b = e.points[k];
      rimD = Math.min(rimD, distPointToSegment2D(cx, cy, a[0], a[1], b[0], b[1]));
    }
    addHole(cx, cy, diam, ez, ez - depthOverride, [], isFinite(rimD) ? Math.max(0, rad - rimD) : 0);
  }

  if (holes.length == 0) {
    return fail('No circular bore holes found on the selected faces/edges.');
  }

  // 4. Tool diameter & stock-to-leave clearance, depths, open round hole reachable from above
  const stockTop = setup.workStockBounds.max[2];
  const modelTop = setup.workModelBounds.max[2];
  const verifyTargets = new Set<number>();
  for (const h of holes) {
    const at = `(${fmtFixed(h.cx, 2)}, ${fmtFixed(h.cy, 2)})`;
    if (D >= h.diam - 1e-4) {
      return fail(`Tool Ø${fmtG(D)} mm is too large for Ø${h.diam.toFixed(1)} mm bore at ${at}.`);
    }
    if (stockLeave > 0 && h.diam / 2 - D / 2 - stockLeave <= 1e-4) {
      return fail(
        `Tool Ø${fmtG(D)} mm with ${fmtG(stockLeave)} mm stock to leave does not fit inside Ø${h.diam.toFixed(1)} mm bore at ${at}.`,
      );
    }
    const startZ = h.zTop >= modelTop - MATCH_TOL && stockTop > h.zTop + 1e-4 ? stockTop : h.zTop;
    const finalZ = depthOverride != undefined ? h.zTop - depthOverride : h.zBot;
    if (startZ <= finalZ + 1e-4) {
      return fail(`Bore at ${at} has non-positive depth (start Z${fmtFixed(startZ, 3)}, final Z${fmtFixed(finalZ, 3)}).`);
    }
    h.startZ = startZ;
    h.finalZ = finalZ;

    // Leftover targets matching touchnc_cam.py's `_targets`: bore walls plus blind floors / seats reached
    for (const wfid of h.wallIds) verifyTargets.add(wfid);
    if (finalZ <= h.zBot + MATCH_TOL) {
      for (const ffid of h.floorIds) verifyTargets.add(ffid);
      const rad = h.diam / 2;
      for (const wfid of h.wallIds) {
        const wf = bm.face(wfid);
        if (!wf) continue;
        for (const eid of wf.edgeIds) {
          const we = bm.edge(eid);
          if (!we || !isHorizontalEdge(we) || Math.abs(we.bounds.max[2] - h.zBot) > MATCH_TOL) continue;
          for (const adj of we.faceIds) {
            if (adj == wfid) continue;
            const af = bm.face(adj);
            if (!af || !isHorizontalPlane(af, +1) || Math.abs(af.bounds.max[2] - h.zBot) > MATCH_TOL) continue;
            if (
              af.bounds.min[0] >= h.cx - rad - 0.1 && af.bounds.max[0] <= h.cx + rad + 0.1
              && af.bounds.min[1] >= h.cy - rad - 0.1 && af.bounds.max[1] <= h.cy + rad + 0.1
            ) {
              verifyTargets.add(adj);
            }
          }
        }
      }
    }

    // Safety beyond FreeCAD: the helix sweeps the disk of radius (bore - stock to leave) over the hole
    // and plunges through the corridor above its top. Part material intruding there (lugs or a smaller
    // step inside the circle, no hole at all, an overhang or narrower neck above) would be cut or
    // crashed into. The check radius stays inside the wall's own tessellation chords.
    const boreR = h.diam / 2;
    const sag = h.wallIds.size > 0 ? Math.max(...[...h.wallIds].map(id => bm.wallSag(bm.face(id)!))) : h.rimSag;
    const rChk = Math.min(boreR - stockLeave, boreR - sag - Math.max(0.05, 0.005 * boreR));
    if (rChk > 0.02) {
      const zLoIn = Math.max(finalZ, h.zBot) + MATCH_TOL;
      if (h.zTop > zLoIn + 1e-3 && !isCylinderClearOfMesh(model, setup, h.cx, h.cy, rChk, zLoIn, h.zTop)) {
        return fail(
          `Bore at ${at} has part material inside its Ø${h.diam.toFixed(1)} mm circle between Z${fmtFixed(zLoIn - MATCH_TOL, 3)} ` +
          `and Z${fmtFixed(h.zTop, 3)} (not an open round hole there); select the wall of a plain hole.`,
        );
      }
      if (modelTop > h.zTop + MATCH_TOL && !isCylinderClearOfMesh(model, setup, h.cx, h.cy, rChk, h.zTop - 0.01, modelTop)) {
        return fail(
          `Bore at ${at} is covered by part material above its top (Z${fmtFixed(h.zTop, 3)}): the tool cannot reach it from above.`,
        );
      }
    }
  }

  // 5. Group holes by (start, final) top-down so every group gets exact depths
  const groupMap = new Map<string, BoreGroup>();
  for (const h of holes) {
    const s = Math.round(h.startZ * 1000) / 1000;
    const fz = Math.round(h.finalZ * 1000) / 1000;
    const key = `${s}|${fz}`;
    let g = groupMap.get(key);
    if (!g) {
      g = {startZ: s, finalZ: fz, holes: []};
      groupMap.set(key, g);
    }
    g.holes.push(h);
  }
  const groups = [...groupMap.values()].sort((a, b) => (b.startZ - a.startZ) || (b.finalZ - a.finalZ));

  // 6. Emit helices (FreeCAD Helix + linking: clearance → XY → safe, inside-out passes, vertical retracts)
  const topRef = Math.max(stockTop, ...groups.map(g => g.startZ));
  const safeZ = topRef + SAFE_HEIGHT_OFFSET;
  const clearanceZ = topRef + CLEARANCE_HEIGHT_OFFSET;
  const em = new BoreEmitter(clearanceZ);
  let curX = 0, curY = 0; // work origin = FreeCAD StartPoint
  let holeNo = 0;

  for (const g of groups) {
    const ordered = nearestNeighbourOrder(g.holes, curX, curY);
    const height = g.startZ - g.finalZ;
    em.rapidZ(clearanceZ);
    for (let i = 0; i < ordered.length; i++) {
      const h = ordered[i];
      const theta = helixDirAngle(ordered, i);
      const cosT = Math.cos(theta), sinT = Math.sin(theta);
      holeNo++;
      em.comment(`hole ${holeNo}: D${fmt(h.diam)} X${fmt(h.cx)} Y${fmt(h.cy)}`);
      const radii = helixRadii(h.diam, D, stockLeave, stepoverPct);
      for (let k = 0; k < radii.length; k++) {
        const r = Math.max(0, radii[k]);
        const dx = r * cosT, dy = r * sinT;
        const sx = h.cx + dx, sy = h.cy + dy;
        if (i == 0 && k == 0) {
          em.rapidXY(sx, sy);
          em.rapidZ(safeZ);
        } else {
          em.rapidZ(safeZ);
          em.rapidXY(sx, sy);
        }
        if (r < MIN_HELIX_RADIUS) {
          // FreeCAD's zero-radius mode: peck straight down, retracting to the safe height each step
          const steps = Math.max(1, fcCeil(height / pitch));
          for (let s = 1; s <= steps; s++) {
            let zd = g.startZ - pitch * s;
            if (zd < g.finalZ || Math.abs(zd - g.finalZ) <= FC_TOL) zd = g.finalZ;
            em.rapidZ(safeZ);
            em.feedZ(zd, vertFeed);
          }
        } else {
          em.feedZ(g.startZ, vertFeed);
          const turns = Math.max(1, fcCeil(height / pitch));
          const zs = linspace(g.startZ, g.finalZ, 2 * turns + 1);
          for (let t = 1; t <= turns; t++) {
            em.arc(h.cx - dx, h.cy - dy, h.cx, h.cy, ccw, zs[2 * t - 1],
              boreArcFeedRate(r, D, zs[2 * t - 2] - zs[2 * t - 1], feed, vertFeed));
            em.arc(h.cx + dx, h.cy + dy, h.cx, h.cy, ccw, zs[2 * t],
              boreArcFeedRate(r, D, zs[2 * t - 1] - zs[2 * t], feed, vertFeed));
          }
          // FinishHelixCircle: a full circle at the bottom as two 180° arcs
          const finishFeed = boreArcFeedRate(r, D, 0, feed, vertFeed);
          em.arc(h.cx - dx, h.cy - dy, h.cx, h.cy, ccw, g.finalZ, finishFeed);
          em.arc(h.cx + dx, h.cy + dy, h.cx, h.cy, ccw, g.finalZ, finishFeed);
        }
        em.rapidZ(safeZ); // RetractFromWall = false: straight up
        curX = sx;
        curY = sy;
      }
    }
    em.rapidZ(clearanceZ);
  }

  const lines = em.lines;
  const diams = [...new Set(holes.map(h => Math.round(h.diam * 100) / 100))].sort((a, b) => a - b);
  const dStr = diams.length == 1 ? `Ø${fmtG(diams[0])} mm` : `Ø${fmtG(diams[0])}–Ø${fmtG(diams[diams.length - 1])} mm`;
  const deepest = Math.min(...holes.map(h => h.finalZ));
  const message = `Helical bore ${holes.length} hole(s) (${dStr}), deepest Z${fmtFixed(deepest, 3)}`
    + (stockLeave > 0 ? `, ${fmtG(stockLeave)} mm wall stock` : '');

  const verify: NativeVerifyMeta = {
    targets: [...verifyTargets].sort((a, b) => a - b),
    ...(depthOverride != undefined ? {targetZMin: deepest} : {}),
  };

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `Bore ${op.id}`,
    type: op.type || 'bore',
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
