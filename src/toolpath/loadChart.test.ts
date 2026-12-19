import {Coordinate} from '../events/eventbus';
import {buildModel} from './gcodeModel';
import {estimateJobTime} from './jobTime';
import {buildMoveLoads} from './cutLoad';
import {
  CHART_COLORS, chartColumns, ChartContext, chartData, chartTop, drawLoadChart, LoadChart, moveAtTime, opBands,
} from './loadChart';

const ORIGIN = new Coordinate(0, 0, 5);
const RAPID = {x: 5000, y: 5000, z: 5000};

/** Two ops: Rough (plunge 0.5 s + 4 s pass) and Finish (plunge 0.5 s + 2 s pass). */
const PROGRAM = [
  '(TOOL T1 TYPE=FLAT D=6)',
  '(OP Rough)',
  'G0 X0 Y0',
  'G1 Z-1 F600',     // 6 mm at F600: 0.6 s
  'G1 X40 F600',     // 4 s
  'G0 Z5',
  '(OP Finish)',
  'G0 X0 Y10',
  'G1 Z-1 F600',
  'G1 X40 F1200',    // 2 s
  'G0 Z5',
].join('\n');

function setup(powerByLine: Record<number, number>) {
  const model = buildModel(PROGRAM, ORIGIN);
  const timeline = estimateJobTime(model, RAPID);
  const volume = Float64Array.from(model.moves, m => powerByLine[m.line] ?? 0);
  const seconds = Float64Array.from({length: model.moves.length}, () => 1);
  const loads = buildMoveLoads(model, volume, seconds, {name: 'test', kc: 1});  // power = volume
  return {model, timeline, loads, data: chartData(model, loads, timeline)};
}

/** A ChartContext that records the filled rectangles with their colour, and the stroked lines. */
function recorder() {
  const rects: { color: string, x: number, y: number, w: number, h: number }[] = [];
  const lines: { color: string, y: number, dashed: boolean }[] = [];
  let dash: number[] = [];
  const ctx: ChartContext = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
    clearRect: () => undefined,
    fillRect(x, y, w, h) {
      rects.push({color: String(this.fillStyle), x, y, w, h});
    },
    beginPath: () => undefined,
    moveTo(_x, y) {
      lines.push({color: String(this.strokeStyle), y, dashed: dash.length > 0});
    },
    lineTo: () => undefined,
    stroke: () => undefined,
    fillText: () => undefined,
    setLineDash: d => dash = d,
  };
  return {ctx, rects, lines};
}

describe('load chart data [R166]', () => {
  test('[R166] chart data: per-move power against the playback timeline, peak and total', () => {
    const {model, timeline, data} = setup({5: 40, 10: 120});
    expect(data.total).toBeCloseTo(timeline.total, 9);
    expect(data.ends).toBe(timeline.cumulative);
    expect(data.peak).toBe(120);
    const slot = model.moves.findIndex(m => m.line == 5);
    expect(data.power[slot]).toBe(40);
  });

  test('[R166] operation bands span their moves on the timeline', () => {
    const {model, timeline} = setup({});
    const bands = opBands(model, timeline);
    expect(bands.map(b => b.name)).toEqual(['Rough', 'Finish']);
    expect(bands[0].t0).toBe(0);
    expect(bands[0].t1).toBeCloseTo(bands[1].t0, 9);
    expect(bands[1].t1).toBeCloseTo(timeline.total, 9);
    const roughEnd = timeline.cumulative[model.operations[0].endMove - 1];
    expect(bands[0].t1).toBeCloseTo(roughEnd, 9);
  });

  test('[R166] moveAtTime finds the move running at a time', () => {
    const ends = [1, 3, 3, 6];
    expect(moveAtTime(ends, 0)).toBe(0);
    expect(moveAtTime(ends, 0.99)).toBe(0);
    expect(moveAtTime(ends, 1)).toBe(1);
    expect(moveAtTime(ends, 3)).toBe(3);   // zero-length move 2 is skipped
    expect(moveAtTime(ends, 99)).toBe(3);
    expect(moveAtTime([], 1)).toBe(0);
  });

  test('[R166] columns keep the highest power of the moves in each time slice', () => {
    const {model, timeline, data} = setup({4: 300, 5: 40, 10: 120});
    const cols = chartColumns(data, 100);
    expect(cols).toHaveLength(100);
    const col = (t: number) => cols[Math.min(99, Math.floor(t / timeline.total * 100))];
    const mid = (line: number) => {
      const i = model.moves.findIndex(m => m.line == line);
      return ((i > 0 ? timeline.cumulative[i - 1] : 0) + timeline.cumulative[i]) / 2;
    };
    expect(col(mid(5))).toBe(40);
    expect(col(mid(10))).toBe(120);
    expect(col(mid(4))).toBe(300);  // the short plunge is not lost between columns
    expect(Math.max(...cols)).toBe(300);
    // nothing cut: all zero
    expect(Math.max(...chartColumns(setup({}).data, 10))).toBe(0);
  });

  test('[R166] the power axis reaches 10 % above the peak', () => {
    const {data} = setup({5: 100});
    expect(chartTop(data)).toBeCloseTo(110, 6);
    expect(chartTop(setup({}).data)).toBe(1);
  });
});

