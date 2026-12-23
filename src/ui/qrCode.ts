/**
 * Minimal self-contained QR Code encoder (ISO/IEC 18004) for the phone capture link ([R285]):
 * byte mode (UTF-8), error correction level `L` or `M`, versions 1–10, automatic mask selection
 * by the standard penalty rules, rendered to SVG. No dependencies.
 */

export type QrEcLevel = 'L' | 'M';

export interface QrCode {
  version: number;
  /** Modules per side (`4 * version + 17`). */
  size: number;
  ecLevel: QrEcLevel;
  mask: number;
  /** `modules[y][x]`, `true` = dark. */
  modules: boolean[][];
}

export interface QrOptions {
  ecLevel?: QrEcLevel;
  /** Force a mask pattern (0–7); default picks the lowest penalty. */
  mask?: number;
  /** Smallest version to use (default 1). */
  minVersion?: number;
}

const MAX_VERSION = 10;
// Indexed by version (index 0 unused).
const ECC_PER_BLOCK: Record<QrEcLevel, number[]> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
};
const NUM_BLOCKS: Record<QrEcLevel, number[]> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
};
const FORMAT_ECL_BITS: Record<QrEcLevel, number> = {L: 1, M: 0};

function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    } else if (c < 0x10000) {
      out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    } else {
      out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
  }
  return out;
}

/** Data + ECC modules available for codewords (excludes function patterns, format and version info). */
function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function totalCodewords(ver: number): number {
  return Math.floor(rawDataModules(ver) / 8);
}

/** Number of data codewords of a symbol (total minus error correction). */
export function qrDataCodewords(ver: number, ecl: QrEcLevel): number {
  return totalCodewords(ver) - ECC_PER_BLOCK[ecl][ver] * NUM_BLOCKS[ecl][ver];
}

function alignmentPositions(ver: number): number[] {
  if (ver == 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const size = ver * 4 + 17;
  const step = Math.ceil((size - 13) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

// ---- Reed-Solomon over GF(256), primitive polynomial 0x11D

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xFF;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

/** Error correction codewords of `data` for a generator of `degree` (exported for tests). */
export function rsRemainder(data: readonly number[], degree: number): number[] {
  const divisor = rsDivisor(degree);
  const result = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < degree; i++) result[i] ^= gfMul(divisor[i], factor);
  }
  return result;
}

/** Data codewords followed by interleaved error correction codewords (exported for tests). */
export function qrCodewords(text: string, ver: number, ecl: QrEcLevel): number[] {
  const bytes = utf8Bytes(text);
  const capacityBits = qrDataCodewords(ver, ecl) * 8;
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  if (bits.length > capacityBits) throw new Error('Text too long for QR code');
  push(0, Math.min(4, capacityBits - bits.length));
  push(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xEC; bits.length < capacityBits; pad ^= 0xEC ^ 0x11) push(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }

  const numBlocks = NUM_BLOCKS[ecl][ver];
  const eccLen = ECC_PER_BLOCK[ecl][ver];
  const total = totalCodewords(ver);
  const numShort = numBlocks - total % numBlocks;
  const shortLen = Math.floor(total / numBlocks) - eccLen;
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const len = shortLen + (i < numShort ? 0 : 1);
    const block = data.slice(k, k + len);
    k += len;
    dataBlocks.push(block);
    eccBlocks.push(rsRemainder(block, eccLen));
  }
  const out: number[] = [];
  for (let i = 0; i <= shortLen; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (const block of eccBlocks) out.push(block[i]);
  }
  return out;
}

// ---- Matrix construction

class Matrix {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(readonly size: number) {
    this.modules = Array.from({length: size}, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({length: size}, () => new Array<boolean>(size).fill(false));
  }

  setFunction(x: number, y: number, dark: boolean) {
    this.modules[y][x] = dark;
    this.isFunction[y][x] = true;
  }
}

function drawFunctionPatterns(m: Matrix, ver: number) {
  const size = m.size;
  for (let i = 0; i < size; i++) {
    m.setFunction(6, i, i % 2 == 0);
    m.setFunction(i, 6, i % 2 == 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        m.setFunction(x, y, dist != 2 && dist != 4);
      }
    }
  }
  const align = alignmentPositions(ver);
  const last = align.length - 1;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i == 0 && j == 0) || (i == 0 && j == last) || (i == last && j == 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          m.setFunction(align[i] + dx, align[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) != 1);
        }
      }
    }
  }
  // Format and version areas stay light (reserved) while masks are evaluated.
  for (let i = 0; i < 9; i++) {
    if (i != 6) {  // timing patterns cross the format areas
      m.setFunction(8, i, false);
      m.setFunction(i, 8, false);
    }
    if (i < 8) {  // includes the dark module (8, size - 8), drawn with the format bits
      m.setFunction(8, size - 1 - i, false);
      m.setFunction(size - 1 - i, 8, false);
    }
  }
  if (ver >= 7) {
    for (let i = 0; i < 18; i++) {
      m.setFunction(size - 11 + i % 3, Math.floor(i / 3), false);
      m.setFunction(Math.floor(i / 3), size - 11 + i % 3, false);
    }
  }
}

function drawVersionBits(m: Matrix, ver: number) {
  if (ver < 7) return;
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
  const bits = (ver << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) != 0;
    const a = m.size - 11 + i % 3;
    const b = Math.floor(i / 3);
    m.setFunction(a, b, dark);
    m.setFunction(b, a, dark);
  }
}

