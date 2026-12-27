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
import {buildStepModel, OcctResult, StepModel, traceEdgeContour} from '../step/stepModel';
import {Coordinate} from '../events/eventbus';
import {buildModel} from '../toolpath/gcodeModel';
import {validateProgram} from '../toolpath/validate';
import {buildContourRequests, generateContourGCode, mergeGougeReports, requestKey, setupPlan, setupVerifyKey, simulatePlanOperation, simulatePlanOperations, stockBoxForSetup} from './camGenerator';
import {bindPlanToToolTable} from './camEmbed';
import type {CamGenerateRequest, CamGenerateResponse} from './camGenerator';
import * as engine from './native/nativeCamEngine';
import {assembleNativeProgram} from './native/nativeCamCommon';
import {addOperation, emptyPlan, parseToolDimensions, PlanEnvironment, setPlan, setSetup, setStock, updateOperation} from './machiningPlan';
import {toolTypeFromName} from './camTools';
import {sanitizeStoredPlan} from './camStorage';
import {setSetupWithStock} from './testSetupStock';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED_PATH = path.join(__dirname, '../step/testdata/rounded-cube.step');
let roundedBytes: Uint8Array;
let roundedModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  roundedBytes = new Uint8Array(fs.readFileSync(ROUNDED_PATH));
  roundedModel = buildStepModel(occt.ReadStepFile(roundedBytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
});

afterEach(() => jest.restoreAllMocks());

const env = (model: StepModel = roundedModel): PlanEnvironment => ({
  model,
  toolName: n => n == 1 ? '3mm flat 2FL' : n == 2 ? 'Reference endmill' : undefined,
  toolType: name => toolTypeFromName(name),
});

