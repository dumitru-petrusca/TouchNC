import {Coordinate} from '../../events/eventbus';
import {buildModel} from '../../toolpath/gcodeModel';
import {buildGridInput, computeHeightGrid} from '../../toolpath/heightGrid';
import {DEFAULT_RAPID, moveTime} from '../../toolpath/jobTime';
import type {StockBox} from '../../toolpath/stockBox';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {fmt, toolComment} from './nativeCamCommon';

/**
 * Load-based feed optimization ([R172]): keeps an operation's path but varies its feed. Cutting
 * moves are split into segments of at most `segmentMm` (arcs into sub-arcs), each segment's
 * spindle power is estimated from a height-grid simulation of the setup's in-process stock
 * ([R160]), and its feed becomes `F × clamp(target / P, minFactor, maxFactor)`. Segments that get
 * the same feed are merged back, so unchanged moves stay as they were.
 */

export type FeedOptTarget = 'median' | 'p75'

export interface FeedOptOptions {
  /** Target power: the op's time-weighted median or 75th-percentile segment power, or watts. */
  target: FeedOptTarget | number
  /** Lowest feed factor (0–1). */
  minFactor: number
  /** Highest feed factor: 1 reduces only; above 1 also speeds up light segments. */
  maxFactor: number
  /** Longest segment (mm). */
  segmentMm: number
  /** Specific cutting energy (W·s/mm³, [R161]). */
  kc: number
}

export const FEED_OPT_DEFAULTS: FeedOptOptions = {target: 'p75', minFactor: 0.5, maxFactor: 1, segmentMm: 1, kc: 0.7};

/** Feed factors are rounded to this step so neighbouring segments merge. */
const FACTOR_STEP = 0.05;
/** Segments removing less than this (mm³) carry no load estimate. */
const MIN_SEGMENT_VOLUME = 0.01;

export interface FeedOptReport {
  targetW: number
  peakBeforeW: number
  peakAfterW: number
  medianW: number
  secondsBefore: number
  secondsAfter: number
  /** Segments whose feed changed. */
  changed: number
  segments: number
}

export interface FeedOptResult {
  lines: string[]
  report: FeedOptReport
}

/** The op's feed-optimization options from its payload, or null when it is off. */
export function feedOptOptions(op: CamGenerateOpPayload): FeedOptOptions | null {
  if (!op.feedOptimize) return null;
  const minPct = op.feedOptMinPercent ?? FEED_OPT_DEFAULTS.minFactor * 100;
  const maxPct = op.feedOptMaxPercent ?? FEED_OPT_DEFAULTS.maxFactor * 100;
  return {
    target: op.feedOptTargetW != undefined && op.feedOptTargetW > 0 ? op.feedOptTargetW : op.feedOptTarget ?? FEED_OPT_DEFAULTS.target,
    minFactor: Math.max(0.05, Math.min(1, minPct / 100)),
    maxFactor: Math.max(1, Math.min(3, maxPct / 100)),
    segmentMm: FEED_OPT_DEFAULTS.segmentMm,
    kc: op.feedOptKc != undefined && op.feedOptKc > 0 ? op.feedOptKc : FEED_OPT_DEFAULTS.kc,
  };
}

/** The setup's raw stock as a simulation block. */
export function setupStockBox(setup: CamGenerateSetupPayload): StockBox {
  const {min, max} = setup.workStockBounds;
  const round = setup.stockShape == 'cylinder' || setup.stockShape == 'tube';
  return {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2], round,
    ...(setup.stockShape == 'tube' && setup.stockInnerDiameterMm ? {inner: setup.stockInnerDiameterMm} : {}),
  };
}

interface Motion {
  /** 0 rapid, 1 line, 2 CW arc, 3 CCW arc. */
  g: number
  x0: number, y0: number, z0: number
  x1: number, y1: number, z1: number
  /** Arc centre (absolute). */
  cx?: number
  cy?: number
  feed: number
  link: boolean
}

interface Item {
  raw: string
  motion?: Motion
  /** First piece index of a split motion and the number of pieces. */
  first?: number
  count?: number
  /** Position after the line. */
  end: [number, number, number]
}

const WORD_RE = /([GXYZIJF])\s*(-?\d*\.?\d+)/gi;

function stripComments(s: string): string {
  return s.replace(/\([^)]*\)/g, '').replace(/;.*$/, '');
}

