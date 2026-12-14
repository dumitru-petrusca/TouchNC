/**
 * @jest-environment node
 */
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fsMod = require('fs');
  const pathMod = require('path');
  const urlMod = require('url');
  const file = pathMod.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fsMod.readFileSync(file, 'utf8') as string)
    .split('import.meta.url').join(JSON.stringify(urlMod.pathToFileURL(file).href))
    .replace('await import("module")', '({createRequire: () => __require})')
    .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import fs from 'fs';
import path from 'path';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import {validateProgram} from '../../toolpath/validate';
import {
  buildContourRequests, CamGenerateRequest, CamGenerateResponse, generateContourGCode, simulatePlanOperations,
  stockBoxForSetup, SUPPORTED_GENERATE_TYPES, TouchNcCamBridge,
} from '../camGenerator';
import {evaluateSetup} from '../camSetup';
import {emptyPlan, PlanEnvironment, setPlan, setSetup} from '../machiningPlan';
import {
  canRunRequestNatively, extractFreeCadOpBodies, generateHybridRequest, generateNativeOp, isUndercutSlot, NATIVE_CAM_OPS,
} from './nativeCamEngine';
import type {StepModel} from '../../step/stepModel';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

const BODY_STEP = path.resolve(process.cwd(), 'Body.STEP');

