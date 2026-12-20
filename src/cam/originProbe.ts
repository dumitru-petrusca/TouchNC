import {formatStepLength, StepModel} from '../step/stepModel';
import {faceItem, setupFrame} from '../step/stepMeasure';
import {CamSetup, CamStock, evaluateSetup, isRoundStock, Vec3} from './camSetup';
import {capitalizeLabel, OriginRef, refLabel, SolvedRow, solveOriginRefs, WORK_AXES, WorkAxis} from './originRefs';

/**
 * Probing plan for a setup's work origin ([R185], [R186]): which features to touch, how many
 * touches, where (suggested points) and how the measured features combine into the origin
 * constraints of [R182]. Pure CAD side; everything is in the setup's work coordinates (the solved
 * CAD origin at 0), whose axes are assumed parallel to the machine axes.
 */

/** A planar face (or stock side) touched 1 time (square to the axes) or 2–3 times (tilted). */
export interface ProbePlaneStep {
  kind: 'plane'
  key: string
  label: string
  faceId?: number
  /** Outward unit normal (work). */
  normal: Vec3
  /** A point on the CAD plane (work). */
  point: Vec3
  /** Angle from horizontal (degrees). */
  slopeDeg: number
  /** Angle from the nearest square orientation (degrees); 0 when aligned. */
  tiltDeg: number
  aligned: boolean
  minTouches: number
  touches: number
  /** Suggested touch points on the face (work). */
  suggested: Vec3[]
  /** Closed loops (work) drawn in the 2D view. */
  outline: Vec3[][]
}

/** A hole, boss or circular edge probed like the ID/OD measurement ([R173]). */
export interface ProbeCircleStep {
  kind: 'circle'
  key: string
  label: string
  faceId?: number
  edgeId?: number
  /** Unit axis (work). */
  axis: Vec3
  /** A point on the axis (work). */
  center: Vec3
  diameter: number
  mode: 'id' | 'od'
  minTouches: number
  touches: number
  suggested: Vec3[]
  outline: Vec3[][]
}

export type ProbeStep = ProbePlaneStep | ProbeCircleStep;

/** Steps combined into one anchor point: a plane point, a circle centre, a planes' intersection or the middle of two walls. */
export interface ProbeGroup {
  axes: WorkAxis[]
  label: string
  combine: 'plane' | 'circle' | 'intersect' | 'mid'
  steps: number[]
  /** The CAD anchor point (work). */
  cadAnchor: Vec3
  /** Edge direction for a two-plane intersection (work). */
  lineDir?: Vec3
}

/** Origin constraint `normal · origin = normal · (measured anchor − CAD anchor)` of one work axis. */
export interface ProbeRow {
  axis: WorkAxis
  normal: Vec3
  group: number
}

export interface ProbePlan {
  setupName: string
  wcs: string
  steps: ProbeStep[]
  groups: ProbeGroup[]
  rows: ProbeRow[]
  /** Why the origin cannot be probed (no steps then). */
  error?: string
  /** Model bounds in work XY (for the 2D view). */
  modelMin: Vec3
  modelMax: Vec3
  /** Changes whenever the steps change (recorded touches are then cleared). */
  key: string
}

/** Faces within this angle of square to the axes need one touch ([R186]). */
export const ALIGNED_TOL_DEG = 0.05;

const DEG = 180 / Math.PI;
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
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
  return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 1];
};
const acosDeg = (c: number) => Math.acos(Math.max(-1, Math.min(1, c))) * DEG;

/** Angle (degrees) between `n` and the nearest of ±X, ±Y, ±Z. */
export function tiltFromSquare(n: Vec3): number {
  return acosDeg(Math.max(Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])));
}