/** The 15 format bits (EC level + mask, BCH-protected, XOR-masked) (exported for tests). */
export function qrFormatBits(ecl: QrEcLevel, mask: number): number {
  const data = (FORMAT_ECL_BITS[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatBits(m: Matrix, ecl: QrEcLevel, mask: number) {
  const bits = qrFormatBits(ecl, mask);
  const bit = (i: number) => ((bits >>> i) & 1) != 0;
  const size = m.size;
  for (let i = 0; i <= 5; i++) m.setFunction(8, i, bit(i));
  m.setFunction(8, 7, bit(6));
  m.setFunction(8, 8, bit(7));
  m.setFunction(7, 8, bit(8));
  for (let i = 9; i < 15; i++) m.setFunction(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) m.setFunction(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) m.setFunction(8, size - 15 + i, bit(i));
  m.setFunction(8, size - 8, true);  // dark module
}

function drawCodewords(m: Matrix, data: readonly number[]) {
  const size = m.size;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right == 6) right = 5;
    const upward = ((right + 1) & 2) == 0;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (!m.isFunction[y][x] && i < data.length * 8) {
          m.modules[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) != 0;
          i++;
        }
      }
    }
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 == 0;
    case 1: return y % 2 == 0;
    case 2: return x % 3 == 0;
    case 3: return (x + y) % 3 == 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 == 0;
    case 5: return (x * y) % 2 + (x * y) % 3 == 0;
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 == 0;
    default: return ((x + y) % 2 + (x * y) % 3) % 2 == 0;
  }
}

function applyMask(m: Matrix, mask: number) {
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (!m.isFunction[y][x] && maskBit(mask, x, y)) m.modules[y][x] = !m.modules[y][x];
    }
  }
}

/**
 * ISO/IEC 18004 7.8.3 mask penalty N1 + N2 + N3 + N4, evaluated with the format and version areas
 * light (as segno does): N1 runs of 5+ (`run - 2`), N2 2×2 blocks (3 each), N3 `1011101` with 4 light
 * modules (or the symbol edge) before or after (40 each), N4 `10 × floor(|dark% − 50| / 5)`.
 */
export function qrPenalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let penalty = 0;
  const lines: boolean[][] = [];
  for (let i = 0; i < size; i++) {
    lines.push([...modules[i]]);
    lines.push(modules.map(row => row[i]));
  }
  for (const line of lines) {
    let run = 1;
    for (let x = 1; x <= size; x++) {
      if (x < size && line[x] == line[x - 1]) {
        run++;
      } else {
        if (run >= 5) penalty += run - 2;
        run = 1;
      }
    }
    const matchAt = (i: number) => line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4]
        && !line[i + 5] && line[i + 6];
    const lightRange = (from: number, to: number) => {
      for (let i = Math.max(0, from); i < Math.min(size, to); i++) if (line[i]) return false;
      return true;
    };
    let from = 0;
    for (;;) {
      let idx = -1;
      for (let i = from; i <= size - 7; i++) {
        if (matchAt(i)) {
          idx = i;
          break;
        }
      }
      if (idx < 0) break;
      if (idx == 0 || idx == size - 7 || lightRange(idx - 4, idx) || lightRange(idx + 7, idx + 11)) {
        penalty += 40;
        from = idx + 7;
      } else {
        from = idx + 4;
      }
    }
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x];
      if (c == modules[y][x + 1] && c == modules[y + 1][x] && c == modules[y + 1][x + 1]) penalty += 3;
    }
  }
  let darkCount = 0;
  for (const row of modules) for (const c of row) if (c) darkCount++;
  penalty += 10 * Math.floor(Math.abs(darkCount / (size * size) * 100 - 50) / 5);
  return penalty;
}

/** Encodes `text` (UTF-8, byte mode) into the smallest QR symbol that fits ([R285]). */
export function encodeQr(text: string, opts: QrOptions = {}): QrCode {
  const ecl = opts.ecLevel ?? 'M';
  const len = utf8Bytes(text).length;
  let ver = Math.max(1, opts.minVersion ?? 1);
  for (; ver <= MAX_VERSION; ver++) {
    if (4 + (ver <= 9 ? 8 : 16) + len * 8 <= qrDataCodewords(ver, ecl) * 8) break;
  }
  if (ver > MAX_VERSION) throw new Error('Text too long for QR code');
  const codewords = qrCodewords(text, ver, ecl);
  const build = (mask: number) => {
    const m = new Matrix(ver * 4 + 17);
    drawFunctionPatterns(m, ver);
    drawCodewords(m, codewords);
    applyMask(m, mask);
    return m;
  };
  let best = opts.mask;
  if (best === undefined || !(best >= 0 && best <= 7)) {
    let bestPenalty = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const p = qrPenalty(build(mask).modules);
      if (p < bestPenalty) {
        bestPenalty = p;
        best = mask;
      }
    }
  }
  const m = build(best!);
  drawFormatBits(m, ecl, best!);
  drawVersionBits(m, ver);
  return {version: ver, size: m.size, ecLevel: ecl, mask: best!, modules: m.modules};
}

/** Renders a QR symbol as a black-on-white SVG with a 4-module quiet zone. */
export function qrToSvg(qr: QrCode, opts: { quietZone?: number; label?: string } = {}): string {
  const q = opts.quietZone ?? 4;
  const n = qr.size + q * 2;
  const path: string[] = [];
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      let run = 1;
      while (x + run < qr.size && qr.modules[y][x + run]) run++;
      path.push(`M${x + q} ${y + q}h${run}v1h-${run}z`);
      x += run - 1;
    }
  }
  const label = (opts.label ?? 'QR code').replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" `
      + `role="img" aria-label="${label}"><rect width="${n}" height="${n}" fill="#fff"/>`
      + `<path fill="#000" d="${path.join('')}"/></svg>`;
}
