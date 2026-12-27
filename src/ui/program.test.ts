(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../toolpath/display', () => ({
  display: {
    element: jest.fn(() => {
      const e = document.createElement('div');
      e.id = 'toolpath';
      return e;
    }),
    setGcodeFile: jest.fn(),
    showToolPath: jest.fn(),
    clear: jest.fn(),
    programTools: jest.fn(() => []),
    validationErrors: jest.fn(() => []),
  },
}));
jest.mock('./tabs', () => ({selectedPrimaryAction: jest.fn(() => undefined)}));
jest.mock('../machine/jogPanel', () => ({setJoggingAllowed: jest.fn()}));
jest.mock('../dialog/alertdlg', () => ({AlertDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));
jest.mock('../fs/fsdialog', () => ({FSDialog: jest.fn()}));

import type * as ProgramModule from './program';
import type * as MachineModule from '../machine/machine';
import type * as EventBusModule from '../events/eventbus';
import type * as ToolsModule from '../machine/tools';
import type * as WorkZeroProbeModule from '../machine/workZeroProbe';
import type * as FlightRecorderModule from '../machine/flightRecorder';
import type * as UiModule from './ui';
import {FSFile, FSType} from '../fs/fs';

interface Ctx {
  program: typeof ProgramModule
  ui: typeof UiModule
  machine: typeof MachineModule
  modal: typeof import('../machine/modal')
  bus: typeof EventBusModule
  tools: typeof ToolsModule
  workZeroProbe: typeof WorkZeroProbeModule
  flightRecorder: typeof FlightRecorderModule
  sendCommand: jest.Mock
  sendCommandAndGetStatus: jest.Mock
  display: Record<string, jest.Mock>
  selectedPrimaryAction: jest.Mock
  setJoggingAllowed: jest.Mock
  AlertDialog: jest.Mock
  ConfirmDialog: jest.Mock
  FSDialog: jest.Mock
}

/** program.ts keeps the loaded file, the file-name element and the run buttons in module state: load it fresh. */
function load(): Ctx {
  let ctx!: Ctx;
  jest.isolateModules(() => {
    const ui = require('./ui');
    require('./icons');
    const program = require('./program');
    ctx = {
      program,
      ui,
      machine: require('../machine/machine'),
      modal: require('../machine/modal'),
      bus: require('../events/eventbus'),
      tools: require('../machine/tools'),
      workZeroProbe: require('../machine/workZeroProbe'),
      flightRecorder: require('../machine/flightRecorder'),
      sendCommand: require('../http/http').sendCommand,
      sendCommandAndGetStatus: require('../http/http').sendCommandAndGetStatus,
      display: require('../toolpath/display').display,
      selectedPrimaryAction: require('./tabs').selectedPrimaryAction,
      setJoggingAllowed: require('../machine/jogPanel').setJoggingAllowed,
      AlertDialog: require('../dialog/alertdlg').AlertDialog,
      ConfirmDialog: require('../dialog/confirmdlg').ConfirmDialog,
      FSDialog: require('../fs/fsdialog').FSDialog,
    };
    // the event listeners main.ts registers at startup, in its order
    ctx.tools.initTools();
    program.initProgram();
    ctx.workZeroProbe.initWorkZeroProbe();
  });
  return ctx;
}

const STATES: Record<string, string> = {
  Idle: '<Idle|MPos:0,0,0|FS:0,0>',
  Run: '<Run|MPos:0,0,0|FS:0,0>',
  Jog: '<Jog|MPos:0,0,0|FS:0,0>',
  Home: '<Home|MPos:0,0,0|FS:0,0>',
  Sleep: '<Sleep|MPos:0,0,0|FS:0,0>',
  Alarm: '<Alarm|MPos:0,0,0|FS:0,0>',
  Check: '<Check|MPos:0,0,0|FS:0,0>',
  Hold0: '<Hold:0|MPos:0,0,0|FS:0,0>',
  Hold1: '<Hold:1|MPos:0,0,0|FS:0,0>',
  Door0: '<Door:0|MPos:0,0,0|FS:0,0>',
  Door1: '<Door:1|MPos:0,0,0|FS:0,0>',
};

let ctx: Ctx;
let logSpy: jest.SpyInstance;
const origFetch = globalThis.fetch;

function setState(key: keyof typeof STATES | string) {
  ctx.machine.processMachineState(STATES[key] ?? key);
}

function runButton(): HTMLButtonElement {
  return document.getElementById('btn-start') as HTMLButtonElement;
}

function runButtonText() {
  return runButton().textContent;
}

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

const flush = () => new Promise(r => jest.requireActual<typeof globalThis>('timers' as any).setImmediate(r));

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  // the jest.mock()ed modules are shared by the isolated module registries: start from clean mocks
  jest.clearAllMocks();
  ctx = load();
  ctx.display.programTools.mockReturnValue([]);
  ctx.display.validationErrors.mockReturnValue([]);
  ctx.selectedPrimaryAction.mockReturnValue(undefined);
  // a nav bar's run button and the Program tab's tool path panel (with the file name)
  document.body.append(ctx.program.runButton(), ctx.program.toolPathPanel());
  ctx.display.element.mockClear();
});

afterEach(() => {
  // each isolated ui module keeps a document-level click blocker: leave it unlocked
  ctx.ui.setProgramRunning(false);
  jest.useRealTimers();
  globalThis.fetch = origFetch;
  logSpy.mockRestore();
  document.body.innerHTML = '';
  document.body.className = '';
});