/** Orthonormal (u, v) perpendicular to `axis`; X and Y for a vertical axis. */
export function circleBasis(axis: Vec3): [Vec3, Vec3] {
  if (Math.abs(axis[2]) > 0.999) {
    return axis[2] > 0 ? [[1, 0, 0], [0, 1, 0]] : [[1, 0, 0], [0, -1, 0]];
  }
  const u = unit(cross([0, 0, 1], axis));
  return [u, cross(axis, u)];
}

function pointInTriangles(p: Vec3, tris: Vec3[][], n: Vec3): boolean {
  for (const [a, b, c] of tris) {
    const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
    const nn = dot(cross(ab, ac), n);
    if (Math.abs(nn) < 1e-12) continue;
    const s = dot(cross(ap, ac), n) / nn;
    const t = dot(cross(ab, ap), n) / nn;
    if (s >= -1e-9 && t >= -1e-9 && s + t <= 1 + 1e-9) return true;
  }
  return false;
}

/** Suggested touch points on a planar face: near its centre (aligned) or spread up the slope. */
function planeSuggestions(tris: Vec3[][], centroid: Vec3, normal: Vec3, count: number): Vec3[] {
  const triCents = tris.map(t => scale(add(add(t[0], t[1]), t[2]), 1 / 3));
  if (triCents.length == 0) return [centroid];
  // candidates inside the face: triangle centroids and corners pulled 30% toward their centroid
  const cents = [...triCents, ...tris.flatMap((t, i) => t.map(v => add(v, scale(sub(triCents[i], v), 0.3))))];
  const inward = (p: Vec3) => {
    const q = add(p, scale(sub(centroid, p), 0.2));
    return pointInTriangles(q, tris, normal) ? q : p;
  };
  if (count <= 1) {
    if (pointInTriangles(centroid, tris, normal)) return [centroid];
    let best = cents[0];
    for (const c of cents) if (len(sub(c, centroid)) < len(sub(best, centroid))) best = c;
    return [best];
  }
  // up the slope (steepest direction in the face); along the longest extent for vertical walls
  let u = sub([0, 0, 1], scale(normal, normal[2]));
  if (len(u) < 1e-6) u = [1, 0, 0];
  u = unit(u);
  let lo = cents[0], hi = cents[0];
  for (const c of cents) {
    if (dot(c, u) < dot(lo, u)) lo = c;
    if (dot(c, u) > dot(hi, u)) hi = c;
  }
  const out = [inward(lo), inward(hi)];
  if (count >= 3) {
    const d = unit(sub(hi, lo));
    let far = cents[0], farDist = -1;
    for (const c of cents) {
      const r = sub(c, lo);
      const dist = len(sub(r, scale(d, dot(r, d))));
      if (dist > farDist) {
        far = c;
        farDist = dist;
      }
    }
    out.push(inward(far));
  }
  return out;
}

function planeStep(key: string, label: string, normal: Vec3, point: Vec3, tris: Vec3[][], faceId?: number): ProbePlaneStep {
  const n = unit(normal);
  const tilt = tiltFromSquare(n);
  const aligned = tilt < ALIGNED_TOL_DEG;
  const touches = aligned ? 1 : 3;
  return {
    kind: 'plane', key, label, ...(faceId != undefined ? {faceId} : {}),
    normal: n, point, slopeDeg: acosDeg(n[2]), tiltDeg: aligned ? 0 : tilt, aligned,
    minTouches: aligned ? 1 : 2, touches,
    suggested: planeSuggestions(tris, point, n, touches),
    outline: tris.length > 1500 ? tris.slice(0, 1500) : tris,
  };
}

function circleOutline(center: Vec3, axis: Vec3, r: number): Vec3[] {
  const [u, v] = circleBasis(axis);
  const out: Vec3[] = [];
  for (let k = 0; k < 48; k++) {
    const t = 2 * Math.PI * k / 48;
    out.push(add(center, add(scale(u, r * Math.cos(t)), scale(v, r * Math.sin(t)))));
  }
  return out;
}

