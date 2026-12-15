/**
 * Native TypeScript + manifold-3d WASM 3D surface finishing operation (`surface_3d`).
 *
 * Features:
 * - Exact 3D analytic drop-cutter engine over the entire part solid (typed-array 2D uniform
 *   spatial grid + exact triangle interior, edge, and vertex contact with 3D normal `stockToLeaveMm`),
 *   supporting `BALL` / `TAPER_BALL`, `BULL` / `TAPER_BULL` (exact toroidal), and `FLAT` / untyped tools.
 * - 2D machining boundary via `manifold-3d` `CrossSection` union of selected faces (or full model
 *   silhouette when `faceIds` is empty), clipped to the stock XY outline.
 * - Parallel raster scan lines at `surfaceAngleDeg` (or auto-aligned to longest region axis),
 *   exact line-polygon clipping, adaptive midpoint subdivision at steep slopes/corners, 3D
 *   Ramer-Douglas-Peucker chord-error decimation (`0.005 mm`), optional multi-Z roughing via
 *   `stepdownMm`, and smooth drop-cutter-verified surface-following links when `keepToolDown !== false`.
 */
import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload} from '../camGenerator';
import {
  countMotionMoves, crossSectionToPolys, estimateLinesCycleTime, fmt, getWorkFaces, loadManifold,
  NativeOpInput, NativeOpResult, Poly2, Pt2, Pt3, stockOutlinePoly, toWorkPoint,
  unionCrossSections, WorkFaceInfo,
} from './nativeCamCommon';

/** Tool types accepted by `surface_3d` ('' = untyped, treated as FLAT). */
export const SURFACE_3D_TOOL_TYPES = new Set(['', 'BALL', 'BULL', 'FLAT', 'TAPER_BALL', 'TAPER_BULL']);

/** Default stepover in percent of tool diameter for 3D surface finishing. */
export const SURFACE_3D_DEFAULT_STEPOVER = 15;

/** 3D Ramer-Douglas-Peucker simplification tolerance (mm). */
const RDP_TOL_MM = 0.005;
/** Maximum number of parallel scan lines (safety guard). */
const MAX_SCAN_LINES = 5000;
/** Maximum number of Z levels when `stepdownMm` is set. */
const MAX_Z_LEVELS = 500;
/** Keep-tool-down link distance threshold as a multiple of stepover. */
const KEEP_DOWN_STEPOVER_MULT = 2.5;
/** Air-cut skip margin above stock top (mm). */
const AIR_SKIP_TOL = 0.05;
/** Adaptive midpoint subdivision triggers when adjacent Z differs by more than this (mm). */
const ADAPTIVE_DZ_TRIG = 0.01;
/** Adaptive midpoint subdivision stops when chord error is within this (mm). */
const ADAPTIVE_ERR_TOL = 0.002;
/** Minimum XY step for adaptive midpoint subdivision (mm) — tight enough for vertical wall transitions. */
const ADAPTIVE_MIN_STEP = 0.005;
/** Maximum recursion depth for adaptive midpoint subdivision. */
const ADAPTIVE_MAX_DEPTH = 7;

type CutterKind = 'BALL' | 'BULL' | 'FLAT';

interface CutterSpec {
  kind: CutterKind
  /** Nominal tool radius (D / 2). */
  R: number
  /** Corner radius for BULL (0 for FLAT, R for BALL). */
  cr: number
  /** Flat inner disk radius for BULL (`R - cr`). */
  rFlat: number
  /** Inflated minor radius for BULL (`cr + leave`). */
  rMinor: number
  /** Effective outer horizontal radius (`R + leave`). */
  rEff: number
  /** 3D stock-to-leave (mm). */
  leave: number
}

// ------------------------------------------------------------------ Typed-array 3D triangle mesh & grid

/**
 * Flat typed-array representation of all work-space part triangles plus a 2D uniform spatial grid
 * indexing every triangle into the cells overlapping its XY bounding box expanded by `rEff`.
 */
class DropCutterIndex {
  readonly triCount: number;
  /** 9 doubles per triangle: ax, ay, az, bx, by, bz, cx, cy, cz. */
  private readonly V: Float64Array;
  /** 5 doubles per triangle: minX, maxX, minY, maxY, maxZ. */
  private readonly B: Float64Array;
  /** 6 doubles per triangle: nx, ny, nz (nz >= 0), nDotA, invDetXY, hLen. */
  private readonly P: Float64Array;
  private readonly minX: number;
  private readonly minY: number;
  private readonly invCell: number;
  private readonly nx: number;
  private readonly ny: number;
  private readonly cellStart: Int32Array;
  private readonly cellTris: Int32Array;

  constructor(model: StepModel, setup: CamGenerateSetupPayload, readonly cutter: CutterSpec) {
    const [uX, uY, uZ] = setup.basis;
    const [ox, oy, oz] = setup.originOriented;

    let totalTris = 0;
    for (const part of model.parts) {
      totalTris += Math.floor(part.indexBuffer.length / 3);
    }

    const V = new Float64Array(totalTris * 9);
    const B = new Float64Array(totalTris * 5);
    const P = new Float64Array(totalTris * 6);

    let gMinX = Infinity, gMinY = Infinity, gMaxX = -Infinity, gMaxY = -Infinity;
    let count = 0;

    for (const part of model.parts) {
      const pos = part.positions;
      const idx = part.indexBuffer;
      const nv = Math.floor(pos.length / 3);
      const W = new Float64Array(nv * 3);
      for (let v = 0; v < nv; v++) {
        const px = pos[3 * v], py = pos[3 * v + 1], pz = pos[3 * v + 2];
        W[3 * v] = uX[0] * px + uX[1] * py + uX[2] * pz - ox;
        W[3 * v + 1] = uY[0] * px + uY[1] * py + uY[2] * pz - oy;
        W[3 * v + 2] = uZ[0] * px + uZ[1] * py + uZ[2] * pz - oz;
      }

      const nTri = Math.floor(idx.length / 3);
      for (let t = 0; t < nTri; t++) {
        const i0 = idx[3 * t] * 3;
        const i1 = idx[3 * t + 1] * 3;
        const i2 = idx[3 * t + 2] * 3;
        const ax = W[i0], ay = W[i0 + 1], az = W[i0 + 2];
        const bx = W[i1], by = W[i1 + 1], bz = W[i1 + 2];
        const cx = W[i2], cy = W[i2 + 1], cz = W[i2 + 2];

        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        let nnx = e1y * e2z - e1z * e2y;
        let nny = e1z * e2x - e1x * e2z;
        let nnz = e1x * e2y - e1y * e2x;
        const nLen = Math.hypot(nnx, nny, nnz);
        if (nLen <= 1e-12) continue; // degenerate zero-area triangle

        const invLen = nnz < 0 ? -1 / nLen : 1 / nLen;
        nnx *= invLen;
        nny *= invLen;
        nnz *= invLen;

        const detXY = e1x * e2y - e1y * e2x;
        const invDetXY = Math.abs(detXY) > 1e-12 ? 1 / detXY : 0;
        const hLen = Math.hypot(nnx, nny);
        const nDotA = nnx * ax + nny * ay + nnz * az;

        const tMinX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
        const tMaxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
        const tMinY = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
        const tMaxY = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
        const tMaxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);

        const vo = count * 9;
        V[vo] = ax; V[vo + 1] = ay; V[vo + 2] = az;
        V[vo + 3] = bx; V[vo + 4] = by; V[vo + 5] = bz;
        V[vo + 6] = cx; V[vo + 7] = cy; V[vo + 8] = cz;

        const bo = count * 5;
        B[bo] = tMinX; B[bo + 1] = tMaxX; B[bo + 2] = tMinY; B[bo + 3] = tMaxY; B[bo + 4] = tMaxZ;

        const po = count * 6;
        P[po] = nnx; P[po + 1] = nny; P[po + 2] = nnz; P[po + 3] = nDotA; P[po + 4] = invDetXY; P[po + 5] = hLen;

        if (tMinX < gMinX) gMinX = tMinX;
        if (tMaxX > gMaxX) gMaxX = tMaxX;
        if (tMinY < gMinY) gMinY = tMinY;
        if (tMaxY > gMaxY) gMaxY = tMaxY;
        count++;
      }
    }

