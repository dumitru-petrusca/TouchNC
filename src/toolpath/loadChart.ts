import {GCodeModel} from './gcodeModel';
import {JobTime} from './jobTime';
import {formatWatts, MoveLoads} from './cutLoad';

/**
 * Cutting load strip chart ([R166]–[R168]): estimated spindle power over the playback timeline, with
 * shaded bands per operation, a cursor following playback, tap/drag to seek, and the user's spindle
 * power limit as a horizontal line with the peaks above it in red ([P8]).
 */

export const CHART_COLORS = {
  bar: '#2f74d0',
  over: '#d93636',
  limit: '#d93636',
  bandA: 'rgba(128, 128, 128, 0.10)',
  bandB: 'rgba(128, 128, 128, 0.24)',
  cursor: '#d400d4',
};

/** localStorage key of the spindle power limit (W). */
export const LIMIT_KEY = 'touchnc.spindleLimitW';

/** The saved spindle power limit (W), if any. */
export function loadLimit(): number | undefined {
  try {
    const v = Number(localStorage.getItem(LIMIT_KEY));
    return isFinite(v) && v > 0 ? v : undefined;
  } catch (e) {
    return undefined;
  }
}

/** Saves the spindle power limit; undefined (or not positive) clears it. */
export function saveLimit(watts: number | undefined) {
  try {
    if (watts && watts > 0 && isFinite(watts)) {
      localStorage.setItem(LIMIT_KEY, String(watts));
    } else {
      localStorage.removeItem(LIMIT_KEY);
    }
  } catch (e) {
    // no storage: the limit lasts until the page reloads
  }
}

export interface OpBand {
  name: string
  t0: number
  t1: number
}

export interface ChartData {
  /** Total playback time (s). */
  total: number
  /** Playback time (s) at the end of each move. */
  ends: Float64Array
  power: Float32Array
  bands: OpBand[]
  /** Highest power of any move (W). */
  peak: number
}

/** The operations as time bands on the playback timeline ([R166]). */
export function opBands(model: GCodeModel, timeline: JobTime): OpBand[] {
  const at = (move: number) => move <= 0 ? 0 : timeline.cumulative[Math.min(move, timeline.cumulative.length) - 1] ?? 0;
  return model.operations.map(o => ({name: o.name, t0: at(o.startMove), t1: at(o.endMove)}));
}

/** What the chart draws: per-move power against the playback timeline, and the operation bands. */
export function chartData(model: GCodeModel, loads: MoveLoads, timeline: JobTime): ChartData {
  let peak = 0;
  for (let i = 0; i < loads.power.length; i++) {
    peak = Math.max(peak, loads.power[i]);
  }
  return {total: timeline.total, ends: timeline.cumulative, power: loads.power, bands: opBands(model, timeline), peak};
}

/** Index of the move running at playback time t (s): the first move ending after t. */
export function moveAtTime(ends: ArrayLike<number>, t: number): number {
  let lo = 0, hi = ends.length - 1;
  if (hi < 0) {
    return 0;
  }
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid] > t) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/** Highest power (W) of the moves running during each of `width` equal time slices ([R166]). */
export function chartColumns(data: ChartData, width: number): Float32Array {
  const cols = new Float32Array(Math.max(1, Math.round(width)));
  const n = cols.length;
  if (data.total <= 0) {
    return cols;
  }
  let start = 0;
  for (let i = 0; i < data.power.length; i++) {
    const end = data.ends[i];
    const p = data.power[i];
    if (p > 0 && end > start) {
      const c0 = Math.min(n - 1, Math.floor(start / data.total * n));
      const c1 = Math.min(n - 1, Math.max(c0, Math.ceil(end / data.total * n) - 1));
      for (let c = c0; c <= c1; c++) {
        if (p > cols[c]) {
          cols[c] = p;
        }
      }
    }
    start = Math.max(start, end);
  }
  return cols;
}

/** Top of the chart's power axis: 10 % above the peak or the limit, whichever is higher. */
export function chartTop(data: ChartData, limit?: number): number {
  return Math.max(1, Math.max(data.peak, limit ?? 0) * 1.1);
}

/** The subset of CanvasRenderingContext2D the chart uses (lets tests record the drawing). */
export interface ChartContext {
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  font: string
  clearRect(x: number, y: number, w: number, h: number): void
  fillRect(x: number, y: number, w: number, h: number): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  stroke(): void
  fillText(text: string, x: number, y: number): void
  setLineDash(segments: number[]): void
}

/**
 * Draws the chart into a w × h area ([R166], [R168], [P8]): alternating operation bands, one bar per
 * column of `columns` (the part above `limit` red), and the dashed limit line.
 */
export function drawLoadChart(ctx: ChartContext, data: ChartData, columns: Float32Array, w: number, h: number, limit?: number) {
  ctx.clearRect(0, 0, w, h);
  const total = data.total || 1;
  data.bands.forEach((b, k) => {
    ctx.fillStyle = k % 2 ? CHART_COLORS.bandB : CHART_COLORS.bandA;
    ctx.fillRect(b.t0 / total * w, 0, Math.max(1, (b.t1 - b.t0) / total * w), h);
  });
  const top = chartTop(data, limit);
  const y = (p: number) => h - p / top * h;
  const cw = w / columns.length;
  for (let c = 0; c < columns.length; c++) {
    const p = columns[c];
    if (p <= 0) {
      continue;
    }
    const normal = limit ? Math.min(p, limit) : p;
    ctx.fillStyle = CHART_COLORS.bar;
    ctx.fillRect(c * cw, y(normal), Math.max(1, cw), h - y(normal));
    if (limit && p > limit) {
      ctx.fillStyle = CHART_COLORS.over;
      ctx.fillRect(c * cw, y(p), Math.max(1, cw), y(limit) - y(p));
    }
  }
  if (limit) {
    ctx.strokeStyle = CHART_COLORS.limit;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y(limit)) + 0.5);
    ctx.lineTo(w, Math.round(y(limit)) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.fillStyle = CHART_COLORS.bar;
  ctx.font = '11px sans-serif';
  ctx.fillText(formatWatts(top / 1.1), 3, 11);
}