/** Parses an op's lines, tracking the modal motion, position and feed. */
function parseLines(lines: string[]): Item[] {
  let g = -1;
  let x = NaN, y = NaN, z = NaN, f = 0;
  const items: Item[] = [];
  for (const raw of lines) {
    const code = stripComments(raw).trim();
    const w: Record<string, number> = {};
    let gWord: number | undefined;
    let m: RegExpExecArray | null;
    WORD_RE.lastIndex = 0;
    while ((m = WORD_RE.exec(code)) !== null) {
      const k = m[1].toUpperCase();
      const v = Number(m[2]);
      if (k == 'G') {
        if (v >= 0 && v <= 3 && Number.isInteger(v)) gWord = v;
      } else {
        w[k] = v;
      }
    }
    if (gWord != undefined) g = gWord;
    if (w.F != undefined) f = w.F;
    const moves = w.X != undefined || w.Y != undefined || w.Z != undefined;
    if (!moves || g < 0 || /^\s*[MT]/i.test(code) || /\bG(?:4|28|30|53|92)\b/i.test(code)) {
      items.push({raw, end: [x, y, z]});
      continue;
    }
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    const known = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
    if (known && Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)) {
      const motion: Motion = {g, x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, feed: f, link: /\(LINK\)/i.test(raw)};
      if (g >= 2) {
        motion.cx = x + (w.I ?? 0);
        motion.cy = y + (w.J ?? 0);
      }
      items.push({raw, motion, end: [nx, ny, nz]});
    } else {
      items.push({raw, end: [nx, ny, nz]});
    }
    x = nx;
    y = ny;
    z = nz;
  }
  return items;
}

function sweepOf(m: Motion): number {
  const a0 = Math.atan2(m.y0 - m.cy!, m.x0 - m.cx!);
  const a1 = Math.atan2(m.y1 - m.cy!, m.x1 - m.cx!);
  let sw = a1 - a0;
  if (m.g == 3) {
    while (sw <= 1e-9) sw += 2 * Math.PI;
  } else {
    while (sw >= -1e-9) sw -= 2 * Math.PI;
  }
  return sw;
}

function xyLength(m: Motion): number {
  if (m.g >= 2) {
    const r = Math.hypot(m.x0 - m.cx!, m.y0 - m.cy!);
    return Math.abs(sweepOf(m)) * r;
  }
  return Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
}

/** Point at fraction `u` (0–1) along a motion. */
function pointAt(m: Motion, u: number): [number, number, number] {
  const z = m.z0 + (m.z1 - m.z0) * u;
  if (u >= 1) return [m.x1, m.y1, m.z1];
  if (m.g >= 2) {
    const r = Math.hypot(m.x0 - m.cx!, m.y0 - m.cy!);
    const a = Math.atan2(m.y0 - m.cy!, m.x0 - m.cx!) + sweepOf(m) * u;
    return [m.cx! + r * Math.cos(a), m.cy! + r * Math.sin(a), z];
  }
  return [m.x0 + (m.x1 - m.x0) * u, m.y0 + (m.y1 - m.y0) * u, z];
}

function splittable(m: Motion): boolean {
  return m.g >= 1 && m.feed > 0 && !m.link && xyLength(m) > 1e-6;
}

/** One motion line from `(x0, y0)` to the end point (rounded), arcs checked for FluidNC's radius tolerance. */
function motionLine(g: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number,
                    cx: number | undefined, cy: number | undefined): string {
  const rx1 = Number(fmt(x1)), ry1 = Number(fmt(y1)), rz1 = Number(fmt(z1));
  const zPart = Math.abs(rz1 - z0) > 1e-4 ? ` Z${fmt(rz1)}` : '';
  if (g >= 2 && cx != undefined && cy != undefined) {
    const dx = rx1 - x0, dy = ry1 - y0;
    const chord = Math.hypot(dx, dy);
    let ux = cx, uy = cy;
    if (chord > 1e-4) {
      const mx = 0.5 * (x0 + rx1), my = 0.5 * (y0 + ry1);
      const nx = -dy / chord, ny = dx / chord;
      const proj = (cx - mx) * nx + (cy - my) * ny;
      ux = mx + proj * nx;
      uy = my + proj * ny;
    }
    const i = Number(fmt(ux - x0)), j = Number(fmt(uy - y0));
    const rs = Math.hypot(i, j), re = Math.hypot(rx1 - (x0 + i), ry1 - (y0 + j));
    if (rs >= 0.02 && Math.abs(re - rs) <= 0.002 && chord > 1e-4) {
      return `G${g} X${fmt(rx1)} Y${fmt(ry1)}${zPart} I${fmt(i)} J${fmt(j)}`;
    }
  }
  return `G1 X${fmt(rx1)} Y${fmt(ry1)}${zPart}`;
}

