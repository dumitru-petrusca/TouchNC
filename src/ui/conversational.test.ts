/**
 * Tests for the Manual page (src/ui/conversational.ts): MDI / point ops (Circle, Grid) / milling ops
 * (Face, Circ Pocket, Rect Pocket, Slot), driven through the real DOM in jsdom.
 *
 * Every test reloads the module graph (jest.resetModules) so that the module-level machine/modal/tool
 * state and the event-channel listeners registered by previous pages do not leak between tests.
 */

jest.mock('./conversational/preview3d', () => {
  class ConversationalPreview3D {
    static instances: any[] = [];
    static summary: any = {valid: true, durationText: '~1:00', passes: 2, errors: [], warnings: []};
    root = document.createElement('div');
    setVisible = jest.fn();
    updateToolPosition = jest.fn();
    renderProgram = jest.fn(() => ({...ConversationalPreview3D.summary}));

    constructor() {
      ConversationalPreview3D.instances.push(this);
    }
  }

  return {ConversationalPreview3D};
});

jest.mock('../step/stepViewer3d', () => {
  class StepViewer3D {
    setModel = jest.fn();
    setPartVisible = jest.fn();
    setShowEdges = jest.fn();
    setShowAxes = jest.fn();
    selectFace = jest.fn();
    selectFaces = jest.fn(() => []);
    selectEdges = jest.fn(() => []);
    clearSelection = jest.fn();
    focusSelection = jest.fn();
    capturePngBase64 = jest.fn(() => '');
    setView = jest.fn();
    fit = jest.fn();
    resize = jest.fn();
    dispose = jest.fn();
  }

  return {StepViewer3D};
});

jest.mock('./program', () => ({
  loadGeneratedGCode: jest.fn(),
  runLoadedProgram: jest.fn(),
}));

jest.mock('./tabs', () => ({selectTab: jest.fn()}));

jest.mock('./numpad', () => {
  const actual = jest.requireActual('./numpad');

  class Numpad {
    static last: any;

    constructor(public type: any, public get: () => string, public set: (s: string) => void) {
      Numpad.last = this;
    }
  }

  return {...actual, Numpad};
});

jest.mock('../dialog/confirmdlg', () => {
  class ConfirmDialog {
    static last: any;

    text: string

    // the message is text and elements (the title in bold); keep it as markup to check both
    constructor(content: string | (string | Node)[], public action?: () => void) {
      const div = document.createElement('div');
      div.append(...[content].flat());
      this.text = div.innerHTML;
      ConfirmDialog.last = this;
    }
  }

  return {ConfirmDialog};
});

jest.mock('../dialog/inputdlg', () => {
  class InputDialog {
    static last: any;

    constructor(public title: string, public text: string, public value: string, public action?: (s: string) => void) {
      InputDialog.last = this;
    }
  }

  return {InputDialog};
});

jest.mock('../dialog/alertdlg', () => {
  class AlertDialog {
    static all: any[] = [];

    constructor(public title: string, public content: any) {
      AlertDialog.all.push(this);
    }
  }

  return {AlertDialog};
});

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

// Make this file a module so its top-level names don't clash with other script-style test files.
export {};

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

// ---- jsdom environment stubs

const resizeCallbacks: (() => void)[] = [];

class NoopResizeObserver {
  constructor(cb: () => void) {
    resizeCallbacks.push(cb);
  }

  observe() {
  }

  unobserve() {
  }

  disconnect() {
  }
}

(globalThis as any).ResizeObserver = NoopResizeObserver;

interface Recorder {
  calls: { name: string, args: any[], strokeStyle?: any, fillStyle?: any }[]

  [k: string]: any
}

const contexts = new WeakMap<HTMLCanvasElement, Recorder>();

function makeContext(): Recorder {
  const rec: Recorder = {calls: []};
  return new Proxy(rec, {
    get(target, prop: string) {
      if (prop in target) {
        return target[prop];
      }
      return (...args: any[]) => {
        target.calls.push({name: prop, args, strokeStyle: target.strokeStyle, fillStyle: target.fillStyle});
      };
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  });
}

let previewSize = {w: 400, h: 300};

beforeAll(() => {
  (HTMLCanvasElement.prototype as any).getContext = function (this: HTMLCanvasElement) {
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = makeContext();
      contexts.set(this, ctx);
    }
    return ctx;
  };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {configurable: true, get: () => previewSize.w});
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {configurable: true, get: () => previewSize.h});
});

// ---- module loading

let M: any;
let page: HTMLElement;

