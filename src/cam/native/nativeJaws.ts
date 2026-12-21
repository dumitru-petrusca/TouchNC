import type {HolderSegment} from '../../machine/toolHolders';
import type {CamChuckBody, CamHoldingPayload} from '../camHolding';
import {parseSweepCommands} from './nativeSweep';

/**
 * Workholding keep-out check of native toolpaths ([R191], [R208], [R262]): a move enters the
 * fixture when the tool (a cylinder of the tool radius, from its tip upward) or any segment of its
 * tool holder (above `tipZ + stickoutMm`) reaches below the jaw top while overlapping any jaw
 * volume (half-space for a vise, bounded radial block for a chuck), or reaches below `chuckBody.topZ`
 * while overlapping the cylindrical chuck body.
 */

/** Clearance (mm) a move may come within the keep-out without being refused (touching is allowed). */
export const JAW_CLEARANCE_EPS_MM = 0.01;

export interface JawHit {
  x: number
  y: number
  z: number
  /** Whether the cutter/shank (`'tool'`) or a tool holder segment (`'holder'`) entered the fixture. */
  kind: 'tool' | 'holder'
}

/** Optional tool holder (and wider shank) profile checked alongside the cutter ([R262]). */
export interface JawHolderProfile {
  /** Axial distance from tool tip to holder nose (mm, > 0). */
  stickoutMm: number
  /** Revolved holder segments ordered bottom-up from the holder nose. */
  segments: readonly HolderSegment[]
  /** Optional shank diameter (mm) above `fluteLengthMm` when wider than the cutter. */
  shankDiameterMm?: number
  /** Optional flute length (mm) where the shank starts. */
  fluteLengthMm?: number
}

/** `Toolpath enters the vise jaws in <setup>` ([M29]) or `Toolpath enters the chuck in <setup>` ([M57]). */
export function jawsMessage(setupName: string, fixtureKind?: 'vise' | 'chuck'): string {
  return fixtureKind == 'chuck'
    ? `Toolpath enters the chuck in ${setupName}`
    : `Toolpath enters the vise jaws in ${setupName}`;
}

