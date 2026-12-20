import {formatStepLength, StepModel} from '../step/stepModel';
import {faceItem} from '../step/stepMeasure';
import type {CamSetup, Vec3} from './camSetup';

/**
 * Setup origin references ([R182]-[R184]): the work origin of a setup defined by model features
 * (planar faces, hole/boss axes, edges, vertices) instead of the stock box. Pure geometry: parses
 * and validates references, solves the origin point in the setup's oriented frame (whatever basis
 * evaluateSetup computed, so rotation and tilt just work) and describes the result.
 */

export const WORK_AXES = ['X', 'Y', 'Z'] as const;
export type WorkAxis = typeof WORK_AXES[number];

export type OriginRefKind = 'face' | 'edge' | 'vertex';

export interface OriginRef {
  /** Work axes this reference fixes, in X, Y, Z order. */
  axes: WorkAxis[]
  kind: OriginRefKind
  /** 1-based face ID (`face`) or edge ID (`edge`, `vertex`). */
  id: number
  /** Which end of the edge is the vertex (`vertex` only). */
  end?: 'start' | 'end'
}

export interface OriginRefs {
  refs: OriginRef[]
  /** Offset of the origin from the references' intersection, along work X/Y/Z (mm). */
  offsetMm?: Vec3
  /** Why the agent chose these references. */
  reason?: string
}

/** References closer than this to parallel (degrees) are rejected ([R182]). */
export const MIN_REF_ANGLE_DEG = 20;
const SIN_MIN = Math.sin(MIN_REF_ANGLE_DEG * Math.PI / 180);
const COS_MIN = Math.cos(MIN_REF_ANGLE_DEG * Math.PI / 180);
const MAX_REASON = 300;

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => {
  const l = len(a);
  return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 0];
};
const axisIndex = (a: WorkAxis) => WORK_AXES.indexOf(a);
const axisUnit = (a: WorkAxis): Vec3 => {
  const v: Vec3 = [0, 0, 0];
  v[axisIndex(a)] = 1;
  return v;
};

export function cloneOriginRefs(r: OriginRefs): OriginRefs {
  return {
    refs: r.refs.map(ref => ({...ref, axes: [...ref.axes]})),
    ...(r.offsetMm ? {offsetMm: [...r.offsetMm] as Vec3} : {}),
    ...(r.reason ? {reason: r.reason} : {}),
  };
}

// ---- Feature geometry

/** Constraint geometry of a reference in model coordinates. `dim` = how many axes it can fix. */
export type RefGeometry =
    | { kind: 'plane', normal: Vec3, point: Vec3, dim: 1 }
    | { kind: 'line', dir: Vec3, point: Vec3, dim: 2 }
    | { kind: 'point', point: Vec3, dim: 3 };

/** The constraint geometry of `ref`, or an error message. */
export function refGeometry(ref: OriginRef, model: StepModel): RefGeometry | string {
  if (ref.kind == 'face') {
    const f = model.faces[ref.id - 1];
    if (!f) return `Face #${ref.id} does not exist (the model has ${model.faces.length} faces).`;
    if (f.surfaceType == 'planar' && f.normal) {
      return {kind: 'plane', normal: unit(f.normal), point: f.centroid, dim: 1};
    }
    if (f.surfaceType == 'cylindrical' && f.axis && f.center) {
      return {kind: 'line', dir: unit(f.axis), point: f.center, dim: 2};
    }
    return `Face #${ref.id} is ${f.surfaceType}; use a planar face or a hole/boss (cylindrical face).`;
  }
  const e = model.edges[ref.id - 1];
  if (!e) return `Edge #${ref.id} does not exist (the model has ${model.edges.length} edges).`;
  if (ref.kind == 'vertex') {
    return {kind: 'point', point: ref.end == 'end' ? e.end : e.start, dim: 3};
  }
  if (e.kind == 'straight' && e.direction) {
    return {kind: 'line', dir: unit(e.direction), point: e.start, dim: 2};
  }
  if (e.kind == 'circular' && e.axis && e.center) {
    return {kind: 'line', dir: unit(e.axis), point: e.center, dim: 2};
  }
  return `Edge #${ref.id} is ${e.kind}; use a straight or circular edge.`;
}

