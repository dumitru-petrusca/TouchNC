/**
 * Pure 2D measurement geometry (no DOM) supporting 8 modes:
 *  - Centers:
 *    - `id` (Bore): 3+ points -> circumcircle (3) or geometric least-squares circle (4+);
 *      bore wall sits outside probe centers (`wallRadius = centerRadius + tipR`).
 *    - `od` (Boss): 3+ points -> circle fit; boss wall sits inside probe centers
 *      (`wallRadius = max(0, centerRadius - tipR)`).
 *    - `inside` (Inner walls / pocket): 2 points -> opposing parallel planes along the dominant
 *      axis (`wallLo = lo - tipR`, `wallHi = hi + tipR`); 4 points (perpendicular second pair)
 *      -> rectangular pocket bounded by 4 inner walls with both X and Y centers.
 *    - `outside` (Outer walls / block): 2 points -> solid slab between two outer planes
 *      (`wallLo = lo + tipR`, `wallHi = hi - tipR`); 4 points -> solid rectangular block.
 *  - Edges (1+ points; 2+ points average the edge and report parallelism spread):
 *    - `edge-x+`: probe moves +X into wall (material on +X side) -> `edge = mean(x) + tipR`.
 *    - `edge-x-`: probe moves -X into wall (material on -X side) -> `edge = mean(x) - tipR`.
 *    - `edge-y+`: probe moves +Y into wall (material on +Y side) -> `edge = mean(y) + tipR`.
 *    - `edge-y-`: probe moves -Y into wall (material on -Y side) -> `edge = mean(y) - tipR`.
 */

export interface CenterPoint {
  x: number;
  y: number;
}

export type EdgeMode = 'edge-x+' | 'edge-x-' | 'edge-y+' | 'edge-y-';
export type CenterMode = 'id' | 'od' | 'inside' | 'outside' | EdgeMode;
export type PlaneAxis = 'x' | 'y';

/** Default edge-finder / probe tip diameter: 0.100" = 2.54 mm. */
export const DEFAULT_TIP_DIA_MM = 2.54;

export function isEdgeMode(mode: CenterMode): mode is EdgeMode {
  return mode == 'edge-x+' || mode == 'edge-x-' || mode == 'edge-y+' || mode == 'edge-y-';
}

export interface PlanePairFit {
  axis: PlaneAxis;
  center: number;
  wallLo: number;
  wallHi: number;
  span: number;
  featureWidth: number;
  tipTooLarge: boolean;
}

export type CenterFitResult =
  | { kind: 'need-points'; mode: CenterMode; count: number; needed: number }
  | { kind: 'collinear'; mode: 'id' | 'od'; count: number }
  | {
      kind: 'circle';
      mode: 'id' | 'od';
      cx: number;
      cy: number;
      centerRadius: number;
      wallRadius: number;
      featureDiameter: number;
      tipTooLarge: boolean;
      residuals: number[];
      rmsError: number;
      maxError: number;
      worstIndex: number;
      arcSpanDeg: number;
      narrowArc: boolean;
    }
  | {
      kind: 'planes';
      mode: 'inside' | 'outside';
      pair: PlanePairFit;
      warning?: 'same-axis';
    }
  | {
      kind: 'rect';
      mode: 'inside' | 'outside';
      cx: number;
      cy: number;
      xMin: number;
      xMax: number;
      yMin: number;
      yMax: number;
      widthX: number;
      widthY: number;
      tipTooLarge: boolean;
    }
  | {
      kind: 'edge';
      mode: EdgeMode;
      axis: PlaneAxis;
      /** +1 when material sits on the positive side of the edge, -1 when on the negative side. */
      materialSign: 1 | -1;
      /** Edge coordinate along `axis` (probe touch average offset by `materialSign * tipR`). */
      position: number;
      /** Total peak-to-peak spread along `axis` when 2+ points are recorded (0 for 1 point). */
      spread: number;
      /** Signed per-point deviation from the mean edge coordinate along `axis`. */
      residuals: number[];
    };

/** Angular arc span (degrees) covered by points around `(cx, cy)`: `360 - maxGap`. */
function computeArcSpanDeg(points: readonly CenterPoint[], cx: number, cy: number): number {
  if (points.length < 2) return 0;
  const angles = points
    .map(p => Math.atan2(p.y - cy, p.x - cx))
    .sort((a, b) => a - b);
  let maxGap = 0;
  for (let i = 0; i < angles.length; i++) {
    const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI;
    const gap = next - angles[i];
    if (gap > maxGap) maxGap = gap;
  }
  return Math.max(0, Math.min(360, (2 * Math.PI - maxGap) * (180 / Math.PI)));
}