describe('Native TS/WASM CAM engine router ([R159])', () => {
  test('[R159] NATIVE_CAM_OPS covers every generated op type and canRunRequestNatively respects verification flags', () => {
    expect([...NATIVE_CAM_OPS].sort()).toEqual([...SUPPORTED_GENERATE_TYPES].sort());
    const dummyReq: CamGenerateRequest = {
      stepBytes: new Uint8Array(),
      setup: {
        name: 'Setup 1', wcs: 'G54',
        basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        originOriented: [0, 0, 0],
        stockShape: 'box',
        workStockBounds: {min: [0, 0, -10], max: [10, 10, 0]},
        workModelBounds: {min: [0, 0, -10], max: [10, 10, 0]},
      },
      tools: [],
      operations: [{
        id: 1, name: 'Op 1', type: 'adaptive', toolNumber: 1, faceIds: [1], edgeFaces: [], side: 'inside', cutDirection: 'climb',
      }],
    };
    expect(canRunRequestNatively(dummyReq)).toBe(true);
    expect(canRunRequestNatively({...dummyReq, gougeCheck: true})).toBe(true);
    expect(canRunRequestNatively({...dummyReq, deviationCheck: true, planCheck: true})).toBe(true);
    expect(canRunRequestNatively({
      ...dummyReq,
      deviationCheck: true,
      operations: [
        {...dummyReq.operations[0], id: 0, type: 'thread_mill', contextOnly: true},
        dummyReq.operations[0],
      ],
    })).toBe(false);
    expect(canRunRequestNatively({
      ...dummyReq,
      operations: [...dummyReq.operations, {
        id: 2, name: 'Op 2', type: 'thread_mill', toolNumber: 1, faceIds: [1], edgeFaces: [], side: 'inside', cutDirection: 'climb',
      }],
    })).toBe(false);

    // [R118] slot dispatch matches touchnc_cam.py: Woodruff / entry point / ceiling -> undercut, else pocket
    const stubModel = {faces: [], edges: [], parts: []} as unknown as StepModel;
    const flat = {number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6};
    const slotOp = {...dummyReq.operations[0], type: 'slot'};
    expect(isUndercutSlot({op: slotOp, tool: flat, setup: dummyReq.setup, model: stubModel})).toBe(false);
    expect(isUndercutSlot({op: slotOp, tool: {...flat, type: 'WOODRUFF', fluteLengthMm: 3}, setup: dummyReq.setup, model: stubModel})).toBe(true);
    expect(isUndercutSlot({op: {...slotOp, entryPoint: [1, 1]}, tool: flat, setup: dummyReq.setup, model: stubModel})).toBe(true);
  });

  test('[R159] extractFreeCadOpBodies strips FluidPost wrapper and preserves op bodies', () => {
    const sample = [
      '(STOCK L=80.000 W=40.000 H=20.000)',
      'G0 G54 G17 G21 G40 G90 G94',
      '(6.35mm flat 2FL)',
      '(TOOL T1 TYPE=FLAT D=6.350 FL=15.000 SD=6.350)',
      'G90 G0 Z25.000',
      'M9',
      'M5',
      'T1 M6',
      'G90 G54',
      'M3 S12000',
      'G4 P3',
      '(OP Finish contour)',
      'G0 Z5.000',
      'G0 X10.000 Y0.000',
      'G1 Z-5.000 F200.000',
      'G1 X20.000 F500.000',
      'G0 Z5.000',
      'G90 G0 Z25.000',
      'M9',
      'M5',
      'M30',
    ].join('\n');
    const bodies = extractFreeCadOpBodies(sample, [{
      id: 2, name: 'Finish contour', type: 'contour', toolNumber: 1,
      faceIds: [1], edgeFaces: [], side: 'inside', cutDirection: 'climb',
    }]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0][0]).toBe('(OP Finish contour)');
    expect(bodies[0]).toContain('G1 X20.000 F500.000');
    expect(bodies[0].join('\n')).not.toContain('T1 M6');
    expect(bodies[0].join('\n')).not.toContain('M30');
  });

  test('[E93] [R159] Body.STEP full native pipeline (adaptive + contour + slot + chamfer) runs without FreeCAD and hybrid merges with a FreeCAD-only op', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');

    const toolMap: Record<number, {name: string, type: string, params: any}> = {
      1: {name: '6.35mm flat 2FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15, shankDiameterMm: 6.35, flutes: 2}},
      2: {name: '15.32mm woodruff 2.35mm 10FL', type: 'WOODRUFF', params: {type: 'WOODRUFF', diameterMm: 15.32, fluteLengthMm: 2.35, shankDiameterMm: 5, flutes: 10}},
      3: {name: '12.7mm v 90deg 4FL', type: 'V', params: {type: 'V', diameterMm: 12.7, fluteLengthMm: 10, shankDiameterMm: 6.35, tipAngleDeg: 90, flutes: 4}},
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => toolMap[n]?.name,
      toolType: name => Object.values(toolMap).find(t => t.name == name)?.type,
      toolParams: n => toolMap[n]?.params,
    };

    const s = setSetup(emptyPlan(model), {
      name: 'Setup 1', upAxis: '-Y', stockShape: 'tube', stockInnerDiameterMm: 59.1,
      marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    // Locate bayonet recess floor (Z ≈ -10.2), undercut wall/floor faces, and top entry rim edges
    const ev = evaluateSetup(s.plan.setups[0], model);
    const workZ = (p: [number, number, number]) => {
      const uZ = ev.basis[2];
      return uZ[0] * p[0] + uZ[1] * p[1] + uZ[2] * p[2] - ev.originOriented[2];
    };
    const recessFloor = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid) + 10.2) < 0.1 && f.area > 500)!;
    const undercutCeilings = model.faces.filter(f => f.planar && Math.abs(workZ(f.centroid) + 5.0) < 0.2);
    const topFace = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid)) < 0.1 && f.area > 500)!;
    expect(recessFloor && topFace && undercutCeilings.length > 0).toBeTruthy();

    // 1. All-native plan (adaptive + contour + slot + chamfer) via generateContourGCode with NO FreeCAD bridge
    const pNative = setPlan(s.plan, {
      name: 'Body native',
      operations: [
        {
          type: 'adaptive', name: 'Adaptive bayonet', toolNumber: 1,
          faceIds: [recessFloor.id], depthMm: 10.2, stepdownMm: 3.4, stepoverPercent: 20,
          stockToLeaveMm: 0.25, spindleRpm: 12000, feedMmPerMin: 500,
        },
        {
          type: 'contour', name: 'Finish contour', toolNumber: 1,
          faceIds: [recessFloor.id], side: 'inside', depthMm: 10.2, stepdownMm: 5.1,
          stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 300,
        },
        {
          type: 'slot', name: 'Bayonet undercuts', toolNumber: 2,
          faceIds: [recessFloor.id, ...undercutCeilings.map(f => f.id)],
          cutDirection: 'conventional', stepdownMm: 2.0, stepoverPercent: 25,
          spindleRpm: 3000, feedMmPerMin: 200,
        },
        {
          type: 'chamfer', name: 'Top rim chamfer', toolNumber: 3,
          faceIds: [topFace.id], chamferWidthMm: 0.5, extraDepthMm: 0.1,
          spindleRpm: 12000, feedMmPerMin: 400,
        },
      ],
    }, env);
    expect(pNative.ok).toBe(true);
    if (!pNative.ok) return;

    const t0 = Date.now();
    // Note: bridge = undefined (no Electron/FreeCAD!) — auto-routes natively in TS/WASM
    const outcome = await generateContourGCode(pNative.plan, model, bytes, undefined, {engine: 'native'});
    const elapsedMs = Date.now() - t0;
    if (!outcome.ok) throw new Error(outcome.error);

    expect(outcome.operations.every(o => o.status == 'ok' && (o.moves ?? 0) > 10)).toBe(true);
    expect(elapsedMs).toBeLessThan(3000);
    // FluidPost tool changes T1 M6 (shared by adaptive + contour), T2 M6, T3 M6 with G4 P3 spindle dwell
    expect((outcome.gcode.match(/T1 M6/g) ?? []).length).toBe(1);
    expect(outcome.gcode).toContain('T2 M6');
    expect(outcome.gcode).toContain('T3 M6');
    expect(outcome.gcode).toContain('G4 P3');
    expect(outcome.gcode).toContain('M30');

    const stockBox = stockBoxForSetup(ev);
    const gm = buildModel(outcome.gcode, new Coordinate(0, 0, stockBox.top + 5));
    expect(gm.operations.length).toBe(4);
    const issues = validateProgram(outcome.gcode, gm, stockBox);
    expect(issues.filter(i => i.severity == 'error')).toEqual([]);

    // Full simulatePlanOperations also works natively without an Electron bridge (including gouge + deviation verify)
    const sim = await simulatePlanOperations(pNative.plan, [pNative.plan.operations[0]], model, bytes, {
      gougeCheck: true, deviationCheck: true,
    });
    expect(sim.ok).toBe(true);
    if (sim.ok) {
      expect(sim.stockMesh.removedVolume).toBeGreaterThan(5000);
      expect(sim.gouge?.checked).toBe(true);
      expect(sim.leftover?.checked).toBe(true);
      expect(sim.deviations).toHaveLength(4);
      // Op 1 (adaptive roughing) passes with 0 gouge and attributes remaining stock to Op 2 / Op 3
      const op1Dev = sim.deviations!.find(d => d.opId == pNative.plan.operations[0].id);
      expect(op1Dev?.verdict).toBe('pass');
      expect(sim.planDeviation?.verdict).toBeDefined();
    }

    // Full Verify (generateContourGCode with gougeCheck + deviationCheck + planCheck) runs natively with NO FreeCAD bridge
    const tVer = Date.now();
    const verified = await generateContourGCode(pNative.plan, model, bytes, undefined, {
      gougeCheck: true, deviationCheck: true, planCheck: true,
    });
    const verifyMs = Date.now() - tVer;
    expect(verified.ok).toBe(true);
    expect(verifyMs).toBeLessThan(10_000);
    expect(verified.gouge?.checked).toBe(true);
    expect(verified.gouge?.operations).toHaveLength(4);
    expect(verified.gouge!.operations![0].volumeMm3).toBe(0);
    expect(verified.gouge!.operations![1].volumeMm3).toBe(0);
    expect(verified.gouge!.operations![3].volumeMm3).toBe(0);
    expect(verified.leftover?.checked).toBe(true);
    expect(verified.leftover?.operations).toHaveLength(4);
    expect(verified.leftover?.plan?.checked).toBe(true);
    expect(verified.leftover!.plan!.inTolPercent).toBeGreaterThanOrEqual(90);

    // 2. Hybrid routing: native adaptive + mocked FreeCAD contour + native chamfer
    const pHybrid = setPlan(s.plan, {
      name: 'Body hybrid',
      operations: [
        {
          type: 'adaptive', name: 'Adaptive bayonet', toolNumber: 1,
          faceIds: [recessFloor.id], depthMm: 10.2, stepdownMm: 3.4, stepoverPercent: 20,
          stockToLeaveMm: 0.25, spindleRpm: 12000, feedMmPerMin: 500,
        },
        {
          type: 'contour', name: 'Finish contour', toolNumber: 1,
          faceIds: [recessFloor.id], side: 'inside', depthMm: 10.2, stepdownMm: 5.1,
          stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 300,
        },
        {
          type: 'chamfer', name: 'Top rim chamfer', toolNumber: 3,
          faceIds: [topFace.id], chamferWidthMm: 0.5, extraDepthMm: 0.1,
          spindleRpm: 12000, feedMmPerMin: 400,
        },
      ],
    }, env);
    expect(pHybrid.ok).toBe(true);
    if (!pHybrid.ok) return;

    const built = buildContourRequests(pHybrid.plan, model, bytes);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    // An open slot with a flat endmill (no ceiling, entry or Woodruff) is cut like a pocket ([R118])
    const openSlot = await generateNativeOp({
      op: {
        id: 9, name: 'Open slot', type: 'slot', toolNumber: 1, faceIds: [recessFloor.id], edgeFaces: [],
        side: 'inside', cutDirection: 'climb', depthMm: 10.2, stepdownMm: 3.4,
      },
      tool: {number: 1, name: '6.35mm flat 2FL', type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15},
      setup: built.requests[0].setup,
      model,
    });
    expect(openSlot.ok).toBe(true);

    // Every op type is native now: a hypothetical FreeCAD-only op type still goes through hybrid routing
    const hybridReq: CamGenerateRequest = {
      ...built.requests[0],
      operations: built.requests[0].operations.map(o => o.type == 'contour' ? {...o, type: 'thread_mill'} : o),
    };
    const fakeBridge: TouchNcCamBridge = {
      generateGCode: jest.fn(async (req): Promise<CamGenerateResponse> => {
        // Only the non-native op should have been sent to FreeCAD!
        expect(req.operations.map(o => o.type)).toEqual(['thread_mill']);
        return {
          ok: true,
          gcode: [
            '(STOCK L=84.800 W=84.800 H=27.000 SHAPE=TUBE ID=59.100)',
            'G0 G54 G17 G21 G40 G90 G94',
            'T1 M6',
            'M3 S12000',
            'G4 P3',
            '(OP Finish contour)',
            'G0 Z5.000',
            'G0 X31.000 Y0.000',
            'G1 Z-10.200 F100.000',
            'G3 X31.000 Y0.000 I-31.000 J0.000 F300.000',
            'G0 Z5.000',
            'M5',
            'M30',
          ].join('\n'),
          operations: [{id: req.operations[0].id, name: 'Finish contour', type: 'contour', status: 'ok', moves: 5, cycleTime: '00:00:40'}],
          seconds: 0.05,
        };
      }),
    };

    const hyb = await generateHybridRequest(hybridReq, model, fakeBridge);
    expect(hyb.ok).toBe(true);
    expect(fakeBridge.generateGCode).toHaveBeenCalledTimes(1);
    // T1 M6 should only appear ONCE (shared by native adaptive Op 1 and the FreeCAD Op 2)
    expect((hyb.gcode.match(/T1 M6/g) ?? []).length).toBe(1);
    expect((hyb.gcode.match(/T3 M6/g) ?? []).length).toBe(1);
    const gmHyb = buildModel(hyb.gcode, new Coordinate(0, 0, stockBox.top + 5));
    expect(gmHyb.operations.map(o => o.name)).toEqual(['Adaptive bayonet', 'Finish contour', 'Top rim chamfer']);

    // 3. engine: 'freecad' routes all ops through the FreeCAD reference bridge unchanged
    const refBridge: TouchNcCamBridge = {
      generateGCode: jest.fn(async (req): Promise<CamGenerateResponse> => ({
        ok: true,
        gcode: '(STOCK L=84.800 W=84.800 H=27.000)\nG21 G90\nG0 Z5\nM30\n',
        operations: req.operations.map(o => ({id: o.id, name: o.name, type: o.type, status: 'ok', moves: 1})),
      })),
    };
    const refOut = await generateContourGCode(pNative.plan, model, bytes, refBridge, {engine: 'freecad'});
    expect(refOut.ok).toBe(true);
    expect(refBridge.generateGCode).toHaveBeenCalledTimes(1);
  }, 30_000);
});
