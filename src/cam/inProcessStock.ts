import type {Manifold, ManifoldToplevel, Mat4} from 'manifold-3d';
import {Coordinate} from '../events/eventbus';
import type {StepModel} from '../step/stepModel';
import {buildModel} from '../toolpath/gcodeModel';
import {gridDims, simulateGrid} from '../toolpath/heightGrid';
import type {StockBox, StockHeights} from '../toolpath/stockBox';
import {loadManifold, simulateStockWith} from '../toolpath/stockSim';
import {
  baseRequestKey, CamEngine, CamStartSolid, generateContourGCode, pickOpSimMethod, setupOperations, stockBoxForSetup,
  TouchNcCamBridge,
} from './camGenerator';
import {EvaluatedSetup, EvaluatedStock, evaluateSetup, evaluateStock, isRoundStock, OrientedBounds} from './camSetup';
import type {MachiningPlan} from './machiningPlan';
import type {StartSolidMesh} from './native/nativeStartSolid';

/**
 * In-process stock across setups ([R190], [R198]). Setup 1 starts from the shared stock solid as
 * placed (a turned box for a tilted setup, not its bounding box); setup `n` starts from the solid
 * that setups `1`…`n−1` leave, a closed mesh in model coordinates (manifold-3d). Each setup's result
 * is its simulation in its own frame intersected with its starting solid: the layers' material, or
 * for the height grid the material below its final height field (the grid starts from the starting
 * solid's top surface down to its lower surface on each vertical line).
 *
 * Results are content-keyed (the stock and every earlier setup's operation requests), computed on
 * demand in tab order and shared between concurrent requests, so an edit recomputes from the first
 * changed setup. A setup that cannot be simulated makes every later setup start from the full stock.
 */

/** A closed triangle mesh: 3 floats per vertex, 3 indices per triangle (CCW from outside). */
export type SolidMesh = StartSolidMesh;

/** The solid a setup starts from, in model coordinates ([R190]). */
export interface StartingSolid {
  setupName: string
  /** Content key of the earlier setups it carries ('' for the shared stock itself). */
  key: string
  mesh: SolidMesh
  /** Volume (mm³). */
  volume: number
  /** Earlier setups with operations whose results it carries, in tab order. */
  fromSetups: string[]
  /** It is the shared stock: Setup 1, no earlier operations, or the failure fallback. */
  fullStock: boolean
  /** `Starting from full stock: <setup> could not be simulated` ([R190]). */
  message?: string
}

/** Where a setup starts, ready for its simulation and generation requests. */
export interface SetupStart {
  setupName: string
  key: string
  /**
   * True when the setup starts from the plain placed stock box (or upright round stock): nothing
   * changes from the single-setup behaviour and no solid was built.
   */
  plain: boolean
  /** The stock to simulate in work coordinates; otherwise bounded by the starting solid, with its top surface. */
  stockBox: StockBox
  /** The starting solid in work coordinates (absent when `plain`). */
  work?: SolidMesh
  /** For generation requests (absent when `plain`). */
  request?: CamStartSolid
  message?: string
}

export interface InProcessOptions {
  bridge?: TouchNcCamBridge
  engine?: CamEngine
  /** Stops waiting (the call then resolves the full stock with no message); earlier setups still
   *  being simulated finish and stay cached. */
  signal?: AbortSignal
  /** Progress while earlier setups are simulated: a status line and the fraction done (0–1). */
  onProgress?: (text: string, fraction: number) => void
}

export const fullStockMessage = (setup: string) => `Starting from full stock: ${setup} could not be simulated`;

// ------------------------------------------------------------------ keys

