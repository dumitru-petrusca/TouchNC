import Module from 'manifold-3d';
import type {CrossSection, Manifold, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import wasmBase64 from 'virtual:manifold-wasm';
import {GCodeModel, Move} from './gcodeModel';
import {STOCK_COLORS, StockBox, StockMesh, stockContours, stockVolume} from './stockBox';

export type {StockBox, StockMesh} from './stockBox';
export {STOCK_COLORS} from './stockBox';

/**
 * 2.5D stock-removal simulation for flat end mills, done layer by layer:
 *
 *  1. every move below the stock top is turned into its exact 2D footprint (the area swept
 *     by the tool disc): a stadium for a line, an annular sector with round caps for an arc;
 *  2. footprints are grouped by depth; for each depth level the region cut at least that deep
 *     is the union of all footprints at that depth or deeper (Clipper2, via manifold's CrossSection);
 *  3. the remaining material is built as a stack of slabs, one per pair of consecutive levels: the
 *     stock outline minus the region cut at the lower level, extruded between the two levels.
 *
 * Walls are exact up to the polygonisation tolerance. Ramps and helices are approximated by
 * slicing them into short pieces (`rampStep`), each cut at its deepest Z.
 */


export interface SimOptions {
  /** Max distance between a true circle and its polygon (mm). */
  tolerance?: number
  /** Max Z change of a single slice of a ramp or helix (mm). */
  rampStep?: number
  /** Called with the area cut at least to each depth level (for tests and diagnostics). */
  onLevel?: (z: number, area: number) => void
}



let manifoldPromise: Promise<ManifoldToplevel> | undefined;

/** Loads the manifold WASM module once. The binary is inlined into the bundle (see gulpfile.js). */
export function loadManifold(): Promise<ManifoldToplevel> {
  if (!manifoldPromise) {
    manifoldPromise = (async () => {
      const bin = Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0));
      const wasm = await (Module as any)({wasmBinary: bin.buffer}) as ManifoldToplevel;
      wasm.setup();
      return wasm;
    })();
  }
  return manifoldPromise;
}

// ---------------------------------------------------------------------------- footprints

function segmentsFor(radius: number, angle: number, tol: number) {
  const step = radius > tol ? 2 * Math.acos(1 - tol / radius) : Math.PI / 4;
  return Math.max(2, Math.ceil(Math.abs(angle) / step));
}

/** Points on a circle of radius r around (cx, cy) from angle a0 to a0 + sweep, both ends included. */
function arcPoints(out: SimplePolygon, cx: number, cy: number, r: number, a0: number, sweep: number, tol: number) {
  const n = segmentsFor(r, sweep, tol);
  for (let i = 0; i <= n; i++) {
    const a = a0 + sweep * i / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
}

function circle(cx: number, cy: number, R: number, tol: number): SimplePolygon {
  const p: SimplePolygon = [];
  const n = Math.max(8, segmentsFor(R, 2 * Math.PI, tol));
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n;
    p.push([cx + R * Math.cos(a), cy + R * Math.sin(a)]);
  }
  return p;
}

/** Area swept by a disc of radius R moving in a straight line (a stadium), CCW. */
function stadium(x0: number, y0: number, x1: number, y1: number, R: number, tol: number): SimplePolygon {
  const dx = x1 - x0, dy = y1 - y0;
  if (Math.hypot(dx, dy) < 1e-6) {
    return circle(x1, y1, R, tol);
  }
  const phi = Math.atan2(dy, dx);
  const p: SimplePolygon = [];
  arcPoints(p, x1, y1, R, phi - Math.PI / 2, Math.PI, tol);
  arcPoints(p, x0, y0, R, phi + Math.PI / 2, Math.PI, tol);
  return p;
}

/** Area swept by a disc of radius R along a circular arc (|sweep| <= PI), CCW. Requires r > R. */
function annularSector(cx: number, cy: number, r: number, a0: number, sweep: number, R: number, tol: number): SimplePolygon {
  if (sweep < 0) {  // same area, traversed the other way
    a0 += sweep;
    sweep = -sweep;
  }
  const a1 = a0 + sweep;
  const p: SimplePolygon = [];
  arcPoints(p, cx, cy, r + R, a0, sweep, tol);                                         // outer arc
  arcPoints(p, cx + r * Math.cos(a1), cy + r * Math.sin(a1), R, a1, Math.PI, tol);      // end cap
  arcPoints(p, cx, cy, r - R, a1, -sweep, tol);                                         // inner arc, backwards
  arcPoints(p, cx + r * Math.cos(a0), cy + r * Math.sin(a0), R, a0 + Math.PI, Math.PI, tol); // start cap
  return p;
}