    this.triCount = count;
    this.V = V;
    this.B = B;
    this.P = P;

    const rEff = cutter.rEff;
    if (count == 0) {
      this.minX = 0; this.minY = 0; this.invCell = 1;
      this.nx = 1; this.ny = 1;
      this.cellStart = new Int32Array(2);
      this.cellTris = new Int32Array(0);
      return;
    }

    const pad = rEff + 0.1;
    const x0 = gMinX - pad, x1 = gMaxX + pad;
    const y0 = gMinY - pad, y1 = gMaxY + pad;
    const spanX = Math.max(x1 - x0, 1e-3);
    const spanY = Math.max(y1 - y0, 1e-3);
    const cellSize = Math.max(cutter.R, 2.0, spanX / 256, spanY / 256);

    this.minX = x0;
    this.minY = y0;
    this.invCell = 1 / cellSize;
    this.nx = Math.max(1, Math.min(256, Math.ceil(spanX * this.invCell)));
    this.ny = Math.max(1, Math.min(256, Math.ceil(spanY * this.invCell)));

    const totalCells = this.nx * this.ny;
    const counts = new Int32Array(totalCells + 1);

    for (let t = 0; t < count; t++) {
      const bo = t * 5;
      const ix0 = this.clampX(Math.floor((B[bo] - rEff - x0) * this.invCell));
      const ix1 = this.clampX(Math.floor((B[bo + 1] + rEff - x0) * this.invCell));
      const iy0 = this.clampY(Math.floor((B[bo + 2] - rEff - y0) * this.invCell));
      const iy1 = this.clampY(Math.floor((B[bo + 3] + rEff - y0) * this.invCell));
      for (let iy = iy0; iy <= iy1; iy++) {
        const row = iy * this.nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          counts[row + ix + 1]++;
        }
      }
    }

    for (let c = 0; c < totalCells; c++) counts[c + 1] += counts[c];
    this.cellStart = counts.slice();
    this.cellTris = new Int32Array(counts[totalCells]);
    const fill = counts.slice();

    for (let t = 0; t < count; t++) {
      const bo = t * 5;
      const ix0 = this.clampX(Math.floor((B[bo] - rEff - x0) * this.invCell));
      const ix1 = this.clampX(Math.floor((B[bo + 1] + rEff - x0) * this.invCell));
      const iy0 = this.clampY(Math.floor((B[bo + 2] - rEff - y0) * this.invCell));
      const iy1 = this.clampY(Math.floor((B[bo + 3] + rEff - y0) * this.invCell));
      for (let iy = iy0; iy <= iy1; iy++) {
        const row = iy * this.nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          this.cellTris[fill[row + ix]++] = t;
        }
      }
    }
  }

  private clampX(i: number): number {
    return i < 0 ? 0 : i >= this.nx ? this.nx - 1 : i;
  }

  private clampY(i: number): number {
    return i < 0 ? 0 : i >= this.ny ? this.ny - 1 : i;
  }

  /**
   * Exact analytic drop-cutter height: returns the highest valid tool tip Z (`zTip`) touching
   * the part mesh (expanded by 3D `stockToLeaveMm`) at XY position `(x, y)`, or `-Infinity` if
   * the cutter misses the entire part solid.
   */
  dropZ(x: number, y: number): number {
    if (this.triCount == 0) return -Infinity;
    const ix = Math.floor((x - this.minX) * this.invCell);
    const iy = Math.floor((y - this.minY) * this.invCell);
    if (ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny) return -Infinity;
    const cell = iy * this.nx + ix;
    const start = this.cellStart[cell];
    const end = this.cellStart[cell + 1];
    if (start == end) return -Infinity;

    switch (this.cutter.kind) {
      case 'BALL':
        return this.dropBall(x, y, start, end);
      case 'FLAT':
        return this.dropFlat(x, y, start, end);
      case 'BULL':
        return this.dropBull(x, y, start, end);
    }
  }

  /** Exact analytic drop-cutter for a ball-nose cutter (`r = R + leave`, `zTip = zc - R`). */
  private dropBall(x: number, y: number, start: number, end: number): number {
    const V = this.V, B = this.B, P = this.P, cellTris = this.cellTris;
    const r = this.cutter.rEff;
    const r2 = r * r;
    const R = this.cutter.R;
    let bestZc = -Infinity;

    for (let k = start; k < end; k++) {
      const t = cellTris[k];
      const bo = t * 5;
      if (B[bo + 4] + r <= bestZc) continue; // exact Z-rejection
      if (x + r < B[bo] || x - r > B[bo + 1] || y + r < B[bo + 2] || y - r > B[bo + 3]) continue;

      const vo = t * 9;
      const ax = V[vo], ay = V[vo + 1], az = V[vo + 2];
      const bx = V[vo + 3], by = V[vo + 4], bz = V[vo + 5];
      const cx = V[vo + 6], cy = V[vo + 7], cz = V[vo + 8];

      // 1. Triangle interior contact: sphere center (x, y, zc) tangent to plane n · (P - A) = 0
      const po = t * 6;
      const nz = P[po + 2];
      const invDetXY = P[po + 4];
      if (nz > 1e-6 && invDetXY != 0) {
        const nnx = P[po], nny = P[po + 1], nDotA = P[po + 3];
        const zc = (nDotA - nnx * x - nny * y + r) / nz;
        if (zc > bestZc) {
          const px = x - r * nnx - ax;
          const py = y - r * nny - ay;
          const e1x = bx - ax, e1y = by - ay;
          const e2x = cx - ax, e2y = cy - ay;
          const u = (px * e2y - py * e2x) * invDetXY;
          if (u >= -1e-9) {
            const v = (e1x * py - e1y * px) * invDetXY;
            if (v >= -1e-9 && u + v <= 1 + 1e-9) {
              bestZc = zc;
            }
          }
        }
      }

      // 2. Triangle vertex contacts (3 vertices)
      let dx = ax - x, dy = ay - y, d2 = dx * dx + dy * dy;
      if (d2 <= r2) {
        const zc = az + Math.sqrt(r2 - d2);
        if (zc > bestZc) bestZc = zc;
      }
      dx = bx - x; dy = by - y; d2 = dx * dx + dy * dy;
      if (d2 <= r2) {
        const zc = bz + Math.sqrt(r2 - d2);
        if (zc > bestZc) bestZc = zc;
      }
      dx = cx - x; dy = cy - y; d2 = dx * dx + dy * dy;
      if (d2 <= r2) {
        const zc = cz + Math.sqrt(r2 - d2);
        if (zc > bestZc) bestZc = zc;
      }

      // 3. Triangle edge contacts (3 edges, exact closed-form analytic solution)
      bestZc = ballEdgeContact(x, y, r2, ax, ay, az, bx, by, bz, bestZc);
      bestZc = ballEdgeContact(x, y, r2, bx, by, bz, cx, cy, cz, bestZc);
      bestZc = ballEdgeContact(x, y, r2, cx, cy, cz, ax, ay, az, bestZc);
    }

    return isFinite(bestZc) ? bestZc - R : -Infinity;
  }

  /** Exact analytic drop-cutter for a flat-bottom endmill (`r = R + leave`, `zTip = bestZ + leave`). */
  private dropFlat(x: number, y: number, start: number, end: number): number {
    const V = this.V, B = this.B, P = this.P, cellTris = this.cellTris;
    const r = this.cutter.rEff;
    const r2 = r * r;
    let bestZ = -Infinity;

    for (let k = start; k < end; k++) {
      const t = cellTris[k];
      const bo = t * 5;
      if (B[bo + 4] <= bestZ) continue; // exact Z-rejection
      if (x + r < B[bo] || x - r > B[bo + 1] || y + r < B[bo + 2] || y - r > B[bo + 3]) continue;

      const vo = t * 9;
      const ax = V[vo], ay = V[vo + 1], az = V[vo + 2];
      const bx = V[vo + 3], by = V[vo + 4], bz = V[vo + 5];
      const cx = V[vo + 6], cy = V[vo + 7], cz = V[vo + 8];

      // 1. Triangle interior contact: steepest uphill point on disk boundary (or center if horizontal)
      const po = t * 6;
      const nz = P[po + 2];
      const invDetXY = P[po + 4];
      if (nz > 1e-6 && invDetXY != 0) {
        const nnx = P[po], nny = P[po + 1], nDotA = P[po + 3], hLen = P[po + 5];
        let qx = x, qy = y;
        if (hLen > 1e-12) {
          const s = r / hLen;
          qx = x - s * nnx;
          qy = y - s * nny;
        }
        const zCand = (nDotA - nnx * qx - nny * qy) / nz;
        if (zCand > bestZ) {
          const px = qx - ax, py = qy - ay;
          const e1x = bx - ax, e1y = by - ay;
          const e2x = cx - ax, e2y = cy - ay;
          const u = (px * e2y - py * e2x) * invDetXY;
          if (u >= -1e-9) {
            const v = (e1x * py - e1y * px) * invDetXY;
            if (v >= -1e-9 && u + v <= 1 + 1e-9) {
              bestZ = zCand;
            }
          }
        }
      }

      // 2. Vertices inside disk
      if ((ax - x) * (ax - x) + (ay - y) * (ay - y) <= r2 && az > bestZ) bestZ = az;
      if ((bx - x) * (bx - x) + (by - y) * (by - y) <= r2 && bz > bestZ) bestZ = bz;
      if ((cx - x) * (cx - x) + (cy - y) * (cy - y) <= r2 && cz > bestZ) bestZ = cz;

      // 3. Edge-circle intersections
      bestZ = flatEdgeContact(x, y, r2, ax, ay, az, bx, by, bz, bestZ);
      bestZ = flatEdgeContact(x, y, r2, bx, by, bz, cx, cy, cz, bestZ);
      bestZ = flatEdgeContact(x, y, r2, cx, cy, cz, ax, ay, az, bestZ);
    }

    return isFinite(bestZ) ? bestZ + this.cutter.leave : -Infinity;
  }

  /** Exact analytic drop-cutter for a toroidal bull-nose cutter (`rFlat = R - cr`, `rMinor = cr + leave`). */
  private dropBull(x: number, y: number, start: number, end: number): number {
    const V = this.V, B = this.B, P = this.P, cellTris = this.cellTris;
    const {rFlat, rMinor, rEff, cr} = this.cutter;
    const rEff2 = rEff * rEff;
    const rFlat2 = rFlat * rFlat;
    const rMinor2 = rMinor * rMinor;
    let bestZc = -Infinity;

    for (let k = start; k < end; k++) {
      const t = cellTris[k];
      const bo = t * 5;
      if (B[bo + 4] + rMinor <= bestZc) continue; // exact Z-rejection
      if (x + rEff < B[bo] || x - rEff > B[bo + 1] || y + rEff < B[bo + 2] || y - rEff > B[bo + 3]) continue;

      const vo = t * 9;
      const ax = V[vo], ay = V[vo + 1], az = V[vo + 2];
      const bx = V[vo + 3], by = V[vo + 4], bz = V[vo + 5];
      const cx = V[vo + 6], cy = V[vo + 7], cz = V[vo + 8];

      // 1. Triangle interior contact: torus tangent to plane
      const po = t * 6;
      const nz = P[po + 2];
      const invDetXY = P[po + 4];
      if (nz > 1e-6 && invDetXY != 0) {
        const nnx = P[po], nny = P[po + 1], nDotA = P[po + 3], hLen = P[po + 5];
        const zc = (nDotA - nnx * x - nny * y + rFlat * hLen + rMinor) / nz;
        if (zc > bestZc) {
          const scale = hLen > 1e-12 ? rFlat / hLen + rMinor : 0;
          const px = x - scale * nnx - ax;
          const py = y - scale * nny - ay;
          const e1x = bx - ax, e1y = by - ay;
          const e2x = cx - ax, e2y = cy - ay;
          const u = (px * e2y - py * e2x) * invDetXY;
          if (u >= -1e-9) {
            const v = (e1x * py - e1y * px) * invDetXY;
            if (v >= -1e-9 && u + v <= 1 + 1e-9) {
              bestZc = zc;
            }
          }
        }
      }

      // 2. Vertex contacts
      bestZc = bullVertexContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, ax, ay, az, bestZc);
      bestZc = bullVertexContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, bx, by, bz, bestZc);
      bestZc = bullVertexContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, cx, cy, cz, bestZc);

      // 3. Edge contacts (exact flat-disk clip + strictly-concave toroidal annulus solver)
      bestZc = bullEdgeContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, ax, ay, az, bx, by, bz, bestZc);
      bestZc = bullEdgeContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, bx, by, bz, cx, cy, cz, bestZc);
      bestZc = bullEdgeContact(x, y, rFlat, rFlat2, rMinor, rMinor2, rEff2, cx, cy, cz, ax, ay, az, bestZc);
    }

    return isFinite(bestZc) ? bestZc - cr : -Infinity;
  }
}

