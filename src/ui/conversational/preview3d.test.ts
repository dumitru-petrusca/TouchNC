/**
 * Tests for the Manual page's live 3D preview of conversational milling operations (preview3d.ts),
 * with a fake 3D viewer and a fake stock simulation.
 */

const mockViewers: any[] = [];
let mockViewerError: any = undefined;
const mockSimulateStock = jest.fn();
const mockRates: Record<string, number> = {};

jest.mock('../../toolpath/viewer3d', () => {
  class Viewer3D {
    visibility = {paths: true, rapids: false, stock: true};
    setModel = jest.fn();
    setStock = jest.fn();
    fit = jest.fn();
    setView = jest.fn();
    setToolPosition = jest.fn();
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

jest.mock('../../toolpath/stockSim', () => ({simulateStock: (...a: any[]) => mockSimulateStock(...a)}));

jest.mock('../../config/machinesettings', () => ({
  machineSettings: {
    get: (path: string) => path in mockRates ? {getValue: () => mockRates[path]} : undefined,
  },
}));

import '../ui';  // before ../button (circular imports)
import {Coordinate} from '../../events/eventbus';
import * as gcodeModel from '../../toolpath/gcodeModel';
import {MillProgramResult, slotOp, withMillDefaults, circPocketOp} from './millOps';
import {ConversationalPreview3D} from './preview3d';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const MESH = {
  positions: new Float32Array(9), colors: new Float32Array(9), legend: [], volume: 1, removedVolume: 1,
  levels: 1, warnings: [], millis: 5,
};
const POS = new Coordinate(1, 2, 30);

function slot(overrides: Record<string, number> = {}): MillProgramResult {
  return slotOp.generate({...withMillDefaults(slotOp, {}), ...overrides}, {inches: false, toolNumber: 2});
}

function parts(p: ConversationalPreview3D) {
  const [holder, info, toolbar] = [...p.root.children] as HTMLElement[];
  const [title, meta, alert] = [...info.children] as HTMLElement[];
  return {holder, info, toolbar, title, meta, alert};
}

const buttonByTitle = (parent: ParentNode, title: string) =>
    [...parent.querySelectorAll('button')].find(b => b.title == title) as HTMLButtonElement;
const isToggled = (b: HTMLElement) => b.classList.contains('btnOn');  // setToggled() in ui/commonStyles

/** A preview attached to the document (the viewer is created only for attached previews). */
function attached() {
  const p = new ConversationalPreview3D();
  document.body.appendChild(p.root);
  return p;
}

let warnSpy: jest.SpyInstance, logSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.replaceChildren();
  mockViewers.length = 0;
  mockViewerError = undefined;
  for (const k of Object.keys(mockRates)) {
    delete mockRates[k];
  }
  mockSimulateStock.mockReset().mockImplementation(() => Promise.resolve({...MESH}));
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

describe('ConversationalPreview3D', () => {
  test('starts hidden with an overlay and a toolbar', () => {
    const p = new ConversationalPreview3D();
    expect(p.root.id).toBe('conv-preview-3d');
    expect(p.root.style.display).toBe('none');
    const {toolbar, alert} = parts(p);
    expect(alert.style.display).toBe('none');
    expect([...toolbar.querySelectorAll('button')].map(b => b.title)).toEqual(
        ['Top view', 'Isometric view', 'Zoom to fit', 'Show toolpaths', 'Show rapid moves', 'Show simulated stock']);
  });

  test('renders a valid program: summary, viewer contents and a debounced simulation', async () => {
    const p = attached();
    const result = slot();
    const summary = p.renderProgram('Slot', '40 x 10 mm', result, POS);
    expect(summary.valid).toBe(true);
    expect(summary.errors).toEqual([]);
    expect(summary.passes).toBe(result.passes);
    expect(summary.durationText).toMatch(/^~\d+:\d\d$/);
    const {title, meta, alert} = parts(p);
    expect(title.textContent).toBe('Slot');
    expect(meta.textContent).toBe(`40 x 10 mm \u00b7 ${result.passes} passes \u00b7 ${summary.durationText}`);
    expect(alert.style.display).toBe('none');

    expect(mockViewers).toHaveLength(1);
    const viewer = mockViewers[0];
    expect(viewer.holder).toBe(parts(p).holder);
    const model = viewer.setModel.mock.calls[0][0];
    expect(model.moves.length).toBeGreaterThan(0);
    expect(viewer.setStock).toHaveBeenCalledWith(result.stock, undefined);
    expect(viewer.fit).toHaveBeenCalledTimes(1);
    expect(viewer.setView).not.toHaveBeenCalled();
    expect(viewer.setToolPosition).toHaveBeenCalledWith(1, 2, 30, expect.objectContaining({diameter: model.tools[0].diameter}));

    await jest.advanceTimersByTimeAsync(80);
    expect(mockSimulateStock).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(20);
    expect(mockSimulateStock).toHaveBeenCalledWith(model, result.stock);
    expect(viewer.setStock).toHaveBeenLastCalledWith(result.stock, expect.objectContaining({millis: 5}));
  });

  test('rendering again within the debounce time simulates only the latest program', async () => {
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS);
    await jest.advanceTimersByTimeAsync(50);
    const second = slot({length: 60});
    p.renderProgram('Slot', 'b', second, POS);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockSimulateStock).toHaveBeenCalledTimes(1);
    expect(mockSimulateStock.mock.calls[0][1]).toBe(second.stock);
    // the viewer is reused
    expect(mockViewers).toHaveLength(1);
  });

  test('a simulation finishing after a newer render is dropped', async () => {
    let resolve!: (m: any) => void;
    mockSimulateStock.mockImplementationOnce(() => new Promise(r => resolve = r));
    const p = attached();
    const first = slot();
    p.renderProgram('Slot', 'a', first, POS);
    await jest.advanceTimersByTimeAsync(100);
    p.renderProgram('Slot', 'b', slot({width: 12}), POS);
    resolve({...MESH});
    await jest.advanceTimersByTimeAsync(1);
    const viewer = mockViewers[0];
    expect(viewer.setStock).not.toHaveBeenCalledWith(first.stock, expect.objectContaining({millis: 5}));
  });

  test('a failed simulation is logged', async () => {
    mockSimulateStock.mockImplementation(() => Promise.reject(new Error('wasm')));
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS);
    await jest.advanceTimersByTimeAsync(100);
    expect(warnSpy).toHaveBeenCalledWith('Conversational stock simulation:', expect.any(Error));
  });

  test('forceFit shows the isometric view instead of re-fitting', () => {
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS, true);
    expect(mockViewers[0].setView).toHaveBeenCalledWith('iso');
    expect(mockViewers[0].fit).not.toHaveBeenCalled();
  });

  test('a single pass is "1 pass"', () => {
    const p = attached();
    const result = slot({depth: 1, stepdown: 2, finish: 0});
    expect(result.passes).toBe(1);
    p.renderProgram('Slot', 's', result, POS);
    expect(parts(p).meta.textContent).toContain('\u00b7 1 pass \u00b7');
  });

  test('parameter errors: invalid summary, an error alert, and the stock without toolpaths', () => {
    const p = attached();
    const result = {...slot(), errors: ['Tool is wider than the slot', 'second']};
    const summary = p.renderProgram('Slot', 'sub', result, POS);
    expect(summary).toEqual({valid: false, durationText: '', passes: 0, errors: result.errors, warnings: []});
    const {meta, alert} = parts(p);
    expect(meta.textContent).toBe('sub');
    expect(alert.textContent).toBe('Tool is wider than the slot');
    expect(alert.style.display).toBe('');
    expect(alert.classList.contains('convPreviewAlertErr')).toBe(true);
    expect(alert.classList.contains('convPreviewAlertWarn')).toBe(false);
    const viewer = mockViewers[0];
    expect(viewer.setModel).toHaveBeenCalledWith(undefined);
    expect(viewer.setStock).toHaveBeenCalledWith(result.stock, undefined);
    expect(viewer.fit).toHaveBeenCalled();
  });

  test('an empty program without errors is "Invalid parameters"', () => {
    const p = new ConversationalPreview3D();  // not attached: no viewer
    const summary = p.renderProgram('Slot', 'sub', {...slot(), gcode: ''}, POS);
    expect(summary.valid).toBe(false);
    expect(parts(p).alert.textContent).toBe('Invalid parameters');
    expect(mockViewers).toHaveLength(0);
  });

  test('a program that cannot be read is reported', () => {
    const spy = jest.spyOn(gcodeModel, 'buildModel').mockImplementation(() => {
      throw new Error('parse');
    });
    try {
      const p = attached();
      const summary = p.renderProgram('Slot', 'sub', slot(), POS);
      expect(summary).toEqual({
        valid: false, durationText: '', passes: 0, errors: ['Cannot build toolpath: Error: parse'], warnings: [],
      });
      expect(parts(p).alert.textContent).toBe('Cannot build toolpath: Error: parse');
      expect(parts(p).meta.textContent).toBe('sub');
    } finally {
      spy.mockRestore();
    }
  });

  test('validation errors make the program invalid and show the first one', () => {
    const p = attached();
    const result = slot();
    const gcode = result.gcode.replace(/^M[34]\b.*$/m, '');  // no spindle start
    const summary = p.renderProgram('Slot', 'sub', {...result, gcode}, POS);
    expect(summary.valid).toBe(false);
    expect(summary.errors).toContain('Cutting with the spindle off');
    const {alert} = parts(p);
    expect(alert.textContent).toBe(summary.errors[0]);
    expect(alert.classList.contains('convPreviewAlertErr')).toBe(true);
    // still drawn
    expect(mockViewers[0].setModel).toHaveBeenCalledWith(expect.objectContaining({moves: expect.any(Array)}));
  });

  test('validation warnings keep the program valid and show a warning', () => {
    const p = attached();
    const result = slot();
    const gcode = result.gcode.replace(/^M30\b.*$/m, '').replace(/^M2\b.*$/m, '');
    const summary = p.renderProgram('Slot', 'sub', {...result, gcode}, POS);
    expect(summary.valid).toBe(true);
    expect(summary.warnings).toContain('No M2 or M30 at the end: the spindle may keep running');
    const {alert} = parts(p);
    expect(alert.textContent).toBe(summary.warnings[0]);
    expect(alert.classList.contains('convPreviewAlertWarn')).toBe(true);
    expect(alert.classList.contains('convPreviewAlertErr')).toBe(false);
    // a later valid program hides the alert again
    p.renderProgram('Slot', 'sub', slot(), POS);
    expect(alert.style.display).toBe('none');
    expect(alert.textContent).toBe('');
  });

  test('the duration uses the machine rapid rates when known', () => {
    const p = new ConversationalPreview3D();
    const result = circPocketOp.generate(withMillDefaults(circPocketOp, {}), {inches: false});
    const fast = p.renderProgram('Pocket', 's', result, new Coordinate(0, 0, 300)).durationText;
    Object.assign(mockRates, {
      '/axes/x/max_rate_mm_per_min': 10, '/axes/y/max_rate_mm_per_min': 10, '/axes/z/max_rate_mm_per_min': 10,
    });
    const slow = p.renderProgram('Pocket', 's', result, new Coordinate(0, 0, 300)).durationText;
    const seconds = (t: string) => t.substring(1).split(':').reduce((a, v) => a * 60 + Number(v), 0);
    expect(seconds(slow)).toBeGreaterThan(seconds(fast));
    // zero rates fall back to the default
    Object.assign(mockRates, {
      '/axes/x/max_rate_mm_per_min': 0, '/axes/y/max_rate_mm_per_min': 0, '/axes/z/max_rate_mm_per_min': 0,
    });
    expect(p.renderProgram('Pocket', 's', result, new Coordinate(0, 0, 300)).durationText).toBe(fast);
  });

  test('a viewer that cannot be created is reported, the summary is still computed', () => {
    mockViewerError = new Error('no WebGL');
    const p = attached();
    const summary = p.renderProgram('Slot', 'a', slot(), POS);
    expect(summary.valid).toBe(true);
    // nothing more important to show: the reason for the empty preview stays
    expect(parts(p).alert.textContent).toBe('3D preview unavailable: Error: no WebGL');
    mockViewerError = new Error('still no WebGL');
    p.renderProgram('Slot', 'a', {...slot(), errors: ['bad']}, POS);
    expect(parts(p).alert.textContent).toBe('bad');
    // with errors the viewer alert is visible until replaced
    mockViewerError = new Error('again');
    (p as any).ensureViewer();
    expect(parts(p).alert.textContent).toBe('3D preview unavailable: Error: again');
    expect(parts(p).alert.classList.contains('convPreviewAlertErr')).toBe(true);
  });

  // When WebGL is unavailable and the program is valid, the reason for the empty preview stays visible.
  test('the reason the viewer is unavailable stays visible for a valid program', () => {
    mockViewerError = new Error('no WebGL');
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS);
    expect(parts(p).alert.style.display).toBe('');
    expect(parts(p).alert.textContent).toBe('3D preview unavailable: Error: no WebGL');
  });

  test('view, fit and layer buttons drive the viewer', () => {
    const p = attached();
    const {toolbar} = parts(p);
    // nothing happens before there is a viewer
    buttonByTitle(toolbar, 'Top view').click();
    buttonByTitle(toolbar, 'Show toolpaths').click();
    expect(isToggled(buttonByTitle(toolbar, 'Show toolpaths'))).toBe(false);

    p.renderProgram('Slot', 'a', slot(), POS);
    const viewer = mockViewers[0];
    const paths = buttonByTitle(toolbar, 'Show toolpaths');
    const rapids = buttonByTitle(toolbar, 'Show rapid moves');
    const stock = buttonByTitle(toolbar, 'Show simulated stock');
    expect([isToggled(paths), isToggled(rapids), isToggled(stock)]).toEqual([true, false, true]);
    rapids.click();
    expect(viewer.setVisibility).toHaveBeenLastCalledWith({rapids: true});
    expect(isToggled(rapids)).toBe(true);
    paths.click();
    expect(viewer.setVisibility).toHaveBeenLastCalledWith({paths: false});
    expect(isToggled(paths)).toBe(false);
    stock.click();
    expect(isToggled(stock)).toBe(false);

    buttonByTitle(toolbar, 'Top view').click();
    expect(viewer.setView).toHaveBeenLastCalledWith('top');
    buttonByTitle(toolbar, 'Isometric view').click();
    expect(viewer.setView).toHaveBeenLastCalledWith('iso');
    viewer.fit.mockClear();
    buttonByTitle(toolbar, 'Zoom to fit').click();
    expect(viewer.fit).toHaveBeenCalledTimes(1);
  });

  test('updateToolPosition moves the tool once a program with a tool was drawn', () => {
    const p = attached();
    p.updateToolPosition(new Coordinate(5, 5, 5));  // no viewer yet
    p.renderProgram('Slot', 'a', {...slot(), errors: ['x']}, POS);
    const viewer = mockViewers[0];
    p.updateToolPosition(new Coordinate(5, 5, 5));  // viewer, but no tool yet
    expect(viewer.setToolPosition).not.toHaveBeenCalled();
    p.renderProgram('Slot', 'a', slot(), POS);
    p.updateToolPosition(new Coordinate(7, 8, 9));
    expect(viewer.setToolPosition).toHaveBeenLastCalledWith(7, 8, 9, expect.objectContaining({source: 'comment'}));
  });

  test('showing a hidden preview re-renders the last program on the next frame, with the iso view', async () => {
    const p = attached();
    p.setVisible(true);  // nothing rendered yet
    expect(p.root.style.display).toBe('');
    await jest.advanceTimersByTimeAsync(20);
    expect(mockViewers).toHaveLength(0);

    p.renderProgram('Slot', 'a', slot(), POS);
    const viewer = mockViewers[0];
    p.setVisible(false);
    expect(p.root.style.display).toBe('none');
    viewer.setModel.mockClear();
    p.setVisible(true);
    expect(viewer.setModel).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(20);
    expect(viewer.setModel).toHaveBeenCalledTimes(1);
    expect(viewer.setView).toHaveBeenCalledWith('iso');

    // visible already: no re-render
    viewer.setModel.mockClear();
    p.setVisible(true);
    await jest.advanceTimersByTimeAsync(20);
    expect(viewer.setModel).not.toHaveBeenCalled();
  });

  test('hiding again before the frame cancels the re-render', async () => {
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS);
    const viewer = mockViewers[0];
    p.setVisible(false);
    viewer.setModel.mockClear();
    p.setVisible(true);
    p.setVisible(false);
    await jest.advanceTimersByTimeAsync(20);
    expect(viewer.setModel).not.toHaveBeenCalled();
  });

  test('a simulation that finishes after the viewer is gone is ignored', async () => {
    let resolve!: (m: any) => void;
    mockSimulateStock.mockImplementationOnce(() => new Promise(r => resolve = r));
    const p = attached();
    p.renderProgram('Slot', 'a', slot(), POS);
    await jest.advanceTimersByTimeAsync(100);
    const viewer = mockViewers[0];
    (p as any).preview.current = undefined;  // the PreviewController's viewer
    resolve({...MESH});
    await jest.advanceTimersByTimeAsync(1);
    expect(viewer.setStock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({millis: 5}));
  });
});
