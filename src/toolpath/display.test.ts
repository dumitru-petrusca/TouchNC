/**
 * Tests for the Program tab's G-code preview (display.ts), driven through jsdom with a fake 3D viewer
 * and fake simulations. Each test loads a fresh copy of the module graph (the display is a singleton).
 */

const mockEnv = {
  xHomePos: Infinity, yHomePos: Infinity, xMaxTravel: Infinity, yMaxTravel: Infinity,
  xHomeDir: Infinity, yHomeDir: Infinity,
};
const mockViewers: any[] = [];
let mockViewerError: any = undefined;
const mockNumpad: { last?: any } = {};
const mockJobBar = {setModel: jest.fn()};
const mockSimulateStock = jest.fn();
const mockSimulateGrid = jest.fn();

jest.mock('../machine/machine', () => {
  const {Coordinate, State} = require('../events/eventbus');
  const {AxisLimits} = jest.requireActual('../machine/machine');
  return {
    currentState: new State(),
    wposToXYZ: (s: any) => new Coordinate(s.wpos[0], s.wpos[1], s.wpos[2]),
    // the real per-axis limits class, with the values of mockEnv
    machineLimits: {
      get x() {
        return Object.assign(new AxisLimits(), {homePos: mockEnv.xHomePos, maxTravel: mockEnv.xMaxTravel, homeDir: mockEnv.xHomeDir});
      },
      get y() {
        return Object.assign(new AxisLimits(), {homePos: mockEnv.yHomePos, maxTravel: mockEnv.yMaxTravel, homeDir: mockEnv.yHomeDir});
      },
    },
  };
});

jest.mock('./viewer3d', () => {
  class Viewer3D {
    visibility = {paths: true, rapids: true, stock: true};
    setModel = jest.fn();
    setStock = jest.fn();
    setLiveStockActive = jest.fn();
    updateLiveStockTile = jest.fn();
    reservedBottom = 0;
    fit = jest.fn();
    setView = jest.fn();
    setToolPosition = jest.fn();
    setProgress = jest.fn();
    rotate = jest.fn();
    getVisibility = jest.fn(() => ({...this.visibility}));
    setVisibility = jest.fn((v: any) => Object.assign(this.visibility, v));

    constructor(public holder: HTMLElement) {
      if (mockViewerError) {
        throw mockViewerError;
      }
      mockViewers.push(this);
    }
  }

  return {Viewer3D};
});

jest.mock('./jobBar', () => ({jobBar: () => mockJobBar}));
jest.mock('./stockSim', () => ({simulateStock: (...a: any[]) => mockSimulateStock(...a)}));
jest.mock('./heightGrid', () => ({simulateGrid: (...a: any[]) => mockSimulateGrid(...a)}));
jest.mock('../ui/numpad', () => {
  class Numpad {
    constructor(public type: any, public get: () => string, public set: (s: string) => void) {
      mockNumpad.last = this;
    }
  }

  return {Numpad, NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2}};
});

import type {GCodeFile} from '../events/eventbus';
import {loadCss} from './cutLoad';
import {moveAtTime} from './loadChart';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

// ------------------------------------------------------------------ fixtures

/** A clean 2.5D slot: spindle on, feed, M30. */
const CLEAN = '(TOOL T1 D=6)\nG21 G90\nM3 S10000\nG0 Z5\nG0 X10 Y10\nG1 Z-2 F300\nG1 X30\nG0 Z5\nM5\nM30\n';
/** Cuts with the spindle off and has no program end. */
const BAD = '(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z-2 F300\nX30\nG0 Z5\n';
/** Nothing below Z0. */
const NO_CUTS = '(TOOL T1 D=6)\nM3 S1000\nG0 X10 Y10\nG1 Z1 F100\nX30\nM30\n';
/** A ball nose: simulated on the height grid. */
const BALL = '(TOOL T1 D=6 TYPE=BALL)\nM3 S1000\nG0 X10 Y10\nG1 Z-2 F300\nX30\nG0 Z5\nM30\n';
/** Several numbered tools, T3 used twice. */
const TOOLS = '(TOOL T3 D=3)\nM3 S1000\nG0 X5 Y5\nG1 Z-1 F100\nX10\nG0 Z5\n' +
    '(TOOL T1 D=6)\nG0 X20 Y5\nG1 Z-1 F100\nX25\nG0 Z5\n' +
    '(TOOL T3 D=3)\nG0 X30 Y5\nG1 Z-1 F100\nX35\nG0 Z5\nM30\n';

const MESH = {
  positions: new Float32Array(9), colors: new Float32Array(9), legend: [], volume: 1, removedVolume: 1,
  levels: 1, warnings: [] as string[], millis: 12,
};

function file(path: string, content: string): GCodeFile {
  return {path, size: content.length, content, canDisplay: () => true} as GCodeFile;
}

interface Loaded {
  display: any
  messages: any
  bus: typeof import('../events/eventbus')
  machine: any
  modal: typeof import('../machine/modal')
  gcodeModel: typeof import('./gcodeModel')
  tools: any
}

function load(): Loaded {
  let loaded!: Loaded;
  jest.isolateModules(() => {
    require('../ui/ui');  // before ui/button (circular imports)
    loaded = {
      display: require('./display').display,
      messages: require('../messages/messages').messages,
      bus: require('../events/eventbus'),
      machine: require('../machine/machine'),
      modal: require('../machine/modal'),
      gcodeModel: require('./gcodeModel'),
      tools: require('../machine/tools'),
    };
  });
  return loaded;
}

/** A display with its element attached and the viewer created. */
async function mounted(content?: string, path = 'job.nc') {
  const l = load();
  if (content != undefined) {
    l.display.setGcodeFile(file(path, content));
  }
  const root: HTMLElement = l.display.element('preview');
  document.body.appendChild(root);
  const bar: HTMLElement = l.display.toolbar();
  document.body.appendChild(bar);
  await jest.advanceTimersByTimeAsync(20);  // requestAnimationFrame: creates the viewer
  return {...l, root, bar, viewer: mockViewers[mockViewers.length - 1]};
}

/** Lets the simulation timer fire and its promise settle. */
async function runSimulation() {
  await jest.advanceTimersByTimeAsync(40);
}

const status = (root: HTMLElement) => root.children[1] as HTMLElement;
const buttonByTitle = (parent: ParentNode, title: string) =>
    [...parent.querySelectorAll('button')].find(b => b.title == title) as HTMLButtonElement;
const buttonByText = (parent: ParentNode, text: string) =>
    [...parent.querySelectorAll('button')].find(b => b.textContent == text) as HTMLButtonElement;
const lastStock = (viewer: any) => viewer.setStock.mock.calls[viewer.setStock.mock.calls.length - 1][0];
const isToggled = (b: HTMLElement) => b.classList.contains('btnOn');  // setToggled() in ui/commonStyles
const isEdited = (b: HTMLElement) => b.classList.contains('viewerSettingsEdited');

/** The settings dialog body: labels and their controls, by label text. */
function settingsRows(): Map<string, HTMLElement> {
  const dialog = [...document.body.children].find(e => e.textContent?.includes('Stock and simulation'))!;
  const grid = buttonByText(dialog, 'Box').parentElement!.parentElement!;
  const rows = new Map<string, HTMLElement>();
  const children = [...grid.children] as HTMLElement[];
  for (let i = 0; i + 1 < children.length; i += 2) {
    rows.set(children[i].textContent!, children[i + 1]);
  }
  return rows;
}

function settingsDialog(): HTMLElement | undefined {
  return [...document.body.children].find(e => e.textContent?.includes('Stock and simulation')) as HTMLElement;
}

let logSpy: jest.SpyInstance, warnSpy: jest.SpyInstance, errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.replaceChildren();
  mockViewers.length = 0;
  mockViewerError = undefined;
  mockNumpad.last = undefined;
  mockJobBar.setModel.mockReset();
  mockSimulateStock.mockReset().mockImplementation(() => Promise.resolve({...MESH}));
  mockSimulateGrid.mockReset().mockImplementation(() => Promise.resolve({...MESH}));
  Object.assign(mockEnv, {
    xHomePos: Infinity, yHomePos: Infinity, xMaxTravel: Infinity, yMaxTravel: Infinity,
    xHomeDir: Infinity, yHomeDir: Infinity,
  });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

// ------------------------------------------------------------------ tests

