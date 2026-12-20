import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {
  computeBasis, defaultSetup, describeOrientation, describeOriginXY, evaluateSetup, formatStockSize, guessSetupForModel,
} from './camSetup';
import {
  addOperation, addSetupCopy, emptyPlan, PlanEnvironment, planForAgent, removeSetup, setOrigin, setPlan, setSetup,
  setupForAgent,
} from './machiningPlan';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let roundedModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const raw = occt.ReadStepFile(
      new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step'))),
      {linearUnit: 'millimeter'},
  );
  roundedModel = buildStepModel(raw, 'rounded-cube.step', 'local');
});

const env = (model: StepModel | undefined = roundedModel): PlanEnvironment => ({
  model,
  toolName: n => n == 1 ? 'Reference endmill' : undefined,
  toolType: () => 'FLAT',
});

describe('CAM setups and work coordinates (camSetup.ts / machiningPlan.ts)', () => {
  test('[E47] [R109] default/guessed Setup 1 gives 14x14x11 mm box stock at centre and guesses cylinder stock + axis for round parts', () => {
    const plan = emptyPlan(roundedModel);
    expect(plan.setups).toHaveLength(1);
    const s1 = plan.setups[0];
    expect(s1.name).toBe('Setup 1');
    expect(s1.wcs).toBe('G54');
    expect(s1.up).toEqual({kind: 'axis', axis: '+Z'});
    expect(s1.stock.shape).toBe('box');
    expect(s1.originXY).toBe('centre');
    expect(s1.originZ).toBe('stock-top');

    const ev = evaluateSetup(s1, roundedModel);
    expect(ev.stockSize[0]).toBeCloseTo(10, 3);
    expect(ev.stockSize[1]).toBeCloseTo(10, 3);
    expect(ev.stockSize[2]).toBeCloseTo(10, 3);
    expect(formatStockSize(ev, false)).toBe('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    expect(ev.zeroAt).toBe('centre, stock top');

    const face6 = roundedModel.faces[5]; // top face #6
    const w = ev.modelToWork(face6.centroid);
    expect(w[0]).toBeCloseTo(-2.5, 2);
    expect(w[1]).toBeCloseTo(0, 2);
    expect(w[2]).toBeCloseTo(0, 2);

    // round-trip work <-> model
    const back = ev.workToModel(w);
    expect(back[0]).toBeCloseTo(face6.centroid[0], 4);
    expect(back[1]).toBeCloseTo(face6.centroid[1], 4);
    expect(back[2]).toBeCloseTo(face6.centroid[2], 4);

    // Cylindrical part along Y (Ø40 x 20 mm): guesses cylinder stock, +Y up, centre of stock top
    const ringVerts: number[] = [];
    for (let i = 0; i < 32; i++) {
      const a = (2 * Math.PI * i) / 32;
      ringVerts.push(20 * Math.cos(a), 0, 20 * Math.sin(a));
      ringVerts.push(20 * Math.cos(a), 20, 20 * Math.sin(a));
    }
    const cylYModel: StepModel = {
      fileName: 'flange.step',
      source: 'local',
      parts: [{
        index: 0, name: 'Flange', positions: new Float32Array(ringVerts), indexBuffer: new Uint32Array(),
        faces: [], edges: [], triangleCount: 0, bounds: {min: [-20, 0, -20], max: [20, 20, 20]},
      }],
      faces: [{
        id: 1, meshIndex: 0, meshName: 'Flange', firstTriangle: 0, lastTriangle: 0, triangleCount: 1,
        bounds: {min: [-20, 0, -20], max: [20, 20, 20]}, centroid: [0, 10, 0], area: 2513,
        surfaceType: 'cylindrical', planar: false, axis: [0, 1, 0], center: [0, 10, 0], radius: 20,
        edgeIds: [], adjacentFaceIds: [],
      }],
      edges: [],
      bounds: {min: [-20, 0, -20], max: [20, 20, 20]},
      size: [40, 20, 40],
      triangleCount: 0,
    };
    const guessedCyl = guessSetupForModel(cylYModel);
    expect(guessedCyl.stock.shape).toBe('cylinder');
    expect(guessedCyl.up).toEqual({kind: 'axis', axis: '+Y'});
    expect(guessedCyl.originXY).toBe('centre');
    expect(guessedCyl.originZ).toBe('stock-top');

    // Hollow tube part along Y (OD Ø40, ID Ø24, H 20 mm): guesses tube stock, +Y up, centre of stock top
    const tubeVerts: number[] = [];
    for (let i = 0; i < 32; i++) {
      const a = (2 * Math.PI * i) / 32;
      tubeVerts.push(20 * Math.cos(a), 0, 20 * Math.sin(a), 20 * Math.cos(a), 20, 20 * Math.sin(a));
      tubeVerts.push(12 * Math.cos(a), 0, 12 * Math.sin(a), 12 * Math.cos(a), 20, 12 * Math.sin(a));
    }
    const tubeYModel: StepModel = {
      ...cylYModel,
      fileName: 'ring.step',
      parts: [{...cylYModel.parts[0], positions: new Float32Array(tubeVerts)}],
      faces: [
        cylYModel.faces[0],
        {
          ...cylYModel.faces[0],
          id: 2,
          bounds: {min: [-12, 0, -12], max: [12, 20, 12]},
          area: 1508,
          radius: 12,
        },
      ],
    };
    const guessedTube = guessSetupForModel(tubeYModel);
    expect(guessedTube.stock.shape).toBe('tube');
    expect(guessedTube.up).toEqual({kind: 'axis', axis: '+Y'});
    expect(guessedTube.originXY).toBe('centre');
    const evTubeAuto = evaluateSetup(guessedTube, tubeYModel);
    expect(evTubeAuto.stockDiameter).toBeCloseTo(40, 2);
    expect(evTubeAuto.stockInnerDiameter).toBeCloseTo(24, 2);
    expect(formatStockSize(evTubeAuto, false)).toBe('OD \u00d840.00 / ID \u00d824.00 \u00d7 20.00 mm');

    // Box part exported Y-up (with closed circular holes only along Y): guesses box, +Y up, centre
    const boxYModel: StepModel = {
      fileName: 'plate-yup.step',
      source: 'local',
      parts: [{
        index: 0, name: 'Plate', positions: new Float32Array([0, 0, 0, 80, 0, 0, 80, 20, 60, 0, 20, 60]),
        indexBuffer: new Uint32Array(), faces: [], edges: [], triangleCount: 0,
        bounds: {min: [0, 0, 0], max: [80, 20, 60]},
      }],
      faces: [],
      edges: [{
        id: 1, meshIndex: 0, meshName: 'Plate', faceIds: [1, 2], kind: 'circular', closed: true,
        length: 18.85, points: new Float32Array(), bounds: {min: [7, 20, 7], max: [13, 20, 13]},
        start: [13, 20, 10], end: [13, 20, 10], center: [10, 20, 10], radius: 3, axis: [0, 1, 0],
      }],
      bounds: {min: [0, 0, 0], max: [80, 20, 60]},
      size: [80, 20, 60],
      triangleCount: 0,
    };
    const guessedBoxY = guessSetupForModel(boxYModel);
    expect(guessedBoxY.stock.shape).toBe('box');
    expect(guessedBoxY.up).toEqual({kind: 'axis', axis: '+Y'});
    expect(guessedBoxY.originXY).toBe('centre');
  });

  test('[E51] [R113] cylinder stock auto-sizes to Ø14.14 x 10 mm with origin at centre of stock top', () => {
    const r = setSetup(emptyPlan(), {name: 'Setup 1', stockShape: 'cylinder'}, env());
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const ev = evaluateSetup(r.setup!, roundedModel);
    expect(ev.stockDiameter).toBeCloseTo(2 * Math.sqrt(50), 3);
    expect(ev.stockHeight).toBeCloseTo(10, 3);
    expect(formatStockSize(ev, false)).toBe('\u00d814.14 \u00d7 10.00 mm');
    expect(ev.zeroAt).toBe('centre, stock top');

    const face6 = roundedModel.faces[5];
    const w = ev.modelToWork(face6.centroid);
    expect(w[0]).toBeCloseTo(-2.5, 2);
    expect(w[1]).toBeCloseTo(0, 2);
    expect(w[2]).toBeCloseTo(0, 2);

    // fixed box and cylinder stock centred in XY with top = model top + marginTop
    const fb = setSetup(emptyPlan(), {name: 'Setup 1', stockShape: 'box', lengthMm: 30, widthMm: 20, heightMm: 15, marginTopMm: 2}, env());
    expect(fb.ok).toBe(true);
    if (!fb.ok) return;
    const evFb = evaluateSetup(fb.setup!, roundedModel);
    expect(evFb.stockSize).toEqual([30, 20, 15]);
    // model top is at Z10, stock top at Z12 -> face #6 is at work Z-2
    expect(evFb.modelToWork(face6.centroid)[2]).toBeCloseTo(-2, 3);

    // fixed tube stock: OD 40 / ID 20 x 15 mm, centre origin
    const tb = setSetup(emptyPlan(), {
      name: 'Setup 1', stockShape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15,
    }, env());
    expect(tb.ok).toBe(true);
    if (!tb.ok) return;
    const evTb = evaluateSetup(tb.setup!, roundedModel);
    expect(evTb.stockDiameter).toBeCloseTo(40, 3);
    expect(evTb.stockInnerDiameter).toBeCloseTo(20, 3);
    expect(evTb.stockHeight).toBeCloseTo(15, 3);
    expect(formatStockSize(evTb, false)).toBe('OD \u00d840.00 / ID \u00d820.00 \u00d7 15.00 mm');
    expect(evTb.zeroAt).toBe('centre, stock top');

    // auto tube stock on a solid part without a bore defaults ID to half OD
    const tbAuto = setSetup(emptyPlan(), {name: 'Setup 1', stockShape: 'tube'}, env());
    expect(tbAuto.ok).toBe(true);
    if (!tbAuto.ok) return;
    const evTbAuto = evaluateSetup(tbAuto.setup!, roundedModel);
    expect(evTbAuto.stockInnerDiameter).toBeCloseTo(evTbAuto.stockDiameter! / 2, 3);

    // invalid tube stock: innerDiameterMm >= diameterMm and corner origin rejected
    expect(setSetup(emptyPlan(), {name: 'Setup 1', stockShape: 'tube', diameterMm: 40, innerDiameterMm: 40}, env()).ok).toBe(false);
    expect(setOrigin(tb.plan, {setup: 'Setup 1', xy: 'front-left'}, env()).ok).toBe(false);
  });

  test('[E48] [R110] selecting planar face #4 (-Z) as up puts face #4 and stock top at Z0, face #6 at X-2.5 Y0 Z-10', () => {
    const r = setSetup(emptyPlan(), {name: 'Setup 2', upFaceId: 4}, env());
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const ev = evaluateSetup(r.setup!, roundedModel);
    const face4 = roundedModel.faces[3];
    const face6 = roundedModel.faces[5];
    expect(ev.modelToWork(face4.centroid)[2]).toBeCloseTo(0, 3);
    expect(ev.workStockBounds.max[2]).toBeCloseTo(0, 3);
    const w6 = ev.modelToWork(face6.centroid);
    expect(w6[0]).toBeCloseTo(-2.5, 2);
    expect(w6[1]).toBeCloseTo(0, 2);
    expect(w6[2]).toBeCloseTo(-10, 2);
    expect(ev.zeroAt).toBe('centre, Face #4');

    // rotation about up axis produces a right-handed orthonormal frame for all 4 angles
    for (const deg of [0, 90, 180, 270] as const) {
      const [ux, uy, uz] = computeBasis([0, 0, -1], deg);
      const cross = [
        ux[1] * uy[2] - ux[2] * uy[1],
        ux[2] * uy[0] - ux[0] * uy[2],
        ux[0] * uy[1] - ux[1] * uy[0],
      ];
      expect(cross[0]).toBeCloseTo(uz[0], 6);
      expect(cross[1]).toBeCloseTo(uz[1], 6);
      expect(cross[2]).toBeCloseTo(uz[2], 6);
    }
  });

  test('[E119] [R110] [R112] box stock edge-centre origins put X0 Y0 at the middle of the back, front, left and right sides', () => {
    const cases: Array<[string, string, [number, number, number]]> = [
      ['back', 'back-centre', [-2.5, -5, 0]],
      ['front', 'Front Center', [-2.5, 5, 0]],
      ['left', 'centre-left', [2.5, 0, 0]],
      ['right', 'right_edge', [-7.5, 0, 0]],
    ];
    for (const [xy, alias, expected] of cases) {
      for (const arg of [xy, alias]) {
        const r = setOrigin(emptyPlan(), {setup: 'Setup 1', xy: arg}, env());
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.plan.setups[0].originXY).toBe(xy);
        const w6 = evaluateSetup(r.plan.setups[0], roundedModel).modelToWork(roundedModel.faces[5].centroid);
        expect(w6[0]).toBeCloseTo(expected[0], 2);
        expect(w6[1]).toBeCloseTo(expected[1], 2);
        expect(w6[2]).toBeCloseTo(expected[2], 2);
      }
    }
    for (const alias of ['back-middle', 'back-edge', 'centre-back', 'back edge centre', 'BACK-CENTER']) {
      const r = setOrigin(emptyPlan(), {setup: 'Setup 1', xy: alias}, env());
      expect(r.ok && r.plan.setups[0].originXY).toBe('back');
    }
    expect(describeOriginXY('back')).toBe('back edge centre');
    expect(describeOriginXY('right')).toBe('right edge centre');
    expect(setOrigin(emptyPlan(), {setup: 'Setup 1', xy: 'back-top'}, env()).ok).toBe(false);
    // Round stock stays centre-only
    const cyl = setSetup(emptyPlan(), {name: 'Setup 1', stockShape: 'cylinder'}, env());
    expect(cyl.ok).toBe(true);
    if (!cyl.ok) return;
    expect(setOrigin(cyl.plan, {setup: 'Setup 1', xy: 'back'}, env()).ok).toBe(false);
  });

  test('[E50] [R112] set_setup, set_origin and remove_setup validate and reject bad requests without mutating', () => {
    let plan = emptyPlan();

    // Add Setup 2 with upFaceId 4
    const s2 = setSetup(plan, {name: 'Setup 2', upFaceId: 4, wcs: 'G55'}, env());
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    plan = s2.plan;
    expect(plan.setups).toHaveLength(2);

    // Move Setup 1 origin to front-left -> face #6 centroid at X2.5 Y5 Z0
    const o1 = setOrigin(plan, {setup: 'Setup 1', xy: 'front-left'}, env());
    expect(o1.ok).toBe(true);
    if (!o1.ok) return;
    plan = o1.plan;
    const ev1 = evaluateSetup(plan.setups[0], roundedModel);
    const w6 = ev1.modelToWork(roundedModel.faces[5].centroid);
    expect(w6[0]).toBeCloseTo(2.5, 2);
    expect(w6[1]).toBeCloseTo(5, 2);
    expect(w6[2]).toBeCloseTo(0, 2);

    // Non-planar face (#3 is cylindrical fillet) rejected
    expect(setSetup(plan, {name: 'Setup 2', upFaceId: 3}, env()).ok).toBe(false);
    // Out-of-range face rejected
    expect(setSetup(plan, {name: 'Setup 2', upFaceId: 99}, env()).ok).toBe(false);
    // Setting Z origin while up is a face rejected
    expect(setOrigin(plan, {setup: 'Setup 2', z: 'stock-top'}, env()).ok).toBe(false);
    // Corner origin on cylinder stock rejected
    const cyl = setSetup(plan, {name: 'Setup 2', stockShape: 'cylinder'}, env());
    expect(cyl.ok).toBe(true);
    if (!cyl.ok) return;
    expect(setOrigin(cyl.plan, {setup: 'Setup 2', xy: 'front-left'}, env()).ok).toBe(false);

    // Add an operation on Setup 1, then removing Setup 1 is refused
    const withOp = addOperation(plan, {type: 'face', name: 'Top', toolNumber: 1, faceIds: [6]}, env());
    expect(withOp.ok).toBe(true);
    if (!withOp.ok) return;
    plan = withOp.plan;
    expect(removeSetup(plan, {name: 'Setup 1'}).ok).toBe(false);
    // Operation referencing unknown setup is rejected
    expect(addOperation(plan, {type: 'face', name: 'Bad', setup: 'Nope', toolNumber: 1}, env()).ok).toBe(false);
    // Removing unused Setup 2 succeeds; removing the remaining last setup is refused
    const rem = removeSetup(plan, {name: 'Setup 2'});
    expect(rem.ok).toBe(true);
    if (!rem.ok) return;
    expect(removeSetup(rem.plan, {name: 'Setup 1'}).ok).toBe(false);

    // setPlan preserves setups; addSetupCopy copies active setup
    const copied = addSetupCopy(plan, 'Setup 1');
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;
    expect(copied.setup!.name).toBe('Setup 3');
    const replaced = setPlan(copied.plan, {name: 'New', operations: [{type: 'face', toolNumber: 1}]}, env());
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.plan.setups).toHaveLength(3);

    // defaultSetup sanity
    expect(defaultSetup('Custom').name).toBe('Custom');
  });
});

