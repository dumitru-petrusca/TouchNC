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

import {getDefaultHolder} from '../../machine/toolHolders';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {deviationVerdict} from '../camDeviation';
import {
  CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload, generateContourGCode,
} from '../camGenerator';
import {CamHoldingPayload, holdingPayload} from '../camHolding';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {emptyPlan, PlanEnvironment, PlanOperation, setPlan, setSetup} from '../machiningPlan';
import {gougeCheckNativeOps} from './nativeGouge';
import {holderJawsMessage, jawCollision, jawsMessage} from './nativeJaws';
import type {NativeVerifyOp} from './nativeVerifyTypes';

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
 * `px × py × pd` centered in XY.
 */
function makePocketBlock(L: number, W: number, H: number, px: number, py: number, pd: number): {
  model: StepModel
  pocketFloorId: number
  faceMX: number
  facePX: number
} {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, qx = px / 2, qy = py / 2;
  b.addFace([
    [[-hx, -hy, 0], [hx, -hy, 0], [qx, -qy, 0]],
    [[-hx, -hy, 0], [qx, -qy, 0], [-qx, -qy, 0]],
    [[hx, -hy, 0], [hx, hy, 0], [qx, qy, 0]],
    [[hx, -hy, 0], [qx, qy, 0], [qx, -qy, 0]],
    [[hx, hy, 0], [-hx, hy, 0], [-qx, qy, 0]],
    [[hx, hy, 0], [-qx, qy, 0], [qx, qy, 0]],
    [[-hx, hy, 0], [-hx, -hy, 0], [-qx, -qy, 0]],
    [[-hx, hy, 0], [-qx, -qy, 0], [-qx, qy, 0]],
  ]);
  const pocketFloorId = b.addQuadFace([-qx, -qy, -pd], [qx, -qy, -pd], [qx, qy, -pd], [-qx, qy, -pd]);
  b.addQuadFace([-qx, -qy, 0], [qx, -qy, 0], [qx, -qy, -pd], [-qx, -qy, -pd]);
  b.addQuadFace([qx, -qy, 0], [qx, qy, 0], [qx, qy, -pd], [qx, -qy, -pd]);
  b.addQuadFace([qx, qy, 0], [-qx, qy, 0], [-qx, qy, -pd], [qx, qy, -pd]);
  b.addQuadFace([-qx, qy, 0], [-qx, -qy, 0], [-qx, -qy, -pd], [-qx, qy, -pd]);
  b.addQuadFace([-hx, hy, -H], [hx, hy, -H], [hx, -hy, -H], [-hx, -hy, -H]);
  b.addQuadFace([-hx, -hy, -H], [hx, -hy, -H], [hx, -hy, 0], [-hx, -hy, 0]);
  const facePX = b.addQuadFace([hx, -hy, -H], [hx, hy, -H], [hx, hy, 0], [hx, -hy, 0]);
  b.addQuadFace([hx, hy, -H], [-hx, hy, -H], [-hx, hy, 0], [hx, hy, 0]);
  const faceMX = b.addQuadFace([-hx, hy, -H], [-hx, -hy, -H], [-hx, -hy, 0], [-hx, hy, 0]);
  return {model: b.build('pocket_block'), pocketFloorId, faceMX, facePX};
}

/**
 * Watertight stepped L-block extruded along Y ∈ [-20, 20]:
 * - Lower terrace on X ∈ [-40, xStep], Z ∈ [-30, zLow]
 * - Raised corner/boss on X ∈ [xStep, 40], Z ∈ [-30, 0]
 */
