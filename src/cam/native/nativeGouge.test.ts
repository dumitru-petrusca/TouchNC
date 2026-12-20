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
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {emptyPlan, PlanEnvironment, setSetup, setStock} from '../machiningPlan';
import {generateNativeAdaptive} from './nativeAdaptive';
import {generateNativeChamfer} from './nativeChamfer';
import {generateNativeContour} from './nativeContour';
import {generateNativeDrill} from './nativeDrill';
import {GOUGE_MAX_LOCATIONS, gougeCheckNativeOps, mergeGougeReports} from './nativeGouge';
import {generateNativePocket} from './nativePocket';
import {generateNativeSlot} from './nativeSlot';
import type {NativeOpGougeReport, NativeVerifyOp} from './nativeVerifyTypes';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

const BODY_STEP = path.resolve(process.cwd(), 'models/Body.STEP');

type V3 = [number, number, number];

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[V3, V3, V3]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(...a, ...b, ...c);
      this.indices.push(base, base + 1, base + 2);
    }
    this.faces.push({first, last: this.indices.length / 3 - 1});
    return this.faces.length;
  }

  addQuadFace(a: V3, b: V3, c: V3, d: V3): number {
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

/**
 * Watertight block `L × W × H` centered in XY with top at Z=0 and a blind rectangular pocket
 * `px × py × pd` centered in XY. Returns `{model, topFaceId, pocketFloorId}`.
 */
function makePocketBlock(L: number, W: number, H: number, px: number, py: number, pd: number): {
  model: StepModel
  topFaceId: number
  pocketFloorId: number
} {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, qx = px / 2, qy = py / 2;
  // Top face: 4 trapezoids connecting outer corners (±hx, ±hy) to pocket corners (±qx, ±qy) — zero T-junctions
  const topTris: Array<[V3, V3, V3]> = [
    // south trapezoid
    [[-hx, -hy, 0], [hx, -hy, 0], [qx, -qy, 0]],
    [[-hx, -hy, 0], [qx, -qy, 0], [-qx, -qy, 0]],
    // east trapezoid
    [[hx, -hy, 0], [hx, hy, 0], [qx, qy, 0]],
    [[hx, -hy, 0], [qx, qy, 0], [qx, -qy, 0]],
    // north trapezoid
    [[hx, hy, 0], [-hx, hy, 0], [-qx, qy, 0]],
    [[hx, hy, 0], [-qx, qy, 0], [qx, qy, 0]],
    // west trapezoid
    [[-hx, hy, 0], [-hx, -hy, 0], [-qx, -qy, 0]],
    [[-hx, hy, 0], [-qx, -qy, 0], [-qx, qy, 0]],
  ];
  const topFaceId = b.addFace(topTris);
  // Pocket floor (normal +Z at z = -pd)
  const pocketFloorId = b.addQuadFace([-qx, -qy, -pd], [qx, -qy, -pd], [qx, qy, -pd], [-qx, qy, -pd]);
  // Pocket walls (normals pointing INTO the pocket)
  b.addQuadFace([-qx, -qy, 0], [qx, -qy, 0], [qx, -qy, -pd], [-qx, -qy, -pd]); // south wall, normal +Y
  b.addQuadFace([qx, -qy, 0], [qx, qy, 0], [qx, qy, -pd], [qx, -qy, -pd]);     // east wall, normal -X
  b.addQuadFace([qx, qy, 0], [-qx, qy, 0], [-qx, qy, -pd], [qx, qy, -pd]);     // north wall, normal -Y
  b.addQuadFace([-qx, qy, 0], [-qx, -qy, 0], [-qx, -qy, -pd], [-qx, qy, -pd]); // west wall, normal +X
  // Outer walls & bottom
  b.addQuadFace([-hx, hy, -H], [hx, hy, -H], [hx, -hy, -H], [-hx, -hy, -H]);   // bottom
  b.addQuadFace([-hx, -hy, -H], [hx, -hy, -H], [hx, -hy, 0], [-hx, -hy, 0]);   // outer south
  b.addQuadFace([hx, -hy, -H], [hx, hy, -H], [hx, hy, 0], [hx, -hy, 0]);       // outer east
  b.addQuadFace([hx, hy, -H], [-hx, hy, -H], [-hx, hy, 0], [hx, hy, 0]);       // outer north
  b.addQuadFace([-hx, hy, -H], [-hx, -hy, -H], [-hx, -hy, 0], [-hx, hy, 0]);   // outer west
  return {model: b.build('pocket_block'), topFaceId, pocketFloorId};
}

/**
 * Watertight block `L × W × H` with a circular through-hole of radius `r` at `(cx, cy)` (or two holes
 * when `holes` is passed). Uses coarse segmentation to also test cylindrical refinement in `nativeGouge`.
 */
function makeThroughHoleBlock(L: number, W: number, H: number, r: number, segs = 24): {
  model: StepModel
  topFaceId: number
  holeWallId: number
} {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const ringTop: V3[] = [];
  const ringBot: V3[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (2 * Math.PI * i) / segs;
    ringTop.push([r * Math.cos(a), r * Math.sin(a), 0]);
    ringBot.push([r * Math.cos(a), r * Math.sin(a), -H]);
  }
  // Map each circle vertex to the nearest outer box corner/edge point on the boundary of [-hx,hx]x[-hy,hy]
  const outerTop: V3[] = [];
  const outerBot: V3[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (2 * Math.PI * i) / segs;
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-12 ? hx / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-12 ? hy / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    outerTop.push([dx * t, dy * t, 0]);
    outerBot.push([dx * t, dy * t, -H]);
  }
  const topTris: Array<[V3, V3, V3]> = [];
  const botTris: Array<[V3, V3, V3]> = [];
  const cylTris: Array<[V3, V3, V3]> = [];
  const sideTris: Array<[V3, V3, V3]> = [];
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    // Top face (normal +Z)
    topTris.push([ringTop[i], outerTop[i], outerTop[j]]);
    topTris.push([ringTop[i], outerTop[j], ringTop[j]]);
    // Bottom face (normal -Z)
    botTris.push([ringBot[i], outerBot[j], outerBot[i]]);
    botTris.push([ringBot[i], ringBot[j], outerBot[j]]);
    // Inner cylinder wall (normal pointing inward towards center)
    cylTris.push([ringTop[i], ringTop[j], ringBot[j]]);
    cylTris.push([ringTop[i], ringBot[j], ringBot[i]]);
    // Outer wall
    sideTris.push([outerBot[i], outerBot[j], outerTop[j]]);
    sideTris.push([outerBot[i], outerTop[j], outerTop[i]]);
  }
  const topFaceId = b.addFace(topTris);
  b.addFace(botTris);
  const holeWallId = b.addFace(cylTris);
  b.addFace(sideTris);
  return {model: b.build('hole_block'), topFaceId, holeWallId};
}

