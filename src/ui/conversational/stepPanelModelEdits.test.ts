/**
 * DOM tests for model edits in the CAM tab ([R250]-[R257]): the Inspect `Edit` button and numpad,
 * the badge and edit list, the STEP file's edit block saves, stored edits on open and edits that
 * cannot be applied. Uses the real occt-import-js parser and the real OpenCascade edit engine.
 */

let lastViewer: any;
// [U97] the Fixtures dialog's WebGL preview is not available in jsdom
jest.mock('../fixtureViewer3d', () => ({FixtureViewer3D: class { constructor() { throw new Error('no WebGL'); } }}));
jest.mock('../../step/stepViewer3d', () => {
  class StepViewer3D {
    onSelection: any;
    model: any;
    constructor(_holder: any, onSelection: any) {
      this.onSelection = onSelection;
      lastViewer = this;
    }
    setModel = jest.fn((m: any) => {
      this.model = m;
    });
    setPartVisible = jest.fn();
    setShowEdges = jest.fn();
    setShowAxes = jest.fn();
    setSetupOverlay = jest.fn();
    setWorkFrame = jest.fn();
    setOriginRefOverlay = jest.fn();
    setSimulatedStock = jest.fn();
    setSimulatedPathsVisible = jest.fn();
    setSimulatedStockVisible = jest.fn();
    setLiveStockActive = jest.fn();
    updateLiveStockTile = jest.fn();
    setToolPosition = jest.fn();
    setProgress = jest.fn();
    isSimulatedStockActive = jest.fn(() => false);
    selectFace = jest.fn();
    selectFaces = jest.fn(() => []);
    selectEdges = jest.fn(() => []);
    clearSelection = jest.fn();
    focusSelection = jest.fn();
    setView = jest.fn();
    fit = jest.fn();
    resize = jest.fn();
    dispose = jest.fn();
  }
  return {StepViewer3D};
});
jest.mock('./preview3d', () => ({
  ConversationalPreview3D: class {
    root = document.createElement('div');
    setVisible = jest.fn();
    updateToolPosition = jest.fn();
    renderProgram = jest.fn(() => ({valid: true, durationText: '', passes: 1, errors: [], warnings: []}));
  },
}));
jest.mock('../../toolpath/stockSim', () => ({simulateStock: jest.fn()}));
jest.mock('../program', () => ({loadGeneratedGCode: jest.fn(), runLoadedProgram: jest.fn()}));
jest.mock('../tabs', () => ({selectTab: jest.fn(), isOfflineStandIn: () => false}));
jest.mock('../../fs/fsdialog', () => ({FSDialog: class {}}));
jest.mock('../../fs/dropboxdialog', () => ({
  DropboxDialog: class {},
  dropbox: {connected: jest.fn(() => false), download: jest.fn(), upload: jest.fn(), getMetadata: jest.fn()},
}));
(globalThis as any).ResizeObserver = class {
  observe() {}
  disconnect() {}
};
(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0);
  return 1;
};
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

import * as fs from 'fs';
import * as path from 'path';
import {camPage} from '../camPage';
import {processModal} from '../../machine/modal';
import {messages} from '../../messages/messages';
import {preferences} from '../../config/preferences';
import {OcctResult, StepModel} from '../../step/stepModel';
import {resetOcctLoaderForTests, setStepParserForTests} from '../../step/occtLoader';
import {resetEditEngineForTests, setEditApplierForTests} from '../../step/occtEditLoader';
import {applyEditsWithOcct, instantiateOcct} from '../../step/occtEditEngine';
import {readModelEdits, stripEditsBlock, writeModelEdits} from '../../step/modelEdits';
import {currentState} from '../../machine/machine';
import {contentHash} from '../../cam/camPlanFile';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{ ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult }> = require('occt-import-js');
const OCCT_DIST = path.join(__dirname, '..', '..', '..', 'node_modules', 'replicad-opencascadejs', 'dist');

const PLATE = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/plate-hole-boss.step')));
const SPLIT = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/split-cylinders.step')));
const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await flush();
};

let importer: Awaited<ReturnType<typeof occtImportJs>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let oc: any;
const applier = jest.fn(async (bytes: Uint8Array, edits: any, layout: any) => applyEditsWithOcct(oc, bytes, edits, layout));

jest.setTimeout(60000);

