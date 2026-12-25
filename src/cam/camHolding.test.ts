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
import {buildStepModel, StepModel} from '../step/stepModel';
import {
  addSetupCopy, emptyPlan, MachiningPlan, PlanEnvironment, planForAgent, setPlan, setSetup, setupsForAgent,
} from './machiningPlan';
import {cloneSetup, evaluateSetup} from './camSetup';
import {
  describeHolding, fixtureGeometryModel, fixtureGeometryWork, holdingPayload, jawBoxesModel, jawTangent, SetupHolding, VISE_PRESETS,
} from './camHolding';
import {sanitizeStoredPlan} from './camStorage';
import {deleteFixture, getFixture, saveFixture, setFixturesForTests} from './fixtureLibrary';
import {fixtureComment} from './native/nativeCamCommon';
import {holdingInLibrary, sanitizeStoredHolding, syncHoldingWithLibrary, fixtureSpec as specOf} from './camHolding';
import {buildContourRequests, generateContourGCode} from './camGenerator';
import {jawCollision, jawsMessage} from './native/nativeJaws';
import {buildModel} from '../toolpath/gcodeModel';
import {Coordinate} from '../events/eventbus';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

let cube: StepModel;
let faceX: number, faceMX: number, faceY: number, faceZ: number;

beforeAll(async () => {
  const occt = await occtImportJs();
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/cube-10x10.stp')));
  cube = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
  const by = (i: number, sign: number) => cube.faces.find(f => f.normal && f.normal[i] * sign > 0.99)!.id;
  faceX = by(0, 1);
  faceMX = by(0, -1);
  faceY = by(1, 1);
  faceZ = by(2, 1);
});

const env = (): PlanEnvironment => ({
  model: cube,
  toolName: n => n == 1 ? '6mm flat 3FL' : undefined,
  toolType: () => 'FLAT',
  toolParams: n => n == 1 ? {type: 'FLAT', diameterMm: 6, fluteLengthMm: 20, flutes: 3} : undefined,
});

/** The cube's four side walls. */
const walls = () => cube.faces.filter(f => f.normal && Math.abs(f.normal[2]) < 0.01).map(f => f.id);

function withHolding(holding: unknown, plan: MachiningPlan = emptyPlan(cube), name = 'Setup 1') {
  return setSetup(plan, {name, holding}, env());
}

