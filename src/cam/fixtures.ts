/**
 * Workholding fixture library entries ([R308]): parametric vises and chucks, their seeded defaults
 * (identical to the former Kurt 4" / Kurt 6" / chuck presets), sanitizing, and the derived body
 * sizes the drawing uses ([R191]). Pure: no storage, DOM or network (also used by workers).
 */

export type ViseStyle = 'kurt' | 'plain';
export const VISE_STYLES: readonly ViseStyle[] = ['kurt', 'plain'];
export type FixtureJawSteps = 1 | 2 | 3;

/** A vise's name and sizes (mm): a library entry without its ID, or a setup's snapshot ([R313]). */
export interface ViseFixtureParams {
  kind: 'vise'
  name: string
  style: ViseStyle
  jawWidthMm: number
  /** Jaw plate height above the vise body. */
  jawHeightMm: number
  jawThicknessMm: number
  maxOpeningMm: number
  /** Body length at the maximum opening. */
  bodyLengthMm: number
  bodyWidthMm: number
  /** Table to jaw top. */
  bodyHeightMm: number
  baseWidthMm: number
  baseHeightMm: number
}

/** A chuck's name and sizes (mm) ([R308]). */
export interface ChuckFixtureParams {
  kind: 'chuck'
  name: string
  jawCount: 3 | 4
  bodyDiameterMm: number
  bodyHeightMm: number
  jawWidthMm: number
  /** Jaw height above the chuck face; absent = Auto (the setup's grip height). */
  jawHeightMm?: number
  /** Radial jaw depth from the grip circle; absent = Auto (to the body OD). */
  jawDepthMm?: number
  jawSteps: FixtureJawSteps
}

export type FixtureParams = ViseFixtureParams | ChuckFixtureParams;
/** A library fixture. */
export type Fixture = FixtureParams & { id: string };

/** Sizes of a vise's numeric fields, in dialog order ([R309]). */
export const VISE_SIZE_FIELDS = [
  'jawWidthMm', 'jawHeightMm', 'jawThicknessMm', 'maxOpeningMm', 'bodyLengthMm', 'bodyWidthMm',
  'bodyHeightMm', 'baseWidthMm', 'baseHeightMm',
] as const;
export type ViseSizeField = typeof VISE_SIZE_FIELDS[number];

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Jaw bodies sit this far (mm) inside the body ends in total: 12 at one end, 18 at the other ([R191]). */
const BODY_END_ALLOWANCE_MM = 30;

/** Default chuck jaw width for a body diameter (mm), as the former chuck presets ([R313]). */
export function defaultChuckJawWidth(chuckDiameterMm: number): number {
  return Math.round(Math.max(8, Math.min(28, chuckDiameterMm * 0.16)) * 10) / 10;
}

/** Default chuck body height for a body diameter (mm). */
export function defaultChuckBodyHeight(chuckDiameterMm: number): number {
  return Math.max(15, chuckDiameterMm * 0.45);
}

/** The former Kurt presets: jaw sizes, plate height, overall height, max opening and jaw body depth. */
const KURT_PRESETS = {
  'kurt-4': {name: 'Kurt 4"', jawWidthMm: 101.6, jawThicknessMm: 15.88, jawHeightMm: 31.75, bodyHeightMm: 73, maxOpeningMm: 115, housingDepthMm: 38},
  'kurt-6': {name: 'Kurt 6"', jawWidthMm: 152.4, jawThicknessMm: 18.4, jawHeightMm: 44.45, bodyHeightMm: 88, maxOpeningMm: 228, housingDepthMm: 50},
} as const;
export type KurtPresetId = keyof typeof KURT_PRESETS;

/**
 * A Kurt-style vise with the given jaws, sized as the former presets drew it ([R313]): body `8 mm`
 * wider than the jaws, flange `max(6, min(0.12 × body width, 22))` wider each side, flange height
 * `max(3, min(0.2 × body below the plates, 12))`, and a body length keeping the preset's jaw body depth.
 */
