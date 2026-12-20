/**
 * DOM tests for the CAM plan embedded in the STEP file ([R136]-[R145]): loading, tool matching,
 * saving back to local and SD files, the Electron close handshake and the browser Download.
 */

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
jest.mock('../tabs', () => ({selectTab: jest.fn()}));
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
import {emptyPlan, MachiningPlan, setPlan} from '../../cam/machiningPlan';
import {buildCamDocument, embedCamDocument, EmbeddedTool} from '../../cam/camEmbed';
import {embedCamBlock, stripCamBlock} from '../../cam/stepCamBlock';
import {SESSION_FLAG_KEY, stepFingerprint} from '../../cam/camStorage';
import {dropbox} from '../../fs/dropboxdialog';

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

async function loadLocal(bytes: Uint8Array, name = 'rounded-cube.step') {
  const input = document.getElementById('step-file-input') as HTMLInputElement;
  const file = new File([bytes as BlobPart], name);
  Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.slice().buffer});
  Object.defineProperty(input, 'files', {value: [file], configurable: true});
  input.dispatchEvent(new Event('change'));
  await settle();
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

describe('CAM plan embedded in the STEP file (stepPanel.ts)', () => {
  test('[R138] [R144] [R120] an embedded plan loads from the STEP file; a browser-local file offers Download with the current plan embedded', async () => {
    mountCam();
    await loadLocal(embedded());
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('Ball pocket');
    expect(localStorage.getItem('touchnc.cam.plans')).toBeNull();

    const download = document.getElementById('step-download') as HTMLButtonElement;
    expect(download.style.display).toBe('');
    let blob: Blob | undefined;
    (URL as any).createObjectURL = jest.fn((b: Blob) => {
      blob = b;
      return 'blob:x';
    });
    (URL as any).revokeObjectURL = jest.fn();
    download.click();
    const bytes = await readBlob(blob!);
    expect(latin1(bytes)).toContain('/* TOUCHNC-CAM v1');
    expect(latin1(bytes).replace(/\r?\n/g, '')).toContain('"name":"Ball pocket"');
    expect(Buffer.from(stripCamBlock(bytes)).equals(Buffer.from(ROUNDED))).toBe(true);

    (document.getElementById('step-clear') as HTMLButtonElement).click();
    expect(download.style.display).toBe('none');
  });

  test('[E74] [R138] [M19] a malformed CAM block is ignored with a warning and opens with guessed Setup 1 and Plan (0)', async () => {
    const warn = jest.spyOn(messages, 'warning');
    mountCam();
    await loadLocal(embedCamBlock(ROUNDED, '{"format":"touchnc-cam","version":1,"plan":{"na'), 'Body.STEP');
    expect(warn).toHaveBeenCalledWith('Body.STEP: CAM plan in the file is unreadable; ignored.');
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
  });

  test('[E75] [R139] [M20] a different tool in the slot asks: Use T4 adds it there and renumbers; Overwrite T3 replaces T3; Skip plan writes nothing', async () => {
    processTools('[TOOLS:1,Reference endmill,0;2,3mm flat,0;3,3mm drill,0;4,--,0;5,--,0]');
    let savedSession: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { savedSession = s; return true; }),
      loadSession: jest.fn(async () => savedSession),
      clearSession: jest.fn(async () => { savedSession = null; return true; }),
    };
    mountCam();
    const send = sendCommandAndGetStatus as jest.Mock;

    // Use T4
    await loadLocal(embedded());
    const dialog = document.getElementById('cam-tool-conflict')!;
    expect(dialog.textContent).toContain('Tool conflict');
    expect(dialog.textContent).toContain('rounded-cube.step uses T3 6mm ball 2FL (BALL Ø6 2FL), but T3 in the tool table is 3mm drill');
    expect([...dialog.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Skip plan', 'Use T4', 'Overwrite T3']);
    expect(send.mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);  // nothing written before the answer
    (document.getElementById('cam-tool-renumber') as HTMLButtonElement).click();
    await settle();
    expect(send).toHaveBeenCalledWith('$T4=6mm ball 2FL,0');
    expect(send.mock.calls.some(c => String(c[0]).startsWith('$T3='))).toBe(false);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);
    // the renumbered plan is embedded in the saved session copy
    expect(savedSession).toBeTruthy();
    expect(latin1(savedSession.bytes).replace(/\r?\n/g, '')).toContain('"number":4');
    expect(latin1(savedSession.bytes).replace(/\r?\n/g, '')).not.toContain('"number":3');

    // Overwrite T3
    processTools('[TOOLS:3,3mm drill,0;4,--,0]');
    send.mockClear();
    await loadLocal(embedded());
    (document.getElementById('cam-tool-overwrite') as HTMLButtonElement).click();
    await settle();
    expect(send).toHaveBeenCalledWith('$T3=6mm ball 2FL,0');
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);

    // Skip plan
    processTools('[TOOLS:3,3mm drill,0;4,--,0]');
    send.mockClear();
    await loadLocal(embedded());
    (document.getElementById('cam-tool-skip') as HTMLButtonElement).click();
    await settle();
    expect(send.mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
  });

  test('[R139] the same tool in its slot is used as is and an empty slot gets the embedded tool, without asking', async () => {
    processTools('[TOOLS:1,Reference endmill,0;2,--,0;3,6mm ball 2FL,0;4,--,0]');
    mountCam();
    const p = plan(3, BALL.name, {type: 'BALL', diameterMm: 6, flutes: 2});
    p.operations[1] = {...p.operations[1], tool: {...p.operations[1].tool, number: 2, description: '12mm 90deg chamfer'}};
    await loadLocal(embedded(p, [BALL, {number: 2, name: '12mm 90deg chamfer', type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90}]));
    expect(document.getElementById('cam-tool-conflict')).toBeNull();
    expect(sendCommandAndGetStatus).toHaveBeenCalledWith('$T2=12mm 90deg chamfer,0');
    expect((sendCommandAndGetStatus as jest.Mock).mock.calls.some(c => String(c[0]).startsWith('$T3='))).toBe(false);
  });

  test('[R140] [R143] [R145] [C3] in Electron a local file is saved back through the bridge (not on load), and before the window closes', async () => {
    let flushBeforeClose: (() => Promise<void>) | undefined;
    const bridge = {
      grantFile: jest.fn(async () => '/cad/rounded-cube.step'),
      writeStep: jest.fn(async (p: string) => ({ok: true, path: p, diverted: false})),
      saveSession: jest.fn(async (_s: any) => true),
      loadSession: jest.fn(async () => null),
      clearSession: jest.fn(async () => true),
      onFlushBeforeClose: jest.fn((h: () => Promise<void>) => (flushBeforeClose = h)),
    };
    (window as any).touchncCam = bridge;
    mountCam();
    expect(flushBeforeClose).toBeDefined();
    await loadLocal(ROUNDED);
    expect(bridge.grantFile).toHaveBeenCalled();
    expect((document.getElementById('step-download') as HTMLElement).style.display).toBe('none');
    expect(bridge.writeStep).not.toHaveBeenCalled();  // loading never writes

    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(bridge.writeStep).not.toHaveBeenCalled();  // 2 s debounce
    await flushBeforeClose!();
    expect(bridge.writeStep).toHaveBeenCalledTimes(1);
    const [p, bytes] = bridge.writeStep.mock.calls[0] as unknown as [string, Uint8Array];
    expect(p).toBe('/cad/rounded-cube.step');
    expect(latin1(bytes).replace(/\r?\n/g, '')).toContain('"shape":"tube"');
    expect(Buffer.from(stripCamBlock(bytes)).equals(Buffer.from(ROUNDED))).toBe(true);
    // the session copy has the latest plan and the original path
    const session = (bridge.saveSession.mock.calls.at(-1) as any[])[0];
    expect(session).toMatchObject({fileName: 'rounded-cube.step', source: 'local', sourcePath: '/cad/rounded-cube.step', pendingSave: false});
    expect(latin1(session.bytes).replace(/\r?\n/g, '')).toContain('"shape":"tube"');
  });

  test('[R141] [I1] an SD file is saved on close only once the machine is idle: temp upload, delete, rename', async () => {
    const calls: string[] = [];
    let sdFile = ROUNDED;
    let uploaded: { name: string, bytes?: Uint8Array } | undefined;
    (globalThis as any).fetch = jest.fn(async (url: string, init?: any) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method == 'POST') {
        const file = (init.body as FormData).get('myfile[]') as File;
        uploaded = {name: file.name, bytes: await readBlob(file)};
        return {ok: true, status: 200, text: async () => '{"files":[],"path":"/","status":"Ok"}'};
      }
      if (url.startsWith('/SD/')) {
        return {ok: true, status: 200, arrayBuffer: async () => sdFile.slice().buffer};
      }
      if (url.includes('action=rename')) sdFile = uploaded!.bytes!;
      return {ok: true, status: 200, text: async () => '{"files":[],"path":"/","status":"Ok"}'};
    });
    mountCam();
    (document.getElementById('step-open-sd') as HTMLButtonElement).click();
    lastFSDialogArgs.action(new FSFile('part.step', '/jobs/part.step', ROUNDED.length, false));
    await settle();
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();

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
      'GET /SD/jobs/part.step',
      'POST /upload',
      'GET /upload?action=delete&filename=part.step&path=%2Fjobs%2F',
      'GET /upload?action=rename&filename=part.step.touchnc.tmp&path=%2Fjobs%2F&newname=part.step',
    ]);
    expect(uploaded!.name).toBe('/jobs/part.step.touchnc.tmp');
    expect(latin1(sdFile).replace(/\r?\n/g, '')).toContain('"shape":"tube"');
    expect(Buffer.from(stripCamBlock(sdFile)).equals(Buffer.from(ROUNDED))).toBe(true);
  });

  test('[R138] [R140] [R143] opening a plain STEP file ignores any legacy localStorage plan and writes edits to the STEP file on close', async () => {
    localStorage.setItem('touchnc.cam.plans', JSON.stringify({[stepFingerprint(ROUNDED)]: {version: 1, plan: plan(1, 'Reference endmill', {type: 'FLAT', diameterMm: 10})}}));
    let flushBeforeClose: (() => Promise<void>) | undefined;
    const bridge = {
      grantFile: jest.fn(async () => '/cad/rounded-cube.step'),
      writeStep: jest.fn(async (filePath: string) => ({ok: true, path: filePath, diverted: false})),
      saveSession: jest.fn(async (_s: any) => true),
      loadSession: jest.fn(async () => null),
      clearSession: jest.fn(async () => true),
      onFlushBeforeClose: jest.fn((h: () => Promise<void>) => (flushBeforeClose = h)),
    };
    (window as any).touchncCam = bridge;
    mountCam();
    await loadLocal(ROUNDED);
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(bridge.writeStep).not.toHaveBeenCalled();  // still debounced (2 s)
    await flushBeforeClose!();
    expect(bridge.writeStep).toHaveBeenCalledTimes(1);
    const [writtenPath, bytes] = bridge.writeStep.mock.calls[0] as unknown as [string, Uint8Array];
    expect(writtenPath).toBe('/cad/rounded-cube.step');
    expect(latin1(bytes)).toContain('/* TOUCHNC-CAM v1');
    expect(latin1(bytes).replace(/\r?\n/g, '')).toContain('"shape":"tube"');
    expect(Buffer.from(stripCamBlock(bytes)).equals(Buffer.from(ROUNDED))).toBe(true);
  });

  test('[R175] [R176] [R143] [U62] a STEP file opened from Dropbox shows its source, and the plan is uploaded rev-checked when the file closes', async () => {
    let flushBeforeClose: (() => Promise<void>) | undefined;
    const bridge = {
      saveSession: jest.fn(async (_s: any) => true),
      loadSession: jest.fn(async () => null),
      clearSession: jest.fn(async () => true),
      onFlushBeforeClose: jest.fn((h: () => Promise<void>) => (flushBeforeClose = h)),
    };
    (window as any).touchncCam = bridge;
    dbx.download.mockResolvedValue({bytes: ROUNDED, path: '/CAM/Part.step', name: 'Part.step', rev: 'r0'});
    dbx.upload.mockImplementation(async (p: string) => ({path: p, name: 'Part.step', rev: 'r1', conflict: false}));
    mountCam();
    const open = document.getElementById('step-open-dropbox') as HTMLButtonElement;
    expect(open.textContent).toBe('Open Dropbox\u2026');
    open.click();
    lastDropboxAction({name: 'Part.step', path: '/CAM/Part.step', isDir: false, size: ROUNDED.length, rev: 'r0'});
    await settle();
    expect(dbx.download).toHaveBeenCalledWith('/CAM/Part.step');
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');
    expect((document.getElementById('step-download') as HTMLElement).style.display).toBe('none');
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0'});
    expect(dbx.upload).not.toHaveBeenCalled();  // loading never writes

    currentState.name = 'Run';  // Dropbox is not the controller: no machine-state restriction
    (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
    expect(dbx.upload).not.toHaveBeenCalled();  // 2 s debounce
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', pendingSave: true, rev: 'r0'});
    await flushBeforeClose!();
    expect(dbx.upload).toHaveBeenCalledTimes(1);
    const [p, bytes, rev] = dbx.upload.mock.calls[0];
    expect([p, rev]).toEqual(['/CAM/Part.step', 'r0']);
    expect(latin1(bytes).replace(/\r?\n/g, '')).toContain('"shape":"tube"');
    expect(Buffer.from(stripCamBlock(bytes)).equals(Buffer.from(ROUNDED))).toBe(true);
    expect(bridge.saveSession.mock.calls.at(-1)![0]).toMatchObject({source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r1', pendingSave: false});
  });

  test('[R177] [R120] a restored Dropbox session loads a newer rev from Dropbox, else its cached copy', async () => {
    let session: any = {fileName: 'Part.step', source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', pendingSave: false, bytes: ROUNDED};
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { session = s; return true; }),
      loadSession: jest.fn(async () => session),
      clearSession: jest.fn(async () => true),
    };
    localStorage.setItem(SESSION_FLAG_KEY, '1');
    dbx.getMetadata.mockResolvedValue({name: 'Part.step', path: '/CAM/Part.step', isDir: false, size: 1, rev: 'r5'});
    dbx.download.mockResolvedValue({bytes: embedded(), path: '/CAM/Part.step', name: 'Part.step', rev: 'r5'});
    mountCam();
    await settle(10);
    expect(dbx.getMetadata).toHaveBeenCalledWith('/CAM/Part.step', expect.anything());
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(2);  // the newer file's plan
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');

    // offline: the cached copy
    document.body.innerHTML = '';
    session = {fileName: 'Part.step', source: 'dropbox', sourcePath: '/CAM/Part.step', rev: 'r0', pendingSave: false, bytes: ROUNDED};
    dbx.getMetadata.mockRejectedValue(new Error('Failed to fetch'));
    dbx.download.mockClear();
    mountCam();
    await settle(10);
    expect(dbx.download).not.toHaveBeenCalled();
    expect(document.querySelectorAll('#cam-plan-pane .camPlanOp')).toHaveLength(0);
    expect(document.getElementById('step-info')!.textContent).toContain('Dropbox: /CAM/Part.step');
  });
});