/** 4 suggested points around the axis at height `h` (0/90/180/270°, or spread over a partial arc). */
function circleSuggestions(center: Vec3, axis: Vec3, r: number, h: number, arcPoints?: Vec3[]): Vec3[] {
  const [u, v] = circleBasis(axis);
  let angles = [0, 90, 180, 270];
  if (arcPoints && arcPoints.length > 2) {
    const angs = arcPoints.map(p => {
      const q = sub(p, center);
      const a = Math.atan2(dot(q, v), dot(q, u)) * DEG;
      return a < 0 ? a + 360 : a;
    }).sort((a, b) => a - b);
    let gap = angs[0] + 360 - angs[angs.length - 1], gapEnd = angs[0];
    for (let i = 1; i < angs.length; i++) {
      if (angs[i] - angs[i - 1] > gap) {
        gap = angs[i] - angs[i - 1];
        gapEnd = angs[i];
      }
    }
    const span = 360 - gap;
    if (span < 355) angles = [0.125, 0.375, 0.625, 0.875].map(f => gapEnd + f * span);
  }
  const base = add(center, scale(axis, h));
  return angles.map(a => {
    const t = a / DEG;
    return add(base, add(scale(u, r * Math.cos(t)), scale(v, r * Math.sin(t))));
  });
}

