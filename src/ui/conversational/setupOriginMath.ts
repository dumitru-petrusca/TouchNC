import {fitCenter} from './centerMath';
import type {Vec3} from '../../cam/camSetup';
import {solveRows} from '../../cam/originRefs';
import {circleBasis, ProbeCircleStep, ProbePlan, ProbePlaneStep, ProbeStep} from '../../cam/originProbe';

/**
 * Setup origin probing math ([R186], [R187]): fits each probed feature from machine-coordinate
 * touches and solves the work origin in machine coordinates with the constraint directions of the
 * setup's references. Work axes are taken as parallel to the machine axes. A touch's Z is the
 * probe tip's lowest point: tip centre = touch + r·Z, surface point = tip centre − r·n.
 */

/** Deviation warning thresholds ([R187]). */
export const ANGLE_WARN_DEG = 0.2;
export const LENGTH_WARN_MM = 0.05;

export interface StepFit {
  ok: boolean
  /** Why the step cannot be fitted yet (or at all). */
  error?: string
  /** A point on the measured feature (machine): plane point or circle centre. */
  anchor?: Vec3
  /** Measured plane normal (machine). */
  normal?: Vec3
  slopeDeg?: number
  cadSlopeDeg?: number
  /** Angle between the measured and CAD normals (planes fitted from 2+ touches on tilted faces). */
  angleDevDeg?: number
  diameter?: number
  cadDiameter?: number
  /** Circle fit max error (mm). */
  fitMaxErr?: number
  /** Plane spread along the normal (aligned faces with 2+ touches, mm). */
  spread?: number
  warnings: string[]
}

export interface ProbeResult {
  ok: boolean
  error?: string
  /** Work origin in machine coordinates. */
  origin?: Vec3
  fits: StepFit[]
}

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
const unit = (a: Vec3): Vec3 => scale(a, 1 / Math.max(len(a), 1e-12));
const mean = (ps: Vec3[]): Vec3 => scale(ps.reduce((s, p) => add(s, p), [0, 0, 0] as Vec3), 1 / ps.length);
const acosDeg = (c: number) => Math.acos(Math.max(-1, Math.min(1, c))) * DEG;

/** Unit eigenvector of the smallest eigenvalue of a symmetric 3×3 matrix (Jacobi). */
function smallestEigenvector(m: number[][]): Vec3 {
  const a = m.map(r => [...r]);
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q];
    if (off < 1e-24) break;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-30) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  let best = 0;
  for (let k = 1; k < 3; k++) if (a[k][k] < a[best][best]) best = k;
  return unit([v[0][best], v[1][best], v[2][best]]);
}

function fitPlane(step: ProbePlaneStep, touches: Vec3[], r: number): StepFit {
  const warnings: string[] = [];
  const cad = step.normal;
  const cadSlopeDeg = step.slopeDeg;
  if (touches.length < step.minTouches) {
    const more = step.minTouches - touches.length;
    return {ok: false, error: `Touch ${more} more point${more == 1 ? '' : 's'} on ${step.label}.`, warnings, cadSlopeDeg};
  }
  const centres = touches.map(t => add(t, [0, 0, r]));
  let normal = cad;
  let angleDevDeg: number | undefined;
  if (!step.aligned) {
    if (centres.length == 2) {
      // the face only turns about its horizontal (strike) line: fit the slope from the two touches
      let strike = cross([0, 0, 1], cad);
      strike = len(strike) < 1e-9 ? [1, 0, 0] : unit(strike);
      const d = sub(centres[1], centres[0]);
      const dip = sub(d, scale(strike, dot(d, strike)));
      if (len(dip) < 1) {
        return {ok: false, error: `Spread the touches on ${step.label} at least 1 mm up its slope.`, warnings, cadSlopeDeg};
      }
      normal = unit(cross(strike, dip));
    } else {
      const c = mean(centres);
      const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (const p of centres) {
        const q = sub(p, c);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += q[i] * q[j];
      }
      normal = smallestEigenvector(m);
      // collinear or bunched touches cannot give a plane
      const far = centres.reduce((b, p) => len(sub(p, c)) > len(sub(b, c)) ? p : b, centres[0]);
      if (len(sub(far, c)) < 0.5) {
        return {ok: false, error: `Spread the touches on ${step.label} wider apart.`, warnings, cadSlopeDeg};
      }
      const firstDir = unit(sub(far, c));
      const offLine = Math.max(...centres.map(p => len(cross(sub(p, c), firstDir))));
      if (offLine < 1) {
        return {ok: false, error: `The touches on ${step.label} are in a line; touch a point off that line.`, warnings, cadSlopeDeg};
      }
    }
    if (dot(normal, cad) < 0) normal = scale(normal, -1);
    angleDevDeg = acosDeg(dot(normal, cad));
    if (angleDevDeg > ANGLE_WARN_DEG) warnings.push(`${step.label} is ${angleDevDeg.toFixed(2)}\u00b0 off CAD.`);
  }
  const c = mean(centres);
  const anchor = sub(c, scale(normal, r));
  let spread: number | undefined;
  if (step.aligned && centres.length >= 2) {
    const levels = centres.map(p => dot(p, normal));
    spread = Math.max(...levels) - Math.min(...levels);
    if (spread > LENGTH_WARN_MM) warnings.push(`${step.label} touches spread ${spread.toFixed(3)} mm.`);
  }
  return {
    ok: true, anchor, normal, slopeDeg: acosDeg(normal[2]), cadSlopeDeg, ...(angleDevDeg != undefined ? {angleDevDeg} : {}),
    ...(spread != undefined ? {spread} : {}), warnings,
  };
}