/** 53-bit string hash as 14 hex digits. */
function hash(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/**
 * Cumulative keys: `keys[k]` identifies the result after setups `0…k` (tab order): the model, the
 * stock and the requests of every setup with operations up to `k`; '' while none has operations.
 */
function chainKeys(plan: MachiningPlan, model: StepModel): string[] {
  const parts: string[] = [];
  return plan.setups.map(s => {
    const ops = setupOperations(plan, s.name);
    if (ops.length > 0) {
      parts.push(`${s.name}:${baseRequestKey(plan, model, ops) ?? 'invalid'}`);
    }
    return parts.length == 0 ? '' : hash(JSON.stringify([model.fileName, model.faces.length, plan.stock, parts]));
  });
}

/**
 * Identity of the solid `setupName` starts from beyond the stock and its own requests ([R133]):
 * '' when no earlier setup (tab order) has operations, else a key of every earlier setup's requests.
 * Part of the setup's request keys, so an earlier setup's edit invalidates its results.
 */
export function inProcessKey(plan: MachiningPlan, model: StepModel, setupName: string): string {
  const idx = plan.setups.findIndex(s => s.name == setupName);
  if (idx <= 0) return '';
  return chainKeys(plan, model)[idx - 1];
}

// ------------------------------------------------------------------ geometry

/** Affine model → work matrix of a setup (column-major). */
function workMatrix(ev: EvaluatedSetup): Mat4 {
  const [uX, uY, uZ] = ev.basis, o = ev.originOriented;
  return [uX[0], uY[0], uZ[0], 0, uX[1], uY[1], uZ[1], 0, uX[2], uY[2], uZ[2], 0, -o[0], -o[1], -o[2], 1];
}

/** Affine work → model matrix of a setup (column-major). */
function modelMatrix(ev: EvaluatedSetup): Mat4 {
  const [uX, uY, uZ] = ev.basis, o = ev.originOriented;
  const t = [0, 1, 2].map(k => o[0] * uX[k] + o[1] * uY[k] + o[2] * uZ[k]);
  return [...uX, 0, ...uY, 0, ...uZ, 0, t[0], t[1], t[2], 1] as Mat4;
}

/** The shared stock as a solid in model coordinates (owned by the caller). */
export function stockManifold(wasm: ManifoldToplevel, es: EvaluatedStock): Manifold {
  const {min, max} = es.frameBounds;
  const [sX, sY, sZ] = es.basis;
  let local: Manifold;
  if (isRoundStock(es.stock.shape) && es.diameter != undefined) {
    const r = es.diameter / 2, h = max[2] - min[2];
    const segs = (rr: number) => Math.max(64, Math.min(720, Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - 0.005 / rr)))));
    const outer = wasm.Manifold.cylinder(h, r, r, segs(r));
    if (es.stock.shape == 'tube' && es.innerDiameter != undefined && es.innerDiameter > 0) {
      const ri = es.innerDiameter / 2;
      const bore = wasm.Manifold.cylinder(h + 2, ri, ri, segs(ri)).translate([0, 0, -1]);
      local = outer.subtract(bore);
      outer.delete();
      bore.delete();
    } else {
      local = outer;
    }
    const moved = local.translate([(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, min[2]]);
    local.delete();
    local = moved;
  } else {
    const cube = wasm.Manifold.cube([max[0] - min[0], max[1] - min[1], max[2] - min[2]]);
    local = cube.translate(min);
    cube.delete();
  }
  const m = local.transform([...sX, 0, ...sY, 0, ...sZ, 0, 0, 0, 0, 1] as Mat4);
  local.delete();
  return m;
}

/** The positions and triangles of a manifold. */
export function meshOfManifold(m: Manifold): SolidMesh {
  const g = m.getMesh();
  const np = g.numProp, nv = g.vertProperties.length / np;
  const vert = new Float32Array(3 * nv);
  for (let v = 0; v < nv; v++) {
    vert[3 * v] = g.vertProperties[v * np];
    vert[3 * v + 1] = g.vertProperties[v * np + 1];
    vert[3 * v + 2] = g.vertProperties[v * np + 2];
  }
  return {vert, tri: Uint32Array.from(g.triVerts)};
}

/** A manifold from a mesh (owned by the caller). */
export function manifoldOfMesh(wasm: ManifoldToplevel, mesh: SolidMesh): Manifold {
  return new wasm.Manifold(new wasm.Mesh({numProp: 3, vertProperties: mesh.vert, triVerts: mesh.tri}));
}

/** True when the setup places the stock axis-aligned and as the shape its stock box describes. */
function plainPlacement(ev: EvaluatedSetup): boolean {
  const aligned = ev.stock.basis.every(s => ev.basis.every(u => {
    const d = Math.abs(s[0] * u[0] + s[1] * u[1] + s[2] * u[2]);
    return d < 1e-9 || d > 1 - 1e-9;
  }));
  return aligned && (ev.stock.stock.shape == 'box' || isRoundStock(ev.stockShape));
}