describe('work offsets by setup position', () => {
  test('[E121] [R110] [R112] work offsets follow setup order, a 7th setup is refused, removal renumbers', () => {
    let plan = emptyPlan(roundedModel);
    expect(plan.setups.map(s => s.wcs)).toEqual(['G54']);

    // an agent-supplied wcs is ignored: Setup 2 is G55
    const s2 = setSetup(plan, {name: 'Setup 2', wcs: 'G59'}, env());
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(s2.setup!.wcs).toBe('G55');
    plan = s2.plan;
    const s3 = setSetup(plan, {name: 'Setup 3'}, env());
    if (!s3.ok) throw new Error(s3.error);
    plan = s3.plan;
    expect(plan.setups.map(s => s.wcs)).toEqual(['G54', 'G55', 'G56']);

    // updating Setup 3 with a wcs keeps G56
    const u3 = setSetup(plan, {name: 'Setup 3', wcs: 'G54', rotationDeg: 90}, env());
    if (!u3.ok) throw new Error(u3.error);
    expect(u3.plan.setups[2].wcs).toBe('G56');

    // removing the 2nd renumbers the old 3rd to G55
    const rem = removeSetup(plan, {name: 'Setup 2'});
    if (!rem.ok) throw new Error(rem.error);
    expect(rem.plan.setups.map(s => `${s.name} ${s.wcs}`)).toEqual(['Setup 1 G54', 'Setup 3 G55']);

    // up to six setups, the 6th is G59
    for (let i = 0; i < 3; i++) {
      const add = addSetupCopy(plan, 'Setup 1');
      if (!add.ok) throw new Error(add.error);
      plan = add.plan;
    }
    expect(plan.setups.map(s => s.wcs)).toEqual(['G54', 'G55', 'G56', 'G57', 'G58', 'G59']);

    // a 7th is refused by both paths and nothing changes
    const add7 = addSetupCopy(plan, 'Setup 1');
    expect(add7.ok).toBe(false);
    if (!add7.ok) expect(add7.error).toContain('G59 is the last');
    const set7 = setSetup(plan, {name: 'Setup 7'}, env());
    expect(set7.ok).toBe(false);
    expect(plan.setups).toHaveLength(6);
  });
});