beforeAll(async () => {
  importer = await occtImportJs();
  oc = await instantiateOcct(fs.readFileSync(path.join(OCCT_DIST, 'replicad_single.js'), 'utf8'),
      new Uint8Array(fs.readFileSync(path.join(OCCT_DIST, 'replicad_single.wasm'))));
});

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  delete (window as any).touchncCam;
  resetOcctLoaderForTests();
  resetEditEngineForTests();
  setStepParserForTests(async bytes => importer.ReadStepFile(bytes, {linearUnit: 'millimeter'}));
  applier.mockClear();
  setEditApplierForTests(applier);
  processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
  messages.clear();
  currentState.name = 'Idle';
  jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** An Electron bridge with local files (path -> bytes) for the STEP file and its plan file. */
function electronBridge(files: Map<string, Uint8Array>, stepPath: string) {
  const matches = (cur: Uint8Array | undefined, expected: string) => expected == '*'
      || (expected == '?' ? cur == undefined : (cur == undefined ? '' : contentHash(cur)) == expected);
  const bridge: Record<string, any> = {
    grantFile: jest.fn(async () => stepPath),
    readPlan: jest.fn(async (p: string) => {
      const planPath = p.replace(/\.[^./]+$/, '.touchnc');
      const b = files.get(planPath);
      return {ok: true, path: planPath, text: b ? Buffer.from(b).toString('utf8') : null};
    }),
    writePlan: jest.fn(async (p: string, t: string, expected: string) => {
      const ok = matches(files.get(p), expected);
      const dest = ok ? p : p.replace(/\.touchnc$/, ' (conflicted copy).touchnc');
      files.set(dest, new Uint8Array(Buffer.from(t, 'utf8')));
      return {ok: true, path: dest, diverted: !ok};
    }),
    writeStep: jest.fn(async (p: string, bytes: Uint8Array, expected: string) => {
      const ok = matches(files.get(p), expected);
      const dest = ok ? p : p.replace(/(\.[^./]+)$/, ' (conflicted copy)$1');
      files.set(dest, bytes.slice());
      return {ok: true, path: dest, diverted: !ok};
    }),
    saveSession: jest.fn(async () => true),
    loadSession: jest.fn(async () => null),
    clearSession: jest.fn(async () => true),
    onFlushBeforeClose: jest.fn((h: () => Promise<void>) => {
      bridge.flushBeforeClose = h;
    }),
  };
  return bridge;
}

function mountCam() {
  const page = camPage();
  document.body.appendChild(page.content);
  page.onSelect?.();
  return page;
}

async function loadLocal(bytes: Uint8Array, name: string) {
  const input = document.getElementById('step-file-input') as HTMLInputElement;
  const file = new File([bytes as BlobPart], name);
  Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.slice().buffer});
  Object.defineProperty(input, 'files', {value: [file], configurable: true});
  input.dispatchEvent(new Event('change'));
  await settle();
}

const shownModel = (): StepModel => lastViewer.setModel.mock.calls.at(-1)[0];
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement | null;

/** Selects faces/edges of the shown model as a tap on the viewport would. */
function select(faceIds: number[], edgeIds: number[] = []) {
  const m = shownModel();
  lastViewer.onSelection({faces: faceIds.map(id => m.faces[id - 1]), edges: edgeIds.map(id => m.edges[id - 1])});
}

/** Taps `Edit` and types `value` on the numpad. */
async function editTo(value: string) {
  byId('step-face-edit')!.click();
  const wrap = document.getElementById('numWrap')!;
  const key = (text: string) => [...wrap.querySelectorAll('button')].find(b => b.textContent == text)!;
  key('C').click();
  for (const k of value.replace(/^-/, '')) key(k).click();
  if (value.startsWith('-')) key('+/-').click();
  key('Set').click();
  await settle();
}

