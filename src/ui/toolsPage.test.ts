import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('{}')),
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

import {sendCommandAndGetStatus, writeFile} from '../http/http';
import {Numpad, NumpadType} from './numpad';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {messages} from '../messages/messages';
import {probe} from '../machine/probe';
import {display} from '../toolpath/display';
import {programToolName, toolsPanel} from './toolsPage';
import {currentModal, processModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {processTools, replaceTools, setCurrentToolOffset, tools, TOOLS_FILE_NAME} from '../machine/tools';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE} from '../config/preferences';
import {Tool} from '../toolpath/gcodeModel';
import {programModelChannel} from '../events/eventbus';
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

const tool = (t: Partial<Tool>): Tool => ({diameter: 6, shape: 'flat', angle: 0, source: 'comment', ...t} as Tool);

const page = () => document.getElementById('tools-page')!;
const list = () => document.getElementById('tools-list')!;
const side = () => document.getElementById('tools-side')!;
const row = (n: number) => list().children[n - 1] as HTMLElement;
const useProgramBtn = () => document.getElementById('tools-use-program') as HTMLButtonElement;
const measureBtn = () => document.getElementById('tools-measure') as HTMLButtonElement;
const clearBtn = () => side().querySelector('button[title^="Empty T"]') as HTMLButtonElement;
const settingBtn = (name: string) => side().querySelector(`button[title="${name}"]`) as HTMLButtonElement;
const methodSelect = () => side().querySelector('select') as HTMLSelectElement;
const sideLabels = () => [...side().querySelectorAll('.toolsLabel')].map(e => e.textContent);

/** Loads tool n as the controller would report it (via $G). */
const reportTool = (n: number) => processModal(`[GC:G0 G54 G17 ${currentModal.units} G90 G94 M5 M9 T${n} F0 S0]`);

function build(): HTMLElement {
  const e = toolsPanel();
  document.body.appendChild(e);
  return e;
}

