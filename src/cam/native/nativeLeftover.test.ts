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

import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {deviationVerdict, planDeviation} from '../camDeviation';
import {buildContourRequests} from '../camGenerator';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {emptyPlan, PlanEnvironment, setPlan, setSetup, setStock} from '../machiningPlan';
import {generateNativeOp} from './nativeCamEngine';
import {leftoverCheckNativeOps, withLeftoverContext} from './nativeLeftover';
import {buildOpSweptBands} from './nativeSweep';
import type {NativeVerifyOp, SweptBand} from './nativeVerifyTypes';

type P3 = [number, number, number];

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[P3, P3, P3]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.indices.push(base, base + 1, base + 2);
    }
    this.faces.push({first, last: this.indices.length / 3 - 1});
    return this.faces.length;
  }

  addQuadFace(a: P3, b: P3, c: P3, d: P3): number {
    return this.addFace([[a, b, c], [a, c, d]]);
  }

  build(name: string): StepModel {
    const res: OcctResult = {
      success: true,
      meshes: [{
        name,
        brep_faces: this.faces,
        attributes: {position: {array: new Float32Array(this.positions)}},
        index: {array: new Uint32Array(this.indices)},
      }],
    };
    return buildStepModel(res, `${name}.step`, 'local');
  }
}

/** Solid rectangular block centred on XY with top at Z=0 and bottom at Z=-H. */
function makeBox(L: number, W: number, H: number) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const p = (x: number, y: number, z: number): P3 => [x, y, z];
  const bottomFaceId = b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  const wallFaceIds = [
    b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0)),
    b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0)),
    b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0)),
    b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0)),
  ];
  const topFaceId = b.addQuadFace(p(-hx, -hy, 0), p(hx, -hy, 0), p(hx, hy, 0), p(-hx, hy, 0));
  return {model: b.build('box'), topFaceId, bottomFaceId, wallFaceIds};
}

/** Block with a centred blind circular pocket/bore of diameter `dia` and depth `depth`. */
function makeBlockWithCircularPocket(L: number, W: number, H: number, dia: number, depth: number, segs = 64) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = dia / 2;
  const p = (x: number, y: number, z: number): P3 => [x, y, z];
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
  const top: Array<[P3, P3, P3]> = [], floor: Array<[P3, P3, P3]> = [], wall: Array<[P3, P3, P3]> = [];
  const ring = (i: number, z: number): P3 => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const toRect = (a: number): P3 => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? (dx > 0 ? hx : -hx) / dx : 1e9;
    const ty = Math.abs(dy) > 1e-9 ? (dy > 0 ? hy : -hy) / dy : 1e9;
    const t = Math.min(tx, ty);
    return [t * dx, t * dy, 0];
  };
  for (let i = 0; i < segs; i++) {
    const a0 = (2 * Math.PI * i) / segs, a1 = (2 * Math.PI * (i + 1)) / segs;
    const i0 = ring(i, 0), i1 = ring(i + 1, 0), f0 = ring(i, -depth), f1 = ring(i + 1, -depth);
    const o0 = toRect(a0), o1 = toRect(a1);
    top.push([i0, o0, o1], [i0, o1, i1]);
    floor.push([[0, 0, -depth], f0, f1]);
    wall.push([f0, i0, i1], [f0, i1, f1]);
  }
  const topFaceId = b.addFace(top);
  const floorFaceId = b.addFace(floor);
  const wallFaceId = b.addFace(wall);
  return {model: b.build('circular-pocket'), topFaceId, floorFaceId, wallFaceId};
}

/** Block with a centred circular through-hole of diameter `dia`. */
function makeBlockWithThroughHole(L: number, W: number, H: number, dia: number, segs = 64) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = dia / 2;
  const p = (x: number, y: number, z: number): P3 => [x, y, z];
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
  const top: Array<[P3, P3, P3]> = [], bot: Array<[P3, P3, P3]> = [], wall: Array<[P3, P3, P3]> = [];
  const ring = (i: number, z: number): P3 => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const toRect = (a: number, z: number): P3 => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? (dx > 0 ? hx : -hx) / dx : 1e9;
    const ty = Math.abs(dy) > 1e-9 ? (dy > 0 ? hy : -hy) / dy : 1e9;
    const t = Math.min(tx, ty);
    return [t * dx, t * dy, z];
  };
  for (let i = 0; i < segs; i++) {
    const a0 = (2 * Math.PI * i) / segs, a1 = (2 * Math.PI * (i + 1)) / segs;
    const t0 = ring(i, 0), t1 = ring(i + 1, 0), b0 = ring(i, -H), b1 = ring(i + 1, -H);
    const ot0 = toRect(a0, 0), ot1 = toRect(a1, 0);
    const ob0 = toRect(a0, -H), ob1 = toRect(a1, -H);
    top.push([t0, ot0, ot1], [t0, ot1, t1]);
    bot.push([b0, ob1, ob0], [b0, b1, ob1]);
    wall.push([b0, t0, t1], [b0, t1, b1]);
  }
  const topFaceId = b.addFace(top);
  b.addFace(bot);
  const wallFaceId = b.addFace(wall);
  return {model: b.build('through-hole'), topFaceId, wallFaceId};
}

