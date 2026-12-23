jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fs = require('fs');
  const path = require('path');
  const url = require('url');
  const file = path.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fs.readFileSync(file, 'utf8') as string)
      .split('import.meta.url').join(JSON.stringify(url.pathToFileURL(file).href))
      .replace('await import("module")', '({createRequire: () => __require})')
      .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../step/stepModel';
import {buildModel} from '../toolpath/gcodeModel';
import {Coordinate} from '../events/eventbus';
import {CamGenerateRequest, CamGenerateResponse, requestKey, simulatePlanOperations} from './camGenerator';
import * as engine from './native/nativeCamEngine';
import {
  clearInProcessCache, fullStockMessage, inProcessKey, setupStart, SolidMesh, startingSolid,
} from './inProcessStock';
import {emptyPlan, MachiningPlan, PlanEnvironment, setPlan, setSetup, setStock} from './machiningPlan';
import {toolTypeFromName} from './camTools';
import {evaluateSetup} from './camSetup';
import {loadManifold, simulateStock} from '../toolpath/stockSim';
import {NativeIpw} from './native/nativeIpw';
import {seedIpwFromStart, SolidRayCaster, solidTopNear} from './native/nativeStartSolid';
import {DexelSimulator} from '../toolpath/dexelSim';
import {simulateGrid} from '../toolpath/heightGrid';

type V3 = [number, number, number];

/** A `lx × ly × lz` block from the origin as a STEP model: faces 1 top, 2 bottom, 3 front, 4 back, 5 left, 6 right. */
function blockModel(lx: number, ly: number, lz: number): StepModel {
  return slantedBlockModel(lx, ly, lz, 0);
}

/** {@link blockModel} with its left (-X) face leaning `slantDeg` inwards towards the top. */
function slantedBlockModel(lx: number, ly: number, lz: number, slantDeg: number): StepModel {
  const s = lz * Math.tan(slantDeg * Math.PI / 180);
  const positions: number[] = [];
  const indices: number[] = [];
  const faces: OcctBrepFace[] = [];
  const quad = (a: V3, b: V3, c: V3, d: V3) => {
    const first = indices.length / 3;
    for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
      const base = positions.length / 3;
      positions.push(...p, ...q, ...r);
      indices.push(base, base + 1, base + 2);
    }
    faces.push({first, last: indices.length / 3 - 1});
  };
  quad([s, 0, lz], [lx, 0, lz], [lx, ly, lz], [s, ly, lz]);   // top (+Z)
  quad([0, 0, 0], [0, ly, 0], [lx, ly, 0], [lx, 0, 0]);       // bottom (-Z)
  quad([0, 0, 0], [lx, 0, 0], [lx, 0, lz], [s, 0, lz]);       // front (-Y)
  quad([0, ly, 0], [s, ly, lz], [lx, ly, lz], [lx, ly, 0]);   // back (+Y)
  quad([0, 0, 0], [s, 0, lz], [s, ly, lz], [0, ly, 0]);       // left (-X)
  quad([lx, 0, 0], [lx, ly, 0], [lx, ly, lz], [lx, 0, lz]);   // right (+X)
  const res: OcctResult = {
    success: true,
    meshes: [{
      name: 'block', brep_faces: faces,
      attributes: {position: {array: new Float32Array(positions)}},
      index: {array: new Uint32Array(indices)},
    }],
  };
  return buildStepModel(res, 'block.step', 'local');
}

const env = (model: StepModel): PlanEnvironment => ({
  model,
  toolName: n => n == 1 ? '10mm flat 3FL' : n == 2 ? '3mm flat 2FL' : undefined,
  toolType: name => toolTypeFromName(name),
});

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error((r as unknown as { error: string }).error);
  return r as Extract<T, { ok: true }>;
}

function bboxOf(mesh: SolidMesh): { min: V3, max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < mesh.vert.length; v += 3) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], mesh.vert[v + k]);
      max[k] = Math.max(max[k], mesh.vert[v + k]);
    }
  }
  return {min, max};
}

const bytes = new Uint8Array(0);

beforeEach(() => clearInProcessCache());

afterEach(() => jest.restoreAllMocks());