describe('[R191] workholding', () => {
  test('[E146] [R207] [R191] [R196] set_setup validates the vise: planar, vertical, opposite faces facing apart, jaw height below the part', () => {
    const ok = withHolding({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5});
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.plan.setups[0].holding).toEqual({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5});
    // get_setups reports it, with the jaw top in work coordinates (stock top Z0, 10 mm part)
    const s = setupsForAgent(ok.plan, cube).setups[0] as any;
    expect(s.holding).toMatchObject({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5, summary: `Vise on faces #${faceMX}/#${faceX}, jaws 5 mm`, jawTopWorkZ: -5});
    expect((planForAgent(ok.plan, cube).setups[0] as any).holding).toBe(`Vise on faces #${faceMX}/#${faceX}, jaws 5 mm`);
    // face ids as strings and stock sides are accepted
    expect(withHolding({kind: 'vise', clampFaces: [String(faceX), `#${faceMX}`], jawHeightMm: 3}).ok).toBe(true);
    expect(withHolding({kind: 'vise', clampFaces: ['stock:+Y', 'stock:-Y'], jawHeightMm: 3}).ok).toBe(true);

    const err = (h: unknown) => {
      const r = withHolding(h);
      return r.ok ? '' : r.error;
    };
    expect(err({kind: 'vise', clampFaces: [faceX, faceZ], jawHeightMm: 5})).toMatch(/is not vertical/);
    expect(err({kind: 'vise', clampFaces: [faceX, faceY], jawHeightMm: 5})).toMatch(/not opposite and parallel/);
    expect(err({kind: 'vise', clampFaces: ['stock:+X', 'stock:+Y'], jawHeightMm: 5})).toMatch(/not opposite and parallel/);
    expect(err({kind: 'vise', clampFaces: [faceX, 999], jawHeightMm: 5})).toMatch(/Face #999 does not exist/);
    expect(err({kind: 'vise', clampFaces: [faceX], jawHeightMm: 5})).toMatch(/two opposite faces/);
    expect(err({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 10})).toMatch(/less than the part's height in Setup 1 \(10 mm\)/);
    expect(err({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 0})).toMatch(/greater than 0/);
    expect(err({kind: 'vise', clampFaces: [faceMX, faceX]})).toMatch(/jawHeightMm is required/);
    expect(err({kind: 'other'})).toMatch(/needs a note/);
    expect(err({kind: 'clamp'})).toMatch(/"vise", "chuck", or "other"/);

    // an orientation change the vise no longer fits is refused unless a new holding comes with it
    const turned = setSetup(ok.plan, {name: 'Setup 1', upAxis: '+X'}, env());
    expect(turned.ok ? '' : turned.error).toMatch(/holding no longer fits after this change/);
    const turnedNew = setSetup(ok.plan, {name: 'Setup 1', upAxis: '+X', holding: {kind: 'vise', clampFaces: ['stock:-X', 'stock:+X'], jawHeightMm: 4}}, env());
    expect(turnedNew.ok).toBe(true);
    // rotation 90° keeps ±X model faces vertical (now along work Y)
    expect(setSetup(ok.plan, {name: 'Setup 1', rotationDeg: 90}, env()).ok).toBe(true);
    // {kind: "none"} clears it
    const cleared = setSetup(ok.plan, {name: 'Setup 1', holding: {kind: 'none'}}, env());
    expect(cleared.ok && cleared.plan.setups[0].holding).toBeUndefined();
    const other = withHolding({kind: 'other', note: 'double-sided tape'});
    expect(other.ok && describeHolding(other.plan.setups[0].holding)).toBe('Holding: double-sided tape');
  });

  test('[R191] [R192] header text of each holding kind', () => {
    expect(describeHolding(undefined)).toBe('Holding: not set');
    expect(describeHolding({kind: 'vise', clampFaces: [3, 5], jawHeightMm: 8})).toBe('Vise on faces #3/#5, jaws 8 mm');
    expect(describeHolding({kind: 'vise', clampFaces: ['stock:-X', 'stock:+X'], jawHeightMm: 6.5})).toBe('Vise on stock \u2212X/+X, jaws 6.5 mm');
    expect(describeHolding({kind: 'vise', clampFaces: [3, 'stock:+X'], jawHeightMm: 8})).toBe('Vise on face #3/stock +X, jaws 8 mm');
    expect(describeHolding({kind: 'vise', clampFaces: [3, 5], jawHeightMm: 25.4}, true)).toBe('Vise on faces #3/#5, jaws 1 in');
  });

  test('[R191] [R207] [R120] holding persists, old plans load without it, malformed or unfitting ones are dropped, Add setup copies it', () => {
    const vise: SetupHolding = {kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5, jawWidthMm: 100};
    const ok = withHolding(vise);
    if (!ok.ok) throw new Error(ok.error);
    const stored = JSON.parse(JSON.stringify(ok.plan));
    expect(sanitizeStoredPlan(stored, 'Setup 1', cube)!.plan.setups[0].holding).toEqual(vise);
    const old = JSON.parse(JSON.stringify(emptyPlan(cube)));
    expect(sanitizeStoredPlan(old, 'Setup 1', cube)!.plan.setups[0].holding).toBeUndefined();
    const bad = (holding: unknown) => sanitizeStoredPlan({...stored, setups: [{...stored.setups[0], holding}]}, 'Setup 1', cube)!.plan.setups[0].holding;
    expect(bad({kind: 'vise', clampFaces: [faceX, 999], jawHeightMm: 5})).toBeUndefined();
    expect(bad({kind: 'vise', clampFaces: [faceX, faceMX], jawHeightMm: -1})).toBeUndefined();
    expect(bad({kind: 'vise', clampFaces: [faceX, faceZ], jawHeightMm: 5})).toBeUndefined();  // no longer vertical
    expect(bad({kind: 'other', note: ' tape '})).toEqual({kind: 'other', note: 'tape'});

    const copy = addSetupCopy(ok.plan, 'Setup 1');
    expect(copy.ok && copy.plan.setups[1].holding).toEqual(vise);
    const c = cloneSetup(ok.plan.setups[0], 'X');
    expect(c.holding).toEqual(vise);
    expect(c.holding).not.toBe(ok.plan.setups[0].holding);
  });

  test('[R191] [R208] jaw boxes for [U63] and the request keep-out', () => {
    const ok = withHolding({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 4, jawDepthMm: 8});
    if (!ok.ok) throw new Error(ok.error);
    const setup = ok.plan.setups[0];
    const ev = evaluateSetup(setup, cube, ok.plan.stock);
    const boxes = jawBoxesModel(setup, cube, ev)!;
    expect(boxes).toHaveLength(2);
    const zs = boxes.flat().map(c => ev.modelToWork(c)[2]);
    expect(Math.min(...zs)).toBeCloseTo(-10, 6);
    expect(Math.max(...zs)).toBeCloseTo(-6, 6);
    const xs = boxes[1].map(c => ev.modelToWork(c)[0]);
    expect(Math.min(...xs)).toBeCloseTo(5, 6);
    expect(Math.max(...xs)).toBeCloseTo(13, 6);
    const payload = holdingPayload(setup, cube, ev, ev.workStockBounds.min[2])!;
    expect(payload.jawTopZ).toBeCloseTo(-6, 6);
    const withOp = setPlan(ok.plan, {operations: [{type: 'contour', name: 'C', toolNumber: 1, side: 'outside'}]}, env());
    if (!withOp.ok) throw new Error(withOp.error);
    const built = buildContourRequests(withOp.plan, cube, new Uint8Array());
    expect(built.ok && built.requests[0].setup.holding).toEqual(payload);
  });

  test('[R208] [M29] jawCollision: below the jaw top, outside a clamped face (within the jaw width), arcs included', () => {
    const h = {jawTopZ: -6, jawHeightMm: 4, jaws: [{point: [5, 0] as [number, number], normal: [1, 0] as [number, number]}, {point: [-5, 0] as [number, number], normal: [-1, 0] as [number, number]}]};
    // a 6 mm tool running along the +X face 3 mm out touches it: allowed above the jaw top, refused below
    expect(jawCollision(['G0 X8 Y-10 Z5', 'G1 Z-5', 'G1 Y10'], 3, h)).toBeUndefined();
    const hit = jawCollision(['G0 X8 Y-10 Z5', 'G1 Z-7', 'G1 Y10'], 3, h)!;
    expect(hit.z).toBeLessThan(-6);
    // inside the clamp faces, at any depth, is fine (tool edge exactly on the face is allowed)
    expect(jawCollision(['G0 X0 Y-20 Z5', 'G1 Z-9', 'G1 X2 Y20'], 3, h)).toBeUndefined();
    // a full circle G2 around the part at depth crosses both jaws
    expect(jawCollision(['G0 X10 Y0 Z5', 'G1 Z-8', 'G2 X10 Y0 I-10 J0'], 1, h)).toBeDefined();
    // with a 20 mm jaw width, cutting beyond its end is fine
    const narrow = {...h, jaws: h.jaws.map(j => ({...j, halfWidthMm: 10}))};
    expect(jawCollision(['G0 X8 Y20 Z5', 'G1 Z-8', 'G1 Y30'], 3, narrow)).toBeUndefined();
    expect(jawCollision(['G0 X8 Y20 Z5', 'G1 Z-8', 'G1 Y0'], 3, narrow)).toBeDefined();
    // canned drill cycles plunge at their XY
    expect(jawCollision(['G0 X20 Y0 Z5', 'G81 X20 Y0 Z-8 R2 F100'], 1, h)).toBeDefined();
    expect(jawsMessage('Setup 2')).toBe('Toolpath enters the vise jaws in Setup 2');
  });

  test('[E147] [R208] [M29] native generation refuses a contour cutting into a jaw; one above the jaw top passes', async () => {
    const held = withHolding({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5});
    if (!held.ok) throw new Error(held.error);
    const run = async (depthMm?: number) => {
      const p = setPlan(held.plan, {
        operations: [{
          type: 'contour', name: 'Outline', toolNumber: 1, side: 'outside', faceIds: walls(), stepdownMm: 2,
          spindleRpm: 12000, feedMmPerMin: 600, ...(depthMm != undefined ? {depthMm} : {}),
        }],
      }, env());
      if (!p.ok) throw new Error(p.error);
      return generateContourGCode(p.plan, cube, new Uint8Array());
    };
    const deep = await run();
    expect(deep.ok).toBe(false);
    expect(deep.error).toBe('Outline: Toolpath enters the vise jaws in Setup 1');
    expect(deep.operations.find(o => o.name == 'Outline')).toMatchObject({status: 'error', message: 'Toolpath enters the vise jaws in Setup 1'});
    // the jaw top is Z-5 (5 mm above the stock bottom at Z-10): a 4 mm deep contour clears it
    const shallow = await run(4);
    expect(shallow.error).toBeUndefined();
    expect(shallow.ok).toBe(true);
    // without the vise the deep contour generates
    const free = setSetup(held.plan, {name: 'Setup 1', holding: {kind: 'none'}}, env());
    if (!free.ok) throw new Error(free.error);
    const p = setPlan(free.plan, {operations: [{type: 'contour', name: 'Outline', toolNumber: 1, side: 'outside', faceIds: walls(), stepdownMm: 2, spindleRpm: 12000, feedMmPerMin: 600}]}, env());
    if (!p.ok) throw new Error(p.error);
    expect((await generateContourGCode(p.plan, cube, new Uint8Array())).ok).toBe(true);
  }, 30_000);

  test('[E215] [R191] [R207] [R120] Kurt 4" and Kurt 6" vise presets: specs, header text, max opening, fixture geometry, keep-out and persistence', () => {
    expect(VISE_PRESETS['kurt-4']).toMatchObject({jawWidthMm: 101.6, jawDepthMm: 15.88, plateHeightMm: 31.75, bodyHeightMm: 73, maxOpeningMm: 115});
    expect(VISE_PRESETS['kurt-6']).toMatchObject({jawWidthMm: 152.4, jawDepthMm: 18.4, plateHeightMm: 44.45, bodyHeightMm: 88, maxOpeningMm: 228});

    const k4 = withHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5});
    expect(k4.ok).toBe(true);
    if (!k4.ok) return;
    expect(describeHolding(k4.plan.setups[0].holding)).toBe('Kurt 4" vise on stock \u2212Y/+Y, jaws 5 mm');
    expect(describeHolding({kind: 'vise', preset: 'kurt-6', clampFaces: [faceMX, faceX], jawHeightMm: 6})).toBe(`Kurt 6" vise on faces #${faceMX}/#${faceX}, jaws 6 mm`);
    expect(describeHolding({kind: 'vise', preset: 'custom', clampFaces: ['stock:-X', 'stock:+X'], jawHeightMm: 4})).toBe('Vise on stock \u2212X/+X, jaws 4 mm');

    // Kurt 4" payload gets preset jaw width automatically when jawWidthMm omitted
    const ev4 = evaluateSetup(k4.plan.setups[0], cube, k4.plan.stock);
    const p4 = holdingPayload(k4.plan.setups[0], cube, ev4, ev4.workStockBounds.min[2])!;
    expect(p4.fixtureKind).toBe('vise');
    expect(p4.jaws[0].halfWidthMm).toBeCloseTo(101.6 / 2, 4);

    // Kurt 4" 3D fixture includes steel jaw plates, Kurt housings, vise bed, and parallel bars (5 < 31.75 mm)
    const fig = fixtureGeometryModel(k4.plan.setups[0], cube, ev4)!;
    expect(fig.kind).toBe('vise');
    if (fig.kind == 'vise') {
      expect(fig.parts.filter(p => p.role == 'jaw')).toHaveLength(2);
      expect(fig.parts.filter(p => p.role == 'housing')).toHaveLength(2);
      expect(fig.parts.filter(p => p.role == 'bed')).toHaveLength(1);
      expect(fig.parts.filter(p => p.role == 'parallel')).toHaveLength(2);
    }

    // Rejects invalid preset and opening exceeding maxOpeningMm
    const badPreset = withHolding({kind: 'vise', preset: 'kurt-8', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5});
    expect(badPreset.ok).toBe(false);
    const widePlan = {...emptyPlan(cube), stock: {...emptyPlan(cube).stock, mode: 'fixed' as const, lengthMm: 50, widthMm: 130, heightMm: 10}};
    const tooWide4 = withHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5}, widePlan);
    expect(tooWide4.ok ? '' : tooWide4.error).toMatch(/exceeds Kurt 4" vise max opening/);
    const fits6 = withHolding({kind: 'vise', preset: 'kurt-6', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5}, widePlan);
    expect(fits6.ok).toBe(true);

    // Persistence round-trip keeps preset
    const stored = JSON.parse(JSON.stringify(k4.plan));
    expect(sanitizeStoredPlan(stored, 'Setup 1', cube)!.plan.setups[0].holding).toEqual(k4.plan.setups[0].holding);
  });

  test('[E215] [R191] [R207] [R208] [M57] 3-jaw and 4-jaw chucks: validation, header text, keep-out payload, collision and persistence', async () => {
    const c3 = withHolding({kind: 'chuck', jawCount: 3, chuckDiameterMm: 100, jawHeightMm: 5});
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;
    expect(describeHolding(c3.plan.setups[0].holding)).toBe('3-jaw \u00d8100 mm chuck, jaws 5 mm');
    expect(describeHolding({kind: 'chuck', jawCount: 4, chuckDiameterMm: 125, jawHeightMm: 8})).toBe('4-jaw \u00d8125 mm chuck, jaws 8 mm');

    // Validation errors: bad jawCount, grip >= chuck diameter, jawHeight >= partHeight
    expect(withHolding({kind: 'chuck', jawCount: 5, chuckDiameterMm: 100, jawHeightMm: 5}).ok).toBe(false);
    const tooSmall = withHolding({kind: 'chuck', jawCount: 3, chuckDiameterMm: 12, jawHeightMm: 5});
    expect(tooSmall.ok ? '' : tooSmall.error).toMatch(/smaller than chuck diameter/);
    const tooTall = withHolding({kind: 'chuck', jawCount: 4, chuckDiameterMm: 100, jawHeightMm: 10});
    expect(tooTall.ok ? '' : tooTall.error).toMatch(/less than the part's height/);

    // Payload has 3 radial jaws with outerDepthMm and a cylindrical chuckBody below stockBottomZ
    const ev3 = evaluateSetup(c3.plan.setups[0], cube, c3.plan.stock);
    const payload = holdingPayload(c3.plan.setups[0], cube, ev3, ev3.workStockBounds.min[2])!;
    expect(payload.fixtureKind).toBe('chuck');
    expect(payload.jaws).toHaveLength(3);
    expect(payload.jaws[0].outerDepthMm).toBeGreaterThan(0);
    expect(payload.chuckBody).toEqual({center: [0, 0], radius: 50, topZ: -10});

    // Cutter hitting a radial chuck jaw at 0° (+X) below jawTopZ (-5) is caught; far outside chuck OD (>50+r) clears
    expect(jawCollision(['G0 X25 Y0 Z5', 'G1 Z-7', 'G1 X30'], 3, payload)).toMatchObject({kind: 'tool'});
    expect(jawCollision(['G0 X60 Y0 Z5', 'G1 Z-7', 'G1 Y10'], 3, payload)).toBeUndefined();
    // Cutter plunging into chuck body below stockBottomZ (-10) between jaws (e.g. at 60°) is caught
    expect(jawCollision(['G0 X15 Y26 Z5', 'G1 Z-12'], 3, payload)).toMatchObject({kind: 'tool'});
    expect(jawCollision(['G0 X15 Y26 Z5', 'G1 Z-9'], 3, payload)).toBeUndefined();
    expect(jawsMessage('Setup 1', 'chuck')).toBe('Toolpath enters the chuck in Setup 1');

    // Native generation refuses a deep contour entering the 4-jaw chuck jaws with [M57]
    const c4 = withHolding({kind: 'chuck', jawCount: 4, chuckDiameterMm: 100, jawHeightMm: 5});
    if (!c4.ok) throw new Error(c4.error);
    const pDeep = setPlan(c4.plan, {
      operations: [{
        type: 'contour', name: 'Outline', toolNumber: 1, side: 'outside', faceIds: walls(), stepdownMm: 2,
        spindleRpm: 12000, feedMmPerMin: 600,
      }],
    }, env());
    if (!pDeep.ok) throw new Error(pDeep.error);
    const deepRes = await generateContourGCode(pDeep.plan, cube, new Uint8Array());
    expect(deepRes.ok).toBe(false);
    expect(deepRes.error).toBe('Outline: Toolpath enters the chuck in Setup 1');

    // Persistence round-trip keeps chuck holding
    const stored = JSON.parse(JSON.stringify(c4.plan));
    expect(sanitizeStoredPlan(stored, 'Setup 1', cube)!.plan.setups[0].holding).toEqual(c4.plan.setups[0].holding);
    expect(fixtureGeometryModel(c4.plan.setups[0], cube, evaluateSetup(c4.plan.setups[0], cube, c4.plan.stock))?.kind).toBe('chuck');
  }, 30_000);

  test('[E240] [E241] [R282] [R191] the posted program gives the stock corner and the vise or chuck as (FIXTURE …) comments', async () => {
    const post = async (holding: unknown) => {
      const held = withHolding(holding);
      if (!held.ok) throw new Error(held.error);
      const p = setPlan(held.plan, {
        operations: [{
          type: 'contour', name: 'Outline', toolNumber: 1, side: 'outside', faceIds: walls(), stepdownMm: 2, depthMm: 4,
          spindleRpm: 12000, feedMmPerMin: 600,
        }],
      }, env());
      if (!p.ok) throw new Error(p.error);
      const out = await generateContourGCode(p.plan, cube, new Uint8Array());
      expect(out.error).toBeUndefined();
      const lines = out.gcode.split('\n');
      const first = lines.findIndex(l => !l.startsWith('('));
      // the request's fixture is what CAM draws: redrawn from the comments within the posted 0.001 mm
      const setup = buildContourRequests(p.plan, cube, new Uint8Array());
      return {head: lines.slice(0, first), next: lines[first], fixture: setup.ok ? setup.requests[0].setup.fixture : undefined, gcode: out.gcode};
    };
    const STOCK = '(STOCK L=10.000 W=10.000 H=10.000 X=-5.000 Y=-5.000 Z=-10.000)';

    const kurt = await post({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5});
    expect(kurt.head).toEqual([
      STOCK,
      '(FIXTURE VISE Z=-10.000 H=5.000 PRESET=KURT-4)',
      '(FIXTURE JAW X=0.000 Y=-5.000 A=270.000 W=101.600 T=15.880)',
      '(FIXTURE JAW X=0.000 Y=5.000 A=90.000 W=101.600 T=15.880)',
    ]);
    expect(kurt.next).toMatch(/^G0 G5\d G17 G21 G40 G90 G94$/);

    const chuck = await post({kind: 'chuck', jawCount: 3, chuckDiameterMm: 100, jawHeightMm: 5});
    expect(chuck.head).toEqual([
      STOCK,
      '(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000)',
      '(FIXTURE JAW X=7.071 Y=0.000 A=0.000 W=16.000 T=42.929)',
      '(FIXTURE JAW X=-3.536 Y=6.124 A=120.000 W=16.000 T=42.929)',
      '(FIXTURE JAW X=-3.536 Y=-6.124 A=240.000 W=16.000 T=42.929)',
    ]);

    // a custom vise without a jaw width: blocks 10 mm wider than the stock, default 10 mm thick
    const custom = await post({kind: 'vise', clampFaces: [faceMX, faceX], jawHeightMm: 5});
    expect(custom.head.slice(1)).toEqual([
      '(FIXTURE VISE Z=-10.000 H=5.000)',
      '(FIXTURE JAW X=-5.000 Y=0.000 A=180.000 W=20.000 T=10.000)',
      '(FIXTURE JAW X=5.000 Y=0.000 A=0.000 W=20.000 T=10.000)',
    ]);
    // no vise or chuck: no fixture comment
    expect((await post({kind: 'other', note: 'double-sided tape'})).head).toEqual([STOCK]);

    // the Program tab reads back what CAM draws ([R280], [R281])
    for (const p of [kurt, chuck, custom]) {
      const parsed = buildModel(p.gcode, new Coordinate(0, 0, 0)).fixture!;
      const drawn = fixtureGeometryWork(p.fixture!)!, redrawn = fixtureGeometryWork(parsed)!;
      const corners = (g: any) => (g.kind == 'chuck' ? g.jaws : g.parts).flatMap((q: any) => q.corners).flat() as number[];
      expect(redrawn.kind).toBe(drawn.kind);
      const a = corners(redrawn), b = corners(drawn);
      expect(a).toHaveLength(b.length);
      a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(2e-3));
    }
  }, 30_000);

  test('[E216] [R191] [R207] [R120] lateral jaw placement (jawOffsetMm): tangent, validation, header text, shifted keep-out/3D geometry, storage & agent round-trip', () => {
    // Canonical jawTangent: +X for ±Y jaws, +Y for ±X jaws
    expect(jawTangent({normal: [0, 1]})).toEqual([1, 0]);
    expect(jawTangent({normal: [0, -1]})).toEqual([1, 0]);
    expect(jawTangent({normal: [1, 0]})).toEqual([0, 1]);
    expect(jawTangent({normal: [-1, 0]})).toEqual([0, 1]);

    // Requires jaw width or Kurt preset when non-zero
    const noWidth = withHolding({kind: 'vise', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: 10});
    expect(noWidth.ok ? '' : noWidth.error).toMatch(/jawOffsetMm requires a jaw width/);

    // Zero offset is omitted cleanly even without a jaw width
    const zeroOff = withHolding({kind: 'vise', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: 0});
    expect(zeroOff.ok).toBe(true);
    if (zeroOff.ok) expect((zeroOff.plan.setups[0].holding as any).jawOffsetMm).toBeUndefined();

    // Non-finite offset refused
    expect(withHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: NaN}).ok).toBe(false);

    // 10 mm cube in Kurt 4" (101.6 mm jaws): minOverlap = min(5, 5) = 5 mm -> maxOffset = (101.6 + 10)/2 - 5 = 50.8 mm
    const tooFar = withHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: 52});
    expect(tooFar.ok ? '' : tooFar.error).toMatch(/exceeds the jaw overlap limit/);
    const tooFarNeg = withHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: -52});
    expect(tooFarNeg.ok ? '' : tooFarNeg.error).toMatch(/exceeds the jaw overlap limit/);

    // Valid offset (+35 mm) succeeds, appears in describeHolding, get_setups, keep-out payload, 3D geometry & storage
    const shifted = withHolding({kind: 'vise', preset: 'kurt-6', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: 35});
    expect(shifted.ok).toBe(true);
    if (!shifted.ok) return;
    expect(describeHolding(shifted.plan.setups[0].holding)).toBe('Kurt 6" vise on stock \u2212Y/+Y, jaws 5 mm, offset +35 mm');
    expect(describeHolding({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: -20})).toBe(
      'Kurt 4" vise on stock \u2212Y/+Y, jaws 5 mm, offset \u221220 mm',
    );
    expect(describeHolding({kind: 'vise', preset: 'kurt-6', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 25.4, jawOffsetMm: 25.4}, true)).toBe(
      'Kurt 6" vise on stock \u2212Y/+Y, jaws 1 in, offset +1 in',
    );

    const agentSetup = setupsForAgent(shifted.plan, cube).setups[0] as any;
    expect(agentSetup.holding).toMatchObject({jawOffsetMm: 35});

    // Keep-out jaws and 3D fixture both shift by -35 mm along +X (centered at X = -35, span [-111.2, +41.2])
    const setup = shifted.plan.setups[0];
    const ev = evaluateSetup(setup, cube, shifted.plan.stock);
    const payload = holdingPayload(setup, cube, ev, ev.workStockBounds.min[2])!;
    for (const j of payload.jaws) {
      expect(j.point[0]).toBeCloseTo(-35, 6);
      expect(j.halfWidthMm).toBeCloseTo(152.4 / 2, 6);
    }
    const fig = fixtureGeometryModel(setup, cube, ev)!;
    expect(fig.kind).toBe('vise');
    if (fig.kind == 'vise') {
      const jawParts = fig.parts.filter(p => p.role == 'jaw');
      for (const p of jawParts) {
        const xs = p.corners.map(c => ev.modelToWork(c)[0]);
        expect(Math.min(...xs)).toBeCloseTo(-35 - 76.2, 4);
        expect(Math.max(...xs)).toBeCloseTo(-35 + 76.2, 4);
      }
      const parallels = fig.parts.filter(p => p.role == 'parallel');
      expect(parallels).toHaveLength(2);
      for (const p of parallels) {
        const xs = p.corners.map(c => ev.modelToWork(c)[0]);
        expect(Math.min(...xs)).toBeGreaterThanOrEqual(-35 - 76.2 - 1e-3);
        expect(Math.max(...xs)).toBeLessThanOrEqual(-35 + 76.2 + 1e-3);
      }
    }
    const boxes = jawBoxesModel(setup, cube, ev)!;
    for (const box of boxes) {
      const xs = box.map(c => ev.modelToWork(c)[0]);
      expect(Math.min(...xs)).toBeCloseTo(-35 - 76.2, 4);
      expect(Math.max(...xs)).toBeCloseTo(-35 + 76.2, 4);
    }

    // Storage round-trip preserves jawOffsetMm (and drops 0 / non-finite)
    const stored = JSON.parse(JSON.stringify(shifted.plan));
    expect(sanitizeStoredPlan(stored, 'Setup 1', cube)!.plan.setups[0].holding).toEqual(setup.holding);
    const storedZero = JSON.parse(JSON.stringify(shifted.plan));
    storedZero.setups[0].holding.jawOffsetMm = 0;
    expect((sanitizeStoredPlan(storedZero, 'Setup 1', cube)!.plan.setups[0].holding as any).jawOffsetMm).toBeUndefined();
  });
});