describe('run button follows the machine state', () => {
  test('Idle without a program: Run is disabled and uncoloured', () => {
    setState('Idle');
    const btn = runButton();
    expect(btn.disabled).toBe(true);
    expect(runButtonText()).toBe('Run');
    expect(btn.style.backgroundColor).toBe('');
    expect(btn.querySelector('svg')).not.toBeNull();
    expect(ctx.setJoggingAllowed).toHaveBeenLastCalledWith(true);
    expect(document.body.classList.contains('programRunning')).toBe(false);
  });

  test.each(['Run', 'Jog', 'Home'])('%s: Pause sends a feed hold', (state) => {
    setState(state);
    const btn = runButton();
    expect(btn.disabled).toBe(false);
    expect(runButtonText()).toBe('Pause');
    expect(btn.style.backgroundColor).not.toBe('');
    btn.click();
    expect(ctx.sendCommand).toHaveBeenLastCalledWith('!');
  });

  test.each(['Hold0', 'Door0'])('%s: Resume sends a cycle start', (state) => {
    setState(state);
    expect(runButton().disabled).toBe(false);
    expect(runButtonText()).toBe('Resume');
    runButton().click();
    expect(ctx.sendCommand).toHaveBeenLastCalledWith('~');
  });

  test('Door1 (door open): disabled, cannot resume', () => {
    setState('Door1');
    expect(runButton().disabled).toBe(true);
    expect(runButtonText()).toBe('Door open');
    expect(runButton().style.backgroundColor).toBe('');
    ctx.sendCommand.mockClear();
    runButton().onclick!(new MouseEvent('click'));  // the handler does nothing
    expect(ctx.sendCommand).not.toHaveBeenCalled();
  });

  test('Check mode: disabled', () => {
    setState('Check');
    expect(runButton().disabled).toBe(true);
    expect(runButtonText()).toBe('Check mode');
    ctx.sendCommand.mockClear();
    runButton().onclick!(new MouseEvent('click'));
    expect(ctx.sendCommand).not.toHaveBeenCalled();
  });

  test('Sleep: Wake up resets the controller', () => {
    setState('Sleep');
    expect(runButton().disabled).toBe(false);
    expect(runButtonText()).toBe('Wake up');
    runButton().click();
    expect(ctx.sendCommand).toHaveBeenCalledWith('\x18');
  });

  test('Alarm: Unlock sends $X', () => {
    setState('Alarm');
    expect(runButton().disabled).toBe(false);
    expect(runButtonText()).toBe('Unlock');
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$X');
    // the unlock succeeded: otherwise unlock() falls back to reset + $X 300 ms later, leaking into later tests
    setState('Idle');
  });

  test.each(['Run', 'Hold0', 'Door0', 'Door1'])('%s locks jogging and the unsafe controls; Idle unlocks them', (state) => {
    setState(state);
    expect(ctx.setJoggingAllowed).toHaveBeenLastCalledWith(false);
    expect(document.body.classList.contains('programRunning')).toBe(true);
    setState('Idle');
    expect(ctx.setJoggingAllowed).toHaveBeenLastCalledWith(true);
    expect(document.body.classList.contains('programRunning')).toBe(false);
  });

  test.each(['Jog', 'Home', 'Alarm', 'Sleep', 'Check'])('%s does not lock jogging', (state) => {
    setState(state);
    expect(ctx.setJoggingAllowed).toHaveBeenLastCalledWith(true);
    expect(document.body.classList.contains('programRunning')).toBe(false);
  });

  test('without a run button in the page nothing breaks', () => {
    document.body.innerHTML = '';
    expect(() => setState('Run')).not.toThrow();
    expect(() => ctx.program.updateRunButtons()).not.toThrow();
  });

  test('every nav bar has a run button, and all of them follow the state (also on tabs not shown)', () => {
    const other = ctx.program.runButton();  // another tab's nav bar, detached
    setState('Alarm');
    expect(other.textContent).toBe('Unlock');
    expect(runButtonText()).toBe('Unlock');
    setState('Run');
    expect(other.textContent).toBe('Pause');
    other.click();
    expect(ctx.sendCommand).toHaveBeenLastCalledWith('!');
    setState('Idle');
    expect(other.disabled).toBe(true);  // nothing loaded
  });

  test('a new run button shows the current state at once', () => {
    setState('Hold0');
    expect(ctx.program.runButton().textContent).toBe('Resume');
  });
});

describe('canStopProgram', () => {
  test.each([
    ['Run', true], ['Hold0', true], ['Door0', true], ['Door1', true], ['Home', true], ['Check', true],
    ['Idle', false], ['Jog', false], ['Alarm', false], ['Sleep', false],
  ])('%s -> %p', (state, expected) => {
    setState(state);
    expect(ctx.program.canStopProgram()).toBe(expected);
  });
});