describe('in-process stock across setups (inProcessStock.ts)', () => {
  test('[E132] [R190] [R198] Setup 2 (-Z up) starts from the 10 mm block Setup 1 faced and its facing cuts the bottom only', async () => {
    const model = blockModel(40, 20, 10);
    let plan = emptyPlan(model);
    plan = ok(setStock(plan, {shape: 'box', marginTopMm: 1}, env(model))).plan;
    plan = ok(setSetup(plan, {name: 'Setup 2', upAxis: '-Z'}, env(model))).plan;
    plan = ok(setPlan(plan, {name: 'Two sides', operations: [
      {type: 'face', name: 'Face top', setup: 'Setup 1', toolNumber: 1, faceIds: [1]},
      {type: 'face', name: 'Face bottom', setup: 'Setup 2', toolNumber: 1, faceIds: [2]},
    ]}, env(model))).plan;

    const s1 = await startingSolid(plan, model, bytes, 'Setup 1');
    expect(s1.fullStock).toBe(true);
    expect(s1.volume).toBeCloseTo(40 * 20 * 11, 3);

    const progress: string[] = [];
    const s2 = await startingSolid(plan, model, bytes, 'Setup 2', {onProgress: t => t && progress.push(t)});
    expect(s2.fullStock).toBe(false);
    expect(s2.message).toBeUndefined();
    expect(s2.fromSetups).toEqual(['Setup 1']);
    expect(progress).toEqual(['Simulating Setup 1 for the starting stock of Setup 2\u2026']);
    expect(s2.volume).toBeCloseTo(40 * 20 * 10, 0);
    const bb = bboxOf(s2.mesh);
    expect(bb.max[2]).toBeCloseTo(10, 3);
    expect(bb.min[2]).toBeCloseTo(0, 3);

    const start = await setupStart(plan, model, bytes, 'Setup 2');
    expect(start.plain).toBe(false);
    expect(start.stockBox.top - start.stockBox.bottom).toBeCloseTo(10, 3);
    expect(start.stockBox.top).toBeCloseTo(0, 6);  // stock top: the untouched stock bottom, the part's bottom
    expect(start.request!.workStockBounds.min[2]).toBeCloseTo(-10, 3);

    const sim = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes);
    if (!sim.ok) throw new Error(sim.error);
    expect(sim.stockBox.top - sim.stockBox.bottom).toBeCloseTo(10, 3);
    expect(sim.stockMesh.volume).toBeCloseTo(40 * 20 * 10, 0);
    expect(sim.stockMesh.removedVolume).toBeCloseTo(0, 0);
    const cutZ = sim.gcodeModel.moves.filter(m => m.kind != 0).map(m => Math.min(m.z0, m.z1));
    expect(Math.min(...cutZ)).toBeGreaterThan(-1e-3);  // never below the bottom (its stock top)

    // without in-process stock Setup 2 would start from the full 11 mm stock
    const full = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes, {inProcess: false});
    if (!full.ok) throw new Error(full.error);
    expect(full.stockMesh.volume).toBeCloseTo(40 * 20 * 11, 0);
  });

  test('[E140] [R200] [R190] a second +Z setup facing the faced top makes no passes in the air above it', async () => {
    const model = blockModel(40, 20, 10);
    let plan = emptyPlan(model);
    plan = ok(setStock(plan, {shape: 'box', marginTopMm: 1}, env(model))).plan;
    plan = ok(setSetup(plan, {name: 'Setup 2', upAxis: '+Z', rotationDeg: 90}, env(model))).plan;
    plan = ok(setPlan(plan, {name: 'Twice', operations: [
      {type: 'face', name: 'Face 1', setup: 'Setup 1', toolNumber: 1, faceIds: [1], stepdownMm: 0.5},
      {type: 'face', name: 'Face 2', setup: 'Setup 2', toolNumber: 1, faceIds: [1], stepdownMm: 0.5},
    ]}, env(model))).plan;
    const levels = (gcode: string) => {
      const m = buildModel(gcode, new Coordinate(0, 0, 10));
      return [...new Set(m.moves.filter(mv => mv.kind != 0 && mv.z0 == mv.z1).map(mv => Math.round(mv.z0 * 1000) / 1000))].sort((a, b) => a - b);
    };
    const first = await simulatePlanOperations(plan, [plan.operations[0]], model, bytes);
    if (!first.ok) throw new Error(first.error);
    expect(levels(first.gcode)).toEqual([-1, -0.5]);  // 1 mm off the 11 mm stock in two passes
    const inProcess = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes);
    const fullStock = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes, {inProcess: false});
    if (!inProcess.ok || !fullStock.ok) throw new Error('simulation failed');
    expect(levels(fullStock.gcode)).toEqual([-1, -0.5]);  // the same passes again, all in the air
    expect(inProcess.stockBox.top).toBeCloseTo(-1, 3);   // its stock top is the faced top
    expect(Math.max(...levels(inProcess.gcode))).toBeLessThanOrEqual(-1 + 1e-3);
    expect(inProcess.stockMesh.removedVolume).toBeCloseTo(0, 0);
  });

  test('[E136] [R190] [R198] a tilted Setup 1 starts from the turned stock block, not its bounding box', async () => {
    const model = blockModel(40, 20, 10);
    let plan = emptyPlan(model);
    plan = ok(setSetup(plan, {name: 'Setup 1', tiltAxis: 'Y', tiltDeg: 10}, env(model))).plan;
    const s1 = await startingSolid(plan, model, bytes, 'Setup 1');
    expect(s1.fullStock).toBe(true);
    expect(s1.volume).toBeCloseTo(8000, 3);
    const start = await setupStart(plan, model, bytes, 'Setup 1');
    expect(start.plain).toBe(false);
    const b = start.stockBox;
    expect(b.x1 - b.x0).toBeCloseTo(41.13, 2);
    expect(b.top - b.bottom).toBeCloseTo(16.79, 2);
    // the top surface follows the turned block: its ends are 7–10 mm below its highest edge
    const h = b.startTop!;
    const row = Array.from(h.z.subarray(Math.round(h.ny / 2) * h.nx, Math.round(h.ny / 2) * h.nx + h.nx));
    expect(Math.max(...row)).toBeCloseTo(b.top, 0);
    expect(row[0]).toBeLessThan(b.top - 6);
    expect(row[row.length - 1]).toBeLessThan(b.top - 6);

    // a face pass 1 mm below the stock top only removes the turned block's highest corner
    plan = ok(setPlan(plan, {name: 'Tilted', operations: [
      {type: 'contour', name: 'Skim', setup: 'Setup 1', toolDescription: '3mm flat 2FL', stepdownMm: 2},
    ]}, env(model))).plan;
    // a stubbed engine: a raster 1 mm below the stock top
    jest.spyOn(engine, 'generateNativeRequest').mockImplementation(async req => ({
      ok: true,
      gcode: rasterGCode(req, -1),
      operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok' as const, moves: 10})),
    }));
    const sim = await simulatePlanOperations(plan, plan.operations, model, bytes);
    if (!sim.ok) throw new Error(sim.error);
    expect(sim.stockMesh.volume + sim.stockMesh.removedVolume).toBeCloseTo(8000, 0);
    expect(sim.stockMesh.removedVolume).toBeGreaterThan(0);
    expect(sim.stockMesh.removedVolume).toBeLessThan(0.2 * 20 * 41.13 * 1);  // a sliver, not a 1 mm layer
  });

  test('[E148] [R209] [R198] a tilted block\'s columns run from its tilted bottom to its top: no material under it in the grid or the Dexel playback', async () => {
    const model = blockModel(40, 20, 10);
    let plan = emptyPlan(model);
    plan = ok(setSetup(plan, {name: 'Setup 1', tiltAxis: 'Y', tiltDeg: 10}, env(model))).plan;
    const b = (await setupStart(plan, model, bytes, 'Setup 1')).stockBox;
    // the lower surface rises with the turned block: one end at the box bottom, the other ~7 mm up
    const lo = b.startBottom!;
    const mid = Math.round(lo.ny / 2) * lo.nx;
    const row = Array.from(lo.z.subarray(mid, mid + lo.nx)).filter(z => Number.isFinite(z));
    expect(Math.min(...row)).toBeCloseTo(b.bottom, 0);
    expect(Math.max(...row)).toBeGreaterThan(b.bottom + 6);
    // the Dexel playback starts with the block itself (8000 mm³), not columns down to the box bottom
    const dexel = new DexelSimulator(buildModel('G0 Z30\n', new Coordinate(0, 0, b.top + 5)), b);
    expect(dexel.remainingVolume()).toBeCloseTo(8000, -2);
    expect(Math.abs(dexel.remainingVolume() - 8000)).toBeLessThan(80);
    // a raster 1 mm above the box bottom removes the whole block but a sliver at its lowest edge, and
    // the height grid counts only the block's material as removed and shows none under it
    const req = {setup: {workStockBounds: {min: [b.x0, b.y0, b.bottom], max: [b.x1, b.y1, b.top]}}} as unknown as CamGenerateRequest;
    const gcode = buildModel(rasterGCode(req, b.bottom + 1 - b.top), new Coordinate(0, 0, b.top + 5));
    const grid = await simulateGrid(gcode, b, {loads: false});
    expect(grid.volume).toBeLessThan(100);
    expect(grid.volume + grid.removedVolume).toBeCloseTo(8000, -2);
    // uncut, the grid's mesh has the tilted underside: nothing near its higher end reaches the box bottom
    const uncut = await simulateGrid(buildModel('G0 Z30\n', new Coordinate(0, 0, b.top + 5)), b, {loads: false});
    expect(uncut.volume).toBeCloseTo(8000, -2);
    // (the turned block's bottom rises towards -X: 5 mm in it is ~6 mm above the box bottom)
    let lowest = Infinity;
    for (const v of uncut.index!) {
      if (uncut.positions[3 * v] < b.x0 + 5) lowest = Math.min(lowest, uncut.positions[3 * v + 2]);
    }
    expect(lowest).toBeGreaterThan(b.bottom + 5);
  });

  test('[E149] [R210] [R200] a contour on a turned block steps from its edge, not the turned stock top: 2 rough passes, 1 finish pass', async () => {
    // a 40 × 20 × 10 block whose -X end slants 10° inwards towards the top; tilting it makes that end vertical
    const model = slantedBlockModel(40, 20, 10, 10);
    const height = 10 / Math.cos(10 * Math.PI / 180);
    const plan = slantedEndPlan(model, height);
    const sim = await simulatePlanOperations(plan, plan.operations, model, bytes);
    if (!sim.ok) throw new Error(sim.error);
    const plunges = (op: string) => {
      const part = sim.gcode.split(`(OP ${op})`)[1].split('(OP ')[0];
      return part.split('\n').filter(l => /^G1 Z-?[\d.]+ F/.test(l)).map(l => Number(l.slice(4).split(' ')[0]));
    };
    const top = sim.evalSetup.workStockBounds.max[2];
    const edgeTop = Math.max(...plunges('Finish')) + height;  // the finish goes the full face height
    expect(top - edgeTop).toBeGreaterThan(5);  // the turned stock box top is far above the edge
    expect(plunges('Rough').map(z => +(edgeTop - z).toFixed(2))).toEqual([4.5, 9]);
    expect(plunges('Finish')).toHaveLength(1);
  });

  test('[E150] [R211] a contour on a turned block rapids to 2 mm above the material within tool radius + 3 mm of its entry and feeds from there; a plain block keeps the stock-top clearance', async () => {
    const model = slantedBlockModel(40, 20, 10, 10);
    const height = 10 / Math.cos(10 * Math.PI / 180);
    const plan = slantedEndPlan(model, height);
    const sim = await simulatePlanOperations(plan, plan.operations, model, bytes);
    if (!sim.ok) throw new Error(sim.error);
    const top = sim.evalSetup.workStockBounds.max[2];
    /** Per feed plunge (`G1 Z…` alone): the height it starts from and its depth. */
    const plunges = (gcode: string) => {
      const out: Array<{ from: number, to: number }> = [];
      let z = Infinity;
      for (const l of gcode.split('\n')) {
        const m = /^G([01]) .*Z(-?[\d.]+)/.exec(l);
        if (!m) continue;
        const nz = Number(m[2]);
        if (m[1] == '1' && /^G1 Z/.test(l) && nz < z) out.push({from: z, to: nz});
        z = nz;
      }
      return out;
    };
    const p = plunges(sim.gcode);
    expect(p).toHaveLength(3);  // 2 rough passes and 1 finish pass
    const work = (await setupStart(plan, model, bytes, 'Setup 1')).work!;
    const entries = sim.gcode.split('\n').filter(l => /^G0 X/.test(l)).map(l => {
      const m = /X(-?[\d.]+) Y(-?[\d.]+)/.exec(l)!;
      return [Number(m[1]), Number(m[2])] as [number, number];
    });
    p.forEach(({from, to}, k) => {
      // 2 mm above all the material within the tool radius + 3 mm of the entry, and the plunge depth
      const near = solidTopNear(work, [{pts: [entries[k]], closed: false}], 1.5 + 3);
      expect(Number.isFinite(near)).toBe(true);  // the block's edge is within reach of the entry
      expect(from).toBeGreaterThanOrEqual(Math.max(near, to) + 2 - 1e-3);
      expect(from).toBeLessThan(top - 1);  // the rapid still went below the stock box top
    });
    expect(sim.warnings.filter(w => /rapid/.test(w))).toEqual([]);  // rapids in the air are not cuts
    const grid = await simulateGrid(sim.gcodeModel, sim.stockBox, {loads: false});
    expect(grid.warnings.filter(w => /rapid/.test(w))).toEqual([]);

    // a plain (untilted) block: the plunge still feeds from 1 mm above the stock top
    const flat = blockModel(40, 20, 10);
    let flatPlan = emptyPlan(flat);
    const edge = flat.edges.find(e => e.faceIds.includes(1) && e.faceIds.includes(5))!;
    flatPlan = ok(setPlan(flatPlan, {name: 'Flat', operations: [
      {type: 'contour', name: 'Edge', setup: 'Setup 1', toolDescription: '3mm flat 2FL', side: 'outside',
        edgeIds: [edge.id], depthMm: 4, stepdownMm: 4},
    ]}, env(flat))).plan;
    const flatSim = await simulatePlanOperations(flatPlan, flatPlan.operations, flat, bytes);
    if (!flatSim.ok) throw new Error(flatSim.error);
    const flatTop = flatSim.evalSetup.workStockBounds.max[2];
    expect(plunges(flatSim.gcode).map(q => +q.from.toFixed(3))).toEqual([+(flatTop + 1).toFixed(3)]);
  });

  describe('chain of setups with a scripted engine', () => {
    const model = blockModel(40, 20, 10);
    /** Per setup: the slots (Y positions) its program cuts, or null to fail. */
    let script: Record<string, number[] | null>;
    let calls: string[];
    const scripted = async (req: CamGenerateRequest): Promise<CamGenerateResponse> => {
      calls.push(req.setup.name);
      const ys = script[req.setup.name];
      if (!ys) return {ok: false, gcode: '', operations: [], error: 'scripted failure'};
      return {
        ok: true,
        gcode: slotsGCode(ys),
        operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok' as const, moves: 4})),
      };
    };
    const SLOT = (20 * 3 + Math.PI * 1.5 * 1.5) * 2;  // 20 mm slot, Ø3, 2 deep

    function threeSetups(): MachiningPlan {
      let plan = emptyPlan(model);
      plan = ok(setSetup(plan, {name: 'Setup 2', upAxis: '+Z'}, env(model))).plan;
      plan = ok(setSetup(plan, {name: 'Setup 3', upAxis: '+Z'}, env(model))).plan;
      return ok(setPlan(plan, {name: 'Three', operations: ['Setup 1', 'Setup 2', 'Setup 3'].map(setup => (
        {type: 'contour', name: `Slots ${setup}`, setup, toolDescription: '3mm flat 2FL', stepdownMm: 2}))}, env(model))).plan;
    }

    beforeEach(() => {
      jest.spyOn(engine, 'generateNativeRequest').mockImplementation(scripted);
      calls = [];
      script = {'Setup 1': [-5], 'Setup 2': [-5, 5], 'Setup 3': [0]};
    });

    test('[E137] [R190] [R198] material carries over through three setups; re-cutting a slot an earlier setup made removes nothing', async () => {
      const plan = threeSetups();
      const s2 = await startingSolid(plan, model, bytes, 'Setup 2');
      expect(s2.volume).toBeCloseTo(8000 - SLOT, 0);
      const sim2 = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes);
      if (!sim2.ok) throw new Error(sim2.error);
      expect(sim2.stockMesh.removedVolume).toBeCloseTo(SLOT, 0);  // only the new slot at Y5
      const s3 = await startingSolid(plan, model, bytes, 'Setup 3');
      expect(s3.fromSetups).toEqual(['Setup 1', 'Setup 2']);
      expect(s3.volume).toBeCloseTo(8000 - 2 * SLOT, 0);
      const start3 = await setupStart(plan, model, bytes, 'Setup 3');
      const h = start3.stockBox.startTop!;
      const at = (x: number, y: number) => h.z[Math.round((y - h.y0) / h.cell) * h.nx + Math.round((x - h.x0) / h.cell)];
      expect(at(0, -5)).toBeCloseTo(-2, 3);  // both slots are in Setup 3's starting top surface
      expect(at(0, 5)).toBeCloseTo(-2, 3);
      expect(at(0, 0)).toBeCloseTo(0, 3);
    });

    test('[E137] [R198] height-grid setups carry over too: the material below the grid, intersected with the start', async () => {
      const plan = threeSetups();
      jest.spyOn(engine, 'generateNativeRequest').mockImplementation(async req => ({
        ok: true,
        gcode: slotsGCode([0], 'BALL', 6),
        operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok' as const, moves: 4})),
      }));
      // a Ø6 ball slot 2 deep and 20 long: a circular segment swept along it plus two spherical caps
      const segment = 9 * Math.acos(1 / 3) - Math.sqrt(8);
      const ballSlot = segment * 20 + Math.PI * 4 * 7 / 3;
      const s2 = await startingSolid(plan, model, bytes, 'Setup 2');
      expect(8000 - s2.volume).toBeGreaterThan(0.95 * ballSlot);
      expect(8000 - s2.volume).toBeLessThan(1.02 * ballSlot);
      const sim2 = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes);
      if (!sim2.ok) throw new Error(sim2.error);
      expect(sim2.method).toBe('grid');
      expect(sim2.stockMesh.removedVolume).toBeLessThan(0.1 * ballSlot);  // the same slot again: (almost) all air
      expect(Math.abs(sim2.stockMesh.volume - s2.volume)).toBeLessThan(0.01 * s2.volume);  // grid sampling
    });

    test('[E138] [R190] [R201] [R133] earlier setups run once in tab order, stay cached, and an edit recomputes from the first changed setup', async () => {
      let plan = threeSetups();
      const progress: string[] = [];
      await Promise.all([
        startingSolid(plan, model, bytes, 'Setup 3', {onProgress: t => t && progress.push(t)}),
        startingSolid(plan, model, bytes, 'Setup 3'),
      ]);
      expect(calls).toEqual(['Setup 1', 'Setup 2']);
      expect(progress).toEqual([
        'Simulating Setup 1 for the starting stock of Setup 3\u2026', 'Simulating Setup 2 for the starting stock of Setup 3\u2026']);
      calls = [];
      await startingSolid(plan, model, bytes, 'Setup 2');
      await startingSolid(plan, model, bytes, 'Setup 3');
      expect(calls).toEqual([]);

      const key3 = requestKey(plan, model, [plan.operations[2]]);
      expect(inProcessKey(plan, model, 'Setup 1')).toBe('');
      // Setup 2 changes: Setup 1's result is kept
      plan = {...plan, operations: plan.operations.map((o, i) => i == 1 ? {...o, stepdownMm: 1} : o)};
      expect(requestKey(plan, model, [plan.operations[2]])).not.toBe(key3);
      await startingSolid(plan, model, bytes, 'Setup 3');
      expect(calls).toEqual(['Setup 2']);
      // the stock changes: everything again
      calls = [];
      plan = ok(setStock(plan, {marginTopMm: 1}, env(model))).plan;
      await startingSolid(plan, model, bytes, 'Setup 3');
      expect(calls).toEqual(['Setup 1', 'Setup 2']);
    });

    test('[E139] [R190] [M28] when an earlier setup cannot be simulated, later setups start from the full stock with a message', async () => {
      const plan = threeSetups();
      script['Setup 1'] = null;
      const s2 = await startingSolid(plan, model, bytes, 'Setup 2');
      expect(s2.fullStock).toBe(true);
      expect(s2.message).toBe('Starting from full stock: Setup 1 could not be simulated');
      expect(s2.message).toBe(fullStockMessage('Setup 1'));
      const s3 = await startingSolid(plan, model, bytes, 'Setup 3');
      expect(s3.message).toBe(fullStockMessage('Setup 1'));
      expect(s3.volume).toBeCloseTo(8000, 3);
      const sim = await simulatePlanOperations(plan, [plan.operations[1]], model, bytes);
      if (!sim.ok) throw new Error(sim.error);
      expect(sim.warnings[0]).toBe(fullStockMessage('Setup 1'));
      expect(sim.stockMesh.volume + sim.stockMesh.removedVolume).toBeCloseTo(8000, 0);
    });
  });

  test('[R200] [R198] the native engine sees space outside the starting solid as cleared, and leftover rays end where they leave it', async () => {
    const wasm = await loadManifold();
    // an L-shaped start: a 20 × 20 × 10 block with its +X half lowered to 5 mm
    const a = wasm.Manifold.cube([20, 20, 5]);
    const b = wasm.Manifold.cube([10, 20, 5]).translate([0, 0, 5]);
    const l = wasm.Manifold.union(a, b);
    const g = l.getMesh();
    const mesh = {vert: Float32Array.from(g.vertProperties), tri: Uint32Array.from(g.triVerts)};
    [a, b, l].forEach(m => m.delete());

    const ipw = new NativeIpw(wasm, 10);
    expect(seedIpwFromStart(wasm, ipw, mesh)).toBeGreaterThan(0);
    const upper = ipw.clearedAtZ(7.5);
    expect(upper).not.toBeNull();
    const inside = wasm.CrossSection.square([9.8, 19.8]).translate([0.1, 0.1]);
    const airAbove = wasm.CrossSection.square([9.8, 19.8]).translate([10.1, 0.1]);
    expect(upper!.intersect(inside).area()).toBeCloseTo(0, 3);
    expect(upper!.intersect(airAbove).area()).toBeCloseTo(9.8 * 19.8, 1);
    const lower = ipw.clearedAtZ(2.5);
    expect(lower == null || lower.intersect(wasm.CrossSection.square([19.8, 19.8]).translate([0.1, 0.1])).area() < 1e-6).toBe(true);
    expect(ipw.clearedAtZ(5)).toBeNull();  // on a level boundary: material assumed
    [upper!, inside, airAbove, lower].forEach(c => c?.delete());
    ipw.dispose();

    const rays = new SolidRayCaster(mesh);
    expect(rays.exit(15, 10, 1, 0, 0, 1)).toBeCloseTo(4, 6);   // up through the lowered half
    expect(rays.exit(5, 10, 1, 0, 0, 1)).toBeCloseTo(9, 6);    // up through the full height
    expect(rays.exit(15, 10, 7, 0, 0, 1)).toBe(0);             // starts in the air
    expect(rays.exit(5, 10, 10, 0, 0, 1)).toBe(0);             // on the top, facing out
    expect(rays.exit(5, 10, 1, 1, 0, 0)).toBeCloseTo(15, 6);   // sideways below the step
    expect(rays.exit(5, 10, 1, 0, 0, 1, 3)).toBe(3);           // capped
  });

  test('[E218] [R198] [R155] setupStart attaches startMesh so a Setup 1 through-hole stays open horizontally in Setup 2 Dexel and 2.5D simulation', async () => {
    const model = blockModel(20, 20, 20);
    let plan = emptyPlan(model);
    plan = ok(setSetup(plan, {name: 'Setup 2', upAxis: '+X'}, env(model))).plan;
    plan = ok(setPlan(plan, {name: 'Cross hole', operations: [
      {type: 'contour', name: 'Through hole', setup: 'Setup 1', toolNumber: 1},
      {type: 'contour', name: 'Top skim', setup: 'Setup 2', toolNumber: 2},
    ]}, env(model))).plan;

    // Setup 1 (+Z up) drills a Ø8 through-hole centered at the block center (0, 0) all the way through Z
    jest.spyOn(engine, 'generateNativeRequest').mockImplementation(async req => {
      if (req.setup.name == 'Setup 1') {
        const gcode = [
          '(TOOL T1 TYPE=FLAT D=8.000)',
          'G21 G90 G54',
          'M3 S12000',
          'G0 Z5',
          'G0 X0 Y0',
          'G1 Z-22 F200',
          'G0 Z5',
          'M5',
          'M30',
        ].join('\n') + '\n';
        return {ok: true, gcode, operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok' as const, moves: 4}))};
      }
      const gcode = [
        '(TOOL T2 TYPE=FLAT D=3.000)',
        'G21 G90 G54',
        'M3 S12000',
        'G0 Z5',
        'G0 X-5 Y0',
        'G1 Z-1 F200',
        'G1 X5 Y0 F600',
        'G0 Z5',
        'M5',
        'M30',
      ].join('\n') + '\n';
      return {ok: true, gcode, operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok' as const, moves: 4}))};
    });

    // Setup 1's vertical Ø8 through-hole becomes a horizontal side bore along Setup 2's axis!
    const start = await setupStart(plan, model, bytes, 'Setup 2');
    expect(start.plain).toBe(false);
    expect(start.stockBox.startMesh).toBeDefined();
    expect(start.stockBox.startMesh!.tri.length).toBeGreaterThan(0);
    expect(start.stockBox.startTop).toBeDefined();
    expect(start.stockBox.startBottom).toBeDefined();

    const expectedVol = 20 * 20 * 20 - Math.PI * 4 * 4 * 20;  // ~6994.7 mm^3
    const empty = buildModel('G21 G90\nG0 Z5\n', new Coordinate(0, 0, 5));
    const dexel = new DexelSimulator(empty, start.stockBox, {cellSize: 0.5});
    // Center column passes straight across the horizontal Ø8 bore -> 2 disjoint intervals (floor & roof around the bore)
    const cx = (start.stockBox.x0 + start.stockBox.x1) / 2;
    const cy = (start.stockBox.y0 + start.stockBox.y1) / 2;
    const centerIntervals = dexel.columnIntervalsAt(cx, cy);
    expect(centerIntervals).toHaveLength(2);
    expect(centerIntervals[1][0] - centerIntervals[0][1]).toBeCloseTo(8, 0);  // Ø8 bore opening
    expect(Math.abs(dexel.remainingVolume() - expectedVol)).toBeLessThan(120);

    // 2.5D simulateStock without explicit options.start also honors stockBox.startMesh automatically
    const skim = buildModel('(TOOL T2 TYPE=FLAT D=3)\nG21 G90\nG0 Z5\nG0 X-5 Y0\nG1 Z-1 F200\nG1 X5 Y0 F600\nG0 Z5\nM30\n', new Coordinate(0, 0, 5));
    const layers = await simulateStock(skim, start.stockBox);
    expect(layers.volume + layers.removedVolume).toBeCloseTo(expectedVol, -1);
    expect(layers.volume).toBeLessThan(expectedVol);
  });
});

