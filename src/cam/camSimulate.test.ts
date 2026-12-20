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

import * as fs from 'fs';
import * as path from 'path';
import {Coordinate} from '../events/eventbus';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {buildModel} from '../toolpath/gcodeModel';
import type {StockMesh} from '../toolpath/stockBox';
import {OpSimOutcome, stockBoxForSetup} from './camGenerator';
import {evaluateSetup} from './camSetup';
import {cutStats, executeSimulateOperations, movesByOperation, NO_SIMULATOR_ERROR} from './camSimulate';
import {buildDeviations, planDeviation} from './camDeviation';
import {CamAgentContext, describeCamToolActivity, describeCamToolUsage, executeCamTool, toolTypeFromName} from './camTools';
import {emptyPlan, MachiningPlan, PlanEnvironment, PlanOperation, setPlan, setSetup} from './machiningPlan';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let model: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
  model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
});

const env = (): PlanEnvironment => ({
  model,
  toolName: n => n == 1 ? '3mm flat 2FL' : undefined,
  toolType: name => toolTypeFromName(name),
});

const GCODE = [
  '(STOCK L=10.000 W=10.000 H=10.000)',
  '(3mm flat 2FL)',
  '(TOOL T1 TYPE=FLAT D=3.000)',
  'G21 G90 G17 G54',
  '(Outer contour)',
  'M3 S12000',
  'G0 Z5',
  'G0 X-4 Y-4',
  'G1 Z-2 F200',
  'G1 X4 F800',
  'G1 Y4',
  'G0 Z5',
  '(Inner pocket)',
  'G0 X0 Y0',
  'G1 Z-1 F200',
  'G2 X2 Y0 I1 J0 F800',
  'G1 Z-3 F200',
  'G1 X0 F800',
  'G0 Z5',
  'M5',
  'M30',
  '',
].join('\n');

function makePlan(): MachiningPlan {
  const res = setPlan(emptyPlan(model), {
    name: 'Cube',
    operations: [
      {type: 'contour', name: 'Outer contour', toolNumber: 1, side: 'outside'},
      {type: 'pocket', name: 'Inner pocket', toolNumber: 1, faceIds: [6]},
      {type: 'tap', name: 'Tap holes', toolDescription: 'M5 tap'},
    ],
  }, env());
  if (!res.ok) throw new Error(res.error);
  return res.plan;
}

function okOutcome(plan: MachiningPlan, ops: PlanOperation[], extra: Partial<Extract<OpSimOutcome, { ok: true }>> = {}): OpSimOutcome {
  const evalSetup = evaluateSetup(plan.setups.find(s => s.name == ops[0].setup)!, model, plan.stock);
  const stockBox = stockBoxForSetup(evalSetup);
  const stockMesh: StockMesh = {
    positions: new Float32Array(0), colors: new Float32Array(0), legend: [],
    volume: 960.5, removedVolume: 39.5, levels: 3, warnings: [], millis: 3,
  };
  return {
    ok: true,
    opIds: ops.map(o => o.id),
    opNames: ops.map(o => o.name),
    label: ops.length == 1 ? ops[0].name : `${ops.length} operations`,
    gcode: GCODE,
    gcodeModel: buildModel(GCODE, new Coordinate(0, 0, stockBox.top + 5)),
    stockBox,
    stockMesh,
    evalSetup,
    warnings: ['Shank touches stock', 'Shank touches stock'],
    opResults: ops.map(o => ({id: o.id, name: o.name, type: o.type, status: 'ok' as const, moves: 6, cycleTime: '00:00:12'})),
    method: 'layers',
    gouge: {checked: true, toleranceMm: 0.02, ok: true, volumeMm3: 0, locationCount: 0, locations: [], operations: [], seconds: 0.3},
    ...extra,
  };
}

function makeCtx(plan: MachiningPlan, overrides: Partial<CamAgentContext> = {}): CamAgentContext {
  return {
    model,
    selectedFaceIds: [],
    selectedEdgeIds: [],
    partVisible: [true],
    showEdges: true,
    showAxes: true,
    selectFaces: () => [],
    selectEdges: () => [],
    clearSelection: () => {},
    setView: jest.fn(),
    captureViewport: () => 'LIVEVIEW',
    plan,
    commitPlan: jest.fn(),
    activeSetupName: 'Setup 1',
    simulateOperations: jest.fn(async (ops: PlanOperation[]) => okOutcome(plan, ops)),
    captureSimulation: jest.fn(() => 'SIMPNG'),
    ...overrides,
  };
}

