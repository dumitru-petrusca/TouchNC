import Module from 'manifold-3d';
import type {CrossSection, Manifold, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import wasmBase64 from 'virtual:manifold-wasm';
import type {HolderSegment} from '../machine/toolHolders';
import {GCodeModel, Move, ResolvedToolHolder, resolveToolHolder, shankDiameterOf, Tool} from './gcodeModel';
import {SimIssue, STOCK_COLORS, StockBox, StockMesh, stockContours, stockVolume} from './stockBox';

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
 *
 * Flute length: when a tool has one, only its flutes cut. A footprint then removes material in a
 * band from its deepest Z up to its highest tip Z plus the flute length, instead of all the way up,
 * and each slab removes the footprints whose band covers it. A tool with a shank narrower than the
 * cutter (Woodruff / keyway) leaves an overhang this way; its underside is drawn as a ceiling. The
 * shank never cuts: where it passes through material left at the end, the simulation reports it
 * (`issues`). That check ignores the order of the moves, so material removed only later is missed.
 */

/** The shank's footprint is this much narrower than the shank (mm), so that a shank as wide as the
 *  cutter, following its own cut, does not touch the walls it just cut. */
const SHANK_CLEARANCE = 0.02;
/** Overlap between a shank or holder footprint and the remaining material that counts as a hit (mm²). */
const SHANK_HIT_AREA = 1e-3;
/** Overlap volume between a holder prism and a 3D starting solid that counts as a hit (mm³). */
const HOLDER_SOLID_HIT_VOL = 1e-4;

interface HolderEntry {
  lo: number
  hi: number
  polygon: SimplePolygon
  line: number
  tool: string
  stickout: number
}

/**
 * Splits a holder segment `[segOffset, segOffset + seg.heightMm]` above the tool tip into 1 slice
 * (cylindrical) or 2–4 slices (tapered, midpoint radius) up to `maxHeight` above the tip.
 */
function holderSegmentSubSlices(
  seg: HolderSegment,
  segOffset: number,
  maxHeight: number,
): Array<{ h0: number, h1: number, radius: number }> {
  const segH = seg.heightMm;
  if (!(segH > 0) || segOffset >= maxHeight - 1e-6) return [];
  const effH1 = Math.min(segOffset + segH, maxHeight);
  if (effH1 <= segOffset + 1e-6) return [];
  const r0 = seg.bottomDiameterMm / 2;
  const r1 = seg.topDiameterMm / 2;
  if (Math.abs(r1 - r0) < 1e-6) {
    return [{h0: segOffset, h1: effH1, radius: r0}];
  }
  const rAt = (hh: number) => r0 + (r1 - r0) * ((hh - segOffset) / segH);
  const dr = Math.abs(rAt(effH1) - r0);
  const k = Math.max(2, Math.min(4, Math.ceil(dr / 1.5)));
  const out: Array<{ h0: number, h1: number, radius: number }> = [];
  for (let i = 0; i < k; i++) {
    const h0 = segOffset + (effH1 - segOffset) * i / k;
    const h1 = segOffset + (effH1 - segOffset) * (i + 1) / k;
    out.push({h0, h1, radius: rAt((h0 + h1) / 2)});
  }
  return out;
}


export interface SimOptions {
  /** Max distance between a true circle and its polygon (mm). */
  tolerance?: number
  /** Max Z change of a single slice of a ramp or helix (mm). */
  rampStep?: number
  /** Called with the area cut at least to each depth level (for tests and diagnostics). */
  onLevel?: (z: number, area: number) => void
  /**
   * In-process stock ([R198]): the solid the setup starts from, in work coordinates (owned by the
   * caller), inside `stock`. The result is the material of the layers intersected with it.
   */
  start?: Manifold
  /** With `start`: also return the resulting solid (`solid`, owned by the caller). */
  keepSolid?: boolean
}

/** A layer simulation's mesh, plus with `keepSolid` the remaining material as a solid. */
export interface StockSimResult extends StockMesh {
  solid?: Manifold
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
  /** Deepest tip Z of this piece of the move. */
  z: number
  /** Highest tip Z of this piece of the move (equal to z for level moves). */
  zTip: number
  polygon: SimplePolygon
}

/** Whether a footprint swept from its deepest Z up to `top` meets the solid `start`. */
function reachesSolid(wasm: ManifoldToplevel, start: Manifold, f: Footprint, top: number): boolean {
  if (!(top - f.z > 1e-6)) return false;
  const cs = new wasm.CrossSection([f.polygon], 'Positive');
  const prism = cs.extrude(top - f.z).translate([0, 0, f.z]);
  const meet = prism.intersect(start);
  const hit = !meet.isEmpty() && meet.volume() > 1e-6;
  for (const o of [meet, prism, cs]) o.delete();
  return hit;
}

/** Splits a move into footprints, each with the deepest and highest Z it reaches; `R` is the radius
 *  of the swept disc (the tool's by default). */
export function footprints(m: Move, top: number, tol: number, rampStep: number, out: Footprint[],
                           R = m.toolDiameter / 2) {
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
      const z = Math.min(za, zb), zTip = Math.max(za, zb);
      if (z >= top) {
        continue;
      }
      const sa = a0 + sweep * i / n;
      const ss = sweep / n;
      if (r > R + tol) {
        out.push({z, zTip, polygon: annularSector(cx, cy, r, sa, ss, R, tol)});
      } else {
        // tool wider than the arc radius: fall back to chords
        const k = segmentsFor(r, ss, tol);
        for (let j = 0; j < k; j++) {
          const b0 = sa + ss * j / k, b1 = sa + ss * (j + 1) / k;
          out.push({
            z, zTip, polygon: stadium(cx + r * Math.cos(b0), cy + r * Math.sin(b0),
                cx + r * Math.cos(b1), cy + r * Math.sin(b1), R, tol)
          });
        }
      }
    }
    return;
  }
  const lenXY = Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
  if (lenXY < 1e-6) {  // plunge or retract: a disc at the deepest point
    out.push({z: zMin, zTip: Math.max(m.z0, m.z1), polygon: circle(m.x1, m.y1, R, tol)});
    return;
  }
  const n = Math.max(1, Math.ceil(dz / rampStep));
  for (let i = 0; i < n; i++) {
    const t0 = i / n, t1 = (i + 1) / n;
    const za = m.z0 + (m.z1 - m.z0) * t0, zb = m.z0 + (m.z1 - m.z0) * t1;
    const z = Math.min(za, zb);
    if (z >= top) {
      continue;
    }
    out.push({
      z, zTip: Math.max(za, zb), polygon: stadium(
          m.x0 + (m.x1 - m.x0) * t0, m.y0 + (m.y1 - m.y0) * t0,
          m.x0 + (m.x1 - m.x0) * t1, m.y0 + (m.y1 - m.y0) * t1, R, tol)
    });
  }
}