describe('[R313] [R314] setups use the fixture library', () => {
  beforeEach(() => setFixturesForTests());
  afterAll(() => setFixturesForTests());

  /** The posted `(FIXTURE …)` lines of a setup's holding. */
  const posted = (plan: MachiningPlan) => {
    const s = plan.setups[0];
    const ev = evaluateSetup(s, cube, plan.stock);
    const spec = specOf(s, cube, ev);
    return {lines: fixtureComment({fixture: spec} as any), spec, payload: holdingPayload(s, cube, ev, ev.workStockBounds.min[2])};
  };
  const held = (holding: unknown) => {
    const r = withHolding(holding);
    if (!r.ok) throw new Error(r.error);
    return r.plan;
  };

  test('[E305] [R313] [R282] the library wins over the snapshot; a deleted fixture keeps its snapshot, not in library', async () => {
    const legacy = JSON.parse(JSON.stringify(held({kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5})));
    legacy.setups[0].holding = {kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5};
    const plan = sanitizeStoredPlan(legacy, 'Setup 1', cube)!.plan;
    expect(plan.setups[0].holding).toMatchObject({fixtureId: 'kurt-4'});
    expect(posted(plan).lines).toEqual([
      '(FIXTURE VISE Z=-10.000 H=5.000 PRESET=KURT-4)',
      '(FIXTURE JAW X=0.000 Y=-5.000 A=270.000 W=101.600 T=15.880)',
      '(FIXTURE JAW X=0.000 Y=5.000 A=90.000 W=101.600 T=15.880)',
    ]);
    // editing the library entry updates the setup (on load and on library change)
    await saveFixture({...getFixture('kurt-4')!, jawWidthMm: 120});
    const synced = {...plan, setups: [{...plan.setups[0], holding: syncHoldingWithLibrary(plan.setups[0].holding!, getFixture)}]};
    expect(describeHolding(synced.setups[0].holding)).toBe('Kurt 4" vise on stock \u2212Y/+Y, jaws 5 mm');
    const p = posted(synced);
    expect(p.lines[0]).toBe('(FIXTURE VISE Z=-10.000 H=5.000 STYLE=KURT JH=31.750 BH=73.000 HD=38.000 BW=109.600 FW=135.904 FH=8.250)');
    expect(p.lines[1]).toContain('W=120.000');
    expect(p.payload!.jaws[0].halfWidthMm).toBe(60);
    const reloaded = sanitizeStoredPlan(JSON.parse(JSON.stringify(plan)), 'Setup 1', cube)!.plan;
    expect((reloaded.setups[0].holding as any).fixture.jawWidthMm).toBe(120);
    // deleted: the snapshot stays (120 mm jaws), no longer in the library
    await deleteFixture('kurt-4');
    const h = syncHoldingWithLibrary(synced.setups[0].holding!, getFixture);
    expect((h as any).fixture.jawWidthMm).toBe(120);
    expect(holdingInLibrary(h, getFixture)).toBe(false);
    const again = sanitizeStoredPlan(JSON.parse(JSON.stringify(synced)), 'Setup 1', cube)!.plan;
    expect((again.setups[0].holding as any)).toMatchObject({fixtureId: 'kurt-4', fixture: {jawWidthMm: 120}});
  });

  test('[E306] [R313] legacy chucks migrate to the 100 mm library chucks or a snapshot with identical geometry', () => {
    const h = sanitizeStoredHolding({kind: 'chuck', jawCount: 3, chuckDiameterMm: 100, jawWidthMm: 16, jawHeightMm: 5}, cube, getFixture)!;
    expect(h).toEqual({kind: 'chuck', fixtureId: '3-jaw-100mm', fixture: {kind: 'chuck', name: '3-jaw 100mm', jawCount: 3,
      bodyDiameterMm: 100, bodyHeightMm: 45, jawWidthMm: 16, jawSteps: 2}, jawHeightMm: 5});
    const plan = {...emptyPlan(cube), setups: [{...emptyPlan(cube).setups[0], holding: h}]};
    expect(posted(plan).lines).toEqual([
      '(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000)',
      '(FIXTURE JAW X=7.071 Y=0.000 A=0.000 W=16.000 T=42.929)',
      '(FIXTURE JAW X=-3.536 Y=6.124 A=120.000 W=16.000 T=42.929)',
      '(FIXTURE JAW X=-3.536 Y=-6.124 A=240.000 W=16.000 T=42.929)',
    ]);
    const big = sanitizeStoredHolding({kind: 'chuck', jawCount: 3, chuckDiameterMm: 125, jawHeightMm: 5}, cube, getFixture)!;
    expect(big).toMatchObject({fixture: {name: '3-jaw \u00d8125 mm', bodyDiameterMm: 125, jawWidthMm: 20, bodyHeightMm: 56.25, jawSteps: 2}});
    expect(big).not.toHaveProperty('fixtureId');
    expect(holdingInLibrary(big, getFixture)).toBe(false);
  });

  test('[E303] [R282] [R280] [R281] plain vises and chucks with set jaw height or steps post their body; the Program tab reads it back', async () => {
    const plain = {...getFixture('kurt-4')!, id: 'plain-4', name: 'Plain 4', style: 'plain' as const};
    await saveFixture(plain);
    const vise = posted(held({kind: 'vise', fixture: 'plain-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5}));
    expect(vise.lines).toEqual([
      '(FIXTURE VISE Z=-10.000 H=5.000 STYLE=PLAIN JH=31.750 BH=73.000 HD=38.000 BW=109.600 FW=135.904 FH=8.250)',
      '(FIXTURE JAW X=0.000 Y=-5.000 A=270.000 W=101.600 T=15.880)',
      '(FIXTURE JAW X=0.000 Y=5.000 A=90.000 W=101.600 T=15.880)',
    ]);
    await saveFixture({...getFixture('3-jaw-100mm')!, id: 'tall', name: 'Tall jaws', jawHeightMm: 8, jawSteps: 1} as any);
    const chuck = posted(held({kind: 'chuck', fixture: 'Tall jaws', jawHeightMm: 5}));
    expect(chuck.lines[0]).toBe('(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000 JZ=-13.000 STEPS=1)');
    expect(chuck.payload!.chuckBody!.topZ).toBeCloseTo(-13, 9);
    await saveFixture({...getFixture('tall')!, jawHeightMm: 3} as any);
    expect(posted(held({kind: 'chuck', fixture: 'tall', jawHeightMm: 5})).lines[0]).toBe('(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000 STEPS=1)');
    // read back by the Program tab and drawn the same
    for (const p of [vise, chuck]) {
      const parsed = buildModel(['(STOCK L=10 W=10 H=10 X=-5 Y=-5 Z=-10)', ...p.lines, 'G0 X0 Y0'].join('\n'), new Coordinate(0, 0, 0)).fixture!;
      const drawn = fixtureGeometryWork(p.spec!)!, redrawn = fixtureGeometryWork(parsed)!;
      expect(redrawn).toMatchObject({kind: drawn.kind, ...(drawn.kind == 'vise' ? {style: drawn.style} : {bodyHeightMm: drawn.bodyHeightMm})});
      const corners = (g: any) => (g.kind == 'chuck' ? g.jaws : g.parts).flatMap((q: any) => q.corners).flat() as number[];
      const a = corners(redrawn), b = corners(drawn);
      expect(a).toHaveLength(b.length);
      a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(2e-3));
    }
    // 1 step: one block per jaw, from the chuck face
    const g = fixtureGeometryWork(chuck.spec!) as any;
    expect(g.jaws).toHaveLength(3);
    expect(Math.min(...g.jaws[0].corners.map((c: number[]) => c[2]))).toBeCloseTo(-13, 6);
  });

  test('[E307] [R314] set_setup holding.fixture by ID or name; unknown or wrong-kind fixtures are refused', () => {
    const ok = withHolding({kind: 'vise', fixture: 'kurt 6"', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 4});
    expect(ok.ok && ok.plan.setups[0].holding).toMatchObject({fixtureId: 'kurt-6', fixture: {name: 'Kurt 6"'}});
    const wrong = withHolding({kind: 'vise', fixture: '3-jaw-100mm', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 4});
    expect(!wrong.ok && wrong.error).toBe('Fixture "3-jaw 100mm" is a chuck, not a vise.');
    const unknown = withHolding({kind: 'chuck', fixture: 'nope', jawHeightMm: 4});
    expect(!unknown.ok && unknown.error).toBe('Unknown fixture "nope". Call list_fixtures for the library.');
    if (!ok.ok) return;
    const agent = setupsForAgent(ok.plan, cube) as any;
    expect((agent.setups ?? agent)[0].holding).toMatchObject({fixtureId: 'kurt-6', fixture: 'Kurt 6"', inLibrary: true, maxOpeningMm: 228});
  });
});

