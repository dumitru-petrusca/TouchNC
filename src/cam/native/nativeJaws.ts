import type {CamHoldingPayload} from '../camHolding';
import {parseSweepCommands} from './nativeSweep';

/**
 * Vise keep-out check of native toolpaths ([R191]): a move enters the jaws when the tool (a
 * cylinder of the tool radius, from its tip upward) reaches below the jaw top while overlapping the
 * half-space outside a clamped face (within the jaw width when known).
 */

/** Clearance (mm) a move may come within the keep-out without being refused (touching is allowed). */
export const JAW_CLEARANCE_EPS_MM = 0.01;

export interface JawHit {
  x: number
  y: number
  z: number
}

/** `Toolpath enters the vise jaws in <setup>` ([M29]). */
export function jawsMessage(setupName: string): string {
  return `Toolpath enters the vise jaws in ${setupName}`;
}

type P3 = [number, number, number];

/** Narrows [t0, t1] to where a + b·t > 0; returns undefined when empty. */
function clip(range: [number, number], a: number, b: number): [number, number] | undefined {
  let [t0, t1] = range;
  if (Math.abs(b) < 1e-12) return a > 0 ? range : undefined;
  const r = -a / b;
  if (b > 0) t0 = Math.max(t0, r);
  else t1 = Math.min(t1, r);
  return t0 <= t1 ? [t0, t1] : undefined;
}

function segmentHit(p0: P3, p1: P3, radius: number, h: CamHoldingPayload): JawHit | undefined {
  const top = h.jawTopZ - JAW_CLEARANCE_EPS_MM;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  let base: [number, number] | undefined = clip([0, 1], top - p0[2], -dz);
  if (!base) return undefined;
  for (const j of h.jaws) {
    const [nx, ny] = j.normal;
    const rx = p0[0] - j.point[0], ry = p0[1] - j.point[1];
    let range = clip(base, nx * rx + ny * ry + radius - JAW_CLEARANCE_EPS_MM, nx * dx + ny * dy);
    if (range && j.halfWidthMm != undefined) {
      const tx = -ny, ty = nx;
      const s0 = tx * rx + ty * ry, ds = tx * dx + ty * dy;
      const lim = j.halfWidthMm + radius - JAW_CLEARANCE_EPS_MM;
      range = clip(range, lim - s0, -ds);
      if (range) range = clip(range, lim + s0, ds);
    }
    if (range) {
      const t = (range[0] + range[1]) / 2;
      return {x: p0[0] + dx * t, y: p0[1] + dy * t, z: p0[2] + dz * t};
    }
  }
  return undefined;
}

/**
 * The first point where a toolpath (absolute-mm body G-code: `G0`–`G3` with `I`/`J`, `G81`–`G83`)
 * cut with a tool of `toolRadius` enters the vise keep-out `h`, or undefined.
 */
export function jawCollision(lines: readonly string[], toolRadius: number, h: CamHoldingPayload): JawHit | undefined {
  const r = Number.isFinite(toolRadius) && toolRadius > 0 ? toolRadius : 0;
  let cur: P3 = [NaN, NaN, NaN];
  const test = (from: P3, to: P3): JawHit | undefined => {
    if (!to.every(Number.isFinite)) return undefined;
    const a: P3 = [0, 1, 2].map(i => Number.isFinite(from[i]) ? from[i] : to[i]) as P3;
    return segmentHit(a, to, r, h);
  };
  for (const c of parseSweepCommands(lines)) {
    const p = c.p;
    const end: P3 = [p.X ?? cur[0], p.Y ?? cur[1], p.Z ?? cur[2]];
    let hit: JawHit | undefined;
    if (c.g == 81 || c.g == 82 || c.g == 83) {
      const xy: P3 = [p.X ?? cur[0], p.Y ?? cur[1], cur[2]];
      const rPlane = p.R ?? cur[2];
      hit = test(cur, [xy[0], xy[1], Number.isFinite(cur[2]) ? cur[2] : rPlane])
          ?? test([xy[0], xy[1], rPlane], [xy[0], xy[1], p.Z ?? rPlane]);
      cur = [xy[0], xy[1], Number.isFinite(cur[2]) ? Math.max(cur[2], rPlane) : rPlane];
    } else if ((c.g == 2 || c.g == 3) && (p.I != undefined || p.J != undefined) && cur.every(Number.isFinite)) {
      const cx = cur[0] + (p.I ?? 0), cy = cur[1] + (p.J ?? 0);
      const rad = Math.hypot(cur[0] - cx, cur[1] - cy);
      const a0 = Math.atan2(cur[1] - cy, cur[0] - cx);
      let sweep = Math.atan2(end[1] - cy, end[0] - cx) - a0;
      if (c.g == 2) {
        if (sweep >= -1e-9) sweep -= 2 * Math.PI;
      } else if (sweep <= 1e-9) {
        sweep += 2 * Math.PI;
      }
      const n = Math.min(720, Math.max(4, Math.ceil(Math.abs(sweep) * rad / 0.2)));
      let prev: P3 = cur;
      for (let i = 1; i <= n && !hit; i++) {
        const t = i / n;
        const a = a0 + sweep * t;
        const q: P3 = i == n ? end : [cx + rad * Math.cos(a), cy + rad * Math.sin(a), cur[2] + (end[2] - cur[2]) * t];
        hit = test(prev, q);
        prev = q;
      }
      cur = end;
    } else {
      hit = test(cur, end);
      cur = end;
    }
    if (hit) return hit;
  }
  return undefined;
}
