/**
 * Revolved tool holder library ([R258]): predefined standard holder profiles (DIN 6499 ER collet
 * chucks, TG100, Weldon endmill holders, keyless drill chucks) and pure helpers for sanitizing,
 * formatting/parsing G-code `HOLDER=` comments ([R260]), and evaluating radial profiles for 2D/3D
 * rendering and collision checking.
 *
 * Pure module (no DOM, no HTTP, no circular dependencies).
 */

export type HolderFinish = 'nut' | 'steel' | 'dark' | 'knurled';
export type HolderStyle = 'collet' | 'weldon' | 'chuck' | 'custom';

export const HOLDER_FINISHES: readonly HolderFinish[] = ['nut', 'steel', 'dark', 'knurled'];
export const HOLDER_STYLES: readonly HolderStyle[] = ['collet', 'weldon', 'chuck', 'custom'];

/** One axisymmetric frustum / cylinder segment of a tool holder, ordered bottom-up from the nose. */
export interface HolderSegment {
  /** Axial height of the segment in mm (> 0). */
  heightMm: number;
  /** Outer diameter at the bottom (closer to the tool tip / holder nose) in mm (> 0). */
  bottomDiameterMm: number;
  /** Outer diameter at the top (closer to the spindle) in mm (> 0). */
  topDiameterMm: number;
  /** Optional visual surface finish for 2D/3D rendering. */
  finish?: HolderFinish;
}

export interface ToolHolder {
  id: string;
  name: string;
  predefined?: boolean;
  style?: HolderStyle;
  /** Non-empty stack of bottom-up segments starting at z = 0 (holder nose). */
  segments: HolderSegment[];
}

const MAX_SEGMENTS = 32;
const MAX_DIMENSION_MM = 1000;
const ROUND_SCALE = 10000;

const round4 = (n: number) => Math.round(n * ROUND_SCALE) / ROUND_SCALE;

function freezeHolder(holder: ToolHolder): ToolHolder {
  for (const seg of holder.segments) Object.freeze(seg);
  Object.freeze(holder.segments);
  return Object.freeze(holder);
}

/**
 * Standard ASME B5.50 CAT40 V-flange + spindle-gauge neck (19.1 mm total height, Ø63.5 mm OD,
 * 45° ATC V-groove down to Ø56.25 mm, Ø44.45 mm gauge neck up to the spindle face).
 */
export const CAT40_FLANGE_SEGMENTS: readonly HolderSegment[] = Object.freeze([
  Object.freeze({heightMm: 3.6, bottomDiameterMm: 63.5, topDiameterMm: 63.5, finish: 'steel' as const}),
  Object.freeze({heightMm: 3.6, bottomDiameterMm: 63.5, topDiameterMm: 56.25, finish: 'steel' as const}),
  Object.freeze({heightMm: 2.0, bottomDiameterMm: 56.25, topDiameterMm: 56.25, finish: 'steel' as const}),
  Object.freeze({heightMm: 3.6, bottomDiameterMm: 56.25, topDiameterMm: 63.5, finish: 'steel' as const}),
  Object.freeze({heightMm: 3.1, bottomDiameterMm: 63.5, topDiameterMm: 63.5, finish: 'steel' as const}),
  Object.freeze({heightMm: 3.2, bottomDiameterMm: 44.45, topDiameterMm: 44.45, finish: 'steel' as const}),
]);

const CAT40_MATCH_TOL_MM = 1e-3;

function cloneSegment(s: HolderSegment): HolderSegment {
  return {
    heightMm: s.heightMm,
    bottomDiameterMm: s.bottomDiameterMm,
    topDiameterMm: s.topDiameterMm,
    ...(s.finish ? {finish: s.finish} : {}),
  };
}

/**
 * Returns true when `segments` has at least one body segment followed by the 6 standard
 * `CAT40_FLANGE_SEGMENTS` (dimensions within `1e-3` mm and matching finish).
 */
export function hasCat40Flange(segments: readonly HolderSegment[]): boolean {
  const n = CAT40_FLANGE_SEGMENTS.length;
  if (segments.length < n + 1) return false;
  const start = segments.length - n;
  for (let i = 0; i < n; i++) {
    const seg = segments[start + i];
    const ref = CAT40_FLANGE_SEGMENTS[i];
    if (Math.abs(seg.heightMm - ref.heightMm) > CAT40_MATCH_TOL_MM) return false;
    if (Math.abs(seg.bottomDiameterMm - ref.bottomDiameterMm) > CAT40_MATCH_TOL_MM) return false;
    if (Math.abs(seg.topDiameterMm - ref.topDiameterMm) > CAT40_MATCH_TOL_MM) return false;
    if ((seg.finish ?? 'steel') != (ref.finish ?? 'steel')) return false;
  }
  return true;
}

