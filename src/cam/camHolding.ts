import type {StepModel} from '../step/stepModel';
import type {CamSetup, EvaluatedSetup, Vec3} from './camSetup';

/**
 * Workholding of a setup ([R191]): how the part is held on the machine. A `vise` clamps two opposite
 * planar model faces (or sides of the stock as placed in the setup) with jaws `jawHeightMm` high;
 * below the jaw top the volume outside each clamped face is keep-out for every toolpath.
 */

/** Sides of the placed stock's bounding box in the setup's work frame ([R189]). */
export const STOCK_SIDES = ['stock:+X', 'stock:-X', 'stock:+Y', 'stock:-Y'] as const;
export type StockSide = typeof STOCK_SIDES[number];

/** A clamped face: a 1-based planar model face id or a stock side. */
export type ClampFace = number | StockSide;

export interface ViseHolding {
  kind: 'vise'
  clampFaces: [ClampFace, ClampFace]
  /** Jaw height above the bottom of the setup's starting stock (mm). */
  jawHeightMm: number
  /** Jaw width along the clamped faces (mm); absent = wider than the part (keep-out unbounded). */
  jawWidthMm?: number
  /** Jaw thickness outward from the clamped faces, for drawing only (mm). */
  jawDepthMm?: number
}

export interface OtherHolding {
  kind: 'other'
  note: string
}

export type SetupHolding = ViseHolding | OtherHolding;

/** Jaw thickness drawn when `jawDepthMm` is absent (mm). */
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

/**
 * The keep-out of a vise in work coordinates, sent with every generation request of the setup
 * (part of its cache keys, [R133]): below `jawTopZ`, the half-space outside each jaw plane (limited
 * to `halfWidthMm` either side of the plane's point along the face when the jaw width is known).
 */
export interface CamHoldingPayload {
  jawTopZ: number
  jawHeightMm: number
  jaws: Array<{ point: [number, number], normal: [number, number], halfWidthMm?: number }>
}

export function cloneHolding(h: SetupHolding): SetupHolding {
  return h.kind == 'vise'
      ? {...h, clampFaces: [h.clampFaces[0], h.clampFaces[1]]}
      : {kind: 'other', note: h.note};
}

function isStockSide(v: unknown): v is StockSide {
  return typeof v == 'string' && (STOCK_SIDES as readonly string[]).includes(v);
}

function clampLabel(f: ClampFace): string {
  return typeof f == 'number' ? `#${f}` : f.slice(6).replace('-', '\u2212');
}

const fmtMm = (mm: number, inches: boolean) =>
  inches ? `${Number((mm / 25.4).toFixed(3))} in` : `${Number(mm.toFixed(2))} mm`;

/**
 * Header text of a holding ([R191], [R192]): `Vise on faces #3/#5, jaws 8 mm`,
 * `Vise on stock −X/+X, jaws 8 mm`, `Vise on face #3/stock +X, jaws 8 mm` or `Holding: <note>`.
 */