/** Slots along X from X-10 to X10 at the given Y positions, 2 mm deep (Ø3 flat end mill by default). */
function slotsGCode(ys: number[], type = 'FLAT', d = 3): string {
  const lines = [`(TOOL T2 TYPE=${type} D=${d.toFixed(3)})`, 'G21 G90 G54', 'M3 S12000', 'G0 Z5'];
  for (const y of ys) {
    lines.push(`G0 X-10 Y${y}`, 'G1 Z-2 F200', 'G1 X10 F800', 'G0 Z5');
  }
  lines.push('M5', 'M30');
  return lines.join('\n') + '\n';
}

/** A raster over the request's whole stock bounds at depth `z` (work coordinates) with a Ø3 flat end mill. */
/** A slanted-end block tilted so its end is vertical, with a rough and a finish contour on the end's top edge ([E149]). */
function slantedEndPlan(model: StepModel, height: number): MachiningPlan {
  const face = model.faces[4];  // the slanted end
  const edge = model.edges.find(e => e.faceIds.includes(1) && e.faceIds.includes(5))!;
  let plan = emptyPlan(model);
  for (const deg of [10, -10]) {
    plan = ok(setSetup(plan, {name: 'Setup 1', tiltAxis: 'Y', tiltDeg: deg}, env(model))).plan;
    const ev = evaluateSetup(plan.setups[0], model, plan.stock);
    const n = face.normal!;
    if (Math.abs(ev.basis[2][0] * n[0] + ev.basis[2][1] * n[1] + ev.basis[2][2] * n[2]) < 1e-6) break;
  }
  plan = ok(setPlan(plan, {name: 'Slant', operations: [
    {type: 'contour', name: 'Rough', setup: 'Setup 1', toolDescription: '3mm flat 2FL', side: 'outside',
      edgeIds: [edge.id], depthMm: 9, stepdownMm: 4.5, stockToLeaveMm: 0.2},
    {type: 'contour', name: 'Finish', setup: 'Setup 1', toolDescription: '3mm flat 2FL', side: 'outside',
      edgeIds: [edge.id], depthMm: height, stepdownMm: height},
  ]}, env(model))).plan;
  return plan;
}

function rasterGCode(req: CamGenerateRequest, z: number): string {
  const {min, max} = req.setup.workStockBounds;
  const lines = ['(TOOL T2 TYPE=FLAT D=3.000)', 'G21 G90 G54', 'M3 S12000', `G0 Z${max[2] + 5}`, `G0 X${min[0] - 2} Y${min[1]}`,
    `G1 Z${max[2] + z} F200`];
  let dir = 1;
  for (let y = min[1]; y <= max[1] + 1e-9; y += 2) {
    lines.push(`G1 Y${y.toFixed(3)} F800`, `G1 X${(dir > 0 ? max[0] + 2 : min[0] - 2).toFixed(3)}`);
    dir = -dir;
  }
  lines.push(`G0 Z${max[2] + 5}`, 'M5', 'M30');
  return lines.join('\n') + '\n';
}