function percentile(values: { p: number, t: number }[], q: number): number {
  const v = values.filter(e => e.t > 0).sort((a, b) => a.p - b.p);
  const total = v.reduce((a, e) => a + e.t, 0);
  let acc = 0;
  for (const e of v) {
    acc += e.t;
    if (acc >= q * total) return e.p;
  }
  return v.length ? v[v.length - 1].p : 0;
}

/**
 * Optimizes the feeds of one operation's G-code lines ([R172]). `prior` are the operations cut
 * before it in the same setup (their removal is simulated first); `tool` is the op's tool.
 */
export function optimizeOpFeeds(
  lines: string[], tool: CamGenerateToolPayload, setup: CamGenerateSetupPayload,
  prior: Array<{ tool: CamGenerateToolPayload, lines: string[] }>, opts: FeedOptOptions,
): FeedOptResult {
  const items = parseLines(lines);
  // 1. Split cutting moves into pieces of at most segmentMm
  const pieces: Array<{ item: number, u0: number, u1: number }> = [];
  items.forEach((it, idx) => {
    const m = it.motion;
    if (!m || !splittable(m)) return;
    const n = Math.max(1, Math.ceil(xyLength(m) / opts.segmentMm - 1e-9));
    it.first = pieces.length;
    it.count = n;
    for (let k = 0; k < n; k++) pieces.push({item: idx, u0: k / n, u1: (k + 1) / n});
  });
  const empty: FeedOptReport = {
    targetW: 0, peakBeforeW: 0, peakAfterW: 0, medianW: 0, secondsBefore: 0, secondsAfter: 0, changed: 0, segments: 0,
  };
  if (pieces.length == 0) return {lines, report: empty};

  // 2. Simulation program: prior ops, then one line per piece (other op lines as they are)
  const sim: string[] = [];
  for (const p of prior) {
    sim.push(toolComment(p.tool), ...p.lines.map(l => stripComments(l)));
  }
  sim.push(toolComment(tool));
  const pieceLine = new Int32Array(pieces.length);  // 1-based program line of each piece
  items.forEach(it => {
    const m = it.motion;
    if (it.first == undefined || !m) {
      sim.push(stripComments(it.raw));
      return;
    }
    for (let k = 0; k < it.count!; k++) {
      const pc = pieces[it.first + k];
      const [ax, ay] = pointAt(m, pc.u0);
      const [bx, by, bz] = pointAt(m, pc.u1);
      const arc = m.g >= 2 ? ` I${(m.cx! - ax).toFixed(5)} J${(m.cy! - ay).toFixed(5)}` : '';
      sim.push(`G${m.g} X${bx.toFixed(5)} Y${by.toFixed(5)} Z${bz.toFixed(5)}${arc} F${m.feed}`);
      pieceLine[it.first + k] = sim.length;
    }
  });
  const stock = setupStockBox(setup);
  const model = buildModel(sim.join('\n'), new Coordinate(0, 0, stock.top + 25));
  const rapid = {x: DEFAULT_RAPID, y: DEFAULT_RAPID, z: DEFAULT_RAPID};
  const moveSec = new Float32Array(model.moves.length);
  model.moves.forEach((mv, i) => moveSec[i] = moveTime(mv, rapid));
  const {input} = buildGridInput(model, stock);
  input.moveSec = moveSec;
  const out = computeHeightGrid(input);
  const lineMove = new Map<number, number>();
  model.moves.forEach((mv, i) => lineMove.set(mv.line, i));

  // 3. Power per piece and the target
  const power = new Float64Array(pieces.length);
  const secs = new Float64Array(pieces.length);
  const loaded: { p: number, t: number }[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const mi = lineMove.get(pieceLine[k]);
    if (mi == undefined) continue;
    const v = out.moveVolume ? out.moveVolume[mi] : 0;
    const t = moveSec[mi];
    secs[k] = t;
    if (v >= MIN_SEGMENT_VOLUME && t > 0) {
      power[k] = v / t * opts.kc;
      loaded.push({p: power[k], t});
    }
  }
  if (loaded.length == 0) return {lines, report: {...empty, segments: pieces.length}};
  const medianW = percentile(loaded, 0.5);
  const targetW = typeof opts.target == 'number' ? opts.target : percentile(loaded, opts.target == 'p75' ? 0.75 : 0.5);
  const factor = new Float64Array(pieces.length);
  let changed = 0, peakBefore = 0, peakAfter = 0, secondsBefore = 0, secondsAfter = 0;
  for (let k = 0; k < pieces.length; k++) {
    const raw = power[k] > 0 ? targetW / power[k] : opts.maxFactor;
    let fct = Math.max(opts.minFactor, Math.min(opts.maxFactor, raw));
    fct = Math.max(opts.minFactor, Math.min(opts.maxFactor, Math.round(fct / FACTOR_STEP) * FACTOR_STEP));
    if (Math.abs(fct - 1) < 1e-9) fct = 1;
    factor[k] = fct;
    if (fct != 1) changed++;
    peakBefore = Math.max(peakBefore, power[k]);
    peakAfter = Math.max(peakAfter, power[k] * fct);
    secondsBefore += secs[k];
    secondsAfter += secs[k] / fct;
  }

  // 4. Re-emit: merge pieces of a move that share a feed; restate F wherever the modal feed changes
  const result: string[] = [];
  let modalF: number | null = null;
  let curX = NaN, curY = NaN, curZ = NaN;
  const withFeed = (line: string, feed: number | undefined): string => {
    const commentAt = line.indexOf('(');
    let code = commentAt >= 0 ? line.slice(0, commentAt).trimEnd() : line;
    const comment = commentAt >= 0 ? ' ' + line.slice(commentAt) : '';
    code = code.replace(/\s*F\s*-?\d*\.?\d+/i, '');
    if (feed != undefined && feed > 0 && feed !== modalF) {
      code += ` F${feed}`;
      modalF = feed;
    }
    return code + comment;
  };
  for (const it of items) {
    const m = it.motion;
    if (m) {
      if (it.first == undefined) {
        result.push(m.g == 0 ? it.raw : withFeed(it.raw, m.feed));
      } else {
        let k = 0;
        while (k < it.count!) {
          const fct = factor[it.first + k];
          let e = k;
          while (e + 1 < it.count! && factor[it.first + e + 1] == fct) e++;
          const u1 = pieces[it.first + e].u1;
          const sx = Number.isFinite(curX) ? curX : m.x0;
          const sy = Number.isFinite(curY) ? curY : m.y0;
          const sz = Number.isFinite(curZ) ? curZ : m.z0;
          const [bx, by, bz] = pointAt(m, u1);
          const whole = k == 0 && e == it.count! - 1;
          const text = whole ? it.raw : motionLine(m.g, sx, sy, sz, bx, by, bz, m.cx, m.cy);
          result.push(withFeed(text, Math.max(1, Math.round(m.feed * fct))));
          curX = Number(fmt(bx));
          curY = Number(fmt(by));
          curZ = Number(fmt(bz));
          k = e + 1;
        }
        continue;
      }
      [curX, curY, curZ] = it.end;
    } else {
      [curX, curY, curZ] = it.end;
      result.push(it.raw);
      // a feed word on a non-motion line still sets the modal feed
      const fm = stripComments(it.raw).match(/F\s*(-?\d*\.?\d+)/i);
      if (fm) modalF = Number(fm[1]);
    }
  }
  return {
    lines: result,
    report: {
      targetW, peakBeforeW: peakBefore, peakAfterW: peakAfter, medianW,
      secondsBefore, secondsAfter, changed, segments: pieces.length,
    },
  };
}

/** Short report for the op's result message, e.g. "Feed optimized to 32 W (P75): peak 87 → 41 W, 2:10 → 2:25". */
export function feedOptMessage(r: FeedOptReport, target: FeedOptOptions['target']): string {
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
  const label = typeof target == 'number' ? 'set' : target == 'p75' ? 'P75' : 'median';
  if (r.segments == 0 || r.targetW <= 0) return 'Feed optimization: no cutting load to optimize.';
  return `Feed optimized to ${Math.round(r.targetW)} W (${label}): peak ${Math.round(r.peakBeforeW)} → `
      + `${Math.round(r.peakAfterW)} W, cutting ${mmss(r.secondsBefore)} → ${mmss(r.secondsAfter)} `
      + `(${r.changed} of ${r.segments} segments changed).`;
}
