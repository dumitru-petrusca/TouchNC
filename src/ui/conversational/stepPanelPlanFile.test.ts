/**
 * DOM tests for the CAM plan file next to the STEP file ([R240]-[R248], [R138]-[R145], [R176],
 * [R177]): loading (plan file, legacy block), tool matching, saving to local, SD and Dropbox plan
 * files, re-matching a changed model, the Electron close handshake and the browser Download.
 */

// [U97] the Fixtures dialog's WebGL preview is not available in jsdom
jest.mock('../fixtureViewer3d', () => ({FixtureViewer3D: class { constructor() { throw new Error('no WebGL'); } }}));
jest.mock('../../step/stepViewer3d', () => {
  class StepViewer3D {
    setModel = jest.fn();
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
jest.mock('../../http/http', () => ({
  ...jest.requireActual('../../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../tabs', () => ({selectTab: jest.fn(), isOfflineStandIn: () => false}));
let lastFSDialogArgs: any;
jest.mock('../../fs/fsdialog', () => ({
  FSDialog: class {
    constructor(type: any, action: any, filter?: any) {
      lastFSDialogArgs = {type, action, filter};
    }
  },
}));
let lastDropboxAction: any;
jest.mock('../../fs/dropboxdialog', () => ({
  DropboxDialog: class {
    constructor(action: any) {
      lastDropboxAction = action;
    }
  },
  dropbox: {connected: jest.fn(() => true), download: jest.fn(), upload: jest.fn(), getMetadata: jest.fn()},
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
import {FSFile} from '../../fs/fs';
import {processModal} from '../../machine/modal';
import {messages} from '../../messages/messages';
import {preferences} from '../../config/preferences';
import {buildStepModel, OcctResult} from '../../step/stepModel';
import {resetOcctLoaderForTests, setStepParserForTests} from '../../step/occtLoader';
import {sendCommandAndGetStatus} from '../../http/http';
import {processTools} from '../../machine/tools';
import {currentState} from '../../machine/machine';
import {State, StatusReportEvent, statusReportChannel} from '../../events/eventbus';
import {addSetupCopy, emptyPlan, MachiningPlan, setPlan} from '../../cam/machiningPlan';
import {buildCamDocument, embedCamDocument, EmbeddedTool} from '../../cam/camEmbed';
import {embedCamBlock} from '../../cam/stepCamBlock';
import {SESSION_FLAG_KEY, stepFingerprint} from '../../cam/camStorage';
import {buildPlanFileDocument, encodePlanFile, utf8Decode} from '../../cam/camPlanDoc';
import {contentHash} from '../../cam/camPlanFile';
import {dropbox} from '../../fs/dropboxdialog';
import * as cloud from '../../fs/dropboxJob';

const dbx = dropbox as unknown as Record<'connected' | 'download' | 'upload' | 'getMetadata', jest.Mock>;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/rounded-cube.step')));
const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1');
let rounded: OcctResult;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await flush();
};

beforeAll(async () => {
  const occt = await occtImportJs();
  rounded = occt.ReadStepFile(ROUNDED, {linearUnit: 'millimeter'});
});

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  delete (window as any).touchncCam;
  lastFSDialogArgs = undefined;
  lastDropboxAction = undefined;
  Object.values(dbx).forEach(m => m.mockReset());
  dbx.connected.mockReturnValue(true);
  resetOcctLoaderForTests();
  setStepParserForTests(async () => rounded);
  processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
  messages.clear();
  (sendCommandAndGetStatus as jest.Mock).mockClear();
  currentState.name = 'Idle';
  jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (globalThis as any).fetch;
});

function mountCam() {
  const page = camPage();
  document.body.appendChild(page.content);
  page.onSelect?.();
  return page;
}

function fileOf(bytes: Uint8Array, name: string): File {
  const file = new File([bytes as BlobPart], name);
  Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.slice().buffer});
  return file;
}

/** Picks files in `Open Local…` (the STEP file, optionally with its plan file). */
async function loadLocal(bytes: Uint8Array, name = 'rounded-cube.step', plan?: { bytes: Uint8Array, name: string }) {
  const input = document.getElementById('step-file-input') as HTMLInputElement;
  const files = [fileOf(bytes, name), ...(plan ? [fileOf(plan.bytes, plan.name)] : [])];
  Object.defineProperty(input, 'files', {value: files, configurable: true});
  input.dispatchEvent(new Event('change'));
  await settle();
}

const roundedModel = () => buildStepModel(rounded, 'rounded-cube.step', 'local');
/** The plan file of `p` on the rounded cube. */
const planFileOf = (p: MachiningPlan, tools: EmbeddedTool[] = []) =>
  encodePlanFile(buildPlanFileDocument(p, p.setups[0].name, 'rounded-cube.step', tools, roundedModel()));
const text = (b: Uint8Array) => utf8Decode(b);

/** An Electron bridge with local plan files in `files` (path -> text) and the close handler. */
function electronBridge(files: Map<string, string>, stepPath = '/cad/rounded-cube.step') {
  const bridge: Record<string, any> & { flushBeforeClose?: () => Promise<void> } = {
    flushBeforeClose: undefined,
    grantFile: jest.fn(async () => stepPath),
    writeStep: jest.fn(),
    readPlan: jest.fn(async (p: string) => {
      const planPath = p.replace(/\.[^./]+$/, '.touchnc');
      return {ok: true, path: planPath, text: files.get(planPath) ?? null};
    }),
    writePlan: jest.fn(async (p: string, t: string, expected: string) => {
      const cur = files.get(p);
      const matches = expected == '*' || (expected == '?' ? cur == undefined
          : (cur == undefined ? '' : contentHash(Uint8Array.from(Buffer.from(cur, 'utf8')))) == expected);
      const dest = matches ? p : p.replace(/\.touchnc$/, ' (conflicted copy).touchnc');
      files.set(dest, t);
      return {ok: true, path: dest, diverted: !matches};
    }),
    saveSession: jest.fn(async (_s: any) => true),
    loadSession: jest.fn(async () => null),
    clearSession: jest.fn(async () => true),
    onFlushBeforeClose: jest.fn((h: () => Promise<void>): void => {
      bridge.flushBeforeClose = h;
    }),
  };
  return bridge;
}

/** A plan on the rounded cube using `toolNumber` (named `toolName`) in two operations. */
function plan(toolNumber: number, toolName: string, params: Record<string, unknown>): MachiningPlan {
  const model = buildStepModel(rounded, 'rounded-cube.step', 'local');
  const r = setPlan(emptyPlan(model), {
    name: 'Embedded plan',
    operations: [
      {type: 'pocket', name: 'Ball pocket', toolNumber, faceIds: [6]},
      {type: 'contour', name: 'Ball contour', toolNumber, faceIds: [5]},
    ],
  }, {model, toolName: n => (n == toolNumber ? toolName : undefined), toolType: () => 'BALL', toolParams: () => params as any});
  if (!r.ok) throw new Error(r.error);
  return r.plan;
}

const BALL: EmbeddedTool = {number: 3, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2};
const embedded = (p = plan(3, BALL.name, {type: 'BALL', diameterMm: 6, flutes: 2}), tools = [BALL]) =>
  embedCamDocument(ROUNDED, buildCamDocument(p, p.setups[0].name, 'rounded-cube.step', tools));

function readBlob(blob: Blob): Promise<Uint8Array> {
  return new Promise(resolve => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.readAsArrayBuffer(blob);
  });
}

describe('CAM plan file next to the STEP file (stepPanel.ts)', () => {
  test('[R242] [R144] [R120] in a browser a .touchnc picked with the STEP file is its plan; Download gives <stem>.touchnc with the current plan', async () => {
    mountCam();
    await loadLocal(ROUNDED, 'rounded-cube.step', {bytes: planFileOf(plan(3, BALL.name, {type: 'BALL', diameterMm: 6, flutes: 2})), name: 'rounded-cube.touchnc'});
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('Ball pocket');
    expect(localStorage.getItem('touchnc.cam.plans')).toBeNull();

    const download = document.getElementById('step-download') as HTMLButtonElement;
    expect(download.style.display).toBe('');
    let blob: Blob | undefined;
    let anchor: HTMLAnchorElement | undefined;
    (URL as any).createObjectURL = jest.fn((b: Blob) => {
      blob = b;
      return 'blob:x';
    });
    (URL as any).revokeObjectURL = jest.fn();
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchor = this;
    });
    download.click();
    click.mockRestore();
    expect(anchor!.download).toBe('rounded-cube.touchnc');
    const doc = JSON.parse(text(await readBlob(blob!)));
    expect(doc).toMatchObject({format: 'touchnc-plan', version: 1, stepFile: 'rounded-cube.step'});
    expect(doc.plan.operations.map((o: any) => o.name)).toEqual(['Ball pocket', 'Ball contour']);

    (document.getElementById('step-clear') as HTMLButtonElement).click();
    expect(download.style.display).toBe('none');
    // the STEP file alone: no plan
    await loadLocal(ROUNDED);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
  });

  test('[E74] [R138] [M19] a malformed legacy CAM block is ignored with a warning and opens with guessed Setup 1 and Plan (0)', async () => {
    const warn = jest.spyOn(messages, 'warning');
    mountCam();
    await loadLocal(embedCamBlock(ROUNDED, '{"format":"touchnc-cam","version":1,"plan":{"na'), 'Body.STEP');
    expect(warn).toHaveBeenCalledWith('Body.STEP: CAM plan in the file is unreadable; ignored.');
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
  });

  test('[M46] [R242] an unreadable plan file is ignored with a warning', async () => {
    const warn = jest.spyOn(messages, 'warning');
    mountCam();
    await loadLocal(ROUNDED, 'Body.STEP', {bytes: Uint8Array.from(Buffer.from('{"format":"touchnc-plan","ver')), name: 'Body.touchnc'});
    expect(warn).toHaveBeenCalledWith('Body.touchnc: CAM plan file is unreadable; ignored.');
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
  });

  test('[E75] [E227] [R139] [R268] [M62] loading matches tools geometrically without touching the global table, warns on partial/missing, and Create in T<k> adds and re-binds live', async () => {
    processTools('[TOOLS:1,Reference endmill,0;2,3mm flat,0;3,3mm drill,0;4,--,0;5,--,0]');
    let savedSession: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { savedSession = s; return true; }),
      loadSession: jest.fn(async () => savedSession),
      clearSession: jest.fn(async () => { savedSession = null; return true; }),
    };
    mountCam();
    const send = sendCommandAndGetStatus as jest.Mock;
    send.mockClear();

    // Embedded plan uses a 6mm ball 2FL (not in global table) -> never auto-writes, shows Tool matching dialog
    await loadLocal(embedded());
    expect(send.mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
    const dialog = document.getElementById('cam-tool-match-dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Tool matching');
    expect(dialog.textContent).toContain('6mm ball 2FL');
    expect(dialog.textContent).toContain('Create in T4');
    // Plan still loads, showing Missing on cards and the #cam-missing-tools banner
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);
    expect(document.getElementById('cam-missing-tools')).not.toBeNull();
    expect((document.getElementById('cam-plan-generate') as HTMLButtonElement).disabled).toBe(true);

    // Clicking "Create in T4" adds the missing tool to global T4 (never overwriting T3) and re-binds immediately
    (document.getElementById('cam-tool-create-1') as HTMLButtonElement).click();
    await settle();
    expect(send).toHaveBeenCalledWith('$T4=6mm ball 2FL,0');
    expect(send.mock.calls.some(c => String(c[0]).startsWith('$T3='))).toBe(false);
    expect(document.getElementById('cam-missing-tools')).toBeNull();
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('T4 \u00b7 6mm ball 2FL');
    expect((document.getElementById('cam-plan-generate') as HTMLButtonElement).disabled).toBe(false);
    (document.getElementById('cam-tool-match-close') as HTMLButtonElement).click();

    // Live re-binding when the global tool table changes later (e.g. user adds/moves a tool on Tools tab)
    const beforeSessionCalls = (window as any).touchncCam.saveSession.mock.calls.length;
    processTools('[TOOLS:1,Reference endmill,0;2,3mm flat,0;3,3mm drill,0;4,--,0;5,6mm ball 2FL,0]');
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('T5 \u00b7 6mm ball 2FL');
    // Re-binding never rewrites the plan file or session
    expect((window as any).touchncCam.saveSession.mock.calls.length).toBe(beforeSessionCalls);
  });

  test('[R139] an exact geometric match in any global slot binds silently without a dialog or table write; a partial match warns without writing', async () => {
    // Global T5 holds the 6mm ball 2FL (plan's legacy slot was 3) -> exact geometric match to T5, no dialog!
    processTools('[TOOLS:1,Reference endmill,0;2,--,0;3,--,0;4,--,0;5,6mm ball 2FL,0]');
    mountCam();
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    const p = plan(3, BALL.name, {type: 'BALL', diameterMm: 6, flutes: 2});
    await loadLocal(ROUNDED, 'rounded-cube.step', {bytes: planFileOf(p, [BALL]), name: 'rounded-cube.touchnc'});
    expect(document.getElementById('cam-tool-match-dialog')).toBeNull();
    expect((sendCommandAndGetStatus as jest.Mock).mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('T5 \u00b7 6mm ball 2FL');

    // Global T5 has 4 flutes instead of 2 -> binds to T5 as partial match and warns in dialog without writing
    processTools('[TOOLS:1,Reference endmill,0;2,--,0;3,--,0;4,--,0;5,6mm ball 4FL,0]');
    await loadLocal(ROUNDED, 'rounded-cube.step', {bytes: planFileOf(p, [BALL]), name: 'rounded-cube.touchnc'});
    const dlg = document.getElementById('cam-tool-match-dialog')!;
    expect(dlg).not.toBeNull();
    expect(dlg.textContent).toContain('Partial geometry matches');
    expect(dlg.textContent).toContain('T5');
    expect(dlg.textContent).toContain('flutes 2 vs 4');
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('T5 \u00b7 6mm ball 4FL (partial)');
    expect((sendCommandAndGetStatus as jest.Mock).mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
    (document.getElementById('cam-tool-match-close') as HTMLButtonElement).click();
  });

  test('[R140] [R143] [R145] [R240] [C3] in Electron the plan file next to a local STEP file is saved through the bridge (not on load), and before the window closes; the STEP file never', async () => {
    const files = new Map<string, string>();
    const bridge = electronBridge(files);
    (window as any).touchncCam = bridge;
    mountCam();
    expect(bridge.flushBeforeClose).toBeDefined();
    await loadLocal(ROUNDED);
    expect(bridge.grantFile).toHaveBeenCalled();
    expect(bridge.readPlan).toHaveBeenCalledWith('/cad/rounded-cube.step');
    expect((document.getElementById('step-download') as HTMLElement).style.display).toBe('none');
    expect(bridge.writePlan).not.toHaveBeenCalled();  // loading never writes

    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(bridge.writePlan).not.toHaveBeenCalled();  // 2 s debounce
    await bridge.flushBeforeClose!();
    expect(bridge.writePlan).toHaveBeenCalledTimes(1);
    const [p, t, expected] = bridge.writePlan.mock.calls[0] as unknown as [string, string, string];
    expect([p, expected]).toEqual(['/cad/rounded-cube.touchnc', '']);  // the file did not exist
    expect(JSON.parse(t)).toMatchObject({format: 'touchnc-plan', stepFile: 'rounded-cube.step', plan: {stock: {shape: 'tube'}}});
    expect([...files.keys()]).toEqual(['/cad/rounded-cube.touchnc']);
    // the session copy has the STEP bytes as read, the latest plan and both paths
    const session = (bridge.saveSession.mock.calls.at(-1) as any[])[0];
    expect(session).toMatchObject({fileName: 'rounded-cube.step', source: 'local', sourcePath: '/cad/rounded-cube.step',
      planPath: '/cad/rounded-cube.touchnc', pendingSave: false, planKnown: contentHash(Uint8Array.from(Buffer.from(t, 'utf8')))});
    expect(Buffer.from(session.bytes).equals(Buffer.from(ROUNDED))).toBe(true);
    expect(JSON.parse(session.planText).plan.stock.shape).toBe('tube');
  });

  test('[E197] [R242] [R138] the plan file wins over a legacy block in the STEP file; re-opening restores the saved plan file', async () => {
    const files = new Map<string, string>();
    const p1 = plan(3, BALL.name, {type: 'BALL', diameterMm: 6, flutes: 2});
    const one = {...p1, operations: [p1.operations[0]]};
    files.set('/cad/rounded-cube.touchnc', text(planFileOf(one, [BALL])));
    (window as any).touchncCam = electronBridge(files);
    mountCam();
    await loadLocal(embedded());  // the STEP file has 2 embedded operations
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(1);
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('Ball pocket');
  });

  test('[E196] [R244] [R141] [I1] a legacy SD plan migrates: saved as <stem>.touchnc on close once the machine is idle (temp upload, delete, rename); the STEP file is never uploaded', async () => {
    processTools('[TOOLS:1,Reference endmill,0;2,--,0;3,6mm ball 2FL,0;4,--,0]');  // the plan's tool is in T3
    const calls: string[] = [];
    const sdFiles = new Map<string, Uint8Array>([['/jobs/part.step', embedded()]]);
    let uploaded: { name: string, bytes?: Uint8Array } | undefined;
    (globalThis as any).fetch = jest.fn(async (url: string, init?: any) => {
      const method = init?.method ?? 'GET';
      if (url == '/tools.json') throw new Error('offline');  // the tool table is not read
      calls.push(`${method} ${url}`);
      if (method == 'POST') {
        const file = (init.body as FormData).get('myfile[]') as File;
        uploaded = {name: file.name, bytes: await readBlob(file)};
        return {ok: true, status: 200, text: async () => '{"files":[],"path":"/","status":"Ok"}'};
      }
      if (url.startsWith('/SD/')) {
        const f = sdFiles.get(decodeURIComponent(url.slice(3)));
        return f ? {ok: true, status: 200, arrayBuffer: async () => f.slice().buffer} : {ok: false, status: 404, statusText: 'Not Found'};
      }
      if (url.includes('action=rename')) sdFiles.set('/jobs/part.touchnc', uploaded!.bytes!);
      return {ok: true, status: 200, text: async () => '{"files":[],"path":"/","status":"Ok"}'};
    });
    mountCam();
    (document.getElementById('step-open-sd') as HTMLButtonElement).click();
    lastFSDialogArgs.action(new FSFile('part.step', '/jobs/part.step', ROUNDED.length, false));
    await settle(10);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);
    expect(calls).toEqual(['GET /SD/jobs/part.step', 'GET /SD/jobs/part.touchnc']);

    currentState.name = 'Run';
    calls.length = 0;
    (document.getElementById('step-clear') as HTMLButtonElement).click();
    await settle();
    expect(calls).toEqual([]);
    statusReportChannel.sendEvent(new StatusReportEvent(currentState, new State()));
    await settle();
    expect(calls).toEqual([]);

    currentState.name = 'Idle';
    statusReportChannel.sendEvent(new StatusReportEvent(currentState, new State()));
    await settle(10);
    expect(calls).toEqual([
      'GET /SD/jobs/part.touchnc',
      'POST /upload',
      'GET /upload?action=delete&filename=part.touchnc&path=%2Fjobs%2F',
      'GET /upload?action=rename&filename=part.touchnc.tmp&path=%2Fjobs%2F&newname=part.touchnc',
    ]);
    expect(uploaded!.name).toBe('/jobs/part.touchnc.tmp');
    const doc = JSON.parse(text(sdFiles.get('/jobs/part.touchnc')!));
    expect(doc.plan.operations.map((o: any) => o.name)).toEqual(['Ball pocket', 'Ball contour']);
    expect(Buffer.from(sdFiles.get('/jobs/part.step')!).equals(Buffer.from(embedded()))).toBe(true);
  });

  test('[R138] [R140] [R143] opening a plain STEP file ignores any legacy localStorage plan and writes edits to its plan file on close', async () => {
    localStorage.setItem('touchnc.cam.plans', JSON.stringify({[stepFingerprint(ROUNDED)]: {version: 1, plan: plan(1, 'Reference endmill', {type: 'FLAT', diameterMm: 10})}}));
    const files = new Map<string, string>();
    const bridge = electronBridge(files);
    (window as any).touchncCam = bridge;
    mountCam();
    await loadLocal(ROUNDED);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(bridge.writePlan).not.toHaveBeenCalled();  // still debounced (2 s)
    await bridge.flushBeforeClose!();
    expect(bridge.writePlan).toHaveBeenCalledTimes(1);
    expect(JSON.parse(files.get('/cad/rounded-cube.touchnc')!).plan.stock.shape).toBe('tube');
  });

  test('[R175] [R176] [R143] [U62] a STEP file opened from Dropbox shows its source; its plan file is uploaded rev-checked when the file closes', async () => {
    const bridge = electronBridge(new Map());
    (window as any).touchncCam = bridge;
    dbx.download.mockImplementation(async (p: string) => {
      if (p == '/CAM/Part.step') return {bytes: ROUNDED, path: '/CAM/Part.step', name: 'Part.step', rev: 'r0'};
      return {bytes: planFileOf(plan(1, 'Reference endmill', {type: 'FLAT', diameterMm: 10})), path: '/CAM/Part.touchnc', name: 'Part.touchnc', rev: 'p0'};
    });
    dbx.getMetadata.mockResolvedValue({name: 'Part.touchnc', path: '/CAM/Part.touchnc', isDir: false, size: 1, rev: 'p0'});
    dbx.upload.mockImplementation(async (p: string) => ({path: p, name: 'Part.touchnc', rev: 'p1', conflict: false}));
    mountCam();
    const open = document.getElementById('step-open-dropbox') as HTMLButtonElement;
    expect(open.textContent).toBe('Dropbox');
    open.click();
    lastDropboxAction({name: 'Part.step', path: '/CAM/Part.step', isDir: false, size: ROUNDED.length, rev: 'r0'});
    await settle(10);
    expect(dbx.download).toHaveBeenCalledWith('/CAM/Part.step');
    expect(dbx.getMetadata).toHaveBeenCalledWith('/CAM/Part.touchnc', expect.anything());
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);  // the plan file's plan
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');
    expect((document.getElementById('step-download') as HTMLElement).style.display).toBe('none');
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', planPath: '/CAM/Part.touchnc', planRev: 'p0'});
    expect(dbx.upload).not.toHaveBeenCalled();  // loading never writes

    currentState.name = 'Run';  // Dropbox is not the controller: no machine-state restriction
    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(dbx.upload).not.toHaveBeenCalled();  // 2 s debounce
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', pendingSave: true, planRev: 'p0'});
    await bridge.flushBeforeClose!();
    expect(dbx.upload).toHaveBeenCalledTimes(1);
    const [p, bytes, rev] = dbx.upload.mock.calls[0];
    expect([p, rev]).toEqual(['/CAM/Part.touchnc', 'p0']);
    expect(JSON.parse(text(bytes)).plan.stock.shape).toBe('tube');
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', planRev: 'p1', pendingSave: false});
  });

  test('[R177] [R120] a restored Dropbox session loads a newer plan file rev from Dropbox, else its cached plan', async () => {
    const cachedPlan = text(planFileOf({...emptyPlan(roundedModel()), name: 'cached'}));
    let session: any = {fileName: 'Part.step', source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', pendingSave: false, bytes: ROUNDED,
      planText: cachedPlan, planPath: '/CAM/Part.touchnc', planRev: 'p0', planKnown: 'h'};
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { session = s; return true; }),
      loadSession: jest.fn(async () => session),
      clearSession: jest.fn(async () => true),
    };
    localStorage.setItem(SESSION_FLAG_KEY, '1');
    dbx.getMetadata.mockImplementation(async (p: string) => (p == '/CAM/Part.step'
        ? {name: 'Part.step', path: p, isDir: false, size: 1, rev: 'r0'}
        : {name: 'Part.touchnc', path: p, isDir: false, size: 1, rev: 'p5'}));
    dbx.download.mockResolvedValue({bytes: planFileOf(plan(1, 'Reference endmill', {type: 'FLAT', diameterMm: 10})), path: '/CAM/Part.touchnc', name: 'Part.touchnc', rev: 'p5'});
    mountCam();
    await settle(10);
    expect(dbx.download).toHaveBeenCalledWith('/CAM/Part.touchnc', expect.anything());
    expect(dbx.download).not.toHaveBeenCalledWith('/CAM/Part.step', expect.anything());  // same STEP rev
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);  // the newer plan file
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');

    // offline: the cached copy
    document.body.innerHTML = '';
    session = {fileName: 'Part.step', source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', pendingSave: false, bytes: embedded(),
      planText: cachedPlan, planPath: '/CAM/Part.touchnc', planRev: 'p0'};
    dbx.getMetadata.mockRejectedValue(new Error('Failed to fetch'));
    dbx.download.mockClear();
    mountCam();
    await settle(10);
    expect(dbx.download).not.toHaveBeenCalled();
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);  // the cached plan (not the legacy block)
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');
  });

  test('[R245] [R246] [R247] [M47] [M48] [M49] a changed model re-matches the plan file: a lost face is reviewed, Generate is disabled, the plan is saved back', async () => {
    const files = new Map<string, string>();
    const p = plan(1, 'Reference endmill', {type: 'FLAT', diameterMm: 10});
    const doc = buildPlanFileDocument(p, 'Setup 1', 'rounded-cube.step', [], roundedModel());
    doc.model.hash = 'm1:before-the-edit';
    doc.refs.faces['6'] = {...doc.refs.faces['6'], centroid: [500, 500, 500]};  // face #6 is gone from the edited model
    files.set('/cad/rounded-cube.touchnc', text(encodePlanFile(doc)));
    const bridge = electronBridge(files);
    (window as any).touchncCam = bridge;
    const warn = jest.spyOn(messages, 'warning');
    mountCam();
    await loadLocal(ROUNDED);
    expect(warn).toHaveBeenCalledWith('Op 1 "Ball pocket": face #6 not found in the updated model');
    expect(warn).toHaveBeenCalledWith('Model changed: 1 reference re-matched, 1 needs review');
    const cards = document.querySelectorAll('#cam-plan-pane .camPlanOp');
    expect(cards).toHaveLength(2);
    expect(cards[0].querySelector('.camPlanOpReview')!.textContent).toBe('Review');
    expect(cards[0].textContent).toContain('face #6 not found in the updated model');
    expect(cards[1].querySelector('.camPlanOpReview')).toBeNull();
    const generate = document.getElementById('cam-plan-generate') as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    expect(generate.title).toBe('Setup 1 has references to review: set them again before generating');
    // saved back with the loaded model's hash and the review entry ([R247])
    await bridge.flushBeforeClose!();
    const saved = JSON.parse(files.get('/cad/rounded-cube.touchnc')!);
    expect(saved.model.hash).not.toBe('m1:before-the-edit');
    expect(saved.plan.operations[0]).toMatchObject({faceIds: [], unresolvedRefs: ['face #6']});
    expect(saved.refs.faces['5']).toBeDefined();
  });
});