interface Footprint {
  z: number
  polygon: SimplePolygon
}

/** Splits a move into footprints, each with the deepest Z it reaches. */
export function footprints(m: Move, top: number, tol: number, rampStep: number, out: Footprint[]) {
  const R = m.toolDiameter / 2;
  const zMin = Math.min(m.z0, m.z1);
  if (zMin >= top || R <= 0) {
    return;
  }
  const dz = Math.abs(m.z1 - m.z0);
  if (m.arc) {
    const {cx, cy, r, a0, sweep} = m.arc;
    // slices: limited by Z change (helix) and by 90 degrees (keeps sector polygons simple)
    const n = Math.max(Math.ceil(dz / rampStep), Math.ceil(Math.abs(sweep) / (Math.PI / 2)), 1);
    for (let i = 0; i < n; i++) {
      const za = m.z0 + (m.z1 - m.z0) * i / n;
      const zb = m.z0 + (m.z1 - m.z0) * (i + 1) / n;
      const z = Math.min(za, zb);
      if (z >= top) {
        continue;
      }
      const sa = a0 + sweep * i / n;
      const ss = sweep / n;
      if (r > R + tol) {
        out.push({z, polygon: annularSector(cx, cy, r, sa, ss, R, tol)});
      } else {
        // tool wider than the arc radius: fall back to chords
        const k = segmentsFor(r, ss, tol);
        for (let j = 0; j < k; j++) {
          const b0 = sa + ss * j / k, b1 = sa + ss * (j + 1) / k;
          out.push({
            z, polygon: stadium(cx + r * Math.cos(b0), cy + r * Math.sin(b0),
                cx + r * Math.cos(b1), cy + r * Math.sin(b1), R, tol)
          });
        }
      }
    }
    return;
  }
  const lenXY = Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
  if (lenXY < 1e-6) {  // plunge or retract: a disc at the deepest point
    out.push({z: zMin, polygon: circle(m.x1, m.y1, R, tol)});
    return;
  }
  const n = Math.max(1, Math.ceil(dz / rampStep));
  for (let i = 0; i < n; i++) {
    const t0 = i / n, t1 = (i + 1) / n;
    const z = Math.min(m.z0 + (m.z1 - m.z0) * t0, m.z0 + (m.z1 - m.z0) * t1);
    if (z >= top) {
      continue;
    }
    out.push({
      z, polygon: stadium(
          m.x0 + (m.x1 - m.x0) * t0, m.y0 + (m.y1 - m.y0) * t0,
          m.x0 + (m.x1 - m.x0) * t1, m.y0 + (m.y1 - m.y0) * t1, R, tol)
    });
  }
}

// ---------------------------------------------------------------------------- simulation

export async function simulateStock(model: GCodeModel, stock: StockBox, options: SimOptions = {}): Promise<StockMesh> {
  const wasm = await loadManifold();
  return simulateStockWith(wasm, model, stock, options);
}