describe('stopProgram', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  test('a jog is simply cancelled', () => {
    setState('Jog');
    ctx.program.stopProgram();
    expect(ctx.sendCommand.mock.calls).toEqual([['\x85']]);
    jest.advanceTimersByTime(20000);
    expect(ctx.sendCommand.mock.calls).toEqual([['\x85']]);
  });

  test('homing is aborted with a reset', () => {
    setState('Home');
    ctx.program.stopProgram();
    expect(ctx.sendCommand.mock.calls).toEqual([['\x18']]);
  });

  test('a running program is first held, and reset only once it has decelerated to a stop', () => {
    setState('Run');
    ctx.program.stopProgram();
    expect(ctx.sendCommand.mock.calls).toEqual([['!']]);

    jest.advanceTimersByTime(500);  // still running
    expect(ctx.sendCommand).not.toHaveBeenCalledWith('\x18');

    setState('Hold1');  // decelerating
    jest.advanceTimersByTime(500);
    expect(ctx.sendCommand).not.toHaveBeenCalledWith('\x18');

    setState('Hold0');  // stopped
    jest.advanceTimersByTime(100);
    expect(ctx.sendCommand.mock.calls.filter(c => c[0] == '\x18')).toHaveLength(1);

    jest.advanceTimersByTime(5000);  // the poll has stopped
    expect(ctx.sendCommand.mock.calls.filter(c => c[0] == '\x18')).toHaveLength(1);
  });

  test('gives up waiting after 10 s and resets anyway', () => {
    setState('Run');
    ctx.program.stopProgram();
    jest.advanceTimersByTime(9900);
    expect(ctx.sendCommand).not.toHaveBeenCalledWith('\x18');
    jest.advanceTimersByTime(300);
    expect(ctx.sendCommand.mock.calls.filter(c => c[0] == '\x18')).toHaveLength(1);
    jest.advanceTimersByTime(5000);
    expect(ctx.sendCommand.mock.calls.filter(c => c[0] == '\x18')).toHaveLength(1);
  });

  test('when not moving (e.g. a paused program or check mode) the reset follows at the first poll', () => {
    setState('Check');
    ctx.program.stopProgram();
    expect(ctx.sendCommand.mock.calls).toEqual([['!']]);
    jest.advanceTimersByTime(100);
    expect(ctx.sendCommand.mock.calls).toEqual([['!'], ['\x18']]);
  });
});

describe('loading and running programs', () => {
  beforeEach(() => {
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
  });

  test('a generated program loads without fetching and runs by its path', () => {
    globalThis.fetch = jest.fn() as any;
    setState('<Idle|MPos:1,2,3|FS:0,0>');
    ctx.program.loadGeneratedGCode('/gen/pocket.nc', 'G0 X1\n');

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('filename')!.innerHTML).toBe('gen/pocket');
    expect(ctx.display.setGcodeFile).toHaveBeenCalledTimes(1);
    const file = ctx.display.setGcodeFile.mock.calls[0][0];
    expect(file.path).toBe('/gen/pocket.nc');
    expect(file.size).toBe(6);
    expect(file.content).toBe('G0 X1\n');
    expect(ctx.display.showToolPath).toHaveBeenCalledWith(expect.objectContaining({x: 1, y: 2, z: 3}));

    expect(runButton().disabled).toBe(false);
    expect(runButtonText()).toBe('Run');
    runButton().click();
    expect(ctx.sendCommand).toHaveBeenCalledWith('$#');
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/gen/pocket.nc');
    const live = ctx.flightRecorder.flightRecorder.getLiveSnapshot();
    expect(live.program).toBe('/gen/pocket.nc');
    expect(live.events.some(e => e.kind == 'run' && e.text == '$sd/run=/gen/pocket.nc')).toBe(true);
  });

  test('runLoadedProgram runs the loaded program; with nothing loaded it does nothing', () => {
    ctx.program.runLoadedProgram();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    ctx.program.loadGeneratedGCode('job.nc', 'G1 X1 F100\n');
    expect(document.getElementById('filename')!.innerHTML).toBe('job');
    ctx.program.runLoadedProgram();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=job.nc');
  });

  test('a generated program whose path has no file name part still loads and runs', () => {
    setState('Idle');
    ctx.program.loadGeneratedGCode('/gen/', 'G0 X1\n');
    expect(ctx.display.setGcodeFile.mock.calls[0][0].path).toBe('/gen/');
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/gen/');
  });

  test('a file is downloaded from the SD card and shown; Run is enabled once it is loaded', async () => {
    const response = deferred<any>();
    globalThis.fetch = jest.fn(() => response.promise) as any;
    setState('Idle');
    ctx.program.loadGCodeFile(new FSFile('my job.nc', '/dir/my job.nc', 100, false));

    expect(globalThis.fetch).toHaveBeenCalledWith('/SD/dir/my%20job.nc');
    expect(document.getElementById('filename')!.innerHTML).toBe('dir/my job');
    expect(runButton().disabled).toBe(true);  // not loaded yet
    expect(ctx.display.setGcodeFile).not.toHaveBeenCalled();

    response.resolve({ok: true, text: async () => 'G0 X5\n'});
    await flush();

    expect(ctx.display.setGcodeFile).toHaveBeenCalledTimes(1);
    expect(ctx.display.setGcodeFile.mock.calls[0][0].content).toBe('G0 X5\n');
    expect(ctx.display.showToolPath).toHaveBeenCalled();
    expect(runButton().disabled).toBe(false);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/dir/my job.nc');
  });

  test('a file too large to show is not downloaded but can still be run', () => {
    globalThis.fetch = jest.fn() as any;
    setState('Idle');
    ctx.program.loadGCodeFile(new FSFile('big.nc', '/big.nc', 2_000_000, false));
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('filename')!.innerHTML).toBe('big (too large to show)');
    expect(ctx.display.clear).toHaveBeenCalled();
    expect(ctx.display.setGcodeFile).not.toHaveBeenCalled();
    expect(runButton().disabled).toBe(false);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/big.nc');
  });

  test('an HTTP error clears the program and shows an alert', async () => {
    globalThis.fetch = jest.fn(async () => ({ok: false, status: 404, statusText: 'Not Found'})) as any;
    setState('Idle');
    ctx.program.loadGeneratedGCode('/old.nc', 'G0 X1\n');
    expect(runButton().disabled).toBe(false);

    ctx.program.loadGCodeFile(new FSFile('a.nc', '/a.nc', 10, false));
    await flush();

    expect(document.getElementById('filename')!.innerHTML).toBe('a (failed to load)');
    expect(ctx.display.clear).toHaveBeenCalled();
    expect(runButton().disabled).toBe(true);  // the old program is gone too
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Failed to load file', '/a.nc: Error: HTTP 404 Not Found');
    ctx.program.runLoadedProgram();
    // only check for a run command: timers left over from earlier isolated module loads may send other commands
    const runCalls = ctx.sendCommandAndGetStatus.mock.calls.filter(c => String(c[0]).startsWith('$sd/run'));
    expect(runCalls).toEqual([]);
  });

  test('a network failure shows an alert', async () => {
    globalThis.fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); }) as any;
    ctx.program.loadGCodeFile(new FSFile('a.nc', '/a.nc', 10, false));
    await flush();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Failed to load file', '/a.nc: TypeError: Failed to fetch');
  });

  test('a download finishing after another file was opened is ignored', async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    globalThis.fetch = jest.fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise) as any;
    setState('Idle');
    ctx.program.loadGCodeFile(new FSFile('a.nc', '/a.nc', 10, false));
    ctx.program.loadGCodeFile(new FSFile('b.nc', '/b.nc', 10, false));
    expect(document.getElementById('filename')!.innerHTML).toBe('b');

    first.resolve({ok: true, text: async () => 'G0 X1 (a)\n'});
    await flush();
    expect(ctx.display.setGcodeFile).not.toHaveBeenCalled();
    expect(runButton().disabled).toBe(true);

    second.resolve({ok: true, text: async () => 'G0 X2 (b)\n'});
    await flush();
    expect(ctx.display.setGcodeFile).toHaveBeenCalledTimes(1);
    expect(ctx.display.setGcodeFile.mock.calls[0][0].path).toBe('/b.nc');
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/b.nc');
  });

  test('a failed download after another file was opened is ignored', async () => {
    const first = deferred<any>();
    globalThis.fetch = jest.fn(() => first.promise) as any;
    setState('Idle');
    ctx.program.loadGCodeFile(new FSFile('a.nc', '/a.nc', 10, false));
    ctx.program.loadGeneratedGCode('/gen.nc', 'G0 X1\n');
    first.reject(new Error('timeout'));
    await flush();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(document.getElementById('filename')!.innerHTML).toBe('gen');
    expect(runButton().disabled).toBe(false);
  });
});