describe('CAM agent simulate_operations tool (camSimulate.ts)', () => {
  test('[R123] validates arguments and requires a loaded model', async () => {
    const plan = makePlan();
    const run = (args: Record<string, unknown>, ctx = makeCtx(plan)) => executeSimulateOperations(args, ctx);

    expect((await run({view: 'bottom'})).data.error).toContain('Invalid view');
    expect((await run({operationIds: 'all'})).data.error).toContain('operationIds');
    expect((await run({operationIds: [1.5]})).data.error).toContain('operationIds');
    expect((await run({operationIds: [99]})).data.error).toContain('not in the plan: 99');
    expect((await run({gougeCheck: 'yes'})).data.error).toContain('gougeCheck must be true or false');
    expect((await run({operationIds: [3]})).data).toMatchObject({
      error: expect.stringContaining('None of these operations'),
      skipped: [{id: 3, status: 'skipped'}],
    });
    expect((await run({}, makeCtx(plan, {model: undefined}))).data.error).toContain('No STEP model');

    // Without a loaded STEP file the context has no simulateOperations backend
    const noSim = await run({}, makeCtx(plan, {simulateOperations: undefined}));
    expect(noSim.isError).toBe(true);
    expect(noSim.data.error).toBe(NO_SIMULATOR_ERROR);

    // the synchronous executor never runs it
    expect(executeCamTool('simulate_operations', {}, makeCtx(plan)).isError).toBe(true);
  });

  test('[E61] [R123] simulates the active setup and returns compact per-operation results with a silent image', async () => {
    const plan = makePlan();
    const ctx = makeCtx(plan);
    const out = await executeSimulateOperations({view: 'top', showToolpath: true}, ctx);

    // default selection: supported ops of the active setup (the tap stub is not simulated)
    expect(ctx.simulateOperations).toHaveBeenCalledTimes(1);
    const [ops, opts] = (ctx.simulateOperations as jest.Mock).mock.calls[0];
    expect(ops.map((o: PlanOperation) => o.name)).toEqual(['Outer contour', 'Inner pocket']);
    expect(opts).toMatchObject({gougeCheck: true});
    expect(ctx.captureSimulation).toHaveBeenCalledWith(expect.objectContaining({ok: true}), {view: 'top', showToolpath: true});
    expect(out.isError).toBeUndefined();
    expect(out.imagePngBase64).toBe('SIMPNG');
    // never touches the plan or the live view
    expect(ctx.commitPlan).not.toHaveBeenCalled();
    expect(ctx.setView).not.toHaveBeenCalled();

    const d = out.data as any;
    expect(d.setup).toBe('Setup 1');
    expect(d.ok).toBe(true);
    expect(d.stock).toMatchObject({shape: 'box', xMm: [-5, 5], yMm: [-5, 5], zMm: [-10, 0]});
    expect(d.operations[0]).toMatchObject({
      id: 1, name: 'Outer contour', type: 'contour', status: 'ok', moves: 6, cycleTime: '00:00:12',
      zLevelsMm: [-2], zLevelCount: 1, deepestZMm: -2,
      cutBoundsMm: {x: [-4, 4], y: [-4, 4], z: [-2, 0]},
    });
    // the CW arc's top point (1, 1) is part of the pocket's cut bounds
    expect(d.operations[1]).toMatchObject({
      name: 'Inner pocket', zLevelsMm: [-1, -3], deepestZMm: -3,
      cutBoundsMm: {x: [0, 2], y: [0, 1], z: [-3, 0]},
    });
    expect(d.validator).toMatchObject({errors: expect.any(Number), warnings: expect.any(Number)});
    expect(Array.isArray(d.validator.issues)).toBe(true);
    expect(d.simulation).toEqual({method: 'layers', removedVolumeMm3: 39.5, remainingVolumeMm3: 960.5, warnings: ['Shank touches stock']});
    expect(d.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
    expect(d.image).toEqual({view: 'top', showToolpath: true, count: 1});
    expect(JSON.stringify(d).length).toBeLessThan(4000);

    // explicit ids including a stub: the stub is listed as skipped; image and gouge check can be turned off
    const ctx2 = makeCtx(plan, {captureSimulation: jest.fn(() => undefined)});
    const out2 = await executeSimulateOperations({operationIds: [2, 3], gougeCheck: false}, ctx2);
    expect((ctx2.simulateOperations as jest.Mock).mock.calls[0][1]).toMatchObject({gougeCheck: false});
    expect((out2.data as any).skipped).toEqual([expect.objectContaining({id: 3, type: 'tap', status: 'skipped'})]);
    expect((out2.data as any).image).toContain('unavailable');
    expect(out2.imagePngBase64).toBeUndefined();
    const out3 = await executeSimulateOperations({includeImage: false}, ctx2);
    expect((out3.data as any).image).toBe('not requested');
  });

  test('[R123] simulates each setup separately (at most 3) and reports failed generations per operation', async () => {
    const s2 = setSetup(makePlan(), {name: 'Setup 2', upAxis: '-Z', wcs: 'G55'}, env());
    if (!s2.ok) throw new Error(s2.error);
    const res = setPlan(s2.plan, {
      name: 'Two setups',
      operations: [
        {type: 'contour', name: 'Outer contour', toolNumber: 1, setup: 'Setup 1'},
        {type: 'pocket', name: 'Inner pocket', toolNumber: 1, faceIds: [6], setup: 'Setup 2'},
      ],
    }, env());
    if (!res.ok) throw new Error(res.error);
    const plan = res.plan;
    let n = 0;
    const ctx = makeCtx(plan, {captureSimulation: jest.fn(() => `PNG${++n}`)});
    const out = await executeSimulateOperations({operationIds: [1, 2]}, ctx);
    expect(ctx.simulateOperations).toHaveBeenCalledTimes(2);
    expect((out.data as any).setups.map((s: any) => s.setup)).toEqual(['Setup 1', 'Setup 2']);
    expect(out.imagePngBase64).toBe('PNG1');
    expect(out.extraImagesPngBase64).toEqual(['PNG2']);

    const failCtx = makeCtx(plan, {
      simulateOperations: jest.fn(async (ops: PlanOperation[]) => ({
        ok: false as const,
        error: 'Outer contour: Native CAM produced no cutting moves.',
        opResults: [{id: ops[0].id, name: ops[0].name, status: 'empty' as const, message: 'Native CAM produced no cutting moves.'}],
      })),
    });
    const failed = await executeSimulateOperations({operationIds: [1]}, failCtx);
    expect(failed.isError).toBe(true);
    expect(failed.data).toMatchObject({
      ok: false, error: expect.stringContaining('no cutting moves'),
      operations: [{id: 1, status: 'empty', message: 'Native CAM produced no cutting moves.'}],
    });
    expect(failCtx.captureSimulation).not.toHaveBeenCalled();
  });

  test('[R123] Stop aborts a running simulation and discards its late result', async () => {
    const plan = makePlan();
    let release!: () => void;
    const ctx = makeCtx(plan, {
      simulateOperations: jest.fn((ops: PlanOperation[]) => new Promise<OpSimOutcome>(resolve => {
        release = () => resolve(okOutcome(plan, ops));
      })),
    });
    const controller = new AbortController();
    const pending = executeSimulateOperations({}, ctx, controller.signal);
    await Promise.resolve();
    controller.abort();
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(ctx.captureSimulation).not.toHaveBeenCalled();
  });

  test('[R123] [R100] chip and live status labels; per-operation move split', () => {
    expect(describeCamToolUsage('simulate_operations', {})).toBe('Simulated operations');
    expect(describeCamToolUsage('simulate_operations', {operationIds: [1, 2]})).toBe('Simulated 2 operations');
    expect(describeCamToolUsage('simulate_operations', {operationIds: [4]})).toBe('Simulated 1 operation');
    expect(describeCamToolActivity('simulate_operations', {operationIds: [1, 2]})).toBe('Simulating 2 operations');
    expect(describeCamToolActivity('list_faces', {})).toBeUndefined();

    const gm = buildModel(GCODE, new Coordinate(0, 0, 5));
    const [contour, pocket] = movesByOperation(GCODE, gm, ['Outer contour', 'Inner pocket']);
    expect(contour!.every(m => m.line > 5 && m.line < 13)).toBe(true);
    expect(pocket!.every(m => m.line > 13)).toBe(true);
    expect(movesByOperation(GCODE, gm, ['Missing op', 'Inner pocket'])[0]).toBeUndefined();
    expect(movesByOperation(GCODE, gm, ['Renamed op'])[0]).toBe(gm.moves);
    // the native engine labels operations `(OP <name>)`
    const opGcode = GCODE.replace('(Outer contour)', '(OP Outer contour)').replace('(Inner pocket)', '(OP Inner pocket)');
    const [opContour, opPocket] = movesByOperation(opGcode, buildModel(opGcode, new Coordinate(0, 0, 5)), ['Outer contour', 'Inner pocket']);
    expect(opContour!.length).toBe(contour!.length);
    expect(opPocket!.length).toBe(pocket!.length);
    expect(cutStats(gm.moves.filter(m => m.z1 > 0 && m.z0 > 0), 0)).toBeUndefined();
  });

  test('[R126] [R123] [R130] each operation carries its deviation verdict with gouge G-code lines, a verdict count and the result after all operations', async () => {
    const plan = makePlan();
    const ops = plan.operations.slice(0, 2);
    const gouge = {
      checked: true, toleranceMm: 0.02, ok: false, volumeMm3: 4.5, maxDepthMm: 0.8, locationCount: 1,
      locations: [{opId: ops[1].id, opName: 'Inner pocket', xMm: 2, yMm: 0, zMm: -2.5, zMinMm: -3, zMaxMm: -2, volumeMm3: 4.5, depthMm: 0.8}],
      operations: [
        {id: ops[0].id, name: 'Outer contour', volumeMm3: 0, maxDepthMm: 0, toleranceMm: 0.02},
        {id: ops[1].id, name: 'Inner pocket', volumeMm3: 4.5, maxDepthMm: 0.8, toleranceMm: 0.02},
      ],
    };
    const leftover = {checked: true, operations: [{
      id: ops[0].id, name: 'Outer contour', toleranceMm: 0.02, stockToLeaveMm: 0, checked: true, maxMm: 0.01, meanMm: 0,
      inTolPercent: 100, overPercent: 0, underPercent: 0, restPercent: 0, undercutPercent: 0, samples: 100, resolutionMm: 1, faces: [],
    }]};
    const ctx = makeCtx(plan, {
      simulateOperations: jest.fn(async (sel: PlanOperation[]) => {
        const base = okOutcome(plan, sel, {gouge, leftover});
        return {
          ...base, deviations: buildDeviations(sel, (base as any).opResults, gouge, leftover),
          planDeviation: planDeviation('Setup 1', gouge, leftover),
        } as OpSimOutcome;
      }),
    });
    const out = await executeSimulateOperations({}, ctx);
    expect((ctx.simulateOperations as jest.Mock).mock.calls[0][1]).toMatchObject({gougeCheck: true, deviationCheck: true});
    const d = out.data as any;
    expect(d.verdicts).toEqual({pass: 1, gouge: 1});
    expect(d.operations[0].deviation).toMatchObject({verdict: 'pass', leftover: {maxMm: 0.01, inTolPercent: 100}});
    // the gouge location points at the pocket's cutting move nearest to it (the plunge to Z-3 at X2, line 17)
    expect(d.operations[1].deviation).toMatchObject({
      verdict: 'gouge', gouge: {maxDepthMm: 0.8, volumeMm3: 4.5, locations: [{xMm: 2, line: 17}]},
    });
    expect(d.gouge).toEqual({checked: true, ok: false, volumeMm3: 4.5, maxDepthMm: 0.8, locationCount: 1});
    // [R130] the plan-level result after all operations of the setup
    expect(d.afterAllOperations).toMatchObject({verdict: 'gouge', gouge: {maxDepthMm: 0.8}});
  });
});