export function simulateStockWith(wasm: ManifoldToplevel, model: GCodeModel, stock: StockBox,
                                  options: SimOptions = {}): StockMesh {
  const t0 = performance.now();
  const tol = options.tolerance ?? 0.005;
  const rampStep = options.rampStep ?? 0.1;
  const {CrossSection} = wasm;
  const warnings: string[] = [];
  const garbage: { delete(): void }[] = [];
  const keep = <T extends { delete(): void }>(o: T): T => {
    garbage.push(o);
    return o;
  };

  try {
    // 1. footprints, grouped by depth (quantised to 1 micron)
    const fps: Footprint[] = [];
    let rapidCuts = 0;
    for (const m of model.moves) {
      const before = fps.length;
      footprints(m, stock.top, tol, rampStep, fps);
      // a rapid is a problem when it moves sideways or down inside the stock; retracts are fine
      const sideways = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6 || m.arc;
      if (m.kind == 0 && fps.length > before && (sideways || m.z1 < m.z0)) {
        rapidCuts++;
      }
    }
    if (rapidCuts > 0) {
      warnings.push(`${rapidCuts} rapid move${rapidCuts > 1 ? 's' : ''} (G0) cut into the stock`);
    }
    const byLevel = new Map<number, SimplePolygon[]>();
    let minZ = Infinity;
    for (const f of fps) {
      minZ = Math.min(minZ, f.z);
      const z = Math.max(Math.round(f.z * 1000) / 1000, stock.bottom - 1);
      let list = byLevel.get(z);
      if (!list) {
        byLevel.set(z, list = []);
      }
      list.push(f.polygon);
    }
    const levels = [...byLevel.keys()].sort((a, b) => a - b);  // deepest first
    if (minZ < stock.bottom - 1e-3) {
      warnings.push(`Cuts go ${(stock.bottom - minZ).toFixed(2)} mm below the bottom of the stock`);
    }

    // 2. regions cut at least to each level: cumulative unions from the deepest level up,
    //    clipped to the stock (Clipper2 via CrossSection)
    const rect = keep(new CrossSection(stockContours(stock, tol)));  // box, cylinder or tube cross-section
    const cut: CrossSection[] = [];  // cut[i]: area cut down to levels[i] or deeper
    let region: CrossSection | undefined;
    for (const z of levels) {
      const parts: CrossSection[] = byLevel.get(z)!.map(p => keep(new CrossSection(p)));
      if (region) {
        parts.push(region);
      }
      region = keep(CrossSection.union(parts));
      const clipped = keep(region.intersect(rect));
      options.onLevel?.(z, clipped.area());
      cut.push(clipped);
    }

    // 3. the remaining material, as a stack of slabs: between two consecutive levels the material is
    //    the stock outline minus the area cut at the lower level. Extruding 2D regions is much faster
    //    than 3D booleans; the faces where slabs touch are inside the solid and never visible.
    const slabs: { bottom: number, top: number, area: CrossSection }[] = [];
    let below = stock.bottom;
    for (let i = 0; i <= levels.length; i++) {
      const top = Math.min(i < levels.length ? levels[i] : stock.top, stock.top);
      if (top > below + 1e-6) {
        slabs.push({bottom: below, top, area: i == 0 ? rect : keep(rect.subtract(cut[i - 1]))});
        below = top;
      }
    }
    // Only the visible faces are kept: slab walls, the stock top and bottom, and the floors
    // (the area cut to exactly each level), so that no internal faces cause seams.
    const tris: number[] = [];
    const e = 1e-4;
    const addTriangles = (solid: Manifold, keepTriangle: (nz: number, z: number) => boolean) => {
      const {vertProperties: vp, triVerts: tv, numProp: np} = solid.getMesh();
      for (let k = 0; k < tv.length; k += 3) {
        const a = tv[k] * np, b = tv[k + 1] * np, c = tv[k + 2] * np;
        const ux = vp[b] - vp[a], uy = vp[b + 1] - vp[a + 1], uz = vp[b + 2] - vp[a + 2];
        const wx = vp[c] - vp[a], wy = vp[c + 1] - vp[a + 1], wz = vp[c + 2] - vp[a + 2];
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        const nzUnit = nz / (Math.hypot(nx, ny, nz) || 1);
        if (keepTriangle(nzUnit, (vp[a + 2] + vp[b + 2] + vp[c + 2]) / 3)) {
          tris.push(vp[a], vp[a + 1], vp[a + 2], vp[b], vp[b + 1], vp[b + 2], vp[c], vp[c + 1], vp[c + 2]);
        }
      }
    };
    let volume = 0;
    for (const slab of slabs) {
      if (slab.area.isEmpty()) {
        continue;
      }
      const solid: Manifold = keep(keep(slab.area.extrude(slab.top - slab.bottom)).translate([0, 0, slab.bottom]));
      volume += solid.volume();
      addTriangles(solid, (nz, z) => Math.abs(nz) < 0.99
          || (nz > 0 && z > stock.top - e) || (nz < 0 && z < stock.bottom + e));
    }
    levels.forEach((z, i) => {
      if (z <= stock.bottom + e || z >= stock.top - e) {
        return;
      }
      const floor = i == 0 ? cut[0] : keep(cut[i].subtract(cut[i - 1]));
      if (!floor.isEmpty()) {
        addTriangles(keep(keep(floor.extrude(1)).translate([0, 0, z - 1])), (nz, zc) => nz > 0.99 && zc > z - e);
      }
    });
    const blockVolume = stockVolume(stock);

    const result = colorize(new Float32Array(tris), stock, levels);
    return {
      ...result,
      volume,
      removedVolume: blockVolume - volume,
      levels: levels.length,
      warnings,
      millis: performance.now() - t0,
    };
  } finally {
    for (const o of garbage.reverse()) {
      try {
        o.delete();
      } catch (e) {
        // already deleted
      }
    }
  }
}