const labelCache = new WeakMap<StepModel, Map<string, string>>();

/** Cylinder kind of a face: `hole`, `boss` or `arc` (partial or unknown convexity). */
export function cylinderKind(model: StepModel, faceId: number): { kind: 'hole' | 'boss' | 'arc', convex?: boolean, arcDeg?: number } {
  const f = model.faces[faceId - 1];
  if (!f || f.surfaceType != 'cylindrical') return {kind: 'arc'};
  const c = faceItem(f, model).cylinder;
  const full = (c?.arcDeg ?? 0) >= 359;
  if (!full || c?.convex == undefined) return {kind: 'arc', convex: c?.convex, arcDeg: c?.arcDeg};
  return {kind: c.convex ? 'boss' : 'hole', convex: c.convex, arcDeg: c.arcDeg};
}

/** Short label such as `face #14`, `Ø6.50 hole (face #31)`, `edge #10` or `vertex (edge #10 start)`. */
export function refLabel(ref: OriginRef, model: StepModel | undefined, inches = false): string {
  if (!model) return ref.kind == 'vertex' ? `vertex (edge #${ref.id} ${ref.end ?? 'start'})` : `${ref.kind} #${ref.id}`;
  const key = `${ref.kind}:${ref.id}:${ref.end ?? ''}:${inches ? 'in' : 'mm'}`;
  let cache = labelCache.get(model);
  if (!cache) {
    cache = new Map();
    labelCache.set(model, cache);
  }
  const hit = cache.get(key);
  if (hit) return hit;
  let label: string;
  if (ref.kind == 'face') {
    const f = model.faces[ref.id - 1];
    if (f?.surfaceType == 'cylindrical' && f.radius != undefined) {
      label = `\u00d8${formatStepLength(2 * f.radius, inches)} ${cylinderKind(model, ref.id).kind} (face #${ref.id})`;
    } else {
      label = `face #${ref.id}`;
    }
  } else if (ref.kind == 'edge') {
    const e = model.edges[ref.id - 1];
    if (e?.kind == 'circular' && e.radius != undefined) {
      label = `\u00d8${formatStepLength(2 * e.radius, inches)} ${e.closed ? 'circle' : 'arc'} (edge #${ref.id})`;
    } else {
      label = `edge #${ref.id}`;
    }
  } else {
    label = `vertex (edge #${ref.id} ${ref.end ?? 'start'})`;
  }
  cache.set(key, label);
  return label;
}

// ---- Parsing / validation

function parseAxes(v: unknown): WorkAxis[] {
  const raw = Array.isArray(v) ? v.join('') : typeof v == 'string' ? v : '';
  const letters = raw.toUpperCase().replace(/[\s,0+]/g, '');
  if (!letters || !/^[XYZ]+$/.test(letters)) {
    throw new Error('Each reference needs axes: the work axes it fixes, e.g. "Z", "XY" or "XZ".');
  }
  const set = new Set(letters.split('') as WorkAxis[]);
  if (set.size != letters.length) throw new Error(`Reference axes "${raw}" repeat an axis.`);
  return WORK_AXES.filter(a => set.has(a));
}

