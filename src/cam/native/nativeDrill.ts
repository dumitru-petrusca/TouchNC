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
  startSolidRapidFloor,
  WorkEdgeInfo,
  WorkFaceInfo,
} from './nativeCamCommon';
import {solidTopNear} from './nativeStartSolid';
import type {NativeVerifyMeta} from './nativeVerifyTypes';

/**
 * Native TypeScript port of `build_drill_ops` in `scripts/touchnc_cam.py` (`drill` / `spot_drill`,
 * [R149], [E80]): FreeCAD `Path.Op.Drilling` with its `G81` / `G83` cycles expanded into pure
 * `G0` / `G1` moves exactly as FreeCAD's `grbl` post (`DrillCycleExpander`) followed by TouchNC's
 * `fluidnc_fixups` emit them (sub-surface rapids become feed moves). No WASM is needed: holes come
 * from the B-rep face/edge metadata and the triangle mesh (slices for the open-centre and reach
 * checks).
 */

/** Tool types a `drill` operation accepts; untyped tools count as `FLAT` ([R149]). */
export const DRILL_TOOL_TYPES: ReadonlySet<string> = new Set(['DRILL', 'CENTER', 'SPOT_DRILL', 'FLAT']);
/** Tool types a `spot_drill` operation accepts ([R149]). */
export const SPOT_DRILL_TOOL_TYPES: ReadonlySet<string> = new Set(['SPOT_DRILL', 'CENTER', 'CHAMFER', 'V', 'COUNTER', 'DRILL']);
/** Default included tip angle per tool type (`touchnc_cam_post.DEFAULT_TIP_ANGLE`); `V` bits must give one. */
const DEFAULT_TIP_ANGLE: { [type: string]: number } = {CHAMFER: 90, SPOT_DRILL: 90, COUNTER: 90, CENTER: 90, DRILL: 118};
/** Tool types with a pointed tip (when their tip angle is known). */
const POINTED_TYPES: ReadonlySet<string> = new Set(['DRILL', 'CENTER', 'SPOT_DRILL', 'CHAMFER', 'V', 'COUNTER']);
/** Deepest default spot depth (mm) when `depthMm` is omitted. */
const SPOT_DRILL_DEFAULT_DEPTH = 1.5;
/** Plunge feed (mm/min) when the operation gives none (drills plunge at full feed). */
const DEFAULT_DRILL_FEED = 150;
/** Coaxial tolerance (mm) for rim edges, cone bottoms and cylinders (as touchnc_cam.py). */
const COAXIAL_TOL = 0.05;
/** Hole centres closer than this (mm) are one hole (split half-cylinders, coaxial counterbores). */
const MERGE_TOL = 0.01;
/** `peckDepthMm` range ([R149]). */
const PECK_MIN = 0.05;
const PECK_MAX = 1000;
/** FreeCAD's `G83` expansion re-enters this fraction of the peck above the previous depth. */
const PECK_CLEARANCE = 0.05;
/** Retract plane R (mm) above a start below the stock top, e.g. a counterbore floor ([R230]). */
const SUNK_START_CLEARANCE = 1;
/** `startZ` range (work Z, mm). */
const START_Z_LIMIT = 10000;

// ------------------------------------------------------------------ Work-space triangle mesh

/**
 * The part's triangles transformed once into work coordinates, with cached horizontal slices.
 * Used for face normals, conical bottom fitting, the open-centre (boss) check and the check that
 * nothing of the part covers a hole from above.
 */
class WorkMesh {
  /** Per part: work-space vertex positions (3 per vertex) and the triangle index buffer. */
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

  /** Calls `cb` with the work-space corners of every triangle of `face`. */
  forFaceTriangles(face: StepFace, cb: (a: Pt3, b: Pt3, c: Pt3) => void): void {
    const part = this.parts[face.meshIndex];
    if (!part) return;
    const {pos, idx} = part;
    for (let t = face.firstTriangle; t <= face.lastTriangle; t++) {
      const i0 = idx[3 * t] * 3, i1 = idx[3 * t + 1] * 3, i2 = idx[3 * t + 2] * 3;
      cb([pos[i0], pos[i0 + 1], pos[i0 + 2]], [pos[i1], pos[i1 + 1], pos[i1 + 2]], [pos[i2], pos[i2 + 1], pos[i2 + 2]]);
    }
  }