describe('checks before running', () => {
  beforeEach(() => {
    setState('Idle');
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    ctx.program.loadGeneratedGCode('/job.nc', 'T1 M6\nG0 X1\nT2 M6\nG0 X2\n');
  });

  function measure(n: number) {
    ctx.tools.tools[n].name = `Tool ${n}`;
    ctx.tools.tools[n].offset = 1.5;
  }

  test('a program with several tools that are not all measured cannot run', () => {
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 2}, {number: 2}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run',
        'T1, T2 have no measured length. Measure them on the Tools page first.');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
  });

  test('one unmeasured tool is named in the singular', () => {
    measure(3);
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 3}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run',
        'T1 has no measured length. Measure it on the Tools page first.');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
  });

  test('a single-tool program runs without measured tools; all tools measured runs too', () => {
    ctx.display.programTools.mockReturnValue([{number: 4}]);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledTimes(1);

    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    measure(4);
    measure(5);
    ctx.display.programTools.mockReturnValue([{number: 4}, {number: 5}]);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledTimes(2);
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
  });

  test('validation problems ask for confirmation; confirming runs the program', () => {
    ctx.display.validationErrors.mockReturnValue([{severity: 'error', message: 'Arc <R> & end mismatch', lines: [3]}]);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    const [text, action] = ctx.ConfirmDialog.mock.calls[0];
    expect(text).toBe('This program has 1 problem:\n\u2022 Arc <R> & end mismatch\nRun it anyway?');
    action();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/job.nc');
  });

  test('more than four problems: the first four are listed, the rest counted', () => {
    ctx.display.validationErrors.mockReturnValue(
        ['a', 'b', 'c', 'd', 'e', 'f'].map(m => ({severity: 'error', message: m, lines: [1]})));
    runButton().click();
    const [text] = ctx.ConfirmDialog.mock.calls[0];
    expect(text).toBe('This program has 6 problems:\n\u2022 a\n\u2022 b\n\u2022 c\n\u2022 d'
        + '\n(+2 more, see the messages)\nRun it anyway?');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
  });

  test('exactly four problems: no "more" line', () => {
    ctx.display.validationErrors.mockReturnValue(
        ['a', 'b', 'c', 'd'].map(m => ({severity: 'error', message: m, lines: [1]})));
    runButton().click();
    const [text] = ctx.ConfirmDialog.mock.calls[0];
    expect(text).toBe('This program has 4 problems:\n\u2022 a\n\u2022 b\n\u2022 c\n\u2022 d\nRun it anyway?');
  });

  test('the unmeasured-tool check comes before the validation check', () => {
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 2}]);
    ctx.display.validationErrors.mockReturnValue([{severity: 'error', message: 'x', lines: [1]}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalled();
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
  });

  test('[E248] [R42] [I10] [M65] blocks $sd/run= if program spins touch probe, but allows T2 M6 before M3 after probing', async () => {
    ctx.tools.processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;15,--,0]');
    await ctx.tools.setToolParams(15, {type: 'PROBE', diameterMm: 2});
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.tools.setCurrentToolOffset(-40);
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.tools.setCurrentToolOffset(-35);
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.AlertDialog.mockClear();

    // Case 1: T15 (probe) loaded and program starts M3 with no prior M6 -> BLOCKED
    ctx.program.loadGeneratedGCode('/bad1.nc', 'G21\nM3 S10000\nG1 X10 F500\nM30\n');
    ctx.display.programTools.mockReturnValue([{number: 2}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run', expect.stringContaining('touch probe T15'));
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Case 2: T2 loaded, program explicitly selects T15 M6 then M04 -> BLOCKED
    ctx.AlertDialog.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.program.loadGeneratedGCode('/bad2.nc', 'T2 M6\nM3 S1000\nM5\nT15 M6\nM04 S500\n');
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run', expect.stringContaining('M4, line 5'));
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Case 3: Normal workflow — T15 loaded after probing G54, program runs T2 M6 before M3 -> ALLOWED
    ctx.AlertDialog.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.program.loadGeneratedGCode('/good.nc', 'G21 G90\nG0 Z25\nM5\nT2 M6\nM3 S12000\nG1 X10 F500\nM5\nM30\n');
    ctx.display.programTools.mockReturnValue([{number: 2}]);
    runButton().click();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/good.nc');
  });

  test('[E249] [R42] [I5] [M10] when touch probe is configured, single-tool program requires measuring both probe and cutter', async () => {
    ctx.tools.processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;15,--,0]');
    await ctx.tools.setToolParams(15, {type: 'PROBE', diameterMm: 2});
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.AlertDialog.mockClear();

    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.program.loadGeneratedGCode('/single.nc', 'G21\nT2 M6\nM3 S10000\nG1 X10 F500\nM30\n');
    ctx.display.programTools.mockReturnValue([{number: 2}]);

    // Neither T15 nor T2 measured -> blocked naming both
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run',
        'T15, T2 have no measured length. Measure them on the Tools page first.');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Measure T15 only -> still blocked on T2
    ctx.AlertDialog.mockClear();
    ctx.tools.setCurrentToolOffset(-40);
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run',
        'T2 has no measured length. Measure it on the Tools page first.');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Measure T2 -> allowed!
    ctx.AlertDialog.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.tools.setCurrentToolOffset(-35);
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/single.nc');
  });

  test('[E278] [R42] [R297] [M73] blocks $sd/run= on tool offset mismatch (single-tool, multi-tool, and tool-less active tool) until resolved', async () => {
    ctx.tools.processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-12.5;3,8mm flat,10]');
    await ctx.tools.setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 50});
    await ctx.tools.setToolParams(2, {type: 'BALL', diameterMm: 3, stickoutMm: 25});  // expected -25, measured -12.5 (+12.5 mismatch)
    await ctx.tools.setToolParams(3, {type: 'FLAT', diameterMm: 8, stickoutMm: 70});  // expected +20, measured +10 (-10 mismatch)
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    ctx.tools.setCurrentToolOffset(-50);
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.AlertDialog.mockClear();
    ctx.ConfirmDialog.mockClear();

    // Single-tool program using mismatched T2 -> hard Cannot run block (not confirmable even with validation errors)
    ctx.program.loadGeneratedGCode('/single-t2.nc', 'G21\nT2 M6\nM3 S10000\nG1 X10 F500\nM30\n');
    ctx.display.programTools.mockReturnValue([{number: 2}]);
    ctx.display.validationErrors.mockReturnValue([{severity: 'error', message: 'some error', lines: [1]}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      "T2 offset (-12.50 mm) doesn't match geometry (expected -25.00 mm). Check tool, holder, stickout, or re-measure on the Tools page first.",
    );
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Multi-tool program with multiple mismatched tools (T2 and T3) -> lists both
    ctx.AlertDialog.mockClear();
    ctx.display.validationErrors.mockReturnValue([]);
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 2}, {number: 3}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      "Tool offsets don't match geometry:\n\u2022 T2: -12.50 mm (expected -25.00 mm)\n\u2022 T3: +10.00 mm (expected +20.00 mm)\nCheck tool, holder, stickout, or re-measure on the Tools page first.",
    );
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Tool-less program running while mismatched T2 is loaded -> blocked
    ctx.AlertDialog.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.program.loadGeneratedGCode('/toolless.nc', 'G21\nG0 X10\nM30\n');
    ctx.display.programTools.mockReturnValue([]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      "T2 offset (-12.50 mm) doesn't match geometry (expected -25.00 mm). Check tool, holder, stickout, or re-measure on the Tools page first.",
    );
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Fix T2 stickout to match measured offset (-12.5 mm -> 37.5 mm stickout) -> allowed!
    ctx.AlertDialog.mockClear();
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    await ctx.tools.setToolParams(2, {stickoutMm: 37.5});
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/toolless.nc');

    // Also blocks when a touch probe is configured and T2 is measured with wrong offset
    await ctx.tools.setToolParams(15, {type: 'PROBE', diameterMm: 2, stickoutMm: 80});
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.tools.setCurrentToolOffset(-40);
    await flush();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.tools.setCurrentToolOffset(-52.5);
    await flush();
    ctx.tools.tools[2].offset = -12.5;  // expected 37.5 - 80 = -42.5 (mismatch by +30 mm)
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.AlertDialog.mockClear();
    ctx.program.loadGeneratedGCode('/probe-t2.nc', 'G21\nT2 M6\nM3 S10000\nG1 X10 F500\nM30\n');
    ctx.display.programTools.mockReturnValue([{number: 2}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      "T2 offset (-12.50 mm) doesn't match geometry (expected -42.50 mm). Check tool, holder, stickout, or re-measure on the Tools page first.",
    );
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
  });

  test('[E279] [R42] [I5] [M10] with touch probe configured, tool-less program requires measuring probe and loaded active cutter', async () => {
    ctx.tools.processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;15,--,0]');
    await ctx.tools.setToolParams(15, {type: 'PROBE', diameterMm: 2});
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.AlertDialog.mockClear();

    ctx.program.loadGeneratedGCode('/toolless.nc', 'G21\nG0 X10\nM30\n');
    ctx.display.programTools.mockReturnValue([]);

    // Active tool T2 loaded, neither T15 nor T2 measured -> blocked with [M10]
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      'T15, T2 have no measured length. Measure them on the Tools page first.',
    );
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Measure T15 -> still blocked on T2
    ctx.AlertDialog.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    ctx.tools.setCurrentToolOffset(-40);
    await flush();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith(
      'Cannot run',
      'T2 has no measured length. Measure it on the Tools page first.',
    );
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Measure T2 -> runs!
    ctx.AlertDialog.mockClear();
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    ctx.tools.setCurrentToolOffset(-35);
    await flush();
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/toolless.nc');

    // T0 loaded on a tool-less program -> not blocked
    ctx.tools.clearTool(2);
    ctx.AlertDialog.mockClear();
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    runButton().click();
    expect(ctx.AlertDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/toolless.nc');
  });
});