/** Block with a centred sharp-cornered rectangular pocket of size `px × py` and depth `depth`. */
function makeBlockWithRectPocket(L: number, W: number, H: number, px: number, py: number, depth: number) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, rx = px / 2, ry = py / 2;
  const p = (x: number, y: number, z: number): P3 => [x, y, z];
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
  // Top face split into 4 quads around the rectangular opening (shared vertices with pocket walls)
  const topTris: Array<[P3, P3, P3]> = [
    [p(-hx, -hy, 0), p(hx, -hy, 0), p(rx, -ry, 0)], [p(-hx, -hy, 0), p(rx, -ry, 0), p(-rx, -ry, 0)],
    [p(hx, -hy, 0), p(hx, hy, 0), p(rx, ry, 0)], [p(hx, -hy, 0), p(rx, ry, 0), p(rx, -ry, 0)],
    [p(hx, hy, 0), p(-hx, hy, 0), p(-rx, ry, 0)], [p(hx, hy, 0), p(-rx, ry, 0), p(rx, ry, 0)],
    [p(-hx, hy, 0), p(-hx, -hy, 0), p(-rx, -ry, 0)], [p(-hx, hy, 0), p(-rx, -ry, 0), p(-rx, ry, 0)],
  ];
  const topFaceId = b.addFace(topTris);
  const floorFaceId = b.addQuadFace(p(-rx, -ry, -depth), p(rx, -ry, -depth), p(rx, ry, -depth), p(-rx, ry, -depth));
  // Pocket walls with inward-pointing normals
  const pocketWallIds = [
    b.addQuadFace(p(-rx, -ry, -depth), p(-rx, -ry, 0), p(rx, -ry, 0), p(rx, -ry, -depth)),
    b.addQuadFace(p(rx, -ry, -depth), p(rx, -ry, 0), p(rx, ry, 0), p(rx, ry, -depth)),
    b.addQuadFace(p(rx, ry, -depth), p(rx, ry, 0), p(-rx, ry, 0), p(-rx, ry, -depth)),
    b.addQuadFace(p(-rx, ry, -depth), p(-rx, ry, 0), p(-rx, -ry, 0), p(-rx, -ry, -depth)),
  ];
  return {model: b.build('rect-pocket'), topFaceId, floorFaceId, pocketWallIds};
}

function setupFromModel(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): CamGenerateSetupPayload {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, {...stockOpts});
  const ev = evaluateSetup(setup, model, stock);
  return {
    name: setup.name, wcs: setup.wcs, basis: ev.basis, originOriented: ev.originOriented,
    stockShape: stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
  };
}

function flatTool(diameterMm = 6, number = 1): CamGenerateToolPayload {
  return {number, name: `${diameterMm}mm flat 3FL`, type: 'FLAT', diameterMm, fluteLengthMm: Math.max(18, diameterMm * 3), shankDiameterMm: diameterMm, flutes: 3};
}

function drillTool(diameterMm = 6, number = 2, type: 'DRILL' | 'SPOT_DRILL' = 'DRILL', tipAngleDeg = type == 'DRILL' ? 118 : 90): CamGenerateToolPayload {
  return {number, name: `${diameterMm}mm ${type.toLowerCase()}`, type, diameterMm, fluteLengthMm: Math.max(20, diameterMm * 4), shankDiameterMm: diameterMm, tipAngleDeg, flutes: 2};
}

function opPayload(o: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {id: 1, name: 'Op', type: 'pocket', toolNumber: 1, faceIds: [], edgeFaces: [], side: 'inside', cutDirection: 'climb', ...o};
}

async function runNativeOp(
  op: CamGenerateOpPayload,
  tool: CamGenerateToolPayload,
  setup: CamGenerateSetupPayload,
  model: StepModel,
  contextOnly = false,
) {
  const res = await generateNativeOp({op, tool, setup, model});
  if (!res.ok) throw new Error(res.error);
  const vop: NativeVerifyOp = {op, tool, gcodeLines: res.gcodeLines, verify: res.verify, ...(contextOnly ? {contextOnly} : {})};
  const bands = await buildOpSweptBands(vop, setup, model);
  return {res, vop, bands};
}

