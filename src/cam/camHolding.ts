import type {StepModel} from '../step/stepModel';
import type {CamSetup, EvaluatedSetup, Vec3} from './camSetup';
import {
  ChuckFixtureParams, DEFAULT_FIXTURES, defaultChuckBodyHeight, defaultChuckJawWidth, Fixture, fixtureParams,
  kurtPresetBody, kurtVise, legacyChuck, matchingKurtPreset, sameFixtureParams, sanitizeFixtureParams, ViseBodySpec,
  viseBody, ViseFixtureParams, viseLabel,
} from './fixtures';

export {defaultChuckJawWidth};

/**
 * Workholding of a setup ([R191]): how the part is held on the machine.
 * - A `vise` (optional Kurt 4" / Kurt 6" preset or custom) clamps two opposite planar model faces
 *   (or sides of the stock as placed in the setup) with jaws `jawHeightMm` high; below the jaw top
 *   the volume outside each clamped face is keep-out for every toolpath.
 * - A `chuck` (3-jaw or 4-jaw) grips cylindrical, tube, or prismatic stock radially with 3 or 4
 *   jaws around the placed stock centre above a cylindrical chuck body below the stock bottom; both
 *   the radial jaws (below `jawTopZ`) and the chuck body (below `stockBottomZ`) are keep-out.
 */

/** Sides of the placed stock's bounding box in the setup's work frame ([R189]). */
export const STOCK_SIDES = ['stock:+X', 'stock:-X', 'stock:+Y', 'stock:-Y'] as const;
export type StockSide = typeof STOCK_SIDES[number];

/** A clamped face: a 1-based planar model face id or a stock side. */
export type ClampFace = number | StockSide;

/** Former built-in vise presets ([R191]), read from legacy plans and agent calls ([R313], [R314]). */
export const VISE_PRESET_IDS = ['kurt-4', 'kurt-6', 'custom'] as const;
export type VisePreset = typeof VISE_PRESET_IDS[number];

export interface VisePresetSpec {
  id: 'kurt-4' | 'kurt-6'
  label: string
  jawWidthMm: number
  jawDepthMm: number
  plateHeightMm: number
  bodyHeightMm: number
  maxOpeningMm: number
}

const presetSpec = (id: 'kurt-4' | 'kurt-6'): VisePresetSpec => {
  const f = kurtVise(id);
  return {
    id, label: viseLabel(f.name), jawWidthMm: f.jawWidthMm, jawDepthMm: f.jawThicknessMm,
    plateHeightMm: f.jawHeightMm, bodyHeightMm: f.bodyHeightMm, maxOpeningMm: f.maxOpeningMm,
  };
};

/** The former Kurt machinist vise presets ([R191]): the seeded `kurt-4` / `kurt-6` fixtures ([R308]). */
export const VISE_PRESETS: Record<'kurt-4' | 'kurt-6', VisePresetSpec> = {
  'kurt-4': presetSpec('kurt-4'),
  'kurt-6': presetSpec('kurt-6'),
};

export interface ViseHolding {
  kind: 'vise'
  /** The library vise this setup uses ([R313]); absent with a snapshot = not from the library. */
  fixtureId?: string
  /** Snapshot of the vise's name and sizes ([R313]); absent = `Custom` jaw blocks. */
  fixture?: ViseFixtureParams
  /** Legacy preset (`kurt-4`, `kurt-6`, `custom`), migrated on read ([R313]). */
  preset?: VisePreset
  clampFaces: [ClampFace, ClampFace]
  /** Jaw height above the bottom of the setup's starting stock (mm). */
  jawHeightMm: number
  /** `Custom` (or legacy preset) jaw width along the clamped faces (mm); absent = wider than the part. */
  jawWidthMm?: number
  /** `Custom` (or legacy preset) jaw thickness outward from the clamped faces, for drawing only (mm). */
  jawDepthMm?: number
  /**
   * Lateral shift of the part along {@link jawTangent} relative to the vise center (mm, default 0 =
   * centered). Positive shifts the part toward `+X` for `±Y` jaws (or `+Y` for `±X` jaws), so the
   * vise jaws sit `-jawOffsetMm` toward `-X`/`-Y` and the part's `+X`/`+Y` end can overhang them.
   * Requires a known jaw width (`jawWidthMm` or a Kurt vise preset).
   */
  jawOffsetMm?: number
}

export const CHUCK_JAW_COUNTS = [3, 4] as const;
export type ChuckJawCount = typeof CHUCK_JAW_COUNTS[number];

/** Common scroll/independent chuck body diameters for quick selection (mm). */
export const CHUCK_DIAMETER_PRESETS_MM = [80, 100, 125, 160] as const;
export const DEFAULT_CHUCK_DIAMETER_MM = 100;

export interface ChuckHolding {
  kind: 'chuck'
  /** The library chuck this setup uses ([R313]). */
  fixtureId?: string
  /** Snapshot of the chuck's name and sizes ([R313]). */
  fixture?: ChuckFixtureParams
  /** Legacy (and agent) chuck sizes without a snapshot, resolved like a legacy plan ([R313]). */
  jawCount?: ChuckJawCount
  /** Legacy outer diameter of the chuck body (mm). */
  chuckDiameterMm?: number
  /** Jaw height above the bottom of the setup's starting stock (mm). */
  jawHeightMm: number
  /** Legacy tangential width of each radial jaw (mm). */
  jawWidthMm?: number
  /** Legacy radial depth of each jaw outward from the grip circle (mm). */
  jawDepthMm?: number
  /** Diameter the jaws grip (mm); defaults to placed stock diameter / span. */
  gripDiameterMm?: number
  /** Optional angular rotation of jaw #1 from +X in work XY (degrees, default 0). */
  angleOffsetDeg?: number
}

export interface OtherHolding {
  kind: 'other'
  note: string
}

export type SetupHolding = ViseHolding | ChuckHolding | OtherHolding;

/** Jaw thickness drawn when `jawDepthMm` is absent on a generic vise (mm). */
export const DEFAULT_JAW_DEPTH_MM = 10;
/** Largest angle (degrees) between the clamped faces' normals and anti-parallel / horizontal. */
export const CLAMP_ANGLE_TOL_DEG = 1;
const MAX_NOTE = 200;

/** One jaw's clamping plane in work XY: its outward normal points into the jaw ([R191]). */
export interface JawPlane {
  face: ClampFace
  /** A point of the clamped face in work XY (mm): the face centroid or the stock side's middle. */
  point: [number, number]
  /** Unit outward normal of the clamped face in work XY. */
  normal: [number, number]
}

/** One keep-out jaw entry in work XY. */
export interface CamHoldingJaw {
  point: [number, number]
  normal: [number, number]
  halfWidthMm?: number
  /** Optional outward radial depth from `point` along `normal` (mm); absent = unbounded half-space. */
  outerDepthMm?: number
}

/** Cylindrical chuck body keep-out in work coordinates, below `topZ` (`stockBottomZ`). */
export interface CamChuckBody {
  center: [number, number]
  radius: number
  topZ: number
}

/**
 * The keep-out of a setup's fixture in work coordinates, sent with every generation request of the
 * setup (part of its cache keys, [R133]): below `jawTopZ`, the volume of each jaw (half-space or
 * radial jaw block when `outerDepthMm` is set), plus the cylindrical `chuckBody` below `topZ`.
 */
export interface CamHoldingPayload {
  fixtureKind?: 'vise' | 'chuck'
  jawTopZ: number
  jawHeightMm: number
  jaws: CamHoldingJaw[]
  chuckBody?: CamChuckBody
}

/**
 * One jaw of a fixture in work coordinates ([R191]), as a posted `(FIXTURE JAW …)` comment carries
 * it ([R282]).
 */
export interface FixtureJawSpec {
  /** Centre of the jaw's gripping face in work XY (mm): on the clamped face or the grip circle. */
  point: [number, number]
  /** Unit direction in work XY from the gripping face into the jaw (away from the part). */
  normal: [number, number]
  /** Jaw width along the gripping face (mm). */
  widthMm: number
  /** Jaw thickness (vise) or radial depth (chuck) along `normal` (mm). */
  thicknessMm: number
}

/**
 * A setup's vise or chuck in work coordinates, as [U63] draws it ([R191]): what the posted
 * `(FIXTURE …)` comments carry ([R282]) so the Program tab draws the same fixture ([R280], [R281]).
 */
