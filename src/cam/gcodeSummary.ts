
/**
 * G-code inspection for the CAM agent's `get_gcode` tool ([R321]): move counts, tool changes, Z and
 * feed ranges, spindle speeds, cycle-time estimate, arc stats and "chord runs" (short G1 XY moves
 * that lie on a circle, i.e. faceted arcs), plus per-operation line ranges from `(OP …)` markers.
 */

/** A chord run: ≥ {@link CHORD_RUN_MIN} consecutive short G1 XY moves fitting one circle ([R321]). */
export interface ChordRun {
  fromLine: number
  toLine: number
  chords: number
  radiusMm: number
  centerMm: [number, number]
  zMm: number
}

export interface GcodeSummary {
  lines: number
  moves: { G0: number, G1: number, G2: number, G3: number, G38: number }
  m6: number
  toolChanges: Array<{ line: number, tool: number | null }>
  tools: number[]
  zMinMm: number | null
  zMaxMm: number | null
  feedMmPerMin: { min: number, max: number } | null
  spindleRpm: number[]
  estimatedCycleTime: string
  arcs: { count: number, minRadiusMm: number | null, maxRadiusMm: number | null }
  chordRuns: ChordRun[]
}

/** Chords shorter than this (mm, XY) may be facets of an arc. */
export const CHORD_MAX_MM = 3;
/** Minimum consecutive chords reported as a run. */
export const CHORD_RUN_MIN = 5;
/** Every vertex of a run lies within this distance (mm) of the fitted circle. */
export const CHORD_FIT_TOL_MM = 0.05;
const RAPID_MM_PER_MIN = 5000;
const MAX_CHORD_RUNS = 20;

const r3 = (n: number) => Math.round(n * 1000) / 1000 || 0;