/** Parses the agent's `refs` argument (`{axes, faceId | edgeId, vertex}`); throws on bad input. */
export function parseAgentRefs(raw: unknown): OriginRef[] {
  if (!Array.isArray(raw) || raw.length == 0) {
    throw new Error('refs must be a non-empty array of {axes, faceId | edgeId, vertex}.');
  }
  return raw.map((r, i): OriginRef => {
    if (!r || typeof r != 'object') throw new Error(`refs[${i}] must be an object.`);
    const o = r as Record<string, unknown>;
    const axes = parseAxes(o.axes);
    const hasFace = o.faceId !== undefined && o.faceId !== null;
    const hasEdge = o.edgeId !== undefined && o.edgeId !== null;
    if (hasFace == hasEdge) throw new Error(`refs[${i}] needs exactly one of faceId or edgeId.`);
    const id = Number(hasFace ? o.faceId : o.edgeId);
    if (!Number.isInteger(id) || id < 1) throw new Error(`refs[${i}] has an invalid ${hasFace ? 'faceId' : 'edgeId'}.`);
    const vertex = o.vertex;
    if (vertex !== undefined && vertex !== null) {
      if (hasFace) throw new Error(`refs[${i}]: vertex applies to an edgeId (its start or end).`);
      if (vertex != 'start' && vertex != 'end') throw new Error(`refs[${i}]: vertex must be "start" or "end".`);
      return {axes, kind: 'vertex', id, end: vertex as 'start' | 'end'};
    }
    return {axes, kind: hasFace ? 'face' : 'edge', id};
  });
}

/** Parses an `offsetMm` argument (`{x, y, z}` or `[x, y, z]`); throws on bad input. */
export function parseOffset(raw: unknown): Vec3 | undefined {
  if (raw === undefined || raw === null) return undefined;
  let v: unknown[];
  if (Array.isArray(raw)) v = raw;
  else if (typeof raw == 'object') {
    const o = raw as Record<string, unknown>;
    v = [o.x ?? o.X ?? 0, o.y ?? o.Y ?? 0, o.z ?? o.Z ?? 0];
  } else throw new Error('offsetMm must be {x, y, z} in mm.');
  if (v.length != 3) throw new Error('offsetMm must have x, y and z.');
  const out = v.map(n => Number(n)) as Vec3;
  if (out.some(n => !Number.isFinite(n) || Math.abs(n) > 1000)) {
    throw new Error('offsetMm values must be numbers within ±1000 mm.');
  }
  return out.every(n => n == 0) ? undefined : out;
}

export function cleanReason(raw: unknown): string | undefined {
  if (typeof raw != 'string') return undefined;
  const s = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON);
  return s || undefined;
}

/** Restores stored references; undefined when malformed (the caller then also checks they solve). */
export function sanitizeStoredRefs(raw: unknown, model: StepModel): OriginRefs | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.refs) || r.refs.length == 0) return undefined;
  const refs: OriginRef[] = [];
  for (const x of r.refs) {
    if (!x || typeof x != 'object') return undefined;
    const o = x as Record<string, unknown>;
    if (o.kind != 'face' && o.kind != 'edge' && o.kind != 'vertex') return undefined;
    if (typeof o.id != 'number' || !Number.isInteger(o.id) || o.id < 1) return undefined;
    let axes: WorkAxis[];
    try {
      axes = parseAxes(o.axes);
    } catch {
      return undefined;
    }
    const ref: OriginRef = {axes, kind: o.kind as OriginRefKind, id: o.id};
    if (o.kind == 'vertex') ref.end = o.end == 'end' ? 'end' : 'start';
    if (typeof refGeometry(ref, model) == 'string') return undefined;
    refs.push(ref);
  }
  let offsetMm: Vec3 | undefined;
  try {
    offsetMm = parseOffset(r.offsetMm);
  } catch {
    return undefined;
  }
  const reason = cleanReason(r.reason);
  return {refs, ...(offsetMm ? {offsetMm} : {}), ...(reason ? {reason} : {})};
}

// ---- Solver

/** One linear constraint `normal · p = value` in the setup's oriented frame. */
export interface SolvedRow {
  axis: WorkAxis
  /** Unit constraint direction in the oriented (work-axis) frame. */
  normal: Vec3
  value: number
  /** Index into `refs`, or undefined when the axis comes from the stock-box choice. */
  refIndex?: number
  label: string
}