export interface FixtureSpec {
  kind: 'vise' | 'chuck'
  /** Kurt vise preset whose body the vise has exactly (posted as `PRESET=`, [R282]). */
  preset?: 'kurt-4' | 'kurt-6'
  /** A library vise's body when it is no default preset; absent without a preset = plain jaw blocks. */
  vise?: ViseBodySpec
  /** Work Z the jaws stand on (the bottom of the setup's starting stock), also the chuck body's top. */
  bottomZ: number
  /** Jaw (grip) height above `bottomZ` (mm). */
  jawHeightMm: number
  /** The 2 vise jaws (the first one sets a Kurt vise's direction) or the chuck's radial jaws. */
  jaws: FixtureJawSpec[]
  /**
   * Chuck body: axis in work XY and outer diameter (mm); body height when not
   * `max(15, 0.45 × D)`, jaw steps when not 2, and the chuck face's work Z when below `bottomZ`.
   */
  chuck?: { center: [number, number], diameterMm: number, bodyHeightMm?: number, jawSteps?: number, faceZ?: number }
}

/** One oriented 8-corner box component of a 3D fixture, in its geometry's frame (model or work). */
export interface FixtureBoxPart {
  role: 'jaw' | 'housing' | 'bed' | 'parallel' | 'jaw-step'
  /** 8 corners (bit 2 = depth, bit 1 = width, bit 0 = height). */
  corners: Vec3[]
}

export interface ViseFixtureGeometry {
  kind: 'vise'
  preset?: VisePreset
  /** Drawn as a Kurt-style vise or as plain boxes ([R191]); absent = jaw blocks only. */
  style?: 'kurt' | 'plain'
  /** How far the base flange sticks out each side of the body, and its height (mm). */
  baseEarMm?: number
  baseHeightMm?: number
  parts: FixtureBoxPart[]
}

export interface ChuckFixtureGeometry {
  kind: 'chuck'
  jawCount: number
  /** Center of the chuck top face (at `stockBottomZ`), in the geometry's frame. */
  topCenter: Vec3
  /** Orthonormal work-frame basis `[uX, uY, uZ]` in the geometry's frame (chuck axis = `uZ`). */
  basis: [Vec3, Vec3, Vec3]
  chuckRadiusMm: number
  bodyHeightMm: number
  boreRadiusMm: number
  jaws: FixtureBoxPart[]
}

export type FixtureGeometry = ViseFixtureGeometry | ChuckFixtureGeometry;

/**
 * The library vise of a holding ([R313]): its snapshot, or a legacy Kurt preset sized as before;
 * undefined for `Custom` jaw blocks.
 */
export function viseFixtureOf(h: ViseHolding): ViseFixtureParams | undefined {
  if (h.fixture) return h.fixture;
  if (h.preset == 'kurt-4' || h.preset == 'kurt-6') return kurtVise(h.preset, h.jawWidthMm, h.jawDepthMm);
  return undefined;
}

/** The chuck of a holding ([R313]): its snapshot, or legacy sizes resolved as before; undefined when invalid. */
export function chuckFixtureOf(h: ChuckHolding): ChuckFixtureParams | undefined {
  if (h.fixture) return h.fixture;
  if ((h.jawCount === 3 || h.jawCount === 4) && h.chuckDiameterMm != undefined && Number.isFinite(h.chuckDiameterMm) && h.chuckDiameterMm > 0) {
    return legacyChuck(h.jawCount, h.chuckDiameterMm, h.jawWidthMm, h.jawDepthMm);
  }
  return undefined;
}

/**
 * Work Z of a chuck's face ([R191]): the stock bottom, or the fixture's jaw height below the jaw top
 * when that reaches lower.
 */
export function chuckFaceZ(f: ChuckFixtureParams, stockBottomZ: number, gripHeightMm: number): number {
  return stockBottomZ - Math.max(0, (f.jawHeightMm ?? 0) - gripHeightMm);
}

/**
 * Default grip diameter (mm) for a chuck on `ev`: the upright round stock's diameter, or for box /
 * non-upright stock the XY outer span (`max(sx, sy)` for a 4-jaw chuck gripping flats, or
 * circumscribed circle `hypot(sx, sy)` for a 3-jaw chuck).
 */
export function defaultChuckGripDiameter(ev: EvaluatedSetup, jawCount: ChuckJawCount): number {
  if (ev.stockDiameter != undefined) return ev.stockDiameter;
  const sx = ev.workStockBounds.max[0] - ev.workStockBounds.min[0];
  const sy = ev.workStockBounds.max[1] - ev.workStockBounds.min[1];
  return jawCount == 4 ? Math.max(sx, sy) : Math.hypot(sx, sy);
}

/** Default chuck outer diameter (mm) large enough to grip the placed stock in `ev`. */
export function defaultChuckDiameterForStock(ev: EvaluatedSetup, jawCount: ChuckJawCount): number {
  const grip = defaultChuckGripDiameter(ev, jawCount);
  const minDia = grip + 10;
  if (minDia <= DEFAULT_CHUCK_DIAMETER_MM) return DEFAULT_CHUCK_DIAMETER_MM;
  for (const preset of CHUCK_DIAMETER_PRESETS_MM) {
    if (preset >= minDia) return preset;
  }
  return Math.ceil((grip + 20) / 10) * 10;
}

/** Default grip height (mm) when enabling a fixture: `min(8, partHeight * 0.5)`, always < partHeight. */
export function defaultJawHeight(ev: EvaluatedSetup): number {
  const partHeight = ev.workModelBounds.max[2] - ev.workModelBounds.min[2];
  if (!(partHeight > 0)) return 4;
  return Math.round(Math.min(8, partHeight * 0.5) * 100) / 100;
}

/**
 * Canonical unit vector along a vise jaw's length (perpendicular to `j.normal` in work XY),
 * oriented consistently so `tx > 1e-6 || (Math.abs(tx) <= 1e-6 && ty > 0)`: `+X` for `±Y` jaws,
 * `+Y` for `±X` jaws. Both opposite jaws of a vise share the exact same tangent direction.
 */
export function jawTangent(j: Pick<JawPlane, 'normal'>): [number, number] {
  const [nx, ny] = j.normal;
  const len = Math.hypot(nx, ny) || 1;
  let tx = -ny / len;
  let ty = nx / len;
  if (!(tx > 1e-6 || (Math.abs(tx) <= 1e-6 && ty > 0))) {
    tx = -tx;
    ty = -ty;
  }
  return [tx || 0, ty || 0];
}

/** Extent of the placed stock in `ev` along a unit work-XY direction `t`: center and full span (mm). */
export function stockExtentAlong(ev: EvaluatedSetup, t: [number, number]): { center: number, span: number } {
  const b = ev.workStockBounds;
  const cx = (b.min[0] + b.max[0]) / 2;
  const cy = (b.min[1] + b.max[1]) / 2;
  return {
    center: cx * t[0] + cy * t[1],
    span: Math.abs(t[0]) * (b.max[0] - b.min[0]) + Math.abs(t[1]) * (b.max[1] - b.min[1]),
  };
}

export function cloneHolding(h: SetupHolding): SetupHolding {
  if (h.kind == 'vise') {
    const copy: ViseHolding = {...h, clampFaces: [h.clampFaces[0], h.clampFaces[1]]};
    if (h.fixture) copy.fixture = {...h.fixture};
    if (copy.jawOffsetMm != undefined && Math.abs(copy.jawOffsetMm) <= 1e-6) delete copy.jawOffsetMm;
    return copy;
  }
  if (h.kind == 'chuck') return h.fixture ? {...h, fixture: {...h.fixture}} : {...h};
  return {kind: 'other', note: h.note};
}

function isStockSide(v: unknown): v is StockSide {
  return typeof v == 'string' && (STOCK_SIDES as readonly string[]).includes(v);
}

function isVisePreset(v: unknown): v is VisePreset {
  return typeof v == 'string' && (VISE_PRESET_IDS as readonly string[]).includes(v);
}

function clampLabel(f: ClampFace): string {
  return typeof f == 'number' ? `#${f}` : f.slice(6).replace('-', '\u2212');
}

const fmtMm = (mm: number, inches: boolean) =>
  inches ? `${Number((mm / 25.4).toFixed(3))} in` : `${Number(mm.toFixed(2))} mm`;

/**
 * Header text of a holding ([R191], [R192]):
 * - Generic/custom vise: `Vise on faces #3/#5, jaws 8 mm`, `Vise on stock −X/+X, jaws 8 mm`
 * - Kurt 4"/6" vise: `Kurt 4" vise on stock −Y/+Y, jaws 8 mm`, `Kurt 6" vise on faces #3/#5, jaws 8 mm`
 * - Chuck: `3-jaw Ø100 mm chuck, jaws 8 mm`, `4-jaw Ø125 mm chuck, jaws 10 mm`
 * - Other: `Holding: <note>`, or `Holding: not set`.
 */
