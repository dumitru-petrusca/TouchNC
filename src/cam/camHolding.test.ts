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
import {describeHolding, holdingPayload, jawBoxesModel, SetupHolding} from './camHolding';
import {sanitizeStoredPlan} from './camStorage';
import {buildContourRequests, generateContourGCode} from './camGenerator';
import {jawCollision, jawsMessage} from './native/nativeJaws';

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
    expect(err({kind: 'clamp'})).toMatch(/"vise" or "other"/);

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
      return generateContourGCode(p.plan, cube, new Uint8Array(), undefined, {engine: 'native'});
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
    expect((await generateContourGCode(p.plan, cube, new Uint8Array(), undefined, {engine: 'native'})).ok).toBe(true);
  }, 30_000);
});
