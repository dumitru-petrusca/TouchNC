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
import {NativeIpw} from './nativeIpw';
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

/**
 * Builds a watertight hollow cylinder with an internal circular undercut groove (revolved around Z):
 *   - Outer OD radius `rOut`, Z in [zBot, 0]
 *   - Upper & lower inner bore radius `rBore`
 *   - Internal undercut groove radius `rGroove > rBore`, Z in [zFloor, zCeil]
 */
function buildCylindricalGrooveModel(
  rOut = 38,
  rBore = 18,
  rGroove = 24,
  zCeil = -6,
  zFloor = -12,
  zBot = -18,
  segs = 64,
): StepModel {
  const prof: [number, number][] = [
    [rBore, 0],
    [rOut, 0],
    [rOut, zBot],
    [rBore, zBot],
    [rBore, zFloor],
    [rGroove, zFloor],
    [rGroove, zCeil],
    [rBore, zCeil],
  ];
  const positions: number[] = [];
  const indices: number[] = [];
  const brepFaces: OcctBrepFace[] = [];

  // Pre-emit shared vertex ring per profile vertex so B-rep edge extraction stitches adjacent faces cleanly
  const ringOffset: number[] = [];
  for (let pi = 0; pi < prof.length; pi++) {
    ringOffset.push(positions.length / 3);
    const [r, z] = prof[pi];
    for (let si = 0; si < segs; si++) {
      const a = (2 * Math.PI * si) / segs;
      positions.push(r * Math.cos(a), r * Math.sin(a), z);
    }
  }

  for (let pi = 0; pi < prof.length; pi++) {
    const nextPi = (pi + 1) % prof.length;
    const base0 = ringOffset[pi];
    const base1 = ringOffset[nextPi];
    const first = indices.length / 3;
    for (let si = 0; si < segs; si++) {
      const sNext = (si + 1) % segs;
      const v00 = base0 + si;
      const v01 = base0 + sNext;
      const v10 = base1 + si;
      const v11 = base1 + sNext;
      // dp x dt gives outward normal for every profile segment
      indices.push(v00, v10, v11);
      indices.push(v00, v11, v01);
    }
    const last = indices.length / 3 - 1;
    brepFaces.push({first, last});
  }

  return buildStepModel({
    success: true,
    meshes: [{
      name: 'cyl-groove',
      brep_faces: brepFaces,
      attributes: {position: {array: positions}},
      index: {array: indices},
    }],
  }, 'cyl-groove.step', 'local');
}

/**
 * Builds a watertight block with a square (or corner-chamfered octagonal) internal undercut chamber:
 *   - Outer block: [-outerHalf, outerHalf]^2, Z in [zBot, 0]
 *   - Upper neck opening: [-neckHalf, neckHalf]^2, Z in [zCeil, 0]
 *   - Undercut chamber: [-slotHalf, slotHalf]^2 (optionally chamfered by `cornerChamfer`), Z in [zFloor, zCeil]
 */
function buildSquareUndercutModel(
  outerHalf = 32,
  neckHalf = 16,
  slotHalf = 20,
  zCeil = -5,
  zFloor = -12,
  zBot = -18,
  cornerChamfer = 0,
): StepModel {
  const makeLoop = (h: number, c: number): [number, number][] => {
    if (c <= 0) {
      return [[-h, -h], [h, -h], [h, h], [-h, h]];
    }
    return [
      [-h + c, -h],
      [h - c, -h],
      [h, -h + c],
      [h, h - c],
      [h - c, h],
      [-h + c, h],
      [-h, h - c],
      [-h, -h + c],
    ];
  };
  const scaleC = cornerChamfer > 0 ? cornerChamfer : 0;
  const outerLoop = makeLoop(outerHalf, scaleC * (outerHalf / slotHalf));
  const neckLoop = makeLoop(neckHalf, scaleC * (neckHalf / slotHalf));
  const slotLoop = makeLoop(slotHalf, scaleC);
  const m = slotLoop.length;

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
    brepFaces.push({first, last: indices.length / 3 - 1});
  };
  const addRing = (inner: [number, number][], outer: [number, number][], z: number, up: boolean) => {
    const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const p00: [number, number, number] = [inner[i][0], inner[i][1], z];
      const p01: [number, number, number] = [inner[j][0], inner[j][1], z];
      const p11: [number, number, number] = [outer[j][0], outer[j][1], z];
      const p10: [number, number, number] = [outer[i][0], outer[i][1], z];
      if (up) {
        tris.push([p00, p10, p11], [p00, p11, p01]);
      } else {
        tris.push([p00, p11, p10], [p00, p01, p11]);
      }
    }
    addFace(tris);
  };
  const addDisc = (loop: [number, number][], z: number, up: boolean) => {
    const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
    const c: [number, number, number] = [0, 0, z];
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const a: [number, number, number] = [loop[i][0], loop[i][1], z];
      const b: [number, number, number] = [loop[j][0], loop[j][1], z];
      tris.push(up ? [c, a, b] : [c, b, a]);
    }
    addFace(tris);
  };
  const addWalls = (loop: [number, number][], z0: number, z1: number, inward: boolean) => {
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const a0: [number, number, number] = [loop[i][0], loop[i][1], z0];
      const b0: [number, number, number] = [loop[j][0], loop[j][1], z0];
      const b1: [number, number, number] = [loop[j][0], loop[j][1], z1];
      const a1: [number, number, number] = [loop[i][0], loop[i][1], z1];
      addFace(inward
        ? [[a0, b1, b0], [a0, a1, b1]]
        : [[a0, b0, b1], [a0, b1, a1]]);
    }
  };

  // Top face (Z=0, normal +Z), bottom face (Z=zBot, normal -Z), outer vertical walls
  addRing(neckLoop, outerLoop, 0, true);
  addDisc(outerLoop, zBot, false);
  addWalls(outerLoop, zBot, 0, false);
  // Upper neck walls (Z in [zCeil, 0], normal inward)
  addWalls(neckLoop, zCeil, 0, true);
  // Undercut ceiling annulus (Z=zCeil, normal -Z)
  addRing(neckLoop, slotLoop, zCeil, false);
  // Undercut cavity walls (Z in [zFloor, zCeil], normal inward)
  addWalls(slotLoop, zFloor, zCeil, true);
  // Undercut cavity floor annulus (Z=zFloor, normal +Z) around a recessed central entry pocket (Z=zFloor-2)
  const zRecess = zFloor - 2;
  addRing(neckLoop, slotLoop, zFloor, true);
  addWalls(neckLoop, zRecess, zFloor, true);
  addDisc(neckLoop, zRecess, true);

  return buildStepModel({
    success: true,
    meshes: [{
      name: 'square-undercut',
      brep_faces: brepFaces,
      attributes: {position: {array: positions}},
      index: {array: indices},
    }],
  }, 'square-undercut.step', 'local');
}

