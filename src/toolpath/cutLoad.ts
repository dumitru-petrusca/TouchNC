import {GCodeModel} from './gcodeModel';

/**
 * Cutting load estimate per move ([R160]–[R162]): removed volume from the height-grid simulation,
 * the move's duration from its feed, and from those the material removal rate (MRR) and the
 * spindle power P = MRR × kc. Also the load colour ramp and legend ([P7]) and the worst moves
 * ("hot spots", [R165]).
 */

export type StockColorMode = 'depth' | 'load' | 'peak';
export const STOCK_COLOR_MODES: StockColorMode[] = ['depth', 'load', 'peak'];
export const STOCK_COLOR_LABELS: Record<StockColorMode, string> = {depth: 'Depth', load: 'Load', peak: 'Peak load'};

export interface Material {
  name: string
  /** Specific cutting energy (W·s/mm³). */
  kc: number
}

export const DEFAULT_MATERIAL: Material = {name: '6061 aluminium', kc: 0.7};

const MATERIALS: [RegExp, Material][] = [
  [/stainless|inox|\b(?:303|304|316|17-4|410|420)\b/i, {name: 'stainless steel', kc: 2.5}],
  [/steel|\b(?:1018|1045|4140|4340|12l14|a36|a2|d2|o1|s7)\b/i, {name: 'steel', kc: 2.0}],
  [/brass/i, {name: 'brass', kc: 0.8}],
  [/plastic|delrin|acetal|\bpom\b|nylon|acrylic|pmma|hdpe|uhmw|\bpvc\b|\babs\b|polycarbonate|\bpeek\b|\bpetg?\b|polypropylene|polyethylene/i,
    {name: 'plastic', kc: 0.1}],
];

/** kc for a material name ([R161]): steel, stainless, brass or plastic when obvious, else 6061 aluminium. */
export function materialKc(text?: string): Material {
  const t = (text ?? '').trim();
  if (t) {
    for (const [re, m] of MATERIALS) {
      if (re.test(t)) {
        return m;
      }
    }
  }
  return DEFAULT_MATERIAL;
}

const MATERIAL_RE = /\(\s*MATERIAL\b\s*[:=]?\s*([^)]*?)\s*\)/i;

/** The program's `(MATERIAL <text>)` comment, if any (looked for in the first 64 KB). */
export function programMaterial(content: string | undefined): string | undefined {
  const m = (content ?? '').slice(0, 65536).match(MATERIAL_RE);
  return m && m[1] ? m[1] : undefined;
}

/** Per-move cutting load of a program ([R160]); arrays are indexed like `model.moves`. */
export interface MoveLoads {
  material: Material
  /** Removed volume (mm³). */
  volume: Float64Array
  /** Duration (s). */
  seconds: Float64Array
  /** Material removal rate (mm³/min). */
  mrr: Float32Array
  /** Estimated spindle power (W). */
  power: Float32Array
  /** Radial engagement estimate ae / D (0–1). */
  engagement: Float32Array
  /** Top of the colour scale (W): the 99th percentile of the power of moves that remove material. */
  scaleMax: number
}

/** Path length of a move in XY (mm). */
function xyLength(m: GCodeModel['moves'][number]): number {
  return m.arc ? Math.abs(m.arc.sweep) * m.arc.r : Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
}

/**
 * Loads from the removed volume and the deepest cell drop of each move ([R160]): MRR = V / t,
 * P = V / t(s) × kc, ae / D = V / (XY length × deepest drop × D), clamped to 0–1.
 */
export function buildMoveLoads(model: GCodeModel, volume: Float64Array, seconds: Float64Array,
                               material: Material, depth?: Float32Array): MoveLoads {
  const n = model.moves.length;
  const mrr = new Float32Array(n);
  const power = new Float32Array(n);
  const engagement = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = volume[i], t = seconds[i];
    if (v > 0 && t > 0) {
      mrr[i] = v / t * 60;
      power[i] = v / t * material.kc;
    }
    const m = model.moves[i];
    const len = xyLength(m), d = depth ? depth[i] : 0;
    if (v > 0 && len > 1e-6 && d > 1e-6 && m.toolDiameter > 0) {
      engagement[i] = Math.min(1, v / (len * d * m.toolDiameter));
    }
  }
  return {material, volume, seconds, mrr, power, engagement, scaleMax: loadScaleMax(power, volume)};
}