  /** Distinct work-space vertices of `face`. */
  faceVertices(face: StepFace): Pt3[] {
    const part = this.parts[face.meshIndex];
    if (!part) return [];
    const {pos, idx} = part;
    const seen = new Set<number>();
    const out: Pt3[] = [];
    for (let k = face.firstTriangle * 3; k <= face.lastTriangle * 3 + 2; k++) {
      const v = idx[k];
      if (seen.has(v)) continue;
      seen.add(v);
      out.push([pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]]);
    }
    return out;
  }

  /** Unordered segments (x0, y0, x1, y1) where the triangles cross the plane `z` (cached). */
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
            const x = pos[p] + u * (pos[q] - pos[p]), y = pos[p + 1] + u * (pos[q + 1] - pos[p + 1]);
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

  /**
   * True when (x, y, z) is inside the part: even-odd crossings of the slice at `z`, voted over three
   * rays so a ray grazing a slice vertex or a small gap in the mesh cannot flip the answer.
   */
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

  /**
   * True when part material lies within `r` of the vertical line (cx, cy) between `zLo` and `zHi`:
   * a triangle crossing that cylinder, or the whole cylinder inside the solid (as
   * `isCylinderClearOfMesh`, on the cached work-space triangles).
   */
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
    // No triangle crosses the cylinder: it is either all air or all inside the solid
    return this.solidAt(cx, cy, Math.min(zHi, zLo + 0.05));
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

/** Two decimals without a negative zero (centres fitted to a mesh come out as -0.0000001). */
function fix2(v: number): string {
  return (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);
}

function distToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  const ex = ax + t * dx - px, ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

// ------------------------------------------------------------------ Hole geometry

/** A vertical cylindrical face (`_vertical_cylinder_info`): centre, radius, Z range, hole or boss. */
interface CylinderInfo {
  cx: number
  cy: number
  r: number
  zTop: number
  zBot: number
  /** Normals point toward the axis (an internal hole wall), else an outer boss. */
  isHole: boolean
}

/** A vertical conical face whose normals point toward the axis (`_vertical_cone_info`). */
interface ConeInfo {
  cx: number
  cy: number
  rMax: number
  zTop: number
  zBot: number
  /** Normals point up (a drill-point bottom or countersink opening upward). */
  isBottom: boolean
}

/** Least-squares circle through 2D points (Kåsa fit about the centroid), with the worst radial error. */
function fitCircle(pts: Pt2[]): { cx: number, cy: number, r: number, err: number } | null {
  const n = pts.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (const p of pts) {
    mx += p[0];
    my += p[1];
  }
  mx /= n;
  my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of pts) {
    const u = p[0] - mx, v = p[1] - my;
    suu += u * u;
    svv += v * v;
    suv += u * v;
    suuu += u * u * u;
    svvv += v * v * v;
    suvv += u * v * v;
    svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12) return null;
  const bu = 0.5 * (suuu + suvv), bv = 0.5 * (svvv + svuu);
  const uc = (bu * svv - bv * suv) / det;
  const vc = (bv * suu - bu * suv) / det;
  const cx = mx + uc, cy = my + vc;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  let err = 0;
  for (const p of pts) err = Math.max(err, Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r));
  return {cx, cy, r, err};
}

class HoleGeometry {
  private readonly cones = new Map<number, ConeInfo | null>();
  private readonly cylinders = new Map<number, CylinderInfo | null>();

  constructor(
    readonly faces: WorkFaceInfo[],
    readonly edges: WorkEdgeInfo[],
    readonly mesh: WorkMesh,
  ) {
  }

  face(id: number): WorkFaceInfo | undefined {
    return this.faces[id - 1];
  }

  /** `_vertical_cylinder_info`: vertical cylindrical face, hole when its normals face the axis. */
  cylinder(id: number): CylinderInfo | null {
    if (this.cylinders.has(id)) return this.cylinders.get(id)!;
    const f = this.face(id);
    let info: CylinderInfo | null = null;
    if (f && f.surfaceType == 'cylindrical' && f.axis && f.center && f.radius != undefined && f.radius > 0
      && isVerticalHoleAxis(f.axis)) {
      const cx = f.center[0], cy = f.center[1];
      let vote = 0;
      this.mesh.forFaceTriangles(f.raw, (a, b, c) => {
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz;
        const px = (a[0] + b[0] + c[0]) / 3, py = (a[1] + b[1] + c[1]) / 3;
        vote += nx * (cx - px) + ny * (cy - py) > 0 ? Math.hypot(nx, ny) : -Math.hypot(nx, ny);
      });
      info = {cx, cy, r: f.radius, zTop: f.bounds.max[2], zBot: f.bounds.min[2], isHole: vote > 0};
    }
    this.cylinders.set(id, info);
    return info;
  }

