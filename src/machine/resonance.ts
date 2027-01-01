import {CANCEL_JOG_CMD, GET_STATUS_CMD, sendCommand, sendCommandAndGetStatus, sendHttpRequest} from '../http/http';
import {isOffline} from '../http/connection';
import {connectionChannel, State, StatusReportEvent, statusReportChannel} from '../events/eventbus';
import {messages} from '../messages/messages';
import {currentState, motionBlockReason} from './machine';

/**
 * The ear-based resonance test ([R383]–[R396], [D51]): one axis strokes back and forth at rising
 * feeds while the operator rates how rough each feed sounds (1–10). Everything here is in mm and mm/min.
 */

/** An axis's running settings, read from the controller ([R396]). */
export interface AxisSettings {
  stepsPerMm: number
  maxRate: number
  accel: number
}

/** The setup values ([R384]). */
export interface ResonanceSetup {
  axis: string
  minFeed: number
  maxFeed: number
  stepPct: number
  stroke: number
  timeS: number
}

/** One feed level: stroke `s`, `n` out-and-back pairs and whether the stroke is long enough to reach `feed` ([R385]). */
export interface LevelPlan {
  feed: number
  s: number
  n: number
  reached: boolean
}

export const IDLE_REASON = 'Machine must be Idle';
export const readingReason = (axis: string) => `Reading ${axis.toUpperCase()} settings\u2026`;
export const readFailedReason = (axis: string) => `Cannot read ${axis.toUpperCase()} settings from FluidNC`;
export const stoppedMessage = (reason: string) => `Resonance test stopped: ${reason}`;

/** A feed rounded to 0.01 mm/min: feeds are never rounded to whole mm/min ([R385]). */
export const roundFeed = (f: number) => Math.round(f * 100) / 100;

/** A feed with up to 2 decimals, trailing zeros trimmed: `16.5`, `1157.63`, `2000` ([R387], [R388]). */
export const formatFeed = (f: number) => String(roundFeed(f));

/** The feed levels from `min` up to `max` in `stepPct` % steps (0.01 mm/min), repeats skipped, `max` last ([R385]). */
export function feedLevels(min: number, max: number, stepPct: number): number[] {
  const out: number[] = [];
  const factor = 1 + stepPct / 100;
  const top = roundFeed(max);
  for (let k = 0; ; k++) {
    const f = roundFeed(min * Math.pow(factor, k));
    if (f >= top) break;
    if (out[out.length - 1] != f) out.push(f);
  }
  out.push(top);
  return out;
}

/** The Refine step: a fifth of the step of the sweep that found the band, at least 0.1 % ([R395]). */
export const refineStepPct = (parentStepPct: number) => Math.max(0.1, Math.round(parentStepPct / 5 * 1000) / 1000);

/** The stroke and repeat count for a level ([R385]). */
export function levelPlan(feed: number, stroke: number, timeS: number, accel: number): LevelPlan {
  const s = Math.min(stroke, feed * timeS / 120);
  const n = Math.max(1, Math.ceil(feed * timeS / (120 * s) - 1e-9));
  const v = feed / 60;
  return {feed, s, n, reached: !(accel > 0) || s >= v * v / accel};
}

/** The step rate at a feed ([R388]). */
export const stepRateHz = (feed: number, stepsPerMm: number) => Math.round(feed / 60 * stepsPerMm);

/** The jog lines of one level ([R387]): back to the start, then `n` out-and-back pairs. */
export function levelLines(axis: string, start: number, plan: LevelPlan): string[] {
  const a = axis.toUpperCase();
  const line = (pos: number) => `$J=G53 G21 F${formatFeed(plan.feed)} ${a}${pos.toFixed(3)}`;
  const lines = [line(start)];
  for (let i = 0; i < plan.n; i++) {
    lines.push(line(start + plan.s), line(start));
  }
  return lines;
}

/** A run of consecutive levels rated 1 or more, as level indexes ([R394]). */
export interface Band {
  first: number
  last: number
}