export function kurtVise(preset: KurtPresetId, jawWidthMm?: number, jawThicknessMm?: number, name?: string): ViseFixtureParams {
  const p = KURT_PRESETS[preset];
  const jawW = jawWidthMm ?? p.jawWidthMm;
  const jawT = jawThicknessMm ?? p.jawThicknessMm;
  const bodyW = round6(jawW + 8);
  const ear = Math.max(6, Math.min(bodyW * 0.12, 22));
  const bedH = Math.max(20, p.bodyHeightMm - p.jawHeightMm);
  return {
    kind: 'vise',
    name: name ?? p.name,
    style: 'kurt',
    jawWidthMm: jawW,
    jawHeightMm: p.jawHeightMm,
    jawThicknessMm: jawT,
    maxOpeningMm: p.maxOpeningMm,
    bodyLengthMm: round6(p.maxOpeningMm + 2 * jawT + 2 * p.housingDepthMm + BODY_END_ALLOWANCE_MM),
    bodyWidthMm: bodyW,
    bodyHeightMm: p.bodyHeightMm,
    baseWidthMm: round6(bodyW + 2 * ear),
    baseHeightMm: round6(Math.max(3, Math.min(bedH * 0.2, 12))),
  };
}

/** A chuck sized as the former chuck settings drew it ([R313]). */
export function legacyChuck(jawCount: 3 | 4, diameterMm: number, jawWidthMm?: number, jawDepthMm?: number, name?: string): ChuckFixtureParams {
  return {
    kind: 'chuck',
    name: name ?? `${jawCount}-jaw \u00d8${Number(diameterMm.toFixed(2))} mm`,
    jawCount,
    bodyDiameterMm: diameterMm,
    bodyHeightMm: defaultChuckBodyHeight(diameterMm),
    jawWidthMm: jawWidthMm ?? defaultChuckJawWidth(diameterMm),
    ...(jawDepthMm != undefined ? {jawDepthMm} : {}),
    jawSteps: 2,
  };
}

/** The seeded library ([R308]): exactly the former presets. */
export const DEFAULT_FIXTURES: readonly Fixture[] = Object.freeze([
  {id: 'kurt-4', ...kurtVise('kurt-4')},
  {id: 'kurt-6', ...kurtVise('kurt-6')},
  {id: '3-jaw-100mm', ...legacyChuck(3, 100, undefined, undefined, '3-jaw 100mm')},
  {id: '4-jaw-100mm', ...legacyChuck(4, 100, undefined, undefined, '4-jaw 100mm')},
]);


/** Natural, case-insensitive name order ([R308]). */
export function compareFixtureNames(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: 'base'});
}

export function cloneFixture<T extends FixtureParams>(f: T): T {
  return {...f};
}

/** The params of a fixture without its ID (a setup snapshot). */
export function fixtureParams(f: FixtureParams & { id?: string }): FixtureParams {
  const {id: _id, ...rest} = f as Fixture;
  return rest as FixtureParams;
}

/** True when two fixtures have the same name and sizes. */
export function sameFixtureParams(a: FixtureParams, b: FixtureParams): boolean {
  const ka = Object.keys(fixtureParams(a)).sort(), kb = Object.keys(fixtureParams(b)).sort();
  if (ka.join() != kb.join()) return false;
  return ka.every(k => {
    const va = (a as any)[k], vb = (b as any)[k];
    return typeof va == 'number' && typeof vb == 'number' ? Math.abs(va - vb) <= 1e-9 : va === vb;
  });
}

const MAX_SIZE_MM = 10000;
const MAX_NAME = 60;
const posNum = (v: unknown): number | undefined =>
  typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= MAX_SIZE_MM ? v : undefined;