export function describeHolding(h: SetupHolding | undefined, inches = false): string {
  if (!h) return 'Holding: not set';
  if (h.kind == 'other') return `Holding: ${h.note}`;
  const [a, b] = h.clampFaces;
  let on: string;
  if (typeof a == 'number' && typeof b == 'number') on = `faces ${clampLabel(a)}/${clampLabel(b)}`;
  else if (typeof a != 'number' && typeof b != 'number') on = `stock ${clampLabel(a)}/${clampLabel(b)}`;
  else on = [a, b].map(f => typeof f == 'number' ? `face ${clampLabel(f)}` : `stock ${clampLabel(f)}`).join('/');
  return `Vise on ${on}, jaws ${fmtMm(h.jawHeightMm, inches)}`;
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
 * 1°, facing away from each other, and the jaw height above 0 and below the part's height.
 */
export function viseJaws(h: ViseHolding, model: StepModel, ev: EvaluatedSetup):
    { ok: true, jaws: [JawPlane, JawPlane] } | { ok: false, error: string } {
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
  if (dot(ab, a.normal) >= -1e-6) {
    return {ok: false, error: `${label(h.clampFaces[0])} and ${label(h.clampFaces[1])} face each other; a vise clamps two outside faces that face away from each other.`};
  }
  const partHeight = ev.workModelBounds.max[2] - ev.workModelBounds.min[2];
  if (!(h.jawHeightMm > 0) || h.jawHeightMm >= partHeight) {
    return {ok: false, error: `jawHeightMm must be greater than 0 and less than the part's height in ${ev.setup.name} (${Number(partHeight.toFixed(3))} mm).`};
  }
  const toJaw = (f: ClampFace, p: { point: Vec3, normal: Vec3 }): JawPlane => {
    const len = Math.hypot(p.normal[0], p.normal[1]) || 1;
    return {face: f, point: [p.point[0], p.point[1]], normal: [p.normal[0] / len, p.normal[1] / len]};
  };
  return {ok: true, jaws: [toJaw(h.clampFaces[0], a), toJaw(h.clampFaces[1], b)]};
}

/** Why a setup's holding does not fit it, or undefined ([R191]). */
export function holdingError(setup: CamSetup, model: StepModel, ev: EvaluatedSetup): string | undefined {
  const h = setup.holding;
  if (!h || h.kind != 'vise') return undefined;
  const r = viseJaws(h, model, ev);
  return r.ok ? undefined : r.error;
}

/**
 * The keep-out request payload of a setup's vise ([R191]), with the jaw top `jawHeightMm` above
 * `stockBottomZ` (the bottom of the setup's starting stock in work coordinates); undefined without a
 * vise or when it does not fit.
 */
export function holdingPayload(setup: CamSetup, model: StepModel, ev: EvaluatedSetup, stockBottomZ: number):
    CamHoldingPayload | undefined {
  const h = setup.holding;
  if (!h || h.kind != 'vise') return undefined;
  const r = viseJaws(h, model, ev);
  if (!r.ok) return undefined;
  const half = h.jawWidthMm != undefined ? h.jawWidthMm / 2 : undefined;
  return {
    jawTopZ: stockBottomZ + h.jawHeightMm,
    jawHeightMm: h.jawHeightMm,
    jaws: r.jaws.map(j => ({point: j.point, normal: j.normal, ...(half != undefined ? {halfWidthMm: half} : {})})),
  };
}

/**
 * The two jaws as boxes for [U63] ([R191]): 8 corners each in model coordinates, from the clamped
 * face outward by the jaw depth, along the face over the jaw width (else the placed stock's extent
 * plus 5 mm each side), and from `stockBottomZ` up to the jaw top.
 */
export function jawBoxesModel(setup: CamSetup, model: StepModel, ev: EvaluatedSetup, stockBottomZ = ev.workStockBounds.min[2]):
    Vec3[][] | undefined {
  const h = setup.holding;
  if (!h || h.kind != 'vise') return undefined;
  const r = viseJaws(h, model, ev);
  if (!r.ok) return undefined;
  const depth = h.jawDepthMm ?? DEFAULT_JAW_DEPTH_MM;
  const top = stockBottomZ + h.jawHeightMm;
  const b = ev.workStockBounds;
  const cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2;
  return r.jaws.map(j => {
    const [nx, ny] = j.normal;
    const tx = -ny, ty = nx;
    let c0: number, half: number;
    if (h.jawWidthMm != undefined) {
      c0 = j.point[0] * tx + j.point[1] * ty;
      half = h.jawWidthMm / 2;
    } else {
      // the stock's extent along the face, plus 5 mm each side
      const ext = Math.abs(tx) * (b.max[0] - b.min[0]) + Math.abs(ty) * (b.max[1] - b.min[1]);
      c0 = cx * tx + cy * ty;
      half = ext / 2 + 5;
    }
    const d0 = j.point[0] * nx + j.point[1] * ny;
    const corners: Vec3[] = [];
    for (const d of [d0, d0 + depth]) {
      for (const t of [c0 - half, c0 + half]) {
        for (const z of [stockBottomZ, top]) {
          corners.push(ev.workToModel([d * nx + t * tx, d * ny + t * ty, z]));
        }
      }
    }
    return corners;
  });
}

/** Parses a stored holding ([R120]); undefined when absent or malformed (faces must exist and be planar). */
export function sanitizeStoredHolding(raw: unknown, model: StepModel): SetupHolding | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.kind == 'other') {
    const note = typeof r.note == 'string' ? r.note.trim().slice(0, MAX_NOTE) : '';
    return note ? {kind: 'other', note} : undefined;
  }
  if (r.kind != 'vise' || !Array.isArray(r.clampFaces) || r.clampFaces.length != 2) return undefined;
  const faces: ClampFace[] = [];
  for (const f of r.clampFaces) {
    if (isStockSide(f)) faces.push(f);
    else if (typeof f == 'number' && Number.isInteger(f) && f >= 1 && f <= model.faces.length && model.faces[f - 1].planar) faces.push(f);
    else return undefined;
  }
  const pos = (v: unknown) => typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= 10000 ? v : undefined;
  const jawHeightMm = pos(r.jawHeightMm);
  if (jawHeightMm == undefined) return undefined;
  const jawWidthMm = pos(r.jawWidthMm);
  const jawDepthMm = pos(r.jawDepthMm);
  return {
    kind: 'vise', clampFaces: [faces[0], faces[1]], jawHeightMm,
    ...(jawWidthMm != undefined ? {jawWidthMm} : {}),
    ...(jawDepthMm != undefined ? {jawDepthMm} : {}),
  };
}

