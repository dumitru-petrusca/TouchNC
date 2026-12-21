import {GCodeModel, Move, MoveKind, Tool} from './gcodeModel';
import {STOCK_COLORS, StockBox, StockStartMesh, stockBottomAt, stockTopAt} from './stockBox';
import {DEFAULT_RAPID, estimateJobTime, JobTime, RapidRates} from './jobTime';

/**
 * Incremental multi-interval Dexel stock simulator for live animated playback ([R155]).
 *
 * Each (x, y) column stores one or more disjoint solid Z intervals [z0, z1], supporting box,
 * cylinder, and hollow tube stocks as well as flat, ball, bull-nose, V, tapered, and narrow-neck
 * undercut (Woodruff / keyway / T-slot) cutters.
 *
 * The grid is partitioned into spatial tiles (`DEXEL_TILE_SIZE` x `DEXEL_TILE_SIZE` columns) so
 * stepping a frame's small cut marks only the 1–4 touched tiles dirty and re-meshes only those
 * tiles into Three.js BufferGeometry data.
 */

export const DEXEL_MAX_CELLS = 500_000;
export const DEXEL_MIN_CELL = 0.08;
export const DEXEL_MAX_CELL = 1.0;
export const DEXEL_TILE_SIZE = 32;

const MAX_SNAPSHOTS = 12;
const EPS = 1e-4;
const MIN_INTERVAL = 1e-4;

export interface DexelTileMesh {
  tileIndex: number
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  index: Uint32Array
}

export interface CutterPose {
  x: number
  y: number
  z: number
  tool: Tool
  /** Character offset in the G-code file of the last completed move (-1 before start). */
  charOffset: number
  /** Current move index (0..moves.length). */
  moveIndex: number
  /** Progress fraction [0, 1] within moves[moveIndex]. */
  moveT: number
  /** Current simulated time (s). */
  timeSec: number
  /** Current 0-based operation index in model.operations. */
  opIndex: number
}

export interface DexelOptions {
  rapidRates?: RapidRates
  /** Override cell size in mm (mainly for unit tests). */
  cellSize?: number
}

interface DexelSnapshot {
  moveIndex: number
  timeSec: number
  zLo: Float32Array
  zHi: Float32Array
  extra: Map<number, number[]>
}

/** Picks an interactive cell size (mm) within [0.08, 1.0] capped at DEXEL_MAX_CELLS columns. */
export function dexelCellSize(stock: StockBox): number {
  const area = Math.max(1e-6, (stock.x1 - stock.x0) * (stock.y1 - stock.y0));
  return Math.min(DEXEL_MAX_CELL, Math.max(DEXEL_MIN_CELL, Math.sqrt(area / DEXEL_MAX_CELLS)));
}

/** Evaluates tool cutting surface height above tip at squared radial distance d2 from axis. */
function tipProfile(shape: number, R: number, k: number, d2: number): number {
  if (shape == 1) {  // ball
    return R - Math.sqrt(Math.max(0, R * R - d2));
  }
  if (shape == 2) {  // V
    return Math.sqrt(d2) * k;
  }
  if (shape == 3) {  // bull
    const e = Math.sqrt(d2) - (R - k);
    return e <= 0 ? 0 : k - Math.sqrt(Math.max(0, k * k - e * e));
  }
  return 0;  // flat
}

function defaultTool(model: GCodeModel): Tool {
  return model.tools[0] ?? model.moves[0]?.tool ?? {diameter: 6.35, shape: 'flat', angle: 90, source: 'default'};
}

export class DexelSimulator {
  readonly model: GCodeModel
  readonly stock: StockBox
  readonly nx: number
  readonly ny: number
  readonly dx: number
  readonly dy: number
  readonly cell: number
  readonly tileSize = DEXEL_TILE_SIZE
  readonly txCount: number
  readonly tyCount: number
  readonly tileCount: number
  readonly jobTime: JobTime
  readonly totalTimeSec: number

  private readonly mask: Uint8Array
  private readonly zLo: Float32Array
  private readonly zHi: Float32Array
  /** Columns with >= 2 disjoint solid intervals: sorted pairs [a0, a1, b0, b1, ...]. */
  private readonly extra = new Map<number, number[]>()
  /** Cached initial column geometry at t = 0 so `reset()` and backward scrubbing are instant. */
  private readonly initZLo: Float32Array
  private readonly initZHi: Float32Array
  private readonly initExtra = new Map<number, number[]>()
  private readonly tileDirty: Uint8Array
  private readonly maxDepth: number
  private readonly opStartMoves: Set<number>
  private readonly snapshots = new Map<number, DexelSnapshot>()

  private currentMoveIndex = 0
  private currentMoveT = 0
  private currentTimeSec = 0

  constructor(model: GCodeModel, stock: StockBox, options: DexelOptions = {}) {
    this.model = model;
    this.stock = stock;
    const rapid: RapidRates = options.rapidRates ?? {x: DEFAULT_RAPID, y: DEFAULT_RAPID, z: DEFAULT_RAPID};
    this.jobTime = estimateJobTime(model, rapid);
    this.totalTimeSec = this.jobTime.total;

    const w = Math.max(1e-3, stock.x1 - stock.x0);
    const h = Math.max(1e-3, stock.y1 - stock.y0);
    const cell = options.cellSize ?? dexelCellSize(stock);
    this.nx = Math.max(2, Math.round(w / cell));
    this.ny = Math.max(2, Math.round(h / cell));
    this.dx = w / this.nx;
    this.dy = h / this.ny;
    this.cell = Math.max(this.dx, this.dy);

    this.txCount = Math.ceil(this.nx / this.tileSize);
    this.tyCount = Math.ceil(this.ny / this.tileSize);
    this.tileCount = this.txCount * this.tyCount;
    this.tileDirty = new Uint8Array(this.tileCount);

    const n = this.nx * this.ny;
    this.mask = new Uint8Array(n);
    this.zLo = new Float32Array(n);
    this.zHi = new Float32Array(n);
    this.initZLo = new Float32Array(n);
    this.initZHi = new Float32Array(n);

    // Precompute stock mask (box, cylinder, or hollow tube) and initial Z intervals
    if (stock.round) {
      const rOuter = (stock.x1 - stock.x0) / 2;
      const rInner = Math.min((stock.inner ?? 0) / 2, rOuter * 0.999);
      const rOut2 = rOuter * rOuter;
      const rIn2 = rInner * rInner;
      const cx = (stock.x0 + stock.x1) / 2;
      const cy = (stock.y0 + stock.y1) / 2;
      for (let j = 0; j < this.ny; j++) {
        const py = stock.y0 + (j + 0.5) * this.dy - cy;
        const py2 = py * py;
        const row = j * this.nx;
        for (let i = 0; i < this.nx; i++) {
          const px = stock.x0 + (i + 0.5) * this.dx - cx;
          const d2 = px * px + py2;
          this.mask[row + i] = d2 <= rOut2 && d2 >= rIn2 ? 1 : 0;
        }
      }
    } else {
      this.mask.fill(1);
    }

    this.initStockColumns();

    const deepest = model.hasCuts() ? Math.max(stock.bottom, model.cutBounds.min[2]) : stock.bottom;
    this.maxDepth = Math.max(1, stock.top - deepest);

    this.opStartMoves = new Set<number>();
    for (const op of model.operations) {
      if (op.startMove > 0) {
        this.opStartMoves.add(op.startMove);
      }
    }

    this.reset();
  }