/** Builds the probing plan of `setup` ([R186]). */
export function buildProbePlan(setup: CamSetup, model: StepModel, stock: CamStock): ProbePlan {
  const ev = evaluateSetup(setup, model, stock);
  const empty = (error: string): ProbePlan => ({
    setupName: setup.name, wcs: setup.wcs, steps: [], groups: [], rows: [], error,
    modelMin: ev.workModelBounds.min, modelMax: ev.workModelBounds.max, key: `error:${error}`,
  });
  if (ev.originRefError) return empty(ev.originRefError);

  let solvedRows: SolvedRow[];
  if (setup.originRefs && setup.originRefs.refs.length > 0) {
    const stockEv = evaluateSetup({...setup, originRefs: undefined}, model, stock);
    const solved = solveOriginRefs(setup.originRefs, model, ev.basis, stockEv.originOriented);
    if (!solved.ok) return empty(solved.error);
    solvedRows = solved.rows;
  } else {
    solvedRows = WORK_AXES.map((axis, k) => {
      const normal: Vec3 = [0, 0, 0];
      normal[k] = 1;
      return {axis, normal, value: ev.originOriented[k], label: 'the stock'};
    });
  }

  const frame = setupFrame(ev.basis, ev.modelToWork);
  const toWork = ev.modelToWork;
  const dirWork = frame.dir;
  const steps: ProbeStep[] = [];
  const groups: ProbeGroup[] = [];
  const stepIndex = (s: ProbeStep): number => {
    const i = steps.findIndex(x => x.key == s.key);
    if (i >= 0) return i;
    steps.push(s);
    return steps.length - 1;
  };

  const faceTris = (faceId: number) => faceItem(model.faces[faceId - 1], model, frame);
  const planarFaceStep = (faceId: number): ProbePlaneStep | string => {
    const f = model.faces[faceId - 1];
    if (!f || f.surfaceType != 'planar' || !f.normal) return `face #${faceId} is not planar`;
    const item = faceTris(faceId);
    return planeStep(`face:${faceId}`, capitalizeLabel(`face #${faceId}`), item.normal ?? unit(dirWork(f.normal)), item.centroid,
        item.tris.map(t => [t[0], t[1], t[2]]), faceId);
  };
  const cylinderFaceStep = (faceId: number, label: string): ProbeCircleStep | string => {
    const f = model.faces[faceId - 1];
    if (!f || f.surfaceType != 'cylindrical' || !f.axis || !f.center || f.radius == undefined) return `face #${faceId} is not cylindrical`;
    const item = faceTris(faceId);
    const axis = item.axis ?? unit(dirWork(f.axis));
    const center = item.center ?? toWork(f.center);
    const c = item.cylinder;
    const h = c ? (c.axialMin + c.axialMax) / 2 : 0;
    const full = (c?.arcDeg ?? 0) >= 359;
    return {
      kind: 'circle', key: `face:${faceId}`, label: capitalizeLabel(label), faceId, axis, center, diameter: 2 * f.radius,
      mode: c?.convex ? 'od' : 'id', minTouches: 3, touches: 4,
      suggested: circleSuggestions(center, axis, f.radius, h, full ? undefined : item.points),
      outline: [circleOutline(add(center, scale(axis, h)), axis, f.radius)],
    };
  };

  const refGroup = (ref: OriginRef): ProbeGroup | string => {
    const label = refLabel(ref, model);
    if (ref.kind == 'face') {
      const f = model.faces[ref.id - 1];
      if (f?.surfaceType == 'cylindrical') {
        const s = cylinderFaceStep(ref.id, label);
        if (typeof s == 'string') return s;
        return {axes: ref.axes, label, combine: 'circle', steps: [stepIndex(s)], cadAnchor: s.center};
      }
      const s = planarFaceStep(ref.id);
      if (typeof s == 'string') return s;
      return {axes: ref.axes, label, combine: 'plane', steps: [stepIndex(s)], cadAnchor: s.point};
    }
    const e = model.edges[ref.id - 1];
    if (!e) return `edge #${ref.id} does not exist`;
    if (ref.kind == 'edge' && e.kind == 'circular' && e.center && e.axis && e.radius != undefined) {
      const cylId = e.faceIds.find(id => model.faces[id - 1]?.surfaceType == 'cylindrical');
      if (cylId != undefined) {
        const s = cylinderFaceStep(cylId, label);
        if (typeof s == 'string') return s;
        return {axes: ref.axes, label, combine: 'circle', steps: [stepIndex(s)], cadAnchor: s.center};
      }
      const axis = unit(dirWork(e.axis));
      const center = toWork(e.center);
      const s: ProbeCircleStep = {
        kind: 'circle', key: `edge:${e.id}`, label: capitalizeLabel(label), edgeId: e.id, axis, center, diameter: 2 * e.radius,
        mode: 'id', minTouches: 3, touches: 4, suggested: circleSuggestions(center, axis, e.radius, 0),
        outline: [circleOutline(center, axis, e.radius)],
      };
      return {axes: ref.axes, label, combine: 'circle', steps: [stepIndex(s)], cadAnchor: center};
    }
    // straight edge or vertex: probe the planar faces that meet there (edges are never touched)
    let faceIds: number[];
    let anchorModel: Vec3;
    if (ref.kind == 'vertex') {
      anchorModel = ref.end == 'end' ? e.end : e.start;
      const near = (p: Vec3) => len(sub(p, anchorModel)) < 1e-3;
      const ids = new Set<number>();
      for (const other of model.edges) {
        if (near(other.start) || near(other.end)) other.faceIds.forEach(id => ids.add(id));
      }
      faceIds = [...ids];
    } else {
      anchorModel = scale(add(e.start, e.end), 0.5);
      faceIds = [...e.faceIds];
    }
    const planeSteps: ProbePlaneStep[] = [];
    for (const id of faceIds) {
      const s = planarFaceStep(id);
      if (typeof s == 'string') {
        if (ref.kind == 'edge') return `${label} cannot be probed: ${s}`;
        continue;
      }
      // keep faces whose normals are at least 20° from those already chosen
      const independent = planeSteps.length == 0
          || (planeSteps.length == 1 && len(cross(planeSteps[0].normal, s.normal)) > Math.sin(20 / DEG))
          || (planeSteps.length == 2 && Math.abs(dot(s.normal, unit(cross(planeSteps[0].normal, planeSteps[1].normal)))) > Math.sin(20 / DEG));
      if (independent && planeSteps.length < (ref.kind == 'vertex' ? 3 : 2)) planeSteps.push(s);
    }
    const need = ref.kind == 'vertex' ? 3 : 2;
    if (planeSteps.length < need) {
      return `${label} cannot be probed: it needs ${need} planar faces at least 20\u00b0 apart`;
    }
    return {
      axes: ref.axes, label, combine: 'intersect', steps: planeSteps.map(stepIndex), cadAnchor: toWork(anchorModel),
      ...(ref.kind == 'edge' && e.direction ? {lineDir: unit(dirWork(e.direction))} : {}),
    };
  };

  const rowGroup = new Map<WorkAxis, number>();
  const refs = setup.originRefs?.refs ?? [];
  for (let i = 0; i < refs.length; i++) {
    const g = refGroup(refs[i]);
    if (typeof g == 'string') return empty(capitalizeLabel(g));
    groups.push(g);
    for (const row of solvedRows) if (row.refIndex === i) rowGroup.set(row.axis, groups.length - 1);
  }

  // stock-box axes
  const sb = ev.workStockBounds;
  const mb = ev.workModelBounds;
  const cx = (sb.min[0] + sb.max[0]) / 2, cy = (sb.min[1] + sb.max[1]) / 2;
  const top = sb.max[2];
  const zSide = top - Math.min(3, (sb.max[2] - sb.min[2]) / 3);
  const rect = (z: number): Vec3[][] => [[[sb.min[0], sb.min[1], z], [sb.max[0], sb.min[1], z], [sb.max[0], sb.max[1], z], [sb.min[0], sb.max[1], z]]];
  const wall = (side: '-x' | '+x' | '-y' | '+y'): ProbePlaneStep => {
    const names = {'-x': 'left', '+x': 'right', '-y': 'front', '+y': 'back'};
    const normal: Vec3 = side == '-x' ? [-1, 0, 0] : side == '+x' ? [1, 0, 0] : side == '-y' ? [0, -1, 0] : [0, 1, 0];
    const point: Vec3 = side == '-x' ? [sb.min[0], cy, zSide] : side == '+x' ? [sb.max[0], cy, zSide]
        : side == '-y' ? [cx, sb.min[1], zSide] : [cx, sb.max[1], zSide];
    const s = planeStep(`stock:${side}`, `Stock ${names[side]} side`, normal, point, []);
    s.outline = rect(top);
    return s;
  };
  const free = WORK_AXES.filter(a => !rowGroup.has(a));
  const round = isRoundStock(ev.stockShape);
  const freeXY = free.filter(a => a != 'Z');
  if (freeXY.length > 0 && round && ev.stockDiameter != undefined) {
    const center: Vec3 = [cx, cy, 0];
    const r = ev.stockDiameter / 2;
    const s: ProbeCircleStep = {
      kind: 'circle', key: 'stock:od', label: `Stock \u00d8${formatStepLength(ev.stockDiameter, false)} OD`, axis: [0, 0, 1], center,
      diameter: ev.stockDiameter, mode: 'od', minTouches: 3, touches: 4,
      suggested: circleSuggestions(center, [0, 0, 1], r, zSide), outline: [circleOutline([cx, cy, top], [0, 0, 1], r)],
    };
    groups.push({axes: freeXY, label: 'stock centre', combine: 'circle', steps: [stepIndex(s)], cadAnchor: center});
    freeXY.forEach(a => rowGroup.set(a, groups.length - 1));
  } else {
    for (const a of freeXY) {
      const xy = isRoundStock(stock.shape) ? 'centre' : setup.originXY;
      const lo = a == 'X' ? ['front-left', 'back-left', 'left'] : ['front-left', 'front-right', 'front'];
      const hi = a == 'X' ? ['front-right', 'back-right', 'right'] : ['back-left', 'back-right', 'back'];
      const loSide = a == 'X' ? '-x' : '-y', hiSide = a == 'X' ? '+x' : '+y';
      if (lo.includes(xy) || hi.includes(xy)) {
        const s = wall(lo.includes(xy) ? loSide : hiSide);
        groups.push({axes: [a], label: s.label.toLowerCase(), combine: 'plane', steps: [stepIndex(s)], cadAnchor: s.point});
      } else {
        const s1 = wall(loSide), s2 = wall(hiSide);
        groups.push({
          axes: [a], label: `stock centre (${a})`, combine: 'mid', steps: [stepIndex(s1), stepIndex(s2)],
          cadAnchor: scale(add(s1.point, s2.point), 0.5),
        });
      }
      rowGroup.set(a, groups.length - 1);
    }
  }
  if (free.includes('Z')) {
    if (setup.up.kind == 'face') {
      const s = planarFaceStep(setup.up.faceId);
      if (typeof s == 'string') return empty(capitalizeLabel(s));
      groups.push({axes: ['Z'], label: s.label, combine: 'plane', steps: [stepIndex(s)], cadAnchor: s.point});
    } else if (setup.originZ == 'stock-bottom') {
      return empty('Z0 at the stock bottom cannot be probed; use a reference on a face you can touch.');
    } else if (setup.originZ == 'model-top') {
      const topFace = model.faces.find(f => f.surfaceType == 'planar' && f.normal
          && tiltFromSquare(unit(dirWork(f.normal))) < ALIGNED_TOL_DEG && dirWork(f.normal)[2] > 0
          && Math.abs(toWork(f.centroid)[2] - mb.max[2]) < 1e-3);
      if (topFace) {
        const s = planarFaceStep(topFace.id) as ProbePlaneStep;
        s.label = `Model top (face #${topFace.id})`;
        groups.push({axes: ['Z'], label: 'model top', combine: 'plane', steps: [stepIndex(s)], cadAnchor: s.point});
      } else {
        return empty('Z0 at the model top cannot be probed: no flat face lies at the model top.');
      }
    } else {
      const s = planeStep('stock:top', 'Stock top', [0, 0, 1], [cx, cy, top], rect(top));
      s.suggested = [[cx, cy, top]];
      groups.push({axes: ['Z'], label: 'stock top', combine: 'plane', steps: [stepIndex(s)], cadAnchor: s.point});
    }
    rowGroup.set('Z', groups.length - 1);
  }

  const rows: ProbeRow[] = solvedRows.map(r => ({axis: r.axis, normal: r.normal, group: rowGroup.get(r.axis)!}));
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const key = JSON.stringify([setup.name, setup.wcs, steps.map(s => [s.key, s.kind == 'plane' ? s.normal.map(r6) : s.axis.map(r6)]),
    rows.map(r => [r.axis, r.group, r.normal.map(r6)])]);
  return {setupName: setup.name, wcs: setup.wcs, steps, groups, rows, modelMin: mb.min, modelMax: mb.max, key};
}

/** `Face #2: 1 touch`, `Face #6: 3 touches (tilted 10.00°)`, `Ø10.00 arc (face #3): 4 touches (OD)`. */
export function describeProbeStep(step: ProbeStep): string {
  if (step.kind == 'circle') return `${step.label}: ${step.touches} touches (${step.mode.toUpperCase()})`;
  const n = `${step.touches} touch${step.touches == 1 ? '' : 'es'}`;
  return step.aligned ? `${step.label}: ${n}` : `${step.label}: ${n} (tilted ${step.tiltDeg.toFixed(2)}\u00b0)`;
}

/** Numbered probing steps for the Setup tab and the agent, or the reason probing is impossible. */
export function probingStepTexts(setup: CamSetup, model: StepModel, stock: CamStock): string[] {
  const plan = buildProbePlan(setup, model, stock);
  if (plan.error) return [plan.error];
  return plan.steps.map((s, i) => `${i + 1}. ${describeProbeStep(s)}`);
}
