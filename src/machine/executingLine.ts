/**
 * Estimates which G-code block the machine is executing from a status report's work position
 * ([R362]). FluidNC's SD progress is the *read* position, several blocks ahead of the motion because
 * of the planner buffer, so the Flight Recorder looks back from the read line for the motion block
 * whose path (line or arc) passes closest to the reported position.
 */

/** How many motion blocks, ending at the read line, are candidates for the executing block. */
export const EXEC_LOOKBACK_BLOCKS = 16;
/** Distances (mm) closer than this are a tie: the earliest block wins. */
export const EXEC_TIE_EPS_MM = 0.001;

/** One motion block of a program, in work millimetres. Unknown coordinates are NaN. */
export interface MotionBlock {
  /** 1-based line number. */
  line: number;
  /** The line's text (trimmed, at most 120 characters). */
  text: string;
  start: number[];
  end: number[];
  /** G17 arc: centre (X, Y) and direction. */
  arc?: { cx: number; cy: number; cw: boolean };
}

const INCH_MM = 25.4;

function parseWords(code: string): { letter: string; value: number; raw: string }[] {
  const words: { letter: string; value: number; raw: string }[] = [];
  const re = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) != null) {
    words.push({letter: m[1], value: parseFloat(m[2]), raw: m[2]});
  }
  return words;
}

/** Parses the program's motion blocks, tracking modal `G90`/`G91`, `G20`/`G21`, motion mode and plane. */
export function parseMotionBlocks(content: string): MotionBlock[] {
  const blocks: MotionBlock[] = [];
  const pos = [NaN, NaN, NaN];
  let absolute = true;
  let scale = 1;
  let motion = 0;
  let plane = 17;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const rawText = lines[i];
    const code = rawText.replace(/\(.*?\)/g, ' ').replace(/;.*$/, '').toUpperCase();
    if (!/[A-Z]/.test(code)) continue;
    const words = parseWords(code);
    const gs = words.filter(w => w.letter == 'G').map(w => w.raw.replace(/^0+(?=\d)/, '').replace(/\.0+$/, ''));
    let nonMotionAxes = false;
    let unknownAfter = false;
    for (const g of gs) {
      switch (g) {
        case '20': scale = INCH_MM; break;
        case '21': scale = 1; break;
        case '90': absolute = true; break;
        case '91': absolute = false; break;
        case '17': plane = 17; break;
        case '18': plane = 18; break;
        case '19': plane = 19; break;
        case '0': case '1': case '2': case '3': motion = Number(g); break;
        case '80': motion = 80; break;
        case '10': case '92': case '43.1': case '4': nonMotionAxes = true; break;
        case '53': case '28': case '30': unknownAfter = true; break;
        default:
          if (/^38\.\d$/.test(g)) motion = 1;  // a probe move follows a straight line
          else if (/^8[1-9]$/.test(g)) motion = 81;
      }
    }
    const value = (letter: string) => words.find(w => w.letter == letter)?.value;
    const axisWords = ['X', 'Y', 'Z'].map(value);
    const hasAxes = axisWords.some(v => v != undefined);
    if (nonMotionAxes) continue;
    if (unknownAfter) {
      // machine-coordinate or home moves: the work position afterwards is not known from the program
      if (hasAxes || gs.includes('28') || gs.includes('30')) {
        axisWords.forEach((v, a) => { if (v != undefined || !gs.includes('53')) pos[a] = NaN; });
      }
      continue;
    }
    if (!hasAxes || motion == 80) continue;
    const start = [...pos];
    const end = axisWords.map((v, a) => v == undefined ? pos[a] : absolute ? v * scale : pos[a] + v * scale);
    const block: MotionBlock = {line: i + 1, text: rawText.replace(/\r$/, '').trim().slice(0, 120), start, end};
    if ((motion == 2 || motion == 3) && plane == 17 && Number.isFinite(start[0]) && Number.isFinite(start[1])) {
      const iw = value('I');
      const jw = value('J');
      const r = value('R');
      if (iw != undefined || jw != undefined) {
        block.arc = {cx: start[0] + (iw ?? 0) * scale, cy: start[1] + (jw ?? 0) * scale, cw: motion == 2};
      } else if (r != undefined) {
        const centre = arcCentreFromRadius(start, end, r * scale, motion == 2);
        if (centre) block.arc = {cx: centre[0], cy: centre[1], cw: motion == 2};
      }
    }
    blocks.push(block);
    for (let a = 0; a < 3; a++) pos[a] = end[a];
  }
  return blocks;
}

