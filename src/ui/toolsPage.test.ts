import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('{"tools":{}}')),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()},
}));
jest.mock('../machine/probe', () => ({
  probe: {isProbeMode: jest.fn(() => true), measure: jest.fn()},
}));
// the 3D viewer (three.js, manifold wasm) is not needed: only the program's tools and name
jest.mock('../toolpath/display', () => ({
  display: {
    programTools: jest.fn(() => []),
    programName: jest.fn(() => undefined),
  },
}));
jest.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: jest.fn(),
}));

import {sendCommandAndGetStatus, writeFile} from '../http/http';
import {Numpad, NumpadType} from './numpad';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {messages} from '../messages/messages';
import {probe} from '../machine/probe';
import {display} from '../toolpath/display';
import {toolHoldersButton, toolsPanel} from './toolsPage';
import {currentModal, processModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {
  deleteToolHolder, getToolHolders, isEmpty, loadToolParams, processTools, replaceTools, saveToolHolder,
  setCurrentToolOffset, setToolParams, tools, TOOLS_FILE_NAME,
} from '../machine/tools';
import {CAT40_FLANGE_SEGMENTS, getDefaultHolder, hasCat40Flange} from '../machine/toolHolders';
import {renderHolderProfileSvg} from './toolHolderDialog';
import * as toolHolderViewer3d from './toolHolderViewer3d';
import {closeModal} from '../dialog/modaldlg';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE, TAB_TOOLS} from '../config/preferences';
import {Tool} from '../toolpath/gcodeModel';
import {connectionChannel, programModelChannel, tabSelectChannel, TabSelectEvent, toolTableChannel} from '../events/eventbus';
import * as connection from '../http/connection';
import * as toolTable from '../machine/tools';
import {initTools} from '../machine/tools';

// the event listeners main.ts registers at startup
initTools();

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const clearSent = () => (sendCommandAndGetStatus as jest.Mock).mockClear();
const programTools = display.programTools as jest.Mock;
const programName = display.programName as jest.Mock;
const confirmCalls = () => (ConfirmDialog as jest.Mock).mock.calls;
const numpadCalls = () => (Numpad as unknown as jest.Mock).mock.calls;
const flush = () => new Promise(r => setTimeout(r, 0));
const waitFor = async (pred: () => boolean, timeoutMs = 500): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5));
  }
};

const tool = (t: Partial<Tool>): Tool => ({diameter: 6, shape: 'flat', angle: 0, source: 'comment', ...t} as Tool);

const page = () => document.getElementById('tools-page')!;
const list = () => document.getElementById('tools-list')!;
const side = () => document.getElementById('tools-side')!;
const row = (n: number) => list().children[n - 1] as HTMLElement;
const measureBtn = () => document.getElementById('tools-measure') as HTMLButtonElement;
const clearBtn = () => side().querySelector('button[title^="Empty T"]') as HTMLButtonElement;
const settingBtn = (name: string) => side().querySelector(`button[title="${name}"]`) as HTMLButtonElement;
const settingVal = (name: string) => settingBtn(name).querySelector('.numFieldInlineValue')!.textContent;
const methodSelect = () => side().querySelector('select') as HTMLSelectElement;
const sideLabels = () => [...side().querySelectorAll('.selectRowLabel, .numFieldInlineLabel')].map(e => e.textContent);

/** Loads tool n as the controller would report it (via $G). */
const reportTool = (n: number) => processModal(`[GC:G0 G54 G17 ${currentModal.units} G90 G94 M5 M9 T${n} F0 S0]`);

/** Builds the page and shows it: the holder preview's viewer is created when the Tools tab is first shown ([N4]). */
function build(): HTMLElement {
  const e = toolsPanel();
  document.body.appendChild(e);
  tabSelectChannel.sendEvent(new TabSelectEvent(TAB_TOOLS, e));
  return e;
}