describe('[R267] paired file moves', () => {
  const tap = (id: string) => (document.getElementById(id) as HTMLButtonElement).click();
  const move = async (where: string) => {
    tap('step-move');
    tap('step-move-' + where);
    await settle();
  };
  const destination = {stepPath: '/CAM/rounded-cube.step', planPath: '/CAM/rounded-cube.touchnc', rev: 'step2', planRev: 'plan2'};
  const setup = async () => {
    const copied = addSetupCopy(emptyPlan(roundedModel()), 'Setup 1');
    if (!copied.ok) throw new Error(copied.error);
    const original = text(planFileOf(copied.plan));
    const bridge = electronBridge(new Map([['/cad/rounded-cube.touchnc', original]]));
    bridge.removeLocalJob = jest.fn().mockResolvedValue({ok: true});
    bridge.createLocalJob = jest.fn();
    (window as any).touchncCam = bridge;
    mountCam();
    await loadLocal(ROUNDED);
    tap('cam-tab-setup-2');
    jest.spyOn(cloud, 'pickDropboxFolder').mockResolvedValue('/CAM');
    return {bridge, original};
  };

  test('[E224] [R267] handoff keeps the active setup, commits the target session first and retires the old savers', async () => {
    const {bridge, original} = await setup();
    const create = jest.spyOn(cloud, 'createDropboxJob').mockResolvedValue(destination);
    bridge.removeLocalJob.mockImplementation(async () => {
      expect(bridge.saveSession.mock.calls.at(-1)[0]).toMatchObject({source: 'dropbox', sourcePath: destination.stepPath,
        rev: 'step2', planPath: destination.planPath, planRev: 'plan2', pendingSave: false});
      return {ok: true};
    });
    await move('dropbox');
    const [folder, name, step, plan] = create.mock.calls[0];
    expect([folder, name]).toEqual(['/CAM', 'rounded-cube.step']);
    expect(step).toEqual(ROUNDED);
    expect(JSON.parse(text(plan)).activeSetupName).toBe('Setup 2');
    expect(bridge.removeLocalJob).toHaveBeenCalledWith({stepPath: '/cad/rounded-cube.step',
      planPath: '/cad/rounded-cube.touchnc', stepKnown: contentHash(ROUNDED), planKnown: contentHash(Uint8Array.from(Buffer.from(original)))});
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/rounded-cube.step');
    expect(document.getElementById('cam-tab-setup-2')!.dataset.active).toBe('true');
    dbx.upload.mockResolvedValue({path: destination.planPath, rev: 'plan3', conflict: false});
    tap('cam-tab-setup-1');
    await bridge.flushBeforeClose!();
    expect(dbx.upload).toHaveBeenCalledWith(destination.planPath, expect.any(Uint8Array), 'plan2', expect.anything());
    expect(bridge.writePlan).not.toHaveBeenCalled();
    expect(bridge.writeStep).not.toHaveBeenCalled();
  });

  test('[E225] [R267] picker cancellation and failed verification retain both original files and resume saving', async () => {
    const {bridge} = await setup();
    bridge.createLocalJob.mockResolvedValue({ok: false, cancelled: true});
    await move('local');
    expect(bridge.removeLocalJob).not.toHaveBeenCalled();
    jest.spyOn(cloud, 'createDropboxJob').mockRejectedValue(new Error('Verification failed'));
    await move('dropbox');
    expect(bridge.removeLocalJob).not.toHaveBeenCalled();
    expect(messages.entries.some(e => e.text.includes('Move failed: Verification failed'))).toBe(true);
    await bridge.flushBeforeClose!();
    expect(bridge.writePlan.mock.calls.at(-1)[0]).toBe('/cad/rounded-cube.touchnc');
  });

  test('[E225] [R267] changed originals remain protected after a successful destination switch', async () => {
    const {bridge} = await setup();
    bridge.removeLocalJob.mockResolvedValue({ok: false, error: 'File changed'});
    jest.spyOn(cloud, 'createDropboxJob').mockResolvedValue(destination);
    await move('dropbox');
    expect(messages.entries.some(e => e.text.includes('Original cleanup incomplete: File changed'))).toBe(true);
    expect(document.getElementById('step-info')!.textContent).toContain(destination.stepPath);
  });

  test('[E225] [R267] failure to persist the new active target never authorizes deletion', async () => {
    const {bridge} = await setup();
    bridge.saveSession.mockResolvedValue(false);
    jest.spyOn(cloud, 'createDropboxJob').mockResolvedValue(destination);
    await move('dropbox');
    expect(bridge.removeLocalJob).not.toHaveBeenCalled();
    expect(messages.entries.some(e => e.text.includes('Could not save the new session'))).toBe(true);
  });
});