/**
 * Top surface of a solid (work coordinates) sampled at the grid points of a height grid over `box`
 * ([R198]): the highest point of the solid above each grid point; points just outside its outline
 * take their highest neighbour so that sampling never shaves a column off its edges.
 */
export function topHeights(mesh: SolidMesh, box: StockBox): StockHeights {
  return surfaceHeights(mesh, box, 1);
}

/**
 * Lower surface of a solid (work coordinates) sampled like {@link topHeights} ([R209]): the lowest
 * point of the solid on each grid point's vertical line (a tilted block's tilted bottom, an
 * overhang's underside); points just outside its outline take their lowest neighbour.
 */
export function bottomHeights(mesh: SolidMesh, box: StockBox): StockHeights {
  const h = surfaceHeights(mesh, box, -1);
  for (let q = 0; q < h.z.length; q++) h.z[q] = -h.z[q];
  return h;
}

/** `sign` 1: the highest point of the solid over each grid point; -1: minus the lowest one. */
function surfaceHeights(mesh: SolidMesh, box: StockBox, sign: 1 | -1): StockHeights {
  const {cell, nx, ny} = gridDims(box);
  const z = new Float32Array(nx * ny).fill(-Infinity);
  const V = mesh.vert, T = mesh.tri;
  const x0 = box.x0, y0 = box.y0;
  for (let t = 0; t < T.length; t += 3) {
    const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
    const ax = V[a], ay = V[a + 1], az = V[a + 2];
    const bx = V[b], by = V[b + 1], bz = V[b + 2];
    const cx = V[c], cy = V[c + 1], cz = V[c + 2];
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(det) < 1e-12) continue;  // vertical
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) / cell - 1e-6));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / cell + 1e-6));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - y0) / cell - 1e-6));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - y0) / cell + 1e-6));
    const eps = 1e-7;
    for (let j = j0; j <= j1; j++) {
      const py = y0 + j * cell;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + i * cell;
        const u = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / det;
        const v = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / det;
        const w = 1 - u - v;
        if (u < -eps || v < -eps || w < -eps) continue;
        const h = sign * (u * az + v * bz + w * cz);
        const q = j * nx + i;
        if (h > z[q]) z[q] = h;
      }
    }
  }
  const out = Float32Array.from(z);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (z[j * nx + i] > -Infinity) continue;
      let best = -Infinity;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const ii = i + di, jj = j + dj;
          if (ii >= 0 && jj >= 0 && ii < nx && jj < ny) best = Math.max(best, z[jj * nx + ii]);
        }
      }
      out[j * nx + i] = best;
    }
  }
  return {x0, y0, cell, nx, ny, z: out};
}

/** The placed starting solid (work coordinates, owned by the caller) and its stock box. */
function place(wasm: ManifoldToplevel, startModel: SolidMesh, ev: EvaluatedSetup): { work: Manifold, box: StockBox } {
  const m = manifoldOfMesh(wasm, startModel);
  const work = m.transform(workMatrix(ev));
  m.delete();
  const full = stockBoxForSetup(ev);
  if (work.isEmpty()) return {work, box: full};
  const bb = work.boundingBox();
  const box: StockBox = full.round ? {...full} : {
    ...full,
    x0: Math.max(full.x0, bb.min[0]), y0: Math.max(full.y0, bb.min[1]),
    x1: Math.min(full.x1, bb.max[0]), y1: Math.min(full.y1, bb.max[1]),
  };
  box.top = Math.min(full.top, bb.max[2]);
  box.bottom = Math.max(full.bottom, bb.min[2]);
  return {work, box};
}

function boundsOf(box: StockBox): OrientedBounds {
  return {min: [box.x0, box.y0, box.bottom], max: [box.x1, box.y1, box.top]};
}

/**
 * A closed solid under a height field ([R198]): `z[j·nx + i]` at `(x0 + i·cell, y0 + j·cell)` down to
 * `zBottom`; the outer rows and columns reach `margin` beyond the grid (and beyond `box`) so that
 * intersecting it with a solid inside `box` keeps that solid's sides.
 */
