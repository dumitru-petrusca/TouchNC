/**
 * DOM tests for the op-card verification row of the deviation analysis ([R126], [R127]).
 */

// These UI tests stub the native TS/WASM engine ([R159], its own suites are under src/cam/native)
// with `mockEngine.generate`; background run-time estimates (requests without STEP bytes) are not run.
const mockEngine: { generate?: (req: any) => Promise<any> } = {};
jest.mock('../../cam/native/nativeCamEngine', () => ({
  ...jest.requireActual('../../cam/native/nativeCamEngine'),
  generateNativeRequest: (req: any) => req.stepBytes?.length && mockEngine.generate
      ? mockEngine.generate(req)
      : Promise.resolve({ok: false, gcode: '', operations: [], error: 'no engine stub'}),
}));
afterEach(() => {
  mockEngine.generate = undefined;
});

let lastViewer: any;
let lastSelectionCb: ((sel: any) => void) | undefined;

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
    capturePngBase64 = jest.fn(() => 'FAKEPNG');
    setView = jest.fn();
    fit = jest.fn();
    resize = jest.fn();
    dispose = jest.fn();
    constructor(_container: HTMLElement, onSelectionChanged?: (sel: any) => void) {
      lastViewer = this;
      lastSelectionCb = onSelectionChanged;
    }
  }
  return {StepViewer3D};
});

jest.mock('./preview3d', () => ({
  ConversationalPreview3D: class {
    root = document.createElement('div');
    setVisible = jest.fn();
    updateToolPosition = jest.fn();
    renderProgram = jest.fn(() => ({valid: true, durationText: '~0:10', passes: 1, errors: [], warnings: []}));
  },
}));

jest.mock('../../toolpath/stockSim', () => ({
  simulateStock: jest.fn(async () => ({
    positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
    colors: new Float32Array([0.8, 0.7, 0.5, 0.8, 0.7, 0.5, 0.8, 0.7, 0.5]),
    legend: [],
    volume: 100,
    removedVolume: 12,
    levels: 1,
    warnings: [],
    millis: 1,
  })),
}));

jest.mock('../program', () => ({
  loadGeneratedGCode: jest.fn(),
  runLoadedProgram: jest.fn(),
}));

jest.mock('../../http/http', () => ({
  ...jest.requireActual('../../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

const selectTabMock = jest.fn();
jest.mock('../tabs', () => ({selectTab: (...args: any[]) => selectTabMock(...args), isOfflineStandIn: () => false}));

let lastFSDialogArgs: any;
jest.mock('../../fs/fsdialog', () => ({
  FSDialog: class {
    constructor(type: any, action: any, filter?: any) {
      lastFSDialogArgs = {type, action, filter};
    }
  },
}));

class NoopResizeObserver {
  observe() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = NoopResizeObserver;
(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0);
  return 1;
};
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

import * as fs from 'fs';
import * as path from 'path';
import {manualPage} from '../conversational';
import {camPage} from '../camPage';

/** Builds the CAM tab and selects it (its content joins the page, then onSelect runs). */
function mountCam() {
  const page = camPage();
  document.body.appendChild(page.content);
  page.onSelect?.();
  return page;
}
import {FSFile, FSType} from '../../fs/fs';
import {processModal} from '../../machine/modal';
import {messages} from '../../messages/messages';
import {preferences, TAB_PREFERENCES, TAB_PROGRAM} from '../../config/preferences';
import {loadGeneratedGCode} from '../program';
import {preferencesChannel} from '../../events/eventbus';
import {OcctResult} from '../../step/stepModel';
import {resetOcctLoaderForTests, setStepParserForTests} from '../../step/occtLoader';
import {feedOptText, formatCycleTimeDisplay} from './stepPanel';
import {sendCommandAndGetStatus} from '../../http/http';
import {tools} from '../../machine/tools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const CUBE_BYTES = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/cube-10x10.stp')));
const ROUNDED_BYTES = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/rounded-cube.step')));
let cubeOcctResult: OcctResult;
let roundedOcctResult: OcctResult;

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeAll(async () => {
  const occt = await occtImportJs();
  cubeOcctResult = occt.ReadStepFile(CUBE_BYTES, {linearUnit: 'millimeter'});
  roundedOcctResult = occt.ReadStepFile(ROUNDED_BYTES, {linearUnit: 'millimeter'});
});

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  lastViewer = undefined;
  lastSelectionCb = undefined;
  lastFSDialogArgs = undefined;
  selectTabMock.mockClear();
  resetOcctLoaderForTests();
  processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
  messages.clear();
  jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
  jest.spyOn(preferences, 'geminiModel').mockReturnValue('gemini-4-hydrogen');
  jest.spyOn(preferences, 'geminiThinkingLevel').mockReturnValue('medium');
});

