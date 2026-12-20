import type {StepModel} from '../../step/stepModel';
import {SolidRayCaster, StartSolidMesh} from './nativeStartSolid';
import type {CamGenerateOpPayload, CamGenerateSetupPayload} from '../camGenerator';
import type {CamLeftForLater, CamLeftoverFace, CamLeftoverOp, CamLeftoverReport, CamPlanLeftover} from '../camDeviation';
import {
  getWorkEdges, getWorkFaces, isHorizontalPlane, Pt3, resolveOpEdges, WorkEdgeInfo, WorkFaceInfo,
} from './nativeCamCommon';
import type {NativeLeftoverCheck, NativeVerifyOp, SweptBand} from './nativeVerifyTypes';

/**
 * Native leftover check ([R126]-[R130]): a port of `leftover_check` in `scripts/touchnc_cam.py` (the
 * FreeCAD reference) for the native TS/WASM CAM engine.
 *
 * Remaining material on every operation's target faces after the operations simulated together up
 * to it (context-only earlier operations included), in plan order. Sample points on each target face
 * (a grid inset from the face boundary) shoot a ray along the outward normal; material ends where the
 * ray enters a swept band of this or an earlier operation (minus the band's cutter shrink), leaves
 * the raw stock, or re-enters the finished part. Over-tolerance material that a LATER operation
 * removes is attributed to it ([R129]); statistics are area-weighted with a robust 99th percentile
 * ([R128]); with `planCheck` the final stock is compared with the union of all target faces ([R130]).
 *
 * STEP faces are triangle sets here (no UV parameters): planar faces are sampled on a grid in their
 * plane, cylindrical faces on an (angle, height) grid, both lifted onto the face triangles; other
 * curved faces get area-stratified samples on their triangles. Normals are the outward triangle
 * normals. All coordinates are work coordinates in mm.
 */

// ------------------------------------------------------------------ Constants (touchnc_cam.py)

export const LEFTOVER_MAX_POINTS_FACE = 400;
export const LEFTOVER_MAX_POINTS_OP = 3000;
export const LEFTOVER_MIN_RES = 0.5;
export const LEFTOVER_RAY_MAX = 20.0;
/** Labelled samples per request (shared by its operations). */
export const LEFTOVER_LABEL_POINTS = 120;
export const LEFTOVER_TIME_BUDGET = 60.0;
export const LEFTOVER_MAX_FACES = 8;
/** Robust max: area-weighted 99th percentile of the samples ([R128]). */
export const LEFTOVER_ROBUST_Q = 99.0;
/** Part hits closer than this are the sample's own (tessellated) face. */
export const LEFTOVER_REENTRY_MIN = 0.05;
/** Default verification tolerance (`GOUGE_TOL`, [R126]). */
const GOUGE_TOL = 0.02;
/** Labelled samples of the plan-level result. */
const PLAN_LABEL_POINTS = 40;
/** Boundary inset of every sample (plus the stock to leave on horizontal faces). */
const SAMPLE_INSET = 0.1;

const KINDS = ['floor', 'ceiling', 'wall', 'slope'] as const;
type Kind = typeof KINDS[number];
const KIND_FLOOR = 0;
const KIND_SLOPE = 3;

// ------------------------------------------------------------------ Small helpers

/** Python `round(v, d)` (half to even on exact halves, no `-0`). */
function pyRound(v: number, d: number): number {
  const m = 10 ** d;
  const x = v * m;
  let r = Math.round(x);
  if (Math.abs(x - Math.trunc(x)) == 0.5) r = 2 * Math.round(x / 2);
  const out = r / m;
  return out == 0 ? 0 : out;
}

const r1 = (v: number) => pyRound(v, 1);
const r2 = (v: number) => pyRound(v, 2);
const r3 = (v: number) => pyRound(v, 3);

/** `op_tolerance`: the op's verification tolerance in mm ([R126]); default `GOUGE_TOL`. */
export function opTolerance(op: Pick<CamGenerateOpPayload, 'toleranceMm'>): number {
  const t = Number(op.toleranceMm);
  return isFinite(t) && t > 0 && t <= 5 ? t : GOUGE_TOL;
}

/** `_wpercentile`: weighted percentile (q in 0..100) of `values`. */
export function weightedPercentile(values: ArrayLike<number>, weights: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n == 0) return 0;
  const o = Array.from({length: n}, (_, i) => i).sort((a, b) => values[a] - values[b]);
  const c = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += weights[o[i]];
    c[i] = total;
  }
  const x = q / 100;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c[mid] / total < x) lo = mid + 1;
    else hi = mid;
  }
  return values[o[Math.min(n - 1, lo)]];
}

/** `np.linspace(0, n - 1, k).astype(int)`. */
function linspaceIndices(n: number, k: number): number[] {
  if (k <= 1) return [0];
  const step = (n - 1) / (k - 1);
  const out: number[] = [];
  for (let i = 0; i < k - 1; i++) out.push(Math.trunc(i * step));
  out.push(n - 1);
  return out;
}

const yieldToEventLoop = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// ------------------------------------------------------------------ Part mesh (ray & distance queries)

const BVH_LEAF = 4;

/**
 * The finished part's triangles in work coordinates with outward normals, a bounding volume
 * hierarchy for exact ray/part intersections (`PartMesh.first_hit`) and segment/part distances
 * (`shape.distToShape` in `_is_rest`).
 */
class PartMesh {
  readonly nTri: number;
  /** 9 per triangle: A, B, C. */
  readonly V: Float64Array;
  /** Outward unit normal per triangle (3 each). */
  readonly triN: Float64Array;
  readonly triArea: Float64Array;
  /** First and last global triangle index of each 1-based face id. */
  readonly faceRange = new Map<number, [number, number]>();
  private bmin = new Float64Array(0);
  private bmax = new Float64Array(0);
  private left = new Int32Array(0);
  private right = new Int32Array(0);
  private start = new Int32Array(0);
  private count = new Int32Array(0);
  private order = new Int32Array(0);
  private nNodes = 0;

  constructor(model: StepModel, setup: CamGenerateSetupPayload) {
    const [uX, uY, uZ] = setup.basis;
    const [ox, oy, oz] = setup.originOriented;
    const det = uX[0] * (uY[1] * uZ[2] - uY[2] * uZ[1])
      - uX[1] * (uY[0] * uZ[2] - uY[2] * uZ[0])
      + uX[2] * (uY[0] * uZ[1] - uY[1] * uZ[0]);
    const winding = det < 0 ? -1 : 1; // a mirroring basis flips the triangle winding
    const offsets: number[] = [];
    let n = 0;
    for (const part of model.parts) {
      offsets.push(n);
      n += Math.floor(part.indexBuffer.length / 3);
    }
    this.nTri = n;
    this.V = new Float64Array(9 * n);
    this.triN = new Float64Array(3 * n);
    this.triArea = new Float64Array(n);
    model.parts.forEach((part, pi) => {
      const pos = part.positions;
      const nv = Math.floor(pos.length / 3);
      const W = new Float64Array(3 * nv);
      for (let v = 0; v < nv; v++) {
        const x = pos[3 * v], y = pos[3 * v + 1], z = pos[3 * v + 2];
        W[3 * v] = uX[0] * x + uX[1] * y + uX[2] * z - ox;
        W[3 * v + 1] = uY[0] * x + uY[1] * y + uY[2] * z - oy;
        W[3 * v + 2] = uZ[0] * x + uZ[1] * y + uZ[2] * z - oz;
      }
      const idx = part.indexBuffer;
      const triCount = Math.floor(idx.length / 3);
      for (let t = 0; t < triCount; t++) {
        const g = offsets[pi] + t;
        for (let k = 0; k < 3; k++) {
          const vi = idx[3 * t + k] * 3;
          this.V[9 * g + 3 * k] = W[vi];
          this.V[9 * g + 3 * k + 1] = W[vi + 1];
          this.V[9 * g + 3 * k + 2] = W[vi + 2];
        }
        const o = 9 * g;
        const e1x = this.V[o + 3] - this.V[o], e1y = this.V[o + 4] - this.V[o + 1], e1z = this.V[o + 5] - this.V[o + 2];
        const e2x = this.V[o + 6] - this.V[o], e2y = this.V[o + 7] - this.V[o + 1], e2z = this.V[o + 8] - this.V[o + 2];
        const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
        const len = Math.hypot(cx, cy, cz);
        this.triArea[g] = 0.5 * len;
        if (len > 1e-300) {
          this.triN[3 * g] = winding * cx / len;
          this.triN[3 * g + 1] = winding * cy / len;
          this.triN[3 * g + 2] = winding * cz / len;
        }
      }
    });
    for (const f of model.faces) {
      const off = offsets[f.meshIndex];
      if (off == undefined || f.lastTriangle < f.firstTriangle) continue;
      this.faceRange.set(f.id, [off + f.firstTriangle, off + f.lastTriangle]);
    }
    this.build();
  }