/** The bands of a sweep's ratings (one per level, 0 = unrated) ([R394]). */
export function bandsOf(ratings: number[]): Band[] {
  const bands: Band[] = [];
  ratings.forEach((r, k) => {
    if (!(r >= 1)) return;
    const last = bands[bands.length - 1];
    if (last && last.last == k - 1) last.last = k; else bands.push({first: k, last: k});
  });
  return bands;
}

/** A band in the sweep that found it: its feeds and ratings, the band's index range and the sweep's step. */
export interface SweptBand {
  levels: number[]
  ratings: number[]
  first: number
  last: number
  stepPct: number
}

/**
 * The bands as a value for the axis's `resonance_bands_mm_per_min` config key, as `<mean>+-<range>`
 * ([R399], [C2]): the rating-weighted mean feed to 0.01, and a range (rounded up to 0.01, at least
 * 0.01) that covers the band with each edge widened halfway to the neighbouring level of its sweep
 * (half the local step at the ends of the sweep), kept below the mean so `mean - range > 0`:
 * `resonance_bands_mm_per_min: 1057.5+-82.5 2000+-10.04`.
 */
export function bandsConfigLine(bands: SweptBand[]): string {
  const parts = bands.map(({levels, ratings, first, last, stepPct}) => {
    const f = (k: number) => levels[k];
    // the step beside a level when the sweep has no level on that side (a one-level sweep: its step %)
    const step = (k: number, toward: number) => levels[k + toward] != undefined
      ? Math.abs(levels[k + toward] - f(k))
      : levels[k - toward] != undefined ? Math.abs(f(k) - levels[k - toward]) : f(k) * stepPct / 100;
    const lo = first > 0 ? (f(first - 1) + f(first)) / 2 : f(first) - step(first, 1) / 2;
    const hi = last < levels.length - 1 ? (f(last) + f(last + 1)) / 2 : f(last) + step(last, -1) / 2;
    const mean = roundFeed(bandStats(levels, ratings, first, last).mean);
    let range = Math.max(0.01, Math.ceil(Math.max(mean - lo, hi - mean) * 100 - 1e-6) / 100);
    if (mean - range <= 0) range = Math.max(0.01, Math.floor((mean - 0.01) * 100 + 1e-6) / 100);
    return {mean, range};
  }).sort((a, b) => a.mean - b.mean);
  return `resonance_bands_mm_per_min: ${parts.map(p => `${formatFeed(p.mean)}+-${formatFeed(p.range)}`).join(' ')}`;
}

/** A band's figures in mm/min ([R397]). */
export interface BandStats {
  peakRating: number
  peakFeed: number
  mean: number
  std: number
  fwhm: number
}

/**
 * The figures of the band `first`–`last` of a sweep ([R397]): the peak (highest rating; tied levels
 * give their rating-weighted centre), the rating-weighted mean and standard deviation, and the full
 * width at half the peak rating, between the points (linearly interpolated on feed against the
 * neighbouring levels) where the rating falls below half the peak; a band at the end of the sweep
 * ends at its last level.
 */
export function bandStats(feeds: number[], ratings: number[], first: number, last: number): BandStats {
  const r = (k: number) => (k >= 0 && k < ratings.length ? ratings[k] || 0 : 0);
  let peakRating = 0, sumW = 0, sumWF = 0;
  for (let k = first; k <= last; k++) {
    peakRating = Math.max(peakRating, r(k));
    sumW += r(k);
    sumWF += r(k) * feeds[k];
  }
  const mean = sumW > 0 ? sumWF / sumW : feeds[first];
  let sumWD = 0;
  for (let k = first; k <= last; k++) sumWD += r(k) * (feeds[k] - mean) ** 2;
  const std = sumW > 0 ? Math.sqrt(sumWD / sumW) : 0;
  const peaks: number[] = [];
  for (let k = first; k <= last; k++) if (r(k) == peakRating) peaks.push(k);
  const peakFeed = peaks.reduce((a, k) => a + feeds[k], 0) / peaks.length;
  const half = peakRating / 2;
  const cross = (inside: number, outside: number) => {
    if (outside < 0 || outside >= feeds.length) return feeds[inside];
    const ri = r(inside), ro = r(outside);
    return feeds[outside] + (half - ro) / (ri - ro) * (feeds[inside] - feeds[outside]);
  };
  let lo = peaks[0];
  while (lo - 1 >= 0 && r(lo - 1) >= half) lo--;
  let hi = peaks[peaks.length - 1];
  while (hi + 1 < feeds.length && r(hi + 1) >= half) hi++;
  const fwhm = cross(hi, hi + 1) - cross(lo, lo - 1);
  return {peakRating, peakFeed, mean, std, fwhm};
}