describe("the selected tab's primary action", () => {
  test('takes over the Run button while Idle; without one the Run button runs the loaded program', () => {
    const run = jest.fn();
    setState('Idle');
    ctx.selectedPrimaryAction.mockReturnValue({enabled: true, label: 'Mill pocket', run});
    ctx.bus.tabSelectChannel.sendEvent(new ctx.bus.TabSelectEvent('manual', document.createElement('div')));
    expect(runButtonText()).toBe('Mill pocket');
    expect(runButton().disabled).toBe(false);
    runButton().click();
    expect(run).toHaveBeenCalledTimes(1);

    // a tab without one: the normal Run button (no program loaded: disabled)
    ctx.selectedPrimaryAction.mockReturnValue(undefined);
    ctx.bus.tabSelectChannel.sendEvent(new ctx.bus.TabSelectEvent('program', document.createElement('div')));
    expect(runButtonText()).toBe('Run');
    expect(runButton().disabled).toBe(true);

    // back on its tab
    ctx.selectedPrimaryAction.mockReturnValue({enabled: true, label: 'Mill pocket', run});
    ctx.bus.tabSelectChannel.sendEvent(new ctx.bus.TabSelectEvent('manual', document.createElement('div')));
    expect(runButtonText()).toBe('Mill pocket');

    // not Idle: the state's action
    setState('Run');
    expect(runButtonText()).toBe('Pause');
    setState('Idle');
    expect(runButtonText()).toBe('Mill pocket');

    // the tab's action changed while it stays selected: it says so on primaryActionChannel
    ctx.selectedPrimaryAction.mockReturnValue(undefined);
    ctx.bus.primaryActionChannel.sendEvent();
    expect(runButtonText()).toBe('Run');
  });

  test('status reports update the Run button only when the state name changes', () => {
    setState('Idle');
    ctx.selectedPrimaryAction.mockReturnValue({enabled: true, label: 'Mill pocket', run: jest.fn()});
    ctx.bus.primaryActionChannel.sendEvent();
    expect(runButtonText()).toBe('Mill pocket');
    ctx.selectedPrimaryAction.mockReturnValue({enabled: true, label: 'Drill', run: jest.fn()});
    setState('<Idle|MPos:1,2,3|FS:0,0>');  // only the position moved: not redrawn
    expect(runButtonText()).toBe('Mill pocket');
    setState('Run');
    setState('Idle');
    expect(runButtonText()).toBe('Drill');
  });

  test('a disabled action disables the button', () => {
    setState('Idle');
    ctx.program.loadGeneratedGCode('/job.nc', 'G0 X1\n');
    ctx.selectedPrimaryAction.mockReturnValue({enabled: false, label: 'Nothing to mill', run: jest.fn()});
    ctx.bus.primaryActionChannel.sendEvent();
    expect(runButtonText()).toBe('Nothing to mill');
    expect(runButton().disabled).toBe(true);
    expect(runButton().style.backgroundColor).toBe('');
  });
});

