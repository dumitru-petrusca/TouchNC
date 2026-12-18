/**
 * Pure 2D centering geometry (no DOM):
 *  - 2 points: exact midpoint & span (for 2-edge X/Y centering).
 *  - 3 points: exact circumcircle (centroid-shifted for numerical stability).
 *  - 4+ points: geometric least-squares circle fit (Kåsa algebraic seed + Gauss-Newton
 *    refinement minimizing true radial distances), returning per-point signed residuals,
 *    RMS/max error, worst outlier index, and angular arc coverage.
 */

export interface CenterPoint {
  x: number;
  y: number;
}

export type FeatureSide = 'id' | 'od';

export type CenterFitResult =
  | { kind: 'need-points'; count: number }
  | { kind: 'collinear'; count: number }
  | {
      kind: 'midpoint';
      cx: number;
      cy: number;
      span: number;
      featureSpan: number;
    }
  | {
      kind: 'circle';
      cx: number;
      cy: number;
      radius: number;
      featureDiameter: number;
      residuals: number[];
      rmsError: number;
      maxError: number;
      worstIndex: number;
      arcSpanDeg: number;
      narrowArc: boolean;
    };

/** Angular arc span (degrees) covered by points around `(cx, cy)`: `360 - maxGap`. */
function computeArcSpanDeg(points: CenterPoint[], cx: number, cy: number): number {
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

/** Applies probe/edge-finder tip diameter to a center-to-center distance or circle diameter. */
function applyTipDiameter(rawDiameter: number, probeDia: number, side: FeatureSide): number {
  const d = Math.max(0, probeDia);
  if (d == 0) return rawDiameter;
  return side == 'id' ? rawDiameter + d : Math.max(0, rawDiameter - d);
}

/**
 * Fits a midpoint (2 points), exact circumcircle (3 points), or geometric least-squares circle
 * (4+ points) to `points` in mm. `probeDia` (mm) adjusts only the reported feature diameter/span
 * (`+probeDia` for `id` bore, `-probeDia` for `od` boss); the center `(cx, cy)` is unaffected.
 */
export function fitCenter(
  points: readonly CenterPoint[],
  probeDia = 0,
  side: FeatureSide = 'id',
): CenterFitResult {
  const n = points.length;
  if (n < 2) {
    return { kind: 'need-points', count: n };
  }

  if (n == 2) {
    const [a, b] = points;
    const span = Math.hypot(b.x - a.x, b.y - a.y);
    return {
      kind: 'midpoint',
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
      span,
      featureSpan: applyTipDiameter(span, probeDia, side),
    };
  }

  // Shift to centroid to avoid catastrophic cancellation at large coordinates.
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
    return { kind: 'collinear', count: n };
  }

  let uc: number;
  let vc: number;
  let r: number;

  if (n == 3) {
    const det = 2 * (u[0] * (v[1] - v[2]) + u[1] * (v[2] - v[0]) + u[2] * (v[0] - v[1]));
    if (Math.abs(det) < 1e-6 * scaleSq) {
      return { kind: 'collinear', count: n };
    }
    const s0 = u[0] * u[0] + v[0] * v[0];
    const s1 = u[1] * u[1] + v[1] * v[1];
    const s2 = u[2] * u[2] + v[2] * v[2];
    uc = (s0 * (v[1] - v[2]) + s1 * (v[2] - v[0]) + s2 * (v[0] - v[1])) / det;
    vc = (s0 * (u[2] - u[1]) + s1 * (u[0] - u[2]) + s2 * (u[1] - u[0])) / det;
    r = Math.hypot(u[0] - uc, v[0] - vc);
  } else {
    // Kåsa algebraic circle fit as initial seed: solve [Suu Suv; Suv Svv] [uc; vc] = 0.5 [Suuu+Suvv; Svvv+Suuv]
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
      return { kind: 'collinear', count: n };
    }
    const rhs1 = 0.5 * (suuu + suvv);
    const rhs2 = 0.5 * (svvv + suuv);
    uc = (rhs1 * svv - rhs2 * suv) / det;
    vc = (suu * rhs2 - suv * rhs1) / det;
    r = Math.sqrt(Math.max(0, uc * uc + vc * vc + (suu + svv) / n));

    // Geometric Gauss-Newton refinement minimizing sum_i (hypot(u_i - uc, v_i - vc) - r)^2.
    for (let iter = 0; iter < 20; iter++) {
      // Normal equations for delta = [duc, dvc, dr] using Jacobian row [-cos, -sin, -1].
      // Eliminating dr via dr = mean(res) - mean(cos)*duc - mean(sin)*dvc leaves a 2x2 system.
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
    return { kind: 'collinear', count: n };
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
  const arcSpanDeg = computeArcSpanDeg(points as CenterPoint[], cx, cy);

  return {
    kind: 'circle',
    cx,
    cy,
    radius: r,
    featureDiameter: applyTipDiameter(2 * r, probeDia, side),
    residuals,
    rmsError,
    maxError,
    worstIndex,
    arcSpanDeg,
    narrowArc: arcSpanDeg < 90,
  };
}