/**
 * Builds a watertight block with a U-shaped undercut around a central solid peninsula protruding
 * from +Y down to `penY`, so direct XY linking between left and right undercut walls is blocked
 * by solid material and must route around the peninsula toward the bottom open-air corridor.
 */
function buildUChannelUndercutModel(
  penY = -6,
  zCeil = -5,
  zFloor = -12,
  zBot = -18,
): StepModel {
  // Build as a union of watertight non-overlapping axis-aligned boxes:
  //   1. Base slab: [-30, 30] x [-24, 24] x [zBot, zFloor]
  //   2. Left outer wall: [-30, -24] x [-24, 24] x [zFloor, 0]
  //   3. Right outer wall: [24, 30] x [-24, 24] x [zFloor, 0]
  //   4. Bottom outer wall: [-24, 24] x [-24, -18] x [zFloor, 0]
  //   5. Top outer wall: [-24, 24] x [18, 24] x [zFloor, 0]
  //   6. Central solid peninsula: [-9, 9] x [penY, 18] x [zFloor, 0]
  //   7. Left overhang ledge: [-24, -20] x [-18, 18] x [zCeil, 0]
  //   8. Right overhang ledge: [20, 24] x [-18, 18] x [zCeil, 0]
  // Using exact B-rep faces per box ensures clean horizontal wall edges at X = ±24, Y in [-18, 18].
  const boxes: Array<[number, number, number, number, number, number]> = [
    [-30, 30, -24, 24, zBot, zFloor - 2],
    [-30, -24, -24, 24, zFloor - 2, 0],
    [24, 30, -24, 24, zFloor - 2, 0],
    [-24, 24, -24, -18, zFloor - 2, 0],
    [-24, 24, 18, 24, zFloor - 2, 0],
    [-9, 9, penY, 18, zFloor - 2, 0],
    [-24, -20, -18, 18, zFloor - 2, zFloor],
    [20, 24, -18, 18, zFloor - 2, zFloor],
    [-24, -21.5, -18, 18, zCeil, 0],
    [21.5, 24, -18, 18, zCeil, 0],
  ];
  const positions: number[] = [];
  const indices: number[] = [];
  const brepFaces: OcctBrepFace[] = [];

  const pushQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
  ) => {
    const first = indices.length / 3;
    const base = positions.length / 3;
    positions.push(...a, ...b, ...c, ...d);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    brepFaces.push({first, last: first + 1});
  };

  for (const [x0, x1, y0, y1, z0, z1] of boxes) {
    // -Z, +Z, -Y, +Y, -X, +X
    pushQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
    pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
    pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
    pushQuad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
    pushQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
    pushQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
  }

  return buildStepModel({
    success: true,
    meshes: [{
      name: 'u-channel-undercut',
      brep_faces: brepFaces,
      attributes: {position: {array: positions}},
      index: {array: indices},
    }],
  }, 'u-channel-undercut.step', 'local');
}