  private build(): void {
    const n = this.nTri;
    this.order = new Int32Array(n);
    for (let i = 0; i < n; i++) this.order[i] = i;
    if (n == 0) return;
    const cen = new Float64Array(3 * n);
    const tmin = new Float64Array(3 * n);
    const tmax = new Float64Array(3 * n);
    const V = this.V;
    for (let t = 0; t < n; t++) {
      for (let a = 0; a < 3; a++) {
        const p = V[9 * t + a], q = V[9 * t + 3 + a], r = V[9 * t + 6 + a];
        tmin[3 * t + a] = Math.min(p, q, r);
        tmax[3 * t + a] = Math.max(p, q, r);
        cen[3 * t + a] = (p + q + r) / 3;
      }
    }
    const maxNodes = 2 * n + 1;
    this.bmin = new Float64Array(3 * maxNodes);
    this.bmax = new Float64Array(3 * maxNodes);
    this.left = new Int32Array(maxNodes).fill(-1);
    this.right = new Int32Array(maxNodes).fill(-1);
    this.start = new Int32Array(maxNodes);
    this.count = new Int32Array(maxNodes);
    const order = this.order;
    const stack: Array<[number, number, number]> = [[0, 0, n]];
    this.nNodes = 1;
    while (stack.length > 0) {
      const [node, s, e] = stack.pop()!;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = s; i < e; i++) {
        const t = order[i];
        x0 = Math.min(x0, tmin[3 * t]); y0 = Math.min(y0, tmin[3 * t + 1]); z0 = Math.min(z0, tmin[3 * t + 2]);
        x1 = Math.max(x1, tmax[3 * t]); y1 = Math.max(y1, tmax[3 * t + 1]); z1 = Math.max(z1, tmax[3 * t + 2]);
        cx0 = Math.min(cx0, cen[3 * t]); cy0 = Math.min(cy0, cen[3 * t + 1]); cz0 = Math.min(cz0, cen[3 * t + 2]);
        cx1 = Math.max(cx1, cen[3 * t]); cy1 = Math.max(cy1, cen[3 * t + 1]); cz1 = Math.max(cz1, cen[3 * t + 2]);
      }
      const pad = 1e-7 * (1 + Math.max(Math.abs(x0), Math.abs(x1), Math.abs(y0), Math.abs(y1), Math.abs(z0), Math.abs(z1)));
      this.bmin[3 * node] = x0 - pad; this.bmin[3 * node + 1] = y0 - pad; this.bmin[3 * node + 2] = z0 - pad;
      this.bmax[3 * node] = x1 + pad; this.bmax[3 * node + 1] = y1 + pad; this.bmax[3 * node + 2] = z1 + pad;
      const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
      if (e - s <= BVH_LEAF || Math.max(ex, ey, ez) < 1e-12) {
        this.start[node] = s;
        this.count[node] = e - s;
        continue;
      }
      const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
      const mid = axis == 0 ? 0.5 * (cx0 + cx1) : axis == 1 ? 0.5 * (cy0 + cy1) : 0.5 * (cz0 + cz1);
      let i = s, j = e - 1;
      while (i <= j) {
        if (cen[3 * order[i] + axis] < mid) {
          i++;
        } else {
          const tmp = order[i];
          order[i] = order[j];
          order[j] = tmp;
          j--;
        }
      }
      let m = i;
      if (m == s || m == e) {
        const sub = Array.from(order.subarray(s, e)).sort((a, b) => cen[3 * a + axis] - cen[3 * b + axis]);
        for (let k = 0; k < sub.length; k++) order[s + k] = sub[k];
        m = (s + e) >> 1;
      }
      const l = this.nNodes++, r = this.nNodes++;
      this.left[node] = l;
      this.right[node] = r;
      stack.push([l, s, m], [r, m, e]);
    }
  }

  /**
   * Smallest `t` in `(tMin, tMax]` where the ray `o + t d` hits the part, or `Infinity`
   * (`PartMesh.first_hit`: Moller-Trumbore with the same tolerances). Hits on the triangles
   * `skip.lo..skip.hi` (the sample's own face) closer than `skip.t` are ignored.
   */
  firstHit(
    ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tMin: number, tMax: number,
    skip?: OwnFaceSkip,
  ): number {
    if (this.nTri == 0 || !(tMax > tMin)) return Infinity;
    let best = Infinity;
    let limit = tMax;
    const V = this.V;
    const stack: number[] = [0];
    while (stack.length > 0) {
      const node = stack.pop()!;
      // slab test against [tMin, limit]
      let t0 = tMin, t1 = limit, ok = true;
      for (let a = 0; a < 3 && ok; a++) {
        const o = a == 0 ? ox : a == 1 ? oy : oz;
        const d = a == 0 ? dx : a == 1 ? dy : dz;
        const lo = this.bmin[3 * node + a], hi = this.bmax[3 * node + a];
        if (Math.abs(d) < 1e-300) {
          if (o < lo || o > hi) ok = false;
        } else {
          let ta = (lo - o) / d, tb = (hi - o) / d;
          if (ta > tb) {
            const tmp = ta;
            ta = tb;
            tb = tmp;
          }
          if (ta > t0) t0 = ta;
          if (tb < t1) t1 = tb;
          if (t0 > t1) ok = false;
        }
      }
      if (!ok) continue;
      if (this.left[node] < 0) {
        const s = this.start[node], e = s + this.count[node];
        for (let i = s; i < e; i++) {
          const g = 9 * this.order[i];
          const ax = V[g], ay = V[g + 1], az = V[g + 2];
          const e1x = V[g + 3] - ax, e1y = V[g + 4] - ay, e1z = V[g + 5] - az;
          const e2x = V[g + 6] - ax, e2y = V[g + 7] - ay, e2z = V[g + 8] - az;
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = px * e1x + py * e1y + pz * e1z;
          if (Math.abs(det) <= 1e-12) continue;
          const inv = 1 / det;
          const tx = ox - ax, ty = oy - ay, tz = oz - az;
          const u = (tx * px + ty * py + tz * pz) * inv;
          if (u < -1e-9) continue;
          const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
          const v = (qx * dx + qy * dy + qz * dz) * inv;
          if (v < -1e-9 || u + v > 1 + 1e-9) continue;
          const t = (qx * e2x + qy * e2y + qz * e2z) * inv;
          if (t > tMin && t <= limit && t < best) {
            if (skip && t <= skip.t && this.order[i] >= skip.lo && this.order[i] <= skip.hi) continue;
            best = t;
            limit = t;
          }
        }
      } else {
        stack.push(this.left[node], this.right[node]);
      }
    }
    return best;
  }

  /**
   * Distance from the segment `a`-`b` to the part surface and the closest point on the part
   * (`shape.distToShape(line)`), searching only within `maxD`; `d = Infinity` when farther.
   */
  segmentDistance(a: Pt3, b: Pt3, maxD: number): { d: number, q: Pt3 } {
    let best2 = maxD * maxD;
    let bestQ: Pt3 = [NaN, NaN, NaN];
    let found = false;
    if (this.nTri == 0) return {d: Infinity, q: bestQ};
    const sx0 = Math.min(a[0], b[0]), sy0 = Math.min(a[1], b[1]), sz0 = Math.min(a[2], b[2]);
    const sx1 = Math.max(a[0], b[0]), sy1 = Math.max(a[1], b[1]), sz1 = Math.max(a[2], b[2]);
    const V = this.V;
    const tri: number[] = new Array(9);
    const stack: number[] = [0];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const gx = Math.max(0, this.bmin[3 * node] - sx1, sx0 - this.bmax[3 * node]);
      const gy = Math.max(0, this.bmin[3 * node + 1] - sy1, sy0 - this.bmax[3 * node + 1]);
      const gz = Math.max(0, this.bmin[3 * node + 2] - sz1, sz0 - this.bmax[3 * node + 2]);
      if (gx * gx + gy * gy + gz * gz > best2) continue;
      if (this.left[node] < 0) {
        const s = this.start[node], e = s + this.count[node];
        for (let i = s; i < e; i++) {
          const g = 9 * this.order[i];
          for (let k = 0; k < 9; k++) tri[k] = V[g + k];
          const r = segmentTriangleDistance(a, b, tri);
          if (r.d2 < best2 || (!found && r.d2 <= best2)) {
            best2 = r.d2;
            bestQ = r.q;
            found = true;
          }
        }
      } else {
        stack.push(this.left[node], this.right[node]);
      }
    }
    return found ? {d: Math.sqrt(best2), q: bestQ} : {d: Infinity, q: bestQ};
  }
}

/**
 * Own-face hits to ignore: samples lifted onto a fitted cylinder lie up to the tessellation's chord
 * sag off its triangles, so their rays cross their own (concave) face's chords right away.
 */
interface OwnFaceSkip {
  lo: number
  hi: number
  t: number
}

/** Closest point on triangle `abc` to `p` (Ericson, Real-Time Collision Detection 5.1.5). */
function closestPointOnTriangle(p: Pt3, t: number[]): Pt3 {
  const ax = t[0], ay = t[1], az = t[2];
  const abx = t[3] - ax, aby = t[4] - ay, abz = t[5] - az;
  const acx = t[6] - ax, acy = t[7] - ay, acz = t[8] - az;
  const apx = p[0] - ax, apy = p[1] - ay, apz = p[2] - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [ax, ay, az];
  const bpx = p[0] - t[3], bpy = p[1] - t[4], bpz = p[2] - t[5];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [t[3], t[4], t[5]];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [ax + v * abx, ay + v * aby, az + v * abz];
  }
  const cpx = p[0] - t[6], cpy = p[1] - t[7], cpz = p[2] - t[8];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [t[6], t[7], t[8]];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [ax + w * acx, ay + w * acy, az + w * acz];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return [t[3] + w * (t[6] - t[3]), t[4] + w * (t[7] - t[4]), t[5] + w * (t[8] - t[5])];
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
}

/** Closest points of segments `p1q1` and `p2q2` (Ericson 5.1.9): the point on the second one. */
function closestOnSegments(
  p1: Pt3, q1: Pt3, p2x: number, p2y: number, p2z: number, q2x: number, q2y: number, q2z: number,
): { d2: number, c2: Pt3 } {
  const d1x = q1[0] - p1[0], d1y = q1[1] - p1[1], d1z = q1[2] - p1[2];
  const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
  const rx = p1[0] - p2x, ry = p1[1] - p2y, rz = p1[2] - p2z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  const eps = 1e-18;
  let s: number, t: number;
  if (a <= eps && e <= eps) {
    s = 0;
    t = 0;
  } else if (a <= eps) {
    s = 0;
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= eps) {
      t = 0;
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom != 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const c1: Pt3 = [p1[0] + d1x * s, p1[1] + d1y * s, p1[2] + d1z * s];
  const c2: Pt3 = [p2x + d2x * t, p2y + d2y * t, p2z + d2z * t];
  return {d2: (c1[0] - c2[0]) ** 2 + (c1[1] - c2[1]) ** 2 + (c1[2] - c2[2]) ** 2, c2};
}

/** Squared distance between segment `p0p1` and a triangle, with the closest point on the triangle. */
function segmentTriangleDistance(p0: Pt3, p1: Pt3, t: number[]): { d2: number, q: Pt3 } {
  // segment crossing the triangle: distance 0
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const e1x = t[3] - t[0], e1y = t[4] - t[1], e1z = t[5] - t[2];
  const e2x = t[6] - t[0], e2y = t[7] - t[1], e2z = t[8] - t[2];
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = px * e1x + py * e1y + pz * e1z;
  if (Math.abs(det) > 1e-18) {
    const inv = 1 / det;
    const tx = p0[0] - t[0], ty = p0[1] - t[1], tz = p0[2] - t[2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u >= 0 && u <= 1) {
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const v = (qx * dx + qy * dy + qz * dz) * inv;
      const s = (qx * e2x + qy * e2y + qz * e2z) * inv;
      if (v >= 0 && u + v <= 1 && s >= 0 && s <= 1) {
        return {d2: 0, q: [p0[0] + s * dx, p0[1] + s * dy, p0[2] + s * dz]};
      }
    }
  }
  let bestD2 = Infinity;
  let bestQ: Pt3 = [t[0], t[1], t[2]];
  for (const p of [p0, p1]) {
    const q = closestPointOnTriangle(p, t);
    const d2 = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestQ = q;
    }
  }
  for (let k = 0; k < 3; k++) {
    const i = 3 * k, j = 3 * ((k + 1) % 3);
    const r = closestOnSegments(p0, p1, t[i], t[i + 1], t[i + 2], t[j], t[j + 1], t[j + 2]);
    if (r.d2 < bestD2) {
      bestD2 = r.d2;
      bestQ = r.c2;
    }
  }
  return {d2: bestD2, q: bestQ};
}

// ------------------------------------------------------------------ Swept bands (`_band_entry`)

/** One swept band with a y-slab index of its even-odd boundary edges for `_pip` / `_first_hit`. */
class BandIndex {
  readonly zLo: number;
  readonly zHi: number;
  readonly shrink: number;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  /** Position of the band in the request's concatenated band list (FreeCAD's tie order). */
  readonly order: number;
  private readonly E: Float64Array;
  private readonly nSlab: number;
  private readonly slabH: number;
  private readonly slabStart: Int32Array;
  private readonly slabEdges: Int32Array;

