import {GCodeModel, hasNarrowNeck, MoveKind, shankDiameterOf} from './gcodeModel';
import {SimIssue, STOCK_COLORS, StockBox, stockBottomAt, StockMesh, stockTopAt, stockVolume} from './stockBox';
import {MAX_GRID_CELL, MAX_GRID_CELLS} from './simMethod';
import {buildMoveLoads, DEFAULT_MATERIAL, Material} from './cutLoad';
import {DEFAULT_RAPID, moveTime, RapidRates} from './jobTime';

/**
 * Height-grid ("Z-buffer") simulation for 3D work such as reliefs: the stock top is a grid of
 * heights, and every move lowers the cells under it to the lowest point the tool reaches there.
 * The tool shape (flat, ball, V) enters as the height of the cutting surface at a distance d
 * from the tool axis; for sloped moves the lowest point along the move is found per cell.
 * Detail is limited to the cell size, so vertical walls show small steps.
 *
 * Flute length: a cell is lowered only when its surface is within the flute length of the tip
 * (the cell height at most the highest tip Z over the cell plus the flute length). A cell higher
 * than that within the shank's reach is a shank hit, reported per segment; the shank never cuts.
 * Undercuts (Woodruff cutters) cannot be shown: a grid has one height per point.
 *
 * Tapered tools: beyond the tip shape the cutting surface rises along the taper (a cone tangent to
 * the ball or corner radius), up to the flute length or the depth of the move.
 */

/** The shank's reach is this much narrower than the shank (mm); see stockSim.ts. */
const SHANK_CLEARANCE = 0.02;

export interface GridInput {
  x0: number, y0: number
  nx: number, ny: number
  cell: number
  top: number, bottom: number
  /** Straight segments, 6 floats each (x0, y0, z0, x1, y1, z1). */
  segs: Float32Array
  /** Per segment: tool radius, shape (0 flat, 1 ball, 2 V, 3 bull), and for V 1/tan(half angle), for bull the corner radius. */
  tools: Float32Array
  /** Per segment, when given: flute length (0 for none), shank radius (what the shank reaches) and
   *  tan(taper) of tapered tools (0 for straight sides). */
  flutes?: Float32Array
  colors: { top: number[], side: number[], wall: number[], floorShallow: number[], floorDeep: number[] }
  /** Round stock: a cylinder of this radius around (cx, cy); 0 for a box. */
  radius?: number
  /** Tube: radius of the hole (0 for none). */
  innerRadius?: number
  cx?: number
  cy?: number
  /** Cutting load ([R160]): per segment the index of its move, per move its duration (s), and per
   *  segment 1 for a narrow-neck (undercut) tool. Without them no loads are recorded. */
  segMove?: Int32Array
  moveSec?: Float32Array
  neck?: Uint8Array
  /** In-process stock ([R198]): the starting height of every grid point (`nx * ny`, clamped to
   *  `bottom`…`top`); without it every point starts at `top`. */
  start?: Float32Array
  /** In-process stock ([R209]): the lower surface of the material under every grid point (`nx * ny`,
   *  at most its `start` height); cuts stop there, and the mesh's underside and sides follow it.
   *  Without it the material reaches down to `bottom`. */
  floor?: Float32Array
}

export interface GridOutput {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  index: Uint32Array
  volume: number
  maxDepth: number
  /** Per segment: 1 when its shank passed through stock above the flutes. */
  shankHits: Uint8Array
  /** Per segment: 1 when it removed material. */
  segCut?: Uint8Array
  /** With segMove / moveSec: per move the removed volume (mm³) and the deepest cell drop (mm). */
  moveVolume?: Float64Array
  moveDepth?: Float32Array
  /** With `start`: the volume of the starting material (mm³, same sampling as `volume`). */
  startVolume?: number
}

/** Grid cell size (mm) for a stock block: as fine as MAX_GRID_CELLS allows, but not finer than 0.05 mm. */
export function gridCellSize(stock: StockBox): number {
  const area = (stock.x1 - stock.x0) * (stock.y1 - stock.y0);
  return Math.min(MAX_GRID_CELL, Math.max(0.05, Math.sqrt(area / MAX_GRID_CELLS)));
}

/** Grid points of a height grid over `stock`: `nx * ny` points `(x0 + i·cell, y0 + j·cell)`. */
export function gridDims(stock: StockBox, cell = gridCellSize(stock)): { cell: number, nx: number, ny: number } {
  return {
    cell,
    nx: Math.max(2, Math.round((stock.x1 - stock.x0) / cell) + 1),
    ny: Math.max(2, Math.round((stock.y1 - stock.y0) / cell) + 1),
  };
}