export function describeHolding(h: SetupHolding | undefined, inches = false): string {
  if (!h) return 'Holding: not set';
  if (h.kind == 'other') return `Holding: ${h.note}`;
  if (h.kind == 'chuck') {
    const f = chuckFixtureOf(h);
    if (!f) return `Chuck, jaws ${fmtMm(h.jawHeightMm, inches)}`;
    return `${f.jawCount}-jaw \u00d8${fmtMm(f.bodyDiameterMm, inches)} chuck, jaws ${fmtMm(h.jawHeightMm, inches)}`;
  }
  const [a, b] = h.clampFaces;
  let on: string;
  if (typeof a == 'number' && typeof b == 'number') on = `faces ${clampLabel(a)}/${clampLabel(b)}`;
  else if (typeof a != 'number' && typeof b != 'number') on = `stock ${clampLabel(a)}/${clampLabel(b)}`;
  else on = [a, b].map(f => typeof f == 'number' ? `face ${clampLabel(f)}` : `stock ${clampLabel(f)}`).join('/');
  const vf = viseFixtureOf(h);
  const prefix = vf ? viseLabel(vf.name) : 'Vise';
  const offset = h.jawOffsetMm != undefined && Math.abs(h.jawOffsetMm) > 1e-6
    ? `, offset ${h.jawOffsetMm > 0 ? '+' : '\u2212'}${fmtMm(Math.abs(h.jawOffsetMm), inches)}`
    : '';
  return `${prefix} on ${on}, jaws ${fmtMm(h.jawHeightMm, inches)}${offset}`;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** A clamp face's plane in the setup's work frame (3D normal for the checks), or an error. */
function clampPlane(f: ClampFace, model: StepModel, ev: EvaluatedSetup):
    { point: Vec3, normal: Vec3 } | { error: string } {
  if (typeof f == 'number') {
    const face = Number.isInteger(f) && f >= 1 ? model.faces[f - 1] : undefined;
    if (!face) return {error: `Face #${f} does not exist (the model has ${model.faces.length} faces).`};
    if (!face.planar || !face.normal) return {error: `Face #${f} is not planar (${face.surfaceType}); a vise clamps planar faces.`};
    const [uX, uY, uZ] = ev.basis;
    return {point: ev.modelToWork(face.centroid), normal: [dot(face.normal, uX), dot(face.normal, uY), dot(face.normal, uZ)]};
  }
  const b = ev.workStockBounds;
  const mid: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  switch (f) {
    case 'stock:+X': return {point: [b.max[0], mid[1], mid[2]], normal: [1, 0, 0]};
    case 'stock:-X': return {point: [b.min[0], mid[1], mid[2]], normal: [-1, 0, 0]};
    case 'stock:+Y': return {point: [mid[0], b.max[1], mid[2]], normal: [0, 1, 0]};
    case 'stock:-Y': return {point: [mid[0], b.min[1], mid[2]], normal: [0, -1, 0]};
  }
}

/**
 * The two jaw planes of a vise holding in the setup's work frame, or why the holding does not fit
 * the setup ([R191]): both clamped faces planar, their normals horizontal and anti-parallel within
 * 1°, facing away from each other, within the Kurt preset max opening (if a Kurt preset), and the
 * jaw height above 0 and below the part's height.
 */
export function viseJaws(h: ViseHolding, model: StepModel, ev: EvaluatedSetup):
    { ok: true, jaws: [JawPlane, JawPlane], openingMm: number } | { ok: false, error: string } {
  const label = (f: ClampFace) => typeof f == 'number' ? `Face #${f}` : `Stock side ${f.slice(6)}`;
  const planes: Array<{ point: Vec3, normal: Vec3 }> = [];
  if (h.clampFaces[0] === h.clampFaces[1]) return {ok: false, error: 'The two clamped faces must differ.'};
  const sinTol = Math.sin(CLAMP_ANGLE_TOL_DEG * Math.PI / 180);
  const cosTol = Math.cos(CLAMP_ANGLE_TOL_DEG * Math.PI / 180);
  for (const f of h.clampFaces) {
    const p = clampPlane(f, model, ev);
    if ('error' in p) return {ok: false, error: p.error};
    if (Math.abs(p.normal[2]) > sinTol) {
      return {ok: false, error: `${label(f)} is not vertical in ${ev.setup.name} (its normal is ${Number((Math.asin(Math.min(1, Math.abs(p.normal[2]))) * 180 / Math.PI).toFixed(1))}\u00b0 from horizontal); vise jaws clamp vertical faces.`};
    }
    planes.push(p);
  }
  const [a, b] = planes;
  if (dot(a.normal, b.normal) > -cosTol) {
    return {ok: false, error: `${label(h.clampFaces[0])} and ${label(h.clampFaces[1])} are not opposite and parallel (within ${CLAMP_ANGLE_TOL_DEG}\u00b0).`};
  }
  const ab: Vec3 = [b.point[0] - a.point[0], b.point[1] - a.point[1], b.point[2] - a.point[2]];
  const openingMm = -dot(ab, a.normal);
  if (openingMm <= 1e-6) {
    return {ok: false, error: `${label(h.clampFaces[0])} and ${label(h.clampFaces[1])} face each other; a vise clamps two outside faces that face away from each other.`};
  }
  const vf = viseFixtureOf(h);
  if (vf && openingMm > vf.maxOpeningMm + 0.01) {
    return {ok: false, error: `Clamped span (${Number(openingMm.toFixed(2))} mm) exceeds ${viseLabel(vf.name)} max opening (${Number(vf.maxOpeningMm.toFixed(3))} mm).`};
  }
  const partHeight = ev.workModelBounds.max[2] - ev.workModelBounds.min[2];
  if (!(h.jawHeightMm > 0) || h.jawHeightMm >= partHeight) {
    return {ok: false, error: `jawHeightMm must be greater than 0 and less than the part's height in ${ev.setup.name} (${Number(partHeight.toFixed(3))} mm).`};
  }
  const toJaw = (f: ClampFace, p: { point: Vec3, normal: Vec3 }): JawPlane => {
    const len = Math.hypot(p.normal[0], p.normal[1]) || 1;
    return {face: f, point: [p.point[0], p.point[1]], normal: [p.normal[0] / len, p.normal[1] / len]};
  };
  const jaws: [JawPlane, JawPlane] = [toJaw(h.clampFaces[0], a), toJaw(h.clampFaces[1], b)];
  if (h.jawOffsetMm !== undefined) {
    if (!Number.isFinite(h.jawOffsetMm)) {
      return {ok: false, error: 'jawOffsetMm must be a finite number.'};
    }
    if (Math.abs(h.jawOffsetMm) > 1e-6) {
      const effWidth = viseJawWidth(h);
      if (effWidth == undefined) {
        return {ok: false, error: 'jawOffsetMm requires a jaw width (or a library vise).'};
      }
      const {span: stockSpan} = stockExtentAlong(ev, jawTangent(jaws[0]));
      const minOverlap = Math.min(5, stockSpan / 2);
      const maxOffset = (effWidth + stockSpan) / 2 - minOverlap;
      if (Math.abs(h.jawOffsetMm) > maxOffset + 1e-6) {
        return {
          ok: false,
          error: `Part offset (${Number(h.jawOffsetMm.toFixed(2))} mm) exceeds the jaw overlap limit (\u00b1${Number(Math.max(0, maxOffset).toFixed(2))} mm; at least ${Number(minOverlap.toFixed(2))} mm must remain clamped).`,
        };
      }
    }
  }
  return {ok: true, jaws, openingMm};
}

export interface EvaluatedChuckJaws {
  fixture: ChuckFixtureParams
  center: [number, number]
  chuckRadiusMm: number
  gripDiameterMm: number
  gripRadiusMm: number
  jawWidthMm: number
  outerDepthMm: number
  jaws: CamHoldingJaw[]
}

/**
 * Validates a 3-jaw or 4-jaw chuck holding against `ev` and computes its radial jaw planes in work
 * XY ([R191]): 3 jaws at 0°/120°/240° or 4 jaws at 0°/90°/180°/270° (+ `angleOffsetDeg`).
 */
export function chuckJaws(h: ChuckHolding, ev: EvaluatedSetup):
    { ok: true, data: EvaluatedChuckJaws } | { ok: false, error: string } {
  const f = chuckFixtureOf(h);
  if (!f) {
    if (h.jawCount !== 3 && h.jawCount !== 4) return {ok: false, error: 'jawCount must be 3 or 4.'};
    return {ok: false, error: 'chuckDiameterMm must be greater than 0.'};
  }
  const chuckDiameterMm = f.bodyDiameterMm;
  const partHeight = ev.workModelBounds.max[2] - ev.workModelBounds.min[2];
  if (!Number.isFinite(h.jawHeightMm) || !(h.jawHeightMm > 0) || h.jawHeightMm >= partHeight) {
    return {ok: false, error: `jawHeightMm must be greater than 0 and less than the part's height in ${ev.setup.name} (${Number(partHeight.toFixed(3))} mm).`};
  }
  const gripDiameterMm = h.gripDiameterMm ?? defaultChuckGripDiameter(ev, f.jawCount);
  if (!Number.isFinite(gripDiameterMm) || gripDiameterMm <= 0) {
    return {ok: false, error: 'gripDiameterMm must be greater than 0.'};
  }
  if (gripDiameterMm >= chuckDiameterMm) {
    return {
      ok: false,
      error: `Stock / grip diameter (${Number(gripDiameterMm.toFixed(2))} mm) must be smaller than chuck diameter (${Number(chuckDiameterMm.toFixed(2))} mm).`,
    };
  }
  const jawWidthMm = f.jawWidthMm;
  if (!Number.isFinite(jawWidthMm) || jawWidthMm <= 0 || jawWidthMm >= chuckDiameterMm) {
    return {ok: false, error: `jawWidthMm must be greater than 0 and smaller than chuck diameter (${Number(chuckDiameterMm.toFixed(2))} mm).`};
  }
  const angleOffsetDeg = h.angleOffsetDeg ?? 0;
  if (!Number.isFinite(angleOffsetDeg)) {
    return {ok: false, error: 'angleOffsetDeg must be a finite number.'};
  }
  const b = ev.workStockBounds;
  const center: [number, number] = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
  const chuckRadiusMm = chuckDiameterMm / 2;
  const gripRadiusMm = gripDiameterMm / 2;
  const outerDepthMm = f.jawDepthMm != undefined && Number.isFinite(f.jawDepthMm) && f.jawDepthMm > 0
    ? f.jawDepthMm
    : Math.max(0.5, chuckRadiusMm - gripRadiusMm);
  const halfWidthMm = jawWidthMm / 2;
  const jaws: CamHoldingJaw[] = [];
  for (let i = 0; i < f.jawCount; i++) {
    const rad = ((i * 360) / f.jawCount + angleOffsetDeg) * Math.PI / 180;
    const nx = Math.cos(rad), ny = Math.sin(rad);
    jaws.push({
      point: [center[0] + gripRadiusMm * nx, center[1] + gripRadiusMm * ny],
      normal: [nx, ny],
      halfWidthMm,
      outerDepthMm,
    });
  }
  return {
    ok: true,
    data: {fixture: f, center, chuckRadiusMm, gripDiameterMm, gripRadiusMm, jawWidthMm, outerDepthMm, jaws},
  };
}

/** Why a setup's holding does not fit it, or undefined ([R191]). */
export function holdingError(setup: CamSetup, model: StepModel, ev: EvaluatedSetup): string | undefined {
  const h = setup.holding;
  if (!h || h.kind == 'other') return undefined;
  if (h.kind == 'chuck') {
    const r = chuckJaws(h, ev);
    return r.ok ? undefined : r.error;
  }
  const r = viseJaws(h, model, ev);
  return r.ok ? undefined : r.error;
}

/**
 * The keep-out request payload of a setup's vise or chuck ([R191]), with the jaw top `jawHeightMm`
 * above `stockBottomZ` (the bottom of the setup's starting stock in work coordinates); undefined
 * without a vise/chuck or when it does not fit.
 */
export function holdingPayload(setup: CamSetup, model: StepModel, ev: EvaluatedSetup, stockBottomZ: number):
    CamHoldingPayload | undefined {
  const h = setup.holding;
  if (!h || h.kind == 'other') return undefined;
  if (h.kind == 'chuck') {
    const r = chuckJaws(h, ev);
    if (!r.ok) return undefined;
    const d = r.data;
    return {
      fixtureKind: 'chuck',
      jawTopZ: stockBottomZ + h.jawHeightMm,
      jawHeightMm: h.jawHeightMm,
      jaws: d.jaws,
      chuckBody: {center: d.center, radius: d.chuckRadiusMm, topZ: chuckFaceZ(d.fixture, stockBottomZ, h.jawHeightMm)},
    };
  }
  const r = viseJaws(h, model, ev);
  if (!r.ok) return undefined;
  const effWidth = viseJawWidth(h);
  const half = effWidth != undefined ? effWidth / 2 : undefined;
  const jawOffset = h.jawOffsetMm ?? 0;
  return {
    fixtureKind: 'vise',
    jawTopZ: stockBottomZ + h.jawHeightMm,
    jawHeightMm: h.jawHeightMm,
    jaws: r.jaws.map(j => {
      if (half == undefined) return {point: j.point, normal: j.normal};
      const [nx, ny] = j.normal;
      const t = jawTangent(j);
      const d0 = j.point[0] * nx + j.point[1] * ny;
      const {center: stockCenterT} = stockExtentAlong(ev, t);
      const viseCenterT = stockCenterT - jawOffset;
      return {
        point: [d0 * nx + viseCenterT * t[0], d0 * ny + viseCenterT * t[1]],
        normal: j.normal,
        halfWidthMm: half,
      };
    }),
  };
}

/** An 8-corner work-frame box from local `(d, t, z)` intervals along `(nx, ny)` and `(-ny, nx)`. */
function orientedBox(
  nx: number,
  ny: number,
  dRange: [number, number],
  tRange: [number, number],
  zRange: [number, number],
): Vec3[] {
  const tx = -ny, ty = nx;
  const corners: Vec3[] = [];
  for (const d of dRange) {
    for (const t of tRange) {
      for (const z of zRange) {
        corners.push([d * nx + t * tx, d * ny + t * ty, z]);
      }
    }
  }
  return corners;
}

/** Builds an 8-corner model-space box from work-frame local `(d, t, z)` intervals along `(nx, ny)` and `(-ny, nx)`. */
function orientedWorkBox(
  ev: EvaluatedSetup,
  nx: number,
  ny: number,
  dRange: [number, number],
  tRange: [number, number],
  zRange: [number, number],
): Vec3[] {
  return orientedBox(nx, ny, dRange, tRange, zRange).map(c => ev.workToModel(c));
}

/** A vise's jaw width (mm): the library vise's, else the `Custom` jaws' (undefined = wider than the part). */
export function viseJawWidth(h: ViseHolding): number | undefined {
  return viseFixtureOf(h)?.jawWidthMm ?? h.jawWidthMm;
}

/** A vise jaw block in the work frame: `depth` out from its clamped plane `d0` along its outward normal `n`, `half` either side of `c0` along `(-n[1], n[0])`. */
interface ViseJawBlock {
  n: [number, number]
  d0: number
  c0: number
  half: number
  depth: number
}

/**
 * The jaw blocks of a vise as drawn for a custom vise ([R191]): each jaw's thickness out from its
 * clamped face, its width centred on the vise centre (or the stock's extent plus 5 mm each side).
 */
function viseJawBlocks(h: ViseHolding, jaws: [JawPlane, JawPlane], ev: EvaluatedSetup): ViseJawBlock[] {
  const vf = viseFixtureOf(h);
  const depth = vf?.jawThicknessMm ?? h.jawDepthMm ?? DEFAULT_JAW_DEPTH_MM;
  const jawW = vf?.jawWidthMm ?? h.jawWidthMm;
  const jawOffset = h.jawOffsetMm ?? 0;
  const b = ev.workStockBounds;
  const cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2;
  return jaws.map(j => {
    const [nx, ny] = j.normal;
    const tx = -ny, ty = nx;
    const [jtX, jtY] = jawTangent(j);
    const vx = cx - jawOffset * jtX;
    const vy = cy - jawOffset * jtY;
    let c0: number, half: number;
    if (jawW != undefined) {
      c0 = vx * tx + vy * ty;
      half = jawW / 2;
    } else {
      // the stock's extent along the face, plus 5 mm each side
      const ext = Math.abs(tx) * (b.max[0] - b.min[0]) + Math.abs(ty) * (b.max[1] - b.min[1]);
      c0 = cx * tx + cy * ty;
      half = ext / 2 + 5;
    }
    const d0 = j.point[0] * nx + j.point[1] * ny;
    return {n: [nx, ny], d0, c0, half, depth};
  });
}

/**
 * The jaw boxes for [U63] ([R191]): 8 corners each in model coordinates, from `stockBottomZ` up to
 * the jaw top. Returns 2 boxes for a vise or 3/4 radial jaw boxes for a chuck.
 */
export function jawBoxesModel(setup: CamSetup, model: StepModel, ev: EvaluatedSetup, stockBottomZ = ev.workStockBounds.min[2]):
    Vec3[][] | undefined {
  const h = setup.holding;
  if (!h || h.kind == 'other') return undefined;
  const top = stockBottomZ + h.jawHeightMm;
  if (h.kind == 'chuck') {
    const r = chuckJaws(h, ev);
    if (!r.ok) return undefined;
    const {jaws} = r.data;
    const face = chuckFaceZ(r.data.fixture, stockBottomZ, h.jawHeightMm);
    return jaws.map(j => {
      const [nx, ny] = j.normal;
      const tx = -ny, ty = nx;
      const d0 = j.point[0] * nx + j.point[1] * ny;
      const t0 = j.point[0] * tx + j.point[1] * ty;
      const half = j.halfWidthMm ?? r.data.jawWidthMm / 2;
      const depth = j.outerDepthMm ?? Math.max(1, r.data.chuckRadiusMm - r.data.gripRadiusMm);
      return orientedWorkBox(ev, nx, ny, [d0, d0 + depth], [t0 - half, t0 + half], [face, top]);
    });
  }
  const r = viseJaws(h, model, ev);
  if (!r.ok) return undefined;
  return viseJawBlocks(h, r.jaws, ev).map(({n, d0, c0, half, depth}) =>
    orientedWorkBox(ev, n[0], n[1], [d0, d0 + depth], [c0 - half, c0 + half], [stockBottomZ, top]));
}

/**
 * A setup's vise or chuck in work coordinates as [U63] draws it ([R191]), the jaws standing on
 * `stockBottomZ` (the bottom of the setup's starting stock); undefined without a vise or chuck or
 * when it does not fit. Posted with the setup's program as `(FIXTURE …)` comments ([R282]).
 */
export function fixtureSpec(setup: CamSetup, model: StepModel, ev: EvaluatedSetup, stockBottomZ = ev.workStockBounds.min[2]):
    FixtureSpec | undefined {
  const h = setup.holding;
  if (!h || h.kind == 'other') return undefined;
  if (h.kind == 'chuck') {
    const r = chuckJaws(h, ev);
    if (!r.ok) return undefined;
    const d = r.data;
    const f = d.fixture;
    const face = chuckFaceZ(f, stockBottomZ, h.jawHeightMm);
    return {
      kind: 'chuck',
      bottomZ: stockBottomZ,
      jawHeightMm: h.jawHeightMm,
      jaws: d.jaws.map(j => ({
        point: j.point,
        normal: j.normal,
        widthMm: 2 * (j.halfWidthMm ?? d.jawWidthMm / 2),
        thicknessMm: j.outerDepthMm ?? Math.max(1, d.chuckRadiusMm - d.gripRadiusMm),
      })),
      chuck: {
        center: d.center,
        diameterMm: f.bodyDiameterMm,
        ...(Math.abs(f.bodyHeightMm - defaultChuckBodyHeight(f.bodyDiameterMm)) > 1e-9 ? {bodyHeightMm: f.bodyHeightMm} : {}),
        ...(f.jawSteps != 2 ? {jawSteps: f.jawSteps} : {}),
        ...(face < stockBottomZ - 1e-9 ? {faceZ: face} : {}),
      },
    };
  }
  const r = viseJaws(h, model, ev);
  if (!r.ok) return undefined;
  const vf = viseFixtureOf(h);
  if (!vf) {
    // custom vise: each jaw block on its own clamped face
    return {
      kind: 'vise',
      bottomZ: stockBottomZ,
      jawHeightMm: h.jawHeightMm,
      jaws: viseJawBlocks(h, r.jaws, ev).map(({n, d0, c0, half, depth}) => ({
        point: [d0 * n[0] - c0 * n[1], d0 * n[1] + c0 * n[0]],
        normal: n,
        widthMm: 2 * half,
        thicknessMm: depth,
      })),
    };
  }
  // Kurt vise: both plates square to the first jaw's clamped face, centred on the vise centre
  const [j0, j1] = r.jaws;
  const [nx, ny] = j0.normal;
  const tx = -ny, ty = nx;
  const [jtX, jtY] = jawTangent(j0);
  const jawOffset = h.jawOffsetMm ?? 0;
  const b = ev.workStockBounds;
  const cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2;
  const tCenter = (cx - jawOffset * jtX) * tx + (cy - jawOffset * jtY) * ty;
  const at = (d: number): [number, number] => [d * nx + tCenter * tx, d * ny + tCenter * ty];
  const widthMm = vf.jawWidthMm;
  const thicknessMm = vf.jawThicknessMm;
  const body = viseBody(vf);
  const preset = matchingKurtPreset(body, widthMm, thicknessMm);
  return {
    kind: 'vise',
    ...(preset ? {preset} : {vise: body}),
    bottomZ: stockBottomZ,
    jawHeightMm: h.jawHeightMm,
    jaws: [
      {point: at(j0.point[0] * nx + j0.point[1] * ny), normal: [nx, ny], widthMm, thicknessMm},
      {point: at(j1.point[0] * nx + j1.point[1] * ny), normal: [-nx || 0, -ny || 0], widthMm, thicknessMm},
    ],
  };
}

/**
 * The 3D fixture of a {@link FixtureSpec} in work coordinates, drawn by [U63] ([R191], in model
 * coordinates by {@link fixtureGeometryModel}) and the Program tab ([R281]):
 * - Library vise (`preset` or `vise` body): steel jaw plates, jaw bodies behind them, the vise body
 *   on its base flange, and parallel bars when the jaws are lower than the plate height; drawn in
 *   Kurt style or as plain boxes ({@link ViseFixtureGeometry.style}).
 * - `Custom` vise: two translucent jaw blocks.
 * - Chuck: cylindrical chuck body (with center bore) below its face (`bottomZ`, or `chuck.faceZ`)
 *   and radial jaws of 1–3 steps from the face up to the jaw top.
 * Undefined for a chuck without its body or jaws, or a library vise without two jaws.
 */
export function fixtureGeometryWork(spec: FixtureSpec): FixtureGeometry | undefined {
  const z0 = spec.bottomZ;
  const top = z0 + spec.jawHeightMm;
  // a gripping face centre as (d, t) along the normal n and along (-n[1], n[0])
  const local = (p: [number, number], n: [number, number]) => ({d: p[0] * n[0] + p[1] * n[1], t: p[1] * n[0] - p[0] * n[1]});

  if (spec.kind == 'chuck') {
    const c = spec.chuck;
    if (!c || spec.jaws.length == 0) return undefined;
    const face = Math.min(z0, c.faceZ ?? z0);
    const jawH = top - face;
    const steps = c.jawSteps == 1 || c.jawSteps == 3 ? c.jawSteps : 2;
    const chuckRadiusMm = c.diameterMm / 2;
    const gripRadiusMm = Math.min(...spec.jaws.map(j =>
      (j.point[0] - c.center[0]) * j.normal[0] + (j.point[1] - c.center[1]) * j.normal[1]));
    const jaws: FixtureBoxPart[] = [];
    for (const j of spec.jaws) {
      const [nx, ny] = j.normal;
      const {d: d0, t: t0} = local(j.point, j.normal);
      const half = j.widthMm / 2;
      const depth = j.thicknessMm;
      const block = (role: FixtureBoxPart['role'], from: number, to: number, height: number) =>
        jaws.push({role, corners: orientedBox(nx, ny, [d0 + from, d0 + to], [t0 - half, t0 + half], [face, height])});
      if (steps == 1) {
        block('jaw', 0, depth, top);
      } else if (steps == 2) {
        const innerDepth = Math.max(1, depth * 0.55);
        // Inner gripping jaw step (full grip height)
        block('jaw', 0, innerDepth, top);
        // Outer lower step of the chuck jaw extending to the chuck OD
        if (depth > innerDepth + 0.5) block('jaw-step', innerDepth, depth, face + Math.max(1, jawH * 0.65));
      } else {
        const inner = Math.max(1, depth * 0.4), mid = Math.max(inner, depth * 0.7);
        block('jaw', 0, inner, top);
        if (mid > inner + 0.5) block('jaw-step', inner, mid, face + Math.max(1, jawH * 0.7));
        if (depth > mid + 0.5) block('jaw-step', mid, depth, face + Math.max(1, jawH * 0.4));
      }
    }
    return {
      kind: 'chuck',
      jawCount: spec.jaws.length,
      topCenter: [c.center[0], c.center[1], face],
      basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      chuckRadiusMm,
      bodyHeightMm: c.bodyHeightMm ?? defaultChuckBodyHeight(c.diameterMm),
      boreRadiusMm: Math.min(chuckRadiusMm * 0.28, gripRadiusMm * 0.7),
      jaws,
    };
  }

  const body = spec.vise ?? (spec.preset ? kurtPresetBody(spec.preset) : undefined);
  if (!body) {
    return {
      kind: 'vise',
      parts: spec.jaws.map(j => {
        const {d, t} = local(j.point, j.normal);
        const half = j.widthMm / 2;
        return {role: 'jaw', corners: orientedBox(j.normal[0], j.normal[1], [d, d + j.thicknessMm], [t - half, t + half], [z0, top])};
      }),
    };
  }

  // Library vise: jaw plates, jaw bodies, vise body and parallels
  const [j0, j1] = spec.jaws;
  if (!j0 || !j1) return undefined;
  const [nx, ny] = j0.normal;  // points from j1 toward j0 (outward from j0's face)
  const {d: d0, t: tCenter} = local(j0.point, j0.normal);  // j0 clamped face (+n side)
  const d1 = local(j1.point, j0.normal).d;  // j1 clamped face (-n side, d1 < d0)
  const halfW = j0.widthMm / 2;
  const jawD = j0.thicknessMm;
  const plateBottomZ = Math.min(z0, top - body.plateHeightMm);
  const housingDepth = body.housingDepthMm;
  const bedHeight = Math.max(20, body.bodyHeightMm - body.plateHeightMm);
  const halfBody = body.bodyWidthMm / 2;
  const box = (dRange: [number, number], tRange: [number, number], zRange: [number, number]) =>
    orientedBox(nx, ny, dRange, tRange, zRange);

  const parts: FixtureBoxPart[] = [
    // Two steel jaw plates against the clamped faces
    {role: 'jaw', corners: box([d0, d0 + jawD], [tCenter - halfW, tCenter + halfW], [plateBottomZ, top])},
    {role: 'jaw', corners: box([d1 - jawD, d1], [tCenter - halfW, tCenter + halfW], [plateBottomZ, top])},
    // Fixed & movable jaw bodies behind the plates
    {role: 'housing', corners: box([d0 + jawD, d0 + jawD + housingDepth], [tCenter - halfW, tCenter + halfW], [plateBottomZ, top])},
    {role: 'housing', corners: box([d1 - jawD - housingDepth, d1 - jawD], [tCenter - halfW, tCenter + halfW], [plateBottomZ, top])},
    // Vise body spanning underneath both jaws and jaw bodies
    {
      role: 'bed',
      corners: box(
        [d1 - jawD - housingDepth - 12, d0 + jawD + housingDepth + 18],
        [tCenter - halfBody, tCenter + halfBody],
        [plateBottomZ - bedHeight, plateBottomZ],
      ),
    },
  ];

  // Subtle parallel bars when the workpiece is raised above the jaw plate bottom
  if (z0 - plateBottomZ > 0.5) {
    const barThick = Math.min(3.175, Math.max(0.5, (d0 - d1) * 0.25));
    const pHalfW = halfW * 0.95;
    parts.push(
      {role: 'parallel', corners: box([d0 - barThick, d0], [tCenter - pHalfW, tCenter + pHalfW], [plateBottomZ, z0])},
      {role: 'parallel', corners: box([d1, d1 + barThick], [tCenter - pHalfW, tCenter + pHalfW], [plateBottomZ, z0])},
    );
  }

  return {
    kind: 'vise',
    ...(spec.preset ? {preset: spec.preset} : {}),
    style: body.style,
    baseEarMm: Math.max(0, (body.baseWidthMm - body.bodyWidthMm) / 2),
    baseHeightMm: Math.min(body.baseHeightMm, bedHeight),
    parts,
  };
}

/**
 * Structured 3D fixture geometry in model coordinates for [U63] ([R191]): the
 * {@link fixtureGeometryWork} of the setup's {@link fixtureSpec}, moved into model coordinates.
 */
export function fixtureGeometryModel(
  setup: CamSetup,
  model: StepModel,
  ev: EvaluatedSetup,
  stockBottomZ = ev.workStockBounds.min[2],
): FixtureGeometry | undefined {
  const spec = fixtureSpec(setup, model, ev, stockBottomZ);
  const g = spec && fixtureGeometryWork(spec);
  if (!g) return undefined;
  const toModel = (p: FixtureBoxPart): FixtureBoxPart => ({role: p.role, corners: p.corners.map(c => ev.workToModel(c))});
  if (g.kind == 'chuck') {
    return {...g, topCenter: ev.workToModel(g.topCenter), basis: ev.basis, jaws: g.jaws.map(toModel)};
  }
  return {...g, parts: g.parts.map(toModel)};
}

/** Looks a library fixture up by ID ([R313]). */
export type FixtureLookup = (id: string) => Fixture | undefined;

/** A legacy chuck's library ID when it matches a seeded 100 mm chuck ([R313]). */
function legacyChuckId(jawCount: 3 | 4, diameterMm: number, jawWidthMm?: number, jawDepthMm?: number): string | undefined {
  return Math.abs(diameterMm - 100) <= 1e-9 && (jawWidthMm == undefined || Math.abs(jawWidthMm - 16) <= 1e-9) && jawDepthMm == undefined
    ? `${jawCount}-jaw-100mm` : undefined;
}

const defaultFixture = (id: string): Fixture | undefined => DEFAULT_FIXTURES.find(f => f.id == id);

/** `fixtureId` + snapshot for a legacy Kurt preset ([R313]): the default ID unless its jaws differ. */
function migrateKurt(preset: 'kurt-4' | 'kurt-6', jawWidthMm?: number, jawDepthMm?: number): { fixtureId?: string, fixture: ViseFixtureParams } {
  const f = kurtVise(preset, jawWidthMm, jawDepthMm);
  return sameFixtureParams(f, kurtVise(preset)) ? {fixtureId: preset, fixture: f} : {fixture: f};
}

/** `fixtureId` + snapshot for legacy chuck sizes ([R313]). */
function migrateChuck(jawCount: 3 | 4, diameterMm: number, jawWidthMm?: number, jawDepthMm?: number): { fixtureId?: string, fixture: ChuckFixtureParams } {
  const id = legacyChuckId(jawCount, diameterMm, jawWidthMm, jawDepthMm);
  const def = id ? defaultFixture(id) : undefined;
  if (id && def?.kind == 'chuck') return {fixtureId: id, fixture: fixtureParams(def) as ChuckFixtureParams};
  return {fixture: legacyChuck(jawCount, diameterMm, jawWidthMm, jawDepthMm)};
}

/**
 * A holding with its library fixture's current sizes ([R313]): a `fixtureId` naming a library entry
 * of the same kind takes that entry's name and sizes; anything else is returned unchanged.
 */
export function syncHoldingWithLibrary<T extends SetupHolding>(h: T, lookup: FixtureLookup): T {
  if (h.kind == 'other' || !h.fixtureId) return h;
  const e = lookup(h.fixtureId);
  if (!e || e.kind != h.kind) return h;
  const params = fixtureParams(e);
  if (h.fixture && sameFixtureParams(h.fixture, params)) return h;
  return {...h, fixture: params} as T;
}

/** True when the holding's fixture is a library entry of its kind ([R313]). */
export function holdingInLibrary(h: SetupHolding, lookup: FixtureLookup): boolean {
  if (h.kind == 'other' || !h.fixtureId) return false;
  return lookup(h.fixtureId)?.kind == h.kind;
}

/**
 * Parses a stored holding ([R120]) and migrates legacy presets and chuck sizes ([R313]); with
 * `lookup`, the library entry of its `fixtureId` wins over the snapshot. Undefined when absent or
 * malformed (faces must exist and be planar).
 */
export function sanitizeStoredHolding(raw: unknown, model: StepModel, lookup?: FixtureLookup): SetupHolding | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const pos = (v: unknown) => typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= 10000 ? v : undefined;
  const fixtureId = typeof r.fixtureId == 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(r.fixtureId) ? r.fixtureId : undefined;
  const snapshot = sanitizeFixtureParams(r.fixture);
  const sync = <T extends SetupHolding>(h: T): T => lookup ? syncHoldingWithLibrary(h, lookup) : h;
  if (r.kind == 'other') {
    const note = typeof r.note == 'string' ? r.note.trim().slice(0, MAX_NOTE) : '';
    return note ? {kind: 'other', note} : undefined;
  }
  if (r.kind == 'chuck') {
    const jawHeightMm = pos(r.jawHeightMm);
    if (jawHeightMm == undefined) return undefined;
    let fixture: { fixtureId?: string, fixture: ChuckFixtureParams } | undefined;
    if (snapshot?.kind == 'chuck') {
      fixture = {...(fixtureId ? {fixtureId} : {}), fixture: snapshot};
    } else if (fixtureId && lookup?.(fixtureId)?.kind == 'chuck') {
      fixture = {fixtureId, fixture: fixtureParams(lookup(fixtureId)!) as ChuckFixtureParams};
    } else {
      if (r.jawCount !== 3 && r.jawCount !== 4) return undefined;
      const chuckDiameterMm = pos(r.chuckDiameterMm);
      if (chuckDiameterMm == undefined) return undefined;
      fixture = migrateChuck(r.jawCount, chuckDiameterMm, pos(r.jawWidthMm), pos(r.jawDepthMm));
    }
    const gripDiameterMm = pos(r.gripDiameterMm);
    const angleOffsetDeg = typeof r.angleOffsetDeg == 'number' && Number.isFinite(r.angleOffsetDeg)
      && r.angleOffsetDeg >= -360 && r.angleOffsetDeg <= 360 ? r.angleOffsetDeg : undefined;
    return sync({
      kind: 'chuck',
      ...fixture,
      jawHeightMm,
      ...(gripDiameterMm != undefined ? {gripDiameterMm} : {}),
      ...(angleOffsetDeg != undefined ? {angleOffsetDeg} : {}),
    });
  }
  if (r.kind != 'vise' || !Array.isArray(r.clampFaces) || r.clampFaces.length != 2) return undefined;
  const faces: ClampFace[] = [];
  for (const f of r.clampFaces) {
    if (isStockSide(f)) faces.push(f);
    else if (typeof f == 'number' && Number.isInteger(f) && f >= 1 && f <= model.faces.length && model.faces[f - 1].planar) faces.push(f);
    else return undefined;
  }
  const jawHeightMm = pos(r.jawHeightMm);
  if (jawHeightMm == undefined) return undefined;
  const preset = isVisePreset(r.preset) ? r.preset : undefined;
  const jawWidthMm = pos(r.jawWidthMm);
  const jawDepthMm = pos(r.jawDepthMm);
  let fixture: { fixtureId?: string, fixture: ViseFixtureParams } | undefined;
  if (snapshot?.kind == 'vise') fixture = {...(fixtureId ? {fixtureId} : {}), fixture: snapshot};
  else if (fixtureId && lookup?.(fixtureId)?.kind == 'vise') fixture = {fixtureId, fixture: fixtureParams(lookup(fixtureId)!) as ViseFixtureParams};
  else if (preset == 'kurt-4' || preset == 'kurt-6') fixture = migrateKurt(preset, jawWidthMm, jawDepthMm);
  const jawOffsetMm = typeof r.jawOffsetMm == 'number' && Number.isFinite(r.jawOffsetMm)
    && Math.abs(r.jawOffsetMm) > 1e-6 && Math.abs(r.jawOffsetMm) <= 10000
    ? r.jawOffsetMm : undefined;
  return sync({
    kind: 'vise',
    ...(fixture ?? {}),
    clampFaces: [faces[0], faces[1]],
    jawHeightMm,
    ...(!fixture && jawWidthMm != undefined ? {jawWidthMm} : {}),
    ...(!fixture && jawDepthMm != undefined ? {jawDepthMm} : {}),
    ...(jawOffsetMm != undefined ? {jawOffsetMm} : {}),
  });
}