/**
 * The rounded or pointed tip of a ball, bull-nose or V tool as stacked discs: [h0, h1) above the
 * tip with the radius at the slice's middle, up to `height` (where the full radius starts). Flat and
 * tapered tools have no tip slices. Lets the layer simulation show ball / V cuts (chamfers) as fine
 * steps, so it can be used with Woodruff undercuts, which the height grid cannot show.
 */
export function tipSlices(m: Move, maxStep = 0.05): { slices: { h0: number, h1: number, r: number }[], height: number } {
  const t = m.tool;
  const R = m.toolDiameter / 2;
  let height = 0;
  let radiusAt: (h: number) => number = () => R;
  if (t.shape == 'v' && t.angle > 0 && t.angle < 180) {
    const tanH = Math.tan((t.angle / 2) * Math.PI / 180);
    height = R / tanH;
    radiusAt = h => Math.min(R, h * tanH);
  } else if (t.shape == 'ball' || t.shape == 'bull') {
    const c = Math.min(R, t.shape == 'ball' ? R : (t.cornerRadius ?? 0));
    if (c > 0) {
      height = c;
      radiusAt = h => (R - c) + Math.sqrt(Math.max(0, c * c - (c - h) * (c - h)));
    }
  }
  if (height <= 1e-6) {
    return {slices: [], height: 0};
  }
  const n = Math.min(400, Math.max(1, Math.ceil(height / Math.max(maxStep, height / 400))));
  const slices = [];
  for (let i = 0; i < n; i++) {
    const h0 = height * i / n, h1 = height * (i + 1) / n;
    slices.push({h0, h1, r: radiusAt((h0 + h1) / 2)});
  }
  return {slices, height};
}