  /**
   * `_vertical_cone_info`: a curved face whose vertices lie on a cone around a vertical axis (rings
   * of equal Z are circles about one centre and the radius is linear in Z) with normals toward the
   * axis; `null` for anything else (including outward bosses' cones).
   */
  cone(id: number): ConeInfo | null {
    if (this.cones.has(id)) return this.cones.get(id)!;
    const info = this.computeCone(id);
    this.cones.set(id, info);
    return info;
  }

  private computeCone(id: number): ConeInfo | null {
    const f = this.face(id);
    if (!f || f.surfaceType != 'curved') return null;
    const verts = this.mesh.faceVertices(f.raw);
    if (verts.length < 4) return null;
    // Axis: circle fitted to the widest ring of vertices sharing one Z
    const rings = new Map<number, Pt2[]>();
    for (const v of verts) {
      const k = Math.round(v[2] * 1000);
      let ring = rings.get(k);
      if (!ring) rings.set(k, ring = []);
      ring.push([v[0], v[1]]);
    }
    let axis: { cx: number, cy: number, r: number, err: number } | null = null;
    for (const ring of rings.values()) {
      if (ring.length < 3) continue;
      const c = fitCircle(ring);
      if (c && c.err <= Math.max(0.01, 0.005 * c.r) && (!axis || c.r > axis.r)) axis = c;
    }
    if (!axis || axis.r < 1e-3) return null;
    const {cx, cy} = axis;
    // Radius linear in Z (least squares), every vertex on that cone
    let sz = 0, sr = 0, szz = 0, szr = 0, rMax = 0;
    const rz: Array<[number, number]> = verts.map(v => [Math.hypot(v[0] - cx, v[1] - cy), v[2]]);
    for (const [r, z] of rz) {
      sz += z;
      sr += r;
      szz += z * z;
      szr += z * r;
      rMax = Math.max(rMax, r);
    }
    const n = rz.length;
    const den = n * szz - sz * sz;
    if (Math.abs(den) < 1e-12) return null;
    const slope = (n * szr - sz * sr) / den;
    const icpt = (sr - slope * sz) / n;
    if (Math.abs(slope) < 0.02) return null;  // a cylinder, not a cone
    const tol = Math.max(0.02, 0.01 * rMax);
    for (const [r, z] of rz) {
      if (Math.abs(r - (slope * z + icpt)) > tol) return null;
    }
    // Normals: toward the axis (hole side) and their mean vertical direction
    let vote = 0, nzSum = 0, areaSum = 0;
    this.mesh.forFaceTriangles(f.raw, (a, b, c) => {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len < 1e-14) return;
      const px = (a[0] + b[0] + c[0]) / 3, py = (a[1] + b[1] + c[1]) / 3;
      vote += nx * (cx - px) + ny * (cy - py) > 0 ? len : -len;
      nzSum += nz;
      areaSum += len;
    });
    if (areaSum <= 0 || vote <= 0) return null;
    return {cx, cy, rMax, zTop: f.bounds.max[2], zBot: f.bounds.min[2], isBottom: nzSum / areaSum > 0.05};
  }

  /** `find_coaxial_cone_bottom`: an upward-facing coaxial cone below a bottom edge of the cylinder. */
  coneBottom(cylId: number, cyl: CylinderInfo): { faceId: number, zMin: number } | null {
    const f = this.face(cylId);
    if (!f) return null;
    for (const eid of f.edgeIds) {
      const e = this.edges[eid - 1];
      if (!e || Math.abs(e.bounds.max[2] - cyl.zBot) > 0.05) continue;
      for (const g of e.faceIds) {
        if (g == cylId) continue;
        const ci = this.cone(g);
        if (ci && ci.isBottom && Math.hypot(ci.cx - cyl.cx, ci.cy - cyl.cy) < COAXIAL_TOL && ci.zBot < cyl.zBot - 1e-3) {
          return {faceId: g, zMin: ci.zBot};
        }
      }
    }
    return null;
  }
}

// ------------------------------------------------------------------ Holes, depths and ordering