export function heightFieldManifold(wasm: ManifoldToplevel, h: StockHeights, box: StockBox, zBottom: number,
                                    margin = 1): Manifold {
  const {nx, ny, cell, x0, y0} = h;
  const X = (i: number) => i == 0 ? Math.min(x0, box.x0) - margin
      : i == nx - 1 ? Math.max(x0 + i * cell, box.x1) + margin : x0 + i * cell;
  const Y = (j: number) => j == 0 ? Math.min(y0, box.y0) - margin
      : j == ny - 1 ? Math.max(y0 + j * cell, box.y1) + margin : y0 + j * cell;
  const ring: number[] = [];
  for (let i = 0; i < nx - 1; i++) ring.push(i);                          // front, +X
  for (let j = 0; j < ny - 1; j++) ring.push(j * nx + nx - 1);            // right, +Y
  for (let i = nx - 1; i > 0; i--) ring.push((ny - 1) * nx + i);          // back, -X
  for (let j = ny - 1; j > 0; j--) ring.push(j * nx);                     // left, -Y
  const nTop = nx * ny, nv = nTop + ring.length + 1;
  const vert = new Float32Array(3 * nv);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = j * nx + i;
      vert[3 * v] = X(i);
      vert[3 * v + 1] = Y(j);
      vert[3 * v + 2] = Math.max(zBottom + 1e-3, h.z[v]);
    }
  }
  ring.forEach((src, k) => {
    const v = nTop + k;
    vert[3 * v] = vert[3 * src];
    vert[3 * v + 1] = vert[3 * src + 1];
    vert[3 * v + 2] = zBottom;
  });
  const center = nv - 1;
  vert.set([(X(0) + X(nx - 1)) / 2, (Y(0) + Y(ny - 1)) / 2, zBottom], 3 * center);
  const tri = new Uint32Array(3 * (2 * (nx - 1) * (ny - 1) + 3 * ring.length));
  let n = 0;
  const add = (a: number, b: number, c: number) => {
    tri[n++] = a;
    tri[n++] = b;
    tri[n++] = c;
  };
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx + 1, d = a + nx;
      add(a, b, c);
      add(a, c, d);
    }
  }
  for (let k = 0; k < ring.length; k++) {
    const k1 = (k + 1) % ring.length;
    const t0 = ring[k], t1 = ring[k1], b0 = nTop + k, b1 = nTop + k1;
    add(t0, b0, b1);
    add(t0, b1, t1);
    add(center, b1, b0);
  }
  return manifoldOfMesh(wasm, {vert, tri});
}

/** Grid points per side of the height field a grid result is carried over with (max of each block). */
const CARRY_MAX_POINTS = 512;

/** Coarsens a height field to at most {@link CARRY_MAX_POINTS} per side, keeping each block's highest point. */
function coarsen(h: StockHeights): StockHeights {
  const f = Math.ceil(Math.max(h.nx, h.ny) / CARRY_MAX_POINTS);
  if (f <= 1) return h;
  const nx = Math.ceil((h.nx - 1) / f) + 1, ny = Math.ceil((h.ny - 1) / f) + 1;
  const z = new Float32Array(nx * ny).fill(-Infinity);
  for (let j = 0; j < h.ny; j++) {
    const jj = Math.round(j / f);
    for (let i = 0; i < h.nx; i++) {
      const q = jj * nx + Math.round(i / f);
      if (h.z[j * h.nx + i] > z[q]) z[q] = h.z[j * h.nx + i];
    }
  }
  return {x0: h.x0, y0: h.y0, cell: h.cell * f, nx, ny, z};
}

/**
 * Generates one setup's program from `start` and returns what it leaves, in model coordinates
 * ([R198]); throws when it cannot be generated or simulated.
 */
