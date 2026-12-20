import {GCodeModel, MoveKind} from './gcodeModel';
import {StockBox, stockTopAt} from './stockBox';

/**
 * Checks a G-code program before it runs, for things FluidNC rejects (unsupported codes, invalid
 * arcs, missing feed rates, over-long lines) and for things likely to damage the tool or the work
 * (cutting with the spindle off, rapids into the stock, cutting through the stock, leaving the
 * machine's travel). Whether the shank above the flutes hits the stock depends on what earlier
 * moves removed, so the stock simulations check that (stockSim.ts, heightGrid.ts).
 */

export type Severity = 'error' | 'warning';

export interface Issue {
  severity: Severity
  message: string
  /** 1-based line numbers where it happens (all of them). */
  lines: number[]
}

/** Machine travel in machine coordinates, and the current work offset (machine = work + wco). */
export interface MachineEnvelope {
  min: [number, number]
  max: [number, number]
  wco: [number, number]
}

// G and M codes FluidNC accepts (GRBL 1.1 plus FluidNC's tool change and I/O codes)
const SUPPORTED_G = new Set([0, 1, 2, 3, 4, 10, 17, 18, 19, 20, 21, 28, 28.1, 30, 30.1, 38.2, 38.3, 38.4, 38.5,
  40, 43.1, 49, 53, 54, 55, 56, 57, 58, 59, 61, 80, 90, 91, 91.1, 92, 92.1, 93, 94]);
const SUPPORTED_M = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 30, 56, 61, 62, 63, 64, 65, 67, 68]);
const LETTERS = new Set('ABCFGHIJKLMNPQRSTXYZ');

/** Why a common but unsupported code is rejected, to make the message useful. */
const UNSUPPORTED_REASON: { [code: string]: string } = {
  G41: 'cutter compensation', G42: 'cutter compensation', G43: 'tool length offset from a table (use G43.1)',
  G64: 'path blending', G96: 'constant surface speed', G97: 'spindle RPM mode', G98: 'canned cycle return',
  G99: 'canned cycle return', G73: 'canned cycle', G76: 'canned cycle', G81: 'canned cycle (drilling)',
  G82: 'canned cycle (drilling)', G83: 'canned cycle (peck drilling)', G84: 'canned cycle (tapping)',
  G85: 'canned cycle', G86: 'canned cycle', G87: 'canned cycle', G88: 'canned cycle', G89: 'canned cycle',
  G52: 'local offset', G68: 'coordinate rotation', G69: 'coordinate rotation', G15: 'polar coordinates',
  G16: 'polar coordinates', G50: 'scaling', G51: 'scaling', M98: 'subprogram call', M99: 'subprogram return',
};

const MAX_LINE = 255;

class IssueList {
  private map = new Map<string, Issue>();

  add(severity: Severity, message: string, line?: number) {
    const key = severity + message;
    let issue = this.map.get(key);
    if (!issue) {
      this.map.set(key, issue = {severity, message, lines: []});
    }
    if (line != undefined && issue.lines[issue.lines.length - 1] != line) {
      issue.lines.push(line);
    }
  }

  list(): Issue[] {
    return [...this.map.values()].sort((a, b) =>
        (a.severity == b.severity ? 0 : a.severity == 'error' ? -1 : 1) || (a.lines[0] ?? 0) - (b.lines[0] ?? 0));
  }
}

const fmtCode = (letter: string, v: number) => letter + (Number.isInteger(v) ? v : v.toFixed(1));

/**
 * A rapid below the stock top goes into material: always for the plain stock box; with a starting
 * solid's top surface ([R198], [R211], [R230]) only where it dips below that surface (sampled every
 * 0.5 mm along the move).
 */
function rapidIntoMaterial(stock: StockBox | undefined, m: { x0: number, y0: number, z0: number, x1: number, y1: number, z1: number }): boolean {
  if (!stock?.startTop) return true;
  const n = Math.max(1, Math.ceil(Math.hypot(m.x1 - m.x0, m.y1 - m.y0, m.z1 - m.z0) / 0.5));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const x = m.x0 + t * (m.x1 - m.x0), y = m.y0 + t * (m.y1 - m.y0), z = m.z0 + t * (m.z1 - m.z0);
    if (z < stockTopAt(stock, x, y) - 1e-6) return true;
  }
  return false;
}