function makeSteppedBlock(xStep: number, zLow: number): StepModel {
  const b = new BrepMeshBuilder();
  const y0 = -20, y1 = 20;
  // CCW profile in XZ (extruded along +Y gives outward normals)
  const polyXZ: Array<[number, number]> = [
    [-40, -30], [40, -30], [40, 0], [xStep, 0], [xStep, zLow], [-40, zLow],
  ];
  const n = polyXZ.length;
  for (let i = 0; i < n; i++) {
    const [xa, za] = polyXZ[i];
    const [xb, zb] = polyXZ[(i + 1) % n];
    // Outward normal for XZ CCW extruded +Y: cross((xb-xa, 0, zb-za), (0, 1, 0)) = (-(zb-za), 0, xb-xa)
    // Wait: right-hand rule for (xa, y0, za) -> (xb, y0, zb) -> (xb, y1, zb):
    // u = (xb-xa, 0, zb-za), w = (0, y1-y0, 0), u x w = (-(zb-za)*dy, 0, (xb-xa)*dy)
    // For bottom edge (-40,-30) -> (40,-30): u=(80,0,0), w=(0,40,0) => u x w = (0,0,+3200) (inward!).
    // So flip winding to put outward normals outside: (xa, y0, za) -> (xa, y1, za) -> (xb, y1, zb) -> (xb, y0, zb).
    b.addQuadFace([xa, y0, za], [xa, y1, za], [xb, y1, zb], [xb, y0, zb]);
  }
  // End caps at y = y0 (normal -Y) and y = y1 (normal +Y)
  // Decompose L-profile into two rectangles: bottom [-40, 40] x [-30, zLow] and boss [xStep, 40] x [zLow, 0]
  // Using exact shared vertices from polyXZ: 0:(-40,-30), 1:(40,-30), 2:(40,0), 3:(xStep,0), 4:(xStep,zLow), 5:(-40,zLow)
  const capTris: Array<[number, number, number]> = [
    [0, 1, 4], [0, 4, 5],  // lower rectangle
    [1, 2, 4], [2, 3, 4],  // upper-right corner (triangle 1-2-4 spans wall x=40 cleanly)
  ];
  const capMin: Array<[V3, V3, V3]> = [];
  const capMax: Array<[V3, V3, V3]> = [];
  const p = (y: number, idx: number): V3 => [polyXZ[idx][0], y, polyXZ[idx][1]];
  for (const [i, j, k] of capTris) {
    // At y = y0 (normal -Y): (x1-x0, z1-z0) CCW in XZ has cross = (0, -(dx1*dz2 - dz1*dx2), 0) -> -Y!
    capMin.push([p(y0, i), p(y0, j), p(y0, k)]);
    capMax.push([p(y1, i), p(y1, k), p(y1, j)]);
  }
  b.addFace(capMin);
  b.addFace(capMax);
  return b.build('stepped_block');
}

/**
 * Watertight tilted wedge/prism in work coordinates: top surface slopes up from Z = -18 at X = -20
 * to a raised tilted corner at Z = 0 at X = +30 (Y ∈ [-20, 20], bottom at Z = -30).
 */
function makeTiltedBlock(): StepModel {
  const b = new BrepMeshBuilder();
  const y0 = -20, y1 = 20;
  // CCW in XZ: (-20, -30) -> (30, -30) -> (30, 0) -> (-20, -18)
  const polyXZ: Array<[number, number]> = [
    [-20, -30], [30, -30], [30, 0], [-20, -18],
  ];
  for (let i = 0; i < 4; i++) {
    const [xa, za] = polyXZ[i];
    const [xb, zb] = polyXZ[(i + 1) % 4];
    b.addQuadFace([xa, y0, za], [xa, y1, za], [xb, y1, zb], [xb, y0, zb]);
  }
  const p = (y: number, idx: number): V3 => [polyXZ[idx][0], y, polyXZ[idx][1]];
  b.addFace([[p(y0, 0), p(y0, 1), p(y0, 2)], [p(y0, 0), p(y0, 2), p(y0, 3)]]);
  b.addFace([[p(y1, 0), p(y1, 2), p(y1, 1)], [p(y1, 0), p(y1, 3), p(y1, 2)]]);
  return b.build('tilted_block');
}