  constructor(b: SweptBand, order: number) {
    this.zLo = b.zLo;
    this.zHi = b.zHi;
    this.shrink = b.shrinkMm;
    this.order = order;
    const segs: number[] = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const ring of b.rings) {
      const n = ring.length;
      if (n < 2) continue;
      for (let i = 0; i < n; i++) {
        const p = ring[i], q = ring[(i + 1) % n];
        if (i == n - 1 && n == 2) break;
        if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) <= 1e-12) continue;
        segs.push(p[0], p[1], q[0], q[1]);
        x0 = Math.min(x0, p[0], q[0]);
        y0 = Math.min(y0, p[1], q[1]);
        x1 = Math.max(x1, p[0], q[0]);
        y1 = Math.max(y1, p[1], q[1]);
      }
    }
    this.E = new Float64Array(segs);
    this.x0 = x0;
    this.y0 = y0;
    this.x1 = x1;
    this.y1 = y1;
    const m = segs.length / 4;
    this.nSlab = m == 0 ? 1 : Math.max(1, Math.min(512, Math.ceil(Math.sqrt(m))));
    this.slabH = m == 0 ? 1 : Math.max((y1 - y0) / this.nSlab, 1e-9);
    const counts = new Int32Array(this.nSlab + 1);
    const slabOf = (y: number) => Math.min(this.nSlab - 1, Math.max(0, Math.floor((y - this.y0) / this.slabH)));
    for (let e = 0; e < m; e++) {
      const a = slabOf(Math.min(segs[4 * e + 1], segs[4 * e + 3]));
      const c = slabOf(Math.max(segs[4 * e + 1], segs[4 * e + 3]));
      for (let s = a; s <= c; s++) counts[s + 1]++;
    }
    for (let s = 0; s < this.nSlab; s++) counts[s + 1] += counts[s];
    this.slabStart = counts.slice();
    this.slabEdges = new Int32Array(counts[this.nSlab]);
    const fill = counts.slice();
    for (let e = 0; e < m; e++) {
      const a = slabOf(Math.min(segs[4 * e + 1], segs[4 * e + 3]));
      const c = slabOf(Math.max(segs[4 * e + 1], segs[4 * e + 3]));
      for (let s = a; s <= c; s++) this.slabEdges[fill[s]++] = e;
    }
  }

  get empty(): boolean {
    return this.E.length == 0;
  }

  /** `_pip`: even-odd point in polygon (ray towards +x). */
  pip(px: number, py: number): boolean {
    if (this.E.length == 0 || py < this.y0 || py > this.y1) return false;
    const s = Math.min(this.nSlab - 1, Math.max(0, Math.floor((py - this.y0) / this.slabH)));
    const E = this.E;
    let inside = false;
    for (let k = this.slabStart[s]; k < this.slabStart[s + 1]; k++) {
      const e = 4 * this.slabEdges[k];
      const ya = E[e + 1], yb = E[e + 3];
      if ((ya > py) != (yb > py)) {
        const xi = E[e] + (py - ya) * (E[e + 2] - E[e]) / (yb - ya);
        if (px < xi) inside = !inside;
      }
    }
    return inside;
  }

  /** `_first_hit`: smallest s in [0, 1] where `a + s (b - a)` crosses an edge; `Infinity` when none. */
  firstHit(ax: number, ay: number, bx: number, by: number): number {
    const E = this.E;
    if (E.length == 0) return Infinity;
    const dx = bx - ax, dy = by - ay;
    const sxa = Math.min(ax, bx), sxb = Math.max(ax, bx), sya = Math.min(ay, by), syb = Math.max(ay, by);
    if (syb < this.y0 || sya > this.y1) return Infinity;
    const s0 = Math.min(this.nSlab - 1, Math.max(0, Math.floor((sya - this.y0) / this.slabH)));
    const s1 = Math.min(this.nSlab - 1, Math.max(0, Math.floor((syb - this.y0) / this.slabH)));
    let best = Infinity;
    for (let s = s0; s <= s1; s++) {
      for (let k = this.slabStart[s]; k < this.slabStart[s + 1]; k++) {
        const e = 4 * this.slabEdges[k];
        const x1 = E[e], y1 = E[e + 1], x2 = E[e + 2], y2 = E[e + 3];
        if (Math.max(x1, x2) < sxa || Math.min(x1, x2) > sxb || Math.max(y1, y2) < sya || Math.min(y1, y2) > syb) continue;
        const ex = x2 - x1, ey = y2 - y1;
        const denom = dx * ey - dy * ex;
        if (Math.abs(denom) <= 1e-15) continue;
        const wx = x1 - ax, wy = y1 - ay;
        const sp = (wx * ey - wy * ex) / denom;
        const u = (wx * dy - wy * dx) / denom;
        if (sp >= 0 && sp <= 1 && u >= 0 && u <= 1 && sp < best) best = sp;
      }
    }
    return best;
  }

  /**
   * `_band_entry` for one ray `p + t n` (t in [0, RAY_MAX]): the parameter where it first enters
   * the band, or `Infinity`. Entries beyond `cap` are not needed (they never improve the minimum).
   */
  entry(px: number, py: number, pz: number, nx: number, ny: number, nz: number, cap: number): number {
    let lo: number, hi: number;
    if (Math.abs(nz) < 1e-9) {
      if (!(pz >= this.zLo && pz <= this.zHi)) return Infinity;
      lo = 0;
      hi = LEFTOVER_RAY_MAX;
    } else {
      const ta = (this.zLo - pz) / nz, tb = (this.zHi - pz) / nz;
      lo = Math.max(Math.min(ta, tb), 0);
      hi = Math.min(Math.max(ta, tb), LEFTOVER_RAY_MAX);
    }
    if (!(lo <= hi) || lo > cap) return Infinity;
    const hc = Math.min(hi, cap);
    const ax = px + lo * nx, ay = py + lo * ny;
    const bx = px + hc * nx, by = py + hc * ny;
    if (Math.max(ax, bx) < this.x0 || Math.min(ax, bx) > this.x1 || Math.max(ay, by) < this.y0 || Math.min(ay, by) > this.y1) {
      return Infinity;
    }
    if (this.pip(ax, ay)) return lo;
    const s = this.firstHit(ax, ay, bx, by);
    return s == Infinity ? Infinity : lo + s * (hc - lo);
  }
}

/** Bands of one operation, ordered for early termination along the ray direction. */
class BandSet {
  readonly bands: BandIndex[];
  private readonly byZLo: BandIndex[];
  private readonly byZHiDesc: BandIndex[];

  constructor(bands: SweptBand[], firstOrder: number) {
    this.bands = bands.map((b, i) => new BandIndex(b, firstOrder + i)).filter(b => !b.empty);
    this.byZLo = [...this.bands].sort((a, b) => a.zLo - b.zLo);
    this.byZHiDesc = [...this.bands].sort((a, b) => b.zHi - a.zHi);
  }

  /**
   * Lowers `st.t` to the first entry into any band of this set (FreeCAD: `better = tb < t` in list
   * order, so equal entries keep the earliest band). `st.order` is -1 for non-band limits.
   */
  firstEntry(px: number, py: number, pz: number, nx: number, ny: number, nz: number, st: RayState): void {
    const consider = (b: BandIndex) => {
      const tb = b.entry(px, py, pz, nx, ny, nz, st.t);
      if (tb < st.t || (tb == st.t && st.order >= 0 && b.order < st.order)) {
        st.t = tb;
        st.shrink = b.shrink;
        st.order = b.order;
      }
    };
    if (nz >= 1e-9) {
      for (const b of this.byZLo) {
        if (Math.max(0, (b.zLo - pz) / nz) > st.t) break;
        consider(b);
      }
    } else if (nz <= -1e-9) {
      for (const b of this.byZHiDesc) {
        if (Math.max(0, (b.zHi - pz) / nz) > st.t) break;
        consider(b);
      }
    } else {
      for (const b of this.byZLo) {
        if (b.zLo > pz) break;
        if (b.zHi >= pz) consider(b);
      }
    }
  }
}

interface RayState {
  t: number
  shrink: number
  order: number
}

// ------------------------------------------------------------------ Raw stock (`_stock_exit`)

interface StockSpec {
  round: boolean
  min: Pt3
  max: Pt3
  cx: number
  cy: number
  r: number
  ri: number | null
  /** In-process stock ([R190]): the starting solid; material ends where a ray leaves it. */
  solid?: SolidRayCaster
}

function stockSpec(setup: CamGenerateSetupPayload, startSolid?: StartSolidMesh): StockSpec {
  const {min, max} = setup.workStockBounds;
  const shape = String(setup.stockShape || 'box').toLowerCase();
  return {
    round: shape == 'cylinder' || shape == 'tube',
    min: [min[0], min[1], min[2]],
    max: [max[0], max[1], max[2]],
    cx: (min[0] + max[0]) / 2,
    cy: (min[1] + max[1]) / 2,
    r: (max[0] - min[0]) / 2,
    ri: setup.stockInnerDiameterMm ? setup.stockInnerDiameterMm / 2 : null,
    ...(startSolid ? {solid: new SolidRayCaster(startSolid)} : {}),
  };
}

/** `_stock_exit`: ray parameter where `p + t n` leaves the raw stock (box, cylinder or tube). */
function stockExit(px: number, py: number, pz: number, nx: number, ny: number, nz: number, s: StockSpec): number {
  let t = Infinity;
  const P = [px, py, pz], N = [nx, ny, nz];
  for (let k = s.round ? 2 : 0; k < 3; k++) {
    const nk = N[k];
    const tk = nk > 1e-12 ? (s.max[k] - P[k]) / nk : nk < -1e-12 ? (s.min[k] - P[k]) / nk : Infinity;
    t = Math.min(t, tk);
  }
  if (s.round) {
    const qx = px - s.cx, qy = py - s.cy;
    const a = nx * nx + ny * ny;
    const b = 2 * (qx * nx + qy * ny);
    for (const [radius, outer] of [[s.r, true], [s.ri, false]] as const) {
      if (!radius) continue;
      const c = qx * qx + qy * qy - radius * radius;
      const disc = b * b - 4 * a * c;
      if (!(a > 1e-12) || disc < 0) continue;
      const root = Math.sqrt(Math.max(disc, 0));
      const tr = outer ? (-b + root) / (2 * a) : (-b - root) / (2 * a);
      if (tr >= 0) t = Math.min(t, tr);
    }
  }
  if (s.solid) {
    t = Math.min(t, s.solid.exit(px, py, pz, nx, ny, nz, t));
  }
  return Math.max(t, 0);
}

// ------------------------------------------------------------------ Face sampling (`sample_face`)

/** 2D triangles in a face chart (planar or cylindrical) with a uniform grid for point location. */
class ChartIndex {
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  private readonly nx: number;
  private readonly ny: number;
  private readonly cw: number;
  private readonly ch: number;
  private readonly cellStart: Int32Array;
  private readonly cellTris: Int32Array;