// ---------------------------------------------------------------------------- simulation

export async function simulateStock(model: GCodeModel, stock: StockBox, options: SimOptions = {}): Promise<StockMesh> {
  const wasm = await loadManifold();
  if (!options.start && stock.startMesh && stock.startMesh.tri.length >= 3) {
    let startSolid: Manifold | undefined;
    try {
      const m = new wasm.Manifold(new wasm.Mesh({
        numProp: 3, vertProperties: stock.startMesh.vert, triVerts: stock.startMesh.tri,
      }));
      if (m.status() == 'NoError' && !m.isEmpty()) {
        startSolid = m;
      } else {
        m.delete();
      }
    } catch {
      // fall back to plain stock box if mesh is invalid
    }
    if (startSolid) {
      try {
        return simulateStockWith(wasm, model, stock, {...options, start: startSolid});
      } finally {
        startSolid.delete();
      }
    }
  }
  return simulateStockWith(wasm, model, stock, options);
}

/** Max polygons / CrossSections merged per Clipper2 union call to avoid quadratic blowup on dense toolpaths. */
const UNION_CHUNK = 16;

/** Tree-reduces CCW footprint polygons into one CrossSection without quadratic Clipper2 blowup. */
function unionPolygons(CrossSection: ManifoldToplevel['CrossSection'], polys: SimplePolygon[]): CrossSection {
  if (polys.length <= UNION_CHUNK) {
    return new CrossSection(polys, 'Positive');
  }
  let layer: CrossSection[] = [];
  for (let i = 0; i < polys.length; i += UNION_CHUNK) {
    layer.push(new CrossSection(polys.slice(i, i + UNION_CHUNK), 'Positive'));
  }
  while (layer.length > 1) {
    const next: CrossSection[] = [];
    for (let i = 0; i < layer.length; i += UNION_CHUNK) {
      const batch = layer.slice(i, i + UNION_CHUNK);
      if (batch.length == 1) {
        next.push(batch[0]);
      } else {
        next.push(CrossSection.union(batch));
        for (const c of batch) {
          c.delete();
        }
      }
    }
    layer = next;
  }
  return layer[0];
}

/** Tree-reduces a list of CrossSections without modifying or deleting the caller's inputs. */
function unionCrossSections(CrossSection: ManifoldToplevel['CrossSection'], items: CrossSection[]): CrossSection {
  if (items.length <= UNION_CHUNK) {
    return CrossSection.union(items);
  }
  let layer: CrossSection[] = [];
  for (let i = 0; i < items.length; i += UNION_CHUNK) {
    layer.push(CrossSection.union(items.slice(i, i + UNION_CHUNK)));
  }
  while (layer.length > 1) {
    const next: CrossSection[] = [];
    for (let i = 0; i < layer.length; i += UNION_CHUNK) {
      const batch = layer.slice(i, i + UNION_CHUNK);
      if (batch.length == 1) {
        next.push(batch[0]);
      } else {
        next.push(CrossSection.union(batch));
        for (const c of batch) {
          c.delete();
        }
      }
    }
    layer = next;
  }
  return layer[0];
}

