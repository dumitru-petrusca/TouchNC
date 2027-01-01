/**
 * DOM tests for the CAM tab: STEP 3D model viewer + Gemini AI Assistant
 * ([U61]–[U67], [R66], [R74], [R96]–[R102], [I8]).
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
    reservedBottom = 0;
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

/** Replaces the height grid (the CAM panel's cutting loads, [R171]) while set; the real one otherwise. */
let mockGrid: ((...a: any[]) => Promise<any>) | undefined;
jest.mock('../../toolpath/heightGrid', () => {
  const actual = jest.requireActual('../../toolpath/heightGrid');
  return {...actual, simulateGrid: (...a: any[]) => mockGrid ? mockGrid(...a) : actual.simulateGrid(...a)};
});

jest.mock('../../http/http', () => ({
  ...jest.requireActual('../../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

const selectTabMock = jest.fn();
const standIn = {value: false};
jest.mock('../tabs', () => ({
  selectTab: (...args: any[]) => selectTabMock(...args),
  isOfflineStandIn: () => standIn.value,
}));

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

import {deleteFixture, getFixture, saveFixture, setFixturesForTests} from '../../cam/fixtureLibrary';
import * as fs from 'fs';
import * as path from 'path';
import {manualPage} from '../conversational';
import {camPage} from '../camPage';
import {setLiveTranscribeStarterForTests} from './stepPanel';

/** Builds the CAM tab and selects it (its content joins the page, then onSelect runs). */
function mountCam() {
  const page = camPage();
  document.body.appendChild(page.content);
  page.onSelect?.();
  return page;
}

/** The tab of the active setup ([R192]). */
function activeSetupTab(): HTMLButtonElement {
  return document.querySelector('#cam-sub-tabs [data-active="true"]') as HTMLButtonElement;
}

/** Shows the active setup's tab: its header and operation cards ([R192]). */
function showSetupTab() {
  activeSetupTab().click();
}

/** Opens the active setup's Setup dialog ([U69], [R192], [R114]). */
function openSetupEditor(): HTMLElement {
  showSetupTab();
  if (!document.getElementById('cam-setup-dialog')) {
    document.getElementById('cam-setup-summary')!.click();
  }
  return document.getElementById('cam-setup-dialog')!;
}

function closeSetupEditor() {
  (document.getElementById('cam-setup-dialog-close') as HTMLButtonElement | null)?.click();
}

/** Opens the shared stock dialog from the 3D toolbar ([R195]). */
function openStockDialog(): HTMLElement {
  if (!document.getElementById('cam-stock-dialog')) {
    (document.getElementById('step-stock') as HTMLButtonElement).click();
  }
  return document.getElementById('cam-stock-dialog')!;
}

function closeStockDialog() {
  (document.getElementById('cam-stock-dialog-close') as HTMLButtonElement | null)?.click();
}

/** The setup tabs' labels. */
function setupTabLabels(): string[] {
  return [...document.querySelectorAll<HTMLButtonElement>('#cam-sub-tabs [data-setup]')].map(b => b.textContent ?? '');
}

/** Operation cards shown in the active setup's tab. */
function opCards(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('#cam-plan-pane .camPlanOp')];
}
import {FSFile, FSType} from '../../fs/fs';
import {processModal} from '../../machine/modal';
import {messages} from '../../messages/messages';
import {preferences, TAB_PREFERENCES, TAB_PROGRAM, TAB_TOOLS} from '../../config/preferences';
import {loadGeneratedGCode} from '../program';
import * as inProcessStock from '../../cam/inProcessStock';
import {machineProfileChannel, preferencesChannel, tabSelectChannel, TabSelectEvent} from '../../events/eventbus';
import {processMachineState} from '../../machine/machine';
import {OcctResult} from '../../step/stepModel';
import {btnOnClass} from '../commonStyles';
import {resetOcctLoaderForTests, setStepParserForTests} from '../../step/occtLoader';
import {sendCommandAndGetStatus} from '../../http/http';
import * as toolsMod from '../../machine/tools';
import {isMeasured, processTools, replaceTools, setCurrentToolOffset, tools} from '../../machine/tools';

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
  mockGrid = undefined;
  selectTabMock.mockClear();
  standIn.value = false;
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

describe('CAM tab (camPage.ts + stepPanel.ts)', () => {
  test('[R120] [N1] [R220] the CAM tab shown at startup until the controller connects does not restore the last session', async () => {
    jest.useFakeTimers();
    try {
      const storage = require('../../cam/camStorage');
      const load = jest.spyOn(storage, 'loadLastCamSession').mockResolvedValue(undefined);
      const {StepPanel, STAND_IN_RESTORE_DELAY_MS} = require('./stepPanel');

      // built but not shown yet (camPage makes it visible before any tab is selected): no restore
      standIn.value = false;
      const panel = new StepPanel();
      panel.setVisible(true);
      expect(load).not.toHaveBeenCalled();
      panel.setVisible(false);
      document.body.append(panel.fileBar, panel.previewElement, panel.setup);

      // shown as the offline stand-in, then the controller connects and the app moves on: no restore
      standIn.value = true;
      panel.activate();
      expect(load).not.toHaveBeenCalled();
      panel.setVisible(false);
      jest.advanceTimersByTime(STAND_IN_RESTORE_DELAY_MS);
      expect(load).not.toHaveBeenCalled();

      // the operator opens the CAM tab: restores, once
      standIn.value = false;
      panel.setVisible(true);
      expect(load).toHaveBeenCalledTimes(1);
      panel.setVisible(false);
      panel.setVisible(true);
      expect(load).toHaveBeenCalledTimes(1);

      // still shown as the stand-in after the delay (no controller answers): restores then
      standIn.value = true;
      const unconnected = new StepPanel();
      document.body.replaceChildren(unconnected.fileBar, unconnected.previewElement, unconnected.setup);
      load.mockClear();
      unconnected.activate();
      jest.advanceTimersByTime(STAND_IN_RESTORE_DELAY_MS - 1);
      expect(load).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
  test('[R267] [R96] [R99] [R66] the CAM tab has only the file bar above the viewport and inspector; Manual no longer has CAM', () => {
    const page = mountCam();

    expect(page.primaryAction).toBeUndefined();
    expect(page.anchor).toBeUndefined();
    const rows = [...page.content.children] as HTMLElement[];
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe('cam-top-bar');
    expect(rows[0].querySelector('#cam-file-bar')).not.toBeNull();
    expect([...rows[0].querySelectorAll('button')].filter(b => !b.closest('[hidden]')).map(b => b.id))
        .toEqual(['step-open', 'step-move', 'cam-fixtures-btn', 'cam-plan-simulate', 'cam-plan-verify', 'cam-fullscreen']);
    expect((document.getElementById('step-move') as HTMLButtonElement).disabled).toBe(true);
    const open = document.getElementById('step-open')!;
    open.click();
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect([...document.querySelectorAll('#step-open-menu button')].filter(b => (b as HTMLElement).style.display != 'none')
        .map(b => b.textContent)).toEqual(['Dropbox', 'SD Card', 'Local', 'Close']);
    open.click();
    expect(open.getAttribute('aria-expanded')).toBe('false');
    // fullscreen stays usable while a program runs ([R16]): it is outside the locked file bar
    expect(document.getElementById('cam-fullscreen')!.closest('[data-unsafe-while-running]')).toBeNull();
    expect(rows[1].querySelector('#step-preview-3d')).not.toBeNull();
    expect(rows[1].querySelector('#step-setup')).not.toBeNull();
    expect(document.querySelector('#wpos-x, #active-state, #units')).toBeNull();  // no DRO or nav bar

    expect(document.getElementById('step-empty')!.style.display).toBe('flex');
    expect(document.getElementById('step-details')!.style.display).toBe('none');
    expect((document.getElementById('step-clear') as HTMLButtonElement).disabled).toBe(true);

    // the Manual page no longer offers CAM; a saved 'cam' selection falls back to MDI
    document.body.innerHTML = '';
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'cam'}));
    const manual = manualPage();
    document.body.appendChild(manual.content);
    expect(document.getElementById('manual-op-cam')).toBeNull();
    expect(JSON.parse(localStorage.getItem('touchnc.manual')!).op).toBe('mdi');
  });

  test('[R376] [E35] [E37] [R96] [R97] [R98] [R99] loads local STEP file, inspects face, switches G21/G20 units, and clears', async () => {
    const parseSpy = jest.fn(async () => cubeOcctResult);
    setStepParserForTests(parseSpy);

    mountCam();
    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([CUBE_BYTES], 'Cube 10x10.stp', {type: 'application/step'});
    Object.defineProperty(file, 'arrayBuffer', {value: async () => CUBE_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    await flush();
    await flush();

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('step-title')!.textContent).toBe('Cube 10x10');  // [R376] no .stp
    expect(document.getElementById('step-meta')).toBeNull();
    expect(document.getElementById('step-info')!.textContent).toContain('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    expect(document.getElementById('step-info')!.textContent).toContain('1 part \u00b7 6 faces');
    expect(document.getElementById('step-empty')!.style.display).toBe('none');
    expect((document.getElementById('step-clear') as HTMLButtonElement).disabled).toBe(false);
    expect(lastViewer.setModel).toHaveBeenCalledTimes(1);

    // Simulate tapping face #1 on the 3D viewport -> [E37] [R98]
    const loadedModel = lastViewer.setModel.mock.calls[0][0];
    lastSelectionCb!({faces: [loadedModel.faces[0]], edges: []});
    const faceCard = document.getElementById('step-face-info')!;
    expect(faceCard.textContent).toContain('Face #1');
    expect(faceCard.textContent).toContain('Planar');
    expect(faceCard.textContent).toContain('100.00 mm\u00b2');

    // Hovering an edge shows its label; clicking it shows the edge card ([E41], [R103]).
    const hoverEl = document.getElementById('step-hover')!;
    expect(hoverEl.style.display).toBe('none');
    lastViewer.onHoverChanged(loadedModel.edges[9]);
    expect(hoverEl.style.display).toBe('');
    expect(hoverEl.textContent).toBe('Edge #10 \u00b7 Straight \u00b7 10.00 mm');
    lastViewer.onHoverChanged(undefined);
    expect(hoverEl.style.display).toBe('none');
    lastSelectionCb!({faces: [], edges: [loadedModel.edges[9]]});
    expect(faceCard.textContent).toContain('Edge #10');
    expect(faceCard.textContent).toContain('Length10.00 mm');
    lastSelectionCb!({faces: [loadedModel.faces[0]], edges: []});

    // Switch to inches (G20): reformats dimensions & face area without re-parsing ([R99]).
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('step-info')!.textContent).toContain('0.394 \u00d7 0.394 \u00d7 0.394 in');
    expect(faceCard.textContent).toContain('0.155 in\u00b2');

    // Toggle part visibility, edges, and camera views ([R97], [R98]).
    (document.getElementById('step-part-0') as HTMLButtonElement).click();
    expect(lastViewer.setPartVisible).toHaveBeenCalledWith(0, false);
    (document.getElementById('step-view-top') as HTMLButtonElement).click();
    expect(lastViewer.setView).toHaveBeenCalledWith('top');
    (document.getElementById('step-toggle-edges') as HTMLButtonElement).click();
    expect(lastViewer.setShowEdges).toHaveBeenCalledWith(false);
    expect(document.getElementById('step-edges-btn')).toBeNull();
    expect(document.getElementById('step-axes-btn')).toBeNull();
    expect(lastViewer.setShowAxes).toHaveBeenCalledWith(true);

    // Clear resets to empty state ([R97], [R99]).
    (document.getElementById('step-clear') as HTMLButtonElement).click();
    expect(document.getElementById('step-empty')!.style.display).toBe('flex');
    expect((document.getElementById('step-clear') as HTMLButtonElement).disabled).toBe(true);
    expect(lastViewer.setModel).toHaveBeenLastCalledWith(undefined);
  });

  test('[E118] [R178] [R98] measurement panel relates two parallel faces and a fillet axis to a wall', async () => {
    setStepParserForTests(async () => cubeOcctResult);
    mountCam();
    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
    const load = async (bytes: Uint8Array, name: string) => {
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([bytes], name);
      Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 3; i++) await flush();
    };
    await load(CUBE_BYTES, 'Cube 10x10.stp');
    const cube = lastViewer.setModel.mock.calls[0][0];
    const card = document.getElementById('step-face-info')!;

    // Single planar face: size, level, perimeter in work coordinates.
    lastSelectionCb!({faces: [cube.faces[0]], edges: []});
    expect(card.textContent).toContain('SurfacePlanar \u00b7 normal -X');
    expect(card.textContent).toContain('Size10.00 \u00d7 10.00 mm (Y \u00d7 Z)');
    expect(card.textContent).toContain('Perimeter40.00 mm');

    // Faces #1 (-X) and #3 (+X): parallel, opposed, 10 mm apart.
    lastSelectionCb!({faces: [cube.faces[0], cube.faces[2]], edges: []});
    expect(card.querySelector('#step-face-clear')).not.toBeNull();
    expect(card.textContent).toContain('2 Faces');
    expect(card.textContent).toContain('Face #1 \u00b7 Planar -X');
    expect(card.textContent).toContain('Relationship');
    expect(card.textContent).toContain('RelationParallel, opposed');
    expect(card.textContent).toContain('Distance10.00 mm along X');
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(card.textContent).toContain('Distance0.394 in along X');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');

    // Rounded cube: fillet #3 (R5, axis +Y through X5 Z5) and wall #7 (-X at X0).
    setStepParserForTests(async () => roundedOcctResult);
    await load(ROUNDED_BYTES, 'rounded-cube.step');
    const rounded = lastViewer.setModel.mock.calls[lastViewer.setModel.mock.calls.length - 1][0];
    lastSelectionCb!({faces: [rounded.faces[2]], edges: []});
    expect(card.textContent).toContain('SurfaceCylindrical \u00b7 Convex arc');
    expect(card.textContent).toContain('Diameter\u00d810.00 mm (R5.00)');
    expect(card.textContent).toContain('Arc90.00\u00b0');
    lastSelectionCb!({faces: [rounded.faces[2], rounded.faces[6]], edges: []});
    expect(card.textContent).toContain('RelationAxis \u2225 plane');
    expect(card.textContent).toContain('To axis5.00 mm along X');
    expect(card.textContent).toContain('Far side10.00 mm');
  });

  test('[E38] [E39] [R100] [R101] [R102] Assistant prompts for key, then chats with tools, highlights selection, and escapes HTML', async () => {
    setStepParserForTests(async () => cubeOcctResult);
    mountCam();

    // Without API key: shows prompt and opens Preferences on click ([E38]).
    expect(document.getElementById('cam-no-key')!.style.display).toBe('');
    expect(document.getElementById('cam-chat-active')!.style.display).toBe('none');
    (document.getElementById('cam-open-prefs') as HTMLButtonElement).click();
    expect(selectTabMock).toHaveBeenCalledWith(TAB_PREFERENCES);

    // Configure key & fire preferencesChannel -> chat composer activates.
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    preferencesChannel.sendEvent();
    expect(document.getElementById('cam-no-key')!.style.display).toBe('none');
    expect(document.getElementById('cam-chat-active')!.style.display).toBe('');

    // Load Cube 10x10.stp
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([CUBE_BYTES], 'Cube 10x10.stp');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => CUBE_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    await flush();
    await flush();

    // Mock Gemini Interactions API: selects Face #4 and Edge #2, then answers with Markdown + <script>.
    const origFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      callCount++;
      if (callCount == 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_1',
            status: 'requires_action',
            steps: [
              {type: 'function_call', id: 'c1', name: 'select_faces', arguments: {faceIds: [4]}},
              {type: 'function_call', id: 'c2', name: 'select_edges', arguments: {edgeIds: [2, 10]}},
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'int_2',
          status: 'completed',
          steps: [{
            type: 'model_output',
            content: [{type: 'text', text: 'Highlighted **Face #4** and edges. <script>bad()</script>'}],
          }],
        }),
      };
    }) as any;

    try {
      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      // Blank submission is ignored ([R102]).
      input.value = '   ';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      expect(callCount).toBe(0);

      input.value = 'Highlight the top face and two edges';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      await flush();
      await flush();
      await flush();

      expect(lastViewer.selectFaces).toHaveBeenCalledWith([4]);
      expect(lastViewer.selectEdges).toHaveBeenCalledWith([2, 10]);
      expect(document.getElementById('cam-selection-bar')).toBeNull();
      expect(document.getElementById('step-face-info')!.textContent).toContain('1 Face & 2 Edges');

      const statusEl = document.getElementById('cam-agent-status')!;
      expect(statusEl.textContent).toContain('Highlighted Face #4');
      // Expand latest Markdown reply and confirm <script> is escaped ([E38])
      (document.getElementById('cam-agent-toggle') as HTMLButtonElement).click();
      const replyEl = document.getElementById('cam-agent-reply')!;
      expect(replyEl.innerHTML).toContain('<strong>Face #4</strong>');
      expect(replyEl.innerHTML).not.toContain('<script>');

      // Clear resets session and hides the status strip.
      (document.getElementById('cam-chat-clear') as HTMLButtonElement).click();
      expect(statusEl.style.display).toBe('none');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('[E43] [R105] add_tool shows an Apply/Cancel card and writes the tool table only after Apply', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = '--';
    const send = sendCommandAndGetStatus as jest.Mock;
    send.mockClear();

    mountCam();

    const origFetch = globalThis.fetch;
    const bodies: any[] = [];
    globalThis.fetch = jest.fn(async (_u: any, init: any): Promise<any> => {
      bodies.push(JSON.parse(init.body));
      const steps = bodies.length == 1
          ? [{type: 'function_call', id: 'w1', name: 'add_tool', arguments: {name: '6mm ball 2FL'}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'T1 added; measure it on the Tools page.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `i${bodies.length}`, steps})};
    }) as any;

    try {
      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      input.value = 'Add a 6 mm ball end mill';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 5; i++) await flush();

      const cardsEl = document.getElementById('cam-agent-cards')!;
      const statusEl = document.getElementById('cam-agent-status')!;
      expect(cardsEl.textContent).toContain('Add T1: 6mm ball 2FL');
      expect(statusEl.textContent).toContain('Waiting for your confirmation');
      expect(send.mock.calls.map(c => c[0])).toEqual(['$TT']);  // read only, nothing written yet

      (cardsEl.querySelector('.camCardApply') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      expect(send.mock.calls.map(c => c[0])).toEqual(['$TT', '$TT', '$T1=6mm ball 2FL,0', '$TT']);
      expect(cardsEl.textContent).toContain('Applied');
      expect(statusEl.textContent).toContain('T1 added; measure it on the Tools page.');
      expect(JSON.parse(bodies[1].input[0].result[0].text)).toEqual({status: 'applied', number: 1, name: '6mm ball 2FL'});

      // a second proposal cancelled by Cancel: nothing written
      send.mockClear();
      bodies.length = 0;
      input.value = 'Add another';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 5; i++) await flush();
      expect(cardsEl.querySelector('.camCardCancel')).not.toBeNull();
      (cardsEl.querySelector('.camCardCancel') as HTMLButtonElement).click();
      for (let i = 0; i < 5; i++) await flush();
      expect(send.mock.calls.map(c => c[0])).toEqual(['$TT']);
      expect(JSON.parse(bodies[1].input[0].result[0].text)).toEqual({status: 'cancelled'});
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('[E45] [E46] [R108] [R106] the Plan tab lists operations and tools; tapping selects targets; a new model empties it', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? 'Reference endmill' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const tab1 = document.getElementById('cam-tab-setup-1') as HTMLButtonElement;
    expect(tab1.textContent).toBe('Setup 1');
    tab1.click();
    expect(document.getElementById('cam-plan-content')!.childElementCount).toBe(0);

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const load = async (bytes = ROUNDED_BYTES, name = 'rounded-cube.step') => {
      const file = new File([bytes], name);
      Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 3; i++) await flush();
    };
    await load();

    // the agent writes a plan with set_plan
    const askForPlan = async () => {
      const origFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = jest.fn(async (): Promise<any> => {
        calls++;
        const steps = calls == 1
            ? [{type: 'function_call', id: 'p1', name: 'set_plan', arguments: {
              name: 'Rounded cube', material: '6061 aluminium',
              operations: [
                {type: 'face', name: 'Facing', faceIds: [6], toolNumber: 1, depthMm: 1, stepoverPercent: 60, feedMmPerMin: 900},
                {type: 'fillet', name: 'Fillet R5', faceIds: [3], edgeIds: [8, 9], toolDescription: '6mm ball 2FL', notes: 'Finish pass only'},
              ]}}]
            : [{type: 'model_output', content: [{type: 'text', text: 'Plan written: 2 operations.'}]}];
        return {ok: true, status: 200, json: async () => ({id: `p${calls}`, steps})};
      }) as any;
      try {
        const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
        input.value = 'Create a machining plan for this part';
        (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
        for (let i = 0; i < 6; i++) await flush();
      } finally {
        globalThis.fetch = origFetch;
      }
    };
    await askForPlan();

    expect(opCards()).toHaveLength(2);
    expect(document.getElementById('cam-agent-status')!.textContent).toContain('Plan written: 2 operations.');
    const pane = document.getElementById('cam-plan-pane')!;
    // no plan summary or tools-required boxes: each card shows its own tool
    expect(document.getElementById('cam-plan-info')).toBeNull();
    expect(document.getElementById('cam-plan-tools')).toBeNull();
    expect(pane.textContent).toContain('T1 \u00b7 Reference endmill');
    expect(pane.textContent).toContain('Missing \u00b7 6mm ball 2FL');
    const cards = [...pane.querySelectorAll('.camPlanOp')] as HTMLElement[];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('1Facing');
    expect(cards[0].textContent).toContain('TypeFaceToolT1 \u00b7 Reference endmill');
    expect(cards[0].textContent).not.toContain('Setup 1');
    expect(cards[0].textContent).toContain('Feed900 mm/minDepth1.00 mmStepover60%');
    expect(cards[1].textContent).not.toMatch(/Face|Edge|#3|#8/);  // targets are selected by tapping, not listed
    expect(cards[1].textContent).not.toContain('Finish pass only');  // agent notes are not shown

    // tapping card 2 selects face #3 and edges #8, #9 and frames them, without moving the list
    const list = pane.querySelector('.camPlanList') as HTMLElement;
    list.scrollTop = 40;
    cards[1].click();
    expect((pane.querySelector('.camPlanList') as HTMLElement).scrollTop).toBe(40);
    expect(pane.querySelectorAll('.camPlanOp')[1].className).toContain('camPlanOpSelected');
    expect(lastViewer.selectFaces).toHaveBeenLastCalledWith([3]);
    expect(lastViewer.selectEdges).toHaveBeenLastCalledWith([8, 9]);
    expect(lastViewer.focusSelection).toHaveBeenCalled();

    // [R195] [R271] Stock dialog selects plan material and auto-recalculates feeds on change (no Apply feeds button or helper text)
    openStockDialog();
    const matSel = document.getElementById('cam-stock-material') as HTMLSelectElement;
    expect(matSel).not.toBeNull();
    expect(document.getElementById('cam-stock-apply-feeds')).toBeNull();
    expect(document.getElementById('cam-stock-dialog')!.textContent).not.toContain('Shared by all setups');
    matSel.value = 'Mild Steel (1018)';
    matSel.dispatchEvent(new Event('change'));
    closeStockDialog();
    expect(document.getElementById('cam-plan-pane')!.textContent).toContain('2500 RPM');

    // cards have no X remove button (replaced by the Unverified/verdict badge), no Clear plan button, and no agent notes
    expect(document.getElementById('cam-plan-clear')).toBeNull();
    expect(pane.querySelector('.camPlanRemove')).toBeNull();
    expect(pane.querySelector('.camPlanVerify')!.textContent).toBe('Unverified');
    expect(pane.textContent).not.toContain('Finish pass only');

    // a different model empties the plan ([E46])
    await load(CUBE_BYTES, 'cube.step');
    expect(opCards()).toHaveLength(0);
    expect(setupTabLabels()).toEqual(['Setup 1']);
  });

  test('[E49] [E121] [R111] [R114] [R110] [R195] [R194] setup header edits orientation/origin, Stock dialog edits stock, updates 3D overlay and Inspect Centroid row', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    // Setup overlay drawn on load
    expect(lastViewer.setSetupOverlay).toHaveBeenCalled();

    // Select top face #6 -> Inspect shows Centroid X-2.500 Y0.000 Z-1.000 ([E49])
    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
    const model = lastViewer.setModel.mock.calls[0][0];
    const face6 = model.faces[5];
    lastSelectionCb!({faces: [face6], edges: []});
    expect(document.getElementById('step-face-info')!.textContent).toContain('CentroidX-2.500 Y0.000 Z0.000');

    // Open the setup's dialog ([U69], [R114]) and the Stock dialog ([R195])
    openSetupEditor();
    expect(document.getElementById('cam-setup-pane')!.querySelector('#cam-stock-box')).toBeNull();  // no stock controls in the setup dialog
    const dialog = openStockDialog();
    expect(document.getElementById('cam-setup-dialog')).toBeNull();  // opening Stock closes Setup dialog
    expect(document.getElementById('cam-setup-stock')!.closest('#cam-stock-dialog')).toBe(dialog);
    expect(document.getElementById('cam-setup-stock')!.textContent).toContain('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    expect(document.getElementById('cam-setup-summary')!.textContent).not.toContain('mm');
    expect(document.getElementById('cam-setup-zero')).toBeNull();

    // Switch to Cylinder stock -> auto size Ø14.14 x 10.00 mm, origin at centre, corners gone
    (document.getElementById('cam-stock-cylinder') as HTMLButtonElement).click();
    expect(dialog.textContent).toContain('\u00d814.14 \u00d7 10.00 mm');
    expect(document.getElementById('step-face-info')!.textContent).toContain('CentroidX-2.500 Y0.000 Z0.000');

    // Switch to Tube stock -> auto OD/ID, fixed mode exposes Outer Ø & Inner Ø Numpad tiles
    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    expect(dialog.textContent).toContain('OD \u00d814.14 / ID \u00d87.07 \u00d7 10.00 mm');
    (document.getElementById('cam-stock-fixed') as HTMLButtonElement).click();
    const enterNum = (id: string, value: string) => {
      (document.getElementById(id) as HTMLButtonElement).click();
      const wrap = document.getElementById('numWrap')!;
      expect(wrap).not.toBeNull();
      const key = (text: string) => [...wrap.querySelectorAll('button')].find(b => b.textContent == text)!;
      key('C').click();
      const neg = value.startsWith('-');
      for (const ch of (neg ? value.slice(1) : value)) key(ch).click();
      if (neg) key('+/-').click();
      key('Set').click();
    };
    expect(document.getElementById('cam-stock-diameter')).not.toBeNull();
    expect(document.getElementById('cam-stock-inner-diameter')).not.toBeNull();
    expect(dialog.querySelector('input[type="number"]')).toBeNull();
    enterNum('cam-stock-diameter', '40');
    enterNum('cam-stock-inner-diameter', '20');
    expect(dialog.textContent).toContain('OD \u00d840.00 / ID \u00d820.00 \u00d7 10.00 mm');
    (document.getElementById('cam-stock-auto') as HTMLButtonElement).click();

    // Verify corners are gone in Setup dialog while round stock is active, then switch back to Box
    openSetupEditor();
    expect(document.getElementById('cam-setup-pane')!.querySelector('[data-origin-xy="front-left"]')).toBeNull();
    openStockDialog();
    (document.getElementById('cam-stock-box') as HTMLButtonElement).click();
    closeStockDialog();
    expect(document.getElementById('cam-stock-dialog')).toBeNull();
    openSetupEditor();
    const setupPane = document.getElementById('cam-setup-pane')!;
    (setupPane.querySelector('[data-origin-xy="front-left"]') as HTMLButtonElement).click();
    closeSetupEditor();
    expect(document.getElementById('step-face-info')!.textContent).toContain('CentroidX2.500 Y5.000 Z0.000');
    const face4 = model.faces[3];
    lastSelectionCb!({faces: [face4], edges: []});
    expect(document.getElementById('cam-setup-use-face')).toBeNull();
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'u1', name: 'set_setup', arguments: {name: 'Setup 1', upFaceId: 4}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Face #4 is up.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `u${calls}`, steps})};
    }) as any;
    try {
      (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();  // the agent dock is on every tab
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Put face 4 up';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
      expect(document.getElementById('cam-agent-status')!.textContent).toContain('Face #4 is up.');
    } finally {
      globalThis.fetch = origFetch;
    }
    openSetupEditor();
    expect(document.getElementById('cam-setup-z-locked')!.textContent).toContain('Face #4');

    // [U69] [R114] [R194] Setup dialog has orientation/origin only: no WCS, holding, or Add/Remove buttons
    expect(document.getElementById('cam-setup-pane')!.querySelector('[data-wcs]')).toBeNull();
    expect(document.getElementById('cam-setup-holding')).toBeNull();
    expect(document.getElementById('cam-setup-holding-edit')).toBeNull();
    expect(document.getElementById('cam-setup-add')).toBeNull();
    expect(document.getElementById('cam-setup-remove')).toBeNull();
    closeSetupEditor();

    // [E121] [R110] [R194] [R192] the agent's set_setup / remove_setup add and remove tabs; from four
    // setups the tab labels are compact; no tab names a work offset (every setup uses G54, [D18])
    const askSetups = async (steps: any[]) => {
      const savedFetch = globalThis.fetch;
      let n = 0;
      globalThis.fetch = jest.fn(async (): Promise<any> => {
        n++;
        const out = n == 1 ? steps : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
        return {ok: true, status: 200, json: async () => ({id: `s${n}`, steps: out})};
      }) as any;
      try {
        (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Setups';
        (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
        for (let i = 0; i < 8; i++) await flush();
      } finally {
        globalThis.fetch = savedFetch;
      }
    };
    await askSetups([2, 3, 4, 5, 6].map(i => ({type: 'function_call', id: `add${i}`, name: 'set_setup', arguments: {name: `Setup ${i}`, upAxis: '+Z'}})));
    expect(setupTabLabels()).toEqual(['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
    expect(document.getElementById('cam-tab-setup-3')!.title).toBe('Setup 3: its operations, orientation and origin');
    await askSetups([{type: 'function_call', id: 'rem3', name: 'remove_setup', arguments: {name: 'Setup 3'}}]);
    expect([...document.querySelectorAll<HTMLButtonElement>('#cam-sub-tabs [data-setup]')].map(b => b.title.split(':')[0])).toEqual(
        ['Setup 1', 'Setup 2', 'Setup 4', 'Setup 5', 'Setup 6']);
    expect(document.getElementById('cam-sub-tabs')!.outerHTML).not.toMatch(/G5[4-9]/);
  });

  test('[E289] [R108] op cards are numbered within their setup, restarting on every setup tab', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();
    const savedFetch = globalThis.fetch;
    let n = 0;
    const steps = [
      {type: 'function_call', id: 's2', name: 'set_setup', arguments: {name: 'Setup 2', upAxis: '-Z'}},
      {type: 'function_call', id: 'p1', name: 'set_plan', arguments: {name: 'Two sides', operations: [
        {type: 'face', name: 'Facing', setup: 'Setup 1', faceIds: [6], toolDescription: '6mm flat 3FL'},
        {type: 'pocket', name: 'Pocket', setup: 'Setup 1', faceIds: [6], toolDescription: '6mm flat 3FL'},
        {type: 'drill', name: 'Drill', setup: 'Setup 2', toolDescription: '5mm drill'},
      ]}},
    ];
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      n++;
      const out = n == 1 ? steps : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `n${n}`, steps: out})};
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 8; i++) await flush();
    } finally {
      globalThis.fetch = savedFetch;
    }
    const nums = () => opCards().map(c => c.firstElementChild!.firstElementChild!.textContent);
    (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
    expect(nums()).toEqual(['1', '2']);
    (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
    expect(opCards().map(c => c.textContent)).toEqual([expect.stringContaining('Drill')]);
    expect(nums()).toEqual(['1']);
  });

  test('[E142] [R192] [R204] [R193] [R194] [U86] [U66] a tab per setup then Inspect; agent setups add and remove tabs; the header expands; the dock is on every tab; each tab draws its work frame', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    const tabIds = () => [...document.getElementById('cam-sub-tabs')!.querySelectorAll('button')].map(b => b.id);
    expect(tabIds()).toEqual(['cam-tab-setup-1', 'cam-tab-inspect']);
    expect(document.getElementById('cam-tab-plan')).toBeNull();
    expect(activeSetupTab().classList.contains(btnOnClass.name)).toBe(true);
    expect(document.getElementById('cam-plan-pane')!.style.display).toBe('');

    // the header: compact borderless 3-button row (Setup, Workholding, Post); no G5x badge or summary text ([U69], [R192])
    const summary = document.getElementById('cam-setup-summary') as HTMLButtonElement;
    const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
    expect(summary.closest('#cam-setup-header')).not.toBeNull();
    expect(summary.textContent).toBe('Setup');
    expect(genBtn.textContent).toBe('Post');
    expect(summary.title).toBe('Setup 1 \u00b7 +Z \u00b7 centre, stock top \u00b7 Holding: not set');  // no work offset ([D18])
    expect(summary.parentElement).toBe(genBtn.parentElement);
    expect(document.getElementById('cam-setup-dialog')).toBeNull();
    summary.click();
    const setupDlg = document.getElementById('cam-setup-dialog')!;
    expect(setupDlg).not.toBeNull();
    expect(setupDlg.querySelector('.titleRow')).toBeNull();
    expect(document.getElementById('cam-setup-title')!.textContent).toBe('Setup 1');
    expect(document.getElementById('cam-setup-badge')!.textContent).toBe('+Z');  // the orientation only, no work offset
    expect(setupDlg.querySelector('input[type="number"]')).toBeNull();
    const editor = document.getElementById('cam-setup-pane')!;
    expect(editor.closest('#cam-setup-dialog')).toBe(setupDlg);
    expect(editor.querySelector('#cam-setup-orient')).not.toBeNull();
    expect(editor.querySelector('#cam-setup-origin')).not.toBeNull();
    expect(editor.querySelector('#cam-setup-holding')).toBeNull();
    expect(editor.querySelector('#cam-setup-holding-edit')).toBeNull();
    expect(editor.querySelector('#cam-setup-holding-row')).toBeNull();
    expect(editor.querySelector('#cam-setup-add')).toBeNull();
    expect(editor.querySelector('#cam-setup-remove')).toBeNull();
    expect(editor.querySelector('#cam-setup-actions')).toBeNull();
    expect(editor.querySelector('#cam-stock-box')).toBeNull();
    closeSetupEditor();
    expect(document.getElementById('cam-setup-dialog')).toBeNull();

    // the setup tab shows its work frame; Inspect shows model coordinates ([R193])
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 1');
    const dock = document.getElementById('cam-assistant-dock')!;
    const dockShown = () => dock.isConnected && dock.parentElement!.id == 'step-setup' && dock.style.display != 'none';
    expect(dockShown()).toBe(true);
    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0]).toBeUndefined();
    expect(document.getElementById('cam-plan-pane')!.style.display).toBe('none');
    expect(dockShown()).toBe(true);
    expect(document.getElementById('cam-chat-input')!.closest('#cam-assistant-dock')).toBe(dock);

    // the agent adds a +X-up setup: a new tab, selected (Inspect stays shown) ([R194])
    const ask = async (steps: any[]) => {
      const origFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = jest.fn(async (): Promise<any> => {
        calls++;
        const out = calls == 1 ? steps : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
        return {ok: true, status: 200, json: async () => ({id: `t${calls}`, steps: out})};
      }) as any;
      try {
        (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Setups';
        (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
        for (let i = 0; i < 6; i++) await flush();
      } finally {
        globalThis.fetch = origFetch;
      }
    };
    await ask([{type: 'function_call', id: 'a1', name: 'set_setup', arguments: {name: 'Setup 2', upAxis: '+X'}}]);
    expect(setupTabLabels()).toEqual(['Setup 1', 'Setup 2']);
    expect(tabIds()).toEqual(['cam-tab-setup-1', 'cam-tab-setup-2', 'cam-tab-inspect']);
    expect(activeSetupTab().id).toBe('cam-tab-setup-2');
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0]).toBeUndefined();

    // tapping its tab turns the part: the frame's +Z is the model's +X
    (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
    const ev2 = lastViewer.setWorkFrame.mock.calls.at(-1)[0];
    expect(ev2.setup.name).toBe('Setup 2');
    expect(ev2.basis[2]).toEqual([1, 0, 0]);
    expect(document.getElementById('cam-setup-summary')!.title).toContain('+X');
    (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].basis[2]).toEqual([0, 0, 1]);

    // the agent removes it: its tab goes
    await ask([{type: 'function_call', id: 'r1', name: 'remove_setup', arguments: {name: 'Setup 2'}}]);
    expect(tabIds()).toEqual(['cam-tab-setup-1', 'cam-tab-inspect']);
  });

  test('[E145] [R191] [R192] [U86] [U63] the agent sets a vise: the Setup tooltip shows it (not Setup dialog), the setup view draws two jaws; an orientation edit it no longer fits clears it', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();
    const model = lastViewer.setModel.mock.calls[0][0];
    const fx = model.faces.find((f: any) => f.normal && f.normal[0] > 0.99).id;
    const fmx = model.faces.find((f: any) => f.normal && f.normal[0] < -0.99).id;

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const out = calls == 1
          ? [{type: 'function_call', id: 'h1', name: 'set_setup', arguments: {name: 'Setup 1', holding: {kind: 'vise', clampFaces: [String(fmx), String(fx)], jawHeightMm: 4}}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `t${calls}`, steps: out})};
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Clamp it';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    const summary = document.getElementById('cam-setup-summary')!;
    expect(summary.textContent).toBe('Setup');
    expect(summary.title).toContain(`+Z \u00b7 centre, stock top \u00b7 Vise on faces #${fmx}/#${fx}, jaws 4 mm`);
    expect(summary.title).not.toContain('Holding: not set');
    summary.click();
    expect(document.getElementById('cam-setup-holding')).toBeNull();
    expect(document.getElementById('cam-setup-holding-edit')).toBeNull();
    // [U63]: two jaw boxes of 8 corners each, from the stock bottom (Z-10) up to the jaw top (Z-6)
    const call = lastViewer.setSetupOverlay.mock.calls.at(-1);
    const jaws = call[2];
    expect(jaws).toHaveLength(2);
    expect(jaws[0]).toHaveLength(8);
    const zs = jaws.flat().map((c: number[]) => call[0].modelToWork(c)[2]);
    expect(Math.min(...zs)).toBeCloseTo(-10, 6);
    expect(Math.max(...zs)).toBeCloseTo(-6, 6);
    // Inspect draws no jaws
    closeSetupEditor();
    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[2]).toBeUndefined();
    (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();

    // turning the part +X up makes the clamped faces horizontal: the holding is cleared
    openSetupEditor();
    (document.querySelector('#cam-setup-orient [data-up-axis="+X"]') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Holding: not set');
    closeSetupEditor();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[2]).toBeUndefined();
  });

  test('[E143] [R195] [U87] the Stock button opens the shared stock dialog, which shows the stock in model coordinates while open', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const stockBtn = document.getElementById('step-stock') as HTMLButtonElement;
    expect(stockBtn.closest('#step-toolbar')).not.toBeNull();
    expect(stockBtn.disabled).toBe(true);
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();
    expect(stockBtn.disabled).toBe(false);
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 1');

    const dialog = openStockDialog();
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0]).toBeUndefined();  // model coordinates while open
    expect(dialog.querySelector('#cam-workholding-section')).toBeNull();   // stock dialog edits shared stock only ([R195])
    expect(dialog.textContent).toContain('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    (document.getElementById('cam-margin-top') as HTMLButtonElement).click();
    const numWrap = document.getElementById('numWrap')!;
    const numKey = (text: string) => [...numWrap.querySelectorAll('button')].find(b => b.textContent == text)!;
    numKey('C').click();
    numKey('1').click();
    numKey('Set').click();
    expect(dialog.textContent).toContain('10.00 \u00d7 10.00 \u00d7 11.00 mm');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[0].stock.stock.marginTopMm).toBe(1);
    closeStockDialog();
    expect(document.getElementById('cam-stock-dialog')).toBeNull();
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 1');

    // the same shared stock in a second setup turned on its side
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const out = calls == 1
          ? [{type: 'function_call', id: 's2', name: 'set_setup', arguments: {name: 'Setup 2', upAxis: '+X'}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `st${calls}`, steps: out})};
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Add Setup 2';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(openStockDialog().textContent).toContain('11.00 \u00d7 10.00 \u00d7 10.00 mm');
    closeStockDialog();
  });

  test('[E215] [E216] [R191] [R192] [U90] Workholding button & dialog stay in work frame, configure Kurt 4"/6", chucks, lateral jaw position/offset, validate inline and preserve model-face clamps', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    // Workholding button sits next to Generate G-code in #cam-setup-header
    const workholdingBtn = document.getElementById('cam-setup-workholding') as HTMLButtonElement;
    const generateBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
    expect(workholdingBtn).not.toBeNull();
    expect(workholdingBtn.closest('#cam-setup-header')).not.toBeNull();
    expect(workholdingBtn.parentElement).toBe(generateBtn.parentElement);

    // Stock dialog no longer contains #cam-workholding-section
    openStockDialog();
    expect(document.getElementById('cam-workholding-section')).toBeNull();
    closeStockDialog();

    // Clicking Workholding opens borderless #cam-workholding-dialog with Setup 1 badge and keeps [U63] in active setup's work frame!
    workholdingBtn.click();
    const dialog = document.getElementById('cam-workholding-dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('.titleRow')).toBeNull();
    expect(dialog.textContent).toContain('Workholding');
    expect(document.getElementById('cam-workholding-badge')!.textContent).toBe('Setup 1 \u00b7 None');
    expect(document.getElementById('cam-workholding-section')).not.toBeNull();
    expect(document.querySelectorAll('#cam-holding-kind [data-kind]')).toHaveLength(4);
    expect(document.querySelectorAll('#cam-holding-kind svg')).toHaveLength(4);
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 1');

    const enterNum = (id: string, value: string) => {
      (document.getElementById(id) as HTMLButtonElement).click();
      const wrap = document.getElementById('numWrap')!;
      expect(wrap).not.toBeNull();
      const key = (text: string) => [...wrap.querySelectorAll('button')].find(b => b.textContent == text)!;
      key('C').click();
      const neg = value.startsWith('-');
      for (const ch of (neg ? value.slice(1) : value)) key(ch).click();
      if (neg) key('+/-').click();
      key('Set').click();
    };
    // [R191] [R313] the fixture select lists library fixtures by name
    const pickFixture = (value: string) => {
      const sel = document.getElementById('cam-holding-fixture') as HTMLSelectElement;
      sel.value = value;
      sel.dispatchEvent(new Event('change'));
    };

    // Select Vise tile -> defaults to Kurt 4" (101.6 / 15.88 mm), draws Kurt fixture live in work frame
    (document.getElementById('cam-holding-kind-vise') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toBe('Setup 1 \u00b7 Kurt 4" \u00b1Y');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Kurt 4" vise on stock \u2212Y/+Y, jaws 5 mm');
    expect(document.getElementById('cam-holding-jaw-width')!.textContent).toContain('101.6 mm');
    expect(document.getElementById('cam-holding-max-opening')!.textContent).toContain('115 mm');
    expect((document.getElementById('cam-holding-fixture') as HTMLSelectElement).value).toBe('kurt-4');
    expect([...(document.getElementById('cam-holding-fixture') as HTMLSelectElement).options].map(o => o.textContent))
        .toEqual(['Kurt 4"', 'Kurt 6"', 'Custom']);
    expect(document.getElementById('cam-holding-fixtures')).not.toBeNull();
    expect(dialog.querySelector('input[type="number"]')).toBeNull();
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 1');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[3]).toMatchObject({kind: 'vise', preset: 'kurt-4'});

    // Position in jaws: Left / Center / Right for ±Y jaws (10 mm cube in 101.6 mm jaws -> ±45.8 mm)
    expect(document.getElementById('cam-holding-pos-neg')!.textContent).toBe('Left');
    expect(document.getElementById('cam-holding-pos-center')!.textContent).toBe('Center');
    expect(document.getElementById('cam-holding-pos-pos')!.textContent).toBe('Right');
    (document.getElementById('cam-holding-pos-pos') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-summary')!.title).toContain('offset +45.8 mm');
    expect(document.getElementById('cam-holding-jaw-offset')!.textContent).toContain('45.8 mm');
    (document.getElementById('cam-holding-pos-neg') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-summary')!.title).toContain('offset \u221245.8 mm');
    expect(document.getElementById('cam-holding-jaw-offset')!.textContent).toContain('-45.8 mm');
    (document.getElementById('cam-holding-pos-center') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-summary')!.title).not.toContain('offset');
    expect(document.getElementById('cam-holding-jaw-offset')!.textContent).toContain('0 mm');

    // Explicit overhang via Part offset Numpad (+50 mm is within 50.8 mm limit; +60 mm shows inline error)
    enterNum('cam-holding-jaw-offset', '50');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('offset +50 mm');
    enterNum('cam-holding-jaw-offset', '60');
    expect(document.getElementById('cam-holding-error')!.textContent).toMatch(/exceeds the jaw overlap limit/);
    expect(document.getElementById('cam-setup-summary')!.title).toContain('offset +50 mm');

    // Switch clamp sides to ±X -> relabels to Front / Center / Back, resets offset, and edits grip height
    (document.getElementById('cam-holding-clamp-x') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toBe('Setup 1 \u00b7 Kurt 4" \u00b1X');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Kurt 4" vise on stock \u2212X/+X, jaws 5 mm');
    expect(document.getElementById('cam-setup-summary')!.title).not.toContain('offset');
    expect(document.getElementById('cam-holding-pos-neg')!.textContent).toBe('Front');
    expect(document.getElementById('cam-holding-pos-pos')!.textContent).toBe('Back');
    enterNum('cam-holding-jaw-height', '4');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('jaws 4 mm');

    // Invalid grip height (>= 10 mm part height) shows inline error and keeps previous valid value
    enterNum('cam-holding-jaw-height', '12');
    expect(document.getElementById('cam-holding-error')!.textContent).toMatch(/less than the part's height/);
    expect(document.getElementById('cam-setup-summary')!.title).toContain('jaws 4 mm');

    // Select Kurt 6" -> prefills 152.4 / 18.4 mm
    pickFixture('kurt-6');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Kurt 6" vise on stock \u2212X/+X, jaws 4 mm');
    expect(document.getElementById('cam-holding-jaw-width')!.textContent).toContain('152.4 mm');
    expect(document.getElementById('cam-holding-max-opening')!.textContent).toContain('228 mm');

    // Select Chuck tile -> defaults to the 3-jaw 100mm library chuck, then pick the 4-jaw one
    (document.getElementById('cam-holding-kind-chuck') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toBe('Setup 1 \u00b7 3-jaw \u00d8100 mm');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('3-jaw \u00d8100 mm chuck, jaws 4 mm');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[3]).toMatchObject({kind: 'chuck', jawCount: 3});
    expect((document.getElementById('cam-holding-fixture') as HTMLSelectElement).value).toBe('3-jaw-100mm');
    expect(document.getElementById('cam-holding-chuck-dia')!.textContent).toContain('100 mm');
    pickFixture('4-jaw-100mm');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('4-jaw \u00d8100 mm chuck, jaws 4 mm');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[3]).toMatchObject({kind: 'chuck', jawCount: 4});

    // Select Other tile -> sets fixture note and updates badge & summary
    (document.getElementById('cam-holding-kind-other') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toBe('Setup 1 \u00b7 Toe clamps');
    const noteInput = document.getElementById('cam-holding-other-note') as HTMLInputElement;
    expect(noteInput).not.toBeNull();
    noteInput.value = 'Fixture plate';
    noteInput.dispatchEvent(new Event('change'));
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Holding: Fixture plate');

    // Select None tile -> clears workholding
    (document.getElementById('cam-holding-kind-none') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Holding: not set');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[3]).toBeUndefined();
    (document.getElementById('cam-workholding-dialog-close') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-dialog')).toBeNull();

    // Preserves agent-chosen model face clamps when opening Workholding dialog via expanded Edit… button
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    const model = lastViewer.setModel.mock.calls[0][0];
    const fx = model.faces.find((f: any) => f.normal && f.normal[0] > 0.99).id;
    const fmx = model.faces.find((f: any) => f.normal && f.normal[0] < -0.99).id;
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const out = calls == 1
        ? [{type: 'function_call', id: 'f1', name: 'set_setup', arguments: {name: 'Setup 1', holding: {kind: 'vise', clampFaces: [String(fmx), String(fx)], jawHeightMm: 4}}}]
        : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `f${calls}`, steps: out})};
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Clamp faces';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }
    // Setup dialog has no holding or add/remove rows; Workholding is opened via #cam-setup-workholding
    openSetupEditor();
    expect(document.getElementById('cam-setup-holding')).toBeNull();
    expect(document.getElementById('cam-setup-holding-edit')).toBeNull();
    expect(document.getElementById('cam-setup-add')).toBeNull();
    expect(document.getElementById('cam-setup-remove')).toBeNull();
    closeSetupEditor();
    (document.getElementById('cam-setup-workholding') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-dialog')).not.toBeNull();
    const faceBadge = document.getElementById('cam-holding-clamp-faces')!;
    expect(faceBadge).not.toBeNull();
    expect(faceBadge.textContent).toBe(`Faces #${fmx}/#${fx}`);
    // Switching to Kurt 4" preserves the agent's model faces!
    pickFixture('kurt-4');
    expect(document.getElementById('cam-setup-summary')!.title).toContain(`Kurt 4" vise on faces #${fmx}/#${fx}, jaws 4 mm`);
    (document.getElementById('cam-workholding-dialog-close') as HTMLButtonElement).click();
  });

  test('[E305] [R313] [R309] [U90] [U98] Fixtures buttons open the library; edits update the setup; a deleted fixture shows (not in library)', async () => {
    setFixturesForTests();
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();
    (document.getElementById('cam-setup-workholding') as HTMLButtonElement).click();
    (document.getElementById('cam-holding-kind-vise') as HTMLButtonElement).click();
    expect((document.getElementById('cam-holding-fixture') as HTMLSelectElement).value).toBe('kurt-4');
    // [U90] Fixtures opens [U97] on the setup's fixture
    (document.getElementById('cam-holding-fixtures') as HTMLButtonElement).click();
    expect(document.getElementById('fixtures-dialog')).not.toBeNull();
    expect((document.querySelector('#fixtures-dialog #fixture-name') as HTMLInputElement).value).toBe('Kurt 4"');
    // a library edit updates the setup (library wins)
    await saveFixture({...getFixture('kurt-4')!, jawWidthMm: 120});
    await flush();
    expect(document.getElementById('cam-holding-jaw-width')!.textContent).toContain('120 mm');
    // deleting it keeps the snapshot, listed as not in the library
    await deleteFixture('kurt-4');
    await flush();
    const sel = document.getElementById('cam-holding-fixture') as HTMLSelectElement;
    expect(sel.value).toBe('__snapshot');
    expect(sel.selectedOptions[0].textContent).toBe('Kurt 4" (not in library)');
    expect(document.getElementById('cam-setup-summary')!.title).toContain('Kurt 4" vise on stock');
    (document.getElementById('fixtures-close') as HTMLButtonElement).click();
    (document.getElementById('cam-workholding-dialog-close') as HTMLButtonElement).click();
    // [U98] the CAM top-bar button opens the dialog too
    (document.getElementById('cam-fixtures-btn') as HTMLButtonElement).click();
    expect(document.getElementById('fixtures-dialog')).not.toBeNull();
    (document.getElementById('fixtures-close') as HTMLButtonElement).click();
    setFixturesForTests();
  });

  test('[E144] [R206] [R193] [R190] [M28] a later setup tab first draws the placed stock, then the solid the earlier setups leave; a fallback shows [M28]', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    const inProcess = require('../../cam/inProcessStock');
    let resolve!: (v: any) => void;
    const solid = jest.spyOn(inProcess, 'startingSolid').mockImplementation(() => new Promise(r => { resolve = r; }));
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 's1', name: 'set_setup', arguments: {name: 'Setup 2', upAxis: '-Z'}}]
          : calls == 2
              ? [{type: 'function_call', id: 's2', name: 'set_plan', arguments: {name: 'Body',
                operations: [{type: 'contour', name: 'Top contour', setup: 'Setup 1', toolNumber: 1}]}}]
              : [{type: 'model_output', content: [{type: 'text', text: 'Ready.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `ss${calls}`, steps})};
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Two setups';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 8; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    // Setup 1 starts from the shared stock: nothing to compute
    (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[1]).toBeUndefined();
    expect(document.getElementById('cam-setup-start')).toBeNull();

    // Setup 2 (whose computation started when the agent selected it): the placed stock at once,
    // then the computed solid (model coordinates)
    (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
    expect(solid).toHaveBeenCalledTimes(1);
    expect((solid.mock.calls[0] as any[])[3]).toBe('Setup 2');
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[1]).toBeUndefined();
    expect(document.getElementById('cam-setup-start')!.textContent).toContain('Computing');
    const vert = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]);
    const tri = new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
    resolve({setupName: 'Setup 2', key: 'k', mesh: {vert, tri}, volume: 1, fromSetups: ['Setup 1'], fullStock: false});
    await flush();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[1]).toEqual({positions: vert, index: tri});
    expect(lastViewer.setWorkFrame.mock.calls.at(-1)[0].setup.name).toBe('Setup 2');
    expect(document.getElementById('cam-setup-start')).toBeNull();
    // the same content key: no recomputation when coming back
    (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
    (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
    expect(solid).toHaveBeenCalledTimes(1);
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[1]).toEqual({positions: vert, index: tri});

    // a stock change re-keys it; a fallback draws the placed stock and shows [M28] in the header
    openStockDialog();
    (document.getElementById('cam-stock-cylinder') as HTMLButtonElement).click();
    closeStockDialog();
    expect(solid).toHaveBeenCalledTimes(2);
    resolve({setupName: 'Setup 2', key: '', mesh: {vert, tri}, volume: 1, fromSetups: [], fullStock: true,
      message: 'Starting from full stock: Setup 1 could not be simulated'});
    await flush();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[1]).toBeUndefined();
    expect(document.getElementById('cam-setup-start')!.textContent).toBe('Starting from full stock: Setup 1 could not be simulated');
  });

  test('[E119] [R114] [R110] box stock origin grid has 9 buttons: corners, edge centres and centre in 3x3 order', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
    const model = lastViewer.setModel.mock.calls[0][0];
    lastSelectionCb!({faces: [model.faces[5]], edges: []});

    openSetupEditor();
    const setupPane = document.getElementById('cam-setup-pane')!;
    expect(document.getElementById('cam-setup-origin-pad')).not.toBeNull();
    expect(document.getElementById('cam-setup-origin-xy-label')!.textContent).toBe('Centre');
    const buttons = Array.from(setupPane.querySelectorAll<HTMLButtonElement>('[data-origin-xy]'));
    expect(buttons.map(b => b.dataset.originXy)).toEqual([
      'back-left', 'back', 'back-right',
      'left', 'centre', 'right',
      'front-left', 'front', 'front-right',
    ]);
    expect(buttons.map(b => b.textContent)).toEqual([
      'Back-left', 'Back', 'Back-right',
      'Left', 'Centre', 'Right',
      'Front-left', 'Front', 'Front-right',
    ]);

    // Back edge centre -> face #6 centroid at work X-2.5 Y-5 Z0 and active XY label updates to Back
    (setupPane.querySelector('[data-origin-xy="back"]') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-origin-xy-label')!.textContent).toBe('Back');
    expect(document.getElementById('step-face-info')!.textContent).toContain('CentroidX-2.500 Y-5.000 Z0.000');
  });

  test('[E123] [R114] [R179] Orientation card Tilt row: X/Y toggle and a numpad \u00b0 field (0 = none, \u00b145)', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    openSetupEditor();
    const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
    const isOn = (b: HTMLElement) => b.classList.contains(btnOnClass.name);
    expect(document.getElementById('cam-setup-orient')!.textContent).toContain('Tilt');
    expect(byId('cam-setup-tilt-deg').textContent).toBe('0\u00b0');
    expect(isOn(byId('cam-setup-tilt-x'))).toBe(true);
    expect(isOn(byId('cam-setup-tilt-deg'))).toBe(false);

    const typeTilt = (keys: string[]) => {
      byId('cam-setup-tilt-deg').click();
      const wrap = document.getElementById('numWrap')!;
      expect(wrap).not.toBeNull();
      const key = (text: string) => [...wrap.querySelectorAll('button')].find(b => b.textContent == text)!;
      key('C').click();
      for (const k of keys) key(k).click();
      key('Set').click();
    };

    byId('cam-setup-tilt-y').click();
    expect(isOn(byId('cam-setup-tilt-y'))).toBe(true);
    typeTilt(['1', '0']);
    expect(document.getElementById('numWrap')).toBeNull();
    expect(byId('cam-setup-tilt-deg').textContent).toBe('10\u00b0');
    expect(isOn(byId('cam-setup-tilt-deg'))).toBe(true);
    // the stock follows the tilted frame and the 3D overlay gets the tilted basis
    const ev = lastViewer.setSetupOverlay.mock.calls.at(-1)[0];
    expect(ev.setup.tilt).toEqual({axis: 'Y', deg: 10});
    expect(ev.basis[2][0]).toBeCloseTo(-Math.sin(10 * Math.PI / 180), 6);
    expect(openStockDialog().textContent).not.toContain('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    closeStockDialog();
    openSetupEditor();

    // out of range is refused; negative decimals are fine
    typeTilt(['5', '0']);
    expect(byId('cam-setup-tilt-deg').textContent).toBe('10\u00b0');
    typeTilt(['1', '2', '.', '5', '+/-']);
    expect(byId('cam-setup-tilt-deg').textContent).toBe('-12.5\u00b0');

    // 0 = no tilt
    typeTilt(['0']);
    expect(byId('cam-setup-tilt-deg').textContent).toBe('0\u00b0');
    expect(openStockDialog().textContent).toContain('10.00 \u00d7 10.00 \u00d7 10.00 mm');
    closeStockDialog();
  });

  test('[E53] [R116] [R115] Generate G-code button shows in the browser, sends contour plan, and opens Program tab', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    (loadGeneratedGCode as jest.Mock).mockClear();
    selectTabMock.mockClear();

    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    // Agent adds a contour operation
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'c1', name: 'set_plan', arguments: {
            name: 'Contour demo',
            operations: [{type: 'contour', name: 'Outer contour', toolNumber: 1, side: 'outside', cutDirection: 'climb'}],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `c${calls}`, steps})};
    }) as any;
    try {
      const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
      input.value = 'Plan contour';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    // In the browser (no Electron bridge), the top-bar Verify and the setup header's Generate show
    expect((window as any).touchncCam).toBeUndefined();
    showSetupTab();
    expect(document.getElementById('cam-plan-verify')!.style.display).toBe('');
    expect(document.getElementById('cam-plan-verify')!.closest('#cam-file-bar')).not.toBeNull();
    expect(document.getElementById('cam-plan-generate')!.style.display).toBe('');
    expect(document.getElementById('cam-plan-generate')!.closest('#cam-setup-header')).not.toBeNull();

    // Clicking Generate runs the engine and opens the Program tab
    const genMock = jest.fn(async (): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=14.000 W=14.000 H=11.000)\nG21\nG54\nM5\nM30\n',
      operations: [{id: 1, name: 'Outer contour', status: 'ok', moves: 20}],
      seconds: 1.2,
    }));
    mockEngine.generate = genMock;
    try {
      // a stock edit re-renders the plan
      openStockDialog();
      (document.getElementById('cam-stock-box') as HTMLButtonElement).click(); // triggers setPlan -> renderPlan
      closeStockDialog();
      showSetupTab();

      const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
      expect(genBtn).not.toBeNull();
      expect(genBtn.disabled).toBe(false);
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      genBtn.click();
      for (let i = 0; i < 4; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      // T1 in the table already matches the plan's tool identically -> tool table and offsets are untouched
      const sentCmds = (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
      expect(sentCmds.filter(c => /^\$T\d+=/.test(c))).toEqual([]);
      expect(selectTabMock).toHaveBeenCalledWith(TAB_PROGRAM);
      expect(loadGeneratedGCode).toHaveBeenCalledWith('/rounded-cube.nc', expect.stringContaining('(STOCK L=14.000'), true);

      // Error case stays on CAM and shows inline error
      selectTabMock.mockClear();
      genMock.mockResolvedValueOnce({ok: false, gcode: '', operations: [], error: 'Outer contour: no toolpath'});
      (document.getElementById('cam-plan-generate') as HTMLButtonElement).click();
      for (let i = 0; i < 4; i++) await flush();

      expect(selectTabMock).not.toHaveBeenCalled();
      expect(document.getElementById('cam-plan-status')!.textContent).toContain('Outer contour: no toolpath');
    } finally {
      mockEngine.generate = undefined;
    }
  });

  test('[R121] [R116] Generate G-code button enables for pocket-only plans and sends pocket operations', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    (loadGeneratedGCode as jest.Mock).mockClear();
    selectTabMock.mockClear();

    const genMock = jest.fn(async (req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG21\nG54\nM5\nM30\n',
      operations: req.operations.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 18})),
      seconds: 0.8,
    }));
    mockEngine.generate = genMock;

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 'p1', name: 'set_plan', arguments: {
            name: 'Pocket demo',
            operations: [{type: 'pocket', name: 'Rough pocket', toolNumber: 1, faceIds: [6], stepdownMm: 2, stepoverPercent: 50, stockToLeaveMm: 0.25, cutDirection: 'climb'}],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Pocket plan ready.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `pk${calls}`, steps})};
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
      input.value = 'Plan pocket';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
      expect(genBtn).not.toBeNull();
      expect(genBtn.disabled).toBe(false);
      genBtn.click();
      for (let i = 0; i < 4; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      expect(genMock.mock.calls[0][0].operations[0]).toMatchObject({
        type: 'pocket',
        name: 'Rough pocket',
        faceIds: [6],
        stepdownMm: 2,
        stepoverPercent: 50,
        stockToLeaveMm: 0.25,
        cutDirection: 'climb',
      });
      expect(selectTabMock).toHaveBeenCalledWith(TAB_PROGRAM);
      expect(loadGeneratedGCode).toHaveBeenCalledWith('/rounded-cube.nc', expect.stringContaining('(STOCK L=10.000'), true);
    } finally {
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });

  test('[E120] [R205] [R116] [R192] [R193] [R108] Generate G-code generates only the selected setup tab, suffixing the file name with the setup', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : n == 2 ? '2mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    (loadGeneratedGCode as jest.Mock).mockClear();
    selectTabMock.mockClear();

    const genMock = jest.fn(async (req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94\nM9\nM5\nM30\n',
      operations: req.operations.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 12})),
      seconds: 0.4,
    }));
    mockEngine.generate = genMock;

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 's1', name: 'set_setup', arguments: {name: 'Setup 2', upFaceId: 4}}]
          : calls == 2
              ? [{type: 'function_call', id: 's2', name: 'set_plan', arguments: {
                name: 'Body',
                operations: [
                  {type: 'contour', name: 'Top contour', setup: 'Setup 1', toolNumber: 1},
                  {type: 'pocket', name: 'Flip pocket', setup: 'Setup 2', toolNumber: 2, faceIds: [6]},
                ],
              }}]
              : [{type: 'model_output', content: [{type: 'text', text: 'Two setups ready.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `ms${calls}`, steps})};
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
      input.value = 'Plan both sides';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 8; i++) await flush();

      // the agent's new setup gets a tab; each tab lists only its setup's operations ([R192])
      expect(setupTabLabels()).toEqual(['Setup 1', 'Setup 2']);
      expect(activeSetupTab().id).toBe('cam-tab-setup-2');  // the agent selected its new setup
      (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
      expect(opCards().map(c => c.querySelector('.camPlanOpName')!.textContent)).toEqual(['Top contour']);
      // Select the Setup 2 tab: Generate (in its header) now targets it
      (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
      expect(opCards().map(c => c.textContent!.slice(0, 12))).toEqual(['1Flip pocket']);  // numbered within Setup 2 ([R108])
      const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
      expect(genBtn.closest('#cam-setup-header')).not.toBeNull();
      expect(genBtn.textContent).toBe('Post');
      expect(genBtn.title).toBe('Post G-code for Setup 2 and open in Program');
      expect(document.getElementById('cam-plan-simulate')!.title).toBe('Animate live stock removal for Setup 2');
      expect(document.getElementById('cam-plan-verify')!.title).toBe('Check gouges and leftover material for Setup 2');
      expect(genBtn.disabled).toBe(false);
      genBtn.click();
      for (let i = 0; i < 4; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      const req = (genMock.mock.calls as any[][])[0][0];
      expect(req.setup).toMatchObject({name: 'Setup 2'});
      expect('wcs' in req.setup).toBe(false);  // every setup posts G54 ([R116], [D18])
      expect(req.operations.map((o: any) => o.name)).toEqual(['Flip pocket']);
      expect(req.tools.map((t: any) => t.number)).toEqual([2]);
      expect(selectTabMock).toHaveBeenCalledWith(TAB_PROGRAM);
      expect(loadGeneratedGCode).toHaveBeenCalledWith('/rounded-cube_-_Setup_2.nc', expect.stringContaining('G0 G54'), true);
      // success shows no status banner; the messages log names the setup
      expect(document.getElementById('cam-plan-status')).toBeNull();
      expect(messages.entries.some(e => e.text.includes('for Setup 2'))).toBe(true);

      // Setup 1 tab -> its own program and file
      (document.getElementById('cam-tab-setup-1') as HTMLButtonElement).click();
      expect((document.getElementById('cam-plan-generate') as HTMLButtonElement).title).toBe('Post G-code for Setup 1 and open in Program');
    } finally {
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });

  test('[E36] [R96] rejects non-STEP local files and parse failures with an alert badge and error log', async () => {
    setStepParserForTests(async () => ({success: false, meshes: []}));
    mountCam();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const badExt = new File(['hello'], 'notes.txt', {type: 'text/plain'});
    Object.defineProperty(fileInput, 'files', {value: [badExt], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    await flush();

    const alertEl = document.getElementById('step-alert')!;
    expect(alertEl.style.display).toBe('');
    expect(alertEl.textContent).toContain('Unsupported file');
    expect(messages.entries.some(e => e.level == 'error')).toBe(true);

    const corrupt = new File([new Uint8Array([1, 2, 3])], 'broken.step');
    Object.defineProperty(corrupt, 'arrayBuffer', {value: async () => new Uint8Array([1, 2, 3]).buffer});
    Object.defineProperty(fileInput, 'files', {value: [corrupt], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    await flush();
    await flush();

    expect(alertEl.textContent).toContain('broken.step');
    expect(document.getElementById('step-empty')!.style.display).toBe('flex');
  });

  test('[R74] [R96] Open SD filters to .step/.stp files and downloads from /SD/<path>', async () => {
    setStepParserForTests(async () => cubeOcctResult);
    const origFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => CUBE_BYTES.buffer.slice(0),
    })) as any;

    try {
      mountCam();
      (document.getElementById('cam-tab-inspect') as HTMLButtonElement).click();
      (document.getElementById('step-open-sd') as HTMLButtonElement).click();

      expect(lastFSDialogArgs.type).toBe(FSType.SDCard);
      expect(lastFSDialogArgs.filter(new FSFile('part.step', '/part.step', 100, false))).toBe(true);
      expect(lastFSDialogArgs.filter(new FSFile('part.STP', '/part.STP', 100, false))).toBe(true);
      expect(lastFSDialogArgs.filter(new FSFile('job.nc', '/job.nc', 100, false))).toBe(false);

      lastFSDialogArgs.action(new FSFile('bracket.stp', '/cad/bracket.stp', CUBE_BYTES.byteLength, false));
      await flush();
      await flush();

      expect((globalThis.fetch as jest.Mock).mock.calls[0][0]).toContain('/SD/cad/bracket.stp');
      expect(document.getElementById('step-info')!.textContent).toContain('SD: /cad/bracket.stp');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('[E58] [R120] auto-saves plan per STEP file and restores last session across restarts', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);

    // Mock Electron session bridge to simulate persistent userData across restarts
    let savedSession: any = null;
    (window as any).touchncCam = {
      saveSession: jest.fn(async (s: any) => { savedSession = s; return true; }),
      loadSession: jest.fn(async () => savedSession),
      clearSession: jest.fn(async () => { savedSession = null; return true; }),
    };

    try {
      // 1. First session: open rounded-cube.step, switch to tube stock, and add an operation
      mountCam();
      const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
      const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
      fileInput.dispatchEvent(new Event('change'));
      for (let i = 0; i < 3; i++) await flush();

      openStockDialog();
      (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
      closeStockDialog();

      showSetupTab();
      const origFetch = globalThis.fetch;
      let step = 0;
      globalThis.fetch = jest.fn(async () => {
        step++;
        const steps = step == 1
            ? [{
              type: 'function_call', id: 'c1', name: 'set_plan', arguments: {
                name: 'Persisted plan',
                operations: [{type: 'contour', name: 'Outer cut', toolNumber: 1, faceIds: [6]}],
              },
            }]
            : [{type: 'model_output', content: [{type: 'text', text: 'Saved plan.'}]}];
        return {ok: true, status: 200, json: async () => ({id: `p${step}`, steps})} as any;
      }) as any;
      try {
        (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan contour';
        (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
        for (let i = 0; i < 6; i++) await flush();
      } finally {
        globalThis.fetch = origFetch;
      }
      expect(opCards()).toHaveLength(1);
      expect(savedSession?.fileName).toBe('rounded-cube.step');

      // 2. Simulate app restart: fresh StepPanel mount auto-restores model, tube stock, and Plan (1)
      document.body.innerHTML = '';
      mountCam();
      for (let i = 0; i < 5; i++) await flush();
      expect(document.getElementById('step-title')!.textContent).toBe('rounded-cube');
      expect(opCards()).toHaveLength(1);
      expect(document.getElementById('cam-plan-pane')!.textContent).toContain('Outer cut');
      expect(openStockDialog().textContent).toContain('OD \u00d814.14 / ID \u00d87.07');
      closeStockDialog();

      // 3. Removing the only operation via the agent updates the embedded session plan so restart restores Plan (0)
      const origFetch2 = globalThis.fetch;
      let rmStep = 0;
      globalThis.fetch = jest.fn(async () => {
        rmStep++;
        const steps = rmStep == 1
            ? [{type: 'function_call', id: 'r1', name: 'remove_operation', arguments: {id: 1}}]
            : [{type: 'model_output', content: [{type: 'text', text: 'Removed.'}]}];
        return {ok: true, status: 200, json: async () => ({id: `rm${rmStep}`, steps})} as any;
      }) as any;
      try {
        showSetupTab();
        (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Remove op 1';
        (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
        for (let i = 0; i < 6; i++) await flush();
      } finally {
        globalThis.fetch = origFetch2;
      }
      expect(opCards()).toHaveLength(0);

      document.body.innerHTML = '';
      mountCam();
      for (let i = 0; i < 5; i++) await flush();
      expect(document.getElementById('step-title')!.textContent).toBe('rounded-cube');
      expect(opCards()).toHaveLength(0);

      // 4. Tapping Clear empties the session (restart opens empty), and opening a plain file starts at Plan (0)
      (document.getElementById('step-clear') as HTMLButtonElement).click();
      await flush();
      expect(savedSession).toBeNull();

      document.body.innerHTML = '';
      mountCam();
      for (let i = 0; i < 4; i++) await flush();
      expect(document.getElementById('step-empty')!.style.display).toBe('flex');
      expect(opCards()).toHaveLength(0);

      const fileInput2 = document.getElementById('step-file-input') as HTMLInputElement;
      const file2 = new File([ROUNDED_BYTES], 'rounded-cube.step');
      Object.defineProperty(file2, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
      Object.defineProperty(fileInput2, 'files', {value: [file2], configurable: true});
      fileInput2.dispatchEvent(new Event('change'));
      for (let i = 0; i < 3; i++) await flush();
      expect(opCards()).toHaveLength(0);
      expect(localStorage.getItem('touchnc.cam.plans')).toBeNull();
    } finally {
      delete (window as any).touchncCam;
    }
  });

  test('[R149] [U68] drill op card displays Peck increment in active units', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 4; i++) await flush();

    const origFetch = globalThis.fetch;
    let step = 0;
    globalThis.fetch = jest.fn(async () => {
      step++;
      const steps = step == 1
          ? [{
            type: 'function_call', id: 'd1', name: 'set_plan', arguments: {
              name: 'Drill plan',
              operations: [{
                type: 'drill', name: 'Peck holes', toolDescription: '6mm drill',
                faceIds: [6], depthMm: 10, peckDepthMm: 3, spindleRpm: 4000, feedMmPerMin: 150,
              }],
            },
          }]
          : [{type: 'model_output', content: [{type: 'text', text: 'Planned drill.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `dr${step}`, steps})} as any;
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan peck drill';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }
    const planText = document.getElementById('cam-plan-pane')!.textContent ?? '';
    expect(planText).toContain('Peck holes');
    expect(planText).toContain('Peck');
    expect(planText).toContain('3.00 mm');
  });

  test('[E228] [R116] [R139] [R268] [M63] Post never overwrites the global tool table, disables with [M63] when a tool is missing, and emits the matched global slot once created', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    replaceTools([]);
    processTools('[TOOLS:1,6mm flat 2FL,0;2,3mm flat 2FL,-8.5;3,12mm 90deg chamfer,-4.2;4,--,0]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-40);  // T1 measured as reference; T2/T3 have offsets

    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 4; i++) await flush();

    // Create a plan using matching 6mm flat and 3mm flat (leaving T3 unused in the table)
    const origFetch = globalThis.fetch;
    let step = 0;
    globalThis.fetch = jest.fn(async () => {
      step++;
      const steps = step == 1
          ? [{
            type: 'function_call', id: 'm1', name: 'set_plan', arguments: {
              name: 'Matching tools',
              operations: [
                {type: 'contour', name: 'Outer', toolNumber: 1, faceIds: [6], side: 'outside', stepdownMm: 2},
                {type: 'pocket', name: 'Finish', toolNumber: 2, faceIds: [6], stepdownMm: 2},
              ],
            },
          }]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `mt${step}`, steps})} as any;
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan matching tools';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    const genMock = jest.fn(async (_req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94\nM5\nM30\n',
      operations: [{id: 1, name: 'Outer', status: 'ok', moves: 10}, {id: 2, name: 'Finish', status: 'ok', moves: 10}],
      seconds: 0.1,
    }));
    mockEngine.generate = genMock;
    try {
      openStockDialog();
      (document.getElementById('cam-stock-box') as HTMLButtonElement).click();
      closeStockDialog();
      showSetupTab();

      // 1. All model tools match global slots -> Post emits directly, never touches $T or offsets
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      (document.getElementById('cam-plan-generate') as HTMLButtonElement).click();
      for (let i = 0; i < 4; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      expect((sendCommandAndGetStatus as jest.Mock).mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
      expect(isMeasured(1)).toBe(true);
      expect(tools[2].offset).toBe(-8.5);
      expect(tools[3].offset).toBe(-4.2);

      // 2. Replace T2 in the global table with an 8mm flat -> model's 3mm flat becomes missing and Post disables with [M63]
      processTools('[TOOLS:1,6mm flat 2FL,0;2,8mm flat 2FL,-8.5;3,12mm 90deg chamfer,-4.2;4,--,0]');
      const genBtn = document.getElementById('cam-plan-generate') as HTMLButtonElement;
      expect(genBtn.disabled).toBe(true);
      expect(genBtn.title).toContain('Create missing tools in the tool table before posting: 3mm flat 2FL');
      expect(document.getElementById('cam-missing-tools')).not.toBeNull();

      // 2b. [M62] offers BOTH Replace with closest tool (T1 6mm flat 2FL) and Create in T4
      (document.getElementById('cam-missing-tools-create') as HTMLButtonElement).click();
      const matchDlg = document.getElementById('cam-tool-match-dialog')!;
      expect(matchDlg).not.toBeNull();
      const replaceBtn = matchDlg.querySelector('#cam-tool-replace-2') as HTMLButtonElement;
      const createBtn = matchDlg.querySelector('#cam-tool-create-2') as HTMLButtonElement;
      expect(replaceBtn).not.toBeNull();
      expect(replaceBtn.textContent).toBe('Replace with T1 (6mm flat 2FL)');
      expect(createBtn).not.toBeNull();
      expect(createBtn.textContent).toBe('Create in T4');
      (matchDlg.querySelector('#cam-tool-match-close') as HTMLButtonElement).click();

      // 3. Add 3mm flat in T4 -> live re-binding assigns T4, enables Post, and posts T1 + T4 without overwriting T2/T3 or offsets!
      processTools('[TOOLS:1,6mm flat 2FL,0;2,8mm flat 2FL,-8.5;3,12mm 90deg chamfer,-4.2;4,3mm flat 2FL,0]');
      expect(genBtn.disabled).toBe(false);
      expect(document.getElementById('cam-missing-tools')).toBeNull();
      expect(document.getElementById('cam-plan-pane')!.textContent).toContain('T4 \u00b7 3mm flat 2FL');

      // 4. Remove T4 again and click Replace with T1 (6mm flat 2FL) -> re-binds op 2 to T1 without modifying {tools}
      processTools('[TOOLS:1,6mm flat 2FL,0;2,8mm flat 2FL,-8.5;3,12mm 90deg chamfer,-4.2;4,--,0]');
      expect(genBtn.disabled).toBe(true);
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      (document.getElementById('cam-missing-tools-create') as HTMLButtonElement).click();
      (document.getElementById('cam-tool-replace-2') as HTMLButtonElement).click();
      expect(document.getElementById('cam-tool-match-dialog')!.textContent).toContain('match the global tool table');
      (document.getElementById('cam-tool-match-close') as HTMLButtonElement).click();
      expect(genBtn.disabled).toBe(false);
      expect(document.getElementById('cam-missing-tools')).toBeNull();
      expect((sendCommandAndGetStatus as jest.Mock).mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);

      genMock.mockClear();
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      genBtn.click();
      for (let i = 0; i < 4; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      expect(genMock.mock.calls[0][0].operations.map((o: any) => o.toolNumber)).toEqual([1, 1]);
      expect((sendCommandAndGetStatus as jest.Mock).mock.calls.filter(c => /^\$T\d+=/.test(c[0]))).toEqual([]);
      expect(isMeasured(1)).toBe(true);
      expect(tools[2].offset).toBe(-8.5);
      expect(tools[3].offset).toBe(-4.2);
    } finally {
      mockEngine.generate = undefined;
      replaceTools([]);
    }
  });

  test('[R96] [U68] lazy viewer creation on activate attaches an already-loaded model, and contour cards omit Stepover', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    const {StepPanel} = require('./stepPanel');
    const panel = new StepPanel();
    const {embedCamBlock, encodeCamJson} = require('../../cam/stepCamBlock');
    const embeddedBytes = embedCamBlock(ROUNDED_BYTES, encodeCamJson({
      format: 'touchnc-cam',
      version: 1,
      fileName: 'rounded-cube.step',
      activeSetupName: 'Setup 1',
      plan: {
        name: 'Legacy contour with stepover',
        setups: [{
          name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
          stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
          originXY: 'centre', originZ: 'stock-top',
        }],
        operations: [{
          id: 1, name: 'Finish wall', type: 'contour', setup: 'Setup 1',
          tool: {number: 1, description: '3mm flat 2FL', diameterMm: 3, missing: false},
          faceIds: [6], edgeIds: [], side: 'inside', cutDirection: 'climb',
          depthMm: 10, stepdownMm: 5, stepoverPercent: 50, stockToLeaveMm: 0,
        }],
        nextId: 2,
      },
      tools: [],
    }));
    // Load while detached (holder.isConnected == false -> viewer not yet created)
    lastViewer = undefined;
    const file = new File([embeddedBytes], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => embeddedBytes.buffer.slice(0)});
    await panel.loadLocalFile(file);
    expect(lastViewer).toBeUndefined();

    // Now attach and activate: lazy viewer creation must call setModel(model) before syncSetupOverlay()
    document.body.append(panel.fileBar, panel.previewElement, panel.setup);
    const rafOrig = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { cb(0); return 1; };
    try {
      panel.activate();
    } finally {
      window.requestAnimationFrame = rafOrig;
    }
    expect(lastViewer).toBeDefined();
    expect(lastViewer.setModel).toHaveBeenCalledTimes(1);
    expect(lastViewer.setModel.mock.calls[0][0].fileName).toBe('rounded-cube.step');
    expect(lastViewer.setSetupOverlay).toHaveBeenCalled();

    // Contour op card hides stale Stepover even when loaded from an older STEP file
    const cardText = document.querySelector('.camPlanOp')!.textContent!;
    expect(cardText).toContain('Contour');
    expect(cardText).toContain('Inside');
    expect(cardText).not.toContain('Stepover');
  });

  test('[E128] [R185] Setup tab shows origin references read-only, marks their touch points in 3D and publishes the active setup', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    const {StepPanel} = require('./stepPanel');
    const {activeCamSetup} = require('../../cam/activeCamSetup');
    const panel = new StepPanel();
    const {embedCamBlock, encodeCamJson} = require('../../cam/stepCamBlock');
    const embeddedBytes = embedCamBlock(ROUNDED_BYTES, encodeCamJson({
      format: 'touchnc-cam', version: 1, fileName: 'rounded-cube.step', activeSetupName: 'Setup 1',
      plan: {
        name: 'Refs',
        setups: [{
          name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
          stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
          originXY: 'centre', originZ: 'stock-top',
          originRefs: {refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}], reason: 'arc and front face'},
        }],
        operations: [], nextId: 1,
      },
      tools: [],
    }));
    const file = new File([embeddedBytes], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => embeddedBytes.buffer.slice(0)});
    await panel.loadLocalFile(file);
    document.body.append(panel.fileBar, panel.previewElement, panel.setup);
    const rafOrig = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { cb(0); return 1; };
    try {
      panel.activate();
    } finally {
      window.requestAnimationFrame = rafOrig;
    }
    expect(activeCamSetup()?.setup.originRefs?.refs).toHaveLength(2);

    // Setup dialog omits the origin-references block and keeps XY/Z stock-box buttons enabled ([U69], [R185], [R192])
    showSetupTab();
    expect(document.getElementById('cam-origin-refs')).toBeNull();
    openSetupEditor();
    expect(document.getElementById('cam-origin-refs')).toBeNull();
    expect(document.getElementById('cam-origin-refs-clear')).toBeNull();
    const originCard = document.getElementById('cam-setup-origin')!;
    expect([...originCard.querySelectorAll('[data-origin-xy]')].every(b => !(b as HTMLButtonElement).disabled)).toBe(true);
    expect([...originCard.querySelectorAll('[data-origin-z]')].every(b => !(b as HTMLButtonElement).disabled)).toBe(true);
    // 3D: suggested points (reference faces not tinted) and the triad at the solved origin (model 5, 0, 5)
    const overlay = lastViewer.setOriginRefOverlay.mock.calls.at(-1)[0];
    expect(overlay).toEqual({points: expect.any(Array)});
    expect(overlay.points).toHaveLength(5);
    const ev = lastViewer.setSetupOverlay.mock.calls.at(-1)[0];
    expect(ev.originModel.map((v: number) => Math.round(v * 1000) / 1000)).toEqual([5, 0, 5]);

    // Clicking a stock-box XY or Z option clears originRefs and restores the stock-box origin
    (originCard.querySelector('[data-origin-xy="centre"]') as HTMLButtonElement).click();
    expect(lastViewer.setOriginRefOverlay.mock.calls.at(-1)[0]).toBeUndefined();
    expect(lastViewer.setSetupOverlay.mock.calls.at(-1)[0].zeroAt).toBe('centre, stock top');
    expect(activeCamSetup()?.setup.originRefs).toBeUndefined();
    panel.clear();
    expect(activeCamSetup()).toBeUndefined();
  });

  test('[E92] [R158] [R119] Simulate button and playback bar run live Dexel simulation on CAM tab', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    const {StepPanel} = require('./stepPanel');
    const panel = new StepPanel();
    document.body.append(panel.fileBar, panel.previewElement, panel.setup);
    panel.setVisible(true);

    // Simulate shows in the browser too, disabled without a model
    const simBtn = document.getElementById('cam-plan-simulate') as HTMLButtonElement;
    expect(simBtn.style.display).toBe('');
    expect(simBtn.disabled).toBe(true);

    const {embedCamBlock, encodeCamJson} = require('../../cam/stepCamBlock');
    const embeddedBytes = embedCamBlock(ROUNDED_BYTES, encodeCamJson({
      format: 'touchnc-cam',
      version: 1,
      fileName: 'rounded-cube.step',
      activeSetupName: 'Setup 1',
      plan: {
        name: 'Two Op Plan',
        setups: [{
          name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
          stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
          originXY: 'centre', originZ: 'stock-top',
        }],
        operations: [
          {
            id: 1, name: 'Rough contour', type: 'contour', setup: 'Setup 1',
            tool: {number: 1, description: '3mm flat 2FL', diameterMm: 3, missing: false},
            faceIds: [6], edgeIds: [], side: 'outside', cutDirection: 'climb', stepdownMm: 2,
          },
          {
            id: 2, name: 'Inner pocket', type: 'pocket', setup: 'Setup 1',
            tool: {number: 1, description: '3mm flat 2FL', diameterMm: 3, missing: false},
            faceIds: [6], edgeIds: [], cutDirection: 'climb', stepdownMm: 2, stepoverPercent: 50,
          },
        ],
        nextId: 3,
      },
      tools: [],
    }));

    const genMock = jest.fn(async (): Promise<any> => ({
      ok: true,
      gcode: [
        '(STOCK L=10.000 W=10.000 H=10.000)',
        '(TOOL T1 TYPE=FLAT D=3.000)',
        'G21 G90 G17 G54',
        '(OP Rough contour)',
        'G0 Z5.000',
        'G0 X-4.000 Y-4.000',
        'G1 Z-2.000 F200',
        'G1 X4.000 Y-4.000 F600',
        'G0 Z5.000',
        '(OP Inner pocket)',
        'G0 X-2.000 Y-2.000',
        'G1 Z-3.000 F200',
        'G1 X2.000 Y2.000 F600',
        'G0 Z5.000',
        'M5',
        'M30',
        '',
      ].join('\n'),
      operations: [
        {id: 1, name: 'Rough contour', status: 'ok', moves: 4},
        {id: 2, name: 'Inner pocket', status: 'ok', moves: 4},
      ],
      seconds: 0.2,
    }));
    mockEngine.generate = genMock;

    // Use a queued rAF so SimPlayer.play() does not recurse synchronously in jsdom
    const origRaf = (globalThis as any).requestAnimationFrame;
    const origCancel = (globalThis as any).cancelAnimationFrame;
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      queuedFrames.set(id, cb);
      return id;
    };
    (globalThis as any).cancelAnimationFrame = (id: number) => {
      queuedFrames.delete(id);
    };

    try {
      const file = new File([embeddedBytes], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => embeddedBytes.buffer.slice(0)});
      await panel.loadLocalFile(file);
      await flush();

      expect(simBtn.style.display).toBe('');
      expect(simBtn.disabled).toBe(false);

      // Click Simulate -> selects both ops, generates once, shows #step-sim-bar, starts live playback
      simBtn.click();
      for (let i = 0; i < 6; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      expect(document.getElementById('step-sim-bar')!.style.display).toBe('');
      expect(document.getElementById('step-sim-play')!.style.display).toBe('');
      expect(document.querySelectorAll('.camPlanOpSelected')).toHaveLength(2);
      expect(panel.camSimPlayer().isActive).toBe(true);
      expect(panel.camSimPlayer().isPlaying).toBe(true);
      expect(lastViewer.setLiveStockActive).toHaveBeenCalledWith(true, expect.any(Number));

      // Pause and resume via #step-sim-play
      const playBtn = document.getElementById('step-sim-play') as HTMLButtonElement;
      expect(playBtn.title).toBe('Pause simulation');
      playBtn.click();
      expect(panel.camSimPlayer().isPlaying).toBe(false);
      expect(playBtn.title).toBe('Play simulation');
      playBtn.click();
      expect(panel.camSimPlayer().isPlaying).toBe(true);

      // Speed cycling 10x -> 25x
      const speedBtn = document.getElementById('step-sim-speed') as HTMLButtonElement;
      expect(speedBtn.textContent).toBe('10\u00d7');
      speedBtn.click();
      expect(speedBtn.textContent).toBe('25\u00d7');

      // Next Op skips to Op 2 and updates #step-sim-info
      (document.getElementById('step-sim-next-op') as HTMLButtonElement).click();
      expect(document.getElementById('step-sim-info')!.textContent).toContain('2/2 Inner pocket');

      // Switching away from CAM tab pauses live playback
      panel.setVisible(false);
      expect(panel.camSimPlayer().isPlaying).toBe(false);
      panel.setVisible(true);

      // Back to model stops live playback, disposes live tiles, and clears selected cards
      (document.getElementById('step-sim-back') as HTMLButtonElement).click();
      expect(panel.camSimPlayer().isActive).toBe(false);
      expect(lastViewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
      expect(document.getElementById('step-sim-bar')!.style.display).toBe('none');
      expect(document.querySelectorAll('.camPlanOpSelected')).toHaveLength(0);
    } finally {
      mockEngine.generate = undefined;
      (globalThis as any).requestAnimationFrame = origRaf;
      (globalThis as any).cancelAnimationFrame = origCancel;
    }
  });

  test('[E106] [R170] [R171] [R165] [R166] [R169] the CAM simulation panel is the Program tab\'s panel with Stock, Toolpath and Back to model after Done', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    const {StepPanel} = require('./stepPanel');
    const panel = new StepPanel();
    document.body.append(panel.fileBar, panel.previewElement, panel.setup);
    panel.setVisible(true);

    const {embedCamBlock, encodeCamJson} = require('../../cam/stepCamBlock');
    const embeddedBytes = embedCamBlock(ROUNDED_BYTES, encodeCamJson({
      format: 'touchnc-cam', version: 1, fileName: 'rounded-cube.step', activeSetupName: 'Setup 1',
      plan: {
        name: 'Load Plan', material: '304 stainless',
        setups: [{
          name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
          stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
          originXY: 'centre', originZ: 'stock-top',
        }],
        operations: [
          {
            id: 1, name: 'Rough contour', type: 'contour', setup: 'Setup 1',
            tool: {number: 1, description: '3mm flat 2FL', diameterMm: 3, missing: false},
            faceIds: [6], edgeIds: [], side: 'outside', cutDirection: 'climb', stepdownMm: 2,
          },
          {
            id: 2, name: 'Inner pocket', type: 'pocket', setup: 'Setup 1',
            tool: {number: 1, description: '3mm flat 2FL', diameterMm: 3, missing: false},
            faceIds: [6], edgeIds: [], cutDirection: 'climb', stepdownMm: 2, stepoverPercent: 50,
          },
        ],
        nextId: 3,
      },
      tools: [],
    }));
    mockEngine.generate = jest.fn(async (): Promise<any> => ({
        ok: true,
        gcode: [
          '(STOCK L=10.000 W=10.000 H=10.000)', '(TOOL T1 TYPE=FLAT D=3.000)', 'G21 G90 G17 G54',
          '(OP Rough contour)', 'G0 Z5.000', 'G0 X-4.000 Y-4.000', 'G1 Z-2.000 F200', 'G1 X4.000 Y-4.000 F600', 'G0 Z5.000',
          '(OP Inner pocket)', 'G0 X-2.000 Y-2.000', 'G1 Z-3.000 F200', 'G1 X2.000 Y2.000 F600', 'G0 Z5.000',
          'M5', 'M30', '',
        ].join('\n'),
        operations: [{id: 1, name: 'Rough contour', status: 'ok', moves: 4}, {id: 2, name: 'Inner pocket', status: 'ok', moves: 4}],
        seconds: 0.2,
      }));
    // the panel's loads: 70 W on the contour cut (line 8), 90 W on the pocket cut (line 13)
    const gridCalls: any[][] = [];
    let finishGrid!: () => void;
    mockGrid = (model: any, stock: any, opts: any) => {
      gridCalls.push([model, stock, opts]);
      const power = Float32Array.from(model.moves, (m: any) => m.line == 13 ? 90 : m.line == 8 ? 70 : 0);
      const load = {
        material: opts.material, volume: Float64Array.from(power), seconds: new Float64Array(power.length).fill(1),
        mrr: power.map(p => p * 100), power, engagement: new Float32Array(power.length), scaleMax: 90,
      };
      return new Promise(r => finishGrid = () => r({positions: new Float32Array(0), warnings: [], millis: 1, load}));
    };
    const origRaf = (globalThis as any).requestAnimationFrame;
    const origCancel = (globalThis as any).cancelAnimationFrame;
    (globalThis as any).requestAnimationFrame = () => 1;  // playback frames do not run on their own
    (globalThis as any).cancelAnimationFrame = () => undefined;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);  // jsdom: no canvas for the chart

    try {
      const file = new File([embeddedBytes], 'rounded-cube.step');
      Object.defineProperty(file, 'arrayBuffer', {value: async () => embeddedBytes.buffer.slice(0)});
      await panel.loadLocalFile(file);
      await flush();
      (document.getElementById('cam-plan-simulate') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      // one panel: the chart on top, then the Program tab's controls with the CAM buttons after Done
      const bar = document.getElementById('step-sim-bar')!;
      const chart = document.getElementById('step-load-chart')!;
      const controls = document.getElementById('step-sim-controls')!;
      expect(bar.style.display).toBe('');
      expect(bar.children[0]).toBe(chart);
      expect(bar.children[1]).toBe(controls);
      expect([...controls.children].map(e => e.id)).toEqual([
        'step-sim-prev-op', 'step-sim-play', 'step-sim-next-op', 'step-sim-speed', 'step-load-hot-spots',
        'step-sim-reset', 'step-sim-stock', 'step-sim-paths', 'step-sim-back', 'step-sim-scrub', 'step-sim-info',
        'step-load-chart-status',
      ]);
      expect(chart.style.display).toBe('');
      expect(lastViewer.reservedBottom).toBeGreaterThan(54);  // the view keeps clear of the taller panel

      // loads of the simulated G-code, in the plan's material, with progress
      const player = panel.camSimPlayer();
      expect(gridCalls).toHaveLength(1);
      const [model, stock, opts] = gridCalls[0];
      expect(model).toBe(player.program);
      expect(stock.x1 - stock.x0).toBeCloseTo(10, 6);
      expect(opts.material.kc).toBe(2.5);
      const status = document.getElementById('step-load-chart-status')!;
      const hot = document.getElementById('step-load-hot-spots')!;
      const scrub = document.getElementById('step-sim-scrub')!;
      expect(status.textContent).toBe('Computing load\u2026');
      opts.onProgress(0.5);
      expect(status.textContent).toBe('Computing load\u2026 50%');
      expect(hot.style.display).toBe('none');
      expect(scrub.style.display).toBe('');
      finishGrid();
      await flush();
      expect(status.textContent).toBe('');
      expect(hot.style.display).toBe('');
      expect(scrub.style.display).toBe('none');  // the chart replaces the scrubber

      // Hot spots: worst first; a row pauses and jumps playback to that move
      hot.click();
      const dialog = [...document.body.children].find(e => e.textContent?.startsWith('Hot spots')) as HTMLElement;
      const rows = [...dialog.querySelectorAll('button')].filter(b => b.textContent?.startsWith('Line'));
      expect(rows.map(r => r.textContent)).toEqual([
        'Line 13 \u00b7 90 W \u00b7 9000 mm\u00b3/min \u00b7 Inner pocket',
        'Line 8 \u00b7 70 W \u00b7 7000 mm\u00b3/min \u00b7 Rough contour',
      ]);
      rows[0].click();
      expect(player.isPlaying).toBe(false);
      expect(player.getState().load!.power).toBe(90);

      // tapping the chart seeks and names the op under the pointer
      const canvas = document.getElementById('step-load-chart-canvas')!;
      canvas.getBoundingClientRect = () => ({left: 0, width: 100, top: 0, height: 80, right: 100, bottom: 80, x: 0, y: 0, toJSON() {}}) as DOMRect;
      canvas.dispatchEvent(new MouseEvent('pointerdown', {clientX: 1}));
      canvas.dispatchEvent(new MouseEvent('pointerup', {clientX: 1}));
      const {moveAtTime} = require('../../toolpath/loadChart');
      expect(player.getState().load!.moveIndex).toBe(moveAtTime(player.timeline!.cumulative, 0.01 * player.timeline!.total));
      expect(document.getElementById('step-sim-info')!.textContent).toBe('Rough contour');

      // Done returns to the finished stock; Back to model still leaves the simulation
      (document.getElementById('step-sim-reset') as HTMLButtonElement).click();
      expect(player.isActive).toBe(false);
      expect(bar.style.display).toBe('');
      (document.getElementById('step-sim-back') as HTMLButtonElement).click();
      expect(bar.style.display).toBe('none');
      expect(lastViewer.reservedBottom).toBe(0);
      expect(document.querySelectorAll('.camPlanOpSelected')).toHaveLength(0);

      // simulating again reuses the cached preview and its loads: no second load computation
      (document.getElementById('cam-plan-simulate') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
      expect(gridCalls).toHaveLength(1);
      expect(hot.style.display).toBe('');
      expect(status.textContent).toBe('');
    } finally {
      mockEngine.generate = undefined;
      (globalThis as any).requestAnimationFrame = origRaf;
      (globalThis as any).cancelAnimationFrame = origCancel;
    }
  });

  test('[R153] [R108] op card displays Cut: Both for adaptive operations with cutDirection "both"', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    const {StepPanel} = require('./stepPanel');
    const panel = new StepPanel();
    document.body.append(panel.fileBar, panel.previewElement, panel.setup);
    panel.setVisible(true);
    const {embedCamBlock, encodeCamJson} = require('../../cam/stepCamBlock');
    const embeddedBytes = embedCamBlock(ROUNDED_BYTES, encodeCamJson({
      format: 'touchnc-cam',
      version: 1,
      fileName: 'rounded-cube.step',
      activeSetupName: 'Setup 1',
      plan: {
        name: 'Adaptive Mixed Plan',
        setups: [{
          name: 'Setup 1', wcs: 'G54', up: {kind: 'axis', axis: '+Z'}, rotationDeg: 0,
          stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
          originXY: 'centre', originZ: 'stock-top',
        }],
        operations: [
          {
            id: 1, name: 'Adaptive rough', type: 'adaptive', setup: 'Setup 1',
            tool: {number: 1, description: '6mm flat 3FL', diameterMm: 6, missing: false},
            faceIds: [6], edgeIds: [], side: 'inside', cutDirection: 'both', stepdownMm: 3, stepoverPercent: 20,
          },
        ],
        nextId: 2,
      },
      tools: [],
    }));
    const file = new File([embeddedBytes], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => embeddedBytes.buffer.slice(0)});
    await panel.loadLocalFile(file);
    await flush();

    const planText = document.getElementById('cam-plan-content')!.textContent || '';
    expect(planText).toContain('Adaptive rough');
    expect(planText).toContain('Cut');
    expect(planText).toContain('Both');
  });
});

describe('CAM tab while FluidNC is offline ([R224], [R225])', () => {
  const {ConnectionStatus, setConnectionStatus} = require('../../http/connection') as typeof import('../../http/connection');
  afterEach(() => setConnectionStatus(ConnectionStatus.CONNECTED));

  test('[E174] [R224] Open SD is disabled offline with a tooltip; local and Dropbox stay available', () => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    mountCam();
    const sd = document.getElementById('step-open-sd') as HTMLButtonElement;
    expect(sd.disabled).toBe(false);

    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    expect(sd.disabled).toBe(true);
    expect(sd.title).toBe('Not connected to FluidNC');
    expect((document.getElementById('step-move-sd') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('step-open-local') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('step-open-dropbox') as HTMLButtonElement).disabled).toBe(false);

    setConnectionStatus(ConnectionStatus.CONNECTED);
    expect(sd.disabled).toBe(false);
    expect(sd.title).toBe('Browse STEP files on the FluidNC SD card');
  });

  test('[E175] [R225] [M34] Generate offline loads the program into Program using matched global slots, stays on CAM and never touches the tool table', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    replaceTools([]);
    processTools('[TOOLS:1,6mm flat 2FL,0;2,--,0;3,--,0;4,3mm flat 2FL,-8.5]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-40);

    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 4; i++) await flush();

    const origFetch = globalThis.fetch;
    let step = 0;
    globalThis.fetch = jest.fn(async () => {
      step++;
      const steps = step == 1
          ? [{
            type: 'function_call', id: 'm1', name: 'set_plan', arguments: {
              name: 'Offline',
              operations: [
                {type: 'contour', name: 'Outer', toolDescription: '6mm flat 2FL', faceIds: [6], side: 'outside', stepdownMm: 2},
                {type: 'pocket', name: 'Finish', toolDescription: '3mm flat 2FL', faceIds: [6], stepdownMm: 2},
              ],
            },
          }]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `off${step}`, steps})} as any;
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan it';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    const genMock = jest.fn(async (_req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94\nM5\nM30\n',
      operations: [{id: 1, name: 'Outer', status: 'ok', moves: 10}, {id: 2, name: 'Finish', status: 'ok', moves: 10}],
      seconds: 0.1,
    }));
    mockEngine.generate = genMock;
    try {
      openStockDialog();
      (document.getElementById('cam-stock-box') as HTMLButtonElement).click();
      closeStockDialog();
      showSetupTab();

      setConnectionStatus(ConnectionStatus.DISCONNECTED);
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      (loadGeneratedGCode as jest.Mock).mockClear();
      selectTabMock.mockClear();

      (document.getElementById('cam-plan-generate') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();

      expect(genMock).toHaveBeenCalledTimes(1);
      expect(genMock.mock.calls[0][0].operations.map((o: any) => o.toolNumber)).toEqual([1, 4]);
      expect(loadGeneratedGCode).toHaveBeenCalledWith(expect.stringMatching(/\.nc$/), expect.stringContaining('(STOCK'), true);
      const fileName = (loadGeneratedGCode as jest.Mock).mock.calls[0][0];
      expect(selectTabMock).not.toHaveBeenCalledWith(TAB_PROGRAM);
      expect(sendCommandAndGetStatus).not.toHaveBeenCalled();
      expect(tools[4].name).toBe('3mm flat 2FL');
      expect(isMeasured(1)).toBe(true);
      const texts = messages.entries.map(e => e.text);
      expect(texts).toContain(`${fileName} is loaded in Program; run it once FluidNC is connected`);
      expect(document.getElementById('cam-plan-pane')!.textContent).toContain('is loaded in Program; run it once FluidNC is connected');
    } finally {
      mockEngine.generate = undefined;
      setConnectionStatus(ConnectionStatus.CONNECTED);
      replaceTools([]);
    }
  });

  test('[E217] [R264] CAM assistant mic button streams live dictation into input, preserves prefix, and handles stop/send/errors', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    mountCam();

    const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
    const micBtn = document.getElementById('cam-chat-mic') as HTMLButtonElement;
    const sendBtn = document.getElementById('cam-chat-send') as HTMLButtonElement;
    const clearBtn = document.getElementById('cam-chat-clear') as HTMLButtonElement;
    const statusEl = document.getElementById('cam-agent-status')!;

    expect(micBtn).not.toBeNull();
    expect(micBtn.dataset.state).toBe('idle');

    let latestOpts: any;
    const stopMock = jest.fn(async () => 'Change stepdown to 2 mm.');
    const abortMock = jest.fn();
    setLiveTranscribeStarterForTests(async opts => {
      latestOpts = opts;
      return {stop: stopMock, abort: abortMock};
    });

    try {
      // Preserve existing prefix text while dictating ([E217]).
      input.value = 'Op 2:';
      micBtn.click();
      await flush();
      expect(micBtn.dataset.state).toBe('connecting');
      expect(latestOpts.apiKey).toBe('AIzaLiveKey');

      latestOpts.onReady();
      expect(micBtn.dataset.state).toBe('listening');
      expect(micBtn.getAttribute('aria-pressed')).toBe('true');

      // Live interim updates show immediately after prefix.
      latestOpts.onTranscript({finalText: '', interimText: 'change stepdown', combinedText: 'change stepdown'});
      expect(input.value).toBe('Op 2: change stepdown');

      // Cumulative SMART final replaces dictated span without duplicating.
      latestOpts.onTranscript({
        finalText: 'Change stepdown to 2 mm.',
        interimText: '',
        combinedText: 'Change stepdown to 2 mm.',
      });
      expect(input.value).toBe('Op 2: Change stepdown to 2 mm.');

      // Clicking Mic again stops & flushes without auto-sending.
      micBtn.click();
      await flush();
      expect(stopMock).toHaveBeenCalledTimes(1);
      expect(micBtn.dataset.state).toBe('idle');
      expect(input.value).toBe('Op 2: Change stepdown to 2 mm.');

      // Clicking Send while dictating flushes and sends the combined prompt.
      input.value = '';
      stopMock.mockResolvedValueOnce('Add a 45 degree chamfer.');
      micBtn.click();
      await flush();
      latestOpts.onReady();
      latestOpts.onTranscript({finalText: '', interimText: 'add a 45 degree chamfer', combinedText: 'add a 45 degree chamfer'});

      const origFetch = globalThis.fetch;
      let sentPrompt = '';
      globalThis.fetch = jest.fn(async (_url: any, init: any) => {
        sentPrompt = JSON.parse(init.body).input;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_dict_1',
            status: 'completed',
            steps: [{type: 'model_output', content: [{type: 'text', text: 'Added chamfer.'}]}],
          }),
        } as any;
      }) as any;
      try {
        sendBtn.click();
        await flush();
        await flush();
        await flush();
        expect(sentPrompt).toContain('Add a 45 degree chamfer.');
      } finally {
        globalThis.fetch = origFetch;
      }

      // A failed flush must neither send the prefix nor replace the last assistant reply ([M59]).
      input.value = 'Op 2:';
      micBtn.click();
      await flush();
      latestOpts.onReady();
      const reason = 'Audio received, but no speech recognized. Try again.';
      stopMock.mockImplementationOnce(async () => {
        latestOpts.onError(reason);
        return '';
      });
      sendBtn.click();
      await flush();
      expect(input.value).toBe('Op 2:');
      expect(statusEl.textContent).toContain('Added chamfer.');
      expect(statusEl.getAttribute('role')).not.toBe('alert');
      expect(messages.entries.some(e => e.text == `Dictation failed: ${reason}`)).toBe(true);
      abortMock.mockClear();

      // Clear aborts an active dictation session immediately.
      micBtn.click();
      await flush();
      latestOpts.onReady();
      clearBtn.click();
      expect(abortMock).toHaveBeenCalledTimes(1);
      expect(micBtn.dataset.state).toBe('idle');

      // Without a previous reply, permission errors still leave the status strip hidden ([M59]).
      setLiveTranscribeStarterForTests(async () => {
        throw new Error('Microphone permission denied.');
      });
      micBtn.click();
      await flush();
      expect(micBtn.dataset.state).toBe('idle');
      expect(statusEl.style.display).toBe('none');
      expect(statusEl.textContent).toBe('');
      expect(clearBtn.disabled).toBe(true);
      expect(messages.entries.some(e => e.text == 'Dictation failed: Microphone permission denied.')).toBe(true);
    } finally {
      setLiveTranscribeStarterForTests(undefined);
    }
  });

  test('[E219] [R116] [R190] [R198] Post carries Setup 2 in-process starting StockBox into Program tab', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : n == 2 ? '2mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    (loadGeneratedGCode as jest.Mock).mockClear();
    selectTabMock.mockClear();

    const startStockBox = {
      x0: -5, y0: -5, x1: 5, y1: 5, top: 0, bottom: -9,
      startTop: {x0: -5, y0: -5, cell: 5, nx: 3, ny: 3, z: new Float32Array(9).fill(0)},
      startBottom: {x0: -5, y0: -5, cell: 5, nx: 3, ny: 3, z: new Float32Array(9).fill(-9)},
      startMesh: {vert: new Float32Array(9), tri: new Uint32Array([0, 1, 2])},
    };
    const startSpy = jest.spyOn(inProcessStock, 'setupStart').mockResolvedValue({
      setupName: 'Setup 2',
      key: 'setup1-key',
      plain: false,
      stockBox: startStockBox,
      work: startStockBox.startMesh,
      request: {
        setupName: 'Setup 2',
        key: 'setup1-key',
        workStockBounds: {min: [-5, -5, -9], max: [5, 5, 0]},
        mesh: startStockBox.startMesh,
      },
    });
    mockEngine.generate = jest.fn(async (req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94\nM9\nM5\nM30\n',
      operations: req.operations.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 8})),
      seconds: 0.2,
    }));

    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async (): Promise<any> => {
      calls++;
      const steps = calls == 1
          ? [{type: 'function_call', id: 's1', name: 'set_setup', arguments: {name: 'Setup 2', upFaceId: 4}}]
          : calls == 2
              ? [{type: 'function_call', id: 's2', name: 'set_plan', arguments: {
                name: 'Body',
                operations: [
                  {type: 'contour', name: 'Top contour', setup: 'Setup 1', toolNumber: 1},
                  {type: 'pocket', name: 'Flip pocket', setup: 'Setup 2', toolNumber: 2, faceIds: [6]},
                ],
              }}]
              : [{type: 'model_output', content: [{type: 'text', text: 'Ready.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `ipw${calls}`, steps})};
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
      input.value = 'Plan both sides';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 8; i++) await flush();

      (document.getElementById('cam-tab-setup-2') as HTMLButtonElement).click();
      (document.getElementById('cam-plan-generate') as HTMLButtonElement).click();
      for (let i = 0; i < 4; i++) await flush();

      expect(selectTabMock).toHaveBeenCalledWith(TAB_PROGRAM);
      expect(loadGeneratedGCode).toHaveBeenCalledWith(
          '/rounded-cube_-_Setup_2.nc', expect.stringContaining('G0 G54'), true, startStockBox);
    } finally {
      startSpy.mockRestore();
      globalThis.fetch = origFetch;
      mockEngine.generate = undefined;
    }
  });
});