describe('load chart drawing [R166] [P8]', () => {
  test('[R166] [P8] alternating op bands, blue bars only, no line', () => {
    const {data} = setup({5: 40, 10: 120});
    const {ctx, rects, lines} = recorder();
    drawLoadChart(ctx, data, chartColumns(data, 50), 500, 100);
    const bands = rects.filter(r => r.color == CHART_COLORS.bandA || r.color == CHART_COLORS.bandB);
    expect(bands.map(b => b.color)).toEqual([CHART_COLORS.bandA, CHART_COLORS.bandB]);
    expect(bands[0].x).toBe(0);
    expect(bands[1].x + bands[1].w).toBeCloseTo(500, 6);
    expect(rects.some(r => r.color == CHART_COLORS.bar)).toBe(true);
    expect(rects.every(r => [CHART_COLORS.bar, CHART_COLORS.bandA, CHART_COLORS.bandB].includes(r.color as string))).toBe(true);
    expect(lines).toHaveLength(0);
  });
});

describe('LoadChart panel [R166]', () => {
  function panel() {
    const seek = jest.fn();
    const hover = jest.fn();
    const chart = new LoadChart({seek, hover}, {
      panel: 'p', status: 's', plot: 'pl', canvas: 'c', cursor: 'cu',
    });
    document.body.appendChild(chart.element);
    chart.canvas.getBoundingClientRect = () => ({left: 0, width: 400, top: 0, height: 80, right: 400, bottom: 80, x: 0, y: 0, toJSON() {}}) as DOMRect;
    return {chart, seek, hover};
  }

  let errorSpy: jest.SpyInstance;
  beforeEach(() => errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined));  // jsdom: no canvas
  afterEach(() => errorSpy.mockRestore());

  test('[R166] cursor position, op name under the pointer, seek on tap and drag only while pressed', () => {
    const {data, timeline, model} = setup({5: 40});
    const {chart, seek, hover} = panel();
    chart.setCursor(1);
    expect(chart.cursor.style.display).toBe('none');  // no data yet
    chart.canvas.dispatchEvent(new MouseEvent('pointerdown', {clientX: 10}));
    expect(seek).not.toHaveBeenCalled();
    chart.setData(data);
    chart.setCursor(timeline.total / 4);
    expect(chart.cursor.style.left).toBe('25.000%');
    chart.setCursor(undefined);
    expect(chart.cursor.style.display).toBe('none');

    chart.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 380}));
    expect(hover).toHaveBeenLastCalledWith('Finish');
    expect(seek).not.toHaveBeenCalled();
    chart.canvas.dispatchEvent(new MouseEvent('pointerdown', {clientX: 40}));
    expect(seek).toHaveBeenLastCalledWith(moveAtTime(timeline.cumulative, 0.1 * timeline.total));
    expect(hover).toHaveBeenLastCalledWith('Rough');
    chart.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 200}));
    expect(seek).toHaveBeenLastCalledWith(moveAtTime(timeline.cumulative, 0.5 * timeline.total));
    chart.canvas.dispatchEvent(new MouseEvent('pointerup', {clientX: 200}));
    chart.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 300}));
    expect(seek).toHaveBeenCalledTimes(2);
    expect(model.operations).toHaveLength(2);
    chart.canvas.dispatchEvent(new MouseEvent('pointerleave'));
    expect(hover).toHaveBeenLastCalledWith(undefined);

    chart.setStatus('Computing load\u2026 10%');
    expect(chart.status.textContent).toBe('Computing load\u2026 10%');
  });

  test('[R166] the canvas is drawn with the data when a 2D context exists', () => {
    const {data} = setup({5: 40});
    const {chart} = panel();
    const {ctx, rects} = recorder();
    (chart.canvas as any).getContext = () => ctx;
    chart.setData(data);
    expect(rects.some(r => r.color == CHART_COLORS.bar)).toBe(true);
  });
});