describe('tool path panel', () => {
  test('holds the viewer, the file name, the job bar and an Open button', () => {
    document.body.innerHTML = '<button id="btn-start"></button>';
    const p = ctx.program.toolPathPanel();
    document.body.append(p);
    expect(p.id).toBe('previewpane');
    expect(p.querySelector('#toolpath')).not.toBeNull();
    expect(ctx.display.element).toHaveBeenCalledWith('toolpath');
    const name = p.querySelector('#filename') as HTMLElement;
    expect(name).not.toBeNull();
    expect(name.textContent).toBe('');
    expect(p.querySelector('.jobStatus')).not.toBeNull();
    const open = p.querySelector('#open-gcode-file') as HTMLButtonElement;
    expect(open.title).toBe('Open GCode File');
  });

  test('[R40] the file name element shows loaded files by readable name, path in the tooltip', () => {
    expect(ctx.program.programDisplayName('/Body_-_Setup_1.nc')).toBe('Body - Setup 1');
    globalThis.fetch = jest.fn(() => new Promise(() => {})) as any;
    document.body.innerHTML = '<button id="btn-start"></button>';
    const p = ctx.program.toolPathPanel();
    const name = p.querySelector('#filename') as HTMLElement;
    // not attached to the document: only the element reference can show it
    ctx.program.loadGeneratedGCode('/gen/a.nc', 'G0 X1\n');
    expect(name.textContent).toBe('gen/a');
    expect(name.title).toBe('/gen/a.nc');
    ctx.program.loadGCodeFile(new FSFile('b.nc', '/b.nc', 10, false));
    expect(name.textContent).toBe('b');
  });

  test('a panel created after a file was loaded shows its name', () => {
    ctx.program.loadGeneratedGCode('/gen/a.nc', 'G0 X1\n');
    const p = ctx.program.toolPathPanel();
    expect((p.querySelector('#filename') as HTMLElement).textContent).toBe('gen/a');
  });

  test('Open lists the SD card and loads the chosen file', () => {
    globalThis.fetch = jest.fn(() => new Promise(() => {})) as any;
    document.body.innerHTML = '<button id="btn-start"></button>';
    const p = ctx.program.toolPathPanel();
    document.body.append(p);
    (p.querySelector('#open-gcode-file') as HTMLButtonElement).click();
    expect(ctx.FSDialog).toHaveBeenCalledTimes(1);
    const [type, onSelect] = ctx.FSDialog.mock.calls[0];
    expect(type).toBe(FSType.SDCard);
    onSelect(new FSFile('c.nc', '/c.nc', 10, false));
    expect(globalThis.fetch).toHaveBeenCalledWith('/SD/c.nc');
    expect((p.querySelector('#filename') as HTMLElement).textContent).toBe('c');
  });

  test('Open is locked and disabled while a program runs', () => {
    document.body.innerHTML = '<button id="btn-start"></button>';
    const p = ctx.program.toolPathPanel();
    document.body.append(p);
    setState('Run');
    const open = p.querySelector('#open-gcode-file') as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    open.click();
    expect(ctx.FSDialog).not.toHaveBeenCalled();
    setState('Hold0');
    expect(open.disabled).toBe(true);
    setState('Idle');
    (p.querySelector('#open-gcode-file') as HTMLButtonElement).click();
    expect(ctx.FSDialog).toHaveBeenCalledTimes(1);
  });

  test('[R116] pressing Run on an in-memory generated program uploads it to SD before sending $sd/run=', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve({ok: true, status: 200, statusText: 'OK'})) as any;
    const btn = ctx.program.runButton();
    const p = ctx.program.toolPathPanel();
    document.body.append(btn, p);
    setState('Idle');
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);

    ctx.program.loadGeneratedGCode('/Cube_Contour.nc', 'G21\nG0 Z5\nM30\n', true);
    expect(globalThis.fetch).not.toHaveBeenCalled();  // nothing uploaded on preview

    btn.click();
    await flush();
    await flush();
    expect(globalThis.fetch).toHaveBeenCalledWith('/upload', expect.objectContaining({method: 'POST'}));
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/Cube_Contour.nc');
  });

  test('[R43] refreshes parser state ($G) when a job pauses (Run -> Hold) or finishes (Run/Hold -> Idle)', () => {
    setState('Idle');
    ctx.sendCommandAndGetStatus.mockClear();

    setState('Run');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalledWith('$G');

    setState('Hold0');
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$G');
    ctx.sendCommandAndGetStatus.mockClear();

    setState('Run');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalledWith('$G');

    setState('Idle');
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$G');
    ctx.sendCommandAndGetStatus.mockClear();

    // Hold -> Idle (e.g. Stop program while paused) also refreshes $G
    setState('Hold0');
    ctx.sendCommandAndGetStatus.mockClear();
    setState('Idle');
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$G');
  });

  test('[R20] a UI-only mm/in switch made while running is cleared when the run ends', () => {
    ctx.modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setState('Run');
    ctx.modal.toggleDisplayUnits();
    expect(ctx.modal.isInchMode()).toBe(true);
    expect(ctx.modal.currentModal.units).toBe('G21');
    setState('Hold0');
    expect(ctx.modal.isInchMode()).toBe(true);  // still {ProgramLocked}
    setState('Idle');
    expect(ctx.modal.isMmMode()).toBe(true);
  });

  test('[E219] [R116] [R54] loadGeneratedGCode forwards in-process startStock to display and loadGCodeFile clears it', async () => {
    const startStock = {
      x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10,
      startMesh: {vert: new Float32Array(9), tri: new Uint32Array([0, 1, 2])},
    };
    ctx.program.loadGeneratedGCode('/Body_Setup_2.nc', 'G21\nG0 Z5\nG1 Z-2 F200\nM30\n', true, startStock);
    expect(ctx.display.setGcodeFile).toHaveBeenLastCalledWith(expect.objectContaining({path: '/Body_Setup_2.nc'}), startStock);

    // Opening a regular SD G-code file calls setGcodeFile with no startStock override
    globalThis.fetch = jest.fn(() => Promise.resolve({
      ok: true, status: 200, statusText: 'OK', text: () => Promise.resolve('G21\nG0 Z5\nM30\n'),
    })) as any;
    ctx.display.setGcodeFile.mockClear();
    ctx.program.loadGCodeFile(new FSFile('part.nc', '/part.nc', 20, false));
    await flush();
    await flush();
    expect(ctx.display.setGcodeFile).toHaveBeenCalledTimes(1);
    expect(ctx.display.setGcodeFile.mock.calls[0]).toHaveLength(1);
    expect(ctx.display.setGcodeFile.mock.calls[0][0].path).toBe('/part.nc');
  });
});

