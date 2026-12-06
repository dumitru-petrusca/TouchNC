import {GCodeModel, Move, MoveKind} from './gcodeModel';

/**
 * Job time estimate from the toolpath: each feed move at its F, each rapid at the machine's
 * rapid rate per axis. Acceleration, dwells and tool changes are not counted, so the real job
 * takes somewhat longer; it is shown as an approximate time.
 */

export interface RapidRates {
  /** Maximum rate per axis (mm/min). */
  x: number
  y: number
  z: number
}

export const DEFAULT_RAPID = 5000;

export interface JobTime {
  /** Total estimated time (s). */
  total: number
  /** Cumulative time (s) at the end of each move, in program order. */
  cumulative: Float64Array
  /** Character offset of the end of each move's line, in program order. */
  ends: Float64Array
}

function moveLength(m: Move): number {
  const dz = m.z1 - m.z0;
  if (m.arc) {
    const xy = Math.abs(m.arc.sweep) * m.arc.r;
    return Math.hypot(xy, dz);
  }
  return Math.hypot(m.x1 - m.x0, m.y1 - m.y0, dz);
}

/** Seconds for one move. */
export function moveTime(m: Move, rapid: RapidRates): number {
  if (m.kind == MoveKind.Rapid) {
    // all axes move together; the slowest axis sets the time
    const t = Math.max(Math.abs(m.x1 - m.x0) / rapid.x, Math.abs(m.y1 - m.y0) / rapid.y, Math.abs(m.z1 - m.z0) / rapid.z);
    return t * 60;
  }
  const f = m.feed ?? 0;
  return f > 0 ? moveLength(m) / f * 60 : 0;
}

export function estimateJobTime(model: GCodeModel, rapid: RapidRates): JobTime {
  const n = model.moves.length;
  const cumulative = new Float64Array(n);
  const ends = new Float64Array(n);
  let t = 0;
  model.moves.forEach((m, i) => {
    t += moveTime(m, rapid);
    cumulative[i] = t;
    ends[i] = m.end ?? 0;
  });
  return {total: t, cumulative, ends};
}

/** Estimated time (s) still to go when the controller has read up to `offset` characters of the file. */
export function remainingTime(job: JobTime, offset: number): number {
  // the last move that ends at or before the offset
  let lo = 0, hi = job.ends.length - 1, done = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (job.ends[mid] <= offset) {
      done = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, job.total - (done >= 0 ? job.cumulative[done] : 0));
}

/** 75 -> "1:15", 3725 -> "1:02:05". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
  const two = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(ss)}` : `${m}:${two(ss)}`;
}