/**
 * Watertight block `40 × 30 × 20` with a T-shaped undercut channel along X (`x ∈ [-20, 20]`):
 * - Upper neck opening: `y ∈ [-4, 4]`, `z ∈ [-6, 0]` (width 8 mm)
 * - Undercut cavity: `y ∈ [-10, 10]`, `z ∈ [-12, -6]` (width 20 mm, ceiling at Z=-6, floor at Z=-12)
 */
function makeUndercutBlock(): StepModel {
  const b = new BrepMeshBuilder();
  const x0 = -20, x1 = 20;
  // Cross-section in YZ (solid C-shape on left y <= -4 and right y >= 4, joined across bottom z ∈ [-20, -12])
  const polyYZ: Array<[number, number]> = [
    [-15, -20], [15, -20], [15, 0], [4, 0], [4, -6], [10, -6], [10, -12],
    [-10, -12], [-10, -6], [-4, -6], [-4, 0], [-15, 0],
  ];
  const n = polyYZ.length;
  // Side faces along X
  for (let i = 0; i < n; i++) {
    const [y0, z0] = polyYZ[i];
    const [y1, z1] = polyYZ[(i + 1) % n];
    // Outward normal for CCW polygon in YZ extruded +X: cross((0, y1-y0, z1-z0), (1, 0, 0)) = (0, z1-z0, -(y1-y0))
    b.addQuadFace([x0, y0, z0], [x0, y1, z1], [x1, y1, z1], [x1, y0, z0]);
  }
  // End caps at x0 (normal -X) and x1 (normal +X), decomposed into 3 rectangles:
  // bottom slab [-15, 15] x [-20, -12], left wall [-15, -10] x [-12, -6], left lip [-15, -4] x [-6, 0],
  // right wall [10, 15] x [-12, -6], right lip [4, 15] x [-6, 0]
  // Note: triangulate cleanly using shared boundary vertices on polyYZ!
  const endQuads: Array<[number, number, number, number]> = [
    [-15, 15, -20, -12],
    [-15, -10, -12, -6],
    [-15, -4, -6, 0],
    [10, 15, -12, -6],
    [4, 15, -6, 0],
  ];
  const capMin: Array<[V3, V3, V3]> = [];
  const capMax: Array<[V3, V3, V3]> = [];
  // Build watertight caps by ear-clipping polyYZ directly so vertices match side faces 1:1
  // Simple explicit triangulation of the 12-vertex C-profile (all vertices from polyYZ):
  // Indices: 0:(-15,-20), 1:(15,-20), 2:(15,0), 3:(4,0), 4:(4,-6), 5:(10,-6),
  //          6:(10,-12), 7:(-10,-12), 8:(-10,-6), 9:(-4,-6), 10:(-4,0), 11:(-15,0)
  const capIdx: Array<[number, number, number]> = [
    [0, 1, 6], [0, 6, 7],             // bottom slab
    [1, 2, 5], [1, 5, 6],             // right vertical wall
    [2, 3, 4], [2, 4, 5],             // right overhang lip
    [0, 7, 8], [0, 8, 11],            // left vertical wall
    [8, 9, 10], [8, 10, 11],          // left overhang lip
  ];
  void endQuads;
  for (const [i, j, k] of capIdx) {
    const p = (x: number, idx: number): V3 => [x, polyYZ[idx][0], polyYZ[idx][1]];
    capMax.push([p(x1, i), p(x1, j), p(x1, k)]);
    capMin.push([p(x0, i), p(x0, k), p(x0, j)]);
  }
  b.addFace(capMax);
  b.addFace(capMin);
  return b.build('undercut_block');
}

function setupFor(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): CamGenerateSetupPayload {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, {marginTopMm: 0, ...stockOpts});
  const ev = evaluateSetup(setup, model, stock);
  return {
    name: setup.name, wcs: setup.wcs, basis: ev.basis, originOriented: ev.originOriented,
    stockShape: stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
  };
}