function setupFor(model: StepModel, opts?: Partial<CamSetup> & { stock?: Partial<CamStock> }): CamGenerateSetupPayload {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, {marginTopMm: 0, ...stockOpts});
  const ev = evaluateSetup(setup, model, stock);
  return {
    name: setup.name, basis: ev.basis, originOriented: ev.originOriented,
    stockShape: stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
  };
}

const ER32 = getDefaultHolder('er32')!;
const CHUCK13 = getDefaultHolder('chuck-13')!;

describe('[R262] tool holder collision detection — vise jaws ([M55])', () => {
  const tallJaws: CamHoldingPayload = {
    jawTopZ: -2,
    jawHeightMm: 28,
    jaws: [
      {point: [15, 0], normal: [1, 0]},
      {point: [-15, 0], normal: [-1, 0]},
    ],
  };

  test('[E213] [R262] [M55] ER32 holder with short stickout hits tall vise jaw while cutter clears; longer stickout clears', () => {
    const lines = ['G0 X0 Y-10 Z5', 'G1 Z-18 F200', 'G1 Y10 F400', 'G0 Z5'];
    // Cutter Ø6.35 (R=3.175) at X=0 is 11.8 mm clear of jaw at X=15, but ER32 nut (R=25) at Z=-18+15=-3 < -2 hits
    const shortHit = jawCollision(lines, 6.35 / 2, tallJaws, {stickoutMm: 15, segments: ER32.segments});
    expect(shortHit).toBeDefined();
    expect(shortHit!.kind).toBe('holder');
    expect(shortHit!.z).toBeLessThan(-17);
    expect(holderJawsMessage('Setup 1')).toBe('Tool holder enters the vise jaws in Setup 1');

    // Increasing stickout to 30 mm lifts the ER32 nut to Z=+12 > -2 -> clears!
    const longHit = jawCollision(lines, 6.35 / 2, tallJaws, {stickoutMm: 30, segments: ER32.segments});
    expect(longHit).toBeUndefined();
  });

  test('[R262] [M55] tapered Drill chuck 13mm clears at narrow nose and hits at wider upper taper / sleeve', () => {
    // Drill chuck 13mm: seg 0 = 22->34 mm over 12 mm (R=11..17), seg 1 = Ø43 mm over 45 mm (R=21.5)
    const jawAt14: CamHoldingPayload = {
      jawTopZ: 0, jawHeightMm: 25,
      jaws: [{point: [14, 0], normal: [1, 0]}],
    };
    const chuck = {stickoutMm: 10, segments: CHUCK13.segments};
    // At Z=-12: nose bottom at Z=-2 (2 mm below jawTopZ=0); exact frustum radius at Z=0 is 11 + 6*(2/12) = 12 < 14 -> clears
    expect(jawCollision(['G0 X0 Y0 Z5', 'G1 Z-12 F200', 'G1 Y5'], 3, jawAt14, chuck)).toBeUndefined();
    // At Z=-20: nose bottom at Z=-10 (10 mm below jawTopZ=0); exact frustum radius at Z=0 is 11 + 6*(10/12) = 16 > 14 -> holder hit
    const taperHit = jawCollision(['G0 X0 Y0 Z5', 'G1 Z-20 F200', 'G1 Y5'], 3, jawAt14, chuck);
    expect(taperHit).toMatchObject({kind: 'holder'});

    // Jaw at X=19: entire tapered nose (max R=17) clears, but upper Ø43 knurled sleeve (R=21.5) hits once it dips below Z=0
    const jawAt19: CamHoldingPayload = {
      jawTopZ: 0, jawHeightMm: 30,
      jaws: [{point: [19, 0], normal: [1, 0]}],
    };
    // At Z=-20: sleeve starts at Z = -20 + 10 + 12 = +2 > 0 -> clears
    expect(jawCollision(['G0 X0 Y0 Z5', 'G1 Z-20 F200', 'G1 Y5'], 3, jawAt19, chuck)).toBeUndefined();
    // At Z=-25: sleeve starts at Z = -25 + 10 + 12 = -3 < 0 -> hits!
    const sleeveHit = jawCollision(['G0 X0 Y0 Z5', 'G1 Z-25 F200', 'G1 Y5'], 3, jawAt19, chuck);
    expect(sleeveHit).toMatchObject({kind: 'holder'});
  });

  test('[R262] [M29] [M55] cutter jaw hit takes precedence over holder jaw hit; arcs and G81 cycles check holder too', () => {
    const holder = {stickoutMm: 15, segments: ER32.segments};
    // Move 1 has holder hit at X=0 Z=-18; move 2 runs cutter into jaw at X=20 Z=-18 -> tool hit wins
    const both = jawCollision(['G0 X0 Y0 Z5', 'G1 Z-18', 'G1 X20'], 3.175, tallJaws, holder);
    expect(both).toMatchObject({kind: 'tool'});
    expect(jawsMessage('Setup 1')).toBe('Toolpath enters the vise jaws in Setup 1');

    // Canned drill cycle G81 at X=0 plunging to Z=-18 hits jaw with ER32 holder
    const drillHit = jawCollision(['G0 X0 Y0 Z5', 'G81 X0 Y0 Z-18 R2 F100'], 3.175, tallJaws, holder);
    expect(drillHit).toMatchObject({kind: 'holder'});

    // Arc G3 sweeping inside [-5, 5] at Z=-18 clears cutter, hits with ER32 holder
    const arcHit = jawCollision(['G0 X5 Y0 Z5', 'G1 Z-18', 'G3 X5 Y0 I-5 J0'], 3.175, tallJaws, holder);
    expect(arcHit).toMatchObject({kind: 'holder'});
  });

  test('[E213] [R262] [M55] native generation refuses pocket when ER32 holder enters tall vise jaws and passes with longer stickout', async () => {
    // 40×40×30 block with central 14×14×20 blind pocket, clamped on ±X (X=±20) with 28 mm tall jaws (jawTopZ = -2)
    const {model, pocketFloorId, faceMX, facePX} = makePocketBlock(40, 40, 30, 14, 14, 20);
    const run = async (stickoutMm: number) => {
      const env: PlanEnvironment = {
        model,
        toolName: n => n == 1 ? '6.35mm flat 3FL' : undefined,
        toolType: () => 'FLAT',
        toolParams: n => n == 1 ? {
          type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 12, flutes: 3, stickoutMm, holderId: 'er32',
        } : undefined,
      };
      const held = setSetup(emptyPlan(model), {
        name: 'Setup 1',
        holding: {kind: 'vise', clampFaces: [faceMX, facePX], jawHeightMm: 28},
      }, env);
      if (!held.ok) throw new Error(held.error);
      const p = setPlan(held.plan, {
        operations: [{
          type: 'pocket', name: 'Deep pocket', toolNumber: 1, faceIds: [pocketFloorId],
          stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 600,
        }],
      }, env);
      if (!p.ok) throw new Error(p.error);
      return generateContourGCode(p.plan, model, new Uint8Array());
    };

    const shortRes = await run(15);
    expect(shortRes.ok).toBe(false);
    expect(shortRes.error).toBe('Deep pocket: Tool holder enters the vise jaws in Setup 1');
    expect(shortRes.operations.find(o => o.name == 'Deep pocket')).toMatchObject({
      status: 'error',
      message: 'Tool holder enters the vise jaws in Setup 1',
    });

    const longRes = await run(30);
    expect(longRes.error).toBeUndefined();
    expect(longRes.ok).toBe(true);
  }, 30_000);

  test('[E257] [R286] [R262] an unknown holderId (deleted holder) generates as if no holder were assigned', async () => {
    const {model, pocketFloorId, faceMX, facePX} = makePocketBlock(40, 40, 30, 14, 14, 20);
    const env: PlanEnvironment = {
      model,
      toolName: n => n == 1 ? '6.35mm flat 3FL' : undefined,
      toolType: () => 'FLAT',
      toolParams: n => n == 1 ? {
        type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 12, flutes: 3, stickoutMm: 15, holderId: 'deleted-holder',
      } : undefined,
    };
    const held = setSetup(emptyPlan(model), {
      name: 'Setup 1',
      holding: {kind: 'vise', clampFaces: [faceMX, facePX], jawHeightMm: 28},
    }, env);
    if (!held.ok) throw new Error(held.error);
    const p = setPlan(held.plan, {
      operations: [{
        type: 'pocket', name: 'Deep pocket', toolNumber: 1, faceIds: [pocketFloorId],
        stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 600,
      }],
    }, env);
    if (!p.ok) throw new Error(p.error);
    const res = await generateContourGCode(p.plan, model, new Uint8Array());
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
  }, 30_000);

  test('[E215] [R262] [R208] [M58] tool holder enters 4-jaw chuck jaws or chuck body -> [M58]; longer stickout clears', async () => {
    // 40×40×30 block with central 14×14×20 blind pocket gripped in 4-jaw Ø100 chuck with 28 mm tall jaws
    const {model, pocketFloorId} = makePocketBlock(40, 40, 30, 14, 14, 20);
    const run = async (stickoutMm: number) => {
      const env: PlanEnvironment = {
        model,
        toolName: n => n == 1 ? '6.35mm flat 3FL' : undefined,
        toolType: () => 'FLAT',
        toolParams: n => n == 1 ? {
          type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 12, flutes: 3, stickoutMm, holderId: 'er32',
        } : undefined,
      };
      const held = setSetup(emptyPlan(model), {
        name: 'Setup 1',
        holding: {kind: 'chuck', jawCount: 4, chuckDiameterMm: 100, jawHeightMm: 28},
      }, env);
      if (!held.ok) throw new Error(held.error);
      const p = setPlan(held.plan, {
        operations: [{
          type: 'pocket', name: 'Deep pocket', toolNumber: 1, faceIds: [pocketFloorId],
          stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 600,
        }],
      }, env);
      if (!p.ok) throw new Error(p.error);
      return generateContourGCode(p.plan, model, new Uint8Array());
    };

    const shortRes = await run(15);
    expect(shortRes.ok).toBe(false);
    expect(shortRes.error).toBe('Deep pocket: Tool holder enters the chuck in Setup 1');
    expect(holderJawsMessage('Setup 1', 'chuck')).toBe('Tool holder enters the chuck in Setup 1');

    const longRes = await run(30);
    expect(longRes.error).toBeUndefined();
    expect(longRes.ok).toBe(true);

    // Direct chuckBody holder check: cutter clears chuck OD at X=60, but wide ER32 holder (R=25) dips below chuck topZ=-10
    const chuckOnlyBody: CamHoldingPayload = {
      fixtureKind: 'chuck',
      jawTopZ: -5,
      jawHeightMm: 5,
      jaws: [],
      chuckBody: {center: [0, 0], radius: 50, topZ: -10},
    };
    expect(jawCollision(['G0 X60 Y0 Z5', 'G1 Z-26 F200'], 3.175, chuckOnlyBody, {stickoutMm: 15, segments: ER32.segments}))
      .toMatchObject({kind: 'holder'});
    expect(jawCollision(['G0 X60 Y0 Z5', 'G1 Z-26 F200'], 3.175, chuckOnlyBody, {stickoutMm: 30, segments: ER32.segments}))
      .toBeUndefined();
  }, 30_000);

  test('[E216] [R191] [R208] [M29] shifting a part laterally with jawOffsetMm lets the overhanging +X end contour clear Kurt 4" jaws while clamped -X end still refuses', async () => {
    // 80×30×20 mm block centered at XY=0 (X ∈ [-40, +40], Y ∈ [-15, +15], Z ∈ [-20, 0]) in a Kurt 4" vise (101.6 mm ±Y jaws, 10 mm grip -> jawTopZ = -10)
    const {model, faceMX, facePX} = makePocketBlock(80, 30, 20, 10, 10, 5);
    const makeEnv = (): PlanEnvironment => ({
      model,
      toolName: n => n == 1 ? '6mm flat 3FL' : undefined,
      toolType: () => 'FLAT',
      toolParams: n => n == 1 ? {type: 'FLAT', diameterMm: 6, fluteLengthMm: 22, flutes: 3} : undefined,
    });
    const runEndContour = async (faceId: number, jawOffsetMm?: number) => {
      const env = makeEnv();
      const held = setSetup(emptyPlan(model), {
        name: 'Setup 1',
        holding: {
          kind: 'vise',
          preset: 'kurt-4',
          clampFaces: ['stock:-Y', 'stock:+Y'],
          jawHeightMm: 10,
          ...(jawOffsetMm != undefined ? {jawOffsetMm} : {}),
        },
      }, env);
      if (!held.ok) throw new Error(held.error);
      // Edge-driven contour along the top edge of the end face (runs from Y=-15 to Y=+15 outside the end wall, full depth 20 mm)
      const endFace = model.faces[faceId - 1];
      const topEdge = model.edges.find(e => e.faceIds.includes(faceId) && Math.abs(e.start[2]) < 1e-3 && Math.abs(e.end[2]) < 1e-3)!;
      expect(endFace).toBeDefined();
      expect(topEdge).toBeDefined();
      const p = setPlan(held.plan, {
        operations: [{
          type: 'contour', name: 'End contour', toolNumber: 1, side: 'outside',
          edgeIds: [topEdge.id], depthMm: 20, stepdownMm: 5, spindleRpm: 12000, feedMmPerMin: 600,
        }],
      }, env);
      if (!p.ok) throw new Error(p.error);
      return {held: held.plan, res: await generateContourGCode(p.plan, model, new Uint8Array())};
    };

    // Centered (jawOffsetMm = 0): Kurt 4" jaws span X ∈ [-50.8, +50.8], so a contour past the +X end (X = +43, Y = -18..+18) hits the jaws!
    const centered = await runEndContour(facePX);
    expect(centered.res.ok).toBe(false);
    expect(centered.res.error).toBe('End contour: Toolpath enters the vise jaws in Setup 1');

    // Shifted right (jawOffsetMm = +35): jaws shift to X ∈ [-85.8, +15.8]; the +X end (X = +40) overhangs past +15.8 -> clears with 0 collision!
    const shiftedRight = await runEndContour(facePX, 35);
    expect(shiftedRight.res.error).toBeUndefined();
    expect(shiftedRight.res.ok).toBe(true);

    // Meanwhile the clamped -X end (X = -40, inside [-85.8, +15.8]) STILL refuses with [M29]!
    const clampedLeft = await runEndContour(faceMX, 35);
    expect(clampedLeft.res.ok).toBe(false);
    expect(clampedLeft.res.error).toBe('End contour: Toolpath enters the vise jaws in Setup 1');

    // Verify direct payload collision on both ends for cutter + holder
    const ev = evaluateSetup(shiftedRight.held.setups[0], model, shiftedRight.held.stock);
    const payload = holdingPayload(shiftedRight.held.setups[0], model, ev, ev.workStockBounds.min[2])!;
    // Tool (R=3) at X=+43, Y=+20, Z=-15 is completely clear of jaw ending at X=+15.8
    expect(jawCollision(['G0 X43 Y-20 Z5', 'G1 Z-15', 'G1 Y20'], 3, payload)).toBeUndefined();
    // Tool (R=3) at X=-43, Y=+20, Z=-15 is inside jaw [-85.8, +15.8] -> hit!
    expect(jawCollision(['G0 X-43 Y-20 Z5', 'G1 Z-15', 'G1 Y20'], 3, payload)).toMatchObject({kind: 'tool'});
  }, 30_000);
});

