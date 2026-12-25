/**
 * Revolved tool holder library ([R258]): default holder profiles seeding the editable library
 * (DIN 6499 ER collet chucks, TG100, Weldon endmill holders, keyless drill chucks) and pure helpers for sanitizing,
 * formatting/parsing G-code `HOLDER=` comments ([R260]), and evaluating radial profiles for 2D/3D
 * rendering and collision checking.
 *
 * Pure module (no DOM, no HTTP, no circular dependencies).
 */

/** `nut` is a black-oxide collet nut, `steel-nut` a bright steel one (both get spanner slots). */
export type HolderFinish = 'nut' | 'steel-nut' | 'steel' | 'dark' | 'knurled';
export type HolderStyle = 'collet' | 'weldon' | 'chuck' | 'custom';

export const HOLDER_FINISHES: readonly HolderFinish[] = ['nut', 'steel-nut', 'steel', 'dark', 'knurled'];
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

/** Parametric spindle taper flange types ([R287]): ASME B5.50 CAT and MAS 403 / JIS B 6339 BT. */
export type HolderFlange = 'CAT40' | 'BT40' | 'CAT30' | 'BT30';
export const HOLDER_FLANGES: readonly HolderFlange[] = ['CAT40', 'BT40', 'CAT30', 'BT30'];

/** CAT orientation mark ([R287]): a round spot-face in the floor of the shallower drive slot. */
export interface FlangeOrientationNotch {
  /** Spot-face diameter (mm), ISO 7388-1 `d12`. */
  diameterMm: number;
  /** Spot-face depth below the slot floor (mm). */
  depthMm: number;
}

