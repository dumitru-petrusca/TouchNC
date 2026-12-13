import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {addOperation, emptyPlan, PlanEnvironment, setSetup} from './machiningPlan';
import {
  clearLastCamSession, deleteModelPlan, loadLastCamSession, loadModelPlan, MAX_SAVED_PLANS,
  PLANS_STORAGE_KEY, saveLastCamSession, saveModelPlan, stepFingerprint,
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

describe('CAM plan and session persistence (camStorage.ts)', () => {
  test('[E58] [R120] fingerprints STEP bytes and saves/restores/deletes plans per model', () => {
    const fp1 = stepFingerprint(ROUNDED_BYTES);
    const fp2 = stepFingerprint(new Uint8Array(ROUNDED_BYTES));
    expect(fp1).toBe(fp2);
    const modified = new Uint8Array(ROUNDED_BYTES);
    modified[modified.length - 1] ^= 0xff;
    expect(stepFingerprint(modified)).not.toBe(fp1);

    // Build a plan with a tube setup, second setup, and an operation
    const s1 = setSetup(emptyPlan(roundedModel), {
      name: 'Setup 1', stockShape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15,
    }, env());
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s2 = setSetup(s1.plan, {name: 'Setup 2', upFaceId: 4, wcs: 'G55'}, env());
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const op = addOperation(s2.plan, {
      type: 'contour', name: 'Outer contour', toolNumber: 1, faceIds: [6], edgeIds: [1, 2],
      side: 'outside', cutDirection: 'climb', depthMm: 10, stepdownMm: 2,
    }, env());
    expect(op.ok).toBe(true);
    if (!op.ok) return;

    saveModelPlan(fp1, 'rounded-cube.step', op.plan, 'Setup 2');
    const restored = loadModelPlan(fp1, roundedModel);
    expect(restored).toBeDefined();
    expect(restored!.activeSetupName).toBe('Setup 2');
    expect(restored!.plan.setups).toHaveLength(2);
    expect(restored!.plan.setups[0].stock).toMatchObject({shape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15});
    expect(restored!.plan.setups[1]).toMatchObject({wcs: 'G55', up: {kind: 'face', faceId: 4}});
    expect(restored!.plan.operations).toHaveLength(1);
    expect(restored!.plan.operations[0]).toMatchObject({
      name: 'Outer contour', type: 'contour', faceIds: [6], edgeIds: [1, 2], side: 'outside', depthMm: 10,
    });

    // Different fingerprint does not restore this plan
    expect(loadModelPlan(stepFingerprint(modified), roundedModel)).toBeUndefined();

    // Deleting removes it
    deleteModelPlan(fp1);
    expect(loadModelPlan(fp1, roundedModel)).toBeUndefined();
  });

  test('[R120] sanitizes out-of-range IDs, handles corrupt JSON, and enforces LRU cap', () => {
    const fp = stepFingerprint(ROUNDED_BYTES);
    // Corrupt JSON returns undefined
    localStorage.setItem(PLANS_STORAGE_KEY, '{broken');
    expect(loadModelPlan(fp, roundedModel)).toBeUndefined();

    // Out-of-range face/edge IDs and corner origin on tube stock are sanitized cleanly
    localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify({
      [fp]: {
        version: 1,
        savedAt: 100,
        fileName: 'rounded-cube.step',
        activeSetupName: 'Missing Setup',
        plan: {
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
        },
      },
    }));
    const clean = loadModelPlan(fp, roundedModel);
    expect(clean).toBeDefined();
    expect(clean!.activeSetupName).toBe('Setup 1');
    expect(clean!.plan.setups[0].originXY).toBe('centre');
    expect(clean!.plan.operations[0].faceIds).toEqual([6]);
    expect(clean!.plan.operations[0].edgeIds).toEqual([1]);
    expect(clean!.plan.nextId).toBe(6);

    // LRU cap trims oldest entries beyond MAX_SAVED_PLANS
    localStorage.clear();
    const basePlan = emptyPlan(roundedModel);
    const origNow = Date.now;
    let tick = 1000;
    Date.now = () => ++tick;
    try {
      for (let i = 0; i < MAX_SAVED_PLANS + 5; i++) {
        saveModelPlan(`fp-${i}`, `part-${i}.step`, basePlan);
      }
    } finally {
      Date.now = origNow;
    }
    const stored = JSON.parse(localStorage.getItem(PLANS_STORAGE_KEY)!);
    expect(Object.keys(stored)).toHaveLength(MAX_SAVED_PLANS);
    expect(stored['fp-0']).toBeUndefined();
    expect(stored[`fp-${MAX_SAVED_PLANS + 4}`]).toBeDefined();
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

  test('[R120] [R126] persists and sanitizes an operation verification tolerance', () => {
    const res = addOperation(emptyPlan(roundedModel), {type: 'pocket', name: 'P', toolNumber: 1, faceIds: [6], toleranceMm: 0.05}, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const fp = stepFingerprint(ROUNDED_BYTES);
    saveModelPlan(fp, 'rounded-cube.step', res.plan, 'Setup 1');
    expect(loadModelPlan(fp, roundedModel)!.plan.operations[0].toleranceMm).toBe(0.05);
    const raw = JSON.parse(localStorage.getItem(PLANS_STORAGE_KEY)!);
    const entry = Array.isArray(raw) ? raw[0] : Object.values(raw)[0] as any;
    (entry.plan ?? entry).operations[0].toleranceMm = 99;
    localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify(raw));
    expect(loadModelPlan(fp, roundedModel)!.plan.operations[0].toleranceMm).toBeUndefined();
  });

  test('[R120] [R149] persists and sanitizes drill peckDepthMm', () => {
    const res = addOperation(emptyPlan(roundedModel), {
      type: 'drill', name: 'Drill', toolDescription: '6mm drill', faceIds: [6], peckDepthMm: 3.5,
    }, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const fp = stepFingerprint(ROUNDED_BYTES);
    saveModelPlan(fp, 'rounded-cube.step', res.plan, 'Setup 1');
    expect(loadModelPlan(fp, roundedModel)!.plan.operations[0].peckDepthMm).toBe(3.5);
    const raw = JSON.parse(localStorage.getItem(PLANS_STORAGE_KEY)!);
    const entry = Array.isArray(raw) ? raw[0] : Object.values(raw)[0] as any;
    (entry.plan ?? entry).operations[0].peckDepthMm = 0;
    localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify(raw));
    expect(loadModelPlan(fp, roundedModel)!.plan.operations[0].peckDepthMm).toBeUndefined();
  });
});