/** Why a vise's sizes are inconsistent ([M79] text without units), or undefined. */
export function viseSizeError(f: ViseFixtureParams): { field: ViseSizeField, rel: 'more' | 'less', limitMm: number } | undefined {
  for (const k of VISE_SIZE_FIELDS) {
    if (!(f[k] > 0)) return {field: k, rel: 'more', limitMm: 0};
  }
  if (f.bodyHeightMm <= f.jawHeightMm) return {field: 'bodyHeightMm', rel: 'more', limitMm: f.jawHeightMm};
  const minLen = f.maxOpeningMm + 2 * f.jawThicknessMm + BODY_END_ALLOWANCE_MM;
  if (f.bodyLengthMm <= minLen + 1e-9) return {field: 'bodyLengthMm', rel: 'more', limitMm: minLen};
  if (f.baseWidthMm <= f.bodyWidthMm) return {field: 'baseWidthMm', rel: 'more', limitMm: f.bodyWidthMm};
  const bedH = Math.max(20, f.bodyHeightMm - f.jawHeightMm);
  if (f.baseHeightMm >= bedH) return {field: 'baseHeightMm', rel: 'less', limitMm: bedH};
  return undefined;
}

export type ChuckSizeField = 'bodyDiameterMm' | 'bodyHeightMm' | 'jawWidthMm' | 'jawHeightMm' | 'jawDepthMm';

/** Why a chuck's sizes are inconsistent, or undefined. */
export function chuckSizeError(f: ChuckFixtureParams): { field: ChuckSizeField, rel: 'more' | 'less', limitMm: number } | undefined {
  for (const k of ['bodyDiameterMm', 'bodyHeightMm', 'jawWidthMm'] as const) {
    if (!(f[k] > 0)) return {field: k, rel: 'more', limitMm: 0};
  }
  if (f.jawHeightMm != undefined && !(f.jawHeightMm > 0)) return {field: 'jawHeightMm', rel: 'more', limitMm: 0};
  if (f.jawDepthMm != undefined && !(f.jawDepthMm > 0)) return {field: 'jawDepthMm', rel: 'more', limitMm: 0};
  if (f.jawWidthMm >= f.bodyDiameterMm) return {field: 'jawWidthMm', rel: 'less', limitMm: f.bodyDiameterMm};
  if (f.jawDepthMm != undefined && f.jawDepthMm >= f.bodyDiameterMm / 2) return {field: 'jawDepthMm', rel: 'less', limitMm: f.bodyDiameterMm / 2};
  return undefined;
}

/**
 * A fixture's name and sizes from stored JSON ([R308], [R313]), or undefined when any field is
 * missing, out of range or inconsistent. Unknown fields are dropped.
 */
export function sanitizeFixtureParams(raw: unknown): FixtureParams | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name == 'string' ? r.name.trim().slice(0, MAX_NAME) : '';
  if (!name) return undefined;
  if (r.kind == 'vise') {
    const style: ViseStyle | undefined = r.style === 'kurt' || r.style === 'plain' ? r.style : undefined;
    if (!style) return undefined;
    const out: Partial<ViseFixtureParams> = {kind: 'vise', name, style};
    for (const k of VISE_SIZE_FIELDS) {
      const v = posNum(r[k]);
      if (v == undefined) return undefined;
      out[k] = v;
    }
    const f = out as ViseFixtureParams;
    return viseSizeError(f) ? undefined : f;
  }
  if (r.kind == 'chuck') {
    if (r.jawCount !== 3 && r.jawCount !== 4) return undefined;
    if (r.jawSteps !== 1 && r.jawSteps !== 2 && r.jawSteps !== 3) return undefined;
    const bodyDiameterMm = posNum(r.bodyDiameterMm), bodyHeightMm = posNum(r.bodyHeightMm), jawWidthMm = posNum(r.jawWidthMm);
    if (bodyDiameterMm == undefined || bodyHeightMm == undefined || jawWidthMm == undefined) return undefined;
    const optional = (v: unknown): number | undefined | null => v === undefined || v === null ? undefined : posNum(v) ?? null;
    const jawHeightMm = optional(r.jawHeightMm), jawDepthMm = optional(r.jawDepthMm);
    if (jawHeightMm === null || jawDepthMm === null) return undefined;
    const f: ChuckFixtureParams = {
      kind: 'chuck', name, jawCount: r.jawCount, bodyDiameterMm, bodyHeightMm, jawWidthMm,
      ...(jawHeightMm != undefined ? {jawHeightMm} : {}),
      ...(jawDepthMm != undefined ? {jawDepthMm} : {}),
      jawSteps: r.jawSteps,
    };
    return chuckSizeError(f) ? undefined : f;
  }
  return undefined;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A library fixture from stored JSON ([R308]), or undefined. */