  /** Precomputes initial column intervals (from `startMesh`, `startTop`/`startBottom`, or raw box). */
  private initStockColumns() {
    const {top, bottom, startMesh, startTop} = this.stock;
    if (startMesh && startMesh.tri.length >= 3) {
      this.initFromStartMesh(startMesh);
      return;
    }
    const n = this.nx * this.ny;
    for (let idx = 0; idx < n; idx++) {
      let lo = bottom, hi = top;
      if (startTop) {  // in-process stock: the solid the setup starts from, lower to top surface ([R209])
        const i = idx % this.nx, j = (idx - i) / this.nx;
        const x = this.stock.x0 + (i + 0.5) * this.dx, y = this.stock.y0 + (j + 0.5) * this.dy;
        hi = stockTopAt(this.stock, x, y);
        lo = Math.min(hi, stockBottomAt(this.stock, x, y));
        if (hi <= lo + 1e-6) {
          this.mask[idx] = 0;  // no material in this column
        }
      }
      this.initZLo[idx] = this.mask[idx] ? lo : bottom;
      this.initZHi[idx] = this.mask[idx] ? hi : bottom;
    }
  }

  /**
   * Slices a closed starting-solid triangle mesh vertically at every column center (x, y) into
   * disjoint solid Z intervals clamped to [bottom, top], using canonical top-left half-open edge
   * evaluation so shared edges and vertices never double-count or drop intersections ([R155], [R198]).
   */
  private initFromStartMesh(mesh: StockStartMesh) {
    const {x0, y0, top, bottom} = this.stock;
    const {nx, ny, dx, dy} = this;
    const n = nx * ny;
    const count = new Uint8Array(n);
    const hit0 = new Float32Array(n);
    const hit1 = new Float32Array(n);
    const dir0 = new Int8Array(n);
    const dir1 = new Int8Array(n);
    const overflow = new Map<number, number[]>();

    const V = mesh.vert;
    const T = mesh.tri;
    for (let t = 0; t < T.length; t += 3) {
      const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
      const ax = V[a], ay = V[a + 1], az = V[a + 2];
      const bx = V[b], by = V[b + 1], bz = V[b + 2];
      const cx = V[c], cy = V[c + 1], cz = V[c + 2];
      const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (Math.abs(det) <= 1e-12) {
        continue;  // vertical or degenerate in XY
      }
      const dir = det > 0 ? 1 : -1;
      let p0x = ax, p0y = ay, p0z = az;
      let p1x = bx, p1y = by, p1z = bz;
      let p2x = cx, p2y = cy, p2z = cz;
      let area2 = det;
      if (area2 < 0) {
        p1x = cx; p1y = cy; p1z = cz;
        p2x = bx; p2y = by; p2z = bz;
        area2 = -det;
      }
      const invArea2 = 1 / area2;

      const minX = Math.min(p0x, p1x, p2x), maxX = Math.max(p0x, p1x, p2x);
      const minY = Math.min(p0y, p1y, p2y), maxY = Math.max(p0y, p1y, p2y);
      const i0 = Math.max(0, Math.floor((minX - x0) / dx - 0.5));
      const i1 = Math.min(nx - 1, Math.ceil((maxX - x0) / dx - 0.5));
      const j0 = Math.max(0, Math.floor((minY - y0) / dy - 0.5));
      const j1 = Math.min(ny - 1, Math.ceil((maxY - y0) / dy - 0.5));
      if (i0 > i1 || j0 > j1) {
        continue;
      }

      // Canonical endpoint order (P < Q) for each CCW edge so adjacent triangles evaluate identical floats
      const tl0 = p0y > p1y || (p0y == p1y && p0x > p1x);
      const e0x = tl0 ? p1x : p0x, e0y = tl0 ? p1y : p0y;
      const e0dx = (tl0 ? p0x : p1x) - e0x, e0dy = (tl0 ? p0y : p1y) - e0y;

      const tl1 = p1y > p2y || (p1y == p2y && p1x > p2x);
      const e1x = tl1 ? p2x : p1x, e1y = tl1 ? p2y : p1y;
      const e1dx = (tl1 ? p1x : p2x) - e1x, e1dy = (tl1 ? p1y : p2y) - e1y;

      const tl2 = p2y > p0y || (p2y == p0y && p2x > p0x);
      const e2x = tl2 ? p0x : p2x, e2y = tl2 ? p0y : p2y;
      const e2dx = (tl2 ? p2x : p0x) - e2x, e2dy = (tl2 ? p2y : p0y) - e2y;

      for (let j = j0; j <= j1; j++) {
        const py = y0 + (j + 0.5) * dy;
        const row = j * nx;
        for (let i = i0; i <= i1; i++) {
          const idx = row + i;
          if (!this.mask[idx]) {
            continue;
          }
          const px = x0 + (i + 0.5) * dx;
          const c0 = e0dx * (py - e0y) - e0dy * (px - e0x);
          if (tl0 ? c0 > 0 : c0 <= 0) {
            continue;
          }
          const c1 = e1dx * (py - e1y) - e1dy * (px - e1x);
          if (tl1 ? c1 > 0 : c1 <= 0) {
            continue;
          }
          const c2 = e2dx * (py - e2y) - e2dy * (px - e2x);
          if (tl2 ? c2 > 0 : c2 <= 0) {
            continue;
          }
          const E0 = tl0 ? -c0 : c0;
          const E1 = tl1 ? -c1 : c1;
          const E2 = tl2 ? -c2 : c2;
          const z = (E1 * p0z + E2 * p1z + E0 * p2z) * invArea2;

          const cnt = count[idx];
          if (cnt == 0) {
            hit0[idx] = z;
            dir0[idx] = dir;
            count[idx] = 1;
          } else if (cnt == 1) {
            hit1[idx] = z;
            dir1[idx] = dir;
            count[idx] = 2;
          } else if (cnt == 2) {
            overflow.set(idx, [hit0[idx], dir0[idx], hit1[idx], dir1[idx], z, dir]);
            count[idx] = 3;
          } else {
            overflow.get(idx)!.push(z, dir);
          }
        }
      }
    }

    for (let idx = 0; idx < n; idx++) {
      if (!this.mask[idx]) {
        this.initZLo[idx] = bottom;
        this.initZHi[idx] = bottom;
        continue;
      }
      const cnt = count[idx];
      if (cnt == 2) {
        let a0 = hit0[idx], a1 = hit1[idx];
        if (a0 > a1) {
          const tmp = a0; a0 = a1; a1 = tmp;
        }
        a0 = Math.max(bottom, Math.min(top, a0));
        a1 = Math.max(bottom, Math.min(top, a1));
        if (a1 > a0 + MIN_INTERVAL) {
          this.initZLo[idx] = a0;
          this.initZHi[idx] = a1;
        } else {
          this.mask[idx] = 0;
          this.initZLo[idx] = bottom;
          this.initZHi[idx] = bottom;
        }
        continue;
      }
      if (cnt < 2) {
        this.mask[idx] = 0;
        this.initZLo[idx] = bottom;
        this.initZHi[idx] = bottom;
        continue;
      }

      // 3+ intersections: sort, pair (with face-normal fallback if odd), clamp and merge touching intervals
      const raw = overflow.get(idx)!;
      const m = raw.length >> 1;
      const pairs: Array<[number, number]> = new Array(m);
      for (let k = 0; k < m; k++) {
        pairs[k] = [raw[2 * k], raw[2 * k + 1]];
      }
      pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
      const merged: number[] = [];
      const pushInterval = (lo: number, hi: number) => {
        const a = Math.max(bottom, Math.min(top, lo));
        const b = Math.max(bottom, Math.min(top, hi));
        if (b <= a + MIN_INTERVAL) {
          return;
        }
        if (merged.length >= 2 && a <= merged[merged.length - 1] + MIN_INTERVAL) {
          if (b > merged[merged.length - 1]) {
            merged[merged.length - 1] = b;
          }
        } else {
          merged.push(a, b);
        }
      };
      if ((m & 1) == 0) {
        for (let k = 0; k < m; k += 2) {
          pushInterval(pairs[k][0], pairs[k + 1][0]);
        }
      } else {
        let depth = 0, segStart = 0;
        for (let k = 0; k < m; k++) {
          if (pairs[k][1] < 0) {
            if (depth == 0) {
              segStart = pairs[k][0];
            }
            depth++;
          } else if (depth > 0) {
            depth--;
            if (depth == 0) {
              pushInterval(segStart, pairs[k][0]);
            }
          }
        }
      }

      if (merged.length == 0) {
        this.mask[idx] = 0;
        this.initZLo[idx] = bottom;
        this.initZHi[idx] = bottom;
      } else if (merged.length == 2) {
        this.initZLo[idx] = merged[0];
        this.initZHi[idx] = merged[1];
      } else {
        this.initZLo[idx] = merged[0];
        this.initZHi[idx] = merged[merged.length - 1];
        this.initExtra.set(idx, merged);
      }
    }
  }