describe('ToolPathDisplay element and viewer', () => {
  test('element() builds the canvas holder, status line and hidden playback bar, and creates the viewer on the next frame', async () => {
    const l = load();
    const root: HTMLElement = document.body.appendChild(l.display.element('preview'));
    expect(root.id).toBe('preview');
    expect(root.children).toHaveLength(3);  // canvas, status, simulation panel (chart + controls)
    expect((root.querySelector('#sim-bar') as HTMLElement).style.display).toBe('none');
    expect((root.querySelector('#load-chart') as HTMLElement).style.display).toBe('none');
    expect(mockViewers).toHaveLength(0);
    document.body.appendChild(root);
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(1);
    expect(mockViewers[0].holder).toBe(root.children[0]);
    // no file: nothing is drawn
    expect(mockViewers[0].setModel).not.toHaveBeenCalled();
  });

  test('a file loaded before the view exists is drawn once the viewer is created', async () => {
    const {viewer, root} = await mounted(CLEAN);
    expect(viewer.setModel).toHaveBeenCalledTimes(1);
    const model = viewer.setModel.mock.calls[0][0];
    expect(model.moves.length).toBeGreaterThan(0);
    expect(model.hasCuts()).toBe(true);
    expect(mockJobBar.setModel).toHaveBeenCalledWith(model);
    // the stock is shown at once, the simulated mesh later
    expect(viewer.setStock).toHaveBeenCalledWith(expect.objectContaining({top: 0}), undefined);
    expect(viewer.fit).toHaveBeenCalled();
    expect(status(root).textContent).toBe('');
    expect(mockSimulateStock).not.toHaveBeenCalled();
    await runSimulation();
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
    expect(mockSimulateStock.mock.calls[0][0]).toBe(model);
    expect(viewer.setStock).toHaveBeenLastCalledWith(mockSimulateStock.mock.calls[0][1], expect.objectContaining({millis: 12}));
    // a 2.5D job keeps its toolpaths visible
    expect(viewer.setVisibility).toHaveBeenCalledWith({paths: true});
    // the tool is drawn at the machine's work position
    expect(viewer.setToolPosition).toHaveBeenCalledWith(0, 0, 0, expect.objectContaining({diameter: 6}));
  });

  test('[N4] a preview built while another tab is shown creates its viewer only when its tab is shown', async () => {
    const l = load();
    l.display.setGcodeFile(file('a.nc', CLEAN));
    const root: HTMLElement = l.display.element('preview');  // detached: its tab is not shown
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(0);
    l.bus.tabSelectChannel.sendEvent(new l.bus.TabSelectEvent('Manual', document.createElement('div')));
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(0);  // still not shown
    document.body.appendChild(root);
    l.bus.tabSelectChannel.sendEvent(new l.bus.TabSelectEvent('Program', root));
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(1);
    expect(mockViewers[0].setModel).toHaveBeenCalledTimes(1);  // the loaded file is drawn
    l.bus.tabSelectChannel.sendEvent(new l.bus.TabSelectEvent('Program', root));
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(1);
  });

  test('the rAF callback does nothing when the viewer already exists', async () => {
    const l = load();
    l.display.setGcodeFile(file('a.nc', CLEAN));
    const root = l.display.element('one');
    document.body.appendChild(root);
    l.display.showToolPath(new l.bus.Coordinate(0, 0, 0));  // creates the viewer before the frame
    expect(mockViewers).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(1);
    expect(mockViewers[0].setModel).toHaveBeenCalledTimes(1);
  });

  test('reports when the 3D view cannot be created', async () => {
    mockViewerError = new Error('no WebGL');
    const l = load();
    l.display.setGcodeFile(file('a.nc', CLEAN));
    const root = document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(status(root).textContent).toBe('3D view unavailable: Error: no WebGL');
    expect(status(root).classList.length).toBe(2);  // the warning style
    // showToolPath without a viewer does nothing
    l.display.showToolPath(new l.bus.Coordinate(0, 0, 0));
    expect(mockViewers).toHaveLength(0);
  });

  test('showToolPath before element() or without a file does nothing', () => {
    const l = load();
    l.display.showToolPath(new l.bus.Coordinate(0, 0, 0));
    expect(mockViewers).toHaveLength(0);
    document.body.appendChild(l.display.element('x'));
    l.display.showToolPath(new l.bus.Coordinate(0, 0, 0));  // viewer, but no file
    expect(mockViewers).toHaveLength(1);
    expect(mockViewers[0].setModel).not.toHaveBeenCalled();
  });

  test('a G-code file that cannot be read is reported', async () => {
    const l = load();
    jest.spyOn(l.gcodeModel, 'buildModel').mockImplementation(() => {
      throw new Error('bad file');
    });
    l.display.setGcodeFile(file('a.nc', CLEAN));
    const root = document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(status(root).textContent).toBe('Cannot read G-code: Error: bad file');
    expect(mockViewers[0].setModel).not.toHaveBeenCalled();
    // no tools from an unreadable file
    expect(l.display.programTools()).toEqual([]);
  });
});

describe('ToolPathDisplay toolbar', () => {
  test('has view, fit, layer toggle and settings buttons', async () => {
    const {bar, viewer} = await mounted(CLEAN);
    expect(bar.querySelectorAll('button')).toHaveLength(10);
    for (const [title, view] of [['Top view', 'top'], ['Front view', 'front'], ['Left view', 'left'],
      ['Right view', 'right'], ['Iso view', 'iso']]) {
      buttonByTitle(bar, title).click();
      expect(viewer.setView).toHaveBeenLastCalledWith(view);
    }
    viewer.fit.mockClear();
    buttonByTitle(bar, 'Centre and fit the drawing').click();
    expect(viewer.fit).toHaveBeenCalledTimes(1);
  });

  test('layer toggles flip the viewer visibility and show the state', async () => {
    const {bar, viewer} = await mounted(CLEAN);
    const paths = buttonByTitle(bar, 'Show toolpaths');
    const rapids = buttonByTitle(bar, 'Show rapid moves');
    const stock = buttonByTitle(bar, 'Show the stock after material removal');
    expect(isToggled(paths)).toBe(true);
    expect(isToggled(rapids)).toBe(true);
    rapids.click();
    expect(viewer.setVisibility).toHaveBeenLastCalledWith({rapids: false});
    expect(isToggled(rapids)).toBe(false);
    expect(isToggled(stock)).toBe(true);
    stock.click();
    expect(viewer.setVisibility).toHaveBeenLastCalledWith({stock: false});
    expect(isToggled(stock)).toBe(false);
    stock.click();
    expect(isToggled(stock)).toBe(true);
    paths.click();
    expect(viewer.visibility).toEqual({paths: false, rapids: false, stock: true});
    expect(isToggled(paths)).toBe(false);
  });

  test('toolbar buttons do nothing before the viewer exists', () => {
    const l = load();
    const bar: HTMLElement = l.display.toolbar();
    expect(() => {
      buttonByTitle(bar, 'Top view').click();
      buttonByTitle(bar, 'Centre and fit the drawing').click();
      buttonByTitle(bar, 'Show toolpaths').click();
    }).not.toThrow();
    expect(isToggled(buttonByTitle(bar, 'Show toolpaths'))).toBe(false);
  });

  test('a toolbar created before the viewer is synced when the viewer appears', async () => {
    const l = load();
    const bar: HTMLElement = l.display.toolbar();
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(isToggled(buttonByTitle(bar, 'Show toolpaths'))).toBe(true);
  });
});

