import type {StepEdge, StepEdgeKind, StepFace, StepModel, StepSurfaceType} from '../step/stepModel';
import type {MachiningPlan} from './machiningPlan';
import type {CamSetup, UpAxis} from './camSetup';

/**
 * Face and edge references of a CAM plan across model changes ([R241], [R245], [R246]): the model
 * hash, geometric fingerprints of every face and edge the plan references, re-matching them to an
 * edited model, and remapping a stored plan's IDs (references without a confident match are removed
 * and listed for review). Pure geometry, no DOM.
 */

export type Vec3 = [number, number, number];

export interface FaceFingerprint {
  type: StepSurfaceType
  normal?: Vec3
  axis?: Vec3
  centroid: Vec3
  area: number
  radius?: number
  bounds: [Vec3, Vec3]
}

export interface EdgeFingerprint {
  kind: StepEdgeKind
  closed: boolean
  direction?: Vec3
  axis?: Vec3
  /** Centre of the edge's bounds. */
  mid: Vec3
  length: number
  radius?: number
  bounds: [Vec3, Vec3]
}

export interface ModelSignature {
  hash: string
  faces: number
  edges: number
  bounds: [Vec3, Vec3]
}

export interface PlanFingerprints {
  faces: Record<string, FaceFingerprint>
  edges: Record<string, EdgeFingerprint>
}

// ---- Matching limits ([R245])
export const DIRECTION_TOL_DEG = 5;
export const SIZE_TOL = 0.35;
export const RADIUS_TOL_REL = 0.15;
export const RADIUS_TOL_MM = 0.5;
export const MATCH_MARGIN = 0.25;

/** Centroid/midpoint limit (mm): 3 % of the model's diagonal, kept within 1.5–5 mm. */
export function positionTolerance(model: StepModel): number {
  const {min, max} = model.bounds;
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return Math.max(1.5, Math.min(5, 0.03 * diag));
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4 || 0;
const v4 = (v: readonly number[]): Vec3 => [r4(v[0]), r4(v[1]), r4(v[2])];
const r2 = (n: number) => (Math.round(n * 100) / 100 || 0).toFixed(2);

/** FNV-1a based 64-bit hex hash of a string. */
function hashText(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + (i & 0xff)) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** The model hash ([R241]): counts, bounds and every face's surface type and area, sorted. */
export function modelSignature(model: StepModel): ModelSignature {
  const b = model.bounds;
  const faces = model.faces.map(f => `${f.surfaceType}:${Math.round(f.area * 100)}`).sort();
  const boundsText = [...b.min, ...b.max].map(r2).join(',');
  return {
    hash: `m1:${model.faces.length}:${model.edges.length}:${boundsText}:${hashText(faces.join(';'))}`,
    faces: model.faces.length,
    edges: model.edges.length,
    bounds: [v4(b.min), v4(b.max)],
  };
}

export function faceFingerprint(f: StepFace): FaceFingerprint {
  return {
    type: f.surfaceType,
    ...(f.normal ? {normal: v4(f.normal)} : {}),
    ...(f.axis ? {axis: v4(f.axis)} : {}),
    centroid: v4(f.centroid),
    area: r4(f.area),
    ...(f.radius != undefined ? {radius: r4(f.radius)} : {}),
    bounds: [v4(f.bounds.min), v4(f.bounds.max)],
  };
}

export function edgeFingerprint(e: StepEdge): EdgeFingerprint {
  const mid: Vec3 = [0, 1, 2].map(i => (e.bounds.min[i] + e.bounds.max[i]) / 2) as Vec3;
  return {
    kind: e.kind,
    closed: e.closed,
    ...(e.direction ? {direction: v4(e.direction)} : {}),
    ...(e.axis ? {axis: v4(e.axis)} : {}),
    mid: v4(mid),
    length: r4(e.length),
    ...(e.radius != undefined ? {radius: r4(e.radius)} : {}),
    bounds: [v4(e.bounds.min), v4(e.bounds.max)],
  };
}

/** Every face and edge ID the plan holds ([R241]), sorted; lost (reviewed) references are not held. */
export function collectPlanRefs(plan: MachiningPlan): { faces: number[], edges: number[] } {
  const faces = new Set<number>();
  const edges = new Set<number>();
  for (const op of plan.operations) {
    op.faceIds.forEach(id => faces.add(id));
    op.edgeIds.forEach(id => edges.add(id));
    if (op.entryFaceId != undefined) faces.add(op.entryFaceId);
  }
  for (const s of plan.setups) {
    if (s.up.kind == 'face') faces.add(s.up.faceId);
    for (const r of s.originRefs?.refs ?? []) (r.kind == 'face' ? faces : edges).add(r.id);
    if (s.holding?.kind == 'vise') {
      for (const f of s.holding.clampFaces) if (typeof f == 'number') faces.add(f);
    }
  }
  const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
  return {faces: sorted(faces), edges: sorted(edges)};
}

/** The fingerprints of every reference the plan holds, keyed by ID ([R240], [R241]). */
export function planFingerprints(plan: MachiningPlan, model: StepModel): PlanFingerprints {
  const refs = collectPlanRefs(plan);
  const faces: Record<string, FaceFingerprint> = {};
  const edges: Record<string, EdgeFingerprint> = {};
  for (const id of refs.faces) {
    const f = model.faces[id - 1];
    if (f) faces[String(id)] = faceFingerprint(f);
  }
  for (const id of refs.edges) {
    const e = model.edges[id - 1];
    if (e) edges[String(id)] = edgeFingerprint(e);
  }
  return {faces, edges};
}

// ---- Matching ([R245])

const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: readonly number[]) => Math.hypot(a[0], a[1], a[2]);
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Angle between two directions in degrees; `eitherWay` treats opposite directions as equal. */
function angleDeg(a: readonly number[], b: readonly number[], eitherWay: boolean): number {
  const n = norm(a) * norm(b);
  if (!(n > 1e-12)) return 180;
  let c = dot(a, b) / n;
  if (eitherWay) c = Math.abs(c);
  return Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
}

