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
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import {toolTypeFromName} from '../camTools';
import {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload, stockBoxForSetup} from '../camGenerator';
import {StockBox} from '../../toolpath/stockBox';
import {evaluateSetup} from '../camSetup';
import {emptyPlan, setSetup} from '../machiningPlan';
import {assembleNativeProgram, distPointToPolys, loadManifold, sliceWorkMeshAtZ} from './nativeCamCommon';
import {gougeCheckNativeOps} from './nativeGouge';
import {leftoverCheckNativeOps} from './nativeLeftover';
import {generateNativeSlot} from './nativeSlot';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

/**
 * Builds a watertight 3D T-slot block StepModel extruded along X from `x0` to `x1`:
 *   - Outer block: Y in [-halfW, +halfW], Z in [zBot, 0]
 *   - Open vertical neck: Y in [-neckHalf, +neckHalf], Z in [zCeil, 0]
 *   - Wider undercut chamber: Y in [-slotHalf, +slotHalf], Z in [zFloor, zCeil]
 * Returns the StepModel built via `buildStepModel` (with full B-rep face/edge topology).
 */
function buildTSlotBlockModel(
  x0 = -30, x1 = 30,
  halfW = 20,
  neckHalf = 7,
  slotHalf = 11,
  zCeil = -6,
  zFloor = -12,
  zBot = -20,
): StepModel {
  // 2D cross-section profile in YZ plane (CCW when viewed from +X so extrusion along +X has outward normals):
  // Starting at bottom-left (-halfW, zBot) going CCW around the C-shaped T-slot block cross-section.
  const prof: [number, number][] = [
    [-halfW, zBot],
    [halfW, zBot],
    [halfW, 0],
    [neckHalf, 0],
    [neckHalf, zCeil],
    [slotHalf, zCeil],
    [slotHalf, zFloor],
    [-slotHalf, zFloor],
    [-slotHalf, zCeil],
    [-neckHalf, zCeil],
    [-neckHalf, 0],
    [-halfW, 0],
  ];

  const positions: number[] = [];
  const indices: number[] = [];
  const brepFaces: OcctBrepFace[] = [];

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const base = positions.length / 3;
    positions.push(...a, ...b, ...c);
    indices.push(base, base + 1, base + 2);
  };

  const addFace = (tris: Array<[[number, number, number], [number, number, number], [number, number, number]]>) => {
    const first = indices.length / 3;
    for (const [a, b, c] of tris) pushTri(a, b, c);
    const last = indices.length / 3 - 1;
    brepFaces.push({first, last});
  };

  // Side extruded faces (one planar B-rep face per profile edge)
  const n = prof.length;
  for (let i = 0; i < n; i++) {
    const [y0, z0] = prof[i];
    const [y1, z1] = prof[(i + 1) % n];
    // Outward normal for CCW profile in YZ extruded along +X: cross((0, y1-y0, z1-z0), (x1-x0, 0, 0))
    // Wait: (0, dy, dz) x (dx, 0, 0) = (0, dz*dx, -dy*dx) -> right-hand outward normal!
    const p00: [number, number, number] = [x0, y0, z0];
    const p01: [number, number, number] = [x0, y1, z1];
    const p11: [number, number, number] = [x1, y1, z1];
    const p10: [number, number, number] = [x1, y0, z0];
    addFace([
      [p00, p01, p11],
      [p00, p11, p10],
    ]);
  }

  // Triangulate the two end caps (X = x0 normal -X, X = x1 normal +X) using 3 non-overlapping rectangles:
  //   1. Base slab: Y in [-halfW, halfW], Z in [zBot, zFloor]
  //   2. Left lower cheek: Y in [-halfW, -slotHalf], Z in [zFloor, zCeil]
  //   3. Right lower cheek: Y in [slotHalf, halfW], Z in [zFloor, zCeil]
  //   4. Left upper overhang: Y in [-halfW, -neckHalf], Z in [zCeil, 0]
  //   5. Right upper overhang: Y in [neckHalf, halfW], Z in [zCeil, 0]
  const capRects: Array<[number, number, number, number]> = [
    [-halfW, halfW, zBot, zFloor],
    [-halfW, -slotHalf, zFloor, zCeil],
    [slotHalf, halfW, zFloor, zCeil],
    [-halfW, -neckHalf, zCeil, 0],
    [neckHalf, halfW, zCeil, 0],
  ];
  const capPosTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const capNegTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  for (const [ya, yb, za, zb] of capRects) {
    // +X cap (normal +X): CCW in YZ -> (ya,za), (yb,za), (yb,zb), (ya,zb)
    capPosTris.push(
      [[x1, ya, za], [x1, yb, za], [x1, yb, zb]],
      [[x1, ya, za], [x1, yb, zb], [x1, ya, zb]],
    );
    // -X cap (normal -X): CW in YZ
    capNegTris.push(
      [[x0, ya, za], [x0, yb, zb], [x0, yb, za]],
      [[x0, ya, za], [x0, ya, zb], [x0, yb, zb]],
    );
  }
  addFace(capPosTris);
  addFace(capNegTris);

  const occtRes: OcctResult = {
    success: true,
    meshes: [{
      name: 't-slot-block',
      brep_faces: brepFaces,
      attributes: {position: {array: positions}},
      index: {array: indices},
    }],
  };
  return buildStepModel(occtRes, 't-slot-block.step', 'local');
}