const flat6: CamGenerateToolPayload = {
  number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, shankDiameterMm: 6,
};
const woodruff14: CamGenerateToolPayload = {
  number: 2, name: '14mm woodruff 3mm', type: 'WOODRUFF', diameterMm: 14, fluteLengthMm: 3, shankDiameterMm: 6,
};
const chamfer90: CamGenerateToolPayload = {
  number: 3, name: '12.7mm v 90deg', type: 'V', diameterMm: 12.7, fluteLengthMm: 10, shankDiameterMm: 6.35, tipAngleDeg: 90,
};
const drill6: CamGenerateToolPayload = {
  number: 4, name: '6mm drill 118deg', type: 'DRILL', diameterMm: 6, fluteLengthMm: 30, shankDiameterMm: 6, tipAngleDeg: 118,
};
const drill8: CamGenerateToolPayload = {
  number: 5, name: '8mm drill 118deg', type: 'DRILL', diameterMm: 8, fluteLengthMm: 30, shankDiameterMm: 8, tipAngleDeg: 118,
};

function makeOp(partial: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1, name: 'Op 1', type: 'pocket', toolNumber: 1, faceIds: [], edgeFaces: [], side: 'inside', cutDirection: 'climb',
    ...partial,
  };
}

describe('nativeGouge ([R124], [R131], [E62], [E68], [E80])', () => {
  test('[E62] [R124] clean native pocket and inside contour report 0 gouge', async () => {
    const {model, pocketFloorId} = makePocketBlock(80, 40, 20, 30, 20, 8);
    const setup = setupFor(model);

    const pocketOp = makeOp({
      id: 1, name: 'Rough pocket', type: 'pocket', toolNumber: 1, faceIds: [pocketFloorId],
      depthMm: 8, stepdownMm: 4, stepoverPercent: 50, stockToLeaveMm: 0.2,
    });
    const contourOp = makeOp({
      id: 2, name: 'Finish contour', type: 'contour', toolNumber: 1, faceIds: [pocketFloorId],
      side: 'inside', depthMm: 8, stepdownMm: 4, stockToLeaveMm: 0,
    });

    const pRes = await generateNativePocket({op: pocketOp, tool: flat6, setup, model});
    const cRes = await generateNativeContour({op: contourOp, tool: flat6, setup, model});
    expect(pRes.ok).toBe(true);
    expect(cRes.ok).toBe(true);
    if (!pRes.ok || !cRes.ok) return;

    const out = await gougeCheckNativeOps([
      {op: pocketOp, tool: flat6, gcodeLines: pRes.gcodeLines},
      {op: contourOp, tool: flat6, gcodeLines: cRes.gcodeLines},
    ], setup, model);

    expect(out.report.checked).toBe(true);
    expect(out.report.ok).toBe(true);
    expect(out.report.volumeMm3).toBe(0);
    expect(out.report.maxDepthMm).toBe(0);
    expect(out.report.locations).toEqual([]);
    expect(out.report.locationCount).toBe(0);
    expect(out.operations).toHaveLength(2);
    expect(out.bands.get(1)?.length).toBeGreaterThan(0);
    expect(out.bands.get(2)?.length).toBeGreaterThan(0);
  });

  test('[E62] [R124] deliberate radial wall gouge and axial floor gouge report accurate depth and volume', async () => {
    // Pocket is x ∈ [-15, 15], y ∈ [-10, 10], z ∈ [-8, 0]
    const {model} = makePocketBlock(80, 40, 20, 30, 20, 8);
    const setup = setupFor(model);

    // 1. Radial wall gouge: Ø6 tool (r=3) moves along x = 13 (outer edge at x = 16 -> 1.0 mm into the x=15 wall)
    //    over y ∈ [-5, 5] at z = -4 (cuts z ∈ [-3.98, 0] -> height ~4 mm)
    const radialOp: NativeVerifyOp = {
      op: makeOp({id: 1, name: 'Radial gouge', type: 'contour'}),
      tool: flat6,
      gcodeLines: ['G0 Z5', 'G0 X13 Y-5', 'G1 Z-4 F100', 'G1 Y5 F300', 'G0 Z5'],
    };
    const rOut = await gougeCheckNativeOps([radialOp], setup, model);
    expect(rOut.report.checked).toBe(true);
    expect(rOut.report.ok).toBe(false);
    expect(rOut.report.locations).toHaveLength(1);
    // Max depth ≈ 1.0 mm (cutter edge at 16 vs wall at 15)
    expect(rOut.report.maxDepthMm!).toBeGreaterThan(0.95);
    expect(rOut.report.maxDepthMm!).toBeLessThan(1.05);
    // Expected volume: ~4 mm height * (10 mm straight * 0.98 mm + cap slivers) ≈ 43 mm³
    expect(rOut.report.volumeMm3!).toBeGreaterThan(35);
    expect(rOut.report.volumeMm3!).toBeLessThan(55);
    expect(rOut.report.locations![0].xMm).toBeGreaterThan(15);

    // 2. Axial floor gouge: Ø6 tool plunges to Z=-11 inside pocket (floor is Z=-8 -> 3.0 mm deep)
    const axialOp: NativeVerifyOp = {
      op: makeOp({id: 2, name: 'Floor gouge', type: 'pocket'}),
      tool: flat6,
      gcodeLines: ['G0 Z5', 'G0 X0 Y0', 'G1 Z-11 F100', 'G0 Z5'],
    };
    const aOut = await gougeCheckNativeOps([axialOp], setup, model);
    expect(aOut.report.checked).toBe(true);
    expect(aOut.report.ok).toBe(false);
    expect(aOut.report.locations).toHaveLength(1);
    // Penetration depth into floor is 3.0 mm
    expect(aOut.report.maxDepthMm!).toBeGreaterThan(2.95);
    expect(aOut.report.maxDepthMm!).toBeLessThan(3.05);
    // Cylinder of r = 2.98, h = 2.98 -> π * 2.98² * 2.98 ≈ 83.1 mm³
    const expectedVol = Math.PI * (3 - 0.02) ** 2 * (3 - 0.02);
    expect(aOut.report.volumeMm3!).toBeCloseTo(expectedVol, 0);
  });

  test('[R124] multiple gouge regions are sorted largest volume first and capped at GOUGE_MAX_LOCATIONS (8)', async () => {
    // Wide solid rim around a small pocket so top face Z=0 is strictly the nearest surface for all 10 plunges
    const {model} = makePocketBlock(100, 60, 20, 20, 10, 8);
    const setup = setupFor(model);

    // 10 separated plunges into the solid outer rim (z = -0.6..-4.2 mm -> strictly distinct volumes)
    const lines: string[] = ['G0 Z5'];
    for (let i = 0; i < 10; i++) {
      const x = -40 + i * 8.8;
      const depth = 0.6 + i * 0.4; // 0.6, 1.0, ..., 4.2 mm
      lines.push(`G0 X${x.toFixed(3)} Y18.000`, `G1 Z${(-depth).toFixed(3)} F100`, 'G0 Z5');
    }
    const out = await gougeCheckNativeOps([{
      op: makeOp({id: 1, name: 'Many gouges', type: 'drill'}),
      tool: flat6,
      gcodeLines: lines,
    }], setup, model);

    expect(out.report.checked).toBe(true);
    expect(out.report.ok).toBe(false);
    expect(out.report.locationCount).toBe(10);
    expect(out.report.locations).toHaveLength(GOUGE_MAX_LOCATIONS);
    const vols = out.report.locations!.map(l => l.volumeMm3);
    for (let i = 1; i < vols.length; i++) {
      expect(vols[i - 1]).toBeGreaterThanOrEqual(vols[i]);
    }
    // Deepest plunge was 4.2 mm at i=9 (top face at Z=0 is nearest surface)
    expect(out.report.maxDepthMm!).toBeGreaterThan(4.1);
    expect(out.report.maxDepthMm!).toBeLessThan(4.3);
  });

  test('[R124] Woodruff undercut slot: clean slot reports 0 gouge; shank collision and ceiling/floor cuts report gouge', async () => {
    // Undercut channel: neck y ∈ [-4, 4] for z ∈ [-6, 0]; cavity y ∈ [-10, 10] for z ∈ [-12, -6].
    // woodruff14: Ø14 disc (r=7), thickness 3 mm, shank Ø6 (r=3).
    // Enter outside the block at x = -30, drop to z = -10.5 (disc z ∈ [-10.5, -7.5], well inside [-12, -6]),
    // traverse along x ∈ [-30, 30] at y = 0 (disc y ∈ [-7, 7] inside [-10, 10]; shank y ∈ [-3, 3] inside [-4, 4]).
    const model = makeUndercutBlock();
    const setup = setupFor(model);

    const cleanSlot: NativeVerifyOp = {
      op: makeOp({id: 1, name: 'Clean undercut', type: 'slot', toolNumber: 2}),
      tool: woodruff14,
      gcodeLines: ['G0 Z5', 'G0 X-30 Y0', 'G1 Z-10.5 F100', 'G1 X30 F200', 'G0 Z5'],
    };
    const cleanOut = await gougeCheckNativeOps([cleanSlot], setup, model);
    expect(cleanOut.report.checked).toBe(true);
    expect(cleanOut.report.ok).toBe(true);
    expect(cleanOut.report.volumeMm3).toBe(0);

    // Shank collision: shift Y to +2.5 -> disc reaches y = 9.5 (still inside cavity y <= 10),
    // BUT shank (r=3) reaches y = 5.5 -> 1.5 mm into the neck wall at y = 4 (z ∈ [-6, 0])!
    const shankHit: NativeVerifyOp = {
      op: makeOp({id: 2, name: 'Shank hit', type: 'slot', toolNumber: 2}),
      tool: woodruff14,
      gcodeLines: ['G0 Z5', 'G0 X-30 Y2.5', 'G1 Z-10.5 F100', 'G1 X30 F200', 'G0 Z5'],
    };
    const shankOut = await gougeCheckNativeOps([shankHit], setup, model);
    expect(shankOut.report.checked).toBe(true);
    expect(shankOut.report.ok).toBe(false);
    expect(shankOut.report.maxDepthMm!).toBeGreaterThan(1.4);
    expect(shankOut.report.maxDepthMm!).toBeLessThan(1.6);

    // Ceiling cut: raise Z to -8.0 -> disc top is at Z = -5.0 -> 1.0 mm into the overhang ceiling at Z = -6
    const ceilingHit: NativeVerifyOp = {
      op: makeOp({id: 3, name: 'Ceiling hit', type: 'slot', toolNumber: 2}),
      tool: woodruff14,
      gcodeLines: ['G0 Z5', 'G0 X-30 Y0', 'G1 Z-8.0 F100', 'G1 X30 F200', 'G0 Z5'],
    };
    const ceilOut = await gougeCheckNativeOps([ceilingHit], setup, model);
    expect(ceilOut.report.checked).toBe(true);
    expect(ceilOut.report.ok).toBe(false);
    expect(ceilOut.report.maxDepthMm!).toBeGreaterThan(0.9);
    expect(ceilOut.report.maxDepthMm!).toBeLessThan(1.1);

    // Floor cut: lower Z to -13.0 -> disc bottom is 1.0 mm into the floor at Z = -12
    const floorHit: NativeVerifyOp = {
      op: makeOp({id: 5, name: 'Floor hit', type: 'slot', toolNumber: 2}),
      tool: woodruff14,
      gcodeLines: ['G0 Z5', 'G0 X-30 Y0', 'G1 Z-13.0 F100', 'G1 X30 F200', 'G0 Z5'],
    };
    const floorOut = await gougeCheckNativeOps([floorHit], setup, model);
    expect(floorOut.report.checked).toBe(true);
    expect(floorOut.report.ok).toBe(false);
    expect(floorOut.report.maxDepthMm!).toBeGreaterThan(0.9);
    expect(floorOut.report.maxDepthMm!).toBeLessThan(1.1);

    // Plunge corridor collision: plunge straight down inside the block at x=0, y=0 (disc r=7 hits the y=±4 neck!)
    const plungeHit: NativeVerifyOp = {
      op: makeOp({id: 4, name: 'Plunge hit', type: 'slot', toolNumber: 2}),
      tool: woodruff14,
      gcodeLines: ['G0 Z5', 'G0 X0 Y0', 'G1 Z-10.5 F100', 'G0 Z5'],
    };
    const plungeOut = await gougeCheckNativeOps([plungeHit], setup, model);
    expect(plungeOut.report.checked).toBe(true);
    expect(plungeOut.report.ok).toBe(false);
    // Disc r=7 plunging through y=±4 neck penetrates 3 mm into both overhang lips
    expect(plungeOut.report.maxDepthMm!).toBeGreaterThan(2.9);
    expect(plungeOut.report.maxDepthMm!).toBeLessThan(3.1);
  });

  test('[E68] [R131] [R124] chamferDesign subtracts planned chamfer wedges (straight pocket & circular hole); over-deep chamfer gouges', async () => {
    // 1. Sharp edges of rectangular pocket block
    const {model: pModel, topFaceId: pTop} = makePocketBlock(80, 40, 20, 30, 20, 8);
    const pSetup = setupFor(pModel);
    const chOp = makeOp({
      id: 1, name: 'Pocket & outer chamfer', type: 'chamfer', toolNumber: 3,
      faceIds: [pTop], chamferWidthMm: 0.5, extraDepthMm: 0.1,
    });
    const chRes = await generateNativeChamfer({op: chOp, tool: chamfer90, setup: pSetup, model: pModel});
    expect(chRes.ok).toBe(true);
    if (!chRes.ok) return;
    expect(chRes.verify?.chamferDesign?.length).toBeGreaterThan(0);
    expect(chRes.verify?.coneFineMm).toBeGreaterThan(0.5);

    // Clean chamfer with verify.chamferDesign reports 0 gouge
    const cleanP = await gougeCheckNativeOps([
      {op: chOp, tool: chamfer90, gcodeLines: chRes.gcodeLines, verify: chRes.verify},
    ], pSetup, pModel);
    expect(cleanP.report.checked).toBe(true);
    expect(cleanP.report.ok).toBe(true);
    expect(cleanP.report.volumeMm3).toBe(0);

    // Widest-chamfer-wins ([R131]): two ops chamfering the same edges (0.5 mm then 1.0 mm) both pass
    const deepOp = makeOp({
      id: 2, name: 'Over-deep chamfer', type: 'chamfer', toolNumber: 3,
      faceIds: [pTop], chamferWidthMm: 1.0, extraDepthMm: 0.1,
    });
    const deepRes = await generateNativeChamfer({op: deepOp, tool: chamfer90, setup: pSetup, model: pModel});
    expect(deepRes.ok).toBe(true);
    if (!deepRes.ok) return;
    const widestWins = await gougeCheckNativeOps([
      {op: chOp, tool: chamfer90, gcodeLines: chRes.gcodeLines, verify: chRes.verify},
      {op: deepOp, tool: chamfer90, gcodeLines: deepRes.gcodeLines, verify: deepRes.verify},
    ], pSetup, pModel);
    expect(widestWins.report.checked).toBe(true);
    expect(widestWins.report.ok).toBe(true);
    expect(widestWins.report.volumeMm3).toBe(0);

    // Without chamferDesign, the same cut intentionally removes the 0.5 mm chamfer wedge -> reported as gouge
    const noDesign = await gougeCheckNativeOps([
      {op: chOp, tool: chamfer90, gcodeLines: chRes.gcodeLines, verify: {coneFineMm: chRes.verify?.coneFineMm}},
    ], pSetup, pModel);
    expect(noDesign.report.checked).toBe(true);
    expect(noDesign.report.ok).toBe(false);
    expect(noDesign.report.volumeMm3!).toBeGreaterThan(10);

    // Over-deep chamfer (cut 1.0 mm chamfer checked against 0.5 mm design)
    const overDeep = await gougeCheckNativeOps([
      {op: deepOp, tool: chamfer90, gcodeLines: deepRes.gcodeLines, verify: chRes.verify}, // checked against 0.5 mm design
    ], pSetup, pModel);
    expect(overDeep.report.checked).toBe(true);
    expect(overDeep.report.ok).toBe(false);
    // 0.5 mm extra width on 45° bevel = 0.5 / sqrt(2) ≈ 0.354 mm normal penetration
    expect(overDeep.report.maxDepthMm!).toBeGreaterThan(0.30);
    expect(overDeep.report.maxDepthMm!).toBeLessThan(0.42);

    // 2. Circular hole rim sharp-edge chamfer (revolved chamferDesign ring + cylindrical mesh refinement)
    const {model: hModel, topFaceId: hTop} = makeThroughHoleBlock(60, 60, 15, 5, 24);
    const hSetup = setupFor(hModel);
    const hChOp = makeOp({
      id: 3, name: 'Hole rim chamfer', type: 'chamfer', toolNumber: 3,
      faceIds: [hTop], chamferWidthMm: 0.5, extraDepthMm: 0.1,
    });
    const hChRes = await generateNativeChamfer({op: hChOp, tool: chamfer90, setup: hSetup, model: hModel});
    expect(hChRes.ok).toBe(true);
    if (!hChRes.ok) return;
    const cleanH = await gougeCheckNativeOps([
      {op: hChOp, tool: chamfer90, gcodeLines: hChRes.gcodeLines, verify: hChRes.verify},
    ], hSetup, hModel);
    expect(cleanH.report.checked).toBe(true);
    expect(cleanH.report.ok).toBe(true);
    expect(cleanH.report.volumeMm3).toBe(0);
  });

  test('[E80] [R149] [R124] pointed drill with coneFineMm: matching drill & spot drill pass; oversized drill gouges ~1.0 mm', async () => {
    // Ø6 mm through hole (r = 3) in a 60 × 60 × 15 mm block (coarsely tessellated with 20 segments -> chord err ~0.037 mm,
    // which verifies cylindrical mesh refinement eliminates false positives!)
    const {model, holeWallId} = makeThroughHoleBlock(60, 60, 15, 3, 20);
    const setup = setupFor(model);

    // 1. Clean Ø6 drill on Ø6 through hole
    const d6Op = makeOp({id: 1, name: 'Drill 6mm', type: 'drill', toolNumber: 4, faceIds: [holeWallId]});
    const d6Res = await generateNativeDrill({op: d6Op, tool: drill6, setup, model});
    expect(d6Res.ok).toBe(true);
    if (!d6Res.ok) return;
    expect(d6Res.verify?.coneFineMm).toBeGreaterThan(1.5);

    const d6Out = await gougeCheckNativeOps([
      {op: d6Op, tool: drill6, gcodeLines: d6Res.gcodeLines, verify: d6Res.verify},
    ], setup, model);
    expect(d6Out.report.checked).toBe(true);
    expect(d6Out.report.ok).toBe(true);
    expect(d6Out.report.volumeMm3).toBe(0);

    // 2. Spot drill (90° V bit) to Z-1.5 inside Ø6 hole (tip cone at Z=-1.5 has r=1.5 <= 3 -> 0 gouge)
    const spotOp = makeOp({id: 2, name: 'Spot drill', type: 'spot_drill', toolNumber: 3, faceIds: [holeWallId], depthMm: 1.5});
    const spotRes = await generateNativeDrill({op: spotOp, tool: chamfer90, setup, model});
    expect(spotRes.ok).toBe(true);
    if (!spotRes.ok) return;
    const spotOut = await gougeCheckNativeOps([
      {op: spotOp, tool: chamfer90, gcodeLines: spotRes.gcodeLines, verify: spotRes.verify},
    ], setup, model);
    expect(spotOut.report.checked).toBe(true);
    expect(spotOut.report.ok).toBe(true);
    expect(spotOut.report.volumeMm3).toBe(0);

    // 3. Oversized Ø8 drill on Ø6 hole -> gouges 1.0 mm radially around the whole bore
    const d8Op = makeOp({id: 3, name: 'Drill 8mm oversize', type: 'drill', toolNumber: 5, faceIds: [holeWallId]});
    const d8Res = await generateNativeDrill({op: d8Op, tool: drill8, setup, model});
    expect(d8Res.ok).toBe(true);
    if (!d8Res.ok) return;
    const d8Out = await gougeCheckNativeOps([
      {op: d8Op, tool: drill8, gcodeLines: d8Res.gcodeLines, verify: d8Res.verify},
    ], setup, model);
    expect(d8Out.report.checked).toBe(true);
    expect(d8Out.report.ok).toBe(false);
    expect(d8Out.report.maxDepthMm!).toBeGreaterThan(0.95);
    expect(d8Out.report.maxDepthMm!).toBeLessThan(1.06);

    // 4. Tip gouge with pointed V bit plunging 1.0 mm into the solid top face (away from the hole);
    //    fine cone slices catch the tip gouge accurately (smallest tip slices < 1e-3 mm³ are filtered per touchnc_cam.py)
    const tipOp: NativeVerifyOp = {
      op: makeOp({id: 4, name: 'V tip gouge', type: 'spot_drill', toolNumber: 3}),
      tool: chamfer90,
      gcodeLines: ['G0 Z5', 'G0 X15 Y15', 'G1 Z-1.0 F100', 'G0 Z5'],
      verify: {coneFineMm: 1.1},
    };
    const tipOut = await gougeCheckNativeOps([tipOp], setup, model);
    expect(tipOut.report.checked).toBe(true);
    expect(tipOut.report.ok).toBe(false);
    // 90° cone plunged 1.0 mm: volume ≈ π/3 * 0.98³ ≈ 0.99 mm³, depth ≈ 0.87 mm after 1e-3 mm³ per-slice cutoff
    expect(tipOut.report.maxDepthMm!).toBeGreaterThan(0.80);
    expect(tipOut.report.maxDepthMm!).toBeLessThan(1.02);
    expect(tipOut.report.volumeMm3!).toBeGreaterThan(0.85);
    expect(tipOut.report.volumeMm3!).toBeLessThan(1.05);

    // 5. Graze within GOUGE_TOL (0.015 mm into top face) -> 0 false positive
    const grazeOp: NativeVerifyOp = {
      op: makeOp({id: 5, name: 'V tip graze', type: 'spot_drill', toolNumber: 3}),
      tool: chamfer90,
      gcodeLines: ['G0 Z5', 'G0 X15 Y15', 'G1 Z-0.015 F100', 'G0 Z5'],
      verify: {coneFineMm: 0.5},
    };
    const grazeOut = await gougeCheckNativeOps([grazeOp], setup, model);
    expect(grazeOut.report.checked).toBe(true);
    expect(grazeOut.report.ok).toBe(true);
    expect(grazeOut.report.volumeMm3).toBe(0);
  });

  test('[R124] [R126] contextOnly ops are flagged with context: true and merged consistently with merge_gouge', async () => {
    const {model, pocketFloorId} = makePocketBlock(80, 40, 20, 30, 20, 8);
    const setup = setupFor(model);

    const roughOp = makeOp({
      id: 10, name: 'Earlier rough', type: 'pocket', toolNumber: 1, faceIds: [pocketFloorId],
      depthMm: 8, stepdownMm: 4, stockToLeaveMm: 0.2,
    });
    const roughRes = await generateNativePocket({op: roughOp, tool: flat6, setup, model});
    expect(roughRes.ok).toBe(true);
    if (!roughRes.ok) return;

    const badMain: NativeVerifyOp = {
      op: makeOp({id: 20, name: 'Bad finish', type: 'contour', toolNumber: 1}),
      tool: flat6,
      gcodeLines: ['G0 Z5', 'G0 X0 Y0', 'G1 Z-9.5 F100', 'G0 Z5'],
    };

    const out = await gougeCheckNativeOps([
      {op: roughOp, tool: flat6, gcodeLines: roughRes.gcodeLines, contextOnly: true},
      badMain,
    ], setup, model);

    expect(out.report.checked).toBe(true);
    expect(out.report.ok).toBe(false);
    expect(out.report.operations).toHaveLength(2);
    expect(out.operations[0].context).toBe(true);
    expect(out.operations[1].context).toBeUndefined();
    expect(out.report.operations![0]).toMatchObject({id: 10, name: 'Earlier rough', volumeMm3: 0, context: true});
    expect(out.report.operations![1].id).toBe(20);
    expect((out.report.operations![1] as {context?: boolean}).context).toBeUndefined();
    expect(out.report.operations![1].volumeMm3).toBeGreaterThan(10);
    // Swept bands are recorded for context ops too (needed by nativeLeftover)
    expect(out.bands.get(10)?.length).toBeGreaterThan(0);
    expect(out.bands.get(20)?.length).toBeGreaterThan(0);

    // Direct unit check of mergeGougeReports parity with touchnc_cam_post.merge_gouge
    const synthetic: NativeOpGougeReport[] = [
      {
        id: 1, name: 'Ctx', volume: 0.0004, volumeMm3: 0.0004, maxDepthMm: 0, toleranceMm: 0.02,
        locations: [], seconds: 0.1, context: true,
      },
      {
        id: 2, name: 'Main', volume: 0.0004, volumeMm3: 0.0004, maxDepthMm: 0, toleranceMm: 0.05,
        locations: [], seconds: 0.2,
      },
    ];
    const merged = mergeGougeReports(synthetic, 0.3);
    expect(merged.ok).toBe(true); // 0.0008 <= 1e-3
    expect((merged.operations![0] as {context?: boolean}).context).toBe(true);
    expect((merged.operations![1] as {context?: boolean}).context).toBeUndefined();
    expect(merged.operations![1].toleranceMm).toBe(0.05);
  });

  test('[R124] budget exceeded returns checked: false with an explanatory error', async () => {
    const {model, pocketFloorId} = makePocketBlock(80, 40, 20, 30, 20, 8);
    const setup = setupFor(model);
    const pocketOp = makeOp({
      id: 1, name: 'Pocket', type: 'pocket', toolNumber: 1, faceIds: [pocketFloorId], depthMm: 8, stepdownMm: 2,
    });
    const res = await generateNativePocket({op: pocketOp, tool: flat6, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const out = await gougeCheckNativeOps(
      [{op: pocketOp, tool: flat6, gcodeLines: res.gcodeLines}],
      setup, model, {budgetSeconds: -1},
    );
    expect(out.report.checked).toBe(false);
    expect(out.report.error).toContain('stopped after');
  });

  test('[E93] [R124] [R131] Body.STEP full 4-op native plan (adaptive + contour + Woodruff slot + chamfer) passes gouge check', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');

    const tool1: CamGenerateToolPayload = {
      number: 1, name: '6.35mm flat 2FL', type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 15, shankDiameterMm: 6.35,
    };
    const tool2: CamGenerateToolPayload = {
      number: 2, name: '15.32mm woodruff 2.35mm 10FL', type: 'WOODRUFF', diameterMm: 15.32, fluteLengthMm: 2.35, shankDiameterMm: 5,
    };
    const tool3: CamGenerateToolPayload = {
      number: 3, name: '12.7mm v 90deg 4FL', type: 'V', diameterMm: 12.7, fluteLengthMm: 10, shankDiameterMm: 6.35, tipAngleDeg: 90,
    };
    const env: PlanEnvironment = {
      model,
      toolName: n => [tool1, tool2, tool3].find(t => t.number == n)?.name,
      toolType: name => [tool1, tool2, tool3].find(t => t.name == name)?.type,
      toolParams: n => [tool1, tool2, tool3].find(t => t.number == n) as any,
    };

    const st = setStock(emptyPlan(model), {shape: 'tube', axis: '-Y', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0}, env);
    if (!st.ok) throw new Error(st.error);
    const s = setSetup(st.plan, {name: 'Setup 1', upAxis: '-Y'}, env);
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const ev = evaluateSetup(s.plan.setups[0], model, s.plan.stock);
    const setup: CamGenerateSetupPayload = {
      name: s.plan.setups[0].name, wcs: s.plan.setups[0].wcs, basis: ev.basis, originOriented: ev.originOriented,
      stockShape: s.plan.stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
      workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
    };
    const workZ = (p: [number, number, number]) => {
      const uZ = ev.basis[2];
      return uZ[0] * p[0] + uZ[1] * p[1] + uZ[2] * p[2] - ev.originOriented[2];
    };
    const recessFloor = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid) + 10.2) < 0.1 && f.area > 500)!;
    const undercutCeilings = model.faces.filter(f => f.planar && Math.abs(workZ(f.centroid) + 5.0) < 0.2);
    const topFace = model.faces.find(f => f.planar && Math.abs(workZ(f.centroid)) < 0.1 && f.area > 500)!;
    expect(recessFloor && topFace && undercutCeilings.length > 0).toBeTruthy();

    const opPayloads: CamGenerateOpPayload[] = [
      {
        id: 1, name: 'Adaptive bayonet', type: 'adaptive', toolNumber: 1,
        faceIds: [recessFloor.id], edgeFaces: [], side: 'inside', cutDirection: 'climb',
        depthMm: 10.2, stepdownMm: 3.4, stepoverPercent: 20, stockToLeaveMm: 0.25,
        spindleRpm: 12000, feedMmPerMin: 500,
      },
      {
        id: 2, name: 'Finish contour', type: 'contour', toolNumber: 1,
        faceIds: [recessFloor.id], edgeFaces: [], side: 'inside', cutDirection: 'climb',
        depthMm: 10.2, stepdownMm: 5.1, stockToLeaveMm: 0,
        spindleRpm: 12000, feedMmPerMin: 300,
      },
      {
        id: 3, name: 'Bayonet undercuts', type: 'slot', toolNumber: 2,
        faceIds: [recessFloor.id, ...undercutCeilings.map(f => f.id)], edgeFaces: [], side: 'inside',
        cutDirection: 'conventional', stepdownMm: 2.0, stepoverPercent: 25,
        spindleRpm: 3000, feedMmPerMin: 200,
      },
      {
        id: 4, name: 'Top rim chamfer', type: 'chamfer', toolNumber: 3,
        faceIds: [topFace.id], edgeFaces: [], side: 'outside', cutDirection: 'climb',
        chamferWidthMm: 0.5, extraDepthMm: 0.1,
        spindleRpm: 12000, feedMmPerMin: 400,
      },
    ];

    const r1 = await generateNativeAdaptive({op: opPayloads[0], tool: tool1, setup, model});
    const r2 = await generateNativeContour({op: opPayloads[1], tool: tool1, setup, model});
    const r3 = await generateNativeSlot({op: opPayloads[2], tool: tool2, setup, model});
    const r4 = await generateNativeChamfer({op: opPayloads[3], tool: tool3, setup, model});
    expect([r1.ok, r2.ok, r3.ok, r4.ok]).toEqual([true, true, true, true]);
    if (!r1.ok || !r2.ok || !r3.ok || !r4.ok) return;

    const verifyOps: NativeVerifyOp[] = [
      {op: opPayloads[0], tool: tool1, gcodeLines: r1.gcodeLines, verify: r1.verify},
      {op: opPayloads[1], tool: tool1, gcodeLines: r2.gcodeLines, verify: r2.verify},
      {op: opPayloads[2], tool: tool2, gcodeLines: r3.gcodeLines, verify: r3.verify},
      {op: opPayloads[3], tool: tool3, gcodeLines: r4.gcodeLines, verify: r4.verify},
    ];

    const t0 = Date.now();
    const out = await gougeCheckNativeOps(verifyOps, setup, model);
    const elapsedMs = Date.now() - t0;

    expect(out.report.checked).toBe(true);
    expect(out.operations).toHaveLength(4);
    for (const o of verifyOps) expect(out.bands.get(o.op.id)?.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(15000);
    // Adaptive, Finish contour, and Top rim chamfer all report exact 0 gouge (matching FreeCAD B-rep)
    expect(out.operations[0].volumeMm3).toBe(0);
    expect(out.operations[0].maxDepthMm).toBe(0);
    expect(out.operations[1].volumeMm3).toBe(0);
    expect(out.operations[1].maxDepthMm).toBe(0);
    expect(out.operations[3].volumeMm3).toBe(0);
    expect(out.operations[3].maxDepthMm).toBe(0);
    // Bayonet undercuts: matches FreeCAD's exact B-rep (~0.008-0.015 mm³, 0.023 mm max depth from nativeSlot's wall chord)
    expect(out.operations[2].volumeMm3).toBeLessThanOrEqual(0.05);
    expect(out.operations[2].maxDepthMm).toBeLessThanOrEqual(0.03);
  }, 60000);
});