/** `peak 1102.5 mm/min (14700 Hz), rating 6/10 · mean 1112.13 ± 38.6 mm/min (14828 ± 515 Hz) · FWHM 108.98 mm/min (1453 Hz)` ([R397]). */
export function formatStats(st: BandStats, stepsPerMm: number): string {
  const hz = (f: number) => stepRateHz(f, stepsPerMm);
  return `peak ${formatFeed(st.peakFeed)} mm/min (${hz(st.peakFeed)} Hz), rating ${st.peakRating}/10`
      + ` \u00b7 mean ${formatFeed(st.mean)} \u00b1 ${formatFeed(st.std)} mm/min (${hz(st.mean)} \u00b1 ${hz(st.std)} Hz)`
      + ` \u00b7 FWHM ${formatFeed(st.fwhm)} mm/min (${hz(st.fwhm)} Hz)`;
}

/** `1000–1103 mm/min (13333–14707 Hz)` or `2000 mm/min (26667 Hz)` ([R394]). */
export function formatBand(lo: number, hi: number, stepsPerMm: number): string {
  const hz = (f: number) => stepRateHz(f, stepsPerMm);
  return lo == hi
    ? `${formatFeed(lo)} mm/min (${hz(lo)} Hz)`
    : `${formatFeed(lo)}\u2013${formatFeed(hi)} mm/min (${hz(lo)}\u2013${hz(hi)} Hz)`;
}

const SETTING_KEYS: [keyof AxisSettings, string][] = [
  ['stepsPerMm', 'steps_per_mm'],
  ['maxRate', 'max_rate_mm_per_min'],
  ['accel', 'acceleration_mm_per_sec2'],
];

/** Reads an axis's running settings over plain HTTP ([R396]); rejects when one is missing or unparsable. */
export function readAxisSettings(axis: string): Promise<AxisSettings> {
  const a = axis.toLowerCase();
  return Promise.all(SETTING_KEYS.map(([, key]) => {
    const name = `$/axes/${a}/${key}`;
    return sendHttpRequest('/command?plain=' + encodeURIComponent(name)).then(reply => {
      const m = reply.match(/=\s*(-?\d+(?:\.\d*)?(?:e[-+]?\d+)?)/i);
      const value = m ? parseFloat(m[1]) : NaN;
      if (!reply.toLowerCase().includes(`axes/${a}/${key}`) || !isFinite(value) || value <= 0) {
        throw new Error(`Bad reply to ${name}: ${reply}`);
      }
      return value;
    });
  })).then(([stepsPerMm, maxRate, accel]) => ({stepsPerMm, maxRate, accel}));
}

/**
 * Why `Start` (or `Refine`) cannot start now, or undefined ([R386], [M94]): offline, motion
 * blocked ([R360]), not `Idle`, or the axis settings not read (yet).
 */
export function startBlockReason(axis: string, settings: AxisSettings | 'reading' | 'failed' | undefined,
                                 state: State = currentState): string | undefined {
  if (isOffline()) return 'Not connected to FluidNC';
  const blocked = motionBlockReason({}, state);
  if (blocked) return blocked;
  if (state.name != 'Idle') return IDLE_REASON;
  if (settings == 'failed') return readFailedReason(axis);
  if (settings == undefined || settings == 'reading') return readingReason(axis);
  return undefined;
}