test('[E224] [R267] moving Dropbox to Local switches both savers and checks the downloaded revisions before removal', async () => {
  const bridge = electronBridge(new Map());
  bridge.createLocalJob = jest.fn(async () => ({ok: true, stepPath: '/shop/Part.step', planPath: '/shop/Part.touchnc'}));
  bridge.writePlan.mockResolvedValue({ok: true, path: '/shop/Part.touchnc', diverted: false});
  (window as any).touchncCam = bridge;
  const planData = planFileOf(emptyPlan(roundedModel()));
  dbx.getMetadata.mockResolvedValue({name: 'Part.touchnc', path: '/Part.touchnc', isDir: false, rev: 'p1'});
  dbx.download.mockImplementation(async (p: string) => p == '/Part.step'
      ? {bytes: ROUNDED, path: p, name: 'Part.step', rev: 's1'}
      : {bytes: planData, path: p, name: 'Part.touchnc', rev: 'p1'});
  const remove = jest.spyOn(cloud, 'removeDropboxJob').mockResolvedValue();
  mountCam();
  const tap = (id: string) => document.getElementById(id)!.click();
  tap('step-open');
  tap('step-open-dropbox');
  lastDropboxAction({name: 'Part.step', path: '/Part.step', isDir: false, rev: 's1'});
  await settle();
  tap('step-move');
  tap('step-move-local');
  await settle();
  expect(remove).toHaveBeenCalledWith({stepPath: '/Part.step', planPath: '/Part.touchnc',
    rev: 's1', planRev: 'p1', stepKnown: contentHash(ROUNDED), planKnown: contentHash(planData)}, expect.any(Function));
  expect(bridge.saveSession.mock.calls.at(-1)[0]).toMatchObject({source: 'local', sourcePath: '/shop/Part.step', planPath: '/shop/Part.touchnc'});
  const written = bridge.createLocalJob.mock.calls[0][0];
  expect(written.step).toEqual(ROUNDED);
  tap('cam-setup-summary');
  (document.querySelector('#cam-setup-pane [data-up-axis="+X"]') as HTMLButtonElement).click();
  tap('cam-setup-dialog-close');
  await bridge.flushBeforeClose!();
  expect(bridge.writePlan).toHaveBeenCalledWith('/shop/Part.touchnc', expect.any(String), contentHash(written.plan));
  expect(dbx.upload).not.toHaveBeenCalled();
});