  /** Resets stock to initial geometry (raw or sliced in-process starting solid) and rewinds cursor to t = 0. */
  reset() {
    this.zLo.set(this.initZLo);
    this.zHi.set(this.initZHi);
    this.extra.clear();
    this.initExtra.forEach((v, k) => this.extra.set(k, v.slice()));
    this.tileDirty.fill(1);
    this.currentMoveIndex = 0;
    this.currentMoveT = 0;
    this.currentTimeSec = 0;
  }

  /** Number of tiles currently needing mesh rebuild. */
  dirtyTileCount(): number {
    let count = 0;
    for (let k = 0; k < this.tileCount; k++) {
      if (this.tileDirty[k]) {
        count++;
      }
    }
    return count;
  }

  private markCellDirty(i: number, j: number) {
    const ts = this.tileSize;
    const tx = (i / ts) | 0;
    const ty = (j / ts) | 0;
    this.tileDirty[ty * this.txCount + tx] = 1;
    // Neighbor tiles own exposed walls and 3x3 smoothed normals facing this column on tile edges
    const lx = i - tx * ts;
    const ly = j - ty * ts;
    const dtx = lx == 0 && tx > 0 ? -1 : (lx == ts - 1 && tx + 1 < this.txCount ? 1 : 0);
    const dty = ly == 0 && ty > 0 ? -1 : (ly == ts - 1 && ty + 1 < this.tyCount ? 1 : 0);
    if (dtx != 0) {
      this.tileDirty[ty * this.txCount + tx + dtx] = 1;
    }
    if (dty != 0) {
      this.tileDirty[(ty + dty) * this.txCount + tx] = 1;
    }
    if (dtx != 0 && dty != 0) {
      this.tileDirty[(ty + dty) * this.txCount + tx + dtx] = 1;
    }
  }

  /** Subtracts [cutLo, cutHi] from column idx; returns true if solid material changed. */
  private subtractInterval(idx: number, cutLo: number, cutHi: number): boolean {
    if (!this.mask[idx] || cutLo >= cutHi - 1e-7) {
      return false;
    }
    const multi = this.extra.get(idx);
    if (!multi) {
      const a0 = this.zLo[idx];
      const a1 = this.zHi[idx];
      if (a1 <= a0 + MIN_INTERVAL || cutHi <= a0 + 1e-7 || cutLo >= a1 - 1e-7) {
        return false;
      }
      if (cutLo <= a0 + MIN_INTERVAL && cutHi >= a1 - MIN_INTERVAL) {
        // Entire column cleared
        this.zHi[idx] = a0;
        return true;
      }
      if (cutHi >= a1 - MIN_INTERVAL) {
        // Trimmed from top (standard non-undercut cut)
        this.zHi[idx] = cutLo;
        return true;
      }
      if (cutLo <= a0 + MIN_INTERVAL) {
        // Trimmed from bottom
        this.zLo[idx] = cutHi;
        return true;
      }
      // Punched an undercut slot strictly inside [a0, a1] -> split into two intervals
      this.extra.set(idx, [a0, cutLo, cutHi, a1]);
      return true;
    }

    // Multi-interval column
    let changed = false;
    const next: number[] = [];
    for (let k = 0; k < multi.length; k += 2) {
      const a0 = multi[k], a1 = multi[k + 1];
      if (cutHi <= a0 + 1e-7 || cutLo >= a1 - 1e-7) {
        next.push(a0, a1);
        continue;
      }
      changed = true;
      if (cutLo > a0 + MIN_INTERVAL) {
        next.push(a0, Math.min(a1, cutLo));
      }
      if (cutHi < a1 - MIN_INTERVAL) {
        next.push(Math.max(a0, cutHi), a1);
      }
    }
    if (!changed) {
      return false;
    }
    if (next.length == 0) {
      this.extra.delete(idx);
      this.zLo[idx] = this.stock.bottom;
      this.zHi[idx] = this.stock.bottom;
    } else if (next.length == 2) {
      this.extra.delete(idx);
      this.zLo[idx] = next[0];
      this.zHi[idx] = next[1];
    } else {
      this.extra.set(idx, next);
    }
    return true;
  }