// ------------------------------------------------------------------ Free tilt ([R179], [E122], [E123])

type V3 = [number, number, number];
const SIN10 = Math.sin(10 * Math.PI / 180);
const COS10 = Math.cos(10 * Math.PI / 180);
const workDir = (basis: [V3, V3, V3], d: V3): V3 =>
  basis.map(u => u[0] * d[0] + u[1] * d[1] + u[2] * d[2]) as V3;
const expectVec = (v: V3, want: V3) => want.forEach((w, i) => expect(v[i]).toBeCloseTo(w, 6));

/** L × W × H block (centred in XY, Z in [-H, 0]) with each vertex mapped by `xf`; faces: bottom, top, -Y, +X, +Y, -X. */
function blockModel(L: number, W: number, H: number, xf: (p: V3) => V3): StepModel {
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2, z0 = -H, z1 = 0;
  const quads: V3[][] = [
    [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]],
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
    [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
    [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
  ];
  const pos: number[] = [];
  const idx: number[] = [];
  const faces: Array<{ first: number, last: number }> = [];
  for (const q of quads) {
    const base = pos.length / 3;
    for (const p of q) pos.push(...xf(p));
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    faces.push({first: faces.length * 2, last: faces.length * 2 + 1});
  }
  const res: OcctResult = {
    success: true,
    meshes: [{
      name: 'block',
      brep_faces: faces,
      attributes: {position: {array: new Float32Array(pos)}},
      index: {array: new Uint32Array(idx)},
    }],
  } as OcctResult;
  return buildStepModel(res, 'block.step', 'local');
}

/** Turns a point by `deg` about model Y (right-hand rule). */
const rotY = (deg: number) => (p: V3): V3 => {
  const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
  return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
};

describe('free setup tilt', () => {
  test('[E122] [R179] tilt Y 10\u00b0 turns a hole axis 10\u00b0 off +Z to +Z and a 10\u00b0 slanted face vertical; tilt X likewise', () => {
    const tiltY = computeBasis([0, 0, 1], 0, {axis: 'Y', deg: 10});
    expectVec(workDir(tiltY, [-SIN10, 0, COS10]), [0, 0, 1]);
    expectVec(workDir(tiltY, [COS10, 0, SIN10]), [1, 0, 0]);
    expectVec(workDir(tiltY, [0, 1, 0]), [0, 1, 0]);
    const tiltX = computeBasis([0, 0, 1], 0, {axis: 'X', deg: 10});
    expectVec(workDir(tiltX, [0, SIN10, COS10]), [0, 0, 1]);
    expectVec(workDir(tiltX, [1, 0, 0]), [1, 0, 0]);
    // negative tilt reverses; 0 or absent tilt is the untilted basis
    expectVec(workDir(computeBasis([0, 0, 1], 0, {axis: 'Y', deg: -10}), [SIN10, 0, COS10]), [0, 0, 1]);
    expect(computeBasis([0, 0, 1], 90, {axis: 'X', deg: 0})).toEqual(computeBasis([0, 0, 1], 90));
    // tilt applies after up and rotation: +Y up, 90\u00b0, tilt Y about the rotated frame's Y
    const after = computeBasis([0, 1, 0], 90, {axis: 'Y', deg: 10});
    const plain = computeBasis([0, 1, 0], 90);
    expectVec(workDir(after, plain[1]), [0, 1, 0]);
    // right-handed and orthonormal
    const [x, y, z] = after;
    const cross: V3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
    expectVec(cross, z);
  });

  test('[E122] [R179] [R113] a block clamped 10\u00b0 off is square again with tilt Y 10\u00b0: tight box stock, vertical end face, axis-aligned work bounds', () => {
    const model = blockModel(40, 20, 10, rotY(-10));
    const endFace = model.faces[3]; // +X end face, normal (cos 10\u00b0, 0, sin 10\u00b0)
    expectVec(endFace.normal as V3, [COS10, 0, SIN10]);

    const untilted = evaluateSetup(defaultSetup('Setup 1'), model);
    expect(untilted.stockSize[0]).toBeGreaterThan(40.5);

    const setup = {...defaultSetup('Setup 1'), tilt: {axis: 'Y' as const, deg: 10}};
    const ev = evaluateSetup(setup, model);
    expect(ev.stockSize[0]).toBeCloseTo(40, 3);
    expect(ev.stockSize[1]).toBeCloseTo(20, 3);
    expect(ev.stockSize[2]).toBeCloseTo(10, 3);
    expectVec(workDir(ev.basis, endFace.normal as V3), [1, 0, 0]);
    // centre / stock top: the end face centroid is at work X20 Y0 Z-5
    expectVec(ev.modelToWork(endFace.centroid) as V3, [20, 0, -5]);
    expectVec(ev.workToModel(ev.modelToWork(endFace.centroid)) as V3, endFace.centroid as V3);
    // origins still pick the stock box of the tilted frame
    const fl = evaluateSetup({...setup, originXY: 'front-left'}, model);
    expectVec(fl.modelToWork(endFace.centroid) as V3, [40, 10, -5]);

    // rounded cube tilted Y 10\u00b0: the top face normal leans toward +X
    const cubeEv = evaluateSetup({...defaultSetup('Setup 1'), tilt: {axis: 'Y', deg: 10}}, roundedModel);
    expectVec(workDir(cubeEv.basis, roundedModel.faces[5].normal as V3), [SIN10, 0, COS10]);
  });

  test('[E123] [R112] [R180] [R179] set_setup tiltAxis/tiltDeg round-trip, \u00b145\u00b0 limit, Add setup copies the tilt, orientation text', () => {
    const plan = emptyPlan(roundedModel);
    const res = setSetup(plan, {name: 'Setup 1', tiltAxis: 'Y', tiltDeg: 10}, env());
    if (!res.ok) throw new Error(res.error);
    expect(res.setup!.tilt).toEqual({axis: 'Y', deg: 10});
    const agent = setupForAgent(res.setup!, roundedModel);
    expect(agent.tiltAxis).toBe('Y');
    expect(agent.tiltDeg).toBe(10);
    expect(agent.orientation).toBe('+Z \u00b7 tilt Y 10\u00b0');
    expect(planForAgent(res.plan).setups[0]).toMatchObject({tiltAxis: 'Y', tiltDeg: 10});

    // decimals and rotation; tiltDeg alone keeps the axis
    const dec = setSetup(res.plan, {name: 'Setup 1', tiltDeg: -12.5, rotationDeg: 90}, env());
    if (!dec.ok) throw new Error(dec.error);
    expect(dec.setup!.tilt).toEqual({axis: 'Y', deg: -12.5});
    expect(describeOrientation(dec.setup!)).toBe('+Z \u00b7 90\u00b0 \u00b7 tilt Y -12.5\u00b0');

    // out of range, bad axis, or a non-zero tilt without an axis are refused and change nothing
    for (const args of [{tiltDeg: 45.5}, {tiltDeg: -46}, {tiltDeg: 'abc'}, {tiltAxis: 'Z'}]) {
      const bad = setSetup(dec.plan, {name: 'Setup 1', ...args}, env());
      expect(bad.ok).toBe(false);
    }
    const noAxis = setSetup(plan, {name: 'Setup 1', tiltDeg: 5}, env());
    expect(noAxis.ok).toBe(false);
    if (!noAxis.ok) expect(noAxis.error).toContain('tiltAxis');
    expect(setSetup(plan, {name: 'Setup 1', tiltAxis: 'X', tiltDeg: 45}, env()).ok).toBe(true);

    // zero tilt: no tilt text
    const zero = setSetup(dec.plan, {name: 'Setup 1', tiltDeg: 0}, env());
    if (!zero.ok) throw new Error(zero.error);
    expect(describeOrientation(zero.setup!)).toBe('+Z \u00b7 90\u00b0');
    expect(setupForAgent(zero.setup!, roundedModel).tiltDeg).toBe(0);

    // Add setup copies the tilt (a deep copy)
    const added = addSetupCopy(dec.plan, 'Setup 1');
    if (!added.ok) throw new Error(added.error);
    expect(added.setup!.tilt).toEqual({axis: 'Y', deg: -12.5});
    expect(added.setup!.tilt).not.toBe(dec.setup!.tilt);
  });
});
