jest.mock('./heightGrid', () => ({
  simulateGrid: jest.fn(),
}));

import {Coordinate} from '../events/eventbus';
import {buildModel} from './gcodeModel';
import {StockBox} from './stockBox';
import {DEFAULT_MATERIAL, MoveLoads} from './cutLoad';
import {simulateGrid} from './heightGrid';
import {CHART_HEIGHT, SIM_BAR_HEIGHT, SimPanel, SimPanelViewer} from './simPanel';

const simulateGridMock = simulateGrid as jest.Mock;
const ORIGIN = new Coordinate(0, 0, 0);
const RAPID = {x: 5000, y: 5000, z: 5000};
const STOCK: StockBox = {x0: 0, y0: 0, x1: 60, y1: 40, top: 0, bottom: -15};

const TWO_OP_GCODE = [
  '(STOCK L=60 W=40 H=15)',
  'G21 G90',
  '(TOOL T1 TYPE=FLAT D=6)',
  '(OP Rough)',
  'G0 Z5',
  'G0 X10 Y10',
  'G1 Z-2 F300',
  'G1 X50 Y10 F600',
  'G0 Z5',
  '(OP Finish)',
  'G0 X10 Y25',
  'G1 Z-3 F300',
  'G1 X50 Y25 F600',
  'G0 Z5',
  'M30',
].join('\n');

const SINGLE_UNNAMED_GCODE = [
  '(STOCK L=40 W=40 H=10)',
  'G21 G90',
  '(TOOL T1 TYPE=FLAT D=6)',
  'G0 Z5',
  'G0 X5 Y5',
  'G1 Z-2 F300',
  'G1 X30 Y5 F600',
  'M30',
].join('\n');

const SINGLE_NAMED_GCODE = [
  '(STOCK L=40 W=40 H=10)',
  'G21 G90',
  '(TOOL T1 TYPE=FLAT D=6)',
  '(OP Pocket)',
  'G0 Z5',
  'G0 X5 Y5',
  'G1 Z-2 F300',
  'G1 X30 Y5 F600',
  'M30',
].join('\n');

const NO_CUTS_GCODE = 'G21 G90\nG0 Z5\nG0 X10 Y10\nM30\n';

function makeViewer(): SimPanelViewer {
  return {
    reservedBottom: 0,
    setLiveStockActive: jest.fn(),
    updateLiveStockTile: jest.fn(),
    setToolPosition: jest.fn(),
    setProgress: jest.fn(),
  };
}

function makeLoads(n: number, opts: {zero?: boolean, noEngagement?: boolean} = {}): MoveLoads {
  const power = new Float32Array(n);
  const mrr = new Float32Array(n);
  const engagement = new Float32Array(n);
  if (!opts.zero) {
    for (let i = 0; i < n; i++) {
      power[i] = (i + 1) * 15;
      mrr[i] = (i + 1) * 1200;
      engagement[i] = opts.noEngagement ? 0 : 0.75;
    }
  }
  return {
    material: DEFAULT_MATERIAL,
    volume: new Float64Array(n).fill(10),
    seconds: new Float64Array(n).fill(1),
    mrr,
    power,
    engagement,
    scaleMax: Math.max(1, ...power),
  };
}