/**
 * Splits a holder's segment list into editable `body` segments and a `cat40` mount flag.
 * When `hasCat40Flange(segments)` is true, the trailing 6 CAT40 flange segments are stripped.
 */
export function splitCat40Flange(segments: readonly HolderSegment[]): { body: HolderSegment[]; cat40: boolean } {
  if (hasCat40Flange(segments)) {
    return {
      body: segments.slice(0, -CAT40_FLANGE_SEGMENTS.length).map(cloneSegment),
      cat40: true,
    };
  }
  return {body: segments.map(cloneSegment), cat40: false};
}

/** Recombines editable `body` segments with the trailing CAT40 V-flange when `cat40` is enabled. */
export function withCat40Flange(body: readonly HolderSegment[], cat40: boolean): HolderSegment[] {
  const out = body.map(cloneSegment);
  if (cat40) {
    for (const seg of CAT40_FLANGE_SEGMENTS) out.push(cloneSegment(seg));
  }
  return out;
}

/**
 * Standard read-only predefined CAT40 tool holders ([R258]), ordered bottom-up from the holder nose
 * to the CAT40 V-flange and spindle gauge line:
 * - ER11–ER32 (DIN 6499 collet nut, relief groove, tapered body, CAT40 V-flange)
 * - TG100 (heavy collet chuck with CAT40 V-flange)
 * - Weldon 1/4"–3/4" (straight nose, tapered shoulder, body, CAT40 V-flange)
 * - Drill chuck 10mm / 13mm (tapered nose, knurled sleeve, collar, CAT40 V-flange)
 */