function arcCentreFromRadius(start: number[], end: number[], r: number, cw: boolean): number[] | undefined {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const d = Math.hypot(dx, dy);
  if (!(d > 0) || Math.abs(r) < d / 2 - 1e-9) return undefined;
  const h = Math.sqrt(Math.max(0, r * r - (d / 2) * (d / 2)));
  const mx = start[0] + dx / 2;
  const my = start[1] + dy / 2;
  // G2 with a positive R takes the short way (centre to the right of the chord), negative R the long way
  const sign = (cw ? 1 : -1) * (r > 0 ? 1 : -1);
  return [mx + sign * h * dy / d, my - sign * h * dx / d];
}

function pointDistance(p: number[], q: number[]): number {
  let sum = 0;
  for (let a = 0; a < 3; a++) {
    if (Number.isFinite(q[a]) && Number.isFinite(p[a])) sum += (p[a] - q[a]) ** 2;
  }
  return Math.sqrt(sum);
}

function segmentDistance(p: number[], s: number[], e: number[]): number {
  const d = [e[0] - s[0], e[1] - s[1], e[2] - s[2]];
  const len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  let t = len2 > 0 ? ((p[0] - s[0]) * d[0] + (p[1] - s[1]) * d[1] + (p[2] - s[2]) * d[2]) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return pointDistance(p, [s[0] + t * d[0], s[1] + t * d[1], s[2] + t * d[2]]);
}

const TAU = Math.PI * 2;
const wrap = (a: number) => ((a % TAU) + TAU) % TAU;

function arcDistance(p: number[], b: MotionBlock): number {
  const {cx, cy, cw} = b.arc!;
  const s = b.start;
  const e = b.end;
  const radius = Math.hypot(s[0] - cx, s[1] - cy);
  const a0 = Math.atan2(s[1] - cy, s[0] - cx);
  const a1 = Math.atan2(e[1] - cy, e[0] - cx);
  let sweep = cw ? wrap(a0 - a1) : wrap(a1 - a0);
  if (sweep < 1e-9) sweep = TAU;  // full circle
  const ap = Math.atan2(p[1] - cy, p[0] - cx);
  const along = cw ? wrap(a0 - ap) : wrap(ap - a0);
  if (along > sweep) {
    return Math.min(pointDistance(p, s), pointDistance(p, e));
  }
  const radial = Math.hypot(p[0] - cx, p[1] - cy) - radius;
  const z = s[2] + (e[2] - s[2]) * (along / sweep);
  const dz = Number.isFinite(z) && Number.isFinite(p[2]) ? p[2] - z : 0;
  return Math.hypot(radial, dz);
}

/** Distance (mm) from work position `p` to block `b`'s path. */
export function blockDistance(p: number[], b: MotionBlock): number {
  if (!b.end.every(Number.isFinite)) {
    return pointDistance(p, b.end);
  }
  if (!b.start.every(Number.isFinite)) {
    // an axis whose start is unknown (before its first move) is taken not to move
    return segmentDistance(p, b.start.map((v, a) => Number.isFinite(v) ? v : b.end[a]), b.end);
  }
  return b.arc ? arcDistance(p, b) : segmentDistance(p, b.start, b.end);
}

let cachedContent = '';
let cachedBlocks: MotionBlock[] = [];

function motionBlocks(content: string): MotionBlock[] {
  if (content !== cachedContent) {
    cachedBlocks = parseMotionBlocks(content);
    cachedContent = content;
  }
  return cachedBlocks;
}

/**
 * The block the machine is most likely executing ([R362]): among the last
 * [EXEC_LOOKBACK_BLOCKS] motion blocks up to `readLine` (1-based), the one whose path is closest to
 * `wpos` (work mm), ties going to the earliest. Undefined when no motion block precedes `readLine`.
 */
export function estimateExecutingLine(content: string, readLine: number, wpos: number[]): { line: number; text: string } | undefined {
  if (!content || !wpos || wpos.length < 3) return undefined;
  const blocks = motionBlocks(content);
  let lo = 0;
  let hi = blocks.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].line <= readLine) {
      last = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (last < 0) return undefined;
  let best = -1;
  let bestDistance = Infinity;
  for (let i = Math.max(0, last - EXEC_LOOKBACK_BLOCKS + 1); i <= last; i++) {
    const d = blockDistance(wpos, blocks[i]);
    if (d < bestDistance - EXEC_TIE_EPS_MM) {
      best = i;
      bestDistance = d;
    }
  }
  return best < 0 ? undefined : {line: blocks[best].line, text: blocks[best].text};
}