/** Closed-form ball-cutter interior edge contact (endpoints already checked by vertex tests). */
function ballEdgeContact(
  x: number, y: number, r2: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  bestZc: number,
): number {
  const dx = bx - ax, dy = by - ay;
  const a2 = dx * dx + dy * dy;
  if (a2 <= 1e-18) return bestZc;
  const px = ax - x, py = ay - y;
  const b2 = px * dx + py * dy;
  const c2 = px * px + py * py;
  const tMin = -b2 / a2;
  const rhoMin2 = c2 - (b2 * b2) / a2;
  const rem = r2 - rhoMin2;
  if (rem <= 0) return bestZc;

  const dz = bz - az;
  const len3Sq = a2 + dz * dz;
  const uStar = (dz * Math.sqrt(rem)) / Math.sqrt(a2 * len3Sq);
  const tStar = tMin + uStar;
  if (tStar <= 0 || tStar >= 1) return bestZc;

  const zc = az + tMin * dz + Math.sqrt((rem * len3Sq) / a2);
  return zc > bestZc ? zc : bestZc;
}

/** Exact flat-cutter edge-circle intersection contact. */
function flatEdgeContact(
  x: number, y: number, r2: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  bestZ: number,
): number {
  if (az <= bestZ && bz <= bestZ) return bestZ;
  const dx = bx - ax, dy = by - ay;
  const a2 = dx * dx + dy * dy;
  if (a2 <= 1e-18) return bestZ;
  const px = ax - x, py = ay - y;
  const b2 = px * dx + py * dy;
  const c2 = px * px + py * py;
  const disc = b2 * b2 - a2 * (c2 - r2);
  if (disc < 0) return bestZ;
  const root = Math.sqrt(disc);
  const t0 = Math.max(0, (-b2 - root) / a2);
  const t1 = Math.min(1, (-b2 + root) / a2);
  if (t0 > t1) return bestZ;
  const dz = bz - az;
  const zCand = dz >= 0 ? az + t1 * dz : az + t0 * dz;
  return zCand > bestZ ? zCand : bestZ;
}