describe('CAM contour G-code generator (camGenerator.ts)', () => {
  test('[E135] [R188] [R189] [R133] requests carry the placed stock bounds and the shared stock; a stock change re-keys every setup', () => {
    let plan = emptyPlan(roundedModel);
    const s2 = setSetup(plan, {name: 'Setup 2', upAxis: '+X'}, env());
    if (!s2.ok) throw new Error(s2.error);
    const withOps = setPlan(s2.plan, {name: 'Two', operations: [
      {type: 'face', setup: 'Setup 1', toolNumber: 1},
      {type: 'face', setup: 'Setup 2', toolNumber: 1},
    ]}, env());
    if (!withOps.ok) throw new Error(withOps.error);
    plan = withOps.plan;
    const built = buildContourRequests(plan, roundedModel, roundedBytes);
    if (!built.ok) throw new Error(built.error);
    expect(built.requests).toHaveLength(2);
    const [r1, r2] = built.requests;
    expect(r1.setup.workStockBounds).toEqual({min: [-5, -5, -10], max: [5, 5, 0]});
    expect(r2.setup.workStockBounds).toEqual({min: [-5, -5, -10], max: [5, 5, 0]});
    expect(r1.setup.stock).toEqual(r2.setup.stock);
    expect(r1.setup.stock).toMatchObject({shape: 'box', min: [0, 0, 0], max: [10, 10, 10]});

    const keys = (p: typeof plan) => ['Setup 1', 'Setup 2'].map(n => setupVerifyKey(p, roundedModel, n));
    const before = keys(plan);
    const margin = setStock(plan, {marginTopMm: 1}, env());
    if (!margin.ok) throw new Error(margin.error);
    const afterMargin = keys(margin.plan);
    expect(afterMargin[0]).not.toBe(before[0]);
    expect(afterMargin[1]).not.toBe(before[1]);
    expect(requestKey(margin.plan, roundedModel, [margin.plan.operations[0]])).toBe(afterMargin[0]);

    // a tube lying on its side in Setup 2: a new bore leaves its bounds alone but still re-keys it
    const tube = setStock(plan, {shape: 'tube', diameterMm: 20, innerDiameterMm: 8, heightMm: 10}, env());
    if (!tube.ok) throw new Error(tube.error);
    const bore = setStock(tube.plan, {innerDiameterMm: 12}, env());
    if (!bore.ok) throw new Error(bore.error);
    const tb = buildContourRequests(tube.plan, roundedModel, roundedBytes);
    const bb = buildContourRequests(bore.plan, roundedModel, roundedBytes);
    if (!tb.ok || !bb.ok) throw new Error('build failed');
    expect(tb.requests[0].setup).toMatchObject({stockShape: 'tube', stockInnerDiameterMm: 8});
    expect(tb.requests[1].setup.stockShape).toBe('box');
    expect(bb.requests[1].setup.workStockBounds).toEqual(tb.requests[1].setup.workStockBounds);
    expect(keys(bore.plan)[1]).not.toBe(keys(tube.plan)[1]);
  });

  test('[E52] [R115] resolves tool diameters (including New tools), rejects missing diameters, and skips unsupported stub ops', () => {
    // New tool with parseable diameter ("6mm flat 3FL") + unsupported stub op (skipped)
    const p1 = setPlan(emptyPlan(), {
      name: 'Cube profile',
      operations: [
        {type: 'tap', name: 'Tap M5', toolNumber: 1, faceIds: [6]},
        {type: 'contour', name: 'Outer contour', toolDescription: '6mm flat 3FL', side: 'outside', cutDirection: 'climb', edgeIds: [1], stepdownMm: 2},
      ],
    }, env());
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;

    const built = buildContourRequests(p1.plan, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.skipped).toHaveLength(1);
    expect(built.skipped[0]).toMatchObject({name: 'Tap M5', status: 'skipped'});
    expect(built.requests).toHaveLength(1);
    expect(built.requests[0].tools).toEqual([{number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6}]);
    expect(built.requests[0].operations[0]).toMatchObject({
      name: 'Outer contour',
      side: 'outside',
      cutDirection: 'climb',
      stepdownMm: 2,
    });
    expect(built.requests[0].operations[0].edgeFaces.length).toBeGreaterThan(0);

    // Tool with no diameter ("custom endmill") is rejected with an error naming the operation
    const pBad = setPlan(emptyPlan(), {
      name: 'Missing dia',
      operations: [{type: 'contour', name: 'Profile bad tool', toolDescription: 'custom endmill'}],
    }, env());
    expect(pBad.ok).toBe(true);
    if (!pBad.ok) return;
    const badRes = buildContourRequests(pBad.plan, roundedModel, roundedBytes);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error).toContain('Profile bad tool');
    }

    // Explicit toolDiameterMm overrides missing diameter in name
    const pExplicit = addOperation(emptyPlan(), {
      type: 'contour', name: 'Custom with dia', toolDescription: 'custom endmill', toolDiameterMm: 4, side: 'inside', cutDirection: 'conventional',
    }, env());
    expect(pExplicit.ok).toBe(true);
    if (!pExplicit.ok) return;
    const explicitBuilt = buildContourRequests(pExplicit.plan, roundedModel, roundedBytes);
    expect(explicitBuilt.ok).toBe(true);
    if (!explicitBuilt.ok) return;
    expect(explicitBuilt.requests[0].tools[0].diameterMm).toBe(4);
    expect(explicitBuilt.requests[0].operations[0]).toMatchObject({side: 'inside', cutDirection: 'conventional'});
  });

  test('[E120] [R116] [R110] [R159] generates one complete program per setup, each in G54, and never concatenates setups', async () => {
    // an agent-supplied work offset is ignored: every setup runs in G54 ([D18])
    const s2 = setSetup(emptyPlan(), {name: 'Setup 2', upFaceId: 4, wcs: 'G55'}, env());
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const p = setPlan(s2.plan, {
      name: 'Two setups',
      operations: [
        {type: 'contour', name: 'Op 1', setup: 'Setup 1', toolNumber: 1},
        {type: 'contour', name: 'Op 2', setup: 'Setup 2', toolNumber: 1},
        {type: 'contour', name: 'Op 3', setup: 'Setup 1', toolNumber: 1},
      ],
    }, env());
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const native = jest.spyOn(engine, 'generateNativeRequest');
    const calls = () => native.mock.calls.map(c => c[0].setup.name);
    // Operations of several setups are refused (never one concatenated program)
    const mixed = await generateContourGCode(p.plan, roundedModel, roundedBytes);
    expect(mixed.ok).toBe(false);
    expect(mixed.error).toContain('one setup at a time');
    expect(mixed.gcode).toBe('');
    expect(calls()).toEqual([]);

    // Setup 2 alone (native TS/WASM engine, [R159]): only its operation, in G54, one complete
    // program ending M5/M30, file suffixed
    const res = await generateContourGCode(setupPlan(p.plan, 'Setup 2'), roundedModel, roundedBytes);
    expect(res.ok).toBe(true);
    expect(calls()).toEqual(['Setup 2']);
    expect(res.operations.map(o => o.name)).toEqual(['Op 2']);
    expect(res.fileName).toBe('/rounded-cube_-_Setup_2.nc');
    expect(res.gcode.match(/\(STOCK /g)).toHaveLength(1);
    expect(res.gcode).toMatch(/^G0 G54 G17 G21 G40 G90 G94$/m);
    expect(res.gcode).toMatch(/^G90 G54$/m);  // after the tool change
    expect(res.gcode).not.toMatch(/\bG5[5-9]\b/);
    expect(res.gcode.trim().split('\n').slice(-2)).toEqual(['M5', 'M30']);

    // Setup 1 posts its own program, in the same G54
    const res1 = await generateContourGCode(setupPlan(p.plan, 'Setup 1'), roundedModel, roundedBytes);
    expect(res1.ok).toBe(true);
    expect(res1.gcode).toMatch(/^G0 G54 G17 G21 G40 G90 G94$/m);
    expect(res1.gcode).not.toMatch(/\bG5[5-9]\b/);

    // Setup 1's non-contiguous ops form ONE request/program
    const built = buildContourRequests(setupPlan(p.plan, 'Setup 1'), roundedModel, roundedBytes);
    expect(built.ok && built.requests.map(r => r.operations.map(o => o.name))).toEqual([['Op 1', 'Op 3']]);

    // A single-setup plan keeps the plain plan name
    const single = setPlan(emptyPlan(), {name: 'One setup', operations: [{type: 'contour', name: 'Op 1', toolNumber: 1}]}, env());
    expect(single.ok).toBe(true);
    if (!single.ok) return;
    const one = await generateContourGCode(single.plan, roundedModel, roundedBytes);
    expect(one.ok).toBe(true);
    expect(one.fileName).toBe('/rounded-cube.nc');
  });

  test('[E285] [R116] first tool change emits no work-Z rapid before T1 M6; subsequent tool changes retract first', async () => {
    const twoToolEnv: PlanEnvironment = {
      model: roundedModel,
      toolName: n => n == 1 ? '3mm flat 2FL' : n == 2 ? '6mm flat 3FL' : undefined,
      toolType: name => toolTypeFromName(name),
    };
    const p = setPlan(emptyPlan(roundedModel), {
      name: 'Two tools',
      operations: [
        {type: 'contour', name: 'Op 1', toolNumber: 1, stepdownMm: 5},
        {type: 'contour', name: 'Op 2', toolNumber: 2, stepdownMm: 5},
      ],
    }, twoToolEnv);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const res = await generateContourGCode(p.plan, roundedModel, roundedBytes);
    expect(res.ok).toBe(true);
    const lines = res.gcode.trim().split('\n').map(l => l.trim());

    const t1Idx = lines.indexOf('T1 M6');
    const t2Idx = lines.indexOf('T2 M6');
    expect(t1Idx).toBeGreaterThan(0);
    expect(t2Idx).toBeGreaterThan(t1Idx);

    // No G0/G1 Z motion (or any work-Z motion) before the first T1 M6
    const beforeT1 = lines.slice(0, t1Idx).filter(l => !l.startsWith('('));
    expect(beforeT1.some(l => /\bG0?[01]\b.*\bZ/i.test(l) || /\bZ[+-]?\d/i.test(l))).toBe(false);

    // First tool change: M9 / M5 / T1 M6 / G90 G54 / G90 G0 Z25.000
    expect(lines.slice(t1Idx - 2, t1Idx + 3)).toEqual([
      'M9',
      'M5',
      'T1 M6',
      'G90 G54',
      'G90 G0 Z25.000',
    ]);

    // Subsequent tool change: G90 G0 Z25.000 BEFORE M9 / M5 / T2 M6 / G90 G54 (and not repeated after)
    expect(lines.slice(t2Idx - 3, t2Idx + 2)).toEqual([
      'G90 G0 Z25.000',
      'M9',
      'M5',
      'T2 M6',
      'G90 G54',
    ]);
    expect(lines[t2Idx + 2]).not.toBe('G90 G0 Z25.000');

    // Program end keeps safe retract before M9 / M5 / M30
    expect(lines.slice(-4)).toEqual(['G90 G0 Z25.000', 'M9', 'M5', 'M30']);

    // Validator accepts the generated program with 0 errors
    const gm = buildModel(res.gcode, new Coordinate(0, 0, 25));
    const issues = validateProgram(res.gcode, gm, {x0: -5, y0: -5, x1: 5, y1: 5, top: 0, bottom: -10});
    expect(issues.filter(i => i.severity == 'error')).toEqual([]);

    // Also verify non-zero stockTop (+10 -> toolChangeZ = 35) and returning to T1 later still retracts before M6
    const assembled = assembleNativeProgram(
      {
        name: 'Setup 1',
        basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        originOriented: [0, 0, 0],
        stockShape: 'box',
        workStockBounds: {min: [-5, -5, 0], max: [5, 5, 10]},
        workModelBounds: {min: [-5, -5, 0], max: [5, 5, 10]},
      },
      [
        {number: 1, name: '3mm flat', type: 'FLAT', diameterMm: 3},
        {number: 2, name: '6mm flat', type: 'FLAT', diameterMm: 6},
      ],
      [
        {ok: true, opId: 1, name: 'A', type: 'contour', toolNumber: 1, spindleRpm: 12000, gcodeLines: ['G0 X0 Y0', 'G1 Z9 F300'], moves: 2, cycleTime: '00:00:01'},
        {ok: true, opId: 2, name: 'B', type: 'contour', toolNumber: 2, spindleRpm: 10000, gcodeLines: ['G0 X1 Y1', 'G1 Z9 F300'], moves: 2, cycleTime: '00:00:01'},
        {ok: true, opId: 3, name: 'C', type: 'contour', toolNumber: 1, spindleRpm: 12000, gcodeLines: ['G0 X2 Y2', 'G1 Z9 F300'], moves: 2, cycleTime: '00:00:01'},
      ],
    ).trim().split('\n');
    const firstT1 = assembled.indexOf('T1 M6');
    const secondT2 = assembled.indexOf('T2 M6');
    const returnT1 = assembled.indexOf('T1 M6', firstT1 + 1);
    expect(assembled.slice(firstT1 - 2, firstT1 + 3)).toEqual(['M9', 'M5', 'T1 M6', 'G90 G54', 'G90 G0 Z35.000']);
    expect(assembled.slice(secondT2 - 3, secondT2 + 2)).toEqual(['G90 G0 Z35.000', 'M9', 'M5', 'T2 M6', 'G90 G54']);
    expect(assembled.slice(returnT1 - 3, returnT1 + 2)).toEqual(['G90 G0 Z35.000', 'M9', 'M5', 'T1 M6', 'G90 G54']);
  });

  test('[E121] [R110] [R116] a legacy plan whose setups carry work offsets G56 and G55 loads, and every setup posts G54', async () => {
    const s2 = setSetup(emptyPlan(), {name: 'Setup 2', upFaceId: 4}, env());
    if (!s2.ok) throw new Error(s2.error);
    const p = setPlan(s2.plan, {name: 'Legacy', operations: [
      {type: 'contour', name: 'Op 1', setup: 'Setup 1', toolNumber: 1},
      {type: 'contour', name: 'Op 2', setup: 'Setup 2', toolNumber: 1},
    ]}, env());
    if (!p.ok) throw new Error(p.error);
    // a plan saved before [D18] stored a work offset per setup
    const raw = JSON.parse(JSON.stringify(p.plan));
    raw.setups[0].wcs = 'G56';
    raw.setups[1].wcs = 'G55';
    const loaded = sanitizeStoredPlan(raw, 'Setup 2', roundedModel);
    expect(loaded).toBeDefined();
    expect(loaded!.plan.setups.map(s => s.name)).toEqual(['Setup 1', 'Setup 2']);
    expect(loaded!.plan.setups.some(s => 'wcs' in s)).toBe(false);
    for (const name of ['Setup 1', 'Setup 2']) {
      const res = await generateContourGCode(setupPlan(loaded!.plan, name), roundedModel, roundedBytes);
      expect(res.ok).toBe(true);
      expect(res.gcode).toMatch(/^G0 G54 G17 G21 G40 G90 G94$/m);
      expect(res.gcode).not.toMatch(/\bG5[5-9]\b/);
    }
  });

  test('[R116] [R268] buildContourRequests uses matched global slot number, physical geometry, holder and stickout from boundParams', () => {
    const single = setPlan(emptyPlan(roundedModel), {
      name: 'Bound holder test',
      operations: [{type: 'contour', name: 'Outer', toolDescription: '6mm flat 3FL', toolFluteLengthMm: 15, toolFlutes: 3}],
    }, env());
    expect(single.ok).toBe(true);
    if (!single.ok) return;

    const {plan: bound} = bindPlanToToolTable(single.plan, {
      isEmpty: n => n != 4,
      name: () => 'Shop 6mm flat 4FL',
      params: () => ({type: 'FLAT', diameterMm: 6, fluteLengthMm: 22, flutes: 4, holderId: 'er16', stickoutMm: 34}),
    });
    const built = buildContourRequests(bound, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.requests[0].operations[0].toolNumber).toBe(4);
    expect(built.requests[0].tools[0]).toMatchObject({
      number: 4,
      name: 'Shop 6mm flat 4FL',
      type: 'FLAT',
      diameterMm: 6,
      fluteLengthMm: 22,
      flutes: 4,
      holderId: 'er16',
      stickoutMm: 34,
    });
    // Model tool keeps its own original cutting geometry
    expect(bound.operations[0].tool.fluteLengthMm).toBe(15);
    expect(bound.operations[0].tool.flutes).toBe(3);
  });

  test('[E54] [R117] parses Woodruff flute thickness and default shank diameter from tool names and builds slot payloads', () => {
    expect(parseToolDimensions('12mm woodruff 4mm')).toEqual({diameterMm: 12, fluteLengthMm: 4});
    expect(parseToolDimensions('12x4 woodruff')).toEqual({diameterMm: 12, fluteLengthMm: 4});

    const op = addOperation(emptyPlan(), {
      type: 'slot',
      name: 'Undercut slot',
      toolDescription: '12mm woodruff 4mm',
      faceIds: [6],
      entryPoint: [0, 0],
    }, env());
    expect(op.ok).toBe(true);
    if (!op.ok) return;
    expect(op.operation!.tool).toMatchObject({
      type: 'WOODRUFF',
      diameterMm: 12,
      fluteLengthMm: 4,
      shankDiameterMm: 6,
    });
    expect(op.operation!.entryPoint).toEqual([0, 0]);

    const built = buildContourRequests(op.plan, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.requests[0].tools[0]).toEqual({
      number: 1, name: '12mm woodruff 4mm', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6,
    });
    expect(built.requests[0].operations[0].entryPoint).toEqual([0, 0]);

    // Woodruff slot without flute thickness is rejected
    const noFl = addOperation(emptyPlan(), {
      type: 'slot', name: 'Bad woodruff', toolDescription: '12mm woodruff',
    }, env());
    expect(noFl.ok).toBe(true);
    if (!noFl.ok) return;
    const bad = buildContourRequests(noFl.plan, roundedModel, roundedBytes);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('flute thickness');
  });

  test('[R119] simulatePlanOperation generates only the clicked op and simulates material removal on setup stock', async () => {
    const planRes = setPlan(emptyPlan(roundedModel), {
      name: 'Multi op',
      operations: [
        {type: 'tap', name: 'Tap M5', toolDescription: '5mm tap'},
        {type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL', side: 'outside', cutDirection: 'climb', stepdownMm: 2},
        {type: 'contour', name: 'Second contour', toolDescription: '3mm flat 2FL'},
      ],
    }, env());
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;

    // the engine is stubbed: this checks which operations are sent and the stock simulation
    const seenOpNames: string[][] = [];
    const stages: string[] = [];
    jest.spyOn(engine, 'generateNativeRequest').mockImplementation(async req => {
        seenOpNames.push(req.operations.map(o => o.name));
        return {
          ok: true,
          gcode: [
            '(TOOL T1 TYPE=FLAT D=3.000)',
            'G21 G90 G17 G54',
            'M3 S12000',
            'G0 Z5.000',
            'G0 X-4.000 Y-4.000',
            'G1 Z-3.000 F200',
            'G1 X4.000 Y-4.000 F800',
            'G1 X4.000 Y4.000 F800',
            'G1 X-4.000 Y4.000 F800',
            'G1 X-4.000 Y-4.000 F800',
            'G0 Z5.000',
            'M5',
            'M30',
            '',
          ].join('\n'),
          operations: [{id: req.operations[0].id, name: req.operations[0].name, status: 'ok', moves: 8}],
          seconds: 0.2,
        };
    });

    // Stub operation type is rejected cleanly
    const faceRes = await simulatePlanOperation(planRes.plan, planRes.plan.operations[0], roundedModel, roundedBytes);
    expect(faceRes.ok).toBe(false);

    // Clicked contour op sends ONLY that op to the engine and removes material from raw stock
    const op = planRes.plan.operations[1];
    const simRes = await simulatePlanOperation(planRes.plan, op, roundedModel, roundedBytes, {
      onStage: s => stages.push(s),
    });
    expect(simRes.ok).toBe(true);
    if (!simRes.ok) return;
    expect(seenOpNames).toEqual([['Outer contour']]);
    expect(stages).toEqual(['generating', 'simulating']);
    expect(simRes.stockBox).toEqual(stockBoxForSetup(simRes.evalSetup));
    expect(simRes.stockBox.round).toBe(false);
    expect(simRes.stockMesh.positions.length).toBeGreaterThan(0);
    expect(simRes.stockMesh.removedVolume).toBeGreaterThan(0);

    // Multi-selected contour ops send BOTH ops in plan order and label as "2 operations"
    const multiRes = await simulatePlanOperations(
        planRes.plan,
        [planRes.plan.operations[1], planRes.plan.operations[2]],
        roundedModel,
        roundedBytes,
    );
    expect(multiRes.ok).toBe(true);
    if (!multiRes.ok) return;
    expect(seenOpNames[1]).toEqual(['Outer contour', 'Second contour']);
    expect(multiRes.label).toBe('2 operations');
    expect(multiRes.opNames).toEqual(['Outer contour', 'Second contour']);

    // Tube setup passes round: true + inner diameter to stock simulation (reducing raw volume vs solid cylinder)
    const tubeSetup = setSetupWithStock(planRes.plan, {name: 'Setup 1', stockShape: 'tube', diameterMm: 20, innerDiameterMm: 8, heightMm: 10}, env());
    expect(tubeSetup.ok).toBe(true);
    if (!tubeSetup.ok) return;
    const tubeSim = await simulatePlanOperation(tubeSetup.plan, tubeSetup.plan.operations[1], roundedModel, roundedBytes);
    expect(tubeSim.ok).toBe(true);
    if (!tubeSim.ok) return;
    expect(tubeSim.stockBox).toMatchObject({round: true, inner: 8});
    expect(tubeSim.stockMesh.positions.length).toBeGreaterThan(0);
    expect(tubeSim.stockMesh.volume + tubeSim.stockMesh.removedVolume).toBeCloseTo(Math.PI * (400 - 64) / 4 * 10, 0);
  });

  test('[R124] [R123] requests the gouge check only when asked, passes per-op results and gouge reports through, and cancels', async () => {
    const planRes = setPlan(emptyPlan(roundedModel), {
      name: 'Gouge flag',
      operations: [{type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL', stepdownMm: 2}],
    }, env());
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    const plain = buildContourRequests(planRes.plan, roundedModel, roundedBytes);
    const flagged = buildContourRequests(planRes.plan, roundedModel, roundedBytes, {gougeCheck: true});
    expect(plain.ok && plain.requests[0].gougeCheck).toBeFalsy();
    expect(flagged.ok && flagged.requests[0].gougeCheck).toBe(true);

    const gouge = {
      checked: true, toleranceMm: 0.02, ok: false, volumeMm3: 12.5, locationCount: 1,
      locations: [{opId: 1, opName: 'Outer contour', xMm: 1, yMm: 2, zMm: -1, zMinMm: -2, zMaxMm: 0, volumeMm3: 12.5}],
      operations: [{id: 1, name: 'Outer contour', volumeMm3: 12.5}], seconds: 0.4,
    };
    const seen: Array<boolean | undefined> = [];
    const reply = async (req: CamGenerateRequest): Promise<CamGenerateResponse> => {
        seen.push(req.gougeCheck);
        return {
          ok: true,
          gcode: '(TOOL T1 TYPE=FLAT D=3.000)\nG21 G90 G54\nM3 S12000\nG0 Z5\nG0 X-4 Y-4\nG1 Z-2 F200\nG1 X4 F800\nG0 Z5\nM5\nM30\n',
          operations: [{id: req.operations[0].id, name: req.operations[0].name, status: 'ok', moves: 5, cycleTime: '00:00:03'}],
          ...(req.gougeCheck ? {gouge} : {}),
        };
    };
    const gen0 = jest.spyOn(engine, 'generateNativeRequest').mockImplementation(reply);
    const sim = await simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes, {gougeCheck: true});
    expect(seen).toEqual([true]);
    expect(sim.ok).toBe(true);
    if (!sim.ok) return;
    expect(sim.gouge).toEqual(gouge);
    expect(sim.opResults).toEqual([expect.objectContaining({id: 1, status: 'ok', moves: 5, cycleTime: '00:00:03'})]);
    expect(sim.method).toBe('layers');

    const gen = await generateContourGCode(planRes.plan, roundedModel, roundedBytes);
    expect(seen).toEqual([true, undefined]);
    expect(gen.gouge).toBeUndefined();

    expect(mergeGougeReports([gouge, {...gouge, ok: true, volumeMm3: 0, locationCount: 0, locations: [], operations: []}]))
        .toMatchObject({checked: true, ok: false, volumeMm3: 12.5, locationCount: 1});
    expect(mergeGougeReports([gouge, {checked: false, error: 'boom'}])).toEqual({checked: false, error: 'boom'});

    // Aborting discards the late result
    const controller = new AbortController();
    let release!: () => void;
    gen0.mockImplementationOnce(req => new Promise(resolve => {
      release = () => resolve(reply(req));
    }));
    const pending = simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes, {signal: controller.signal});
    await new Promise(r => setTimeout(r, 0));
    controller.abort();
    release();
    expect(await pending).toEqual({ok: false, error: 'Cancelled.'});

    // A failed generation keeps the per-operation statuses
    gen0.mockImplementationOnce(async req => ({
      ok: false, gcode: '',
      operations: [{id: req.operations[0].id, name: req.operations[0].name, status: 'empty', message: 'Native CAM produced no cutting moves.'}],
    }));
    const failed = await simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes);
    expect(failed).toMatchObject({ok: false, opResults: [{status: 'empty'}]});
  });

  test('[R121] pocket payloads carry stepover, stepdown, stock to leave and cut direction', () => {
    // Pure payload builder includes pocket operations with stepover, stepdown, stockToLeave, and cutDirection
    const payloadPlan = setPlan(emptyPlan(roundedModel), {
      name: 'Pocket payload',
      operations: [
        {
          type: 'pocket',
          name: 'Rough pocket',
          toolDescription: '6mm flat 3FL',
          faceIds: [6],
          cutDirection: 'conventional',
          depthMm: 5,
          stepdownMm: 2.5,
          stepoverPercent: 45,
          stockToLeaveMm: 0.4,
          spindleRpm: 12000,
          feedMmPerMin: 900,
        },
      ],
    }, env());
    expect(payloadPlan.ok).toBe(true);
    if (!payloadPlan.ok) return;
    const built = buildContourRequests(payloadPlan.plan, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.skipped).toEqual([]);
    expect(built.requests[0].operations[0]).toMatchObject({
      type: 'pocket',
      name: 'Rough pocket',
      faceIds: [6],
      cutDirection: 'conventional',
      depthMm: 5,
      stepdownMm: 2.5,
      stepoverPercent: 45,
      stockToLeaveMm: 0.4,
    });
  });

});

