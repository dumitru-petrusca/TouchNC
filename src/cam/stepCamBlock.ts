/**
 * The TouchNC CAM block in STEP files ([R136], [R137], [C7]): one ISO 10303-21 comment
 * `/* TOUCHNC-CAM v1` EOL <JSON split into lines> EOL `*\/` EOL placed right before the final
 * `END-ISO-10303-21;`. Byte-level helpers only (no DOM, no plan logic), so they also run in tests.
 *
 * The same stripping is implemented in stepFile.cjs for the Electron main process (keys, FreeCAD);
 * stepCamBlock.test.ts checks both agree.
 */

export const CAM_BLOCK_VERSION = 1;
/**
 * The JSON is split into lines of at most this many characters: OpenCascade's STEP scanner (FreeCAD,
 * occt-import-js) fails on a comment line longer than its 16 KB buffer.
 */
export const CAM_BLOCK_LINE_LENGTH = 100;
const MARKER = '/* TOUCHNC-CAM v';
const END_TOKEN = 'END-ISO-10303-21;';
const CR = 13;
const LF = 10;

const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
const MARKER_BYTES = ascii(MARKER);
const END_BYTES = ascii(END_TOKEN);
const CLOSE_BYTES = ascii('*/');

function matchAt(bytes: Uint8Array, pat: Uint8Array, at: number): boolean {
  if (at < 0 || at + pat.length > bytes.length) return false;
  for (let i = 0; i < pat.length; i++) {
    if (bytes[at + i] != pat[i]) return false;
  }
  return true;
}

function lastIndexOf(bytes: Uint8Array, pat: Uint8Array, from = bytes.length - pat.length): number {
  for (let i = Math.min(from, bytes.length - pat.length); i >= 0; i--) {
    if (matchAt(bytes, pat, i)) return i;
  }
  return -1;
}

function indexOf(bytes: Uint8Array, pat: Uint8Array, from = 0): number {
  for (let i = Math.max(0, from); i + pat.length <= bytes.length; i++) {
    if (matchAt(bytes, pat, i)) return i;
  }
  return -1;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
  }
  return s;
}

/** Where a CAM block sits: bytes [start, end) are removed by stripping; the JSON is [jsonStart, jsonEnd). */
export interface CamBlockLocation {
  start: number
  end: number
  jsonStart: number
  jsonEnd: number
  /** The `v<n>` after the marker (NaN when not a number). */
  version: number
  /** The line ending used inside the block. */
  eol: string
}

/** The CAM block ending right before the final `END-ISO-10303-21;`, if any ([C7]). */
export function findCamBlock(bytes: Uint8Array): CamBlockLocation | undefined {
  const endIso = lastIndexOf(bytes, END_BYTES);
  if (endIso < 0) return undefined;
  let p = endIso;
  while (p > 0 && (bytes[p - 1] == CR || bytes[p - 1] == LF)) p--;
  if (p < 2 || !matchAt(bytes, CLOSE_BYTES, p - 2)) return undefined;
  const closeAt = p - 2;
  const start = lastIndexOf(bytes, MARKER_BYTES, closeAt - MARKER_BYTES.length);
  if (start < 0) return undefined;
  // the comment that ends at closeAt must be the one the marker opens
  if (indexOf(bytes, CLOSE_BYTES, start + 2) != closeAt) return undefined;
  let q = start + MARKER_BYTES.length;
  let digits = '';
  while (q < closeAt && bytes[q] >= 0x30 && bytes[q] <= 0x39) digits += String.fromCharCode(bytes[q++]);
  // header line ends at the first line break
  while (q < closeAt && bytes[q] != CR && bytes[q] != LF) q++;
  let eolEnd = q;
  while (eolEnd < closeAt && (bytes[eolEnd] == CR || bytes[eolEnd] == LF)) eolEnd++;
  let jsonEnd = closeAt;
  while (jsonEnd > eolEnd && (bytes[jsonEnd - 1] == CR || bytes[jsonEnd - 1] == LF)) jsonEnd--;
  return {
    start,
    end: endIso,
    jsonStart: eolEnd,
    jsonEnd,
    version: digits ? Number(digits) : NaN,
    eol: latin1(bytes, q, eolEnd) || '\n',
  };
}

/** The STEP bytes with every CAM block removed (the model's geometry identity, [R137]). */
export function stripCamBlock(bytes: Uint8Array): Uint8Array {
  let out = bytes;
  for (let loc = findCamBlock(out); loc; loc = findCamBlock(out)) {
    const next = new Uint8Array(out.length - (loc.end - loc.start));
    next.set(out.subarray(0, loc.start), 0);
    next.set(out.subarray(loc.end), loc.start);
    out = next;
  }
  return out;
}

/** The text of a CAM block's JSON (its lines joined), or undefined without a block. */
export function camBlockJson(bytes: Uint8Array): { json: string, version: number } | undefined {
  const loc = findCamBlock(bytes);
  return loc ? {json: latin1(bytes, loc.jsonStart, loc.jsonEnd).replace(/[\r\n]/g, ''), version: loc.version} : undefined;
}

/** The line ending to use when inserting before `END-ISO-10303-21;` at `endIso`. */
function detectEol(bytes: Uint8Array, endIso: number): string {
  let p = endIso;
  while (p > 0 && (bytes[p - 1] == CR || bytes[p - 1] == LF)) p--;
  if (p < endIso) return latin1(bytes, p, endIso);
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] == CR || bytes[i] == LF) {
      let j = i;
      while (j < bytes.length && (bytes[j] == CR || bytes[j] == LF) && j - i < 3) j++;
      // a single line break: CR LF, CR CR LF, LF or CR
      const run = latin1(bytes, i, j);
      const m = /^(\r\r\n|\r\n|\n|\r)/.exec(run);
      return m ? m[1] : '\n';
    }
  }
  return '\n';
}

/**
 * JSON text that is pure ASCII and never contains `*` ([C7]): every character above 0x7E and every
 * `*` (which JSON only has inside strings) is written as a `\uXXXX` escape.
 */
export function encodeCamJson(value: unknown): string {
  return JSON.stringify(value).replace(/[*\u007f-\uffff]/g,
      c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The STEP bytes with `json` (from encodeCamJson) as their only CAM block ([R136]): any existing
 * block is replaced; no other byte changes. Throws when the file has no `END-ISO-10303-21;`.
 */
export function embedCamBlock(bytes: Uint8Array, json: string): Uint8Array {
  if (/[^\x20-\x7e]/.test(json) || json.includes('*/')) {
    throw new Error('CAM block JSON must be printable ASCII without "*/"');
  }
  const base = stripCamBlock(bytes);
  const endIso = lastIndexOf(base, END_BYTES);
  if (endIso < 0) throw new Error('not a STEP file (no END-ISO-10303-21;)');
  const eol = detectEol(base, endIso);
  const lines: string[] = [];
  for (let i = 0; i < json.length; i += CAM_BLOCK_LINE_LENGTH) lines.push(json.slice(i, i + CAM_BLOCK_LINE_LENGTH));
  const block = ascii(`${MARKER}${CAM_BLOCK_VERSION}${eol}${lines.join(eol)}${eol}*/${eol}`);
  const out = new Uint8Array(base.length + block.length);
  out.set(base.subarray(0, endIso), 0);
  out.set(block, endIso);
  out.set(base.subarray(endIso), endIso + block.length);
  return out;
}

/** Whether two byte arrays are equal. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length != b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] != b[i]) return false;
  }
  return true;
}