describe('Tools page', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
    preferences.settings = undefined;
    (probe.isProbeMode as jest.Mock).mockImplementation(() => preferences.getSelect(PROBE_TYPE)?.getValue() != 'manual');
    programTools.mockReturnValue([]);
    programName.mockReturnValue(undefined);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    replaceTools([]);  // forget measurements from earlier tests
    processTools('[TOOLS:1,1/4 end mill,0;2,6mm endmill,-3.1;3,--,0;4,ball <3>,0;5,--,0;6,--,0;7,--,0;8,--,0;'
        + '9,--,0;10,--,0;11,--,0;12,--,0;13,--,0;14,--,0;15,--,0]');
    await flush();
    jest.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    preferences.settings = undefined;
  });

  describe('offline editing', () => {
    afterEach(() => jest.restoreAllMocks());

    async function freshReports() {
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      reportTool(2);
      processTools('[TOOLS:1,1/4 end mill,0;2,6mm endmill,-3.1]');
      await toolTable.loadToolParams();
    }

    test('[E221] [R266] drops to Geometry, selects empty slots locally and guards stale controls', async () => {
      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(false);
      const edit = jest.spyOn(toolTable, 'setToolParams').mockResolvedValue(undefined);
      reportTool(2);
      build();
      const measure = measureBtn();
      expect(measure.disabled).toBe(false);
      offline.mockReturnValue(true);
      connectionChannel.sendEvent(false);
      expect(list().querySelector('.toolsTagLoaded, .toolsRowLoaded')).toBeNull();
      expect((document.getElementById('tools-tab-measure') as HTMLButtonElement).disabled).toBe(true);
      expect(measureBtn()).toBeNull();
      measure.click();
      expect(probe.measure).not.toHaveBeenCalled();
      row(3).click();
      expect(side().textContent).toContain('T3');
      expect(currentModal.tool).toBe(2);
      document.getElementById('tool-diameter')!.click();
      numpadCalls().at(-1)![2]('6');
      const holder = document.getElementById('tool-holder') as HTMLSelectElement;
      holder.value = 'er32';
      holder.dispatchEvent(new Event('change'));
      expect(edit).toHaveBeenCalledWith(3, {diameterMm: 6});
      expect(edit).toHaveBeenCalledWith(3, {holderId: 'er32'});
      expect(sent()).toEqual([]);
      expect(writeFile).not.toHaveBeenCalled();

      // An offline numpad may still be open when the socket reconnects.
      document.getElementById('tool-diameter')!.click();
      offline.mockReturnValue(false);
      connectionChannel.sendEvent(true);
      row(4).click();
      expect(sent()).toEqual([]);
      expect((document.getElementById('tool-diameter') as HTMLButtonElement).disabled).toBe(true);
      expect(list().querySelector('.toolsTagLoaded')).toBeNull();
      await freshReports();
      numpadCalls().at(-1)![2]('9');
      expect(edit).toHaveBeenCalledTimes(2);
      expect(row(2).querySelector('.toolsTagLoaded')).not.toBeNull();
      expect(measureBtn().disabled).toBe(false);
    });

    test('[R266] [R60] Clear remains a confirmed local edit offline', () => {
      jest.spyOn(connection, 'isOffline').mockReturnValue(true);
      const clear = jest.spyOn(toolTable, 'clearTool').mockImplementation(jest.fn());
      build();
      clearBtn().click();
      expect(clear).not.toHaveBeenCalled();
      confirmCalls()[0][1]();
      expect(clear).toHaveBeenCalledWith(1);
      expect(sent()).toEqual([]);
    });

    test('[R266] [R258] an open holder editor follows connection and sync while ignoring a stale Run offline', async () => {
      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(true);
      const busy = jest.spyOn(toolTable, 'toolSyncBusy').mockReturnValue(false);
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      build();
      document.getElementById('tool-holders-open')!.click();
      try {
        const newHolder = () => document.getElementById('tool-holder-new') as HTMLButtonElement;
        expect(newHolder().disabled).toBe(false);
        offline.mockReturnValue(false);
        busy.mockReturnValue(true);
        connectionChannel.sendEvent(true);
        await freshReports();
        expect(newHolder().disabled).toBe(true);
        busy.mockReturnValue(false);
        toolTableChannel.sendEvent();
        expect(newHolder().disabled).toBe(false);
      } finally {
        closeModal('');
      }
    });

    test('[E222] [R266] dependent tools wait for a new T1 reference', () => {
      const required = jest.spyOn(toolTable, 'toolReferenceRequired').mockReturnValue(true);
      reportTool(2);
      build();
      expect(measureBtn().disabled).toBe(true);
      reportTool(1);
      expect(measureBtn().disabled).toBe(false);
      required.mockReturnValue(false);
      reportTool(2);
      expect(measureBtn().disabled).toBe(false);
    });
  });

  describe('the table', () => {
    test('lists every tool with its number, name and length', () => {
      build();
      expect(page()).not.toBeNull();
      expect(list().children.length).toBe(15);
      expect(row(2).querySelector('.toolsNum')!.textContent).toBe('2');
      expect(row(2).querySelector('.toolsName')!.textContent).toContain('6mm endmill');
      expect(row(2).querySelector('.toolsLength')!.textContent).toBe('-3.10');  // an old non-zero offset counts
      expect(row(1).querySelector('.toolsLength')!.textContent).toBe('\u2014');  // T1 not measured yet
      expect(row(3).querySelector('.toolsName')!.textContent).toContain('empty');
      expect(row(3).querySelector('.toolsMuted')).not.toBeNull();
      expect(row(3).querySelector('.toolsLength')!.textContent).toBe('\u2014');
    });

    test('names are shown as text, not HTML', () => {
      build();
      expect(row(4).querySelector('.toolsName')!.textContent).toContain('ball <3>');
      expect(row(4).querySelector('.toolsName')!.innerHTML).toContain('ball &lt;3&gt;');
    });

    test('T1 is tagged as the reference; the loaded tool is tagged and highlighted, and selected', () => {
      reportTool(2);
      build();
      expect(row(1).querySelector('.toolsTagRef')!.textContent).toBe('reference');
      expect(row(2).querySelector('.toolsTagLoaded')!.textContent).toBe('loaded');
      expect(row(1).querySelector('.toolsTagLoaded')).toBeNull();
      expect(row(2).classList.contains('toolsRowLoaded')).toBe(true);
      expect(row(2).classList.contains('toolsRowSelected')).toBe(true);
      expect(row(1).classList.contains('toolsRowLoaded')).toBe(false);
      expect(side().textContent).toContain('T2');
    });

    test('with no tool loaded (T0) T1 is shown', () => {
      reportTool(0);
      build();
      expect(row(1).classList.contains('toolsRowSelected')).toBe(true);
      expect(list().querySelector('.toolsTagLoaded')).toBeNull();
      expect(measureBtn().disabled).toBe(true);  // T1 is not loaded
    });

    test('measured lengths: T1 is the reference (0), others are signed offsets from it', () => {
      setCurrentToolOffset(-50);  // T1 (loaded) measured at machine Z -50
      reportTool(4);
      setCurrentToolOffset(-47.5);  // T4 2.5 mm shorter
      expect(sent()).toContain('$T4=ball <3>,2.5');
      processTools('[TOOLS:4,ball <3>,2.5]');  // the table as the controller reports it back
      build();
      expect(row(1).querySelector('.toolsLength')!.textContent).toBe('0.00');
      expect(row(4).querySelector('.toolsLength')!.textContent).toBe('+2.50');
      expect(row(2).querySelector('.toolsLength')!.textContent).toBe('-3.10');
    });

    test('lengths follow the units', () => {
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
      build();
      expect(row(2).querySelector('.toolsLength')!.textContent).toBe('-0.122');
    });

    test('[R59] tapping a tool loads it (idle only), syncs G43.1, then asks for the parser state', async () => {
      build();
      row(3).click();
      await flush();
      expect(sent()).toEqual(['T3', 'G43.1 Z0', '$G']);
      // shown at once, before the controller confirms it
      expect(row(3).classList.contains('toolsRowSelected')).toBe(true);
      expect(side().textContent).toContain('T3');
      expect(measureBtn().disabled).toBe(true);  // not loaded until confirmed
    });

    test('[E283] [R59] tapping a measured tool sends T<n>, G43.1 Z<offset> in active units, and $G', async () => {
      build();
      row(2).click();  // T2 has measured offset -3.1 mm
      await flush();
      expect(sent()).toEqual(['T2', 'G43.1 Z-3.1', '$G']);

      clearSent();
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
      row(2).click();
      await flush();
      expect(sent()).toEqual(['T2', 'G43.1 Z-0.12205', '$G']);
    });

    test('tapping the loaded tool does nothing', async () => {
      build();
      row(1).click();
      await flush();
      expect(sent()).toEqual([]);
    });

    test('tapping a tool does nothing unless idle', async () => {
      build();
      processMachineState('<Run|MPos:0,0,1|FS:100,0|WCO:0,0,0>');
      row(2).click();
      await flush();
      expect(sent()).toEqual([]);
      expect(row(1).classList.contains('toolsRowSelected')).toBe(true);
    });

    test('when the controller reports a new tool, it is selected without popping a toast', () => {
      build();
      reportTool(2);
      expect(messages.info).not.toHaveBeenCalled();
      expect(row(2).classList.contains('toolsRowSelected')).toBe(true);
      expect(row(2).classList.contains('toolsRowLoaded')).toBe(true);
      expect(measureBtn().disabled).toBe(false);

      reportTool(5);
      expect(messages.info).not.toHaveBeenCalled();
      expect(row(5).classList.contains('toolsRowSelected')).toBe(true);
    });

    test('a tool number outside the table is not selected', () => {
      build();
      reportTool(2);
      reportTool(99);
      expect(messages.info).not.toHaveBeenCalled();
      expect(row(2).classList.contains('toolsRowSelected')).toBe(true);
      expect(row(2).classList.contains('toolsRowLoaded')).toBe(false);
    });

    test('the page follows tool table changes', () => {
      build();
      processTools('[TOOLS:3,drill 3mm,-12]');
      expect(row(3).querySelector('.toolsName')!.textContent).toContain('drill 3mm');
      expect(row(3).querySelector('.toolsLength')!.textContent).toBe('-12.00');
    });
  });

  describe('program tools', () => {
    test('tools used by the program are tagged; unmeasured ones are flagged when the program has several', () => {
      programTools.mockReturnValue([tool({number: 1}), tool({number: 2}), tool({number: 3})]);
      build();
      expect(row(2).querySelector('.toolsTagProgram')!.textContent).toBe('in program');  // measured
      expect(row(1).querySelector('.toolsTagWarn')!.textContent).toBe('in program \u00b7 not measured');
      expect(row(3).querySelector('.toolsTagWarn')).not.toBeNull();
      expect(row(4).querySelector('.toolsTag.toolsTagProgram, .toolsTagWarn')).toBeNull();
    });

    test('a single-tool program needs no measuring', () => {
      programTools.mockReturnValue([tool({number: 3})]);
      build();
      expect(row(3).querySelector('.toolsTagProgram')).not.toBeNull();
      expect(row(3).querySelector('.toolsTagWarn')).toBeNull();
    });

    test('the page follows a newly loaded program and does not show Use program tools', () => {
      build();
      expect(page().querySelector('.toolsHeader')).toBeNull();
      expect(document.getElementById('tools-use-program')).toBeNull();
      programTools.mockReturnValue([tool({number: 2})]);
      programModelChannel.sendEvent();
      expect(row(2).querySelector('.toolsTagProgram')).not.toBeNull();
    });
  });

  describe('the selected tool', () => {
    test('[R60] shows its number, read-only summary (no name input) and Clear', () => {
      reportTool(2);
      build();
      expect(side().querySelector('input')).toBeNull();
      expect(side().querySelector('.toolsTitleText')!.textContent).toBe('T2');
      expect(side().querySelector('.toolsTitleSummary')!.textContent).toBe('6mm endmill');
      expect(clearBtn().textContent).toContain('Clear');
      expect(clearBtn().disabled).toBe(false);
    });

    test('[R60] an empty tool shows muted empty summary, and Clear is disabled', async () => {
      build();
      row(3).click();
      await flush();
      const summary = side().querySelector('.toolsTitleSummary')!;
      expect(summary.textContent).toBe('empty');
      expect(summary.classList.contains('toolsMuted')).toBe(true);
      expect(clearBtn().disabled).toBe(true);
    });

    test('[R60] Clear asks with the tool summary, then empties the tool', () => {
      reportTool(2);
      build();
      clearBtn().click();
      const [text, action] = confirmCalls()[0];
      expect(text).toBe('Clear T2 (6mm endmill)?');
      expect(sent()).toEqual([]);
      action();
      expect(sent()).toEqual(['$T2=--,0']);
    });

    test('Clear of an empty but measured tool forgets its measurement', () => {
      reportTool(3);
      setCurrentToolOffset(-10);  // T3 measured, though unnamed
      build();
      expect(clearBtn().disabled).toBe(false);
      clearBtn().click();
      expect(confirmCalls()[0][0]).toBe('Clear T3?');
      clearSent();
      confirmCalls()[0][1]();
      expect(sent()).toEqual(['$T3=--,0']);
      expect(row(3).querySelector('.toolsLength')!.textContent).toBe('\u2014');
    });

    test('Measure probes the loaded tool when idle', () => {
      reportTool(2);
      build();
      expect(measureBtn().textContent).toContain('Measure T2');
      expect(measureBtn().title).toBe('Measure the length of T2');
      expect(measureBtn().disabled).toBe(false);
      measureBtn().click();
      expect(probe.measure).toHaveBeenCalledTimes(1);
    });

    test('[R63] [R360] [M91] Measure is disabled with the reason while E-Stop is active', () => {
      reportTool(2);
      build();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
      expect(measureBtn().disabled).toBe(true);
      expect(measureBtn().title).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      expect(measureBtn().disabled).toBe(false);
      expect(measureBtn().title).toBe('Measure the length of T2');
    });

    test('Measure is disabled while not idle', () => {
      reportTool(2);
      build();
      processMachineState('<Run|MPos:0,0,2|FS:100,0|WCO:0,0,0>');
      expect(measureBtn().disabled).toBe(true);
      processMachineState('<Idle|MPos:0,0,2|FS:0,0|WCO:0,0,0>');
      expect(measureBtn().disabled).toBe(false);
    });
  });

  describe('measurement settings', () => {
    test('before the preferences load: probe method, zero values', () => {
      build();
      expect(methodSelect().value).toBe('probe');
      expect([...methodSelect().options].map(o => o.textContent)).toEqual(['Probe', 'Manual']);
      expect(sideLabels()).toEqual(['Method', 'Plate thickness', 'Probe feed', 'Max travel', 'Retract']);
      expect(settingVal(PROBE_OFFSET)).toBe('0.00');
      expect(settingVal(PROBE_FEED)).toBe('0');
    });

    test('if the probe mode cannot be read yet, probing is assumed', () => {
      (probe.isProbeMode as jest.Mock).mockImplementation(() => {
        throw new Error('not loaded');
      });
      build();
      expect(methodSelect().value).toBe('probe');
      expect(sideLabels()).toContain('Retract');
    });

    test('changing the method before the preferences load just redraws', () => {
      build();
      methodSelect().value = 'manual';
      methodSelect().dispatchEvent(new Event('change'));
      expect(writeFile).not.toHaveBeenCalled();
      expect(methodSelect().value).toBe('probe');
    });

    describe('with preferences', () => {
      beforeEach(async () => {
        await preferences.load();
        jest.clearAllMocks();
      });

      test('show the probe settings (feed as a whole number)', () => {
        build();
        expect(settingVal(PROBE_OFFSET)).toBe('0.00');
        expect(settingVal(PROBE_FEED)).toBe('100');
        expect(settingVal(PROBE_MAX_TRAVEL)).toBe('1000.00');
        expect(settingVal(PROBE_RETRACT)).toBe('10.00');
      });

      test('in inches', () => {
        processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
        build();
        expect(settingVal(PROBE_FEED)).toBe('4');
        expect(settingVal(PROBE_RETRACT)).toBe('0.394');
      });

      test('switching to manual saves the preference and hides the probe-only settings', () => {
        build();
        methodSelect().value = 'manual';
        methodSelect().dispatchEvent(new Event('change'));
        expect(preferences.getSelect(PROBE_TYPE)!.getValue()).toBe('manual');
        expect(writeFile).toHaveBeenCalledTimes(1);
        expect(methodSelect().value).toBe('manual');
        expect(sideLabels()).toEqual(['Method', 'Plate thickness']);

        methodSelect().value = 'probe';
        methodSelect().dispatchEvent(new Event('change'));
        expect(preferences.getSelect(PROBE_TYPE)!.getValue()).toBe('probe');
        expect(sideLabels()).toContain('Probe feed');
      });

      test('a setting opens the numpad; a new value is saved (in mm) and shown', () => {
        build();
        settingBtn(PROBE_OFFSET).click();
        expect(numpadCalls().length).toBe(1);
        const [type, get, set] = numpadCalls()[0];
        expect(type).toBe(NumpadType.FLOAT);
        expect(get()).toBe('0.00');
        set('12.7');
        expect(preferences.floatSetting(PROBE_OFFSET).getValue()).toBe(12.7);
        expect(writeFile).toHaveBeenCalledTimes(1);
        expect(settingVal(PROBE_OFFSET)).toBe('12.70');
      });

      test('values entered in inches are kept in mm', () => {
        processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
        build();
        settingBtn(PROBE_RETRACT).click();
        const [, get, set] = numpadCalls()[0];
        expect(get()).toBe('0.394');
        set('0.5');
        expect(preferences.floatSetting(PROBE_RETRACT).getValue()).toBeCloseTo(12.7);
        expect(settingVal(PROBE_RETRACT)).toBe('0.500');
      });

      test('negative or invalid values are ignored', () => {
        build();
        settingBtn(PROBE_FEED).click();
        const [, , set] = numpadCalls()[0];
        set('-5');
        set('abc');
        set('Infinity');
        expect(preferences.floatSetting(PROBE_FEED).getValue()).toBe(100);
        expect(writeFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('tool geometry editor ([R122])', () => {
    test('[E60] [R122] Geometry sub-tab edits structured parameters, auto-generates firmware name while preserving Z offset, and displays structured properties only', async () => {
      reportTool(2);
      build();
      expect(document.getElementById('tools-tab-measure')!.classList.contains('btnOn')).toBe(true);
      expect(document.getElementById('tools-tab-measure')!.getAttribute('aria-pressed')).toBe('true');
      expect(document.getElementById('tools-tab-geometry')!.getAttribute('aria-pressed')).toBe('false');
      document.getElementById('tools-tab-geometry')!.click();
      expect(document.getElementById('tools-tab-geometry')!.classList.contains('btnOn')).toBe(true);
      expect(document.getElementById('tools-tab-geometry')!.getAttribute('aria-pressed')).toBe('true');
      expect(document.getElementById('tools-tab-measure')!.getAttribute('aria-pressed')).toBe('false');

      const typeSel = document.getElementById('tool-type') as HTMLSelectElement;
      typeSel.value = 'WOODRUFF';
      typeSel.dispatchEvent(new Event('change'));
      await flush();

      document.getElementById('tool-diameter')!.click();
      numpadCalls().at(-1)![2]('12');
      await flush();

      document.getElementById('tool-flute-length')!.click();
      numpadCalls().at(-1)![2]('4');
      await flush();

      document.getElementById('tool-shank-diameter')!.click();
      numpadCalls().at(-1)![2]('6');
      await flush();

      // Auto-generated internal name sent with preserved Z offset; row & side header show structured properties only
      expect(sent().at(-1)).toBe('$T2=12mm woodruff 4mm 4FL,-3.1');
      expect(tools[2]).toMatchObject({
        name: '12mm woodruff 4mm 4FL', offset: -3.1, type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6, flutes: 4,
      });
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"type": "WOODRUFF"'));
      const rowText = row(2).querySelector('.toolsName')!.textContent!;
      expect(rowText).toContain('Woodruff \u00b7 \u00d812 \u00b7 \u21954 \u00b7 4FL');
      expect(rowText).not.toContain('12mm woodruff');
      expect(side().querySelector('.toolsTitleSummary')!.textContent).toBe('Woodruff \u00b7 \u00d812 \u00b7 \u21954 \u00b7 4FL');

      // Context-aware fields: BULL shows Corner radius, DRILL shows Tip angle, TAPER_FLAT shows Taper angle
      const typeSel2 = document.getElementById('tool-type') as HTMLSelectElement;
      typeSel2.value = 'BULL';
      typeSel2.dispatchEvent(new Event('change'));
      await flush();
      expect(document.getElementById('tool-corner-radius')).not.toBeNull();
      expect(document.getElementById('tool-tip-angle')).toBeNull();

      (document.getElementById('tool-type') as HTMLSelectElement).value = 'DRILL';
      document.getElementById('tool-type')!.dispatchEvent(new Event('change'));
      await flush();
      expect(document.getElementById('tool-tip-angle')).not.toBeNull();

      // Unit conversion: entering diameter in G20 inches stores mm and displays inches in summary
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T2 F0 S0]');
      document.getElementById('tool-diameter')!.click();
      numpadCalls().at(-1)![2]('0.25');
      await flush();
      expect(tools[2].diameterMm).toBeCloseTo(6.35, 3);
      expect(side().querySelector('.toolsTitleSummary')!.textContent).toContain('\u00d80.25"');
    });

    test('[E211] [R259] Geometry sub-tab edits Stickout and Holder without changing Z offset and rejects Stickout < fluteLength', async () => {
      reportTool(2);
      await setToolParams(2, {type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 19});
      jest.clearAllMocks();
      build();
      document.getElementById('tools-tab-geometry')!.click();

      // Stickout < flute length (15 < 19) is rejected with a warning
      document.getElementById('tool-stickout')!.click();
      numpadCalls().at(-1)![2]('15');
      await flush();
      expect(messages.warning).toHaveBeenCalledWith(expect.stringContaining('flute length'));
      expect(tools[2].stickoutMm).toBeUndefined();

      // Valid Stickout=25 and Holder=ER16 persist to tools.json without resending $T2= or changing Z offset
      (messages.warning as jest.Mock).mockClear();
      document.getElementById('tool-stickout')!.click();
      numpadCalls().at(-1)![2]('25');
      await flush();
      const holderSel = document.getElementById('tool-holder') as HTMLSelectElement;
      holderSel.value = 'er16';
      holderSel.dispatchEvent(new Event('change'));
      await flush();

      expect(tools[2]).toMatchObject({offset: -3.1, stickoutMm: 25, holderId: 'er16'});
      expect(sent()).toEqual([]);
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"holderId": "er16"'));
      expect(document.getElementById('tool-stickout')!.querySelector('.numFieldInlineValue')!.textContent).toBe('25.00');
    });

    test('[E269] [R292] [R259] picking a Type on an empty slot shows the filled defaults and holder at once; ignored while locked', async () => {
      await toolTable.loadToolParams();  // [R286] reseed the default holder library
      reportTool(3);
      build();
      document.getElementById('tools-tab-geometry')!.click();
      const val = (id: string) => document.getElementById(id)!.querySelector('.numFieldInlineValue')!.textContent;
      const typeSel = () => document.getElementById('tool-type') as HTMLSelectElement;

      // ProgramLocked: picking a Type changes nothing
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      typeSel().value = 'DRILL';
      typeSel().dispatchEvent(new Event('change'));
      await flush();
      expect(isEmpty(3)).toBe(true);
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');

      typeSel().value = 'DRILL';
      typeSel().dispatchEvent(new Event('change'));
      await flush();
      expect(tools[3]).toMatchObject({
        name: '6.35mm drill 118deg 2FL', diameterMm: 6.35, fluteLengthMm: 38, tipAngleDeg: 118, stickoutMm: 45,
        material: 'HSS', holderId: 'chuck-10',
      });
      expect(val('tool-diameter')).toBe('6.35');
      expect(val('tool-flute-length')).toBe('38.00');
      expect(val('tool-stickout')).toBe('45.00');
      expect(val('tool-tip-angle')).toBe('118\u00b0');
      expect((document.getElementById('tool-material') as HTMLSelectElement).value).toBe('HSS');
      expect((document.getElementById('tool-holder') as HTMLSelectElement).value).toBe('chuck-10');
      expect(document.getElementById('tools-preview-empty')!.style.display).toBe('none');
    });

    test('[E265] [R290] [R291] [U89] [R286] [R258] [R259] Tool holder manager dialog supports editing defaults, segment picking, CAT40 mount toggle, live segment editing, add/remove, scroll preservation, and ProgramLocked', async () => {
      await loadToolParams();  // [R286] reseed the default holder library
      reportTool(1);
      build();
      document.getElementById('tools-tab-geometry')!.click();
      document.getElementById('tool-holders-open')!.click();

      const dlg = document.getElementById('tool-holders-dialog')!;
      expect(dlg).not.toBeNull();
      // In jsdom (no WebGL), falls back to clickable 2D SVG with selected segment highlighted
      expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length).toBeGreaterThanOrEqual(3);
      // [R290] pill 1 is the body segment under the flange: the last stored body segment (ER16: 4 body segments)
      expect(dlg.querySelector('#tool-holder-preview svg polygon[data-selected="true"]')?.getAttribute('data-segment')).toBe('3');

      // Select default ER32 (4 body segments + CAT40 flange): editable like any holder ([R286])
      (dlg.querySelector('button[data-holder-id="er32"]') as HTMLButtonElement).click();
      expect((dlg.querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('ER32');
      const cat40Pre = dlg.querySelector('#tool-holder-flange') as HTMLSelectElement;
      expect(cat40Pre.value).toBe('CAT40');
      expect(cat40Pre.disabled).toBe(false);
      expect((dlg.querySelector('#tool-holder-delete') as HTMLButtonElement).disabled).toBe(false);
      const val = (id: string) => dlg.querySelector(`${id} .numFieldInlineValue`)!.textContent;
      // [E265] [R290] segment 1 is the Ø54 body under the flange, 25 mm from the flange face
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(4);
      expect(val('#tool-holder-seg-at')).toBe('25');
      expect(val('#tool-holder-seg-bottom')).toBe('54');

      // Click stored segment 1 (the dark relief groove) in the SVG preview -> pill 3, its bottom 38 mm from the face
      const seg2Poly = dlg.querySelector('#tool-holder-preview svg polygon[data-segment="1"]')!;
      seg2Poly.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      expect(dlg.querySelector('#tool-holder-seg-pills button[data-seg-pill="2"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(val('#tool-holder-seg-at')).toBe('38');
      expect(val('#tool-holder-seg-bottom')).toBe('44');
      expect(dlg.querySelector('#tool-holder-preview svg polygon[data-segment="1"]')?.getAttribute('data-selected')).toBe('true');

      // Click segment pill 2 (the 6 mm taper) -> updates inspector and highlight
      (dlg.querySelector('#tool-holder-seg-pills button[data-seg-pill="1"]') as HTMLButtonElement).click();
      expect(dlg.querySelector('#tool-holder-seg-pills button[data-seg-pill="1"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(val('#tool-holder-seg-at')).toBe('31');
      expect(dlg.querySelector('#tool-holder-preview svg polygon[data-segment="2"]')?.getAttribute('data-selected')).toBe('true');

      // Duplicate splits CAT40 cleanly into 4 body segments + cat40=true; edit fields live & add/remove segments
      (dlg.querySelector('#tool-holder-duplicate') as HTMLButtonElement).click();
      const nameInput = dlg.querySelector('#tool-holder-name') as HTMLInputElement;
      expect(nameInput).not.toBeNull();
      nameInput.value = 'TTS 3/8" Weldon';
      nameInput.dispatchEvent(new Event('input'));
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(4);
      expect((dlg.querySelector('#tool-holder-flange') as HTMLButtonElement).disabled).toBe(false);
      expect((dlg.querySelector('#tool-holder-flange') as HTMLSelectElement).value).toBe('CAT40');

      // Edit Bottom at, Bottom Ø, Top Ø via Numpad, and Finish on segment 1 (live updates SVG preview without rebuilding controls)
      const hBtn = dlg.querySelector('#tool-holder-seg-at') as HTMLButtonElement;
      const bBtn = dlg.querySelector('#tool-holder-seg-bottom') as HTMLButtonElement;
      const tBtn = dlg.querySelector('#tool-holder-seg-top') as HTMLButtonElement;
      const fSel = dlg.querySelector('#tool-holder-seg-finish') as HTMLSelectElement;
      expect(dlg.querySelector('input[type="number"]')).toBeNull();
      hBtn.click();
      expect(numpadCalls().at(-1)![0]).toBe(NumpadType.FLOAT);
      numpadCalls().at(-1)![2]('24');
      bBtn.click();
      numpadCalls().at(-1)![2]('30');
      tBtn.click();
      numpadCalls().at(-1)![2]('34');
      fSel.value = 'knurled';
      fSel.dispatchEvent(new Event('change'));
      // Same button elements remain mounted and updated
      expect(dlg.querySelector('#tool-holder-seg-at')).toBe(hBtn);
      expect(val('#tool-holder-seg-at')).toBe('24');
      expect(dlg.querySelector('#tool-holder-preview svg polygon[data-segment="3"]')?.getAttribute('data-finish')).toBe('knurled');

      // [R291] + Add appends a 10 mm segment below the Ø50 nut nose (Ø50) and selects it
      const polysBeforeAdd = dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length;
      (dlg.querySelector('#tool-holder-add-segment') as HTMLButtonElement).click();
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(5);
      expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length).toBe(polysBeforeAdd + 1);
      expect(dlg.querySelector('#tool-holder-seg-pills button[data-seg-pill="4"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(val('#tool-holder-seg-at')).toBe('70.5');
      expect(val('#tool-holder-seg-bottom')).toBe('50');
      expect(val('#tool-holder-seg-top')).toBe('50');

      // Remove deletes selected segment
      (dlg.querySelector('#tool-holder-remove-segment') as HTMLButtonElement).click();
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(4);
      expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length).toBe(polysBeforeAdd);

      // Toggling CAT40 off removes the 6 CAT40 flange segments from preview and auto-saves immediately (no Save button)
      expect(dlg.querySelector('#tool-holder-save')).toBeNull();
      const flangeSel = () => dlg.querySelector('#tool-holder-flange') as HTMLSelectElement;
      flangeSel().value = '';
      flangeSel().dispatchEvent(new Event('change'));
      expect((dlg.querySelector('#tool-holder-flange') as HTMLSelectElement).value).toBe('');
      expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length).toBe(4);

      await flush();
      let savedCustom = getToolHolders().find(h => h.name == 'TTS 3/8" Weldon');
      expect(savedCustom).toBeDefined();
      expect(hasCat40Flange(savedCustom!.segments)).toBe(false);
      expect(savedCustom!.segments).toHaveLength(4);
      // Segment 1 is the last stored body segment; segment 2 grew to fill 24..31 mm
      expect(savedCustom!.segments[3]).toEqual({heightMm: 24, bottomDiameterMm: 30, topDiameterMm: 34, finish: 'knurled'});
      expect(savedCustom!.segments.map(s => s.heightMm)).toEqual([22.5, 7, 7, 24]);
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"TTS 3/8\\" Weldon"'));

      // Toggle CAT40 back on -> auto-saves with CAT40_FLANGE_SEGMENTS appended
      flangeSel().value = 'CAT40';
      flangeSel().dispatchEvent(new Event('change'));
      expect((dlg.querySelector('#tool-holder-flange') as HTMLSelectElement).value).toBe('CAT40');
      expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length).toBe(4 + CAT40_FLANGE_SEGMENTS.length);
      await flush();
      savedCustom = getToolHolders().find(h => h.name == 'TTS 3/8" Weldon');
      expect(hasCat40Flange(savedCustom!.segments)).toBe(true);
      expect(savedCustom!.segments).toHaveLength(4 + CAT40_FLANGE_SEGMENTS.length);

      const holderDropdown = document.getElementById('tool-holder') as HTMLSelectElement;
      expect([...holderDropdown.options].some(o => o.value == savedCustom!.id)).toBe(true);

      // Assign custom holder to T1, then verify ProgramLocked disables all editor controls in dialog
      holderDropdown.value = savedCustom!.id;
      holderDropdown.dispatchEvent(new Event('change'));
      await flush();
      expect(tools[1].holderId).toBe(savedCustom!.id);

      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      for (const id of [
        '#tool-holder-new', '#tool-holder-from-photo', '#tool-holder-name', '#tool-holder-duplicate', '#tool-holder-delete',
        '#tool-holder-flange', '#tool-holder-seg-at', '#tool-holder-seg-bottom',
        '#tool-holder-seg-top', '#tool-holder-seg-finish', '#tool-holder-add-segment', '#tool-holder-remove-segment',
      ]) {
        expect((dlg.querySelector(id) as HTMLButtonElement | HTMLInputElement | HTMLSelectElement).disabled).toBe(true);
      }

      // Return to Idle and Delete custom holder -> clears T1's holderId
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      (dlg.querySelector('#tool-holder-delete') as HTMLButtonElement).click();
      await flush();
      expect(getToolHolders().some(h => h.id == savedCustom!.id)).toBe(false);
      expect(tools[1].holderId).toBeUndefined();

      // + New creates 2 body segments + CAT40 enabled; Remove disables when down to 1 segment
      (dlg.querySelector('#tool-holder-new') as HTMLButtonElement).click();
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(2);
      expect((dlg.querySelector('#tool-holder-flange') as HTMLSelectElement).value).toBe('CAT40');
      expect((dlg.querySelector('#tool-holder-remove-segment') as HTMLButtonElement).disabled).toBe(false);
      (dlg.querySelector('#tool-holder-remove-segment') as HTMLButtonElement).click();
      expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(1);
      expect((dlg.querySelector('#tool-holder-remove-segment') as HTMLButtonElement).disabled).toBe(true);

      // Pure SVG helper renders knurled, nut finishes, and selected cyan highlight
      const svg = renderHolderProfileSvg([
        {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
        {heightMm: 30, bottomDiameterMm: 36, topDiameterMm: 36, finish: 'knurled'},
      ], {diameterMm: 6.35, fluteLengthMm: 19, stickoutMm: 25}, 1);
      expect(svg).toContain('data-finish="nut"');
      expect(svg).toContain('data-finish="knurled"');
      expect(svg).toContain('SO 25 mm');
      expect(svg).toContain('data-segment="1" data-finish="knurled" data-selected="true"');
      expect(svg).toContain('stroke="#38bdf8" stroke-width="2"');

      // Clicking another holder in the library preserves the library's scroll position ([R259])
      const list = dlg.querySelector('#tool-holders-list') as HTMLElement;
      list.scrollTop = 180;
      (list.querySelector('[data-holder-id="tg100"]') as HTMLButtonElement).click();
      expect(list.scrollTop).toBe(180);

      closeModal('');
    });

    test('[E261] [R288] [U36] top-bar Holders opens [U89] on the selected tool\'s holder and locks with tool editing', async () => {
      await loadToolParams();
      await setToolParams(3, {type: 'FLAT', diameterMm: 6, fluteLengthMm: 12, stickoutMm: 30, holderId: 'er32'});
      reportTool(3);
      build();
      const btn = toolHoldersButton();
      document.body.appendChild(btn);
      expect(btn.textContent).toBe('Holders');
      expect(btn.querySelector('svg')).not.toBeNull();
      expect(btn.disabled).toBe(false);

      btn.click();
      const dlg = document.getElementById('tool-holders-dialog')!;
      expect(dlg).not.toBeNull();
      expect((dlg.querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('ER32');
      closeModal('');

      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      expect(btn.disabled).toBe(true);
      btn.click();
      expect(document.getElementById('tool-holders-dialog')).toBeNull();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      expect(btn.disabled).toBe(false);
    });

    test('[E229] [R269] [R290] Import from photo checks API key, loads editable CAT40 draft from Gemini response, saves to tools.json, and disables on ProgramLocked', async () => {
      await loadToolParams();  // [R286] reseed the default holder library
      const apiKeySpy = jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
      const modelSpy = jest.spyOn(preferences, 'geminiModel').mockReturnValue('gemini-4-hydrogen');
      const origFetch = globalThis.fetch;

      reportTool(1);
      build();
      document.getElementById('tools-tab-geometry')!.click();
      document.getElementById('tool-holders-open')!.click();

      try {
        const dlg = document.getElementById('tool-holders-dialog')!;
        const photoBtn = dlg.querySelector('#tool-holder-from-photo') as HTMLButtonElement;
        const photoInput = dlg.querySelector('#tool-holder-photo-input') as HTMLInputElement;
        const errorEl = dlg.querySelector('#tool-holder-error') as HTMLElement;
        expect(photoBtn).not.toBeNull();
        expect(photoInput).not.toBeNull();

        // Missing API key shows error in #tool-holder-error without opening file picker
        const clickSpy = jest.spyOn(photoInput, 'click');
        photoBtn.click();
        expect(clickSpy).not.toHaveBeenCalled();
        expect(errorEl.textContent).toBe('Add a Gemini API key in Preferences to import a holder from a photo.');
        expect(errorEl.style.display).toBe('block');

        // Configure API key -> clicking Photo opens file picker
        apiKeySpy.mockReturnValue('AIzaPhotoKey123');
        clickSpy.mockImplementation(() => {});
        photoBtn.click();
        expect(clickSpy).toHaveBeenCalledTimes(1);

        // Choose a photo file -> deferred mocked Gemini response shows Analyzing… then populates unsaved draft
        let resolveFetch!: (val: any) => void;
        globalThis.fetch = jest.fn(() => new Promise(res => { resolveFetch = res; })) as any;

        const photoFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'er16A.jpg', {type: 'image/jpeg'});
        Object.defineProperty(photoInput, 'files', {configurable: true, value: [photoFile]});
        photoInput.dispatchEvent(new Event('change'));
        await waitFor(() => (globalThis.fetch as jest.Mock).mock.calls.length > 0);

        expect(photoBtn.disabled).toBe(true);
        expect(photoBtn.title).toBe('Analyzing\u2026');
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);

        resolveFetch({
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_photo_1',
            status: 'completed',
            steps: [{
              type: 'model_output',
              content: [{
                type: 'text',
                text: JSON.stringify({
                  name: 'CAT40 ER16A',
                  flange: 'CAT40',
                  style: 'collet',
                  segmentOrder: 'flange-down',
                  segments: [
                    {bottomFromFlangeMm: 28, topDiameterMm: 44.45, bottomDiameterMm: 32, finish: 'steel'},
                    {bottomFromFlangeMm: 34, topDiameterMm: 24, bottomDiameterMm: 24, finish: 'dark'},
                    {bottomFromFlangeMm: 52, topDiameterMm: 28, bottomDiameterMm: 28, finish: 'nut'},
                  ],
                }),
              }],
            }],
          }),
        });
        await flush();
        await flush();

        // Draft opened directly into interactive editor with CAT40 enabled & 3 body segments
        expect(photoBtn.disabled).toBe(false);
        expect(photoBtn.title).toBe('Import a holder from a side photo');
        expect(errorEl.textContent).toBe('');
        expect((dlg.querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('CAT40 ER16A');
        expect((dlg.querySelector('#tool-holder-flange') as HTMLSelectElement).value).toBe('CAT40');
        expect(dlg.querySelectorAll('#tool-holder-seg-pills button[data-seg-pill]').length).toBe(3);
        // [R290] listed from the flange face down: segment 1 ends 28 mm below the flange
        expect(dlg.querySelector('#tool-holder-seg-at .numFieldInlineValue')!.textContent).toBe('28');
        expect(dlg.querySelector('#tool-holder-seg-bottom .numFieldInlineValue')!.textContent).toBe('32');
        expect(dlg.querySelectorAll('#tool-holder-preview svg polygon[data-segment]').length)
            .toBe(3 + CAT40_FLANGE_SEGMENTS.length);
        // Auto-saved immediately to tools.json with CAT40 flange (no Save button)
        expect(dlg.querySelector('#tool-holder-save')).toBeNull();
        await flush();
        const saved = getToolHolders().find(h => h.name == 'CAT40 ER16A');
        expect(saved).toBeDefined();
        expect(hasCat40Flange(saved!.segments)).toBe(true);
        expect(saved!.segments).toHaveLength(3 + CAT40_FLANGE_SEGMENTS.length);
        expect(saved!.segments.slice(0, 3)).toEqual([
          {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
          {heightMm: 6, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
          {heightMm: 28, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
        ]);
        expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"CAT40 ER16A"'));

        // ProgramLocked disables #tool-holder-from-photo
        processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
        expect(photoBtn.disabled).toBe(true);
        processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
        expect(photoBtn.disabled).toBe(false);

        // Gemini error displays redacted error in #tool-holder-error and restores button state
        globalThis.fetch = jest.fn(async () => ({
          ok: false,
          status: 500,
          json: async () => ({error: {message: 'Backend failure for AIzaPhotoKey123'}}),
        })) as any;
        Object.defineProperty(photoInput, 'files', {configurable: true, value: [photoFile]});
        photoInput.dispatchEvent(new Event('change'));
        await waitFor(() => !photoBtn.disabled && errorEl.textContent !== '');
        expect(photoBtn.disabled).toBe(false);
        expect(photoBtn.title).toBe('Import a holder from a side photo');
        expect(errorEl.textContent).toBe('Backend failure for [REDACTED]');
        expect(errorEl.style.display).toBe('block');
      } finally {
        globalThis.fetch = origFetch;
        apiKeySpy.mockRestore();
        modelSpy.mockRestore();
        closeModal('');
      }
    });

    test('[R259] opening Holders… from a specific tool renders that tool shape and stickout in the preview', async () => {
      processTools('[TOOLS:1,6mm flat,0;4,6.7mm v 90deg,0]');
      await setToolParams(4, {
        type: 'V',
        diameterMm: 6.7,
        fluteLengthMm: 3,
        shankDiameterMm: 6.7,
        tipAngleDeg: 90,
        stickoutMm: 18.85,
        holderId: 'er16',
      });
      reportTool(1);
      build();
      row(4).click();
      document.getElementById('tools-tab-geometry')!.click();
      document.getElementById('tool-holders-open')!.click();

      const dlg = document.getElementById('tool-holders-dialog')!;
      const previewSvg = dlg.querySelector('#tool-holder-preview svg')!;
      expect(previewSvg.textContent).toContain('SO 18.85 mm');
      // V-bit renders a pointed polygon (not a plain flat rect)
      expect(previewSvg.querySelector('polygon[fill="url(#th-grad-flute)"]')).not.toBeNull();
      closeModal('');
    });

    test('uses theme-aware CSS variables for segmented sub-tabs, inline cards, and holder preview box', () => {
      const {registerClasses} = require('./commonStyles');
      registerClasses();
      const cssText = document.getElementById('touchnc-styles')!.textContent!;
      expect(cssText).not.toContain('--btn-on-fg');
      expect(cssText).toContain('.segTrackBtn.btnOn {');
      expect(cssText).toContain('.numFieldInlineLabelled {');
      expect(cssText).toContain('.selectRow {');
      expect(cssText).toContain('.toolsPreview {');
      expect(cssText).toContain('background: var(--viewer-bg);');
      expect(cssText).not.toContain('#161c24');
      expect(cssText).not.toContain('#9aa7b8');
      expect(cssText).not.toContain('#d6e1ed');
    });
  });

  describe('live 3D tool + holder preview ([P1], [R259])', () => {
    afterEach(() => jest.restoreAllMocks());

    test('[P1] [R259] renders 3-column layout, degrades cleanly without WebGL, and toggles Empty slot placeholder', async () => {
      reportTool(2);
      build();
      expect([...page().children].map(c => c.id)).toEqual(['tools-list', 'tools-preview', 'tools-side']);
      const preview = document.getElementById('tools-preview')!;
      const emptyEl = document.getElementById('tools-preview-empty')!;
      expect(preview).not.toBeNull();
      expect(emptyEl.textContent).toBe('Empty slot');
      // T2 ("6mm endmill") is populated -> placeholder hidden
      expect(emptyEl.style.display).toBe('none');

      // Select empty slot T3 -> shows Empty slot placeholder
      row(3).click();
      await flush();
      expect(emptyEl.style.display).toBe('flex');

      // Select T1 ("1/4 end mill") -> hides placeholder
      row(1).click();
      await flush();
      expect(emptyEl.style.display).toBe('none');
    });

    test('[R259] drives ToolHolderViewer3D live for standalone cutters, assigned/edited holders, empty slots, and tab activation resize', async () => {
      const setHolder = jest.fn();
      const resize = jest.fn();
      const fitCamera = jest.fn();
      const viewerSpy = jest.spyOn(toolHolderViewer3d, 'ToolHolderViewer3D').mockImplementation((() => ({
        setHolder,
        resize,
        fitCamera,
        render: jest.fn(),
        dispose: jest.fn(),
      })) as any);
      const origRaf = globalThis.requestAnimationFrame;
      (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      };

      try {
        reportTool(2);
        build();
        // Instantiated without onSelectSegment so clicking/dragging never highlights segments
        expect(viewerSpy).toHaveBeenCalledTimes(1);
        expect(viewerSpy.mock.calls[0][1]).toBeUndefined();

        // Initial render of T2 ("6mm endmill", no holder) -> standalone cutter with resetCamera: true
        expect(setHolder).toHaveBeenLastCalledWith([], {
          previewTool: expect.objectContaining({type: 'FLAT', diameterMm: 6}),
          bodyCount: 0,
          selectedSegmentIndex: -1,
          resetCamera: true,
        });

        // Editing geometry on the same tool updates preview while preserving camera orbit (resetCamera: false)
        setHolder.mockClear();
        await setToolParams(2, {type: 'BALL', diameterMm: 8, fluteLengthMm: 20, stickoutMm: 30});
        expect(setHolder).toHaveBeenLastCalledWith([], {
          previewTool: expect.objectContaining({type: 'BALL', diameterMm: 8, fluteLengthMm: 20, stickoutMm: 30}),
          bodyCount: 0,
          selectedSegmentIndex: -1,
          resetCamera: false,
          spindleToTipMm: 30,
          spindleToTipLabel: '30.00 mm',
        });

        // Assigning ER32 holder passes full ER32 segments (including CAT40 flange), total length, and re-frames camera
        const er32 = getDefaultHolder('er32')!;
        setHolder.mockClear();
        await setToolParams(2, {holderId: 'er32'});
        expect(setHolder).toHaveBeenLastCalledWith(er32.segments, {
          previewTool: expect.objectContaining({type: 'BALL', diameterMm: 8, stickoutMm: 30}),
          holderName: 'ER32',  // picks the ER32 collet in the nut nose ([R261])
          bodyCount: 0,
          selectedSegmentIndex: -1,
          resetCamera: true,
          spindleToTipMm: 109.6,
          spindleToTipLabel: '109.60 mm',
        });

        // Editing a custom holder updates the live preview & spindle-to-tip dimension immediately while preserving orbit
        const saved = await saveToolHolder({
          id: 'custom-preview-h',
          name: 'Custom Preview',
          style: 'custom',
          segments: [{heightMm: 25, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'steel'}],
        });
        expect(saved.ok).toBe(true);
        await setToolParams(2, {holderId: 'custom-preview-h'});
        setHolder.mockClear();
        await saveToolHolder({
          id: 'custom-preview-h',
          name: 'Custom Preview',
          style: 'custom',
          segments: [{heightMm: 40, bottomDiameterMm: 36, topDiameterMm: 42, finish: 'dark'}],
        });
        expect(setHolder).toHaveBeenLastCalledWith(
            [{heightMm: 40, bottomDiameterMm: 36, topDiameterMm: 42, finish: 'dark'}],
            expect.objectContaining({
              bodyCount: 0,
              selectedSegmentIndex: -1,
              resetCamera: false,
              spindleToTipMm: 70,
              spindleToTipLabel: '70.00 mm',
            }),
        );

        // Switching to Tools tab triggers resize + fitCamera on rAF
        resize.mockClear();
        fitCamera.mockClear();
        tabSelectChannel.sendEvent(new TabSelectEvent(TAB_TOOLS, page()));
        expect(resize).toHaveBeenCalledTimes(1);
        expect(fitCamera).toHaveBeenCalledTimes(1);

        // Selecting an empty slot (T5) clears the 3D scene and shows Empty slot
        setHolder.mockClear();
        row(5).click();
        await flush();
        expect(setHolder).toHaveBeenLastCalledWith([], {bodyCount: 0, selectedSegmentIndex: -1});
        expect(document.getElementById('tools-preview-empty')!.style.display).toBe('flex');

        // Tab activation on an empty slot resizes without fitting an empty scene
        resize.mockClear();
        fitCamera.mockClear();
        tabSelectChannel.sendEvent(new TabSelectEvent(TAB_TOOLS, page()));
        expect(resize).toHaveBeenCalledTimes(1);
        expect(fitCamera).not.toHaveBeenCalled();

        await deleteToolHolder('custom-preview-h');
      } finally {
        (globalThis as any).requestAnimationFrame = origRaf;
      }
    });

    test('[E282] [R259] [U36] updates spindle-to-tip CAD dimension on stickout, holder, G20/G21 switch, and omits when stickout is unset or slot is empty', async () => {
      const setHolder = jest.fn();
      jest.spyOn(toolHolderViewer3d, 'ToolHolderViewer3D').mockImplementation((() => ({
        setHolder,
        resize: jest.fn(),
        fitCamera: jest.fn(),
        render: jest.fn(),
        dispose: jest.fn(),
      })) as any);

      await loadToolParams();
      reportTool(2);
      build();

      // Default $TT-only slot without stickout -> no spindleToTipMm passed
      expect(setHolder.mock.calls.at(-1)![1].spindleToTipMm).toBeUndefined();

      // Assign ER32 (79.6 mm) + Stickout 33.4 mm -> 113.00 mm in G21
      await setToolParams(2, {type: 'FLAT', diameterMm: 10, stickoutMm: 33.4, holderId: 'er32'});
      expect(setHolder.mock.calls.at(-1)![1]).toMatchObject({
        spindleToTipMm: 113,
        spindleToTipLabel: '113.00 mm',
      });

      // Switch to G20 inches -> updates label live to 4.449" without resetting camera
      setHolder.mockClear();
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T2 F0 S0]');
      expect(setHolder).toHaveBeenCalledTimes(1);
      expect(setHolder.mock.calls[0][1]).toMatchObject({
        resetCamera: false,
        spindleToTipMm: 113,
        spindleToTipLabel: '4.449"',
      });

      // Switch back to G21 -> 113.00 mm
      setHolder.mockClear();
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
      expect(setHolder.mock.calls[0][1]).toMatchObject({
        resetCamera: false,
        spindleToTipMm: 113,
        spindleToTipLabel: '113.00 mm',
      });

      // Clear holder -> bare cutter stickout 33.40 mm
      await setToolParams(2, {holderId: undefined});
      expect(setHolder.mock.calls.at(-1)![1]).toMatchObject({
        spindleToTipMm: 33.4,
        spindleToTipLabel: '33.40 mm',
      });

      // Clear stickout -> omits spindleToTipMm (no fabricated dimension)
      await setToolParams(2, {stickoutMm: undefined});
      expect(setHolder.mock.calls.at(-1)![1].spindleToTipMm).toBeUndefined();

      // Empty slot -> clears viewer with no dimension
      row(5).click();
      await flush();
      expect(setHolder).toHaveBeenLastCalledWith([], {bodyCount: 0, selectedSegmentIndex: -1});
    });

    test('[E246] [R283] Probe slot gets reference + probe badges, simplified Geometry tab, and Measure T15 first on other tools', async () => {
      build();
      // Initially T1 has reference badge and no probe badge
      expect(row(1).textContent).toContain('reference');
      expect(row(15).textContent).not.toContain('reference');

      // Configure T15 as Probe (2mm ruby tip)
      await setToolParams(15, {type: 'PROBE', diameterMm: 2});
      expect(row(1).textContent).not.toContain('reference');
      expect(row(15).textContent).toContain('reference');
      expect(row(15).textContent).toContain('probe');
      expect(row(15).textContent).toContain('\u00d82mm probe');

      // Selecting T2 while T15 is unmeasured disables Measure with "Measure T15 first"
      reportTool(2);
      expect(measureBtn().disabled).toBe(true);
      expect(measureBtn().textContent).toBe('Measure T15 first');

      // Selecting T15 enables Measure T15 and simplifies Geometry tab
      reportTool(15);
      expect(measureBtn().disabled).toBe(false);
      expect(measureBtn().textContent).toContain('Measure T15');
      (document.getElementById('tools-tab-geometry') as HTMLButtonElement).click();
      expect(sideLabels()).toEqual(['Type', 'Tip \u00d8', 'Shank \u00d8', 'Stickout', 'Holder']);
      expect(document.getElementById('tool-flutes')).toBeNull();
      expect(document.getElementById('tool-flute-length')).toBeNull();
      expect(document.getElementById('tool-material')).toBeNull();
      expect(document.getElementById('tool-diameter')).not.toBeNull();
    });
  });

  describe('offset vs. geometry consistency warnings ([R297], [M71])', () => {
    afterEach(() => jest.restoreAllMocks());

    test('[E275] [R297] [M71] highlights mismatched row, shows check offset badge + tooltip and side banner on Measure and Geometry tabs, updates on G20/G21 and geometry/holder edits', async () => {
      await loadToolParams();
      // T1 (ref): ER16 (70.1) + 25 = 95.1; T2: ER16 + 50 = 120.1 (expected +25), offset +28.1 (delta +3.1 -> mismatch)
      // T4: ER16 + 50 = 120.1 (expected +25), offset +28.0 (delta +3.0 -> within tolerance)
      processTools('[TOOLS:1,6mm flat,0;2,6mm flat,28.1;4,6mm flat,28]');
      await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 25, holderId: 'er16'});
      await setToolParams(2, {type: 'FLAT', diameterMm: 6, stickoutMm: 50, holderId: 'er16'});
      await setToolParams(4, {type: 'FLAT', diameterMm: 6, stickoutMm: 50, holderId: 'er16'});

      reportTool(2);
      build();

      // List row 2 flagged; row 1 (ref) and row 4 (within 3 mm) are clean
      expect(row(2).classList.contains('toolsRowOffsetWarn')).toBe(true);
      const pill = row(2).querySelector('[data-tag="offset-warn"]') as HTMLElement;
      expect(pill).not.toBeNull();
      expect(pill.textContent).toBe('check offset');
      expect(pill.classList.contains('uiBadgeWarning')).toBe(true);
      expect(pill.title).toBe('Measured +28.10 mm vs expected +25.00 mm (off by +3.10 mm)');
      expect(row(1).classList.contains('toolsRowOffsetWarn')).toBe(false);
      expect(row(1).querySelector('[data-tag="offset-warn"]')).toBeNull();
      expect(row(4).classList.contains('toolsRowOffsetWarn')).toBe(false);
      expect(row(4).querySelector('[data-tag="offset-warn"]')).toBeNull();

      // Side banner shown on Measure tab
      const bannerText = "Offset +28.10 mm doesn't match geometry (expected +25.00 mm, off by +3.10 mm). Check tool, holder, stickout, or re-measure.";
      let banner = document.getElementById('tools-offset-warning')!;
      expect(banner).not.toBeNull();
      expect(banner.classList.contains('alertBannerWarning')).toBe(true);
      expect(banner.textContent).toBe(bannerText);

      // Side banner also shown on Geometry tab
      (document.getElementById('tools-tab-geometry') as HTMLButtonElement).click();
      banner = document.getElementById('tools-offset-warning')!;
      expect(banner).not.toBeNull();
      expect(banner.textContent).toBe(bannerText);

      // Switching units to G20 reformats badge tooltip and banner in inches (3 decimals)
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T2 F0 S0]');
      const inPill = row(2).querySelector('[data-tag="offset-warn"]') as HTMLElement;
      expect(inPill.title).toBe('Measured +1.106 in vs expected +0.984 in (off by +0.122 in)');
      expect(document.getElementById('tools-offset-warning')!.textContent).toBe(
        "Offset +1.106 in doesn't match geometry (expected +0.984 in, off by +0.122 in). Check tool, holder, stickout, or re-measure.",
      );
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');

      // Correcting stickout to 53 mm aligns geometry (expected +28.00 mm, delta +0.10 mm) -> clears automatically
      await setToolParams(2, {stickoutMm: 53});
      expect(row(2).classList.contains('toolsRowOffsetWarn')).toBe(false);
      expect(row(2).querySelector('[data-tag="offset-warn"]')).toBeNull();
      expect(document.getElementById('tools-offset-warning')).toBeNull();

      // Switching to a taller holder (ER32 is 9.5 mm taller than ER16 -> expected +37.50 mm) re-triggers warning
      await setToolParams(2, {holderId: 'er32'});
      expect(row(2).classList.contains('toolsRowOffsetWarn')).toBe(true);
      expect(document.getElementById('tools-offset-warning')!.textContent).toContain('expected +37.50 mm');

      // Editing a custom holder's height in the library updates the warning live
      await saveToolHolder({
        id: 'custom-offset-test',
        name: 'Custom Offset Holder',
        segments: [{heightMm: 70.1, bottomDiameterMm: 30, topDiameterMm: 30, finish: 'steel'}],
      });
      await setToolParams(2, {holderId: 'custom-offset-test'});
      expect(document.getElementById('tools-offset-warning')).toBeNull();
      await saveToolHolder({
        id: 'custom-offset-test',
        name: 'Custom Offset Holder',
        segments: [{heightMm: 90.1, bottomDiameterMm: 30, topDiameterMm: 30, finish: 'steel'}],
      });
      expect(document.getElementById('tools-offset-warning')!.textContent).toContain('expected +48.00 mm');
      await deleteToolHolder('custom-offset-test');
      // After holder deletion, T2 has no holder while T1 still has ER16 -> skipped (no false alarm)
      expect(document.getElementById('tools-offset-warning')).toBeNull();
    });

    test('[E276] [R297] [M71] shows offset consistency warning offline for cached measured tools and registers theme-token styles', async () => {
      await loadToolParams();
      processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-12.5]');
      await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 50});
      await setToolParams(2, {type: 'BALL', diameterMm: 3, stickoutMm: 25});  // expected -25, measured -12.5 (+12.5)
      reportTool(2);
      build();

      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(true);
      connectionChannel.sendEvent(false);
      // Offline switches to Geometry tab and preserves the warning for cached measured T2
      expect(row(2).classList.contains('toolsRowOffsetWarn')).toBe(true);
      expect(row(2).querySelector('[data-tag="offset-warn"]')!.textContent).toBe('check offset');
      expect(document.getElementById('tools-offset-warning')!.textContent).toBe(
        "Offset -12.50 mm doesn't match geometry (expected -25.00 mm, off by +12.50 mm). Check tool, holder, stickout, or re-measure.",
      );
      offline.mockRestore();
      connectionChannel.sendEvent(true);
      await loadToolParams();

      const {registerClasses} = require('./commonStyles');
      registerClasses();
      const cssText = document.getElementById('touchnc-styles')!.textContent!;
      expect(cssText).toContain('.toolsRowOffsetWarn {');
      expect(cssText).toContain('var(--warning-soft)');
      expect(cssText).toContain('var(--warning)');
      expect(cssText).toContain('.toolsRowOffsetWarn .toolsLength {');
      expect(cssText).toContain('var(--msg-warning)');
    });
  });

  describe('unmeasured defined tool highlights and Measure-tab warning ([R298], [M72])', () => {
    afterEach(() => jest.restoreAllMocks());

    test('[E277] [R298] [M72] highlights defined unmeasured tools (reference, probe, and cutters), skips empty/measured slots, and shows Measure-tab warning only', async () => {
      await loadToolParams();
      build();
      // Fixture: T1 ("1/4 end mill", ref, unmeasured), T2 ("6mm endmill", -3.1, measured),
      // T3 (empty), T4 ("ball <3>", 0, unmeasured)
      expect(row(1).classList.contains('toolsRowUnmeasured')).toBe(true);
      const t1Pill = row(1).querySelector('[data-tag="unmeasured"]') as HTMLElement;
      expect(t1Pill).not.toBeNull();
      expect(t1Pill.textContent).toBe('unmeasured');
      expect(t1Pill.classList.contains('uiBadgeWarning')).toBe(true);
      expect(t1Pill.title).toBe('Reference tool length has not been measured');

      expect(row(4).classList.contains('toolsRowUnmeasured')).toBe(true);
      const t4Pill = row(4).querySelector('[data-tag="unmeasured"]') as HTMLElement;
      expect(t4Pill).not.toBeNull();
      expect(t4Pill.textContent).toBe('unmeasured');
      expect(t4Pill.title).toBe('Tool length offset has not been measured');

      // Measured slot (T2) and empty slots (T3, T5) are NOT highlighted or badged
      expect(row(2).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(2).querySelector('[data-tag="unmeasured"]')).toBeNull();
      expect(row(3).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(3).querySelector('[data-tag="unmeasured"]')).toBeNull();
      expect(row(5).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(5).querySelector('[data-tag="unmeasured"]')).toBeNull();

      // Badge ordering: reference precedes unmeasured on T1; toolsNameText separates text for ellipsis
      const t1Tags = [...row(1).querySelectorAll('.toolsName > span')].slice(1).map(el => el.textContent);
      expect(t1Tags).toEqual(['reference', 'loaded', 'unmeasured']);
      expect(row(1).querySelector('.toolsNameText')!.textContent).toBe('1/4 end mill');

      // Measure tab banner for unmeasured reference T1
      const banner1 = document.getElementById('tools-unmeasured-warning')!;
      expect(banner1).not.toBeNull();
      expect(banner1.classList.contains('alertBannerWarning')).toBe(true);
      expect(banner1.textContent).toBe('Reference tool T1 is not measured. Measure T1 on the tool setter first.');

      // Geometry tab hides #tools-unmeasured-warning
      (document.getElementById('tools-tab-geometry') as HTMLButtonElement).click();
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();
      // Back to Measure tab restores it
      (document.getElementById('tools-tab-measure') as HTMLButtonElement).click();
      expect(document.getElementById('tools-unmeasured-warning')).not.toBeNull();

      // Empty slot T3 shows no unmeasured banner on Measure tab
      reportTool(3);
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();

      // Measured slot T2 shows no unmeasured banner on Measure tab
      reportTool(2);
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();

      // Unmeasured cutter T4 while reference T1 is unmeasured
      reportTool(4);
      expect(document.getElementById('tools-unmeasured-warning')!.textContent).toBe(
        'T4 is not measured. Measure reference tool T1 first, then measure T4.',
      );

      // Measure T1 -> T1 clears immediately, and T4's banner updates to measure T4 directly
      reportTool(1);
      setCurrentToolOffset(-50);
      expect(row(1).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(1).querySelector('[data-tag="unmeasured"]')).toBeNull();
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();

      reportTool(4);
      expect(document.getElementById('tools-unmeasured-warning')!.textContent).toBe(
        'T4 is not measured. Measure T4 on the tool setter before running.',
      );

      // Measure T4 -> T4 row highlight, badge, and banner all clear automatically
      setCurrentToolOffset(-45);
      processTools('[TOOLS:4,ball <3>,5]');
      expect(row(4).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(4).querySelector('[data-tag="unmeasured"]')).toBeNull();
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();

      // Configuring T15 as PROBE reference invalidates prior tools and flags T15 with reference + probe + unmeasured
      await setToolParams(15, {type: 'PROBE', diameterMm: 3});
      expect(row(15).classList.contains('toolsRowUnmeasured')).toBe(true);
      const t15Pill = row(15).querySelector('[data-tag="unmeasured"]') as HTMLElement;
      expect(t15Pill).not.toBeNull();
      expect(t15Pill.title).toBe('Reference tool length has not been measured');
      const t15Tags = [...row(15).querySelectorAll('.toolsName > span')].slice(1).map(el => el.textContent);
      expect(t15Tags).toEqual(['reference', 'probe', 'unmeasured']);
      // Invalidated T2 and T4 are flagged again
      expect(row(2).classList.contains('toolsRowUnmeasured')).toBe(true);
      expect(row(4).classList.contains('toolsRowUnmeasured')).toBe(true);
      expect(document.getElementById('tools-unmeasured-warning')!.textContent).toBe(
        'T4 is not measured. Measure reference tool T15 first, then measure T4.',
      );

      reportTool(15);
      expect(document.getElementById('tools-unmeasured-warning')!.textContent).toBe(
        'Reference tool T15 is not measured. Measure T15 on the tool setter first.',
      );
    });

    test('[E277] [R298] [M72] highlights defined unmeasured tools offline (without Measure banner) and registers flex/amber styles', async () => {
      build();
      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(true);
      connectionChannel.sendEvent(false);

      // Offline forces Geometry tab: no #tools-unmeasured-warning banner, but unmeasured rows stay highlighted
      expect(document.getElementById('tools-unmeasured-warning')).toBeNull();
      expect(row(1).classList.contains('toolsRowUnmeasured')).toBe(true);
      expect(row(1).querySelector('[data-tag="unmeasured"]')!.textContent).toBe('unmeasured');
      expect(row(4).classList.contains('toolsRowUnmeasured')).toBe(true);
      expect(row(4).querySelector('[data-tag="unmeasured"]')!.textContent).toBe('unmeasured');
      expect(row(2).classList.contains('toolsRowUnmeasured')).toBe(false);
      expect(row(3).classList.contains('toolsRowUnmeasured')).toBe(false);
      offline.mockRestore();
      connectionChannel.sendEvent(true);
      await loadToolParams();

      const {registerClasses} = require('./commonStyles');
      registerClasses();
      const cssText = document.getElementById('touchnc-styles')!.textContent!;
      expect(cssText).toContain('.toolsRowUnmeasured {');
      expect(cssText).toContain('.toolsRowSelected.toolsRowUnmeasured {');
      expect(cssText).toContain('.toolsRowUnmeasured .toolsLength {');
      expect(cssText).toContain('.toolsNameText {');
      expect(cssText).toContain('text-overflow: ellipsis;');
      expect(cssText).toContain('.toolsTagUnmeasured {');
      expect(cssText).toContain('flex-shrink: 0;');
    });
  });
});