afterEach(() => {
  jest.restoreAllMocks();
});


const GCODE = [
  '(STOCK L=10.000 W=10.000 H=10.000)',
  '(3mm flat 2FL)',
  '(TOOL T1 TYPE=FLAT D=3.000)',
  'G21 G90 G17 G54',
  '(Rough pocket)',
  'M3 S12000',
  'G0 Z5',
  'G0 X0 Y0',
  'G1 Z-2 F200',
  'G1 X2 F800',
  'G0 Z5',
  '(Finish pocket)',
  'G0 X0 Y0',
  'G1 Z-3 F200',
  'G1 X3 F800',
  'G0 Z5',
  'M5',
  'M30',
  '',
].join('\n');

function engineReply(req: any, verdictKind: 'pass' | 'gouge'): any {
  const ops = req.operations;
  const gouging = verdictKind == 'gouge';
  const leftOp = (o: any, i: number) => ({
    id: o.id, name: o.name, toleranceMm: o.toleranceMm ?? 0.02, stockToLeaveMm: o.stockToLeaveMm ?? 0, checked: true,
    ...(o.contextOnly ? {context: true} : {}),
    faceCount: 2, samples: 400, resolutionMm: 0.6, maxMm: i == 0 ? 3.7 : 0.254, robustMaxMm: i == 0 ? 0.25 : 0.254,
    robustExcessMm: 0.004, robustUnderMm: 0, meanMm: 0.1, inTolPercent: 100,
    worst: {faceId: 7, xMm: 4, yMm: 1, zMm: -3, leftoverMm: i == 0 ? 3.7 : 0.254},
    overPercent: 0, underPercent: 0, restPercent: 0, undercutPercent: 0, overOnFloorsPercent: 0,
    // the first op leaves the corners for the second op
    leftForLater: i == 0 && ops.length > 1 ? [{id: ops[1].id, name: ops[1].name, percent: 12, robustMaxMm: 3.7, maxMm: 3.7}] : [],
    faces: [{faceId: 6, kind: 'floor', expectedMm: 0, samples: 200, resolutionMm: 0.6, maxMm: 0.01, robustMaxMm: 0.01, meanMm: 0, minMm: 0, inTolPercent: 100, overPercent: 0, underPercent: 0, restPercent: 0, undercutPercent: 0}],
  });
  return {
    ok: true,
    gcode: GCODE,
    operations: ops.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 5, ...(o.contextOnly ? {context: true} : {})})),
    gouge: {
      checked: true, toleranceMm: 0.02, ok: !gouging, volumeMm3: gouging ? 3.2 : 0,
      maxDepthMm: gouging ? 0.5 : 0, locationCount: gouging ? 1 : 0,
      locations: gouging ? [{opId: ops[0].id, opName: ops[0].name, xMm: 1, yMm: 0, zMm: -2.5, zMinMm: -3, zMaxMm: -2, volumeMm3: 3.2, depthMm: 0.5}] : [],
      operations: ops.map((o: any, i: number) => ({id: o.id, name: o.name, volumeMm3: gouging && i == 0 ? 3.2 : 0, maxDepthMm: gouging && i == 0 ? 0.5 : 0, toleranceMm: o.toleranceMm ?? 0.02})),
    },
    leftover: {
      checked: true, seconds: 0.1,
      operations: ops.map(leftOp),
      ...(req.planCheck ? {plan: {
        opIds: ops.map((o: any) => o.id), toleranceMm: 0.02, checked: true, faceCount: 3, samples: 600, resolutionMm: 0.6,
        maxMm: 0.03, robustMaxMm: 0.012, robustExcessMm: 0.012, robustUnderMm: 0, meanMm: 0.004, inTolPercent: 99.6,
        overPercent: 0.4, underPercent: 0, restPercent: 0, undercutPercent: 0, overOnFloorsPercent: 0, faces: [],
      }} : {}),
    },
  };
}