export const PREDEFINED_HOLDERS: readonly ToolHolder[] = Object.freeze([
  freezeHolder({
    id: 'er11',
    name: 'ER11',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 14, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 16, topDiameterMm: 16, finish: 'dark'},
      {heightMm: 4, bottomDiameterMm: 16, topDiameterMm: 22, finish: 'steel'},
      {heightMm: 28, bottomDiameterMm: 22, topDiameterMm: 44.45, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'er16',
    name: 'ER16',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 32, finish: 'steel'},
      {heightMm: 23, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'er16-mini',
    name: 'ER16-mini',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 18, bottomDiameterMm: 22, topDiameterMm: 22, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 19, topDiameterMm: 25, finish: 'steel'},
      {heightMm: 23, bottomDiameterMm: 25, topDiameterMm: 44.45, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'er20',
    name: 'ER20',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 19, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'},
      {heightMm: 6, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 28, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 21, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'er25',
    name: 'ER25',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 20, bottomDiameterMm: 42, topDiameterMm: 42, finish: 'nut'},
      {heightMm: 6, bottomDiameterMm: 36, topDiameterMm: 36, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 36, topDiameterMm: 46, finish: 'steel'},
      {heightMm: 25, bottomDiameterMm: 46, topDiameterMm: 46, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'er32',
    name: 'ER32',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'},
      {heightMm: 7, bottomDiameterMm: 44, topDiameterMm: 44, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 44, topDiameterMm: 54, finish: 'steel'},
      {heightMm: 25, bottomDiameterMm: 54, topDiameterMm: 54, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'tg100',
    name: 'TG100',
    predefined: true,
    style: 'collet',
    segments: [
      {heightMm: 30, bottomDiameterMm: 60, topDiameterMm: 60, finish: 'nut'},
      {heightMm: 8, bottomDiameterMm: 56, topDiameterMm: 56, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 56, topDiameterMm: 60, finish: 'steel'},
      {heightMm: 26, bottomDiameterMm: 60, topDiameterMm: 60, finish: 'steel'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'weldon-1-4',
    name: 'Weldon 1/4"',
    predefined: true,
    style: 'weldon',
    segments: [
      {heightMm: 18, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'steel'},
      {heightMm: 8, bottomDiameterMm: 19, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 19, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'weldon-3-8',
    name: 'Weldon 3/8"',
    predefined: true,
    style: 'weldon',
    segments: [
      {heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 25, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 18, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'weldon-1-2',
    name: 'Weldon 1/2"',
    predefined: true,
    style: 'weldon',
    segments: [
      {heightMm: 24, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 32, topDiameterMm: 42, finish: 'steel'},
      {heightMm: 20, bottomDiameterMm: 42, topDiameterMm: 44.45, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'weldon-3-4',
    name: 'Weldon 3/4"',
    predefined: true,
    style: 'weldon',
    segments: [
      {heightMm: 28, bottomDiameterMm: 44, topDiameterMm: 44, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 44, topDiameterMm: 50, finish: 'steel'},
      {heightMm: 22, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'chuck-10',
    name: 'Drill chuck 10mm',
    predefined: true,
    style: 'chuck',
    segments: [
      {heightMm: 10, bottomDiameterMm: 18, topDiameterMm: 28, finish: 'steel'},
      {heightMm: 38, bottomDiameterMm: 36, topDiameterMm: 36, finish: 'knurled'},
      {heightMm: 18, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
  freezeHolder({
    id: 'chuck-13',
    name: 'Drill chuck 13mm',
    predefined: true,
    style: 'chuck',
    segments: [
      {heightMm: 12, bottomDiameterMm: 22, topDiameterMm: 34, finish: 'steel'},
      {heightMm: 45, bottomDiameterMm: 43, topDiameterMm: 43, finish: 'knurled'},
      {heightMm: 20, bottomDiameterMm: 36, topDiameterMm: 44.45, finish: 'dark'},
      ...CAT40_FLANGE_SEGMENTS,
    ],
  }),
]);

const PREDEFINED_BY_ID = new Map<string, ToolHolder>(PREDEFINED_HOLDERS.map(h => [h.id, h]));

export const PREDEFINED_HOLDER_IDS: ReadonlySet<string> = new Set(PREDEFINED_BY_ID.keys());

export function isPredefinedHolderId(id: string): boolean {
  return PREDEFINED_BY_ID.has(id);
}

/** Deep-clones a holder so callers cannot mutate stored or predefined profiles. */
export function cloneHolder(h: ToolHolder): ToolHolder {
  return {
    id: h.id,
    name: h.name,
    ...(h.predefined ? {predefined: true} : {}),
    ...(h.style ? {style: h.style} : {}),
    segments: h.segments.map(s => ({
      heightMm: s.heightMm,
      bottomDiameterMm: s.bottomDiameterMm,
      topDiameterMm: s.topDiameterMm,
      ...(s.finish ? {finish: s.finish} : {}),
    })),
  };
}

export function getPredefinedHolder(id: string): ToolHolder | undefined {
  const h = PREDEFINED_BY_ID.get(id);
  return h ? cloneHolder(h) : undefined;
}

function posDim(v: unknown): number | undefined {
  const n = typeof v == 'number' ? v : (typeof v == 'string' && v.trim() != '' ? Number(v) : NaN);
  return Number.isFinite(n) && n > 0 && n <= MAX_DIMENSION_MM ? round4(n) : undefined;
}

/** Validates and normalizes one holder segment; returns undefined if any required dimension is invalid. */
export function sanitizeHolderSegment(raw: unknown): HolderSegment | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const heightMm = posDim(r.heightMm);
  const bottomDiameterMm = posDim(r.bottomDiameterMm);
  const topDiameterMm = posDim(r.topDiameterMm);
  if (heightMm == undefined || bottomDiameterMm == undefined || topDiameterMm == undefined) {
    return undefined;
  }
  const finishRaw = typeof r.finish == 'string' ? r.finish.trim().toLowerCase() : undefined;
  const finish = finishRaw && (HOLDER_FINISHES as readonly string[]).includes(finishRaw)
      ? finishRaw as HolderFinish
      : undefined;
  return {
    heightMm,
    bottomDiameterMm,
    topDiameterMm,
    ...(finish ? {finish} : {}),
  };
}

/** Sanitizes an array of holder segments, dropping invalid entries and capping at MAX_SEGMENTS. */
export function sanitizeHolderSegments(raw: unknown): HolderSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: HolderSegment[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SEGMENTS) break;
    const seg = sanitizeHolderSegment(item);
    if (seg) out.push(seg);
  }
  return out;
}

/** Sanitizes a tool holder record; returns undefined if id, name, or segments are missing/invalid. */
export function sanitizeHolder(raw: unknown): ToolHolder | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id == 'string' ? r.id.trim().slice(0, 64) : '';
  const name = typeof r.name == 'string' ? r.name.trim().slice(0, 60) : '';
  if (!id || !name) return undefined;
  const segments = sanitizeHolderSegments(r.segments);
  if (segments.length == 0) return undefined;
  const styleRaw = typeof r.style == 'string' ? r.style.trim().toLowerCase() : undefined;
  const style = styleRaw && (HOLDER_STYLES as readonly string[]).includes(styleRaw)
      ? styleRaw as HolderStyle
      : undefined;
  return {
    id,
    name,
    ...(r.predefined === true ? {predefined: true} : {}),
    ...(style ? {style} : {}),
    segments,
  };
}

/** Generates a clean, unique custom holder ID from a display name, avoiding collisions. */
export function slugifyHolderId(name: string, existingIds?: Iterable<string>): string {
  const taken = new Set<string>(PREDEFINED_HOLDER_IDS);
  if (existingIds) {
    for (const id of existingIds) taken.add(id);
  }
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-holder';
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10000; i++) {
    const cand = `${base}-${i}`;
    if (!taken.has(cand)) return cand;
  }
  return `${base}-${Date.now()}`;
}

/** Total axial height of a holder's segments in mm. */
export function holderTotalHeight(segments: readonly HolderSegment[]): number {
  let sum = 0;
  for (const s of segments) sum += s.heightMm;
  return round4(sum);
}

/** Maximum outer diameter across all segments of a holder in mm. */
export function holderMaxDiameter(segments: readonly HolderSegment[]): number {
  let max = 0;
  for (const s of segments) {
    if (s.bottomDiameterMm > max) max = s.bottomDiameterMm;
    if (s.topDiameterMm > max) max = s.topDiameterMm;
  }
  return max;
}

/**
 * Outer radius (mm) of the revolved holder at height `zAboveNose` (mm) above the holder nose.
 * Linearly interpolates along tapered segments; at an exact step boundary between two segments,
 * returns the larger radius for conservative collision clearance.
 * Returns `undefined` below 0 or above total height (or when `segments` is empty).
 */
export function holderRadiusAt(segments: readonly HolderSegment[], zAboveNose: number): number | undefined {
  if (segments.length == 0 || !Number.isFinite(zAboveNose) || zAboveNose < -1e-9) {
    return undefined;
  }
  const z = Math.max(0, zAboveNose);
  let z0 = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const z1 = z0 + seg.heightMm;
    if (z <= z1 + 1e-9) {
      const t = seg.heightMm > 0 ? Math.max(0, Math.min(1, (z - z0) / seg.heightMm)) : 0;
      const r = (seg.bottomDiameterMm + (seg.topDiameterMm - seg.bottomDiameterMm) * t) / 2;
      if (i + 1 < segments.length && Math.abs(z - z1) <= 1e-9) {
        return Math.max(r, segments[i + 1].bottomDiameterMm / 2);
      }
      return r;
    }
    z0 = z1;
  }
  return undefined;
}

function formatCompactNum(n: number): string {
  return Number(n.toFixed(3)).toString();
}

/**
 * Serializes holder segments to the compact G-code `HOLDER=` comment value ([R260]):
 * e.g. `28-28x18:nut,32-32x25:steel`.
 */
export function formatHolderComment(segments: readonly HolderSegment[]): string {
  return segments.map(s => {
    const base = `${formatCompactNum(s.bottomDiameterMm)}-${formatCompactNum(s.topDiameterMm)}x${formatCompactNum(s.heightMm)}`;
    return s.finish ? `${base}:${s.finish}` : base;
  }).join(',');
}

const HOLDER_SEG_RE = /^(\d*\.?\d+)-(\d*\.?\d+)x(\d*\.?\d+)(?::([a-z]+))?$/i;

/**
 * Parses a G-code `HOLDER=` comment value (e.g. `28-28x18:nut,32-32x25:steel`) into bottom-up
 * HolderSegments in mm (`scale = 25.4` in `G20` inch mode, `1` in `G21` mm mode).
 */
export function parseHolderComment(str: string, scale = 1): HolderSegment[] {
  if (!str || typeof str != 'string' || !Number.isFinite(scale) || scale <= 0) return [];
  const parts = str.trim().split(',');
  const out: HolderSegment[] = [];
  for (const raw of parts) {
    if (out.length >= MAX_SEGMENTS) break;
    const m = raw.trim().match(HOLDER_SEG_RE);
    if (!m) continue;
    const seg = sanitizeHolderSegment({
      bottomDiameterMm: parseFloat(m[1]) * scale,
      topDiameterMm: parseFloat(m[2]) * scale,
      heightMm: parseFloat(m[3]) * scale,
      finish: m[4],
    });
    if (seg) out.push(seg);
  }
  return out;
}
