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
import * as os from 'os';
import * as path from 'path';
import {spawnSync} from 'child_process';
import {buildStepModel, OcctResult, StepModel, traceEdgeContour} from '../step/stepModel';
import {buildModel} from '../toolpath/gcodeModel';
import {validateProgram} from '../toolpath/validate';
import {buildContourRequests, generateContourGCode, mergeGougeReports, mismatchedProgramTools, requestKey, setupPlan, setupVerifyKey, simulatePlanOperation, simulatePlanOperations, stockBoxForSetup, TouchNcCamBridge} from './camGenerator';
import {addOperation, emptyPlan, parseToolDimensions, PlanEnvironment, setPlan, setSetup, setStock, updateOperation} from './machiningPlan';
import {toolTypeFromName} from './camTools';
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

const env = (model: StepModel = roundedModel): PlanEnvironment => ({
  model,
  toolName: n => n == 1 ? '3mm flat 2FL' : n == 2 ? 'Reference endmill' : undefined,
  toolType: name => toolTypeFromName(name),
});

function findFreeCadForTest(): string | undefined {
  for (const p of [process.env.FREECAD_CMD, '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd']) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

/** The JSON request exactly as Electron's main.js builds it for scripts/touchnc_cam.py ([C6]). */
function mainJsRequest(req: any, stepPath: string) {
  return {
    step: stepPath, setup: req.setup, tools: req.tools || [], operations: req.operations,
    gougeCheck: req.gougeCheck === true, deviationCheck: req.deviationCheck === true, planCheck: req.planCheck === true,
  };
}

/** A bridge running the real freecadcmd on the main.js request shape. */
function freecadBridge(cmd: string, td: string, stepPath: string): TouchNcCamBridge {
  return {
    generateGCode: async req => {
      const inPath = path.join(td, 'in.json');
      const outPath = path.join(td, 'out.json');
      fs.writeFileSync(inPath, JSON.stringify(mainJsRequest(req, stepPath)));
      const run = spawnSync(cmd, [path.join(__dirname, '../../scripts/touchnc_cam.py')], {
        env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
        timeout: 90_000,
      });
      expect(run.status).toBe(0);
      return JSON.parse(fs.readFileSync(outPath, 'utf8'));
    },
  };
}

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

  test('[E120] [R116] [R159] generates one complete program per setup and never concatenates setups', async () => {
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

    const calls: string[] = [];
    const mockBridge: TouchNcCamBridge = {
      generateGCode: async req => {
        calls.push(req.setup.wcs);
        return {
          ok: true,
          gcode: `(STOCK L=14.000 W=14.000 H=11.000)\nG0 ${req.setup.wcs} G17 G21 G40 G90 G94\nG0 Z5.000\nM9\nM5\nM30\n`,
          operations: req.operations.map(o => ({id: o.id, name: o.name, status: 'ok', moves: 10})),
          seconds: 0.5,
        };
      },
    };
    // Operations of several setups are refused (never one concatenated program)
    const mixed = await generateContourGCode(p.plan, roundedModel, roundedBytes, mockBridge);
    expect(mixed.ok).toBe(false);
    expect(mixed.error).toContain('one setup at a time');
    expect(mixed.gcode).toBe('');
    expect(calls).toEqual([]);

    // Setup 2 alone: only its operation, its WCS, a complete program ending M5/M30, file suffixed
    const res = await generateContourGCode(setupPlan(p.plan, 'Setup 2'), roundedModel, roundedBytes, mockBridge);
    expect(res.ok).toBe(true);
    expect(calls).toEqual(['G55']);
    expect(res.operations.map(o => o.name)).toEqual(['Op 2']);
    expect(res.fileName).toBe('/Two_setups_Setup_2.nc');
    expect(res.gcode).toContain('G0 G55');
    expect(res.gcode).not.toContain('G54');
    expect(res.gcode.trim().split('\n').slice(-2)).toEqual(['M5', 'M30']);

    // Setup 1's non-contiguous ops form ONE request/program
    const built = buildContourRequests(setupPlan(p.plan, 'Setup 1'), roundedModel, roundedBytes);
    expect(built.ok && built.requests.map(r => r.operations.map(o => o.name))).toEqual([['Op 1', 'Op 3']]);

    // No bridge (plain browser): the native engine generates Setup 2 without FreeCAD ([R159])
    const noBridge = await generateContourGCode(setupPlan(p.plan, 'Setup 2'), roundedModel, roundedBytes, undefined);
    expect(noBridge.ok).toBe(true);
    expect(noBridge.gcode.match(/\(STOCK /g)).toHaveLength(1);
    expect(noBridge.gcode).toMatch(/^G0 G55 /m);
    expect(noBridge.gcode).not.toContain('G54');
    expect(noBridge.gcode.trim().split('\n').slice(-2)).toEqual(['M5', 'M30']);
    // ... while the FreeCAD reference engine still needs the Electron bridge
    const noBridgeRef = await generateContourGCode(setupPlan(p.plan, 'Setup 2'), roundedModel, roundedBytes, undefined, {engine: 'freecad'});
    expect(noBridgeRef.ok).toBe(false);
    expect(noBridgeRef.error).toContain('Electron');

    // A single-setup plan keeps the plain plan name
    const single = setPlan(emptyPlan(), {name: 'One setup', operations: [{type: 'contour', name: 'Op 1', toolNumber: 1}]}, env());
    expect(single.ok).toBe(true);
    if (!single.ok) return;
    const one = await generateContourGCode(single.plan, roundedModel, roundedBytes, mockBridge);
    expect(one.ok).toBe(true);
    expect(one.fileName).toBe('/One_setup.nc');
  });

  test('[R116] mismatchedProgramTools compares geometry and material while ignoring cosmetic name differences', () => {
    const slots: Record<number, { name: string, params: Record<string, unknown> }> = {
      1: {name: '6.35mm flat', params: {type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15, shankDiameterMm: 6.35}},
      2: {name: '15.32mm woodruff 2.35mm', params: {type: 'WOODRUFF', diameterMm: 15.32, fluteLengthMm: 2.35, shankDiameterMm: 5}},
      3: {name: '12.7mm v 4FL', params: {type: 'V', diameterMm: 12.7, fluteLengthMm: 10, shankDiameterMm: 12.7, flutes: 4, tipAngleDeg: 90, material: 'HSS'}},
    };
    const table = {
      isEmpty: (n: number) => !(n in slots),
      name: (n: number) => slots[n]?.name ?? '--',
      params: (n: number) => (slots[n]?.params ?? {}) as any,
    };
    const t1 = {number: 1, name: '6.35mm flat 2FL', type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15, shankDiameterMm: 6.35};
    const t2 = {number: 2, name: '15.32mm woodruff 2.35mm 10FL', type: 'WOODRUFF', diameterMm: 15.32, fluteLengthMm: 2.35, shankDiameterMm: 5};
    const t3 = {number: 3, name: '12.7mm v 4FL', type: 'V', diameterMm: 12.7, fluteLengthMm: 10, shankDiameterMm: 12.7, flutes: 4, tipAngleDeg: 90, material: 'HSS'};

    // Same geometry & material (even when auto-generated slot name omits "2FL"/"10FL") -> no mismatches
    expect(mismatchedProgramTools([t1, t2, t3], table)).toEqual([]);
    expect(mismatchedProgramTools([t1, t2], table)).toEqual([]);
    expect(mismatchedProgramTools([{...t1, name: '1/4 roughing flat'}], table)).toEqual([]);
    // Empty slot -> mismatch
    expect(mismatchedProgramTools([t1, {number: 4, name: '4mm drill', type: 'DRILL', diameterMm: 4}], table))
        .toEqual([expect.objectContaining({kind: 'empty', tool: expect.objectContaining({number: 4})})]);
    // Different diameter, flute length, or material -> mismatch
    expect(mismatchedProgramTools([{...t1, diameterMm: 6}], table)[0]?.kind).toBe('different');
    expect(mismatchedProgramTools([{...t1, fluteLengthMm: 20}], table)[0]?.kind).toBe('different');
    expect(mismatchedProgramTools([{...t3, material: 'CARBIDE'}], table)[0]?.kind).toBe('different');
  });

  test('[E53] [R116] FreeCAD scripts/touchnc_cam.py produces valid FluidNC G-code for rounded-cube.step', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) {
      return;  // skip live FreeCAD invocation on CI machines without FreeCAD installed
    }
    const p = setPlan(emptyPlan(), {
      name: 'Rounded cube contour',
      operations: [
        {type: 'contour', name: 'Outer contour', toolNumber: 1, side: 'outside', cutDirection: 'climb', stepdownMm: 2, spindleRpm: 14000, feedMmPerMin: 800},
      ],
    }, env());
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const realBridge: TouchNcCamBridge = {
      generateGCode: async req => {
        const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-cam-test-'));
        try {
          const stepPath = path.join(td, 'part.step');
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(stepPath, req.stepBytes);
          fs.writeFileSync(inPath, JSON.stringify({
            step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations,
            gougeCheck: req.gougeCheck,
          }));
          const scriptPath = path.join(__dirname, '../../scripts/touchnc_cam.py');
          const run = spawnSync(cmd, [scriptPath], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        } finally {
          fs.rmSync(td, {recursive: true, force: true});
        }
      },
    };

    const res = await generateContourGCode(p.plan, roundedModel, roundedBytes, realBridge);
    expect(res.ok).toBe(true);
    expect(res.tools).toEqual([{number: 1, name: '3mm flat 2FL', type: 'FLAT', diameterMm: 3}]);
    expect(res.gcode).toContain('(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94');
    expect(res.gcode).toContain(
        '(3mm flat 2FL)\n(TOOL T1 TYPE=FLAT D=3.000)\nG90 G0 Z25.000\nM9\nM5\nT1 M6\nG90 G54\nM3 S14000\nG4 P3',
    );
    expect(res.gcode).not.toContain('(T1=T1 ');
    expect(res.gcode).not.toMatch(/G43\s+H/i);
    expect(res.gcode).toContain('G90 G0 Z25.000\nM9\nM5\nM30');

    const model = buildModel(res.gcode, {x: 0, y: 0, z: 0} as any);
    expect(model.tools[0]).toMatchObject({number: 1, description: '3mm flat 2FL', diameter: 3});
    const issues = validateProgram(res.gcode, model, {x0: -5, y0: -5, x1: 5, y1: 5, top: 0, bottom: -10});
    expect(issues.filter(i => i.severity == 'error')).toEqual([]);

    // Multi-tool plan emits a safe FluidNC ATC tool-change sequence (Z retract, M5, T<n> M6) for each tool
    const p2 = setPlan(emptyPlan(roundedModel), {
      name: 'Two tools',
      operations: [
        {type: 'contour', name: 'Rough', toolNumber: 1, faceIds: [6], side: 'outside', stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 800},
        {type: 'contour', name: 'Finish', toolDescription: '6mm flat 3FL', faceIds: [6], side: 'outside', stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 800},
      ],
    }, env());
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    const res2 = await generateContourGCode(p2.plan, roundedModel, roundedBytes, realBridge);
    expect(res2.ok).toBe(true);
    expect(res2.gcode).toContain('(3mm flat 2FL)\n(TOOL T1 TYPE=FLAT D=3.000)\nG90 G0 Z25.000\nM9\nM5\nT1 M6\nG90 G54');
    expect(res2.gcode).toContain('(6mm flat 3FL)\n(TOOL T2 TYPE=FLAT D=6.000)\nG90 G0 Z25.000\nM9\nM5\nT2 M6\nG90 G54');
    const m2 = buildModel(res2.gcode, {x: 0, y: 0, z: 0} as any);
    expect(validateProgram(res2.gcode, m2, {x0: -5, y0: -5, x1: 5, y1: 5, top: 0, bottom: -10}).filter(i => i.severity == 'error')).toEqual([]);

    // StepDown=2 mm must override FreeCAD's default OpToolDiameter expression (3 mm)
    const cutZs = [...new Set(model.moves
        .filter(m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -1e-4 && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4))
        .map(m => Math.round(m.z1 * 1000) / 1000))]
        .sort((a, b) => b - a);
    expect(cutZs.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < cutZs.length; i++) {
      expect(cutZs[i - 1] - cutZs[i]).toBeLessThanOrEqual(2.05);
    }
  }, 60_000);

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

  test('[E55] [R118] FreeCAD Woodruff undercut generator produces collision-free arc passes and refuses collisions', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;

    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-woodruff-'));
    try {
      // Build a real Ø88.8 x 28 cylinder with Ø69.8 open bore and 5.2 mm tall x 3.5 mm deep radial undercut
      const stepPath = path.join(td, 'bayonet.step');
      const mkScript = path.join(td, 'mk.py');
      fs.writeFileSync(mkScript, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'body = Part.makeCylinder(44.4, 28, V(0, 0, -28))',
        'bore = Part.makeCylinder(34.9, 30, V(0, 0, -29))',
        'uc = Part.makeCylinder(38.4, 5.2, V(0, 0, -10.2), V(0, 0, 1), 60)',
        `body.cut(bore).cut(uc).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkScript], {timeout: 60_000}).status).toBe(0);

      const occt = await occtImportJs();
      const bayonetBytes = new Uint8Array(fs.readFileSync(stepPath));
      const bayonetModel = buildStepModel(occt.ReadStepFile(bayonetBytes, {linearUnit: 'millimeter'}), 'bayonet.step', 'local');

      const floorFace = bayonetModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] - (-10.2)) < 0.1)!;
      const ceilFace = bayonetModel.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] - (-5.0)) < 0.1)!;
      const wallFace = bayonetModel.faces.find(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 38.4) < 0.2)!;
      expect(floorFace && ceilFace && wallFace).toBeTruthy();

      const realBridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(inPath, JSON.stringify({
            step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations,
            gougeCheck: req.gougeCheck,
          }));
          const scriptPath = path.join(__dirname, '../../scripts/touchnc_cam.py');
          const run = spawnSync(cmd, [scriptPath], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };

      // Configure Setup 1 with top margin 0 so model top = Z0 (matching Z=-10.2..-5.0)
      const s1 = setSetupWithStock(emptyPlan(bayonetModel), {name: 'Setup 1', marginTopMm: 0}, env(bayonetModel));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;

      // 1. Valid 16mm woodruff 4mm (SD=6 -> 5 mm reach > 3.5 mm undercut): succeeds with 2 Z levels & G3 climb arcs
      const good = addOperation(s1.plan, {
        type: 'slot',
        name: 'Undercut slot',
        toolDescription: '16mm woodruff 4mm',
        toolShankDiameterMm: 6,
        faceIds: [floorFace.id, ceilFace.id, wallFace.id],
        cutDirection: 'climb',
        stepdownMm: 1.2,
        stepoverPercent: 15,
        spindleRpm: 6000,
        feedMmPerMin: 300,
      }, env(bayonetModel));
      expect(good.ok).toBe(true);
      if (!good.ok) return;

      const okRes = await generateContourGCode(good.plan, bayonetModel, bayonetBytes, realBridge);
      expect(okRes.ok).toBe(true);
      expect(okRes.gcode).toContain('(TOOL T1 TYPE=WOODRUFF D=16.000 FL=4.000 SD=6.000)');
      expect(okRes.gcode).toContain('G1 Z-9.000');
      expect(okRes.gcode).toContain('G1 Z-10.200');
      expect(okRes.gcode).toContain('F300.000');
      expect(okRes.gcode).toMatch(/G3 X[\d.-]+ Y[\d.-]+/);
      const gModel = buildModel(okRes.gcode, {x: 0, y: 0, z: 0} as any);
      expect(gModel.tools[0]).toMatchObject({kind: 'WOODRUFF', diameter: 16, fluteLength: 4, shankDiameter: 6});
      const issues = validateProgram(okRes.gcode, gModel, {x0: -46.4, y0: -46.4, x1: 46.4, y1: 46.4, top: 0, bottom: -28});
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);

      // 2. Too-thick 6mm cutter (> 5.2 mm slot height) is refused
      const thick = addOperation(s1.plan, {
        type: 'slot', name: 'Too thick', toolDescription: '16mm woodruff 6mm',
        faceIds: [floorFace.id, ceilFace.id, wallFace.id],
      }, env(bayonetModel));
      expect(thick.ok).toBe(true);
      if (thick.ok) {
        const res = await generateContourGCode(thick.plan, bayonetModel, bayonetBytes, realBridge);
        expect(res.ok).toBe(false);
        expect(res.error).toContain('exceeds slot height');
      }

      // 3. Shank collision (12mm cutter with 6mm shank = only 3.0 mm reach for 3.5 mm undercut) is refused
      const shankHit = addOperation(s1.plan, {
        type: 'slot', name: 'Shank hit', toolDescription: '12mm woodruff 4mm',
        faceIds: [floorFace.id, ceilFace.id, wallFace.id],
      }, env(bayonetModel));
      expect(shankHit.ok).toBe(true);
      if (shankHit.ok) {
        const res = await generateContourGCode(shankHit.plan, bayonetModel, bayonetBytes, realBridge);
        expect(res.ok).toBe(false);
        expect(res.error).toContain('Shank');
      }

      // 4. Blocked entry point inside solid wall is refused
      const blocked = addOperation(s1.plan, {
        type: 'slot', name: 'Blocked entry', toolDescription: '16mm woodruff 4mm', toolShankDiameterMm: 6,
        faceIds: [floorFace.id, ceilFace.id, wallFace.id], entryPoint: [40, 0],
      }, env(bayonetModel));
      expect(blocked.ok).toBe(true);
      if (blocked.ok) {
        const res = await generateContourGCode(blocked.plan, bayonetModel, bayonetBytes, realBridge);
        expect(res.ok).toBe(false);
        expect(res.error).toContain('collides');
      }

      // 5. Ø20 mm woodruff 3mm on a 4-slot filleted bayonet loop with R6.5 mm concave corners trims
      //    tight fillets cleanly via 2D cavity offset and simulates undercut material removal
      const filletedPath = path.join(td, 'bayonet-filleted.step');
      const mkFillet = path.join(td, 'mk-fillet.py');
      fs.writeFileSync(mkFillet, [
        'import FreeCAD, Part, math',
        'from FreeCAD import Vector as V',
        'ring = Part.makeCylinder(44.4, 28, V(0, 0, -28)).cut(Part.makeCylinder(34.9, 30, V(0, 0, -29)))',
        'for k in range(4):',
        '  p = Part.makeCylinder(38.4, 5.2, V(0, 0, -10.2), V(0, 0, 1), 60)',
        '  p.rotate(V(0, 0, 0), V(0, 0, 1), k * 90)',
        '  ve = [e for e in p.Edges if abs(e.BoundBox.ZLength - 5.2) < 0.01 and math.hypot(e.CenterOfMass.x, e.CenterOfMass.y) > 37.0]',
        '  p = p.makeFillet(6.5, ve)',
        '  entry = Part.makeCylinder(38.4, 11.2, V(0, 0, -10.2), V(0, 0, 1), 25)',
        '  entry.rotate(V(0, 0, 0), V(0, 0, 1), k * 90)',
        '  ring = ring.cut(p).cut(entry)',
        `ring.exportStep(${JSON.stringify(filletedPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkFillet], {timeout: 60_000}).status).toBe(0);

      const filBytes = new Uint8Array(fs.readFileSync(filletedPath));
      const filModel = buildStepModel(occt.ReadStepFile(filBytes, {linearUnit: 'millimeter'}), 'bayonet-filleted.step', 'local');
      const fFloor = filModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] - (-10.2)) < 0.1)!;
      const fCeils = filModel.faces.filter(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] - (-5.0)) < 0.1);
      expect(fFloor && fCeils.length == 4).toBeTruthy();

      const filBridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const inPath = path.join(td, 'in-fil.json');
          const outPath = path.join(td, 'out-fil.json');
          fs.writeFileSync(inPath, JSON.stringify({
            step: filletedPath, setup: req.setup, tools: req.tools, operations: req.operations,
          }));
          const scriptPath = path.join(__dirname, '../../scripts/touchnc_cam.py');
          const run = spawnSync(cmd, [scriptPath], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };

      const fs1 = setSetupWithStock(emptyPlan(filModel), {name: 'Setup 1', marginTopMm: 0}, env(filModel));
      expect(fs1.ok).toBe(true);
      if (!fs1.ok) return;
      const fOp = addOperation(fs1.plan, {
        type: 'slot',
        name: 'Undercut bayonet slots',
        toolDescription: '20mm woodruff 3mm',
        faceIds: [fFloor.id, ...fCeils.map(f => f.id)],
        edgeIds: fFloor.edgeIds,
        cutDirection: 'climb',
        stepdownMm: 2.2,
        stepoverPercent: 25,
        spindleRpm: 6000,
        feedMmPerMin: 400,
        entryPoint: [0, 0],
      }, env(filModel));
      expect(fOp.ok).toBe(true);
      if (!fOp.ok) return;

      const filSim = await simulatePlanOperation(fOp.plan, fOp.operation!, filModel, filBytes, {bridge: filBridge});
      expect(filSim.ok).toBe(true);
      if (!filSim.ok) return;
      expect(filSim.gcode).toContain('(20mm woodruff 3mm)\n(TOOL T1 TYPE=WOODRUFF D=20.000 FL=3.000 SD=8.000)');
      expect(filSim.gcodeModel.tools[0]).toMatchObject({number: 1, description: '20mm woodruff 3mm', kind: 'WOODRUFF', diameter: 20, fluteLength: 3, shankDiameter: 8});
      expect(filSim.gcode).toMatch(/G[23] X[\d.-]+ Y[\d.-]+/);
      const filIssues = validateProgram(filSim.gcode, filSim.gcodeModel, filSim.stockBox);
      expect(filIssues.filter(i => i.severity == 'error')).toEqual([]);
      expect(filSim.stockMesh.removedVolume).toBeGreaterThan(0);

      // 6. Edge-driven contour with a lower floor face also in faceIds must profile ONLY the top-rim
      //    edges (leaving the overhanging lugs intact) down to top_rim - depthMm, NOT the bottom floor!
      const fTop = filModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.1)!;
      const topInnerSeed = fTop.edgeIds
          .map(id => filModel.edges[id - 1])
          .find(e => !e.closed && Math.hypot(e.start[0], e.start[1]) < 40)!;
      expect(topInnerSeed).toBeDefined();
      const topInnerLoop = traceEdgeContour(filModel, topInnerSeed.id, [0, 0, 1]);
      expect(topInnerLoop.length).toBeGreaterThanOrEqual(8);

      const topContour = addOperation(fs1.plan, {
        type: 'contour',
        name: 'Top rim inner contour',
        toolDescription: '1/4in flat 3FL',
        side: 'inside',
        cutDirection: 'climb',
        faceIds: [fFloor.id],
        edgeIds: topInnerLoop,
        depthMm: 10.2,
        stepdownMm: 2.0,
        spindleRpm: 12000,
        feedMmPerMin: 800,
      }, env(filModel));
      expect(topContour.ok).toBe(true);
      if (!topContour.ok) return;

      const topRes = await generateContourGCode(topContour.plan, filModel, filBytes, filBridge);
      expect(topRes.ok).toBe(true);
      const topModel = buildModel(topRes.gcode, {x: 0, y: 0, z: 5} as any);
      let maxLugR = 0;
      let maxNotchR = 0;
      let minCutZ = 0;
      const samplePt = (x: number, y: number) => {
        const r = Math.hypot(x, y);
        const ang = ((Math.atan2(y, x) * 180 / Math.PI) % 90 + 90) % 90;
        if (ang > 35 && ang < 55) maxLugR = Math.max(maxLugR, r);
        if (ang > 5 && ang < 20) maxNotchR = Math.max(maxNotchR, r);
      };
      for (const m of topModel.moves) {
        if (m.kind == 0 || m.z1 >= -0.05) continue;
        minCutZ = Math.min(minCutZ, m.z1);
        samplePt(m.x1, m.y1);
        if (m.arc) {
          const {cx, cy, r, a0, sweep} = m.arc;
          for (let k = 1; k <= 8; k++) {
            const a = a0 + sweep * k / 8;
            samplePt(cx + r * Math.cos(a), cy + r * Math.sin(a));
          }
        }
      }
      expect(minCutZ).toBeCloseTo(-10.2, 1);
      expect(maxLugR).toBeGreaterThan(30);
      expect(maxLugR).toBeLessThan(32.2);   // stays inside R34.9 lug (34.9 - 3.175 = 31.725)
      expect(maxNotchR).toBeGreaterThan(34.5); // cuts into R38.4 open entry notch (38.4 - 3.175 = 35.225)
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 60_000);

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

    const seenOpNames: string[][] = [];
    const stages: string[] = [];
    const bridge: TouchNcCamBridge = {
      generateGCode: async req => {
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
      },
    };

    // Stub operation type is rejected cleanly
    const faceRes = await simulatePlanOperation(planRes.plan, planRes.plan.operations[0], roundedModel, roundedBytes, {bridge});
    expect(faceRes.ok).toBe(false);

    // Clicked contour op sends ONLY that op to the bridge and removes material from raw stock
    const op = planRes.plan.operations[1];
    const simRes = await simulatePlanOperation(planRes.plan, op, roundedModel, roundedBytes, {
      bridge,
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
        {bridge},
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
    const tubeSim = await simulatePlanOperation(tubeSetup.plan, tubeSetup.plan.operations[1], roundedModel, roundedBytes, {bridge});
    expect(tubeSim.ok).toBe(true);
    if (!tubeSim.ok) return;
    expect(tubeSim.stockBox).toMatchObject({round: true, inner: 8});
    expect(tubeSim.stockMesh.positions.length).toBeGreaterThan(0);
    expect(tubeSim.stockMesh.volume + tubeSim.stockMesh.removedVolume).toBeCloseTo(Math.PI * (400 - 64) / 4 * 10, 0);
  });

  test('[R124] [C6] [R123] requests the gouge check only when asked, passes per-op results and gouge reports through, and cancels', async () => {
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
    const bridge: TouchNcCamBridge = {
      generateGCode: async req => {
        seen.push(req.gougeCheck);
        return {
          ok: true,
          gcode: '(TOOL T1 TYPE=FLAT D=3.000)\nG21 G90 G54\nM3 S12000\nG0 Z5\nG0 X-4 Y-4\nG1 Z-2 F200\nG1 X4 F800\nG0 Z5\nM5\nM30\n',
          operations: [{id: req.operations[0].id, name: req.operations[0].name, status: 'ok', moves: 5, cycleTime: '00:00:03'}],
          ...(req.gougeCheck ? {gouge} : {}),
        };
      },
    };
    const sim = await simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes, {bridge, gougeCheck: true});
    expect(seen).toEqual([true]);
    expect(sim.ok).toBe(true);
    if (!sim.ok) return;
    expect(sim.gouge).toEqual(gouge);
    expect(sim.opResults).toEqual([expect.objectContaining({id: 1, status: 'ok', moves: 5, cycleTime: '00:00:03'})]);
    expect(sim.method).toBe('layers');

    const gen = await generateContourGCode(planRes.plan, roundedModel, roundedBytes, bridge);
    expect(seen).toEqual([true, undefined]);
    expect(gen.gouge).toBeUndefined();

    expect(mergeGougeReports([gouge, {...gouge, ok: true, volumeMm3: 0, locationCount: 0, locations: [], operations: []}]))
        .toMatchObject({checked: true, ok: false, volumeMm3: 12.5, locationCount: 1});
    expect(mergeGougeReports([gouge, {checked: false, error: 'boom'}])).toEqual({checked: false, error: 'boom'});

    // Aborting discards the late result
    const controller = new AbortController();
    let release!: () => void;
    const slowBridge: TouchNcCamBridge = {
      generateGCode: req => new Promise(resolve => {
        release = () => resolve(bridge.generateGCode(req));
      }),
    };
    const pending = simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes, {bridge: slowBridge, signal: controller.signal});
    await new Promise(r => setTimeout(r, 0));
    controller.abort();
    release();
    expect(await pending).toEqual({ok: false, error: 'Cancelled.'});

    // A failed generation keeps the per-operation statuses
    const emptyBridge: TouchNcCamBridge = {
      generateGCode: async req => ({
        ok: false, gcode: '',
        operations: [{id: req.operations[0].id, name: req.operations[0].name, status: 'empty', message: 'FreeCAD produced no cutting moves'}],
      }),
    };
    const failed = await simulatePlanOperations(planRes.plan, planRes.plan.operations, roundedModel, roundedBytes, {bridge: emptyBridge});
    expect(failed).toMatchObject({ok: false, opResults: [{status: 'empty'}]});
  });

  test('[E62] [R124] FreeCAD gouge check reports 0 for correct pockets and the gouge volume of wrong operations', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-gouge-'));
    try {
      const stepPath = path.join(td, 'gouge-block.step');
      const mkScript = path.join(td, 'mk.py');
      fs.writeFileSync(mkScript, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'rp = Part.makeBox(30, 20, 10, V(-35, -10, -8))',
        'cp = Part.makeCylinder(8, 10, V(5, 0, -6))',
        `box.cut(rp).cut(cp).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkScript], {timeout: 60_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'gouge-block.step', 'local');
      const planar = (nz: number, z: number) => model.faces.find(f =>
        f.planar && f.normal && f.normal[2] > nz && Math.abs(f.bounds.min[2] - z) < 0.1 && Math.abs(f.bounds.max[2] - z) < 0.1)!;
      const rectFloor = planar(0.95, -8);
      const circFloor = planar(0.95, -6);
      const top = planar(0.95, 0);
      const bore = model.faces.find(f => f.surfaceType == 'cylindrical' && Math.abs(f.bounds.min[2] + 6) < 0.1)!;
      expect(rectFloor && circFloor && top && bore).toBeTruthy();

      const bridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(inPath, JSON.stringify({
            step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations, gougeCheck: req.gougeCheck,
          }));
          const run = spawnSync(cmd, [path.join(__dirname, '../../scripts/touchnc_cam.py')], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };
      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginTopMm: 0}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const p = setPlan(s1.plan, {
        name: 'Gouge',
        operations: [
          {type: 'pocket', name: 'Rect pocket', toolDescription: '6mm flat 3FL', faceIds: [rectFloor.id], depthMm: 8, stepdownMm: 4, stockToLeaveMm: 0.5},
          {type: 'pocket', name: 'Circ pocket', toolDescription: '6mm flat 3FL', faceIds: [circFloor.id], stepdownMm: 3},
          {type: 'contour', name: 'Wrong side contour', toolDescription: '6mm flat 3FL', faceIds: [top.id], side: 'inside', depthMm: 5, stepdownMm: 5},
          {type: 'contour', name: 'Too deep bore', toolDescription: '6mm flat 3FL', faceIds: [bore.id], side: 'inside', depthMm: 9, stepdownMm: 3},
        ],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const ops = p.plan.operations;

      const good = await simulatePlanOperations(p.plan, [ops[0], ops[1]], model, bytes, {bridge, gougeCheck: true});
      expect(good.ok).toBe(true);
      if (!good.ok) return;
      expect(good.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0, locationCount: 0, toleranceMm: 0.02});
      expect(good.gouge!.seconds!).toBeLessThan(5);

      const wrongSide = await simulatePlanOperations(p.plan, [ops[2]], model, bytes, {bridge, gougeCheck: true});
      expect(wrongSide.ok).toBe(true);
      if (!wrongSide.ok) return;
      expect(wrongSide.gouge!.ok).toBe(false);
      expect(wrongSide.gouge!.volumeMm3!).toBeGreaterThan(100);
      expect(wrongSide.gouge!.locations![0]).toMatchObject({opId: ops[2].id, opName: 'Wrong side contour'});

      // Ø6 cutter on the Ø16 bore wall, 3 mm below the Ø16 pocket floor: annulus R2.02..7.98 x 2.98 mm
      const deep = await simulatePlanOperations(p.plan, [ops[3]], model, bytes, {bridge, gougeCheck: true});
      expect(deep.ok).toBe(true);
      if (!deep.ok) return;
      expect(deep.gouge!.volumeMm3!).toBeCloseTo(Math.PI * (7.98 ** 2 - 2.02 ** 2) * 2.98, -1);
      expect(deep.gouge!.locations![0]).toMatchObject({opName: 'Too deep bore', zMaxMm: -6});
      expect(deep.gouge!.locations![0].zMinMm).toBeCloseTo(-8.98, 1);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);

  test('[E63] [R126] FreeCAD deviation analysis: pass, stock to leave, too shallow, gouge depth and rest material', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-deviation-'));
    try {
      const stepPath = path.join(td, 'deviation-block.step');
      const mkScript = path.join(td, 'mk.py');
      fs.writeFileSync(mkScript, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'rp = Part.makeBox(30, 20, 10, V(-35, -10, -8))',
        'cp = Part.makeCylinder(8, 10, V(5, 0, -6))',
        `box.cut(rp).cut(cp).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkScript], {timeout: 60_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'deviation-block.step', 'local');
      const planar = (z: number) => model.faces.find(f =>
        f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] - z) < 0.1 && Math.abs(f.bounds.max[2] - z) < 0.1)!;
      const rectFloor = planar(-8);
      const circFloor = planar(-6);
      const top = planar(0);
      const bore = model.faces.find(f => f.surfaceType == 'cylindrical' && Math.abs(f.bounds.min[2] + 6) < 0.1)!;
      const rim = model.edges.find(e => e.faceIds.includes(top.id) && e.faceIds.includes(bore.id))!;
      expect(rectFloor && circFloor && top && bore && rim).toBeTruthy();

      const requests: any[] = [];
      const bridge: TouchNcCamBridge = {
        generateGCode: async req => {
          requests.push(req);
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(inPath, JSON.stringify({
            step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations,
            gougeCheck: req.gougeCheck, deviationCheck: req.deviationCheck, planCheck: req.planCheck,
          }));
          const run = spawnSync(cmd, [path.join(__dirname, '../../scripts/touchnc_cam.py')], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };
      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginTopMm: 0}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const tool = {toolDescription: '6mm flat 3FL', stepdownMm: 3, stepoverPercent: 40};
      // leftover is cumulative in plan order, so each faulty op gets a plan of its own
      const planOf = (operations: Record<string, unknown>[]) => {
        const r = setPlan(s1.plan, {name: 'Deviation', operations}, env(model));
        if (!r.ok) throw new Error(r.error);
        return r.plan;
      };
      const p = {plan: planOf([
        {type: 'pocket', name: 'Circ rough', faceIds: [circFloor.id], stockToLeaveMm: 0.5, ...tool},
        {type: 'pocket', name: 'Circ finish', faceIds: [circFloor.id], ...tool},
      ])};
      const [rough, finish] = p.plan.operations;
      const shallowPlan = planOf([{type: 'pocket', name: 'Circ shallow', edgeIds: [rim.id], depthMm: 4, ...tool}]);
      const deepPlan = planOf([{type: 'contour', name: 'Too deep bore', faceIds: [bore.id], side: 'inside', depthMm: 9, ...tool}]);
      const squarePlan = planOf([{type: 'pocket', name: 'Square pocket', faceIds: [rectFloor.id], ...tool}]);
      const shallow = shallowPlan.operations[0], deep = deepPlan.operations[0], square = squarePlan.operations[0];
      const planFor = new Map([[shallow, shallowPlan], [deep, deepPlan], [square, squarePlan]]);
      const sim = async (o: typeof rough) => {
        const res = await simulatePlanOperations(planFor.get(o) ?? p.plan, [o], model, bytes, {bridge, deviationCheck: true});
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(res.error);
        return res.deviations!.find(d => d.opId == o.id)!;
      };
      const faceOf = (d: any, id: number) => d.leftover.faces.find((f: any) => f.faceId == id);

      // roughing with 0.5 mm stock to leave: walls hold 0.5, the floor 0 -> pass
      const dRough = await sim(rough);
      expect(dRough.verdict).toBe('pass');
      expect(faceOf(dRough, bore.id).meanMm).toBeCloseTo(0.5, 1);
      expect(faceOf(dRough, circFloor.id).maxMm).toBeLessThan(0.02);

      // finishing after the roughing (sent as context only, not in the G-code): leftover 0 -> pass
      const dFinish = await sim(finish);
      const finishReq = requests[requests.length - 1];
      expect(finishReq.operations.map((o: any) => [o.name, !!o.contextOnly])).toEqual([['Circ rough', true], ['Circ finish', false]]);
      expect(dFinish).toMatchObject({verdict: 'pass', gouge: {maxDepthMm: 0}});
      expect(dFinish.leftover!.maxMm!).toBeLessThan(0.02);
      expect(dFinish.leftover!.inTolPercent).toBe(100);

      // rim-edge pocket only 4 of 6 mm deep: 2 mm left on the floor
      const dShallow = await sim(shallow);
      expect(dShallow.verdict).toBe('leftover');
      expect(dShallow.reason).toContain('too shallow');
      expect(faceOf(dShallow, circFloor.id).meanMm).toBeCloseTo(2, 1);

      // 3 mm below the Ø16 floor: gouge about 3 mm deep
      const dDeep = await sim(deep);
      expect(dDeep.verdict).toBe('gouge');
      expect(dDeep.gouge!.maxDepthMm).toBeCloseTo(3, 1);

      // square corners with a Ø6 cutter: rest material in the corners
      const dSquare = await sim(square);
      expect(dSquare.verdict).toBe('leftover');
      expect(dSquare.reason).toContain('rest material');
      expect(dSquare.leftover!.restPercent!).toBeGreaterThanOrEqual(90);
      expect(dSquare.leftover!.inTolPercent!).toBeGreaterThan(70);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 180_000);

  test('[E65] [E66] [R126] [R128] [R129] [R130] FreeCAD leftover: Woodruff undercut reads ~0, floor under an overhang reads the true gap, later ops take over leftover', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-leftover-'));
    try {
      const occt = await occtImportJs();
      const tool = {stepdownMm: 2, stepoverPercent: 40};

      // 1. A full 360° internal groove (R38.4, Z -10.2..-5.0) off a Ø69.8 open bore, cut by a 16 x 4 mm
      //    Woodruff cutter: ceiling, floor and outer wall read leftover ~0 (Z levels -9.0 / -10.2:
      //    the disc top reaches the ceiling exactly)
      const groovePath = path.join(td, 'groove.step');
      fs.writeFileSync(path.join(td, 'mk1.py'), [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'body = Part.makeCylinder(44.4, 28, V(0, 0, -28)).cut(Part.makeCylinder(34.9, 30, V(0, 0, -29)))',
        'body = body.cut(Part.makeCylinder(38.4, 5.2, V(0, 0, -10.2)))',
        `body.removeSplitter().exportStep(${JSON.stringify(groovePath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [path.join(td, 'mk1.py')], {timeout: 60_000}).status).toBe(0);
      const gBytes = new Uint8Array(fs.readFileSync(groovePath));
      const gModel = buildStepModel(occt.ReadStepFile(gBytes, {linearUnit: 'millimeter'}), 'groove.step', 'local');
      const gFloor = gModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 10.2) < 0.05)!;
      const gCeil = gModel.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.min[2] + 5) < 0.05)!;
      const gWall = gModel.faces.find(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 38.4) < 0.1)!;
      expect(gFloor && gCeil && gWall).toBeTruthy();
      const gs = setSetupWithStock(emptyPlan(gModel), {name: 'Setup 1', marginTopMm: 0}, env(gModel));
      if (!gs.ok) throw new Error(gs.error);
      const gp = setPlan(gs.plan, {name: 'Groove', operations: [
        {type: 'slot', name: 'Groove', toolDescription: '16mm woodruff 4mm', toolShankDiameterMm: 6, faceIds: [gFloor.id, gCeil.id, gWall.id], ...tool},
      ]}, env(gModel));
      if (!gp.ok) throw new Error(gp.error);
      const gRes = await simulatePlanOperations(gp.plan, gp.plan.operations, gModel, gBytes, {bridge: freecadBridge(cmd, td, groovePath), deviationCheck: true});
      expect(gRes.ok).toBe(true);
      if (!gRes.ok) return;
      const gDev = gRes.deviations![0];
      expect(gDev.verdict).toBe('pass');
      for (const id of [gFloor.id, gCeil.id, gWall.id]) {
        const f = gDev.leftover!.faces!.find(x => x.faceId == id)!;
        expect(f.robustMaxMm!).toBeLessThanOrEqual(0.02);
        expect(f.inTolPercent).toBeGreaterThanOrEqual(99);
      }
      expect(gRes.planDeviation!.verdict).toBe('pass');

      // 2. A stepped bayonet ring: recess floor Z-10.2 under 4 lugs (Z -5..0, R34.9-42.4)
      const bayPath = path.join(td, 'bayonet.step');
      fs.writeFileSync(path.join(td, 'mk2.py'), [
        'import FreeCAD, Part',
        'ring = Part.makeCylinder(42.4, 27.0, FreeCAD.Vector(0, 0, -27.0))',
        'shape = ring.cut(Part.makeCylinder(29.55, 29.0, FreeCAD.Vector(0, 0, -28.0)))',
        'shape = shape.cut(Part.makeCylinder(32.7, 15.0, FreeCAD.Vector(0, 0, -14.0)))',
        'shape = shape.cut(Part.makeCylinder(38.4, 11.2, FreeCAD.Vector(0, 0, -10.2)))',
        'for deg in (45, 135, 225, 315):',
        '    lug = Part.makeCylinder(42.4, 5.0, FreeCAD.Vector(0, 0, -5.0), FreeCAD.Vector(0, 0, 1), 35.0)',
        '    lug = lug.cut(Part.makeCylinder(34.9, 6.0, FreeCAD.Vector(0, 0, -5.5)))',
        '    lug.rotate(FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(0, 0, 1), deg - 17.5)',
        '    shape = shape.fuse(lug)',
        `shape.removeSplitter().exportStep(${JSON.stringify(bayPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [path.join(td, 'mk2.py')], {timeout: 60_000}).status).toBe(0);
      const bBytes = new Uint8Array(fs.readFileSync(bayPath));
      const bModel = buildStepModel(occt.ReadStepFile(bBytes, {linearUnit: 'millimeter'}), 'bayonet.step', 'local');
      const upper = bModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 10.2) < 0.05)!;
      const ceilings = bModel.faces.filter(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.min[2] + 5) < 0.05);
      const outer = bModel.faces.filter(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 38.4) < 0.1);
      expect(upper && ceilings.length == 4 && outer.length > 0).toBeTruthy();
      const bs = setSetupWithStock(emptyPlan(bModel), {name: 'Setup 1', marginTopMm: 0}, env(bModel));
      if (!bs.ok) throw new Error(bs.error);
      const pocket = {type: 'pocket', name: 'Upper recess', toolDescription: '1/4in flat 2FL', faceIds: [upper.id], ...tool};
      const bBridge = freecadBridge(cmd, td, bayPath);

      // alone, the end mill leaves the floor under the lugs: thickness = the 5.2 mm gap to the lug
      // underside, never the 10.2 mm to the stock top
      const alone = setPlan(bs.plan, {name: 'Pocket only', operations: [pocket]}, env(bModel));
      if (!alone.ok) throw new Error(alone.error);
      const aRes = await simulatePlanOperations(alone.plan, alone.plan.operations, bModel, bBytes, {bridge: bBridge, deviationCheck: true});
      expect(aRes.ok).toBe(true);
      if (!aRes.ok) return;
      const aDev = aRes.deviations![0];
      const aFloor = aDev.leftover!.faces!.find(f => f.faceId == upper.id)!;
      expect(aFloor.maxMm).toBeGreaterThan(5.1);
      expect(aFloor.maxMm).toBeLessThanOrEqual(5.25);
      expect(aDev.verdict).toBe('leftover');
      expect(aDev.reason).toContain('overhang');

      // 3. On the groove part: an inside contour around the opening (a vertical end mill) cannot reach
      //    the groove's outer wall; a Woodruff slot after it clears the groove. The contour passes with
      //    its groove material "left for op 2", and the result after all operations passes.
      const rim = gModel.edges.find(e => e.faceIds.length == 2 && e.faceIds.every(id => {
        const f = gModel.faces[id - 1];
        return Math.abs(f.bounds.max[2]) < 0.05;
      }) && e.faceIds.some(id => {
        const f = gModel.faces[id - 1];
        return f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 34.9) < 0.1;
      }))!;
      expect(rim).toBeTruthy();
      const two = setPlan(gs.plan, {name: 'Contour + slot', operations: [
        {type: 'contour', name: 'Opening contour', toolDescription: '1/4in flat 2FL', edgeIds: [rim.id], faceIds: [gWall.id], side: 'inside', depthMm: 10.2, stepdownMm: 5.1},
        {type: 'slot', name: 'Groove slot', toolDescription: '16mm woodruff 4mm', toolShankDiameterMm: 6, faceIds: [gFloor.id, gCeil.id, gWall.id], ...tool},
      ]}, env(gModel));
      if (!two.ok) throw new Error(two.error);
      const tRes = await simulatePlanOperations(two.plan, [two.plan.operations[0]], gModel, gBytes, {bridge: freecadBridge(cmd, td, groovePath), deviationCheck: true});
      expect(tRes.ok).toBe(true);
      if (!tRes.ok) return;
      const [cDev, sDev] = two.plan.operations.map(o => tRes.deviations!.find(d => d.opId == o.id)!);
      expect(cDev).toMatchObject({verdict: 'pass', note: expect.stringContaining('left for op 2 (Groove slot)')});
      expect(cDev.leftover!.leftForLater![0].robustMaxMm).toBeCloseTo(3.5, 1);
      expect(sDev.verdict).toBe('pass');
      expect(tRes.planDeviation).toMatchObject({setup: 'Setup 1', verdict: 'pass'});
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 300_000);

  test('[R124] [R126] [R128] [R129] [R130] [E67] Body.STEP (-Y up, tube stock): no gouges; the user plan passes with leftover attributed to the Woodruff slots', async () => {
    const cmd = findFreeCadForTest();
    const bodyPath = path.join(__dirname, '../../models/Body.STEP');
    if (!cmd || !fs.existsSync(bodyPath)) return;  // optional local model (the user's untracked file)
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-body-'));
    try {
      const bytes = new Uint8Array(fs.readFileSync(bodyPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
      const stepPath = path.join(td, 'body.step');
      fs.writeFileSync(stepPath, bytes);
      const bridge = freecadBridge(cmd, td, stepPath);
      const s1 = setSetup(emptyPlan(model), {name: 'Setup 1', upAxis: '-Y'}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      expect(s1.plan.stock.shape).toBe('tube');
      const top = model.faces.find(f => f.planar && f.normal && f.normal[1] < -0.95 && Math.abs(f.bounds.min[1] + 14) < 0.05 && f.area > 500)!;

      // a wrong inside contour on the ring top gouges
      const wrongPlan = setPlan(s1.plan, {name: 'Wrong', operations: [
        {type: 'contour', name: 'Wrong inside contour', toolDescription: '6mm flat 3FL', faceIds: [top.id], side: 'inside', depthMm: 3, stepdownMm: 3},
      ]}, env(model));
      if (!wrongPlan.ok) throw new Error(wrongPlan.error);
      const wrong = await simulatePlanOperations(wrongPlan.plan, wrongPlan.plan.operations, model, bytes, {bridge, gougeCheck: true});
      expect(wrong.ok && wrong.gouge!.ok).toBe(false);
      expect(wrong.ok && wrong.gouge!.volumeMm3!).toBeGreaterThan(100);

      // the user's plan: rough pocket by the top opening loop (leave 0.2), inside finish contour, and
      // 15.32 x 2.35 mm Woodruff undercut slots (faces/edges of this model)
      const loop = [51, 84, 89, 95, 101, ...Array.from({length: 20}, (_, i) => 116 + i)];
      const slotFaces = [51, 54, 57, 60, 13, 35, 40, 45, 50, 11, 12, 52, 53, 55, 56, 58, 59, 61, 62];
      const flat = {toolDescription: '6.35mm flat 2FL', toolFluteLengthMm: 15};
      const userPlan = setPlan(s1.plan, {name: 'Body - T1 operations', operations: [
        {type: 'pocket', name: 'Rough upper bayonet opening', ...flat, edgeIds: loop, depthMm: 10.2, stepdownMm: 2, stepoverPercent: 45, stockToLeaveMm: 0.2, cutDirection: 'climb'},
        {type: 'contour', name: 'Finish upper bayonet opening wall', ...flat, edgeIds: loop, side: 'inside', depthMm: 10.2, stepdownMm: 5.1, cutDirection: 'climb'},
        {type: 'slot', name: 'Cut 4x bayonet undercut slots', toolDescription: '15.32mm woodruff 2.35mm 10FL', toolShankDiameterMm: 5,
          faceIds: slotFaces, entryPoint: [0, 0], depthMm: 5.2, stepdownMm: 2, stepoverPercent: 10},
      ]}, env(model));
      if (!userPlan.ok) throw new Error(userPlan.error);
      const [rough, finish, slots] = userPlan.plan.operations;
      const t0 = Date.now();
      const res = await simulatePlanOperations(userPlan.plan, [rough], model, bytes, {bridge, gougeCheck: true, deviationCheck: true});
      const ms = Date.now() - t0;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const dev = (id: number) => res.deviations!.find(d => d.opId == id)!;
      const line = (d: any) => `${d.opName}: ${d.verdict}${d.reason ? ` (${d.reason})` : ''}; robust ${d.leftover?.robustMaxMm} raw ${d.leftover?.maxMm}` +
          ` in tol ${d.leftover?.inTolPercent}%${d.note ? `; ${d.note}` : ''}`;
      const p = res.planDeviation!;
      // eslint-disable-next-line no-console
      console.log([line(dev(rough.id)), line(dev(finish.id)), line(dev(slots.id)),
        `after all: ${p.verdict}${p.reason ? ` (${p.reason})` : ''}; robust ${p.leftover?.robustMaxMm} raw ${p.leftover?.maxMm} in tol ${p.leftover?.inTolPercent}%` +
        ` worst ${JSON.stringify(p.leftover?.worst)}`,
        `FreeCAD + simulation ${ms} ms (gouge ${res.gouge!.seconds}s, leftover ${res.leftover!.seconds}s)`].join('\n'));
      expect(res.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      // rough: walls hold the 0.2 leave; the undercut material is left for op 3 -> pass
      expect(dev(rough.id)).toMatchObject({verdict: 'pass', note: expect.stringContaining('left for op 3 (Cut 4x bayonet undercut slots)')});
      expect(dev(rough.id).leftover!.robustMaxMm!).toBeCloseTo(0.2, 1);
      expect(dev(finish.id)).toMatchObject({verdict: 'pass', note: expect.stringContaining('left for op 3')});
      // no thickness exceeds the true 5.2 mm slot height on the slots' faces (ray stops at the part)
      expect(dev(slots.id).leftover!.maxMm!).toBeLessThanOrEqual(5.25);
      // ceilings are reached by the disc top: the old ~0.22 mm skin is gone
      const ceilings = (dev(slots.id).leftover!.faces ?? []).filter(f => f.kind == 'ceiling');
      for (const f of ceilings) expect(f.meanMm).toBeLessThan(0.1);
      // the only remaining leftover is rest material the Ø15.32 disc cannot reach (R6.5 fillets)
      if (dev(slots.id).verdict != 'pass') expect(dev(slots.id).reason).toContain('rest material');
      expect(['pass', 'leftover']).toContain(p.verdict);
      if (p.verdict == 'leftover') {
        expect(p.reason).toContain('rest material');
        expect(p.leftover!.robustMaxMm!).toBeLessThan(0.3);
      }

      // Inside contour targeted directly at pocket floor face 29 (with overhanging lugs + open bore):
      // cuts only the open-sky perimeter wall down to Z=-10.2 with zero gouges and far less cut travel than a pocket.
      const floorPlan = setPlan(s1.plan, {name: 'Body - floor contour finish', operations: [
        {type: 'pocket', name: 'Rough bayonet recess', ...flat, faceIds: [29], depthMm: 10.2, stepdownMm: 2, stepoverPercent: 50, stockToLeaveMm: 0.2, cutDirection: 'climb'},
        {type: 'contour', name: 'Finish bayonet recess wall', ...flat, faceIds: [29], side: 'inside', depthMm: 10.2, stepdownMm: 5.1, stockToLeaveMm: 0, cutDirection: 'climb'},
        {type: 'slot', name: 'Cut 4x bayonet undercut slots', toolDescription: '15.32mm woodruff 2.35mm 10FL', toolShankDiameterMm: 5,
          faceIds: slotFaces, entryPoint: [0, 0], depthMm: 5.2, stepdownMm: 2, stepoverPercent: 10},
      ]}, env(model));
      if (!floorPlan.ok) throw new Error(floorPlan.error);
      const [flRough, flFinish] = floorPlan.plan.operations;
      const flRes = await simulatePlanOperations(floorPlan.plan, [flRough, flFinish], model, bytes, {bridge, gougeCheck: true, deviationCheck: true});
      expect(flRes.ok).toBe(true);
      if (!flRes.ok) return;
      expect(flRes.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      const flFinishDev = flRes.deviations!.find(d => d.opId == flFinish.id)!;
      expect(flFinishDev).toMatchObject({verdict: 'pass'});
      const flFinishOpRes = flRes.setupOpResults!.find(o => o.id == flFinish.id)!;
      expect(flFinishOpRes.status).toBe('ok');
      const flOnly = await simulatePlanOperation(floorPlan.plan, flFinish, model, bytes, {bridge});
      expect(flOnly.ok).toBe(true);
      if (!flOnly.ok) return;
      const flCuts = flOnly.gcodeModel.moves.filter(
          m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -0.05
              && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4),
      );
      expect([...new Set(flCuts.map(m => Math.round(m.z1 * 100) / 100))].sort((a, b) => b - a)).toEqual([-5.1, -10.2]);
      // Single outer perimeter pass only: no toolpath points inside the hollow Ø59.1 mm bore (r < 29.55 mm)
      const minR = Math.min(...flCuts.flatMap(m => [Math.hypot(m.x0, m.y0), Math.hypot(m.x1, m.y1)]));
      expect(minR).toBeGreaterThan(29.55);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 240_000);

  test('[E59] [R121] [R119] FreeCAD PocketShape generates valid G-code for blind, circular, through, and edge-loop pockets', async () => {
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

    const cmd = findFreeCadForTest();
    if (!cmd) return;

    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-pocket-'));
    try {
      // Build a real 80 x 40 x 20 mm block (Z=-20..0) with:
      // 1) Blind rect pocket: 30 x 20 x 8 mm at X[-35..-5], Y[-10..10], Z[-8..0]
      // 2) Blind circular pocket: Ø16 x 6 mm at (5, 0), Z[-6..0]
      // 3) Through rect pocket: 16 x 16 x 20 mm at X[18..34], Y[-8..8], Z[-20..0]
      const stepPath = path.join(td, 'pocketed-block.step');
      const mkScript = path.join(td, 'mk.py');
      fs.writeFileSync(mkScript, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'rp = Part.makeBox(30, 20, 10, V(-35, -10, -8))',
        'cp = Part.makeCylinder(8, 10, V(5, 0, -6))',
        'tp = Part.makeBox(16, 16, 24, V(18, -8, -22))',
        `box.cut(rp).cut(cp).cut(tp).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkScript], {timeout: 60_000}).status).toBe(0);

      const occt = await occtImportJs();
      const pocketBytes = new Uint8Array(fs.readFileSync(stepPath));
      const pocketModel = buildStepModel(occt.ReadStepFile(pocketBytes, {linearUnit: 'millimeter'}), 'pocketed-block.step', 'local');

      const rectFloor = pocketModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] - (-8)) < 0.1)!;
      const rectWalls = pocketModel.faces.filter(f => f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 && Math.abs(f.bounds.min[2] - (-8)) < 0.1 && Math.abs(f.bounds.max[2]) < 0.1);
      const circFloor = pocketModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] - (-6)) < 0.1)!;
      const thruWalls = pocketModel.faces.filter(
          f => f.planar && f.normal && Math.abs(f.normal[2]) < 0.05
              && Math.abs(f.bounds.min[2] - (-20)) < 0.1 && Math.abs(f.bounds.max[2]) < 0.1
              && f.bounds.min[0] > 15 && f.bounds.max[0] < 36,
      );
      expect(rectFloor && circFloor && rectWalls.length == 4 && thruWalls.length == 4).toBeTruthy();

      const realBridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(inPath, JSON.stringify({
            step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations,
            gougeCheck: req.gougeCheck,
          }));
          const scriptPath = path.join(__dirname, '../../scripts/touchnc_cam.py');
          const run = spawnSync(cmd, [scriptPath], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };

      const s1 = setSetupWithStock(emptyPlan(pocketModel), {name: 'Setup 1', marginTopMm: 0}, env(pocketModel));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;

      // 1. Blind 30x20x8 rect pocket via floor face + explicit depthMm=8 + stepdownMm=4 + stockToLeaveMm=0.5 + climb
      //    Must cut 2 Z levels (-4, -8) without double-subtracting floor Z, leave +0.5 mm stock on walls
      //    (positive ExtraOffset -> tool center X in [-31.5..-8.5], Y in [-6.5..6.5]), pass validateProgram with 0 errors,
      //    and remove stock in simulatePlanOperation.
      const pRect = addOperation(s1.plan, {
        type: 'pocket',
        name: 'Blind rect pocket',
        toolDescription: '6mm flat 3FL',
        faceIds: [rectFloor.id],
        cutDirection: 'climb',
        depthMm: 8,
        stepdownMm: 4,
        stepoverPercent: 50,
        stockToLeaveMm: 0.5,
        spindleRpm: 12000,
        feedMmPerMin: 800,
      }, env(pocketModel));
      expect(pRect.ok).toBe(true);
      if (!pRect.ok) return;

      const simRect = await simulatePlanOperation(pRect.plan, pRect.operation!, pocketModel, pocketBytes, {bridge: realBridge});
      expect(simRect.ok).toBe(true);
      if (!simRect.ok) return;
      expect(simRect.gcode).toContain('(6mm flat 3FL)\n(TOOL T1 TYPE=FLAT D=6.000)');
      expect(simRect.gcode).not.toMatch(/G43\s+H/i);
      const rectIssues = validateProgram(simRect.gcode, simRect.gcodeModel, simRect.stockBox);
      expect(rectIssues.filter(i => i.severity == 'error')).toEqual([]);
      expect(simRect.stockMesh.removedVolume).toBeGreaterThan(0);

      const cutMoves = simRect.gcodeModel.moves.filter(
          m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -0.05
              && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4),
      );
      const rectZs = [...new Set(cutMoves.map(m => Math.round(m.z1 * 100) / 100))].sort((a, b) => b - a);
      expect(rectZs).toEqual([-4, -8]);
      const minX = Math.min(...cutMoves.flatMap(m => [m.x0, m.x1]));
      const maxX = Math.max(...cutMoves.flatMap(m => [m.x0, m.x1]));
      const minY = Math.min(...cutMoves.flatMap(m => [m.y0, m.y1]));
      const maxY = Math.max(...cutMoves.flatMap(m => [m.y0, m.y1]));
      // Pocket X[-35..-5], Y[-10..10], R=3, stockToLeave=0.5 -> expected tool center X[-31.5..-8.5], Y[-6.5..6.5]
      expect(minX).toBeCloseTo(-31.5, 1);
      expect(maxX).toBeCloseTo(-8.5, 1);
      expect(minY).toBeCloseTo(-6.5, 1);
      expect(maxY).toBeCloseTo(6.5, 1);

      // 1b. Inside finish contour targeted at the same pocket floor face: traces only the outer
      //     perimeter down to floor Z (-8, never double-subtracted to -16) to remove the 0.5 mm
      //     wall stock without re-clearing the interior.
      const pRectFinish = addOperation(pRect.plan, {
        type: 'contour',
        name: 'Finish rect pocket wall',
        toolDescription: '6mm flat 3FL',
        faceIds: [rectFloor.id],
        side: 'inside',
        cutDirection: 'climb',
        depthMm: 8,
        stepdownMm: 4,
        stockToLeaveMm: 0,
        spindleRpm: 12000,
        feedMmPerMin: 600,
      }, env(pocketModel));
      expect(pRectFinish.ok).toBe(true);
      if (!pRectFinish.ok) return;
      const simFinish = await simulatePlanOperation(pRectFinish.plan, pRectFinish.operation!, pocketModel, pocketBytes, {bridge: realBridge, gougeCheck: true});
      expect(simFinish.ok).toBe(true);
      if (!simFinish.ok) return;
      expect(simFinish.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      const finMoves = simFinish.gcodeModel.moves.filter(
          m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -0.05
              && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4),
      );
      expect([...new Set(finMoves.map(m => Math.round(m.z1 * 100) / 100))].sort((a, b) => b - a)).toEqual([-4, -8]);
      // Pocket X[-35..-5], Y[-10..10], R=3, stockToLeave=0 -> tool center X[-32..-8], Y[-7..7]
      expect(Math.min(...finMoves.flatMap(m => [m.x0, m.x1]))).toBeCloseTo(-32, 1);
      expect(Math.max(...finMoves.flatMap(m => [m.x0, m.x1]))).toBeCloseTo(-8, 1);
      expect(Math.min(...finMoves.flatMap(m => [m.y0, m.y1]))).toBeCloseTo(-7, 1);
      expect(Math.max(...finMoves.flatMap(m => [m.y0, m.y1]))).toBeCloseTo(7, 1);
      expect(finMoves.length).toBeLessThan(cutMoves.length);

      // 2. Circular pocket CutMode: climb uses G3 (CCW), conventional uses G2 (CW)
      for (const dir of ['climb', 'conventional'] as const) {
        const pCirc = addOperation(s1.plan, {
          type: 'pocket',
          name: `Circ ${dir}`,
          toolDescription: '6mm flat 3FL',
          faceIds: [circFloor.id],
          cutDirection: dir,
          stepdownMm: 3,
          stepoverPercent: 40,
          spindleRpm: 12000,
          feedMmPerMin: 800,
        }, env(pocketModel));
        expect(pCirc.ok).toBe(true);
        if (!pCirc.ok) continue;
        const cRes = await generateContourGCode(pCirc.plan, pocketModel, pocketBytes, realBridge);
        expect(cRes.ok).toBe(true);
        if (dir == 'climb') {
          expect(cRes.gcode).toMatch(/G3 X[\d.-]+ Y[\d.-]+/);
          expect(cRes.gcode).not.toMatch(/G2 X[\d.-]+ Y[\d.-]+/);
        } else {
          expect(cRes.gcode).toMatch(/G2 X[\d.-]+ Y[\d.-]+/);
          expect(cRes.gcode).not.toMatch(/G3 X[\d.-]+ Y[\d.-]+/);
        }
      }

      // 3. Floor + redundant sidewalls together AND through-pocket via vertical wall faces only
      const pMulti = setPlan(s1.plan, {
        name: 'Multi pocket + contour',
        operations: [
          {
            type: 'pocket',
            name: 'Floor plus walls',
            toolDescription: '6mm flat 3FL',
            faceIds: [rectFloor.id, ...rectWalls.map(f => f.id)],
            stepdownMm: 4,
            spindleRpm: 12000,
            feedMmPerMin: 800,
          },
          {
            type: 'pocket',
            name: 'Through pocket walls',
            toolDescription: '6mm flat 3FL',
            faceIds: thruWalls.map(f => f.id),
            stepdownMm: 5,
            spindleRpm: 12000,
            feedMmPerMin: 800,
          },
          {
            type: 'contour',
            name: 'Outer contour',
            toolDescription: '6mm flat 3FL',
            side: 'outside',
            stepdownMm: 10,
            spindleRpm: 12000,
            feedMmPerMin: 800,
          },
        ],
      }, env(pocketModel));
      expect(pMulti.ok).toBe(true);
      if (!pMulti.ok) return;
      const multiRes = await generateContourGCode(pMulti.plan, pocketModel, pocketBytes, realBridge);
      expect(multiRes.ok).toBe(true);
      expect(multiRes.operations.filter(o => o.status == 'ok')).toHaveLength(3);
      const multiModel = buildModel(multiRes.gcode, {x: 0, y: 0, z: 5} as any);
      expect(validateProgram(multiRes.gcode, multiModel, {x0: -40, y0: -20, x1: 40, y1: 20, top: 0, bottom: -20}).filter(i => i.severity == 'error')).toEqual([]);
      // Through pocket cuts all the way down to Z=-20
      expect(Math.min(...multiModel.moves.filter(m => m.kind != 0).map(m => m.z1))).toBeCloseTo(-20, 1);

      // 4. Edge-loop-only pocket (top rim edges of blind rect pocket) infers -8 depth when depthMm is omitted
      const topFace = pocketModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.1)!;
      const rectTopEdges = topFace.edgeIds.filter(eid => {
        const e = pocketModel.edges[eid - 1];
        return e.bounds.min[0] >= -35.1 && e.bounds.max[0] <= -4.9 && e.bounds.min[1] >= -10.1 && e.bounds.max[1] <= 10.1;
      });
      expect(rectTopEdges).toHaveLength(4);
      const pEdge = addOperation(s1.plan, {
        type: 'pocket',
        name: 'Edge loop pocket',
        toolDescription: '6mm flat 3FL',
        edgeIds: rectTopEdges,
        stepdownMm: 4,
        spindleRpm: 12000,
        feedMmPerMin: 800,
      }, env(pocketModel));
      expect(pEdge.ok).toBe(true);
      if (!pEdge.ok) return;
      const edgeRes = await generateContourGCode(pEdge.plan, pocketModel, pocketBytes, realBridge);
      expect(edgeRes.ok).toBe(true);
      const edgeModel = buildModel(edgeRes.gcode, {x: 0, y: 0, z: 5} as any);
      expect(Math.min(...edgeModel.moves.filter(m => m.kind != 0).map(m => m.z1))).toBeCloseTo(-8, 1);

      // 5. Oversized cutter (Ø25 mm in Ø16 mm pocket) fails cleanly with no cutting moves
      const pTooBig = addOperation(s1.plan, {
        type: 'pocket',
        name: 'Oversized tool',
        toolDescription: '25mm flat 3FL',
        faceIds: [circFloor.id],
      }, env(pocketModel));
      expect(pTooBig.ok).toBe(true);
      if (pTooBig.ok) {
        const bigRes = await generateContourGCode(pTooBig.plan, pocketModel, pocketBytes, realBridge);
        expect(bigRes.ok).toBe(false);
        expect(bigRes.error).toContain('no cutting moves');
      }

      // 6. Pocket with no faceIds and no edgeIds fails with a clear error
      const pEmpty = addOperation(s1.plan, {
        type: 'pocket',
        name: 'Missing targets',
        toolDescription: '6mm flat 3FL',
      }, env(pocketModel));
      expect(pEmpty.ok).toBe(true);
      if (pEmpty.ok) {
        const emptyRes = await generateContourGCode(pEmpty.plan, pocketModel, pocketBytes, realBridge);
        expect(emptyRes.ok).toBe(false);
        expect(emptyRes.error).toContain('target face(s) or edge loop(s)');
      }
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 60_000);

  test('[R121] annular open-bore pockets with overhanging lugs and tube stock generate collision-free G-code', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;

    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-annular-pocket-'));
    try {
      // Stepped bayonet ring: OD 84.8, through-bore ID 59.1 (R=29.55), height 27 (Z=-27..0):
      // - Upper undercut recess at Z=-10.2 out to R=38.4, with 4 overhanging lugs (R=34.9..38.4, Z=-5..0)
      // - Lower stepped counterbore at Z=-14.0 out to R=32.7 (only 3.15mm radial shelf width — narrower than Ø6.35 cutter!)
      const stepPath = path.join(td, 'stepped-bayonet.step');
      const mkScript = path.join(td, 'mk.py');
      fs.writeFileSync(mkScript, [
        'import FreeCAD, Part, math',
        'ring = Part.makeCylinder(42.4, 27.0, FreeCAD.Vector(0, 0, -27.0))',
        'bore = Part.makeCylinder(29.55, 29.0, FreeCAD.Vector(0, 0, -28.0))',
        'lower = Part.makeCylinder(32.7, 15.0, FreeCAD.Vector(0, 0, -14.0))',
        'upper = Part.makeCylinder(38.4, 11.2, FreeCAD.Vector(0, 0, -10.2))',
        'shape = ring.cut(bore).cut(lower).cut(upper)',
        '# Add 4 overhanging bayonet lugs (R=34.9..42.4, Z=-5..0) across 4 quadrants',
        'for deg in (45, 135, 225, 315):',
        '    lug = Part.makeCylinder(42.4, 5.0, FreeCAD.Vector(0, 0, -5.0), FreeCAD.Vector(0, 0, 1), 35.0)',
        '    lug_inner = Part.makeCylinder(34.9, 6.0, FreeCAD.Vector(0, 0, -5.5))',
        '    lug = lug.cut(lug_inner)',
        '    lug.rotate(FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(0, 0, 1), deg - 17.5)',
        '    shape = shape.fuse(lug)',
        'shape = shape.removeSplitter()',
        `shape.exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mkScript], {timeout: 30_000}).status).toBe(0);

      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'stepped-bayonet.step', 'local');

      const upperFloor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 10.2) < 0.05)!;
      const lowerFloor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 14.0) < 0.05)!;
      expect(upperFloor).toBeDefined();
      expect(lowerFloor).toBeDefined();

      const bridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const inPath = path.join(td, 'in.json');
          const outPath = path.join(td, 'out.json');
          fs.writeFileSync(inPath, JSON.stringify({step: stepPath, setup: req.setup, tools: req.tools, operations: req.operations}));
          const run = spawnSync(cmd, [path.join(__dirname, '../../scripts/touchnc_cam.py')], {
            env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
            timeout: 60_000,
          });
          expect(run.status).toBe(0);
          return JSON.parse(fs.readFileSync(outPath, 'utf8'));
        },
      };

      const baseSetup = setSetupWithStock(emptyPlan(model), {
        name: 'Setup 1', stockShape: 'tube', stockMode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 27,
      }, env(model));
      expect(baseSetup.ok).toBe(true);
      if (!baseSetup.ok) return;

      const planRes = setPlan(baseSetup.plan, {
        name: 'Stepped bayonet',
        operations: [
          {
            type: 'pocket', name: 'Upper recess', toolDescription: '1/4in flat 2FL',
            faceIds: [upperFloor.id], depthMm: 10.2, stepdownMm: 2.0, stepoverPercent: 40,
            spindleRpm: 12000, feedMmPerMin: 800,
          },
          {
            type: 'pocket', name: 'Lower counterbore', toolDescription: '1/4in flat 2FL',
            faceIds: [lowerFloor.id], depthMm: 3.8, stepdownMm: 1.9, stepoverPercent: 40,
            spindleRpm: 12000, feedMmPerMin: 700,
          },
        ],
      }, env(model));
      expect(planRes.ok).toBe(true);
      if (!planRes.ok) return;

      const res = await generateContourGCode(planRes.plan, model, bytes, bridge);
      expect(res.ok).toBe(true);
      expect(res.operations.every(o => o.status == 'ok')).toBe(true);

      const gModel = buildModel(res.gcode, {x: 0, y: 0, z: 5} as any);
      const issues = validateProgram(res.gcode, gModel, {x0: -42.4, y0: -42.4, x1: 42.4, y1: 42.4, top: 0, bottom: -27, round: true, inner: 59.1});
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);

      // Verify exact depths: Op 1 hits -10.2 and Op 2 hits -14.0 (never gouges to -17.8)
      const cutZs = [...new Set(gModel.moves.filter(m => m.kind != 0 && m.z1 < -0.05).map(m => Math.round(m.z1 * 100) / 100))];
      expect(cutZs).toContain(-10.2);
      expect(cutZs).toContain(-12.1);
      expect(cutZs).toContain(-14);
      expect(Math.min(...cutZs)).toBeCloseTo(-14, 2);

      // Verify Op 1 never collides with the 4 overhanging lugs (R=34.9 at 45°/135°/225°/315° -> tool center <= 31.725)
      let maxLugR = 0;
      let maxNotchR = 0;
      for (const m of gModel.moves) {
        if (m.kind == 0 || m.z1 < -10.5 || m.z1 > -0.1) continue;
        const r = Math.hypot(m.x1, m.y1);
        const ang = ((Math.atan2(m.y1, m.x1) * 180 / Math.PI) % 90 + 90) % 90;
        if (ang > 35 && ang < 55) maxLugR = Math.max(maxLugR, r);
        if (ang < 15 || ang > 75) maxNotchR = Math.max(maxNotchR, r);
      }
      expect(maxLugR).toBeLessThan(31.85);   // stays inside R34.9 lug (34.9 - 3.175 = 31.725)
      expect(maxNotchR).toBeGreaterThan(34.8); // clears R38.4 open slots (38.4 - 3.175 = 35.225)
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 60_000);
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
    // a flat end mill cannot chamfer; a V-bit needs its angle; a CHAMFER tool defaults to 90 deg in FreeCAD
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

  test('[E68] [R131] [R124] FreeCAD Deburr chamfers pocket, outline and hole rims and modelled chamfer faces without gouging', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-chamfer-'));
    try {
      // 80 x 40 x 20 block (top Z0) with a 30 x 20 x 8 pocket and a Ø10 through hole; a copy with a
      // modelled 1 mm 45 deg countersink on the hole and a 1 mm 45 deg chamfer along the front top edge
      const stepPath = path.join(td, 'block.step');
      const chPath = path.join(td, 'block-ch.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'shape = box.cut(Part.makeBox(30, 20, 8, V(-35, -10, -8))).cut(Part.makeCylinder(5, 30, V(20, 0, -25))).removeSplitter()',
        `shape.exportStep(${JSON.stringify(stepPath)})`,
        'top = lambda e: abs(e.BoundBox.ZMax) < 1e-6 and abs(e.BoundBox.ZMin) < 1e-6',
        'ce = [e for e in shape.Edges if top(e) and isinstance(e.Curve, Part.Circle)]',
        'fr = [e for e in shape.Edges if top(e) and abs(e.BoundBox.YMax + 20) < 1e-6 and abs(e.BoundBox.YMin + 20) < 1e-6]',
        `shape.makeChamfer(1.0, ce + fr).exportStep(${JSON.stringify(chPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 60_000}).status).toBe(0);
      const occt = await occtImportJs();
      const load = (p: string) => {
        const bytes = new Uint8Array(fs.readFileSync(p));
        return {bytes, model: buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), path.basename(p), 'local')};
      };
      const block = load(stepPath);
      const model = block.model;
      const top = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.01)!;
      const topEdges = top.edgeIds.map(id => model.edges[id - 1]);
      const inPocket = (e: StepModel['edges'][number]) => e.bounds.min[0] > -35.1 && e.bounds.max[0] < -4.9 && Math.abs(e.bounds.max[1]) < 10.1;
      const rim = topEdges.filter(e => e.kind == 'straight' && inPocket(e)).map(e => e.id);
      const outline = topEdges.filter(e => e.kind == 'straight' && !inPocket(e)).map(e => e.id);
      expect(rim).toHaveLength(4);
      expect(outline).toHaveLength(4);
      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginTopMm: 0}, env(model));
      if (!s1.ok) throw new Error(s1.error);
      const tool = {toolDescription: '12mm 90deg chamfer', spindleRpm: 12000, feedMmPerMin: 600};
      const p = setPlan(s1.plan, {name: 'Chamfers', operations: [
        {type: 'chamfer', name: 'Pocket rim chamfer', ...tool, edgeIds: rim, chamferWidthMm: 1},
        {type: 'chamfer', name: 'Outline chamfer', ...tool, edgeIds: outline, chamferWidthMm: 1},
        {type: 'chamfer', name: 'Too wide', ...tool, edgeIds: rim, chamferWidthMm: 6},
      ]}, env(model));
      if (!p.ok) throw new Error(p.error);
      const [rimOp, outlineOp, wideOp] = p.plan.operations;
      const bridge = freecadBridge(cmd, td, stepPath);
      const cutMoves = (g: string) => buildModel(g, {x: 0, y: 0, z: 5} as any).moves
          .filter(m => m.kind != 0 && m.z1 < -1e-3 && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4));

      // (a) pocket rim, inside: tip 0.1 mm into the pocket at Z = -(1 + 0.1), climb (CCW), material removed
      const a = await simulatePlanOperation(p.plan, rimOp, model, block.bytes, {bridge, gougeCheck: true});
      if (!a.ok) throw new Error(a.error);
      expect(a.gcode).toContain('(12mm 90deg chamfer)\n(TOOL T1 TYPE=CHAMFER D=12.000 ANGLE=90.00)\nG90 G0 Z25.000\nM9\nM5\nT1 M6\nG90 G54');
      expect(a.gcode).toContain('G0 X-34.900 Y9.900');
      expect(a.gcode).toContain('G1 X-34.900 Y-9.900 Z-1.100 F600.000');  // first side runs -Y: CCW = climb inside
      const aMoves = cutMoves(a.gcode);
      expect(aMoves.every(m => Math.abs(m.z1 + 1.1) < 1e-3)).toBe(true);
      expect(Math.min(...aMoves.map(m => m.x1))).toBeCloseTo(-34.9, 3);
      expect(Math.max(...aMoves.map(m => m.x1))).toBeCloseTo(-5.1, 3);
      expect(validateProgram(a.gcode, a.gcodeModel, a.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(a.method).toBe('grid');
      expect(a.gcodeModel.tools[0]).toMatchObject({kind: 'CHAMFER', shape: 'v', angle: 90, diameter: 12});
      // on raw stock the V tip cuts a 1.1 mm deep groove along the rim (the height grid's removed
      // volume is biased by its node-per-cell sum, so the simulated surface is checked instead)
      const pos = a.stockMesh.positions;
      const grooved: number[] = [];
      for (let i = 0; i < pos.length; i += 3) {
        if (pos[i + 2] < -0.5 && pos[i + 2] > -19 && Math.abs(pos[i] + 34.9) < 0.3 && Math.abs(pos[i + 1]) < 9) grooved.push(pos[i + 2]);
      }
      expect(grooved.length).toBeGreaterThan(50);
      expect(Math.min(...grooved)).toBeCloseTo(-1.1, 1);
      expect(a.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(a.opResults![0].message).toContain('Chamfer 1.000 mm with a 90° tool');

      // (b) outer outline, outside: 0.1 mm outside the block, corners rounded, climb (CW)
      const b = await simulatePlanOperation(p.plan, outlineOp, model, block.bytes, {bridge, gougeCheck: true});
      if (!b.ok) throw new Error(b.error);
      const bMoves = cutMoves(b.gcode);
      expect(bMoves.every(m => Math.abs(m.z1 + 1.1) < 1e-3)).toBe(true);
      expect(Math.max(...bMoves.map(m => Math.abs(m.x1)))).toBeCloseTo(40.1, 3);
      expect(Math.max(...bMoves.map(m => Math.abs(m.y1)))).toBeCloseTo(20.1, 3);
      expect(b.gcode).toMatch(/G2 X[\d.-]+ Y[\d.-]+ Z-1\.100/);
      expect(validateProgram(b.gcode, b.gcodeModel, b.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(b.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});

      // (d) a 6 mm chamfer plus 0.1 mm extra depth needs a 6.1 mm radius: a Ø12 tool reaches 6 mm
      const d = await generateContourGCode({...p.plan, operations: [wideOp]}, model, block.bytes, bridge);
      expect(d.ok).toBe(false);
      expect(d.error).toContain('needs a cutting radius of 6.100 mm');

      // (c) modelled 45 deg chamfer faces give their own width; 1.5 mm on the 1 mm countersink gouges it
      const ch = load(chPath);
      const cm = ch.model;
      const cone = cm.faces.find(f => f.surfaceType == 'curved' && Math.abs(f.centroid[0] - 20) < 1 && f.bounds.min[2] > -1.01)!;
      const slope = cm.faces.find(f => f.planar && f.normal && f.normal[2] > 0.3 && f.normal[2] < 0.9)!;
      expect(cone && slope).toBeTruthy();
      const c1 = setSetupWithStock(emptyPlan(cm), {name: 'Setup 1', marginTopMm: 0}, env(cm));
      if (!c1.ok) throw new Error(c1.error);
      const cp = setPlan(c1.plan, {name: 'Faces', operations: [
        {type: 'chamfer', name: 'Countersink', ...tool, faceIds: [cone.id]},
        {type: 'chamfer', name: 'Front chamfer', ...tool, faceIds: [slope.id]},
        {type: 'chamfer', name: 'Countersink too deep', ...tool, faceIds: [cone.id], chamferWidthMm: 1.5},
        {type: 'chamfer', name: 'Wrong angle', toolDescription: '10mm 60deg chamfer', faceIds: [cone.id]},
      ]}, env(cm));
      if (!cp.ok) throw new Error(cp.error);
      const [csk, front, deep, wrongAngle] = cp.plan.operations;
      const cBridge = freecadBridge(cmd, td, chPath);
      // the deviation analysis sends every op of the setup, so the good ops get a plan of their own
      const good = {...cp.plan, operations: [csk, front]};
      const c = await simulatePlanOperations(good, [csk, front], cm, ch.bytes, {bridge: cBridge, gougeCheck: true, deviationCheck: true});
      if (!c.ok) throw new Error(c.error);
      expect(c.gcode).toMatch(/G0 X24\.900 Y-?0\.000\nG0 Z[\d.]+\nG1 Z-1\.100 F200\.000\nG3 X24\.900/);  // CCW = climb in the hole
      expect(c.gcode).toContain('G1 X-40.000 Y-20.100 Z-1.100 F600.000');
      expect(c.opResults!.map(o => o.message)).toEqual([
        expect.stringContaining(`Chamfer 1.000 mm (face #${cone.id})`), expect.stringContaining(`Chamfer 1.000 mm (face #${slope.id})`)]);
      expect(validateProgram(c.gcode, c.gcodeModel, c.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(c.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(c.deviations!.map(dv => dv.verdict)).toEqual(['pass', 'pass']);
      expect(c.deviations![0].leftover!.robustMaxMm!).toBeLessThan(0.02);

      const tooDeep = await simulatePlanOperations(cp.plan, [deep], cm, ch.bytes, {bridge: cBridge, gougeCheck: true});
      if (!tooDeep.ok) throw new Error(tooDeep.error);
      expect(tooDeep.gouge!.ok).toBe(false);
      // 0.5 mm deeper on a 45 deg face: up to 0.35 mm into it (the sampled depth may read less)
      expect(tooDeep.gouge!.volumeMm3!).toBeGreaterThan(10);
      expect(tooDeep.gouge!.maxDepthMm!).toBeGreaterThan(0.1);
      expect(tooDeep.gouge!.maxDepthMm!).toBeLessThan(0.4);
      const wrong = await generateContourGCode({...cp.plan, operations: [wrongAngle]}, cm, ch.bytes, cBridge);
      expect(wrong.ok).toBe(false);
      expect(wrong.error).toContain(`Chamfer face #${cone.id} needs a 90.0° tool`);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 240_000);

  test('[R131] Body.STEP: the counterbore floor edge chamfers without gouging; the concave 45 deg bevel is refused', async () => {
    const cmd = findFreeCadForTest();
    const bodyPath = path.join(__dirname, '../../models/Body.STEP');
    if (!cmd || !fs.existsSync(bodyPath)) return;  // optional local model (the user's untracked file)
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-body-chamfer-'));
    try {
      const bytes = new Uint8Array(fs.readFileSync(bodyPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
      const stepPath = path.join(td, 'body.step');
      fs.writeFileSync(stepPath, bytes);
      const bridge = freecadBridge(cmd, td, stepPath);
      const s1 = setSetup(emptyPlan(model), {name: 'Setup 1', upAxis: '-Y'}, env(model));
      if (!s1.ok) throw new Error(s1.error);
      // counterbore floor: annulus R29.55..32.7 facing -Y (up) at model Y0; the R29.55 bore rim is a
      // convex edge, the R32.7..33.7 45 deg cone between the floor and the counterbore wall is concave
      const floor = model.faces.find(f => f.planar && f.normal && f.normal[1] < -0.95 && Math.abs(f.bounds.min[1]) < 0.01 && f.area > 500 && f.area < 700)!;
      const rim = floor.edgeIds.map(id => model.edges[id - 1]).filter(e => e.kind == 'circular' && Math.abs(e.radius! - 29.55) < 0.01).map(e => e.id);
      const bevel = model.faces.filter(f => f.surfaceType == 'curved' && f.bounds.min[1] > -1.01 && f.bounds.max[1] < 0.01).map(f => f.id);
      expect(rim.length).toBeGreaterThan(0);
      expect(bevel).toHaveLength(2);
      const p = setPlan(s1.plan, {name: 'Body chamfers', operations: [
        {type: 'chamfer', name: 'Bore rim chamfer', toolDescription: '6mm 90deg chamfer', edgeIds: rim, chamferWidthMm: 0.5},
        {type: 'chamfer', name: 'Counterbore bevel', toolDescription: '6mm 90deg chamfer', faceIds: bevel},
      ]}, env(model));
      if (!p.ok) throw new Error(p.error);
      const [rimOp, bevelOp] = p.plan.operations;
      const res = await simulatePlanOperation(p.plan, rimOp, model, bytes, {bridge, gougeCheck: true});
      if (!res.ok) throw new Error(res.error);
      const zs = buildModel(res.gcode, {x: 0, y: 0, z: 5} as any).moves.filter(m => m.kind != 0).map(m => m.z1);
      // eslint-disable-next-line no-console
      console.log(`Body.STEP bore rim chamfer: ${res.opResults![0].message}; gouge ${JSON.stringify(res.gouge)}`);
      expect(Math.min(...zs)).toBeCloseTo(-14.6, 2);
      expect(res.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(validateProgram(res.gcode, res.gcodeModel, res.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      const refused = await generateContourGCode({...p.plan, operations: [bevelOp]}, model, bytes, bridge);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain('concave bevel under a wall');
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 240_000);
});

describe('[R121] edge-loop pockets on tube stock', () => {
  test('[R121] an edge-loop pocket on tube stock skips the empty centre of the bore', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-tube-loop-'));
    try {
      // Tube OD 80 / ID 40 (bore R20), 20 tall (Z -20..0), with a R30 x 5 deep recess at the top
      const stepPath = path.join(td, 'tube-recess.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'tube = Part.makeCylinder(40, 20, FreeCAD.Vector(0, 0, -20)).cut(Part.makeCylinder(20, 22, FreeCAD.Vector(0, 0, -21)))',
        'shape = tube.cut(Part.makeCylinder(30, 6, FreeCAD.Vector(0, 0, -5))).removeSplitter()',
        `shape.exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'tube-recess.step', 'local');
      // the recess rim: the R30 circle on the top face (Z = 0)
      const rim = model.edges.filter(e => e.kind == 'circular' && Math.abs((e.radius ?? 0) - 30) < 0.01
          && Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
      expect(rim.length).toBeGreaterThan(0);

      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', stockShape: 'tube', stockMode: 'fixed', diameterMm: 80, innerDiameterMm: 40, heightMm: 20}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const p = setPlan(s1.plan, {
        name: 'Tube recess',
        operations: [{type: 'pocket', name: 'Recess from rim', toolDescription: '6mm flat 3FL', edgeIds: rim.map(e => e.id), depthMm: 5, stepdownMm: 2.5, stepoverPercent: 40}],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const res = await generateContourGCode(p.plan, model, bytes, freecadBridge(cmd, td, stepPath));
      expect(res.ok).toBe(true);
      const g = buildModel(res.gcode, {x: 0, y: 0, z: 5} as any);
      const cuts = g.moves.filter(m => m.kind != 0 && m.z1 < -0.05);
      const radii = cuts.map(m => Math.hypot(m.x1, m.y1));
      // tool centre stays out of the empty bore centre: skip disk R = 20 - 6 - 2 = 12, so centres >= ~15
      expect(Math.min(...radii)).toBeGreaterThan(12);
      expect(Math.max(...radii)).toBeLessThan(30 - 3 + 0.05);
      expect(Math.min(...cuts.map(m => m.z1))).toBeCloseTo(-5, 1);
      expect(validateProgram(res.gcode, g, {x0: -40, y0: -40, x1: 40, y1: 40, top: 0, bottom: -20, round: true, inner: 40} as any)
          .filter(i => i.severity == 'error')).toEqual([]);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 60_000);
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

  test('[E69] [R132] a pocket keeps the tool down by default and retracts every pass with keepToolDown false', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-ktd-'));
    try {
      const stepPath = path.join(td, 'pocket.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'b = Part.makeBox(60, 40, 15, FreeCAD.Vector(-30, -20, -15))',
        'shape = b.cut(Part.makeBox(40, 24, 6, FreeCAD.Vector(-20, -12, -6))).removeSplitter()',
        `shape.exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'pocket.step', 'local');
      const floor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 6) < 0.05)!;
      const retracts = async (keepToolDown?: boolean) => {
        const p = setPlan(emptyPlan(model), {
          name: 'KTD',
          operations: [{type: 'pocket', name: 'Pocket', toolDescription: '6mm flat 3FL', faceIds: [floor.id], stepdownMm: 2, stepoverPercent: 40,
            ...(keepToolDown != undefined ? {keepToolDown} : {})}],
        }, env(model));
        expect(p.ok).toBe(true);
        if (!p.ok) return -1;
        const res = await generateContourGCode(p.plan, model, bytes, freecadBridge(cmd, td, stepPath));
        expect(res.ok).toBe(true);
        const g = buildModel(res.gcode, {x: 0, y: 0, z: 5} as any);
        expect(validateProgram(res.gcode, g, {x0: -30, y0: -20, x1: 30, y1: 20, top: 0, bottom: -15} as any).filter(i => i.severity == 'error')).toEqual([]);
        // a retract: a rapid that rises from below the stock top to above it
        return g.moves.filter(m => m.kind == 0 && m.z0 < -0.05 && m.z1 > 0).length;
      };
      const down = await retracts();
      const every = await retracts(false);
      expect(every).toBeGreaterThan(down);
      expect(down).toBeLessThanOrEqual(3);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);
});

describe('[R131] chamfer open edge chains', () => {
  test('[R131] every edge of an open chain of top edges is chamfered (Deburr follows only the first edge of an open chain)', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-chain-'));
    try {
      const stepPath = path.join(td, 'box.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, ['import FreeCAD, Part',
        `Part.makeBox(40, 20, 10, FreeCAD.Vector(-20, -10, -10)).exportStep(${JSON.stringify(stepPath)})`].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'box.step', 'local');
      // three of the four top edges: an open chain front (40) + right (20) + back (40) = 100 mm
      const top = model.edges.filter(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
      expect(top).toHaveLength(4);
      const chain = top.filter(e => !(Math.abs(e.bounds.min[0] + 20) < 0.01 && Math.abs(e.bounds.max[0] + 20) < 0.01));
      expect(chain).toHaveLength(3);
      const p = setPlan(emptyPlan(model), {name: 'C', operations: [{type: 'chamfer', name: 'Chamfer', toolDescription: '12mm 90deg chamfer',
        edgeIds: chain.map(e => e.id), chamferWidthMm: 0.5}]}, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      const res = await generateContourGCode(p.plan, model, bytes, freecadBridge(cmd, td, stepPath));
      expect(res.ok).toBe(true);
      const g = buildModel(res.gcode, {x: 0, y: 0, z: 5} as any);
      let len = 0;
      let plunges = 0;
      for (const m of g.moves) {
        if (m.kind != 0 && m.z1 < -0.05 && Math.abs(m.z1 - m.z0) < 1e-6) len += m.arc ? Math.abs(m.arc.sweep) * m.arc.r : Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
        if (m.kind == 2 && m.z1 < m.z0 - 0.1) plunges++;
      }
      expect(len).toBeGreaterThan(95);  // all three edges, not just the first (40 mm)
      expect(plunges).toBe(1);          // stitched into one continuous pass without per-edge retracts
      expect(res.operations[0].message).toContain('1 edge chain(s)');

      // Verify Body.STEP's 13-edge (4 open chains) bayonet entry chamfer stitches to 4 plunges with zero gouge
      const bodyPath = path.join(__dirname, '../../models/Body.STEP');
      if (fs.existsSync(bodyPath)) {
        const bodyBytes = new Uint8Array(fs.readFileSync(bodyPath));
        const bodyModel = buildStepModel(occt.ReadStepFile(bodyBytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
        const bs = setSetup(emptyPlan(bodyModel), {name: 'Setup 1', upAxis: '-Y'}, env(bodyModel));
        if (!bs.ok) throw new Error(bs.error);
        const bp = setPlan(bs.plan, {name: 'Body chamfer', operations: [{
          type: 'chamfer', name: 'Chamfer 4x bayonet entry', toolDescription: '12.7mm 90deg v 4FL',
          edgeIds: [51, 116, 117, 120, 121, 122, 123, 128, 129, 130, 131, 134, 135],
          cutDirection: 'climb', chamferWidthMm: 0.5, extraDepthMm: 0.1, spindleRpm: 6000, feedMmPerMin: 300,
        }]}, env(bodyModel));
        if (!bp.ok) throw new Error(bp.error);
        const bodyRes = await simulatePlanOperations(bp.plan, bp.plan.operations, bodyModel, bodyBytes, {
          bridge: freecadBridge(cmd, td, bodyPath), gougeCheck: true,
        });
        expect(bodyRes.ok).toBe(true);
        if (!bodyRes.ok) return;
        expect(bodyRes.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
        const bodyPlunges = bodyRes.gcodeModel.moves.filter(m => m.kind == 2 && m.z1 < m.z0 - 0.1).length;
        expect(bodyPlunges).toBe(4);    // 4 continuous bayonet entry chains, not 13 per-edge plunges
      }
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);
});

describe('[R133] per-operation toolpath cache (camCache.cjs + touchnc_cam.py)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const camCache = require('../../camCache.cjs');

  test('[E70] [R133] [R134] [R116] only changed ops regenerate; fully cached requests skip FreeCAD; cached programs equal fresh ones', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-cache-'));
    try {
      // 80 x 40 x 20 block (top Z0) with a 30 x 20 x 8 pocket
      const stepPath = path.join(td, 'block.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        `box.cut(Part.makeBox(30, 20, 8, V(-35, -10, -8))).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 60_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'block.step', 'local');
      const floor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2] + 8) < 0.01)!;
      const top = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.01)!;
      const rim = top.edgeIds.map(id => model.edges[id - 1])
          .filter(e => e.kind == 'straight' && e.bounds.min[0] > -35.1 && e.bounds.max[0] < -4.9 && Math.abs(e.bounds.max[1]) < 10.1).map(e => e.id);
      expect(floor && top && rim.length == 4).toBeTruthy();
      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginTopMm: 0}, env(model));
      if (!s1.ok) throw new Error(s1.error);
      const flat = {toolDescription: '6mm flat 3FL', toolFluteLengthMm: 15};
      const ops = [
        {type: 'pocket', name: 'Rough pocket', ...flat, faceIds: [floor.id], stepdownMm: 4, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800},
        {type: 'contour', name: 'Outline', ...flat, faceIds: [top.id], side: 'outside', depthMm: 3, stepdownMm: 3, spindleRpm: 12000, feedMmPerMin: 600},
        {type: 'chamfer', name: 'Rim chamfer', toolDescription: '12mm 90deg chamfer', edgeIds: rim, chamferWidthMm: 1, spindleRpm: 12000, feedMmPerMin: 400},
        {type: 'pocket', name: 'Finish pocket', ...flat, faceIds: [floor.id], stepdownMm: 8, spindleRpm: 15000, feedMmPerMin: 500},
      ];
      const mkPlan = (o: any[]) => {
        const p = setPlan(s1.plan, {name: 'Cache', operations: o}, env(model));
        if (!p.ok) throw new Error(p.error);
        return p.plan;
      };
      const plan = mkPlan(ops);
      const finder = async () => cmd;
      const fresh = camCache.createCamService({scriptDir: path.join(__dirname, '../../scripts'), findFreeCadCmd: finder});
      const cacheDir = path.join(td, 'cam-cache');
      const svc = camCache.createCamService({cacheDir, scriptDir: path.join(__dirname, '../../scripts'), findFreeCadCmd: finder});
      const responses: any[] = [];
      const bridge: TouchNcCamBridge = {
        generateGCode: async req => {
          const r = await svc.generate(req);
          responses.push(r);
          return r;
        },
        cachedResult: req => svc.generate(req, {cacheOnly: true}),
      };
      const freshBridge: TouchNcCamBridge = {generateGCode: req => fresh.generate(req)};
      const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
        const t0 = Date.now();
        const v = await f();
        return [v, Date.now() - t0];
      };
      const cachedFlags = () => responses.at(-1).operations.map((o: any) => o.cached);

      const f0 = await generateContourGCode(plan, model, bytes, freshBridge);
      expect(f0.ok).toBe(true);
      // one T1 M6 for the two T1 ops at the same speed, T2 for the chamfer, T1 again after it
      expect(f0.gcode.split('\n').filter(l => / M6$/.test(l))).toEqual(['T1 M6', 'T2 M6', 'T1 M6']);
      const [c1, cold] = await timed(() => generateContourGCode(plan, model, bytes, bridge));
      expect(cachedFlags()).toEqual([false, false, false, false]);
      expect(c1.gcode).toBe(f0.gcode);
      const [c2, warm] = await timed(() => generateContourGCode(plan, model, bytes, bridge));
      expect(responses.at(-1).cached).toBe(true);  // assembled without FreeCAD
      expect(cachedFlags()).toEqual([true, true, true, true]);
      expect(c2.gcode).toBe(f0.gcode);
      expect(warm).toBeLessThan(3000);

      // one op changed: only it regenerates, and the program equals a fresh full generation
      const changed = mkPlan(ops.map((o, i) => (i == 1 ? {...o, depthMm: 4, stepdownMm: 2} : o)));
      const [c3, oneChanged] = await timed(() => generateContourGCode(changed, model, bytes, bridge));
      expect(cachedFlags()).toEqual([true, false, true, true]);
      const f3 = await generateContourGCode(changed, model, bytes, freshBridge);
      expect(c3.gcode).toBe(f3.gcode);
      expect(c3.gcode).not.toBe(f0.gcode);

      // checks: a selection preview with the deviation analysis, then the same selection again and
      // another selection of the setup come from the cache (gouge results, bands and verdicts)
      const [d1, devCold] = await timed(() => simulatePlanOperations(changed, [changed.operations[0]], model, bytes, {bridge, deviationCheck: true}));
      if (!d1.ok) throw new Error(d1.error);
      expect(responses.at(-1).gouge.cached).toBeUndefined();
      const [d2, devWarm] = await timed(() => simulatePlanOperations(changed, [changed.operations[3]], model, bytes, {bridge, deviationCheck: true}));
      if (!d2.ok) throw new Error(d2.error);
      expect(responses.at(-1)).toMatchObject({cached: true, gouge: {cached: true}, leftover: {cached: true}});
      expect(d2.deviations!.map(d => d.verdict)).toEqual(d1.deviations!.map(d => d.verdict));
      // cache-only lookups never run FreeCAD: a miss is null
      const missPlan = mkPlan(ops.map((o, i) => (i == 0 ? {...o, stockToLeaveMm: 0.3} : o)));
      const miss = buildContourRequests(missPlan, model, bytes, {deviationCheck: true, planCheck: true});
      expect(miss.ok && await bridge.cachedResult!(miss.requests[0])).toBeNull();
      // a changed op of the setup re-runs FreeCAD for that op and the leftover check only
      const d3 = await simulatePlanOperations(missPlan, [missPlan.operations[3]], model, bytes, {bridge, deviationCheck: true});
      if (!d3.ok) throw new Error(d3.error);
      expect(cachedFlags()).toEqual([false, true, true, true]);
      expect(responses.at(-1).leftover.cached).toBeUndefined();
      // eslint-disable-next-line no-console
      console.log(`toolpath cache: cold ${cold} ms, fully cached ${warm} ms, one op changed ${oneChanged} ms; ` +
          `deviation cold ${devCold} ms, cached ${devWarm} ms`);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 300_000);
});

describe('[R147] face operation (Path.Op.MillFace)', () => {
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

  test('[E78] [R147] FreeCAD MillFace faces whole stock top and explicit faces with stockToLeaveMm, keepToolDown, gouge=0 and leftover 100% in tol', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-face-block-'));
    try {
      // 60 x 40 x 10 mm block, stock has +2 mm top margin and +3 mm side margin (Z0 = stock top, model top = -2)
      const stepPath = path.join(td, 'block.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        `Part.makeBox(60, 40, 10, FreeCAD.Vector(-30, -20, -10)).exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'block.step', 'local');
      const topFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
      const sideFace = model.faces.find(f => f.planar && f.normal && Math.abs(f.normal[2]) < 0.05)!;
      expect(topFace && sideFace).toBeTruthy();

      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginSideMm: 3, marginTopMm: 2, marginBottomMm: 0}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const bridge = freecadBridge(cmd, td, stepPath);

      // 1. No faceIds (whole stock top) from Z=0 down to model top Z=-2 in 1 mm steps
      const pWhole = setPlan(s1.plan, {
        name: 'Face whole stock',
        operations: [{
          type: 'face', name: 'Face stock top', toolDescription: '16mm face mill',
          stepdownMm: 1, stepoverPercent: 60, cutDirection: 'climb', spindleRpm: 10000, feedMmPerMin: 1200,
        }],
      }, env(model));
      expect(pWhole.ok).toBe(true);
      if (!pWhole.ok) return;

      const t0 = Date.now();
      const simWhole = await simulatePlanOperation(pWhole.plan, pWhole.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      const wholeMs = Date.now() - t0;
      expect(simWhole.ok).toBe(true);
      if (!simWhole.ok) return;

      const issues = validateProgram(simWhole.gcode, simWhole.gcodeModel, simWhole.stockBox);
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);
      const cutZs = [...new Set(simWhole.gcodeModel.moves
          .filter(m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -1e-4
              && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4))
          .map(m => Math.round(m.z1 * 1000) / 1000))]
          .sort((a, b) => b - a);
      expect(cutZs).toEqual([-1, -2]);
      // Tool edge covers full stock top ([-33, 33] x [-23, 23] with Ø16 R=8 => centers reach >= 25 in X, >= 15 in Y)
      const cutXs = simWhole.gcodeModel.moves.filter(m => m.kind != 0 && m.z1 < -1.5).flatMap(m => [m.x0, m.x1]);
      expect(Math.min(...cutXs)).toBeLessThanOrEqual(-30);
      expect(Math.max(...cutXs)).toBeGreaterThanOrEqual(30);
      expect(simWhole.gouge?.checked).toBe(true);
      expect(simWhole.gouge?.ok).toBe(true);
      expect(simWhole.gouge?.volumeMm3).toBe(0);
      expect(simWhole.leftover?.checked).toBe(true);
      expect(simWhole.leftover?.operations?.[0]?.inTolPercent).toBe(100);
      expect(simWhole.leftover?.operations?.[0]?.robustMaxMm).toBeLessThanOrEqual(0.02);
      expect(simWhole.deviations?.[0]?.verdict).toBe('pass');

      // 2. Explicit top faceIds with axial stockToLeaveMm = 0.5 -> cuts to Z=-1.5, passes leftover check at 0.5 mm
      const pLeave = setPlan(s1.plan, {
        name: 'Face rough leave',
        operations: [{
          type: 'face', name: 'Rough face', toolDescription: '12mm flat 3FL',
          faceIds: [topFace.id], stepdownMm: 0.75, stepoverPercent: 60, stockToLeaveMm: 0.5,
          spindleRpm: 12000, feedMmPerMin: 1000,
        }],
      }, env(model));
      expect(pLeave.ok).toBe(true);
      if (!pLeave.ok) return;
      const simLeave = await simulatePlanOperation(pLeave.plan, pLeave.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      expect(simLeave.ok).toBe(true);
      if (!simLeave.ok) return;
      const leaveZs = [...new Set(simLeave.gcodeModel.moves
          .filter(m => m.kind != 0 && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < -1e-4
              && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4))
          .map(m => Math.round(m.z1 * 1000) / 1000))]
          .sort((a, b) => b - a);
      expect(leaveZs[leaveZs.length - 1]).toBeCloseTo(-1.5, 2);
      expect(simLeave.gouge?.ok).toBe(true);
      expect(simLeave.gouge?.volumeMm3).toBe(0);
      expect(simLeave.leftover?.operations?.[0]?.inTolPercent).toBe(100);
      expect(simLeave.leftover?.operations?.[0]?.robustMaxMm).toBeCloseTo(0.5, 2);
      expect(simLeave.deviations?.[0]?.verdict).toBe('pass');

      // 3. Cylinder & tube stock whole-top facing both pass with 0 gouge and 100% leftover in tol
      const sCyl = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', stockShape: 'cylinder', marginSideMm: 3, marginTopMm: 2, marginBottomMm: 0}, env(model));
      expect(sCyl.ok).toBe(true);
      if (!sCyl.ok) return;
      const pCyl = setPlan(sCyl.plan, {
        name: 'Face cylinder stock',
        operations: [{
          type: 'face', name: 'Face cyl top', toolDescription: '16mm face mill',
          stepdownMm: 2, stepoverPercent: 60, spindleRpm: 10000, feedMmPerMin: 1200,
        }],
      }, env(model));
      expect(pCyl.ok).toBe(true);
      if (!pCyl.ok) return;
      const simCyl = await simulatePlanOperation(pCyl.plan, pCyl.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      expect(simCyl.ok).toBe(true);
      if (!simCyl.ok) return;
      expect(simCyl.gouge?.ok).toBe(true);
      expect(simCyl.gouge?.volumeMm3).toBe(0);
      expect(simCyl.leftover?.operations?.[0]?.inTolPercent).toBe(100);
      expect(simCyl.deviations?.[0]?.verdict).toBe('pass');

      // 4. Non-horizontal face is refused cleanly
      const pSide = setPlan(s1.plan, {
        name: 'Bad face',
        operations: [{type: 'face', name: 'Side wall', toolDescription: '12mm flat 3FL', faceIds: [sideFace.id]}],
      }, env(model));
      expect(pSide.ok).toBe(true);
      if (!pSide.ok) return;
      const resSide = await generateContourGCode(pSide.plan, model, bytes, bridge);
      expect(resSide.ok).toBe(false);
      expect(resSide.error).toContain('horizontal upward-facing');

      // eslint-disable-next-line no-console
      console.log(`face block test: whole stock ${wholeMs} ms, gouge ${simWhole.gouge?.volumeMm3} mm³, leftover ${simWhole.leftover?.operations?.[0]?.inTolPercent}% in tol`);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);

  test('[E78] [R147] FreeCAD MillFace faces lower flat face on a stepped part without gouging the raised boss (and honours keepToolDown)', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-face-stepped-'));
    try {
      // Base 60 x 40 x 10 (Z[-20, -10]) + raised 20 x 20 x 10 center boss (Z[-10, 0])
      const stepPath = path.join(td, 'stepped.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'b = Part.makeBox(60, 40, 10, V(-30, -20, -20)).fuse(Part.makeBox(20, 20, 10, V(-10, -10, -10))).removeSplitter()',
        `b.exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'stepped.step', 'local');
      const lowerFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2] + 10) < 0.05)!;
      expect(lowerFace).toBeTruthy();

      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginSideMm: 2, marginTopMm: 0, marginBottomMm: 0}, env(model));
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const bridge = freecadBridge(cmd, td, stepPath);
      const p = setPlan(s1.plan, {
        name: 'Face step around boss',
        operations: [{
          type: 'face', name: 'Face lower shelf', toolDescription: '10mm flat 3FL',
          faceIds: [lowerFace.id], stepdownMm: 5, stepoverPercent: 60, spindleRpm: 12000, feedMmPerMin: 1000,
        }],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const t0 = Date.now();
      const sim = await simulatePlanOperation(p.plan, p.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      const ms = Date.now() - t0;
      expect(sim.ok).toBe(true);
      if (!sim.ok) return;

      const issues = validateProgram(sim.gcode, sim.gcodeModel, sim.stockBox);
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);
      expect(sim.gouge?.checked).toBe(true);
      expect(sim.gouge?.ok).toBe(true);
      expect(sim.gouge?.volumeMm3).toBe(0);
      expect(sim.leftover?.checked).toBe(true);
      expect(sim.leftover?.operations?.[0]?.inTolPercent).toBe(100);
      expect(sim.deviations?.[0]?.verdict).toBe('pass');

      // keepToolDown: false retracts out of the stock between passes; default keeps the tool down
      const pRetract = setPlan(s1.plan, {
        name: 'Face step retract',
        operations: [{
          type: 'face', name: 'Face lower shelf', toolDescription: '10mm flat 3FL',
          faceIds: [lowerFace.id], stepdownMm: 5, stepoverPercent: 60, keepToolDown: false,
          spindleRpm: 12000, feedMmPerMin: 1000,
        }],
      }, env(model));
      expect(pRetract.ok).toBe(true);
      if (!pRetract.ok) return;
      const resRetract = await generateContourGCode(pRetract.plan, model, bytes, bridge);
      expect(resRetract.ok).toBe(true);
      const countRetracts = (gcode: string) => {
        const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
        return gm.moves.filter(m => m.kind == 0 && m.z0 < -0.1 && m.z1 > 0.5).length;
      };
      expect(countRetracts(resRetract.gcode)).toBeGreaterThan(countRetracts(sim.gcode));
      // eslint-disable-next-line no-console
      console.log(`face stepped test: ${ms} ms, gouge ${sim.gouge?.volumeMm3} mm³, leftover ${sim.leftover?.operations?.[0]?.inTolPercent}% in tol, retracts ${countRetracts(sim.gcode)} vs ${countRetracts(resRetract.gcode)}`);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);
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

  test('[E80] [R149] [R124] [R126] FreeCAD Drilling: standard + peck drilling, zero canned cycles, oversized gouge, and spot_drill', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-drill-'));
    try {
      // 60 x 30 x 15 mm block (Z = -15..0) with two Ø6 through holes at (-15, 0) and (15, 0),
      // plus a Ø8 x 4 mm outer boss at (0, 10) to verify outer bosses are refused
      const stepPath = path.join(td, 'holes.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(60, 30, 15, V(-30, -15, -15))',
        'h1 = Part.makeCylinder(3.0, 20, V(-15, 0, -17))',
        'h2 = Part.makeCylinder(3.0, 20, V(15, 0, -17))',
        'boss = Part.makeCylinder(4.0, 4, V(0, 10, 0))',
        `box.cut(h1).cut(h2).fuse(boss).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 60_000}).status).toBe(0);

      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'holes.step', 'local');
      // Use top face of main block (Z=0) or Setup 1 with stock top = Z=4 (boss top); holes sit at Z=0..-15
      const holeFaces = model.faces
          .filter(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 3.0) < 0.05)
          .sort((a, b) => a.center![0] - b.center![0]);
      const bossFace = model.faces.find(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - 4.0) < 0.05)!;
      expect(holeFaces).toHaveLength(2);
      expect(bossFace).toBeTruthy();

      const holeIds = holeFaces.map(f => f.id);
      const rimEdges = holeFaces.flatMap(f => f.edgeIds.map(id => model.edges[id - 1]))
          .filter(e => e.kind == 'circular' && Math.abs(e.bounds.max[2]) < 0.05)
          .map(e => e.id);
      expect(rimEdges.length).toBeGreaterThanOrEqual(2);

      // Put Z0 on the block top face (Z=0 in model) via originZ: 'model-top' or fixed setup
      const topFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.05)!;
      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', upFaceId: topFace.id, marginTopMm: 0}, env(model));
      if (!s1.ok) throw new Error(s1.error);
      const bridge = freecadBridge(cmd, td, stepPath);

      const assertNoCannedCycles = (gcode: string) => {
        const stripped = gcode.split('\n').map(l => l.replace(/\(.*?\)/g, '')).join('\n');
        expect(stripped).not.toMatch(/\bG0?(81|82|83|98|99)\b/i);
      };

      // (a) Standard drill on 2 Ø6 through holes: auto tip breakthrough, 0 gouge, 100% hole-wall leftover in tol
      const pStd = setPlan(s1.plan, {
        name: 'Std drill',
        operations: [{
          type: 'drill', name: 'Drill 2x M6', toolDescription: '6mm drill',
          faceIds: holeIds, spindleRpm: 4000, feedMmPerMin: 150,
        }],
      }, env(model));
      if (!pStd.ok) throw new Error(pStd.error);
      const std = await simulatePlanOperation(pStd.plan, pStd.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!std.ok) throw new Error(std.error);
      assertNoCannedCycles(std.gcode);
      expect(validateProgram(std.gcode, std.gcodeModel, std.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(std.gcode).toContain('(TOOL T1 TYPE=DRILL D=6.000 ANGLE=118.00)');
      expect(std.gcode).toContain('F150.000');
      const stdPlunges = std.gcodeModel.moves.filter(m => m.kind == 2 && m.z1 < -10);
      expect(stdPlunges).toHaveLength(2);
      expect(stdPlunges.map(m => m.x1).sort((a, b) => a - b)).toEqual([-15, 15]);
      expect(stdPlunges.every(m => Math.abs(m.y1) < 1e-3)).toBe(true);
      const expectedBreakthrough = -(15 + 3.0 / Math.tan(59 * Math.PI / 180));
      expect(stdPlunges[0].z1).toBeCloseTo(expectedBreakthrough, 2);
      expect(std.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(std.deviations![0]).toMatchObject({verdict: 'pass'});
      expect(std.deviations![0].leftover!.inTolPercent).toBe(100);
      expect(std.deviations![0].leftover!.robustMaxMm!).toBeLessThan(0.02);
      expect(std.stockMesh.removedVolume).toBeGreaterThan(100);

      // (b) Peck drilling (peckDepthMm = 4) targeted by circular rim edges: pure G0/G1 peck cycles
      const pPeck = setPlan(s1.plan, {
        name: 'Peck drill',
        operations: [{
          type: 'drill', name: 'Peck 2x M6', toolDescription: '6mm drill',
          edgeIds: rimEdges, peckDepthMm: 4, spindleRpm: 4000, feedMmPerMin: 150,
        }],
      }, env(model));
      if (!pPeck.ok) throw new Error(pPeck.error);
      const peck = await simulatePlanOperation(pPeck.plan, pPeck.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!peck.ok) throw new Error(peck.error);
      assertNoCannedCycles(peck.gcode);
      expect(validateProgram(peck.gcode, peck.gcodeModel, peck.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      const peckPlunges = peck.gcodeModel.moves.filter(m => m.kind == 2 && m.z1 < -0.1);
      const peckRetracts = peck.gcodeModel.moves.filter(m => m.kind == 0 && m.z0 < -0.1 && m.z1 > 0);
      expect(peckPlunges.length).toBeGreaterThanOrEqual(8);  // multiple pecks per hole across 2 holes
      expect(peckRetracts.length).toBeGreaterThanOrEqual(8);
      expect(Math.min(...peckPlunges.map(m => m.z1))).toBeCloseTo(expectedBreakthrough, 2);
      expect(peck.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(peck.deviations![0]).toMatchObject({verdict: 'pass'});
      expect(peck.deviations![0].leftover!.inTolPercent).toBe(100);

      // (c) Oversized drill (Ø8 on Ø6 holes): gouge check catches the ~1 mm radial penetration!
      const pOver = setPlan(s1.plan, {
        name: 'Oversized',
        operations: [{
          type: 'drill', name: 'Too big', toolDescription: '8mm drill',
          faceIds: holeIds, spindleRpm: 3500, feedMmPerMin: 120,
        }],
      }, env(model));
      if (!pOver.ok) throw new Error(pOver.error);
      const over = await simulatePlanOperation(pOver.plan, pOver.plan.operations[0], model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!over.ok) throw new Error(over.error);
      assertNoCannedCycles(over.gcode);
      expect(over.gouge!.checked).toBe(true);
      expect(over.gouge!.ok).toBe(false);
      expect(over.gouge!.volumeMm3!).toBeGreaterThan(200);
      expect(over.gouge!.maxDepthMm!).toBeGreaterThan(0.8);
      expect(over.gouge!.maxDepthMm!).toBeLessThan(1.2);
      expect(over.deviations![0].verdict).toBe('gouge');

      // (d) spot_drill followed by drill on the 2 holes: shallow spot at Z-1.5, zero gouge, combined plan passes
      const pCombo = setPlan(s1.plan, {
        name: 'Spot + Drill',
        operations: [
          {type: 'spot_drill', name: 'Spot 2x', toolDescription: '10mm 90deg spot drill', faceIds: holeIds, spindleRpm: 5000, feedMmPerMin: 120},
          {type: 'drill', name: 'Drill 2x', toolDescription: '6mm drill', faceIds: holeIds, peckDepthMm: 5, spindleRpm: 4000, feedMmPerMin: 150},
        ],
      }, env(model));
      if (!pCombo.ok) throw new Error(pCombo.error);
      const combo = await simulatePlanOperations(pCombo.plan, pCombo.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!combo.ok) throw new Error(combo.error);
      assertNoCannedCycles(combo.gcode);
      expect(validateProgram(combo.gcode, combo.gcodeModel, combo.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(combo.gcode).toContain('Z-1.500');
      expect(combo.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(combo.deviations!.map(d => d.verdict)).toEqual(['unchecked', 'pass']);
      expect(combo.planDeviation!.verdict).toBe('pass');

      // (e) Targeting an outer cylindrical boss is refused cleanly
      const pBoss = setPlan(s1.plan, {
        name: 'Boss',
        operations: [{type: 'drill', name: 'Bad boss', toolDescription: '6mm drill', faceIds: [bossFace.id]}],
      }, env(model));
      if (!pBoss.ok) throw new Error(pBoss.error);
      const bossRes = await generateContourGCode(pBoss.plan, model, bytes, bridge);
      expect(bossRes.ok).toBe(false);
      expect(bossRes.error).toContain('outer cylindrical boss');
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 240_000);
});

describe('[R151] helical bore (Path.Op.Helix)', () => {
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

  test('[E82] [R151] [R124] [R126] FreeCAD Helix bores blind, through, wide, rough and multi-hole bores cleanly', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-bore-'));
    try {
      // 80 x 40 x 20 block (top Z0) with:
      // - Ø12 x 10 mm blind bore at (-15, 0)
      // - Ø20 through bore at (15, 0)
      // - Ø6 x 10 mm small blind bore at (0, 12)
      const stepPath = path.join(td, 'bore-block.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'h12 = Part.makeCylinder(6.0, 10.0, V(-15, 0, -10))',
        'h20 = Part.makeCylinder(10.0, 24.0, V(15, 0, -22))',
        'h6 = Part.makeCylinder(3.0, 10.0, V(0, 12, -10))',
        `box.cut(h12).cut(h20).cut(h6).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 60_000}).status).toBe(0);
      const occt = await occtImportJs();
      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'bore-block.step', 'local');

      const findCyl = (cx: number, cy: number, r: number) =>
          model.faces.filter(f => f.surfaceType == 'cylindrical' && f.radius != undefined && Math.abs(f.radius - r) < 0.1
              && f.center != undefined && Math.hypot(f.center[0] - cx, f.center[1] - cy) < 0.2).map(f => f.id);
      const bore12 = findCyl(-15, 0, 6);
      const bore20 = findCyl(15, 0, 10);
      const bore6 = findCyl(0, 12, 3);
      expect(bore12.length).toBeGreaterThan(0);
      expect(bore20.length).toBeGreaterThan(0);
      expect(bore6.length).toBeGreaterThan(0);

      // Top rim circular edge(s) of the Ø12 hole for edge-targeted bore test
      const rim12 = model.edges.filter(e => e.kind == 'circular' && e.radius != undefined && Math.abs(e.radius - 6) < 0.1
          && e.center != undefined && Math.hypot(e.center[0] + 15, e.center[1]) < 0.2 && Math.abs(e.bounds.max[2]) < 0.05).map(e => e.id);
      expect(rim12.length).toBeGreaterThan(0);

      const s1 = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginTopMm: 0}, env(model));
      if (!s1.ok) throw new Error(s1.error);
      const bridge = freecadBridge(cmd, td, stepPath);
      const tool6 = {toolDescription: '6mm flat 3FL', spindleRpm: 12000, feedMmPerMin: 800};

      // (a) Finish helical bore of Ø12 x 10 mm blind hole (climb = G3, R = 3 mm)
      const pFin = setPlan(s1.plan, {name: 'Bore finish', operations: [
        {type: 'bore', name: 'Bore 12 finish', ...tool6, faceIds: bore12, stepdownMm: 2, stockToLeaveMm: 0, cutDirection: 'climb'},
      ]}, env(model));
      if (!pFin.ok) throw new Error(pFin.error);
      const fin = await simulatePlanOperations(pFin.plan, pFin.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!fin.ok) throw new Error(fin.error);
      expect(validateProgram(fin.gcode, fin.gcodeModel, fin.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      // Helical G3 moves with descending Z and exact radius R = (12 - 6) / 2 = 3 mm
      const helicalFin = fin.gcodeModel.moves.filter(m => m.arc && m.z1 < m.z0 - 1e-4);
      expect(helicalFin.length).toBeGreaterThanOrEqual(8);
      expect(helicalFin.every(m => m.arc!.sweep > 0 && Math.abs(m.arc!.r - 3.0) < 0.01)).toBe(true);
      expect(fin.gcode).toMatch(/G3 X-?[\d.]+ Y-?[\d.]+ Z-[\d.]+ F[\d.]+ I-?3\.000/);
      expect(Math.min(...fin.gcodeModel.moves.filter(m => m.kind != 0).map(m => m.z1))).toBeCloseTo(-10, 2);
      // Stock simulation removes Ø12 x 10 mm cylinder (~1131 mm³)
      expect(fin.stockMesh.removedVolume).toBeGreaterThan(1050);
      expect(fin.stockMesh.removedVolume).toBeLessThan(1200);
      // Deviation: no gouge, inTolPercent >= 99%, Pass
      expect(fin.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(fin.deviations![0].verdict).toBe('pass');
      expect(fin.deviations![0].leftover!.inTolPercent!).toBeGreaterThanOrEqual(99);
      expect(fin.deviations![0].leftover!.robustMaxMm!).toBeLessThan(0.02);

      // (b) Rough helical bore with stockToLeaveMm = 0.5 leaves wall material (R = 2.5 mm, no gouge, Pass)
      const pRough = setPlan(s1.plan, {name: 'Bore rough', operations: [
        {type: 'bore', name: 'Bore 12 rough', ...tool6, faceIds: bore12, stepdownMm: 2, stockToLeaveMm: 0.5, cutDirection: 'climb'},
      ]}, env(model));
      if (!pRough.ok) throw new Error(pRough.error);
      const rough = await simulatePlanOperations(pRough.plan, pRough.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!rough.ok) throw new Error(rough.error);
      expect(validateProgram(rough.gcode, rough.gcodeModel, rough.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      const helicalRough = rough.gcodeModel.moves.filter(m => m.arc && m.z1 < m.z0 - 1e-4);
      expect(helicalRough.length).toBeGreaterThanOrEqual(8);
      expect(helicalRough.every(m => Math.abs(m.arc!.r - 2.5) < 0.01)).toBe(true);
      expect(rough.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(rough.deviations![0].verdict).toBe('pass');
      const wallRow = rough.deviations![0].leftover!.faces!.find(f => f.kind == 'wall')!;
      expect(wallRow.robustMaxMm!).toBeGreaterThan(0.47);
      expect(wallRow.robustMaxMm!).toBeLessThan(0.53);

      // (c) Edge-targeted conventional bore with depthMm override (CW G2 down to Z-5)
      const pEdge = setPlan(s1.plan, {name: 'Bore edge', operations: [
        {type: 'bore', name: 'Bore 12 edge conv', ...tool6, edgeIds: rim12, depthMm: 5, stepdownMm: 2.5, cutDirection: 'conventional'},
      ]}, env(model));
      if (!pEdge.ok) throw new Error(pEdge.error);
      const edgeRes = await simulatePlanOperations(pEdge.plan, pEdge.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!edgeRes.ok) throw new Error(edgeRes.error);
      expect(validateProgram(edgeRes.gcode, edgeRes.gcodeModel, edgeRes.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      const helicalConv = edgeRes.gcodeModel.moves.filter(m => m.arc && m.z1 < m.z0 - 1e-4);
      expect(helicalConv.length).toBeGreaterThanOrEqual(4);
      expect(helicalConv.every(m => m.arc!.sweep < 0)).toBe(true);  // G2 = CW = conventional inside hole
      expect(Math.min(...edgeRes.gcodeModel.moves.filter(m => m.kind != 0).map(m => m.z1))).toBeCloseTo(-5, 2);
      expect(edgeRes.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(edgeRes.deviations![0].verdict).toBe('pass');

      // (d) Multi-pass wide Ø20 mm through bore with Ø6 endmill (concentric passes R=3..7 mm)
      const pWide = setPlan(s1.plan, {name: 'Wide bore', operations: [
        {type: 'bore', name: 'Bore 20 through', ...tool6, faceIds: bore20, stepdownMm: 4, stepoverPercent: 50, cutDirection: 'climb'},
      ]}, env(model));
      if (!pWide.ok) throw new Error(pWide.error);
      const wide = await simulatePlanOperations(pWide.plan, pWide.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!wide.ok) throw new Error(wide.error);
      expect(validateProgram(wide.gcode, wide.gcodeModel, wide.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      const wideRadii = [...new Set(wide.gcodeModel.moves.filter(m => m.arc).map(m => Math.round(m.arc!.r * 10) / 10))].sort((a, b) => a - b);
      expect(wideRadii.length).toBeGreaterThanOrEqual(2);
      expect(wideRadii[0]).toBeCloseTo(3.0, 1);
      expect(wideRadii.at(-1)!).toBeCloseTo(7.0, 1);
      // Stock simulation removes Ø20 x 20 mm cylinder (~6283 mm³)
      expect(wide.stockMesh.removedVolume).toBeGreaterThan(6050);
      expect(wide.stockMesh.removedVolume).toBeLessThan(6500);
      expect(wide.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(wide.deviations![0].verdict).toBe('pass');
      expect(wide.deviations![0].leftover!.inTolPercent!).toBeGreaterThanOrEqual(99);

      // (e) Multiple holes of different depths in one bore op (Ø12 to -10 and Ø20 to -20)
      const pMulti = setPlan(s1.plan, {name: 'Multi bore', operations: [
        {type: 'bore', name: 'Bore both', ...tool6, faceIds: [...bore12, ...bore20], stepdownMm: 4, stepoverPercent: 50},
      ]}, env(model));
      if (!pMulti.ok) throw new Error(pMulti.error);
      const multi = await simulatePlanOperations(pMulti.plan, pMulti.plan.operations, model, bytes, {
        bridge, gougeCheck: true, deviationCheck: true,
      });
      if (!multi.ok) throw new Error(multi.error);
      expect(validateProgram(multi.gcode, multi.gcodeModel, multi.stockBox).filter(i => i.severity == 'error')).toEqual([]);
      expect(multi.gouge).toMatchObject({checked: true, ok: true, volumeMm3: 0});
      expect(multi.deviations![0].verdict).toBe('pass');
      expect(multi.deviations![0].leftover!.inTolPercent!).toBeGreaterThanOrEqual(99);

      // (f) Tool too large for bore returns a clear error
      const pBig = setPlan(s1.plan, {name: 'Too big', operations: [
        {type: 'bore', name: 'Too big tool', toolDescription: '10mm flat 3FL', faceIds: bore6},
      ]}, env(model));
      if (!pBig.ok) throw new Error(pBig.error);
      const bigRes = await generateContourGCode(pBig.plan, model, bytes, bridge);
      expect(bigRes.ok).toBe(false);
      expect(bigRes.error).toContain('Tool Ø10 mm is too large for Ø6.0 mm bore');

      const pEqual = setPlan(s1.plan, {name: 'Equal dia', operations: [
        {type: 'bore', name: 'Equal tool', ...tool6, faceIds: bore6},
      ]}, env(model));
      if (!pEqual.ok) throw new Error(pEqual.error);
      const eqRes = await generateContourGCode(pEqual.plan, model, bytes, bridge);
      expect(eqRes.ok).toBe(false);
      expect(eqRes.error).toContain('Tool Ø6 mm is too large for Ø6.0 mm bore');
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 240_000);
});

describe('[R153] adaptive clearing (Path.Op.Adaptive)', () => {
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

    // Rejects unsuitable tool types before running FreeCAD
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

  test('[E84] [R153] adaptive clearing of closed pockets produces helical ramp, zero gouge, accurate leftover and clean stock sim', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-adaptive-in-'));
    try {
      const stepPath = path.join(td, 'pockets.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'rect = Part.makeBox(30, 20, 8, V(-30, -10, -8))',
        'cyl = Part.makeCylinder(8, 6, V(20, 0, -6))',
        `box.cut(rect).cut(cyl).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);

      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'pockets.step', 'local');
      const cylFloor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 6) < 0.05)!;
      const rectFloor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 8) < 0.05)!;
      expect(cylFloor && rectFloor).toBeTruthy();

      const p = setPlan(emptyPlan(model), {
        name: 'Adaptive pockets',
        operations: [
          {
            type: 'adaptive', name: 'Adaptive cyl', toolDescription: '6mm flat 3FL',
            faceIds: [cylFloor.id], depthMm: 6, stepdownMm: 3, stepoverPercent: 20,
            stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
          },
          {
            type: 'adaptive', name: 'Adaptive rect', toolDescription: '6mm flat 3FL',
            faceIds: [rectFloor.id], depthMm: 8, stepdownMm: 4, stepoverPercent: 20,
            stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
          },
        ],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const t0 = Date.now();
      const sim = await simulatePlanOperations(p.plan, p.plan.operations, model, bytes, {
        bridge: freecadBridge(cmd, td, stepPath),
        gougeCheck: true,
        deviationCheck: true,
      });
      const elapsedMs = Date.now() - t0;
      if (!sim.ok) throw new Error(sim.error);

      expect(elapsedMs).toBeLessThan(30_000);
      expect(sim.opResults?.every(o => o.status == 'ok' && (o.moves ?? 0) > 100)).toBe(true);
      // Helical ramp entry: descending arc moves (G3 ... Z...)
      const helicalMoves = sim.gcodeModel.moves.filter(m => m.arc && m.z1 < m.z0 - 1e-4);
      expect(helicalMoves.length).toBeGreaterThan(0);

      // 0 FluidNC validator errors and positive stock removal
      const issues = validateProgram(sim.gcode, sim.gcodeModel, sim.stockBox);
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);
      expect(sim.stockMesh.removedVolume).toBeGreaterThan(1000);

      // Gouge free & accurate leftover matching stockToLeaveMm = 0.2
      expect(sim.gouge?.checked).toBe(true);
      expect(sim.gouge?.ok).toBe(true);
      expect(sim.gouge?.volumeMm3).toBe(0);
      const cylDev = sim.deviations?.find(d => d.opName == 'Adaptive cyl');
      expect(cylDev?.verdict).toBe('pass');
      expect(cylDev?.leftover?.robustMaxMm).toBeCloseTo(0.2, 1);

      // keepToolDown: false retracts out of stock more often than default keepToolDown: true
      const retractsOf = async (keepToolDown?: boolean) => {
        const pr = setPlan(emptyPlan(model), {
          name: 'Adaptive KTD',
          operations: [{
            type: 'adaptive', name: 'Adaptive rect', toolDescription: '6mm flat 3FL',
            faceIds: [rectFloor.id], depthMm: 8, stepdownMm: 4, stepoverPercent: 20, stockToLeaveMm: 0.2,
            ...(keepToolDown != undefined ? {keepToolDown} : {}),
          }],
        }, env(model));
        if (!pr.ok) throw new Error(pr.error);
        const r = await generateContourGCode(pr.plan, model, bytes, freecadBridge(cmd, td, stepPath));
        expect(r.ok).toBe(true);
        const g = buildModel(r.gcode, {x: 0, y: 0, z: 5} as any);
        return g.moves.filter(m => m.kind == 0 && m.z0 < -0.05 && m.z1 > 0).length;
      };
      const downRetracts = await retractsOf(true);
      const eachPassRetracts = await retractsOf(false);
      expect(eachPassRetracts).toBeGreaterThan(downRetracts);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);

  test('[E84] [R153] adaptive outside clearing roughs around a block from stock boundary with zero gouge and accurate wall leftover', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-adaptive-out-'));
    try {
      const stepPath = path.join(td, 'block.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        `Part.makeBox(40, 30, 15, FreeCAD.Vector(-20, -15, -15)).exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);

      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'block.step', 'local');
      const top = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.05)!;
      expect(top).toBeTruthy();

      const s = setSetupWithStock(emptyPlan(model), {name: 'Setup 1', marginSideMm: 10, marginTopMm: 0, marginBottomMm: 0}, env(model));
      if (!s.ok) throw new Error(s.error);
      const p = setPlan(s.plan, {
        name: 'Adaptive outside',
        operations: [{
          type: 'adaptive', name: 'Outside rough', toolDescription: '6mm flat 3FL',
          faceIds: [top.id], side: 'outside', depthMm: 10, stepdownMm: 5,
          stepoverPercent: 20, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
        }],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const sim = await simulatePlanOperation(p.plan, p.plan.operations[0], model, bytes, {
        bridge: freecadBridge(cmd, td, stepPath),
        gougeCheck: true,
        deviationCheck: true,
      });
      if (!sim.ok) throw new Error(sim.error);

      expect(sim.opResults?.[0].status).toBe('ok');
      // Clearing moves extend outside the 40x30 block (|X| > 20 or |Y| > 15)
      const outsideMoves = sim.gcodeModel.moves.filter(
          m => m.kind != 0 && m.z1 < -0.5 && (Math.abs(m.x1) > 20.1 || Math.abs(m.y1) > 15.1));
      expect(outsideMoves.length).toBeGreaterThan(50);

      const issues = validateProgram(sim.gcode, sim.gcodeModel, sim.stockBox);
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);
      expect(sim.stockMesh.removedVolume).toBeGreaterThan(5000);

      expect(sim.gouge?.checked).toBe(true);
      expect(sim.gouge?.ok).toBe(true);
      expect(sim.gouge?.volumeMm3).toBe(0);
      const dev = sim.deviations?.[0];
      expect(dev?.verdict).toBe('pass');
      expect(dev?.leftover?.robustMaxMm).toBeCloseTo(0.2, 1);
      expect(dev?.leftover?.inTolPercent).toBeGreaterThanOrEqual(99);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);

  test('[E84] [R153] adaptive clearing on tube stock uses open bore as clearedArea to plunge in air and spiral outward', async () => {
    const cmd = findFreeCadForTest();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-adaptive-tube-'));
    try {
      const stepPath = path.join(td, 'tube_cbore.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import FreeCAD, Part',
        'from FreeCAD import Vector as V',
        'outer = Part.makeCylinder(40, 20, V(0, 0, -20))',
        'bore = Part.makeCylinder(25, 22, V(0, 0, -21))',
        'cbore = Part.makeCylinder(32, 7, V(0, 0, -6))',
        `outer.cut(bore).cut(cbore).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(cmd, [mk], {timeout: 30_000}).status).toBe(0);

      const bytes = new Uint8Array(fs.readFileSync(stepPath));
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'tube_cbore.step', 'local');
      const floor = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 6) < 0.05)!;
      expect(floor).toBeTruthy();

      const s = setSetupWithStock(emptyPlan(model), {
        name: 'Setup 1', stockShape: 'tube', stockInnerDiameterMm: 50, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
      }, env(model));
      if (!s.ok) throw new Error(s.error);
      const p = setPlan(s.plan, {
        name: 'Adaptive tube',
        operations: [{
          type: 'adaptive', name: 'Adaptive cbore', toolDescription: '6mm flat 3FL',
          faceIds: [floor.id], depthMm: 6, stepdownMm: 3, stepoverPercent: 20,
          stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
        }],
      }, env(model));
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const sim = await simulatePlanOperation(p.plan, p.plan.operations[0], model, bytes, {
        bridge: freecadBridge(cmd, td, stepPath),
        gougeCheck: true,
        deviationCheck: true,
      });
      if (!sim.ok) throw new Error(sim.error);

      expect(sim.opResults?.[0].status).toBe('ok');
      // Plunges straight in open air inside the Ø50 bore (no helical entry needed, compact outward spiral)
      expect((sim.opResults?.[0].moves ?? 0)).toBeLessThan(3500);
      const helicalMoves = sim.gcodeModel.moves.filter(m => m.arc && m.z1 < m.z0 - 1e-4);
      expect(helicalMoves.length).toBe(0);

      const issues = validateProgram(sim.gcode, sim.gcodeModel, sim.stockBox);
      expect(issues.filter(i => i.severity == 'error')).toEqual([]);
      expect(sim.stockMesh.warnings.filter(w => /rapid/i.test(w))).toEqual([]);
      expect(sim.stockMesh.removedVolume).toBeGreaterThan(2000);

      expect(sim.gouge?.checked).toBe(true);
      expect(sim.gouge?.ok).toBe(true);
      expect(sim.gouge?.volumeMm3).toBe(0);
      const dev = sim.deviations?.[0];
      expect(dev?.verdict).toBe('pass');
      expect(dev?.leftover?.robustMaxMm).toBeCloseTo(0.2, 1);
      expect(dev?.leftover?.inTolPercent).toBeGreaterThanOrEqual(99);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 120_000);
});