describe('CAM op-card verification row and Verify button (stepPanel.ts)', () => {
  test('[E77] [E64] [R146] [R119] [R127] [R126] [R128] [R129] [R130] [R135] [R106] op-card preview skips checks; Verify button populates verdict rows and left-for-later notes', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    let kind: 'pass' | 'gouge' = 'pass';
    let verifyGate: (() => void) | undefined;
    const genMock = jest.fn(async (req: any): Promise<any> => {
      if (verifyGate) {
        await new Promise<void>(resolve => {
          const release = verifyGate!;
          verifyGate = () => {
            release();
            resolve();
          };
        });
      }
      return engineReply(req, kind);
    });
    mockEngine.generate = genMock;

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'p1', name: 'set_plan', arguments: {
            name: 'Two pockets',
            operations: [
              {type: 'pocket', name: 'Rough pocket', toolNumber: 1, faceIds: [6], stockToLeaveMm: 0.25},
              {type: 'pocket', name: 'Finish pocket', toolNumber: 1, faceIds: [6], toleranceMm: 0.05},
            ],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Plan ready.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `v${calls}`, steps})};
    }) as any;

    try {
      mountCam();
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 3; i++) await flush();
      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      input.value = 'Plan pockets';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      const cards = () => [...document.querySelectorAll('.camPlanOp')] as HTMLElement[];
      const verifyBtn = document.getElementById('cam-plan-verify') as HTMLButtonElement;
      const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
      expect(cards()).toHaveLength(2);
      expect(cards()[1].textContent).toContain('Tol');
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement).dataset.verdict)).toEqual(['unverified', 'unverified']);
      expect(document.querySelector('.camPlanRemove')).toBeNull();
      // no plan summary box; top bar has the secondary Verify button beside Generate G-code ([R146])
      expect(document.querySelector('.camPlanVerifyAll')).toBeNull();
      expect(verifyBtn).not.toBeNull();
      expect(verifyBtn.closest('#cam-file-bar')).not.toBeNull();
      expect(verifyBtn.style.display).toBe('');
      expect(verifyBtn.disabled).toBe(false);
      expect(verifyBtn.textContent).toBe('Verify');

      // Clicking Unverified opens the verification details dialog without toggling the card
      const unvBadge = cards()[0].querySelector('.camVerifyBadge') as HTMLButtonElement;
      expect(unvBadge.textContent).toBe('Unverified');
      unvBadge.click();
      await flush();
      expect(document.getElementById('cam-verify-dialog')!.textContent).toContain('not been verified yet');
      expect(document.getElementById('cam-verify-dialog-run')).not.toBeNull();
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();
      await flush();
      expect(document.getElementById('cam-verify-dialog')).toBeNull();

      // Tapping card 2 alone previews ONLY card 2 (card 1 is sent as context only, for rest machining)
      // with NO gougeCheck / deviationCheck ([R119], [E77])
      cards()[1].click();
      for (let i = 0; i < 8; i++) await flush();
      expect(genMock).toHaveBeenCalledTimes(1);
      const previewReq = genMock.mock.calls[0][0];
      expect(previewReq.gougeCheck).toBeUndefined();
      expect(previewReq.deviationCheck).toBeUndefined();
      expect(previewReq.planCheck).toBeUndefined();
      expect(previewReq.operations.map((o: any) => [o.name, !!o.contextOnly, o.toleranceMm])).toEqual([
        ['Rough pocket', true, undefined],
        ['Finish pocket', false, 0.05],
      ]);
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement).dataset.verdict)).toEqual(['unverified', 'unverified']);

      // Clicking Verify runs the full setup deviation analysis ([R146]) and shows Verifying… while in flight
      let released = false;
      verifyGate = () => { released = true; };
      messages.clear();
      verifyBtn.click();
      await flush();
      expect(verifyBtn.textContent).toBe('Verifying\u2026');
      expect(verifyBtn.disabled).toBe(true);
      expect(genBtn.disabled).toBe(true);
      verifyGate!();
      verifyGate = undefined;
      for (let i = 0; i < 8; i++) await flush();

      expect(released).toBe(true);
      expect(verifyBtn.textContent).toBe('Verify');
      expect(verifyBtn.disabled).toBe(false);
      expect(genBtn.disabled).toBe(false);
      expect(selectTabMock).not.toHaveBeenCalled();
      expect(messages.entries.filter(m => m.level == 'info')).toHaveLength(0);  // no noisy toast on success
      expect(genMock).toHaveBeenCalledTimes(2);
      const req = genMock.mock.calls[1][0];
      expect(req).toMatchObject({deviationCheck: true, gougeCheck: true, planCheck: true});
      expect(req.operations.map((o: any) => [o.name, !!o.contextOnly, o.toleranceMm])).toEqual([
        ['Rough pocket', false, undefined],
        ['Finish pocket', false, 0.05],
      ]);

      // Every op header gets a verdict badge; tapping it opens the details dialog ([R127])
      const badges = cards().map(c => c.querySelector('.camPlanVerify') as HTMLButtonElement);
      expect(badges.map(b => b.dataset.verdict)).toEqual(['pass', 'pass']);
      expect(badges[0].textContent).toBe('Pass');
      expect(badges[0].title).toContain('3.70 mm left for op 2 (Finish pocket)');

      badges[0].click();
      await flush();
      const dlg0 = document.getElementById('cam-verify-dialog')!;
      expect(dlg0.textContent).toContain('Leftover max');
      expect(dlg0.textContent).toContain('0.25 mm');  // robust, not the raw 3.70
      expect(dlg0.textContent).toContain('3.70 mm (Face #7) at X4.00 Y1.00 Z-3.00');
      expect(dlg0.textContent).toContain('\u2192 3.70 mm (Finish pocket)');
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();
      await flush();

      badges[1].click();
      await flush();
      const dlg1 = document.getElementById('cam-verify-dialog')!;
      expect(dlg1.textContent).toContain('0.00 mm');
      expect(dlg1.textContent).toContain('0.25 mm');
      expect(dlg1.textContent).toContain('100%');
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();
      await flush();

      expect(document.querySelector('.camPlanVerifyAll')).toBeNull();

      // Inches (G20) reformat the details dialog
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
      for (let i = 0; i < 2; i++) await flush();
      (cards()[1].querySelector('.camPlanVerify') as HTMLButtonElement).click();
      await flush();
      expect(document.getElementById('cam-verify-dialog')!.textContent).toContain('0.010 in');
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();
      await flush();
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
      for (let i = 0; i < 2; i++) await flush();

      // Tapping card 1 now previews without running checks and keeps the existing verdict badges
      cards()[1].click();  // deselect
      cards()[0].click();
      for (let i = 0; i < 8; i++) await flush();
      expect(genMock.mock.calls[2][0].deviationCheck).toBeUndefined();
      expect(genMock.mock.calls[2][0].gougeCheck).toBeUndefined();
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement | null)?.dataset.verdict)).toEqual(['pass', 'pass']);

      // Editing the setup resets badges to unverified; clicking a card does NOT re-verify; Verify re-runs analysis
      kind = 'gouge';
      cards()[0].click();  // deselect
      // a setup action that changes nothing keeps the verdicts: they are keyed by content ([R133])
      (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
      (document.getElementById('cam-stock-box') as HTMLButtonElement).click();
      (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
      (document.querySelector('#cam-sub-tabs [data-active="true"]') as HTMLButtonElement).click();
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement | null)?.dataset.verdict)).toEqual(['pass', 'pass']);
      (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
      (document.getElementById('cam-stock-cylinder') as HTMLButtonElement).click();  // setup change resets badges
      (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
      (document.querySelector('#cam-sub-tabs [data-active="true"]') as HTMLButtonElement).click();
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement).dataset.verdict)).toEqual(['unverified', 'unverified']);
      cards()[0].click();
      for (let i = 0; i < 8; i++) await flush();
      expect(genMock.mock.calls.at(-1)![0].deviationCheck).toBeUndefined();
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement).dataset.verdict)).toEqual(['unverified', 'unverified']);

      verifyBtn.click();
      for (let i = 0; i < 8; i++) await flush();
      expect(genMock.mock.calls.at(-1)![0]).toMatchObject({deviationCheck: true, gougeCheck: true, planCheck: true});
      const badge = cards()[0].querySelector('.camVerifyBadge') as HTMLButtonElement;
      expect(badge.dataset.verdict).toBe('gouge');
      expect(badge.textContent).toBe('Gouge');
      expect(badge.title).toContain('gouges the part 0.500 mm deep');
      const selectedBefore = cards()[0].className;
      badge.click();
      await flush();
      const gougeDlg = document.getElementById('cam-verify-dialog')!;
      expect(gougeDlg.textContent).toContain('Gouge');
      expect(gougeDlg.textContent).toContain('0.50 mm');
      expect(gougeDlg.textContent).toContain('Gouge 0.50 mm at X1.00 Y0.00 Z-3.00');
      expect(cards()[0].className).toBe(selectedBefore);
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();
      await flush();

      // Verify failure surfaces error inline and logs to messages without leaving CAM
      genMock.mockResolvedValueOnce({ok: false, gcode: '', operations: [], error: 'Rough pocket: engine error'});
      verifyBtn.click();
      for (let i = 0; i < 6; i++) await flush();
      expect(document.getElementById('cam-plan-status')!.textContent).toContain('Rough pocket: engine error');
      expect(messages.entries.some(m => m.level == 'error' && m.text.includes('Rough pocket: engine error'))).toBe(true);

      // Editing the setup resets badges to unverified (same lifetime as the preview cache)
      (document.getElementById('step-stock') as HTMLButtonElement).click();  // the shared stock dialog ([R195])
      (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
      (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement).click();
      (document.querySelector('#cam-sub-tabs [data-active="true"]') as HTMLButtonElement).click();
      await flush();
      expect(cards().map(c => (c.querySelector('.camPlanVerify') as HTMLElement).dataset.verdict)).toEqual(['unverified', 'unverified']);
      expect(document.querySelector('.camPlanVerifyAll')).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });

  test('[R108] op cards display formatted estimated run time from generated/verified cycleTime', async () => {
    expect(formatCycleTimeDisplay('00:07:05')).toBe('~7:05');
    expect(formatCycleTimeDisplay('00:00:08')).toBe('~0:08');
    expect(formatCycleTimeDisplay('01:02:05')).toBe('~1:02:05');
    expect(formatCycleTimeDisplay('05:30')).toBe('~5:30');
    expect(formatCycleTimeDisplay('')).toBeUndefined();
    expect(formatCycleTimeDisplay('invalid')).toBeUndefined();

    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    const genMock = jest.fn(async (req: any): Promise<any> => {
      const rep = engineReply(req, 'pass');
      rep.operations = rep.operations.map((o: any, idx: number) => ({
        ...o,
        cycleTime: idx == 0 ? '00:07:05' : '00:01:23',
      }));
      return rep;
    });
    mockEngine.generate = genMock;
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 't1', name: 'set_plan', arguments: {
            name: 'Timed plan',
            operations: [
              {type: 'pocket', name: 'Rough pocket', toolNumber: 1, faceIds: [6], stockToLeaveMm: 0.25},
              {type: 'pocket', name: 'Finish pocket', toolNumber: 1, faceIds: [6]},
            ],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `tm${calls}`, steps})};
    }) as any;
    try {
      mountCam();
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 4; i++) await flush();

      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      input.value = 'Plan timed pockets';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      // Before verification (with native mocked off), no Est. time row yet
      const cardsBefore = [...document.querySelectorAll('.camPlanOp')];
      expect(cardsBefore).toHaveLength(2);
      expect(cardsBefore[0].textContent).not.toContain('Est. time');

      // Click Verify -> populates Est. time on both op cards
      (document.getElementById('cam-plan-verify') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      const cardsAfter = [...document.querySelectorAll('.camPlanOp')];
      expect(cardsAfter[0].textContent).toContain('Est. time');
      expect(cardsAfter[0].textContent).toContain('~7:05');
      expect(cardsAfter[1].textContent).toContain('Est. time');
      expect(cardsAfter[1].textContent).toContain('~1:23');
      // Default restMachining (omitted/true) keeps op cards clean without a Rest row
      expect(cardsAfter[0].textContent).not.toContain('Rest');
      expect(cardsAfter[1].textContent).not.toContain('Rest');
    } finally {
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });

  test('[R108] [R159] op cards display Rest: Off only when restMachining is explicitly false', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'r1', name: 'set_plan', arguments: {
            name: 'Rest display',
            operations: [
              {type: 'adaptive', name: 'Default op', toolNumber: 1, faceIds: [6]},
              {type: 'adaptive', name: 'Full op', toolNumber: 1, faceIds: [6], restMachining: false},
            ],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `rm${calls}`, steps})};
    }) as any;
    try {
      mountCam();
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 4; i++) await flush();

      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      input.value = 'Plan rest ops';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      const cards = [...document.querySelectorAll('.camPlanOp')];
      expect(cards).toHaveLength(2);
      expect(cards[0].textContent).not.toContain('Rest');
      expect(cards[1].textContent).toContain('Rest');
      expect(cards[1].textContent).toContain('Off');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('[R127] [R158] [R170] [R172] [U68] Verify dialog details (unverified run, holder collision, rest faces), sim bar toggles, and op card metadata rows', async () => {
    expect(feedOptText({feedOptTargetW: 30, feedOptMinPercent: 50, feedOptMaxPercent: 150} as any)).toBe('30 W 50\u2013150%');
    expect(feedOptText({feedOptTarget: 'median'} as any)).toBe('Median 50\u2013100%');
    expect(feedOptText({} as any)).toBe('P75 50\u2013100%');

    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);

    const genMock = jest.fn(async (req: any): Promise<any> => {
      const rep = engineReply(req, 'gouge');
      rep.gouge.locations = [{
        opId: req.operations[0].id, opName: req.operations[0].name,
        xMm: 1, yMm: 2, zMm: -2.5, zMinMm: -3, zMaxMm: -2,
        volumeMm3: 1.5, depthMm: 0.4, holder: true, line: 42,
      }];
      rep.leftover.operations[0].faces = [{
        faceId: 6, kind: 'wall', expectedMm: 0, samples: 100, resolutionMm: 0.5,
        maxMm: 0.3, robustMaxMm: 0.25, meanMm: 0.1, minMm: 0, inTolPercent: 40,
        overPercent: 60, underPercent: 0, restPercent: 55, undercutPercent: 0,
      }];
      return rep;
    });
    mockEngine.generate = genMock;

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'v1', name: 'set_plan', arguments: {
            name: 'Rich op rows',
            operations: [
              {
                type: 'adaptive', name: 'Adaptive rough', toolNumber: 1, faceIds: [6],
                finishPass: false, keepToolDown: false, feedOptimize: true, feedOptTargetW: 35,
                toleranceMm: 0.05, stockToLeaveMm: 0.2,
              },
              {
                type: 'slot', name: 'Peel slot', toolNumber: 1, faceIds: [6],
                cornerPeel: true, cutDirection: 'conventional',
              },
              {
                type: 'thread_mill', name: 'M6 LH', toolNumber: 1, faceIds: [6],
                threadPitchMm: 1, threadMajorDiameterMm: 6, threadHand: 'left',
              },
              {
                type: 'surface_3d', name: '3D finish', toolNumber: 1, faceIds: [6],
                surfaceAngleDeg: 45,
              },
            ],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `rv${calls}`, steps})};
    }) as any;

    try {
      mountCam();
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 4; i++) await flush();

      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan rich ops';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      const planText = document.getElementById('cam-plan-pane')!.textContent!;
      expect(planText).toContain('Finish pass');
      expect(planText).toContain('Retract');
      expect(planText).toContain('Each pass');
      expect(planText).toContain('Feed opt');
      expect(planText).toContain('35 W');
      expect(planText).toContain('Corner peel');
      expect(planText).toContain('Pitch');
      expect(planText).toContain('Major \u00d8');
      expect(planText).toContain('Left');
      expect(planText).toContain('45\u00b0');

      // Click unverified badge -> Verify dialog offers Verify action button which runs verifyPlan()
      const firstBadge = document.querySelector('.camPlanOp .camPlanVerify') as HTMLButtonElement;
      firstBadge.click();
      await flush();
      const runBtn = document.getElementById('cam-verify-dialog-run') as HTMLButtonElement;
      expect(runBtn).not.toBeNull();
      runBtn.click();
      for (let i = 0; i < 6; i++) await flush();

      // Re-open badge -> shows Holder collision with line number and rest material face
      (document.querySelector('.camPlanOp .camPlanVerify') as HTMLButtonElement).click();
      await flush();
      const verifyDlg = document.getElementById('cam-verify-dialog')!;
      expect(verifyDlg.textContent).toContain('Holder collision');
      expect(verifyDlg.textContent).toContain('(line 42)');
      expect(verifyDlg.textContent).toContain('rest material');
      (document.getElementById('cam-verify-dialog-close') as HTMLButtonElement).click();

      // Switch to Inspect tab, click Simulate -> switches back to Setup tab and activates sim bar
      const origRaf = globalThis.requestAnimationFrame;
      (globalThis as any).requestAnimationFrame = () => 1; // prevent synchronous recursion during player.play()
      try {
        (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
        (document.getElementById('cam-plan-simulate') as HTMLButtonElement).click();
        for (let i = 0; i < 6; i++) await flush();
        expect(document.getElementById('cam-plan-pane')!.style.display).toBe('');

        // Toggle Stock and Toolpath buttons in sim bar, then Back to model
        (document.getElementById('step-sim-stock') as HTMLButtonElement).click();
        expect(lastViewer.setSimulatedStockVisible).toHaveBeenLastCalledWith(false);
        (document.getElementById('step-sim-paths') as HTMLButtonElement).click();
        expect(lastViewer.setSimulatedPathsVisible).toHaveBeenLastCalledWith(true);
        (document.getElementById('step-sim-back') as HTMLButtonElement).click();
      } finally {
        (globalThis as any).requestAnimationFrame = origRaf;
      }
    } finally {
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });
});