/** Turns the model's moves into straight segments with their tools, plus warnings. */
export function buildGridInput(model: GCodeModel, stock: StockBox, cell = gridCellSize(stock)) {
  const segs: number[] = [];
  const tools: number[] = [];
  const flutes: number[] = [];
  const segMoves: number[] = [];  // per segment: index of its move in model.moves
  const neck: number[] = [];      // per segment: 1 for a narrow-neck (undercut) tool
  const warnings: string[] = [];
  const undercut = new Set<string>();  // narrow-neck tools that cut: the grid cannot show their undercut
  let rapidCuts = 0;
  const rapidMoves = new Set<number>();  // rapids below the stock top
  let minZ = Infinity;
  const tol = Math.min(0.01, cell / 4);
  model.moves.forEach((m, moveIndex) => {
    if (Math.min(m.z0, m.z1) >= stock.top) {
      return;
    }
    minZ = Math.min(minZ, m.z0, m.z1);
    const sideways = !!m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6;
    if (m.kind == MoveKind.Rapid && (sideways || m.z1 < m.z0)) {
      rapidCuts++;
      rapidMoves.add(moveIndex);
    }
    const t = m.tool;
    const shape = t.shape == 'ball' ? 1 : t.shape == 'v' ? 2 : t.shape == 'bull' ? 3 : 0;
    const k = shape == 2 ? 1 / Math.tan(Math.max(1, Math.min(179, t.angle)) * Math.PI / 360)
        : shape == 3 ? Math.min(t.cornerRadius ?? 0, t.diameter / 2) : 0;
    const fl = t.fluteLength ?? 0;
    const shankR = fl > 0 ? Math.max(0, shankDiameterOf(t) / 2 - SHANK_CLEARANCE) : 0;
    const tanTaper = t.taper && shape != 2 ? Math.tan(t.taper * Math.PI / 180) : 0;
    const narrow = hasNarrowNeck(t) ? 1 : 0;
    if (narrow && m.kind != MoveKind.Rapid) {
      undercut.add(t.number != undefined ? `T${t.number}` : 'the tool');
    }
    const push = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
      segs.push(ax, ay, az, bx, by, bz);
      tools.push(t.diameter / 2, shape, k);
      flutes.push(fl, shankR, tanTaper);
      segMoves.push(moveIndex);
      neck.push(narrow);
    };
    if (m.arc) {
      const {cx, cy, r, a0, sweep} = m.arc;
      const step = r > tol ? 2 * Math.acos(1 - tol / r) : Math.PI / 4;
      const n = Math.min(10000, Math.max(1, Math.ceil(Math.abs(sweep) / step)));
      let px = m.x0, py = m.y0, pz = m.z0;
      for (let i = 1; i <= n; i++) {
        const a = a0 + sweep * i / n;
        const qx = i == n ? m.x1 : cx + r * Math.cos(a);
        const qy = i == n ? m.y1 : cy + r * Math.sin(a);
        const qz = m.z0 + (m.z1 - m.z0) * i / n;
        push(px, py, pz, qx, qy, qz);
        px = qx;
        py = qy;
        pz = qz;
      }
    } else {
      push(m.x0, m.y0, m.z0, m.x1, m.y1, m.z1);
    }
  });
  // with in-process stock, a rapid below the top is a problem only where it removes material: counted
  // after the simulation ([R211])
  if (rapidCuts > 0 && !stock.startTop) {
    warnings.push(rapidWarning(rapidCuts));
  }
  if (minZ < stock.bottom - 1e-3) {
    warnings.push(`Cuts go ${(stock.bottom - minZ).toFixed(2)} mm below the bottom of the stock`);
  }
  const {nx, ny} = gridDims(stock, cell);
  const input: GridInput = {
    x0: stock.x0, y0: stock.y0, nx, ny, cell, top: stock.top, bottom: stock.bottom,
    radius: stock.round ? (stock.x1 - stock.x0) / 2 : 0, cx: (stock.x0 + stock.x1) / 2, cy: (stock.y0 + stock.y1) / 2,
    innerRadius: stock.round ? (stock.inner ?? 0) / 2 : 0,
    segs: new Float32Array(segs), tools: new Float32Array(tools), flutes: new Float32Array(flutes),
    segMove: new Int32Array(segMoves), neck: new Uint8Array(neck),
    ...(stock.startTop ? startGrid(stock, nx, ny, cell) : {}),
    colors: {
      top: STOCK_COLORS.top, side: STOCK_COLORS.side, wall: STOCK_COLORS.wall,
      floorShallow: STOCK_COLORS.floorShallow, floorDeep: STOCK_COLORS.floorDeep
    },
  };
  const issues: SimIssue[] = [...undercut].map(tool => ({message: `3D simulation does not show the undercut cut by ${tool}`, lines: []}));
  return {input, warnings, segMoves, issues, rapidMoves};
}

const rapidWarning = (n: number) => `${n} rapid move${n > 1 ? 's' : ''} (G0) cut into the stock`;

/** The stock's starting heights ([R198]) sampled at the grid points of a grid over `stock`. */
function startHeights(stock: StockBox, nx: number, ny: number, cell: number): Float32Array {
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      out[j * nx + i] = stockTopAt(stock, stock.x0 + i * cell, stock.y0 + j * cell);
    }
  }
  return out;
}