/** A library fixture by ID or name (case-insensitive) for the agent ([R314]); throws when unknown. */
function findAgentFixture(raw: unknown, library: readonly Fixture[], kind: 'vise' | 'chuck'): Fixture {
  const key = String(raw).trim();
  const lower = key.toLowerCase();
  const f = library.find(e => e.id == key) ?? library.find(e => e.id.toLowerCase() == lower || e.name.toLowerCase() == lower);
  if (!f) throw new Error(`Unknown fixture "${key}". Call list_fixtures for the library.`);
  if (f.kind != kind) throw new Error(`Fixture "${f.name}" is a ${f.kind}, not a ${kind}.`);
  return f;
}

/**
 * Parses the agent's `set_setup` `holding` ([R191], [R314]) against the fixture `library`; throws
 * with the reason. Geometry (faces opposite, horizontal, jaw height, chuck fit) is checked against
 * the setup by {@link viseJaws} or {@link chuckJaws}.
 */
export function parseAgentHolding(raw: unknown, model: StepModel, library: readonly Fixture[] = DEFAULT_FIXTURES): SetupHolding {
  if (!raw || typeof raw != 'object') {
    throw new Error('holding must be an object {kind: "vise", ...}, {kind: "chuck", ...}, or {kind: "other", note}, or null to clear it.');
  }
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, field: string, required: boolean): number | undefined => {
    if (v === undefined || v === null) {
      if (required) throw new Error(`holding.${field} is required (mm).`);
      return undefined;
    }
    const n = typeof v == 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 10000) throw new Error(`holding.${field} must be a number greater than 0 (mm).`);
    return n;
  };
  const hasFixture = r.fixture !== undefined && r.fixture !== null && String(r.fixture).trim() != '';
  if (r.kind == 'other') {
    const note = typeof r.note == 'string' ? r.note.trim().slice(0, MAX_NOTE) : '';
    if (!note) throw new Error('holding kind "other" needs a note describing how the part is held.');
    return {kind: 'other', note};
  }
  if (r.kind == 'chuck') {
    let fixture: { fixtureId?: string, fixture: ChuckFixtureParams };
    if (hasFixture) {
      const f = findAgentFixture(r.fixture, library, 'chuck');
      fixture = {fixtureId: f.id, fixture: fixtureParams(f) as ChuckFixtureParams};
    } else {
      const jc = typeof r.jawCount == 'number' ? r.jawCount : Number(r.jawCount);
      if (jc !== 3 && jc !== 4) throw new Error('holding.jawCount must be 3 or 4 (or pass a library fixture).');
      const chuckDiameterMm = num(r.chuckDiameterMm, 'chuckDiameterMm', false) ?? DEFAULT_CHUCK_DIAMETER_MM;
      fixture = migrateChuck(jc, chuckDiameterMm, num(r.jawWidthMm, 'jawWidthMm', false), num(r.jawDepthMm, 'jawDepthMm', false));
      const lib = fixture.fixtureId ? library.find(e => e.id == fixture.fixtureId) : undefined;
      if (lib?.kind == 'chuck') fixture = {fixtureId: lib.id, fixture: fixtureParams(lib) as ChuckFixtureParams};
    }
    const jawHeightMm = num(r.jawHeightMm, 'jawHeightMm', true)!;
    const gripDiameterMm = num(r.gripDiameterMm, 'gripDiameterMm', false);
    let angleOffsetDeg: number | undefined;
    if (r.angleOffsetDeg !== undefined && r.angleOffsetDeg !== null) {
      const a = typeof r.angleOffsetDeg == 'number' ? r.angleOffsetDeg : Number(r.angleOffsetDeg);
      if (!Number.isFinite(a) || a < -360 || a > 360) throw new Error('holding.angleOffsetDeg must be a number from -360 to 360.');
      angleOffsetDeg = a;
    }
    return {
      kind: 'chuck',
      ...fixture,
      jawHeightMm,
      ...(gripDiameterMm != undefined ? {gripDiameterMm} : {}),
      ...(angleOffsetDeg != undefined ? {angleOffsetDeg} : {}),
    };
  }
  if (r.kind != 'vise') throw new Error('holding.kind must be "vise", "chuck", or "other".');
  let preset: VisePreset | undefined;
  if (!hasFixture && r.preset !== undefined && r.preset !== null) {
    if (!isVisePreset(r.preset)) {
      throw new Error(`holding.preset must be one of: ${VISE_PRESET_IDS.join(', ')} (or pass a library fixture).`);
    }
    preset = r.preset;
  }
  let fixture: { fixtureId?: string, fixture: ViseFixtureParams } | undefined;
  if (hasFixture) {
    const f = findAgentFixture(r.fixture, library, 'vise');
    fixture = {fixtureId: f.id, fixture: fixtureParams(f) as ViseFixtureParams};
  } else if (preset == 'kurt-4' || preset == 'kurt-6') {
    const lib = library.find(e => e.id == preset);
    fixture = lib?.kind == 'vise'
      ? {fixtureId: lib.id, fixture: fixtureParams(lib) as ViseFixtureParams}
      : {fixtureId: preset, fixture: kurtVise(preset)};
  }
  if (!Array.isArray(r.clampFaces) || r.clampFaces.length != 2) {
    throw new Error(`holding.clampFaces must list two opposite faces: planar face ids or stock sides (${STOCK_SIDES.join(', ')}).`);
  }
  const faces = r.clampFaces.map((f): ClampFace => {
    if (isStockSide(f)) return f;
    const n = typeof f == 'number' ? f : typeof f == 'string' && /^#?\d+$/.test(f.trim()) ? Number(f.trim().replace('#', '')) : NaN;
    if (!Number.isInteger(n)) throw new Error(`Clamp face ${JSON.stringify(f)} must be a face id or one of ${STOCK_SIDES.join(', ')}.`);
    if (n < 1 || n > model.faces.length) throw new Error(`Face #${n} does not exist (the model has ${model.faces.length} faces).`);
    if (!model.faces[n - 1].planar) throw new Error(`Face #${n} is not planar (${model.faces[n - 1].surfaceType}); a vise clamps planar faces.`);
    return n;
  });
  const jawHeightMm = num(r.jawHeightMm, 'jawHeightMm', true)!;
  const jawWidthMm = num(r.jawWidthMm, 'jawWidthMm', false);
  const jawDepthMm = num(r.jawDepthMm, 'jawDepthMm', false);
  let jawOffsetMm: number | undefined;
  if (r.jawOffsetMm !== undefined && r.jawOffsetMm !== null) {
    const o = typeof r.jawOffsetMm == 'number' ? r.jawOffsetMm : Number(r.jawOffsetMm);
    if (!Number.isFinite(o) || Math.abs(o) > 10000) {
      throw new Error('holding.jawOffsetMm must be a finite number (mm).');
    }
    if (Math.abs(o) > 1e-6) jawOffsetMm = o;
  }
  return {
    kind: 'vise',
    ...(fixture ?? {}),
    clampFaces: [faces[0], faces[1]],
    jawHeightMm,
    ...(!fixture && jawWidthMm != undefined ? {jawWidthMm} : {}),
    ...(!fixture && jawDepthMm != undefined ? {jawDepthMm} : {}),
    ...(jawOffsetMm != undefined ? {jawOffsetMm} : {}),
  };
}