describe('CAM chamfer generation ([R131])', () => {
  test('[R131] chamfer payloads: width, extra depth, chamfer-capable tools, tip angle from the name', () => {
    const edge = roundedModel.edges.find(e => e.faceIds.length >= 2)!;
    const p = setPlan(emptyPlan(roundedModel), {
      name: 'Chamfers',
      operations: [
        {type: 'chamfer', name: 'Edge chamfer', toolDescription: '12mm 90deg chamfer', edgeIds: [edge.id], chamferWidthMm: 1, extraDepthMm: 0.2},
        {type: 'contour', name: 'Contour', toolDescription: '3mm flat 2FL', chamferWidthMm: 1},
      ],
    }, env());
    if (!p.ok) throw new Error(p.error);
    expect(p.plan.operations[0]).toMatchObject({chamferWidthMm: 1, extraDepthMm: 0.2, tool: {type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90}});
    const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
    if (!built.ok) throw new Error(built.error);
    expect(built.skipped).toEqual([]);
    expect(built.requests[0].tools[0]).toEqual({number: 1, name: '12mm 90deg chamfer', type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90});
    expect(built.requests[0].operations[0]).toMatchObject({type: 'chamfer', chamferWidthMm: 1, extraDepthMm: 0.2, edgeFaces: [edge.faceIds.slice(0, 2)]});
    // the chamfer fields only travel with chamfer operations
    expect(built.requests[0].operations[1].chamferWidthMm).toBeUndefined();

    // range validation
    for (const bad of [{chamferWidthMm: 0}, {chamferWidthMm: 101}, {extraDepthMm: -1}, {extraDepthMm: 11}]) {
      const r = addOperation(emptyPlan(roundedModel), {type: 'chamfer', toolDescription: '12mm chamfer', ...bad}, env());
      expect(r.ok).toBe(false);
    }

    const build = (toolDescription: string) => {
      const r = addOperation(emptyPlan(roundedModel), {type: 'chamfer', name: 'C', toolDescription, edgeIds: [edge.id], chamferWidthMm: 1}, env());
      if (!r.ok) throw new Error(r.error);
      return buildContourRequests(r.plan, roundedModel, roundedBytes);
    };
    // a flat end mill cannot chamfer; a V-bit needs its angle; a CHAMFER tool defaults to 90 deg
    const flat = build('6mm flat 3FL');
    expect(flat.ok).toBe(false);
    if (!flat.ok) expect(flat.error).toContain('needs a chamfer, V-bit, spot drill or countersink tool');
    const vNoAngle = build('6mm v-bit');
    expect(vNoAngle.ok).toBe(false);
    if (!vNoAngle.ok) expect(vNoAngle.error).toContain('tip angle');
    const v60 = build('6mm 60deg v-bit');
    expect(v60.ok && v60.requests[0].tools[0]).toMatchObject({type: 'V', tipAngleDeg: 60});
    const plainChamfer = build('12mm chamfer');
    expect(plainChamfer.ok && plainChamfer.requests[0].tools[0].tipAngleDeg).toBeUndefined();
    expect(build('10mm spot drill').ok).toBe(true);
    expect(build('12mm countersink').ok).toBe(true);
  });

});