describe('ToolPathDisplay simulation', () => {
  test('programs without cuts are not simulated', async () => {
    const {viewer, root} = await mounted(NO_CUTS);
    expect(viewer.setStock).toHaveBeenCalledWith(undefined, undefined);
    expect(status(root).textContent).toBe('Simulation not supported');
    expect(status(root).title).toMatch(/no cuts below Z0/);
    await runSimulation();
    expect(mockSimulateStock).not.toHaveBeenCalled();
    expect(mockSimulateGrid).not.toHaveBeenCalled();
  });

  test('3D jobs (ball nose) use the height grid and start with the toolpaths hidden', async () => {
    const {viewer} = await mounted(BALL);
    expect(viewer.setVisibility).toHaveBeenCalledWith({paths: false});
    await runSimulation();
    expect(mockSimulateGrid).toHaveBeenCalledTimes(1);
    expect(mockSimulateStock).not.toHaveBeenCalled();
    expect(viewer.setStock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({levels: 1}));
  });

  test('the default visibility is picked only once per loaded file', async () => {
    const {display, viewer} = await mounted(CLEAN);
    expect(viewer.setVisibility).toHaveBeenCalledTimes(1);
    display.refresh();
    expect(viewer.setVisibility).toHaveBeenCalledTimes(1);
  });

  test('simulation warnings go to the console', async () => {
    mockSimulateStock.mockImplementation(() => Promise.resolve({...MESH, warnings: ['2 rapid moves (G0) cut into the stock']}));
    await mounted(CLEAN);
    await runSimulation();
    expect(warnSpy).toHaveBeenCalledWith('G-code preview: 2 rapid moves (G0) cut into the stock');
  });

  test('[R94] [M17] shank hits found by the simulation go to the messages panel once, after the validation', async () => {
    const issues = [{message: 'T2 shank hits the stock above its 3.00 mm flute length', lines: [6]}];
    mockSimulateStock.mockImplementation(() => Promise.resolve({...MESH, issues}));
    const l = load();
    const order: string[] = [];
    jest.spyOn(l.messages, 'info').mockImplementation((t: any) => order.push(`info ${t}`));
    jest.spyOn(l.messages, 'warning').mockImplementation((t: any) => order.push(`warning ${t}`));
    l.display.setGcodeFile(file('w.nc', CLEAN));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    await runSimulation();
    expect(order).toEqual([
      'info w.nc: checked, no problems found',
      'warning w.nc: 1 simulation warning',
      'warning \u2022 T2 shank hits the stock above its 3.00 mm flute length (line 6)',
    ]);
    l.display.refresh();  // a redraw with the same result reports nothing again
    await runSimulation();
    expect(order).toHaveLength(3);
  });

  test('a failed simulation is shown in the status line', async () => {
    mockSimulateStock.mockImplementation(() => Promise.reject(new Error('boom')));
    const {root} = await mounted(CLEAN);
    await runSimulation();
    expect(status(root).textContent).toBe('Simulation failed: Error: boom');
    expect(errorSpy).toHaveBeenCalled();
  });

  test('a newer redraw cancels the pending simulation', async () => {
    const {display} = await mounted(CLEAN);
    display.refresh();
    display.refresh();
    await runSimulation();
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
  });

  test('results of a superseded simulation are dropped', async () => {
    let resolve!: (m: any) => void, reject!: (e: any) => void;
    mockSimulateStock.mockImplementationOnce(() => new Promise(r => resolve = r));
    const {display, viewer, root} = await mounted(CLEAN);
    await runSimulation();
    display.clear();
    resolve({...MESH});
    await jest.advanceTimersByTimeAsync(1);
    expect(viewer.setStock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({millis: 12}));

    // and failures of a superseded simulation are not reported
    mockSimulateStock.mockImplementationOnce(() => new Promise((_, r) => reject = r));
    display.setGcodeFile(file('b.nc', CLEAN));
    display.refresh();
    await runSimulation();
    display.clear();
    reject(new Error('late'));
    await jest.advanceTimersByTimeAsync(1);
    expect(status(root).textContent).toBe('');
  });

  test('clear() before the timer fires: nothing is simulated', async () => {
    const {display} = await mounted(CLEAN);
    display.clear();
    await runSimulation();
    expect(mockSimulateStock).not.toHaveBeenCalled();
  });
});

describe('ToolPathDisplay validation', () => {
  test('errors and warnings are reported once per file and stock', async () => {
    const l = load();
    const error = jest.spyOn(l.messages, 'error');
    const warning = jest.spyOn(l.messages, 'warning');
    l.display.setGcodeFile(file('bad.nc', BAD));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^bad\.nc: 1 error, 1 warning$/));
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^\u2022 Cutting with the spindle off \(lines? /));
    expect(warning).toHaveBeenCalledWith('\u2022 No M2 or M30 at the end: the spindle may keep running');
    const count = error.mock.calls.length + warning.mock.calls.length;
    l.display.refresh();
    expect(error.mock.calls.length + warning.mock.calls.length).toBe(count);
    // validationErrors() lists only the errors
    const errors = l.display.validationErrors();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('Cutting with the spindle off');
    expect(errors[0].severity).toBe('error');
    // loading the file again reports again
    l.display.setGcodeFile(file('bad.nc', BAD));
    l.display.refresh();
    expect(error.mock.calls.length + warning.mock.calls.length).toBe(2 * count);
  });

  test('a program with only warnings is reported as a warning', async () => {
    const l = load();
    const warning = jest.spyOn(l.messages, 'warning');
    const error = jest.spyOn(l.messages, 'error');
    l.display.setGcodeFile(file('w.nc', NO_CUTS));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(error).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/^w\.nc: 0 errors, \d+ warnings?$/));
    expect(warning).toHaveBeenCalledWith('\u2022 Nothing is cut below Z0: is Z0 at the top of the stock?');
    expect(l.display.validationErrors()).toEqual([]);
  });

  test('a clean program is reported as checked, with the file name as plain text (BUG.md #58)', async () => {
    const l = load();
    const info = jest.spyOn(l.messages, 'info');
    l.display.setGcodeFile(file('<a>&b.nc', CLEAN));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(info).toHaveBeenCalledWith('<a>&b.nc: checked, no problems found');
    expect(l.display.validationErrors()).toEqual([]);
  });

  test('checks the machine travel when the machine reported it', async () => {
    Object.assign(mockEnv, {xHomePos: 0, yHomePos: 0, xMaxTravel: 20, yMaxTravel: 100, xHomeDir: 1, yHomeDir: -1});
    const l = load();
    const warning = jest.spyOn(l.messages, 'warning');
    l.display.setGcodeFile(file('t.nc', CLEAN));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    // X travel -20..0 (homing towards +X), the program goes to X30
    expect(warning).toHaveBeenCalledWith('\u2022 Goes outside the machine travel in X (if the machine is homed)');
  });

  test('a work offset inside the travel passes the travel check', async () => {
    Object.assign(mockEnv, {xHomePos: 0, yHomePos: 0, xMaxTravel: 500, yMaxTravel: 500, xHomeDir: -1, yHomeDir: -1});
    const l = load();
    l.machine.currentState.mpos = [100, 100, 0];
    l.machine.currentState.wpos = [0, 0, 0];
    const info = jest.spyOn(l.messages, 'info');
    l.display.setGcodeFile(file('t.nc', CLEAN));
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(info).toHaveBeenCalledWith('t.nc: checked, no problems found');
  });
});