interface Hole {
  cx: number
  cy: number
  /** Largest radius of the merged features (FreeCAD's hole radius). */
  r: number
  /** Smallest radius of the merged features (e.g. the hole under a counterbore). */
  rMin: number
  zTop: number
  zBot: number
  hasConeBottom: boolean
  /** Hole wall / cone faces that define it (empty for a lone rim edge). */
  faceIds: number[]
}

interface HoleGroup {
  /** Where the cycle starts ([R230]): the hole top, the start solid's material over it, or `startZ`. */
  startZ: number
  finalZ: number
  holes: Hole[]
}

/** `add_hole`: merges holes sharing a centre (split half-cylinders, coaxial steps). */
function addHole(holes: Hole[], h: Hole): void {
  const same = holes.find(o => Math.hypot(o.cx - h.cx, o.cy - h.cy) < MERGE_TOL);
  if (!same) {
    holes.push(h);
    return;
  }
  same.zTop = Math.max(same.zTop, h.zTop);
  same.zBot = Math.min(same.zBot, h.zBot);
  same.r = Math.max(same.r, h.r);
  same.rMin = Math.min(same.rMin, h.rMin);
  same.hasConeBottom ||= h.hasConeBottom;
  for (const id of h.faceIds) if (!same.faceIds.includes(id)) same.faceIds.push(id);
}

/**
 * Visiting order: nearest neighbour from `start`, then 2-opt and or-opt (moving runs of 1–3 holes)
 * on the open path, like FreeCAD's TSP hole sorting from the start point. Ties keep the selection
 * order, so results are deterministic.
 */
function orderHoles(holes: Hole[], start: Pt2): Hole[] {
  const rest = [...holes];
  const path: Hole[] = [];
  let px = start[0], py = start[1];
  while (rest.length) {
    let best = 0, bestD = Infinity;
    rest.forEach((h, i) => {
      const d = Math.hypot(h.cx - px, h.cy - py);
      if (d < bestD - 1e-9) {
        bestD = d;
        best = i;
      }
    });
    const h = rest.splice(best, 1)[0];
    path.push(h);
    px = h.cx;
    py = h.cy;
  }
  const n = path.length;
  if (n < 3 || n > 250) return path;
  const pt = (i: number): Pt2 => i < 0 ? start : [path[i].cx, path[i].cy];
  const dist = (p: Pt2, q: Pt2) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  for (let pass = 0, improved = true; improved && pass < 50; pass++) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        // reverse path[i..j]: edges (i-1, i) and (j, j+1) become (i-1, j) and (i, j+1)
        const before = dist(pt(i - 1), pt(i)) + (j + 1 < n ? dist(pt(j), pt(j + 1)) : 0);
        const after = dist(pt(i - 1), pt(j)) + (j + 1 < n ? dist(pt(i), pt(j + 1)) : 0);
        if (after < before - 1e-7) {
          path.splice(i, j - i + 1, ...path.slice(i, j + 1).reverse());
          improved = true;
        }
      }
    }
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        // take path[i..i+len-1] out and put it back where it costs least (either way round)
        const gain = dist(pt(i - 1), pt(i)) + (i + len < n ? dist(pt(i + len - 1), pt(i + len)) - dist(pt(i - 1), pt(i + len)) : 0);
        const run = path.splice(i, len);
        const f: Pt2 = [run[0].cx, run[0].cy], l: Pt2 = [run[len - 1].cx, run[len - 1].cy];
        let bestJ = -2, bestCost = gain - 1e-7, bestRev = false;
        for (let j = -1; j < path.length; j++) {
          const p = pt(j), hasQ = j + 1 < path.length, q = hasQ ? pt(j + 1) : p;
          const base = hasQ ? dist(p, q) : 0;
          const fwd = dist(p, f) + (hasQ ? dist(l, q) : 0) - base;
          const rev = dist(p, l) + (hasQ ? dist(f, q) : 0) - base;
          if (fwd < bestCost) {
            bestCost = fwd;
            bestJ = j;
            bestRev = false;
          }
          if (rev < bestCost) {
            bestCost = rev;
            bestJ = j;
            bestRev = true;
          }
        }
        if (bestJ > -2) {
          path.splice(bestJ + 1, 0, ...(bestRev ? run.reverse() : run));
          improved = true;
        } else {
          path.splice(i, 0, ...run);
        }
      }
    }
  }
  return path;
}

/**
 * One hole's cycle at (x, y), starting and ending at the retract plane `R`: FreeCAD's `G81`
 * (`G1` to depth, `G0` back to R) or `G83` (pecks of `peck` measured from R, a full `G0` retract
 * to R after each, and a return to `0.05 · peck` above the previous depth before the next one,
 * a feed move when that is below the stock top as `fluidnc_fixups` makes it).
 */