/**
 * The starting heights and, with `startBottom`, the lower surface under them ([R209]). A point with no
 * material next to one with material starts at that neighbour's lowest floor (top and floor alike),
 * so that the mesh closes along the solid's outline instead of dropping to the stock bottom.
 */
function startGrid(stock: StockBox, nx: number, ny: number, cell: number): { start: Float32Array, floor?: Float32Array } {
  const start = startHeights(stock, nx, ny, cell);
  if (!stock.startBottom) {
    return {start};
  }
  const floor = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const q = j * nx + i;
      floor[q] = Math.min(stockBottomAt(stock, stock.x0 + i * cell, stock.y0 + j * cell), start[q]);
    }
  }
  const has = (q: number) => start[q] > floor[q] + 1e-6;
  const fix: [number, number][] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (has(j * nx + i)) {
        continue;
      }
      let z = Infinity;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(ny - 1, j + 1); jj++) {
        for (let ii = Math.max(0, i - 1); ii <= Math.min(nx - 1, i + 1); ii++) {
          if (has(jj * nx + ii)) {
            z = Math.min(z, floor[jj * nx + ii]);
          }
        }
      }
      if (z < Infinity) {
        fix.push([j * nx + i, z]);
      }
    }
  }
  for (const [q, z] of fix) {
    start[q] = floor[q] = z;
  }
  return {start, floor};
}

/**
 * The simulation proper. Must stay self-contained (no references outside its body): it is also
 * run in a Web Worker created from its source text.
 */