describe('ToolPathDisplay public API', () => {
  test('programTools() lists numbered tools once each, by number, also before the view exists', () => {
    const l = load();
    expect(l.display.programTools()).toEqual([]);
    l.display.setGcodeFile(file('tools.nc', TOOLS));
    const tools = l.display.programTools();
    expect(tools.map((t: any) => t.number)).toEqual([1, 3]);
    expect(tools.map((t: any) => t.diameter)).toEqual([6, 3]);
    // cached
    expect(l.display.programTools()).toEqual(tools);
  });

  test('programTools() uses the drawn model once there is one', async () => {
    const {display, viewer} = await mounted(TOOLS);
    expect(viewer.setModel).toHaveBeenCalled();
    expect(display.programTools().map((t: any) => t.number)).toEqual([1, 3]);
  });

  test('programName() is the path of a loaded program', () => {
    const l = load();
    expect(l.display.programName()).toBeUndefined();
    l.display.setGcodeFile(file('empty.nc', ''));
    expect(l.display.programName()).toBeUndefined();
    l.display.setGcodeFile(file('a.nc', CLEAN));
    expect(l.display.programName()).toBe('a.nc');
  });

  test('model listeners are told about loads, draws and clears', async () => {
    const l = load();
    const listener = jest.fn();
    l.bus.programModelChannel.register(listener);
    l.display.setGcodeFile(file('a.nc', CLEAN));
    expect(listener).toHaveBeenCalledTimes(1);
    document.body.appendChild(l.display.element('preview'));
    await jest.advanceTimersByTimeAsync(20);
    expect(listener).toHaveBeenCalledTimes(2);
    l.display.clear();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  test('clear() empties the view and forgets the program', async () => {
    const {display, viewer, root} = await mounted(BAD);
    expect(display.validationErrors()).toHaveLength(1);
    mockJobBar.setModel.mockClear();
    display.clear();
    expect(mockJobBar.setModel).toHaveBeenCalledWith(undefined);
    expect(viewer.setModel).toHaveBeenLastCalledWith(undefined);
    expect(display.validationErrors()).toEqual([]);
    expect(display.programName()).toBeUndefined();
    expect(display.programTools()).toEqual([]);
    expect(status(root).textContent).toBe('');
    // refresh without a file does nothing
    viewer.setModel.mockClear();
    display.refresh();
    expect(viewer.setModel).not.toHaveBeenCalled();
  });

  test('redraw rotates, drawTool moves the tool, setProgress shows the progress', async () => {
    const {display, viewer, bus} = await mounted(CLEAN);
    display.redraw(0.1, -0.2);
    expect(viewer.rotate).toHaveBeenCalledWith(0.1, -0.2);
    display.drawTool(new bus.Coordinate(1, 2, 3));
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(1, 2, 3, expect.objectContaining({diameter: 6, number: 1}));
    const model = viewer.setModel.mock.calls[0][0];
    display.setProgress(50);
    expect(viewer.setProgress).toHaveBeenLastCalledWith(model.length / 2);
    display.setProgress(0);
    expect(viewer.setProgress).toHaveBeenLastCalledWith(-1);
    display.clear();
    viewer.setProgress.mockClear();
    display.setProgress(10);
    expect(viewer.setProgress).not.toHaveBeenCalled();
  });

  test('position and progress events update the view', async () => {
    const {viewer, bus} = await mounted(CLEAN);
    // a status report: only the parts that changed since the previous one are redrawn
    let previous = new bus.State();
    const report = (change: object) => {
      const state = Object.assign(new bus.State(), previous, change);
      bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state, previous));
      previous = state;
    };
    report({wpos: [4, 5, 6]});
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(4, 5, 6, expect.anything());
    viewer.setProgress.mockClear();
    report({sdPercent: 25});
    const model = viewer.setModel.mock.calls[0][0];
    expect(viewer.setProgress).toHaveBeenLastCalledWith(model.length / 4);
    viewer.setToolPosition.mockClear();
    viewer.setProgress.mockClear();
    report({});  // nothing changed
    expect(viewer.setToolPosition).not.toHaveBeenCalled();
    expect(viewer.setProgress).not.toHaveBeenCalled();
  });

  test('multi-tool programs draw the active/first tool (not the last tool) and update on tool changes', async () => {
    const multi = [
      '(1/4in flat 3FL)',
      '(TOOL T1 TYPE=FLAT D=6.350)',
      'G21 G90 G0 Z5',
      'G1 Z-2 F300',
      'G1 X10 Y0 F800',
      'G0 Z5',
      '(20mm woodruff 3mm)',
      '(TOOL T3 TYPE=WOODRUFF D=20.000 FL=3.000 SD=8.000)',
      'G1 Z-6 F200',
      'G1 X15 Y0 F400',
      'G0 Z5',
      'M30',
    ].join('\n');
    const {viewer, bus, modal} = await mounted(multi);
    // Shows T1 (1/4in flat), NOT T3 (20mm woodruff)
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({number: 1, diameter: 6.35}));

    // Switching loaded modal tool to T3 updates the 3D tool preview to T3
    const prev = Object.assign(new modal.ModalType(), modal.currentModal);
    modal.currentModal.tool = 3;
    bus.modalChannel.sendEvent(new bus.ModalEvent(modal.currentModal, prev));
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({number: 3, diameter: 20}));
  });

  test('[R260] [R261] live tool carries HOLDER=/SO= comments, attaches modal T<n> for external files, and redraws on toolTableChannel edits', async () => {
    const heldProg = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6.350 FL=19.000 SD=6.350 SO=25.000 HOLDER=28-28x18:nut,32-32x25:steel)',
      'G0 Z5',
      'G1 Z-2 F300',
      'G1 X10 F600',
      '(TOOL T2 TYPE=BALL D=4.000 FL=12.000 SD=4.000 SO=20.000 HOLDER=19-19x14:nut)',
      'T2 M6',
      'G1 Z-3 F200',
      'G1 X20 F500',
      'M30',
    ].join('\n');
    const {viewer, bus, modal} = await mounted(heldProg);
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({
      number: 1,
      stickout: 25,
      holder: expect.arrayContaining([expect.objectContaining({bottomDiameterMm: 28, finish: 'nut'})]),
    }));

    // Modal change to T2 updates lastTool with T2's holder
    const prev = Object.assign(new modal.ModalType(), modal.currentModal);
    modal.currentModal.tool = 2;
    bus.modalChannel.sendEvent(new bus.ModalEvent(modal.currentModal, prev));
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({
      number: 2,
      stickout: 20,
      holder: [expect.objectContaining({bottomDiameterMm: 19, finish: 'nut'})],
    }));

    // Editing a tool holder in Tools -> Geometry (toolTableChannel) refreshes the 3D viewer immediately
    viewer.setToolPosition.mockClear();
    bus.toolTableChannel.sendEvent();
    expect(viewer.setToolPosition).toHaveBeenCalledTimes(1);

    // External file with no (TOOL ...) comment still attaches active modal tool number for {tools} fallback
    const ext = await mounted('G21 G90\nG0 Z5\nG1 Z-1 F200\nG1 X10\nM30\n');
    const prevExt = Object.assign(new ext.modal.ModalType(), ext.modal.currentModal);
    ext.modal.currentModal.tool = 5;
    ext.bus.modalChannel.sendEvent(new ext.bus.ModalEvent(ext.modal.currentModal, prevExt));
    expect(ext.viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({number: 5}));
  });

  test('[E399] [R374] a loaded tool the program does not use shows from the tool table, not the first program tool', async () => {
    const prog = [
      '(TOOL T3 TYPE=V D=6.500 FL=4.000 SD=6.500 ANGLE=90.00)',
      'T3 M6',
      'G21 G90 G0 Z5',
      'G1 Z-1 F110',
      '(TOOL T6 TYPE=DRILL D=4.200 FL=43.000 SD=4.200 ANGLE=118.00)',
      'T6 M6',
      'G1 Z-5 F190',
      'M30',
    ].join('\n');
    const l = load();
    l.tools.tools[1].name = '6.35mm flat 2FL';
    l.modal.currentModal.tool = 1;
    l.display.setGcodeFile(file('job.nc', prog));
    document.body.appendChild(l.display.element('preview'));
    document.body.appendChild(l.display.toolbar());
    await jest.advanceTimersByTimeAsync(20);
    const viewer = mockViewers[mockViewers.length - 1];
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({number: 1, diameter: 6.35, shape: 'flat'}));

    const prev = Object.assign(new l.modal.ModalType(), l.modal.currentModal);
    l.modal.currentModal.tool = 3;
    l.bus.modalChannel.sendEvent(new l.bus.ModalEvent(l.modal.currentModal, prev));
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(0, 0, 0, expect.objectContaining({number: 3, diameter: 6.5, shape: 'v'}));
  });

  test('drawTool and redraw without a viewer do nothing', () => {
    const l = load();
    expect(() => {
      l.display.drawTool(new l.bus.Coordinate(1, 2, 3));
      l.display.redraw(1, 1);
      l.display.setProgress(10);
    }).not.toThrow();
  });
});