function load() {
  jest.resetModules();
  // circular-import order: ui and icons before button
  require('./ui');
  require('./icons');
  require('./button');
  M = {
    conv: require('./conversational'),
    machine: require('../machine/machine'),
    modal: require('../machine/modal'),
    tools: require('../machine/tools'),
    program: require('./program'),
    tabs: require('./tabs'),
    numpad: require('./numpad'),
    confirm: require('../dialog/confirmdlg'),
    input: require('../dialog/inputdlg'),
    alert: require('../dialog/alertdlg'),
    http: require('../http/http'),
    fs: require('../fs/fs'),
    messages: require('../messages/messages'),
    preview: require('./conversational/preview3d'),
    config: require('../config/preferences'),
    bus: require('../events/eventbus'),
  };
}

/** The Manual tab's primary (run button) action: what the top-bar Run button does while Idle. */
let primaryAction: () => any;

function build(): HTMLElement {
  const tabPage = M.conv.manualPage();
  page = tabPage.content;
  primaryAction = tabPage.primaryAction;
  document.body.appendChild(page);
  return page;
}

const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => page.querySelector(`#${id}`) as T;
const flush = () => new Promise(r => setTimeout(r, 0));
const preview3d = () => M.preview.ConversationalPreview3D.instances[M.preview.ConversationalPreview3D.instances.length - 1];
const ctx = (): Recorder => contexts.get(page.querySelector('canvas') as HTMLCanvasElement)!;
const sentCommands = (): string[] => M.http.sendCommandAndGetStatus.mock.calls.map((c: any[]) => c[0]);
const lastOverride = () => primaryAction();
const stored = () => JSON.parse(localStorage.getItem('touchnc.manual')!);

/** Clicks a value button (opening the mocked Numpad) and "types" a value into it. */
function enter(btn: HTMLElement, value: string) {
  M.numpad.Numpad.last = undefined;
  btn.click();
  const np = M.numpad.Numpad.last;
  expect(np).toBeDefined();
  np.set(value);
  return np;
}

/** The inline-labelled value button of a point-op parameter in the setup panel. */
function pointBtn(label: string): HTMLButtonElement {
  const setup = $('manual-setup');
  const btn = Array.from(setup.querySelectorAll('button')).find(b => b.querySelector('.numFieldInlineLabel')?.textContent == label);
  expect(btn).toBeDefined();
  return btn!;
}

/** The value shown on an inline-labelled button (without its label). */
const val = (btn: HTMLElement) => btn.querySelector('.numFieldInlineValue')!.textContent;
/** The label shown on an inline-labelled button. */
const lbl = (btn: HTMLElement) => btn.querySelector('.numFieldInlineLabel')!.textContent;

/** The point circles drawn in the last frame (arc calls with a non-guide radius). */
function drawnPoints() {
  const calls = ctx().calls;
  // only the last frame: after the last fillRect (background)
  const start = calls.map(c => c.name).lastIndexOf('fillRect');
  return calls.slice(start).filter(c => c.name == 'arc').map(c => ({x: c.args[0], y: c.args[1], r: c.args[2]}));
}

function targetIndex(): number {
  const pts = drawnPoints();
  const maxR = Math.max(...pts.map(p => p.r));
  return pts.findIndex(p => p.r == maxR);
}

function setIdle(mpos = '10,5,1') {
  M.machine.processMachineState(`<Idle|MPos:${mpos}|FS:0,0|WCO:0,0,0>`);
}

function setInch(inch: boolean, tool = 0) {
  M.modal.processModal(`[GC:G0 G54 G17 ${inch ? 'G20' : 'G21'} G90 G94 M5 M9 T${tool} F0 S0]`);
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
  previewSize = {w: 400, h: 300};
  load();
  M.preview.ConversationalPreview3D.instances.length = 0;
  M.preview.ConversationalPreview3D.summary = {valid: true, durationText: '~1:00', passes: 2, errors: [], warnings: []};
  M.alert.AlertDialog.all.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  document.body.innerHTML = '';
});

// ------------------------------------------------------------------------------------------------