function emitCycle(lines: string[], x: number, y: number, R: number, zFinal: number, peck: number | undefined,
                   feed: number, stockTop: number): void {
  const X = fmt(x), Y = fmt(y), F = fmt(feed);
  const g1 = (z: number) => `G1 X${X} Y${Y} Z${fmt(z)} F${F}`;
  const g0 = (z: number) => `G0 X${X} Y${Y} Z${fmt(z)}`;
  if (!peck) {
    lines.push(g1(zFinal), g0(R));
    return;
  }
  let prev = R;
  for (let k = 1; ; k++) {
    let next = R - k * peck;
    const last = next <= zFinal + 1e-3;
    if (last) next = zFinal;
    if (k > 1) {
      const approach = prev + PECK_CLEARANCE * peck;
      lines.push(approach >= stockTop - 1e-6 ? g0(approach) : g1(approach));
    }
    lines.push(g1(next), g0(R));
    if (last) return;
    prev = next;
  }
}

// ------------------------------------------------------------------ Main entry point

/**
 * Generates FluidNC-ready `drill` / `spot_drill` G-code natively ([R149], [E80]), matching
 * `build_drill_ops` in `scripts/touchnc_cam.py` posted through FreeCAD's `grbl` post and
 * `fluidnc_fixups`: same targets, tool checks, depths, heights and pure `G0`/`G1` cycles.
 */