/** Exact bull-nose vertex contact. */
function bullVertexContact(
  x: number, y: number,
  rFlat: number, rFlat2: number, rMinor: number, rMinor2: number, rEff2: number,
  vx: number, vy: number, vz: number,
  bestZc: number,
): number {
  if (vz + rMinor <= bestZc) return bestZc;
  const dx = vx - x, dy = vy - y;
  const d2 = dx * dx + dy * dy;
  if (d2 > rEff2) return bestZc;
  if (d2 <= rFlat2) {
    const zc = vz + rMinor;
    return zc > bestZc ? zc : bestZc;
  }
  const u = Math.sqrt(d2) - rFlat;
  const rad2 = rMinor2 - u * u;
  const zc = vz + (rad2 > 0 ? Math.sqrt(rad2) : 0);
  return zc > bestZc ? zc : bestZc;
}

/** Exact bull-nose edge contact: flat disk clip + strictly-concave annulus bisection on f'(t)=0. */
function bullEdgeContact(
  x: number, y: number,
  rFlat: number, rFlat2: number, rMinor: number, rMinor2: number, rEff2: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  bestZc: number,
): number {
  if (az + rMinor <= bestZc && bz + rMinor <= bestZc) return bestZc;
  const dx = bx - ax, dy = by - ay;
  const a2 = dx * dx + dy * dy;
  if (a2 <= 1e-18) return bestZc;
  const px = ax - x, py = ay - y;
  const b2 = px * dx + py * dy;
  const c2 = px * px + py * py;
  const discOut = b2 * b2 - a2 * (c2 - rEff2);
  if (discOut < 0) return bestZc;
  const rootOut = Math.sqrt(discOut);
  const t0 = Math.max(0, (-b2 - rootOut) / a2);
  const t1 = Math.min(1, (-b2 + rootOut) / a2);
  if (t0 > t1) return bestZc;

  const dz = bz - az;

  const evalAnnulus = (t: number): number => {
    const rx = px + t * dx, ry = py + t * dy;
    const rho = Math.hypot(rx, ry);
    const u = Math.max(0, rho - rFlat);
    const rad2 = rMinor2 - u * u;
    return az + t * dz + (rad2 > 0 ? Math.sqrt(rad2) : 0);
  };

  // Sign of f'(t) on the toroidal annulus (monotonically decreasing since f''(t) < 0)
  const derivSign = (t: number): number => {
    const rx = px + t * dx, ry = py + t * dy;
    const rho = Math.hypot(rx, ry);
    const u = Math.max(0, rho - rFlat);
    const rad2 = rMinor2 - u * u;
    const rad = rad2 > 0 ? Math.sqrt(rad2) : 0;
    return dz * rad * rho - u * (b2 + a2 * t);
  };

  const solveAnnulus = (ta: number, tb: number, curBest: number): number => {
    if (tb <= ta + 1e-12) return curBest;
    let best = curBest;
    const za = evalAnnulus(ta);
    if (za > best) best = za;
    const zb = evalAnnulus(tb);
    if (zb > best) best = zb;
    if (derivSign(ta) > 0 && derivSign(tb) < 0) {
      let lo = ta, hi = tb;
      for (let iter = 0; iter < 22; iter++) {
        const mid = 0.5 * (lo + hi);
        if (derivSign(mid) > 0) lo = mid;
        else hi = mid;
      }
      const zm = evalAnnulus(0.5 * (lo + hi));
      if (zm > best) best = zm;
    }
    return best;
  };

  // Clip against inner flat disk rho <= rFlat
  const discIn = b2 * b2 - a2 * (c2 - rFlat2);
  if (discIn >= 0) {
    const rootIn = Math.sqrt(discIn);
    const s0 = Math.max(t0, (-b2 - rootIn) / a2);
    const s1 = Math.min(t1, (-b2 + rootIn) / a2);
    if (s0 <= s1) {
      const zFlat = (dz >= 0 ? az + s1 * dz : az + s0 * dz) + rMinor;
      if (zFlat > bestZc) bestZc = zFlat;
      bestZc = solveAnnulus(t0, s0, bestZc);
      bestZc = solveAnnulus(s1, t1, bestZc);
      return bestZc;
    }
  }

  return solveAnnulus(t0, t1, bestZc);
}

// ------------------------------------------------------------------ 2D machining boundary via manifold-3d