function fitCircle(step: ProbeCircleStep, touches: Vec3[], tipDiaMm: number): StepFit {
  const warnings: string[] = [];
  if (touches.length < step.minTouches) {
    const more = step.minTouches - touches.length;
    return {ok: false, error: `Touch ${more} more point${more == 1 ? '' : 's'} around ${step.label}.`, warnings, cadDiameter: step.diameter};
  }
  const r = tipDiaMm / 2;
  const centres = touches.map(t => add(t, [0, 0, r]));
  const [u, v] = circleBasis(step.axis);
  const res = fitCenter(centres.map(p => ({x: dot(p, u), y: dot(p, v)})), tipDiaMm, step.mode);
  if (res.kind != 'circle' || res.provisional) {
    return {ok: false, error: `The touches around ${step.label} are in a line; spread them around it.`, warnings, cadDiameter: step.diameter};
  }
  const h = dot(mean(centres), step.axis);
  const anchor = add(add(scale(u, res.cx), scale(v, res.cy)), scale(step.axis, h));
  const dDev = res.featureDiameter - step.diameter;
  if (Math.abs(dDev) > LENGTH_WARN_MM) warnings.push(`${step.label} measures \u00d8${res.featureDiameter.toFixed(3)} (CAD \u00d8${step.diameter.toFixed(3)}).`);
  if (touches.length >= 4 && res.maxError > LENGTH_WARN_MM) warnings.push(`${step.label} fit error ${res.maxError.toFixed(3)} mm.`);
  return {
    ok: true, anchor, diameter: res.featureDiameter, cadDiameter: step.diameter,
    ...(touches.length >= 4 ? {fitMaxErr: res.maxError} : {}), warnings,
  };
}

/** Fits one probing step from its touches (machine coordinates). */
export function fitProbeStep(step: ProbeStep, touches: Vec3[], tipDiaMm: number): StepFit {
  return step.kind == 'plane' ? fitPlane(step, touches, tipDiaMm / 2) : fitCircle(step, touches, tipDiaMm);
}

/** Solves the work origin in machine coordinates from the touches of every step ([R187]). */
export function solveProbedOrigin(plan: ProbePlan, touches: Vec3[][], tipDiaMm: number): ProbeResult {
  if (plan.error) return {ok: false, error: plan.error, fits: []};
  const fits = plan.steps.map((s, i) => fitProbeStep(s, touches[i] ?? [], tipDiaMm));
  const firstBad = fits.findIndex(f => !f.ok);
  if (firstBad >= 0) return {ok: false, error: fits[firstBad].error, fits};
  const anchors = plan.groups.map(g => {
    const pts = g.steps.map(i => fits[i].anchor!);
    if (g.combine == 'mid') return scale(add(pts[0], pts[1]), 0.5);
    if (g.combine == 'intersect') {
      const rows = g.steps.map(i => ({normal: fits[i].normal!, value: dot(fits[i].normal!, fits[i].anchor!)}));
      if (rows.length == 2) {
        const t = g.lineDir ?? unit(cross(rows[0].normal, rows[1].normal));
        rows.push({normal: t, value: dot(t, mean(pts))});
      }
      return solveRows(rows);
    }
    return pts[0];
  });
  if (anchors.some(a => !a)) return {ok: false, error: 'The measured faces do not meet in a line or point.', fits};
  const rows = plan.rows.map(row => {
    const g = plan.groups[row.group];
    return {normal: row.normal, value: dot(row.normal, sub(anchors[row.group]!, g.cadAnchor))};
  });
  const origin = solveRows(rows);
  if (!origin) return {ok: false, error: 'The origin constraints do not meet in a point.', fits};
  return {ok: true, origin, fits};
}

/** `G10 L20 P<n> X… Y… Z…` that puts the work origin at `origin` while the machine is at `machinePos`. */
export function originG10(wcs: string, origin: Vec3, machinePos: Vec3, fmt: (mm: number) => string): string {
  const p = Number(wcs.replace(/^G5/, '')) - 3;
  const v = sub(machinePos, origin);
  return `G10 L20 P${p} X${fmt(v[0])} Y${fmt(v[1])} Z${fmt(v[2])}`;
}