describe('ToolPathDisplay settings dialog', () => {
  async function openSettings(content = CLEAN, path = 'job.nc') {
    const m = await mounted(content, path);
    buttonByTitle(m.bar, 'Stock and simulation settings').click();
    return m;
  }

  test('shows the values in use for a box', async () => {
    const {viewer} = await openSettings();
    const stock = lastStock(viewer);
    const rows = settingsRows();
    expect([...rows.keys()]).toEqual(['Stock', 'X', 'Y', 'Thickness (Z)', 'Origin', 'Simulation']);
    expect(isToggled(buttonByText(rows.get('Stock')!, 'Box'))).toBe(true);
    expect(isToggled(buttonByText(rows.get('Stock')!, 'Cylinder'))).toBe(false);
    expect(rows.get('X')!.textContent).toBe(`${+(stock.x1 - stock.x0).toFixed(2)} mm`);
    expect(rows.get('X')!.classList.contains('numFieldInline')).toBe(true);
    expect(rows.get('Y')!.textContent).toBe(`${+(stock.y1 - stock.y0).toFixed(2)} mm`);
    expect(rows.get('Thickness (Z)')!.textContent).toBe(`${+(stock.top - stock.bottom).toFixed(2)} mm`);
    expect(isToggled(buttonByText(rows.get('Simulation')!, '2.5D'))).toBe(true);
    expect(isToggled(buttonByText(rows.get('Simulation')!, '3D'))).toBe(false);
    const origin = rows.get('Origin') as HTMLSelectElement;
    expect(origin.classList.contains('selectField')).toBe(true);
    expect([...origin.options].map(o => o.value)).toEqual(['center', 'lower-left', 'lower-right', 'upper-left', 'upper-right']);
  });

  test('changing a size through the numpad redraws with the new stock', async () => {
    const {viewer} = await openSettings();
    settingsRows().get('X')!.click();
    const pad = mockNumpad.last;
    expect(pad.type).toBe(1);
    const before = lastStock(viewer);
    expect(pad.get()).toBe('' + +(before.x1 - before.x0).toFixed(2));
    pad.set('77');
    expect(lastStock(viewer).x1 - lastStock(viewer).x0).toBeCloseTo(77, 6);
    const x = settingsRows().get('X')!;
    expect(x.textContent).toBe('77 mm');
    expect(isEdited(x)).toBe(true);  // set by the user: bold
    expect(isEdited(settingsRows().get('Y')!)).toBe(false);
    // invalid values are ignored
    const calls = viewer.setStock.mock.calls.length;
    settingsRows().get('Y')!.click();
    mockNumpad.last.set('-3');
    mockNumpad.last.set('abc');
    mockNumpad.last.set('0');
    expect(viewer.setStock.mock.calls.length).toBe(calls);
    mockNumpad.last.set('33');
    expect(lastStock(viewer).y1 - lastStock(viewer).y0).toBeCloseTo(33, 6);
    settingsRows().get('Thickness (Z)')!.click();
    mockNumpad.last.set('12');
    expect(lastStock(viewer).bottom).toBeCloseTo(-12, 6);
  });

  test('the origin select moves the stock', async () => {
    const {viewer} = await openSettings();
    const select = settingsRows().get('Origin') as HTMLSelectElement;
    select.value = 'center';
    select.dispatchEvent(new Event('change'));
    let s = lastStock(viewer);
    expect(s.x0).toBeCloseTo(-s.x1, 6);
    expect(s.y0).toBeCloseTo(-s.y1, 6);
    expect((settingsRows().get('Origin') as HTMLSelectElement).value).toBe('center');
    const sel2 = settingsRows().get('Origin') as HTMLSelectElement;
    sel2.value = 'upper-right';
    sel2.dispatchEvent(new Event('change'));
    s = lastStock(viewer);
    expect(s.x1).toBeCloseTo(0, 6);
    expect(s.y1).toBeCloseTo(0, 6);
    expect((settingsRows().get('Origin') as HTMLSelectElement).value).toBe('upper-right');
    const sel3 = settingsRows().get('Origin') as HTMLSelectElement;
    sel3.value = 'lower-left';
    sel3.dispatchEvent(new Event('change'));
    expect((settingsRows().get('Origin') as HTMLSelectElement).value).toBe('lower-left');
  });

  test('cylinder and tube stock', async () => {
    const {viewer} = await openSettings();
    buttonByText(settingsRows().get('Stock')!, 'Cylinder').click();
    expect(lastStock(viewer).round).toBe(true);
    let rows = settingsRows();
    expect([...rows.keys()]).toEqual(['Stock', 'Diameter', 'Thickness (Z)', 'Simulation']);
    rows.get('Diameter')!.click();
    mockNumpad.last.set('80');
    let s = lastStock(viewer);
    expect(s.x1 - s.x0).toBeCloseTo(80, 6);

    buttonByText(settingsRows().get('Stock')!, 'Tube').click();
    rows = settingsRows();
    expect([...rows.keys()]).toEqual(['Stock', 'Outer diameter', 'Inner diameter', 'Thickness (Z)', 'Simulation']);
    s = lastStock(viewer);
    expect(s.inner).toBeGreaterThan(0);
    rows.get('Inner diameter')!.click();
    mockNumpad.last.set('20');
    expect(lastStock(viewer).inner).toBeCloseTo(20, 6);
    expect(settingsRows().get('Inner diameter')!.textContent).toBe('20 mm');
  });

  test('box size and cylinder diameter replace each other', async () => {
    const {viewer} = await openSettings();
    settingsRows().get('X')!.click();
    mockNumpad.last.set('60');
    buttonByText(settingsRows().get('Stock')!, 'Cylinder').click();
    settingsRows().get('Diameter')!.click();
    mockNumpad.last.set('90');
    // back to a box: the box around the 90 mm cylinder, not the 60 mm length set before
    buttonByText(settingsRows().get('Stock')!, 'Box').click();
    const s = lastStock(viewer);
    expect(s.round).toBeFalsy();
    expect(s.x1 - s.x0).toBeCloseTo(90, 6);
    expect(s.y1 - s.y0).toBeCloseTo(90, 6);
    // a box length clears the diameter again
    settingsRows().get('X')!.click();
    mockNumpad.last.set('70');
    expect(lastStock(viewer).x1 - lastStock(viewer).x0).toBeCloseTo(70, 6);
  });

  test('the simulation method can be forced', async () => {
    await openSettings();
    buttonByText(settingsRows().get('Simulation')!, '3D').click();
    expect(isToggled(buttonByText(settingsRows().get('Simulation')!, '3D'))).toBe(true);
    await runSimulation();
    // the forced 3D stock simulation (the open load chart may also run its own load grid, [R167])
    expect(mockSimulateGrid.mock.calls.filter((c: any[]) => !c[2]?.onProgress)).toHaveLength(1);
    expect(mockSimulateStock).not.toHaveBeenCalled();
  });

  test('a program that cannot be simulated says so', async () => {
    await openSettings(NO_CUTS);
    const rows = settingsRows();
    expect(rows.get('Simulation')!.textContent).toBe('Not supported for this program');
    // no stock: sizes are shown as a dash, and a numpad shows nothing
    expect(rows.get('X')!.textContent).toBe('\u2014');
    rows.get('X')!.click();
    expect(mockNumpad.last.get()).toBe('');
    expect((rows.get('Origin') as HTMLSelectElement).value).toBe('');
  });

  test('Reset goes back to the guesses, Close closes the dialog', async () => {
    const {viewer} = await openSettings();
    const guess = lastStock(viewer);
    settingsRows().get('X')!.click();
    mockNumpad.last.set('123');
    expect(lastStock(viewer).x1 - lastStock(viewer).x0).toBeCloseTo(123, 6);
    buttonByText(settingsDialog()!, 'Reset').click();
    expect(lastStock(viewer)).toEqual(guess);
    expect(isEdited(settingsRows().get('X')!)).toBe(false);
    buttonByText(settingsDialog()!, 'Close').click();
    expect(settingsDialog()).toBeUndefined();
  });

  test('Reset without a file keeps working', () => {
    const l = load();
    document.body.appendChild(l.display.element('preview'));
    const bar = l.display.toolbar();
    buttonByTitle(bar, 'Stock and simulation settings').click();
    const rows = settingsRows();
    expect(rows.get('X')!.textContent).toBe('\u2014');
    expect(() => buttonByText(settingsDialog()!, 'Reset').click()).not.toThrow();
    buttonByText(settingsDialog()!, 'Close').click();
  });

  test('settings are kept per file', async () => {
    const {display, viewer, bar} = await openSettings(CLEAN, 'a.nc');
    buttonByText(settingsRows().get('Stock')!, 'Cylinder').click();
    expect(lastStock(viewer).round).toBe(true);
    buttonByText(settingsDialog()!, 'Close').click();

    display.setGcodeFile(file('b.nc', CLEAN));
    display.refresh();
    expect(lastStock(viewer).round).toBeFalsy();

    display.setGcodeFile(file('a.nc', CLEAN));
    display.refresh();
    expect(lastStock(viewer).round).toBe(true);

    // Reset applies to the current file only
    buttonByTitle(bar, 'Stock and simulation settings').click();
    buttonByText(settingsDialog()!, 'Reset').click();
    expect(lastStock(viewer).round).toBeFalsy();
    display.setGcodeFile(file('a.nc', CLEAN));
    display.refresh();
    expect(lastStock(viewer).round).toBeFalsy();
  });
});