/** Projects triangles into a unioned 2D CrossSection (safe on empty lists: uses compose([])). */
function trianglesToCrossSection(wasm: ManifoldToplevel, tris: SimplePolygon[]): CrossSection {
  if (tris.length == 0) return wasm.CrossSection.compose([]);
  const chunks: CrossSection[] = [];
  try {
    for (let i = 0; i < tris.length; i += 128) {
      const cs = new wasm.CrossSection(tris.slice(i, i + 128), 'Positive');
      if (!cs.isEmpty()) chunks.push(cs);
      else cs.delete();
    }
    if (chunks.length == 0) return wasm.CrossSection.compose([]);
    const merged = unionCrossSections(wasm, chunks);
    for (const c of chunks) {
      if (c !== merged) c.delete();
    }
    return merged;
  } catch (e) {
    for (const c of chunks) c.delete();
    throw e;
  }
}

/** Builds the 2D XY machining region clipped to the stock outline (always deletes intermediate WASM objects). */
function buildMachiningRegionPolys(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  workFaces: WorkFaceInfo[],
  faceIds: number[],
  R: number,
  stepover: number,
): Poly2[] {
  const tris: SimplePolygon[] = [];
  const pushTri = (a: Pt3, b: Pt3, c: Pt3) => {
    const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area2) > 1e-6) {
      tris.push(area2 > 0 ? [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]] : [[a[0], a[1]], [c[0], c[1]], [b[0], b[1]]]);
    }
  };

  if (faceIds.length > 0) {
    for (const fid of faceIds) {
      const f = workFaces[fid - 1];
      const pos = f.part.positions;
      const idx = f.part.indexBuffer;
      for (let t = f.raw.firstTriangle; t <= f.raw.lastTriangle; t++) {
        const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
        pushTri(
          toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup),
          toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup),
          toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup),
        );
      }
    }
  } else {
    for (const part of model.parts) {
      const pos = part.positions;
      const idx = part.indexBuffer;
      const nTri = Math.floor(idx.length / 3);
      for (let t = 0; t < nTri; t++) {
        const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
        pushTri(
          toWorkPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], setup),
          toWorkPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], setup),
          toWorkPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], setup),
        );
      }
    }
  }

  let rawCS: CrossSection | null = null;
  let expandedCS: CrossSection | null = null;
  let stockCS: CrossSection | null = null;
  let clippedCS: CrossSection | null = null;
  try {
    rawCS = trianglesToCrossSection(wasm, tris);
    if (rawCS.isEmpty()) return [];

    let targetCS = rawCS;
    // For very narrow selected curved fillets whose XY span is thinner than half a stepover,
    // expand slightly so scan lines still cover the fillet cleanly (drop-cutter protects neighbors).
    if (faceIds.length > 0) {
      const bb = rawCS.bounds();
      const spanX = bb.max[0] - bb.min[0];
      const spanY = bb.max[1] - bb.min[1];
      if (Math.min(spanX, spanY) < Math.max(0.2, 0.5 * stepover)) {
        const grow = Math.min(0.5 * R, 1.0);
        if (grow > 1e-4) {
          expandedCS = rawCS.offset(grow, 'Round', 2, 16);
          if (!expandedCS.isEmpty()) targetCS = expandedCS;
        }
      }
    }

    const stockPoly = stockOutlinePoly(setup, 0.02);
    stockCS = new wasm.CrossSection([stockPoly as SimplePolygon], 'Positive');
    clippedCS = targetCS.intersect(stockCS);
    if (clippedCS.isEmpty()) return [];
    return crossSectionToPolys(clippedCS);
  } finally {
    clippedCS?.delete();
    stockCS?.delete();
    expandedCS?.delete();
    rawCS?.delete();
  }
}

// ------------------------------------------------------------------ 2D raster clipping & 3D RDP

function polysBBox2(polys: Poly2[]): { minX: number, minY: number, maxX: number, maxY: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polys) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return {minX, minY, maxX, maxY};
}

/** Exact even-odd U intervals where horizontal line `v` intersects `uvPolys`. */
function scanLineIntervals(uvPolys: Poly2[], v: number): Array<[number, number]> {
  const us: number[] = [];
  for (const poly of uvPolys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [u0, v0] = poly[j];
      const [u1, v1] = poly[i];
      if ((v0 > v) !== (v1 > v)) {
        us.push(u0 + ((v - v0) * (u1 - u0)) / (v1 - v0));
      }
    }
  }
  us.sort((a, b) => a - b);
  const out: Array<[number, number]> = [];
  for (let k = 0; k + 1 < us.length; k += 2) {
    const a = us[k], b = us[k + 1];
    if (b - a < 1e-4) continue;
    const prev = out[out.length - 1];
    if (prev && a - prev[1] < 1e-5) {
      prev[1] = Math.max(prev[1], b);
    } else {
      out.push([a, b]);
    }
  }
  return out;
}

/** Squared perpendicular distance from 3D point P to line segment A-B. */
function pointToSegment3DSq(p: Pt3, a: Pt3, b: Pt3): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const l2 = dx * dx + dy * dy + dz * dz;
  if (l2 <= 1e-18) {
    return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2 + (p[2] - a[2]) ** 2;
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy + (p[2] - a[2]) * dz) / l2));
  const qx = a[0] + t * dx, qy = a[1] + t * dy, qz = a[2] + t * dz;
  return (p[0] - qx) ** 2 + (p[1] - qy) ** 2 + (p[2] - qz) ** 2;
}