export type RefSolution =
    | { ok: true, point: Vec3, origin: Vec3, rows: SolvedRow[] }
    | { ok: false, error: string };

function det3(a: Vec3, b: Vec3, c: Vec3): number {
  return dot(a, cross(b, c));
}

/** Solves `rows[i].normal · p = rows[i].value` for p (Cramer's rule). */
export function solveRows(rows: { normal: Vec3, value: number }[]): Vec3 | undefined {
  const [a, b, c] = rows.map(r => r.normal);
  const d = det3(a, b, c);
  if (Math.abs(d) < 1e-9) return undefined;
  const v = rows.map(r => r.value);
  const col = (k: number): Vec3[] => rows.map((r, i) => {
    const n: Vec3 = [...r.normal];
    n[k] = v[i];
    return n;
  });
  const cx = col(0), cy = col(1), cz = col(2);
  return [det3(cx[0], cx[1], cx[2]) / d, det3(cy[0], cy[1], cy[2]) / d, det3(cz[0], cz[1], cz[2]) / d];
}

/**
 * Solves the origin of `refs` in the oriented frame of `basis` ([uX, uY, uZ] in model coordinates).
 * Axes no reference fixes use `stockOrigin` (the stock-box origin in the oriented frame) labelled by
 * `stockLabels`. Returns the intersection (`point`) and the origin with the offset applied.
 */
export function solveOriginRefs(
    refs: OriginRefs,
    model: StepModel,
    basis: [Vec3, Vec3, Vec3],
    stockOrigin: Vec3,
    stockLabels: Record<WorkAxis, string> = {X: 'the stock', Y: 'the stock', Z: 'the stock'},
): RefSolution {
  if (refs.refs.length == 0) return {ok: false, error: 'No origin references.'};
  const toOriented = (v: Vec3): Vec3 => [dot(v, basis[0]), dot(v, basis[1]), dot(v, basis[2])];
  const rowsByAxis = new Map<WorkAxis, SolvedRow>();
  for (let i = 0; i < refs.refs.length; i++) {
    const ref = refs.refs[i];
    const label = refLabel(ref, model);
    const g = refGeometry(ref, model);
    if (typeof g == 'string') return {ok: false, error: g};
    if (ref.axes.length == 0) return {ok: false, error: `${capitalize(label)} fixes no axis.`};
    if (ref.axes.length > g.dim) {
      const what = g.kind == 'plane' ? 'a plane fixes 1 axis' : g.kind == 'line' ? 'a line or axis fixes at most 2 axes' : '';
      return {
        ok: false,
        error: `${ref.axes[g.dim]}0 is not fixed: ${label} cannot fix ${ref.axes.map(a => a + '0').join(' ')} (${what}).`,
      };
    }
    const point = toOriented(g.point);
    for (const axis of ref.axes) {
      const prev = rowsByAxis.get(axis);
      if (prev) return {ok: false, error: `${axis}0 is fixed twice (${prev.label} and ${label}).`};
      const e = axisUnit(axis);
      let proj: Vec3;
      if (g.kind == 'plane') {
        const n = toOriented(g.normal);
        proj = scale(n, dot(n, e));
      } else if (g.kind == 'line') {
        const a = unit(toOriented(g.dir));
        proj = sub(e, scale(a, dot(a, e)));
      } else {
        proj = e;
      }
      if (len(proj) < SIN_MIN) {
        return {ok: false, error: `${axis}0 is not fixed: ${label} is within ${MIN_REF_ANGLE_DEG}\u00b0 of parallel to the ${axis} axis.`};
      }
      const normal = unit(proj);
      rowsByAxis.set(axis, {axis, normal, value: dot(normal, point), refIndex: i, label});
    }
  }
  for (const axis of WORK_AXES) {
    if (!rowsByAxis.has(axis)) {
      const k = axisIndex(axis);
      rowsByAxis.set(axis, {axis, normal: axisUnit(axis), value: stockOrigin[k], label: stockLabels[axis]});
    }
  }
  const rows = WORK_AXES.map(a => rowsByAxis.get(a)!);
  // Independence: each constraint at least 20° from the directions fixed before it (X, Y, Z order).
  for (let i = 1; i < 3; i++) {
    const r = rows[i];
    for (let j = 0; j < i; j++) {
      if (Math.abs(dot(r.normal, rows[j].normal)) > COS_MIN) {
        const same = r.refIndex != undefined && r.refIndex === rows[j].refIndex;
        return {
          ok: false,
          error: same
              ? `${r.axis}0 is not fixed: ${r.label} cannot fix both ${rows[j].axis}0 and ${r.axis}0 in this setup.`
              : `${r.axis}0 is not fixed: ${r.label} is within ${MIN_REF_ANGLE_DEG}\u00b0 of parallel to ${rows[j].label} (${rows[j].axis}0).`,
        };
      }
    }
    if (i == 2) {
      const c = cross(rows[0].normal, rows[1].normal);
      if (Math.abs(dot(r.normal, c)) / Math.max(len(c), 1e-12) < SIN_MIN) {
        return {
          ok: false,
          error: `Z0 is not fixed: ${r.label} is within ${MIN_REF_ANGLE_DEG}\u00b0 of the directions fixed by X0 and Y0.`,
        };
      }
    }
  }
  const point = solveRows(rows);
  if (!point) return {ok: false, error: 'The origin references do not meet in a point.'};
  const off = refs.offsetMm ?? [0, 0, 0];
  return {ok: true, point, origin: [point[0] + off[0], point[1] + off[1], point[2] + off[2]], rows};
}