/** The holding as the agent sees it in `get_setups` ([R191], [R314]). */
export function holdingForAgent(setup: CamSetup, model: StepModel | undefined, ev: EvaluatedSetup | undefined, lookup?: FixtureLookup) {
  const h = setup.holding;
  if (!h) return null;
  if (h.kind == 'other') return {kind: 'other', note: h.note, summary: describeHolding(h)};
  const fixtureInfo = (name: string | undefined) => ({
    ...(h.fixtureId ? {fixtureId: h.fixtureId} : {}),
    ...(name ? {fixture: name} : {}),
    ...(lookup ? {inLibrary: holdingInLibrary(h, lookup)} : {}),
  });
  if (h.kind == 'chuck') {
    const f = chuckFixtureOf(h);
    const out: Record<string, unknown> = {
      kind: 'chuck',
      ...fixtureInfo(f?.name),
      ...(f ? {jawCount: f.jawCount, chuckDiameterMm: f.bodyDiameterMm, jawWidthMm: f.jawWidthMm} : {}),
      ...(f?.jawDepthMm != undefined ? {jawDepthMm: f.jawDepthMm} : {}),
      jawHeightMm: h.jawHeightMm,
      ...(h.gripDiameterMm != undefined ? {gripDiameterMm: h.gripDiameterMm} : {}),
      ...(h.angleOffsetDeg != undefined ? {angleOffsetDeg: h.angleOffsetDeg} : {}),
      summary: describeHolding(h),
    };
    if (ev) {
      const r = chuckJaws(h, ev);
      if (r.ok) {
        out.gripDiameterMm = Number(r.data.gripDiameterMm.toFixed(3));
        out.jawTopWorkZ = Number((ev.workStockBounds.min[2] + h.jawHeightMm).toFixed(3));
        out.keepOut = 'below the jaw top, the radial chuck jaws and the chuck body below the stock bottom are keep-out: operations whose toolpath enters them are refused';
      } else {
        out.error = r.error;
      }
    }
    return out;
  }
  const vf = viseFixtureOf(h);
  const out: Record<string, unknown> = {
    kind: 'vise',
    ...fixtureInfo(vf?.name),
    ...(!vf ? {preset: 'custom'} : {}),
    clampFaces: h.clampFaces,
    jawHeightMm: h.jawHeightMm,
    ...(viseJawWidth(h) != undefined ? {jawWidthMm: viseJawWidth(h)} : {}),
    ...((vf?.jawThicknessMm ?? h.jawDepthMm) != undefined ? {jawDepthMm: vf?.jawThicknessMm ?? h.jawDepthMm} : {}),
    ...(vf ? {maxOpeningMm: vf.maxOpeningMm} : {}),
    ...(h.jawOffsetMm != undefined && Math.abs(h.jawOffsetMm) > 1e-6 ? {jawOffsetMm: h.jawOffsetMm} : {}),
    summary: describeHolding(h),
  };
  if (model && ev) {
    const r = viseJaws(h, model, ev);
    if (r.ok) {
      out.jawTopWorkZ = Number((ev.workStockBounds.min[2] + h.jawHeightMm).toFixed(3));
      out.keepOut = 'below the jaw top, the volume outside each clamped face is keep-out: operations whose toolpath enters it are refused';
    } else {
      out.error = r.error;
    }
  }
  return out;
}