function fitEdgeMode(
  points: readonly CenterPoint[],
  probeDia: number,
  mode: EdgeMode,
): CenterFitResult {
  if (points.length < 1) {
    return { kind: 'need-points', mode, count: 0, needed: 1 };
  }
  const axis: PlaneAxis = mode == 'edge-x+' || mode == 'edge-x-' ? 'x' : 'y';
  const materialSign: 1 | -1 = mode == 'edge-x+' || mode == 'edge-y+' ? 1 : -1;
  const coords = points.map(p => (axis == 'x' ? p.x : p.y));
  const mean = coords.reduce((a, b) => a + b, 0) / coords.length;
  const min = Math.min(...coords);
  const max = Math.max(...coords);
  const tipR = Math.max(0, probeDia) / 2;
  return {
    kind: 'edge',
    mode,
    axis,
    materialSign,
    position: mean + materialSign * tipR,
    spread: max - min,
    residuals: coords.map(c => c - mean),
  };
}

function fitPlanePair(a: CenterPoint, b: CenterPoint, probeDia: number, mode: 'inside' | 'outside'): PlanePairFit {
  const dx = Math.abs(b.x - a.x);
  const dy = Math.abs(b.y - a.y);
  const axis: PlaneAxis = dx >= dy ? 'x' : 'y';
  const v0 = axis == 'x' ? a.x : a.y;
  const v1 = axis == 'x' ? b.x : b.y;
  const lo = Math.min(v0, v1);
  const hi = Math.max(v0, v1);
  const span = hi - lo;
  const tipR = Math.max(0, probeDia) / 2;
  const wallLo = mode == 'inside' ? lo - tipR : lo + tipR;
  const wallHi = mode == 'inside' ? hi + tipR : hi - tipR;
  const tipTooLarge = mode == 'outside' && probeDia > 0 && wallHi < wallLo;
  return {
    axis,
    center: (lo + hi) / 2,
    wallLo: tipTooLarge ? (lo + hi) / 2 : wallLo,
    wallHi: tipTooLarge ? (lo + hi) / 2 : wallHi,
    span,
    featureWidth: Math.max(0, wallHi - wallLo),
    tipTooLarge,
  };
}

function fitPlanesMode(
  points: readonly CenterPoint[],
  probeDia: number,
  mode: 'inside' | 'outside',
): CenterFitResult {
  if (points.length < 2) {
    return { kind: 'need-points', mode, count: points.length, needed: 2 };
  }
  const pair1 = fitPlanePair(points[0], points[1], probeDia, mode);
  if (points.length < 4) {
    return { kind: 'planes', mode, pair: pair1 };
  }
  const pair2 = fitPlanePair(points[2], points[3], probeDia, mode);
  if (pair2.axis == pair1.axis) {
    return { kind: 'planes', mode, pair: pair1, warning: 'same-axis' };
  }
  const px = pair1.axis == 'x' ? pair1 : pair2;
  const py = pair1.axis == 'y' ? pair1 : pair2;
  return {
    kind: 'rect',
    mode,
    cx: px.center,
    cy: py.center,
    xMin: px.wallLo,
    xMax: px.wallHi,
    yMin: py.wallLo,
    yMax: py.wallHi,
    widthX: px.featureWidth,
    widthY: py.featureWidth,
    tipTooLarge: px.tipTooLarge || py.tipTooLarge,
  };
}