/** Iterative 3D Ramer-Douglas-Peucker simplification preserving endpoints. */
function simplify3D(pts: Pt3[], tol: number): Pt3[] {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const tol2 = tol * tol;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];

  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    if (i1 - i0 <= 1) continue;
    const a = pts[i0], b = pts[i1];
    let bestIdx = -1;
    let bestD2 = tol2;
    for (let i = i0 + 1; i < i1; i++) {
      const d2 = pointToSegment3DSq(pts[i], a, b);
      if (d2 > bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      keep[bestIdx] = 1;
      stack.push([i0, bestIdx], [bestIdx, i1]);
    }
  }

  const out: Pt3[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

// ------------------------------------------------------------------ Scan evaluation & chaining

interface RawScanRow {
  rowIdx: number
  /** Clipped intervals evaluated at full finishing Z (ascending U order). */
  segments: Pt3[][]
}

interface PassSegment {
  rowIdx: number
  pts: Pt3[]
}

/**
 * Evaluates a clipped 1D scan segment `[u0, u1]` at rotated coordinate `v`, using uniform step `ds`
 * plus adaptive midpoint subdivision wherever Z jumps steeply (prevents chord-cutting convex edges).
 */
function sampleScanSegment(
  grid: DropCutterIndex,
  u0: number,
  u1: number,
  v: number,
  cosT: number,
  sinT: number,
  ds: number,
  zFloorMin: number,
): Pt3[] {
  const evalAt = (u: number): Pt3 => {
    const x = u * cosT - v * sinT;
    const y = u * sinT + v * cosT;
    const rawZ = grid.dropZ(x, y);
    const z = isFinite(rawZ) ? Math.max(rawZ, zFloorMin) : zFloorMin;
    return [x, y, z];
  };

  const len = u1 - u0;
  const nSteps = Math.max(1, Math.ceil(len / ds));
  const baseUs: number[] = [];
  const basePts: Pt3[] = [];
  for (let i = 0; i <= nSteps; i++) {
    const u = u0 + (len * i) / nSteps;
    baseUs.push(u);
    basePts.push(evalAt(u));
  }

  const out: Pt3[] = [basePts[0]];
  const refine = (ua: number, pa: Pt3, ub: number, pb: Pt3, depth: number) => {
    const span = ub - ua;
    if (depth >= ADAPTIVE_MAX_DEPTH || span <= ADAPTIVE_MIN_STEP) {
      out.push(pb);
      return;
    }
    if (Math.abs(pb[2] - pa[2]) > ADAPTIVE_DZ_TRIG) {
      const um = 0.5 * (ua + ub);
      const pm = evalAt(um);
      const zLin = 0.5 * (pa[2] + pb[2]);
      if (Math.abs(pm[2] - zLin) > ADAPTIVE_ERR_TOL) {
        refine(ua, pa, um, pm, depth + 1);
        refine(um, pm, ub, pb, depth + 1);
        return;
      }
    }
    out.push(pb);
  };

  for (let i = 0; i < nSteps; i++) {
    refine(baseUs[i], basePts[i], baseUs[i + 1], basePts[i + 1], 0);
  }
  return out;
}

/**
 * Extracts active sub-runs of a finishing scan segment for a given Z level `[zClamp, prevZClamp]`:
 * skips air samples above `stockTop + AIR_SKIP_TOL`, and on deeper roughing passes skips regions
 * already finished above `prevZClamp`.
 */
function buildLevelSubRuns(
  pts: Pt3[],
  zClamp: number,
  prevZClamp: number | null,
  maxAllowedZ: number,
): Pt3[][] {
  const n = pts.length;
  if (n < 2) return [];

  const active = new Uint8Array(n);
  let anyActive = false;
  for (let i = 0; i < n; i++) {
    const zSurf = pts[i][2];
    const zLvl = zSurf > zClamp ? zSurf : zClamp;
    if (zLvl > maxAllowedZ) continue;
    if (prevZClamp != null && zSurf >= prevZClamp - 1e-4) continue;
    active[i] = 1;
    anyActive = true;
  }
  if (!anyActive) return [];

  // Include 1 neighbor on each end of an active roughing run (if <= maxAllowedZ) for smooth blend
  if (prevZClamp != null) {
    const padded = active.slice();
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue;
      if (i > 0 && !padded[i - 1]) {
        const zN = Math.max(pts[i - 1][2], zClamp);
        if (zN <= maxAllowedZ) padded[i - 1] = 1;
      }
      if (i + 1 < n && !padded[i + 1]) {
        const zN = Math.max(pts[i + 1][2], zClamp);
        if (zN <= maxAllowedZ) padded[i + 1] = 1;
      }
    }
    for (let i = 0; i < n; i++) active[i] = padded[i];
  }

  const runs: Pt3[][] = [];
  let i = 0;
  while (i < n) {
    while (i < n && !active[i]) i++;
    if (i >= n) break;
    const run: Pt3[] = [];
    while (i < n && active[i]) {
      const p = pts[i];
      run.push([p[0], p[1], p[2] > zClamp ? p[2] : zClamp]);
      i++;
    }
    if (run.length >= 2) {
      runs.push(simplify3D(run, RDP_TOL_MM));
    }
  }
  return runs;
}

/**
 * Chains raster segments across adjacent rows in zig-zag order so contiguous lobes stay together
 * and keep-tool-down links stay short.
 */
function orderLevelSegments(
  rows: Array<{ rowIdx: number, runs: Pt3[][] }>,
  startForward: boolean,
  maxLinkDist: number,
): PassSegment[] {
  const visited = rows.map(r => new Uint8Array(r.runs.length));
  const dirForward = (rowIdx: number) => (rowIdx % 2 == 0 ? startForward : !startForward);
  const oriented = (pts: Pt3[], fwd: boolean): Pt3[] => (fwd ? pts : [...pts].reverse());

  const ordered: PassSegment[] = [];
  let curXY: Pt2 | null = null;

  for (;;) {
    // Pick the lowest-row unvisited segment (nearest to current position if multiple on that row)
    let r0 = -1, s0 = -1;
    for (let r = 0; r < rows.length && r0 < 0; r++) {
      let best = -1, bestKey = Infinity;
      const fwd = dirForward(rows[r].rowIdx);
      for (let s = 0; s < rows[r].runs.length; s++) {
        if (visited[r][s]) continue;
        const run = rows[r].runs[s];
        const startPt = fwd ? run[0] : run[run.length - 1];
        const key = curXY ? Math.hypot(startPt[0] - curXY[0], startPt[1] - curXY[1]) : s;
        if (key < bestKey) {
          bestKey = key;
          best = s;
        }
      }
      if (best >= 0) {
        r0 = r;
        s0 = best;
      }
    }
    if (r0 < 0) break;

    let r = r0, s = s0;
    for (;;) {
      visited[r][s] = 1;
      const rowIdx = rows[r].rowIdx;
      const pts = oriented(rows[r].runs[s], dirForward(rowIdx));
      ordered.push({rowIdx, pts});
      const endPt = pts[pts.length - 1];
      curXY = [endPt[0], endPt[1]];

      // Look for the nearest unvisited segment on the immediately following row
      if (r + 1 >= rows.length || rows[r + 1].rowIdx !== rowIdx + 1) break;
      const nextFwd = dirForward(rows[r + 1].rowIdx);
      let nextS = -1, bestD = maxLinkDist + 1e-6;
      for (let j = 0; j < rows[r + 1].runs.length; j++) {
        if (visited[r + 1][j]) continue;
        const candRun = rows[r + 1].runs[j];
        const candStart = nextFwd ? candRun[0] : candRun[candRun.length - 1];
        const d = Math.hypot(candStart[0] - endPt[0], candStart[1] - endPt[1]);
        if (d < bestD) {
          bestD = d;
          nextS = j;
        }
      }
      if (nextS < 0) break;
      r += 1;
      s = nextS;
    }
  }

  return ordered;
}

// ------------------------------------------------------------------ Main entry point