const BODY_STEP = path.resolve(__dirname, '../../../models/Body.STEP');

describe('nativeLeftover', () => {
  test('[R126] [R128] pocket with stockToLeaveMm = 0 and 0.5 verifies walls and floor accurately', async () => {
    const {model, floorFaceId, wallFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const setup = setupFromModel(model);
    const tool = flatTool(6);

    // Zero stock to leave: both wall and floor ~100% in tolerance, maxMm near 0
    const r0 = await runNativeOp(opPayload({id: 1, name: 'Pocket 0', faceIds: [floorFaceId], stockToLeaveMm: 0}), tool, setup, model);
    const rep0 = await leftoverCheckNativeOps([r0.vop], new Map([[1, r0.bands]]), setup, model, {planCheck: true});
    expect(rep0.checked).toBe(true);
    const op0 = rep0.operations![0];
    expect(op0).toMatchObject({checked: true, faceCount: 2, stockToLeaveMm: 0});
    expect(op0.inTolPercent).toBeGreaterThanOrEqual(99);
    expect(op0.overPercent).toBe(0);
    expect(op0.underPercent).toBe(0);
    expect(op0.maxMm).toBeLessThan(0.02);
    expect(op0.robustMaxMm).toBeLessThan(0.02);
    expect(op0.faces!.find(f => f.faceId == wallFaceId)).toMatchObject({kind: 'wall', expectedMm: 0, inTolPercent: 100});
    expect(op0.faces!.find(f => f.faceId == floorFaceId)).toMatchObject({kind: 'floor', expectedMm: 0, inTolPercent: 100});
    expect(rep0.plan).toMatchObject({checked: true, inTolPercent: 100, overPercent: 0});

    // 0.5 mm radial stock to leave: wall expects 0.5 mm, floor expects 0 mm
    const r5 = await runNativeOp(opPayload({id: 1, name: 'Pocket 0.5', faceIds: [floorFaceId], stockToLeaveMm: 0.5}), tool, setup, model);
    const rep5 = await leftoverCheckNativeOps([r5.vop], new Map([[1, r5.bands]]), setup, model, {planCheck: true});
    expect(rep5.checked).toBe(true);
    const op5 = rep5.operations![0];
    expect(op5).toMatchObject({checked: true, faceCount: 2, stockToLeaveMm: 0.5, inTolPercent: 100, overPercent: 0, underPercent: 0});
    expect(op5.robustMaxMm).toBeCloseTo(0.5, 1);
    expect(op5.robustExcessMm).toBeLessThanOrEqual(0.02);
    const wall5 = op5.faces!.find(f => f.faceId == wallFaceId)!;
    const floor5 = op5.faces!.find(f => f.faceId == floorFaceId)!;
    expect(wall5).toMatchObject({kind: 'wall', expectedMm: 0.5, inTolPercent: 100});
    expect(wall5.meanMm).toBeCloseTo(0.5, 1);
    expect(floor5).toMatchObject({kind: 'floor', expectedMm: 0, inTolPercent: 100});
    expect(floor5.maxMm).toBeLessThan(0.02);
    expect(rep5.plan).toMatchObject({checked: true, inTolPercent: 100, overPercent: 0});
  });

  test('[R126] [R128] intentional short-depth cut reports overPercent, overOnFloorsPercent, maxMm, robustMaxMm and worst location', async () => {
    const {model, floorFaceId, wallFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const setup = setupFromModel(model);
    const tool = flatTool(6);

    // Cut the 6 mm pocket only down to Z = -3 (3 mm left on the floor and lower wall)
    const full = await generateNativeOp({op: opPayload({id: 1, name: 'Shallow pocket', faceIds: [floorFaceId], stepdownMm: 3}), tool, setup, model});
    if (!full.ok) throw new Error(full.error);
    const shallowLines = full.gcodeLines.map(l => l.replace(/Z-([0-9.]+)/g, (_m, z) => `Z-${Math.min(3, Number(z)).toFixed(3)}`));
    const vop: NativeVerifyOp = {
      op: opPayload({id: 1, name: 'Shallow pocket', faceIds: [floorFaceId]}),
      tool,
      gcodeLines: shallowLines,
      verify: {targets: [floorFaceId, wallFaceId]},
    };
    const bands = await buildOpSweptBands(vop, setup, model);
    const rep = await leftoverCheckNativeOps([vop], new Map([[1, bands]]), setup, model, {planCheck: true});

    expect(rep.checked).toBe(true);
    const op = rep.operations![0];
    expect(op.checked).toBe(true);
    expect(op.overPercent!).toBeGreaterThan(50);
    expect(op.overOnFloorsPercent!).toBeGreaterThan(40);
    // Floor rays hit the cut at Z=-3 (3 mm leftover); lower wall rays cross the uncut Ø16 pocket (16 mm)
    expect(op.maxMm!).toBeCloseTo(16.0, 0);
    expect(op.robustMaxMm!).toBeGreaterThan(3.0);
    expect(op.worst).toBeDefined();
    expect(op.worst!.faceId).toBe(wallFaceId);
    expect(op.worst!.zMm).toBeLessThan(-3.0);
    expect(op.worst!.leftoverMm).toBeCloseTo(16.0, 0);

    const floorRow = op.faces!.find(f => f.faceId == floorFaceId)!;
    expect(floorRow.overPercent).toBe(100);
    expect(floorRow.meanMm).toBeCloseTo(3.0, 1);
    expect(floorRow.maxMm).toBeCloseTo(3.0, 1);
    expect(floorRow.worst!.zMm).toBeCloseTo(-6.0, 2);
    expect(floorRow.worst!.leftoverMm).toBeCloseTo(3.0, 1);

    const verdict = deviationVerdict(
      {id: 1, name: 'Shallow pocket', type: 'pocket', toolNumber: 1, faceIds: [floorFaceId]} as any,
      undefined,
      {checked: true, ok: true, volumeMm3: 0, operations: [{id: 1, name: 'Shallow pocket', volumeMm3: 0, maxDepthMm: 0, toleranceMm: 0.02}]},
      rep,
    );
    expect(verdict.verdict).toBe('leftover');
    expect(verdict.reason).toContain('material left');
  });

  test('[R126] [R129] [R130] multi-op rough + finish attributes uncut material to leftForLater, planCheck passes, and contextOnly contributes bands', async () => {
    const {model, floorFaceId, wallFaceId} = makeBlockWithCircularPocket(80, 40, 20, 20, 6);
    const setup = setupFromModel(model);
    const tRough = flatTool(6, 1);
    const tFinish = flatTool(6, 2);

    // Op 1 leaves 0.8 mm on walls (toolpath generated with stockToLeaveMm = 0.8) while declared with stockToLeaveMm = 0
    // so its own excess on the wall is genuinely over-tolerance and must be attributed to Op 2 (Finish contour).
    const roughGen = await generateNativeOp({
      op: opPayload({id: 1, name: 'Rough pocket', type: 'pocket', toolNumber: 1, faceIds: [floorFaceId], stockToLeaveMm: 0.8}),
      tool: tRough,
      setup,
      model,
    });
    if (!roughGen.ok) throw new Error(roughGen.error);
    const roughOp = opPayload({id: 1, name: 'Rough pocket', type: 'pocket', toolNumber: 1, faceIds: [floorFaceId], stockToLeaveMm: 0});
    const roughVop: NativeVerifyOp = {op: roughOp, tool: tRough, gcodeLines: roughGen.gcodeLines};
    const roughBands = await buildOpSweptBands(roughVop, setup, model);

    // Op 2 finishes the inside wall to 0 mm stock to leave
    const finishOp = opPayload({id: 2, name: 'Finish wall', type: 'contour', side: 'inside', toolNumber: 2, faceIds: [floorFaceId], stockToLeaveMm: 0});
    const finish = await runNativeOp(finishOp, tFinish, setup, model);

    const bands = new Map<number, SweptBand[]>([[1, roughBands], [2, finish.bands]]);
    const rep = await leftoverCheckNativeOps([roughVop, finish.vop], bands, setup, model, {planCheck: true});

    expect(rep.checked).toBe(true);
    expect(rep.operations).toHaveLength(2);
    const [op1, op2] = rep.operations!;
    // Op 1's 0.8 mm wall excess is removed by Op 2 -> attributed to leftForLater, 0% residual over
    expect(op1.checked).toBe(true);
    expect(op1.overPercent).toBe(0);
    expect(op1.inTolPercent).toBe(100);
    expect(op1.leftForLater).toHaveLength(1);
    expect(op1.leftForLater![0]).toMatchObject({id: 2, name: 'Finish wall'});
    expect(op1.leftForLater![0].percent).toBeGreaterThan(30);
    // Floor perimeter ring (6 mm tall) + wall stock (0.8 mm) are both cleared by Op 2
    expect(op1.leftForLater![0].robustMaxMm).toBeCloseTo(6.0, 1);
    const wallRow1 = op1.faces!.find(f => f.faceId == wallFaceId)!;
    expect(wallRow1.leftForLaterPercent).toBe(100);
    expect(wallRow1.maxMm).toBeCloseTo(0.8, 1);

    // Op 2 finishes the wall cleanly
    expect(op2).toMatchObject({checked: true, inTolPercent: 100, overPercent: 0});
    expect(op2.leftForLater).toEqual([]);

    // Cumulative planCheck verifies both floor (from Op 1) and wall (from Op 2) at 100% in tolerance
    expect(rep.plan).toMatchObject({checked: true, opIds: [1, 2], faceCount: 2, inTolPercent: 100, overPercent: 0});
    expect(rep.plan!.robustMaxMm).toBeLessThan(0.02);

    const planDev = planDeviation(
      setup.name,
      {
        checked: true, ok: true, volumeMm3: 0,
        operations: [
          {id: 1, name: 'Rough pocket', volumeMm3: 0, maxDepthMm: 0, toleranceMm: 0.02},
          {id: 2, name: 'Finish wall', volumeMm3: 0, maxDepthMm: 0, toleranceMm: 0.02},
        ],
      },
      rep,
    );
    expect(planDev.verdict).toBe('pass');

    // contextOnly: Op 1 marked context: true (matching touchnc_cam.py) while its swept bands still
    // contribute to Op 2 and the cumulative plan check.
    const ctxVop: NativeVerifyOp = {...roughVop, contextOnly: true};
    const repCtx = await leftoverCheckNativeOps([ctxVop, finish.vop], bands, setup, model, {planCheck: true});
    expect(repCtx.checked).toBe(true);
    expect(repCtx.operations![0].context).toBe(true);
    expect(repCtx.operations![1].context).toBeUndefined();
    expect(repCtx.operations![1]).toMatchObject({checked: true, inTolPercent: 100, overPercent: 0});
    expect(repCtx.plan).toMatchObject({checked: true, faceCount: 2, inTolPercent: 100, overPercent: 0});

    // withLeftoverContext updates context flags cleanly (e.g. cached reuse)
    const retagged = withLeftoverContext(repCtx, new Set([2]));
    expect(retagged.operations![0].context).toBeUndefined();
    expect(retagged.operations![1].context).toBe(true);
  });

  test('[R126] [R153] outside contour and outside adaptive verify outer walls and populate verify.targetZMin', async () => {
    const {model, topFaceId, wallFaceIds} = makeBox(40, 30, 10);
    const setup = setupFromModel(model, {stock: {shape: 'box', marginSideMm: 5, marginTopMm: 0, marginBottomMm: 0} as any});
    const tool = flatTool(6);

    // Full-depth outside contour (10 mm): verifies all 4 outer walls
    const fullContour = await runNativeOp(
      opPayload({id: 1, name: 'Outside contour', type: 'contour', side: 'outside', faceIds: [topFaceId], depthMm: 10, stepdownMm: 5, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    expect(fullContour.res.verify).toEqual({targetZMin: -10});
    const repFull = await leftoverCheckNativeOps([fullContour.vop], new Map([[1, fullContour.bands]]), setup, model, {planCheck: true});
    expect(repFull.checked).toBe(true);
    const opFull = repFull.operations![0];
    expect(opFull).toMatchObject({checked: true, faceCount: 4, inTolPercent: 100, overPercent: 0});
    expect(opFull.maxMm).toBeLessThan(0.02);
    expect(opFull.faces!.map(f => f.faceId).sort((a, b) => a - b)).toEqual([...wallFaceIds].sort((a, b) => a - b));

    // Partial-depth outside contour (5 mm): targetZMin restricts leftover check to z >= -5
    const partContour = await runNativeOp(
      opPayload({id: 2, name: 'Half contour', type: 'contour', side: 'outside', faceIds: [topFaceId], depthMm: 5, stepdownMm: 5, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    expect(partContour.res.verify).toEqual({targetZMin: -5});
    const repPart = await leftoverCheckNativeOps([partContour.vop], new Map([[2, partContour.bands]]), setup, model);
    expect(repPart.checked).toBe(true);
    expect(repPart.operations![0]).toMatchObject({checked: true, faceCount: 4, inTolPercent: 100, overPercent: 0});

    // Partial-depth outside adaptive (5 mm): populates verify.targetZMin = -5 and verifies outer walls
    const partAdap = await runNativeOp(
      opPayload({id: 3, name: 'Outside adaptive', type: 'adaptive', side: 'outside', faceIds: [topFaceId], depthMm: 5, stepdownMm: 5, stepoverPercent: 25, stockToLeaveMm: 0.25}),
      tool, setup, model,
    );
    expect(partAdap.res.verify).toEqual({targetZMin: -5});
    const repAdap = await leftoverCheckNativeOps([partAdap.vop], new Map([[3, partAdap.bands]]), setup, model);
    expect(repAdap.checked).toBe(true);
    expect(repAdap.operations![0].checked).toBe(true);
    expect(repAdap.operations![0].faceCount).toBe(4);
    expect(repAdap.operations![0].inTolPercent!).toBeGreaterThanOrEqual(99);
    expect(repAdap.operations![0].robustMaxMm!).toBeCloseTo(0.25, 1);
  });

  test('[R126] [R147] face populates verify.targets and checks axial stockToLeaveMm', async () => {
    const {model, topFaceId} = makeBox(40, 30, 10);
    const setup = setupFromModel(model, {stock: {shape: 'box', marginSideMm: 2, marginTopMm: 2, marginBottomMm: 0} as any});
    const tool = flatTool(10);

    // Whole-stock face (no faceIds): verify.targets automatically finds topFaceId
    const f0 = await runNativeOp(
      opPayload({id: 1, name: 'Face top', type: 'face', faceIds: [], stepdownMm: 2, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    expect(f0.res.verify).toEqual({targets: [topFaceId]});
    const rep0 = await leftoverCheckNativeOps([f0.vop], new Map([[1, f0.bands]]), setup, model, {planCheck: true});
    expect(rep0.checked).toBe(true);
    expect(rep0.operations![0]).toMatchObject({checked: true, faceCount: 1, inTolPercent: 100, overPercent: 0});
    expect(rep0.operations![0].maxMm).toBeLessThan(0.02);
    expect(rep0.operations![0].faces![0]).toMatchObject({faceId: topFaceId, kind: 'floor', expectedMm: 0, inTolPercent: 100});

    // Explicit faceIds with axial stockToLeaveMm = 0.5: floor expects 0.5 mm
    const f5 = await runNativeOp(
      opPayload({id: 2, name: 'Rough face', type: 'face', faceIds: [topFaceId], stepdownMm: 2, stockToLeaveMm: 0.5}),
      tool, setup, model,
    );
    expect(f5.res.verify).toEqual({targets: [topFaceId]});
    const rep5 = await leftoverCheckNativeOps([f5.vop], new Map([[2, f5.bands]]), setup, model, {planCheck: true});
    expect(rep5.checked).toBe(true);
    expect(rep5.operations![0]).toMatchObject({checked: true, faceCount: 1, stockToLeaveMm: 0.5, inTolPercent: 100, overPercent: 0});
    expect(rep5.operations![0].faces![0]).toMatchObject({faceId: topFaceId, kind: 'floor', expectedMm: 0.5, inTolPercent: 100});
    expect(rep5.operations![0].faces![0].meanMm).toBeCloseTo(0.5, 1);
    expect(rep5.plan).toMatchObject({checked: true, inTolPercent: 100, overPercent: 0});
  });

  test('[R126] [R151] bore populates verify.targets (wall + blind floor) and verify.targetZMin', async () => {
    const {model, floorFaceId, wallFaceId} = makeBlockWithCircularPocket(60, 40, 20, 16, 8);
    const setup = setupFromModel(model);
    const tool = flatTool(6);

    // Full-depth bore by wall face: detects both wall and attached blind floor as verify.targets
    const fullBore = await runNativeOp(
      opPayload({id: 1, name: 'Bore full', type: 'bore', faceIds: [wallFaceId], stepdownMm: 2, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    expect(fullBore.res.verify).toEqual({targets: [floorFaceId, wallFaceId].sort((a, b) => a - b)});
    const repFull = await leftoverCheckNativeOps([fullBore.vop], new Map([[1, fullBore.bands]]), setup, model, {planCheck: true});
    expect(repFull.checked).toBe(true);
    expect(repFull.operations![0]).toMatchObject({checked: true, faceCount: 2, inTolPercent: 100, overPercent: 0});
    expect(repFull.operations![0].maxMm).toBeLessThan(0.02);

    // Partial-depth bore (depthMm: 4 < 8): targets wall only and sets targetZMin = -4
    const partBore = await runNativeOp(
      opPayload({id: 2, name: 'Bore partial', type: 'bore', faceIds: [wallFaceId], depthMm: 4, stepdownMm: 2, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    expect(partBore.res.verify).toEqual({targets: [wallFaceId], targetZMin: -4});
    const repPart = await leftoverCheckNativeOps([partBore.vop], new Map([[2, partBore.bands]]), setup, model);
    expect(repPart.checked).toBe(true);
    expect(repPart.operations![0]).toMatchObject({checked: true, faceCount: 1, inTolPercent: 100, overPercent: 0});
  });

  test('[R126] [R149] drill populates verify.targets + targetZMin and spot_drill skips leftover cleanly', async () => {
    const {model, wallFaceId} = makeBlockWithThroughHole(50, 40, 12, 6);
    const setup = setupFromModel(model);
    const spot = drillTool(6, 1, 'SPOT_DRILL', 90);
    const twist = drillTool(6, 2, 'DRILL', 118);

    const spotRes = await runNativeOp(
      opPayload({id: 1, name: 'Spot drill', type: 'spot_drill', toolNumber: 1, faceIds: [wallFaceId], depthMm: 1.5}),
      spot, setup, model,
    );
    expect(spotRes.res.verify?.targets).toEqual([]);

    // Full through-drill with 118° twist drill (adds tip + breakthrough): clears 100% of hole wall
    const fullDrill = await runNativeOp(
      opPayload({id: 2, name: 'Drill through', type: 'drill', toolNumber: 2, faceIds: [wallFaceId]}),
      twist, setup, model,
    );
    expect(fullDrill.res.verify?.targets).toEqual([wallFaceId]);
    expect(fullDrill.res.verify?.targetZMin).toBeUndefined();

    // Partial-depth drill with flat-bottom tool (depthMm: 8): sets targetZMin = -8 and clears down to Z = -8
    const flatDrill = flatTool(6, 3);
    const partDrill = await runNativeOp(
      opPayload({id: 3, name: 'Drill partial', type: 'drill', toolNumber: 3, faceIds: [wallFaceId], depthMm: 8}),
      flatDrill, setup, model,
    );
    expect(partDrill.res.verify?.targets).toEqual([wallFaceId]);
    expect(partDrill.res.verify?.targetZMin).toBeCloseTo(-8, 3);

    const bands = new Map<number, SweptBand[]>([[1, spotRes.bands], [2, fullDrill.bands]]);
    const rep = await leftoverCheckNativeOps([spotRes.vop, fullDrill.vop], bands, setup, model, {planCheck: true});
    expect(rep.checked).toBe(true);
    expect(rep.operations![0]).toMatchObject({id: 1, checked: false, error: 'No target faces to measure.'});
    expect(rep.operations![1].checked).toBe(true);
    expect(rep.operations![1].inTolPercent!).toBeGreaterThanOrEqual(99);
    expect(rep.operations![1].overPercent).toBe(0);

    const repPart = await leftoverCheckNativeOps([partDrill.vop], new Map([[3, partDrill.bands]]), setup, model);
    expect(repPart.checked).toBe(true);
    expect(repPart.operations![0].checked).toBe(true);
    expect(repPart.operations![0].inTolPercent!).toBeGreaterThanOrEqual(99);
    expect(repPart.operations![0].overPercent).toBe(0);
  });

  test('[R126] [R128] unreachable sharp pocket corners are labelled as rest material', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(60, 40, 16, 24, 16, 6);
    const setup = setupFromModel(model);
    const tool = flatTool(10); // R=5 leaves unreachable fillets in 90° corners

    const pkt = await runNativeOp(
      opPayload({id: 1, name: 'Rect pocket', type: 'pocket', faceIds: [floorFaceId], stepdownMm: 6, stockToLeaveMm: 0}),
      tool, setup, model,
    );
    const rep = await leftoverCheckNativeOps([pkt.vop], new Map([[1, pkt.bands]]), setup, model);
    expect(rep.checked).toBe(true);
    const op = rep.operations![0];
    expect(op.checked).toBe(true);
    expect(op.overPercent!).toBeGreaterThan(5);
    expect(op.restPercent!).toBeGreaterThan(90);
    expect(op.undercutPercent).toBe(0);
    // Most uncut rest material is on the 4 vertical walls (small corner triangles on the floor too)
    expect(op.overOnFloorsPercent!).toBeLessThan(20);
  });

  test('[R126] [R127] [R128] [R129] [R130] Body.STEP full 4-op native plan verifies accurately and fast', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occt = await require('occt-import-js')();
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
    const st = setStock(emptyPlan(model), {shape: 'tube', axis: '-Y', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0}, env);
    if (!st.ok) throw new Error(st.error);
    const s = setSetup(st.plan, {name: 'Setup 1', upAxis: '-Y'}, env);
    if (!s.ok) throw new Error(s.error);
    const ev = evaluateSetup(s.plan.setups[0], model, s.plan.stock);
    const workZ = (p: P3) => {
      const uZ = ev.basis[2];
      return uZ[0] * p[0] + uZ[1] * p[1] + uZ[2] * p[2] - ev.originOriented[2];
    };
    const recessFloor = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid) + 10.2) < 0.1 && f.area > 500)!;
    const undercutCeilings = model.faces.filter(f => f.planar && Math.abs(workZ(f.centroid) + 5.0) < 0.2);
    const topFace = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid)) < 0.1 && f.area > 500)!;
    const p = setPlan(s.plan, {
      name: 'Body',
      operations: [
        {type: 'adaptive', name: 'Adaptive bayonet', toolNumber: 1, faceIds: [recessFloor.id], depthMm: 10.2, stepdownMm: 3.4, stepoverPercent: 20, stockToLeaveMm: 0.25},
        {type: 'contour', name: 'Finish contour', toolNumber: 1, faceIds: [recessFloor.id], side: 'inside', depthMm: 10.2, stepdownMm: 5.1, stockToLeaveMm: 0},
        {type: 'slot', name: 'Bayonet undercuts', toolNumber: 2, faceIds: [recessFloor.id, ...undercutCeilings.map(f => f.id)], cutDirection: 'conventional', stepdownMm: 2.0, stepoverPercent: 25},
        {type: 'chamfer', name: 'Top rim chamfer', toolNumber: 3, faceIds: [topFace.id], chamferWidthMm: 0.5, extraDepthMm: 0.1},
      ],
    }, env);
    if (!p.ok) throw new Error(p.error);
    const built = buildContourRequests(p.plan, model, bytes, {deviationCheck: true, planCheck: true});
    if (!built.ok) throw new Error(built.error);
    const req = built.requests[0];

    const vops: NativeVerifyOp[] = [];
    const bands = new Map<number, SweptBand[]>();
    for (const op of req.operations) {
      const tool = req.tools.find(t => t.number == op.toolNumber)!;
      const {res, vop, bands: b} = await runNativeOp(op, tool, req.setup, model);
      if (op.type == 'contour') expect(res.verify?.targetZMin).toBeCloseTo(-10.2, 2);
      if (op.type == 'chamfer') expect(res.verify?.targets).toEqual([]);
      bands.set(op.id, b);
      vops.push(vop);
    }

    const t0 = Date.now();
    const rep = await leftoverCheckNativeOps(vops, bands, req.setup, model, {planCheck: true});
    const elapsedMs = Date.now() - t0;

    expect(rep.checked).toBe(true);
    expect(elapsedMs).toBeLessThan(5000);
    expect(rep.operations).toHaveLength(4);

    const [adap, contour, slot, chamfer] = rep.operations!;
    // Op 1: Adaptive bayonet roughing (0.25 mm leave); undercut & wall stock attributed to Op 2 and Op 3
    expect(adap).toMatchObject({checked: true, stockToLeaveMm: 0.25});
    expect(adap.inTolPercent!).toBeGreaterThanOrEqual(99);
    expect(adap.overPercent!).toBeLessThanOrEqual(1);
    expect(adap.robustMaxMm!).toBeCloseTo(0.25, 1);
    expect(adap.leftForLater!.map(l => l.id)).toEqual([2, 3]);

    // Op 2: Finish contour; remaining over-tolerance stock under the bayonet lugs is undercut or left for Op 3
    expect(contour.checked).toBe(true);
    expect(contour.inTolPercent!).toBeGreaterThanOrEqual(90);
    expect(contour.leftForLater!.some(l => l.id == 3)).toBe(true);
    if (contour.overPercent! > 0) expect(contour.undercutPercent).toBe(100);

    // Op 3: Bayonet undercuts (Woodruff disc); ceilings cleared and max leftover tiny (< 0.06 mm, rest only)
    expect(slot.checked).toBe(true);
    expect(slot.inTolPercent!).toBeGreaterThanOrEqual(94);
    expect(slot.robustMaxMm!).toBeLessThan(0.05);
    expect(slot.maxMm!).toBeLessThan(0.06);
    if (slot.overPercent! > 0) expect(slot.restPercent).toBe(100);

    // Op 4: Sharp-edge chamfer has no modelled chamfer faces to measure
    expect(chamfer).toMatchObject({checked: false, error: 'No target faces to measure.'});

    // Cumulative planCheck after all 4 operations
    expect(rep.plan).toBeDefined();
    expect(rep.plan!).toMatchObject({checked: true, opIds: [1, 2, 3, 4]});
    expect(rep.plan!.inTolPercent!).toBeGreaterThanOrEqual(94);
    expect(rep.plan!.overPercent!).toBeLessThanOrEqual(6);
    expect(rep.plan!.robustMaxMm!).toBeLessThan(0.05);
    expect(rep.plan!.maxMm!).toBeLessThan(0.06);
    if (rep.plan!.overPercent! > 0) expect(rep.plan!.restPercent).toBe(100);
  }, 60_000);
});