describe('Manual page: MDI mode and persistence', () => {
  test('starts in MDI mode by default and shows only the MDI panel', () => {
    build();
    expect(page.id).toBe('manual');
    expect($('manual-op-mdi').classList.length).toBeGreaterThan(0);
    expect($('manual-mdi').style.display).toBe('grid');
    expect($('manual-preview').style.display).toBe('none');
    expect($('manual-setup').style.display).toBe('none');
    expect($('conv-setup').style.display).toBe('none');
    expect(preview3d().setVisible).toHaveBeenLastCalledWith(false);
    expect(lastOverride()).toBeUndefined();  // MDI has no run button action
    expect(stored().op).toBe('mdi');
    // all op buttons exist (Measure first in sidebar)
    expect($('manual-ops').firstElementChild!.id).toBe('manual-op-measure');
    for (const name of ['measure', 'mdi', 'circle', 'grid', 'face', 'circ-pocket', 'rect-pocket', 'slot']) {
      expect($(`manual-op-${name}`)).not.toBeNull();
    }
  });

  test('op buttons toggle and the selection is persisted', () => {
    build();
    $('manual-op-grid').click();
    expect(stored().op).toBe('grid');
    expect($('manual-mdi').style.display).toBe('none');
    expect($('manual-preview').style.display).toBe('');
    expect($('manual-setup').style.display).toBe('');
    expect($('conv-setup').style.display).toBe('none');
    expect(page.querySelector('canvas')!.style.display).toBe('');

    $('manual-op-mdi').click();
    expect(stored().op).toBe('mdi');
    expect($('manual-mdi').style.display).toBe('grid');
  });

  test('restores a saved point op on construction', () => {
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'grid', values: {grid: {nx: 2, ny: 2}}, clearance: 7}));
    build();
    expect($('manual-setup').style.display).toBe('');
    expect(val(pointBtn('Count X'))).toBe('2');
    expect(val(pointBtn('Clearance Z'))).toBe('7.00');
    expect(drawnPoints().length).toBe(4);
  });

  test('restores a saved mill op and sub-tab on construction', () => {
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'slot', millSubTab: 'cutting'}));
    build();
    expect($('conv-setup').style.display).toBe('');
    expect($('conv-tab-cut').className).not.toBe($('conv-tab-geom').className);
    expect($('conv-param-toolDia')).not.toBeNull();
    expect($('conv-param-rampAngle')).not.toBeNull();
  });

  test('falls back to defaults on corrupt or unknown storage', () => {
    localStorage.setItem('touchnc.manual', '{not json');
    build();
    expect(stored()).toEqual({
      op: 'mdi', values: {}, millValues: {}, millSubTab: 'geometry', clearance: 5, centerTipDia: 2.54, centerMode: 'id', centerZOffset: 0,
    });

    load();
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'bogus', clearance: 'x', millSubTab: 'weird'}));
    build();
    expect(stored().op).toBe('mdi');
    expect(stored().clearance).toBe(5);
    expect(stored().millSubTab).toBe('geometry');
  });
});

// ------------------------------------------------------------------------------------------------