/** The [M95] reason for a machine state or pins that end the sweep ([R391]); undefined when it may go on. */
export function abortReasonFor(state: State): string | undefined {
  const pins = state.pins ?? '';
  if (pins.includes('E') || pins.includes('F')) return 'E-Stop or fault input';
  switch (state.name) {
    case 'Idle':
    case 'Jog':
      return undefined;
    case 'Alarm':
      return 'alarm';
    case 'Door0':
    case 'Door1':
      return 'door open';
    case 'Hold':
      return 'feed hold';
    default:
      return `machine state ${state.name}`;
  }
}

export type SweepPhase = 'running' | 'paused' | 'done';

export interface SweepOptions {
  axis: string
  /** The axis machine position the strokes start from. */
  start: number
  levels: LevelPlan[]
  /** Called whenever what the sweep view shows changes. */
  onUpdate: () => void
  /** Called once when the sweep ends: Stop, the last level, or an abort ([M95] reason). */
  onDone: (abortReason?: string) => void
}

/**
 * Runs one sweep ([R387]–[R391]): sends each level's jog lines one at a time, starts the next level
 * on an `Idle` report after the level's last `ok`, and cancels with `0x85` on Pause, Back, Stop or an
 * abort (again when a line already sent is acknowledged after the cancel).
 */
export class ResonanceSweep {
  /** Each level's rating 1–10; unrated levels have none ([R389]). */
  readonly ratings = new Map<number, number>()
  level = 0
  phase: SweepPhase = 'running'
  /** A cancel is under way: waiting for an `Idle` report with no line outstanding. */
  cancelling = false
  abortReason?: string
  private readonly opts: SweepOptions
  private pending: string[] = []
  private outstanding = false
  /** A cancel was sent while a line was outstanding: cancel again once it is acknowledged. */
  private cancelAfterAck = false
  /** The level's lines are all acknowledged: the next `Idle` report ends the level. */
  private awaitingIdle = false
  /** Runs on the next `Idle` report once the cancel settled (Resume/Back). */
  private afterCancel?: () => void
  private readonly onStatus = (e: StatusReportEvent) => this.status(e.state)
  private readonly onConnection = (connected: boolean) => {
    if (!connected) this.abort('connection lost');
  }
  private readonly onBlur = () => this.pause()

  constructor(opts: SweepOptions) {
    this.opts = opts;
    statusReportChannel.register(this.onStatus, 'resonance');
    connectionChannel.register(this.onConnection, 'resonance');
    window.addEventListener('blur', this.onBlur);
    this.runLevel(0);
  }

  get levels(): LevelPlan[] {
    return this.opts.levels;
  }

  /** The current level's rating, 0 when unrated. */
  get rating(): number {
    return this.ratings.get(this.level) ?? 0;
  }

  /** The ratings as one number per level (0 = unrated). */
  ratingList(): number[] {
    return this.opts.levels.map((_, k) => this.ratings.get(k) ?? 0);
  }

  /** Rates a level (the current one by default) 1–10, or clears it with 0; the last rating wins ([R389]). */
  rate(rating: number, level = this.level) {
    if (this.phase == 'done' || !(level >= 0 && level < this.opts.levels.length)) return;
    if (rating >= 1 && rating <= 10) this.ratings.set(level, Math.round(rating));
    else if (rating == 0) this.ratings.delete(level);
    else return;
    this.opts.onUpdate();
  }

  pause() {
    if (this.phase != 'running' || this.cancelling) return;
    this.phase = 'paused';
    this.cancel();
    this.opts.onUpdate();
  }

  resume() {
    if (this.phase != 'paused' || this.cancelling) return;
    this.phase = 'running';
    this.whenSettled(() => this.runLevel(this.level));
  }