// ---- Description

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export {capitalize as capitalizeLabel};

/**
 * One-line origin description, e.g. `X0 Y0: Ø6.50 hole (face #31) · Z0: face #14` ([R185]); axes
 * without references read their stock-box choice (`stockXY`, `stockZ`).
 */
export function describeOriginRefs(
    refs: OriginRefs,
    model: StepModel | undefined,
    stockXY: string,
    stockZ: string,
    inches = false,
): string {
  const groups: { first: number, text: string }[] = [];
  const fixed = new Set<WorkAxis>();
  for (const ref of refs.refs) {
    ref.axes.forEach(a => fixed.add(a));
    groups.push({first: axisIndex(ref.axes[0] ?? 'X'), text: `${ref.axes.map(a => a + '0').join(' ')}: ${refLabel(ref, model, inches)}`});
  }
  const freeXY = (['X', 'Y'] as WorkAxis[]).filter(a => !fixed.has(a));
  if (freeXY.length > 0) groups.push({first: axisIndex(freeXY[0]), text: `${freeXY.map(a => a + '0').join(' ')}: ${stockXY}`});
  if (!fixed.has('Z')) groups.push({first: 2, text: `Z0: ${stockZ}`});
  groups.sort((a, b) => a.first - b.first);
  return groups.map(g => g.text).join(' \u00b7 ');
}

/** `offset X+1.00 Z-0.50 mm`, or '' without an offset. */
export function describeOriginOffset(refs: OriginRefs, inches = false): string {
  const o = refs.offsetMm;
  if (!o) return '';
  const parts = WORK_AXES.map((a, k) => o[k] ? `${a}${o[k] > 0 ? '+' : ''}${formatStepLength(o[k], inches)}` : '').filter(Boolean);
  return parts.length ? `offset ${parts.join(' ')} ${inches ? 'in' : 'mm'}` : '';
}

/** The references of `setup` that are not stock-box choices, or undefined. */
export function setupRefs(setup: CamSetup): OriginRefs | undefined {
  return setup.originRefs && setup.originRefs.refs.length > 0 ? setup.originRefs : undefined;
}