describe('[R299] [R42] [M74] Measure work-zero probing guard', () => {
  beforeEach(() => {
    setState('Idle');
    ctx.program.loadGeneratedGCode('/part.nc', 'G21 G90\nG0 Z5\nG1 X10 F500\nM30\n');
    ctx.sendCommandAndGetStatus.mockClear();
  });

  test('[E280] [R299] [R42] [M74] unprobed prompts Work zero not probed (X, Y, Z); cancel blocks and Force run runs (and checks validation)', () => {
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    const [text, onConfirm, opts] = ctx.ConfirmDialog.mock.calls[0];
    expect(text).toBe('Work zero (X, Y, Z) has not been probed with Measure since the last run.\nForce run anyway?');
    expect(opts).toEqual({title: 'Work zero not probed', confirmLabel: 'Force run', cancelLabel: 'Cancel', danger: true});

    // Cancelling does not call onConfirm -> no $sd/run=
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // Confirming Force run sends $sd/run=
    onConfirm();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/part.nc');

    // When validation errors also exist, Force run proceeds to the validation confirmation before running
    ctx.ConfirmDialog.mockClear();
    ctx.sendCommandAndGetStatus.mockClear();
    ctx.display.validationErrors.mockReturnValue([{severity: 'error', message: 'Bad arc', lines: [2]}]);
    runButton().click();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    expect(ctx.ConfirmDialog.mock.calls[0][0]).toContain('Work zero (X, Y, Z)');
    ctx.ConfirmDialog.mock.calls[0][1]();  // Force run
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(2);
    expect(ctx.ConfirmDialog.mock.calls[1][0]).toContain('Bad arc');
    ctx.ConfirmDialog.mock.calls[1][1]();  // Yes on validation
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/part.nc');
  });

  test('[E280] [R299] [R42] [M74] only XY probed prompts only missing Z', () => {
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y']);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    expect(ctx.ConfirmDialog.mock.calls[0][0]).toBe(
        'Work zero (Z) has not been probed with Measure since the last run.\nForce run anyway?');
  });

  test('[E280] [R299] [R42] [M74] only Z probed prompts missing X, Y', () => {
    ctx.workZeroProbe.recordWorkZeroProbed(['Z']);
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    expect(ctx.ConfirmDialog.mock.calls[0][0]).toBe(
        'Work zero (X, Y) has not been probed with Measure since the last run.\nForce run anyway?');
  });

  test('[E280] [R299] [R42] X, Y, and Z probed via Measure runs immediately without work-zero confirmation', () => {
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y']);
    ctx.workZeroProbe.recordWorkZeroProbed(['Z']);
    runButton().click();
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/part.nc');
  });

  test('[E281] [R299] [R42] [M74] accepted $sd/run= resets probing evidence so the next Run prompts again (rejected run keeps it)', async () => {
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
    // Rejected $sd/run= preserves evidence
    ctx.sendCommandAndGetStatus.mockRejectedValueOnce(new Error('error:66'));
    runButton().click();
    await flush();
    expect(ctx.workZeroProbe.isWorkZeroProbed()).toBe(true);

    // Accepted $sd/run= clears evidence
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/part.nc');
    await flush();
    expect(ctx.workZeroProbe.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Next Run prompts for X, Y, Z again
    ctx.sendCommandAndGetStatus.mockClear();
    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    expect(ctx.ConfirmDialog.mock.calls[0][0]).toContain('Work zero (X, Y, Z)');
  });

  test('[E280] [R299] [R22] manual DRO zeroing does not satisfy the Measure work-zero guard', async () => {
    ctx.machine.setAxisPosition('X', 0);
    ctx.machine.setAxisPosition('Y', 0);
    ctx.machine.setAxisPosition('Z', 0);
    await flush();
    ctx.sendCommandAndGetStatus.mockClear();

    runButton().click();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(ctx.ConfirmDialog).toHaveBeenCalledTimes(1);
    expect(ctx.ConfirmDialog.mock.calls[0][0]).toContain('Work zero (X, Y, Z)');
  });

  test('[R42] [R299] hard blocks (unmeasured tools / probe spindle) take precedence over work-zero prompt', () => {
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 2}]);
    runButton().click();
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Cannot run', expect.stringContaining('no measured length'));
    expect(ctx.ConfirmDialog).not.toHaveBeenCalled();
  });
});