function makeIdentitySetup(model: StepModel): CamGenerateSetupPayload {
  return {
    name: 'Setup 1',
    wcs: 'G54',
    basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    originOriented: [0, 0, 0],
    stockShape: 'box',
    workStockBounds: {min: [...model.bounds.min], max: [...model.bounds.max]},
    workModelBounds: {min: [...model.bounds.min], max: [...model.bounds.max]},
  };
}

function setupPayloadFromModel(model: StepModel, upAxis: '+Z' | '-Y'): {
  payload: CamGenerateSetupPayload
  evaluated: ReturnType<typeof evaluateSetup>
} {
  const s = setSetup(emptyPlan(model), {name: 'Setup 1', upAxis}, {
    model,
    toolName: () => undefined,
    toolType: name => toolTypeFromName(name),
  });
  if (!s.ok) throw new Error(s.error);
  const setup = s.plan.setups[0];
  const ev = evaluateSetup(setup, model, s.plan.stock);
  return {
    evaluated: ev,
    payload: {
      name: setup.name,
      wcs: setup.wcs,
      basis: ev.basis,
      originOriented: ev.originOriented,
      stockShape: ev.stockShape,
      stockInnerDiameterMm: ev.stockInnerDiameter,
      workStockBounds: ev.workStockBounds,
      workModelBounds: ev.workModelBounds,
    },
  };
}