/** Adds `(value / limit)²` to the score, or returns NaN when the value is over its limit. */
function term(score: number, value: number, limit: number): number {
  return value > limit ? NaN : score + (value / limit) ** 2;
}

function directionTerm(score: number, a: readonly number[] | undefined, b: readonly number[] | undefined, eitherWay: boolean): number {
  if (!a && !b) return score;
  if (!a || !b) return NaN;
  return term(score, angleDeg(a, b, eitherWay), DIRECTION_TOL_DEG);
}

function relTerm(score: number, a: number, b: number): number {
  const big = Math.max(Math.abs(a), Math.abs(b));
  return big < 1e-9 ? score : term(score, Math.abs(a - b) / big, SIZE_TOL);
}

function radiusTerm(score: number, a: number | undefined, b: number | undefined): number {
  if (a == undefined && b == undefined) return score;
  if (a == undefined || b == undefined) return NaN;
  return term(score, Math.abs(a - b), Math.max(RADIUS_TOL_MM, RADIUS_TOL_REL * Math.abs(a)));
}

/** How far face `f` is from fingerprint `fp` (lower is closer), or NaN when it cannot be the same face. */
export function faceScore(fp: FaceFingerprint, f: StepFace, posTol: number): number {
  if (f.surfaceType != fp.type) return NaN;
  let s = 0;
  if (fp.type == 'planar') s = directionTerm(s, fp.normal, f.normal, false);
  else if (fp.type == 'cylindrical') s = directionTerm(s, fp.axis, f.axis, true);
  s = term(s, dist(fp.centroid, f.centroid), posTol);
  s = relTerm(s, fp.area, f.area);
  if (fp.type == 'cylindrical') s = radiusTerm(s, fp.radius, f.radius);
  return s;
}