describe('live simulation playback bar [U71] [R156] [R157]', () => {
  const TWO_OP = [
    '(STOCK L=60 W=30 H=15)',
    'G21 G90',
    'M3 S10000',
    '(TOOL T1 TYPE=FLAT D=6)',
    '(OP Rough)',
    'G0 Z5',
    'G0 X10 Y10',
    'G1 Z-2 F300',
    'G1 X40 Y10 F600',
    'G0 Z5',
    '(TOOL T2 TYPE=BALL D=4)',
    'T2 M6',
    '(OP Finish)',
    'G0 X10 Y20',
    'G1 Z-3 F300',
    'G1 X40 Y20 F600',
    'G0 Z5',
    'M5',
    'M30',
  ].join('\n');

  test('[R156] [R157] playback bar is hidden without cuts and shown for cuttable programs', async () => {
    const unloaded = await mounted();
    expect((unloaded.root.querySelector('#sim-bar') as HTMLElement).style.display).toBe('none');
    expect((unloaded.root.querySelector('#sim-controls') as HTMLElement).hasAttribute('data-unsafe-while-running')).toBe(true);

    const noCuts = await mounted(NO_CUTS);
    expect((noCuts.root.querySelector('#sim-bar') as HTMLElement).style.display).toBe('none');

    const withCuts = await mounted(TWO_OP);
    const bar = withCuts.root.querySelector('#sim-bar') as HTMLElement;
    expect(bar.style.display).toBe('');
    expect((bar.querySelector('#sim-speed') as HTMLButtonElement).textContent).toBe('10\u00d7');
    expect((bar.querySelector('#sim-reset') as HTMLButtonElement).disabled).toBe(true);
    expect((bar.querySelector('#sim-info') as HTMLElement).textContent).toContain('1/2 Rough');

    withCuts.display.clear();
    expect(bar.style.display).toBe('none');
  });

  test('[E89] [E90] [R156] Next Op, Prev Op, Speed, Scrub, and Done controls drive live Dexel playback', async () => {
    const {root, viewer, display} = await mounted(TWO_OP);
    const playBtn = root.querySelector('#sim-play') as HTMLButtonElement;
    const nextBtn = root.querySelector('#sim-next-op') as HTMLButtonElement;
    const prevBtn = root.querySelector('#sim-prev-op') as HTMLButtonElement;
    const speedBtn = root.querySelector('#sim-speed') as HTMLButtonElement;
    const scrub = root.querySelector('#sim-scrub') as HTMLInputElement;
    const info = root.querySelector('#sim-info') as HTMLElement;
    const resetBtn = root.querySelector('#sim-reset') as HTMLButtonElement;

    // Speed cycles through presets
    speedBtn.click();
    expect(speedBtn.textContent).toBe('25\u00d7');

    // Next Op activates live stock, carves Op 1, positions cutter at Op 2 with T2 ball tool
    nextBtn.click();
    expect(display.isSimulating()).toBe(true);
    expect(viewer.setLiveStockActive).toHaveBeenCalledWith(true, expect.any(Number));
    expect(viewer.updateLiveStockTile).toHaveBeenCalled();
    expect(info.textContent).toContain('2/2 Finish');
    expect(Number(scrub.value)).toBeGreaterThan(0);
    expect(resetBtn.disabled).toBe(false);
    const lastTool = viewer.setToolPosition.mock.calls.slice(-1)[0][3];
    expect(lastTool.number).toBe(2);
    expect(lastTool.shape).toBe('ball');

    // Scrub slider jumps smoothly and updates info
    scrub.value = '850';
    scrub.oninput!(new Event('input'));
    expect(Number(scrub.value)).toBeCloseTo(850, -1);

    // Pause button keeps the same SVG child across playing frames so clicking Pause reliably fires
    playBtn.click();
    expect(display.simPlayer().isPlaying).toBe(true);
    const pauseSvg = playBtn.firstElementChild;
    expect(pauseSvg).not.toBeNull();
    display.simPlayer().scrubFraction(0.85);  // triggers onChange while still playing (stays in Op 2)
    expect(playBtn.firstElementChild).toBe(pauseSvg);
    playBtn.click();
    expect(display.simPlayer().isPlaying).toBe(false);
    expect(playBtn.firstElementChild).not.toBe(pauseSvg);

    // Prev Op restarts Op 2 (> 0.5s in), second Prev Op jumps back to Op 1
    prevBtn.click();
    expect(info.textContent).toContain('2/2 Finish');
    prevBtn.click();
    expect(info.textContent).toContain('1/2 Rough');
    expect(Number(scrub.value)).toBe(0);

    // Play / Pause toggles button state
    playBtn.click();
    expect(playBtn.title).toBe('Pause simulation');
    playBtn.click();
    expect(playBtn.title).toBe('Play simulation');

    // Done / Reset exits live simulation and restores static stock
    resetBtn.click();
    expect(display.isSimulating()).toBe(false);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
    expect(resetBtn.disabled).toBe(true);
  });

  const withLoads = () => {
    mockSimulateGrid.mockImplementation((model: any) => {
      const n = model.moves.length;
      const power = Float32Array.from({length: n}, (_, i) => (i + 1) * 10);
      return Promise.resolve({
        ...MESH,
        load: {
          material: {name: '6061 aluminium', kc: 0.7},
          volume: Float64Array.from(power),
          seconds: new Float64Array(n).fill(1),
          mrr: Float32Array.from(power),
          power,
          engagement: new Float32Array(n).fill(0.5),
          scaleMax: n * 10,
        },
      });
    });
  };

  test('[E91] [R157] [I1] entering Run/Hold/Door stops simulation, hides #sim-controls, keeps read-only load chart with live cursor, and restores controls on Idle', async () => {
    withLoads();
    const {root, viewer, display, bus, machine} = await mounted(TWO_OP);
    await runSimulation();
    const bar = root.querySelector('#sim-bar') as HTMLElement;
    const controls = root.querySelector('#sim-controls') as HTMLElement;
    const chart = root.querySelector('#load-chart') as HTMLElement;
    const canvas = root.querySelector('#load-chart-canvas') as HTMLCanvasElement;
    const cursor = root.querySelector('#load-chart-cursor') as HTMLElement;
    const playBtn = root.querySelector('#sim-play') as HTMLButtonElement;

    // Start live playback while Idle
    playBtn.click();
    expect(display.isSimulating()).toBe(true);
    viewer.setToolPosition.mockClear();

    // While simulating in Idle, live telemetry does not overwrite simulated cutter position
    const idlePrev = Object.assign(new bus.State(), {name: 'Idle', wpos: [0, 0, 0]});
    const idleMove = Object.assign(new bus.State(), {name: 'Idle', wpos: [99, 88, 77]});
    Object.assign(machine.currentState, idleMove);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(idleMove, idlePrev));
    expect(viewer.setToolPosition).not.toHaveBeenCalledWith(99, 88, 77, expect.anything());

    // Controller enters Run with SD job -> dry-run stops, controls hide, load chart stays visible (read-only) with live cursor
    const running = Object.assign(new bus.State(), {name: 'Run', wpos: [25, 10, -2], sdName: '/sd/job.nc', sdPercent: 25});
    Object.assign(machine.currentState, running);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(running, idleMove));

    expect(display.isSimulating()).toBe(false);
    expect(display.simPlayer().isLiveRunning).toBe(true);
    expect(controls.style.display).toBe('none');
    expect(bar.style.display).toBe('');
    expect(chart.style.display).toBe('');
    expect(canvas.style.pointerEvents).toBe('none');
    expect(cursor.style.display).toBe('');
    expect(viewer.setLiveStockActive).toHaveBeenCalledWith(false);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(true, expect.any(Number));
    expect(viewer.setToolPosition).toHaveBeenCalledWith(25, 10, -2, expect.anything());

    // Tapping the chart canvas while running does not start dry-run simulation ([I1])
    canvas.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, clientX: 50}));
    expect(display.isSimulating()).toBe(false);

    // Returning to Idle stops live carving, restores static finished stock, and shows #sim-controls again
    const backIdle = Object.assign(new bus.State(), {name: 'Idle', wpos: [25, 10, 5], sdName: '', sdPercent: 0});
    Object.assign(machine.currentState, backIdle);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(backIdle, running));
    expect(display.simPlayer().isLiveRunning).toBe(false);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
    expect(bar.style.display).toBe('');
    expect(controls.style.display).toBe('');
    expect(canvas.style.pointerEvents).toBe('');
    expect(cursor.style.display).toBe('none');
  });

  test('[R157] [I1] MDI Run without SD: hides #sim-controls without starting passive live Dexel carving (and hides #sim-bar when no loads)', async () => {
    withLoads();
    const {root, viewer, display, bus, machine} = await mounted(TWO_OP);
    await runSimulation();
    const bar = root.querySelector('#sim-bar') as HTMLElement;
    const controls = root.querySelector('#sim-controls') as HTMLElement;
    const cursor = root.querySelector('#load-chart-cursor') as HTMLElement;
    const playBtn = root.querySelector('#sim-play') as HTMLButtonElement;

    playBtn.click();
    expect(display.isSimulating()).toBe(true);
    viewer.setLiveStockActive.mockClear();

    // MDI move (e.g. G0 X10): controller enters Run with no SD: field
    const idlePrev = Object.assign(new bus.State(), {name: 'Idle', wpos: [0, 0, 0], sdName: '', sdPercent: 0});
    const mdiRun = Object.assign(new bus.State(), {name: 'Run', wpos: [5, 0, 0], sdName: '', sdPercent: 0});
    Object.assign(machine.currentState, mdiRun);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(mdiRun, idlePrev));

    expect(display.isSimulating()).toBe(false);
    expect(display.simPlayer().isLiveRunning).toBe(false);
    expect(controls.style.display).toBe('none');
    expect(bar.style.display).toBe('');
    expect(cursor.style.display).toBe('none');
    expect(viewer.setLiveStockActive).toHaveBeenCalledWith(false);
    expect(viewer.setLiveStockActive).not.toHaveBeenCalledWith(true, expect.anything());

    // If an SD: report arrives later while still in Run (e.g. SD:0.00,/sd/job.nc), live carving and cursor start then
    const sdStart = Object.assign(new bus.State(), {name: 'Run', wpos: [5, 0, 0], sdName: '/sd/job.nc', sdPercent: 0});
    Object.assign(machine.currentState, sdStart);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(sdStart, mdiRun));
    expect(display.simPlayer().isLiveRunning).toBe(true);
    expect(cursor.style.display).toBe('');
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(true, expect.any(Number));
  });

  test('[R157] [I1] entering Run hides #sim-bar completely when cutting loads are unavailable', async () => {
    const {root, bus, machine} = await mounted(TWO_OP);
    await runSimulation();
    const bar = root.querySelector('#sim-bar') as HTMLElement;
    const idlePrev = Object.assign(new bus.State(), {name: 'Idle', wpos: [0, 0, 0]});
    const running = Object.assign(new bus.State(), {name: 'Run', wpos: [12, 34, -2], sdName: '/sd/job.nc', sdPercent: 25});
    Object.assign(machine.currentState, running);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(running, idlePrev));
    expect(bar.style.display).toBe('none');
  });
});