/** The colour scale's top (W): the 99th percentile of the power of moves removing material, or `limit`; at least 1 W. */
export function loadScaleMax(power: ArrayLike<number>, volume?: ArrayLike<number>, limit?: number): number {
  if (limit && limit > 0) {
    return limit;
  }
  const values: number[] = [];
  for (let i = 0; i < power.length; i++) {
    if (power[i] > 0 && (!volume || volume[i] > 0)) {
      values.push(power[i]);
    }
  }
  if (values.length == 0) {
    return 1;
  }
  values.sort((a, b) => a - b);
  const k = Math.min(values.length - 1, Math.ceil(0.99 * values.length) - 1);
  return Math.max(1, values[Math.max(0, k)]);
}

export const LOAD_COLORS = {
  low: [0.20, 0.72, 0.29] as [number, number, number],   // green
  mid: [0.98, 0.82, 0.15] as [number, number, number],   // yellow
  high: [0.86, 0.15, 0.15] as [number, number, number],  // red
};

/** Green → yellow → red for 0 → max / 2 → max and above ([P7]). */
export function loadColor(watts: number, max: number, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  const t = max > 0 ? Math.max(0, Math.min(1, watts / max)) : 0;
  const [a, b, u] = t < 0.5 ? [LOAD_COLORS.low, LOAD_COLORS.mid, t * 2] : [LOAD_COLORS.mid, LOAD_COLORS.high, t * 2 - 1];
  out[0] = a[0] + (b[0] - a[0]) * u;
  out[1] = a[1] + (b[1] - a[1]) * u;
  out[2] = a[2] + (b[2] - a[2]) * u;
  return out;
}

/** CSS colour for loadColor. */
export function loadCss(watts: number, max: number): string {
  const [r, g, b] = loadColor(watts, max);
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

/** Legend for the load scale ([P7]): 0, 25 %, 50 %, 75 % and ≥ max, in whole watts. */
export function loadLegend(max: number): { label: string, color: [number, number, number] }[] {
  return [0, 0.25, 0.5, 0.75, 1].map(f => ({
    label: `${f == 1 ? '\u2265' : ''}${Math.round(f * max)}`,
    color: loadColor(f * max, max),
  }));
}

export const formatWatts = (w: number) => `${Math.round(w)} W`;
export const formatMrr = (mrr: number) => `${Math.round(mrr)} mm\u00b3/min`;

export interface HotSpot {
  moveIndex: number
  /** 1-based program line. */
  line: number
  power: number
  mrr: number
  engagement: number
  opName: string
}

/** The `n` moves with the highest power (> 0), highest first ([R165]). */
export function hotSpots(model: GCodeModel, loads: MoveLoads, n = 5): HotSpot[] {
  const idx: number[] = [];
  for (let i = 0; i < loads.power.length; i++) {
    if (loads.power[i] > 0) {
      idx.push(i);
    }
  }
  idx.sort((a, b) => loads.power[b] - loads.power[a] || a - b);
  const ops = model.operations;
  return idx.slice(0, n).map(i => ({
    moveIndex: i,
    line: model.moves[i].line,
    power: loads.power[i],
    mrr: loads.mrr[i],
    engagement: loads.engagement[i],
    opName: ops.find(o => i >= o.startMove && i < o.endMove)?.name ?? '',
  }));
}

/** Per grid cell load of the height-grid stock ([R163]); -1 = never cut. */
export interface StockLoad {
  moves: MoveLoads
  nx: number
  ny: number
  cellLoad: Float32Array
  cellPeak: Float32Array
}

/**
 * Vertex colours of a height-grid mesh for a colour mode: the depth colours, or with the first
 * `nx × ny` vertices (the grid cells) that were cut coloured by their last or peak load ([R163]).
 */
export function stockLoadColors(depthColors: Float32Array, load: StockLoad, mode: StockColorMode, max = load.moves.scaleMax): Float32Array {
  if (mode == 'depth') {
    return depthColors;
  }
  const out = new Float32Array(depthColors);
  const cells = mode == 'peak' ? load.cellPeak : load.cellLoad;
  const n = Math.min(load.nx * load.ny, cells.length, out.length / 3);
  const c: [number, number, number] = [0, 0, 0];
  for (let v = 0; v < n; v++) {
    const w = cells[v];
    if (w >= 0) {
      loadColor(w, max, c);
      out[3 * v] = c[0];
      out[3 * v + 1] = c[1];
      out[3 * v + 2] = c[2];
    }
  }
  return out;
}