export function simulateStockWith(wasm: ManifoldToplevel, model: GCodeModel, stock: StockBox,
                                  options: SimOptions = {}): StockSimResult {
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
    // 1. footprints, grouped by depth (quantised to 1 micron). Each removes material in a band
    //    [lo, hi]: from its deepest Z up to its highest tip Z plus the flute length, or all the way
    //    up (hi = Infinity) when the flute length is unknown or reaches above the stock.
    const q = (z: number) => Math.round(z * 1000) / 1000;
    const unbounded = new Map<number, SimplePolygon[]>();  // by lo
    const bounded: { lo: number, hi: number, polygon: SimplePolygon }[] = [];
    const shanks: { lo: number, polygon: SimplePolygon, line: number, tool: string, fluteLength: number }[] = [];
    const holders: HolderEntry[] = [];
    const holderCache = new Map<Tool, ResolvedToolHolder | undefined>();
    const floorLevels = new Set<number>();
    const fps: Footprint[] = [];
    let rapidCuts = 0;
    let minZ = Infinity;
    for (const m of model.moves) {
      // ball / V tips: one bounded band per tip slice, then the full radius above the tip
      const tip = tipSlices(m);
      for (const sl of tip.slices) {
        const sfp: Footprint[] = [];
        footprints(m, stock.top - sl.h0, tol, rampStep, sfp, sl.r);
        for (const f of sfp) {
          const lo = Math.max(q(f.z + sl.h0), stock.bottom - 1);
          const hi = q(f.zTip + sl.h1);
          if (lo >= stock.top) continue;
          minZ = Math.min(minZ, f.z);
          floorLevels.add(lo);
          bounded.push({lo, hi: Math.min(hi, stock.top), polygon: f.polygon});
        }
      }
      const before = fps.length;
      footprints(m, stock.top - tip.height, tol, rampStep, fps);
      if (tip.height > 0) {
        for (let k = before; k < fps.length; k++) {  // the full-radius part starts above the tip
          fps[k] = {...fps[k], z: fps[k].z + tip.height, zTip: fps[k].zTip + tip.height};
        }
      }
      // a rapid is a problem when it moves sideways or down inside the stock; retracts are fine
      const sideways = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6 || m.arc;
      if (m.kind == 0 && fps.length > before && (sideways || m.z1 < m.z0)
          && (!options.start || fps.slice(before).some(f => reachesSolid(wasm, options.start!, f, stock.top)))) {
        rapidCuts++;  // with a starting solid, only where it reaches the solid's material ([R211])
      }
      const fl = m.tool.fluteLength;
      let shankInStock = false;
      for (let k = before; k < fps.length; k++) {
        const f = fps[k];
        minZ = Math.min(minZ, f.z);
        const lo = Math.max(q(f.z), stock.bottom - 1);
        floorLevels.add(lo);
        const hi = fl ? q(f.zTip - tip.height + fl) : Infinity;  // the flutes start at the tip
        if (hi >= stock.top) {
          let list = unbounded.get(lo);
          if (!list) {
            unbounded.set(lo, list = []);
          }
          list.push(f.polygon);
        } else {
          bounded.push({lo, hi, polygon: f.polygon});
          shankInStock = true;
        }
      }
      const shankR = shankDiameterOf(m.tool) / 2 - SHANK_CLEARANCE;
      if (shankInStock && fl && shankR > 0) {
        const sfps: Footprint[] = [];
        footprints(m, stock.top, tol, rampStep, sfps, shankR);
        const tool = m.tool.number != undefined ? `T${m.tool.number}` : 'The tool';
        for (const f of sfps) {
          const lo = q(f.zTip + fl);
          if (lo < stock.top) {
            shanks.push({lo, polygon: f.polygon, line: m.line, tool, fluteLength: fl});
          }
        }
      }
      // Tool holder collision entries ([R262]): check both feed and rapid moves when holder dips below stock.top
      let resolvedHolder: ResolvedToolHolder | undefined;
      if (holderCache.has(m.tool)) {
        resolvedHolder = holderCache.get(m.tool);
      } else {
        resolvedHolder = resolveToolHolder(m.tool);
        holderCache.set(m.tool, resolvedHolder);
      }
      if (resolvedHolder && resolvedHolder.stickoutMm > 0 && resolvedHolder.segments.length > 0) {
        const minTipZ = Math.min(m.z0, m.z1);
        const so = resolvedHolder.stickoutMm;
        if (minTipZ + so < stock.top - 1e-6) {
          const tool = m.tool.number != undefined ? `T${m.tool.number}` : 'The tool';
          let segOffset = 0;
          for (const seg of resolvedHolder.segments) {
            const segLoOffset = so + segOffset;
            segOffset += seg.heightMm;
            if (minTipZ + segLoOffset >= stock.top - 1e-6) break;
            const subSlices = holderSegmentSubSlices(seg, segLoOffset, stock.top - minTipZ);
            for (const sub of subSlices) {
              const r = sub.radius - SHANK_CLEARANCE;
              if (r <= 0) continue;
              const hfps: Footprint[] = [];
              footprints(m, stock.top - sub.h0, tol, rampStep, hfps, r);
              for (const f of hfps) {
                const lo = q(f.z + sub.h0);
                const hi = q(f.zTip + sub.h1);
                if (lo < stock.top - 1e-6 && hi > lo + 1e-6) {
                  holders.push({lo, hi, polygon: f.polygon, line: m.line, tool, stickout: so});
                }
              }
            }
          }
        }
      }
    }
    if (rapidCuts > 0) {
      warnings.push(`${rapidCuts} rapid move${rapidCuts > 1 ? 's' : ''} (G0) cut into the stock`);
    }
    if (minZ < stock.bottom - 1e-3) {
      warnings.push(`Cuts go ${(stock.bottom - minZ).toFixed(2)} mm below the bottom of the stock`);
    }
    const levels = [...new Set([...floorLevels, ...bounded.map(b => b.hi)])].sort((a, b) => a - b);  // deepest first

    // 2. the area removed in each slab, from levels[i] up to the next level: the cumulative union of
    //    the unbounded footprints at levels[i] or deeper, plus the bounded footprints whose band
    //    covers the slab; clipped to the stock (Clipper2 via CrossSection)
    const rect = keep(new CrossSection(stockContours(stock, tol)));  // box, cylinder or tube cross-section
    const boundedGroups = new Map<string, { lo: number, hi: number, polys: SimplePolygon[] }>();
    for (const b of bounded) {
      const k = `${b.lo}:${b.hi}`;
      let g = boundedGroups.get(k);
      if (!g) {
        boundedGroups.set(k, g = {lo: b.lo, hi: b.hi, polys: []});
      }
      g.polys.push(b.polygon);
    }
    const boundedCs = [...boundedGroups.values()].map(g => ({
      lo: g.lo, hi: g.hi, cs: keep(unionPolygons(CrossSection, g.polys)),
    }));
    const removed: (CrossSection | undefined)[] = [];  // removed[i]: area cut between levels[i] and the next level
    const levelCuts: { z: number, cs: CrossSection }[] = [];  // the unbounded footprints first reaching each level
    let region: CrossSection | undefined;
    levels.forEach((z, i) => {
      const levelPolys = unbounded.get(z);
      if (levelPolys && levelPolys.length) {
        const levelCs = keep(unionPolygons(CrossSection, levelPolys));
        levelCuts.push({z, cs: levelCs});
        region = region ? keep(CrossSection.union([region, levelCs])) : levelCs;
      }
      const zNext = i + 1 < levels.length ? levels[i + 1] : stock.top;
      const covering = boundedCs.filter(b => b.lo <= z + 1e-9 && b.hi >= zNext - 1e-9).map(b => b.cs);
      const all = region ? [region, ...covering] : covering;
      const cut = all.length == 0 ? undefined : keep(keep(all.length == 1 ? all[0] : unionCrossSections(CrossSection, all)).intersect(rect));
      options.onLevel?.(z, cut ? cut.area() : 0);
      removed.push(cut);
    });

    // 3. the remaining material, as a stack of slabs: between two consecutive levels the material is
    //    the stock outline minus the area removed there. Extruding 2D regions is much faster than 3D
    //    booleans; the faces where slabs touch are inside the solid and never visible.
    const slabs: { bottom: number, top: number, area: CrossSection }[] = [];
    let below = stock.bottom;
    for (let i = 0; i <= levels.length; i++) {
      const top = Math.min(i < levels.length ? levels[i] : stock.top, stock.top);
      if (top > below + 1e-6) {
        const cut = i == 0 ? undefined : removed[i - 1];
        slabs.push({bottom: below, top, area: cut ? keep(rect.subtract(cut)) : rect});
        below = top;
      }
    }
    if (options.start) {
      return startedResult(wasm, options.start, !!options.keepSolid, {rect, levelCuts, boundedCs, slabs},
          shanks, holders, stock, floorLevels, warnings, keep, t0);
    }
    // Only the visible faces are kept: slab walls, the stock top and bottom, the floors (material
    // below a level and none above) and the ceilings of undercuts (material above and none below),
    // so that no internal faces cause seams.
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
    for (let k = 1; k < slabs.length; k++) {
      const z = slabs[k].bottom;
      if (z <= stock.bottom + e || z >= stock.top - e) {
        continue;
      }
      const floor = keep(slabs[k - 1].area.subtract(slabs[k].area));
      if (!floor.isEmpty()) {
        addTriangles(keep(keep(floor.extrude(1)).translate([0, 0, z - 1])), (nz, zc) => nz > 0.99 && zc > z - e);
      }
      const ceiling = keep(slabs[k].area.subtract(slabs[k - 1].area));
      if (!ceiling.isEmpty()) {
        addTriangles(keep(keep(ceiling.extrude(1)).translate([0, 0, z])), (nz, zc) => nz < -0.99 && zc < z + e);
      }
    }

    // 4. shanks and tool holders passing through the material left at the end ([R94], [R262])
    const issues = [
      ...shankHits(CrossSection, shanks, slabs, keep),
      ...holderHits(CrossSection, holders, slabs, keep),
    ];
    const blockVolume = stockVolume(stock);

    const result = colorize(new Float32Array(tris), stock, [...floorLevels].sort((a, b) => a - b));
    return {
      ...result,
      volume,
      removedVolume: blockVolume - volume,
      levels: floorLevels.size,
      warnings,
      issues,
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

/**
 * The layers' material intersected with the starting solid ([R198]): the mesh of the result (all its
 * faces: it is one solid), its volume against the starting solid's, and shank hits only where the
 * starting solid has material.
 *
 * The result is computed as the starting solid (within the stock outline) minus the removed volume:
 * one prism per depth level of the unbounded footprints first reaching it (up through the stock
 * top) and one per bounded band. That is the same solid as the stack of slabs, but far cheaper
 * than a 3D union of the touching slabs, which each carry the whole outline (a helical bore's ~85
 * levels took ~16 s that way and gave ~20× the triangles).
 */
function startedResult(wasm: ManifoldToplevel, start: Manifold, keepSolid: boolean,
                       cut: {
                         rect: CrossSection,
                         levelCuts: { z: number, cs: CrossSection }[],
                         boundedCs: { lo: number, hi: number, cs: CrossSection }[],
                         slabs: { bottom: number, top: number, area: CrossSection }[],
                       },
                       shanks: { lo: number, polygon: SimplePolygon, line: number, tool: string, fluteLength: number }[],
                       holders: HolderEntry[],
                       stock: StockBox, floorLevels: Set<number>, warnings: string[],
                       keep: <T extends { delete(): void }>(o: T) => T, t0: number): StockSimResult {
  const prism = (cs: CrossSection, lo: number, hi: number) => keep(keep(cs.extrude(hi - lo)).translate([0, 0, lo]));
  const prisms = [
    ...cut.levelCuts.filter(c => !c.cs.isEmpty()).map(c => ({lo: c.z, m: prism(c.cs, c.z, stock.top + 1)})),
    ...cut.boundedCs.filter(b => b.hi > b.lo + 1e-9 && !b.cs.isEmpty()).map(b => ({lo: b.lo, m: prism(b.cs, b.lo, b.hi)})),
  ].sort((a, b) => a.lo - b.lo);
  // the slabs span the stock outline from its bottom to its top: clip the start to it unless inside
  const bb = start.boundingBox();
  const inside = !stock.round && bb.min[0] >= stock.x0 && bb.max[0] <= stock.x1 && bb.min[1] >= stock.y0
      && bb.max[1] <= stock.y1 && bb.min[2] >= stock.bottom && bb.max[2] <= stock.top;
  const base = inside ? start : keep(start.intersect(prism(cut.rect, stock.bottom, stock.top)));
  // folded in depth order, evaluating each step (manifold is lazy): neighbouring levels overlap
  // most, so the running union stays simple (about twice as fast as a batch union of the prisms,
  // with far fewer triangles)
  let removedSolid: Manifold | undefined;
  for (const p of prisms) {
    removedSolid = removedSolid ? keep(removedSolid.add(p.m)) : p.m;
    removedSolid.numTri();
  }
  const solid = removedSolid ? base.subtract(removedSolid) : base.translate([0, 0, 0]);  // a copy: owned below
  if (!keepSolid) {
    keep(solid);
  }
  const tris: number[] = [];
  const {vertProperties: vp, triVerts: tv, numProp: np} = solid.getMesh();
  for (let k = 0; k < tv.length; k += 3) {
    for (let c = 0; c < 3; c++) {
      const v = tv[k + c] * np;
      tris.push(vp[v], vp[v + 1], vp[v + 2]);
    }
  }
  const startSlabs = shanks.length == 0 ? [] : cut.slabs.map(sl => ({
    ...sl, area: keep(sl.area.intersect(keep(start.slice((sl.bottom + sl.top) / 2)))),
  }));
  const issues = [
    ...shankHits(wasm.CrossSection, shanks, startSlabs, keep),
    ...holderHitsSolid(wasm, holders, solid, keep),
  ];
  const volume = solid.volume();
  const result = colorize(new Float32Array(tris), stock, [...floorLevels].sort((a, b) => a - b));
  return {
    ...result,
    volume,
    removedVolume: start.volume() - volume,
    levels: floorLevels.size,
    warnings,
    issues,
    millis: performance.now() - t0,
    ...(keepSolid ? {solid} : {}),
  };
}

/**
 * Moves whose shank footprint overlaps the material of a slab it passes through (slabs at or above
 * the bottom of the shank), one issue per tool with all such lines.
 */
function shankHits(CrossSection: ManifoldToplevel['CrossSection'],
                   shanks: { lo: number, polygon: SimplePolygon, line: number, tool: string, fluteLength: number }[],
                   slabs: { bottom: number, top: number, area: CrossSection }[],
                   keep: <T extends { delete(): void }>(o: T) => T): SimIssue[] {
  if (shanks.length == 0) {
    return [];
  }
  shanks.sort((a, b) => a.lo - b.lo);
  const cs = shanks.map(s => keep(new CrossSection(s.polygon)));
  const hit = new Array<boolean>(shanks.length).fill(false);
  let n = 0;  // shanks[0..n) reach down to the current slab
  let union: CrossSection | undefined;
  for (const slab of slabs) {
    const start = n;
    while (n < shanks.length && shanks[n].lo <= slab.bottom + 1e-9) {
      n++;
    }
    if (n > start) {
      const parts = cs.slice(start, n);
      if (union) {
        parts.push(union);
      }
      union = keep(parts.length == 1 ? parts[0] : CrossSection.union(parts));
    }
    if (!union || slab.area.isEmpty() || keep(union.intersect(slab.area)).area() <= SHANK_HIT_AREA) {
      continue;
    }
    for (let k = 0; k < n; k++) {  // which moves: only when some shank hits this slab
      if (!hit[k] && keep(cs[k].intersect(slab.area)).area() > SHANK_HIT_AREA) {
        hit[k] = true;
      }
    }
  }
  const byTool = new Map<string, { fluteLength: number, lines: Set<number> }>();
  shanks.forEach((s, k) => {
    if (hit[k]) {
      let t = byTool.get(s.tool);
      if (!t) {
        byTool.set(s.tool, t = {fluteLength: s.fluteLength, lines: new Set()});
      }
      t.lines.add(s.line);
    }
  });
  return [...byTool].map(([tool, t]) => ({
    message: `${tool} shank hits the stock above its ${t.fluteLength.toFixed(2)} mm flute length`,
    lines: [...t.lines].sort((a, b) => a - b),
  }));
}

/** Formats per-tool holder collision issues ([M56]). */
function collectHolderIssues(holders: HolderEntry[], hit: boolean[]): SimIssue[] {
  const byTool = new Map<string, { stickout: number, lines: Set<number> }>();
  holders.forEach((h, k) => {
    if (!hit[k]) return;
    let t = byTool.get(h.tool);
    if (!t) {
      byTool.set(h.tool, t = {stickout: h.stickout, lines: new Set()});
    }
    t.lines.add(h.line);
  });
  return [...byTool].map(([tool, t]) => ({
    message: `${tool} holder hits the stock above its ${t.stickout.toFixed(2)} mm stickout`,
    lines: [...t.lines].sort((a, b) => a - b),
  }));
}

/**
 * Moves whose tool holder segments overlap the remaining material of any slab within the segment's
 * axial range `[lo, hi]`, one issue per tool with all offending lines ([R262], [M56]).
 */
function holderHits(CrossSection: ManifoldToplevel['CrossSection'],
                    holders: HolderEntry[],
                    slabs: { bottom: number, top: number, area: CrossSection }[],
                    keep: <T extends { delete(): void }>(o: T) => T): SimIssue[] {
  if (holders.length == 0) return [];
  const cs: (CrossSection | undefined)[] = new Array(holders.length);
  const getCs = (k: number) => cs[k] ?? (cs[k] = keep(new CrossSection([holders[k].polygon], 'Positive')));
  const hit = new Array<boolean>(holders.length).fill(false);
  for (const slab of slabs) {
    if (slab.area.isEmpty()) continue;
    const active: number[] = [];
    for (let k = 0; k < holders.length; k++) {
      if (holders[k].lo < slab.top - 1e-9 && holders[k].hi > slab.bottom + 1e-9) {
        active.push(k);
      }
    }
    if (active.length == 0) continue;
    const union = active.length == 1
        ? getCs(active[0])
        : keep(unionCrossSections(CrossSection, active.map(getCs)));
    if (keep(union.intersect(slab.area)).area() <= SHANK_HIT_AREA) continue;
    for (const k of active) {
      if (!hit[k] && keep(getCs(k).intersect(slab.area)).area() > SHANK_HIT_AREA) {
        hit[k] = true;
      }
    }
  }
  return collectHolderIssues(holders, hit);
}

/**
 * Exact 3D holder collision check against the remaining solid of a starting-solid simulation
 * (handles tilted, stepped and multi-setup in-process stock accurately, [R262], [M56]).
 */
function holderHitsSolid(wasm: ManifoldToplevel,
                         holders: HolderEntry[],
                         solid: Manifold,
                         keep: <T extends { delete(): void }>(o: T) => T): SimIssue[] {
  if (holders.length == 0 || solid.isEmpty()) return [];
  const bb = solid.boundingBox();
  const zMin = bb.min[2], zMax = bb.max[2];
  const groups = new Map<string, { lo: number, hi: number, indices: number[] }>();
  for (let i = 0; i < holders.length; i++) {
    const h = holders[i];
    const lo = Math.max(h.lo, zMin);
    const hi = Math.min(h.hi, zMax);
    if (hi <= lo + 1e-6) continue;
    const k = `${lo}:${hi}`;
    let g = groups.get(k);
    if (!g) {
      groups.set(k, g = {lo, hi, indices: []});
    }
    g.indices.push(i);
  }
  if (groups.size == 0) return [];
  const hit = new Array<boolean>(holders.length).fill(false);
  const prism = (cs: CrossSection, lo: number, hi: number) =>
      keep(keep(cs.extrude(hi - lo)).translate([0, 0, lo]));
  for (const g of groups.values()) {
    const u = keep(unionPolygons(wasm.CrossSection, g.indices.map(i => holders[i].polygon)));
    const p = prism(u, g.lo, g.hi);
    const inter = keep(p.intersect(solid));
    if (inter.isEmpty() || inter.volume() <= HOLDER_SOLID_HIT_VOL) continue;
    for (const i of g.indices) {
      if (hit[i]) continue;
      const cs = keep(new wasm.CrossSection([holders[i].polygon], 'Positive'));
      const pi = prism(cs, g.lo, g.hi);
      const ii = keep(pi.intersect(solid));
      if (!ii.isEmpty() && ii.volume() > HOLDER_SOLID_HIT_VOL) {
        hit[i] = true;
      }
    }
  }
  return collectHolderIssues(holders, hit);
}

/** Colours each triangle by what it is: stock top/sides, wall, floor by depth, or undercut ceiling (wall colour). */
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
      if (nz < 0 && z > stock.bottom + e) {
        color = STOCK_COLORS.wall;  // the underside of an undercut
      } else if (z > stock.top - e || z < stock.bottom + e) {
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