describe('cutting load chart and hot spots [R165] [R166] [R167]', () => {
  const PROGRAM = (tool: string) => [
    '(STOCK L=100 W=50 H=10)',
    `(TOOL T1 TYPE=${tool} D=10)`,
    'G21 G90',
    'M3 S10000',
    '(OP Plunge)',
    'G0 Z5',
    'G0 X10 Y25',
    'G1 Z-2 F300',
    '(OP Slot)',
    'G1 X60 F600',
    'G0 Z5',
    'M5',
    'M30',
  ].join('\n');
  const BALL_SLOT = PROGRAM('BALL');   // 3D: loads come with the stock simulation
  const FLAT_SLOT = PROGRAM('FLAT');   // 2.5D: loads computed on demand

  /** Loads: 70 W for the plunge (line 8), 80 W for the slot (line 10). */
  function fakeLoads(model: any) {
    const n = model.moves.length;
    const power = Float32Array.from(model.moves, (m: any) => m.line == 10 ? 80 : m.line == 8 ? 70 : 0);
    return {
      material: {name: '6061 aluminium', kc: 0.7}, volume: Float64Array.from(power), seconds: new Float64Array(n).fill(1),
      mrr: power.map(p => p * 100), power, engagement: Float32Array.from(model.moves, (m: any) => m.line == 10 ? 1 : 0),
      scaleMax: 80,
    };
  }
  const gridMesh = (model: any) => ({...MESH, load: fakeLoads(model)});

  beforeEach(() => localStorage.clear());

  test('[E103] [R166] [R167] [R169] one simulation panel: the chart above the controls, loads computed on program load', async () => {
    let resolve!: (m: any) => void;
    let options: any;
    mockSimulateGrid.mockImplementation((model: any, stock: any, opts: any) => {
      options = opts;
      return new Promise(r => resolve = () => r(gridMesh(model)));
    });
    const {root, viewer} = await mounted(FLAT_SLOT + '\n(MATERIAL 304 stainless)');
    await runSimulation();
    await runSimulation();
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
    const bar = root.querySelector('#sim-bar') as HTMLElement;
    const controls = root.querySelector('#sim-controls') as HTMLElement;
    const chart = root.querySelector('#load-chart') as HTMLElement;
    const hot = root.querySelector('#load-hot-spots') as HTMLButtonElement;
    const status = root.querySelector('#load-chart-status') as HTMLElement;
    const scrub = root.querySelector('#sim-scrub') as HTMLElement;
    expect(root.querySelector('#sim-load-chart')).toBeNull();  // no Load button: the chart is always there
    expect(root.querySelector('#sim-load')).toBeNull();
    expect(root.querySelector('#load-chart-op')).toBeNull();
    // one panel: chart first, then the controls row: playback buttons, Hot spots, Done, then op/time and status
    expect(bar.children[0]).toBe(chart);
    expect(bar.children[1]).toBe(controls);
    const ids = [...controls.children].map(e => e.id);
    expect(ids).toEqual(['sim-prev-op', 'sim-play', 'sim-next-op', 'sim-speed', 'load-hot-spots', 'sim-reset',
      'sim-scrub', 'sim-info', 'load-chart-status']);
    expect(chart.style.display).toBe('');
    expect(viewer.reservedBottom).toBeGreaterThan(54);
    expect(mockSimulateGrid).toHaveBeenCalledTimes(1);
    expect(options.material.kc).toBe(2.5);
    expect(status.textContent).toBe('Computing load\u2026');
    expect(scrub.style.display).toBe('');  // scrubber until the chart has data
    expect(hot.style.display).toBe('none');
    options.onProgress(0.42);
    expect(status.textContent).toBe('Computing load\u2026 42%');
    resolve(undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(status.textContent).toBe('');
    expect(hot.style.display).toBe('');
    expect(scrub.style.display).toBe('none');  // the chart replaces the scrubber
  });

  test('[R167] 3D: the loads come with the stock simulation, without a second grid run', async () => {
    mockSimulateGrid.mockImplementation((model: any) => Promise.resolve(gridMesh(model)));
    const {root} = await mounted(BALL_SLOT);
    const status = root.querySelector('#load-chart-status') as HTMLElement;
    expect(status.textContent).toBe('Computing load\u2026');  // the 3D simulation is still running
    await runSimulation();
    expect(mockSimulateGrid).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe('');
    expect((root.querySelector('#load-hot-spots') as HTMLElement).style.display).toBe('');
  });

  test('[R167] a stock too large for the grid says so', async () => {
    const {root} = await mounted(FLAT_SLOT.replace('(STOCK L=100 W=50 H=10)', '(STOCK L=3000 W=3000 H=10)'));
    await runSimulation();
    expect((root.querySelector('#load-chart-status') as HTMLElement).textContent).toBe('Load not available: stock too large');
    expect(mockSimulateGrid).not.toHaveBeenCalled();
    expect((root.querySelector('#sim-scrub') as HTMLElement).style.display).toBe('');
    expect((root.querySelector('#load-chart') as HTMLElement).style.display).toBe('none');
  });

  test('[E102] [R166] [R169] the cursor follows playback; tapping or dragging seeks to that move and names its op in the playback bar', async () => {
    mockSimulateGrid.mockImplementation((model: any) => Promise.resolve(gridMesh(model)));
    const {root, display} = await mounted(BALL_SLOT);
    await runSimulation();
    const cursor = root.querySelector('#load-chart-cursor') as HTMLElement;
    const canvas = root.querySelector('#load-chart-canvas') as HTMLCanvasElement;
    const info = root.querySelector('#sim-info') as HTMLElement;
    expect(cursor.style.display).toBe('none');  // playback not active

    const player = display.simPlayer();
    const timeline = player.timeline!;
    player.play();
    player.scrubFraction(0.5);
    expect(cursor.style.display).toBe('');
    expect(parseFloat(cursor.style.left)).toBeCloseTo(player.getState().currentTimeSec / timeline.total * 100, 2);
    player.scrubFraction(0.9);
    expect(parseFloat(cursor.style.left)).toBeCloseTo(90, 1);

    canvas.getBoundingClientRect = () => ({left: 100, width: 200, top: 0, height: 80, right: 300, bottom: 80, x: 100, y: 0, toJSON() {}}) as DOMRect;
    canvas.dispatchEvent(new MouseEvent('pointerdown', {clientX: 110}));  // 5 %: the plunge op
    const plungeMove = moveAtTime(timeline.cumulative, 0.05 * timeline.total);
    expect(player.isPlaying).toBe(false);
    expect(player.getState().load!.moveIndex).toBe(plungeMove);
    expect(info.textContent).toBe(player.program!.operations.find((o: any) => plungeMove >= o.startMove && plungeMove < o.endMove)!.name);
    // dragging to 75 % lands in the slot
    canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 250}));
    const slotMove = moveAtTime(timeline.cumulative, 0.75 * timeline.total);
    expect(player.getState().load!.moveIndex).toBe(slotMove);
    expect(info.textContent).toBe('Slot');
    canvas.dispatchEvent(new MouseEvent('pointerup', {clientX: 250}));
    // hovering only names the op
    canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 101}));
    expect(player.getState().load!.moveIndex).toBe(slotMove);
    expect(info.textContent).not.toBe('Slot');
    // leaving the chart shows the playback op and time again
    canvas.dispatchEvent(new MouseEvent('pointerleave'));
    expect(info.textContent).toContain(' \u00b7 ');
  });

  test('[E100] [R165] the chart\'s Hot spots button lists the hot spots; a row jumps playback to that move', async () => {
    mockSimulateGrid.mockImplementation((model: any) => Promise.resolve(gridMesh(model)));
    const {root, display} = await mounted(BALL_SLOT);
    await runSimulation();
    (root.querySelector('#load-hot-spots') as HTMLButtonElement).click();
    const dialog = [...document.body.children].find(e => e !== root && e.textContent?.includes('Hot spots')) as HTMLElement;
    expect(dialog).toBeDefined();
    const rows = [...dialog.querySelectorAll('button')].filter(b => b.textContent?.startsWith('Line'));
    expect(rows.map(r => r.textContent)).toEqual([
      'Line 10 \u00b7 80 W \u00b7 8000 mm\u00b3/min \u00b7 ae 100% \u00b7 Slot',
      'Line 8 \u00b7 70 W \u00b7 7000 mm\u00b3/min \u00b7 Plunge',
    ]);
    display.simPlayer().play();
    rows[0].click();
    expect(display.isSimulating()).toBe(true);
    expect(display.simPlayer().isPlaying).toBe(false);
    expect(display.simPlayer().getState().load!.power).toBe(80);
    expect([...document.body.children].some(e => e !== root && e.textContent?.includes('Hot spots'))).toBe(false);
  });

  test('[R165] no cutting load: the dialog says so', async () => {
    mockSimulateGrid.mockImplementation((model: any) => {
      const mesh = gridMesh(model);
      mesh.load.power.fill(0);
      return Promise.resolve(mesh);
    });
    const {root} = await mounted(BALL_SLOT);
    await runSimulation();
    (root.querySelector('#load-hot-spots') as HTMLButtonElement).click();
    const dialog = [...document.body.children].find(e => e !== root && e.textContent?.includes('Hot spots')) as HTMLElement;
    expect(dialog.textContent).toContain('No cutting load');
  });
});

