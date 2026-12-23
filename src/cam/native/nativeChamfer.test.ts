/**
 * @jest-environment node
 */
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
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, MoveKind} from '../../toolpath/gcodeModel';
import {simulateGrid} from '../../toolpath/heightGrid';
import type {StockBox} from '../../toolpath/stockBox';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {assembleNativeProgram, distPointToPolys, loadManifold, pointInPolys, sliceWorkMeshAtZ} from './nativeCamCommon';
import {generateNativeChamfer} from './nativeChamfer';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

interface FaceBuilder {
  addQuad(a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]): void
  addTri(a: [number, number, number], b: [number, number, number], c: [number, number, number]): void
  finishFace(): void
  build(name?: string): StepModel
}

function createBrepMeshBuilder(): FaceBuilder {
  const positions: number[] = [];
  const indices: number[] = [];
  const brepFaces: OcctBrepFace[] = [];
  const vertMap = new Map<string, number>();
  let faceFirstTri = 0;

  const vKey = (p: [number, number, number]) =>
    `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)},${Math.round(p[2] * 1e5)}`;

  const addVert = (p: [number, number, number]): number => {
    const k = vKey(p);
    let idx = vertMap.get(k);
    if (idx === undefined) {
      idx = positions.length / 3;
      positions.push(p[0], p[1], p[2]);
      vertMap.set(k, idx);
    }
    return idx;
  };

  const addTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const ia = addVert(a), ib = addVert(b), ic = addVert(c);
    if (ia == ib || ib == ic || ic == ia) return;
    indices.push(ia, ib, ic);
  };

  const addQuad = (a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]) => {
    addTri(a, b, c);
    addTri(a, c, d);
  };

  const finishFace = () => {
    const triCount = indices.length / 3;
    if (triCount > faceFirstTri) {
      brepFaces.push({first: faceFirstTri, last: triCount - 1});
      faceFirstTri = triCount;
    }
  };

  const build = (name = 'synthetic.step'): StepModel => {
    finishFace();
    const raw: OcctResult = {
      success: true,
      meshes: [{
        name: 'Part',
        brep_faces: brepFaces,
        attributes: {position: {array: positions}},
        index: {array: indices},
      }],
    };
    return buildStepModel(raw, name, 'local');
  };

  return {addQuad, addTri, finishFace, build};
}

/** Builds a clean watertight box [x0..x1] x [y0..y1] x [z0..z1] with 6 B-rep faces. */
function makeBoxModel(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): StepModel {
  const b = createBrepMeshBuilder();
  // Top (+Z)
  b.addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]); b.finishFace();
  // Bottom (-Z)
  b.addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]); b.finishFace();
  // Front (-Y)
  b.addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]); b.finishFace();
  // Back (+Y)
  b.addQuad([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]); b.finishFace();
  // Left (-X)
  b.addQuad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]); b.finishFace();
  // Right (+X)
  b.addQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]); b.finishFace();
  return b.build('box.step');
}

/**
 * Builds the [E68] test block: 80 x 40 x 20 mm ([-40..40] x [-20..20] x [-20..0])
 * with a 30 x 20 x 8 mm rectangular pocket ([-35..-5] x [-10..10] x [-8..0])
 * and a Ø10 through hole centered at (20, 0).
 */
function makeE68BlockModel(): StepModel {
  const b = createBrepMeshBuilder();
  const N = 48;
  const hx = 20, hy = 0, hr = 5;
  const ring = (r: number, z: number): [number, number, number][] =>
    Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      return [hx + r * Math.cos(a), hy + r * Math.sin(a), z];
    });

  // Left half (x in [-40, 0]): 8 conformal quads around pocket [-35..-5] x [-10..10], meeting x=0 cleanly
  const topHole = ring(hr, 0);
  const projBox = (a: number, z: number): [number, number, number] => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? 20 / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-9 ? 20 / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    return [hx + t * dx, hy + t * dy, z];
  };
  const dedupSort = (pts: [number, number, number][], key: (p: [number, number, number]) => number) => {
    pts.sort((a, b) => key(a) - key(b));
    return pts.filter((p, i) => i == 0 || Math.abs(key(p) - key(pts[i - 1])) > 1e-4);
  };
  const seamPts: [number, number, number][] = [];
  for (let i = 0; i < N; i++) {
    const p = projBox((2 * Math.PI * i) / N, 0);
    if (Math.abs(p[0]) < 1e-4) seamPts.push(p);
  }
  const sPts = dedupSort(seamPts, p => p[1]);

  b.addQuad([-40, -20, 0], [-35, -20, 0], [-35, -10, 0], [-40, -10, 0]);
  b.addQuad([-35, -20, 0], [-5, -20, 0], [-5, -10, 0], [-35, -10, 0]);
  b.addQuad([-40, 10, 0], [-35, 10, 0], [-35, 20, 0], [-40, 20, 0]);
  b.addQuad([-35, 10, 0], [-5, 10, 0], [-5, 20, 0], [-35, 20, 0]);
  b.addQuad([-40, -10, 0], [-35, -10, 0], [-35, 10, 0], [-40, 10, 0]);
  // Conformal strip x in [-5, 0] fanning strictly to actual projBox vertices on x=0
  const leftNodes: [number, number, number][] = [[-5, -20, 0], [-5, -10, 0], [-5, 10, 0], [-5, 20, 0]];
  let li = 0;
  for (let i = 0; i < sPts.length - 1; i++) {
    while (li < leftNodes.length - 2 && sPts[i][1] >= leftNodes[li + 1][1] - 1e-4) {
      b.addTri(leftNodes[li], sPts[i], leftNodes[li + 1]);
      li++;
    }
    b.addTri(leftNodes[li], sPts[i], sPts[i + 1]);
  }
  while (li < leftNodes.length - 1) {
    b.addTri(leftNodes[li], sPts[sPts.length - 1], leftNodes[li + 1]);
    li++;
  }
  // Right half (x in [0, 40], y in [-20, 20]) around hole (20, 0) R=5
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(topHole[i], projBox(a0, 0), projBox(a1, 0), topHole[j]);
  }
  b.finishFace();

  // Bottom face (-Z at z=-20) with hole at (20, 0) R=5
  b.addQuad([-40, -20, -20], [-40, 20, -20], [0, 20, -20], [0, -20, -20]);
  const botHole = ring(hr, -20);
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(botHole[j], projBox(a1, -20), projBox(a0, -20), botHole[i]);
  }
  b.finishFace();

  // Outer 4 walls (conformal along top/bottom boundary vertices so edges share vertices cleanly)
  const frontTopPts: [number, number, number][] = [[-40, -20, 0], [-35, -20, 0], [-5, -20, 0], [0, -20, 0]];
  const backTopPts: [number, number, number][] = [[0, 20, 0], [-5, 20, 0], [-35, 20, 0], [-40, 20, 0]];
  const rightTopPts: [number, number, number][] = [];
  for (let i = 0; i < N; i++) {
    const p = projBox((2 * Math.PI * i) / N, 0);
    if (Math.abs(p[1] + 20) < 1e-4) frontTopPts.push(p);
    if (Math.abs(p[1] - 20) < 1e-4) backTopPts.push(p);
    if (Math.abs(p[0] - 40) < 1e-4) rightTopPts.push(p);
  }
  const fPts = dedupSort(frontTopPts, p => p[0]);
  for (let i = 0; i < fPts.length - 1; i++) {
    b.addQuad([fPts[i][0], -20, -20], [fPts[i + 1][0], -20, -20], fPts[i + 1], fPts[i]);
  }
  b.finishFace(); // Front -Y
  const bPts = dedupSort(backTopPts, p => -p[0]);
  for (let i = 0; i < bPts.length - 1; i++) {
    b.addQuad([bPts[i][0], 20, -20], [bPts[i + 1][0], 20, -20], bPts[i + 1], bPts[i]);
  }
  b.finishFace(); // Back +Y
  // Left -X conformal at y=-10 and y=+10
  b.addQuad([-40, 20, -20], [-40, 10, -20], [-40, 10, 0], [-40, 20, 0]);
  b.addQuad([-40, 10, -20], [-40, -10, -20], [-40, -10, 0], [-40, 10, 0]);
  b.addQuad([-40, -10, -20], [-40, -20, -20], [-40, -20, 0], [-40, -10, 0]);
  b.finishFace(); // Left -X
  const rPts = dedupSort(rightTopPts, p => p[1]);
  for (let i = 0; i < rPts.length - 1; i++) {
    b.addQuad([40, rPts[i][1], -20], [40, rPts[i + 1][1], -20], rPts[i + 1], rPts[i]);
  }
  b.finishFace(); // Right +X

  // Pocket floor (+Z at z=-8)
  b.addQuad([-35, -10, -8], [-5, -10, -8], [-5, 10, -8], [-35, 10, -8]); b.finishFace();
  // Pocket walls (normals point INWARD into pocket)
  b.addQuad([-35, -10, -8], [-35, 10, -8], [-35, 10, 0], [-35, -10, 0]); b.finishFace(); // Left pocket wall (+X)
  b.addQuad([-5, 10, -8], [-5, -10, -8], [-5, -10, 0], [-5, 10, 0]); b.finishFace(); // Right pocket wall (-X)
  b.addQuad([-5, -10, -8], [-35, -10, -8], [-35, -10, 0], [-5, -10, 0]); b.finishFace(); // Front pocket wall (+Y)
  b.addQuad([-35, 10, -8], [-5, 10, -8], [-5, 10, 0], [-35, 10, 0]); b.finishFace(); // Back pocket wall (-Y)

  // Hole cylindrical wall (inward normals)
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    b.addQuad(botHole[i], topHole[i], topHole[j], botHole[j]);
  }
  b.finishFace();

  return b.build('e68-block.step');
}

