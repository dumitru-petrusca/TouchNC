import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {addOperation, emptyPlan, PlanEnvironment, setSetup, setStock} from './machiningPlan';
import {evaluateSetup} from './camSetup';
import {
  clearLastCamSession, loadLastCamSession, sanitizeStoredPlan, saveLastCamSession, stepFingerprint,
} from './camStorage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED_BYTES = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
let roundedModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const raw = occt.ReadStepFile(ROUNDED_BYTES, {linearUnit: 'millimeter'});
  roundedModel = buildStepModel(raw, 'rounded-cube.step', 'local');
});

beforeEach(() => {
  localStorage.clear();
  delete (window as any).touchncCam;
});

const env = (): PlanEnvironment => ({
  model: roundedModel,
  toolName: n => n == 1 ? '3mm flat 2FL' : undefined,
  toolType: () => 'FLAT',
});

describe('CAM plan sanitization and session persistence (camStorage.ts)', () => {
  test('[E58] [E121] [R120] [R110] fingerprints STEP bytes and sanitizes stored plans with setups, stock and operations', () => {
    const fp1 = stepFingerprint(ROUNDED_BYTES);
    const fp2 = stepFingerprint(new Uint8Array(ROUNDED_BYTES));
    expect(fp1).toBe(fp2);
    const modified = new Uint8Array(ROUNDED_BYTES);
    modified[modified.length - 1] ^= 0xff;
    expect(stepFingerprint(modified)).not.toBe(fp1);

    // Build a plan with a tube setup, second setup, and an operation
    const s1 = setStock(emptyPlan(roundedModel), {shape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15}, env());
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s2 = setSetup(s1.plan, {name: 'Setup 2', upFaceId: 4}, env());
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const op = addOperation(s2.plan, {
      type: 'contour', name: 'Outer contour', setup: 'Setup 1', toolNumber: 1, faceIds: [6], edgeIds: [1, 2],
      side: 'outside', cutDirection: 'climb', depthMm: 10, stepdownMm: 2,
    }, env());
    expect(op.ok).toBe(true);
    if (!op.ok) return;

    const restored = sanitizeStoredPlan(JSON.parse(JSON.stringify(op.plan)), 'Setup 2', roundedModel);
    expect(restored).toBeDefined();
    expect(restored!.activeSetupName).toBe('Setup 2');
    expect(restored!.plan.setups).toHaveLength(2);
    expect(restored!.plan.stock).toMatchObject({shape: 'tube', axis: '+Z', diameterMm: 40, innerDiameterMm: 20, heightMm: 15});
    expect(restored!.plan.setups[1]).toMatchObject({up: {kind: 'face', faceId: 4}});
    expect(restored!.plan.setups.some(s => 'wcs' in s)).toBe(false);  // every setup uses G54 ([D18])

    // [E121] a stored work offset (`wcs`, plans saved before [D18]) is ignored; at most six setups load
    const raw = JSON.parse(JSON.stringify(op.plan));
    raw.setups[0].wcs = 'G58';
    raw.setups[1].wcs = 'G56';
    for (let n = 3; n <= 8; n++) raw.setups.push({...raw.setups[0], name: `Setup ${n}`});
    const legacy = sanitizeStoredPlan(raw, 'Setup 1', roundedModel)!;
    expect(legacy.plan.setups.map(s => s.name)).toEqual(['Setup 1', 'Setup 2', 'Setup 3', 'Setup 4', 'Setup 5', 'Setup 6']);
    expect(legacy.plan.setups.some(s => 'wcs' in s)).toBe(false);
    expect(restored!.plan.operations).toHaveLength(1);
    expect(restored!.plan.operations[0]).toMatchObject({
      name: 'Outer contour', type: 'contour', faceIds: [6], edgeIds: [1, 2], side: 'outside', depthMm: 10,
    });
  });

  test('[R120] sanitizes out-of-range IDs, corner origin on tube stock, and invalid payloads', () => {
    expect(sanitizeStoredPlan(null, 'Setup 1', roundedModel)).toBeUndefined();
    expect(sanitizeStoredPlan({setups: [], operations: []}, 'Setup 1', roundedModel)).toBeUndefined();

    const clean = sanitizeStoredPlan({
      name: 'Test',
      nextId: 1,
      setups: [{
        name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
        stock: {shape: 'tube', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
        originXY: 'front-left', originZ: 'stock-top',
      }],
      operations: [{
        id: 5, name: 'Cut', type: 'contour', setup: 'Setup 1',
        tool: {number: 1, description: '3mm flat', diameterMm: 3, missing: false},
        faceIds: [6, 999, -1], edgeIds: [1, 9999],
      }],
    }, 'Missing Setup', roundedModel);
    expect(clean).toBeDefined();
    expect(clean!.activeSetupName).toBe('Setup 1');
    expect(clean!.plan.setups[0].originXY).toBe('centre');
    expect(clean!.plan.operations[0].faceIds).toEqual([6]);
    expect(clean!.plan.operations[0].edgeIds).toEqual([1]);
    expect(clean!.plan.nextId).toBe(6);
  });

  test('[E123] [R180] [R120] stored setup tilt: kept when valid, old plans and invalid tilts load untilted', () => {
    const setup = (extra: Record<string, unknown>) => ({
      name: 'Setup 1', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
      stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
      originXY: 'centre', originZ: 'stock-top', ...extra,
    });
    const load = (extra: Record<string, unknown>) =>
      sanitizeStoredPlan({name: 'T', nextId: 1, setups: [setup(extra)], operations: []}, 'Setup 1', roundedModel)!.plan.setups[0];
    expect(load({tilt: {axis: 'Y', deg: 10}}).tilt).toEqual({axis: 'Y', deg: 10});
    expect(load({tilt: {axis: 'X', deg: -45}}).tilt).toEqual({axis: 'X', deg: -45});
    expect(load({tilt: {axis: 'X', deg: 12.25}}).tilt).toEqual({axis: 'X', deg: 12.25});
    expect(load({}).tilt).toBeUndefined();  // plan saved before tilt existed
    for (const tilt of [{axis: 'Y', deg: 46}, {axis: 'Z', deg: 10}, {axis: 'Y', deg: 'ten'}, {axis: 'Y', deg: NaN}, 'Y10']) {
      expect(load({tilt}).tilt).toBeUndefined();
    }
  });

  test('[R197] [R188] plans saved with per-setup stock load with Setup 1\'s stock as the shared stock; others are dropped', () => {
    const legacySetup = (name: string, extra: Record<string, unknown>) => ({
      name, up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0, originXY: 'front-left', originZ: 'stock-top', ...extra,
    });
    const load = (setups: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
      sanitizeStoredPlan({name: 'Old', nextId: 3, setups, operations: [
        {id: 1, name: 'Face', type: 'face', setup: 'Setup 1', tool: {number: 1, description: '3mm flat', missing: false}, faceIds: [6]},
        {id: 2, name: 'Back', type: 'face', setup: 'Setup 2', tool: {number: 1, description: '3mm flat', missing: false}, faceIds: [4]},
      ], ...extra}, 'Setup 2', roundedModel)!;

    // two setups with different stocks: Setup 1's fixed box (rotated 90°: length and width swap into model axes)
    const two = load([
      legacySetup('Setup 1', {rotationDeg: 90, stock: {shape: 'box', mode: 'fixed', lengthMm: 30, widthMm: 20, heightMm: 15,
        marginSideMm: 1, marginTopMm: 2, marginBottomMm: 0}}),
      legacySetup('Setup 2', {up: {kind: 'axis', axis: '-Z'}, wcs: 'G55', originXY: 'back-right',
        stock: {shape: 'cylinder', mode: 'auto', marginSideMm: 5, marginTopMm: 5, marginBottomMm: 5}}),
    ], {stock: '6061 saw-cut bar'});
    expect(two.plan.stock).toEqual({shape: 'box', mode: 'fixed', axis: '+Z', lengthMm: 20, widthMm: 30, heightMm: 15,
      marginSideMm: 1, marginTopMm: 2, marginBottomMm: 0});
    expect(two.plan.stockNote).toBe('6061 saw-cut bar');
    expect(two.plan.setups.map(s => [s.name, s.originXY, s.up])).toEqual([
      ['Setup 1', 'front-left', {kind: 'axis', axis: '+Z'}],
      ['Setup 2', 'back-right', {kind: 'axis', axis: '-Z'}],
    ]);
    expect(two.plan.setups.some(s => 'stock' in s || 'wcs' in s)).toBe(false);
    expect(two.plan.operations.map(o => o.setup)).toEqual(['Setup 1', 'Setup 2']);
    expect(two.activeSetupName).toBe('Setup 2');
    // Setup 1 sees the same stock as before: 30 x 20 x 15 in its rotated frame
    const ev1 = evaluateSetup(two.plan.setups[0], roundedModel, two.plan.stock);
    expect(ev1.stockSize).toEqual([30, 20, 15]);
    // Setup 2 places that same stock turned over: same size, and its stock top is the old stock bottom
    const ev2 = evaluateSetup(two.plan.setups[1], roundedModel, two.plan.stock);
    expect(ev2.stockSize).toEqual([20, 30, 15]);

    // a face-up or tilted Setup 1 falls back to auto stock with its margins, along the nearest model axis
    const faceUp = load([legacySetup('Setup 1', {up: {kind: 'face', faceId: 4},
      stock: {shape: 'box', mode: 'fixed', lengthMm: 30, widthMm: 20, heightMm: 15, marginSideMm: 1, marginTopMm: 2, marginBottomMm: 3}})]);
    expect(faceUp.plan.stock).toEqual({shape: 'box', mode: 'auto', axis: '-Z', marginSideMm: 1, marginTopMm: 2, marginBottomMm: 3});
    const tilted = load([legacySetup('Setup 1', {tilt: {axis: 'Y', deg: 10},
      stock: {shape: 'cylinder', mode: 'fixed', diameterMm: 30, heightMm: 15, marginSideMm: 0, marginTopMm: 1, marginBottomMm: 0}})]);
    expect(tilted.plan.stock).toEqual({shape: 'cylinder', mode: 'auto', axis: '+Z', marginSideMm: 0, marginTopMm: 1, marginBottomMm: 0});
    expect(tilted.plan.setups[0].originXY).toBe('centre');

    // a +Y-up tube keeps its axis; a plan already saved with the shared stock loads it unchanged
    const tube = load([legacySetup('Setup 1', {up: {kind: 'axis', axis: '+Y'},
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 40, innerDiameterMm: 20, heightMm: 15, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0}})]);
    expect(tube.plan.stock).toMatchObject({shape: 'tube', axis: '+Y', diameterMm: 40, innerDiameterMm: 20});
    const saved = sanitizeStoredPlan(JSON.parse(JSON.stringify(tube.plan)), 'Setup 1', roundedModel)!;
    expect(saved.plan.stock).toEqual(tube.plan.stock);
  });

  test('[R120] delegates last-session STEP storage to Electron IPC bridge when available', async () => {
    let saved: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { saved = s; return true; }),
      loadSession: jest.fn(async () => saved),
      clearSession: jest.fn(async () => { saved = null; return true; }),
    };

    await saveLastCamSession({fileName: 'rounded-cube.step', source: 'local', bytes: ROUNDED_BYTES});
    expect((window as any).touchncCam.saveSession).toHaveBeenCalledTimes(1);

    const loaded = await loadLastCamSession();
    expect(loaded).toBeDefined();
    expect(loaded!.fileName).toBe('rounded-cube.step');
    expect(loaded!.bytes.byteLength).toBe(ROUNDED_BYTES.byteLength);

    await clearLastCamSession();
    expect(await loadLastCamSession()).toBeUndefined();
  });

  test('[R177] [R120] a Dropbox session keeps its source, path, rev and pending save', async () => {
    let saved: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { saved = s; return true; }),
      loadSession: jest.fn(async () => saved),
      clearSession: jest.fn(async () => { saved = null; return true; }),
    };
    await saveLastCamSession({fileName: 'Body.STEP', source: 'dropbox', sourcePath: '/CAM/Body.STEP', rev: '015a', pendingSave: true, bytes: ROUNDED_BYTES});
    expect(await loadLastCamSession()).toMatchObject({fileName: 'Body.STEP', source: 'dropbox', sourcePath: '/CAM/Body.STEP', rev: '015a', pendingSave: true});
    saved = {...saved, source: 'bogus', rev: 7};
    const other = await loadLastCamSession();
    expect(other!.source).toBe('local');
    expect(other!.rev).toBeUndefined();
  });

  test('[R120] [R243] the session copy keeps the plan file content, target, rev and last known content hash', async () => {
    let saved: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { saved = s; return true; }),
      loadSession: jest.fn(async () => saved),
      clearSession: jest.fn(async () => { saved = null; return true; }),
    };
    const plan = {planText: '{"format":"touchnc-plan"}\n', planPath: '/CAM/Body.touchnc', planRev: 'p3', planKnown: ''};
    await saveLastCamSession({fileName: 'Body.STEP', source: 'dropbox', sourcePath: '/CAM/Body.STEP', bytes: ROUNDED_BYTES, ...plan});
    expect(await loadLastCamSession()).toMatchObject(plan);
    saved = {...saved, planText: 5, planPath: '', planKnown: undefined};
    const other = (await loadLastCamSession())!;
    expect([other.planText, other.planPath, other.planKnown]).toEqual([undefined, undefined, undefined]);
    expect(other.planRev).toBe('p3');
  });

  test('[R246] stored references to review survive validation on operations and setups', () => {
    const op = addOperation(emptyPlan(roundedModel), {type: 'pocket', name: 'P', toolNumber: 1, faceIds: [6]}, env());
    if (!op.ok) throw new Error(op.error);
    const raw = JSON.parse(JSON.stringify(op.plan));
    raw.operations[0].unresolvedRefs = ['face #31', 7, ''];
    raw.setups[0].unresolvedRefs = ['origin face #12'];
    const restored = sanitizeStoredPlan(raw, 'Setup 1', roundedModel)!;
    expect(restored.plan.operations[0].unresolvedRefs).toEqual(['face #31']);
    expect(restored.plan.setups[0].unresolvedRefs).toEqual(['origin face #12']);
    expect(evaluateSetup(restored.plan.setups[0], roundedModel, restored.plan.stock).originRefError)
        .toBe('Origin face #12 not found in the updated model; set the origin references again.');
  });

  test('[R120] [R126] sanitizes operation verification tolerance', () => {
    const res = addOperation(emptyPlan(roundedModel), {type: 'pocket', name: 'P', toolNumber: 1, faceIds: [6], toleranceMm: 0.05}, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sanitizeStoredPlan(res.plan, 'Setup 1', roundedModel)!.plan.operations[0].toleranceMm).toBe(0.05);
    const raw = JSON.parse(JSON.stringify(res.plan));
    raw.operations[0].toleranceMm = 99;
    expect(sanitizeStoredPlan(raw, 'Setup 1', roundedModel)!.plan.operations[0].toleranceMm).toBeUndefined();
  });

  test('[R120] [R149] sanitizes drill peckDepthMm', () => {
    const res = addOperation(emptyPlan(roundedModel), {
      type: 'drill', name: 'Drill', toolDescription: '6mm drill', faceIds: [6], peckDepthMm: 3.5,
    }, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sanitizeStoredPlan(res.plan, 'Setup 1', roundedModel)!.plan.operations[0].peckDepthMm).toBe(3.5);
    const raw = JSON.parse(JSON.stringify(res.plan));
    raw.operations[0].peckDepthMm = 0;
    expect(sanitizeStoredPlan(raw, 'Setup 1', roundedModel)!.plan.operations[0].peckDepthMm).toBeUndefined();
  });

  test('[R230] [R120] sanitizes the drill start height startZ', () => {
    const res = addOperation(emptyPlan(roundedModel), {
      type: 'drill', name: 'Drill', toolDescription: '6mm drill', faceIds: [6], startZ: -5.7,
    }, env());
    if (!res.ok) throw new Error(res.error);
    expect(sanitizeStoredPlan(res.plan, 'Setup 1', roundedModel)!.plan.operations[0].startZ).toBe(-5.7);
    const raw = JSON.parse(JSON.stringify(res.plan));
    raw.operations[0].startZ = 'high';
    expect(sanitizeStoredPlan(raw, 'Setup 1', roundedModel)!.plan.operations[0].startZ).toBeUndefined();
  });
});