describe('Model edits (stepPanel.ts)', () => {
  test('[E200] [R250] [R254] [R255] [E205] [R252] Edit moves a face and widens a hole; badge, list, removal and the STEP save', async () => {
    const files = new Map<string, Uint8Array>([['/cad/plate.step', PLATE]]);
    const bridge = electronBridge(files, '/cad/plate.step');
    (window as any).touchncCam = bridge;
    mountCam();
    await loadLocal(PLATE, 'plate.step');
    expect(applier).not.toHaveBeenCalled();  // no edits: the engine is never needed ([R257])
    expect(byId('step-edits-badge')).toBeNull();
    byId('cam-tab-inspect')!.click();

    // an edge, two faces and nothing selected show no Edit ([R257])
    select([], [1]);
    expect(byId('step-face-edit')).toBeNull();
    select([3, 4]);
    expect(byId('step-face-edit')).toBeNull();

    select([3]);
    expect(byId('step-face-edit')).not.toBeNull();
    expect(byId('step-face-edit')!.classList.contains('stepMiniTextBtn')).toBe(true);
    await editTo('0.5');
    expect(applier).toHaveBeenCalledTimes(1);
    const moved = shownModel();
    expect(moved.size[2]).toBeCloseTo(15, 3);
    expect(moved.faces[2].centroid[2]).toBeCloseTo(10.5, 3);
    expect(moved.faces).toHaveLength(9);
    expect(lastViewer.setModel).toHaveBeenLastCalledWith(moved, {keepView: true});
    expect(byId('step-edits-badge')!.textContent).toBe('1 edit');
    expect(document.getElementById('step-edits')!.textContent).toContain('Face #3 \u00b7 Move +0.50 mm');
    expect(document.getElementById('step-face-info')!.textContent).toContain('Face #3');  // still selected
    // the session copy holds the STEP bytes with the block and the pending save ([R120], [R252])
    const session = bridge.saveSession.mock.calls.at(-1)[0];
    expect(latin1(session.bytes)).toContain('/* TOUCHNC-EDITS v1');
    expect(session).toMatchObject({stepPending: true, stepKnown: contentHash(PLATE)});

    select([8]);
    await editTo('6.6');
    expect(shownModel().faces[7].radius).toBeCloseTo(3.3, 2);
    expect(byId('step-edits-badge')!.textContent).toBe('2 edits');
    expect(document.getElementById('step-edits')!.textContent).toContain('Face #8 \u00b7 \u00d86.60 mm (was \u00d86.00)');

    // the STEP file gets the block and nothing else ([E205]); the plan file the edited model's hash
    await bridge.flushBeforeClose();
    expect(bridge.writeStep).toHaveBeenCalledWith('/cad/plate.step', expect.any(Uint8Array), contentHash(PLATE));
    const saved = files.get('/cad/plate.step')!;
    expect(latin1(saved)).toContain('/* TOUCHNC-EDITS v1');
    expect(Buffer.from(stripEditsBlock(saved)).equals(Buffer.from(PLATE))).toBe(true);
    expect(readModelEdits(saved)).toMatchObject({status: 'ok', edits: [{faceId: 3, offsetMm: 0.5}, {faceId: 8, diameterMm: 6.6}]});
    expect(files.has('/cad/plate.touchnc')).toBe(true);

    // × removes an edit and applies the rest
    byId('step-edit-remove-3')!.click();
    await settle();
    expect(byId('step-edits-badge')!.textContent).toBe('1 edit');
    expect(shownModel().size[2]).toBeCloseTo(15, 3);
    expect(shownModel().faces[2].centroid[2]).toBeCloseTo(10, 3);
    expect(shownModel().faces[7].radius).toBeCloseTo(3.3, 2);
    // the original diameter removes the last edit: the original bytes are written back
    select([8]);
    await editTo('6');
    expect(byId('step-edits-badge')).toBeNull();
    await bridge.flushBeforeClose();
    expect(Buffer.from(files.get('/cad/plate.step')!).equals(Buffer.from(PLATE))).toBe(true);
  });

  test('[R253] [R245] reopening the saved STEP and plan applies the edits first: the plan loads as saved', async () => {
    const files = new Map<string, Uint8Array>([['/cad/plate.step', PLATE]]);
    const bridge = electronBridge(files, '/cad/plate.step');
    (window as any).touchncCam = bridge;
    mountCam();
    await loadLocal(PLATE, 'plate.step');
    byId('cam-tab-inspect')!.click();
    select([8]);
    await editTo('6.6');
    await bridge.flushBeforeClose();
    const saved = files.get('/cad/plate.step')!;

    const info = jest.spyOn(messages, 'info');
    const warn = jest.spyOn(messages, 'warning');
    applier.mockClear();
    byId('step-clear')!.click();
    await loadLocal(saved, 'plate.step');
    expect(applier).toHaveBeenCalledTimes(1);
    expect(shownModel().faces[7].radius).toBeCloseTo(3.3, 2);
    expect(byId('step-edits-badge')!.textContent).toBe('1 edit');
    expect([...info.mock.calls, ...warn.mock.calls].map(c => c[0]).filter(t => /Model changed|not applied/.test(t))).toEqual([]);
  });

  test('[E207] [R253] [M52] [M53] a stored edit on a face that is no longer the same is listed as not applied and blocks Generate', async () => {
    const warn = jest.spyOn(messages, 'warning');
    const bytes = writeModelEdits(PLATE, [{faceId: 3, kind: 'move', offsetMm: 0.5, face: {type: 'planar', areaMm2: 999}}]);
    mountCam();
    await loadLocal(bytes, 'plate-hole-boss.step');
    expect(applier).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('plate-hole-boss.step: 1 model edit not applied: face #3 is not the face the edit was made on');
    expect(shownModel().size[2]).toBeCloseTo(15, 3);
    expect(shownModel().faces[2].centroid[2]).toBeCloseTo(10, 3);
    byId('cam-tab-inspect')!.click();
    expect(document.getElementById('step-edits')!.textContent).toContain('Face #3 \u00b7 Move +0.50 mm \u00b7 not applied');
    const generate = byId('cam-plan-generate')!;
    expect(generate.disabled).toBe(true);
    expect(generate.title).toBe('Model edits not applied: remove them before generating');
    byId('step-edit-remove-3')!.click();
    await settle();
    expect(byId('step-edits-badge')).toBeNull();
    expect(generate.title).not.toBe('Model edits not applied: remove them before generating');
  });

  test('[E204] [R251] [M50] an edit the engine refuses changes nothing and logs the reason', async () => {
    const error = jest.spyOn(messages, 'error');
    mountCam();
    await loadLocal(PLATE, 'plate-hole-boss.step');
    byId('cam-tab-inspect')!.click();
    select([1]);
    await editTo('-31');
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Cannot edit face #1: /));
    expect(byId('step-edits-badge')).toBeNull();
    expect(shownModel().size[0]).toBeCloseTo(30, 3);
    // out of range is refused before the engine runs
    applier.mockClear();
    await editTo('150');
    expect(applier).not.toHaveBeenCalled();
    expect(error).toHaveBeenLastCalledWith('Cannot edit face #1: The offset must be between -100 and 100 mm');
  });

  test('[R255] in a plain browser Download also gives the STEP file with its edit block', async () => {
    mountCam();
    await loadLocal(PLATE, 'plate-hole-boss.step');
    byId('cam-tab-inspect')!.click();
    select([8]);
    await editTo('6.6');
    const names: string[] = [];
    const blobs: Blob[] = [];
    (URL as any).createObjectURL = jest.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:x';
    });
    (URL as any).revokeObjectURL = jest.fn();
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    byId('step-download')!.click();
    expect(names).toEqual(['plate-hole-boss.touchnc', 'plate-hole-boss.step']);
    expect(blobs[1].size).toBeGreaterThan(PLATE.length);
  });

  test('[E209] [R250] [R254] [R257] Inspect Edit works on a single half or both halves of a split cylinder and selects all halves from the edit row', async () => {
    mountCam();
    await loadLocal(SPLIT, 'split-cylinders.step');
    byId('cam-tab-inspect')!.click();

    // Selecting one half (#10) or both halves (#9, #10) of the Ø6 split hole enables Edit; unrelated pair (#9, #7) does not
    select([10]);
    expect(byId('step-face-edit')).not.toBeNull();
    select([9, 10]);
    expect(byId('step-face-edit')).not.toBeNull();
    select([9, 7]);
    expect(byId('step-face-edit')).toBeNull();
    select([3]); // partial curved R35 wall
    expect(byId('step-face-edit')).toBeNull();

    // Edit via non-canonical half #10 -> stores canonical #9, resizes both #9 and #10
    select([10]);
    await editTo('7');
    expect(shownModel().faces[8].radius).toBeCloseTo(3.5, 2);
    expect(shownModel().faces[9].radius).toBeCloseTo(3.5, 2);
    expect(byId('step-edits-badge')!.textContent).toBe('1 edit');
    expect(document.getElementById('step-edits')!.textContent).toContain('Faces #9, #10 \u00b7 \u00d87.00 mm (was \u00d86.00)');

    // Clicking the edit row selects both halves
    lastViewer.selectFaces.mockClear();
    byId('step-edit-9')!.click();
    expect(lastViewer.selectFaces).toHaveBeenCalledWith([9, 10]);

    // Editing via the other half (#9) replaces the same edit (no duplicate)
    select([9]);
    await editTo('5');
    expect(byId('step-edits-badge')!.textContent).toBe('1 edit');
    expect(shownModel().faces[8].radius).toBeCloseTo(2.5, 2);
    expect(shownModel().faces[9].radius).toBeCloseTo(2.5, 2);
  });

  test('stepPanel styles use theme-aware variables and auto-width styling for #step-face-edit', () => {
    const {registerClasses} = require('../commonStyles');
    registerClasses();
    const cssText = document.getElementById('touchnc-styles')!.textContent!;
    expect(cssText).not.toContain('var(--fg)');
    expect(cssText).not.toContain('#fecaca');
    expect(cssText).not.toContain('#bbf7d0');
    expect(cssText).not.toContain('#fde68a');
    expect(cssText).not.toContain('#5ba4f5');
    expect(cssText).toContain('.stepMiniTextBtn {');
    expect(cssText).toContain('width: auto;');
    expect(cssText).toContain('background: var(--accent);');
  });
});