function flushPromises(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe('SimPanel [U71] [R156] [R157] [R165] [R166] [R167] [R169]', () => {
  const origGetContext = HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    document.body.innerHTML = '';
    simulateGridMock.mockReset();
    HTMLCanvasElement.prototype.getContext = jest.fn(() => null) as any;
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = origGetContext;
  });

  test('[R156] [R166] playback controls, speed cycling, op skipping, scrubber fallback, Done/onExit, and op/time labels', () => {
    const viewer = makeViewer();
    const onExit = jest.fn();
    const panel = new SimPanel({getViewer: () => viewer, onExit});
    document.body.append(panel.element);

    expect(panel.element.id).toBe('sim-bar');
    expect(panel.element.style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(0);

    // Load with pending=true so loads stay computing (scrubber visible as fallback)
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});

    const prevBtn = document.getElementById('sim-prev-op') as HTMLButtonElement;
    const playBtn = document.getElementById('sim-play') as HTMLButtonElement;
    const nextBtn = document.getElementById('sim-next-op') as HTMLButtonElement;
    const speedBtn = document.getElementById('sim-speed') as HTMLButtonElement;
    const resetBtn = document.getElementById('sim-reset') as HTMLButtonElement;
    const scrub = document.getElementById('sim-scrub') as HTMLInputElement;
    const info = document.getElementById('sim-info') as HTMLElement;
    const hotSpotsBtn = document.getElementById('load-hot-spots') as HTMLButtonElement;
    const status = document.getElementById('load-chart-status') as HTMLElement;

    expect(panel.element.style.display).toBe('');
    expect(status.textContent).toBe('Computing load\u2026');
    expect(scrub.style.display).toBe('');
    expect(hotSpotsBtn.style.display).toBe('none');
    expect(info.textContent).toContain('1/2 Rough');
    expect(speedBtn.textContent).toBe('10\u00d7');
    expect(resetBtn.disabled).toBe(true);
    expect(viewer.reservedBottom).toBe(SIM_BAR_HEIGHT + CHART_HEIGHT);

    // Cycle speed
    speedBtn.click();
    expect(speedBtn.textContent).toBe('25\u00d7');

    // Play & pause toggle
    playBtn.click();
    expect(panel.player.isPlaying).toBe(true);
    expect(playBtn.title).toBe('Pause simulation');
    expect(resetBtn.disabled).toBe(false);
    playBtn.click();
    expect(panel.player.isPlaying).toBe(false);
    expect(playBtn.title).toBe('Play simulation');

    // Next op / Prev op
    nextBtn.click();
    expect(info.textContent).toContain('2/2 Finish');
    prevBtn.click();
    expect(info.textContent).toContain('1/2 Rough');

    // Scrub input
    scrub.value = '500';
    scrub.oninput?.(new Event('input'));
    expect(panel.player.getState().currentTimeSec).toBeCloseTo(panel.player.getState().totalTimeSec * 0.5, 1);

    // Done (Reset) exits live playback and invokes onExit
    resetBtn.click();
    expect(panel.player.isActive).toBe(false);
    expect(resetBtn.disabled).toBe(true);
    expect(onExit).toHaveBeenCalledTimes(1);

    // Single named op shows its name without "1/1", single unnamed "Program" shows time only
    const singleNamed = buildModel(SINGLE_NAMED_GCODE, ORIGIN);
    panel.load(singleNamed, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});
    expect(info.textContent).toContain('Pocket');
    expect(info.textContent).not.toContain('1/1');

    const singleUnnamed = buildModel(SINGLE_UNNAMED_GCODE, ORIGIN);
    panel.load(singleUnnamed, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});
    expect(info.textContent).not.toContain('Program');
    expect(info.textContent).toContain('/');
  });

  test('[E103] [R167] background height-grid load calculation reports progress, installs loads, and ignores stale completions', async () => {
    const viewer = makeViewer();
    const onLoads = jest.fn();
    let resolveFirst!: (val: any) => void;
    let firstProgress!: (f: number) => void;
    simulateGridMock.mockImplementationOnce((_m, _s, opts) => {
      firstProgress = opts.onProgress;
      return new Promise(r => { resolveFirst = r; });
    });

    const panel = new SimPanel({getViewer: () => viewer, onLoads});
    document.body.append(panel.element);
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});

    const status = document.getElementById('load-chart-status') as HTMLElement;
    const scrub = document.getElementById('sim-scrub') as HTMLInputElement;
    const hotSpotsBtn = document.getElementById('load-hot-spots') as HTMLButtonElement;

    expect(status.textContent).toBe('Computing load\u2026');
    firstProgress(0.42);
    expect(status.textContent).toBe('Computing load\u2026 42%');

    const loads = makeLoads(model.moves.length);
    resolveFirst({load: loads});
    await flushPromises();

    expect(status.textContent).toBe('');
    expect(scrub.style.display).toBe('none');
    expect(hotSpotsBtn.style.display).toBe('');
    expect(onLoads).toHaveBeenCalledWith(model, loads);

    // Reloading cancels any in-flight computation (stale progress / resolution / rejection are ignored)
    let resolveStale!: (val: any) => void;
    let rejectStale2!: (err: any) => void;
    let staleProgress!: (f: number) => void;
    simulateGridMock
      .mockImplementationOnce((_m, _s, opts) => {
        staleProgress = opts.onProgress;
        return new Promise(r => { resolveStale = r; });
      })
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectStale2 = rej; }));

    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});
    const precomputed = makeLoads(model.moves.length);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: precomputed});

    staleProgress(0.8);
    resolveStale({load: makeLoads(model.moves.length)});
    rejectStale2(new Error('stale error'));
    await flushPromises();

    expect(status.textContent).toBe('');
    expect(hotSpotsBtn.style.display).toBe('');
  });

  test('[R167] handles supplyLoads, missing loads, worker errors, stock too large, and non-cuttable programs', async () => {
    const viewer = makeViewer();
    const panel = new SimPanel({getViewer: () => viewer});
    document.body.append(panel.element);
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    const status = document.getElementById('load-chart-status') as HTMLElement;
    const chartEl = document.getElementById('load-chart') as HTMLElement;
    const scrub = document.getElementById('sim-scrub') as HTMLInputElement;

    // supplyLoads when not pending is a no-op
    panel.supplyLoads(makeLoads(model.moves.length));
    expect(panel.player.getState().hasLoads).toBe(false);

    // pending -> supplyLoads(loads)
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});
    panel.supplyLoads(makeLoads(model.moves.length));
    expect(status.textContent).toBe('');
    expect(panel.player.getState().hasLoads).toBe(true);

    // pending -> supplyLoads(undefined) marks load failed & hides chart
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});
    panel.supplyLoads(undefined);
    expect(status.textContent).toBe('Load not available');
    expect(chartEl.style.display).toBe('none');
    expect(scrub.style.display).toBe('');
    expect(viewer.reservedBottom).toBe(SIM_BAR_HEIGHT);

    // Stock too large for grid (> MAX_GRID_CELLS at MAX_GRID_CELL)
    const hugeStock: StockBox = {x0: 0, y0: 0, x1: 2000, y1: 2000, top: 0, bottom: -20};
    panel.load(model, hugeStock, {material: DEFAULT_MATERIAL, rapid: RAPID});
    expect(status.textContent).toBe('Load not available: stock too large');
    expect(simulateGridMock).not.toHaveBeenCalled();

    // simulateGrid resolves without .load
    simulateGridMock.mockResolvedValueOnce({});
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});
    await flushPromises();
    expect(status.textContent).toBe('Load not available');

    // simulateGrid rejects
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    simulateGridMock.mockRejectedValueOnce(new Error('boom'));
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});
    await flushPromises();
    expect(status.textContent).toBe('Load not available');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();

    // Program with no cuts does not invoke simulateGrid and hides panel
    simulateGridMock.mockClear();
    const noCuts = buildModel(NO_CUTS_GCODE, ORIGIN);
    panel.load(noCuts, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID});
    expect(simulateGridMock).not.toHaveBeenCalled();
    expect(panel.element.style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(0);
  });

  test('[E100] [R165] [U74] [U79] Hot spots dialog lists top moves, jumps on click, and handles zero cutting load', () => {
    const viewer = makeViewer();
    const panel = new SimPanel({getViewer: () => viewer});
    document.body.append(panel.element);
    const model = buildModel(TWO_OP_GCODE, ORIGIN);

    // Clicking hot spots with loads present opens dialog sorted highest power first
    const loads = makeLoads(model.moves.length);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads});
    const hotSpotsBtn = document.getElementById('load-hot-spots') as HTMLButtonElement;
    hotSpotsBtn.click();

    const rows = Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.includes('Line '));
    expect(rows).toHaveLength(5);
    expect(rows[0].textContent).toContain('ae 75%');
    expect(rows[0].textContent).toContain('Finish');

    // Clicking top row closes dialog and jumps player to that move
    rows[0].click();
    expect(panel.player.isActive).toBe(true);
    expect(panel.player.isPlaying).toBe(false);
    expect(document.querySelectorAll('button').length).toBeLessThan(12); // dialog closed

    // Without engagement or opName (single unnamed op)
    const unnamed = buildModel(SINGLE_UNNAMED_GCODE, ORIGIN);
    const noEngLoads = makeLoads(unnamed.moves.length, {noEngagement: true});
    panel.load(unnamed, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: noEngLoads});
    hotSpotsBtn.click();
    const rows2 = Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.includes('Line '));
    expect(rows2.length).toBeGreaterThan(0);
    expect(rows2[0].textContent).not.toContain('ae ');
    // Close via Close button
    const closeBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Close')!;
    closeBtn.click();

    // Zero power loads -> "No cutting load"
    const zeroLoads = makeLoads(model.moves.length, {zero: true});
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: zeroLoads});
    hotSpotsBtn.click();
    expect(document.body.textContent).toContain('No cutting load');
  });

  test('[E102] [R166] [R169] load chart hover updates #sim-info and click seeks playback', () => {
    const viewer = makeViewer();
    const panel = new SimPanel({getViewer: () => viewer});
    document.body.append(panel.element);
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: makeLoads(model.moves.length)});

    const canvas = document.getElementById('load-chart-canvas') as HTMLCanvasElement;
    const info = document.getElementById('sim-info') as HTMLElement;
    canvas.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 80, right: 200, bottom: 80, x: 0, y: 0, toJSON: () => ({})}) as DOMRect;

    // Hover at 75% width -> shows Op 2 name ('Finish')
    canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 150, clientY: 40}));
    expect(info.textContent).toBe('Finish');

    // Leaving chart restores op/time readout
    canvas.dispatchEvent(new MouseEvent('pointerleave'));
    expect(info.textContent).toContain('1/2 Rough');

    // Click at 75% width seeks playback into Op 2 and shows cursor
    canvas.dispatchEvent(new MouseEvent('pointerdown', {clientX: 150, clientY: 40}));
    canvas.dispatchEvent(new MouseEvent('pointerup', {clientX: 150, clientY: 40}));
    expect(panel.player.isActive).toBe(true);
    expect(panel.player.getState().opName).toBe('Finish');
    expect((document.getElementById('load-chart-cursor') as HTMLElement).style.display).toBe('');
  });

  test('[E91] [R157] [I1] program lock hides #sim-controls, keeps read-only #load-chart when ready, and hides whole bar otherwise', () => {
    const viewer = makeViewer();
    const panel = new SimPanel({getViewer: () => viewer});
    document.body.append(panel.element);
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: makeLoads(model.moves.length)});

    const controls = document.getElementById('sim-controls') as HTMLElement;
    const chartEl = document.getElementById('load-chart') as HTMLElement;
    const canvas = document.getElementById('load-chart-canvas') as HTMLCanvasElement;
    const cursor = document.getElementById('load-chart-cursor') as HTMLElement;

    expect(controls.hasAttribute('data-unsafe-while-running')).toBe(true);

    // Lock while loads ready -> #sim-controls hidden, #sim-bar + #load-chart visible read-only
    panel.player.setProgramLocked(true);
    expect(panel.element.style.display).toBe('');
    expect(controls.style.display).toBe('none');
    expect(chartEl.style.display).toBe('');
    expect(canvas.style.pointerEvents).toBe('none');
    expect(viewer.reservedBottom).toBe(CHART_HEIGHT + 12);
    expect(cursor.style.display).toBe('none');

    // Passive live run moves cursor along read-only chart
    expect(panel.player.startLiveRun()).toBe(true);
    panel.player.syncLiveRun(50, {x: 30, y: 10, z: -2});
    expect(cursor.style.display).toBe('');

    // Unlock restores #sim-controls and interactive chart
    panel.player.setProgramLocked(false);
    expect(controls.style.display).toBe('');
    expect(canvas.style.pointerEvents).toBe('');
    expect(viewer.reservedBottom).toBe(SIM_BAR_HEIGHT + CHART_HEIGHT);

    // Lock when loads are NOT ready -> entire #sim-bar hides
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, pending: true});
    panel.supplyLoads(undefined);
    panel.player.setProgramLocked(true);
    expect(panel.element.style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(0);
  });

  test('[R170] idPrefix, extraButtons compact mode, setShown, and clear()', () => {
    const viewer = makeViewer();
    const extraBtn = document.createElement('button');
    extraBtn.id = 'step-back-model';
    extraBtn.textContent = 'Back to model';

    const panel = new SimPanel({
      idPrefix: 'step-',
      getViewer: () => viewer,
      extraButtons: [extraBtn],
    });
    document.body.append(panel.element);

    expect(panel.element.id).toBe('step-sim-bar');
    expect(document.getElementById('step-sim-controls')).toBeTruthy();

    // With extraButtons and no program loaded, setShown(true) keeps compact bar visible
    panel.setShown(true);
    expect(panel.element.style.display).toBe('');
    expect(panel.element.className).toContain('simBarCompact');
    expect((document.getElementById('step-sim-play') as HTMLElement).style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(SIM_BAR_HEIGHT);

    // setShown(false) hides the entire bar even with extraButtons
    panel.setShown(false);
    expect(panel.element.style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(0);

    // Load a program + setShown(true) expands full bar; clear() shrinks back to compact
    const model = buildModel(TWO_OP_GCODE, ORIGIN);
    panel.setShown(true);
    panel.load(model, STOCK, {material: DEFAULT_MATERIAL, rapid: RAPID, loads: makeLoads(model.moves.length)});
    expect(panel.element.className).not.toContain('simBarCompact');
    expect((document.getElementById('step-sim-play') as HTMLElement).style.display).toBe('');

    panel.clear();
    expect(panel.element.className).toContain('simBarCompact');
    expect((document.getElementById('step-sim-play') as HTMLElement).style.display).toBe('none');
    expect(viewer.reservedBottom).toBe(SIM_BAR_HEIGHT);
  });
});