export async function generateNativeSurface3d(input: NativeOpInput): Promise<NativeOpResult> {
  const {op, tool, setup, model} = input;
  const fail = (error: string): NativeOpResult => ({
    ok: false,
    opId: op.id,
    name: op.name,
    type: op.type,
    error,
  });

  // 1. Tool & parameter validation
  const rawType = String(tool.type || '').trim().toUpperCase();
  if (!SURFACE_3D_TOOL_TYPES.has(rawType)) {
    return fail(
      `Operation "${op.name}" needs a ball, bull-nose, flat, or tapered ball/bull endmill (it uses ${rawType}).`,
    );
  }
  const D = Number(tool.diameterMm);
  if (!Number.isFinite(D) || D <= 0) {
    return fail(`Tool T${tool.number} has no valid diameter for 3D surface finishing.`);
  }
  const R = D / 2;

  const leave = op.stockToLeaveMm != undefined ? Number(op.stockToLeaveMm) : 0;
  if (!Number.isFinite(leave) || leave < 0) {
    return fail(`Invalid stockToLeaveMm (${op.stockToLeaveMm}) for 3D surface finishing.`);
  }

  const stepoverPct = op.stepoverPercent != undefined ? Number(op.stepoverPercent) : SURFACE_3D_DEFAULT_STEPOVER;
  if (!Number.isFinite(stepoverPct) || stepoverPct <= 0 || stepoverPct > 100) {
    return fail(`Invalid stepoverPercent (${op.stepoverPercent}) for 3D surface finishing.`);
  }

  if (op.stepdownMm != undefined && (!Number.isFinite(op.stepdownMm) || op.stepdownMm <= 0)) {
    return fail(`Invalid stepdownMm (${op.stepdownMm}) for 3D surface finishing.`);
  }

  if (op.depthMm != undefined && (!Number.isFinite(op.depthMm) || op.depthMm <= 0)) {
    return fail(`Invalid depthMm (${op.depthMm}) for 3D surface finishing.`);
  }

  // Resolve cutter profile geometry
  let cutter: CutterSpec;
  if (rawType == 'BALL' || rawType == 'TAPER_BALL') {
    cutter = {kind: 'BALL', R, cr: R, rFlat: 0, rMinor: R + leave, rEff: R + leave, leave};
  } else if (rawType == 'BULL' || rawType == 'TAPER_BULL') {
    const rawCr = tool.cornerRadiusMm != undefined && Number.isFinite(tool.cornerRadiusMm) && tool.cornerRadiusMm > 0
      ? Number(tool.cornerRadiusMm)
      : Math.min(R * 0.25, 1.0);
    const cr = Math.max(0, Math.min(R, rawCr));
    if (cr >= R - 1e-6) {
      cutter = {kind: 'BALL', R, cr: R, rFlat: 0, rMinor: R + leave, rEff: R + leave, leave};
    } else if (cr <= 1e-6) {
      cutter = {kind: 'FLAT', R, cr: 0, rFlat: R, rMinor: leave, rEff: R + leave, leave};
    } else {
      cutter = {kind: 'BULL', R, cr, rFlat: R - cr, rMinor: cr + leave, rEff: R + leave, leave};
    }
  } else {
    // FLAT or untyped ('')
    cutter = {kind: 'FLAT', R, cr: 0, rFlat: R, rMinor: leave, rEff: R + leave, leave};
  }

  // Validate faceIds if provided
  const workFaces = getWorkFaces(model, setup);
  const faceIds: number[] = [];
  if (op.faceIds.length > 0) {
    for (const fid of op.faceIds) {
      if (!Number.isInteger(fid) || fid < 1 || fid > workFaces.length) {
        return fail(`Face #${fid} does not exist (model has ${workFaces.length} faces).`);
      }
      if (!faceIds.includes(fid)) faceIds.push(fid);
    }
  }

  // 2. Build spatial drop-cutter index over the ENTIRE part solid
  const grid = new DropCutterIndex(model, setup, cutter);
  if (grid.triCount == 0) {
    return fail('Model contains no triangle geometry for 3D surface finishing.');
  }

  // 3. Build 2D machining boundary via manifold-3d WASM
  const stepover = Math.max(0.05, D * (stepoverPct / 100));
  const wasm = await loadManifold();
  const regionPolys = buildMachiningRegionPolys(wasm, model, setup, workFaces, faceIds, R, stepover);
  if (regionPolys.length == 0) {
    return fail(
      faceIds.length > 0
        ? 'Selected face(s) have no upward-accessible 2D area within the stock.'
        : 'Model has no upward-accessible 2D area within the stock.',
    );
  }

  // 4. Parallel raster generation in rotated (u, v) frame
  const regionBB = polysBBox2(regionPolys);
  const regionDx = regionBB.maxX - regionBB.minX;
  const regionDy = regionBB.maxY - regionBB.minY;
  const angleDeg = op.surfaceAngleDeg != undefined && Number.isFinite(op.surfaceAngleDeg)
    ? op.surfaceAngleDeg
    : (regionDx >= regionDy ? 0 : 90);
  const theta = (angleDeg * Math.PI) / 180;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const uvPolys: Poly2[] = regionPolys.map(poly =>
    poly.map(([x, y]) => [x * cosT + y * sinT, -x * sinT + y * cosT] as Pt2),
  );
  const uvBB = polysBBox2(uvPolys);
  const vHeight = uvBB.maxY - uvBB.minY;
  const vEps = Math.min(1e-3, vHeight * 0.01);
  const vSpan = vHeight - 2 * vEps;
  const numIntervals = vSpan > 1e-6
    ? Math.min(MAX_SCAN_LINES, Math.max(1, Math.ceil(vSpan / stepover - 1e-9)))
    : 0;

  const stockTop = setup.workStockBounds.max[2];
  const modelMinZ = setup.workModelBounds.min[2];
  const zFloorMin = op.depthMm != undefined ? stockTop - op.depthMm : modelMinZ - 0.1;
  const maxAllowedZ = stockTop + AIR_SKIP_TOL;
  const ds = Math.min(stepover, Math.max(0.15, R * 0.15));

  const rawRows: RawScanRow[] = [];
  let minSurfaceZ = Infinity;

  for (let j = 0; j <= numIntervals; j++) {
    const v = numIntervals > 0 ? uvBB.minY + vEps + (vSpan * j) / numIntervals : 0.5 * (uvBB.minY + uvBB.maxY);
    const intervals = scanLineIntervals(uvPolys, v);
    if (intervals.length == 0) continue;

    const segments: Pt3[][] = [];
    for (const [u0, u1] of intervals) {
      const pts = sampleScanSegment(grid, u0, u1, v, cosT, sinT, ds, zFloorMin);
      if (pts.length >= 2) {
        segments.push(pts);
        for (const p of pts) {
          if (p[2] < minSurfaceZ) minSurfaceZ = p[2];
        }
      }
    }
    if (segments.length > 0) {
      rawRows.push({rowIdx: j, segments});
    }
  }

  if (rawRows.length == 0 || !isFinite(minSurfaceZ) || minSurfaceZ > maxAllowedZ) {
    return fail('3D surface finishing found no material to cut below the stock top.');
  }

  // 5. Multi-Z roughing levels (when stepdownMm is set)
  const zLevels: number[] = [];
  if (op.stepdownMm != undefined && op.stepdownMm > 0) {
    const stepdown = op.stepdownMm;
    let zL = stockTop - stepdown;
    while (zL > minSurfaceZ + 1e-4 && zLevels.length < MAX_Z_LEVELS - 1) {
      zLevels.push(zL);
      zL -= stepdown;
    }
    zLevels.push(minSurfaceZ);
  } else {
    zLevels.push(minSurfaceZ);
  }

  // 6. Emit G-code
  const spindleRpm = op.spindleRpm && op.spindleRpm > 0 ? Math.round(op.spindleRpm) : 12000;
  const cutFeed = op.feedMmPerMin && op.feedMmPerMin > 0 ? op.feedMmPerMin : 800;
  const plungeFeed = Math.max(50, Math.round(cutFeed / 3));
  const safeZ = stockTop + 5.0;
  const clearZ = stockTop + 2.0;
  const keepToolDown = op.keepToolDown !== false;
  const maxLinkDist = KEEP_DOWN_STEPOVER_MULT * stepover;
  // Stepping towards +V: climb keeps uncut material (+V) on the cutter's right -> first pass runs -U
  const startForward = op.cutDirection === 'conventional';

  const lines: string[] = [`G0 Z${fmt(safeZ)}`];
  let curX = NaN, curY = NaN, curZ = safeZ;
  let lastFeed = -1;
  let cutMoveCount = 0;

  const emitG0 = (x?: number, y?: number, z?: number) => {
    const parts: string[] = ['G0'];
    if (x != undefined && (!isFinite(curX) || Math.abs(x - curX) >= 5e-4)) {
      parts.push(`X${fmt(x)}`);
      curX = x;
    }
    if (y != undefined && (!isFinite(curY) || Math.abs(y - curY) >= 5e-4)) {
      parts.push(`Y${fmt(y)}`);
      curY = y;
    }
    if (z != undefined && Math.abs(z - curZ) >= 5e-4) {
      parts.push(`Z${fmt(z)}`);
      curZ = z;
    }
    if (parts.length > 1) lines.push(parts.join(' '));
  };

  const emitG1 = (x: number, y: number, z: number, feed: number) => {
    const dx = isFinite(curX) ? Math.abs(x - curX) : Infinity;
    const dy = isFinite(curY) ? Math.abs(y - curY) : Infinity;
    const dz = Math.abs(z - curZ);
    if (dx < 5e-4 && dy < 5e-4 && dz < 5e-4) return;
    const parts: string[] = ['G1'];
    if (dx >= 5e-4) {
      parts.push(`X${fmt(x)}`);
      curX = x;
    }
    if (dy >= 5e-4) {
      parts.push(`Y${fmt(y)}`);
      curY = y;
    }
    if (dz >= 5e-4) {
      parts.push(`Z${fmt(z)}`);
      curZ = z;
    }
    if (feed !== lastFeed) {
      parts.push(`F${Math.round(feed)}`);
      lastFeed = feed;
    }
    lines.push(parts.join(' '));
    cutMoveCount++;
  };

  const retractAndApproach = (pt: Pt3) => {
    if (curZ < safeZ - 5e-4) emitG0(undefined, undefined, safeZ);
    emitG0(pt[0], pt[1], undefined);
    const approachZ = Math.max(clearZ, pt[2] + 1.0);
    if (curZ > approachZ + 5e-4) emitG0(undefined, undefined, approachZ);
    emitG1(pt[0], pt[1], pt[2], plungeFeed);
  };

  const trySurfaceBridge = (from: Pt3, to: Pt3, zClamp: number): Pt3[] | null => {
    if (!keepToolDown) return null;
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (dist > maxLinkDist + 1e-6) return null;
    if (dist < 1e-4) return [from, to];

    const steps = Math.max(2, Math.ceil(dist / ds));
    let zMax = Math.max(from[2], to[2], zClamp);
    for (let i = 1; i < steps; i++) {
      const f = i / steps;
      const bx = from[0] + (to[0] - from[0]) * f;
      const by = from[1] + (to[1] - from[1]) * f;
      const rawZ = grid.dropZ(bx, by);
      const bz = Math.max(isFinite(rawZ) ? rawZ : zFloorMin, zFloorMin, zClamp);
      if (bz > zMax) zMax = bz;
    }
    if (zMax > stockTop + 0.5) return null; // tall obstacle in bridge: retract over it

    // Lift vertically to zMax first (if rising), glide horizontally at zMax, then descend to `to[2]`
    const bridge: Pt3[] = [from];
    if (zMax > from[2] + 5e-4) {
      bridge.push([from[0], from[1], zMax]);
    }
    bridge.push([to[0], to[1], zMax]);
    if (to[2] < zMax - 5e-4) {
      bridge.push(to);
    }
    return bridge;
  };

  let prevZClamp: number | null = null;
  let toolEngaged = false;
  let lastEndPt: Pt3 | null = null;

  for (let lvIdx = 0; lvIdx < zLevels.length; lvIdx++) {
    const zClamp = zLevels[lvIdx];
    const levelRows: Array<{ rowIdx: number, runs: Pt3[][] }> = [];

    for (const row of rawRows) {
      const runs: Pt3[][] = [];
      for (const seg of row.segments) {
        const subRuns = buildLevelSubRuns(seg, zClamp, prevZClamp, maxAllowedZ);
        for (const sr of subRuns) runs.push(sr);
      }
      if (runs.length > 0) {
        levelRows.push({rowIdx: row.rowIdx, runs});
      }
    }

    if (levelRows.length == 0) {
      // Skip levels that make no new cut
      continue;
    }

    const levelDir = lvIdx % 2 == 0 ? startForward : !startForward;
    const ordered = orderLevelSegments(levelRows, levelDir, maxLinkDist);

    // Retract between Z levels if not keeping tool down or if far from previous level end
    for (const seg of ordered) {
      const first = seg.pts[0];
      const bridge = toolEngaged && lastEndPt ? trySurfaceBridge(lastEndPt, first, zClamp) : null;
      if (bridge) {
        for (let i = 1; i < bridge.length; i++) {
          emitG1(bridge[i][0], bridge[i][1], bridge[i][2], cutFeed);
        }
      } else {
        retractAndApproach(first);
      }

      for (let i = 1; i < seg.pts.length; i++) {
        emitG1(seg.pts[i][0], seg.pts[i][1], seg.pts[i][2], cutFeed);
      }
      toolEngaged = true;
      lastEndPt = seg.pts[seg.pts.length - 1];
    }

    prevZClamp = zClamp;
  }

  if (cutMoveCount == 0) {
    return fail('3D surface finishing produced no cutting moves.');
  }

  emitG0(undefined, undefined, safeZ);

  return {
    ok: true,
    opId: op.id,
    name: op.name,
    type: op.type,
    toolNumber: tool.number,
    spindleRpm,
    gcodeLines: lines,
    moves: countMotionMoves(lines),
    cycleTime: estimateLinesCycleTime(lines),
    verify: {
      targets: faceIds.length > 0 ? [...faceIds].sort((a, b) => a - b) : undefined,
      ...(op.depthMm != undefined ? {targetZMin: stockTop - op.depthMm} : {}),
    },
  };
}