/** `hh:mm:ss`, like the generator's op cycle times. */
function formatCycleTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const two = (v: number) => String(v).padStart(2, '0');
  return `${two(Math.floor(s / 3600))}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

/** Strips `( … )` and `;` comments and upper-cases the line. */
function codePart(line: string): string {
  return line.replace(/\([^)]*\)/g, ' ').replace(/;.*$/, '').toUpperCase();
}

type Words = Array<[string, number]>;

function words(code: string): Words {
  const out: Words = [];
  const re = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) out.push([m[1], Number(m[2])]);
  return out;
}

/**
 * Summarises lines `from`..`to` (1-based, inclusive) of `lines`; modal state (position, motion mode,
 * feed, tool) is tracked from line 1 so a slice (one operation) starts from the right position.
 */
export function summarizeGcode(lines: string[], from = 1, to = lines.length): GcodeSummary {
  const moves = {G0: 0, G1: 0, G2: 0, G3: 0, G38: 0};
  let m6 = 0;
  const toolChanges: Array<{ line: number, tool: number | null }> = [];
  const tools = new Set<number>();
  let zMin = Infinity, zMax = -Infinity;
  let fMin = Infinity, fMax = -Infinity;
  const rpms = new Set<number>();
  let arcCount = 0, rMin = Infinity, rMax = -Infinity;
  let seconds = 0;
  const chordRuns: ChordRun[] = [];

  let motion: number | null = null;  // 0, 1, 2, 3 or 38
  let pos: [number | null, number | null, number | null] = [null, null, null];
  let feed: number | null = null;
  let tool: number | null = null;
  let absolute = true;

  // current chord run: vertices and the line of each chord
  let runPts: Array<[number, number]> = [];
  let runLines: number[] = [];
  let runZ = 0;
  const flushRun = () => {
    if (runLines.length >= CHORD_RUN_MIN) chordRuns.push(...findChordRuns(runPts, runLines, runZ));
    runPts = [];
    runLines = [];
  };

  for (let i = 0; i < Math.min(to, lines.length); i++) {
    const lineNo = i + 1;
    const inRange = lineNo >= from;
    const w = words(codePart(lines[i]));
    if (w.length == 0) continue;
    let lineMotion: number | null = null;
    let hasM6 = false;
    const axis: Record<string, number> = {};
    for (const [k, v] of w) {
      if (k == 'G') {
        if (v == 0 || v == 1 || v == 2 || v == 3) lineMotion = v;
        else if (Math.floor(v) == 38) lineMotion = 38;
        else if (v == 90) absolute = true;
        else if (v == 91) absolute = false;
        else if (v == 80) motion = null;
      } else if (k == 'M' && v == 6) {
        hasM6 = true;
      } else if (k == 'T') {
        tool = v;
      } else if (k == 'S') {
        if (inRange && v > 0) rpms.add(v);
      } else if (k == 'F') {
        if (v > 0) feed = v;
      } else {
        axis[k] = v;
      }
    }
    if (hasM6 && inRange) {
      m6++;
      toolChanges.push({line: lineNo, tool});
      if (tool != null) tools.add(tool);
    }
    const hasAxis = axis.X !== undefined || axis.Y !== undefined || axis.Z !== undefined;
    if (lineMotion != null) motion = lineMotion;
    // G4 P… / G53 / G10 lines carry no motion of the modal group
    if (!hasAxis || motion == null || w.some(([k, v]) => k == 'G' && (v == 4 || v == 10 || v == 53 || v == 28 || v == 30))) {
      continue;
    }
    const target = [0, 1, 2].map(a => {
      const v = axis['XYZ'[a]];
      if (v === undefined) return pos[a];
      if (absolute) return v;
      return pos[a] == null ? null : pos[a]! + v;
    }) as [number | null, number | null, number | null];
    const known = pos.every(v => v != null) && target.every(v => v != null);
    const [x0, y0, z0] = pos as number[];
    const [x1, y1, z1] = target as number[];

    let isChord = false;
    if (inRange) {
      if (motion == 0) moves.G0++;
      else if (motion == 1) moves.G1++;
      else if (motion == 2) moves.G2++;
      else if (motion == 3) moves.G3++;
      else if (motion == 38) moves.G38++;
      if (target[2] != null) {
        zMin = Math.min(zMin, target[2]);
        zMax = Math.max(zMax, target[2]);
      }
      if ((motion == 1 || motion == 2 || motion == 3) && feed != null) {
        fMin = Math.min(fMin, feed);
        fMax = Math.max(fMax, feed);
      }
      let dist = known ? Math.hypot(x1 - x0, y1 - y0, z1 - z0) : 0;
      if (motion == 2 || motion == 3) {
        arcCount++;
        let r: number | undefined;
        let cx: number | undefined, cy: number | undefined;
        if (axis.R !== undefined) r = Math.abs(axis.R);
        else if (known && (axis.I !== undefined || axis.J !== undefined)) {
          cx = x0 + (axis.I ?? 0);
          cy = y0 + (axis.J ?? 0);
          r = Math.hypot(x0 - cx, y0 - cy);
        }
        if (r != undefined && r > 1e-9) {
          rMin = Math.min(rMin, r);
          rMax = Math.max(rMax, r);
          if (known && cx != undefined && cy != undefined) {
            const a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
            let sw = motion == 3 ? a1 - a0 : a0 - a1;
            while (sw <= 1e-9) sw += 2 * Math.PI;
            dist = Math.hypot(r * sw, z1 - z0);
          }
        }
      }
      const rate = motion == 0 ? RAPID_MM_PER_MIN : feed;
      if (rate && rate > 0) seconds += dist / rate * 60;

      if (motion == 1 && known && Math.abs(z1 - z0) < 1e-6) {
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len > 1e-4 && len < CHORD_MAX_MM) {
          isChord = true;
          if (runLines.length > 0 && Math.abs(z1 - runZ) > 1e-6) flushRun();
          if (runLines.length == 0) {
            runPts = [[x0, y0]];
            runZ = z1;
          }
          runPts.push([x1, y1]);
          runLines.push(lineNo);
        }
      }
    }
    if (!isChord) flushRun();
    pos = target;
  }
  flushRun();

  return {
    lines: Math.max(0, Math.min(to, lines.length) - from + 1),
    moves,
    m6,
    toolChanges,
    tools: [...tools].sort((a, b) => a - b),
    zMinMm: zMin == Infinity ? null : r3(zMin),
    zMaxMm: zMax == -Infinity ? null : r3(zMax),
    feedMmPerMin: fMin == Infinity ? null : {min: r3(fMin), max: r3(fMax)},
    spindleRpm: [...rpms].sort((a, b) => a - b),
    estimatedCycleTime: formatCycleTime(seconds),
    arcs: {count: arcCount, minRadiusMm: rMin == Infinity ? null : r3(rMin), maxRadiusMm: rMax == -Infinity ? null : r3(rMax)},
    chordRuns: chordRuns.slice(0, MAX_CHORD_RUNS),
  };
}

function circleFrom3(a: [number, number], b: [number, number], c: [number, number]): { cx: number, cy: number, r: number } | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a[0] * a[0] + a[1] * a[1], b2 = b[0] * b[0] + b[1] * b[1], c2 = c[0] * c[0] + c[1] * c[1];
  const cx = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const cy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  return {cx, cy, r: Math.hypot(a[0] - cx, a[1] - cy)};
}

const cross = (a: [number, number], b: [number, number], c: [number, number]) =>
  (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);

/** Largest distance of vertices `i..j` from circle `c`. */
function maxErr(pts: Array<[number, number]>, i: number, j: number, c: { cx: number, cy: number, r: number }): number {
  let e = 0;
  for (let k = i; k <= j; k++) e = Math.max(e, Math.abs(Math.hypot(pts[k][0] - c.cx, pts[k][1] - c.cy) - c.r));
  return e;
}

/**
 * Circular sub-runs of one run of short chords (`pts` has one more vertex than `lineNos`): a circle
 * through three consecutive vertices grows while each next vertex stays within
 * {@link CHORD_FIT_TOL_MM} of it, turns the same way by at most 90° per chord and the sweep stays
 * under a full turn; the circle through the run's first, middle and last vertex is reported when it
 * fits every vertex. Like the native arc fitter ([R159]); a local copy keeps the WASM geometry
 * engine out of the agent's module graph. O(n) per run.
 */
export function findChordRuns(pts: Array<[number, number]>, lineNos: number[], z: number): ChordRun[] {
  const tol = CHORD_FIT_TOL_MM;
  const out: ChordRun[] = [];
  const n = pts.length;
  let i = 0;
  while (i + CHORD_RUN_MIN < n) {
    const c = circleFrom3(pts[i], pts[i + 1], pts[i + 2]);
    let end = i + 2;
    if (c && c.r < 1e5) {
      const turn = Math.sign(cross(pts[i], pts[i + 1], pts[i + 2]));
      const ang = (p: [number, number]) => Math.atan2(p[1] - c.cy, p[0] - c.cx);
      const step = (a0: number, a1: number) => {
        let d = turn > 0 ? a1 - a0 : a0 - a1;
        while (d < 0) d += 2 * Math.PI;
        while (d >= 2 * Math.PI) d -= 2 * Math.PI;
        return d;
      };
      let sweep = step(ang(pts[i]), ang(pts[i + 1])) + step(ang(pts[i + 1]), ang(pts[i + 2]));
      for (let k = i + 3; k < n; k++) {
        if (Math.abs(Math.hypot(pts[k][0] - c.cx, pts[k][1] - c.cy) - c.r) > tol) break;
        if (Math.sign(cross(pts[k - 2], pts[k - 1], pts[k])) != turn) break;
        const da = step(ang(pts[k - 1]), ang(pts[k]));
        if (da <= 1e-9 || da > Math.PI / 2 || sweep + da >= 2 * Math.PI - 1e-6) break;
        sweep += da;
        end = k;
      }
    }
    if (c && end - i >= CHORD_RUN_MIN) {
      const refined = circleFrom3(pts[i], pts[Math.floor((i + end) / 2)], pts[end]);
      const fit = refined && maxErr(pts, i, end, refined) <= tol + 1e-9 ? refined : c;
      out.push({
        fromLine: lineNos[i],
        toLine: lineNos[end - 1],
        chords: end - i,
        radiusMm: r3(fit.r),
        centerMm: [r3(fit.cx), r3(fit.cy)],
        zMm: r3(z),
      });
      i = end;
    } else {
      i++;
    }
  }
  return out;
}

/** Line range (1-based, inclusive) of one operation in a posted program. */
export interface OperationLines {
  id: number
  name: string
  fromLine: number
  toLine: number
}

/** Tool-change, spindle and end-of-program lines that precede the next operation's marker. */
const PREAMBLE_RE = /^(\(.*\)|M0?9|M0?5|M30|M0?2|T\d+\s*M0?6|G90\s+G54|G90\s+G0\s+Z[-\d.]+|M0?[34]\s+S\d+|G4\s+P[\d.]+)$/i;

/**
 * Line ranges of each generated operation from the `(OP …)` markers ([R116]): `ops` are the
 * generated (status `ok`, non-context) operations in program order. Each range starts at its marker
 * and ends at its last line before the next operation's tool-change/spindle preamble (or the end
 * block).
 */
export function operationLineRanges(lines: string[], ops: Array<{ id: number | null, name: string }>): OperationLines[] {
  const markers: number[] = [];
  lines.forEach((l, k) => {
    if (/^\(OP\b/i.test(l.trim())) markers.push(k);
  });
  if (markers.length == 0) return [];
  // one marker per op normally; otherwise pair by name in order
  let pairs: Array<[number, { id: number | null, name: string }]>;
  if (markers.length == ops.length) {
    pairs = markers.map((m, k) => [m, ops[k]]);
  } else {
    pairs = [];
    let k = 0;
    const clean = (s: string) => s.replace(/[()]/g, '').trim().toLowerCase();
    for (const op of ops) {
      while (k < markers.length && clean(lines[markers[k]].trim().replace(/^\(OP\s*/i, '')) != clean(op.name)) k++;
      if (k >= markers.length) break;
      pairs.push([markers[k], op]);
      k++;
    }
  }
  const out: OperationLines[] = [];
  pairs.forEach(([m, op], k) => {
    if (op.id == null) return;
    const next = k + 1 < pairs.length ? pairs[k + 1][0] : lines.length;
    let end = next - 1;
    while (end > m && (lines[end].trim() == '' || PREAMBLE_RE.test(lines[end].trim()))) end--;
    out.push({id: op.id, name: op.name, fromLine: m + 1, toLine: end + 1});
  });
  return out;
}