export async function generateNativeDrill(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const isSpot = op.type == 'spot_drill';
  const fail = (error: string): NativeOpFailure => ({ok: false, opId: op.id, name: op.name, type: op.type, error});
  if (op.type != 'drill' && !isSpot) {
    return fail(`The native drill generator does not handle "${op.type}" operations.`);
  }

  // 1. Tool ([R149]): same accepted types, default tip angles and messages as touchnc_cam.py
  const toolNum = tool?.number ?? op.toolNumber;
  const toolD = Number(tool?.diameterMm);
  if (!tool || !isFinite(toolD) || toolD <= 0) {
    return fail(`Tool T${toolNum} has no valid diameter.`);
  }
  const toolType = String(tool.type || 'FLAT').toUpperCase();
  const tipAngle = tool.tipAngleDeg != undefined ? Number(tool.tipAngleDeg) : DEFAULT_TIP_ANGLE[toolType];
  const angleOk = tipAngle != undefined && isFinite(tipAngle) && tipAngle >= 1 && tipAngle < 180;
  if (isSpot) {
    if (!SPOT_DRILL_TOOL_TYPES.has(toolType)) {
      return fail(`Spot drill needs a spot drill, center drill, chamfer, V-bit, countersink or drill tool; T${tool.number} (${tool.name}) is ${toolType}.`);
    }
    if (toolType == 'V' && !(tool.tipAngleDeg != undefined && angleOk)) {
      return fail(`T${tool.number} (${tool.name}) has no tip angle: set tipAngleDeg in the tool table.`);
    }
  } else if (!DRILL_TOOL_TYPES.has(toolType)) {
    return fail(`Drill needs a drill, center drill, spot drill or flat tool; T${tool.number} (${tool.name}) is ${toolType}.`);
  }
  const toolR = toolD / 2;
  const tanHalf = POINTED_TYPES.has(toolType) && angleOk ? Math.tan((tipAngle! / 2) * Math.PI / 180) : undefined;
  const tipHeight = tanHalf != undefined ? toolR / Math.max(tanHalf, 1e-6) : 0;

  let peck: number | undefined;
  if (!isSpot && op.peckDepthMm != undefined && Number(op.peckDepthMm) > 0) {
    peck = Number(op.peckDepthMm);
    if (!(peck >= PECK_MIN && peck <= PECK_MAX)) {
      return fail(`peckDepthMm must be a number from ${PECK_MIN} to ${PECK_MAX}.`);
    }
  }
  const explicitDepth = op.depthMm != undefined && isFinite(Number(op.depthMm)) && Number(op.depthMm) > 0
    ? Number(op.depthMm)
    : undefined;
  let startOverride: number | undefined;
  if (op.startZ != undefined) {
    startOverride = Number(op.startZ);
    if (!(Math.abs(startOverride) <= START_Z_LIMIT)) {
      return fail(`startZ must be a number from ${-START_Z_LIMIT} to ${START_Z_LIMIT}.`);
    }
  }
  const feed = op.feedMmPerMin != undefined && Number(op.feedMmPerMin) > 0 ? Number(op.feedMmPerMin) : DEFAULT_DRILL_FEED;
  const spindleRpm = Math.max(100, Math.round(op.spindleRpm || 12000));
  const stockTop = setup.workStockBounds.max[2];

  // 2. Targets: hole wall (or cone) faces and circular hole-rim edges
  const mesh = new WorkMesh(model, setup);
  const geo = new HoleGeometry(getWorkFaces(model, setup), getWorkEdges(model, setup), mesh);
  const holes: Hole[] = [];

  /** A cylinder target must be an internal hole whose centre is open just below its top. */
  const checkHoleCylinder = (what: string, cyl: CylinderInfo): string | null => {
    const probeZ = cyl.zTop - Math.max(1e-3, Math.min(0.05, 0.25 * (cyl.zTop - cyl.zBot)));
    if (mesh.solidAt(cyl.cx, cyl.cy, probeZ)) {
      return `${what} is not an open hole: its centre X${fmt(cyl.cx)} Y${fmt(cyl.cy)} is solid material.`;
    }
    return null;
  };

  const verb = isSpot ? 'spot drill' : 'drill';
  for (const fid of op.faceIds ?? []) {
    if (!Number.isInteger(fid) || fid < 1 || fid > geo.faces.length) continue;  // as touchnc_cam.py
    const wf = geo.face(fid);
    const offAxis = wf?.surfaceType == 'cylindrical' && wf.axis ? offVerticalHoleReason(wf.axis, verb) : null;
    if (offAxis) return fail(`Face #${fid}: ${offAxis}.`);  // [R181]
    const cyl = geo.cylinder(fid);
    if (cyl) {
      if (!cyl.isHole) return fail(`Face #${fid} is an outer cylindrical boss, not a hole.`);
      const err = checkHoleCylinder(`Face #${fid}`, cyl);
      if (err) return fail(err);
      const faceIds = [fid];
      let zBot = cyl.zBot, hasCone = false;
      const cone = geo.coneBottom(fid, cyl);
      if (cone) {
        zBot = Math.min(zBot, cone.zMin);
        faceIds.push(cone.faceId);
        hasCone = true;
      }
      addHole(holes, {cx: cyl.cx, cy: cyl.cy, r: cyl.r, rMin: cyl.r, zTop: cyl.zTop, zBot, hasConeBottom: hasCone, faceIds});
      continue;
    }
    const cone = geo.cone(fid);
    if (cone) {
      addHole(holes, {
        cx: cone.cx, cy: cone.cy, r: cone.rMax, rMin: cone.rMax, zTop: cone.zTop, zBot: cone.zBot,
        hasConeBottom: cone.isBottom, faceIds: [fid],
      });
      continue;
    }
    return fail(`Face #${fid} is not a vertical cylindrical hole face (select hole wall faces or circular hole-rim edges).`);
  }

  for (const e of resolveOpEdges(geo.edges, op.edgeFaces ?? [])) {
    const offAxis = e.kind == 'circular' && e.axis ? offVerticalHoleReason(e.axis, verb) : null;
    if (offAxis) return fail(`Edge at Z${e.bounds.max[2].toFixed(3)}: ${offAxis}.`);  // [R181]
    if (e.kind != 'circular' || !e.center || !(e.radius! > 0) || !e.axis || !isVerticalHoleAxis(e.axis) || !isHorizontalEdge(e)) {
      return fail(`Edge at Z${e.bounds.max[2].toFixed(3)} is not a horizontal circular hole rim edge.`);
    }
    const ex = e.center[0], ey = e.center[1], ez = e.bounds.max[2];
    let found: { id: number, cyl: CylinderInfo } | null = null;
    let bossEdge = false;
    for (const g of e.faceIds) {
      const cyl = geo.cylinder(g);
      if (!cyl || Math.hypot(cyl.cx - ex, cyl.cy - ey) >= COAXIAL_TOL) continue;
      if (!cyl.isHole) {
        bossEdge = true;
      } else if (cyl.zBot < ez - 0.05) {
        found = {id: g, cyl};
        break;
      }
    }
    if (bossEdge && !found) {
      return fail(`Circular edge at (${fix2(ex)}, ${fix2(ey)}) belongs to an outer boss, not a hole.`);
    }
    if (found) {
      const {id, cyl} = found;
      const err = checkHoleCylinder(`The hole of the edge at (${fix2(ex)}, ${fix2(ey)})`, cyl);
      if (err) return fail(err);
      const faceIds = [id];
      let zBot = cyl.zBot, hasCone = false;
      const cone = geo.coneBottom(id, cyl);
      if (cone) {
        zBot = Math.min(zBot, cone.zMin);
        faceIds.push(cone.faceId);
        hasCone = true;
      }
      addHole(holes, {cx: cyl.cx, cy: cyl.cy, r: cyl.r, rMin: cyl.r, zTop: Math.max(ez, cyl.zTop), zBot, hasConeBottom: hasCone, faceIds});
    } else {
      addHole(holes, {cx: ex, cy: ey, r: e.radius!, rMin: e.radius!, zTop: ez, zBot: ez, hasConeBottom: false, faceIds: []});
    }
  }

  if (holes.length == 0) {
    return fail(`${isSpot ? 'Spot drill' : 'Drill'} operation requires cylindrical hole face(s) or circular hole-rim edge(s).`);
  }

  // 3. Reach: nothing of the part may cover a hole between its top and the top of the stock
  const topZ = Math.max(stockTop, mesh.maxZ);
  for (const h of holes) {
    const rCheck = 0.9 * Math.min(h.rMin, toolR);
    if (mesh.columnBlocked(h.cx, h.cy, rCheck, h.zTop + 0.02, topZ + 0.01)) {
      return fail(`The hole at X${fmt(h.cx)} Y${fmt(h.cy)} (top Z${fmt(h.zTop)}) is covered by the part above it: it cannot be drilled from the top of this setup.`);
    }
  }

  // 4. Depths (from the hole top) and starts ([R230]), grouped by (start, final) like FreeCAD's one
  // Drilling op per group
  const partZMin = mesh.minZ;
  const groups: HoleGroup[] = [];
  const solid = input.startSolid;
  let sunkStarts = 0;
  for (const h of holes) {
    const startZ = h.zTop;
    let finalZ: number;
    if (isSpot) {
      let d: number;
      if (explicitDepth != undefined) {
        d = explicitDepth;
      } else {
        const cands = [SPOT_DRILL_DEFAULT_DEPTH, toolR * 0.6];
        if (tanHalf != undefined && h.r > 0) cands.push(h.r * 0.8 / Math.max(tanHalf, 1e-6));
        const holeDepth = h.zTop - h.zBot;
        if (holeDepth > 0.1) cands.push(holeDepth);
        d = Math.max(0.2, Math.min(...cands));
      }
      finalZ = startZ - d;
    } else if (explicitDepth != undefined) {
      finalZ = startZ - explicitDepth;
    } else {
      if (h.zBot >= startZ - 0.01) {
        return fail('Could not determine hole depth from the selected edge(s); specify depthMm or select the cylindrical hole face(s).');
      }
      const through = !h.hasConeBottom && h.zBot <= partZMin + 0.05;
      finalZ = through && tipHeight > 0 ? h.zBot - tipHeight : h.zBot;
    }
    // automatic start: the hole top, or the starting solid's material over the hole when lower
    let autoStart = startZ;
    if (solid) {
      const matTop = Math.ceil(solidTopNear(solid, [{pts: [[h.cx, h.cy]], closed: false}], toolR) * 1000) / 1000;
      if (matTop < startZ - 1e-3 && matTop > finalZ + 1e-3) autoStart = matTop;
    }
    let start = autoStart;
    if (startOverride != undefined) {
      if (startOverride <= finalZ + 1e-3) {
        return fail(`startZ ${fmt(startOverride)} is not above the bottom of the hole at X${fmt(h.cx)} Y${fmt(h.cy)} (Z${fmt(finalZ)}).`);
      }
      start = startOverride;
      if (start < autoStart - 1e-3) sunkStarts++;
    }
    const g = groups.find(o => Math.abs(o.startZ - start) < 5e-4 && Math.abs(o.finalZ - finalZ) < 5e-4);
    if (g) {
      g.holes.push(h);
    } else {
      groups.push({startZ: start, finalZ, holes: [h]});
    }
  }

  // 5. Motion ([R230]): clearance plane, travel plane (= FreeCAD's SafeHeight) and the peck retract
  // plane R: the travel plane for a start at or above the stock top, else just above the start. With a
  // starting solid the rapid down from the travel plane stops 2 mm above its material near the hole
  // ([R211]); pecking feeds from there to R (a single plunge feeds on to the bottom) and retracts to R
  // between pecks. Without one the rapid stops at the travel plane, as FreeCAD's.
  const lines: string[] = [];
  let curZ = Math.max(stockTop + 5, groups[0].startZ + 5);
  lines.push(`G0 Z${fmt(curZ)}`);
  let cur: Pt2 = [0, 0];
  for (const g of groups) {
    const safeZ = Math.max(stockTop + 3, g.startZ + 2);
    const clearZ = Math.max(stockTop + 5, g.startZ + 5);
    const R = g.startZ >= stockTop - 1e-3 ? safeZ : g.startZ + SUNK_START_CLEARANCE;
    const retract = peck ? R : safeZ;
    if (Math.abs(curZ - clearZ) > 1e-9) lines.push(`G0 Z${fmt(clearZ)}`);
    const ordered = orderHoles(g.holes, cur);
    ordered.forEach((h, i) => {
      const X = fmt(h.cx), Y = fmt(h.cy);
      const stop = solid
        ? Math.min(safeZ, Math.max(R, Math.ceil(startSolidRapidFloor(solid, Number(X), Number(Y), toolR) * 1000) / 1000))
        : safeZ;
      if (i == 0) {
        lines.push(`G0 X${X} Y${Y}`, `G0 Z${fmt(stop)}`);
      } else {
        lines.push(`G0 X${X} Y${Y} Z${fmt(safeZ)}`);
        if (stop < safeZ - 1e-9) lines.push(`G0 X${X} Y${Y} Z${fmt(stop)}`);
      }
      if (peck && stop > R + 1e-9) lines.push(`G1 X${X} Y${Y} Z${fmt(R)} F${fmt(feed)}`);
      emitCycle(lines, h.cx, h.cy, retract, g.finalZ, peck, feed, stockTop);
      if (i < ordered.length - 1 && retract < safeZ - 1e-9) lines.push(`G0 X${X} Y${Y} Z${fmt(safeZ)}`);
    });
    lines.push(`G0 Z${fmt(clearZ)}`);
    curZ = clearZ;
    const last = ordered[ordered.length - 1];
    cur = [last.cx, last.cy];
  }

  const deepest = Math.min(...groups.map(g => g.finalZ));
  let message = isSpot
    ? `Spot drill ${holes.length} hole(s), deepest Z${deepest.toFixed(3)}`
    : `Drill ${holes.length} hole(s)${peck != undefined ? `, peck ${peck.toFixed(2)} mm` : ''}, deepest Z${deepest.toFixed(3)}`;
  if (!isSpot && (toolType == 'DRILL' || toolType == 'FLAT')) {
    // Like touchnc_cam.py the size is not refused (the gouge check reports it), only pointed out
    const smaller = holes.filter(h => toolD > 2 * h.rMin + 0.01);
    if (smaller.length) {
      const which = smaller.length < holes.length ? `${smaller.length} of ${holes.length} holes`
        : holes.length == 1 ? 'the hole' : `all ${holes.length} holes`;
      const dias = [...new Set(smaller.map(h => `Ø${(2 * h.rMin).toFixed(3)}`))].join(', ');
      message += `; T${tool.number} Ø${toolD.toFixed(3)} is wider than ${which} (${dias})`;
    }
  }
  if (sunkStarts > 0 && startOverride != undefined) {
    const which = sunkStarts == holes.length ? (holes.length == 1 ? 'the hole' : `all ${holes.length} holes`) : `${sunkStarts} of ${holes.length} holes`;
    message += `; start Z${startOverride.toFixed(3)} is below the material over ${which}: the first ${peck != undefined ? 'peck' : 'plunge'} cuts from the material top`;
  }

  // Verification metadata like touchnc_cam.py's `_coneFineMm` / `_targets` / `_targetZMin` ([R149]):
  // a spot drill leaves the hole depth for the following drill op (no leftover target faces).
  const verify: NativeVerifyMeta = {
    targets: isSpot ? [] : [...new Set(holes.flatMap(h => h.faceIds))].sort((a, b) => a - b),
    ...(tipHeight > 0 ? {coneFineMm: Math.min(tipHeight, 2.5)} : {}),
    ...(!isSpot && explicitDepth != undefined ? {targetZMin: deepest} : {}),
  };

  const res: NativeOpSuccess = {
    ok: true,
    opId: op.id,
    name: op.name || `${isSpot ? 'Spot drill' : 'Drill'} ${op.id}`,
    type: op.type,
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