/**
 * Builds a 40 x 40 x 20 mm block ([0..40] x [-20..20] x [-20..0]) with:
 * - A modelled 1 mm 45° planar bevel along the front top edge (y=-20, z=0..-1)
 * - A modelled 1 mm 45° conical countersink on a Ø10 hole at (20, 0) (R=5 at z=-1 to R=6 at z=0)
 */
function makeModelledChamferBlock(): StepModel {
  const b = createBrepMeshBuilder();
  const N = 48;
  const hx = 20, hy = 0;
  const rBot = 5, rTop = 6;
  const ring = (r: number, z: number): [number, number, number][] =>
    Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      return [hx + r * Math.cos(a), hy + r * Math.sin(a), z];
    });

  const projTopRect = (a: number): [number, number, number] => {
    // Top face rectangle is [0..40] x [-19..20]
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = dx > 1e-9 ? (40 - hx) / dx : dx < -1e-9 ? (0 - hx) / dx : Infinity;
    const ty = dy > 1e-9 ? (20 - hy) / dy : dy < -1e-9 ? (-19 - hy) / dy : Infinity;
    const t = Math.min(tx, ty);
    return [hx + t * dx, hy + t * dy, 0];
  };
  const projBotRect = (a: number): [number, number, number] => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = dx > 1e-9 ? (40 - hx) / dx : dx < -1e-9 ? (0 - hx) / dx : Infinity;
    const ty = dy > 1e-9 ? (20 - hy) / dy : dy < -1e-9 ? (-20 - hy) / dy : Infinity;
    const t = Math.min(tx, ty);
    return [hx + t * dx, hy + t * dy, -20];
  };

  const cskTop = ring(rTop, 0);
  const cskBot = ring(rBot, -1);
  const boreBot = ring(rBot, -20);

  // Face 1: Top face (+Z at z=0), spanning x in [0..40], y in [-19..20] around R=6 circle
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(cskTop[i], projTopRect(a0), projTopRect(a1), cskTop[j]);
  }
  b.finishFace();

  // Face 2: Modelled 45° planar front bevel: (y=-20, z=-1) to (y=-19, z=0), outward normal (0, -0.707, +0.707)
  b.addQuad([0, -20, -1], [40, -20, -1], [40, -19, 0], [0, -19, 0]);
  b.finishFace();

  // Face 3: Modelled 45° conical countersink: R=5 at z=-1 to R=6 at z=0, outward normal pointing inward & up
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    b.addQuad(cskBot[i], cskTop[i], cskTop[j], cskBot[j]);
  }
  b.finishFace();

  // Face 4: Bore cylindrical wall (R=5, z=-20..-1)
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    b.addQuad(boreBot[i], cskBot[i], cskBot[j], boreBot[j]);
  }
  b.finishFace();

  // Face 5: Bottom face (-Z at z=-20)
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(boreBot[j], projBotRect(a1), projBotRect(a0), boreBot[i]);
  }
  b.finishFace();

  // Outer walls
  b.addQuad([0, -20, -20], [40, -20, -20], [40, -20, -1], [0, -20, -1]); b.finishFace(); // Front
  b.addQuad([40, 20, -20], [0, 20, -20], [0, 20, 0], [40, 20, 0]); b.finishFace(); // Back
  // Left (-X) with chamfer corner
  b.addQuad([0, 20, -20], [0, -20, -20], [0, -20, -1], [0, 20, -1]);
  b.addQuad([0, 20, -1], [0, -20, -1], [0, -19, 0], [0, 20, 0]);
  b.finishFace();
  // Right (+X) with chamfer corner
  b.addQuad([40, -20, -20], [40, 20, -20], [40, 20, -1], [40, -20, -1]);
  b.addQuad([40, -20, -1], [40, 20, -1], [40, 20, 0], [40, -19, 0]);
  b.finishFace();

  return b.build('modelled-chamfer.step');
}

/**
 * Builds a stepped block with a CONCAVE 45° bevel at the base of the upper wall:
 * Lower floor at z=-10 (x in [0..40]), concave 45° bevel from (x=19, z=-10) to (x=20, z=-9),
 * upper wall rising from z=-9 to z=0 at x=20!
 */
function makeConcaveBevelModel(): StepModel {
  const b = createBrepMeshBuilder();
  const y0 = -10, y1 = 10;
  // Lower shelf floor (+Z at z=-10, x in [0..19])
  b.addQuad([0, y0, -10], [19, y0, -10], [19, y1, -10], [0, y1, -10]); b.finishFace();
  // Concave 45° bevel: (x=19, z=-10) to (x=20, z=-9), outward normal (-0.707, 0, +0.707)
  b.addQuad([19, y0, -10], [20, y0, -9], [20, y1, -9], [19, y1, -10]); b.finishFace();
  // Rising vertical wall above bevel (x=20, z=-9..0), outward normal (-1, 0, 0)
  b.addQuad([20, y0, -9], [20, y0, 0], [20, y1, 0], [20, y1, -9]); b.finishFace();
  // Upper top face (+Z at z=0, x in [20..40])
  b.addQuad([20, y0, 0], [40, y0, 0], [40, y1, 0], [20, y1, 0]); b.finishFace();
  // Bottom (-Z at z=-20)
  b.addQuad([0, y0, -20], [0, y1, -20], [40, y1, -20], [40, y0, -20]); b.finishFace();
  // Outer left wall (-X at x=0, z=-20..-10)
  b.addQuad([0, y1, -20], [0, y0, -20], [0, y0, -10], [0, y1, -10]); b.finishFace();
  // Outer right wall (+X at x=40, z=-20..0)
  b.addQuad([40, y0, -20], [40, y1, -20], [40, y1, 0], [40, y0, 0]); b.finishFace();
  // Front (-Y) and Back (+Y)
  b.addQuad([0, y0, -20], [40, y0, -20], [40, y0, -10], [0, y0, -10]);
  b.addQuad([19, y0, -10], [40, y0, -10], [40, y0, -9], [20, y0, -9]);
  b.addQuad([20, y0, -9], [40, y0, -9], [40, y0, 0], [20, y0, 0]);
  b.finishFace();
  b.addQuad([40, y1, -20], [0, y1, -20], [0, y1, -10], [40, y1, -10]);
  b.addQuad([40, y1, -10], [19, y1, -10], [20, y1, -9], [40, y1, -9]);
  b.addQuad([40, y1, -9], [20, y1, -9], [20, y1, 0], [40, y1, 0]);
  b.finishFace();
  return b.build('concave-bevel.step');
}

/** Builds a stepped ledge (shelf x in [0..3] at z=-10, wall rising at x=3 up to z=0) for collision tests. */
function makeNarrowLedgeModel(): StepModel {
  const b = createBrepMeshBuilder();
  const y0 = -10, y1 = 10;
  // Narrow lower shelf at z=-10 (x in [0..3])
  b.addQuad([0, y0, -10], [3, y0, -10], [3, y1, -10], [0, y1, -10]); b.finishFace();
  // Tall wall rising at x=3 from z=-10 to z=0
  b.addQuad([3, y0, -10], [3, y0, 0], [3, y1, 0], [3, y1, -10]); b.finishFace();
  // Upper top at z=0 (x in [3..20])
  b.addQuad([3, y0, 0], [20, y0, 0], [20, y1, 0], [3, y1, 0]); b.finishFace();
  // Bottom at z=-20
  b.addQuad([0, y0, -20], [0, y1, -20], [20, y1, -20], [20, y0, -20]); b.finishFace();
  // Outer left (-X at x=0, z=-20..-10)
  b.addQuad([0, y1, -20], [0, y0, -20], [0, y0, -10], [0, y1, -10]); b.finishFace();
  // Outer right (+X at x=20, z=-20..0)
  b.addQuad([20, y0, -20], [20, y1, -20], [20, y1, 0], [20, y0, 0]); b.finishFace();
  // Front & back
  b.addQuad([0, y0, -20], [20, y0, -20], [20, y0, -10], [0, y0, -10]);
  b.addQuad([3, y0, -10], [20, y0, -10], [20, y0, 0], [3, y0, 0]);
  b.finishFace();
  b.addQuad([20, y1, -20], [0, y1, -20], [0, y1, -10], [20, y1, -10]);
  b.addQuad([20, y1, -10], [3, y1, -10], [3, y1, 0], [20, y1, 0]);
  b.finishFace();
  return b.build('narrow-ledge.step');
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

function stockBoxFromSetup(setup: CamGenerateSetupPayload): StockBox {
  const {min, max} = setup.workStockBounds;
  return {x0: min[0], x1: max[0], y0: min[1], y1: max[1], bottom: min[2], top: max[2]};
}

function makeOp(overrides: Partial<CamGenerateOpPayload> = {}): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Chamfer 1',
    type: 'chamfer',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'outside',
    cutDirection: 'climb',
    chamferWidthMm: 1,
    extraDepthMm: 0.1,
    spindleRpm: 12000,
    feedMmPerMin: 600,
    ...overrides,
  };
}

function makeTool(overrides: Partial<CamGenerateToolPayload> = {}): CamGenerateToolPayload {
  return {
    number: 1,
    name: '12mm 90deg chamfer',
    type: 'CHAMFER',
    diameterMm: 12,
    tipAngleDeg: 90,
    ...overrides,
  };
}