export interface LoadChartHooks {
  /** Tap or drag on the chart: seek playback to this move ([R167]). */
  seek: (moveIndex: number) => void
  /** The operation under the pointer, or undefined when the pointer leaves ([R166]). */
  hover?: (opName: string | undefined) => void
}

/**
 * The chart panel: canvas and cursor ([R166]). The host places `status` and the limit button
 * ([R168]) in the playback bar and shows the operation under the pointer via `hooks.hover`.
 */
export class LoadChart {
  readonly element: HTMLElement
  readonly canvas: HTMLCanvasElement
  readonly cursor: HTMLElement
  readonly status: HTMLElement
  readonly limitButton: HTMLButtonElement
  private data?: ChartData
  private limit?: number
  private dragging = false
  private interactive = true

  /** `idPrefix` goes before the element ids (`load-chart`, …), e.g. `step-` on the CAM tab ([R170]). */
  constructor(private readonly hooks: LoadChartHooks, limitButton: HTMLButtonElement, className: Record<string, string>,
              idPrefix = '') {
    this.element = document.createElement('div');
    this.element.id = `${idPrefix}load-chart`;
    this.element.className = className.panel;
    this.status = document.createElement('span');
    this.status.id = `${idPrefix}load-chart-status`;
    this.status.className = className.status;
    this.limitButton = limitButton;
    const plot = document.createElement('div');
    plot.className = className.plot;
    this.canvas = document.createElement('canvas');
    this.canvas.id = `${idPrefix}load-chart-canvas`;
    this.canvas.className = className.canvas;
    this.cursor = document.createElement('div');
    this.cursor.id = `${idPrefix}load-chart-cursor`;
    this.cursor.className = className.cursor;
    this.cursor.style.display = 'none';
    plot.append(this.canvas, this.cursor);
    this.element.append(plot);

    const timeAt = (e: MouseEvent) => {
      const r = this.canvas.getBoundingClientRect();
      const f = r.width > 0 ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) : 0;
      return f * (this.data?.total ?? 0);
    };
    this.canvas.addEventListener('pointerdown', e => {
      if (!this.data || !this.interactive) {
        return;
      }
      this.dragging = true;
      try {
        this.canvas.setPointerCapture?.((e as PointerEvent).pointerId);
      } catch (err) {
        // synthetic events have no active pointer
      }
      this.seekTo(timeAt(e));
    });
    this.canvas.addEventListener('pointermove', e => {
      if (!this.data || !this.interactive) {
        return;
      }
      const t = timeAt(e);
      if (this.dragging) {
        this.seekTo(t);
      } else {
        this.showOp(t);
      }
    });
    const stop = () => this.dragging = false;
    this.canvas.addEventListener('pointerup', stop);
    this.canvas.addEventListener('pointercancel', stop);
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.dragging) this.hooks.hover?.(undefined);
    });
  }

  private seekTo(t: number) {
    if (!this.data) {
      return;
    }
    this.showOp(t);
    this.hooks.seek(moveAtTime(this.data.ends, t));
  }

  /** Reports the name of the operation running at time t to the host ([R166]). */
  showOp(t: number) {
    const band = this.data?.bands.find(b => t >= b.t0 && t < b.t1) ?? this.data?.bands[this.data.bands.length - 1];
    this.hooks.hover?.(band?.name);
  }

  setData(data: ChartData | undefined) {
    this.data = data;
    this.redraw();
  }

  get chartData(): ChartData | undefined {
    return this.data;
  }

  setLimit(watts: number | undefined) {
    this.limit = watts;
    this.limitButton.textContent = watts ? `Limit ${formatWatts(watts)}` : 'Set limit';
    this.redraw();
  }

  setStatus(text: string) {
    this.status.textContent = text;
  }

  /** Enables or disables tap/drag seeking (read-only while a program runs, [R157], [I1]). */
  setInteractive(interactive: boolean) {
    this.interactive = interactive;
    if (!interactive) {
      this.dragging = false;
    }
    this.canvas.style.pointerEvents = interactive ? '' : 'none';
    this.canvas.style.cursor = interactive ? '' : 'default';
  }

  /** Puts the cursor at playback time t (s), or hides it ([R166]). */
  setCursor(t: number | undefined) {
    if (t == undefined || !this.data || this.data.total <= 0) {
      this.cursor.style.display = 'none';
      return;
    }
    this.cursor.style.display = '';
    this.cursor.style.left = `${(Math.max(0, Math.min(1, t / this.data.total)) * 100).toFixed(3)}%`;
  }

  redraw() {
    const w = Math.round(this.canvas.clientWidth || 600), h = Math.round(this.canvas.clientHeight || 80);
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      this.canvas.width = w;
      this.canvas.height = h;
      ctx = this.canvas.getContext('2d');
    } catch (e) {
      ctx = null;  // no canvas (tests)
    }
    if (!ctx) {
      return;
    }
    if (!this.data) {
      ctx.clearRect(0, 0, w, h);
      return;
    }
    drawLoadChart(ctx, this.data, chartColumns(this.data, w), w, h, this.limit);
  }
}