/** How far edge `e` is from fingerprint `fp`, or NaN when it cannot be the same edge. */
export function edgeScore(fp: EdgeFingerprint, e: StepEdge, posTol: number): number {
  if (e.kind != fp.kind || e.closed != fp.closed) return NaN;
  let s = 0;
  if (fp.kind == 'straight') s = directionTerm(s, fp.direction, e.direction, true);
  else if (fp.kind == 'circular') s = directionTerm(s, fp.axis, e.axis, true);
  const mid = [0, 1, 2].map(i => (e.bounds.min[i] + e.bounds.max[i]) / 2);
  s = term(s, dist(fp.mid, mid), posTol);
  s = relTerm(s, fp.length, e.length);
  if (fp.kind == 'circular') s = radiusTerm(s, fp.radius, e.radius);
  return s;
}

export interface RefMatch {
  /** Old face ID -> new face ID for every confidently matched face. */
  faces: Map<number, number>
  edges: Map<number, number>
}

/**
 * Re-matches every fingerprinted reference to the loaded model ([R245]): the lowest score wins when
 * the next candidate scores at least MATCH_MARGIN more and no reference with a lower score won the
 * same face (edge). Unmatched references are absent from the result.
 */
export function matchRefs(fps: PlanFingerprints, model: StepModel): RefMatch {
  const posTol = positionTolerance(model);
  const assign = <F, T>(entries: Record<string, F>, items: T[], score: (fp: F, item: T) => number): Map<number, number> => {
    const best: Array<{ id: number, to: number, score: number }> = [];
    for (const [key, fp] of Object.entries(entries)) {
      const id = Number(key);
      if (!Number.isInteger(id) || id < 1 || !fp || typeof fp != 'object') continue;
      let first: { to: number, score: number } | undefined;
      let second = Infinity;
      items.forEach((item, i) => {
        const s = score(fp, item);
        if (Number.isNaN(s)) return;
        if (!first || s < first.score) {
          if (first) second = Math.min(second, first.score);
          first = {to: i + 1, score: s};
        } else {
          second = Math.min(second, s);
        }
      });
      if (first && second >= first.score + MATCH_MARGIN) best.push({id, ...first});
    }
    // one reference per face (edge): the lowest score keeps it, the others are lost
    const out = new Map<number, number>();
    const taken = new Map<number, number>();
    for (const b of best) taken.set(b.to, Math.min(taken.get(b.to) ?? Infinity, b.score));
    const winners = new Set<number>();
    for (const b of [...best].sort((x, y) => x.score - y.score || x.id - y.id)) {
      if (winners.has(b.to) || taken.get(b.to)! < b.score) continue;
      winners.add(b.to);
      out.set(b.id, b.to);
    }
    return out;
  };
  return {
    faces: assign(fps.faces ?? {}, model.faces, (fp: FaceFingerprint, f) => faceScore(fp, f, posTol)),
    edges: assign(fps.edges ?? {}, model.edges, (fp: EdgeFingerprint, e) => edgeScore(fp, e, posTol)),
  };
}

// ---- Remapping a stored plan ([R246])

/** One reference that needs review: where it was and its label (e.g. `face #31`). */
export interface ReviewItem {
  /** `Op <n> "<name>"` (n within its setup, prefixed `<setup> · ` when the plan has several setups) or the setup name. */
  owner: string
  label: string
}

/** The [M47] text of a review item. */
export const reviewMessage = (r: ReviewItem) => `${r.owner}: ${r.label} not found in the updated model`;

/** The [M48] summary of a re-match. */
export function rematchSummary(remapped: number, review: number): string {
  return `Model changed: ${remapped} ${remapped == 1 ? 'reference' : 'references'} re-matched, ${review} ${review == 1 ? 'needs' : 'need'} review`;
}

const UP_FROM_VECTOR: Array<[UpAxis, number, number]> = [
  ['+X', 0, 1], ['-X', 0, -1], ['+Y', 1, 1], ['-Y', 1, -1], ['+Z', 2, 1], ['-Z', 2, -1],
];

/** The model axis nearest a direction. */
export function nearestUpAxis(v: readonly number[] | undefined): UpAxis {
  if (!v) return '+Z';
  let best: UpAxis = '+Z';
  let bestDot = -Infinity;
  for (const [axis, i, sign] of UP_FROM_VECTOR) {
    if (v[i] * sign > bestDot) {
      bestDot = v[i] * sign;
      best = axis;
    }
  }
  return best;
}