describe('motion safety block', () => {
  beforeEach(() => {
    ctx.workZeroProbe.recordWorkZeroProbed(['X', 'Y', 'Z']);
  });

  test('[E370] [R360] [R41] [R42] [M91] Idle with Pn:E after a reset: Run is disabled with the reason and refuses before any other check', async () => {
    setState('Idle');
    ctx.program.loadGeneratedGCode('/gen/pocket.nc', 'G0 X1\n');
    expect(runButton().disabled).toBe(false);
    expect(runButton().title).toBe('Run, Pause or Resume the Program');

    setState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');  // only the pins changed
    expect(runButton().disabled).toBe(true);
    expect(runButton().title).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');

    // unmeasured tools would block too: the safety block comes first
    ctx.display.programTools.mockReturnValue([{number: 1}, {number: 2}]);
    ctx.program.runLoadedProgram();
    await flush();
    expect(ctx.sendCommand).not.toHaveBeenCalledWith('$#');
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalledWith('$sd/run=/gen/pocket.nc');
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Machine not ready', 'E-Stop is active. Release E-Stop, then reset and unlock.');
    expect(ctx.AlertDialog).toHaveBeenCalledTimes(1);

    ctx.display.programTools.mockReturnValue([]);
    setState('Idle');  // E-Stop released
    expect(runButton().disabled).toBe(false);
    expect(runButton().title).toBe('Run, Pause or Resume the Program');
    ctx.program.runLoadedProgram();
    expect(ctx.sendCommandAndGetStatus).toHaveBeenCalledWith('$sd/run=/gen/pocket.nc');
  });

  test('[R360] [R42] a Fault input refuses Run', async () => {
    ctx.program.loadGeneratedGCode('/gen/pocket.nc', 'G0 X1\n');
    setState('<Idle|MPos:0,0,0|FS:0,0|Pn:F>');
    ctx.program.runLoadedProgram();
    await flush();
    expect(ctx.sendCommandAndGetStatus).not.toHaveBeenCalledWith('$sd/run=/gen/pocket.nc');
    expect(ctx.AlertDialog).toHaveBeenCalledWith('Machine not ready', 'Fault input is active. Clear the fault, then reset and unlock.');
  });
});