  back() {
    if (this.phase == 'done' || this.cancelling) return;
    const target = Math.max(0, this.level - 1);
    if (this.phase == 'running') this.cancel();
    this.phase = 'running';
    this.level = target;
    this.whenSettled(() => this.runLevel(target));
  }

  stop() {
    if (this.phase == 'done') return;
    this.cancel();
    this.finish();
  }

  /** Ends the sweep with an [M95] reason ([R391]); sends `0x85` only while connected. */
  abort(reason: string) {
    if (this.phase == 'done') return;
    this.abortReason = reason;
    messages.warning(stoppedMessage(reason));
    this.cancel();
    this.finish(reason);
  }

  private runLevel(k: number) {
    if (this.phase != 'running') return;
    this.level = k;
    this.cancelling = false;
    this.awaitingIdle = false;
    this.pending = levelLines(this.opts.axis, this.opts.start, this.opts.levels[k]);
    this.opts.onUpdate();
    this.sendNext();
  }

  private sendNext() {
    if (this.phase != 'running' || this.cancelling || this.outstanding) return;
    const line = this.pending.shift();
    if (line == undefined) return;
    this.outstanding = true;
    let promise: Promise<void>;
    try {
      promise = sendCommandAndGetStatus(line);
    } catch (e) {
      promise = Promise.reject(String((e as Error)?.message ?? e));
    }
    promise.then(() => {
      this.outstanding = false;
      if (this.cancelAfterAck) {
        // the acknowledged line may not show in a report yet: the current state can be a stale `Idle`,
        // so the cancel settles on the report the cancel asks for, not on it
        this.cancelAfterAck = false;
        this.sendCancel();
        return;
      }
      if (this.phase != 'running' || this.cancelling) return;
      if (this.pending.length == 0) {
        this.awaitingIdle = true;
      } else {
        this.sendNext();
      }
    }, reason => {
      this.outstanding = false;
      this.cancelAfterAck = false;
      const text = String(reason);
      if (this.phase == 'done') return;
      this.abort(isOffline() || text == 'Disconnected' ? 'connection lost' : `FluidNC error ${text}`);
    });
  }

  private status(state: State) {
    if (this.phase == 'done') return;
    const reason = isOffline() ? 'connection lost' : abortReasonFor(state);
    if (reason) {
      this.abort(reason);
      return;
    }
    if (state.name != 'Idle' || this.outstanding) return;
    if (this.cancelling) {
      this.cancelling = false;
      const next = this.afterCancel;
      this.afterCancel = undefined;
      if (next) next(); else this.opts.onUpdate();
      return;
    }
    if (this.awaitingIdle && this.phase == 'running') {
      this.awaitingIdle = false;
      if (this.level + 1 < this.opts.levels.length) {
        this.runLevel(this.level + 1);
      } else {
        this.finish();
      }
    }
  }

  /** Stops sending lines and sends `0x85` (and asks for a fresh report) ([R390]). */
  private cancel() {
    this.pending = [];
    this.awaitingIdle = false;
    this.afterCancel = undefined;
    this.cancelling = true;
    if (this.outstanding) this.cancelAfterAck = true;
    this.sendCancel();
  }

  private sendCancel() {
    if (isOffline()) return;
    sendCommand(CANCEL_JOG_CMD).catch(() => {});
    sendCommand(GET_STATUS_CMD).catch(() => {});
  }

  /** Runs `fn` once the cancel settled (an `Idle` report with no line outstanding), or now when nothing was cancelled. */
  private whenSettled(fn: () => void) {
    if (!this.cancelling) {
      fn();
    } else {
      this.afterCancel = fn;
      this.opts.onUpdate();
    }
  }

  private finish(abortReason?: string) {
    this.phase = 'done';
    this.pending = [];
    statusReportChannel.unregister(this.onStatus);
    connectionChannel.unregister(this.onConnection);
    window.removeEventListener('blur', this.onBlur);
    this.opts.onDone(abortReason);
  }
}
