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
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import {simulateGrid} from '../../toolpath/heightGrid';
import {estimateJobTime} from '../../toolpath/jobTime';
import {validateProgram} from '../../toolpath/validate';
import {
  buildContourRequests, CamGenerateRequest, CamGenerateResponse, generateContourGCode, opContextOps, requestKey,
  simulatePlanOperations, stockBoxForSetup, SUPPORTED_GENERATE_TYPES, TouchNcCamBridge,
} from '../camGenerator';
import {readEmbeddedPlan} from '../camEmbed';
import {evaluateSetup} from '../camSetup';
import {emptyPlan, PlanEnvironment, setPlan, setSetup} from '../machiningPlan';
import {
  canRunRequestNatively, extractFreeCadOpBodies, generateHybridRequest, generateNativeOp,
  isUndercutSlot, NATIVE_CAM_OPS,
} from './nativeCamEngine';
import {setSetupWithStock} from '../testSetupStock';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

const BODY_STEP = path.resolve(process.cwd(), 'models/Body.STEP');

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
        {...dummyReq.operations[0], id: 0, type: 'fillet', contextOnly: true},
        dummyReq.operations[0],
      ],
    })).toBe(false);
    expect(canRunRequestNatively({
      ...dummyReq,
      operations: [...dummyReq.operations, {
        id: 2, name: 'Op 2', type: 'fillet', toolNumber: 1, faceIds: [1], edgeFaces: [], side: 'inside', cutDirection: 'climb',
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

    const s = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '-Y', stockShape: 'tube', stockInnerDiameterMm: 59.1,
      marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    // Locate bayonet recess floor (Z ≈ -10.2), undercut wall/floor faces, and top entry rim edges
    const ev = evaluateSetup(s.plan.setups[0], model, s.plan.stock);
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
    expect(elapsedMs).toBeLessThan(6000);  // generous: wall-clock under parallel jest load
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
      operations: built.requests[0].operations.map(o => o.type == 'contour' ? {...o, type: 'fillet'} : o),
    };
    const fakeBridge: TouchNcCamBridge = {
      generateGCode: jest.fn(async (req): Promise<CamGenerateResponse> => {
        // Only the non-native op should have been sent to FreeCAD!
        expect(req.operations.map(o => o.type)).toEqual(['fillet']);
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

// ------------------------------------------------------------------ Rest machining (IPW) integration tests

/** Builds a watertight `L × W × H` block (Z in `[-H, 0]`) with a centered `pw × ph × depth` pocket having `R = filletR` corner fillets. */
function makeFilletedPocketModel(
  L: number, W: number, H: number, pw: number, ph: number, depth: number, filletR: number, cornerSegs = 12,
): { model: StepModel, topFaceId: number, floorFaceId: number } {
  const positions: number[] = [];
  const indices: number[] = [];
  const faces: OcctBrepFace[] = [];

  const addFace = (tris: Array<[[number, number, number], [number, number, number], [number, number, number]]>): number => {
    const first = indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = positions.length / 3;
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      indices.push(base, base + 1, base + 2);
    }
    faces.push({first, last: indices.length / 3 - 1});
    return faces.length;
  };
  const addQuad = (
    a: [number, number, number], b: [number, number, number],
    c: [number, number, number], d: [number, number, number],
  ) => addFace([[a, b, c], [a, c, d]]);

  const hx = L / 2, hy = W / 2;
  const p = (x: number, y: number, z: number): [number, number, number] => [x, y, z];

  // Outer bottom + 4 outer walls
  addQuad(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  addQuad(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  addQuad(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  addQuad(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  addQuad(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));

  // Rounded-rectangle CCW ring for pocket perimeter
  const rx = pw / 2 - filletR, ry = ph / 2 - filletR;
  const corners: Array<[number, number, number, number]> = [
    [rx, -ry, -Math.PI / 2, 0],
    [rx, ry, 0, Math.PI / 2],
    [-rx, ry, Math.PI / 2, Math.PI],
    [-rx, -ry, Math.PI, 1.5 * Math.PI],
  ];
  const ring: Array<[number, number]> = [];
  for (const [cx, cy, a0, a1] of corners) {
    for (let i = 0; i <= cornerSegs; i++) {
      const a = a0 + ((a1 - a0) * i) / cornerSegs;
      const x = cx + filletR * Math.cos(a);
      const y = cy + filletR * Math.sin(a);
      if (ring.length == 0 || Math.hypot(x - ring[ring.length - 1][0], y - ring[ring.length - 1][1]) > 1e-5) {
        ring.push([x, y]);
      }
    }
  }
  if (Math.hypot(ring[0][0] - ring[ring.length - 1][0], ring[0][1] - ring[ring.length - 1][1]) < 1e-5) ring.pop();

  const projectToRect = (x: number, y: number): [number, number, number] => {
    const tx = Math.abs(x) > 1e-9 ? ((x > 0 ? hx : -hx) / x) : 1e9;
    const ty = Math.abs(y) > 1e-9 ? ((y > 0 ? hy : -hy) / y) : 1e9;
    const t = Math.min(tx, ty);
    return [x * t, y * t, 0];
  };

  const topTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const floorTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const wallTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % n];
    const i0 = p(x0, y0, 0), i1 = p(x1, y1, 0);
    const f0 = p(x0, y0, -depth), f1 = p(x1, y1, -depth);
    const o0 = projectToRect(x0, y0), o1 = projectToRect(x1, y1);
    topTris.push([i0, o0, o1], [i0, o1, i1]);
    floorTris.push([p(0, 0, -depth), f0, f1]);
    wallTris.push([f0, i0, i1], [f0, i1, f1]);
  }
  const topFaceId = addFace(topTris);
  const floorFaceId = addFace(floorTris);
  addFace(wallTris);

  const res: OcctResult = {
    success: true,
    meshes: [{
      name: 'filleted-pocket',
      brep_faces: faces,
      attributes: {position: {array: new Float32Array(positions)}},
      index: {array: new Uint32Array(indices)},
    }],
  };
  return {model: buildStepModel(res, 'filleted-pocket.step', 'local'), topFaceId, floorFaceId};
}

function parseCycleSeconds(hms: string | undefined): number {
  if (!hms) return 0;
  const parts = hms.split(':').map(Number);
  return parts.length == 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0;
}

function extractOpBody(gcode: string, opName: string): string[] {
  const lines = gcode.split(/\r?\n/);
  const out: string[] = [];
  let inOp = false;
  for (const raw of lines) {
    const s = raw.trim();
    if (s.startsWith('(OP ')) {
      inOp = s == `(OP ${opName})`;
      continue;
    }
    if (!inOp) continue;
    if (/^(T\d+\s+M0?6|M30|M5|M9)\b/.test(s)) break;
    out.push(s);
  }
  return out;
}

function countHelicalMoves(lines: string[]): number {
  return lines.filter(l => /^G0?[23]\b/.test(l) && /\bZ[+-]?\d/.test(l)).length;
}

function cuttingZLevels(lines: string[], stockTop: number): number[] {
  const zs = new Set<number>();
  let curZ = stockTop + 5;
  for (const l of lines) {
    const zm = /\bZ([+-]?\d+(?:\.\d+)?)/.exec(l);
    if (zm) curZ = Number(zm[1]);
    if (/^G0?[123]\b/.test(l) && (/\b[XY]/.test(l)) && curZ < stockTop - 1e-4) {
      zs.add(Math.round(curZ * 100) / 100);
    }
  }
  return [...zs].sort((a, b) => b - a);
}

describe('Same-setup IPW rest machining ([R159], [R153], [R121], [R147])', () => {
  test('[E94] [R159] [R153] 10mm adaptive roughing + 3mm adaptive rest cleanup on R2-corner pocket skips center, plunges in air, has 0 gouge & slashes moves/time', async () => {
    const {model, floorFaceId} = makeFilletedPocketModel(60, 50, 15, 40, 30, 6, 2);
    const toolMap: Record<number, { name: string, type: string, params: any }> = {
      1: {name: '10mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 10, fluteLengthMm: 25, flutes: 3}},
      2: {name: '3mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 3, fluteLengthMm: 12, flutes: 3}},
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => toolMap[n]?.name,
      toolType: name => Object.values(toolMap).find(t => t.name == name)?.type,
      toolParams: n => toolMap[n]?.params,
    };
    const s = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '+Z', stockShape: 'box', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const runPlan = async (restMachining?: boolean) => {
      const p = setPlan(s.plan, {
        name: 'Adaptive rest',
        operations: [
          {
            type: 'adaptive', name: 'Rough 10mm', toolNumber: 1, faceIds: [floorFaceId],
            stepdownMm: 3, stepoverPercent: 25, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
          },
          {
            type: 'adaptive', name: 'Rest 3mm', toolNumber: 2, faceIds: [floorFaceId],
            stepdownMm: 2, stepoverPercent: 25, stockToLeaveMm: 0, spindleRpm: 16000, feedMmPerMin: 600,
            ...(restMachining != undefined ? {restMachining} : {}),
          },
        ],
      }, env);
      expect(p.ok).toBe(true);
      if (!p.ok) throw new Error(p.error);
      const out = await generateContourGCode(p.plan, model, new Uint8Array(), undefined, {
        engine: 'native', gougeCheck: true, deviationCheck: true, planCheck: true,
      });
      if (!out.ok) throw new Error(out.error);
      return out;
    };

    const withRest = await runPlan();
    const withoutRest = await runPlan(false);

    const restOp2 = withRest.operations.find(o => o.name == 'Rest 3mm')!;
    const fullOp2 = withoutRest.operations.find(o => o.name == 'Rest 3mm')!;
    const restBody = extractOpBody(withRest.gcode, 'Rest 3mm');
    const fullBody = extractOpBody(withoutRest.gcode, 'Rest 3mm');

    const restSec = parseCycleSeconds(restOp2.cycleTime);
    const fullSec = parseCycleSeconds(fullOp2.cycleTime);
    console.log(
      `[Rest benchmark adaptive 10mm->3mm R2 pocket] rest ON: ${restOp2.moves} moves (${restOp2.cycleTime}, ${restSec}s), helix=${countHelicalMoves(restBody)} | `
      + `rest OFF: ${fullOp2.moves} moves (${fullOp2.cycleTime}, ${fullSec}s), helix=${countHelicalMoves(fullBody)} | `
      + `inTol=${withRest.leftover?.plan?.inTolPercent?.toFixed(1)}% gouge=${withRest.gouge?.volumeMm3}mm³`,
    );

    // Rest ON plunges in open cleared air (0 helical Z-ramp moves), unlike full cut
    expect(countHelicalMoves(restBody)).toBe(0);
    expect(countHelicalMoves(fullBody)).toBeGreaterThan(0);

    // Drastically fewer moves and shorter cycle time with rest machining ON
    expect(restOp2.moves!).toBeLessThan(fullOp2.moves! * 0.5);
    expect(restSec).toBeLessThan(fullSec * 0.5);

    // 0 validator errors, 0 gouge, high in-tolerance % (R2 corners finished cleanly!)
    const ev = evaluateSetup(s.plan.setups[0], model, s.plan.stock);
    const stockBox = stockBoxForSetup(ev);
    const gm = buildModel(withRest.gcode, new Coordinate(0, 0, stockBox.top + 5));
    expect(validateProgram(withRest.gcode, gm, stockBox).filter(i => i.severity == 'error')).toEqual([]);
    expect(withRest.gouge?.ok).toBe(true);
    expect(withRest.gouge?.volumeMm3).toBe(0);
    expect(withRest.leftover?.plan?.inTolPercent).toBeGreaterThanOrEqual(95);
  }, 30_000);

  test('[R159] [R147] top face op (Z=0..-2) lets follow-up adaptive, pocket, and contour skip already-faced upper Z levels', async () => {
    const {model, floorFaceId} = makeFilletedPocketModel(60, 50, 15, 40, 30, 6, 2);
    const toolMap: Record<number, { name: string, type: string, params: any }> = {
      1: {name: '16mm face 4FL', type: 'FACE', params: {type: 'FACE', diameterMm: 16, fluteLengthMm: 20, flutes: 4}},
      2: {name: '6mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 6, fluteLengthMm: 20, flutes: 3}},
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => toolMap[n]?.name,
      toolType: name => Object.values(toolMap).find(t => t.name == name)?.type,
      toolParams: n => toolMap[n]?.params,
    };
    // 2 mm top stock margin with Z0 at stock top: stockTop = 0, modelTop = -2, pocketFloor = -8
    const s = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '+Z', stockShape: 'box', originZ: 'stock-top',
      marginSideMm: 3, marginTopMm: 2, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const runFollowUp = async (followOp: Record<string, unknown>, restMachining?: boolean) => {
      const p = setPlan(s.plan, {
        name: 'Face + follow',
        operations: [
          {
            type: 'face', name: 'Face top', toolNumber: 1,
            stepdownMm: 2, stepoverPercent: 60, spindleRpm: 10000, feedMmPerMin: 1000,
          },
          {
            ...followOp,
            ...(restMachining != undefined ? {restMachining} : {}),
          },
        ],
      }, env);
      expect(p.ok).toBe(true);
      if (!p.ok) throw new Error(p.error);
      const out = await generateContourGCode(p.plan, model, new Uint8Array(), undefined, {engine: 'native', gougeCheck: true});
      if (!out.ok) throw new Error(out.error);
      return out;
    };

    // 1. Face -> Adaptive (depthMm 8 from stockTop=0 -> raw levels -2, -4, -6, -8)
    const adRest = await runFollowUp({
      type: 'adaptive', name: 'Adaptive pocket', toolNumber: 2, faceIds: [floorFaceId],
      depthMm: 8, stepdownMm: 2, stepoverPercent: 25, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
    });
    const adFull = await runFollowUp({
      type: 'adaptive', name: 'Adaptive pocket', toolNumber: 2, faceIds: [floorFaceId],
      depthMm: 8, stepdownMm: 2, stepoverPercent: 25, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
    }, false);
    const adRestZs = cuttingZLevels(extractOpBody(adRest.gcode, 'Adaptive pocket'), 0);
    const adFullZs = cuttingZLevels(extractOpBody(adFull.gcode, 'Adaptive pocket'), 0);
    expect(adFullZs).toContain(-2);
    expect(adRestZs.every(z => z < -2.01)).toBe(true);
    expect(adRestZs).toContain(-8);
    expect(adRest.gouge?.ok).toBe(true);

    // 2. Face -> Pocket (depthMm 8 from stockTop=0 -> raw levels -2, -4, -6, -8)
    const pkRest = await runFollowUp({
      type: 'pocket', name: 'Pocket cut', toolNumber: 2, faceIds: [floorFaceId],
      depthMm: 8, stepdownMm: 2, stepoverPercent: 50, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 800,
    });
    const pkFull = await runFollowUp({
      type: 'pocket', name: 'Pocket cut', toolNumber: 2, faceIds: [floorFaceId],
      depthMm: 8, stepdownMm: 2, stepoverPercent: 50, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 800,
    }, false);
    const pkRestZs = cuttingZLevels(extractOpBody(pkRest.gcode, 'Pocket cut'), 0);
    const pkFullZs = cuttingZLevels(extractOpBody(pkFull.gcode, 'Pocket cut'), 0);
    expect(pkFullZs).toContain(-2);
    expect(pkRestZs.every(z => z < -2.01)).toBe(true);
    expect(pkRestZs).toContain(-8);
    expect(pkRest.gouge?.ok).toBe(true);

    // 3. Face -> Contour (outside from stockTop=0 down to -8, stepdown 2 -> raw levels -2, -4, -6, -8)
    const ctRest = await runFollowUp({
      type: 'contour', name: 'Outer contour', toolNumber: 2, side: 'outside',
      depthMm: 6, stepdownMm: 2, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 600,
    });
    const ctFull = await runFollowUp({
      type: 'contour', name: 'Outer contour', toolNumber: 2, side: 'outside',
      depthMm: 6, stepdownMm: 2, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 600,
    }, false);
    const ctRestZs = cuttingZLevels(extractOpBody(ctRest.gcode, 'Outer contour'), 0);
    const ctFullZs = cuttingZLevels(extractOpBody(ctFull.gcode, 'Outer contour'), 0);
    expect(ctFullZs).toContain(-2);
    expect(ctRestZs.every(z => z < -2.01)).toBe(true);
    expect(ctRestZs).toContain(-8);
    expect(ctRest.gouge?.ok).toBe(true);

    // 4. Face -> Face on 4 mm top margin: Op 1 faces Z = 0..-2, Op 2 faces Z = 0..-4 -> skips Z = -2 and cuts ONLY Z = -4
    const s4 = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '+Z', stockShape: 'box', originZ: 'stock-top',
      marginSideMm: 3, marginTopMm: 4, marginBottomMm: 0,
    }, env);
    expect(s4.ok).toBe(true);
    if (!s4.ok) return;
    const pFace2 = (restMachining?: boolean) => setPlan(s4.plan, {
      name: 'Face rest',
      operations: [
        {type: 'face', name: 'Face 1', toolNumber: 1, depthMm: 2, stepdownMm: 2, stepoverPercent: 60, spindleRpm: 10000, feedMmPerMin: 1000},
        {
          type: 'face', name: 'Face 2', toolNumber: 1, depthMm: 4, stepdownMm: 2, stepoverPercent: 60, spindleRpm: 10000, feedMmPerMin: 1000,
          ...(restMachining != undefined ? {restMachining} : {}),
        },
      ],
    }, env);
    const f2pRest = pFace2();
    const f2pFull = pFace2(false);
    expect(f2pRest.ok && f2pFull.ok).toBe(true);
    if (!f2pRest.ok || !f2pFull.ok) return;
    const face2Rest = await generateContourGCode(f2pRest.plan, model, new Uint8Array(), undefined, {engine: 'native'});
    const face2Full = await generateContourGCode(f2pFull.plan, model, new Uint8Array(), undefined, {engine: 'native'});
    expect(face2Rest.ok && face2Full.ok).toBe(true);
    expect(cuttingZLevels(extractOpBody(face2Rest.gcode, 'Face 2'), 0)).toEqual([-4]);
    expect(cuttingZLevels(extractOpBody(face2Full.gcode, 'Face 2'), 0)).toEqual([-2, -4]);
  }, 30_000);

  test('[R159] [R121] pocket rest machining after 10mm adaptive skips cleared center and cleans R2 corners with 0 gouge', async () => {
    const {model, floorFaceId} = makeFilletedPocketModel(60, 50, 15, 40, 30, 6, 2);
    const toolMap: Record<number, { name: string, type: string, params: any }> = {
      1: {name: '10mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 10, fluteLengthMm: 25, flutes: 3}},
      2: {name: '3mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 3, fluteLengthMm: 12, flutes: 3}},
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => toolMap[n]?.name,
      toolType: name => Object.values(toolMap).find(t => t.name == name)?.type,
      toolParams: n => toolMap[n]?.params,
    };
    const s = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '+Z', stockShape: 'box', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const runPocketRest = async (restMachining?: boolean) => {
      const p = setPlan(s.plan, {
        name: 'Pocket rest',
        operations: [
          {
            type: 'adaptive', name: 'Rough 10mm', toolNumber: 1, faceIds: [floorFaceId],
            stepdownMm: 3, stepoverPercent: 25, stockToLeaveMm: 0.2, spindleRpm: 12000, feedMmPerMin: 800,
          },
          {
            type: 'pocket', name: 'Rest pocket 3mm', toolNumber: 2, faceIds: [floorFaceId],
            stepdownMm: 2, stepoverPercent: 50, stockToLeaveMm: 0, spindleRpm: 16000, feedMmPerMin: 600,
            ...(restMachining != undefined ? {restMachining} : {}),
          },
        ],
      }, env);
      expect(p.ok).toBe(true);
      if (!p.ok) throw new Error(p.error);
      const out = await generateContourGCode(p.plan, model, new Uint8Array(), undefined, {
        engine: 'native', gougeCheck: true, deviationCheck: true, planCheck: true,
      });
      if (!out.ok) throw new Error(out.error);
      return out;
    };

    const withRest = await runPocketRest();
    const withoutRest = await runPocketRest(false);

    const restOp2 = withRest.operations.find(o => o.name == 'Rest pocket 3mm')!;
    const fullOp2 = withoutRest.operations.find(o => o.name == 'Rest pocket 3mm')!;
    const restSec = parseCycleSeconds(restOp2.cycleTime);
    const fullSec = parseCycleSeconds(fullOp2.cycleTime);
    console.log(
      `[Rest benchmark adaptive 10mm -> pocket 3mm R2 pocket] rest ON: ${restOp2.moves} moves (${restOp2.cycleTime}, ${restSec}s) | `
      + `rest OFF: ${fullOp2.moves} moves (${fullOp2.cycleTime}, ${fullSec}s) | `
      + `inTol=${withRest.leftover?.plan?.inTolPercent?.toFixed(1)}% gouge=${withRest.gouge?.volumeMm3}mm³`,
    );

    expect(restOp2.moves!).toBeLessThan(fullOp2.moves! * 0.65);
    expect(restSec).toBeLessThan(fullSec * 0.65);

    const ev = evaluateSetup(s.plan.setups[0], model, s.plan.stock);
    const stockBox = stockBoxForSetup(ev);
    const gm = buildModel(withRest.gcode, new Coordinate(0, 0, stockBox.top + 5));
    expect(validateProgram(withRest.gcode, gm, stockBox).filter(i => i.severity == 'error')).toEqual([]);
    expect(withRest.gouge?.ok).toBe(true);
    expect(withRest.gouge?.volumeMm3).toBe(0);
    expect(withRest.leftover?.plan?.inTolPercent).toBeGreaterThanOrEqual(95);
  }, 30_000);

  test('[R159] [R115] finish contour spring pass (leave=0 after leave=0) still runs its full continuous wall pass', async () => {
    const {model, floorFaceId} = makeFilletedPocketModel(60, 50, 15, 40, 30, 6, 2);
    const toolMap: Record<number, { name: string, type: string, params: any }> = {
      1: {name: '6mm flat 3FL', type: 'FLAT', params: {type: 'FLAT', diameterMm: 6, fluteLengthMm: 20, flutes: 3}},
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => toolMap[n]?.name,
      toolType: name => Object.values(toolMap).find(t => t.name == name)?.type,
      toolParams: n => toolMap[n]?.params,
    };
    const s = setSetupWithStock(emptyPlan(model), {
      name: 'Setup 1', upAxis: '+Z', stockShape: 'box', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
    }, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const p = setPlan(s.plan, {
      name: 'Spring pass',
      operations: [
        {
          type: 'contour', name: 'Finish wall', toolNumber: 1, faceIds: [floorFaceId], side: 'inside',
          stepdownMm: 6, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 500,
        },
        {
          type: 'contour', name: 'Spring pass', toolNumber: 1, faceIds: [floorFaceId], side: 'inside',
          stepdownMm: 6, stockToLeaveMm: 0, spindleRpm: 12000, feedMmPerMin: 500,
        },
      ],
    }, env);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const out = await generateContourGCode(p.plan, model, new Uint8Array(), undefined, {engine: 'native', gougeCheck: true});
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    const op1 = out.operations.find(o => o.name == 'Finish wall')!;
    const op2 = out.operations.find(o => o.name == 'Spring pass')!;
    expect(op2.status).toBe('ok');
    // Spring pass runs the full continuous wall loop at finalZ (-6), matching op1
    expect(op2.moves).toBe(op1.moves);
    expect(cuttingZLevels(extractOpBody(out.gcode, 'Spring pass'), 0)).toContain(-6);
    expect(out.gouge?.ok).toBe(true);

    // Editing Op 1 invalidates Op 2's rest-aware cache key, unless Op 2 sets restMachining: false
    const kBefore = requestKey(p.plan, model, opContextOps(p.plan, p.plan.operations[1]));
    const editedOp1 = {...p.plan, operations: [{...p.plan.operations[0], stepdownMm: 3}, p.plan.operations[1]]};
    const kAfter = requestKey(editedOp1, model, opContextOps(editedOp1, editedOp1.operations[1]));
    expect(kAfter).not.toBe(kBefore);

    const optOutPlan = {...p.plan, operations: [p.plan.operations[0], {...p.plan.operations[1], restMachining: false}]};
    const optOutEdited = {...optOutPlan, operations: [{...optOutPlan.operations[0], stepdownMm: 3}, optOutPlan.operations[1]]};
    expect(requestKey(optOutEdited, model, opContextOps(optOutEdited, optOutEdited.operations[1])))
      .toBe(requestKey(optOutPlan, model, opContextOps(optOutPlan, optOutPlan.operations[1])));
  }, 20_000);

  test('[R159] [R118] Body.STEP embedded Ops 1 (adaptive leave=0) and 2 (undercut slot) pass with zero gouge and accurate cylinder detection', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');

    // Short cylindrical walls (Faces 20-23, R=34.80mm around Y axis) must not tilt/shrink due to 2-normal Float32 noise
    for (const faceId of [20, 21, 22, 23]) {
      const f = model.faces[faceId - 1];
      expect(f.surfaceType).toBe('cylindrical');
      expect(f.radius).toBeCloseTo(34.8, 2);
      expect(Math.hypot(f.center![0], f.center![2])).toBeLessThan(0.01);
    }

    const embedded = readEmbeddedPlan(bytes, model);
    expect(embedded.status).toBe('ok');
    if (embedded.status != 'ok') return;

    // Verify Ops 1 (adaptive, leave=0) + 2 (undercut slot) from the embedded Body.STEP plan
    const twoOpPlan = {...embedded.plan, operations: embedded.plan.operations.slice(0, 2)};
    const sim = await simulatePlanOperations(twoOpPlan, twoOpPlan.operations, model, bytes, {
      gougeCheck: true, deviationCheck: true,
    });
    expect(sim.ok).toBe(true);
    if (!sim.ok) return;

    const op1Gouge = sim.gouge?.operations?.[0];
    const op2Gouge = sim.gouge?.operations?.[1];
    const op1Dev = sim.deviations?.find(d => d.opId == twoOpPlan.operations[0].id);
    const op2Dev = sim.deviations?.find(d => d.opId == twoOpPlan.operations[1].id);
    expect(op1Gouge?.volumeMm3).toBe(0);
    expect(op2Gouge?.volumeMm3).toBe(0);
    expect(op1Dev?.verdict).toBe('pass');
    expect(op2Dev?.verdict).toBe('pass');
    expect(op1Dev?.leftover?.inTolPercent).toBeGreaterThanOrEqual(98);
    expect(op2Dev?.leftover?.inTolPercent).toBeGreaterThanOrEqual(98);
  }, 30_000);

  test('[E107] [R153] Body.STEP embedded Op 1 adaptive has no cutting-load spikes: peak ≤ 1.5 × time-weighted median power, no slower, no gouge', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const embedded = readEmbeddedPlan(bytes, model);
    expect(embedded.status).toBe('ok');
    if (embedded.status != 'ok') return;
    const op = embedded.plan.operations[0];
    expect(op.type).toBe('adaptive');
    const plan = {...embedded.plan, operations: [op]};
    const sim = await simulatePlanOperations(plan, plan.operations, model, bytes, {
      gougeCheck: true, simulate: (m, s) => simulateGrid(m, s, {loads: true}),
    });
    expect(sim.ok).toBe(true);
    if (!sim.ok) return;
    expect(sim.gouge?.operations?.[0]?.volumeMm3).toBe(0);
    const load = sim.stockMesh.load!;
    const cut = sim.gcodeModel.moves.map((_, i) => i).filter(i => load.volume[i] >= 0.5 && load.power[i] > 0);
    cut.sort((a, b) => load.power[a] - load.power[b]);
    const total = cut.reduce((a, i) => a + load.seconds[i], 0);
    let acc = 0;
    let median = 0;
    for (const i of cut) {
      acc += load.seconds[i];
      if (acc >= total / 2) {
        median = load.power[i];
        break;
      }
    }
    const peak = load.power[cut[cut.length - 1]];
    expect(peak / median).toBeLessThanOrEqual(1.5);  // was 4.1 (87 W radial pushes vs 21 W)
    const seconds = estimateJobTime(sim.gcodeModel, {x: 5000, y: 5000, z: 5000}).total;
    expect(seconds).toBeLessThanOrEqual(362 * 1.05);  // 6:02 before the lead-in ramps
  }, 60_000);

  test('[E109] [R118] Body.STEP embedded Ops 1 + 2 undercut slot eliminates concave-corner load spikes, trims air, and passes zero gouge & leftover', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const embedded = readEmbeddedPlan(bytes, model);
    expect(embedded.status).toBe('ok');
    if (embedded.status != 'ok') return;

    const twoOpPlan = {
      ...embedded.plan,
      operations: [
        embedded.plan.operations[0],
        {...embedded.plan.operations[1], cornerPeel: true, restMachining: true},
      ],
    };
    expect(twoOpPlan.operations[1].type).toBe('slot');
    const sim = await simulatePlanOperations(twoOpPlan, twoOpPlan.operations, model, bytes, {
      gougeCheck: true,
      deviationCheck: true,
      simulate: (m, s) => simulateGrid(m, s, {loads: true}),
    });
    expect(sim.ok).toBe(true);
    if (!sim.ok) return;

    // Zero gouge, >= 99% leftover in tolerance, 0 FluidNC validator errors
    expect(sim.gouge?.operations?.[1]?.volumeMm3).toBe(0);
    expect(sim.gouge?.operations?.[1]?.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
    const op2Dev = sim.deviations?.find(d => d.opId == twoOpPlan.operations[1].id);
    expect(op2Dev?.verdict).toBe('pass');
    expect(op2Dev?.leftover?.inTolPercent ?? 0).toBeGreaterThanOrEqual(99);
    const valIssues = validateProgram(sim.gcode, sim.gcodeModel, sim.stockBox);
    expect(valIssues.filter(i => i.severity == 'error')).toEqual([]);

    // Op 2 cutting-load distribution & cycle time
    const load = sim.stockMesh.load!;
    const op2 = sim.gcodeModel.operations[1];
    const op2Cut: number[] = [];
    let op2TotalSec = 0;
    for (let i = op2.startMove; i < op2.endMove; i++) {
      op2TotalSec += load.seconds[i];
      if (load.volume[i] > 0 && load.power[i] > 0) op2Cut.push(i);
    }
    op2Cut.sort((a, b) => load.power[a] - load.power[b]);
    const cutSec = op2Cut.reduce((a, i) => a + load.seconds[i], 0);
    let acc = 0;
    let median = 0;
    for (const i of op2Cut) {
      acc += load.seconds[i];
      if (acc >= cutSec / 2) {
        median = load.power[i];
        break;
      }
    }
    const peakAll = load.power[op2Cut[op2Cut.length - 1]];
    expect(peakAll).toBeLessThanOrEqual(20);             // was 51.6 W before concave-corner peeling & Z balancing
    expect(peakAll / median).toBeLessThanOrEqual(2.2);   // was 10.1x (51.6 W vs 5.1 W)
    expect(op2TotalSec).toBeLessThanOrEqual(240);        // was 272.2 s before IPW open-air trimming & fast-linking
  }, 60_000);
});