export function computeHeightGrid(inp: GridInput, onProgress?: (fraction: number) => void): GridOutput {
  const {x0, y0, nx, ny, cell, top, bottom, segs, tools, flutes, colors: pal} = inp;
  const h = inp.start && inp.start.length == nx * ny ? Float32Array.from(inp.start) : new Float32Array(nx * ny).fill(top);
  // the lower surface of the material under each point: cuts stop there ([R209])
  const fl = inp.floor && inp.floor.length == nx * ny ? inp.floor : undefined;
  const hits = new Uint8Array(segs.length / 6);
  const segCut = new Uint8Array(segs.length / 6);

  // cutting load ([R160]): the volume each move removes (the drop of the cells it lowers) and its
  // deepest drop
  const segMove = inp.segMove, moveSec = inp.moveSec, neck = inp.neck;
  const track = !!segMove && !!moveSec && segMove.length == segs.length / 6;
  const nCells = nx * ny;
  const moveVolume = track ? new Float64Array(moveSec!.length) : undefined;
  const moveDepth = track ? new Float32Array(moveSec!.length) : undefined;
  // round stock: only cells inside the outline count
  let inStock: Uint8Array | undefined;
  if (track && (inp.radius || 0) > 0) {
    const r = inp.radius!, ri = Math.min(inp.innerRadius || 0, r * 0.999), ccx = inp.cx || 0, ccy = inp.cy || 0;
    inStock = new Uint8Array(nCells);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const d = Math.hypot(x0 + i * cell - ccx, y0 + j * cell - ccy);
        inStock[j * nx + i] = d <= r && d >= ri ? 1 : 0;
      }
    }
  }
  // narrow-neck tools: the band removed under the surface (an undercut), per cell, made on first use
  let uLo: Float32Array | undefined, uHi: Float32Array | undefined;

  // height of the cutting surface above the tool tip at squared distance d2 from the axis
  // (bull nose: flat out to R - k, then a quarter circle of radius k)
  const profile = (shape: number, R: number, k: number, d2: number) => {
    if (shape == 1) {
      return R - Math.sqrt(Math.max(0, R * R - d2));
    }
    if (shape == 2) {
      return Math.sqrt(d2) * k;
    }
    if (shape == 3) {
      const e = Math.sqrt(d2) - (R - k);
      return e <= 0 ? 0 : k - Math.sqrt(Math.max(0, k * k - e * e));
    }
    return 0;
  };

  const nseg = segs.length / 6;
  const progressStep = Math.max(1, Math.ceil(nseg / 50));
  for (let s = 0; s < nseg; s++) {
    if (onProgress && s % progressStep == 0) {
      onProgress(s / nseg);
    }
    const ax = segs[6 * s], ay = segs[6 * s + 1], az = segs[6 * s + 2];
    const bx = segs[6 * s + 3], by = segs[6 * s + 4], bz = segs[6 * s + 5];
    const R = tools[3 * s], shape = tools[3 * s + 1], k = tools[3 * s + 2];
    const FL = flutes ? flutes[3 * s] : 0, SR = flutes ? flutes[3 * s + 1] : 0;
    const tanT = flutes ? flutes[3 * s + 2] : 0;
    const zLow = Math.min(az, bz), zHigh = Math.max(az, bz);
    if (zLow >= top || R <= 0) {
      continue;
    }
    // tapered sides: the cone starts where it is tangent to the tip shape (dT, hT) and cuts out to
    // radius Rc, at the flute length or at the stock top, whichever is lower
    let dT = R, hT = 0, Rc = R;
    if (tanT > 0) {
      const cosT = 1 / Math.sqrt(1 + tanT * tanT), sinT = tanT * cosT;
      if (shape == 1) {
        dT = R * cosT;
        hT = R * (1 - sinT);
      } else if (shape == 3) {
        dT = R - k + k * cosT;
        hT = k * (1 - sinT);
      }
      const height = FL > 0 ? Math.min(FL, top - zLow) : top - zLow;
      Rc = Math.max(R, dT + Math.max(0, height - hT) * tanT);
    }
    const R2 = Rc * Rc, SR2 = SR * SR, reach = Math.max(Rc, FL > 0 ? SR : 0), dT2 = dT * dT;
    // height of the cutting surface above the tip at squared distance d2 (at most R2) from the axis
    const prof = (d2: number) => tanT > 0 && d2 > dT2 ? hT + (Math.sqrt(d2) - dT) / tanT
        : profile(shape, R, k, Math.min(R * R, d2));
    const dx = bx - ax, dy = by - ay, dz = bz - az, L2 = dx * dx + dy * dy;
    // height of the tool's cutting surface over the cell (ex, ey from the start) with the tip at t
    const sweep = (t: number, ex: number, ey: number) => {
      const qx = ex - t * dx, qy = ey - t * dy;
      return az + dz * t + prof(Math.min(R2, qx * qx + qy * qy));
    };
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx) - reach - x0) / cell));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx) + reach - x0) / cell));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by) - reach - y0) / cell));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by) + reach - y0) / cell));
    let sv = 0, sd = 0;  // volume removed by this segment (in cell heights) and its deepest drop
    for (let j = j0; j <= j1; j++) {
      const ey = y0 + j * cell - ay;
      const row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const idx = row + i;
        if (h[idx] <= zLow) {
          continue;  // already at least as deep as this move can go
        }
        const ex = x0 + i * cell - ax;
        if (FL > 0 && !hits[s] && h[idx] > zHigh + FL + 1e-3) {
          // the shank passes here if the cell is within its reach of the move's path
          const t = L2 < 1e-12 ? 0 : Math.max(0, Math.min(1, (ex * dx + ey * dy) / L2));
          const qx = ex - t * dx, qy = ey - t * dy;
          if (qx * qx + qy * qy <= SR2) {
            hits[s] = 1;
          }
        }
        let z: number;
        let tipHigh: number;  // highest tip Z while the cutter is over the cell
        if (L2 < 1e-12) {  // plunge or retract
          const d2 = ex * ex + ey * ey;
          if (d2 > R2) {
            continue;
          }
          z = zLow + prof(d2);
          tipHigh = zHigh;
        } else if (Math.abs(dz) < 1e-9) {  // level move: lowest at the closest point
          const t = Math.max(0, Math.min(1, (ex * dx + ey * dy) / L2));
          const qx = ex - t * dx, qy = ey - t * dy;
          const d2 = qx * qx + qy * qy;
          if (d2 > R2) {
            continue;
          }
          z = az + prof(d2);
          tipHigh = az;
        } else {  // sloped move: the part of the move within reach of the cell is [t1, t2]
          const b = ex * dx + ey * dy, c = ex * ex + ey * ey;
          const disc = b * b - L2 * (c - R2);
          if (disc < 0) {
            continue;
          }
          const sq = Math.sqrt(disc);
          const t1 = Math.max(0, (b - sq) / L2), t2 = Math.min(1, (b + sq) / L2);
          if (t1 > t2) {
            continue;
          }
          tipHigh = az + dz * (dz > 0 ? t2 : t1);
          if (shape == 0 && tanT == 0) {
            z = az + dz * (dz > 0 ? t1 : t2);
          } else if (shape == 3 || tanT > 0) {
            // bull nose and tapered tools: the height over the cell is convex in t (a convex,
            // non-decreasing profile of a convex distance), so a golden-section search finds the minimum
            let lo = t1, hi = t2;
            for (let n = 0; n < 40 && (hi - lo) * Math.sqrt(L2) > cell * 0.01; n++) {
              const m1 = hi - 0.618034 * (hi - lo), m2 = lo + 0.618034 * (hi - lo);
              if (sweep(m1, ex, ey) < sweep(m2, ex, ey)) {
                hi = m2;
              } else {
                lo = m1;
              }
            }
            z = Math.min(sweep((lo + hi) / 2, ex, ey), sweep(t1, ex, ey), sweep(t2, ex, ey));
          } else {
            // The height over the cell is convex in t, so its minimum is the stationary point,
            // clamped to [t1, t2]. Writing the offset from the cell as a (along the move) and p
            // (perpendicular, constant), the stationary point has a closed form for both shapes.
            const Lxy = Math.sqrt(L2);
            const p2 = Math.max(0, c - b * b / L2);
            let a: number;
            if (shape == 1) {  // ball: dz * sqrt(R^2 - p^2 - a^2) = -Lxy * a
              a = -dz * Math.sqrt(Math.max(0, R2 - p2)) / Math.sqrt(L2 + dz * dz);
            } else {           // V: dz + k * Lxy * a / sqrt(a^2 + p^2) = 0
              const r = -dz / (k * Lxy);
              a = Math.abs(r) >= 1 ? (r > 0 ? Infinity : -Infinity) : r * Math.sqrt(p2) / Math.sqrt(1 - r * r);
            }
            const tStar = Math.max(t1, Math.min(t2, (a + b / Lxy) / Lxy));
            z = Math.min(sweep(tStar, ex, ey), sweep(t1, ex, ey), sweep(t2, ex, ey));
          }
        }
        if (FL > 0 && h[idx] > tipHigh + FL + 1e-6) {
          // the surface is above the flutes: only the shank reaches it, and it does not cut. A
          // narrow-neck tool cuts an undercut there: counted for the load, not shown ([R162])
          if (track && neck && neck[s] && (!inStock || inStock[idx])) {
            const hiB = tipHigh + FL, loB = z < (fl ? fl[idx] : bottom) ? (fl ? fl[idx] : bottom) : z;
            if (hiB > loB) {
              if (!uLo || !uHi) {
                uLo = new Float32Array(nCells).fill(Infinity);
                uHi = new Float32Array(nCells).fill(-Infinity);
              }
              const a = uLo[idx], b = uHi[idx];
              const ov = Math.min(hiB, b) - Math.max(loB, a);
              sv += hiB - loB - (ov > 0 ? ov : 0);
              if (loB < a) {
                uLo[idx] = loB;
              }
              if (hiB > b) {
                uHi[idx] = hiB;
              }
            }
          }
          continue;
        }
        if (z < h[idx]) {
          const zMin = fl ? fl[idx] : bottom;
          const nz = z < zMin ? zMin : z;
          if (track && nz < h[idx] && (!inStock || inStock[idx])) {
            const dh = h[idx] - nz;
            sv += dh;
            if (dh > sd) {
              sd = dh;
            }
          }
          if (nz < h[idx] - 1e-6) {
            segCut[s] = 1;
          }
          h[idx] = nz;
        }
      }
    }
    if (track && sv > 0) {
      const mv = segMove![s];
      moveVolume![mv] += sv * cell * cell;
      if (sd > moveDepth![mv]) {
        moveDepth![mv] = sd;
      }
    }
  }
  const loads: { moveVolume?: Float64Array, moveDepth?: Float32Array } = track ? {moveVolume, moveDepth} : {};

  // ---- mesh: top surface (smooth normals), sides, bottom
  const rad = inp.radius || 0, rcx = inp.cx || 0, rcy = inp.cy || 0;
  const irad = rad > 0 ? Math.min(inp.innerRadius || 0, rad * 0.999) : 0;
  const inside = (i: number, j: number) => {
    if (rad <= 0) {
      return true;
    }
    const d = Math.hypot(x0 + i * cell - rcx, y0 + j * cell - rcy);
    return d <= rad && d >= irad;
  };
  let maxDepth = 0, volume = 0, startVolume = 0;
  const start = inp.start && inp.start.length == nx * ny ? inp.start : undefined;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (inside(i, j)) {
        const q = j * nx + i;
        maxDepth = Math.max(maxDepth, top - h[q]);
        volume += h[q] - (fl ? fl[q] : bottom);
        if (start) {
          startVolume += start[q] - (fl ? fl[q] : bottom);
        }
      }
    }
  }
  volume *= cell * cell;
  if (start) {
    (loads as { startVolume?: number }).startVolume = startVolume * cell * cell;
  }
  // round stock: the rim is a polygon of nRim points
  const nRim = rad > 0 ? Math.max(64, Math.min(4096, Math.ceil(2 * Math.PI * rad / cell))) : 0;
  const nTop = nx * ny;
  const nSide = rad > 0 ? 6 * nRim + 1 : 2 * (2 * nx + 2 * ny) + 4;
  const nVert = nTop + nSide + (fl ? nTop : 0);  // with a floor: its own grid of vertices at the end
  const positions = new Float32Array(nVert * 3);
  const normals = new Float32Array(nVert * 3);
  const colors = new Float32Array(nVert * 3);
  const eps = 1e-4;
  const holeZ = bottom + eps;
  // no material left over the point: at the stock bottom, or at the floor of an in-process stock
  const empty = (q: number) => fl ? h[q] <= fl[q] + eps : h[q] <= holeZ;

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = j * nx + i, z = h[v];
      let px = x0 + i * cell, py = y0 + j * cell;
      if (rad > 0) {  // pull points outside a round stock onto its rim (and points in a tube's hole onto its wall)
        const d = Math.hypot(px - rcx, py - rcy);
        if (d > rad) {
          px = rcx + (px - rcx) * rad / d;
          py = rcy + (py - rcy) * rad / d;
        } else if (d < irad) {
          const ux = d > 1e-9 ? (px - rcx) / d : 1, uy = d > 1e-9 ? (py - rcy) / d : 0;
          px = rcx + ux * irad;
          py = rcy + uy * irad;
        }
      }
      positions[3 * v] = px;
      positions[3 * v + 1] = py;
      positions[3 * v + 2] = z;
      const zl = h[v - (i > 0 ? 1 : 0)], zr = h[v + (i < nx - 1 ? 1 : 0)];
      const zd = h[v - (j > 0 ? nx : 0)], zu = h[v + (j < ny - 1 ? nx : 0)];
      let gx = -(zr - zl) / (cell * ((i > 0 ? 1 : 0) + (i < nx - 1 ? 1 : 0)));
      let gy = -(zu - zd) / (cell * ((j > 0 ? 1 : 0) + (j < ny - 1 ? 1 : 0)));
      const len = Math.hypot(gx, gy, 1);
      normals[3 * v] = gx / len;
      normals[3 * v + 1] = gy / len;
      normals[3 * v + 2] = 1 / len;
      let c: number[];
      const depth = top - z;
      if (depth < eps) {
        c = pal.top;
      } else {
        // from the stock colour to deep blue: shallow traces stay close to the uncut colour
        const t = 0.85 * Math.pow(Math.min(1, depth / (maxDepth || 1)), 0.8);
        const s = pal.top, d = pal.floorDeep;
        const floor = [s[0] + (d[0] - s[0]) * t, s[1] + (d[1] - s[1]) * t, s[2] + (d[2] - s[2]) * t];
        const steep = Math.min(1, Math.max(0, (1 - 1 / len) * 1.5));  // 0 = flat, 1 = vertical
        c = [floor[0] + (pal.wall[0] - floor[0]) * steep, floor[1] + (pal.wall[1] - floor[1]) * steep,
          floor[2] + (pal.wall[2] - floor[2]) * steep];
      }
      colors[3 * v] = c[0];
      colors[3 * v + 1] = c[1];
      colors[3 * v + 2] = c[2];
    }
  }

  const index = new Uint32Array(6 * ((nx - 1) * (ny - 1) * (fl ? 2 : 1) + 2 * (nx + ny) + 1) + 18 * nRim);
  let ni = 0;
  const tri = (a: number, b: number, c: number) => {
    index[ni++] = a;
    index[ni++] = b;
    index[ni++] = c;
  };
  // the underside of an in-process stock ([R209]): the floor as a grid facing down
  const floorBase = nTop + nSide;
  if (fl) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i, v = floorBase + q;
        positions[3 * v] = positions[3 * q];
        positions[3 * v + 1] = positions[3 * q + 1];
        positions[3 * v + 2] = fl[q];
        const zl = fl[q - (i > 0 ? 1 : 0)], zr = fl[q + (i < nx - 1 ? 1 : 0)];
        const zd = fl[q - (j > 0 ? nx : 0)], zu = fl[q + (j < ny - 1 ? nx : 0)];
        const gx = (zr - zl) / (cell * ((i > 0 ? 1 : 0) + (i < nx - 1 ? 1 : 0)));
        const gy = (zu - zd) / (cell * ((j > 0 ? 1 : 0) + (j < ny - 1 ? 1 : 0)));
        const len = Math.hypot(gx, gy, 1);
        normals[3 * v] = gx / len;
        normals[3 * v + 1] = gy / len;
        normals[3 * v + 2] = -1 / len;
        colors.set(pal.side, 3 * v);
      }
    }
  }
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx + 1, d = a + nx;
      if (empty(a) && empty(b) && empty(c) && empty(d)) {
        continue;  // cut through: leave a hole
      }
      if (rad > 0 && !inside(i, j) && !inside(i + 1, j) && !inside(i + 1, j + 1) && !inside(i, j + 1)) {
        continue;  // outside a round stock
      }
      tri(a, b, c);
      tri(a, c, d);
      if (fl) {
        tri(floorBase + a, floorBase + c, floorBase + b);
        tri(floorBase + a, floorBase + d, floorBase + c);
      }
    }
  }

  // sides: pairs of (top, bottom) vertices along each edge, walked so that the faces point outward
  let vNext = nTop;
  const sideVertex = (src: number, z: number, nxv: number, nyv: number) => {
    positions[3 * vNext] = positions[3 * src];
    positions[3 * vNext + 1] = positions[3 * src + 1];
    positions[3 * vNext + 2] = z;
    normals[3 * vNext] = nxv;
    normals[3 * vNext + 1] = nyv;
    colors.set(pal.side, 3 * vNext);
    return vNext++;
  };
  const side = (edge: number[], nxv: number, nyv: number) => {
    let prevTop = -1, prevBottom = -1;
    for (const src of edge) {
      const t = sideVertex(src, h[src], nxv, nyv);
      const b = sideVertex(src, fl ? fl[src] : bottom, nxv, nyv);
      if (prevTop >= 0) {
        tri(prevTop, prevBottom, b);
        tri(prevTop, b, t);
      }
      prevTop = t;
      prevBottom = b;
    }
  };
  if (rad > 0) {
    // round stock: a wall around the rim (heights sampled from the grid) and a disc at the bottom
    const sample = (x: number, y: number, f: Float32Array = h) => {
      const fi = Math.max(0, Math.min(nx - 1.001, (x - x0) / cell)), fj = Math.max(0, Math.min(ny - 1.001, (y - y0) / cell));
      const i = Math.floor(fi), j = Math.floor(fj), u = fi - i, w = fj - j, q = j * nx + i;
      return (f[q] * (1 - u) + f[q + 1] * u) * (1 - w) + (f[q + nx] * (1 - u) + f[q + nx + 1] * u) * w;
    };
    // z NaN: the height sampled from the grid (`f`: the top surface, or the floor)
    const rim = (k: number, z: number, r = rad, sign = 1, f: Float32Array = h) => {
      const a = 2 * Math.PI * (k % nRim) / nRim, cos = Math.cos(a), sin = Math.sin(a);
      const x = rcx + r * cos, y = rcy + r * sin;
      positions[3 * vNext] = x;
      positions[3 * vNext + 1] = y;
      positions[3 * vNext + 2] = isNaN(z) ? sample(x, y, f) : z;
      normals[3 * vNext] = sign * cos;
      normals[3 * vNext + 1] = sign * sin;
      colors.set(pal.side, 3 * vNext);
      return vNext++;
    };
    const first = vNext;
    for (let k = 0; k < nRim; k++) {
      rim(k, NaN);
      if (fl) {
        rim(k, NaN, rad, 1, fl);
      } else {
        rim(k, bottom);
      }
    }
    for (let k = 0; k < nRim; k++) {  // counter-clockwise walk: outward faces
      const t0 = first + 2 * k, b0 = t0 + 1, t1 = first + 2 * ((k + 1) % nRim), b1 = t1 + 1;
      tri(t0, b0, b1);
      tri(t0, b1, t1);
    }
    const bottomRing = (r: number) => {
      const ring = vNext;
      for (let k = 0; k < nRim; k++) {
        const v = rim(k, bottom, r);
        normals[3 * v] = 0;
        normals[3 * v + 1] = 0;
        normals[3 * v + 2] = -1;
      }
      return ring;
    };
    if (irad > 0) {
      // tube: the wall of the hole (faces toward the axis) and a ring at the bottom
      const inner = vNext;
      for (let k = 0; k < nRim; k++) {
        rim(k, NaN, irad, -1);
        if (fl) {
          rim(k, NaN, irad, -1, fl);
        } else {
          rim(k, bottom, irad, -1);
        }
      }
      for (let k = 0; k < nRim; k++) {
        const t0 = inner + 2 * k, b0 = t0 + 1, t1 = inner + 2 * ((k + 1) % nRim), b1 = t1 + 1;
        tri(t0, b1, b0);
        tri(t0, t1, b1);
      }
      if (fl) {  // the floor grid is the underside
        return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
      }
      const outer = bottomRing(rad), hole = bottomRing(irad);
      for (let k = 0; k < nRim; k++) {
        const o0 = outer + k, o1 = outer + (k + 1) % nRim, i0 = hole + k, i1 = hole + (k + 1) % nRim;
        tri(o0, i0, i1);
        tri(o0, i1, o1);
      }
      return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
    }
    if (fl) {  // the floor grid is the underside
      return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
    }
    const center = vNext++;
    positions.set([rcx, rcy, bottom], 3 * center);
    normals[3 * center + 2] = -1;
    colors.set(pal.side, 3 * center);
    const ring = bottomRing(rad);
    for (let k = 0; k < nRim; k++) {
      tri(center, ring + (k + 1) % nRim, ring + k);
    }
    return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
  }
  const range = (n: number, f: (k: number) => number) => Array.from({length: n}, (_, k) => f(k));
  side(range(nx, i => i), 0, -1);                                  // y = y0, facing -Y
  side(range(ny, j => j * nx + nx - 1), 1, 0);                     // x = x1, facing +X
  side(range(nx, i => (ny - 1) * nx + nx - 1 - i), 0, 1);          // y = y1, facing +Y
  side(range(ny, j => (ny - 1 - j) * nx), -1, 0);                  // x = x0, facing -X
  if (fl) {  // the floor grid is the underside
    return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
  }
  // bottom face
  const corners = [0, nx - 1, nx * ny - 1, (ny - 1) * nx];
  const bc = corners.map(src => {
    const v = vNext++;
    positions[3 * v] = positions[3 * src];
    positions[3 * v + 1] = positions[3 * src + 1];
    positions[3 * v + 2] = bottom;
    normals[3 * v + 2] = -1;
    colors.set(pal.side, 3 * v);
    return v;
  });
  tri(bc[0], bc[2], bc[1]);
  tri(bc[0], bc[3], bc[2]);

  return {positions, normals, colors, index: index.slice(0, ni), volume, maxDepth, shankHits: hits, segCut, ...loads};
}