async function simulateSetupResult(
    wasm: ManifoldToplevel, plan: MachiningPlan, model: StepModel, stepBytes: Uint8Array, setupName: string,
    startModel: SolidMesh, startKey: string, opts: InProcessOptions,
): Promise<{ mesh: SolidMesh, volume: number }> {
  const setup = plan.setups.find(s => s.name == setupName)!;
  const ev = evaluateSetup(setup, model, plan.stock);
  const {work, box} = place(wasm, startModel, ev);
  const garbage: Array<{ delete(): void }> = [work];
  try {
    const workMesh = meshOfManifold(work);
    const ops = setupOperations(plan, setupName);
    const gen = await generateContourGCode({...plan, operations: ops}, model, stepBytes, opts.bridge, {
      engine: opts.engine,
      startSolid: {setupName, key: startKey, workStockBounds: boundsOf(box), mesh: workMesh},
    });
    if (!gen.ok) throw new Error(gen.error || 'no G-code');
    const gcodeModel = buildModel(gen.gcode, new Coordinate(0, 0, box.top + 5));
    if (gcodeModel.usesRotaryAxes) throw new Error('rotary axes');
    let resultWork: Manifold;
    if (pickOpSimMethod(gcodeModel, box) == 'grid') {
      const startTop = topHeights(workMesh, box), startBottom = bottomHeights(workMesh, box);
      const sim = await simulateGrid(gcodeModel, {...box, startTop, startBottom}, {loads: false});
      const {nx, ny, cell} = gridDims(box);
      const z = new Float32Array(nx * ny);
      for (let v = 0; v < nx * ny; v++) z[v] = sim.positions[3 * v + 2];
      const field = heightFieldManifold(wasm, coarsen({x0: box.x0, y0: box.y0, cell, nx, ny, z}), box, box.bottom - 1);
      garbage.push(field);
      resultWork = field.intersect(work);
    } else {
      const sim = simulateStockWith(wasm, gcodeModel, box, {start: work, keepSolid: true});
      resultWork = sim.solid ?? work.subtract(work);
    }
    garbage.push(resultWork);
    const resultModel = resultWork.transform(modelMatrix(ev));
    garbage.push(resultModel);
    return {mesh: meshOfManifold(resultModel), volume: resultModel.volume()};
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

// ------------------------------------------------------------------ chain and cache

type ChainEntry = { ok: true, mesh: SolidMesh, volume: number } | { ok: false, setup: string };

/** Results after each setup by cumulative key ([R190] Timing). */
const results = new Map<string, Promise<ChainEntry>>();
const MAX_RESULTS = 12;

/** Forgets every cached setup result (tests). */
export function clearInProcessCache() {
  results.clear();
}

/** Number of cached setup results (tests and diagnostics). */
export function inProcessCacheSize(): number {
  return results.size;
}

const stockMeshes = new Map<string, { mesh: SolidMesh, volume: number }>();

function stockSolidMesh(wasm: ManifoldToplevel, es: EvaluatedStock): { mesh: SolidMesh, volume: number } {
  const key = JSON.stringify([es.stock, es.frameBounds, es.basis, es.diameter, es.innerDiameter]);
  let hit = stockMeshes.get(key);
  if (!hit) {
    const m = stockManifold(wasm, es);
    hit = {mesh: meshOfManifold(m), volume: m.volume()};
    m.delete();
    stockMeshes.set(key, hit);
    if (stockMeshes.size > 8) stockMeshes.delete(stockMeshes.keys().next().value!);
  }
  return hit;
}

/**
 * The result after setup `k` (tab order) from the cache or computed (earlier setups first);
 * undefined when cancelled.
 */
function resultAfter(
    wasm: ManifoldToplevel, plan: MachiningPlan, model: StepModel, stepBytes: Uint8Array, keys: string[], k: number,
    target: string, count: number, opts: InProcessOptions,
): Promise<ChainEntry> {
  const name = plan.setups[k].name;
  if (setupOperations(plan, name).length == 0) {  // nothing changes in this setup
    return k > 0 && keys[k - 1] != ''
        ? resultAfter(wasm, plan, model, stepBytes, keys, k - 1, target, count, opts)
        : Promise.resolve({ok: true, ...stockSolidMesh(wasm, evaluateStock(plan.stock, model))});
  }
  const key = keys[k];
  const hit = results.get(key);
  if (hit) {
    results.delete(key);  // most recently used last
    results.set(key, hit);
    return hit;
  }
  const p = (async (): Promise<ChainEntry> => {
    const prev: ChainEntry = k > 0 && keys[k - 1] != ''
        ? await resultAfter(wasm, plan, model, stepBytes, keys, k - 1, target, count, opts)
        : {ok: true, ...stockSolidMesh(wasm, evaluateStock(plan.stock, model))};
    if (!prev.ok) return prev;
    opts.onProgress?.(`Simulating ${name} for the starting stock of ${target}\u2026`, Math.min(0.99, k / count));
    try {
      return {ok: true, ...await simulateSetupResult(wasm, plan, model, stepBytes, name, prev.mesh,
            k > 0 ? keys[k - 1] : '', opts)};
    } catch (e) {
      console.warn(`In-process stock: ${name} could not be simulated`, e);
      return {ok: false, setup: name};
    }
  })();
  results.set(key, p);
  while (results.size > MAX_RESULTS) results.delete(results.keys().next().value!);
  return p;
}

function raceSignal<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, {once: true});
    p.then(v => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    });
  });
}