function fitCircleMode(
  points: readonly CenterPoint[],
  probeDia: number,
  mode: 'id' | 'od',
): CenterFitResult {
  const n = points.length;
  if (n < 3) {
    return { kind: 'need-points', mode, count: n, needed: 3 };
  }

  let mx = 0, my = 0;
  for (const p of points) {
    mx += p.x;
    my += p.y;
  }
  mx /= n;
  my /= n;
  const u = points.map(p => p.x - mx);
  const v = points.map(p => p.y - my);

  let scaleSq = 0;
  for (let i = 0; i < n; i++) {
    scaleSq = Math.max(scaleSq, u[i] * u[i] + v[i] * v[i]);
  }
  if (scaleSq < 1e-12) {
    return { kind: 'collinear', mode, count: n };
  }

  let uc: number;
  let vc: number;
  let r: number;

  if (n == 3) {
    const det = 2 * (u[0] * (v[1] - v[2]) + u[1] * (v[2] - v[0]) + u[2] * (v[0] - v[1]));
    if (Math.abs(det) < 1e-6 * scaleSq) {
      return { kind: 'collinear', mode, count: n };
    }
    const s0 = u[0] * u[0] + v[0] * v[0];
    const s1 = u[1] * u[1] + v[1] * v[1];
    const s2 = u[2] * u[2] + v[2] * v[2];
    uc = (s0 * (v[1] - v[2]) + s1 * (v[2] - v[0]) + s2 * (v[0] - v[1])) / det;
    vc = (s0 * (u[2] - u[1]) + s1 * (u[0] - u[2]) + s2 * (u[1] - u[0])) / det;
    r = Math.hypot(u[0] - uc, v[0] - vc);
  } else {
    let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, suuv = 0;
    for (let i = 0; i < n; i++) {
      const ui = u[i], vi = v[i];
      const ui2 = ui * ui, vi2 = vi * vi;
      suu += ui2;
      svv += vi2;
      suv += ui * vi;
      suuu += ui2 * ui;
      svvv += vi2 * vi;
      suvv += ui * vi2;
      suuv += ui2 * vi;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) < 1e-8 * (suu + svv) * (suu + svv)) {
      return { kind: 'collinear', mode, count: n };
    }
    const rhs1 = 0.5 * (suuu + suvv);
    const rhs2 = 0.5 * (svvv + suuv);
    uc = (rhs1 * svv - rhs2 * suv) / det;
    vc = (suu * rhs2 - suv * rhs1) / det;
    r = Math.sqrt(Math.max(0, uc * uc + vc * vc + (suu + svv) / n));

    for (let iter = 0; iter < 20; iter++) {
      let g00 = 0, g01 = 0, g11 = 0, b0 = 0, b1 = 0;
      let sumC = 0, sumS = 0, sumRes = 0;
      const cs = new Float64Array(n);
      const ss = new Float64Array(n);
      const rs = new Float64Array(n);
      let ok = true;
      for (let i = 0; i < n; i++) {
        const dx = u[i] - uc, dy = v[i] - vc;
        const dist = Math.hypot(dx, dy);
        if (dist < 1e-12) {
          ok = false;
          break;
        }
        const c = dx / dist, s = dy / dist;
        const res = dist - r;
        cs[i] = c;
        ss[i] = s;
        rs[i] = res;
        sumC += c;
        sumS += s;
        sumRes += res;
      }
      if (!ok) break;
      const meanC = sumC / n, meanS = sumS / n, meanRes = sumRes / n;
      for (let i = 0; i < n; i++) {
        const dc = cs[i] - meanC;
        const ds = ss[i] - meanS;
        const dr = rs[i] - meanRes;
        g00 += dc * dc;
        g01 += dc * ds;
        g11 += ds * ds;
        b0 += dc * dr;
        b1 += ds * dr;
      }
      const gdet = g00 * g11 - g01 * g01;
      if (Math.abs(gdet) < 1e-12) break;
      const duc = (b0 * g11 - b1 * g01) / gdet;
      const dvc = (g00 * b1 - g01 * b0) / gdet;
      const dr = meanRes - meanC * duc - meanS * dvc;
      uc += duc;
      vc += dvc;
      r = Math.max(0, r + dr);
      if (Math.hypot(duc, dvc) < 1e-10 && Math.abs(dr) < 1e-10) {
        break;
      }
    }
  }

  if (!Number.isFinite(uc) || !Number.isFinite(vc) || !Number.isFinite(r) || r <= 0 || r > 1e6) {
    return { kind: 'collinear', mode, count: n };
  }

  const cx = mx + uc;
  const cy = my + vc;
  const residuals: number[] = [];
  let sumSq = 0;
  let maxError = 0;
  let worstIndex = 0;
  for (let i = 0; i < n; i++) {
    const err = Math.hypot(points[i].x - cx, points[i].y - cy) - r;
    residuals.push(err);
    sumSq += err * err;
    const absErr = Math.abs(err);
    if (absErr > maxError) {
      maxError = absErr;
      worstIndex = i;
    }
  }
  const rmsError = Math.sqrt(sumSq / n);
  const arcSpanDeg = computeArcSpanDeg(points, cx, cy);
  const tipR = Math.max(0, probeDia) / 2;
  const tipTooLarge = mode == 'od' && tipR > 0 && tipR >= r;
  const wallRadius = mode == 'id' ? r + tipR : Math.max(0, r - tipR);

  return {
    kind: 'circle',
    mode,
    cx,
    cy,
    centerRadius: r,
    wallRadius,
    featureDiameter: 2 * wallRadius,
    tipTooLarge,
    residuals,
    rmsError,
    maxError,
    worstIndex,
    arcSpanDeg,
    narrowArc: arcSpanDeg < 90,
  };
}

/** Fits the active measurement mode (`id`, `od`, `inside`, `outside`, or `edge-x+/x-/y+/y-`) to `points` in mm. */
export function fitCenter(
  points: readonly CenterPoint[],
  probeDia = DEFAULT_TIP_DIA_MM,
  mode: CenterMode = 'id',
): CenterFitResult {
  if (isEdgeMode(mode)) {
    return fitEdgeMode(points, probeDia, mode);
  }
  if (mode == 'inside' || mode == 'outside') {
    return fitPlanesMode(points, probeDia, mode);
  }
  return fitCircleMode(points, probeDia, mode);
}