describe('[R132] keep the tool down between passes', () => {
  test('[R132] keepToolDown is validated, kept on the plan and sent in the payload only when set', () => {
    const base = setPlan(emptyPlan(roundedModel), {
      name: 'K',
      operations: [
        {type: 'pocket', name: 'Default', toolDescription: '3mm flat 2FL', faceIds: [6]},
        {type: 'pocket', name: 'Retract', toolDescription: '3mm flat 2FL', faceIds: [6], keepToolDown: false},
      ],
    }, env());
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    expect(base.plan.operations.map(o => o.keepToolDown)).toEqual([undefined, false]);
    const built = buildContourRequests(base.plan, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const ops = built.requests[0].operations;
    expect('keepToolDown' in ops[0]).toBe(false);
    expect(ops[1].keepToolDown).toBe(false);
    const bad = setPlan(emptyPlan(roundedModel), {operations: [{type: 'pocket', toolDescription: '3mm flat 2FL', faceIds: [6], keepToolDown: 'sometimes'}]}, env());
    expect(bad.ok).toBe(false);
  });

});

describe('[R147] face operation', () => {
  test('[R147] validates face tool types (allows FLAT/BULL/FACE/untyped, rejects drills/ball/woodruff/chamfer/etc.)', () => {
    for (const desc of ['10mm flat 3FL', '12mm bull 4FL', '50mm face mill', '8mm cutter']) {
      const p = addOperation(emptyPlan(), {type: 'face', name: 'Face top', toolDescription: desc}, env());
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
      expect(built.ok).toBe(true);
    }

    const rejected: Array<{ desc: string, type: string }> = [
      {desc: '6mm drill', type: 'DRILL'},
      {desc: '12mm woodruff 4mm', type: 'WOODRUFF'},
      {desc: '6mm 60deg v-bit', type: 'V'},
      {desc: '10mm chamfer', type: 'CHAMFER'},
      {desc: '6mm spot drill', type: 'SPOT_DRILL'},
      {desc: '12mm countersink', type: 'COUNTER'},
      {desc: '5mm center drill', type: 'CENTER'},
      {desc: '6mm tap', type: 'TAP'},
      {desc: '8mm reamer', type: 'REAMER'},
      {desc: '6mm ball 2FL', type: 'BALL'},
    ];
    for (const {desc, type} of rejected) {
      const p = addOperation(emptyPlan(), {type: 'face', name: `Face with ${type}`, toolDescription: desc}, env());
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
      expect(built.ok).toBe(false);
      if (!built.ok) {
        expect(built.error).toContain(`Face with ${type}`);
        expect(built.error).toContain(type);
      }
    }

    // Explicit structured tool types (BORE, THREAD_SP, THREAD_MP) are also rejected
    for (const badType of ['BORE', 'THREAD_SP', 'THREAD_MP']) {
      const customEnv: PlanEnvironment = {
        model: roundedModel,
        toolName: n => n == 1 ? '10mm custom' : undefined,
        toolType: () => badType,
        toolParams: n => n == 1 ? {type: badType, diameterMm: 10} : undefined,
      };
      const p = addOperation(emptyPlan(), {type: 'face', name: `Face ${badType}`, toolNumber: 1}, customEnv);
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
      expect(built.ok).toBe(false);
      if (!built.ok) expect(built.error).toContain(badType);
    }
  });

});

describe('CAM drill and spot_drill generation ([R149])', () => {
  test('[R230] [R106] [R107] drill and spot_drill startZ: validated, stored, cleared with null and forwarded; refused for other types', () => {
    let p = setPlan(emptyPlan(roundedModel), {
      name: 'Holes',
      operations: [
        {type: 'spot_drill', name: 'Spot', toolDescription: '10mm 90deg spot drill', faceIds: [6], startZ: 1},
        {type: 'drill', name: 'Drill', toolDescription: '6mm drill', faceIds: [6], peckDepthMm: 2, startZ: -5.7},
        {type: 'contour', name: 'Edge', toolDescription: '6mm flat 2FL', faceIds: [6], startZ: -5.7},
      ],
    }, env());
    if (!p.ok) throw new Error(p.error);
    expect(p.plan.operations.map(o => o.startZ)).toEqual([1, -5.7, undefined]);
    const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
    if (!built.ok) throw new Error(built.error);
    expect(built.requests[0].operations.map(o => o.startZ)).toEqual([1, -5.7, undefined]);
    const bad = updateOperation(p.plan, {id: p.plan.operations[1].id, startZ: 'top'}, env());
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('startZ must be a number from -10000 to 10000.');
    const cleared = updateOperation(p.plan, {id: p.plan.operations[1].id, startZ: null}, env());
    if (!cleared.ok) throw new Error(cleared.error);
    expect(cleared.plan.operations[1].startZ).toBeUndefined();
    expect(cleared.plan.operations[1].peckDepthMm).toBe(2);
  });

  test('[R149] drill and spot_drill payloads: peckDepthMm forwarding and tool-type validation', () => {
    const p = setPlan(emptyPlan(roundedModel), {
      name: 'Holes',
      operations: [
        {type: 'spot_drill', name: 'Spot', toolDescription: '10mm 90deg spot drill', faceIds: [6], depthMm: 1.5, peckDepthMm: 2},
        {type: 'drill', name: 'Drill', toolDescription: '6mm drill', faceIds: [6], peckDepthMm: 3.5},
      ],
    }, env());
    if (!p.ok) throw new Error(p.error);
    const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
    if (!built.ok) throw new Error(built.error);
    expect(built.skipped).toEqual([]);
    // peckDepthMm is forwarded only for drill, not spot_drill
    expect(built.requests[0].operations[0].peckDepthMm).toBeUndefined();
    expect(built.requests[0].operations[1].peckDepthMm).toBe(3.5);
    expect(built.requests[0].operations[1].startZ).toBeUndefined();

    const buildWith = (type: 'drill' | 'spot_drill', toolDescription: string) => {
      const r = addOperation(emptyPlan(roundedModel), {type, name: 'Op', toolDescription, faceIds: [6]}, env());
      if (!r.ok) throw new Error(r.error);
      return buildContourRequests(r.plan, roundedModel, roundedBytes);
    };

    // drill allows DRILL, CENTER, SPOT_DRILL, FLAT, or untyped
    for (const okTool of ['6mm drill', '4mm center drill', '8mm spot drill', '6mm flat 2FL', '6mm custom']) {
      expect(buildWith('drill', okTool).ok).toBe(true);
    }
    // drill rejects WOODRUFF, V, CHAMFER, COUNTER, THREAD_SP, THREAD_MP, TAP, BORE
    for (const badTool of [
      '12mm woodruff 4mm', '6mm 60deg v-bit', '10mm chamfer', '12mm countersink',
      '6mm thread_sp', '6mm thread_mp', '6mm tap', '10mm bore',
    ]) {
      const res = buildWith('drill', badTool);
      expect(res.ok).toBe(false);
    }

    // spot_drill allows SPOT_DRILL, CENTER, CHAMFER, V (with tipAngleDeg), COUNTER, DRILL
    for (const okTool of [
      '10mm spot drill', '4mm center drill', '10mm chamfer', '6mm 90deg v-bit', '12mm countersink', '6mm drill',
    ]) {
      expect(buildWith('spot_drill', okTool).ok).toBe(true);
    }
    // spot_drill rejects V without angle, FLAT, BALL, BULL, FACE, WOODRUFF, THREAD_SP, untyped
    for (const badTool of [
      '6mm v-bit', '6mm flat 3FL', '6mm ball 2FL', '6mm bull', '40mm face mill',
      '12mm woodruff 4mm', '6mm thread_sp', '6mm custom',
    ]) {
      const res = buildWith('spot_drill', badTool);
      expect(res.ok).toBe(false);
    }
  });

});

describe('[R151] helical bore', () => {
  test('[R151] bore validates endmill tool types and rejects drills, chamfer, V-bit, tap and woodruff cutters', () => {
    const build = (toolDescription: string) => {
      const p = addOperation(emptyPlan(roundedModel), {
        type: 'bore', name: 'Helical bore', toolDescription, faceIds: [1],
      }, env());
      expect(p.ok).toBe(true);
      if (!p.ok) throw new Error(p.error);
      return buildContourRequests(p.plan, roundedModel, roundedBytes);
    };
    for (const okTool of ['6mm flat 3FL', '6mm bull 2FL', '6mm ball 2FL', '6mm endmill']) {
      const r = build(okTool);
      expect(r.ok).toBe(true);
    }
    for (const badTool of [
      '6mm drill', '12mm woodruff 4mm', '6mm 60deg v-bit', '12mm 90deg chamfer',
      '6mm spot drill', '10mm countersink', '3mm center drill', '6mm tap',
    ]) {
      const r = build(badTool);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('flat, bull-nose or ball endmill');
    }
  });

});

describe('[R153] adaptive clearing', () => {
  test('[E84] [R153] validates tool types for adaptive clearing and defaults side to inside', () => {
    // Accepts FLAT, BULL, and untyped tools (with diameter)
    for (const tool of [
      {toolDescription: '6mm flat 3FL'},
      {toolDescription: '6mm bull 3FL'},
      {toolDescription: 'custom roughing cutter', toolDiameterMm: 6},
    ]) {
      const p = setPlan(emptyPlan(roundedModel), {
        name: 'Adaptive ok',
        operations: [{type: 'adaptive', name: 'Adaptive pocket', ...tool, faceIds: [6], stepoverPercent: 20}],
      }, env());
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
      expect(built.ok).toBe(true);
      if (built.ok) {
        expect(built.requests[0].operations[0].side).toBe('inside');
      }
    }

    // Rejects unsuitable tool types before generating
    for (const badTool of [
      '6mm drill',
      '12mm woodruff 4mm',
      '12mm 90deg chamfer',
      '6mm 60deg v-bit',
      '6mm ball 2FL',
      '6mm spot drill',
      'M6 tap',
    ]) {
      const p = setPlan(emptyPlan(roundedModel), {
        name: 'Adaptive bad tool',
        operations: [{type: 'adaptive', name: 'Bad adaptive', toolDescription: badTool, toolDiameterMm: 6, faceIds: [6]}],
      }, env());
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
      expect(built.ok).toBe(false);
      if (!built.ok) {
        expect(built.error).toContain('Bad adaptive');
      }
    }
  });

  test('[R260] buildContourRequests carries stickoutMm and resolved holderSegments; generated G-code omits HOLDER= and stays within FluidNC line length', async () => {
    const envWithHolder: PlanEnvironment = {
      model: roundedModel,
      toolName: n => n == 1 ? '6.35mm flat' : undefined,
      toolType: () => 'FLAT',
      toolParams: n => n == 1 ? {type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 19, shankDiameterMm: 6.35, stickoutMm: 25, holderId: 'er16'} : undefined,
    };
    const p = setPlan(emptyPlan(roundedModel), {
      operations: [{type: 'contour', name: 'Outer', toolNumber: 1, faceIds: [6], depthMm: 2}],
    }, envWithHolder);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const built = buildContourRequests(p.plan, roundedModel, roundedBytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const toolPayload = built.requests[0].tools[0];
    expect(toolPayload).toMatchObject({
      number: 1,
      stickoutMm: 25,
      holderId: 'er16',
      holderName: 'ER16',
    });
    expect(toolPayload.holderSegments).toHaveLength(10);
    expect(toolPayload.holderSegments![0]).toMatchObject({bottomDiameterMm: 28, heightMm: 18, finish: 'nut'});
    expect(toolPayload.holderSegments!.at(-1)).toMatchObject({bottomDiameterMm: 44.45, topDiameterMm: 44.45, heightMm: 3.2});

    const gen = await generateContourGCode(p.plan, roundedModel, roundedBytes);
    expect(gen.ok).toBe(true);
    expect(gen.gcode).toContain('SO=25.000');
    expect(gen.gcode).not.toContain('HOLDER=');
    for (const line of gen.gcode.split('\n')) {
      expect(line.length).toBeLessThan(128);
    }

    const parsed = buildModel(gen.gcode, new Coordinate(0, 0, 0));
    expect(parsed.tools[0].stickout).toBeCloseTo(25, 3);
    expect(parsed.tools[0].holder).toBeUndefined();
  });

});