  /** `tris`: 6 chart coordinates per triangle; `src`: the 3D (global) triangle of each. */
  constructor(readonly tris: Float64Array, readonly src: Int32Array) {
    const m = src.length;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let i = 0; i < 3 * m; i++) {
      u0 = Math.min(u0, tris[2 * i]);
      u1 = Math.max(u1, tris[2 * i]);
      v0 = Math.min(v0, tris[2 * i + 1]);
      v1 = Math.max(v1, tris[2 * i + 1]);
    }
    this.u0 = u0;
    this.u1 = u1;
    this.v0 = v0;
    this.v1 = v1;
    const w = Math.max(u1 - u0, 1e-9), h = Math.max(v1 - v0, 1e-9);
    const cells = Math.max(1, Math.min(16384, m));
    this.nx = Math.max(1, Math.min(256, Math.round(Math.sqrt(cells * w / h))));
    this.ny = Math.max(1, Math.min(256, Math.round(cells / this.nx)));
    this.cw = w / this.nx;
    this.ch = h / this.ny;
    const counts = new Int32Array(this.nx * this.ny + 1);
    const span = (i: number) => {
      const a = tris.subarray(6 * i, 6 * i + 6);
      return [
        this.cellX(Math.min(a[0], a[2], a[4])), this.cellX(Math.max(a[0], a[2], a[4])),
        this.cellY(Math.min(a[1], a[3], a[5])), this.cellY(Math.max(a[1], a[3], a[5])),
      ];
    };
    for (let i = 0; i < m; i++) {
      const [ia, ib, ja, jb] = span(i);
      for (let j = ja; j <= jb; j++) for (let k = ia; k <= ib; k++) counts[j * this.nx + k + 1]++;
    }
    for (let c = 0; c < this.nx * this.ny; c++) counts[c + 1] += counts[c];
    this.cellStart = counts.slice();
    this.cellTris = new Int32Array(counts[this.nx * this.ny]);
    const fill = counts.slice();
    for (let i = 0; i < m; i++) {
      const [ia, ib, ja, jb] = span(i);
      for (let j = ja; j <= jb; j++) for (let k = ia; k <= ib; k++) this.cellTris[fill[j * this.nx + k]++] = i;
    }
  }

  private cellX(u: number): number {
    return Math.min(this.nx - 1, Math.max(0, Math.floor((u - this.u0) / this.cw)));
  }

  private cellY(v: number): number {
    return Math.min(this.ny - 1, Math.max(0, Math.floor((v - this.v0) / this.ch)));
  }

  /** Chart triangle containing (u, v) (inclusive of its edges) with barycentrics in `bary`, else -1. */
  locate(u: number, v: number, bary?: Float64Array): number {
    if (u < this.u0 - 1e-9 || u > this.u1 + 1e-9 || v < this.v0 - 1e-9 || v > this.v1 + 1e-9) return -1;
    const c = this.cellY(v) * this.nx + this.cellX(u);
    const T = this.tris;
    for (let k = this.cellStart[c]; k < this.cellStart[c + 1]; k++) {
      const i = this.cellTris[k];
      const ax = T[6 * i], ay = T[6 * i + 1];
      const bx = T[6 * i + 2] - ax, by = T[6 * i + 3] - ay;
      const cx = T[6 * i + 4] - ax, cy = T[6 * i + 5] - ay;
      const d = bx * cy - by * cx;
      if (Math.abs(d) < 1e-14) continue;
      const px = u - ax, py = v - ay;
      const l1 = (px * cy - py * cx) / d;
      const l2 = (bx * py - by * px) / d;
      const l0 = 1 - l1 - l2;
      if (l0 >= -1e-9 && l1 >= -1e-9 && l2 >= -1e-9) {
        if (bary) {
          bary[0] = l0;
          bary[1] = l1;
          bary[2] = l2;
        }
        return i;
      }
    }
    return -1;
  }
}

/** Fitted cylinder of a face: samples are lifted radially onto it (FreeCAD samples the exact surface). */
interface CylinderFit {
  C: Pt3
  ax: Pt3
  X: Pt3
  Y: Pt3
  r: number
  /** +1 when the outward normal points away from the axis (boss), -1 towards it (hole). */
  sign: number
  /** Largest distance of the face's triangles inside the cylinder (chord sag). */
  sag: number
}

interface FaceChart {
  index: ChartIndex
  /** Parameter range of the face (the chart index may extend beyond it with periodic copies). */
  u0: number
  u1: number
  v0: number
  v1: number
  lu: number
  lv: number
  /** Outward normal at the middle of the parameter range (`kind` classification). */
  nMid: Pt3
  /** Constant outward normal (planar faces). */
  normal?: Pt3
  /** Cylindrical faces: chart u = angle around `cyl.ax`, v = height. */
  cyl?: CylinderFit
}

interface FaceSamples {
  /** 6 per sample: point, outward unit normal. */
  pts: Float64Array
  res: number
}

/** Normalizes `n`, snapping float noise of vertical faces so their rays stay horizontal. */
function cleanNormal(x: number, y: number, z: number): Pt3 {
  let l = Math.hypot(x, y, z);
  if (!(l > 0)) return [0, 0, 0];
  x /= l;
  y /= l;
  z /= l;
  if (Math.abs(z) < 1e-6) {
    z = 0;
    l = Math.hypot(x, y);
    x /= l;
    y /= l;
  }
  return [x, y, z];
}

/** Samples, kinds and boundary geometry of the part's faces (cached per check run). */
class FaceSampler {
  private readonly charts = new Map<number, FaceChart | null>();
  private readonly boundaries = new Map<number, Float64Array>();
  private readonly cache = new Map<string, FaceSamples>();
  private readonly nMids = new Map<number, Pt3>();

  constructor(readonly mesh: PartMesh, readonly faces: WorkFaceInfo[]) {}

  face(fid: number): WorkFaceInfo | undefined {
    return Number.isInteger(fid) && fid >= 1 ? this.faces[fid - 1] : undefined;
  }

  area(fid: number): number {
    return this.face(fid)?.area ?? 0;
  }

  private tris(fid: number): number[] {
    const r = this.mesh.faceRange.get(fid);
    if (!r) return [];
    const out: number[] = [];
    for (let g = r[0]; g <= r[1]; g++) if (this.mesh.triArea[g] > 1e-14) out.push(g);
    return out;
  }

  /** Own-face re-entry hits to ignore for samples of `fid` (cylinder samples sit off the chords). */
  ownSkip(fid: number): OwnFaceSkip | undefined {
    const cyl = this.chart(fid)?.cyl;
    const range = this.mesh.faceRange.get(fid);
    if (!cyl || !range) return undefined;
    return {lo: range[0], hi: range[1], t: Math.max(LEFTOVER_REENTRY_MIN, 2 * cyl.sag + 0.01)};
  }

  /** `kind` of a face from its outward normal at the middle of its parameter range. */
  kind(fid: number): Kind {
    const n = this.normalMid(fid);
    return n[2] > 0.95 ? 'floor' : n[2] < -0.95 ? 'ceiling' : Math.abs(n[2]) < 0.05 ? 'wall' : 'slope';
  }

  private normalMid(fid: number): Pt3 {
    const cached = this.nMids.get(fid);
    if (cached) return cached;
    let n: Pt3;
    const chart = this.chart(fid);
    if (chart) {
      n = chart.nMid;
    } else {
      // curved: area-weighted median of the outward normals' Z (a UV-midpoint proxy)
      const tris = this.tris(fid);
      const order = tris.map(g => this.mesh.triN[3 * g + 2]).map((z, i) => ({z, a: this.mesh.triArea[tris[i]]}))
        .sort((p, q) => p.z - q.z);
      const total = order.reduce((s, o) => s + o.a, 0);
      let acc = 0, z = 0;
      for (const o of order) {
        acc += o.a;
        z = o.z;
        if (acc >= total / 2) break;
      }
      n = [Math.sqrt(Math.max(0, 1 - z * z)), 0, z];
    }
    this.nMids.set(fid, n);
    return n;
  }

  private chart(fid: number): FaceChart | null {
    if (this.charts.has(fid)) return this.charts.get(fid)!;
    const f = this.face(fid);
    let chart: FaceChart | null = null;
    if (f && f.planar && f.normal) chart = this.planeChart(f);
    else if (f && f.surfaceType == 'cylindrical' && f.axis && f.center && f.radius && f.radius > 0) chart = this.cylinderChart(f);
    this.charts.set(fid, chart);
    return chart;
  }

  /** Plane chart: X/Y for horizontal faces, (horizontal, up-slope) axes otherwise. */
  private planeChart(f: WorkFaceInfo): FaceChart | null {
    const n = cleanNormal(f.normal![0], f.normal![1], f.normal![2]);
    let U: Pt3;
    if (Math.abs(n[2]) > 0.95) {
      const ux = 1 - n[0] * n[0], uy = -n[0] * n[1], uz = -n[0] * n[2];
      const l = Math.hypot(ux, uy, uz);
      U = [ux / l, uy / l, uz / l];
    } else {
      const l = Math.hypot(n[0], n[1]);
      U = [-n[1] / l, n[0] / l, 0];
    }
    const Vv: Pt3 = [n[1] * U[2] - n[2] * U[1], n[2] * U[0] - n[0] * U[2], n[0] * U[1] - n[1] * U[0]];
    const tris = this.tris(f.id);
    if (tris.length == 0) return null;
    const O = f.centroid;
    const T = new Float64Array(6 * tris.length);
    const V = this.mesh.V;
    tris.forEach((g, i) => {
      for (let k = 0; k < 3; k++) {
        const x = V[9 * g + 3 * k] - O[0], y = V[9 * g + 3 * k + 1] - O[1], z = V[9 * g + 3 * k + 2] - O[2];
        T[6 * i + 2 * k] = x * U[0] + y * U[1] + z * U[2];
        T[6 * i + 2 * k + 1] = x * Vv[0] + y * Vv[1] + z * Vv[2];
      }
    });
    const index = new ChartIndex(T, Int32Array.from(tris));
    return {
      index, u0: index.u0, u1: index.u1, v0: index.v0, v1: index.v1,
      lu: index.u1 - index.u0, lv: index.v1 - index.v0, nMid: n, normal: n,
    };
  }