/** Standard dimensions of one spindle flange type ([R287]); symbols in brackets are ISO 7388-1/-2's. */
export interface FlangeSpec {
  /** Flange outer diameter (mm) [d5]. */
  flangeDiameterMm: number;
  /** 7:24 taper diameter at the gauge line (mm) [d1]. */
  gaugeDiameterMm: number;
  /** Flange thickness from its tool-side face to its spindle-side face (mm) [f]. */
  flangeThicknessMm: number;
  /** Gauge line to the tool-side flange face (mm) [u]. */
  gaugeLengthMm: number;
  /** Gauge line to the spindle-side flange face (mm) [y]: the stand-off from the spindle nose. */
  standOffMm: number;
  /** 60° ATC V-groove: included angle (deg), bottom diameter [d4], bottom flat width [x] and
   * distance from the gauge line to the groove centre [v] (mm). */
  grooveAngleDeg: number;
  grooveBottomDiameterMm: number;
  grooveFlatMm: number;
  grooveCenterFromGaugeMm: number;
  /** Drive-slot width (mm) [b]; the two slots are 180° apart (on +Y and -Y). */
  driveSlotWidthMm: number;
  /** Axis-to-slot-floor distance (mm) of the +Y and the -Y drive slot [CAT: l6, l5; BT: l6, l6]. */
  driveSlotFloorsMm: readonly [number, number];
  /** Axial slot length from the spindle-side face (mm) [BT: l5], ending in a b/2 radius; undefined:
   * the slots run through the whole flange (CAT). */
  driveSlotLengthMm?: number;
  /** CAT orientation spot-face in the +Y (shallower) slot floor, centred in the flange; BT: none. */
  orientationNotch?: FlangeOrientationNotch;
  /** Bottom-up V-flange segments followed by the gauge neck up to the gauge line (last segment). */
  segments: readonly HolderSegment[];
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function freezeSegments(segs: HolderSegment[]): readonly HolderSegment[] {
  return Object.freeze(segs.map(s => Object.freeze({...s, finish: 'steel' as const})));
}

type FlangeDims = Omit<FlangeSpec, 'segments' | 'gaugeLengthMm' | 'grooveAngleDeg'>;

/**
 * Builds a standard flange ([R287]) from its ISO dimensions: tool-side land, 60° flank, groove
 * bottom flat, 60° flank, spindle-side land (summing to the flange thickness `f`), then the gauge
 * neck (Ø`d1` × `y`) up to the gauge line, so the stack is `u = f + y` tall.
 */
function standardFlange(d: FlangeDims): FlangeSpec {
  const od = d.flangeDiameterMm, gb = d.grooveBottomDiameterMm, flat = d.grooveFlatMm;
  const gaugeLengthMm = round3(d.flangeThicknessMm + d.standOffMm);
  const flank = round3((od - gb) / 2 * Math.tan(Math.PI / 6));
  const toolLand = round3(gaugeLengthMm - d.grooveCenterFromGaugeMm - flat / 2 - flank);
  const backLand = round3(d.flangeThicknessMm - toolLand - 2 * flank - flat);
  return Object.freeze({
    ...d, gaugeLengthMm, grooveAngleDeg: 60,
    driveSlotFloorsMm: Object.freeze([...d.driveSlotFloorsMm]) as unknown as readonly [number, number],
    ...(d.orientationNotch ? {orientationNotch: Object.freeze({...d.orientationNotch})} : {}),
    segments: freezeSegments([
      {heightMm: toolLand, bottomDiameterMm: od, topDiameterMm: od},
      {heightMm: flank, bottomDiameterMm: od, topDiameterMm: gb},
      {heightMm: flat, bottomDiameterMm: gb, topDiameterMm: gb},
      {heightMm: flank, bottomDiameterMm: gb, topDiameterMm: od},
      {heightMm: backLand, bottomDiameterMm: od, topDiameterMm: od},
      {heightMm: d.standOffMm, bottomDiameterMm: d.gaugeDiameterMm, topDiameterMm: d.gaugeDiameterMm},
    ]),
  });
}

/** ASME B5.50 / ISO 7388-1 `d12`: Ø3/8" spot-face, 0.4 mm deep (JIS B 6339-1 Fig. 1 note f). */
const CAT_ORIENTATION_NOTCH: FlangeOrientationNotch = {diameterMm: 9.52, depthMm: 0.4};

/**
 * Standard flange dimensions ([R287]).
 *
 * Sources (opened and read, not search summaries):
 * - CAT = ISO 7388-1:2007 form U (= ASME B5.50 "CAT" V-flange), via its identical Japanese edition
 *   JIS B 6339-1:2011 Fig. 1 + Table 1 (kikakurui.com/b6/B6339-1-2011-01.html, pages 3-4).
 * - BT = ISO 7388-2:2007 form J (= MAS 403 / JIS B 6339 "BT"), via JIS B 6339-2:2011 Fig. 1 +
 *   Table 1 (kikakurui.com/b6/B6339-2-2011-01.html, pages 3-4).
 *
 * |             | CAT40  | CAT30  | BT40  | BT30  |
 * | d5 flange Ø | 63.5   | 46.02  | 63    | 46    |  CAT: ASME 2.500"/1.812"; ISO d5 63.55/46.05 -0.1
 * | f thickness | 15.9   | 15.9   | 25    | 20    |
 * | y gauge→back face | 3.2 | 3.2  | 2     | 2     |
 * | u gauge→tool face | 19.1 | 19.1 | 27   | 22    |  ASME 0.750" = 19.05 (ISO 19.1 -0.1)
 * | d4 groove bottom Ø | 56.25 | 39.15 | 53 | 38    |
 * | x groove bottom flat | 3.75 | 3.75 | 5  | 4     |
 * | v gauge→groove centre | 11.1 | 11.1 | 16.6 | 13.6 |  CAT groove centred, BT toward the tool
 * | b slot width | 16.1  | 16.1   | 16.1  | 16.1  |
 * | slot floors from axis | 25.0 / 22.7 | 18.8 / 16.3 | 22.6 / 22.6 | 16.3 / 16.3 |
 * | BT slot length l5 (min) from back face | - | - | 21 | 17 |  ends in a b/2 radius
 *
 * Groove: 60° included (BT 59°45'), flanks drawn from the `x` flat at Ø`d4` up to the flange Ø.
 * (The standards' ball-gauge sizes d6/d8 put the flanks ~0.4 mm closer together than `x` and `d4`
 * imply; we keep the directly tabulated `x`/`d4`.) CAT drive slots are asymmetric (ASME 0.985" /
 * 0.890" = 25.0 / 22.6 mm) and run through the flange; the CAT "orientation notch" is not a rim
 * notch but the Ø9.52 × 0.4 mm `d12` spot-face in the floor of one drive slot, in line with the
 * cutting edge (JIS B 6339-1 Fig. 1, form U only; form A/DIN instead has the corner notch `j`). BT
 * flanges are symmetric with no orientation feature. Flange edge chamfers are at the
 * manufacturer's discretion (no size in the standards) and are only drawn in the 3D mesh.
 */
export const FLANGE_SPECS: Readonly<Record<HolderFlange, FlangeSpec>> = Object.freeze({
  CAT40: standardFlange({
    flangeDiameterMm: 63.5, gaugeDiameterMm: 44.45, flangeThicknessMm: 15.9, standOffMm: 3.2,
    grooveBottomDiameterMm: 56.25, grooveFlatMm: 3.75, grooveCenterFromGaugeMm: 11.1,
    driveSlotWidthMm: 16.1, driveSlotFloorsMm: [25, 22.7], orientationNotch: CAT_ORIENTATION_NOTCH,
  }),
  BT40: standardFlange({
    flangeDiameterMm: 63, gaugeDiameterMm: 44.45, flangeThicknessMm: 25, standOffMm: 2,
    grooveBottomDiameterMm: 53, grooveFlatMm: 5, grooveCenterFromGaugeMm: 16.6,
    driveSlotWidthMm: 16.1, driveSlotFloorsMm: [22.6, 22.6], driveSlotLengthMm: 21,
  }),
  CAT30: standardFlange({
    flangeDiameterMm: 46.02, gaugeDiameterMm: 31.75, flangeThicknessMm: 15.9, standOffMm: 3.2,
    grooveBottomDiameterMm: 39.15, grooveFlatMm: 3.75, grooveCenterFromGaugeMm: 11.1,
    driveSlotWidthMm: 16.1, driveSlotFloorsMm: [18.8, 16.3], orientationNotch: CAT_ORIENTATION_NOTCH,
  }),
  BT30: standardFlange({
    flangeDiameterMm: 46, gaugeDiameterMm: 31.75, flangeThicknessMm: 20, standOffMm: 2,
    grooveBottomDiameterMm: 38, grooveFlatMm: 4, grooveCenterFromGaugeMm: 13.6,
    driveSlotWidthMm: 16.1, driveSlotFloorsMm: [16.3, 16.3], driveSlotLengthMm: 17,
  }),
});

function legacyFlangeStack(od: number, groove: number, lands: [number, number, number, number, number],
    gauge: number, neck: number): readonly HolderSegment[] {
  const [front, flank1, floor, flank2, back] = lands;
  return freezeSegments([
    {heightMm: front, bottomDiameterMm: od, topDiameterMm: od},
    {heightMm: flank1, bottomDiameterMm: od, topDiameterMm: groove},
    {heightMm: floor, bottomDiameterMm: groove, topDiameterMm: groove},
    {heightMm: flank2, bottomDiameterMm: groove, topDiameterMm: od},
    {heightMm: back, bottomDiameterMm: od, topDiameterMm: od},
    {heightMm: neck, bottomDiameterMm: gauge, topDiameterMm: gauge},
  ]);
}

/**
 * Approximate flange stacks written by earlier TouchNC versions ([R287]); recognized only so that
 * saved holders and `HOLDER=` comments still map to their flange and migrate to `FLANGE_SPECS`.
 * Same total heights as the standard stacks, so holder heights and stickouts are unchanged.
 */
export const LEGACY_FLANGE_SEGMENTS: Readonly<Record<HolderFlange, readonly HolderSegment[]>> = Object.freeze({
  CAT40: legacyFlangeStack(63.5, 56.25, [3.6, 3.6, 2.0, 3.6, 3.1], 44.45, 3.2),
  BT40: legacyFlangeStack(63, 56, [9, 2, 2, 2, 10], 44.45, 2),
  CAT30: legacyFlangeStack(46.02, 38.77, [3.6, 3.6, 2.0, 3.6, 3.1], 31.75, 3.2),
  BT30: legacyFlangeStack(46, 40, [7, 1.75, 1.5, 1.75, 8], 31.75, 2),
});

/**
 * Standard ISO 7388-1 form U / ASME B5.50 CAT40 V-flange + spindle-gauge neck (19.1 mm total
 * height, Ø63.5 mm OD, 60° V-groove down to Ø56.25 mm, Ø44.45 mm gauge neck up to the gauge line).
 */
export const CAT40_FLANGE_SEGMENTS: readonly HolderSegment[] = FLANGE_SPECS.CAT40.segments;

const FLANGE_MATCH_TOL_MM = 1e-3;

function cloneSegment(s: HolderSegment): HolderSegment {
  return {
    heightMm: s.heightMm,
    bottomDiameterMm: s.bottomDiameterMm,
    topDiameterMm: s.topDiameterMm,
    ...(s.finish ? {finish: s.finish} : {}),
  };
}

function endsWith(segments: readonly HolderSegment[], ref: readonly HolderSegment[]): boolean {
  const n = ref.length;
  if (segments.length < n + 1) return false;
  const start = segments.length - n;
  for (let i = 0; i < n; i++) {
    const seg = segments[start + i];
    const r = ref[i];
    if (Math.abs(seg.heightMm - r.heightMm) > FLANGE_MATCH_TOL_MM) return false;
    if (Math.abs(seg.bottomDiameterMm - r.bottomDiameterMm) > FLANGE_MATCH_TOL_MM) return false;
    if (Math.abs(seg.topDiameterMm - r.topDiameterMm) > FLANGE_MATCH_TOL_MM) return false;
    if ((seg.finish ?? 'steel') != (r.finish ?? 'steel')) return false;
  }
  return true;
}

/**
 * Finds the flange whose standard (or legacy, `legacy: true`) segments end `segments` after at
 * least one body segment, with the number of trailing flange segments.
 */
export function matchFlange(segments: readonly HolderSegment[]):
    { flange: HolderFlange; length: number; legacy: boolean } | undefined {
  for (const f of HOLDER_FLANGES) {
    if (endsWith(segments, FLANGE_SPECS[f].segments)) {
      return {flange: f, length: FLANGE_SPECS[f].segments.length, legacy: false};
    }
  }
  for (const f of HOLDER_FLANGES) {
    if (endsWith(segments, LEGACY_FLANGE_SEGMENTS[f])) {
      return {flange: f, length: LEGACY_FLANGE_SEGMENTS[f].length, legacy: true};
    }
  }
  return undefined;
}

/**
 * Returns the flange type whose standard segments ([R287]), or legacy pre-standard segments, end
 * `segments` after at least one body segment (dimensions within `1e-3` mm and matching finish).
 */
export function detectFlange(segments: readonly HolderSegment[]): HolderFlange | undefined {
  return matchFlange(segments)?.flange;
}

/**
 * Replaces a trailing legacy flange stack with the standard `FLANGE_SPECS` stack ([R287]); returns
 * a fresh copy of `segments` otherwise.
 */
export function migrateLegacyFlange(segments: readonly HolderSegment[]): HolderSegment[] {
  const m = matchFlange(segments);
  if (!m?.legacy) return segments.map(cloneSegment);
  return withFlange(segments.slice(0, -m.length), m.flange);
}

/** Returns true when `segments` ends with the standard CAT40 flange after at least one body segment. */
export function hasCat40Flange(segments: readonly HolderSegment[]): boolean {
  return detectFlange(segments) == 'CAT40';
}

/**
 * Splits a holder's segment list into editable `body` segments and its spindle `flange` type
 * ([R287]); the standard flange segments are stripped when detected.
 */
export function splitFlange(segments: readonly HolderSegment[]): { body: HolderSegment[]; flange?: HolderFlange } {
  const m = matchFlange(segments);
  if (m) {
    return {body: segments.slice(0, -m.length).map(cloneSegment), flange: m.flange};
  }
  return {body: segments.map(cloneSegment)};
}

/** Recombines editable `body` segments with the standard segments of `flange` (none when undefined). */
export function withFlange(body: readonly HolderSegment[], flange?: HolderFlange): HolderSegment[] {
  const out = body.map(cloneSegment);
  if (flange) {
    for (const seg of FLANGE_SPECS[flange].segments) out.push(cloneSegment(seg));
  }
  return out;
}

/** Parses a flange label such as `BT40`, `bt-40`, `CAT 40` or `none` ([R287]). */
export function parseFlange(raw: unknown): HolderFlange | undefined {
  if (typeof raw != 'string') return undefined;
  const norm = raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
  return (HOLDER_FLANGES as readonly string[]).includes(norm) ? norm as HolderFlange : undefined;
}

/**
 * Default CAT40 tool holders seeding the editable holder library on first use ([R258], [R286]),
 * ordered bottom-up from the holder nose
 * to the CAT40 V-flange and spindle gauge line:
 * - ER11–ER32 (DIN 6499 collet nut, relief groove, tapered body, CAT40 V-flange)
 * - TG100 (heavy collet chuck with CAT40 V-flange)
 * - Weldon 1/4"–3/4" (straight nose, tapered shoulder, body, CAT40 V-flange)
 * - Drill chuck 10mm / 13mm (tapered nose, knurled sleeve, collar, CAT40 V-flange)
 */
export const DEFAULT_HOLDERS: readonly ToolHolder[] = Object.freeze([
  freezeHolder({
    id: 'er11',
    name: 'ER11',
    style: 'collet',
    segments: [
      {heightMm: 14, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 16, topDiameterMm: 16, finish: 'dark'},
      {heightMm: 4, bottomDiameterMm: 16, topDiameterMm: 22, finish: 'steel'},
      {heightMm: 28, bottomDiameterMm: 22, topDiameterMm: 44.45, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'er16',
    name: 'ER16',
    style: 'collet',
    segments: [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 32, finish: 'steel'},
      {heightMm: 23, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'er16-mini',
    name: 'ER16-mini',
    style: 'collet',
    segments: [
      {heightMm: 18, bottomDiameterMm: 22, topDiameterMm: 22, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 19, topDiameterMm: 25, finish: 'steel'},
      {heightMm: 23, bottomDiameterMm: 25, topDiameterMm: 44.45, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'er20',
    name: 'ER20',
    style: 'collet',
    segments: [
      {heightMm: 19, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'},
      {heightMm: 6, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'dark'},
      {heightMm: 5, bottomDiameterMm: 28, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 21, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'er25',
    name: 'ER25',
    style: 'collet',
    segments: [
      {heightMm: 20, bottomDiameterMm: 42, topDiameterMm: 42, finish: 'nut'},
      {heightMm: 6, bottomDiameterMm: 36, topDiameterMm: 36, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 36, topDiameterMm: 46, finish: 'steel'},
      {heightMm: 25, bottomDiameterMm: 46, topDiameterMm: 46, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'er32',
    name: 'ER32',
    style: 'collet',
    segments: [
      {heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'},
      {heightMm: 7, bottomDiameterMm: 44, topDiameterMm: 44, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 44, topDiameterMm: 54, finish: 'steel'},
      {heightMm: 25, bottomDiameterMm: 54, topDiameterMm: 54, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'tg100',
    name: 'TG100',
    style: 'collet',
    segments: [
      {heightMm: 30, bottomDiameterMm: 60, topDiameterMm: 60, finish: 'nut'},
      {heightMm: 8, bottomDiameterMm: 56, topDiameterMm: 56, finish: 'dark'},
      {heightMm: 6, bottomDiameterMm: 56, topDiameterMm: 60, finish: 'steel'},
      {heightMm: 26, bottomDiameterMm: 60, topDiameterMm: 60, finish: 'steel'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'weldon-1-4',
    name: 'Weldon 1/4"',
    style: 'weldon',
    segments: [
      {heightMm: 18, bottomDiameterMm: 19, topDiameterMm: 19, finish: 'steel'},
      {heightMm: 8, bottomDiameterMm: 19, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 19, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'weldon-3-8',
    name: 'Weldon 3/8"',
    style: 'weldon',
    segments: [
      {heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 25, topDiameterMm: 38, finish: 'steel'},
      {heightMm: 18, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'weldon-1-2',
    name: 'Weldon 1/2"',
    style: 'weldon',
    segments: [
      {heightMm: 24, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 32, topDiameterMm: 42, finish: 'steel'},
      {heightMm: 20, bottomDiameterMm: 42, topDiameterMm: 44.45, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'weldon-3-4',
    name: 'Weldon 3/4"',
    style: 'weldon',
    segments: [
      {heightMm: 28, bottomDiameterMm: 44, topDiameterMm: 44, finish: 'steel'},
      {heightMm: 7, bottomDiameterMm: 44, topDiameterMm: 50, finish: 'steel'},
      {heightMm: 22, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'chuck-10',
    name: 'Drill chuck 10mm',
    style: 'chuck',
    segments: [
      {heightMm: 10, bottomDiameterMm: 18, topDiameterMm: 28, finish: 'steel'},
      {heightMm: 38, bottomDiameterMm: 36, topDiameterMm: 36, finish: 'knurled'},
      {heightMm: 18, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
  freezeHolder({
    id: 'chuck-13',
    name: 'Drill chuck 13mm',
    style: 'chuck',
    segments: [
      {heightMm: 12, bottomDiameterMm: 22, topDiameterMm: 34, finish: 'steel'},
      {heightMm: 45, bottomDiameterMm: 43, topDiameterMm: 43, finish: 'knurled'},
      {heightMm: 20, bottomDiameterMm: 36, topDiameterMm: 44.45, finish: 'dark'},
      ...FLANGE_SPECS.CAT40.segments,
    ],
  }),
]);

/** How a holder grips a tool shank, for picking a default holder ([R293]). */
export type HolderGrip = 'collet' | 'weldon' | 'chuck' | 'shell';

/** Shank capacity of a holder in mm ([R293]): a collet/chuck range or an exact Weldon/arbor bore. */
export interface HolderShankFit {
  grip: HolderGrip;
  minMm: number;
  maxMm: number;
}

/** DIN 6499 ER collet clamping ranges in mm. */
const ER_RANGES: Readonly<Record<number, readonly [number, number]>> = {
  8: [0.5, 5], 11: [0.5, 7], 16: [1, 10], 20: [1, 13], 25: [1, 16], 32: [2, 20], 40: [3, 26], 50: [6, 34],
};
/** TG (Erickson) collet clamping ranges in mm. */
const TG_RANGES: Readonly<Record<number, readonly [number, number]>> = {
  75: [1.6, 19.05], 100: [1.6, 25.4], 150: [3.2, 31.75],
};
/** Exact-bore tolerance for Weldon holders and shell-mill arbors in mm. */
const BORE_TOLERANCE_MM = 0.05;

/** Collet system and size named in a holder name (`ER32`, `ER16-mini`, `TG100`) ([R293], [R261]). */
export function holderColletSystem(name: string | undefined): { system: 'ER' | 'TG'; size: number } | undefined {
  const er = /\bER\s*-?\s*(\d+)/i.exec(name ?? '');
  if (er) return {system: 'ER', size: +er[1]};
  const tg = /\bTG\s*-?\s*(\d+)/i.exec(name ?? '');
  return tg ? {system: 'TG', size: +tg[1]} : undefined;
}

/**
 * Collet front (nose) diameters in mm: ER per DIN 6499; TG approximate (front end of the 8°
 * taper, e.g. TG100 ≈ Ø33).
 */
const COLLET_FRONT_DIAMETERS: Readonly<Record<'ER' | 'TG', Readonly<Record<number, number>>>> = {
  ER: {8: 8.5, 11: 11.5, 16: 17, 20: 21, 25: 26, 32: 33, 40: 41, 50: 52},
  TG: {75: 25, 100: 33, 150: 46},
};

/** Front diameter of the collet a holder name identifies (`ER32` → 33 mm), or undefined ([R261]). */
export function colletFrontDiameterMm(name: string | undefined): number | undefined {
  const c = holderColletSystem(name);
  return c ? COLLET_FRONT_DIAMETERS[c.system][c.size] : undefined;
}

/** A size written in a holder name (`1/2"`, `0-1/2`, `13mm`, `0.5in`) in mm, or undefined. */
function nameSizeMm(name: string): number | undefined {
  const frac = /(?:(\d+)[- ])?(\d+)\s*\/\s*(\d+)/.exec(name);
  if (frac && +frac[3] > 0) return ((frac[1] ? +frac[1] : 0) + +frac[2] / +frac[3]) * 25.4;
  const mm = /(\d+(?:\.\d+)?)\s*mm\b/i.exec(name);
  if (mm) return +mm[1];
  const inch = /(\d+(?:\.\d+)?)\s*(?:"|in\b|inch)/i.exec(name);
  return inch ? +inch[1] * 25.4 : undefined;
}

/**
 * Shank capacity of a library holder, read from its name (`ER16`, `TG100`, `Weldon 3/8"`,
 * `Drill chuck 13mm`, `Shell mill arbor 22mm`) and falling back to its `style`; undefined when the
 * capacity cannot be known, so the holder is never picked automatically ([R293]).
 */
export function holderShankFit(h: Pick<ToolHolder, 'name' | 'style'>): HolderShankFit | undefined {
  const name = h.name ?? '';
  const collet = holderColletSystem(name);
  if (collet) {
    const r = (collet.system == 'ER' ? ER_RANGES : TG_RANGES)[collet.size];
    return r ? {grip: 'collet', minMm: r[0], maxMm: r[1]} : undefined;
  }
  const size = nameSizeMm(name);
  const bore = (grip: HolderGrip, s: number) => ({grip, minMm: s - BORE_TOLERANCE_MM, maxMm: s + BORE_TOLERANCE_MM});
  if (/weldon|side[- ]?lock/i.test(name)) return size ? bore('weldon', size) : undefined;
  if (/shell|face\s*mill|arbou?r/i.test(name)) return size ? bore('shell', size) : {grip: 'shell', minMm: 0, maxMm: Infinity};
  if (/collet/i.test(name)) return undefined;  // a collet chuck of unknown size
  if (/chuck|keyless|jacobs/i.test(name) || h.style == 'chuck') {
    return size ? {grip: 'chuck', minMm: size > 10 ? 1 : 0.5, maxMm: size} : undefined;
  }
  if (h.style == 'weldon' && size) return bore('weldon', size);
  return undefined;
}

/** Deep-clones a holder so callers cannot mutate stored or default profiles. */
export function cloneHolder(h: ToolHolder): ToolHolder {
  return {
    id: h.id,
    name: h.name,
    ...(h.style ? {style: h.style} : {}),
    segments: h.segments.map(s => ({
      heightMm: s.heightMm,
      bottomDiameterMm: s.bottomDiameterMm,
      topDiameterMm: s.topDiameterMm,
      ...(s.finish ? {finish: s.finish} : {}),
    })),
  };
}

/** Returns a clone of the default (seed) holder with the given ID, or undefined. */
export function getDefaultHolder(id: string): ToolHolder | undefined {
  const h = DEFAULT_HOLDERS.find(d => d.id == id);
  return h ? cloneHolder(h) : undefined;
}

/**
 * Seeds a never-initialized holder library ([R286]): clones of `DEFAULT_HOLDERS` followed by the
 * previously saved holders (no duplicate IDs; a saved holder replaces a default with the same ID).
 */
export function seedHolderLibrary(saved: readonly ToolHolder[]): ToolHolder[] {
  const savedIds = new Set(saved.map(h => h.id));
  const out = DEFAULT_HOLDERS.filter(h => !savedIds.has(h.id)).map(cloneHolder);
  const seen = new Set(out.map(h => h.id));
  for (const h of saved) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    out.push(cloneHolder(h));
  }
  return out;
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

/**
 * Sanitizes an array of holder segments, dropping invalid entries and capping at MAX_SEGMENTS; a
 * trailing legacy flange stack is migrated to the standard one ([R287]).
 */
export function sanitizeHolderSegments(raw: unknown): HolderSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: HolderSegment[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SEGMENTS) break;
    const seg = sanitizeHolderSegment(item);
    if (seg) out.push(seg);
  }
  return migrateLegacyFlange(out);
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
    ...(style ? {style} : {}),
    segments,
  };
}

/** Generates a clean, unique holder ID from a display name, avoiding collisions with `existingIds`. */
export function slugifyHolderId(name: string, existingIds?: Iterable<string>): string {
  const taken = new Set<string>(existingIds ?? []);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-holder';
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10000; i++) {
    const cand = `${base}-${i}`;
    if (!taken.has(cand)) return cand;
  }
  return `${base}-${Date.now()}`;
}

/**
 * One body segment as edited in [U89] ([R290]): rows are listed from the flange face (the top of
 * the body, below any flange stack) down to the nose, each with the distance from that face to the
 * row's bottom end. `topDiameterMm` is the end nearer the flange, as in {@link HolderSegment}.
 */
export interface FaceDistanceRow {
  /** Distance (mm) from the flange face to this segment's bottom end; strictly increasing, > 0. */
  bottomFromFaceMm: number;
  bottomDiameterMm: number;
  topDiameterMm: number;
  finish?: HolderFinish;
}

/**
 * Converts bottom-up body segments (nose first, no flange stack) to flange-down rows with
 * cumulative bottom distances from the flange face ([R290]); exact for 4-decimal mm heights.
 */
export function bodyToFaceDistances(body: readonly HolderSegment[]): FaceDistanceRow[] {
  const out: FaceDistanceRow[] = [];
  let acc = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    const s = body[i];
    acc = round4(acc + s.heightMm);
    out.push({
      bottomFromFaceMm: acc,
      bottomDiameterMm: s.bottomDiameterMm,
      topDiameterMm: s.topDiameterMm,
      ...(s.finish ? {finish: s.finish} : {}),
    });
  }
  return out;
}

/**
 * Converts flange-down rows back to bottom-up body segments with per-segment `heightMm` ([R290]).
 * Returns undefined when a distance is not finite or not strictly greater than the row above's
 * (the first row's must be > 0).
 */
export function faceDistancesToBody(rows: readonly FaceDistanceRow[]): HolderSegment[] | undefined {
  const out: HolderSegment[] = [];
  let prev = 0;
  for (const r of rows) {
    const d = r.bottomFromFaceMm;
    if (!Number.isFinite(d) || round4(d - prev) <= 0) return undefined;
    out.push({
      heightMm: round4(d - prev),
      bottomDiameterMm: r.bottomDiameterMm,
      topDiameterMm: r.topDiameterMm,
      ...(r.finish ? {finish: r.finish} : {}),
    });
    prev = d;
  }
  return out.reverse();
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
 * HolderSegments in mm (`scale = 25.4` in `G20` inch mode, `1` in `G21` mm mode); a trailing legacy
 * flange stack is migrated to the standard one ([R287]).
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
  return migrateLegacyFlange(out);
}