/**
 * The [M47] owner of an operation ([R246], [R108]): its per-setup number and name, prefixed with
 * its setup when the plan has more than one setup, e.g. `Setup 2 · Op 1 "Pocket"`.
 */
export function opOwnerLabel(setup: string, number: number, name: string, multiSetup: boolean): string {
  return `${multiSetup ? `${setup} \u00b7 ` : ''}Op ${number} "${name}"`;
}

/** Per-setup 1-based numbers of a list of operations by their setup names (plan order). */
function perSetupNumbers(setups: readonly string[]): number[] {
  const seen = new Map<string, number>();
  return setups.map(s => {
    const n = (seen.get(s) ?? 0) + 1;
    seen.set(s, n);
    return n;
  });
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => !!v && typeof v == 'object' && !Array.isArray(v);

/**
 * The stored plan (raw JSON, before validation) with every face and edge ID remapped through
 * `match` ([R246]): a reference without a match is removed and listed in the owner's
 * `unresolvedRefs` and in `review`. Returns the number of references kept (re-matched).
 */
export function remapStoredPlan(rawPlan: unknown, match: RefMatch, fps: PlanFingerprints):
    { plan: unknown, review: ReviewItem[], remapped: number } {
  const review: ReviewItem[] = [];
  let remapped = 0;
  if (!isObj(rawPlan)) return {plan: rawPlan, review, remapped};
  const face = (id: unknown): number | undefined => {
    const to = typeof id == 'number' ? match.faces.get(id) : undefined;
    if (to != undefined) remapped++;
    return to;
  };
  const edge = (id: unknown): number | undefined => {
    const to = typeof id == 'number' ? match.edges.get(id) : undefined;
    if (to != undefined) remapped++;
    return to;
  };
  const existing = (o: Raw): string[] => (Array.isArray(o.unresolvedRefs) ? o.unresolvedRefs.filter(x => typeof x == 'string') as string[] : []);

  const rawOps = Array.isArray(rawPlan.operations) ? rawPlan.operations : [];
  const rawSetups = Array.isArray(rawPlan.setups) ? rawPlan.setups : [];
  const firstSetup = isObj(rawSetups[0]) && typeof rawSetups[0].name == 'string' ? rawSetups[0].name : 'Setup 1';
  const opSetup = (o: unknown) => isObj(o) && typeof o.setup == 'string' && o.setup ? o.setup : firstSetup;
  const numbers = perSetupNumbers(rawOps.map(opSetup));
  const operations = rawOps.map((rawOp, i) => {
    if (!isObj(rawOp)) return rawOp;
    const owner = opOwnerLabel(opSetup(rawOp), numbers[i],
        typeof rawOp.name == 'string' && rawOp.name.trim() ? rawOp.name.trim() : String(rawOp.type ?? 'operation'), rawSetups.length > 1);
    const lost: string[] = [];
    const op: Raw = {...rawOp};
    const mapIds = (v: unknown, map: (id: unknown) => number | undefined, kind: string) =>
      (Array.isArray(v) ? v : []).flatMap(id => {
        const to = map(id);
        if (to == undefined) {
          if (typeof id == 'number') lost.push(`${kind} #${id}`);
          return [];
        }
        return [to];
      });
    op.faceIds = mapIds(rawOp.faceIds, face, 'face');
    op.edgeIds = mapIds(rawOp.edgeIds, edge, 'edge');
    if (typeof rawOp.entryFaceId == 'number') {
      const to = face(rawOp.entryFaceId);
      if (to == undefined) {
        lost.push(`entry face #${rawOp.entryFaceId}`);
        delete op.entryFaceId;
      } else {
        op.entryFaceId = to;
      }
    }
    lost.forEach(label => review.push({owner, label}));
    const all = [...existing(rawOp), ...lost];
    if (all.length) op.unresolvedRefs = all;
    return op;
  });

  const setups = (Array.isArray(rawPlan.setups) ? rawPlan.setups : []).map(rawSetup => {
    if (!isObj(rawSetup)) return rawSetup;
    const owner = typeof rawSetup.name == 'string' ? rawSetup.name.trim() : 'Setup';
    const lost: string[] = [];
    const s: Raw = {...rawSetup};
    if (isObj(rawSetup.up) && rawSetup.up.kind == 'face') {
      const old = rawSetup.up.faceId;
      const to = face(old);
      if (to == undefined) {
        lost.push(`up face #${String(old)}`);
        s.up = {kind: 'axis', axis: nearestUpAxis(fps.faces?.[String(old)]?.normal)};
      } else {
        s.up = {kind: 'face', faceId: to};
      }
    }
    if (isObj(rawSetup.originRefs) && Array.isArray(rawSetup.originRefs.refs)) {
      const refs = rawSetup.originRefs.refs.flatMap(r => {
        if (!isObj(r)) return [r];
        const to = r.kind == 'face' ? face(r.id) : edge(r.id);
        if (to == undefined) {
          lost.push(`origin ${r.kind == 'face' ? 'face' : 'edge'} #${String(r.id)}`);
          return [];
        }
        return [{...r, id: to}];
      });
      if (refs.length) s.originRefs = {...rawSetup.originRefs, refs};
      else delete s.originRefs;
    }
    if (isObj(rawSetup.holding) && rawSetup.holding.kind == 'vise' && Array.isArray(rawSetup.holding.clampFaces)) {
      let ok = true;
      const clampFaces = rawSetup.holding.clampFaces.map(f => {
        if (typeof f != 'number') return f;
        const to = face(f);
        if (to == undefined) {
          ok = false;
          lost.push(`clamp face #${f}`);
        }
        return to ?? f;
      });
      if (ok) s.holding = {...rawSetup.holding, clampFaces};
      else delete s.holding;
    }
    lost.forEach(label => review.push({owner, label}));
    const all = [...existing(rawSetup), ...lost];
    if (all.length) s.unresolvedRefs = all;
    return s;
  });
  return {plan: {...rawPlan, operations, setups}, review, remapped};
}

// ---- References to review in a loaded plan ([R246], [R248])

export type SetupReviewKind = 'up' | 'origin' | 'clamp';

const reviewKind = (label: string): SetupReviewKind | undefined =>
  label.startsWith('up ') ? 'up' : label.startsWith('origin ') ? 'origin' : label.startsWith('clamp ') ? 'clamp' : undefined;

/** The setup without its review entries of `kind` (the reference was set again). */
export function clearSetupReview(setup: CamSetup, kind: SetupReviewKind): void {
  if (!setup.unresolvedRefs) return;
  const rest = setup.unresolvedRefs.filter(l => reviewKind(l) != kind);
  if (rest.length) setup.unresolvedRefs = rest;
  else delete setup.unresolvedRefs;
}

/** The origin error of a setup whose origin references were lost ([R246]), or undefined. */
export function lostOriginError(setup: CamSetup): string | undefined {
  const lost = (setup.unresolvedRefs ?? []).filter(l => reviewKind(l) == 'origin');
  if (lost.length == 0) return undefined;
  const text = lost.join(', ');
  return `${text[0].toUpperCase()}${text.slice(1)} not found in the updated model; set the origin references again.`;
}

/** Every reference to review in the plan, as [M47] owners and labels, in plan order. */
export function planReviewItems(plan: MachiningPlan): ReviewItem[] {
  const items: ReviewItem[] = [];
  const numbers = perSetupNumbers(plan.operations.map(o => o.setup));
  plan.operations.forEach((op, i) => {
    for (const label of op.unresolvedRefs ?? []) items.push({owner: opOwnerLabel(op.setup, numbers[i], op.name, plan.setups.length > 1), label});
  });
  for (const s of plan.setups) {
    for (const label of s.unresolvedRefs ?? []) items.push({owner: s.name, label});
  }
  return items;
}

/** Whether a setup or one of its operations still has references to review (Generate is blocked). */
export function setupNeedsReview(plan: MachiningPlan, setupName: string): boolean {
  const setup = plan.setups.find(s => s.name == setupName);
  return !!setup?.unresolvedRefs?.length
      || plan.operations.some(op => op.setup == setupName && !!op.unresolvedRefs?.length);
}