let activeWorker: Worker | undefined;

function runInWorker(input: GridInput, onProgress?: (fraction: number) => void): Promise<GridOutput> {
  activeWorker?.terminate();  // a newer request supersedes the running one
  const src = `const computeHeightGrid = (${computeHeightGrid.toString()});
self.onmessage = (e) => {
  const r = computeHeightGrid(e.data, p => self.postMessage({progress: p}, []));
  const loads = r.moveVolume ? [r.moveVolume.buffer, r.moveDepth.buffer] : [];
  self.postMessage(r, [r.positions.buffer, r.normals.buffer, r.colors.buffer, r.index.buffer, r.shankHits.buffer, r.segCut.buffer, ...loads]);
};`;
  const url = URL.createObjectURL(new Blob([src], {type: 'text/javascript'}));
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(url);
    } catch (e) {
      URL.revokeObjectURL(url);
      reject(e);
      return;
    }
    activeWorker = worker;
    const done = () => {
      worker.terminate();
      URL.revokeObjectURL(url);
      if (activeWorker == worker) {
        activeWorker = undefined;
      }
    };
    worker.onmessage = (e) => {
      if (typeof e.data?.progress == 'number') {
        onProgress?.(e.data.progress);
        return;
      }
      done();
      resolve(e.data as GridOutput);
    };
    worker.onerror = (e) => {
      done();
      reject(e);
    };
    worker.postMessage(input, [input.segs.buffer, input.tools.buffer, ...(input.flutes ? [input.flutes.buffer] : []),
      ...[input.segMove, input.moveSec, input.neck, input.start, input.floor].filter(a => !!a).map(a => a!.buffer)]);
  });
}