export function sanitizeFixture(raw: unknown): Fixture | undefined {
  const id = raw && typeof raw == 'object' ? (raw as Record<string, unknown>).id : undefined;
  if (typeof id != 'string' || !ID_RE.test(id)) return undefined;
  const p = sanitizeFixtureParams(raw);
  return p ? {id, ...p} : undefined;
}

/**
 * Sanitizes a stored fixture list ([R308]): invalid entries and repeated IDs are dropped and
 * reported (1-based index) through `onInvalid`; the rest are kept in order.
 */
export function sanitizeFixtureList(raw: unknown[], onInvalid: (index: number) => void = () => {}): Fixture[] {
  const out: Fixture[] = [];
  const ids = new Set<string>();
  raw.forEach((r, i) => {
    const f = sanitizeFixture(r);
    if (!f || ids.has(f.id)) {
      onInvalid(i + 1);
      return;
    }
    ids.add(f.id);
    out.push(f);
  });
  return out;
}

/** A new unique fixture ID from a name: lowercase, `-` separated, suffixed `-2`, `-3`, … when taken. */
export function slugifyFixtureId(name: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const base = name.toLowerCase().replace(/["″]/g, 'in').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'fixture';
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  return id;
}

/** A name not used by `existing`: `base`, `base 2`, `base 3`, … */
export function uniqueFixtureName(base: string, existing: Iterable<string>): string {
  const names = new Set([...existing].map(n => n.toLowerCase()));
  let name = base;
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base} ${i}`;
  return name;
}

/**
 * The drawn body of a vise ([R191]): jaw plate height, overall height, jaw body depth, body width,
 * flange width and height (mm). Posted with the program ([R282]).
 */
export interface ViseBodySpec {
  style: ViseStyle
  plateHeightMm: number
  bodyHeightMm: number
  housingDepthMm: number
  bodyWidthMm: number
  baseWidthMm: number
  baseHeightMm: number
}

/** The drawn body of a library vise ([R191]). */
export function viseBody(f: ViseFixtureParams): ViseBodySpec {
  return {
    style: f.style,
    plateHeightMm: f.jawHeightMm,
    bodyHeightMm: f.bodyHeightMm,
    housingDepthMm: round6((f.bodyLengthMm - f.maxOpeningMm - 2 * f.jawThicknessMm - BODY_END_ALLOWANCE_MM) / 2),
    bodyWidthMm: f.bodyWidthMm,
    baseWidthMm: f.baseWidthMm,
    baseHeightMm: f.baseHeightMm,
  };
}

/** The drawn body of a former Kurt preset (a posted `PRESET=KURT-4|KURT-6`, [R280]). */
export function kurtPresetBody(preset: KurtPresetId): ViseBodySpec {
  return viseBody(kurtVise(preset));
}

/** The default Kurt preset whose body and jaws a resolved vise equals exactly, if any ([R282]). */
export function matchingKurtPreset(body: ViseBodySpec, jawWidthMm: number, jawThicknessMm: number): KurtPresetId | undefined {
  for (const id of Object.keys(KURT_PRESETS) as KurtPresetId[]) {
    const p = KURT_PRESETS[id];
    const b = kurtPresetBody(id);
    const same = (Object.keys(b) as Array<keyof ViseBodySpec>).every(k =>
      typeof b[k] == 'number' ? Math.abs((b[k] as number) - (body[k] as number)) <= 1e-6 : b[k] === body[k]);
    if (same && Math.abs(jawWidthMm - p.jawWidthMm) <= 1e-6 && Math.abs(jawThicknessMm - p.jawThicknessMm) <= 1e-6) return id;
  }
  return undefined;
}

/** `Kurt 4" vise` (or the name as is when it already says vise) for the header text ([R192]). */
export function viseLabel(name: string): string {
  return /\bvise\b/i.test(name) ? name : `${name} vise`;
}