  /** Carves a straight tool segment from (ax, ay, az) to (bx, by, bz) with `tool`. */
  carveSegment(ax: number, ay: number, az: number, bx: number, by: number, bz: number, tool: Tool) {
    const R = tool.diameter / 2;
    const zLow = Math.min(az, bz);
    const zHigh = Math.max(az, bz);
    if (zLow >= this.stock.top || R <= 0) {
      return;
    }
    const shape = tool.shape == 'ball' ? 1 : tool.shape == 'v' ? 2 : tool.shape == 'bull' ? 3 : 0;
    const k = shape == 2
      ? 1 / Math.tan(Math.max(1, Math.min(179, tool.angle)) * Math.PI / 360)
      : shape == 3 ? Math.min(tool.cornerRadius ?? 0, R) : 0;
    const FL = tool.fluteLength ?? 0;
    const tanT = tool.taper && shape != 2 ? Math.tan(tool.taper * Math.PI / 180) : 0;

    // Tapered sides: cone tangent to tip shape up to FL or stock top
    let dT = R, hT = 0, Rc = R;
    if (tanT > 0) {
      const cosT = 1 / Math.sqrt(1 + tanT * tanT);
      const sinT = tanT * cosT;
      if (shape == 1) {
        dT = R * cosT;
        hT = R * (1 - sinT);
      } else if (shape == 3) {
        dT = R - k + k * cosT;
        hT = k * (1 - sinT);
      }
      const height = FL > 0 ? Math.min(FL, this.stock.top - zLow) : this.stock.top - zLow;
      Rc = Math.max(R, dT + Math.max(0, height - hT) * tanT);
    }
    const R2 = Rc * Rc;
    const dT2 = dT * dT;
    const Rorig2 = R * R;
    const prof = (d2: number) =>
      tanT > 0 && d2 > dT2
        ? hT + (Math.sqrt(d2) - dT) / tanT
        : tipProfile(shape, R, k, Math.min(Rorig2, d2));

    const dxSeg = bx - ax, dySeg = by - ay, dzSeg = bz - az;
    const L2 = dxSeg * dxSeg + dySeg * dySeg;
    const Lxy = Math.sqrt(L2);
    const sweep = (t: number, ex: number, ey: number) => {
      const qx = ex - t * dxSeg, qy = ey - t * dySeg;
      return az + dzSeg * t + prof(Math.min(R2, qx * qx + qy * qy));
    };

    const {x0, y0} = this.stock;
    const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - Rc - x0) / this.dx));
    const i1 = Math.min(this.nx - 1, Math.floor((Math.max(ax, bx) + Rc - x0) / this.dx));
    const j0 = Math.max(0, Math.floor((Math.min(ay, by) - Rc - y0) / this.dy));
    const j1 = Math.min(this.ny - 1, Math.floor((Math.max(ay, by) + Rc - y0) / this.dy));
    if (i0 > i1 || j0 > j1) {
      return;
    }

    const unbounded = !(FL > 0) || zLow + FL >= this.stock.top;
    const hasExtra = this.extra.size > 0;

    // Fast path for flat level cuts when flutes clear stock top and no undercuts exist yet
    if (shape == 0 && tanT == 0 && Math.abs(dzSeg) < 1e-9 && unbounded && !hasExtra) {
      const {mask, zLo, zHi, dx, dy, nx} = this;
      const invL2 = L2 >= 1e-12 ? 1 / L2 : 0;
      const cutZ = az;
      for (let j = j0; j <= j1; j++) {
        const ey = y0 + (j + 0.5) * dy - ay;
        const row = j * nx;
        for (let i = i0; i <= i1; i++) {
          const idx = row + i;
          if (!mask[idx] || zHi[idx] <= cutZ + 1e-7) {
            continue;
          }
          const a0 = zLo[idx];
          if (zHi[idx] <= a0 + MIN_INTERVAL) {
            continue;
          }
          const ex = x0 + (i + 0.5) * dx - ax;
          let d2: number;
          if (invL2 == 0) {
            d2 = ex * ex + ey * ey;
          } else {
            let t = (ex * dxSeg + ey * dySeg) * invL2;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
            const qx = ex - t * dxSeg, qy = ey - t * dySeg;
            d2 = qx * qx + qy * qy;
          }
          if (d2 > R2) {
            continue;
          }
          zHi[idx] = cutZ <= a0 + MIN_INTERVAL ? a0 : cutZ;
          this.markCellDirty(i, j);
        }
      }
      return;
    }

    for (let j = j0; j <= j1; j++) {
      const ey = y0 + (j + 0.5) * this.dy - ay;
      const row = j * this.nx;
      for (let i = i0; i <= i1; i++) {
        const idx = row + i;
        if (!this.mask[idx]) {
          continue;
        }
        // Quick reject for simple single-interval columns already below zLow
        if (unbounded && (!hasExtra || !this.extra.has(idx)) && this.zHi[idx] <= zLow) {
          continue;
        }
        const ex = x0 + (i + 0.5) * this.dx - ax;
        let cutLo: number;
        let tipHigh: number;

        if (L2 < 1e-12) {
          // Plunge or vertical retract
          const d2 = ex * ex + ey * ey;
          if (d2 > R2) {
            continue;
          }
          cutLo = zLow + prof(d2);
          tipHigh = zHigh;
        } else if (Math.abs(dzSeg) < 1e-9) {
          // Level move
          const t = Math.max(0, Math.min(1, (ex * dxSeg + ey * dySeg) / L2));
          const qx = ex - t * dxSeg, qy = ey - t * dySeg;
          const d2 = qx * qx + qy * qy;
          if (d2 > R2) {
            continue;
          }
          cutLo = az + prof(d2);
          tipHigh = az;
        } else {
          // Sloped move: parameter range [t1, t2] where cutter overlaps cell
          const b = ex * dxSeg + ey * dySeg;
          const c = ex * ex + ey * ey;
          const disc = b * b - L2 * (c - R2);
          if (disc < 0) {
            continue;
          }
          const sq = Math.sqrt(disc);
          const t1 = Math.max(0, (b - sq) / L2);
          const t2 = Math.min(1, (b + sq) / L2);
          if (t1 > t2) {
            continue;
          }
          tipHigh = az + dzSeg * (dzSeg > 0 ? t2 : t1);
          if (shape == 0 && tanT == 0) {
            cutLo = az + dzSeg * (dzSeg > 0 ? t1 : t2);
          } else if (shape == 3 || tanT > 0) {
            let lo = t1, hi = t2;
            for (let n = 0; n < 24 && (hi - lo) * Lxy > this.cell * 0.02; n++) {
              const m1 = hi - 0.618034 * (hi - lo), m2 = lo + 0.618034 * (hi - lo);
              if (sweep(m1, ex, ey) < sweep(m2, ex, ey)) {
                hi = m2;
              } else {
                lo = m1;
              }
            }
            cutLo = Math.min(sweep((lo + hi) / 2, ex, ey), sweep(t1, ex, ey), sweep(t2, ex, ey));
          } else {
            const p2 = Math.max(0, c - b * b / L2);
            let a: number;
            if (shape == 1) {
              a = -dzSeg * Math.sqrt(Math.max(0, R2 - p2)) / Math.sqrt(L2 + dzSeg * dzSeg);
            } else {
              const r = -dzSeg / (k * Lxy);
              a = Math.abs(r) >= 1 ? (r > 0 ? Infinity : -Infinity) : r * Math.sqrt(p2) / Math.sqrt(1 - r * r);
            }
            const tStar = Math.max(t1, Math.min(t2, (a + b / Lxy) / Lxy));
            cutLo = Math.min(sweep(tStar, ex, ey), sweep(t1, ex, ey), sweep(t2, ex, ey));
          }
        }

        const cutHi = FL > 0 ? tipHigh + FL : Infinity;
        if (cutLo >= cutHi) {
          continue;
        }
        if (this.subtractInterval(idx, cutLo, cutHi)) {
          this.markCellDirty(i, j);
        }
      }
    }
  }

  /** Carves a move (linear or exact XY arc / helix) over fractional progress [t0, t1]. */
  carveMove(m: Move, t0 = 0, t1 = 1, moveIndex = -1) {
    // Never carve the initial rapid from wherever the machine happened to sit before the program
    // started (e.g. Z < 0 over stock), nor pure vertical upward rapid retracts.
    if (m.kind == MoveKind.Rapid) {
      if (moveIndex == 0) {
        return;
      }
      if (!m.arc && m.x0 == m.x1 && m.y0 == m.y1 && m.z1 >= m.z0) {
        return;
      }
    }
    const a = Math.max(0, Math.min(1, t0));
    const b = Math.max(a, Math.min(1, t1));
    if (b <= a && m.x0 == m.x1 && m.y0 == m.y1 && m.z0 == m.z1 && !m.arc) {
      return;
    }
    const za = m.z0 + (m.z1 - m.z0) * a;
    const zb = m.z0 + (m.z1 - m.z0) * b;
    if (Math.min(za, zb) >= this.stock.top) {
      return;
    }
    if (m.arc) {
      const {cx, cy, r, a0, sweep} = m.arc;
      const sa = a0 + sweep * a;
      const subSweep = sweep * (b - a);
      const tol = Math.min(0.02, this.cell * 0.25);
      const step = r > tol ? 2 * Math.acos(1 - tol / r) : Math.PI / 4;
      const n = Math.min(4096, Math.max(1, Math.ceil(Math.abs(subSweep) / step)));
      let px = cx + r * Math.cos(sa);
      let py = cy + r * Math.sin(sa);
      let pz = za;
      for (let i = 1; i <= n; i++) {
        const u = i / n;
        const ang = sa + subSweep * u;
        const qx = (i == n && b == 1) ? m.x1 : cx + r * Math.cos(ang);
        const qy = (i == n && b == 1) ? m.y1 : cy + r * Math.sin(ang);
        const qz = za + (zb - za) * u;
        this.carveSegment(px, py, pz, qx, qy, qz, m.tool);
        px = qx;
        py = qy;
        pz = qz;
      }
      return;
    }
    const ax = m.x0 + (m.x1 - m.x0) * a;
    const ay = m.y0 + (m.y1 - m.y0) * a;
    const bx = m.x0 + (m.x1 - m.x0) * b;
    const by = m.y0 + (m.y1 - m.y0) * b;
    this.carveSegment(ax, ay, za, bx, by, zb, m.tool);
  }

  private saveSnapshot(moveIndex: number, timeSec: number) {
    if (this.snapshots.has(moveIndex) || this.snapshots.size >= MAX_SNAPSHOTS) {
      return;
    }
    const extraCopy = new Map<number, number[]>();
    this.extra.forEach((v, k) => extraCopy.set(k, v.slice()));
    this.snapshots.set(moveIndex, {
      moveIndex,
      timeSec,
      zLo: new Float32Array(this.zLo),
      zHi: new Float32Array(this.zHi),
      extra: extraCopy,
    });
  }

  private restoreBestSnapshot(maxMoveIndex: number, maxTimeSec: number) {
    let best: DexelSnapshot | undefined;
    for (const snap of this.snapshots.values()) {
      if (snap.moveIndex <= maxMoveIndex && snap.timeSec <= maxTimeSec + 1e-9) {
        if (!best || snap.moveIndex > best.moveIndex) {
          best = snap;
        }
      }
    }
    if (!best) {
      this.reset();
      return;
    }
    this.zLo.set(best.zLo);
    this.zHi.set(best.zHi);
    this.extra.clear();
    best.extra.forEach((v, k) => this.extra.set(k, v.slice()));
    this.tileDirty.fill(1);
    this.currentMoveIndex = best.moveIndex;
    this.currentMoveT = 0;
    this.currentTimeSec = best.timeSec;
  }

  /** Steps forward incrementally (or restores nearest cached snapshot and replays forward) to `targetSec`. */
  stepToTime(targetSec: number): CutterPose {
    const clamped = Math.max(0, Math.min(this.totalTimeSec, targetSec));
    if (clamped < this.currentTimeSec - 1e-9) {
      this.restoreBestSnapshot(this.model.moves.length, clamped);
    }
    const moves = this.model.moves;
    const cum = this.jobTime.cumulative;
    while (this.currentMoveIndex < moves.length) {
      const idx = this.currentMoveIndex;
      const m = moves[idx];
      const mStart = idx > 0 ? cum[idx - 1] : 0;
      const mEnd = cum[idx];
      const mDur = mEnd - mStart;
      if (clamped <= 0 && mStart <= 0 && this.currentMoveIndex == 0 && this.currentMoveT == 0) {
        break;
      }
      if (mDur <= 1e-12) {
        if (clamped < mStart - 1e-9) {
          break;
        }
        if (this.currentMoveT < 1) {
          this.carveMove(m, this.currentMoveT, 1, idx);
        }
        this.currentMoveIndex++;
        this.currentMoveT = 0;
        if (this.opStartMoves.has(this.currentMoveIndex)) {
          this.saveSnapshot(this.currentMoveIndex, mEnd);
        }
        continue;
      }
      if (clamped >= mEnd - 1e-12) {
        this.carveMove(m, this.currentMoveT, 1, idx);
        this.currentMoveIndex++;
        this.currentMoveT = 0;
        this.currentTimeSec = mEnd;
        if (this.opStartMoves.has(this.currentMoveIndex)) {
          this.saveSnapshot(this.currentMoveIndex, mEnd);
        }
      } else {
        const tNext = Math.max(this.currentMoveT, Math.min(1, (clamped - mStart) / mDur));
        if (tNext > this.currentMoveT) {
          this.carveMove(m, this.currentMoveT, tNext, idx);
          this.currentMoveT = tNext;
        }
        this.currentTimeSec = clamped;
        break;
      }
    }
    if (this.currentMoveIndex >= moves.length) {
      this.currentTimeSec = this.totalTimeSec;
      this.currentMoveT = 0;
    }
    return this.getPose();
  }

  /** Current move index (0..moves.length) for monotonic live-run tracking. */
  get moveIndex(): number {
    return this.currentMoveIndex;
  }

  /** Current progress fraction [0, 1] within moves[moveIndex]. */
  get moveT(): number {
    return this.currentMoveT;
  }

  /**
   * Monotonically advances carving forward to `(targetMoveIndex, targetT)` without taking
   * snapshots or rewinding — used for passive live carving synced to a running machine ([R157]).
   */
  advanceToMoveFraction(targetMoveIndex: number, targetT: number): CutterPose {
    const moves = this.model.moves;
    const clampedIdx = Math.max(0, Math.min(moves.length, Math.floor(targetMoveIndex)));
    const clampedT = clampedIdx >= moves.length ? 0 : Math.max(0, Math.min(1, targetT));
    if (clampedIdx < this.currentMoveIndex || (clampedIdx == this.currentMoveIndex && clampedT <= this.currentMoveT + 1e-9)) {
      return this.getPose();
    }
    while (this.currentMoveIndex < clampedIdx) {
      const idx = this.currentMoveIndex;
      this.carveMove(moves[idx], this.currentMoveT, 1, idx);
      this.currentMoveIndex++;
      this.currentMoveT = 0;
      this.currentTimeSec = this.jobTime.cumulative[idx];
    }
    if (this.currentMoveIndex < moves.length && clampedT > this.currentMoveT) {
      const idx = this.currentMoveIndex;
      this.carveMove(moves[idx], this.currentMoveT, clampedT, idx);
      this.currentMoveT = clampedT;
      const mStart = idx > 0 ? this.jobTime.cumulative[idx - 1] : 0;
      const mEnd = this.jobTime.cumulative[idx];
      this.currentTimeSec = mStart + (mEnd - mStart) * clampedT;
    }
    if (this.currentMoveIndex >= moves.length) {
      this.currentTimeSec = this.totalTimeSec;
      this.currentMoveT = 0;
    }
    return this.getPose();
  }

  /** Steps cleanly to the exact start of `targetMoveIndex` (0..moves.length). */
  stepToMove(targetMoveIndex: number): CutterPose {
    const moves = this.model.moves;
    const target = Math.max(0, Math.min(moves.length, Math.floor(targetMoveIndex)));
    const targetTime = target > 0 ? this.jobTime.cumulative[target - 1] : 0;
    if (target < this.currentMoveIndex || (target == this.currentMoveIndex && this.currentMoveT > 0)) {
      this.restoreBestSnapshot(target, targetTime);
    }
    while (this.currentMoveIndex < target) {
      const m = moves[this.currentMoveIndex];
      this.carveMove(m, this.currentMoveT, 1, this.currentMoveIndex);
      this.currentMoveIndex++;
      this.currentMoveT = 0;
      const endSec = this.jobTime.cumulative[this.currentMoveIndex - 1];
      this.currentTimeSec = endSec;
      if (this.opStartMoves.has(this.currentMoveIndex)) {
        this.saveSnapshot(this.currentMoveIndex, endSec);
      }
    }
    this.currentTimeSec = targetTime;
    return this.getPose();
  }

  opStartTimeSec(opIndex: number): number {
    const op = this.model.operations[opIndex];
    if (!op || op.startMove <= 0) {
      return 0;
    }
    return this.jobTime.cumulative[op.startMove - 1] ?? 0;
  }

  opEndTimeSec(opIndex: number): number {
    const op = this.model.operations[opIndex];
    if (!op || op.endMove <= 0) {
      return 0;
    }
    return this.jobTime.cumulative[op.endMove - 1] ?? this.totalTimeSec;
  }

  currentOpIndex(): number {
    const ops = this.model.operations;
    if (ops.length <= 1) {
      return 0;
    }
    const idx = Math.min(this.currentMoveIndex, this.model.moves.length - 1);
    for (let i = ops.length - 1; i >= 0; i--) {
      if (idx >= ops[i].startMove) {
        return i;
      }
    }
    return 0;
  }

  /** Exact cutter pose, active tool, and G-code progress offset at the current simulation cursor. */
  getPose(): CutterPose {
    const moves = this.model.moves;
    const opIndex = this.currentOpIndex();
    if (moves.length == 0) {
      return {x: 0, y: 0, z: 0, tool: defaultTool(this.model), charOffset: -1, moveIndex: 0, moveT: 0, timeSec: 0, opIndex: 0};
    }
    if (this.currentMoveIndex >= moves.length) {
      const last = moves[moves.length - 1];
      return {
        x: last.x1, y: last.y1, z: last.z1, tool: last.tool,
        charOffset: this.model.length, moveIndex: moves.length, moveT: 0, timeSec: this.totalTimeSec, opIndex,
      };
    }
    const m = moves[this.currentMoveIndex];
    const t = this.currentMoveT;
    let x: number, y: number, z: number;
    if (m.arc) {
      const a = m.arc.a0 + m.arc.sweep * t;
      x = m.arc.cx + m.arc.r * Math.cos(a);
      y = m.arc.cy + m.arc.r * Math.sin(a);
      z = m.z0 + (m.z1 - m.z0) * t;
    } else {
      x = m.x0 + (m.x1 - m.x0) * t;
      y = m.y0 + (m.y1 - m.y0) * t;
      z = m.z0 + (m.z1 - m.z0) * t;
    }
    const charOffset = this.currentMoveIndex > 0 ? (moves[this.currentMoveIndex - 1].end ?? -1) : -1;
    return {
      x, y, z, tool: m.tool, charOffset,
      moveIndex: this.currentMoveIndex, moveT: t, timeSec: this.currentTimeSec, opIndex,
    };
  }

  /** Solid Z intervals [z0, z1] of grid column (i, j). */
  columnIntervals(i: number, j: number): [number, number][] {
    if (i < 0 || i >= this.nx || j < 0 || j >= this.ny) {
      return [];
    }
    const idx = j * this.nx + i;
    if (!this.mask[idx]) {
      return [];
    }
    const multi = this.extra.get(idx);
    if (multi) {
      const out: [number, number][] = [];
      for (let k = 0; k < multi.length; k += 2) {
        out.push([multi[k], multi[k + 1]]);
      }
      return out;
    }
    const lo = this.zLo[idx], hi = this.zHi[idx];
    return hi > lo + MIN_INTERVAL ? [[lo, hi]] : [];
  }

  /** Solid Z intervals [z0, z1] at world XY point (x, y). */
  columnIntervalsAt(x: number, y: number): [number, number][] {
    const i = Math.floor((x - this.stock.x0) / this.dx);
    const j = Math.floor((y - this.stock.y0) / this.dy);
    return this.columnIntervals(i, j);
  }

  /** Remaining solid stock volume (mm³). */
  remainingVolume(): number {
    let hSum = 0;
    const n = this.nx * this.ny;
    for (let idx = 0; idx < n; idx++) {
      if (!this.mask[idx]) {
        continue;
      }
      const multi = this.extra.get(idx);
      if (multi) {
        for (let k = 0; k < multi.length; k += 2) {
          hSum += multi[k + 1] - multi[k];
        }
      } else {
        const dh = this.zHi[idx] - this.zLo[idx];
        if (dh > MIN_INTERVAL) {
          hSum += dh;
        }
      }
    }
    return hSum * this.dx * this.dy;
  }

  private floorColor(depth: number, out: [number, number, number]) {
    const t = 0.15 + 0.85 * Math.min(1, Math.max(0, depth / this.maxDepth));
    const s = STOCK_COLORS.floorShallow, d = STOCK_COLORS.floorDeep;
    out[0] = s[0] + (d[0] - s[0]) * t;
    out[1] = s[1] + (d[1] - s[1]) * t;
    out[2] = s[2] + (d[2] - s[2]) * t;
  }

  /** Builds indexed Three.js BufferGeometry arrays for spatial tile (tx, ty). */
  buildTileMesh(tx: number, ty: number): DexelTileMesh {
    const ts = this.tileSize;
    const iStart = tx * ts;
    const iEnd = Math.min(this.nx, iStart + ts);
    const jStart = ty * ts;
    const jEnd = Math.min(this.ny, jStart + ts);
    const {x0, y0, top, bottom} = this.stock;
    const {dx, dy, nx, ny} = this;

    const pos: number[] = [];
    const nrm: number[] = [];
    const col: number[] = [];
    const idxOut: number[] = [];
    let vCount = 0;
    const tmpCol: [number, number, number] = [0, 0, 0];

    const pushQuad = (
      x0p: number, y0p: number, z0p: number,
      x1p: number, y1p: number, z1p: number,
      x2p: number, y2p: number, z2p: number,
      x3p: number, y3p: number, z3p: number,
      nxv: number, nyv: number, nzv: number,
      c: readonly [number, number, number]
    ) => {
      const base = vCount;
      vCount += 4;
      pos.push(x0p, y0p, z0p, x1p, y1p, z1p, x2p, y2p, z2p, x3p, y3p, z3p);
      nrm.push(nxv, nyv, nzv, nxv, nyv, nzv, nxv, nyv, nzv, nxv, nyv, nzv);
      col.push(c[0], c[1], c[2], c[0], c[1], c[2], c[0], c[1], c[2], c[0], c[1], c[2]);
      idxOut.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    const isSolidAt = (ci: number, cj: number, z: number): boolean => {
      if (ci < 0 || ci >= nx || cj < 0 || cj >= ny) {
        return false;
      }
      const k = cj * nx + ci;
      if (!this.mask[k]) {
        return false;
      }
      const m = this.extra.get(k);
      if (!m) {
        return z >= this.zLo[k] - EPS && z <= this.zHi[k] + EPS;
      }
      for (let p = 0; p < m.length; p += 2) {
        if (z >= m[p] - EPS && z <= m[p + 1] + EPS) {
          return true;
        }
      }
      return false;
    };

    const topZAt = (ci: number, cj: number, refZ: number): number | undefined => {
      if (ci < 0 || ci >= nx || cj < 0 || cj >= ny) {
        return undefined;
      }
      const k = cj * nx + ci;
      if (!this.mask[k]) {
        return undefined;
      }
      const m = this.extra.get(k);
      if (!m) {
        const lo = this.zLo[k], hi = this.zHi[k];
        return hi > lo + MIN_INTERVAL ? hi : undefined;
      }
      let best: number | undefined;
      let bestDist = Infinity;
      for (let p = 0; p < m.length; p += 2) {
        const z = m[p + 1];
        const d = Math.abs(z - refZ);
        if (d < bestDist) {
          bestDist = d;
          best = z;
        }
      }
      return best;
    };

    const maxSlopeStep = 2.5 * Math.max(dx, dy);

    const emitTopCap = (
      xL: number, xR: number, yB: number, yT: number, z: number, ci = -1, cj = -1
    ) => {
      let c: readonly [number, number, number];
      if (top - z < 1e-3) {
        c = STOCK_COLORS.top;
      } else {
        this.floorColor(top - z, tmpCol);
        c = tmpCol;
      }
      let nxv = 0, nyv = 0, nzv = 1;
      if (ci >= 0 && top - z >= 1e-3) {
        const zL = topZAt(ci - 1, cj, z);
        const zR = topZAt(ci + 1, cj, z);
        const zB = topZAt(ci, cj - 1, z);
        const zT = topZAt(ci, cj + 1, z);
        const okL = zL != undefined && Math.abs(zL - z) <= maxSlopeStep;
        const okR = zR != undefined && Math.abs(zR - z) <= maxSlopeStep;
        const okB = zB != undefined && Math.abs(zB - z) <= maxSlopeStep;
        const okT = zT != undefined && Math.abs(zT - z) <= maxSlopeStep;
        const dzdx = okL && okR ? (zR! - zL!) / (2 * dx)
            : okR ? (zR! - z) / dx
            : okL ? (z - zL!) / dx : 0;
        const dzdy = okB && okT ? (zT! - zB!) / (2 * dy)
            : okT ? (zT! - z) / dy
            : okB ? (z - zB!) / dy : 0;
        if (Math.abs(dzdx) > 0.02 || Math.abs(dzdy) > 0.02) {
          const inv = 1 / Math.hypot(dzdx, dzdy, 1);
          nxv = -dzdx * inv;
          nyv = -dzdy * inv;
          nzv = inv;
        }
      }
      pushQuad(xL, yB, z, xR, yB, z, xR, yT, z, xL, yT, z, nxv, nyv, nzv, c);
    };

    const emitBottomCap = (xL: number, xR: number, yB: number, yT: number, z: number) => {
      const c = z <= bottom + 1e-3 ? STOCK_COLORS.side : STOCK_COLORS.wall;
      pushQuad(xL, yB, z, xL, yT, z, xR, yT, z, xR, yB, z, 0, 0, -1, c);
    };

    /** Outward 2D Sobel normal at column (ci, cj) and height zMid so curved walls shade smoothly. */
    const wallNormal = (ci: number, cj: number, zMid: number, dir: 0 | 1 | 2 | 3): [number, number] => {
      const sMM = isSolidAt(ci - 1, cj - 1, zMid) ? 0 : 1;
      const s0M = isSolidAt(ci, cj - 1, zMid) ? 0 : 1;
      const sPM = isSolidAt(ci + 1, cj - 1, zMid) ? 0 : 1;
      const sM0 = isSolidAt(ci - 1, cj, zMid) ? 0 : 1;
      const sP0 = isSolidAt(ci + 1, cj, zMid) ? 0 : 1;
      const sMP = isSolidAt(ci - 1, cj + 1, zMid) ? 0 : 1;
      const s0P = isSolidAt(ci, cj + 1, zMid) ? 0 : 1;
      const sPP = isSolidAt(ci + 1, cj + 1, zMid) ? 0 : 1;
      const gx = (sPM + 2 * sP0 + sPP) - (sMM + 2 * sM0 + sMP);
      const gy = (sMP + 2 * s0P + sPP) - (sMM + 2 * s0M + sPM);
      const ax = dir == 0 ? 1 : dir == 1 ? -1 : 0;
      const ay = dir == 2 ? 1 : dir == 3 ? -1 : 0;
      const mag = Math.hypot(gx, gy);
      if (mag > 1e-3 && gx * ax + gy * ay > 0) {
        return [gx / mag, gy / mag];
      }
      return [ax, ay];
    };

    const emitWall = (
      dir: 0 | 1 | 2 | 3, ci: number, cj: number,
      xL: number, xR: number, yB: number, yT: number,
      e0: number, e1: number, c: readonly [number, number, number]
    ) => {
      if (e1 - e0 <= EPS) {
        return;
      }
      const [wnx, wny] = wallNormal(ci, cj, 0.5 * (e0 + e1), dir);
      if (dir == 0) {       // +X
        pushQuad(xR, yB, e0, xR, yT, e0, xR, yT, e1, xR, yB, e1, wnx, wny, 0, c);
      } else if (dir == 1) { // -X
        pushQuad(xL, yT, e0, xL, yB, e0, xL, yB, e1, xL, yT, e1, wnx, wny, 0, c);
      } else if (dir == 2) { // +Y
        pushQuad(xR, yT, e0, xL, yT, e0, xL, yT, e1, xR, yT, e1, wnx, wny, 0, c);
      } else {               // -Y
        pushQuad(xL, yB, e0, xR, yB, e0, xR, yB, e1, xL, yB, e1, wnx, wny, 0, c);
      }
    };

    const emitSideAgainstNeighbor = (
      dir: 0 | 1 | 2 | 3, ci: number, cj: number, ni: number, nj: number,
      xL: number, xR: number, yB: number, yT: number, a0: number, a1: number
    ) => {
      if (ni < 0 || ni >= nx || nj < 0 || nj >= ny) {
        emitWall(dir, ci, cj, xL, xR, yB, yT, a0, a1, STOCK_COLORS.side);
        return;
      }
      const nIdx = nj * nx + ni;
      if (!this.mask[nIdx]) {
        emitWall(dir, ci, cj, xL, xR, yB, yT, a0, a1, STOCK_COLORS.side);
        return;
      }
      const nMulti = this.extra.get(nIdx);
      if (!nMulti) {
        const b0 = this.zLo[nIdx], b1 = this.zHi[nIdx];
        if (b1 <= b0 + MIN_INTERVAL || b1 <= a0 + EPS || b0 >= a1 - EPS) {
          emitWall(dir, ci, cj, xL, xR, yB, yT, a0, a1, STOCK_COLORS.wall);
        } else {
          if (b0 > a0 + EPS) {
            emitWall(dir, ci, cj, xL, xR, yB, yT, a0, Math.min(a1, b0), STOCK_COLORS.wall);
          }
          if (b1 < a1 - EPS) {
            emitWall(dir, ci, cj, xL, xR, yB, yT, Math.max(a0, b1), a1, STOCK_COLORS.wall);
          }
        }
        return;
      }
      let cur = a0;
      for (let k = 0; k < nMulti.length; k += 2) {
        const b0 = nMulti[k], b1 = nMulti[k + 1];
        if (b1 <= cur + EPS) {
          continue;
        }
        if (b0 >= a1 - EPS) {
          break;
        }
        if (b0 > cur + EPS) {
          emitWall(dir, ci, cj, xL, xR, yB, yT, cur, Math.min(a1, b0), STOCK_COLORS.wall);
        }
        cur = Math.max(cur, b1);
        if (cur >= a1 - EPS) {
          return;
        }
      }
      if (cur < a1 - EPS) {
        emitWall(dir, ci, cj, xL, xR, yB, yT, cur, a1, STOCK_COLORS.wall);
      }
    };

    // 1. Top and bottom caps with 1D X-row merging for flat single-interval runs
    for (let j = jStart; j < jEnd; j++) {
      const yB = y0 + j * dy;
      const yT = yB + dy;
      const row = j * nx;

      // Top caps
      let i = iStart;
      while (i < iEnd) {
        const idx = row + i;
        if (!this.mask[idx]) {
          i++;
          continue;
        }
        const multi = this.extra.get(idx);
        if (multi) {
          const xL = x0 + i * dx, xR = xL + dx;
          for (let k = 0; k < multi.length; k += 2) {
            emitTopCap(xL, xR, yB, yT, multi[k + 1], i, j);
          }
          i++;
          continue;
        }
        const lo = this.zLo[idx], hi = this.zHi[idx];
        if (hi <= lo + MIN_INTERVAL) {
          i++;
          continue;
        }
        const runStart = i;
        i++;
        while (i < iEnd) {
          const nIdx = row + i;
          if (!this.mask[nIdx] || this.extra.has(nIdx)) {
            break;
          }
          const nLo = this.zLo[nIdx], nHi = this.zHi[nIdx];
          if (nHi <= nLo + MIN_INTERVAL || Math.abs(nHi - hi) > EPS) {
            break;
          }
          i++;
        }
        emitTopCap(x0 + runStart * dx, x0 + i * dx, yB, yT, hi, i - runStart == 1 ? runStart : -1, j);
      }

      // Bottom caps & undercut ceilings
      i = iStart;
      while (i < iEnd) {
        const idx = row + i;
        if (!this.mask[idx]) {
          i++;
          continue;
        }
        const multi = this.extra.get(idx);
        if (multi) {
          const xL = x0 + i * dx, xR = xL + dx;
          for (let k = 0; k < multi.length; k += 2) {
            emitBottomCap(xL, xR, yB, yT, multi[k]);
          }
          i++;
          continue;
        }
        const lo = this.zLo[idx], hi = this.zHi[idx];
        if (hi <= lo + MIN_INTERVAL) {
          i++;
          continue;
        }
        const runStart = i;
        i++;
        while (i < iEnd) {
          const nIdx = row + i;
          if (!this.mask[nIdx] || this.extra.has(nIdx)) {
            break;
          }
          const nLo = this.zLo[nIdx], nHi = this.zHi[nIdx];
          if (nHi <= nLo + MIN_INTERVAL || Math.abs(nLo - lo) > EPS) {
            break;
          }
          i++;
        }
        emitBottomCap(x0 + runStart * dx, x0 + i * dx, yB, yT, lo);
      }

      // 2. Vertical walls against 4-neighbors
      for (let c = iStart; c < iEnd; c++) {
        const idx = row + c;
        if (!this.mask[idx]) {
          continue;
        }
        const xL = x0 + c * dx, xR = xL + dx;
        const multi = this.extra.get(idx);
        if (multi) {
          for (let k = 0; k < multi.length; k += 2) {
            const a0 = multi[k], a1 = multi[k + 1];
            emitSideAgainstNeighbor(0, c, j, c + 1, j, xL, xR, yB, yT, a0, a1);
            emitSideAgainstNeighbor(1, c, j, c - 1, j, xL, xR, yB, yT, a0, a1);
            emitSideAgainstNeighbor(2, c, j, c, j + 1, xL, xR, yB, yT, a0, a1);
            emitSideAgainstNeighbor(3, c, j, c, j - 1, xL, xR, yB, yT, a0, a1);
          }
        } else {
          const a0 = this.zLo[idx], a1 = this.zHi[idx];
          if (a1 <= a0 + MIN_INTERVAL) {
            continue;
          }
          emitSideAgainstNeighbor(0, c, j, c + 1, j, xL, xR, yB, yT, a0, a1);
          emitSideAgainstNeighbor(1, c, j, c - 1, j, xL, xR, yB, yT, a0, a1);
          emitSideAgainstNeighbor(2, c, j, c, j + 1, xL, xR, yB, yT, a0, a1);
          emitSideAgainstNeighbor(3, c, j, c, j - 1, xL, xR, yB, yT, a0, a1);
        }
      }
    }

    return {
      tileIndex: ty * this.txCount + tx,
      positions: new Float32Array(pos),
      normals: new Float32Array(nrm),
      colors: new Float32Array(col),
      index: new Uint32Array(idxOut),
    };
  }

  /** Re-meshes every dirty tile and clears dirty flags. */
  flushDirtyTiles(): DexelTileMesh[] {
    const out: DexelTileMesh[] = [];
    for (let ty = 0; ty < this.tyCount; ty++) {
      const row = ty * this.txCount;
      for (let tx = 0; tx < this.txCount; tx++) {
        const k = row + tx;
        if (this.tileDirty[k]) {
          this.tileDirty[k] = 0;
          out.push(this.buildTileMesh(tx, ty));
        }
      }
    }
    return out;
  }
}