export function validateProgram(gcode: string, model: GCodeModel, stock?: StockBox, machine?: MachineEnvelope): Issue[] {
  const issues = new IssueList();
  const lines = gcode.split('\n');

  // ---- line by line: words, codes, modal state
  let motion = 0;
  let feed = 0;
  let inverseTime = false;
  let spindleOn = false;
  let speed = 0;
  let programEnd = false;
  const spindleAfterLine: boolean[] = [false];  // index = line number
  const speedAfterLine: number[] = [0];

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.length > MAX_LINE) {
      issues.add('error', `Line longer than ${MAX_LINE} characters`, line);
    }
    let text = raw.replace(/\(.*?\)/g, '').replace(/;.*$/, '').trim().toUpperCase();
    if (text.startsWith('/')) {
      text = text.substring(1).trim();  // block delete
    }
    if (text == '' || text == '%') {
      spindleAfterLine[line] = spindleOn;
      speedAfterLine[line] = speed;
      return;
    }
    if (text.startsWith('$')) {
      issues.add('warning', 'FluidNC commands ($...) inside the program', line);
      spindleAfterLine[line] = spindleOn;
      speedAfterLine[line] = speed;
      return;
    }
    if (/[#\[<]/.test(text) || /^O\d/.test(text)) {
      issues.add('warning', 'Parameters, expressions or O-words: not checked', line);
      spindleAfterLine[line] = spindleOn;
      speedAfterLine[line] = speed;
      return;
    }

    const words: [string, number][] = [];
    const leftover = text.replace(/([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g, (_, letter: string, num: string) => {
      words.push([letter, parseFloat(num)]);
      return '';
    }).replace(/\s+/g, '');
    if (leftover != '') {
      issues.add('error', `Unreadable text "${leftover.substring(0, 12)}"`, line);
    }

    let hasAxis = false, motionOnLine: number | undefined = undefined, fOnLine = false;
    for (const [letter, v] of words) {
      if (!LETTERS.has(letter)) {
        issues.add('error', `Unsupported word ${letter}`, line);
        continue;
      }
      if (letter == 'G') {
        const g = Math.round(v * 10) / 10;
        if (!SUPPORTED_G.has(g)) {
          const code = fmtCode('G', g);
          issues.add('error', `${code} is not supported${UNSUPPORTED_REASON[code] ? ` (${UNSUPPORTED_REASON[code]})` : ''}`, line);
        } else if ([0, 1, 2, 3, 38.2, 38.3, 38.4, 38.5, 80].includes(g)) {
          motionOnLine = g;
        } else if (g == 93) {
          inverseTime = true;
        } else if (g == 94) {
          inverseTime = false;
        } else if (g == 53) {
          issues.add('warning', 'G53 moves in machine coordinates: correct only if the machine is homed', line);
        } else if (g == 28 || g == 30) {
          issues.add('warning', `${fmtCode('G', g)} moves to a stored machine position: make sure it is set and safe`, line);
        }
      } else if (letter == 'M') {
        const m = Math.round(v);
        if (!SUPPORTED_M.has(m)) {
          const code = fmtCode('M', m);
          issues.add('error', `${code} is not supported${UNSUPPORTED_REASON[code] ? ` (${UNSUPPORTED_REASON[code]})` : ''}`, line);
        } else if (m == 3 || m == 4) {
          spindleOn = true;
        } else if (m == 5) {
          spindleOn = false;
        } else if (m == 2 || m == 30) {
          programEnd = true;
          spindleOn = false;
        }
      } else if (letter == 'F') {
        feed = v;
        fOnLine = true;
      } else if (letter == 'S') {
        speed = v;
      } else if ('XYZABC'.includes(letter)) {
        hasAxis = true;
      }
    }
    if (motionOnLine != undefined) {
      motion = motionOnLine;
    }
    if (hasAxis && (motion == 1 || motion == 2 || motion == 3)) {
      if (inverseTime ? !fOnLine : !(feed > 0)) {
        issues.add('error', inverseTime ? 'Inverse-time (G93) move without an F word' : 'Feed move without a feed rate (F)', line);
      }
    }
    spindleAfterLine[line] = spindleOn;
    speedAfterLine[line] = speed;
  });

  // ---- arcs FluidNC would reject
  for (const arc of model.badArcs) {
    issues.add('error', 'Invalid arc: the end point is not on the circle', arc.line);
  }

  // ---- motion against the stock
  const top = stock?.top ?? 0;
  let cuts = false;
  for (const m of model.moves) {
    const below = Math.min(m.z0, m.z1) < top - 1e-6;
    if (!below) {
      continue;
    }
    cuts = true;
    const sideways = !!m.arc || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6;
    if (m.kind == MoveKind.Rapid && (sideways || m.z1 < m.z0) && rapidIntoMaterial(stock, m)) {
      issues.add('error', 'Rapid move (G0) into the stock', m.line);
    }
    if (!spindleAfterLine[m.line] && (m.kind != MoveKind.Rapid || m.z1 < m.z0 || sideways)) {
      issues.add('error', 'Cutting with the spindle off', m.line);
    } else if (spindleAfterLine[m.line] && !(speedAfterLine[m.line] > 0)) {
      issues.add('warning', 'Cutting with spindle speed S0', m.line);
    }
    if (stock && Math.min(m.z0, m.z1) < stock.bottom - 1e-3) {
      issues.add('warning', `Cuts below the bottom of the ${(stock.top - stock.bottom).toFixed(2)} mm stock`, m.line);
    }
  }
  if (!cuts && model.moves.length > 0) {
    issues.add('warning', 'Nothing is cut below Z0: is Z0 at the top of the stock?');
  }

  // ---- machine travel (only meaningful when the machine is homed)
  if (machine && model.moves.length > 0) {
    const out: string[] = [];
    for (const k of [0, 1] as const) {
      const lo = model.bounds.min[k] + machine.wco[k], hi = model.bounds.max[k] + machine.wco[k];
      if (lo < machine.min[k] - 0.01 || hi > machine.max[k] + 0.01) {
        out.push('XY'[k]);
      }
    }
    if (out.length) {
      issues.add('warning', `Goes outside the machine travel in ${out.join(' and ')} (if the machine is homed)`);
    }
  }

  // ---- other
  for (const w of model.warnings) {
    issues.add('warning', w);
  }
  if (!programEnd && model.moves.length > 0) {
    issues.add('warning', 'No M2 or M30 at the end: the spindle may keep running');
  }
  return issues.list();
}

/** "line 12", "lines 12, 15, 40 (+7 more)" */
export function describeLines(lines: number[], max = 3): string {
  if (lines.length == 0) {
    return '';
  }
  const shown = lines.slice(0, max).join(', ');
  const more = lines.length > max ? ` (+${lines.length - max} more)` : '';
  return (lines.length == 1 ? 'line ' : 'lines ') + shown + more;
}