describe('Manual page: point ops (Circle, Grid)', () => {
  test('Circle shows its parameters with formatted values and draws the guide + points', () => {
    setIdle();
    build();
    $('manual-op-circle').click();

    expect(val(pointBtn('Centre X'))).toBe('0.00');
    expect(val(pointBtn('Diameter'))).toBe('50.00');
    expect(val(pointBtn('Holes'))).toBe('6');
    expect(val(pointBtn('Start angle'))).toBe('90\u00b0');
    expect(val(pointBtn('Clearance Z'))).toBe('5.00');
    expect($('manual-go').disabled).toBe(false);

    const arcs = drawnPoints();
    // guide circle + 6 points
    expect(arcs.length).toBe(7);
    const labels = ctx().calls.filter(c => c.name == 'fillText').map(c => c.args[0]);
    expect(labels).toEqual(expect.arrayContaining(['1', '2', '6']));
  });

  test('editing parameters through the numpad updates values, clamps, rounds counts and persists', () => {
    build();
    $('manual-op-circle').click();

    const np = enter(pointBtn('Holes'), '4.6');
    expect(np.type).toBe(M.numpad.NumpadType.INTEGER);
    expect(val(pointBtn('Holes'))).toBe('5');
    expect(stored().values.circle.count).toBe(5);

    enter(pointBtn('Holes'), '1000');
    expect(val(pointBtn('Holes'))).toBe('360');

    const dia = enter(pointBtn('Diameter'), '-5');
    expect(dia.type).toBe(M.numpad.NumpadType.FLOAT);
    expect(val(pointBtn('Diameter'))).toBe('0.00');

    // getter shows the current raw value
    pointBtn('Span').click();
    expect(M.numpad.Numpad.last.get()).toBe('360');

    // non-numeric input is ignored
    enter(pointBtn('Centre X'), 'abc');
    expect(val(pointBtn('Centre X'))).toBe('0.00');

    enter(pointBtn('Clearance Z'), '12.5');
    expect(val(pointBtn('Clearance Z'))).toBe('12.50');
    expect(stored().clearance).toBe(12.5);
    pointBtn('Clearance Z').click();
    expect(M.numpad.Numpad.last.get()).toBe('12.5');
  });

  test('values are shown in inches with 3 decimals in G20 mode', () => {
    setInch(true);
    build();
    $('manual-op-grid').click();
    expect(val(pointBtn('Spacing X'))).toBe('20.000');
    expect(val(pointBtn('Clearance Z'))).toBe('5.000');
    setInch(false);
    expect(val(pointBtn('Spacing X'))).toBe('20.00');
  });

  test('Next lifts to clearance, moves to the target and advances to the next undone point', async () => {
    setIdle('10,5,1');
    build();
    $('manual-op-grid').click();
    expect(targetIndex()).toBe(0);

    $('manual-go').click();
    await flush();
    expect(sentCommands()).toEqual(['G90 G0 Z5.000', 'G0 X0.000 Y0.000']);
    expect(targetIndex()).toBe(1);

    // already above clearance: no lift, single absolute move
    M.http.sendCommandAndGetStatus.mockClear();
    setIdle('0,0,10');
    $('manual-go').click();
    await flush();
    expect(sentCommands()).toEqual(['G90 G0 X20.000 Y0.000']);
    expect(targetIndex()).toBe(2);
  });

  test('Next wraps around and restarts after all points are done', async () => {
    setIdle('0,0,10');
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'grid', values: {grid: {nx: 2, ny: 1}}}));
    build();
    expect(drawnPoints().length).toBe(2);

    $('manual-go').click();
    await flush();
    expect(targetIndex()).toBe(1);
    $('manual-go').click();
    await flush();
    // all done: stays at last (nextUndone returns i)
    expect(targetIndex()).toBe(1);
    // done points are filled with the muted colour
    const fills = ctx().calls.filter(c => c.name == 'fill').length;
    expect(fills).toBeGreaterThan(0);

    M.http.sendCommandAndGetStatus.mockClear();
    $('manual-go').click();  // clears done set and starts over
    await flush();
    expect(sentCommands()).toEqual(['G90 G0 X20.000 Y0.000']);
    expect(targetIndex()).toBe(0);
  });

  test('Next is disabled and does nothing when the machine is not idle', async () => {
    M.machine.processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
    build();
    $('manual-op-grid').click();
    expect($('manual-go').disabled).toBe(true);
    // even forcing the handler
    ($('manual-go').onclick as any)(new MouseEvent('click'));
    await flush();
    expect(M.http.sendCommandAndGetStatus).not.toHaveBeenCalled();

    // becoming idle enables it (state channel -> refreshLive)
    setIdle();
    expect($('manual-go').disabled).toBe(false);
  });

  test('tapping near a point selects it; tapping empty space does nothing', () => {
    setIdle();
    build();
    $('manual-op-grid').click();
    const canvas = page.querySelector('canvas')! as any;
    const pts = drawnPoints();
    expect(pts.length).toBe(6);

    canvas.onpointerup({clientX: pts[4].x + 2, clientY: pts[4].y - 2});
    expect(targetIndex()).toBe(4);

    canvas.onpointerup({clientX: -1000, clientY: -1000});
    expect(targetIndex()).toBe(4);
  });

  test('draw handles off-screen machine position (edge arrow), zero size, theme change and resize', () => {
    setIdle('5000,5000,0');
    build();
    $('manual-op-circle').click();
    // machine far off canvas: drawn as a closed arrow
    expect(ctx().calls.some(c => c.name == 'closePath')).toBe(true);

    // zero-size holder: draw bails out (no new frame)
    previewSize = {w: 0, h: 0};
    const n = ctx().calls.length;
    M.bus.themeChannel.sendEvent('Light');
    expect(ctx().calls.length).toBe(n);

    previewSize = {w: 500, h: 400};
    M.bus.themeChannel.sendEvent('Light');
    expect(ctx().calls.length).toBeGreaterThan(n);
    expect(page.querySelector('canvas')!.width).toBe(500);
  });

  test('resizing the preview redraws only in point mode', () => {
    setIdle();
    build();
    const onResize = resizeCallbacks[resizeCallbacks.length - 1];
    onResize();  // MDI mode: nothing drawn
    expect(ctx()).toBeUndefined();
    $('manual-op-grid').click();
    const n = ctx().calls.length;
    previewSize = {w: 600, h: 300};
    onResize();
    expect(ctx().calls.length).toBeGreaterThan(n);
    expect(page.querySelector('canvas')!.width).toBe(600);
  });

  test('X0 Y0 label is drawn when the origin is far from all points', () => {
    setIdle('0,0,0');
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'grid', values: {grid: {sx: 100, sy: 100}}}));
    build();
    const labels = ctx().calls.filter(c => c.name == 'fillText').map(c => c.args[0]);
    expect(labels).toContain('X0 Y0');
  });

  test('units and tools changes refresh the point setup', () => {
    build();
    $('manual-op-circle').click();
    expect(val(pointBtn('Diameter'))).toBe('50.00');
    setInch(true);  // unit channel -> onUnitsOrToolsChanged -> changedPoint
    expect(val(pointBtn('Diameter'))).toBe('50.000');
    M.tools.processTools('[TOOLS:2,3mm drill,0]');  // toolTableChannel
    expect(val(pointBtn('Diameter'))).toBe('50.000');
  });

  test('a single-point grid falls back to the default point radius', () => {
    localStorage.setItem('touchnc.manual', JSON.stringify({op: 'grid', values: {grid: {nx: 1, ny: 1}}}));
    setIdle('0,0,0');
    build();
    expect(drawnPoints().length).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------

describe('Manual page: milling ops', () => {
  test('Face: geometry tab shows origin choice, XY row with Here, fields and cutting summary', () => {
    setIdle();
    build();
    $('manual-op-face').click();

    expect($('conv-setup').style.display).toBe('');
    expect($('manual-setup').style.display).toBe('none');
    expect(page.querySelector('canvas')!.style.display).toBe('none');
    expect(preview3d().setVisible).toHaveBeenLastCalledWith(true);
    expect(stored().op).toBe('face');

    expect($('conv-choice-origin-0').textContent).toBe('Corner');
    expect($('conv-choice-origin-1').textContent).toBe('Center');
    expect(val($('conv-param-x'))).toBe('0.00');
    expect(val($('conv-param-width'))).toBe('60.00');
    expect($('conv-here')).not.toBeNull();
    const summary = $('conv-cut-summary').textContent!;
    expect(summary).toContain('\u00d86.35 mm');
    expect(summary).toContain('12000 RPM');
    expect(summary).toContain('F800');
    expect(summary).toContain('Zig-Zag');

    const r = preview3d().renderProgram;
    expect(r).toHaveBeenCalled();
    const [title, subtitle, result, , forceFit] = r.mock.calls[r.mock.calls.length - 1];
    expect(title).toBe('Facing');
    expect(subtitle).toBe('60.00 \u00d7 40.00 \u00d7 1.00 mm \u00b7 \u00d86.35');
    expect(result.gcode).toContain('G');
    expect(forceFit).toBe(true);

    // action buttons enabled; the tab's run button action offered
    expect($('conv-run').disabled).toBe(false);
    expect($('conv-program').disabled).toBe(false);
    expect($('conv-save').disabled).toBe(false);
    const ov = lastOverride();
    expect(ov.enabled).toBe(true);
    expect(ov.label).toBe('Run');
  });

  test('choice buttons, Here and numeric fields update values (with clamping) and re-render', () => {
    setIdle('12.3456,-7.5,0');
    build();
    $('manual-op-face').click();

    $('conv-choice-origin-1').click();
    expect(stored().millValues.face.origin).toBe(1);

    $('conv-here').click();
    expect(stored().millValues.face.x).toBe(12.346);
    expect(stored().millValues.face.y).toBe(-7.5);
    expect(val($('conv-param-x'))).toBe('12.35');

    enter($('conv-param-width'), '5000');
    expect(stored().millValues.face.width).toBe(2000);
    $('conv-param-width').click();
    expect(M.numpad.Numpad.last.get()).toBe('2000');

    const r = preview3d().renderProgram;
    expect(r.mock.calls[r.mock.calls.length - 1][4]).toBe(false);
  });

  test('cutting tab: feed / rpm / percent / angle fields, sub-tab switching via summary chip', () => {
    build();
    $('manual-op-circ-pocket').click();
    $('conv-cut-summary').click();
    expect(stored().millSubTab).toBe('cutting');
    expect($('conv-param-cx')).toBeNull();

    expect(val($('conv-param-feed'))).toBe('800');
    expect(val($('conv-param-stepover'))).toBe('45%');
    expect(val($('conv-param-rampAngle'))).toBe('3\u00b0');
    expect(val($('conv-param-rpm'))).toBe('12000');
    expect($('conv-choice-cutDir-0').textContent).toBe('Climb');
    // no tool info -> plain Tool Ø cell, no "Use T" button
    expect($('conv-from-tool')).toBeNull();

    const rpm = enter($('conv-param-rpm'), '9999.6');
    expect(rpm.type).toBe(M.numpad.NumpadType.INTEGER);
    expect(stored().millValues['circ-pocket'].rpm).toBe(10000);

    enter($('conv-param-feed'), '1234');
    expect(stored().millValues['circ-pocket'].feed).toBe(1234);
    $('conv-param-feed').click();
    expect(M.numpad.Numpad.last.get()).toBe('1234');

    $('conv-param-rampAngle').click();
    expect(M.numpad.Numpad.last.get()).toBe('3');

    $('conv-choice-cutDir-1').click();
    $('conv-tab-geom').click();
    expect(stored().millSubTab).toBe('geometry');
    expect($('conv-cut-summary').textContent).toContain('Conv');
    expect($('conv-cut-summary').textContent).toContain('F1234');

    $('conv-tab-cut').click();
    expect($('conv-param-cx')).toBeNull();
  });

  test('inch mode converts lengths and feeds for display and entry', () => {
    setInch(true);
    build();
    $('manual-op-rect-pocket').click();
    expect(val($('conv-param-width'))).toBe((50 / 25.4).toFixed(3));
    $('conv-param-width').click();
    expect(M.numpad.Numpad.last.get()).toBe('' + Number((50 / 25.4).toFixed(3)));
    enter($('conv-param-width'), '2');
    expect(stored().millValues['rect-pocket'].width).toBeCloseTo(50.8);

    expect($('conv-cut-summary').textContent).toContain(' in');
    expect($('conv-cut-summary').textContent).toContain(`F${(800 / 25.4).toFixed(1)}`);
    expect($('conv-cut-summary').textContent).toContain('Climb');

    $('conv-tab-cut').click();
    expect(val($('conv-param-feed'))).toBe((800 / 25.4).toFixed(1));
    $('conv-param-feed').click();
    expect(M.numpad.Numpad.last.get()).toBe('' + Number((800 / 25.4).toFixed(1)));
    enter($('conv-param-feed'), '10');
    expect(stored().millValues['rect-pocket'].feed).toBeCloseTo(254);
    // labels have unit suffixes
    expect($('conv-fields').textContent).toContain('Feed (ipm)');
    expect(lbl($('conv-param-toolDia'))).toBe('Tool \u00d8');  // lengths are in the nav bar's units

    const r = preview3d().renderProgram;
    const subtitle = r.mock.calls[r.mock.calls.length - 1][1];
    expect(subtitle).toContain(' in \u00b7 \u00d8');
  });

  test('feature subtitles for circular pocket and slot (with angle)', () => {
    build();
    $('manual-op-circ-pocket').click();
    const r = preview3d().renderProgram;
    expect(r.mock.calls[r.mock.calls.length - 1][1]).toBe('\u00d830.00 \u00d7 5.00 mm \u00b7 Tool \u00d86.35');
    expect($('conv-param-cx')).not.toBeNull();
    expect($('conv-param-cy')).not.toBeNull();

    $('manual-op-slot').click();
    expect(r.mock.calls[r.mock.calls.length - 1][1]).toBe('40.00 \u00d7 10.00 \u00d7 5.00 mm');
    enter($('conv-param-angle'), '30');
    expect(r.mock.calls[r.mock.calls.length - 1][1]).toBe('40.00 \u00d7 10.00 \u00d7 5.00 mm @ 30\u00b0');
    expect(val($('conv-param-angle'))).toBe('30\u00b0');
  });

  test('active tool diameter: adopted on first visit and offered as "Use T<n>"', () => {
    load();
    M.tools.processTools('[TOOLS:2,6mm flat end mill,0]');
    setInch(false, 2);
    build();
    $('manual-op-face').click();
    expect(stored().millValues.face.toolDia).toBe(6);
    expect($('conv-cut-summary').textContent).toContain('\u00d86.00 mm');

    $('conv-tab-cut').click();
    const useBtn = $('conv-from-tool');
    expect(val(useBtn)).toBe('Use T2 (\u00d86.00)');
    expect($('conv-fields').textContent).toContain('6mm flat end mill');

    enter($('conv-param-toolDia'), '3');
    expect(stored().millValues.face.toolDia).toBe(3);
    $('conv-from-tool').click();
    expect(stored().millValues.face.toolDia).toBe(6);

    // a customized op is not overwritten on re-visit
    enter($('conv-param-toolDia'), '4');
    $('manual-op-slot').click();
    $('manual-op-face').click();
    expect(stored().millValues.face.toolDia).toBe(4);

    // tool change rebuilds the setup (tool channel)
    M.tools.processTools('[TOOLS:3,1/4 end mill,0]');
    setInch(false, 3);
    expect(val($('conv-from-tool'))).toBe('Use T3 (\u00d86.35)');
    expect($('conv-from-tool').title).toBe('Set Tool \u00d8 from 1/4 end mill');
  });

  test('preview tool number uses the active tool, or T1 when none', () => {
    build();
    $('manual-op-face').click();
    const r = preview3d().renderProgram;
    expect(r.mock.calls[r.mock.calls.length - 1][2].gcode).toMatch(/T1\b/);
    setInch(false, 5);
    expect(r.mock.calls[r.mock.calls.length - 1][2].gcode).toMatch(/T5\b/);
  });

  test('live position/state updates move the 3D tool and disable Run/Program when not idle', () => {
    setIdle();
    build();
    $('manual-op-face').click();
    preview3d().updateToolPosition.mockClear();
    M.machine.processMachineState('<Run|MPos:1,2,3|FS:100,0|WCO:0,0,0>');
    expect(preview3d().updateToolPosition).toHaveBeenCalled();
    const pos = preview3d().updateToolPosition.mock.calls.at(-1)[0];
    expect([pos.x, pos.y, pos.z]).toEqual([1, 2, 3]);
    expect($('conv-run').disabled).toBe(true);
    expect($('conv-program').disabled).toBe(true);
    expect($('conv-save').disabled).toBe(false);
  });

  test('invalid preview disables actions and the override', () => {
    M.preview.ConversationalPreview3D.summary = {valid: false, durationText: '', passes: 0, errors: ['bad'], warnings: []};
    setIdle();
    build();
    $('manual-op-face').click();
    expect($('conv-run').disabled).toBe(true);
    expect($('conv-program').disabled).toBe(true);
    expect($('conv-save').disabled).toBe(true);
    expect(lastOverride().enabled).toBe(false);

    // guards in handlers
    lastOverride().run();
    ($('conv-program').onclick as any)(new MouseEvent('click'));
    ($('conv-save').onclick as any)(new MouseEvent('click'));
    expect(M.confirm.ConfirmDialog.last).toBeUndefined();
    expect(M.input.InputDialog.last).toBeUndefined();
  });

  test('leaving mill mode clears the run button action, and says so', () => {
    build();
    const changed = jest.fn();
    M.bus.primaryActionChannel.register(changed);
    $('manual-op-face').click();
    expect(lastOverride()).toBeDefined();
    expect(changed).toHaveBeenCalled();
    changed.mockClear();
    $('manual-op-circle').click();
    expect(lastOverride()).toBeUndefined();
    expect(changed).toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------

describe('Manual page: Run / Program / Save', () => {
  function uploadSpy(result: Promise<string> | (() => Promise<string>)) {
    return jest.spyOn(M.fs.FS.prototype, 'uploadTextFile').mockImplementation(() =>
        typeof result == 'function' ? result() : result);
  }

  test('[R360] [M91] conversational Run is disabled with the reason and refuses while E-Stop is active', () => {
    setIdle();
    build();
    $('manual-op-face').click();
    expect($('conv-run').disabled).toBe(false);
    const spy = uploadSpy(Promise.resolve('/_conv.nc'));
    M.machine.processMachineState('<Idle|MPos:10,5,1|FS:0,0|WCO:0,0,0|Pn:E>');
    expect($('conv-run').disabled).toBe(true);
    expect($('conv-run').title).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
    lastOverride().run();  // the nav bar Run button's action
    expect(M.confirm.ConfirmDialog.last).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    setIdle();
    expect($('conv-run').disabled).toBe(false);
    expect($('conv-run').title).toBe('Upload to SD, open in Program tab, and run');
  });

  test('Run asks for confirmation, uploads /_conv.nc, opens the Program tab, loads and runs', async () => {
    setIdle();
    build();
    $('manual-op-face').click();
    let resolve!: (p: string) => void;
    const spy = uploadSpy(() => new Promise<string>(r => resolve = r));

    $('conv-run').click();
    const dlg = M.confirm.ConfirmDialog.last;
    expect(dlg.text).toContain('Run <b>Facing</b>?');
    expect(dlg.text).toContain('12000 RPM');
    expect(dlg.text).toContain('mm/m');
    expect(dlg.text).toContain('~1:00');
    expect(spy).not.toHaveBeenCalled();

    dlg.action();
    expect(spy).toHaveBeenCalledTimes(1);
    const [name, gcode, dir] = spy.mock.calls[0] as any[];
    expect(name).toBe('_conv.nc');
    expect(dir).toBe('/');
    expect(gcode).toBe(preview3d().renderProgram.mock.calls.at(-1)[2].gcode);
    // busy while uploading
    expect($('conv-run').disabled).toBe(true);
    expect($('conv-save').disabled).toBe(true);
    expect(lastOverride().enabled).toBe(false);
    // re-entrant clicks are ignored while uploading
    M.confirm.ConfirmDialog.last = undefined;
    ($('conv-run').onclick as any)(new MouseEvent('click'));
    expect(M.confirm.ConfirmDialog.last).toBeUndefined();

    resolve('/_conv.nc');
    await flush();
    expect(M.tabs.selectTab).toHaveBeenCalledWith(M.config.TAB_PROGRAM);
    expect(M.program.loadGeneratedGCode).toHaveBeenCalledWith('/_conv.nc', gcode);
    expect(M.program.runLoadedProgram).toHaveBeenCalled();
    expect($('conv-run').disabled).toBe(false);
  });

  test('the top-bar override run() triggers the same Run confirmation', () => {
    setIdle();
    build();
    $('manual-op-slot').click();
    lastOverride().run();
    expect(M.confirm.ConfirmDialog.last.text).toContain('Run <b>Slot</b>?');
  });

  test('Run does nothing when the machine is not idle', () => {
    M.machine.processMachineState('<Hold:0|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    build();
    $('manual-op-face').click();
    lastOverride().run();
    expect(M.confirm.ConfirmDialog.last).toBeUndefined();
  });

  test('Run upload failure shows an alert and does not run', async () => {
    setIdle();
    build();
    $('manual-op-face').click();
    uploadSpy(Promise.reject('SD missing'));
    $('conv-run').click();
    M.confirm.ConfirmDialog.last.action();
    await flush();
    expect(M.alert.AlertDialog.all.length).toBe(1);
    expect(M.alert.AlertDialog.all[0].title).toBe('Failed to upload program');
    expect(M.alert.AlertDialog.all[0].content).toContain('/_conv.nc');
    expect(M.alert.AlertDialog.all[0].content).toContain('SD missing');
    expect(M.program.runLoadedProgram).not.toHaveBeenCalled();
    expect($('conv-run').disabled).toBe(false);
  });

  test('Program uploads and loads without running', async () => {
    setIdle();
    build();
    $('manual-op-circ-pocket').click();
    const spy = uploadSpy(Promise.resolve('/_conv.nc'));
    const info = jest.spyOn(M.messages.messages, 'info').mockImplementation(() => undefined);
    $('conv-program').click();
    expect(spy).toHaveBeenCalledWith('_conv.nc', expect.any(String), '/');
    await flush();
    expect(M.tabs.selectTab).toHaveBeenCalledWith(M.config.TAB_PROGRAM);
    expect(M.program.loadGeneratedGCode).toHaveBeenCalledWith('/_conv.nc', expect.any(String));
    expect(M.program.runLoadedProgram).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('Loaded Circular Pocket into Program (/_conv.nc)');
  });

  test('Program upload failure shows an alert', async () => {
    setIdle();
    build();
    $('manual-op-face').click();
    uploadSpy(Promise.reject('nope'));
    $('conv-program').click();
    await flush();
    expect(M.alert.AlertDialog.all[0].title).toBe('Failed to upload program');
    expect(M.tabs.selectTab).not.toHaveBeenCalled();
  });

  test('Program does nothing when not idle', () => {
    M.machine.processMachineState('<Run|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    build();
    $('manual-op-face').click();
    const spy = uploadSpy(Promise.resolve('/x'));
    ($('conv-program').onclick as any)(new MouseEvent('click'));
    expect(spy).not.toHaveBeenCalled();
  });

  test.each([
    ['face', 'face_60x40.nc'],
    ['circ-pocket', 'pocket_d30.nc'],
    ['rect-pocket', 'pocket_50x30.nc'],
    ['slot', 'slot_40x10.nc'],
  ])('Save suggests a default file name for %s', (op, expected) => {
    build();
    $(`manual-op-${op}`).click();
    $('conv-save').click();
    expect(M.input.InputDialog.last.title).toBe('Save to SD card');
    expect(M.input.InputDialog.last.value).toBe(expected);
  });

  test('Save default name in inches uses underscores for decimals', () => {
    setInch(true);
    build();
    $('manual-op-face').click();
    $('conv-save').click();
    expect(M.input.InputDialog.last.value).toBe('face_2_36x1_57.nc');
  });

  test('Save sanitizes the file name, appends .nc when needed and uploads', async () => {
    build();
    $('manual-op-face').click();
    const spy = uploadSpy(Promise.resolve('/my_part.nc'));
    const info = jest.spyOn(M.messages.messages, 'info').mockImplementation(() => undefined);

    $('conv-save').click();
    M.input.InputDialog.last.action('  my/part:1?  ');
    expect(spy).toHaveBeenLastCalledWith('my_part_1_.nc', expect.any(String), '/');
    await flush();
    expect(info).toHaveBeenCalledWith('Saved /my_part.nc to SD card');

    $('conv-save').click();
    M.input.InputDialog.last.action('job.GCODE');
    expect(spy).toHaveBeenLastCalledWith('job.GCODE', expect.any(String), '/');
    await flush();

    // blank name: nothing uploaded
    spy.mockClear();
    $('conv-save').click();
    M.input.InputDialog.last.action('   ');
    expect(spy).not.toHaveBeenCalled();
  });

  test('Save failure shows an alert', async () => {
    build();
    $('manual-op-face').click();
    uploadSpy(Promise.reject('full'));
    $('conv-save').click();
    M.input.InputDialog.last.action('x');
    await flush();
    expect(M.alert.AlertDialog.all[0].title).toBe('Failed to save file');
    expect(M.alert.AlertDialog.all[0].content).toBe('Could not save /x.nc to SD card: full');
  });

  test('Save works even when the machine is not idle', () => {
    M.machine.processMachineState('<Run|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    build();
    $('manual-op-face').click();
    expect($('conv-save').disabled).toBe(false);
    $('conv-save').click();
    expect(M.input.InputDialog.last).toBeDefined();
  });
});