/** Colours each triangle by what it is: stock top/sides, wall, or floor by depth. */
function colorize(positions: Float32Array, stock: StockBox, levels: number[]) {
  const nTri = positions.length / 9;
  const colors = new Float32Array(positions.length);
  const e = 1e-3;
  const depths = levels.filter(z => z < stock.top && z > stock.bottom).map(z => stock.top - z);
  const maxDepth = depths.length ? Math.max(...depths) : 1;
  const floorColor = (depth: number): [number, number, number] => {
    const t = 0.15 + 0.85 * Math.min(1, depth / maxDepth);
    const s = STOCK_COLORS.floorShallow, d = STOCK_COLORS.floorDeep;
    return [s[0] + (d[0] - s[0]) * t, s[1] + (d[1] - s[1]) * t, s[2] + (d[2] - s[2]) * t];
  };
  const r = (stock.x1 - stock.x0) / 2, rcx = stock.x0 + r, rcy = (stock.y0 + stock.y1) / 2;
  const ri = (stock.inner ?? 0) / 2;
  const onBoundary = stock.round
      ? (x: number, y: number) => {
        const d = Math.hypot(x - rcx, y - rcy);
        return Math.abs(d - r) < 0.01 || (ri > 0 && Math.abs(d - ri) < 0.01);
      }
      : (x: number, y: number) =>
          Math.abs(x - stock.x0) < e || Math.abs(x - stock.x1) < e || Math.abs(y - stock.y0) < e || Math.abs(y - stock.y1) < e;

  for (let t = 0; t < nTri; t++) {
    const p = 9 * t;
    const ax = positions[p], ay = positions[p + 1], az = positions[p + 2];
    const bx = positions[p + 3], by = positions[p + 4], bz = positions[p + 5];
    const cx = positions[p + 6], cy = positions[p + 7], cz = positions[p + 8];

    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const wx = cx - ax, wy = cy - ay, wz = cz - az;
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    let color: [number, number, number];
    if (Math.abs(nz / nl) > 0.99) {
      const z = (az + bz + cz) / 3;
      if (z > stock.top - e || z < stock.bottom + e) {
        color = z > stock.top - e ? STOCK_COLORS.top : STOCK_COLORS.side;
      } else {
        color = floorColor(stock.top - z);
      }
    } else if (onBoundary(ax, ay) && onBoundary(bx, by) && onBoundary(cx, cy)
        && onBoundary((ax + bx + cx) / 3, (ay + by + cy) / 3)) {
      // the triangle itself lies on the outline, not only its corners: a wall of a cut running from
      // one edge of the stock to the other has its corners on the outline but crosses the stock
      color = STOCK_COLORS.side;
    } else {
      color = STOCK_COLORS.wall;
    }
    for (let k = 0; k < 3; k++) {
      colors.set(color, 9 * t + 3 * k);
    }
  }

  const legend: { label: string, color: [number, number, number] }[] = [
    {label: 'uncut', color: STOCK_COLORS.top},
    {label: 'walls', color: STOCK_COLORS.wall},
  ];
  const distinct = [...new Set(depths.map(d => Math.round(d * 100) / 100))].sort((a, b) => a - b);
  if (distinct.length <= 6) {
    distinct.forEach(d => legend.push({label: `${d} mm`, color: floorColor(d)}));
  } else {
    legend.push({label: `${distinct[0]} mm`, color: floorColor(distinct[0])});
    legend.push({label: `${distinct[distinct.length - 1]} mm`, color: floorColor(distinct[distinct.length - 1])});
  }
  return {positions, colors, legend};
}