/** `Tool holder enters the vise jaws in <setup>` ([M55]) or `Tool holder enters the chuck in <setup>` ([M58]). */
export function holderJawsMessage(setupName: string, fixtureKind?: 'vise' | 'chuck'): string {
  return fixtureKind == 'chuck'
    ? `Tool holder enters the chuck in ${setupName}`
    : `Tool holder enters the vise jaws in ${setupName}`;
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

/**
 * Checks whether a linear move `p0 -> p1` overlaps any jaw region over parameter range `base`
 * with effective horizontal radius `r0 + dr * t`.
 */
function jawOverlap(
  p0: P3,
  dx: number,
  dy: number,
  dz: number,
  base: [number, number],
  r0: number,
  dr: number,
  h: CamHoldingPayload,
  kind: JawHit['kind'],
): JawHit | undefined {
  for (const j of h.jaws) {
    const [nx, ny] = j.normal;
    const rx = p0[0] - j.point[0], ry = p0[1] - j.point[1];
    const u0 = nx * rx + ny * ry, du = nx * dx + ny * dy;
    let range = clip(base, u0 + r0 - JAW_CLEARANCE_EPS_MM, du + dr);
    if (range && j.outerDepthMm != undefined) {
      range = clip(range, j.outerDepthMm + r0 - JAW_CLEARANCE_EPS_MM - u0, dr - du);
    }
    if (range && j.halfWidthMm != undefined) {
      const tx = -ny, ty = nx;
      const s0 = tx * rx + ty * ry, ds = tx * dx + ty * dy;
      const lim0 = j.halfWidthMm + r0 - JAW_CLEARANCE_EPS_MM;
      range = clip(range, lim0 - s0, dr - ds);
      if (range) range = clip(range, lim0 + s0, dr + ds);
    }
    if (range) {
      const t = (range[0] + range[1]) / 2;
      return {x: p0[0] + dx * t, y: p0[1] + dy * t, z: p0[2] + dz * t, kind};
    }
  }
  return undefined;
}

/**
 * Checks whether a linear move `p0 -> p1` overlaps the cylindrical chuck body (`hypot(x-cx, y-cy) <
 * body.radius + r(t) - eps`) over parameter range `base` with effective radius `r(t) = r0 + dr * t`.
 */
function chuckBodyOverlap(
  p0: P3,
  dx: number,
  dy: number,
  dz: number,
  base: [number, number],
  r0: number,
  dr: number,
  body: CamChuckBody,
  kind: JawHit['kind'],
): JawHit | undefined {
  const rx = p0[0] - body.center[0];
  const ry = p0[1] - body.center[1];
  const R0 = body.radius + r0 - JAW_CLEARANCE_EPS_MM;
  const a = dx * dx + dy * dy - dr * dr;
  const b = 2 * (rx * dx + ry * dy - R0 * dr);
  const c = rx * rx + ry * ry - R0 * R0;
  const [t0, t1] = base;
  const evalAt = (t: number) => {
    const rad = R0 + dr * t;
    if (rad <= 0) return Infinity;
    return a * t * t + b * t + c;
  };
  let bestT = t0;
  let bestVal = evalAt(t0);
  const v1 = evalAt(t1);
  if (v1 < bestVal) {
    bestVal = v1;
    bestT = t1;
  }
  if (a > 1e-12) {
    const tStar = Math.max(t0, Math.min(t1, -b / (2 * a)));
    const vs = evalAt(tStar);
    if (vs < bestVal) {
      bestVal = vs;
      bestT = tStar;
    }
  }
  if (bestVal < 0) {
    return {x: p0[0] + dx * bestT, y: p0[1] + dy * bestT, z: p0[2] + dz * bestT, kind};
  }
  return undefined;
}

/** Precomputed axial segment `[h0, h1]` above the tool tip with bottom/top radii. */
interface CompiledHolderSeg {
  h0: number
  h1: number
  height: number
  r0: number
  r1: number
}

function compileHolderSegments(holder: JawHolderProfile | undefined): CompiledHolderSeg[] {
  if (!holder || !(holder.stickoutMm > 0) || !holder.segments || holder.segments.length == 0) return [];
  const out: CompiledHolderSeg[] = [];
  let h = holder.stickoutMm;
  for (const seg of holder.segments) {
    if (!(seg.heightMm > 0)) continue;
    out.push({
      h0: h,
      h1: h + seg.heightMm,
      height: seg.heightMm,
      r0: seg.bottomDiameterMm / 2,
      r1: seg.topDiameterMm / 2,
    });
    h += seg.heightMm;
  }
  return out;
}

function segmentToolHit(
  p0: P3,
  p1: P3,
  radius: number,
  shank: { h0: number, r: number } | undefined,
  h: CamHoldingPayload,
): JawHit | undefined {
  const top = h.jawTopZ - JAW_CLEARANCE_EPS_MM;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const base = clip([0, 1], top - p0[2], -dz);
  if (base) {
    const cutHit = jawOverlap(p0, dx, dy, dz, base, radius, 0, h, 'tool');
    if (cutHit) return cutHit;
    if (shank) {
      const shankBase = clip(base, top - shank.h0 - p0[2], -dz);
      if (shankBase) {
        const sHit = jawOverlap(p0, dx, dy, dz, shankBase, shank.r, 0, h, 'tool');
        if (sHit) return sHit;
      }
    }
  }
  if (h.chuckBody) {
    const bodyTop = h.chuckBody.topZ - JAW_CLEARANCE_EPS_MM;
    const bodyBase = clip([0, 1], bodyTop - p0[2], -dz);
    if (bodyBase) {
      const bHit = chuckBodyOverlap(p0, dx, dy, dz, bodyBase, radius, 0, h.chuckBody, 'tool');
      if (bHit) return bHit;
      if (shank) {
        const shankBodyBase = clip(bodyBase, bodyTop - shank.h0 - p0[2], -dz);
        if (shankBodyBase) {
          const sbHit = chuckBodyOverlap(p0, dx, dy, dz, shankBodyBase, shank.r, 0, h.chuckBody, 'tool');
          if (sbHit) return sbHit;
        }
      }
    }
  }
  return undefined;
}

/**
 * Checks every holder frustum segment `[h0, h1]` along `p0 -> p1` against a single horizontal ceiling
 * `top`: calls `check(base, rAt0, dr)` for the exact widest cross-section below `top`.
 */
function checkHolderSegmentsAgainstTop(
  p0: P3,
  dx: number,
  dy: number,
  dz: number,
  zMin: number,
  top: number,
  segs: readonly CompiledHolderSeg[],
  check: (base: [number, number], r0: number, dr: number) => JawHit | undefined,
): JawHit | undefined {
  if (segs.length == 0 || zMin + segs[0].h0 >= top) return undefined;
  for (const s of segs) {
    if (zMin + s.h0 >= top) break;
    const base = clip([0, 1], top - s.h0 - p0[2], -dz);
    if (!base) continue;
    if (s.r1 <= s.r0 + 1e-9) {
      const hit = check(base, s.r0, 0);
      if (hit) return hit;
      continue;
    }
    const fullBase = clip(base, top - s.h1 - p0[2] + 1e-9, -dz);
    if (fullBase) {
      const hit = check(fullBase, s.r1, 0);
      if (hit) return hit;
    }
    const straddleBase = clip(base, (p0[2] + s.h1) - top + 1e-9, dz);
    if (straddleBase) {
      const k = (s.r1 - s.r0) / s.height;
      const rAt0 = s.r0 + k * (top - s.h0 - p0[2]);
      const dr = -k * dz;
      const hit = check(straddleBase, rAt0, dr);
      if (hit) return hit;
    }
  }
  return undefined;
}

function segmentHolderHit(
  p0: P3,
  p1: P3,
  segs: readonly CompiledHolderSeg[],
  h: CamHoldingPayload,
): JawHit | undefined {
  if (segs.length == 0) return undefined;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const zMin = Math.min(p0[2], p1[2]);
  const jawTop = h.jawTopZ - JAW_CLEARANCE_EPS_MM;
  const jHit = checkHolderSegmentsAgainstTop(
    p0, dx, dy, dz, zMin, jawTop, segs,
    (base, r0, dr) => jawOverlap(p0, dx, dy, dz, base, r0, dr, h, 'holder'),
  );
  if (jHit) return jHit;
  if (h.chuckBody) {
    const body = h.chuckBody;
    const bodyTop = body.topZ - JAW_CLEARANCE_EPS_MM;
    const bHit = checkHolderSegmentsAgainstTop(
      p0, dx, dy, dz, zMin, bodyTop, segs,
      (base, r0, dr) => chuckBodyOverlap(p0, dx, dy, dz, base, r0, dr, body, 'holder'),
    );
    if (bHit) return bHit;
  }
  return undefined;
}

/**
 * The first point where a toolpath (absolute-mm body G-code: `G0`–`G3` with `I`/`J`, `G81`–`G83`)
 * cut with a tool of `toolRadius` (and optional `holder` profile, [R262]) enters the fixture
 * keep-out `h`, or undefined. Any cutter/shank hit (`kind: 'tool'`) takes precedence over a holder
 * hit (`kind: 'holder'`).
 */
export function jawCollision(
  lines: readonly string[],
  toolRadius: number,
  h: CamHoldingPayload,
  holder?: JawHolderProfile,
): JawHit | undefined {
  const r = Number.isFinite(toolRadius) && toolRadius > 0 ? toolRadius : 0;
  const shank = holder?.shankDiameterMm && holder.fluteLengthMm && holder.shankDiameterMm / 2 > r + 1e-6
    ? {h0: holder.fluteLengthMm, r: holder.shankDiameterMm / 2}
    : undefined;
  const holderSegs = compileHolderSegments(holder);
  let cur: P3 = [NaN, NaN, NaN];
  let firstHolderHit: JawHit | undefined;
  const test = (from: P3, to: P3): JawHit | undefined => {
    if (!to.every(Number.isFinite)) return undefined;
    const a: P3 = [0, 1, 2].map(i => Number.isFinite(from[i]) ? from[i] : to[i]) as P3;
    const toolHit = segmentToolHit(a, to, r, shank, h);
    if (toolHit) return toolHit;
    if (!firstHolderHit && holderSegs.length > 0) {
      firstHolderHit = segmentHolderHit(a, to, holderSegs, h);
    }
    return undefined;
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
  return firstHolderHit;
}
