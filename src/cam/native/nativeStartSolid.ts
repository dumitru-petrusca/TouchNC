import type {CrossSection, Manifold, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {NativeIpw} from './nativeIpw';

/**
 * In-process stock for the native engine ([R190], [R198]): the solid a setup starts from, as a
 * triangle mesh in the setup's work coordinates, carried by the generation request. Rest machining
 * and air-cut avoidance see the space outside it as already cleared (seeded into the IPW), and the
 * leftover check ends its rays where they leave it.
 */
export interface StartSolidMesh {
  /** Vertex positions, 3 per vertex (work coordinates, mm). */
  vert: Float32Array
  /** Triangle vertex indices, CCW from outside. */
  tri: Uint32Array
}

/** A manifold from a start-solid mesh (owned by the caller); null when it is not a valid solid. */
export function manifoldFromStartMesh(wasm: ManifoldToplevel, mesh: StartSolidMesh): Manifold | null {
  try {
    const m = new wasm.Manifold(new wasm.Mesh({numProp: 3, vertProperties: mesh.vert, triVerts: mesh.tri}));
    if (m.status() != 'NoError' || m.isEmpty()) {
      m.delete();
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

/** Seeded layers stay this far (mm) inside the Z intervals where the solid's cross-section is known. */
const SEED_Z_MARGIN = 0.03;
/** At most this many Z intervals are seeded; finer vertex levels are merged into uniform steps. */
const SEED_MAX_LEVELS = 160;
/** Cleared regions smaller than this (mm²) are ignored. */
const SEED_MIN_AREA = 1e-3;
/** How far outside the solid's bounding box the cleared region reaches (mm). */
const SEED_OUTSIDE = 50;

/**
 * Records, in `ipw`, the space the starting solid leaves empty as cleared before the first
 * operation: for each Z interval between the solid's vertex heights, the region outside the union of
 * its cross-sections at both ends (conservative for faces sloping across the interval), kept
 * {@link SEED_Z_MARGIN} inside the interval so that heights on a level boundary count as material.
 * Returns the number of layers added.
 */
export function seedIpwFromStart(wasm: ManifoldToplevel, ipw: NativeIpw, mesh: StartSolidMesh): number {
  const solid = manifoldFromStartMesh(wasm, mesh);
  if (!solid) return 0;
  const garbage: Array<{ delete(): void }> = [solid];
  try {
    const bb = solid.boundingBox();
    const zMin = bb.min[2], zMax = bb.max[2];
    if (!(zMax - zMin > 2 * SEED_Z_MARGIN)) return 0;
    let levels = [...new Set(Array.from({length: mesh.vert.length / 3}, (_, v) => Math.round(mesh.vert[3 * v + 2] * 1e4) / 1e4))]
        .filter(z => z >= zMin - 1e-6 && z <= zMax + 1e-6).sort((a, b) => a - b);
    if (levels.length > SEED_MAX_LEVELS + 1) {
      levels = Array.from({length: SEED_MAX_LEVELS + 1}, (_, k) => zMin + (zMax - zMin) * k / SEED_MAX_LEVELS);
    }
    const x0 = bb.min[0] - SEED_OUTSIDE, y0 = bb.min[1] - SEED_OUTSIDE;
    const x1 = bb.max[0] + SEED_OUTSIDE, y1 = bb.max[1] + SEED_OUTSIDE;
    const rect: SimplePolygon = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const CS = wasm.CrossSection;
    let added = 0;
    for (let k = 0; k + 1 < levels.length; k++) {
      const za = levels[k], zb = levels[k + 1];
      if (zb - za <= 2 * SEED_Z_MARGIN + 1e-3) continue;
      const d = Math.min(0.005, (zb - za) / 4);
      const lo = solid.slice(za + d), hi = solid.slice(zb - d);
      garbage.push(lo, hi);
      const material = CS.union(lo, hi);
      garbage.push(material);
      const cleared: CrossSection = new CS([rect], 'Positive').subtract(material);
      if (cleared.isEmpty() || cleared.area() < SEED_MIN_AREA) {
        cleared.delete();
        continue;
      }
      ipw.addCleared(za + SEED_Z_MARGIN, zb - SEED_Z_MARGIN, cleared);  // the IPW owns it now
      added++;
    }
    return added;
  } finally {
    for (const g of garbage.reverse()) {
      try {
        g.delete();
      } catch {
        // already deleted
      }
    }
  }
}

/**
 * Ray casting against a closed start-solid mesh (bounding-volume hierarchy over its triangles):
 * {@link exit} gives how far a ray runs inside the solid from its origin.
 */
export class SolidRayCaster {
  private readonly V: Float64Array;
  private readonly nTri: number;
  private bmin = new Float64Array(0);
  private bmax = new Float64Array(0);
  private left = new Int32Array(0);
  private right = new Int32Array(0);
  private start = new Int32Array(0);
  private count = new Int32Array(0);
  private order = new Int32Array(0);
  private nNodes = 0;

  constructor(mesh: StartSolidMesh) {
    const nt = Math.floor(mesh.tri.length / 3);
    this.nTri = nt;
    this.V = new Float64Array(9 * nt);
    for (let t = 0; t < nt; t++) {
      for (let k = 0; k < 3; k++) {
        const v = mesh.tri[3 * t + k] * 3;
        this.V[9 * t + 3 * k] = mesh.vert[v];
        this.V[9 * t + 3 * k + 1] = mesh.vert[v + 1];
        this.V[9 * t + 3 * k + 2] = mesh.vert[v + 2];
      }
    }
    this.build();
  }

  private build() {
    const n = this.nTri;
    const maxNodes = Math.max(1, 2 * n);
    this.bmin = new Float64Array(3 * maxNodes);
    this.bmax = new Float64Array(3 * maxNodes);
    this.left = new Int32Array(maxNodes).fill(-1);
    this.right = new Int32Array(maxNodes).fill(-1);
    this.start = new Int32Array(maxNodes);
    this.count = new Int32Array(maxNodes);
    this.order = Int32Array.from({length: n}, (_, i) => i);
    const cen = new Float64Array(3 * n);
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 3; k++) cen[3 * t + k] = (this.V[9 * t + k] + this.V[9 * t + 3 + k] + this.V[9 * t + 6 + k]) / 3;
    }
    const stack: Array<[number, number, number]> = [];
    this.nNodes = 1;
    stack.push([0, 0, n]);
    while (stack.length) {
      const [node, s, c] = stack.pop()!;
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = s; i < s + c; i++) {
        const t = this.order[i];
        for (let v = 0; v < 3; v++) {
          for (let k = 0; k < 3; k++) {
            const x = this.V[9 * t + 3 * v + k];
            if (x < mn[k]) mn[k] = x;
            if (x > mx[k]) mx[k] = x;
          }
        }
      }
      for (let k = 0; k < 3; k++) {
        this.bmin[3 * node + k] = mn[k];
        this.bmax[3 * node + k] = mx[k];
      }
      this.start[node] = s;
      this.count[node] = c;
      if (c <= 8) continue;
      const ext = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
      const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
      const slice = Array.from(this.order.subarray(s, s + c)).sort((a, b) => cen[3 * a + axis] - cen[3 * b + axis]);
      this.order.set(slice, s);
      const half = c >> 1;
      const l = this.nNodes++, r = this.nNodes++;
      this.left[node] = l;
      this.right[node] = r;
      stack.push([l, s, half], [r, s + half, c - half]);
    }
  }

  /**
   * Distance along the unit direction `d` from `p` to where the ray leaves the solid (`0` when `p`
   * is outside it or on its boundary facing out), at most `tMax`.
   */
  exit(px: number, py: number, pz: number, dx: number, dy: number, dz: number, tMax = Infinity): number {
    if (this.nTri == 0) return 0;
    const tMin = -1e-6;
    let best = Infinity, bestOut = false;
    const inv = [1 / dx, 1 / dy, 1 / dz], o = [px, py, pz];
    const stack = [0];
    const V = this.V;
    while (stack.length) {
      const node = stack.pop()!;
      let t0 = tMin, t1 = best;
      let miss = false;
      for (let k = 0; k < 3; k++) {
        let a = (this.bmin[3 * node + k] - o[k]) * inv[k], b = (this.bmax[3 * node + k] - o[k]) * inv[k];
        if (Number.isNaN(a) || Number.isNaN(b)) {  // ray in the slab's plane
          if (o[k] < this.bmin[3 * node + k] - 1e-9 || o[k] > this.bmax[3 * node + k] + 1e-9) {
            miss = true;
            break;
          }
          continue;
        }
        if (a > b) [a, b] = [b, a];
        if (a > t0) t0 = a;
        if (b < t1) t1 = b;
        if (t0 > t1 + 1e-9) {
          miss = true;
          break;
        }
      }
      if (miss) continue;
      if (this.left[node] >= 0) {
        stack.push(this.left[node], this.right[node]);
        continue;
      }
      for (let i = this.start[node]; i < this.start[node] + this.count[node]; i++) {
        const t = this.order[i], q = 9 * t;
        const e1x = V[q + 3] - V[q], e1y = V[q + 4] - V[q + 1], e1z = V[q + 5] - V[q + 2];
        const e2x = V[q + 6] - V[q], e2y = V[q + 7] - V[q + 1], e2z = V[q + 8] - V[q + 2];
        const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
        const det = e1x * hx + e1y * hy + e1z * hz;
        if (Math.abs(det) < 1e-14) continue;
        const f = 1 / det;
        const sx = px - V[q], sy = py - V[q + 1], sz = pz - V[q + 2];
        const u = f * (sx * hx + sy * hy + sz * hz);
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = f * (dx * qx + dy * qy + dz * qz);
        if (v < -1e-9 || u + v > 1 + 1e-9) continue;
        const tt = f * (e2x * qx + e2y * qy + e2z * qz);
        if (tt < tMin || tt >= best) continue;
        // the triangle's outward normal (e1 × e2) points along the ray: the ray leaves the solid
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        best = tt;
        bestOut = nx * dx + ny * dy + nz * dz > 0;
      }
    }
    if (!Number.isFinite(best) || !bestOut) return 0;
    return Math.min(Math.max(0, best), tMax);
  }
}

/**
 * The highest point of a start solid within `radius` (XY) of any of the polylines (`closed`: rings),
 * sampled on a `step` mm grid and at the solid's vertices ([R210]); -Infinity where it has none.
 */
export function solidTopNear(mesh: StartSolidMesh, paths: Array<{ pts: Array<[number, number]>, closed: boolean }>,
                             radius: number, step = 0.25): number {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of paths) {
    for (const [x, y] of p.pts) {
      x0 = Math.min(x0, x - radius);
      y0 = Math.min(y0, y - radius);
      x1 = Math.max(x1, x + radius);
      y1 = Math.max(y1, y + radius);
    }
  }
  if (!(x1 >= x0 && y1 >= y0)) return -Infinity;
  const nx = Math.ceil((x1 - x0) / step) + 1, ny = Math.ceil((y1 - y0) / step) + 1;
  if (nx * ny > 4e6) return Infinity;  // too large to sample: assume material up to the top
  // the band: grid points within `radius` of a segment
  const band = new Uint8Array(nx * ny);
  const r2 = radius * radius;
  for (const p of paths) {
    const n = p.pts.length, segs = p.closed || n == 1 ? n : n - 1;  // a single point: a disc
    for (let s = 0; s < segs; s++) {
      const [ax, ay] = p.pts[s], [bx, by] = p.pts[(s + 1) % n];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - radius - x0) / step));
      const i1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx) + radius - x0) / step));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by) - radius - y0) / step));
      const j1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by) + radius - y0) / step));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const ex = x0 + i * step - ax, ey = y0 + j * step - ay;
          const t = L2 < 1e-12 ? 0 : Math.max(0, Math.min(1, (ex * dx + ey * dy) / L2));
          const qx = ex - t * dx, qy = ey - t * dy;
          if (qx * qx + qy * qy <= r2) band[j * nx + i] = 1;
        }
      }
    }
  }
  const inBand = (x: number, y: number) => {
    const i = Math.round((x - x0) / step), j = Math.round((y - y0) / step);
    return i >= 0 && j >= 0 && i < nx && j < ny && band[j * nx + i] == 1;
  };
  let top = -Infinity;
  const V = mesh.vert, T = mesh.tri;
  for (let v = 0; v < V.length; v += 3) {
    if (V[v + 2] > top && inBand(V[v], V[v + 1])) top = V[v + 2];
  }
  for (let t = 0; t < T.length; t += 3) {
    const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
    const ax = V[a], ay = V[a + 1], az = V[a + 2], bx = V[b], by = V[b + 1], bz = V[b + 2];
    const cx = V[c], cy = V[c + 1], cz = V[c + 2];
    if (Math.max(az, bz, cz) <= top) continue;
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(det) < 1e-12) continue;  // vertical: its vertices count
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) / step));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / step));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - y0) / step));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - y0) / step));
    for (let j = j0; j <= j1; j++) {
      const py = y0 + j * step;
      for (let i = i0; i <= i1; i++) {
        if (!band[j * nx + i]) continue;
        const px = x0 + i * step;
        const u = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / det;
        const w = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / det;
        if (u < -1e-7 || w < -1e-7 || u + w > 1 + 1e-7) continue;
        const h = u * az + w * bz + (1 - u - w) * cz;
        if (h > top) top = h;
      }
    }
  }
  return top;
}