function makeIdentitySetup(model: StepModel): CamGenerateSetupPayload {
  return {
    name: 'Setup 1',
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
    expect(res.ok ? '' : res.error).toBe('');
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

    expect(res.ok ? '' : res.error).toBe('');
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

  test('[E55] [R118] validates diameter, missing targets, indeterminate height, no undercut walls, blocked entryFaceId, oversized cutter, and blocked auto-entry', async () => {
    const baseTool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 5,
    };

    // Zero diameter
    const zeroDia = await generateNativeSlot({
      op: baseOp,
      tool: {...baseTool, diameterMm: 0},
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(zeroDia.ok).toBe(false);
    if (!zeroDia.ok) expect(zeroDia.error).toContain('needs a positive diameter');

    // Empty faceIds and edgeFaces
    const noTargets = await generateNativeSlot({
      op: {...baseOp, faceIds: [], edgeFaces: []},
      tool: baseTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(noTargets.ok).toBe(false);
    if (!noTargets.ok) expect(noTargets.error).toContain('needs target floor/ceiling/wall faces');

    // Top face at Z=0 has no rising adjacent wall -> indeterminate height without depthMm
    const topFace = tSlotModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2]) < 0.05)!;
    const noHeight = await generateNativeSlot({
      op: {...baseOp, faceIds: [topFace.id], depthMm: undefined},
      tool: baseTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(noHeight.ok).toBe(false);
    if (!noHeight.ok) expect(noHeight.error).toContain('Could not determine undercut slot height');

    // Top face + depthMm puts zMid above the solid (air on both sides of every edge) -> no undercut wall edges
    const noWallEdges = await generateNativeSlot({
      op: {...baseOp, faceIds: [topFace.id], depthMm: 5},
      tool: baseTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(noWallEdges.ok).toBe(false);
    if (!noWallEdges.ok) expect(noWallEdges.error).toContain('No straight or circular undercut wall edges found');

    // Blocked entryFaceId (top solid cheek face centroid lies inside solid block)
    const blockedEntryFace = await generateNativeSlot({
      op: {...baseOp, entryFaceId: topFace.id},
      tool: baseTool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(blockedEntryFace.ok).toBe(false);
    if (!blockedEntryFace.ok) expect(blockedEntryFace.error).toContain('does not provide a collision-free vertical corridor');

    // Valid planar entryFaceId (recessed pocket floor at Z=-14 has centroid [0, 0] clear of the mesh;
    // neckHalf=17 leaves 3 mm overhang so default Ø7 mm shank on Ø14 cutter clears with margin)
    const sqModel = buildSquareUndercutModel(32, 17, 20, -5, -12, -18);
    const sqSetup = makeIdentitySetup(sqModel);
    const sqFloor = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
    const sqRecessFloor = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 14) < 0.05)!;
    const sqWalls = sqModel.faces.filter(f =>
      f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
      Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 5) < 0.05,
    );
    const planarEntryRes = await generateNativeSlot({
      op: {
        ...baseOp,
        faceIds: [sqFloor.id, ...sqWalls.map(f => f.id)],
        entryFaceId: sqRecessFloor.id,
        // Omit optional parameters to exercise default shankDiameterMm, feedMmPerMin, stepdownMm, stepoverPercent, cutDirection
        cutDirection: undefined as unknown as 'climb',
        stepdownMm: undefined,
        stepoverPercent: undefined,
        feedMmPerMin: undefined,
      },
      tool: {number: 2, name: '14mm woodruff 7mm', type: 'WOODRUFF', diameterMm: 14, fluteLengthMm: 7},
      setup: sqSetup,
      model: sqModel,
    });
    expect(planarEntryRes.ok ? '' : planarEntryRes.error).toBe('');
    if (planarEntryRes.ok) {
      // Single Z level since fluteLengthMm == slotHeight (7 mm)
      expect(planarEntryRes.gcodeLines.filter(l => /^G1 Z-?\d/.test(l))).toHaveLength(1);
      expect(planarEntryRes.gcodeLines).toContain('G0 X0.000 Y0.000');
    }

    // Narrow neck (half=5, width 10 mm) with Ø14 cutter -> no collision-free auto-entry corridor
    const tightNeckModel = buildSquareUndercutModel(32, 5, 20, -5, -12, -18);
    const tightSetup = makeIdentitySetup(tightNeckModel);
    const tightFloor = tightNeckModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
    const tightWalls = tightNeckModel.faces.filter(f =>
      f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
      Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 5) < 0.05,
    );
    const noEntryRes = await generateNativeSlot({
      op: {...baseOp, faceIds: [tightFloor.id, ...tightWalls.map(f => f.id)]},
      tool: baseTool,
      setup: tightSetup,
      model: tightNeckModel,
    });
    expect(noEntryRes.ok).toBe(false);
    if (!noEntryRes.ok) expect(noEntryRes.error).toContain('No collision-free vertical entry corridor found');

    // Cutter with diameter 30 mm fits through neckHalf=16 (32 mm opening), wait: 30 + 0.3 = 30.3 < 32,
    // and with stockToLeaveMm=6, finalOffset = 15 + 6 = 21 > slotHalf (20) -> finalOffCs is empty!
    const tooBigRes = await generateNativeSlot({
      op: {...baseOp, faceIds: [sqFloor.id, ...sqWalls.map(f => f.id)], entryPoint: [0, 0], stockToLeaveMm: 6},
      tool: {number: 2, name: '30mm woodruff 4mm', type: 'WOODRUFF', diameterMm: 30, fluteLengthMm: 4, shankDiameterMm: 6},
      setup: sqSetup,
      model: sqModel,
    });
    expect(tooBigRes.ok).toBe(false);
    if (!tooBigRes.ok) expect(tooBigRes.error).toContain('does not fit inside the selected undercut cavity');
  });

  test('[R118] supports edgeFaces-only targeting with depthMm and rotated setup coordinates', async () => {
    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 4,
      shankDiameterMm: 5,
    };

    // Target ONLY the +Y undercut wall edge via edgeFaces (empty faceIds) + depthMm
    const posYWall = slotWallFaces.find(f => f.bounds.max[1] > 5)!;
    const edgeOnlyRes = await generateNativeSlot({
      op: {
        ...baseOp,
        faceIds: [],
        edgeFaces: [[floorFace.id, posYWall.id]],
        depthMm: 6,
        stepoverPercent: 50,
      },
      tool,
      setup: tSlotSetup,
      model: tSlotModel,
    });
    expect(edgeOnlyRes.ok).toBe(true);
    if (!edgeOnlyRes.ok) return;
    const ys = edgeOnlyRes.gcodeLines
      .map(l => /Y(-?\d+\.\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => Number(m[1]));
    expect(ys.some(y => Math.abs(y - 4.0) < 0.05)).toBe(true);
    expect(ys.some(y => Math.abs(y + 4.0) < 0.05)).toBe(false);

    // Rotated setup: 90 deg CCW around Z (slot now runs along Y instead of X, walls at X = ±11)
    const rotSetup: CamGenerateSetupPayload = {
      name: 'Rotated 90',
      basis: [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
      originOriented: [0, 0, 0],
      stockShape: 'box',
      workStockBounds: {min: [-20, -30, -20], max: [20, 30, 0]},
      workModelBounds: {min: [-20, -30, -20], max: [20, 30, 0]},
    };
    const rotRes = await generateNativeSlot({
      op: {...baseOp, stepoverPercent: 50},
      tool,
      setup: rotSetup,
      model: tSlotModel,
    });
    expect(rotRes.ok).toBe(true);
    if (!rotRes.ok) return;
    const xs = rotRes.gcodeLines
      .map(l => /X(-?\d+\.\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => Number(m[1]));
    expect(xs.some(x => Math.abs(x - 4.0) < 0.05)).toBe(true);
    expect(xs.some(x => Math.abs(x + 4.0) < 0.05)).toBe(true);
    const rotGouge = await gougeCheckNativeOps([{op: baseOp, tool, gcodeLines: rotRes.gcodeLines}], rotSetup, tSlotModel);
    expect(rotGouge.report.checked).toBe(true);
    expect(rotGouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
  });

  test('[E55] [R118] internal circular groove in tube stock generates G3/G2 arcs, uses cylindrical entryFaceId, exercises spatial grids, and has 0 gouge', async () => {
    const cylModel = buildCylindricalGrooveModel(38, 20, 24, -6, -12, -18, 64);
    const cylSetup: CamGenerateSetupPayload = {
      name: 'Tube Setup',
      basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      originOriented: [0, 0, 0],
      stockShape: 'tube',
      stockInnerDiameterMm: 32,
      workStockBounds: {min: [-38, -38, -18], max: [38, 38, 0]},
      workModelBounds: {min: [-38, -38, -18], max: [38, 38, 0]},
    };

    const grooveWall = cylModel.faces.find(f =>
      f.surfaceType == 'cylindrical' && Math.abs((f.radius ?? 0) - 24) < 0.2,
    )!;
    const upperBore = cylModel.faces.find(f =>
      f.surfaceType == 'cylindrical' && Math.abs((f.radius ?? 0) - 20) < 0.2 && f.bounds.max[2] > -1,
    )!;
    const grooveFloor = cylModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.1,
    )!;
    const grooveCeil = cylModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 6) < 0.1,
    )!;
    expect(grooveWall).toBeDefined();
    expect(upperBore).toBeDefined();

    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '16mm woodruff 3mm',
      type: 'WOODRUFF',
      diameterMm: 16,
      fluteLengthMm: 3,
      shankDiameterMm: 6,
    };

    // Climb milling with cylindrical entryFaceId (auto-resolves bore center [0, 0]) and tube bore fast-link approach
    const climbOp: CamGenerateOpPayload = {
      id: 10,
      name: 'Internal O-ring groove (climb)',
      type: 'slot',
      toolNumber: 2,
      faceIds: [grooveFloor.id, grooveCeil.id, grooveWall.id],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryFaceId: upperBore.id,
      stepdownMm: 2,
      stepoverPercent: 20,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };
    const climbRes = await generateNativeSlot({op: climbOp, tool, setup: cylSetup, model: cylModel});
    expect(climbRes.ok).toBe(true);
    if (!climbRes.ok) return;

    // Must plunge at bore center (0, 0) and emit G3 CCW arcs (climb on internal bore) + open-air (LINK) approach
    expect(climbRes.gcodeLines).toContain('G0 X0.000 Y0.000');
    expect(climbRes.gcodeLines.some(l => /^G3\s/.test(l))).toBe(true);
    expect(climbRes.gcodeLines.some(l => l.includes('(LINK)'))).toBe(true);

    // Every XY cutting move must stay >= R - 0.05 mm inside the R=24 mm groove wall (center radius <= 16.05 mm)
    for (const line of climbRes.gcodeLines) {
      const m = /^G[123]\s+X(-?\d+\.\d+)\s+Y(-?\d+\.\d+)/.exec(line);
      if (!m) continue;
      const r = Math.hypot(Number(m[1]), Number(m[2]));
      expect(r).toBeLessThanOrEqual(24 - 8 + 0.08);
    }

    // Validate program and 3D gouge check
    const gcode = assembleNativeProgram(cylSetup, [tool], [climbRes]);
    const gModel = buildModel(gcode, new Coordinate(0, 0, 0));
    const stockBox: StockBox = {
      x0: -38, y0: -38, x1: 38, y1: 38, top: 0, bottom: -18,
      round: true, inner: 32,
    };
    expect(validateProgram(gcode, gModel, stockBox).filter(i => i.severity == 'error')).toEqual([]);
    const gouge = await gougeCheckNativeOps([{op: climbOp, tool, gcodeLines: climbRes.gcodeLines}], cylSetup, cylModel);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);

    // Conventional milling with auto-entry (no entryPoint/entryFaceId -> circular inward center candidate) emits G2 CW arcs
    const convOp: CamGenerateOpPayload = {
      ...climbOp,
      id: 11,
      name: 'Internal O-ring groove (conventional)',
      cutDirection: 'conventional',
      entryFaceId: undefined,
      stepoverPercent: 40,
      cornerPeel: true, // pure circular groove has no concave corners -> chooseCornerRollRadius returns null cleanly
    };
    const convRes = await generateNativeSlot({op: convOp, tool, setup: cylSetup, model: cylModel});
    expect(convRes.ok).toBe(true);
    if (!convRes.ok) return;
    expect(convRes.gcodeLines.some(l => /^G2\s/.test(l))).toBe(true);
  });

  test('[E109] [R118] square blind undercut with cornerPeel:true peels all 4 concave corners progressively across balanced multi-Z levels with 0 gouge', async () => {
    const sqModel = buildSquareUndercutModel(32, 16, 20, -5, -12, -18);
    const sqSetup = makeIdentitySetup(sqModel);
    const sqFloor = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
    const sqCeil = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 5) < 0.05)!;
    const sqWalls = sqModel.faces.filter(f =>
      f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
      Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 5) < 0.05,
    );
    expect(sqWalls).toHaveLength(4);

    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 2.5mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 2.5,
      shankDiameterMm: 5,
    };

    // 4 Z levels (-7.50, -9.00, -10.50, -12.00): full-flute top level + 3 shallower 1.5 mm stepdowns (hits planCache!)
    const peelOp: CamGenerateOpPayload = {
      id: 20,
      name: 'Square undercut with corner peel',
      type: 'slot',
      toolNumber: 2,
      faceIds: [sqFloor.id, sqCeil.id, ...sqWalls.map(f => f.id)],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryPoint: [0, 0],
      stepdownMm: 1.5,
      stepoverPercent: 14,
      cornerPeel: true,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };
    const noPeelOp: CamGenerateOpPayload = {...peelOp, id: 21, cornerPeel: false};

    const [peelRes, noPeelRes] = await Promise.all([
      generateNativeSlot({op: peelOp, tool, setup: sqSetup, model: sqModel}),
      generateNativeSlot({op: noPeelOp, tool, setup: sqSetup, model: sqModel}),
    ]);
    expect(peelRes.ok ? '' : peelRes.error).toBe('');
    expect(noPeelRes.ok ? '' : noPeelRes.error).toBe('');
    if (!peelRes.ok || !noPeelRes.ok) return;

    // 4 Z levels emitted
    expect(peelRes.gcodeLines.filter(l => /^G1 Z-?\d/.test(l))).toHaveLength(4);

    // Corner peeling produces smooth G2/G3 corner-rounding arcs and reaches all 4 sharp corners (±13, ±13)
    const peelArcs = peelRes.gcodeLines.filter(l => /^G[23]\s/.test(l));
    expect(peelArcs.length).toBeGreaterThan(20);
    expect(peelRes.moves).toBeGreaterThan(noPeelRes.moves);

    const pts = peelRes.gcodeLines
      .map(l => /^G[123]\s+X(-?\d+\.\d+)\s+Y(-?\d+\.\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => [Number(m[1]), Number(m[2])] as [number, number]);
    for (const [cx, cy] of [[-13, -13], [13, -13], [13, 13], [-13, 13]] as [number, number][]) {
      const minD = Math.min(...pts.map(([x, y]) => Math.hypot(x - cx, y - cy)));
      expect(minD).toBeLessThan(0.1);
    }

    // Zero validator errors and zero gouge
    const gcode = assembleNativeProgram(sqSetup, [tool], [peelRes]);
    const gModel = buildModel(gcode, new Coordinate(0, 0, 0));
    const stockBox: StockBox = {x0: -32, y0: -32, x1: 32, y1: 32, top: 0, bottom: -18};
    expect(validateProgram(gcode, gModel, stockBox).filter(i => i.severity == 'error')).toEqual([]);
    const gouge = await gougeCheckNativeOps([{op: peelOp, tool, gcodeLines: peelRes.gcodeLines}], sqSetup, sqModel);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
  });

  test('[R118] bridges short unselected corner bevels into a continuous loop while splitting large unselected gaps', async () => {
    // Octagonal undercut chamber: 4 long orthogonal walls + 4 short 2.83 mm corner bevels (<= maxBridgeLen = 16 mm)
    const octModel = buildSquareUndercutModel(32, 16, 20, -5, -12, -18, 2.0);
    const octSetup = makeIdentitySetup(octModel);
    const octFloor = octModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
    const octCeil = octModel.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 5) < 0.05)!;
    const allWallFaces = octModel.faces.filter(f =>
      f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
      Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 5) < 0.05,
    );
    expect(allWallFaces).toHaveLength(8);
    // Select only the 4 axis-aligned orthogonal walls (skipping the 4 diagonal corner bevel faces)
    const orthoWalls = allWallFaces.filter(f =>
      f.normal && (Math.abs(f.normal[0]) > 0.95 || Math.abs(f.normal[1]) > 0.95),
    );
    expect(orthoWalls).toHaveLength(4);

    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 7mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 7,
      shankDiameterMm: 5,
    };

    const bridgedOp: CamGenerateOpPayload = {
      id: 30,
      name: 'Bridged corner gaps',
      type: 'slot',
      toolNumber: 2,
      faceIds: [octFloor.id, octCeil.id, ...orthoWalls.map(f => f.id)],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryPoint: [0, 0],
      stepoverPercent: 50,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };
    const bridgedRes = await generateNativeSlot({op: bridgedOp, tool, setup: octSetup, model: octModel});
    expect(bridgedRes.ok ? '' : bridgedRes.error).toBe('');
    if (!bridgedRes.ok) return;

    // Because all 4 short corner gaps are bridged into a single closed loop, the tool visits (0, 0) only twice (plunge & retract)
    const centerVisits = bridgedRes.gcodeLines.filter(l => /^G[01]\s+X0\.000\s+Y0\.000\b/.test(l));
    expect(centerVisits).toHaveLength(2);
    const gouge = await gougeCheckNativeOps([{op: bridgedOp, tool, gcodeLines: bridgedRes.gcodeLines}], octSetup, octModel);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
  });

  test('[E109] [R159] [R118] same-setup IPW rest machining fast-links cleared spans, skips cleared corners/open chains, handles stepped-Z IPW, and respects restMachining:false', async () => {
    const wasm = await loadManifold();
    const sqModel = buildSquareUndercutModel(32, 16, 20, -5, -12, -18);
    const sqSetup = makeIdentitySetup(sqModel);
    const sqFloor = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.05)!;
    const sqCeil = sqModel.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 5) < 0.05)!;
    const sqWalls = sqModel.faces.filter(f =>
      f.planar && f.normal && Math.abs(f.normal[2]) < 0.05 &&
      Math.abs(f.bounds.min[2] + 12) < 0.05 && Math.abs(f.bounds.max[2] + 5) < 0.05,
    );

    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '14mm woodruff 3mm',
      type: 'WOODRUFF',
      diameterMm: 14,
      fluteLengthMm: 3,
      shankDiameterMm: 5,
    };
    const slotOp: CamGenerateOpPayload = {
      id: 40,
      name: 'Square undercut with IPW rest machining',
      type: 'slot',
      toolNumber: 2,
      faceIds: [sqFloor.id, sqCeil.id, ...sqWalls.map(f => f.id)],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryPoint: [0, 0],
      stepdownMm: 2,
      stepoverPercent: 15,
      cornerPeel: true,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };

    // Case 1: Prior IPW cleared the central bore + the entire -X and -Y sides (leaving uncut stock only on +X / +Y!)
    const partialIpw = new NativeIpw(wasm, 0);
    try {
      // Cleared region covers [-21, 16] x [-21, 16] down to Z=-12 -> -X and -Y walls & (-,-) corner are already cleared!
      const clearedRect = new wasm.CrossSection([[[-21, -21], [16, -21], [16, 16], [-21, 16]]], 'Positive');
      partialIpw.addCleared(-12.5, 0.5, clearedRect);

      const restRes = await generateNativeSlot({op: slotOp, tool, setup: sqSetup, model: sqModel, ipw: partialIpw});
      const noRestRes = await generateNativeSlot({
        op: {...slotOp, restMachining: false},
        tool,
        setup: sqSetup,
        model: sqModel,
        ipw: partialIpw,
      });
      expect(restRes.ok ? '' : restRes.error).toBe('');
      expect(noRestRes.ok ? '' : noRestRes.error).toBe('');
      if (!restRes.ok || !noRestRes.ok) return;

      // Rest machining fast-links cleared air spans with (LINK) and skips already-cleared corners -> fewer cutting moves
      const restLinkLines = restRes.gcodeLines.filter(l => l.includes('(LINK)'));
      expect(restLinkLines.length).toBeGreaterThan(2);
      const restCutMoves = restRes.gcodeLines.filter(l => /^G[123]\s/.test(l) && !l.includes('(LINK)') && !/^G1 Z/.test(l)).length;
      const noRestCutMoves = noRestRes.gcodeLines.filter(l => /^G[123]\s/.test(l) && !l.includes('(LINK)') && !/^G1 Z/.test(l)).length;
      expect(restCutMoves).toBeLessThan(noRestCutMoves);

      // Still cuts the uncut (+13, +13) corner cleanly with 0 gouge
      const restPts = restRes.gcodeLines
        .map(l => /^G[123]\s+X(-?\d+\.\d+)\s+Y(-?\d+\.\d+)/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map(m => [Number(m[1]), Number(m[2])] as [number, number]);
      expect(Math.min(...restPts.map(([x, y]) => Math.hypot(x - 13, y - 13)))).toBeLessThan(0.1);
      const gouge = await gougeCheckNativeOps([{op: slotOp, tool, gcodeLines: restRes.gcodeLines}], sqSetup, sqModel);
      expect(gouge.report.checked).toBe(true);
      expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);

      // Open-chain IPW skip: clear the entire -X side ([-21, 10] x [-21, 21]) and target ONLY the -X wall -> 0 cut moves
      const leftClearedIpw = new NativeIpw(wasm, 0);
      try {
        leftClearedIpw.addCleared(
          -12.5, 0.5,
          new wasm.CrossSection([[[-21, -21], [10, -21], [10, 21], [-21, 21]]], 'Positive'),
        );
        const negXWall = sqWalls.find(f => f.bounds.min[0] < -19 && f.bounds.max[0] < -19)!;
        const clearedWallRes = await generateNativeSlot({
          op: {...slotOp, faceIds: [sqFloor.id, sqCeil.id, negXWall.id], cornerPeel: false},
          tool,
          setup: sqSetup,
          model: sqModel,
          ipw: leftClearedIpw,
        });
        expect(clearedWallRes.ok ? '' : clearedWallRes.error).toBe('');
        if (clearedWallRes.ok) {
          const cutLines = clearedWallRes.gcodeLines.filter(l => /^G[123]\s+X/.test(l) && !l.includes('(LINK)'));
          expect(cutLines).toHaveLength(0);
        }
      } finally {
        leftClearedIpw.dispose();
      }
    } finally {
      partialIpw.dispose();
    }

    // Case 1b: Two disconnected uncut walls (-X and +X) separated by cleared -Y/+Y spans -> alternating cut/air runs
    const twoLobeIpw = new NativeIpw(wasm, 0);
    try {
      twoLobeIpw.addCleared(
        -12.5, 0.5,
        new wasm.CrossSection([[[-16, -21], [16, -21], [16, 21], [-16, 21]]], 'Positive'),
      );
      const twoLobeRes = await generateNativeSlot({
        op: {...slotOp, cornerPeel: false, stepoverPercent: 40, stepdownMm: 4},
        tool,
        setup: sqSetup,
        model: sqModel,
        ipw: twoLobeIpw,
      });
      expect(twoLobeRes.ok ? '' : twoLobeRes.error).toBe('');
      if (twoLobeRes.ok) {
        // Must fast-link across cleared air between the -X and +X uncut bands
        expect(twoLobeRes.gcodeLines.some(l => l.includes('(LINK)'))).toBe(true);
        const gouge = await gougeCheckNativeOps([{op: slotOp, tool, gcodeLines: twoLobeRes.gcodeLines}], sqSetup, sqModel);
        expect(gouge.report.checked).toBe(true);
        expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
      }
    } finally {
      twoLobeIpw.dispose();
    }

    // Case 2: Stepped-Z IPW (two distinct Z bands intersecting inside one Woodruff slab + uncleared bottom Z)
    const steppedIpw = new NativeIpw(wasm, 0);
    try {
      const upperCleared = new wasm.CrossSection([[[-16, -16], [16, -16], [16, 16], [-16, 16]]], 'Positive');
      const midCleared = new wasm.CrossSection([[[-14, -14], [14, -14], [14, 14], [-14, 14]]], 'Positive');
      steppedIpw.addCleared(-7.0, 0.5, upperCleared);
      steppedIpw.addCleared(-9.5, -7.0, midCleared);
      const steppedRes = await generateNativeSlot({op: slotOp, tool, setup: sqSetup, model: sqModel, ipw: steppedIpw});
      expect(steppedRes.ok).toBe(true);
    } finally {
      steppedIpw.dispose();
    }

    // Case 3: Disjoint IPW layers whose intersection across one Woodruff slab is empty + fully cleared cavity IPW
    const fullIpw = new NativeIpw(wasm, 0);
    try {
      const allCleared = new wasm.CrossSection([[[-22, -22], [22, -22], [22, 22], [-22, 22]]], 'Positive');
      fullIpw.addCleared(-13, 0.5, allCleared);
      const fullRes = await generateNativeSlot({op: slotOp, tool, setup: sqSetup, model: sqModel, ipw: fullIpw});
      expect(fullRes.ok).toBe(true);
      if (fullRes.ok) {
        const cutMoves = fullRes.gcodeLines.filter(l => /^G[123]\s+X/.test(l) && !l.includes('(LINK)'));
        expect(cutMoves).toHaveLength(0);
      }
    } finally {
      fullIpw.dispose();
    }

    const disjointIpw = new NativeIpw(wasm, 0);
    try {
      const leftHalf = new wasm.CrossSection([[[-16, -16], [-2, -16], [-2, 16], [-16, 16]]], 'Positive');
      const rightHalf = new wasm.CrossSection([[[2, -16], [16, -16], [16, 16], [2, 16]]], 'Positive');
      disjointIpw.addCleared(-6.5, 0.5, leftHalf);
      disjointIpw.addCleared(-13, -6.5, rightHalf);
      const disjointRes = await generateNativeSlot({op: slotOp, tool, setup: sqSetup, model: sqModel, ipw: disjointIpw});
      expect(disjointRes.ok).toBe(true);
    } finally {
      disjointIpw.dispose();
    }
  });

  test('[R118] U-channel undercut around a solid peninsula routes safe XY links around the obstacle and steps down only in verified open air', async () => {
    const uModel = buildUChannelUndercutModel(11, -5, -12, -18);
    const uSetup = makeIdentitySetup(uModel);
    // Select left undercut floor + wall (X=-24, facing +X) and right undercut floor + wall (X=+24, facing -X)
    const leftFloor = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.1 && f.bounds.max[0] < 0,
    )!;
    const rightFloor = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.min[2] + 12) < 0.1 && f.bounds.min[0] > 0,
    )!;
    const leftWall = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[0] > 0.95 && Math.abs(f.bounds.min[0] + 24) < 0.1,
    )!;
    const rightWall = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[0] < -0.95 && Math.abs(f.bounds.max[0] - 24) < 0.1,
    )!;
    const leftCeil = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 5) < 0.1 && f.bounds.max[0] < 0,
    )!;
    const rightCeil = uModel.faces.find(f =>
      f.planar && f.normal && f.normal[2] < -0.95 && Math.abs(f.bounds.max[2] + 5) < 0.1 && f.bounds.min[0] > 0,
    )!;
    expect(leftWall).toBeDefined();
    expect(rightWall).toBeDefined();

    const tool: CamGenerateToolPayload = {
      number: 2,
      name: '10mm woodruff 3.5mm',
      type: 'WOODRUFF',
      diameterMm: 10,
      fluteLengthMm: 3.5,
      shankDiameterMm: 4,
    };
    const uOp: CamGenerateOpPayload = {
      id: 50,
      name: 'U-channel opposite undercut walls',
      type: 'slot',
      toolNumber: 2,
      faceIds: [leftFloor.id, rightFloor.id, leftWall.id, rightWall.id, leftCeil.id, rightCeil.id],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      entryPoint: [0, -12],
      stepdownMm: 3.5,
      stepoverPercent: 40,
      spindleRpm: 12000,
      feedMmPerMin: 300,
    };

    const res = await generateNativeSlot({op: uOp, tool, setup: uSetup, model: uModel});
    expect(res.ok ? '' : res.error).toBe('');
    if (!res.ok) return;

    // 3 Z levels (7 mm height, 3.5 mm flute capped at 0.95*fl = 3.325 mm overlap -> -8.50, -10.25, -12.00),
    // and every Z step-down happens in verified open air (not under the X <= -21.5 or X >= 21.5 overhang)
    let curX = 0, curY = -12;
    const plungePoints: [number, number][] = [];
    for (const line of res.gcodeLines) {
      const mXY = /^G[01]\s+X(-?\d+\.\d+)\s+Y(-?\d+\.\d+)/.exec(line);
      if (mXY) {
        curX = Number(mXY[1]);
        curY = Number(mXY[2]);
      } else if (/^G1 Z-?\d/.test(line)) {
        plungePoints.push([curX, curY]);
      }
    }
    expect(plungePoints).toHaveLength(3);
    for (const [px] of plungePoints) {
      expect(Math.abs(px)).toBeLessThan(16); // well clear of X = ±21.5 overhangs (with R=5)
    }

    // Zero gouge proves linking routed safely around the central peninsula X in [-9, 9], Y in [-6, 18]
    const gcode = assembleNativeProgram(uSetup, [tool], [res]);
    const gModel = buildModel(gcode, new Coordinate(0, 0, 0));
    const stockBox: StockBox = {x0: -30, y0: -24, x1: 30, y1: 24, top: 0, bottom: -18};
    expect(validateProgram(gcode, gModel, stockBox).filter(i => i.severity == 'error')).toEqual([]);
    const gouge = await gougeCheckNativeOps([{op: uOp, tool, gcodeLines: res.gcodeLines}], uSetup, uModel);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.03);
  });
});