describe('programToolName', () => {
  test('uses the description when the file gives one', () => {
    expect(programToolName(tool({description: '1/4 end mill', kind: 'ENDMILL'}))).toBe('1/4 end mill');
  });

  test('otherwise the diameter (rounded to 3 decimals) and the CAM kind, readable', () => {
    expect(programToolName(tool({diameter: 6.35, kind: 'FLAT_END_MILL'}))).toBe('6.35 mm flat end mill');
    expect(programToolName(tool({diameter: 3.1752, kind: 'BALLNOSE'}))).toBe('3.175 mm ballnose');
  });

  test('or the shape when there is no kind', () => {
    expect(programToolName(tool({diameter: 2, shape: 'ball'}))).toBe('2 mm ball');
  });
});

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

    test('tapping a tool loads it (idle only), then asks for the parser state', async () => {
      build();
      row(3).click();
      await flush();
      expect(sent()).toEqual(['T3', '$G']);
      // shown at once, before the controller confirms it
      expect(row(3).classList.contains('toolsRowSelected')).toBe(true);
      expect(side().textContent).toContain('T3');
      expect(measureBtn().disabled).toBe(true);  // not loaded until confirmed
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
      expect(useProgramBtn().disabled).toBe(false);
    });

    test('a single-tool program needs no measuring', () => {
      programTools.mockReturnValue([tool({number: 3})]);
      build();
      expect(row(3).querySelector('.toolsTagProgram')).not.toBeNull();
      expect(row(3).querySelector('.toolsTagWarn')).toBeNull();
    });

    test('"Use program tools" is disabled without a program, and the page follows a newly loaded program', () => {
      build();
      expect(useProgramBtn().disabled).toBe(true);
      expect(useProgramBtn().textContent).toBe('Use program tools');
      programTools.mockReturnValue([tool({number: 2})]);
      programModelChannel.sendEvent();
      expect(useProgramBtn().disabled).toBe(false);
      expect(row(2).querySelector('.toolsTagProgram')).not.toBeNull();
    });

    test('"Use program tools" asks, then replaces the table with the program\'s tools', () => {
      programTools.mockReturnValue([
        tool({number: 1, description: '1/4 <flat>'}),
        tool({number: 3, diameter: 3, kind: 'DRILL'}),
      ]);
      programName.mockReturnValue('part&1.nc');
      build();
      useProgramBtn().click();
      expect(confirmCalls().length).toBe(1);
      const [text, action] = confirmCalls()[0];
      // plain text (the dialog renders it as text, BUG.md #31), one tool per line
      expect(text).toContain('Replace the tool table with the tools of part&1.nc?\n');
      expect(text).toContain('T1 1/4 <flat>\n');
      expect(text).toContain('T3 3 mm drill');
      expect(text).toContain('All lengths will need measuring.');
      expect(sent()).toEqual([]);

      action();
      const s = sent();
      expect(s.length).toBe(15);
      expect(s).toContain('$T1=1/4 <flat>,0');
      expect(s).toContain('$T2=--,0');
      expect(s).toContain('$T3=3 mm drill,0');
    });

    test('without a program name it says "the program"', () => {
      programTools.mockReturnValue([tool({number: 2, description: 'x'})]);
      build();
      useProgramBtn().click();
      expect(confirmCalls()[0][0]).toContain('the tools of the program?');
    });

    test('nothing happens when the program has no tools by the time it is tapped', () => {
      programTools.mockReturnValue([tool({number: 2})]);
      build();
      programTools.mockReturnValue([]);
      useProgramBtn().onclick!(new MouseEvent('click'));
      expect(ConfirmDialog).not.toHaveBeenCalled();
    });
  });

  describe('the selected tool', () => {
    test('shows its number, an editable name and Clear', () => {
      reportTool(2);
      build();
      const name = side().querySelector('#tool-2-name') as HTMLInputElement;
      expect(name.value).toBe('6mm endmill');
      expect(name.placeholder).toBe('Tool name');
      expect(side().querySelector('.toolsTitleText')!.textContent).toBe('T2');
      expect(clearBtn().textContent).toContain('Clear');
      expect(clearBtn().disabled).toBe(false);
    });

    test('renaming sends the new name with the current offset', () => {
      reportTool(2);
      build();
      const name = side().querySelector('#tool-2-name') as HTMLInputElement;
      name.value = '6mm, 2 flute';
      name.dispatchEvent(new Event('change'));
      expect(sent()).toEqual(['$T2=6mm  2 flute,-3.1']);
    });

    test('[R60] deleting the tool name leaves it blank while preserving geometry and Z offset', async () => {
      reportTool(2);
      build();
      document.getElementById('tools-tab-geometry')!.click();
      document.getElementById('tool-diameter')!.click();
      numpadCalls().at(-1)![2]('6');
      await flush();
      clearSent();
      (writeFile as jest.Mock).mockClear();

      const name = side().querySelector('#tool-2-name') as HTMLInputElement;
      name.value = '';
      name.dispatchEvent(new Event('change'));
      await flush();

      expect((side().querySelector('#tool-2-name') as HTMLInputElement).value).toBe('');
      expect(sent()).toEqual(['$T2=--,-3.1']);
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"diameterMm": 6'));
      expect(tools[2]).toMatchObject({name: '--', offset: -3.1, diameterMm: 6});
      expect(row(2).querySelector('.toolsName')!.textContent).toContain('\u00d86');
      expect(row(2).querySelector('.toolsName')!.textContent).not.toContain('empty');
    });

    test('an empty tool has an empty name field, and Clear is disabled', async () => {
      build();
      row(3).click();
      await flush();
      expect((side().querySelector('#tool-3-name') as HTMLInputElement).value).toBe('');
      expect(clearBtn().disabled).toBe(true);
    });

    test('Clear asks with the tool name, then empties the tool', () => {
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
      expect(settingBtn(PROBE_OFFSET).textContent).toBe('0.00');
      expect(settingBtn(PROBE_FEED).textContent).toBe('0');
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
        expect(settingBtn(PROBE_OFFSET).textContent).toBe('0.00');
        expect(settingBtn(PROBE_FEED).textContent).toBe('100');
        expect(settingBtn(PROBE_MAX_TRAVEL).textContent).toBe('1000.00');
        expect(settingBtn(PROBE_RETRACT).textContent).toBe('10.00');
      });

      test('in inches', () => {
        processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
        build();
        expect(settingBtn(PROBE_FEED).textContent).toBe('4');
        expect(settingBtn(PROBE_RETRACT).textContent).toBe('0.394');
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
        expect(settingBtn(PROBE_OFFSET).textContent).toBe('12.70');
      });

      test('values entered in inches are kept in mm', () => {
        processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
        build();
        settingBtn(PROBE_RETRACT).click();
        const [, get, set] = numpadCalls()[0];
        expect(get()).toBe('0.394');
        set('0.5');
        expect(preferences.floatSetting(PROBE_RETRACT).getValue()).toBeCloseTo(12.7);
        expect(settingBtn(PROBE_RETRACT).textContent).toBe('0.500');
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
    test('[E60] [R122] Geometry sub-tab edits structured parameters into tools.json without changing Z offset', async () => {
      reportTool(2);
      build();
      expect(document.getElementById('tools-tab-measure')!.classList.contains('toolsSubTabActive')).toBe(true);
      document.getElementById('tools-tab-geometry')!.click();
      expect(document.getElementById('tools-tab-geometry')!.classList.contains('toolsSubTabActive')).toBe(true);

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

      // No $T2= sent, offset preserved, tools.json written, row shows compact spec summary
      expect(sent()).toEqual([]);
      expect(tools[2]).toMatchObject({
        name: '6mm endmill', offset: -3.1, type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6,
      });
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"type": "WOODRUFF"'));
      expect(row(2).querySelector('.toolsSpec')!.textContent).toContain('\u00d812');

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

      // Unit conversion: entering diameter in G20 inches stores mm
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T2 F0 S0]');
      document.getElementById('tool-diameter')!.click();
      numpadCalls().at(-1)![2]('0.25');
      await flush();
      expect(tools[2].diameterMm).toBeCloseTo(6.35, 3);
    });

    test('[R61] [R122] Use program tools stores parsed program geometry in tools.json', () => {
      programTools.mockReturnValue([
        tool({number: 1, description: '1/4 flat', diameter: 6.35, kind: 'FLAT', fluteLength: 19, shankDiameter: 6.35}),
        tool({number: 3, description: '20mm woodruff', diameter: 20, kind: 'WOODRUFF', fluteLength: 3, shankDiameter: 8}),
      ]);
      build();
      useProgramBtn().click();
      confirmCalls()[0][1]();
      expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"fluteLengthMm": 3'));
      expect(tools[3]).toMatchObject({type: 'WOODRUFF', diameterMm: 20, fluteLengthMm: 3, shankDiameterMm: 8});
    });
  });
});