export interface GridSimOptions {
  /** Material for the cutting load ([R161]); 6061 aluminium by default. */
  material?: Material
  /** Rapid rates for the duration of rapids that cut; DEFAULT_RAPID by default. */
  rapid?: RapidRates
  /** Record the cutting load ([R160]); on by default. */
  loads?: boolean
  /** Called with the fraction (0–1) of the toolpath simulated so far. */
  onProgress?: (fraction: number) => void
}

/** Runs the height-grid simulation, in a Web Worker when possible. */
export async function simulateGrid(model: GCodeModel, stock: StockBox, options: GridSimOptions = {}): Promise<StockMesh> {
  const t0 = performance.now();
  const material = options.material ?? DEFAULT_MATERIAL;
  const withLoads = options.loads ?? true;
  const rapid = options.rapid ?? {x: DEFAULT_RAPID, y: DEFAULT_RAPID, z: DEFAULT_RAPID};
  const seconds = new Float64Array(withLoads ? model.moves.length : 0);
  if (withLoads) {
    model.moves.forEach((m, i) => seconds[i] = moveTime(m, rapid));
  }
  const build = () => {
    const b = buildGridInput(model, stock);
    if (withLoads) {
      b.input.moveSec = new Float32Array(seconds);
    } else {
      b.input.segMove = b.input.neck = undefined;
    }
    return b;
  };
  const {input, warnings, segMoves, issues, rapidMoves} = build();
  let out: GridOutput;
  if (typeof Worker != 'undefined') {
    try {
      out = await runInWorker(input, options.onProgress);
    } catch (e) {
      console.warn('Height grid worker unavailable, simulating on the main thread', e);
      out = computeHeightGrid(build().input, options.onProgress);  // the buffers were transferred
    }
  } else {
    out = computeHeightGrid(input, options.onProgress);
  }
  options.onProgress?.(1);
  if (stock.startTop && rapidMoves.size > 0 && out.segCut) {
    const cut = new Set<number>();
    out.segCut.forEach((c, k) => {
      if (c && rapidMoves.has(segMoves[k])) cut.add(segMoves[k]);
    });
    if (cut.size > 0) warnings.push(rapidWarning(cut.size));
  }
  const blockVolume = out.startVolume ?? stockVolume(stock);
  const load = out.moveVolume ? buildMoveLoads(model, out.moveVolume, seconds, material, out.moveDepth) : undefined;
  return {
    positions: out.positions,
    colors: out.colors,
    normals: out.normals,
    index: out.index,
    legend: [],
    volume: out.volume,
    removedVolume: blockVolume - out.volume,
    levels: 0,
    warnings,
    issues: [...shankIssues(model, segMoves, out.shankHits), ...issues],
    millis: performance.now() - t0,
    ...(load ? {load} : {}),
  };
}

/** One shank-hit issue per tool, with the lines of the moves whose segments hit. */
function shankIssues(model: GCodeModel, segMoves: number[], hits: Uint8Array | undefined): SimIssue[] {
  const byTool = new Map<string, { fluteLength: number, lines: Set<number> }>();
  hits?.forEach((hit, s) => {
    if (!hit) {
      return;
    }
    const m = model.moves[segMoves[s]];
    const tool = m.tool.number != undefined ? `T${m.tool.number}` : 'The tool';
    let t = byTool.get(tool);
    if (!t) {
      byTool.set(tool, t = {fluteLength: m.tool.fluteLength ?? 0, lines: new Set()});
    }
    t.lines.add(m.line);
  });
  return [...byTool].map(([tool, t]) => ({
    message: `${tool} shank hits the stock above its ${t.fluteLength.toFixed(2)} mm flute length`,
    lines: [...t.lines].sort((a, b) => a - b),
  }));
}