  /**
   * Cylinder chart (angle, height) around the fitted axis: a partial face is unrolled from its
   * angular gap, a full one gets triangle copies one period to each side (FreeCAD's u wrap).
   */
  private cylinderChart(f: WorkFaceInfo): FaceChart | null {
    const tris = this.tris(f.id);
    if (tris.length == 0) return null;
    const ax = cleanNormal(f.axis![0], f.axis![1], f.axis![2]);
    const C = f.center!, r = f.radius!;
    const ref: Pt3 = Math.abs(ax[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const dot = ref[0] * ax[0] + ref[1] * ax[1] + ref[2] * ax[2];
    const Xr = cleanNormal(ref[0] - dot * ax[0], ref[1] - dot * ax[1], ref[2] - dot * ax[2]);
    const Yr: Pt3 = [ax[1] * Xr[2] - ax[2] * Xr[1], ax[2] * Xr[0] - ax[0] * Xr[2], ax[0] * Xr[1] - ax[1] * Xr[0]];
    const V = this.mesh.V;
    const TWO_PI = 2 * Math.PI;
    const th = new Float64Array(3 * tris.length);
    const hh = new Float64Array(3 * tris.length);
    let orient = 0;
    tris.forEach((g, i) => {
      let gx = 0, gy = 0, gz = 0;
      for (let k = 0; k < 3; k++) {
        const x = V[9 * g + 3 * k] - C[0], y = V[9 * g + 3 * k + 1] - C[1], z = V[9 * g + 3 * k + 2] - C[2];
        gx += x / 3;
        gy += y / 3;
        gz += z / 3;
        let a = Math.atan2(x * Yr[0] + y * Yr[1] + z * Yr[2], x * Xr[0] + y * Xr[1] + z * Xr[2]);
        if (k > 0) {
          const a0 = th[3 * i];
          while (a - a0 > Math.PI) a -= TWO_PI;
          while (a - a0 < -Math.PI) a += TWO_PI;
        }
        th[3 * i + k] = a;
        hh[3 * i + k] = x * ax[0] + y * ax[1] + z * ax[2];
      }
      const ga = gx * ax[0] + gy * ax[1] + gz * ax[2];
      const rx = gx - ga * ax[0], ry = gy - ga * ax[1], rz = gz - ga * ax[2];
      const rl = Math.hypot(rx, ry, rz);
      if (rl > 1e-12) {
        orient += this.mesh.triArea[g] * (this.mesh.triN[3 * g] * rx + this.mesh.triN[3 * g + 1] * ry + this.mesh.triN[3 * g + 2] * rz) / rl;
      }
    });
    const sign = orient >= 0 ? 1 : -1;
    // chord sag: closest approach of the triangle edges to the axis
    let minD = Infinity;
    for (const g of tris) {
      for (let k = 0; k < 3; k++) {
        const a = 9 * g + 3 * k, b = 9 * g + 3 * ((k + 1) % 3);
        const pa = [V[a] - C[0], V[a + 1] - C[1], V[a + 2] - C[2]];
        const pb = [V[b] - C[0], V[b + 1] - C[1], V[b + 2] - C[2]];
        const ax0 = pa[0] * Xr[0] + pa[1] * Xr[1] + pa[2] * Xr[2], ay0 = pa[0] * Yr[0] + pa[1] * Yr[1] + pa[2] * Yr[2];
        const ax1 = pb[0] * Xr[0] + pb[1] * Xr[1] + pb[2] * Xr[2], ay1 = pb[0] * Yr[0] + pb[1] * Yr[1] + pb[2] * Yr[2];
        const dx = ax1 - ax0, dy = ay1 - ay0;
        const l2 = dx * dx + dy * dy;
        const tt = l2 > 1e-18 ? Math.max(0, Math.min(1, -(ax0 * dx + ay0 * dy) / l2)) : 0;
        minD = Math.min(minD, Math.hypot(ax0 + tt * dx, ay0 + tt * dy));
      }
    }
    const sag = isFinite(minD) ? Math.max(0, r - minD) : 0;
    // angular coverage on 0.1° bins: full revolution or the largest gap
    const NB = 3600;
    const binW = TWO_PI / NB;
    const covered = new Uint8Array(NB);
    const binOf = (a: number) => ((Math.floor((a + Math.PI) / binW) % NB) + NB) % NB;
    for (let i = 0; i < tris.length; i++) {
      const lo = Math.min(th[3 * i], th[3 * i + 1], th[3 * i + 2]);
      const hi = Math.max(th[3 * i], th[3 * i + 1], th[3 * i + 2]);
      const b0 = binOf(lo);
      const nb = Math.min(NB, Math.floor((hi - lo) / binW) + 2);
      for (let k = 0; k < nb; k++) covered[(b0 + k) % NB] = 1;
    }
    let full = true;
    for (let b = 0; b < NB; b++) {
      if (!covered[b]) {
        full = false;
        break;
      }
    }
    let thetaStart = -Math.PI;
    if (!full) {
      let bestLen = 0, bestEnd = 0, run = 0;
      for (let k = 0; k < 2 * NB; k++) {
        if (!covered[k % NB]) {
          run++;
          if (run > bestLen) {
            bestLen = run;
            bestEnd = k % NB;
          }
        } else {
          run = 0;
        }
      }
      thetaStart = -Math.PI + (bestEnd + 1) * binW - Math.min(2, bestLen / 2) * binW;
    }
    const coords: number[] = [];
    const src: number[] = [];
    let u0 = Infinity, u1 = -Infinity;
    for (let i = 0; i < tris.length; i++) {
      const lo = Math.min(th[3 * i], th[3 * i + 1], th[3 * i + 2]);
      const hi = Math.max(th[3 * i], th[3 * i + 1], th[3 * i + 2]);
      const shift = TWO_PI * Math.ceil((thetaStart - lo) / TWO_PI - 1e-12);
      const shifts = [shift];
      if (full) {
        if (hi + shift > thetaStart + 1.5 * Math.PI) shifts.push(shift - TWO_PI);
        if (lo + shift < thetaStart + 0.5 * Math.PI) shifts.push(shift + TWO_PI);
      }
      for (const sh of shifts) {
        for (let k = 0; k < 3; k++) coords.push(th[3 * i + k] + sh, hh[3 * i + k]);
        src.push(tris[i]);
      }
      u0 = Math.min(u0, lo + shift);
      u1 = Math.max(u1, hi + shift);
    }
    if (full) {
      u0 = thetaStart;
      u1 = thetaStart + TWO_PI;
    }
    const index = new ChartIndex(new Float64Array(coords), Int32Array.from(src));
    const span = u1 - u0;
    const thMid = (u0 + u1) / 2;
    const rd: Pt3 = [
      Math.cos(thMid) * Xr[0] + Math.sin(thMid) * Yr[0],
      Math.cos(thMid) * Xr[1] + Math.sin(thMid) * Yr[1],
      Math.cos(thMid) * Xr[2] + Math.sin(thMid) * Yr[2],
    ];
    // the face's u range is its angular range (not the periodic copies' extent)
    return {
      index, u0, u1, v0: index.v0, v1: index.v1,
      lu: 16 * 2 * r * Math.sin(span / 32), // FreeCAD `length()`: 16 chords along u at mid v
      lv: index.v1 - index.v0,
      nMid: cleanNormal(sign * rd[0], sign * rd[1], sign * rd[2]),
      cyl: {C: [C[0], C[1], C[2]], ax, X: Xr, Y: Yr, r, sign, sag},
    };
  }

  /** Boundary segments of a face's triangle set (edges used by one triangle; seams join). */
  private boundary(fid: number): Float64Array {
    const cached = this.boundaries.get(fid);
    if (cached) return cached;
    const V = this.mesh.V;
    const key = (g: number, k: number) =>
      `${Math.round(V[9 * g + 3 * k] * 1e4)},${Math.round(V[9 * g + 3 * k + 1] * 1e4)},${Math.round(V[9 * g + 3 * k + 2] * 1e4)}`;
    const uses = new Map<string, { n: number, g: number, a: number, b: number }>();
    for (const g of this.tris(fid)) {
      const ks = [key(g, 0), key(g, 1), key(g, 2)];
      for (let k = 0; k < 3; k++) {
        const a = k, b = (k + 1) % 3;
        if (ks[a] == ks[b]) continue;
        const ek = ks[a] < ks[b] ? `${ks[a]}|${ks[b]}` : `${ks[b]}|${ks[a]}`;
        const u = uses.get(ek);
        if (u) u.n++;
        else uses.set(ek, {n: 1, g, a, b});
      }
    }
    const segs: number[] = [];
    for (const u of uses.values()) {
      if (u.n != 1) continue;
      for (const k of [u.a, u.b]) segs.push(V[9 * u.g + 3 * k], V[9 * u.g + 3 * k + 1], V[9 * u.g + 3 * k + 2]);
    }
    const out = new Float64Array(segs);
    this.boundaries.set(fid, out);
    return out;
  }

  /** `sample_face`: (point, outward normal) samples at least `inset` from the face boundary. */
  sample(fid: number, inset: number, maxPts: number): FaceSamples {
    const key = `${fid}|${pyRound(inset, 4)}|${maxPts}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const chart = this.chart(fid);
    const out = chart ? this.sampleChart(fid, chart, inset, maxPts) : this.sampleCurved(fid, inset, maxPts);
    this.cache.set(key, out);
    return out;
  }

  /** UV-grid sampling of `sample_face` on a planar or cylindrical chart, lifted onto the triangles. */
  private sampleChart(fid: number, chart: FaceChart, inset: number, maxPts: number): FaceSamples {
    const {index, u0, u1, v0, v1} = chart;
    const lu = Math.max(chart.lu, 1e-6), lv = Math.max(chart.lv, 1e-6);
    let res = Math.max(LEFTOVER_MIN_RES, Math.sqrt(Math.max(this.area(fid), 1e-6) / maxPts));
    let nu = Math.max(1, Math.ceil(lu / res)), nv = Math.max(1, Math.ceil(lv / res));
    while (nu * nv > 4 * maxPts) {
      res *= 1.25;
      nu = Math.max(1, Math.ceil(lu / res));
      nv = Math.max(1, Math.ceil(lv / res));
    }
    const du = inset * (u1 - u0) / lu, dv = inset * (v1 - v0) / lv;
    const kept: number[] = [];
    for (let i = 0; i < nu; i++) {
      const u = u0 + (i + 0.5) * (u1 - u0) / nu;
      for (let j = 0; j < nv; j++) {
        const v = v0 + (j + 0.5) * (v1 - v0) / nv;
        if (index.locate(u, v) < 0) continue;
        if (index.locate(u - du, v) < 0 || index.locate(u + du, v) < 0
          || index.locate(u, v - dv) < 0 || index.locate(u, v + dv) < 0) continue;
        kept.push(u, v);
      }
    }
    let picks = Array.from({length: kept.length / 2}, (_, k) => k);
    if (picks.length > maxPts) {
      const step = picks.length / maxPts;
      picks = Array.from({length: maxPts}, (_, k) => picks[Math.floor(k * step)]);
    }
    const bary = new Float64Array(3);
    const pts: number[] = [];
    const V = this.mesh.V, N = this.mesh.triN;
    const cyl = chart.cyl;
    for (const k of picks) {
      const u = kept[2 * k], v = kept[2 * k + 1];
      if (cyl) {
        // exact fitted cylinder point and radial normal (FreeCAD `valueAt` / `normalAt`)
        const c = Math.cos(u), s = Math.sin(u);
        const rx = c * cyl.X[0] + s * cyl.Y[0], ry = c * cyl.X[1] + s * cyl.Y[1], rz = c * cyl.X[2] + s * cyl.Y[2];
        const n = cleanNormal(cyl.sign * rx, cyl.sign * ry, cyl.sign * rz);
        pts.push(
          cyl.C[0] + cyl.r * rx + v * cyl.ax[0], cyl.C[1] + cyl.r * ry + v * cyl.ax[1], cyl.C[2] + cyl.r * rz + v * cyl.ax[2],
          n[0], n[1], n[2],
        );
        continue;
      }
      const ti = index.locate(u, v, bary);
      if (ti < 0) continue;
      const g = index.src[ti];
      const o = 9 * g;
      const x = bary[0] * V[o] + bary[1] * V[o + 3] + bary[2] * V[o + 6];
      const y = bary[0] * V[o + 1] + bary[1] * V[o + 4] + bary[2] * V[o + 7];
      const z = bary[0] * V[o + 2] + bary[1] * V[o + 5] + bary[2] * V[o + 8];
      const n = chart.normal ?? cleanNormal(N[3 * g], N[3 * g + 1], N[3 * g + 2]);
      pts.push(x, y, z, n[0], n[1], n[2]);
    }
    return {pts: new Float64Array(pts), res};
  }

  /**
   * Other curved faces: `area / res²` samples spread over the triangles by cumulative area (R2
   * low-discrepancy points inside each triangle), kept at least `inset` from the face boundary.
   */
  private sampleCurved(fid: number, inset: number, maxPts: number): FaceSamples {
    const tris = this.tris(fid);
    const res = Math.max(LEFTOVER_MIN_RES, Math.sqrt(Math.max(this.area(fid), 1e-6) / maxPts));
    if (tris.length == 0) return {pts: new Float64Array(0), res};
    const areas = tris.map(g => this.mesh.triArea[g]);
    const total = areas.reduce((s, a) => s + a, 0);
    const n = Math.max(1, Math.min(maxPts, Math.ceil(total / (res * res) - 1e-9)));
    const B = this.boundary(fid);
    const V = this.mesh.V, N = this.mesh.triN;
    const G = 1.32471795724474602596;
    const a1 = 1 / G, a2 = 1 / (G * G);
    const pts: number[] = [];
    let ti = 0, acc = areas[0];
    for (let k = 0; k < n; k++) {
      const target = (k + 0.5) * total / n;
      while (acc < target && ti < tris.length - 1) {
        ti++;
        acc += areas[ti];
      }
      let s = (0.5 + a1 * k) % 1, t = (0.5 + a2 * k) % 1;
      if (s + t > 1) {
        s = 1 - s;
        t = 1 - t;
      }
      const g = tris[ti], o = 9 * g;
      const l0 = 1 - s - t;
      const x = l0 * V[o] + s * V[o + 3] + t * V[o + 6];
      const y = l0 * V[o + 1] + s * V[o + 4] + t * V[o + 7];
      const z = l0 * V[o + 2] + s * V[o + 5] + t * V[o + 8];
      if (distanceToSegments(x, y, z, B, inset) < inset) continue;
      const nn = cleanNormal(N[3 * g], N[3 * g + 1], N[3 * g + 2]);
      pts.push(x, y, z, nn[0], nn[1], nn[2]);
    }
    return {pts: new Float64Array(pts), res};
  }
}

/** Distance from a point to 3D segments (6 numbers each), stopping early once below `stopBelow`. */
function distanceToSegments(x: number, y: number, z: number, S: Float64Array, stopBelow: number): number {
  let best = Infinity;
  for (let i = 0; i < S.length; i += 6) {
    const ax = S[i], ay = S[i + 1], az = S[i + 2];
    const dx = S[i + 3] - ax, dy = S[i + 4] - ay, dz = S[i + 5] - az;
    const l2 = dx * dx + dy * dy + dz * dz;
    let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(x - ax - t * dx, y - ay - t * dy, z - az - t * dz);
    if (d < best) {
      best = d;
      if (best < stopBelow) return best;
    }
  }
  return best;
}

// ------------------------------------------------------------------ Target faces (`target_faces`)

/** Edge loops of a face: closed edges, and open edges chained end to end. */
function faceLoops(f: WorkFaceInfo, edgeById: (id: number) => WorkEdgeInfo | undefined): number[][] {
  const edges = f.edgeIds.map(edgeById).filter((e): e is WorkEdgeInfo => !!e);
  const loops: number[][] = [];
  const open: WorkEdgeInfo[] = [];
  for (const e of edges) {
    if (e.closed || Math.hypot(e.start[0] - e.end[0], e.start[1] - e.end[1], e.start[2] - e.end[2]) < 1e-3) loops.push([e.id]);
    else open.push(e);
  }
  const near = (p: Pt3, q: Pt3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 2e-3;
  const used = new Set<number>();
  for (const e0 of open) {
    if (used.has(e0.id)) continue;
    used.add(e0.id);
    const loop = [e0.id];
    const startP = e0.start;
    let cur = e0.end;
    for (let guard = 0; guard < open.length && !near(cur, startP); guard++) {
      const nxt = open.find(e => !used.has(e.id) && (near(e.start, cur) || near(e.end, cur)));
      if (!nxt) break;
      used.add(nxt.id);
      loop.push(nxt.id);
      cur = near(nxt.start, cur) ? nxt.end : nxt.start;
    }
    loops.push(loop);
  }
  return loops;
}

/** The loop enclosing the largest area in the face's plane (`face.OuterWire`). */
function outerLoop(f: WorkFaceInfo, loops: number[][], edgeById: (id: number) => WorkEdgeInfo | undefined): number[] {
  if (loops.length <= 1) return loops[0] ?? [];
  const n = f.normal ? cleanNormal(f.normal[0], f.normal[1], f.normal[2]) : [0, 0, 1] as Pt3;
  let best = loops[0], bestA = -1;
  for (const loop of loops) {
    // area via the vector area of its edge polylines (orientation-free per edge: chain points)
    const pts: Pt3[] = [];
    let cur: Pt3 | undefined;
    for (const id of loop) {
      const e = edgeById(id);
      if (!e || e.points.length == 0) continue;
      let ps = e.points;
      if (cur && Math.hypot(ps[ps.length - 1][0] - cur[0], ps[ps.length - 1][1] - cur[1], ps[ps.length - 1][2] - cur[2])
        < Math.hypot(ps[0][0] - cur[0], ps[0][1] - cur[1], ps[0][2] - cur[2])) {
        ps = [...ps].reverse();
      }
      pts.push(...ps);
      cur = ps[ps.length - 1];
    }
    let ax = 0, ay = 0, az = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      ax += p[1] * q[2] - p[2] * q[1];
      ay += p[2] * q[0] - p[0] * q[2];
      az += p[0] * q[1] - p[1] * q[0];
    }
    const a = Math.abs(ax * n[0] + ay * n[1] + az * n[2]) / 2;
    if (a > bestA) {
      bestA = a;
      best = loop;
    }
  }
  return best;
}

/**
 * `target_faces`: 1-based ids of the faces an operation finishes ([R126]) when its generator did
 * not report them: its faceIds (a contour's or outside adaptive's horizontal outline face is
 * replaced by the walls hanging from that outline on the cut side; a pocket, slot or inside adaptive
 * floor adds the walls rising from it) plus the walls hanging from its edges (and, for pockets,
 * slots and inside adaptive, the floors at their foot).
 */
export function targetFaces(
  op: CamGenerateOpPayload,
  faces: WorkFaceInfo[],
  edges: WorkEdgeInfo[],
  opEdges: WorkEdgeInfo[],
  modelTopZ: number,
): number[] {
  const tType = op.type;
  const ids = new Set<number>();
  const faceIds = (op.faceIds ?? []).map(i => Math.trunc(Number(i))).filter(i => i >= 1 && i <= faces.length);
  const face = (id: number) => faces[id - 1];
  const edgeById = (id: number) => edges[id - 1];
  const sharing = (e: WorkEdgeInfo, exclude?: number) => [...new Set(e.faceIds)].filter(g => g != exclude && g >= 1 && g <= faces.length);
  const zMin = (f: WorkFaceInfo) => f.bounds.min[2];
  const zMax = (f: WorkFaceInfo) => f.bounds.max[2];
  if (tType == 'face') {
    if (faceIds.length > 0) return [...new Set(faceIds)].sort((a, b) => a - b);
    return faces.filter(f => isHorizontalPlane(f, 1) && Math.abs(zMax(f) - modelTopZ) < 0.05).map(f => f.id).sort((a, b) => a - b);
  }
  const defaultSide = tType == 'adaptive' ? 'inside' : 'outside';
  const side = String(op.side || defaultSide).toLowerCase();
  const isInsideClear = tType == 'pocket' || tType == 'slot' || (tType == 'adaptive' && side == 'inside');
  const isOutsideOutline = tType == 'contour' || (tType == 'adaptive' && side == 'outside');
  const edgesOf = (ids: number[]) => ids.map(edgeById).filter((e): e is WorkEdgeInfo => !!e);
  for (const fid of faceIds) {
    const f = face(fid);
    const fz = zMax(f);
    if (isOutsideOutline && isHorizontalPlane(f)) {
      const loops = faceLoops(f, edgeById);
      const outer = outerLoop(f, loops, edgeById);
      if (tType == 'contour' && side == 'inside' && isHorizontalPlane(f, 1)) {
        const risingOuter = new Set<number>();
        for (const e of edgesOf(outer)) {
          for (const g of sharing(e, fid)) {
            const gf = face(g);
            if (!isHorizontalPlane(gf) && zMax(gf) > fz + 0.05) risingOuter.add(g);
          }
        }
        if (risingOuter.size > 0) {
          for (const g of risingOuter) ids.add(g);
          for (const e of edgesOf(f.edgeIds)) {
            for (const g of sharing(e, fid)) {
              const gf = face(g);
              if (!isHorizontalPlane(gf) && zMax(gf) > fz + 0.05) ids.add(g);
            }
          }
          continue;
        }
      }
      const outerSet = new Set(outer);
      const inner = loops.filter(l => !l.every(id => outerSet.has(id)));
      const wires = tType == 'contour' && side == 'inside' && inner.length > 0 ? inner : [outer];
      let foundHanging = false;
      for (const w of wires) {
        for (const e of edgesOf(w)) {
          for (const g of sharing(e, fid)) {
            const gf = face(g);
            if (!isHorizontalPlane(gf) && zMin(gf) < fz - 0.05) {
              ids.add(g);
              foundHanging = true;
            }
          }
        }
      }
      if (!foundHanging && tType == 'adaptive') {
        for (const e of edgesOf(outer)) {
          for (const g of sharing(e, fid)) {
            const gf = face(g);
            if (!isHorizontalPlane(gf) && zMax(gf) > fz + 0.05) ids.add(g);
          }
        }
      }
      continue;
    }
    ids.add(fid);
    if (isInsideClear && isHorizontalPlane(f, 1)) {
      for (const e of edgesOf(f.edgeIds)) {
        for (const g of sharing(e, fid)) {
          const gf = face(g);
          if (!isHorizontalPlane(gf) && zMax(gf) > fz + 0.05) ids.add(g);
        }
      }
    }
  }
  for (const e of opEdges) {
    const ez = e.bounds.max[2];
    for (const g of sharing(e)) {
      const gf = face(g);
      if (isHorizontalPlane(gf) || zMin(gf) >= ez - 0.05 || zMax(gf) > ez + 0.05) continue;
      ids.add(g);
      if (isInsideClear) {
        for (const e2 of edgesOf(gf.edgeIds)) {
          if (Math.abs(e2.bounds.max[2] - zMin(gf)) > 0.05) continue;
          for (const h of sharing(e2, g)) {
            if (isHorizontalPlane(face(h), 1)) ids.add(h);
          }
        }
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

// ------------------------------------------------------------------ Samples of an operation (`_sample_targets`)

interface Samples {
  n: number
  P: Float64Array
  N: Float64Array
  F: Int32Array
  X: Float64Array
  W: Float64Array
  K: Uint8Array
}

interface FaceMeta {
  kind: Kind
  expected: number
  res: number
}

type ExpectedFor = (fid: number, kind: Kind) => [number, number];

/** `_sample_targets`: samples of the target faces with expected leftover and area weights. */
function sampleTargets(
  sampler: FaceSampler,
  targets: number[],
  leave: number,
  zMin: number | undefined,
  maxPoints: number,
  expectedFor?: ExpectedFor,
  axialLeave = false,
): { S: Samples | null, meta: Map<number, FaceMeta> } {
  const valid = targets.filter(fid => !!sampler.face(fid));
  const totalArea = valid.reduce((s, fid) => s + sampler.area(fid), 0) || 1;
  const P: number[] = [], N: number[] = [], F: number[] = [], X: number[] = [], W: number[] = [], K: number[] = [];
  const meta = new Map<number, FaceMeta>();
  for (const fid of valid) {
    const kind = sampler.kind(fid);
    const horizontal = kind == 'floor' || kind == 'ceiling';
    let expected: number, insetLeave: number;
    if (expectedFor) {
      [expected, insetLeave] = expectedFor(fid, kind);
    } else {
      expected = axialLeave ? (kind == 'floor' ? leave : 0) : (horizontal ? 0 : leave);
      insetLeave = axialLeave ? 0 : (horizontal ? leave : 0);
    }
    const inset = SAMPLE_INSET + insetLeave;
    const budget = Math.trunc(Math.max(30, Math.min(LEFTOVER_MAX_POINTS_FACE, maxPoints * sampler.area(fid) / totalArea)));
    const {pts, res} = sampler.sample(fid, inset, budget);
    const zLo = zMin == undefined ? -Infinity : horizontal ? zMin - 1e-6 : zMin + inset;
    let count = 0;
    for (let i = 0; i < pts.length; i += 6) {
      if (pts[i + 2] < zLo) continue;
      P.push(pts[i], pts[i + 1], pts[i + 2]);
      N.push(pts[i + 3], pts[i + 4], pts[i + 5]);
      F.push(fid);
      X.push(expected);
      W.push(res * res);
      K.push(KINDS.indexOf(kind));
      count++;
    }
    if (count > 0) meta.set(fid, {kind, expected, res});
  }
  if (F.length == 0) return {S: null, meta};
  return {
    S: {
      n: F.length,
      P: new Float64Array(P), N: new Float64Array(N), F: Int32Array.from(F),
      X: new Float64Array(X), W: new Float64Array(W), K: Uint8Array.from(K),
    },
    meta,
  };
}

// ------------------------------------------------------------------ Thickness, labels, statistics

/** `_thickness`: material along each sample's normal until a band, the stock exit or the part. */
function thickness(
  S: Samples, sets: BandSet[], stock: StockSpec, mesh: PartMesh, sampler: FaceSampler,
): { t: Float64Array, shrink: Float64Array, order: Int32Array } {
  const t = new Float64Array(S.n), shrink = new Float64Array(S.n), order = new Int32Array(S.n);
  const st: RayState = {t: 0, shrink: 0, order: -1};
  const skips = new Map<number, OwnFaceSkip | undefined>();
  for (let i = 0; i < S.n; i++) {
    const px = S.P[3 * i], py = S.P[3 * i + 1], pz = S.P[3 * i + 2];
    const nx = S.N[3 * i], ny = S.N[3 * i + 1], nz = S.N[3 * i + 2];
    st.t = Math.min(stockExit(px, py, pz, nx, ny, nz, stock), LEFTOVER_RAY_MAX);
    st.shrink = 0;
    st.order = -1;
    for (const set of sets) set.firstEntry(px, py, pz, nx, ny, nz, st);
    const fid = S.F[i];
    if (!skips.has(fid)) skips.set(fid, sampler.ownSkip(fid));
    const hit = mesh.firstHit(px, py, pz, nx, ny, nz, LEFTOVER_REENTRY_MIN, st.t, skips.get(fid));
    if (hit < st.t) {
      st.t = hit;
      st.shrink = 0;
      st.order = -1;
    }
    t[i] = st.t;
    shrink[i] = st.shrink;
    order[i] = st.order;
  }
  return {t, shrink, order};
}

interface LabelCount {
  rest: number
  undercut: number
  n: number
}

type ToolOf = (fid: number) => [number, string];

/**
 * `_is_rest`: true when a cutter of radius `toolR` tangent to the point (its column from one radius
 * above the point upward) would cut into the part; floor-like points also try the column shifted
 * away from the nearest part point (a flat cutter covers them from up to one radius away).
 */
function isRest(mesh: PartMesh, p: Pt3, n: Pt3, toolR: number, tol: number, stockTop: number): boolean {
  if (toolR <= 0) return false;
  const top = Math.max(stockTop, p[2]) + 1.0;
  const hz = Math.hypot(n[0], n[1]);
  const wallLike = Math.abs(n[2]) < 0.7 && hz > 1e-9;
  const cx = wallLike ? p[0] + n[0] / hz * toolR : p[0];
  const cy = wallLike ? p[1] + n[1] / hz * toolR : p[1];
  const loZ = Math.min(p[2] + toolR, top - 1e-3);
  const limit = toolR - 2 * tol;
  const reach = toolR + 1e-6;
  const first = mesh.segmentDistance([cx, cy, loZ], [cx, cy, top], reach);
  let d = first.d;
  if (d < limit && !wallLike) {
    const q = first.q;
    const ax = cx - q[0], ay = cy - q[1];
    const al = Math.hypot(ax, ay);
    if (al > 1e-9) {
      const shift = Math.min(limit, toolR - d + 2 * tol);
      const cx2 = cx + ax / al * shift, cy2 = cy + ay / al * shift;
      d = Math.max(d, mesh.segmentDistance([cx2, cy2, loZ], [cx2, cy2, top], reach).d);
    }
  }
  return d < limit;
}

/**
 * `_label`: labels residual over-tolerance samples. Vertical cutters: undercut (the part lies
 * straight above the sample) or rest (a tangent cutter column of the tool radius would cut the
 * part, or a flat cutter on a slope). Whatever a Woodruff disc leaves is rest material.
 */
function label(
  mesh: PartMesh, S: Samples, idx: number[], toolOf: ToolOf, tol: number, stockTop: number,
  labels: Map<number, LabelCount>, budgetEnd: number,
): void {
  for (const k of idx) {
    const px = S.P[3 * k] + S.N[3 * k] * 0.05;
    const py = S.P[3 * k + 1] + S.N[3 * k + 1] * 0.05;
    const pz = S.P[3 * k + 2] + S.N[3 * k + 2] * 0.05 + 0.05;
    const tMax = Math.max(stockTop + 1.0 - pz, 0);
    const hit = mesh.firstHit(px, py, pz, 0, 0, 1, 1e-6, tMax);
    const fid = S.F[k];
    const [toolR, toolType] = toolOf(fid);
    let lab = labels.get(fid);
    if (!lab) {
      lab = {rest: 0, undercut: 0, n: 0};
      labels.set(fid, lab);
    }
    lab.n++;
    if (toolType == 'WOODRUFF') {
      lab.rest++;
    } else if (isFinite(hit)) {
      lab.undercut++;
    } else if (S.K[k] == KIND_SLOPE && toolType == 'FLAT') {
      lab.rest++;
    } else if (Date.now() / 1000 < budgetEnd) {
      const p: Pt3 = [S.P[3 * k], S.P[3 * k + 1], S.P[3 * k + 2]];
      const n: Pt3 = [S.N[3 * k], S.N[3 * k + 1], S.N[3 * k + 2]];
      if (isRest(mesh, p, n, toolR, tol, stockTop)) lab.rest++;
    }
  }
}

type FaceRow = CamLeftoverFace & { _w: number };

/** `_face_rows`: per-face statistics (count-based shares, robust max over owned samples). */
function faceRows(
  S: Samples, left: Float64Array, own: Uint8Array, over: Uint8Array, under: Uint8Array,
  labels: Map<number, LabelCount>, meta: Map<number, FaceMeta>,
): FaceRow[] {
  const rows: FaceRow[] = [];
  for (const [fid, m] of meta) {
    const sel: number[] = [];
    for (let i = 0; i < S.n; i++) if (S.F[i] == fid) sel.push(i);
    if (sel.length == 0) continue;
    const ownIdx = sel.filter(i => own[i]);
    const lo = ownIdx.length > 0 ? ownIdx.map(i => left[i]) : [0];
    const wo = ownIdx.length > 0 ? ownIdx.map(i => S.W[i]) : [1];
    const nOwn = Math.max(1, ownIdx.length);
    const lab = labels.get(fid) ?? {rest: 0, undercut: 0, n: 0};
    const share = (c: number) => lab.n ? r1(100 * c / lab.n) : 0;
    let worst = sel[0];
    let maxL = -Infinity, minL = Infinity;
    for (const i of sel) {
      if (left[i] > maxL) {
        maxL = left[i];
        worst = i;
      }
      minL = Math.min(minL, left[i]);
    }
    let sw = 0, swv = 0;
    for (let i = 0; i < lo.length; i++) {
      sw += wo[i];
      swv += wo[i] * lo[i];
    }
    const inTol = ownIdx.filter(i => !over[i] && !under[i]).length;
    const nOver = ownIdx.filter(i => over[i]).length;
    const nUnder = ownIdx.filter(i => under[i]).length;
    const notOwn = sel.length - ownIdx.length;
    rows.push({
      faceId: fid,
      kind: m.kind,
      expectedMm: r3(m.expected),
      samples: sel.length,
      resolutionMm: r2(m.res),
      maxMm: r3(maxL),
      robustMaxMm: r3(weightedPercentile(lo, wo, LEFTOVER_ROBUST_Q)),
      meanMm: r3(swv / sw),
      minMm: r3(minL),
      inTolPercent: r1(100 * inTol / nOwn),
      overPercent: r1(100 * nOver / nOwn),
      underPercent: r1(100 * nUnder / nOwn),
      leftForLaterPercent: r1(100 * notOwn / sel.length),
      restPercent: share(lab.rest),
      undercutPercent: share(lab.undercut),
      worst: {
        xMm: r3(S.P[3 * worst]), yMm: r3(S.P[3 * worst + 1]), zMm: r3(S.P[3 * worst + 2]), leftoverMm: r3(left[worst]),
      },
      _w: ownIdx.reduce((s, i) => s + S.W[i], 0),
    });
  }
  return rows;
}

type SummaryBase = { id: number, name: string, toleranceMm: number, stockToLeaveMm: number, context?: boolean }
  | { opIds: number[], toleranceMm: number };

/** `_summary`: area-weighted statistics of an operation or the plan. */
function summary<B extends SummaryBase>(
  base: B, S: Samples, left: Float64Array, own: Uint8Array, over: Uint8Array, under: Uint8Array,
  rows: FaceRow[], excess: Float64Array,
): B & Omit<CamLeftoverOp, 'id' | 'name' | 'toleranceMm' | 'stockToLeaveMm'> {
  const W = S.W;
  const ownIdx: number[] = [];
  for (let i = 0; i < S.n; i++) if (own[i]) ownIdx.push(i);
  let nW = 0, overW = 0, inTolW = 0, underW = 0, floorOverW = 0, sumLW = 0;
  for (const i of ownIdx) {
    nW += W[i];
    sumLW += W[i] * left[i];
    if (over[i]) {
      overW += W[i];
      if (S.K[i] == KIND_FLOOR) floorOverW += W[i];
    } else if (!under[i]) {
      inTolW += W[i];
    }
    if (under[i]) underW += W[i];
  }
  const nWd = nW || 1;
  let worst = 0;
  for (let i = 1; i < S.n; i++) if (left[i] > left[worst]) worst = i;
  let restW = 0, undercutW = 0, overRowsW = 0;
  for (const r of rows) {
    restW += r.restPercent * r.overPercent * r._w;
    undercutW += r.undercutPercent * r.overPercent * r._w;
    overRowsW += r.overPercent * r._w;
  }
  const anyOwn = ownIdx.length > 0;
  const wOwn = ownIdx.map(i => W[i]);
  return {
    ...base,
    checked: true,
    faceCount: rows.length,
    samples: S.n,
    resolutionMm: r2(Math.max(...rows.map(r => r.resolutionMm))),
    maxMm: r3(left[worst]),
    worst: {
      faceId: S.F[worst], xMm: r3(S.P[3 * worst]), yMm: r3(S.P[3 * worst + 1]), zMm: r3(S.P[3 * worst + 2]),
      leftoverMm: r3(left[worst]),
    },
    robustMaxMm: anyOwn ? r3(weightedPercentile(ownIdx.map(i => left[i]), wOwn, LEFTOVER_ROBUST_Q)) : 0,
    robustExcessMm: anyOwn ? r3(weightedPercentile(ownIdx.map(i => excess[i]), wOwn, LEFTOVER_ROBUST_Q)) : 0,
    robustUnderMm: anyOwn ? r3(weightedPercentile(ownIdx.map(i => excess[i]), wOwn, 100 - LEFTOVER_ROBUST_Q)) : 0,
    meanMm: anyOwn ? r3(sumLW / nW) : 0,
    inTolPercent: r1(100 * inTolW / nWd),
    overPercent: r1(100 * overW / nWd),
    underPercent: r1(100 * underW / nWd),
    restPercent: overRowsW > 0 ? r1(restW / overRowsW) : 0,
    undercutPercent: overRowsW > 0 ? r1(undercutW / overRowsW) : 0,
    overOnFloorsPercent: overW > 0 ? r1(100 * floorOverW / overW) : 0,
  };
}

/** Rows without the private weight, worst first (own failing faces before left-for-later faces), at most 8. */
function finishRows(rows: FaceRow[]): CamLeftoverFace[] {
  const out = rows.map(({_w, ...r}) => r as CamLeftoverFace);
  out.sort((a, b) => {
    const aFail = (a.overPercent ?? 0) + (a.underPercent ?? 0) > 0 ? 0 : 1;
    const bFail = (b.overPercent ?? 0) + (b.underPercent ?? 0) > 0 ? 0 : 1;
    return (aFail - bFail) || (a.inTolPercent - b.inTolPercent) || ((b.robustMaxMm ?? 0) - (a.robustMaxMm ?? 0));
  });
  return out.slice(0, LEFTOVER_MAX_FACES);
}

// ------------------------------------------------------------------ Entry point (`leftover_check` + `main`)

/** `with_context`: a leftover report with the `context` flags of the current request ([R126]). */
export function withLeftoverContext(report: CamLeftoverReport, contextIds: Set<number>): CamLeftoverReport {
  return {
    ...report,
    operations: (report.operations ?? []).map(o => {
      const {context: _c, ...rest} = o;
      return contextIds.has(rest.id) ? {...rest, context: true} : rest;
    }),
  };
}

interface OpRecord {
  vop: NativeVerifyOp
  name: string
  tol: number
  leave: number
  targets: number[]
  zMin?: number
  bands: BandSet
  tool: [number, string]
}

/**
 * Leftover statistics on every operation's target faces ([R126]) and, with `planCheck`, the
 * plan-level result after all operations ([R130]). `ops` are the generated operations of one setup
 * in plan order (context-only ones included) and `bands` their swept bands by op id. Same report
 * as the FreeCAD reference (`{checked, operations, seconds, plan?}`, or `{checked: false, error}`).
 */
export const leftoverCheckNativeOps: NativeLeftoverCheck = async (ops, bands, setup, model, options = {}) => {
  const t0 = Date.now() / 1000;
  const budgetS = options.budgetSeconds ?? LEFTOVER_TIME_BUDGET;
  const budgetEnd = t0 + budgetS;
  const now = () => Date.now() / 1000;
  try {
    const mesh = new PartMesh(model, setup);
    const faces = getWorkFaces(model, setup);
    const sampler = new FaceSampler(mesh, faces);
    let workEdges: WorkEdgeInfo[] | undefined;
    const modelTop = setup.workModelBounds.max[2];
    const stock = stockSpec(setup, options.startSolid);
    const stockTop = setup.workStockBounds.max[2];

    let bandOrder = 0;
    const records: OpRecord[] = ops.map(vop => {
      const op = vop.op;
      let targets = vop.verify?.targets;
      if (targets == undefined) {
        workEdges ??= getWorkEdges(model, setup);
        try {
          targets = targetFaces(op, faces, workEdges, resolveOpEdges(workEdges, op.edgeFaces ?? []), modelTop);
        } catch {
          targets = [];
        }
      }
      const opBands = bands.get(op.id) ?? [];
      const set = new BandSet(opBands, bandOrder);
      bandOrder += opBands.length;
      return {
        vop,
        name: String(op.name || `Op ${op.id}`),
        tol: opTolerance(op),
        leave: Math.max(0, Number(op.stockToLeaveMm) || 0),
        targets: [...new Set(targets)],
        zMin: vop.verify?.targetZMin,
        bands: set,
        tool: [Number(vop.tool?.diameterMm || 0) / 2, String(vop.tool?.type || 'FLAT').toUpperCase()],
      };
    });

    const results: CamLeftoverOp[] = [];
    const labelQuota = Math.max(30, Math.floor(LEFTOVER_LABEL_POINTS / Math.max(1, records.length)));
    for (let k = 0; k < records.length; k++) {
      const rec = records[k];
      const op = rec.vop.op;
      const base = {
        id: op.id, name: rec.name, toleranceMm: rec.tol, stockToLeaveMm: rec.leave,
        ...(rec.vop.contextOnly ? {context: true} : {}),
      };
      if (now() > budgetEnd) {
        results.push({...base, checked: false, error: `Leftover check stopped after ${budgetS.toFixed(0)} s.`});
        continue;
      }
      if (rec.targets.length == 0) {
        results.push({...base, checked: false, error: 'No target faces to measure.'});
        continue;
      }
      const {S, meta} = sampleTargets(sampler, rec.targets, rec.leave, rec.zMin, LEFTOVER_MAX_POINTS_OP, undefined, op.type == 'face');
      if (!S) {
        results.push({...base, checked: false, error: 'No sample points on the target faces.'});
        continue;
      }
      const cum = records.slice(0, k + 1).map(r => r.bands);
      const {t, shrink, order} = thickness(S, cum, stock, mesh, sampler);
      const left = new Float64Array(S.n), excess = new Float64Array(S.n);
      const over = new Uint8Array(S.n), under = new Uint8Array(S.n);
      for (let i = 0; i < S.n; i++) {
        left[i] = Math.max(0, t[i] - shrink[i]);
        excess[i] = left[i] - S.X[i];
        over[i] = excess[i] > rec.tol ? 1 : 0;
        under[i] = excess[i] < -rec.tol ? 1 : 0;
      }
      // attribution to later operations ([R129]): add their bands one operation at a time. A sample
      // is handed to the first later op that brings it within tolerance, or else to the last later op
      // that cuts into it (removes more than the tolerance); any residual then counts against that op.
      const resolvedBy = new Int32Array(S.n).fill(-1);
      const cutBy = new Int32Array(S.n).fill(-1);
      const st: RayState = {t: 0, shrink: 0, order: -1};
      const t2 = Float64Array.from(t), s2 = Float64Array.from(shrink), o2 = Int32Array.from(order);
      for (let j = k + 1; j < records.length; j++) {
        let pending = false;
        for (let i = 0; i < S.n && !pending; i++) if (over[i] && resolvedBy[i] < 0) pending = true;
        if (!pending) break;
        for (let i = 0; i < S.n; i++) {
          if (!over[i] || resolvedBy[i] >= 0) continue;
          const before = Math.max(0, t2[i] - s2[i]);
          st.t = t2[i];
          st.shrink = s2[i];
          st.order = o2[i];
          records[j].bands.firstEntry(S.P[3 * i], S.P[3 * i + 1], S.P[3 * i + 2], S.N[3 * i], S.N[3 * i + 1], S.N[3 * i + 2], st);
          t2[i] = st.t;
          s2[i] = st.shrink;
          o2[i] = st.order;
          const after = Math.max(0, t2[i] - s2[i]);
          if (before - after > rec.tol) cutBy[i] = j;
          if (after - S.X[i] <= rec.tol) resolvedBy[i] = j;
        }
      }
      const owner = new Int32Array(S.n);
      const own = new Uint8Array(S.n);
      const residual = new Float64Array(S.n);
      for (let i = 0; i < S.n; i++) {
        owner[i] = resolvedBy[i] >= 0 ? resolvedBy[i] : cutBy[i];
        own[i] = owner[i] < 0 ? 1 : 0;
        residual[i] = resolvedBy[i] < 0 && cutBy[i] >= 0 ? Math.max(0, Math.max(0, t2[i] - s2[i]) - S.X[i]) : 0;
      }
      const labels = new Map<number, LabelCount>();
      let resIdx: number[] = [];
      for (let i = 0; i < S.n; i++) if (over[i] && own[i]) resIdx.push(i);
      if (resIdx.length > labelQuota) resIdx = linspaceIndices(resIdx.length, labelQuota).map(i => resIdx[i]);
      label(mesh, S, resIdx, () => rec.tool, rec.tol, stockTop, labels, budgetEnd);
      const rows = faceRows(S, left, own, over, under, labels, meta);
      const sum: CamLeftoverOp = summary(base, S, left, own, over, under, rows, excess);
      const totalW = S.W.reduce((s, w) => s + w, 0);
      const later: CamLeftForLater[] = [];
      for (const j of [...new Set(Array.from(owner).filter(v => v >= 0))].sort((a, b) => a - b)) {
        const sel: number[] = [];
        for (let i = 0; i < S.n; i++) if (owner[i] == j) sel.push(i);
        const selW = sel.map(i => S.W[i]);
        const resSel = sel.filter(i => residual[i] > rec.tol);
        const resW = resSel.reduce((s, i) => s + S.W[i], 0);
        later.push({
          id: records[j].vop.op.id,
          name: records[j].name,
          percent: r1(100 * selW.reduce((s, w) => s + w, 0) / totalW),
          robustMaxMm: r3(weightedPercentile(sel.map(i => left[i]), selW, LEFTOVER_ROBUST_Q)),
          maxMm: r3(Math.max(...sel.map(i => left[i]))),
          ...(resSel.length > 0 ? {
            residualPercent: r1(100 * resW / totalW),
            residualMaxMm: r3(weightedPercentile(sel.map(i => residual[i]), selW, LEFTOVER_ROBUST_Q)),
          } : {}),
        });
      }
      sum.leftForLater = later;
      sum.faces = finishRows(rows);
      results.push(sum);
      await yieldToEventLoop();
    }

    let plan: CamPlanLeftover | undefined;
    if (options.planCheck && now() <= budgetEnd) {
      // final in-process stock (all ops of the request) vs the union of all target faces; expected
      // leftover on a face = stock to leave of the LAST op that targets it ([R130])
      const lastLeave = new Map<number, [number, boolean]>();
      const lastTool = new Map<number, [number, string]>();
      for (const rec of records) {
        for (const fid of rec.targets) {
          lastLeave.set(fid, [rec.leave, rec.vop.op.type == 'face']);
          lastTool.set(fid, rec.tool);
        }
      }
      const union = [...lastLeave.keys()].sort((a, b) => a - b);
      const tol = Math.min(...(records.length > 0 ? records.map(r => r.tol) : [GOUGE_TOL]));
      if (union.length > 0) {
        const planExpected: ExpectedFor = (fid, kind) => {
          const [lv, axial] = lastLeave.get(fid)!;
          if (axial) return [kind == 'floor' ? lv : 0, 0];
          const horiz = kind == 'floor' || kind == 'ceiling';
          return [horiz ? 0 : lv, horiz ? lv : 0];
        };
        const {S, meta} = sampleTargets(sampler, union, 0, undefined, LEFTOVER_MAX_POINTS_OP, planExpected);
        if (S) {
          const {t, shrink} = thickness(S, records.map(r => r.bands), stock, mesh, sampler);
          const left = new Float64Array(S.n), excess = new Float64Array(S.n);
          const over = new Uint8Array(S.n), under = new Uint8Array(S.n), own = new Uint8Array(S.n).fill(1);
          for (let i = 0; i < S.n; i++) {
            left[i] = Math.max(0, t[i] - shrink[i]);
            excess[i] = left[i] - S.X[i];
            over[i] = excess[i] > tol ? 1 : 0;
            under[i] = excess[i] < -tol ? 1 : 0;
          }
          const labels = new Map<number, LabelCount>();
          let resIdx: number[] = [];
          for (let i = 0; i < S.n; i++) if (over[i]) resIdx.push(i);
          if (resIdx.length > PLAN_LABEL_POINTS) resIdx = linspaceIndices(resIdx.length, PLAN_LABEL_POINTS).map(i => resIdx[i]);
          label(mesh, S, resIdx, fid => lastTool.get(fid) ?? [0, 'FLAT'], tol, stockTop, labels, budgetEnd);
          const rows = faceRows(S, left, own, over, under, labels, meta);
          const p = summary({opIds: records.map(r => r.vop.op.id), toleranceMm: tol}, S, left, own, over, under, rows, excess);
          plan = {...p, faces: finishRows(rows)};
        }
      }
    }
    const seconds = r2(now() - t0);
    return {checked: true, operations: results, seconds, ...(plan ? {plan} : {})};
  } catch (e) {
    return {checked: false, error: (e instanceof Error ? e.message : String(e)) || 'Leftover check failed.'};
  }
};