/**
 * The solid `setupName` starts from, in model coordinates ([R190]): the shared stock for the first
 * setup (or when no earlier setup has operations), else what the earlier setups leave, computed on
 * demand in tab order (with `onProgress`) and cached until their operations, the stock or an earlier
 * setup change. When an earlier setup cannot be simulated it is the full stock with `message`.
 */
export async function startingSolid(
    plan: MachiningPlan, model: StepModel, stepBytes: Uint8Array, setupName: string, opts: InProcessOptions = {},
): Promise<StartingSolid> {
  const wasm = await loadManifold();
  const idx = plan.setups.findIndex(s => s.name == setupName);
  const keys = chainKeys(plan, model);
  const stock = (message?: string): StartingSolid => ({
    setupName, key: '', ...stockSolidMesh(wasm, evaluateStock(plan.stock, model)), fromSetups: [], fullStock: true,
    ...(message ? {message} : {}),
  });
  if (idx <= 0 || keys[idx - 1] == '') return stock();
  // a cancelled caller stops waiting; the computation goes on and its results stay cached
  const r = await raceSignal(resultAfter(wasm, plan, model, stepBytes, keys, idx - 1, setupName, idx, opts), opts.signal);
  opts.onProgress?.('', 1);
  if (!r) return stock();
  if (!r.ok) return stock(fullStockMessage(r.setup));
  return {
    setupName, key: keys[idx - 1], mesh: r.mesh, volume: r.volume, fullStock: false,
    fromSetups: plan.setups.slice(0, idx).map(s => s.name).filter(n => setupOperations(plan, n).length > 0),
  };
}

/**
 * Where `setupName` starts, placed in its frame ([R198]): its stock box for simulation (bounded by
 * the starting solid, with its top and lower surfaces as heights) and the payload of its generation requests.
 * `plain` (nothing built, no manifold needed) when it starts from the plain placed stock box.
 */
export async function setupStart(
    plan: MachiningPlan, model: StepModel, stepBytes: Uint8Array, setupName: string, opts: InProcessOptions = {},
): Promise<SetupStart> {
  const setup = plan.setups.find(s => s.name == setupName) ?? plan.setups[0];
  const ev = evaluateSetup(setup, model, plan.stock);
  const plainBox = (message?: string): SetupStart => ({
    setupName, key: '', plain: true, stockBox: stockBoxForSetup(ev), ...(message ? {message} : {}),
  });
  if (inProcessKey(plan, model, setup.name) == '' && plainPlacement(ev)) return plainBox();
  const start = await startingSolid(plan, model, stepBytes, setup.name, opts);
  if (start.fullStock && plainPlacement(ev)) return plainBox(start.message);
  const wasm = await loadManifold();
  const {work, box} = place(wasm, start.mesh, ev);
  try {
    const mesh = meshOfManifold(work);
    return {
      setupName, key: start.key, plain: false,
      stockBox: {...box, startTop: topHeights(mesh, box), startBottom: bottomHeights(mesh, box)},
      work: mesh,
      request: {setupName: setup.name, key: start.key, workStockBounds: boundsOf(box), mesh},
      ...(start.message ? {message: start.message} : {}),
    };
  } finally {
    work.delete();
  }
}