describe('[R262] tool holder collision detection — finished part solid ([R124])', () => {
  const baseOp: CamGenerateOpPayload = {
    id: 1, name: 'Lower pass', type: 'contour', toolNumber: 1,
    faceIds: [], edgeFaces: [], side: 'outside', cutDirection: 'climb',
  };

  const makeTool = (stickoutMm: number, holder = ER32): CamGenerateToolPayload => ({
    number: 1, name: '6.35mm flat 3FL', type: 'FLAT', diameterMm: 6.35,
    fluteLengthMm: 12, shankDiameterMm: 6.35, stickoutMm,
    holderId: holder.id, holderName: holder.name, holderSegments: holder.segments,
  });

  test('[E213] [R262] ER32 holder with 15 mm stickout cutting 18 mm below raised stepped corner flags holder collision; 30 mm clears', async () => {
    // Raised corner at X ∈ [10, 40], Z ∈ [-30, 0]; lower terrace at Z = -18 on X ∈ [-40, 10]
    const model = makeSteppedBlock(10, -18);
    const setup = setupFor(model);
    // Cut at X = -5, Y ∈ [-10, 10], Z = -18: cutter (R=3.175) stays <= X=-1.825 (11.8 mm clear of wall at X=10),
    // while ER32 nut (R=25, bottom at Z=-3) penetrates 10 mm into the raised corner [X=10..20, Z=-3..0]!
    const gcodeLines = ['G0 X-5 Y-10 Z5', 'G1 Z-18 F200', 'G1 Y10 F600', 'G0 Z5'];

    const shortVop: NativeVerifyOp = {op: baseOp, tool: makeTool(15), gcodeLines};
    const shortOut = await gougeCheckNativeOps([shortVop], setup, model);
    expect(shortOut.report.checked).toBe(true);
    expect(shortOut.report.ok).toBe(false);
    expect(shortOut.report.holderCollision).toBe(true);
    expect(shortOut.report.volumeMm3!).toBeGreaterThan(100);
    expect(shortOut.report.maxDepthMm!).toBeGreaterThan(2);
    expect(shortOut.report.operations![0]).toMatchObject({
      id: 1,
      holderCollision: true,
    });
    expect(shortOut.report.operations![0].holderVolumeMm3!).toBeGreaterThan(100);
    expect(shortOut.report.operations![0].holderMaxDepthMm!).toBeGreaterThan(2);
    expect(shortOut.report.locations!.length).toBeGreaterThan(0);
    expect(shortOut.report.locations![0].holder).toBe(true);
    expect(shortOut.report.locations![0].xMm).toBeGreaterThan(10);
    expect(shortOut.report.locations![0].zMinMm).toBeCloseTo(-3, 1);

    // Holder slices must NOT leak into leftover swept bands (holder never cuts material)
    const opBands = shortOut.bands.get(1) ?? [];
    expect(opBands.every(b => b.bbox.xMax < 0)).toBe(true);

    // Deviation verdict marks the op as 'gouge' with explicit holder collision reason
    const planOp: PlanOperation = {
      id: 1, name: 'Lower pass', type: 'contour', setup: 'Setup 1',
      tool: {number: 1, description: '6.35mm flat 3FL', diameterMm: 6.35, missing: false},
      faceIds: [], edgeIds: [],
    };
    const dev = deviationVerdict(planOp, {id: 1, name: 'Lower pass', status: 'ok'}, shortOut.report, undefined);
    expect(dev.verdict).toBe('gouge');
    expect(dev.reason).toMatch(/tool holder collides/i);
    expect(dev.gouge?.holderCollision).toBe(true);

    // Increasing stickout to 30 mm lifts holder to Z = +12 > 0 -> 0 gouge!
    const longVop: NativeVerifyOp = {op: baseOp, tool: makeTool(30), gcodeLines};
    const longOut = await gougeCheckNativeOps([longVop], setup, model);
    expect(longOut.report.checked).toBe(true);
    expect(longOut.report.ok).toBe(true);
    expect(longOut.report.volumeMm3).toBe(0);
    expect(longOut.report.holderCollision).toBeUndefined();
    expect(longOut.report.locations).toEqual([]);
  }, 30_000);

  test('[E213] [R262] tilted part corner: ER32 with 15 mm stickout cutting 18 mm below raised tilted corner is detected; 30 mm clears', async () => {
    const model = makeTiltedBlock();
    const setup = setupFor(model);
    // Cut outside the low edge at X = -25, Z = -18 (cutter R=3.175 reaches X=-21.825 < -20 -> 0 cutter gouge),
    // but ER32 nut (R=25, reaches X=0) at Z=-3..+19.5 collides with the rising tilted ramp (which reaches Z=-10.8 at X=0, Z=0 at X=30)!
    // Wait: at X=-10..0, tilted top Z = -18 + (x+20)*18/50 -> at X=0, Z=-10.8; to dip below Z=-10.8 use X=-5 where cutter is outside?
    // Position cutter at X = 0, Y = -25 (outside Y=-20 wall by 5 mm: cutter R=3.175 reaches Y=-21.825 < -20 -> 0 cutter gouge!),
    // while ER32 nut (R=25 reaches Y=0) at Z=-3..+19.5 enters the raised tilted corner at X ∈ [15..25], Y ∈ [-20..0], Z ∈ [-3..0]!
    const gcodeLines = ['G0 X15 Y-25 Z5', 'G1 Z-18 F200', 'G1 X25 F600', 'G0 Z5'];

    const shortOut = await gougeCheckNativeOps([{op: baseOp, tool: makeTool(15), gcodeLines}], setup, model);
    expect(shortOut.report.checked).toBe(true);
    expect(shortOut.report.ok).toBe(false);
    expect(shortOut.report.holderCollision).toBe(true);
    expect(shortOut.report.volumeMm3!).toBeGreaterThan(50);
    expect(shortOut.report.locations![0].holder).toBe(true);

    const longOut = await gougeCheckNativeOps([{op: baseOp, tool: makeTool(30), gcodeLines}], setup, model);
    expect(longOut.report.checked).toBe(true);
    expect(longOut.report.ok).toBe(true);
    expect(longOut.report.volumeMm3).toBe(0);
    expect(longOut.report.holderCollision).toBeUndefined();
  }, 30_000);

  test('[R262] tapered Drill chuck 13mm clears raised wall at narrow nose and hits at wider upper sleeve', async () => {
    // Wall at X = +18 rising to Z = 0; lower terrace at Z = -26 on X ∈ [-40, 18]
    const model = makeSteppedBlock(18, -26);
    const setup = setupFor(model);
    const tool = makeTool(10, CHUCK13);

    // At X = 0, Z = -18: nose (h=10..22, max R=17 < 18) is at Z=-8..+4; sleeve (h=22..67, R=21.5) starts at Z=+4 > 0 -> clears!
    const clearLines = ['G0 X0 Y-5 Z5', 'G1 Z-18 F200', 'G1 Y5 F600', 'G0 Z5'];
    const clearOut = await gougeCheckNativeOps([{op: baseOp, tool, gcodeLines: clearLines}], setup, model);
    expect(clearOut.report.checked).toBe(true);
    expect(clearOut.report.ok).toBe(true);
    expect(clearOut.report.volumeMm3).toBe(0);

    // At X = 0, Z = -26: nose still clears X=18, but upper Ø43 knurled sleeve (R=21.5 > 18) dips to Z = -26 + 22 = -4 < 0 -> hits!
    const hitLines = ['G0 X0 Y-5 Z5', 'G1 Z-26 F200', 'G1 Y5 F600', 'G0 Z5'];
    const hitOut = await gougeCheckNativeOps([{op: baseOp, tool, gcodeLines: hitLines}], setup, model);
    expect(hitOut.report.checked).toBe(true);
    expect(hitOut.report.ok).toBe(false);
    expect(hitOut.report.holderCollision).toBe(true);
    expect(hitOut.report.operations![0].holderMaxDepthMm!).toBeGreaterThan(2.5);
    expect(hitOut.report.locations![0].holder).toBe(true);
  }, 30_000);
});