describe('CAM tab UI edge cases (stepPanel.ts)', () => {
  test('[R96] [R103] [R144] file load errors, drag-and-drop, hover edge label, edges toggle, and plan download', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const preview = document.getElementById('step-preview-3d')!;
    // Unsupported file drop reports error
    const badFile = new File([new Uint8Array([1, 2])], 'notes.txt');
    preview.dispatchEvent(new Event('dragover', {cancelable: true}));
    expect(preview.classList.contains('stepDragOver')).toBe(true);
    preview.dispatchEvent(new Event('dragleave'));
    expect(preview.classList.contains('stepDragOver')).toBe(false);
    const badDrop = new Event('drop', {cancelable: true});
    Object.defineProperty(badDrop, 'dataTransfer', {value: {files: [badFile]}});
    preview.dispatchEvent(badDrop);
    await flush();
    expect(document.getElementById('step-alert')!.textContent).toContain('Unsupported file "notes.txt"');

    // Empty STEP file reports load failure
    const emptyFile = new File([new Uint8Array(0)], 'empty.step');
    Object.defineProperty(emptyFile, 'arrayBuffer', {value: async () => new ArrayBuffer(0)});
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {value: [emptyFile], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();
    expect(document.getElementById('step-alert')!.textContent).toContain('STEP file is empty');

    // Valid drop loads the model
    const goodFile = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(goodFile, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    const goodDrop = new Event('drop', {cancelable: true});
    Object.defineProperty(goodDrop, 'dataTransfer', {value: {files: [goodFile]}});
    preview.dispatchEvent(goodDrop);
    for (let i = 0; i < 4; i++) await flush();
    expect(document.getElementById('step-title')!.textContent).toBe('rounded-cube');

    // Toolbar edges toggle
    const edgesBtn = document.getElementById('step-toggle-edges') as HTMLButtonElement;
    edgesBtn.click();
    expect(lastViewer.setShowEdges).toHaveBeenLastCalledWith(false);
    edgesBtn.click();
    expect(lastViewer.setShowEdges).toHaveBeenLastCalledWith(true);

    // Hover edge formatting for circle, arc, straight, curved, and clear
    const hoverEl = document.getElementById('step-hover')!;
    lastViewer.onHoverChanged({id: 1, kind: 'circular', closed: true, radius: 3, length: 18.85});
    expect(hoverEl.textContent).toContain('Circle R3.00');
    lastViewer.onHoverChanged({id: 2, kind: 'circular', closed: false, radius: 2, length: 3.14});
    expect(hoverEl.textContent).toContain('Arc R2.00');
    lastViewer.onHoverChanged({id: 3, kind: 'straight', closed: false, length: 10});
    expect(hoverEl.textContent).toContain('Straight');
    lastViewer.onHoverChanged({id: 4, kind: 'curved', closed: false, length: 7.5});
    expect(hoverEl.textContent).toContain('Curved');
    lastViewer.onHoverChanged(undefined);
    expect(hoverEl.style.display).toBe('none');

    // Download plan file (#step-download) triggers blob anchor download
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(() => 'blob:plan');
    URL.revokeObjectURL = jest.fn();
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      (document.getElementById('step-download') as HTMLButtonElement).click();
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      clickSpy.mockRestore();
    }
  });

  test('[R264] [R100] [R105] [R123] dictation aborts, chat Retry/Stop/reply toggle, WriteCard cancel/locked, agent view/edges/sim', async () => {
    const keySpy = jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaLiveKey');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? '3mm flat 2FL' : '--';
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    const micBtn = document.getElementById('cam-chat-mic') as HTMLButtonElement;
    const input = document.getElementById('cam-chat-input') as HTMLTextAreaElement;
    const sendBtn = document.getElementById('cam-chat-send') as HTMLButtonElement;
    let latestOpts: any;
    const abortMock = jest.fn();
    setLiveTranscribeStarterForTests(async opts => {
      latestOpts = opts;
      return {stop: jest.fn(async () => ''), abort: abortMock};
    });

    try {
      // onLevel sets --mic-level; onEnd returns to idle
      micBtn.click();
      await flush();
      latestOpts.onReady();
      latestOpts.onLevel(0.6);
      expect(micBtn.style.getPropertyValue('--mic-level')).toBe('60%');
      latestOpts.onEnd();
      expect(micBtn.dataset.state).toBe('idle');
      expect(micBtn.style.getPropertyValue('--mic-level')).toBe('');

      // Switching away from CAM tab aborts active dictation
      micBtn.click();
      await flush();
      latestOpts.onReady();
      tabSelectChannel.sendEvent(new TabSelectEvent(TAB_PROGRAM, document.createElement('div')));
      expect(abortMock).toHaveBeenCalledTimes(1);
      expect(micBtn.dataset.state).toBe('idle');

      // Machine entering Run aborts active dictation
      abortMock.mockClear();
      micBtn.click();
      await flush();
      latestOpts.onReady();
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      expect(abortMock).toHaveBeenCalledTimes(1);
      expect(micBtn.dataset.state).toBe('idle');
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');

      // Removing API key while dictating aborts dictation; restoring key shows idle
      abortMock.mockClear();
      micBtn.click();
      await flush();
      latestOpts.onReady();
      keySpy.mockReturnValue('');
      preferencesChannel.sendEvent();
      expect(abortMock).toHaveBeenCalledTimes(1);
      keySpy.mockReturnValue('AIzaLiveKey');
      preferencesChannel.sendEvent();
      expect(micBtn.dataset.state).toBe('idle');
    } finally {
      setLiveTranscribeStarterForTests(undefined);
    }

    // Enter submits, Shift+Enter does not; API failure shows Retry; Retry succeeds and expands markdown reply
    const origFetch = globalThis.fetch;
    let attempt = 0;
    globalThis.fetch = jest.fn(async () => {
      attempt++;
      if (attempt == 1) throw new Error('Network unreachable');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'int_retry_ok',
          steps: [{type: 'model_output', content: [{type: 'text', text: '# Summary\nDetailed **answer** here.'}]}],
        }),
      } as any;
    }) as any;
    try {
      input.value = 'Check part';
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', shiftKey: true, cancelable: true}));
      expect(attempt).toBe(0);
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', cancelable: true}));
      for (let i = 0; i < 4; i++) await flush();

      const statusEl = document.getElementById('cam-agent-status')!;
      expect(statusEl.getAttribute('role')).toBe('alert');
      expect(statusEl.textContent).toContain('Network unreachable');

      const retryBtn = statusEl.querySelector('button') as HTMLButtonElement;
      retryBtn.click();
      for (let i = 0; i < 4; i++) await flush();
      expect(statusEl.textContent).toContain('Summary');

      // Toggle expanded reply via button and status text
      const replyEl = document.getElementById('cam-agent-reply')!;
      expect(replyEl.style.display).toBe('none');
      (document.getElementById('cam-agent-toggle') as HTMLButtonElement).click();
      expect(replyEl.style.display).toBe('');
      expect(replyEl.innerHTML).toContain('<strong>answer</strong>');
      (statusEl.querySelector('.camAgentStatusText') as HTMLElement).click();
      expect(replyEl.style.display).toBe('none');
    } finally {
      globalThis.fetch = origFetch;
    }

    // Stop button aborts an in-flight request -> shows "Cancelled."
    const origFetchStop = globalThis.fetch;
    globalThis.fetch = jest.fn((_url: any, init: any) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), {name: 'AbortError'})));
    })) as any;
    try {
      input.value = 'Long query';
      sendBtn.click();
      await flush();
      expect(sendBtn.textContent).toBe('Stop');
      sendBtn.click();
      for (let i = 0; i < 3; i++) await flush();
      expect(document.getElementById('cam-agent-status')!.textContent).toContain('Cancelled.');
    } finally {
      globalThis.fetch = origFetchStop;
    }

    // Agent view, edges, simulate_operations, and WriteCard Cancel + machineLocked Apply
    mockEngine.generate = jest.fn(async (req: any): Promise<any> => ({
      ok: true,
      gcode: '(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94\nG1 Z-1 F200\nM5\nM30\n',
      operations: req.operations.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 4, cycleTime: '00:01:10'})),
      seconds: 0.1,
    }));
    let callNum = 0;
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => {
      callNum++;
      const steps = callNum == 1
          ? [
            {type: 'function_call', id: 'v1', name: 'set_view', arguments: {showEdges: false, showAxes: false, view: 'fit', partVisibility: [{partIndex: 0, visible: false}]}},
            {type: 'function_call', id: 'v2', name: 'set_view', arguments: {view: 'top'}},
            {type: 'function_call', id: 'e1', name: 'select_edges', arguments: {edgeIds: [1], mode: 'replace', focus: true}},
            {type: 'function_call', id: 'e2', name: 'select_edges', arguments: {edgeIds: [2], mode: 'add'}},
            {type: 'function_call', id: 'e3', name: 'select_edges', arguments: {edgeIds: [1], mode: 'remove'}},
            {type: 'function_call', id: 'f1', name: 'select_faces', arguments: {faceIds: [1], mode: 'add'}},
            {type: 'function_call', id: 'f2', name: 'select_faces', arguments: {faceIds: [1], mode: 'remove'}},
            {type: 'function_call', id: 'c1', name: 'clear_selection', arguments: {}},
            {type: 'function_call', id: 'p1', name: 'set_plan', arguments: {name: 'Sim plan', operations: [{type: 'pocket', name: 'P1', toolNumber: 1, faceIds: [6]}]}},
            {type: 'function_call', id: 's1', name: 'simulate_operations', arguments: {operationIds: [1], gougeCheck: false}},
            {type: 'function_call', id: 'w1', name: 'add_tool', arguments: {number: 5, name: '6mm flat'}},
          ]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `wc${callNum}`, steps})} as any;
    }) as any;
    try {
      input.value = 'Adjust view, simulate, and add tool';
      sendBtn.click();
      for (let i = 0; i < 10; i++) await flush();

      expect(lastViewer.setShowAxes).toHaveBeenCalledWith(false);
      expect(lastViewer.setPartVisible).toHaveBeenCalledWith(0, false);
      expect(lastViewer.fit).toHaveBeenCalled();
      expect(lastViewer.setView).toHaveBeenCalledWith('top');
      expect(lastViewer.clearSelection).toHaveBeenCalled();

      // Apply WriteCard while machine is locked (<Run|...>) -> shows locked error without writing
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      const applyBtn = document.querySelector('#cam-agent-cards .camCardApply') as HTMLButtonElement;
      expect(applyBtn).not.toBeNull();
      applyBtn.click();
      for (let i = 0; i < 6; i++) await flush();
      expect(document.getElementById('cam-agent-cards')!.textContent).toContain('cannot be changed while a program runs');
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');

      // Clicking op card when engine returns error shows inline status error and highlights faces
      mockEngine.generate = jest.fn(async () => ({ok: false, gcode: '', operations: [], error: 'Sim engine failed'}));
      openStockDialog();
      (document.getElementById('cam-stock-cylinder') as HTMLButtonElement).click(); // invalidate sim cache
      closeStockDialog();
      opCards()[0].click();
      for (let i = 0; i < 6; i++) await flush();
      expect(document.getElementById('cam-plan-status')!.textContent).toContain('Sim engine failed');
    } finally {
      globalThis.fetch = origFetch2;
      mockEngine.generate = undefined;
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    }
  });

  test('[U69] [U87] [U90] [R114] [R191] [R195] Stock (fixed/material), Setup (tilt/Z origin), and Workholding (Vise/Chuck/Other) dialogs', async () => {
    setStepParserForTests(async () => roundedOcctResult);
    mountCam();

    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    // 1. Stock dialog: Fixed Box, Cylinder, Tube, and Material selection
    const stockDlg = openStockDialog();
    (document.getElementById('cam-stock-fixed') as HTMLButtonElement).click();
    expect(document.getElementById('cam-stock-length')).not.toBeNull();
    expect(document.getElementById('cam-stock-width')).not.toBeNull();
    expect(document.getElementById('cam-stock-height')).not.toBeNull();

    (document.getElementById('cam-stock-cylinder') as HTMLButtonElement).click();
    expect(document.getElementById('cam-stock-diameter')).not.toBeNull();

    (document.getElementById('cam-stock-tube') as HTMLButtonElement).click();
    expect(document.getElementById('cam-stock-inner-diameter')).not.toBeNull();

    const matSel = document.getElementById('cam-stock-material') as HTMLSelectElement;
    matSel.value = matSel.options[1].value;
    matSel.dispatchEvent(new Event('change'));
    machineProfileChannel.sendEvent();
    expect(stockDlg.querySelector('#cam-stock-material')).not.toBeNull();

    (document.getElementById('cam-stock-box') as HTMLButtonElement).click();
    (document.getElementById('cam-stock-auto') as HTMLButtonElement).click();

    // Opening Setup dialog while Stock dialog is open closes Stock dialog cleanly
    openSetupEditor();
    expect(document.getElementById('cam-stock-dialog')).toBeNull();
    (document.getElementById('cam-setup-tilt-y') as HTMLButtonElement).click();
    (document.querySelector('[data-origin-z="model-top"]') as HTMLButtonElement).click();
    (document.querySelector('[data-origin-z="stock-bottom"]') as HTMLButtonElement).click();
    (document.querySelector('[data-origin-z="stock-top"]') as HTMLButtonElement).click();

    // Opening Workholding dialog while Setup dialog is open closes Setup dialog cleanly
    (document.getElementById('cam-setup-workholding') as HTMLButtonElement).click();
    expect(document.getElementById('cam-setup-dialog')).toBeNull();
    const whDlg = document.getElementById('cam-workholding-dialog')!;
    expect(whDlg).not.toBeNull();

    (document.getElementById('cam-holding-kind-vise') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('Kurt 4"');
    const pick = (value: string) => {
      const sel = document.getElementById('cam-holding-fixture') as HTMLSelectElement;
      sel.value = value;
      sel.dispatchEvent(new Event('change'));
    };
    pick('kurt-6');
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('Kurt 6"');
    (document.getElementById('cam-holding-clamp-x') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('\u00b1X');
    (document.getElementById('cam-holding-pos-neg') as HTMLButtonElement).click();
    (document.getElementById('cam-holding-pos-pos') as HTMLButtonElement).click();
    (document.getElementById('cam-holding-pos-center') as HTMLButtonElement).click();
    pick('custom');
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('Custom vise');

    // Chuck 3-jaw -> 4-jaw library chucks
    (document.getElementById('cam-holding-kind-chuck') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('3-jaw');
    pick('4-jaw-100mm');
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('4-jaw');
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('100');

    // Other -> edit note (re-query live input after re-render), blank note restores old value
    (document.getElementById('cam-holding-kind-other') as HTMLButtonElement).click();
    let noteInput = document.getElementById('cam-holding-other-note') as HTMLInputElement;
    noteInput.value = 'Fixture plate';
    noteInput.dispatchEvent(new Event('change'));
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('Fixture plate');
    noteInput = document.getElementById('cam-holding-other-note') as HTMLInputElement;
    noteInput.value = '   ';
    noteInput.dispatchEvent(new Event('change'));
    expect(noteInput.value).toBe('Fixture plate');

    // Back to None and close
    (document.getElementById('cam-holding-kind-none') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-badge')!.textContent).toContain('None');
    (document.getElementById('cam-workholding-dialog-close') as HTMLButtonElement).click();
    expect(document.getElementById('cam-workholding-dialog')).toBeNull();
  });

  test('[M62] [R139] [R268] Tool matching dialog Create tool, error handling, Tools navigation, and Tool table full badge', async () => {
    (preferences.geminiApiKey as jest.Mock).mockReturnValue('AIzaLiveKey');
    setStepParserForTests(async () => roundedOcctResult);
    replaceTools([]);
    processTools('[TOOLS:1,6mm flat 2FL,0;2,--,0]');

    mountCam();
    const fileInput = document.getElementById('step-file-input') as HTMLInputElement;
    const file = new File([ROUNDED_BYTES], 'rounded-cube.step');
    Object.defineProperty(file, 'arrayBuffer', {value: async () => ROUNDED_BYTES.buffer.slice(0)});
    Object.defineProperty(fileInput, 'files', {value: [file], configurable: true});
    fileInput.dispatchEvent(new Event('change'));
    for (let i = 0; i < 3; i++) await flush();

    // Plan with a missing 3mm flat tool
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls++;
      const steps = calls == 1
          ? [{
            type: 'function_call', id: 'tm1', name: 'set_plan', arguments: {
              name: 'Missing tool plan',
              operations: [{type: 'pocket', name: 'Pocket', toolDescription: '3mm flat 2FL', faceIds: [6]}],
            },
          }]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `tm${calls}`, steps})} as any;
    }) as any;
    try {
      (document.getElementById('cam-chat-input') as HTMLTextAreaElement).value = 'Plan pocket';
      (document.getElementById('cam-chat-send') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i++) await flush();
    } finally {
      globalThis.fetch = origFetch;
    }

    // Open tool-match dialog; Create button error surfaces in messages.error
    const addSpy = jest.spyOn(toolsMod, 'addTool')
        .mockRejectedValueOnce(new Error('Write failed'))
        .mockImplementationOnce(async (slot, name) => {
          processTools(`[TOOLS:1,6mm flat 2FL,0;${slot},${name},0]`);
        });
    try {
      (document.getElementById('cam-missing-tools-create') as HTMLButtonElement).click();
      const createBtn = document.querySelector('#cam-tool-match-dialog button[id^="cam-tool-create-"]') as HTMLButtonElement;
      createBtn.click();
      await flush();
      expect(messages.entries.some(e => e.level == 'error' && e.text.includes('Write failed'))).toBe(true);

      // Second click succeeds and rebinds
      const createBtn2 = document.querySelector('#cam-tool-match-dialog button[id^="cam-tool-create-"]') as HTMLButtonElement;
      createBtn2.click();
      await flush();
      expect(document.getElementById('cam-tool-match-dialog')!.textContent).toContain('match the global tool table');

      // Tools button closes dialog and switches to TAB_TOOLS
      (document.getElementById('cam-tool-match-tools') as HTMLButtonElement).click();
      expect(selectTabMock).toHaveBeenCalledWith(TAB_TOOLS);

      // Fill all 15 slots with non-matching tools -> Tool table full badge
      const allFull = Array.from({length: 15}, (_, i) => `${i + 1},12mm flat 2FL,0`).join(';');
      processTools(`[TOOLS:${allFull}]`);
      (document.getElementById('cam-missing-tools-create') as HTMLButtonElement).click();
      expect(document.getElementById('cam-tool-match-dialog')!.textContent).toContain('Tool table full');
      (document.getElementById('cam-tool-match-close') as HTMLButtonElement).click();
    } finally {
      addSpy.mockRestore();
      replaceTools([]);
    }
  });
});