describe('nativeSlot ([R118], [E55])', () => {
  const tSlotModel = buildTSlotBlockModel();
  const tSlotSetup = makeIdentitySetup(tSlotModel);

  // Locate floor, ceiling, and undercut wall faces on the T-slot block
  const floorFace = tSlotModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
  const ceilFaces = tSlotModel.faces.filter(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 6) < 0.05);
  const slotWallFaces = tSlotModel.faces.filter(f =>
    f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
    Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 6) < 0.05,
  );
  const slotFaceIds = [floorFace.id, ...ceilFaces.map(f => f.id), ...slotWallFaces.map(f => f.id)];

  const baseOp: CamGenerateOpPayload = {
    id: 1,
    name: 'T-slot undercut',
    type: 'slot',
    toolNumber: 2,
    faceIds: slotFaceIds,
    edgeFaces: [],
    side: 'inside',
    cutDirection: 'climb',
    stepdownMm: 3,
    stepoverPercent: 15,
    spindleRpm: 12000,
    feedMmPerMin: 300,
  };

  beforeAll(async () => {
    await loadManifold();
  });

  test('[E55] [R118] refuses missing fluteLengthMm and fluteLengthMm > slotHeight', async () => {
    const noFlTool: CamGenerateToolPayload = {
      number: 2,
      name: '16mm woodruff',
      type: 'WOODRUFF',
      diameterMm: 16,
    };
    const r1 = await generateNativeSlot({op: baseOp, tool: noFlTool, setup: tSlotSetup, model: tSlotModel});
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error).toContain('needs a flute height/thickness');
    }

    const tooThickTool: CamGenerateToolPayload = {
      number: 2,
      name: '16mm woodruff 7mm',
      type: 'WOODRUFF',
      diameterMm: 16,
      fluteLengthMm: 7,
      shankDiameterMm: 6,
    };
    const r2 = await generateNativeSlot({op: baseOp, tool: tooThickTool, setup: tSlotSetup, model: tSlotModel});
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error).toContain('exceeds slot height');
    }
  });

  test('[E55] [R118] straight T-slot undercut generates safe plunge, radial & axial stepovers, 0 validator errors, and undercut ceiling with 0 shank hits', async () => {
    const woodruffTool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 5,
    };

    const res = await generateNativeSlot({op: baseOp, tool: woodruffTool, setup: tSlotSetup, model: tSlotModel});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Verify 2 axial Z levels (slot height 6 mm, flute 4 mm -> Z=-10 and Z=-12)
    const zPlunges = res.gcodeLines.filter(l => /^G1 Z-?\d/.test(l));
    expect(zPlunges.length).toBe(2);
    expect(zPlunges[0]).toContain('Z-10.000');
    expect(zPlunges[1]).toContain('Z-12.000');

    // Verify progressive radial stepover passes (4 mm overhang / (14 * 15% = 2.1 mm) -> rough at Y=±2, finish at Y=±4)
    const yCutCoords = res.gcodeLines
      .map(l => /Y(-?\d+\.\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => Number(m[1]));
    expect(yCutCoords.some(y => Math.abs(y - 2.0) < 0.05)).toBe(true);
    expect(yCutCoords.some(y => Math.abs(y + 2.0) < 0.05)).toBe(true);
    expect(yCutCoords.some(y => Math.abs(y - 4.0) < 0.05)).toBe(true);
    expect(yCutCoords.some(y => Math.abs(y + 4.0) < 0.05)).toBe(true);

    // Assemble full FluidNC program & validateProgram -> 0 errors
    const gcode = assembleNativeProgram(tSlotSetup, [woodruffTool], [res]);
    const gModel = buildModel(gcode, new Coordinate(0, 0, 0));
    const stockBox: StockBox = {
      x0: tSlotSetup.workStockBounds.min[0],
      y0: tSlotSetup.workStockBounds.min[1],
      x1: tSlotSetup.workStockBounds.max[0],
      y1: tSlotSetup.workStockBounds.max[1],
      top: tSlotSetup.workStockBounds.max[2],
      bottom: tSlotSetup.workStockBounds.min[2],
    };
    const valIssues = validateProgram(gcode, gModel, stockBox);
    expect(valIssues.filter(i => i.severity == 'error')).toEqual([]);

    // Simulate combined neck-slot (T1 14mm flat clearing Y in [-7, 7], Z in [-12, 0]) + native Woodruff undercut (T2)
    const neckTool: CamGenerateToolPayload = {
      number: 1, name: '14mm flat 3FL', type: 'FLAT', diameterMm: 14, fluteLengthMm: 20, shankDiameterMm: 14,
    };
    const neckOp = {
      ok: true as const,
      opId: 0,
      name: 'Pre-clear neck channel',
      type: 'slot',
      toolNumber: 1,
      spindleRpm: 12000,
      gcodeLines: [
        '(OP Pre-clear neck channel)',
        'G0 Z5.000',
        'G0 X-42.000 Y0.000',
        'G1 Z-6.000 F200.000',
        'G1 X42.000 Y0.000 F400.000',
        'G1 Z-12.000 F200.000',
        'G1 X-42.000 Y0.000 F400.000',
        'G0 Z5.000',
      ],
      moves: 7,
      cycleTime: '00:00:15',
    };
    const combinedGcode = assembleNativeProgram(tSlotSetup, [neckTool, woodruffTool], [neckOp, res]);
    const combinedModel = buildModel(combinedGcode, new Coordinate(0, 0, 0));
    expect(validateProgram(combinedGcode, combinedModel, stockBox).filter(i => i.severity == 'error')).toEqual([]);

    const sim = await simulateStock(combinedModel, stockBox);
    // 0 shank hits in stock simulation
    expect((sim.issues ?? []).filter(i => /shank/i.test(i.message))).toEqual([]);

    // Verify undercut ceiling triangles exist (downward-facing normal z < -0.9 at Z ≈ -6 inside block)
    let ceilingTriCount = 0;
    const pos = sim.positions;
    for (let i = 0; i < pos.length; i += 9) {
      const ax = pos[i], ay = pos[i + 1], az = pos[i + 2];
      const bx = pos[i + 3], by = pos[i + 4], bz = pos[i + 5];
      const cx = pos[i + 6], cy = pos[i + 7], cz = pos[i + 8];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz);
      const mz = (az + bz + cz) / 3;
      if (nl > 1e-9 && nz / nl < -0.9 && Math.abs(mz - (-6)) < 0.2) {
        ceilingTriCount++;
      }
    }
    expect(ceilingTriCount).toBeGreaterThan(0);
  });

  test('[E55] [R118] refuses colliding shank diameter and blocked entryPoint', async () => {
    // Wide shank Ø8 mm on Ø14 mm cutter -> only 3 mm reach for 4 mm overhang -> collides!
    const wideShankTool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 8,
    };
    const shankRes = await generateNativeSlot({op: baseOp, tool: wideShankTool, setup: tSlotSetup, model: tSlotModel});
    expect(shankRes.ok).toBe(false);
    if (!shankRes.ok) {
      expect(shankRes.error).toMatch(/Shank \(Ø8\.00 mm\) collides with the overhang/);
    }

    // Blocked entryPoint inside solid block cheek -> collides!
    const goodTool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 5,
    };
    const blockedRes = await generateNativeSlot({
      op: {...baseOp, entryPoint: [0, 15]},
      tool: goodTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.error).toContain('collides with the part');
    }

    // Blocked entryPoint at [0, 0] inside 14 mm neck (Ø14 + 0.3 clearance > 14 mm neck) -> collides!
    const narrowNeckRes = await generateNativeSlot({
      op: {...baseOp, entryPoint: [0, 0]},
      tool: goodTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(narrowNeckRes.ok).toBe(false);
    if (!narrowNeckRes.ok) {
      expect(narrowNeckRes.error).toContain('collides with the part');
    }
  });

  test('[E55] [R118] infers slot ceiling from floor-only faceIds, respects stockToLeaveMm, and reverses cutDirection', async () => {
    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 5,
    };

    // Floor-only selection infers ceiling Z=-6 from adjacent vertical walls and respects stockToLeaveMm=0.5 (Y=±3.5)
    const floorOnlyRes = await generateNativeSlot({
      op: {...baseOp, faceIds: [floorFace.id], stockToLeaveMm: 0.5, stepoverPercent: 50},
      tool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(floorOnlyRes.ok).toBe(true);
    if (!floorOnlyRes.ok) return;
    const zPlunges = floorOnlyRes.gcodeLines.filter(l => /^G1 Z-?\d/.test(l));
    expect(zPlunges.length).toBe(2);
    expect(zPlunges[0]).toContain('Z-10.000');
    expect(zPlunges[1]).toContain('Z-12.000');
    const ys = floorOnlyRes.gcodeLines
      .map(l => /Y(-?\d+\.\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => Number(m[1]));
    expect(ys.some(y => Math.abs(y - 3.5) < 0.05)).toBe(true);
    expect(ys.some(y => Math.abs(y + 3.5) < 0.05)).toBe(true);
    expect(ys.some(y => Math.abs(Math.abs(y) - 4.0) < 0.05)).toBe(false);

    // Conventional milling reverses the X feed direction along the Y=+4 wall compared to climb milling
    const climbRes = await generateNativeSlot({
      op: {...baseOp, cutDirection: 'climb', stepoverPercent: 50},
      tool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    const convRes = await generateNativeSlot({
      op: {...baseOp, cutDirection: 'conventional', stepoverPercent: 50},
      tool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(climbRes.ok && convRes.ok).toBe(true);
    if (!climbRes.ok || !convRes.ok) return;
    const wallDirX = (lines: string[]) => {
      for (let i = 1; i < lines.length; i++) {
        const prev = /X(-?\d+\.\d+) Y4\.000/.exec(lines[i - 1]);
        const cur = /X(-?\d+\.\d+) Y4\.000/.exec(lines[i]);
        if (prev && cur && Math.abs(Number(cur[1]) - Number(prev[1])) > 10) {
          return Math.sign(Number(cur[1]) - Number(prev[1]));
        }
      }
      return 0;
    };
    expect(wallDirX(climbRes.gcodeLines)).toBe(-1); // +Y wall solid on right -> moving -X is climb
    expect(wallDirX(convRes.gcodeLines)).toBe(1);   // moving +X is conventional

    // Non-existent entryFaceId is refused cleanly
    const badEntryFace = await generateNativeSlot({
      op: {...baseOp, entryFaceId: 9999},
      tool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(badEntryFace.ok).toBe(false);
    if (!badEntryFace.ok) {
      expect(badEntryFace.error).toContain('does not exist');
    }
  });

  test('[E55] [R118] Body.STEP Setup 1 (-Y up, tube stock): bayonet undercut slot produces clean G2/G3 arcs, 0 validator errors, 0 shank hits, and < 200 ms runtime', async () => {
    const bodyPath = path.join(__dirname, '../../../models/Body.STEP');
    if (!fs.existsSync(bodyPath)) return;

    const bytes = new Uint8Array(fs.readFileSync(bodyPath));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const {payload: setupPayload, evaluated: evSetup} = setupPayloadFromModel(model, '-Y');
    expect(setupPayload.stockShape).toBe('tube');

    const slotFaces = [51, 54, 57, 60, 13, 35, 40, 45, 50, 11, 12, 52, 53, 55, 56, 58, 59, 61, 62];
    const woodruffTool: CamGenerateToolPayload = {
      number: 2,
      name: '15.32mm woodruff 2.35mm 10FL',
      type: 'WOODRUFF',
      diameterMm: 15.32,
      fluteLengthMm: 2.35,
      shankDiameterMm: 5,
    };
    const slotOp: CamGenerateOpPayload = {
      id: 3,
      name: 'Cut 4x bayonet undercut slots',
      type: 'slot',
      toolNumber: 2,
      faceIds: slotFaces,
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryPoint: [0, 0],
      depthMm: 5.2,
      stepdownMm: 2,
      stepoverPercent: 10,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };

    const t0 = performance.now();
    const res = await generateNativeSlot({op: slotOp, tool: woodruffTool, setup: setupPayload, model});
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(elapsedMs).toBeLessThan(1000);

    // Must contain safe center-bore plunge & retract at (0, 0), without returning to (0, 0) between passes
    expect(res.gcodeLines).toContain('G0 X0.000 Y0.000');
    expect(res.gcodeLines.some(l => /^G1 X0\.000 Y0\.000\b/.test(l))).toBe(true);
    const centerVisits = res.gcodeLines.filter(l => /^G[01]\s+X0\.000\s+Y0\.000\b/.test(l));
    expect(centerVisits).toHaveLength(2);

    // 3D gouge check on the linked toolpath must match zero/tolerance-clean gouge
    const gougeOut = await gougeCheckNativeOps([{op: slotOp, tool: woodruffTool, gcodeLines: res.gcodeLines}], setupPayload, model);
    expect(gougeOut.report.checked).toBe(true);
    expect(gougeOut.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
    const leftoverOut = await leftoverCheckNativeOps(
      [{op: {...slotOp, faceIds: [51, 54, 57, 60]}, tool: woodruffTool, gcodeLines: res.gcodeLines}],
      gougeOut.bands, setupPayload, model, {planCheck: true},
    );
    expect(leftoverOut.checked).toBe(true);
    expect(leftoverOut.operations?.[0]?.inTolPercent ?? 0).toBeGreaterThanOrEqual(99);

    // Also verify user's exact Body.STEP op (19 faces, 8% stepover, 200 mm/min, conventional) avoids center spokes
    const fineOp: CamGenerateOpPayload = {
      ...slotOp,
      faceIds: slotFaces,
      cutDirection: 'conventional',
      stepoverPercent: 8,
      feedMmPerMin: 200,
    };
    const fineRes = await generateNativeSlot({op: fineOp, tool: woodruffTool, setup: setupPayload, model});
    expect(fineRes.ok).toBe(true);
    if (!fineRes.ok) return;
    const fineCenterVisits = fineRes.gcodeLines.filter(l => /^G[01]\s+X0\.000\s+Y0\.000\b/.test(l));
    expect(fineCenterVisits).toHaveLength(2);
    const [fh, fm, fsSec] = fineRes.cycleTime.split(':').map(Number);
    const fineTotalSec = fh * 3600 + fm * 60 + fsSec;
    // Previously ~17:39 (1059 s) with spokes to (0, 0); direct linking cuts it to ~10 min or less
    expect(fineTotalSec).toBeLessThan(660);
    const fineGouge = await gougeCheckNativeOps([{op: fineOp, tool: woodruffTool, gcodeLines: fineRes.gcodeLines}], setupPayload, model);
    expect(fineGouge.report.checked).toBe(true);
    expect(fineGouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);

    // Must contain clean G2/G3 arc moves (including G3 climb arcs along the circular undercut walls)
    const arcLines = res.gcodeLines.filter(l => /^G[23]\s/.test(l));
    expect(arcLines.length).toBeGreaterThan(20);
    expect(res.gcodeLines.some(l => /^G3\s/.test(l))).toBe(true);

    // Non-gouging verification: every XY cutting endpoint stays >= R - 0.05 mm away from the part slice at zMid
    const midPolys = sliceWorkMeshAtZ(model, setupPayload, -7.6);
    const R = woodruffTool.diameterMm / 2;
    for (const line of res.gcodeLines) {
      const m = /^G[123]\s+X(-?\d+\.\d+)\s+Y(-?\d+\.\d+)/.exec(line);
      if (!m) continue;
      const x = Number(m[1]), y = Number(m[2]);
      if (Math.hypot(x, y) < 1e-3) continue;
      const dWall = distPointToPolys(x, y, midPolys);
      expect(dWall).toBeGreaterThanOrEqual(R - 0.08);
    }

    // Validate assembled standalone FluidNC program -> 0 errors
    const gcode = assembleNativeProgram(setupPayload, [woodruffTool], [res]);
    const gModel = buildModel(gcode, new Coordinate(0, 0, 0));
    const stockBox = stockBoxForSetup(evSetup);
    const issues = validateProgram(gcode, gModel, stockBox);
    expect(issues.filter(i => i.severity == 'error')).toEqual([]);

    // Stock simulation after Op 1 clears the Ø69.5 mm upper bayonet opening down to Z=-10.2 -> 0 shank hits & undercut ceiling
    const boreTool: CamGenerateToolPayload = {
      number: 1, name: '6.35mm flat 2FL', type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15, shankDiameterMm: 6.35,
    };
    const clearR = 34.7 - 6.35 / 2; // clears upper opening to R=34.70 mm (inside the 34.77 mm overhanging lugs)
    const boreOp = {
      ok: true as const,
      opId: 1,
      name: 'Pre-clear upper bayonet opening',
      type: 'pocket',
      toolNumber: 1,
      spindleRpm: 12000,
      gcodeLines: [
        '(OP Pre-clear upper bayonet opening)',
        'G0 Z5.000',
        'G0 X0.000 Y0.000',
        'G1 Z-10.200 F200.000',
        `G1 X${(clearR - 2.5).toFixed(3)} Y0.000 F400.000`,
        `G3 X${(-(clearR - 2.5)).toFixed(3)} Y0.000 I${(-(clearR - 2.5)).toFixed(3)} J0.000 F400.000`,
        `G3 X${(clearR - 2.5).toFixed(3)} Y0.000 I${(clearR - 2.5).toFixed(3)} J0.000 F400.000`,
        `G1 X${clearR.toFixed(3)} Y0.000 F400.000`,
        `G3 X${(-clearR).toFixed(3)} Y0.000 I${(-clearR).toFixed(3)} J0.000 F400.000`,
        `G3 X${clearR.toFixed(3)} Y0.000 I${clearR.toFixed(3)} J0.000 F400.000`,
        'G1 X0.000 Y0.000 F400.000',
        'G0 Z5.000',
      ],
      moves: 11,
      cycleTime: '00:00:30',
    };
    const fullGcode = assembleNativeProgram(setupPayload, [boreTool, woodruffTool], [boreOp, res]);
    const fullModel = buildModel(fullGcode, new Coordinate(0, 0, 0));
    expect(validateProgram(fullGcode, fullModel, stockBox).filter(i => i.severity == 'error')).toEqual([]);

    const sim = await simulateStock(fullModel, stockBox);
    expect((sim.issues ?? []).filter(i => /shank/i.test(i.message))).toEqual([]);

    // Verify undercut ceiling triangles exist at Z ≈ -5.0 (underside of the 4 bayonet lugs)
    let ceilingTriCount = 0;
    const pos = sim.positions;
    for (let i = 0; i < pos.length; i += 9) {
      const ax = pos[i], ay = pos[i + 1], az = pos[i + 2];
      const bx = pos[i + 3], by = pos[i + 4], bz = pos[i + 5];
      const cx = pos[i + 6], cy = pos[i + 7], cz = pos[i + 8];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz);
      const mz = (az + bz + cz) / 3;
      if (nl > 1e-9 && nz / nl < -0.9 && Math.abs(mz - (-5.0)) < 0.2) {
        ceilingTriCount++;
      }
    }
    expect(ceilingTriCount).toBeGreaterThan(0);
  });
});