describe('in-process starting stock carried over from CAM Post [R54] [R116] [R198]', () => {
  const IN_PROCESS_STOCK = {
    x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10,
    startTop: {x0: 0, y0: 0, cell: 10, nx: 5, ny: 3, z: new Float32Array(15).fill(0)},
    startBottom: {x0: 0, y0: 0, cell: 10, nx: 5, ny: 3, z: new Float32Array(15).fill(-10)},
    startMesh: {
      vert: new Float32Array([0, 0, 0, 40, 0, 0, 40, 20, 0, 0, 20, 0, 0, 0, -10, 40, 0, -10, 40, 20, -10, 0, 20, -10]),
      tri: new Uint32Array([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6]),
    },
  };

  test('[E219] [R54] [R116] [R198] setGcodeFile with startStock drives static simulation and SimPlayer, survives mode toggle, yields to stock edits, restores on Reset, and clears on SD load', async () => {
    const l = load();
    l.display.setGcodeFile(file('/Body_Setup_2.nc', CLEAN), IN_PROCESS_STOCK);
    const root: HTMLElement = l.display.element('preview');
    document.body.appendChild(root);
    const bar: HTMLElement = l.display.toolbar();
    document.body.appendChild(bar);
    await jest.advanceTimersByTimeAsync(20);
    await runSimulation();

    const viewer = mockViewers[mockViewers.length - 1];
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
    expect(mockSimulateStock.mock.calls[0][1]).toBe(IN_PROCESS_STOCK);
    expect(lastStock(viewer)).toBe(IN_PROCESS_STOCK);

    // Live Dexel playback uses the carried-over in-process StockBox (including startMesh)
    l.display.simPlayer().play();
    expect(l.display.simPlayer().simulator!.stock).toBe(IN_PROCESS_STOCK);
    l.display.simPlayer().stop();

    // Toggling simulation mode (2.5D -> 3D) in Settings keeps the in-process stock (background loads used it too)
    mockSimulateGrid.mockClear();
    buttonByTitle(bar, 'Stock and simulation settings').click();
    buttonByText(settingsRows().get('Simulation')!, '3D').click();
    await runSimulation();
    expect(mockSimulateGrid).toHaveBeenCalledTimes(1);
    expect(mockSimulateGrid.mock.calls[0][1]).toBe(IN_PROCESS_STOCK);

    // Manually editing a stock dimension (Thickness) overrides the in-process stock with a plain resolved stock
    settingsRows().get('Thickness (Z)')!.click();
    mockNumpad.last.set('25');
    await runSimulation();
    const editedStock = mockSimulateGrid.mock.calls[mockSimulateGrid.mock.calls.length - 1][1];
    expect(editedStock).not.toBe(IN_PROCESS_STOCK);
    expect(editedStock.startMesh).toBeUndefined();
    expect(editedStock.top - editedStock.bottom).toBeCloseTo(25, 3);

    // Clicking Reset restores the carried-over in-process stock for this posted setup
    buttonByText(settingsDialog()!, 'Reset').click();
    await runSimulation();
    expect(mockSimulateStock.mock.calls[mockSimulateStock.mock.calls.length - 1][1]).toBe(IN_PROCESS_STOCK);

    // Opening a regular SD file clears the in-process stock override completely
    l.display.setGcodeFile(file('/sd-job.nc', CLEAN));
    l.display.showToolPath(new l.bus.Coordinate(0, 0, 0));
    await runSimulation();
    const sdStock = mockSimulateStock.mock.calls[mockSimulateStock.mock.calls.length - 1][1];
    expect(sdStock).not.toBe(IN_PROCESS_STOCK);
    expect(sdStock.startMesh).toBeUndefined();
  });

  test('[E245] [R54] [R48] a posted (STOCK …) corner places the stock exactly and simulates cuts above Z0', async () => {
    // origin at the stock's lower left bottom corner: every cut is above Z0
    const posted = '(STOCK L=40.000 W=20.000 H=10.000 X=0.000 Y=0.000 Z=0.000)\n(TOOL T1 D=6)\nG21 G90\nM3 S10000\n' +
        'G0 X10 Y10 Z15\nG1 Z8 F300\nG1 X30\nG0 Z15\nM5\nM30\n';
    const {viewer, root} = await mounted(posted);
    await runSimulation();
    expect(lastStock(viewer)).toEqual({x0: 0, y0: 0, x1: 40, y1: 20, top: 10, bottom: 0});
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
    expect(status(root).textContent).toBe('');
    // without the corner Z0 is the stock top: nothing is cut, as before
    mockSimulateStock.mockClear();
    const legacy = await mounted(posted.replace(' X=0.000 Y=0.000 Z=0.000', ''), 'legacy.nc');
    await runSimulation();
    expect(lastStock(legacy.viewer)).toBeUndefined();
    expect(mockSimulateStock).not.toHaveBeenCalled();
  });
});