/**
 * Parses the agent's `set_setup` `holding` ([R191]); throws with the reason. Geometry (faces
 * opposite, horizontal, jaw height) is checked against the setup by {@link viseJaws}.
 */
export function parseAgentHolding(raw: unknown, model: StepModel): SetupHolding {
  if (!raw || typeof raw != 'object') throw new Error('holding must be an object {kind: "vise", clampFaces, jawHeightMm} or {kind: "other", note}, or null to clear it.');
  const r = raw as Record<string, unknown>;
  if (r.kind == 'other') {
    const note = typeof r.note == 'string' ? r.note.trim().slice(0, MAX_NOTE) : '';
    if (!note) throw new Error('holding kind "other" needs a note describing how the part is held.');
    return {kind: 'other', note};
  }
  if (r.kind != 'vise') throw new Error('holding.kind must be "vise" or "other".');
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
  const num = (v: unknown, field: string, required: boolean): number | undefined => {
    if (v === undefined || v === null) {
      if (required) throw new Error(`holding.${field} is required (mm).`);
      return undefined;
    }
    const n = typeof v == 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 10000) throw new Error(`holding.${field} must be a number greater than 0 (mm).`);
    return n;
  };
  const jawHeightMm = num(r.jawHeightMm, 'jawHeightMm', true)!;
  const jawWidthMm = num(r.jawWidthMm, 'jawWidthMm', false);
  const jawDepthMm = num(r.jawDepthMm, 'jawDepthMm', false);
  return {
    kind: 'vise', clampFaces: [faces[0], faces[1]], jawHeightMm,
    ...(jawWidthMm != undefined ? {jawWidthMm} : {}),
    ...(jawDepthMm != undefined ? {jawDepthMm} : {}),
  };
}

/** The holding as the agent sees it in `get_setups` ([R191]). */
export function holdingForAgent(setup: CamSetup, model: StepModel | undefined, ev: EvaluatedSetup | undefined) {
  const h = setup.holding;
  if (!h) return null;
  if (h.kind == 'other') return {kind: 'other', note: h.note, summary: describeHolding(h)};
  const out: Record<string, unknown> = {
    kind: 'vise', clampFaces: h.clampFaces, jawHeightMm: h.jawHeightMm,
    ...(h.jawWidthMm != undefined ? {jawWidthMm: h.jawWidthMm} : {}),
    ...(h.jawDepthMm != undefined ? {jawDepthMm: h.jawDepthMm} : {}),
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