/**
 * A library fixture clamping a sample stock in work coordinates, for [U97]'s preview ([R309]):
 * the vise grips a block half its max opening (at most 0.8 × the jaw width) on its `±Y` sides,
 * the chuck a round bar 0.4 × its body Ø. Returns the fixture and the stock (box or cylinder).
 */
export function fixturePreview(f: ViseFixtureParams | ChuckFixtureParams): {
  spec: FixtureSpec
  stock: { shape: 'box', min: Vec3, max: Vec3 } | { shape: 'cylinder', center: Vec3, radius: number, height: number }
} {
  if (f.kind == 'vise') {
    const w = Math.max(5, Math.min(f.maxOpeningMm * 0.5, f.jawWidthMm * 0.8));
    const l = Math.max(5, f.jawWidthMm * 0.75);
    const h = Math.max(10, Math.min(f.jawHeightMm * 1.2, f.maxOpeningMm * 0.4));
    const grip = Math.min(h * 0.45, f.jawHeightMm);
    const body = viseBody(f);
    const preset = matchingKurtPreset(body, f.jawWidthMm, f.jawThicknessMm);
    return {
      spec: {
        kind: 'vise',
        ...(preset ? {preset} : {vise: body}),
        bottomZ: -h,
        jawHeightMm: grip,
        jaws: [
          {point: [0, w / 2], normal: [0, 1], widthMm: f.jawWidthMm, thicknessMm: f.jawThicknessMm},
          {point: [0, -w / 2], normal: [0, -1], widthMm: f.jawWidthMm, thicknessMm: f.jawThicknessMm},
        ],
      },
      stock: {shape: 'box', min: [-l / 2, -w / 2, -h], max: [l / 2, w / 2, 0]},
    };
  }
  const d = f.bodyDiameterMm * 0.4;
  const h = Math.max(10, f.bodyDiameterMm * 0.45);
  const grip = Math.min(h * 0.5, f.jawHeightMm ?? h * 0.3);
  const gripR = d / 2;
  const depth = f.jawDepthMm ?? Math.max(0.5, f.bodyDiameterMm / 2 - gripR);
  const jaws: FixtureJawSpec[] = [];
  for (let i = 0; i < f.jawCount; i++) {
    const a = (i * 2 * Math.PI) / f.jawCount;
    jaws.push({point: [gripR * Math.cos(a), gripR * Math.sin(a)], normal: [Math.cos(a), Math.sin(a)], widthMm: f.jawWidthMm, thicknessMm: depth});
  }
  const face = chuckFaceZ(f, -h, grip);
  return {
    spec: {
      kind: 'chuck',
      bottomZ: -h,
      jawHeightMm: grip,
      jaws,
      chuck: {center: [0, 0], diameterMm: f.bodyDiameterMm, bodyHeightMm: f.bodyHeightMm, jawSteps: f.jawSteps, ...(face < -h ? {faceZ: face} : {})},
    },
    stock: {shape: 'cylinder', center: [0, 0, -h], radius: gripR, height: h},
  };
}