// ------------------------------------------------------------------ Tests

describe('Native TypeScript/WASM chamfer ([R131], [E68])', () => {
  test('[R131] tool validation: allows CHAMFER/V/SPOT_DRILL/COUNTER; refuses non-chamfer tools, V without tipAngleDeg, and oversized width', async () => {
    const model = makeBoxModel(-20, 20, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const topEdge = model.edges.find(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01)!;
    const edgeFaces: [number, number][] = [[topEdge.faceIds[0], topEdge.faceIds[1]]];

    // Allowed tool types (CHAMFER, SPOT_DRILL, COUNTER default to 90° when tipAngleDeg omitted; V requires tipAngleDeg)
    for (const tool of [
      makeTool({type: 'CHAMFER', tipAngleDeg: undefined}),
      makeTool({type: 'SPOT_DRILL', tipAngleDeg: undefined}),
      makeTool({type: 'COUNTER', tipAngleDeg: undefined}),
      makeTool({type: 'V', tipAngleDeg: 60}),
    ]) {
      const r = await generateNativeChamfer({op: makeOp({edgeFaces}), tool, setup, model});
      expect(r.ok).toBe(true);
    }

    // Refused tool types
    for (const badType of ['FLAT', 'DRILL', 'WOODRUFF', 'BALL']) {
      const r = await generateNativeChamfer({
        op: makeOp({edgeFaces}),
        tool: makeTool({type: badType}),
        setup,
        model,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('needs a chamfer, V-bit, spot drill or countersink tool');
    }

    // V-bit without tipAngleDeg refused
    const vNoAngle = await generateNativeChamfer({
      op: makeOp({edgeFaces}),
      tool: makeTool({type: 'V', name: '12mm v-bit', tipAngleDeg: undefined}),
      setup,
      model,
    });
    expect(vNoAngle.ok).toBe(false);
    if (!vNoAngle.ok) expect(vNoAngle.error).toContain('no tip angle');

    // Out-of-range tipAngleDeg refused
    const vBadAngle = await generateNativeChamfer({
      op: makeOp({edgeFaces}),
      tool: makeTool({type: 'V', tipAngleDeg: 180}),
      setup,
      model,
    });
    expect(vBadAngle.ok).toBe(false);

    // Invalid diameter refused
    const badDia = await generateNativeChamfer({
      op: makeOp({edgeFaces}),
      tool: makeTool({diameterMm: 0}),
      setup,
      model,
    });
    expect(badDia.ok).toBe(false);

    // Oversized chamferWidthMm refused (6 mm + 0.1 mm extra = 6.1 mm > 6.0 mm radius)
    const tooWide = await generateNativeChamfer({
      op: makeOp({edgeFaces, chamferWidthMm: 6, extraDepthMm: 0.1}),
      tool: makeTool({diameterMm: 12, tipAngleDeg: 90}),
      setup,
      model,
    });
    expect(tooWide.ok).toBe(false);
    if (!tooWide.ok) expect(tooWide.error).toContain('needs a cutting radius of 6.100 mm');

    // Missing chamferWidthMm on sharp edges refused
    const noWidth = await generateNativeChamfer({
      op: makeOp({edgeFaces, chamferWidthMm: undefined}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(noWidth.ok).toBe(false);
    if (!noWidth.ok) expect(noWidth.error).toContain('chamferWidthMm');
  });

  test('[E68] [R131] outer perimeter, pocket rim, hole rim, and 60° V-bit cone math + simulateGrid verification', async () => {
    const model = makeE68BlockModel();
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    const topFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2]) < 0.01)!;
    const topEdges = topFace.edgeIds.map(id => model.edges[id - 1]);
    const inPocket = (e: StepModel['edges'][number]) =>
      e.bounds.min[0] > -35.1 && e.bounds.max[0] < -4.9 && Math.abs(e.bounds.max[1]) < 10.1;

    const rimEdges = topEdges.filter(e => e.kind == 'straight' && inPocket(e));
    const outlineEdges = topEdges.filter(e => e.kind == 'straight' && !inPocket(e));
    const holeEdge = topEdges.find(e => e.kind == 'circular')!;
    expect(rimEdges).toHaveLength(4);
    expect(outlineEdges).toHaveLength(4);
    expect(holeEdge).toBeDefined();

    // (a) Pocket rim chamfer: 1 mm wide, 0.1 mm extra -> Z-1.100, offset 0.1 mm inside pocket, CCW (climb)
    const rimRes = await generateNativeChamfer({
      op: makeOp({
        id: 1, name: 'Pocket rim chamfer',
        edgeFaces: rimEdges.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 1, extraDepthMm: 0.1, cutDirection: 'climb',
      }),
      tool, setup, model,
    });
    expect(rimRes.ok).toBe(true);
    if (!rimRes.ok) return;
    const rimGcode = assembleNativeProgram(setup, [tool], [rimRes]);
    const rimGm = buildModel(rimGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(rimGcode, rimGm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const rimCuts = rimGm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -1e-3 && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4));
    expect(rimCuts.length).toBeGreaterThanOrEqual(4);
    expect(rimCuts.every(m => Math.abs(m.z1 + 1.1) < 1e-3)).toBe(true);
    expect(Math.min(...rimCuts.map(m => m.x1))).toBeCloseTo(-34.9, 3);
    expect(Math.max(...rimCuts.map(m => m.x1))).toBeCloseTo(-5.1, 3);
    expect(Math.min(...rimCuts.map(m => m.y1))).toBeCloseTo(-9.9, 3);
    expect(Math.max(...rimCuts.map(m => m.y1))).toBeCloseTo(9.9, 3);
    // Verify CCW (signed area > 0) for climb inside pocket
    let rimArea2 = 0;
    for (const m of rimCuts) rimArea2 += m.x0 * m.y1 - m.x1 * m.y0;
    expect(rimArea2).toBeGreaterThan(0);

    // Height-grid simulation removes the 1.1 mm deep V groove cleanly along the pocket rim
    const mesh = await simulateGrid(rimGm, stock);
    const grooved: number[] = [];
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i], y = mesh.positions[i + 1], z = mesh.positions[i + 2];
      if (z < -0.5 && z > -19 && Math.abs(x + 34.9) < 0.3 && Math.abs(y) < 9) {
        grooved.push(z);
      }
    }
    expect(grooved.length).toBeGreaterThan(50);
    expect(Math.min(...grooved)).toBeCloseTo(-1.1, 1);

    // (b) Outer perimeter chamfer: 0.1 mm outside block (±40.1, ±20.1), CW (climb), rounded G2 corners
    const outRes = await generateNativeChamfer({
      op: makeOp({
        id: 2, name: 'Outline chamfer',
        edgeFaces: outlineEdges.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 1, extraDepthMm: 0.1, cutDirection: 'climb',
      }),
      tool, setup, model,
    });
    expect(outRes.ok).toBe(true);
    if (!outRes.ok) return;
    const outGcode = assembleNativeProgram(setup, [tool], [outRes]);
    const outGm = buildModel(outGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(outGcode, outGm, stock).filter(i => i.severity == 'error')).toEqual([]);
    const outCuts = outGm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -1e-3 && (m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4));
    expect(outCuts.every(m => Math.abs(m.z1 + 1.1) < 1e-3)).toBe(true);
    expect(Math.max(...outCuts.map(m => Math.abs(m.x1)))).toBeCloseTo(40.1, 3);
    expect(Math.max(...outCuts.map(m => Math.abs(m.y1)))).toBeCloseTo(20.1, 3);
    expect(outGcode).toMatch(/G2 X[\d.-]+ Y[\d.-]+ Z-1\.100/); // CW roll-around arcs on convex corners

    // (c) Circular hole rim chamfer: R=5 -> offset inside to R=4.9, single CCW G3 arc!
    const holeRes = await generateNativeChamfer({
      op: makeOp({
        id: 3, name: 'Hole rim chamfer',
        edgeFaces: [[holeEdge.faceIds[0], holeEdge.faceIds[1]]],
        chamferWidthMm: 1, extraDepthMm: 0.1, cutDirection: 'climb',
      }),
      tool, setup, model,
    });
    expect(holeRes.ok).toBe(true);
    if (!holeRes.ok) return;
    const holeGcode = assembleNativeProgram(setup, [tool], [holeRes]);
    const holeGm = buildModel(holeGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(holeGcode, holeGm, stock).filter(i => i.severity == 'error')).toEqual([]);
    expect(holeGcode).toContain('G0 X24.900 Y0.000');
    expect(holeGcode).toMatch(/G3 X24\.900 Y0\.000 Z-1\.100 I-4\.900 J0\.000/);

    // (d) 60° V-bit cone math check: w=0.5, extra=0.2 -> tan(30°)=0.57735, zCut=-(0.5/tan30 + 0.2)=-1.066, offset=0.2*tan30=0.1155
    const v60 = makeTool({number: 2, name: '10mm 60deg v', type: 'V', diameterMm: 10, tipAngleDeg: 60});
    const v60Res = await generateNativeChamfer({
      op: makeOp({
        id: 4, toolNumber: 2, name: '60deg hole chamfer',
        edgeFaces: [[holeEdge.faceIds[0], holeEdge.faceIds[1]]],
        chamferWidthMm: 0.5, extraDepthMm: 0.2, cutDirection: 'conventional',
      }),
      tool: v60, setup, model,
    });
    expect(v60Res.ok).toBe(true);
    if (!v60Res.ok) return;
    const tan30 = Math.tan(Math.PI / 6);
    const expectedZ = -(0.5 / tan30 + 0.2);
    const expectedR = 5 - 0.2 * tan30;
    const v60Gcode = assembleNativeProgram(setup, [v60], [v60Res]);
    const v60Gm = buildModel(v60Gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(v60Gcode, v60Gm, stock).filter(i => i.severity == 'error')).toEqual([]);
    const v60Arc = v60Gm.moves.find(m => m.arc)!;
    expect(v60Arc.z1).toBeCloseTo(expectedZ, 2);
    expect(v60Arc.arc!.r).toBeCloseTo(expectedR, 2);
    expect(v60Arc.arc!.sweep).toBeLessThan(0); // CW = conventional inside hole
  });

  test('[E68] [R131] modelled 45° planar bevel face & conical countersink + faceIds horizontal/wall modes', async () => {
    const model = makeModelledChamferBlock();
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    const bevelFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.5 && f.normal[2] < 0.9)!;
    const coneFace = model.faces.find(f => f.surfaceType == 'curved' && f.bounds.min[2] > -1.05)!;
    expect(bevelFace).toBeDefined();
    expect(coneFace).toBeDefined();

    // Cut both modelled bevel faces to their own 1 mm width (chamferWidthMm omitted!)
    const res = await generateNativeChamfer({
      op: makeOp({
        name: 'Modelled bevels',
        faceIds: [coneFace.id, bevelFace.id],
        chamferWidthMm: undefined,
        extraDepthMm: 0.1,
      }),
      tool, setup, model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toContain(`face #${coneFace.id}`);
    expect(res.message).toContain(`face #${bevelFace.id}`);
    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);
    // Countersink bottom edge is R=5 at Z=-1 -> tool runs CCW at R=4.9, Z=-1.100
    expect(gcode).toMatch(/G3 X24\.900 Y0\.000 Z-1\.100 I-4\.900 J0\.000/);
    // Front bevel bottom edge is at y=-20, Z=-1 -> tool runs at y=-20.100, Z=-1.100
    expect(gcode).toContain('Y-20.100 Z-1.100');

    // Wrong tool angle (60° tool on 45° bevel) refused
    const wrongAngle = await generateNativeChamfer({
      op: makeOp({faceIds: [coneFace.id], chamferWidthMm: undefined}),
      tool: makeTool({diameterMm: 10, tipAngleDeg: 60}),
      setup, model,
    });
    expect(wrongAngle.ok).toBe(false);
    if (!wrongAngle.ok) expect(wrongAngle.error).toContain('needs a 90.0° tool');

    // Horizontal top face in faceIds collects all convex top edges
    const box = makeBoxModel(-20, 20, -10, 10, -10, 0);
    const boxSetup = makeIdentitySetup(box);
    const boxTop = box.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const faceRes = await generateNativeChamfer({
      op: makeOp({faceIds: [boxTop.id], chamferWidthMm: 0.5, stepdownMm: 0.3}),
      tool, setup: boxSetup, model: box,
    });
    expect(faceRes.ok).toBe(true);
    if (!faceRes.ok) return;
    const faceGcode = assembleNativeProgram(boxSetup, [tool], [faceRes]);
    const faceGm = buildModel(faceGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(faceGcode, faceGm, stockBoxFromSetup(boxSetup)).filter(i => i.severity == 'error')).toEqual([]);
    // Stepdown 0.3 mm down to Z=-0.600 produces 2 distinct cutting Z levels (-0.300 and -0.600)
    const cutZs = new Set(faceGm.moves.filter(m => m.kind == MoveKind.Feed).map(m => Number(m.z1.toFixed(3))));
    expect(cutZs.size).toBe(2);
    expect([...cutZs].sort((a, b) => b - a)).toEqual([-0.3, -0.6]);

    // Vertical wall in faceIds (both planar wall and cylindrical hole wall) extracts its top rim edge
    const e68 = makeE68BlockModel();
    const e68Setup = makeIdentitySetup(e68);
    const holeWall = e68.faces.find(f => f.surfaceType == 'cylindrical')!;
    const frontWall = e68.faces.find(f => f.planar && f.normal && f.normal[1] < -0.95 && Math.abs(f.bounds.min[1] + 20) < 0.01)!;
    expect(holeWall).toBeDefined();
    expect(frontWall).toBeDefined();
    const wallRes = await generateNativeChamfer({
      op: makeOp({faceIds: [holeWall.id, frontWall.id], chamferWidthMm: 0.5, extraDepthMm: 0.1}),
      tool, setup: e68Setup, model: e68,
    });
    expect(wallRes.ok).toBe(true);
    if (!wallRes.ok) return;
    const wallGcode = assembleNativeProgram(e68Setup, [tool], [wallRes]);
    const wallGm = buildModel(wallGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(wallGcode, wallGm, stockBoxFromSetup(e68Setup)).filter(i => i.severity == 'error')).toEqual([]);
    expect(wallGcode).toMatch(/G3 X24\.900 Y0\.000 Z-0\.600/);
    expect(wallGcode).toContain('Y-20.100 Z-0.600');

    // Modelled 45° chamfer face ending on a horizontal floor uses 0 extra depth (tip stops on floor)
    const onFloorB = createBrepMeshBuilder();
    // Upper top z=0 (x in [10..20]), 45° bevel from (x=10, z=0) down to (x=9, z=-1), lower floor z=-1 (x in [0..9])
    onFloorB.addQuad([10, -10, 0], [20, -10, 0], [20, 10, 0], [10, 10, 0]); onFloorB.finishFace();
    onFloorB.addQuad([9, -10, -1], [10, -10, 0], [10, 10, 0], [9, 10, -1]); onFloorB.finishFace();
    onFloorB.addQuad([0, -10, -1], [9, -10, -1], [9, 10, -1], [0, 10, -1]); onFloorB.finishFace();
    onFloorB.addQuad([0, -10, -10], [0, 10, -10], [20, 10, -10], [20, -10, -10]); onFloorB.finishFace();
    onFloorB.addQuad([0, 10, -10], [0, -10, -10], [0, -10, -1], [0, 10, -1]); onFloorB.finishFace();
    onFloorB.addQuad([20, -10, -10], [20, 10, -10], [20, 10, 0], [20, -10, 0]); onFloorB.finishFace();
    onFloorB.addQuad([0, -10, -10], [20, -10, -10], [20, -10, -1], [0, -10, -1]);
    onFloorB.addQuad([9, -10, -1], [20, -10, -1], [20, -10, 0], [10, -10, 0]); onFloorB.finishFace();
    onFloorB.addQuad([20, 10, -10], [0, 10, -10], [0, 10, -1], [20, 10, -1]);
    onFloorB.addQuad([20, 10, -1], [9, 10, -1], [10, 10, 0], [20, 10, 0]); onFloorB.finishFace();
    const onFloorModel = onFloorB.build('on-floor-bevel.step');
    const onFloorSetup = makeIdentitySetup(onFloorModel);
    const floorBevel = onFloorModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.5 && f.normal[2] < 0.9)!;
    const floorBevelRes = await generateNativeChamfer({
      op: makeOp({faceIds: [floorBevel.id], chamferWidthMm: undefined, extraDepthMm: 0.25}),
      tool, setup: onFloorSetup, model: onFloorModel,
    });
    expect(floorBevelRes.ok).toBe(true);
    if (!floorBevelRes.ok) return;
    const fbGcode = assembleNativeProgram(onFloorSetup, [tool], [floorBevelRes]);
    const fbGm = buildModel(fbGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(fbGcode, fbGm, stockBoxFromSetup(onFloorSetup)).filter(i => i.severity == 'error')).toEqual([]);
    const fbFeedZs = fbGm.moves.filter(m => m.kind == MoveKind.Feed).map(m => m.z1);
    expect(Math.min(...fbFeedZs)).toBeCloseTo(-1.0, 3); // 0 extra depth -> tip stops cleanly on Z=-1.000 floor!
  });

  test('[R131] open chain of 3 connected edges cuts continuously with ONLY ONE plunge', async () => {
    const model = makeBoxModel(-20, 20, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    // Select 3 of the 4 top edges (front 40 + right 20 + back 40 = 100 mm open chain)
    const topEdges = model.edges.filter(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
    expect(topEdges).toHaveLength(4);
    const open3 = topEdges.filter(e => !(Math.abs(e.bounds.min[0] + 20) < 0.01 && Math.abs(e.bounds.max[0] + 20) < 0.01));
    expect(open3).toHaveLength(3);

    const res = await generateNativeChamfer({
      op: makeOp({
        name: 'Open 3-edge chain',
        edgeFaces: open3.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 0.5, extraDepthMm: 0.1,
      }),
      tool, setup, model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toContain('1 edge chain(s)');

    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);

    let cutLen = 0;
    let plunges = 0;
    for (const m of gm.moves) {
      if (m.kind != MoveKind.Rapid && m.z1 < -0.05 && Math.abs(m.z1 - m.z0) < 1e-6) {
        cutLen += m.arc ? Math.abs(m.arc.sweep) * m.arc.r : Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
      }
      if (m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1) {
        plunges++;
      }
    }
    expect(plunges).toBe(1);
    expect(cutLen).toBeGreaterThan(99.5);
  });

  test('[R131] concave 45° bevel refusal and raised-wall collision refusal', async () => {
    const concaveModel = makeConcaveBevelModel();
    const concaveSetup = makeIdentitySetup(concaveModel);
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    const bevelFace = concaveModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.5 && f.normal[2] < 0.9)!;
    expect(bevelFace).toBeDefined();

    const refused = await generateNativeChamfer({
      op: makeOp({faceIds: [bevelFace.id], chamferWidthMm: undefined}),
      tool, setup: concaveSetup, model: concaveModel,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain('concave bevel under a wall');

    // Raised-wall collision check: outer edge at x=0, z=-10 on a 3 mm narrow ledge next to a wall rising at x=3 to z=0.
    // A Ø12 chamfer tool (R=6 mm) has center at x=-0.1, so its cone/shank extends to x=+5.9, colliding with the wall at x=3!
    const ledgeModel = makeNarrowLedgeModel();
    const ledgeSetup = makeIdentitySetup(ledgeModel);
    const ledgeEdge = ledgeModel.edges.find(
      e => Math.abs(e.bounds.min[2] + 10) < 0.01 && Math.abs(e.bounds.max[2] + 10) < 0.01 &&
        Math.abs(e.bounds.min[0]) < 0.01 && Math.abs(e.bounds.max[0]) < 0.01,
    )!;
    expect(ledgeEdge).toBeDefined();

    const collideRes = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[ledgeEdge.faceIds[0], ledgeEdge.faceIds[1]]], chamferWidthMm: 0.5}),
      tool: makeTool({diameterMm: 12, tipAngleDeg: 90}),
      setup: ledgeSetup,
      model: ledgeModel,
    });
    expect(collideRes.ok).toBe(false);
    if (!collideRes.ok) expect(collideRes.error).toMatch(/collides/i);

    // Same ledge edge with a compact Ø4 chamfer tool (R=2 mm, reaches x=1.9 < 3.0) succeeds cleanly!
    const clearRes = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[ledgeEdge.faceIds[0], ledgeEdge.faceIds[1]]], chamferWidthMm: 0.5}),
      tool: makeTool({diameterMm: 4, tipAngleDeg: 90}),
      setup: ledgeSetup,
      model: ledgeModel,
    });
    expect(clearRes.ok).toBe(true);
  });

  test('[R131] Body.STEP: 4x bayonet entry rim edges (continuous chains, <100ms), counterbore bore rim, and concave bevel refusal', async () => {
    const bodyPath = path.join(__dirname, '../../../models/Body.STEP');
    if (!fs.existsSync(bodyPath)) return;

    const bytes = new Uint8Array(fs.readFileSync(bodyPath));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const base = defaultSetup('Setup 1');
    const chamferSetup: CamSetup = {...base, up: {kind: 'axis', axis: '-Y'}};
    const evalSetup = evaluateSetup(chamferSetup, model, stockAlong(chamferSetup, {marginTopMm: 0}));
    const setup: CamGenerateSetupPayload = {
      name: 'Setup 1',
      basis: evalSetup.basis,
      originOriented: evalSetup.originOriented,
      stockShape: evalSetup.stockShape,
      stockInnerDiameterMm: evalSetup.stockInnerDiameter,
      workStockBounds: evalSetup.workStockBounds,
      workModelBounds: evalSetup.workModelBounds,
    };
    const stock = stockBoxFromSetup(setup);

    // Warm up manifold WASM once before timing
    await loadManifold();

    // 1. 4x bayonet entry top rim edges with T3 12.7mm v 90°
    const bayonetEdgeIds = [51, 116, 117, 120, 121, 122, 123, 128, 129, 130, 131, 134, 135];
    const bayonetEdgeFaces: [number, number][] = bayonetEdgeIds.map(id => {
      const e = model.edges[id - 1];
      return [e.faceIds[0], e.faceIds[1]];
    });
    const t3 = makeTool({number: 3, name: '12.7mm 90deg v 4FL', type: 'V', diameterMm: 12.7, tipAngleDeg: 90});

    const t0 = performance.now();
    const bayonetRes = await generateNativeChamfer({
      op: makeOp({
        id: 1,
        name: 'Chamfer 4x bayonet entry',
        toolNumber: 3,
        edgeFaces: bayonetEdgeFaces,
        cutDirection: 'climb',
        chamferWidthMm: 0.5,
        extraDepthMm: 0.1,
        spindleRpm: 6000,
        feedMmPerMin: 300,
      }),
      tool: t3,
      setup,
      model,
    });
    const elapsedMs = performance.now() - t0;

    expect(bayonetRes.ok).toBe(true);
    if (!bayonetRes.ok) return;
    // eslint-disable-next-line no-console
    console.log(`Native chamfer Body.STEP 4x bayonet entry: ${bayonetRes.message} in ${elapsedMs.toFixed(1)} ms`);
    expect(elapsedMs).toBeLessThan(100);

    const bayonetGcode = assembleNativeProgram(setup, [t3], [bayonetRes]);
    const bayonetGm = buildModel(bayonetGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(bayonetGcode, bayonetGm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const plunges = bayonetGm.moves.filter(m => m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1).length;
    expect(plunges).toBe(4); // 4 continuous bayonet entry chains, NOT 13 per-edge plunges!

    const cutZs = bayonetGm.moves.filter(m => m.kind == MoveKind.Feed).map(m => m.z1);
    expect(cutZs.length).toBeGreaterThan(0);
    expect(Math.min(...cutZs)).toBeCloseTo(-0.6, 2);

    // Verify every bayonet entry cutting move midpoint lies strictly in AIR at Z=-0.25 and ~0.1 mm from the solid wall
    const sliceAtBayonet = sliceWorkMeshAtZ(model, setup, -0.25);
    for (const m of bayonetGm.moves) {
      if (m.kind != MoveKind.Feed) continue;
      let mx: number, my: number;
      if (m.arc) {
        const am = m.arc.a0 + 0.5 * m.arc.sweep;
        mx = m.arc.cx + m.arc.r * Math.cos(am);
        my = m.arc.cy + m.arc.r * Math.sin(am);
      } else {
        mx = 0.5 * (m.x0 + m.x1);
        my = 0.5 * (m.y0 + m.y1);
      }
      expect(pointInPolys(mx, my, sliceAtBayonet)).toBe(false);
      const d = distPointToPolys(mx, my, sliceAtBayonet);
      expect(d).toBeGreaterThan(0.05);
      expect(d).toBeLessThan(0.18);
    }

    // 2. Counterbore floor bore rim chamfer (R29.55 at Z=-14.0 -> Z=-14.600 with 6mm 90deg chamfer)
    const floor = model.faces.find(f => f.planar && f.normal && f.normal[1] < -0.95 && Math.abs(f.bounds.min[1]) < 0.01 && f.area > 500 && f.area < 700)!;
    const rimEdges = floor.edgeIds.map(id => model.edges[id - 1]).filter(e => e.kind == 'circular' && Math.abs(e.radius! - 29.55) < 0.01);
    expect(rimEdges.length).toBeGreaterThan(0);
    const t6 = makeTool({number: 4, name: '6mm 90deg chamfer', type: 'CHAMFER', diameterMm: 6, tipAngleDeg: 90});
    const boreRes = await generateNativeChamfer({
      op: makeOp({
        id: 2, name: 'Bore rim chamfer', toolNumber: 4,
        edgeFaces: rimEdges.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 0.5, extraDepthMm: 0.1,
      }),
      tool: t6, setup, model,
    });
    expect(boreRes.ok).toBe(true);
    if (!boreRes.ok) return;
    const boreGcode = assembleNativeProgram(setup, [t6], [boreRes]);
    const boreGm = buildModel(boreGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(boreGcode, boreGm, stock).filter(i => i.severity == 'error')).toEqual([]);
    const boreZs = boreGm.moves.filter(m => m.kind != MoveKind.Rapid).map(m => m.z1);
    expect(Math.min(...boreZs)).toBeCloseTo(-14.6, 2);

    // 3. Concave 45° counterbore bevel refused
    const bevelIds = model.faces.filter(f => f.surfaceType == 'curved' && f.bounds.min[1] > -1.01 && f.bounds.max[1] < 0.01).map(f => f.id);
    expect(bevelIds).toHaveLength(2);
    const bevelRes = await generateNativeChamfer({
      op: makeOp({id: 3, name: 'Counterbore bevel', toolNumber: 4, faceIds: bevelIds, chamferWidthMm: undefined}),
      tool: t6, setup, model,
    });
    expect(bevelRes.ok).toBe(false);
    if (!bevelRes.ok) expect(bevelRes.error).toContain('concave bevel under a wall');
  });

  test('[R131] curved & partial circular edges (D-shape boss, keyhole line-arc/arc-arc concave corners, elliptical pad)', async () => {
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    // (a) D-shaped block: 3 straight sides + 180° circular arc (partial circular arc edgeToGeomSegs + offsetSingleSeg)
    const db = createBrepMeshBuilder();
    const N = 24;
    const cx = 15, cy = 0, r = 8;
    const topArc: [number, number, number][] = Array.from({length: N + 1}, (_, i) => {
      const a = -Math.PI / 2 + (Math.PI * i) / N;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a), 0];
    });
    const botArc: [number, number, number][] = topArc.map(([x, y]) => [x, y, -10]);
    db.addQuad([0, -r, 0], topArc[0], topArc[N], [0, r, 0]);
    for (let i = 0; i < N; i++) db.addTri([cx, cy, 0], topArc[i], topArc[i + 1]);
    db.finishFace();
    db.addQuad([0, -r, -10], [0, r, -10], botArc[N], botArc[0]);
    for (let i = 0; i < N; i++) db.addTri([cx, cy, -10], botArc[i + 1], botArc[i]);
    db.finishFace();
    db.addQuad([0, -r, -10], botArc[0], topArc[0], [0, -r, 0]); db.finishFace();
    for (let i = 0; i < N; i++) db.addQuad(botArc[i], botArc[i + 1], topArc[i + 1], topArc[i]);
    db.finishFace();
    db.addQuad(botArc[N], [0, r, -10], [0, r, 0], topArc[N]); db.finishFace();
    db.addQuad([0, r, -10], [0, -r, -10], [0, -r, 0], [0, r, 0]); db.finishFace();
    const dModel = db.build('d-boss.step');
    const dSetup = makeIdentitySetup(dModel);
    const dTop = dModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;

    const dRes = await generateNativeChamfer({
      op: makeOp({faceIds: [dTop.id], chamferWidthMm: 1, extraDepthMm: 0.2}),
      tool, setup: dSetup, model: dModel,
    });
    expect(dRes.ok).toBe(true);
    if (!dRes.ok) return;
    const dGcode = assembleNativeProgram(dSetup, [tool], [dRes]);
    const dGm = buildModel(dGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(dGcode, dGm, stockBoxFromSetup(dSetup)).filter(i => i.severity == 'error')).toEqual([]);
    const dArcs = dGm.moves.filter(m => m.arc);
    expect(dArcs.some(m => Math.abs(m.arc!.r - 8.2) < 0.05)).toBe(true);

    // (b) Double-lobe (overlapping two circles) boss: concave arc-arc corners -> exercises intersectCircleCircle & pointOnSegParam(arc)!
    // Two circles of radius R=10 centered at (-6, 0) and (+6, 0) intersect at (0, ±8).
    const fb = createBrepMeshBuilder();
    const aL0 = Math.atan2(8, 6), aL1 = 2 * Math.PI - aL0; // left lobe outer arc from (0,8) CCW to (0,-8)
    const aR0 = Math.atan2(-8, -6), aR1 = Math.atan2(8, -6); // right lobe outer arc from (0,-8) CCW to (0,8)
    const M = 24;
    const leftPts: [number, number, number][] = Array.from({length: M + 1}, (_, i) => {
      const a = aL0 + ((aL1 - aL0) * i) / M;
      return [-6 + 10 * Math.cos(a), 10 * Math.sin(a), 0];
    });
    const rightPts: [number, number, number][] = Array.from({length: M + 1}, (_, i) => {
      let sw = aR1 - aR0;
      if (sw < 0) sw += 2 * Math.PI;
      const a = aR0 + (sw * i) / M;
      return [6 + 10 * Math.cos(a), 10 * Math.sin(a), 0];
    });
    for (let i = 0; i < M; i++) fb.addTri([0, 0, 0], leftPts[i], leftPts[i + 1]);
    for (let i = 0; i < M; i++) fb.addTri([0, 0, 0], rightPts[i], rightPts[i + 1]);
    fb.finishFace();
    const leftBot = leftPts.map(([x, y]) => [x, y, -10] as [number, number, number]);
    const rightBot = rightPts.map(([x, y]) => [x, y, -10] as [number, number, number]);
    for (let i = 0; i < M; i++) fb.addTri([0, 0, -10], leftBot[i + 1], leftBot[i]);
    for (let i = 0; i < M; i++) fb.addTri([0, 0, -10], rightBot[i + 1], rightBot[i]);
    fb.finishFace();
    for (let i = 0; i < M; i++) fb.addQuad(leftBot[i], leftBot[i + 1], leftPts[i + 1], leftPts[i]);
    fb.finishFace();
    for (let i = 0; i < M; i++) fb.addQuad(rightBot[i], rightBot[i + 1], rightPts[i + 1], rightPts[i]);
    fb.finishFace();
    const lobeModel = fb.build('double-lobe.step');
    const lobeSetup = makeIdentitySetup(lobeModel);
    const lobeTop = lobeModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const lobeRes = await generateNativeChamfer({
      op: makeOp({faceIds: [lobeTop.id], chamferWidthMm: 0.5, extraDepthMm: 0.3}),
      tool, setup: lobeSetup, model: lobeModel,
    });
    expect(lobeRes.ok).toBe(true);
    if (!lobeRes.ok) return;
    const lobeGcode = assembleNativeProgram(lobeSetup, [tool], [lobeRes]);
    const lobeGm = buildModel(lobeGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(lobeGcode, lobeGm, stockBoxFromSetup(lobeSetup)).filter(i => i.severity == 'error')).toEqual([]);

    // (c) Keyhole boss (rectangle + circle intersecting at concave line-arc corners) -> exercises intersectLineCircle!
    const kb = createBrepMeshBuilder();
    const ka0 = Math.asin(4 / 8), ka1 = 2 * Math.PI - ka0;
    const kx = 8 * Math.cos(ka0); // ~6.928
    const kArc: [number, number, number][] = Array.from({length: M + 1}, (_, i) => {
      const a = ka0 + ((ka1 - ka0) * i) / M;
      return [8 * Math.cos(a), 8 * Math.sin(a), 0];
    });
    const kArcBot = kArc.map(([x, y]) => [x, y, -10] as [number, number, number]);
    const kRectTR: [number, number, number] = [18, 4, 0];
    const kRectBR: [number, number, number] = [18, -4, 0];
    for (let i = 0; i < M; i++) kb.addTri([0, 0, 0], kArc[i], kArc[i + 1]);
    kb.addTri([0, 0, 0], kArc[M], kRectBR);
    kb.addTri([0, 0, 0], kRectBR, kRectTR);
    kb.addTri([0, 0, 0], kRectTR, kArc[0]);
    kb.finishFace();
    for (let i = 0; i < M; i++) kb.addTri([0, 0, -10], kArcBot[i + 1], kArcBot[i]);
    kb.addTri([0, 0, -10], [18, -4, -10], kArcBot[M]);
    kb.addTri([0, 0, -10], [18, 4, -10], [18, -4, -10]);
    kb.addTri([0, 0, -10], kArcBot[0], [18, 4, -10]);
    kb.finishFace();
    for (let i = 0; i < M; i++) kb.addQuad(kArcBot[i], kArcBot[i + 1], kArc[i + 1], kArc[i]);
    kb.finishFace();
    kb.addQuad(kArcBot[M], [18, -4, -10], kRectBR, kArc[M]); kb.finishFace();
    kb.addQuad([18, -4, -10], [18, 4, -10], kRectTR, kRectBR); kb.finishFace();
    kb.addQuad([18, 4, -10], kArcBot[0], kArc[0], kRectTR); kb.finishFace();
    expect(kx).toBeGreaterThan(6);
    const keyModel = kb.build('keyhole.step');
    const keySetup = makeIdentitySetup(keyModel);
    const keyTop = keyModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const keyRes = await generateNativeChamfer({
      op: makeOp({faceIds: [keyTop.id], chamferWidthMm: 0.5, extraDepthMm: 0.3}),
      tool, setup: keySetup, model: keyModel,
    });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const keyGcode = assembleNativeProgram(keySetup, [tool], [keyRes]);
    const keyGm = buildModel(keyGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(keyGcode, keyGm, stockBoxFromSetup(keySetup)).filter(i => i.severity == 'error')).toEqual([]);

    // (d) Elliptical pad (general horizontal curved edge -> fitArcs2D)
    const eb = createBrepMeshBuilder();
    const eTop: [number, number, number][] = Array.from({length: 48}, (_, i) => {
      const a = (2 * Math.PI * i) / 48;
      return [14 * Math.cos(a), 7 * Math.sin(a), 0];
    });
    const eBot = eTop.map(([x, y]) => [x, y, -10] as [number, number, number]);
    for (let i = 0; i < 48; i++) eb.addTri([0, 0, 0], eTop[i], eTop[(i + 1) % 48]);
    eb.finishFace();
    for (let i = 0; i < 48; i++) eb.addTri([0, 0, -10], eBot[(i + 1) % 48], eBot[i]);
    eb.finishFace();
    for (let i = 0; i < 48; i++) eb.addQuad(eBot[i], eBot[(i + 1) % 48], eTop[(i + 1) % 48], eTop[i]);
    eb.finishFace();
    const elModel = eb.build('ellipse-pad.step');
    const elSetup = makeIdentitySetup(elModel);
    const elTop = elModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const elRes = await generateNativeChamfer({
      op: makeOp({faceIds: [elTop.id], chamferWidthMm: 0.5, extraDepthMm: 0.2}),
      tool, setup: elSetup, model: elModel,
    });
    expect(elRes.ok).toBe(true);
  });

  test('[R131] Clipper2 fallback on collapsed tiny fillet / inverted short notch, open-chain multi-pass & fallback, and tiny hole collapse refusal', async () => {
    const tool = makeTool({diameterMm: 12, tipAngleDeg: 90});

    // (a) Box with a narrow 0.2 mm wide U-notch on one side: extraDepthMm=0.5 inverts the 0.2 mm notch floor -> Clipper2 fallback!
    const nb = createBrepMeshBuilder();
    // Conformal quads for [-15..15] x [-10..10] minus notch [-0.1..0.1] x [9.8..10]
    nb.addQuad([-15, -10, 0], [-0.1, -10, 0], [-0.1, 9.8, 0], [-15, 9.8, 0]);
    nb.addQuad([-15, 9.8, 0], [-0.1, 9.8, 0], [-0.1, 10, 0], [-15, 10, 0]);
    nb.addQuad([-0.1, -10, 0], [0.1, -10, 0], [0.1, 9.8, 0], [-0.1, 9.8, 0]);
    nb.addQuad([0.1, -10, 0], [15, -10, 0], [15, 9.8, 0], [0.1, 9.8, 0]);
    nb.addQuad([0.1, 9.8, 0], [15, 9.8, 0], [15, 10, 0], [0.1, 10, 0]);
    nb.finishFace();
    nb.addQuad([-15, -10, -10], [-15, 9.8, -10], [-0.1, 9.8, -10], [-0.1, -10, -10]);
    nb.addQuad([-15, 9.8, -10], [-15, 10, -10], [-0.1, 10, -10], [-0.1, 9.8, -10]);
    nb.addQuad([-0.1, -10, -10], [-0.1, 9.8, -10], [0.1, 9.8, -10], [0.1, -10, -10]);
    nb.addQuad([0.1, -10, -10], [0.1, 9.8, -10], [15, 9.8, -10], [15, -10, -10]);
    nb.addQuad([0.1, 9.8, -10], [0.1, 10, -10], [15, 10, -10], [15, 9.8, -10]);
    nb.finishFace();
    // Perimeter walls (conformal with top/bottom vertices)
    const notchPerim: [number, number][] = [
      [-15, -10], [-0.1, -10], [0.1, -10], [15, -10], [15, 9.8], [15, 10],
      [0.1, 10], [0.1, 9.8], [-0.1, 9.8], [-0.1, 10], [-15, 10], [-15, 9.8],
    ];
    // Group collinear wall quads into clean B-rep side faces
    const addWallRun = (pts: [number, number][]) => {
      for (let i = 0; i + 1 < pts.length; i++) {
        nb.addQuad([pts[i][0], pts[i][1], -10], [pts[i + 1][0], pts[i + 1][1], -10], [pts[i + 1][0], pts[i + 1][1], 0], [pts[i][0], pts[i][1], 0]);
      }
      nb.finishFace();
    };
    addWallRun([[-15, -10], [-0.1, -10], [0.1, -10], [15, -10]]); // front
    addWallRun([[15, -10], [15, 9.8], [15, 10]]); // right
    addWallRun([[15, 10], [0.1, 10]]); // back-right
    addWallRun([[0.1, 10], [0.1, 9.8]]); // notch right
    addWallRun([[0.1, 9.8], [-0.1, 9.8]]); // notch bottom
    addWallRun([[-0.1, 9.8], [-0.1, 10]]); // notch left
    addWallRun([[-0.1, 10], [-15, 10]]); // back-left
    addWallRun([[-15, 10], [-15, 9.8], [-15, -10]]); // left
    void notchPerim;
    const notchModel = nb.build('narrow-notch.step');
    const notchSetup = makeIdentitySetup(notchModel);
    const notchTop = notchModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const notchRes = await generateNativeChamfer({
      op: makeOp({faceIds: [notchTop.id], chamferWidthMm: 0.5, extraDepthMm: 0.5}),
      tool, setup: notchSetup, model: notchModel,
    });
    expect(notchRes.ok).toBe(true);
    if (!notchRes.ok) return;
    const notchGcode = assembleNativeProgram(notchSetup, [tool], [notchRes]);
    const notchGm = buildModel(notchGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(notchGcode, notchGm, stockBoxFromSetup(notchSetup)).filter(i => i.severity == 'error')).toEqual([]);

    // (b) Open 3-edge chain across the narrow notch (extraDepthMm=0.5 triggers open-chain fallback;
    // the raw bridged offset clips into the narrow notch wall and is caught by collision check)
    const notchEdges = notchTop.edgeIds
      .map(id => notchModel.edges[id - 1])
      .filter(e => e.bounds.min[1] > 9.5);
    expect(notchEdges.length).toBeGreaterThanOrEqual(3);
    const openNotchRes = await generateNativeChamfer({
      op: makeOp({
        edgeFaces: notchEdges.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 0.6, extraDepthMm: 0.5,
      }),
      tool, setup: notchSetup, model: notchModel,
    });
    expect(openNotchRes.ok).toBe(false);

    // Open 3-edge chain multi-pass (stepdownMm retracts between passes on open chains)
    const box = makeBoxModel(-15, 15, -10, 10, -10, 0);
    const boxSetup = makeIdentitySetup(box);
    const boxOpen3 = box.edges.filter(
      e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01 &&
        !(Math.abs(e.bounds.min[0] + 15) < 0.01 && Math.abs(e.bounds.max[0] + 15) < 0.01),
    );
    const openMpRes = await generateNativeChamfer({
      op: makeOp({
        edgeFaces: boxOpen3.map(e => [e.faceIds[0], e.faceIds[1]]),
        chamferWidthMm: 0.8, extraDepthMm: 0.1, stepdownMm: 0.4,
      }),
      tool, setup: boxSetup, model: box,
    });
    expect(openMpRes.ok).toBe(true);
    if (!openMpRes.ok) return;
    const openMpGcode = assembleNativeProgram(boxSetup, [tool], [openMpRes]);
    const openMpGm = buildModel(openMpGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(openMpGcode, openMpGm, stockBoxFromSetup(boxSetup)).filter(i => i.severity == 'error')).toEqual([]);
    const openRetracts = openMpGm.moves.filter(m => m.kind == MoveKind.Rapid && m.z1 >= 4.9 && m.z0 < 0);
    expect(openRetracts.length).toBeGreaterThanOrEqual(3);

    // (c) Tiny Ø0.6 hole chamfered with extraDepthMm=0.5 collapses offset radius <= 0 -> refused
    const tb = createBrepMeshBuilder();
    const N = 32;
    const hr = 0.3;
    const hTop: [number, number, number][] = Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      return [hr * Math.cos(a), hr * Math.sin(a), 0];
    });
    const hBot = hTop.map(([x, y]) => [x, y, -10] as [number, number, number]);
    const projOuter = (a: number, z: number): [number, number, number] => {
      const dx = Math.cos(a), dy = Math.sin(a);
      const t = Math.min(Math.abs(dx) > 1e-9 ? 10 / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? 10 / Math.abs(dy) : Infinity);
      return [t * dx, t * dy, z];
    };
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      tb.addQuad(hTop[i], projOuter((2 * Math.PI * i) / N, 0), projOuter((2 * Math.PI * j) / N, 0), hTop[j]);
    }
    tb.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      tb.addQuad(hBot[j], projOuter((2 * Math.PI * j) / N, -10), projOuter((2 * Math.PI * i) / N, -10), hBot[i]);
    }
    tb.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      tb.addQuad(hBot[i], hTop[i], hTop[j], hBot[j]);
    }
    tb.finishFace();
    // Outer 4 walls so tinyHoleModel is watertight and sliceWorkMeshAtZ treats the hole interior as air
    const collectSide = (pred: (p: [number, number, number]) => boolean, key: (p: [number, number, number]) => number) => {
      const pts: [number, number, number][] = [];
      for (let i = 0; i < N; i++) {
        const p = projOuter((2 * Math.PI * i) / N, 0);
        if (pred(p)) pts.push(p);
      }
      pts.sort((a, b) => key(a) - key(b));
      return pts.filter((p, i) => i == 0 || Math.abs(key(p) - key(pts[i - 1])) > 1e-4);
    };
    const tf = collectSide(p => Math.abs(p[1] + 10) < 1e-4, p => p[0]);
    for (let i = 0; i + 1 < tf.length; i++) tb.addQuad([tf[i][0], -10, -10], [tf[i + 1][0], -10, -10], tf[i + 1], tf[i]);
    tb.finishFace();
    const tba = collectSide(p => Math.abs(p[1] - 10) < 1e-4, p => -p[0]);
    for (let i = 0; i + 1 < tba.length; i++) tb.addQuad([tba[i][0], 10, -10], [tba[i + 1][0], 10, -10], tba[i + 1], tba[i]);
    tb.finishFace();
    const tl = collectSide(p => Math.abs(p[0] + 10) < 1e-4, p => -p[1]);
    for (let i = 0; i + 1 < tl.length; i++) tb.addQuad([-10, tl[i][1], -10], [-10, tl[i + 1][1], -10], tl[i + 1], tl[i]);
    tb.finishFace();
    const tr = collectSide(p => Math.abs(p[0] - 10) < 1e-4, p => p[1]);
    for (let i = 0; i + 1 < tr.length; i++) tb.addQuad([10, tr[i][1], -10], [10, tr[i + 1][1], -10], tr[i + 1], tr[i]);
    tb.finishFace();
    const tinyHoleModel = tb.build('tiny-hole.step');
    const tinyHoleSetup = makeIdentitySetup(tinyHoleModel);
    const tinyHoleEdge = tinyHoleModel.edges.find(e => e.kind == 'circular' && Math.abs(e.bounds.max[2]) < 0.01)!;
    const collapseRes = await generateNativeChamfer({
      op: makeOp({
        edgeFaces: [[tinyHoleEdge.faceIds[0], tinyHoleEdge.faceIds[1]]],
        chamferWidthMm: 0.5, extraDepthMm: 0.5,
      }),
      tool, setup: tinyHoleSetup, model: tinyHoleModel,
    });
    expect(collapseRes.ok).toBe(false);
    if (!collapseRes.ok) expect(collapseRes.error).toContain('collapsed');
  });

  test('[R131] shank collision, tip-into-floor collision, modelled bevel width override, and invalid target refusals', async () => {
    // (a) Shank collision: compact Ø4 cutting diameter clears 3 mm ledge, but short fluteLengthMm=2 + wide shankDiameterMm=12 collides with wall!
    const ledgeModel = makeNarrowLedgeModel();
    const ledgeSetup = makeIdentitySetup(ledgeModel);
    const ledgeEdge = ledgeModel.edges.find(
      e => Math.abs(e.bounds.min[2] + 10) < 0.01 && Math.abs(e.bounds.max[2] + 10) < 0.01 &&
        Math.abs(e.bounds.min[0]) < 0.01 && Math.abs(e.bounds.max[0]) < 0.01,
    )!;
    const shankCollide = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[ledgeEdge.faceIds[0], ledgeEdge.faceIds[1]]], chamferWidthMm: 0.5}),
      tool: makeTool({diameterMm: 4, fluteLengthMm: 2, shankDiameterMm: 12, tipAngleDeg: 90}),
      setup: ledgeSetup, model: ledgeModel,
    });
    expect(shankCollide.ok).toBe(false);
    if (!shankCollide.ok) expect(shankCollide.error).toMatch(/collides/i);

    // (b) Tip collision with solid floor below a shallow 0.8 mm step when extraDepthMm = 1.0
    const sb = createBrepMeshBuilder();
    sb.addQuad([0, -10, 0], [10, -10, 0], [10, 10, 0], [0, 10, 0]); sb.finishFace(); // Upper top z=0
    sb.addQuad([10, -10, -0.8], [10, 10, -0.8], [10, 10, 0], [10, -10, 0]); sb.finishFace(); // Step wall x=10
    sb.addQuad([10, -10, -0.8], [20, -10, -0.8], [20, 10, -0.8], [10, 10, -0.8]); sb.finishFace(); // Lower floor z=-0.8
    sb.addQuad([0, -10, -10], [0, 10, -10], [20, 10, -10], [20, -10, -10]); sb.finishFace();
    sb.addQuad([0, 10, -10], [0, -10, -10], [0, -10, 0], [0, 10, 0]); sb.finishFace();
    sb.addQuad([20, -10, -10], [20, 10, -10], [20, 10, -0.8], [20, -10, -0.8]); sb.finishFace();
    sb.addQuad([0, -10, -10], [20, -10, -10], [20, -10, -0.8], [0, -10, -0.8]);
    sb.addQuad([0, -10, -0.8], [10, -10, -0.8], [10, -10, 0], [0, -10, 0]); sb.finishFace();
    sb.addQuad([20, 10, -10], [0, 10, -10], [0, 10, -0.8], [20, 10, -0.8]);
    sb.addQuad([10, 10, -0.8], [0, 10, -0.8], [0, 10, 0], [10, 10, 0]); sb.finishFace();
    const stepModel = sb.build('shallow-step.step');
    const stepSetup = makeIdentitySetup(stepModel);
    const stepEdge = stepModel.edges.find(
      e => Math.abs(e.bounds.min[0] - 10) < 0.01 && Math.abs(e.bounds.max[0] - 10) < 0.01 &&
        Math.abs(e.bounds.max[2]) < 0.01 && Math.abs(e.bounds.min[2]) < 0.01,
    )!;
    const tipCollide = await generateNativeChamfer({
      op: makeOp({
        edgeFaces: [[stepEdge.faceIds[0], stepEdge.faceIds[1]]],
        chamferWidthMm: 0.5, extraDepthMm: 1.0,
      }),
      tool: makeTool({diameterMm: 6, tipAngleDeg: 90}),
      setup: stepSetup, model: stepModel,
    });
    expect(tipCollide.ok).toBe(false);
    if (!tipCollide.ok) expect(tipCollide.error).toContain('tool tip');

    // (c) Modelled bevel face with explicit wider chamferWidthMm override notes actual model width in message
    const bevelModel = makeModelledChamferBlock();
    const bevelSetup = makeIdentitySetup(bevelModel);
    const bevelFace = bevelModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.5 && f.normal[2] < 0.9)!;
    const overrideRes = await generateNativeChamfer({
      op: makeOp({faceIds: [bevelFace.id], chamferWidthMm: 1.5, extraDepthMm: 0.1}),
      tool: makeTool({diameterMm: 12, tipAngleDeg: 90}),
      setup: bevelSetup, model: bevelModel,
    });
    expect(overrideRes.ok).toBe(true);
    if (overrideRes.ok) expect(overrideRes.message).toContain('is 1.000 mm');

    // (d) Validation refusals: empty targets, unknown face, unknown edge, bottom face, pocket floor (no convex edges), vertical/concave edge, curved fillet face
    const e68 = makeE68BlockModel();
    const e68Setup = makeIdentitySetup(e68);
    const tool = makeTool();

    const emptyRes = await generateNativeChamfer({op: makeOp({edgeFaces: [], faceIds: []}), tool, setup: e68Setup, model: e68});
    expect(emptyRes.ok).toBe(false);

    const badFace = await generateNativeChamfer({op: makeOp({faceIds: [999]}), tool, setup: e68Setup, model: e68});
    expect(badFace.ok).toBe(false);

    const badEdge = await generateNativeChamfer({op: makeOp({edgeFaces: [[99, 100]]}), tool, setup: e68Setup, model: e68});
    expect(badEdge.ok).toBe(false);

    const botFace = e68.faces.find(f => f.planar && f.normal && f.normal[2] < -0.95)!;
    const botRes = await generateNativeChamfer({op: makeOp({faceIds: [botFace.id]}), tool, setup: e68Setup, model: e68});
    expect(botRes.ok).toBe(false);
    if (!botRes.ok) expect(botRes.error).toContain('cannot be chamfered');

    const pocketFloor = e68.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2] + 8) < 0.05)!;
    const floorRes = await generateNativeChamfer({op: makeOp({faceIds: [pocketFloor.id]}), tool, setup: e68Setup, model: e68});
    expect(floorRes.ok).toBe(false);
    if (!floorRes.ok) expect(floorRes.error).toContain('no convex top edges');

    const vertEdge = e68.edges.find(e => Math.hypot(e.end[0] - e.start[0], e.end[1] - e.start[1]) < 0.01 && Math.abs(e.end[2] - e.start[2]) > 1)!;
    const vertRes = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[vertEdge.faceIds[0], vertEdge.faceIds[1]]]}),
      tool, setup: e68Setup, model: e68,
    });
    expect(vertRes.ok).toBe(false);

    const concaveEdge = e68.edges.find(e => Math.abs(e.bounds.max[2] + 8) < 0.05 && Math.abs(e.bounds.min[2] + 8) < 0.05)!;
    const concRes = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[concaveEdge.faceIds[0], concaveEdge.faceIds[1]]]}),
      tool, setup: e68Setup, model: e68,
    });
    expect(concRes.ok).toBe(false);

    // Varying-slope curved fillet face (quarter-round radius 2 mm) rejected by analyzeChamferFace
    const filB = createBrepMeshBuilder();
    const FN = 12;
    for (let i = 0; i < FN; i++) {
      const a0 = (Math.PI / 2 * i) / FN, a1 = (Math.PI / 2 * (i + 1)) / FN;
      const x0 = 2 * Math.sin(a0), z0 = -2 + 2 * Math.cos(a0);
      const x1 = 2 * Math.sin(a1), z1 = -2 + 2 * Math.cos(a1);
      filB.addQuad([x0, -5, z0], [x1, -5, z1], [x1, 5, z1], [x0, 5, z0]);
    }
    filB.finishFace();
    const filModel = filB.build('fillet.step');
    const filRes = await generateNativeChamfer({
      op: makeOp({faceIds: [1], chamferWidthMm: undefined}),
      tool, setup: makeIdentitySetup(filModel), model: filModel,
    });
    expect(filRes.ok).toBe(false);
    if (!filRes.ok) expect(filRes.error).toContain('cannot be chamfered');

    // Open-sheet planar bevel and open-sheet top+wall (empty mesh slices) exercise detectSolidSide fallbacks 1 & 2
    const openB2 = createBrepMeshBuilder();
    openB2.addQuad([0, -10, 0], [10, -10, 0], [10, 10, 0], [0, 10, 0]); openB2.finishFace(); // top z=0
    openB2.addQuad([11, -10, -1], [11, 10, -1], [10, 10, 0], [10, -10, 0]); openB2.finishFace(); // 45° bevel (+X, +Z)
    openB2.addQuad([11, -10, -5], [11, 10, -5], [11, 10, -1], [11, -10, -1]); openB2.finishFace(); // vertical wall +X
    const openBevelModel = openB2.build('open-bevel.step');
    const openBevelSetup = makeIdentitySetup(openBevelModel);
    const openBevelRes = await generateNativeChamfer({
      op: makeOp({faceIds: [2], chamferWidthMm: undefined, extraDepthMm: 0.1}),
      tool, setup: openBevelSetup, model: openBevelModel,
    });
    expect(openBevelRes.ok).toBe(true);

    const openWallB = createBrepMeshBuilder();
    openWallB.addQuad([0, -10, 0], [10, -10, 0], [10, 10, 0], [0, 10, 0]); openWallB.finishFace(); // top z=0
    openWallB.addQuad([10, -10, -5], [10, 10, -5], [10, 10, 0], [10, -10, 0]); openWallB.finishFace(); // vertical wall +X
    const openWallModel = openWallB.build('open-wall.step');
    const openWallSetup = makeIdentitySetup(openWallModel);
    const openWallEdge = openWallModel.edges.find(e => e.faceIds.length == 2)!;
    const openWallRes = await generateNativeChamfer({
      op: makeOp({edgeFaces: [[openWallEdge.faceIds[0], openWallEdge.faceIds[1]]], chamferWidthMm: 0.5, extraDepthMm: 0.1}),
      tool, setup: openWallSetup, model: openWallModel,
    });
    expect(openWallRes.ok).toBe(true);
  });
});
