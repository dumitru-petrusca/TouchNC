import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import {holderMaxDiameter, HolderSegment} from '../../machine/toolHolders';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {loadManifold, Poly2, polyArea, toWorkPoint} from './nativeCamCommon';
import type {NativeVerifyOp, SweptBand} from './nativeVerifyTypes';

/**
 * Native swept-volume model of a generated toolpath ([R124], [R126]): toolpath pieces, collinear
 * merging, Z level clustering, cutter profile slices, stadium / arc bands, the cap-slice new-area
 * logic and band edges. Per Z level and cutter-profile
 * slice, the moves' 2D Minkowski sum with the cutter radius shrunk by the op tolerance is unioned
 * with Clipper2 (manifold `CrossSection`) and kept as a prism (`SweptBand`) over the slice's Z range.
 * All coordinates are work coordinates in mm.
 */

// ------------------------------------------------------------------ Constants

/** Default verification tolerance (mm). */
export const GOUGE_TOL = 0.02;
/** Ramps/helices are split into pieces of at most this Z drop (mm). */
export const GOUGE_Z_BIN = 0.25;
/** Inscribed-polygon chord error for cutter circles and arcs (mm). */
export const GOUGE_SAGITTA = 0.004;
/** Bands are kept this far beyond the part bounds so outside leftover can verify outer walls (mm). */
export const LEFTOVER_RAY_MAX = 20.0;
/** Faces of a slice region at most this large (mm²) are dropped. */
export const SWEEP_MIN_FACE_AREA = 1e-3;

const CONE_SLICE_MM = 0.1;
const CONE_MAX_SLICES = 40;
const CONE_FINE_SLICE_MM = 0.02;
const CONE_FINE_MAX_SLICES = 100;
const UNION_CHUNK = 16;

/** Default included tip angle per tool type. */
const DEFAULT_TIP_ANGLE: { [type: string]: number } = {CHAMFER: 90, SPOT_DRILL: 90, COUNTER: 90, CENTER: 90, DRILL: 118};
const POINTED_TYPES: ReadonlySet<string> = new Set(['DRILL', 'CENTER', 'CHAMFER', 'V', 'SPOT_DRILL', 'COUNTER']);

// ------------------------------------------------------------------ Types

/** A move of the toolpath as a 2D piece at its lowest Z. */
export type SweepPiece =
  | { kind: 'line', z: number, x0: number, y0: number, x1: number, y1: number, flat: boolean }
  | { kind: 'arc', z: number, cx: number, cy: number, ra: number, a0: number, sweep: number, flat: boolean };

/** Pure vertical move of a Woodruff cutter: swept as one disc corridor plus the shank above. */
export interface VerticalCorridor {
  x: number
  y: number
  zLo: number
  zHi: number
}

/** Structured, normalized tool spec. */
export interface SweepTool {
  type: string
  diameterMm: number
  fluteLengthMm?: number
  shankDiameterMm?: number
  cornerRadiusMm?: number
  tipAngleDeg?: number
  stickoutMm?: number
  holderSegments?: readonly HolderSegment[]
}

/** Cutter profile slice `[h0, h1, radius]` above the tip (radius is the smallest in the slice). */
export type ProfileSlice = [number, number, number];

export interface PartBounds {
  xMin: number
  yMin: number
  zMin: number
  xMax: number
  yMax: number
  zMax: number
}

/** Shared state of one sweep run (`GougeState`): the part bounds, stock top and cap height. */
export interface SweepContext {
  wasm: ManifoldToplevel
  bb: PartBounds
  stockTop: number
  /** `max(stockTop, part ZMax) + 1`: cap-reaching slices extend up to here. */
  zCap: number
  /** Called before every slice; throw to abort (time budget). */
  checkBudget?: () => void
  /** Awaited between slices so long sweeps keep the renderer responsive. */
  yieldNow?: () => Promise<void>
}

/**
 * One cutter slice of an op handed to `onSlice` (in band order): its new XY region (faces larger
 * than `SWEEP_MIN_FACE_AREA`, pinholes kept) over `[z0, z1]`. `region` is owned by the sweep and
 * deleted right after the callback returns.
 */
export interface SweepSlice {
  region: CrossSection
  z0: number
  z1: number
  rEff: number
  tol: number
  /** Pieces of the level that made the region; a single point piece for corridors. */
  pieces: SweepPiece[]
  /** The band recorded for this slice (null when every ring was dropped or for holder slices). */
  band: SweptBand | null
  kind: 'level' | 'corridor' | 'holder'
}

// ------------------------------------------------------------------ Tools & tolerance

/** The op's verification tolerance in mm ([R126]): `toleranceMm` if 0 < t ≤ 5. */
export function opTolerance(op: Pick<CamGenerateOpPayload, 'toleranceMm'>): number {
  const t = Number(op.toleranceMm);
  return op.toleranceMm != undefined && isFinite(t) && t > 0 && t <= 5 ? t : GOUGE_TOL;
}

/** Normalizes a request tool (upper-case type, default tip angles, resolved holder segments). */
export function normalizeSweepTool(t: CamGenerateToolPayload): SweepTool {
  const type = String(t.type || 'FLAT').toUpperCase();
  const num = (v: unknown): number | undefined => (v == undefined || !isFinite(Number(v)) ? undefined : Number(v));
  // The caller resolves holderId against the editable library ([R286]); an unresolved ID is no holder.
  const holderSegments = t.holderSegments && t.holderSegments.length > 0 ? t.holderSegments : undefined;
  const stickoutMm = num(t.stickoutMm);
  return {
    type,
    diameterMm: Number(t.diameterMm),
    fluteLengthMm: num(t.fluteLengthMm),
    shankDiameterMm: num(t.shankDiameterMm),
    cornerRadiusMm: num(t.cornerRadiusMm),
    tipAngleDeg: num(t.tipAngleDeg) ?? DEFAULT_TIP_ANGLE[type],
    ...(stickoutMm && stickoutMm > 0 ? {stickoutMm} : {}),
    ...(holderSegments && holderSegments.length > 0 ? {holderSegments} : {}),
  };
}

/**
 * Revolved holder profile slices `[h0, h1, radius]` above the tool tip, starting at `stickoutMm`
 * up to `maxHeight` (mm above tip, [R262]). Cylindrical segments emit 1 slice; tapered segments
 * emit 2–8 stepped slices at midpoint radius covering the portion within `maxHeight`.
 */
export function holderProfileSlices(
  stickoutMm: number,
  segments: readonly HolderSegment[],
  maxHeight: number,
): ProfileSlice[] {
  if (!(stickoutMm > 0) || segments.length == 0 || maxHeight <= stickoutMm + 1e-6) return [];
  const out: ProfileSlice[] = [];
  let h = stickoutMm;
  for (const seg of segments) {
    if (h >= maxHeight - 1e-6) break;
    const segH = seg.heightMm;
    if (!(segH > 0)) continue;
    const h0 = h;
    const h1 = h + segH;
    const effH1 = Math.min(h1, maxHeight);
    h = h1;
    if (effH1 <= h0 + 1e-6) continue;
    const r0 = seg.bottomDiameterMm / 2;
    const r1 = seg.topDiameterMm / 2;
    if (Math.abs(r1 - r0) < 1e-6) {
      out.push([h0, effH1, r0]);
    } else {
      const rAt = (hh: number) => r0 + (r1 - r0) * ((hh - h0) / segH);
      const dr = Math.abs(rAt(effH1) - r0);
      const k = Math.max(2, Math.min(8, Math.ceil(dr / 0.5)));
      for (let i = 0; i < k; i++) {
        const sh0 = h0 + (effH1 - h0) * i / k;
        const sh1 = h0 + (effH1 - h0) * (i + 1) / k;
        out.push([sh0, sh1, rAt((sh0 + sh1) / 2)]);
      }
    }
  }
  return out;
}

/** Cutter profile as `[h0, h1, radius]` slices above the tip. */
export function toolProfile(tool: SweepTool, height: number, fineH?: number): ProfileSlice[] {
  const r = tool.diameterMm / 2;
  const type = tool.type;
  const fl = tool.fluteLengthMm;
  const cr = tool.cornerRadiusMm;
  const shankR = tool.shankDiameterMm ? tool.shankDiameterMm / 2 : undefined;
  const slices: ProfileSlice[] = [];
  if (type == 'WOODRUFF') {
    const thick = fl ? fl : 1.0;
    slices.push([0, thick, r]);
    slices.push([thick, height, shankR ? shankR : Math.min(r, 8.0) / 2]);
    return slices.filter(s => s[1] > s[0] + 1e-9);
  }
  let tipTop = 0;
  if (type == 'BALL' || (type == 'BULL' && cr)) {
    const c = type == 'BALL' ? r : Math.min(cr!, r);
    const k = 4;
    for (let i = 0; i < k; i++) {
      const h0 = c * i / k, h1 = c * (i + 1) / k;
      slices.push([h0, h1, (r - c) + Math.sqrt(Math.max(0, c * c - (c - h0) * (c - h0)))]);
    }
    tipTop = c;
  } else if (POINTED_TYPES.has(type) && tool.tipAngleDeg) {
    const half = (tool.tipAngleDeg / 2) * Math.PI / 180;
    const tanH = Math.tan(half);
    const coneH = r / Math.max(tanH, 1e-6);
    // slices of at most CONE_SLICE_MM, and CONE_FINE_SLICE_MM within the chamfer's own depth ([R131])
    const hs: number[] = [];
    let start = 0;
    if (fineH && fineH > 0) {
      start = Math.min(fineH, coneH);
      const nF = Math.max(1, Math.min(CONE_FINE_MAX_SLICES, Math.ceil(start / CONE_FINE_SLICE_MM)));
      for (let i = 0; i < nF; i++) hs.push(start * i / nF);
    }
    const rest = coneH - start;
    if (rest > 1e-9) {
      const k = Math.max(hs.length ? 1 : 4, Math.min(CONE_MAX_SLICES, Math.ceil(rest / CONE_SLICE_MM)));
      for (let i = 0; i < k; i++) hs.push(start + rest * i / k);
    }
    hs.push(coneH);
    for (let i = 0; i + 1 < hs.length; i++) slices.push([hs[i], hs[i + 1], hs[i] * tanH]);
    tipTop = coneH;
  }
  const fluteTop = fl ? Math.max(tipTop, fl) : height;
  slices.push([tipTop, Math.min(fluteTop, height), r]);
  if (fluteTop < height) slices.push([fluteTop, height, shankR ? shankR : r]);
  // merge neighbours with the same radius
  const merged: ProfileSlice[] = [];
  for (const s of slices) {
    if (s[1] <= s[0] + 1e-9) continue;
    const last = merged[merged.length - 1];
    if (last && Math.abs(last[2] - s[2]) < 1e-9 && Math.abs(last[1] - s[0]) < 1e-9) {
      merged[merged.length - 1] = [last[0], s[1], s[2]];
    } else {
      merged.push(s);
    }
  }
  return merged;
}

// ------------------------------------------------------------------ G-code → pieces

/** One motion command of the op body. */
export interface SweepCommand {
  g: 0 | 1 | 2 | 3 | 81 | 82 | 83
  p: { [word: string]: number }
}

/** Parses absolute-mm body G-code (`G0`–`G3` with `I`/`J`, modal motion, `G81`–`G83`). */
export function parseSweepCommands(lines: readonly string[]): SweepCommand[] {
  const out: SweepCommand[] = [];
  let modal: SweepCommand['g'] | -1 = -1;
  const wordRe = /([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g;
  for (const raw of lines) {
    const s = String(raw).replace(/\([^)]*\)/g, ' ').replace(/;.*$/, '').toUpperCase();
    if (!s.trim()) continue;
    let motion: SweepCommand['g'] | -1 = -1;
    let cancel = false;
    const p: { [word: string]: number } = {};
    let m: RegExpExecArray | null;
    wordRe.lastIndex = 0;
    while ((m = wordRe.exec(s)) !== null) {
      const letter = m[1];
      const val = Number(m[2]);
      if (letter == 'G') {
        if (val == 0 || val == 1 || val == 2 || val == 3 || val == 81 || val == 82 || val == 83) {
          motion = val as SweepCommand['g'];
        } else if (val == 80) {
          cancel = true;
        }
      } else if (letter != 'N' && letter != 'M' && letter != 'T' && letter != 'S') {
        p[letter] = val;
      }
    }
    if (cancel && motion == -1) modal = -1;
    if (motion != -1) modal = motion;
    const hasAxis = p.X != undefined || p.Y != undefined || p.Z != undefined;
    if (motion == -1 && (!hasAxis || modal == -1)) continue;
    const g = motion != -1 ? motion : modal;
    if (g == -1) continue;
    if (!hasAxis && g < 81) continue;  // e.g. a lone `G1 F300`
    out.push({g, p});
  }
  return out;
}

/**
 * Moves as 2D pieces at their lowest Z: rapid fixups (diagonal retracts split),
 * ramps/helices split every `GOUGE_Z_BIN`, pure vertical moves collapsed to one point piece at their
 * lowest Z (`collapseVertical`, all cutters but Woodruff) or appended to `corridors` (Woodruff).
 */
export function toolpathPieces(
  cmds: readonly SweepCommand[],
  stockTop: number,
  collapseVertical: boolean,
  corridors: VerticalCorridor[] | null,
): SweepPiece[] {
  const pieces: SweepPiece[] = [];
  let pos: [number, number, number] | null = null;
  for (const c of cmds) {
    const p = c.p;
    if (c.g == 81 || c.g == 82 || c.g == 83) {
      const cur: [number, number, number] | null = pos;
      const x: number = p.X ?? (cur ? cur[0] : 0);
      const y: number = p.Y ?? (cur ? cur[1] : 0);
      const rz: number = p.R ?? (cur ? cur[2] : stockTop + 3.0);
      const zBot: number = p.Z ?? rz;
      if (corridors) {
        if (Math.abs(rz - zBot) > 1e-9) corridors.push({x, y, zLo: Math.min(rz, zBot), zHi: Math.max(rz, zBot)});
      } else {
        pieces.push({kind: 'line', z: Math.min(rz, zBot), x0: x, y0: y, x1: x, y1: y, flat: true});
      }
      pos = [x, y, rz];
      continue;
    }
    if (pos == null) {
      pos = [p.X ?? 0, p.Y ?? 0, p.Z ?? 1e9];
      continue;
    }
    const nxt: [number, number, number] = [p.X ?? pos[0], p.Y ?? pos[1], p.Z ?? pos[2]];
    if (c.g == 0) {
      const sameXY = Math.abs(nxt[0] - pos[0]) < 1e-9 && Math.abs(nxt[1] - pos[1]) < 1e-9;
      if (!sameXY && nxt[2] >= stockTop - 1e-6 && pos[2] < stockTop - 1e-6) {
        if (corridors) corridors.push({x: pos[0], y: pos[1], zLo: pos[2], zHi: nxt[2]});
        pos = [pos[0], pos[1], nxt[2]];  // retract straight up first (safety fixup)
      }
    }
    if ((c.g == 2 || c.g == 3) && (p.I != undefined || p.J != undefined)) {
      const cx = pos[0] + (p.I ?? 0), cy = pos[1] + (p.J ?? 0);
      const ra = Math.hypot(pos[0] - cx, pos[1] - cy);
      const a0 = Math.atan2(pos[1] - cy, pos[0] - cx);
      const a1 = Math.atan2(nxt[1] - cy, nxt[0] - cx);
      const ccw = c.g == 3;
      let sweep = a1 - a0;
      if (ccw && sweep <= 1e-9) sweep += 2 * Math.PI;
      else if (!ccw && sweep >= -1e-9) sweep -= 2 * Math.PI;
      const dz = nxt[2] - pos[2];
      const n = Math.max(1, Math.ceil(Math.abs(dz) / GOUGE_Z_BIN), Math.ceil(Math.abs(sweep) / Math.PI));
      for (let i = 0; i < n; i++) {
        const za = pos[2] + dz * i / n;
        const zb = pos[2] + dz * (i + 1) / n;
        pieces.push({
          kind: 'arc', z: Math.min(za, zb), cx, cy, ra, a0: a0 + sweep * i / n, sweep: sweep / n, flat: Math.abs(dz) < 1e-9,
        });
      }
    } else {
      const dz = nxt[2] - pos[2];
      const sameXY = Math.abs(nxt[0] - pos[0]) < 1e-9 && Math.abs(nxt[1] - pos[1]) < 1e-9;
      if (sameXY && corridors) {
        if (Math.abs(dz) > 1e-9) {
          corridors.push({x: pos[0], y: pos[1], zLo: Math.min(pos[2], nxt[2]), zHi: Math.max(pos[2], nxt[2])});
        }
        pos = nxt;
        continue;
      }
      if (collapseVertical && sameXY) {
        // a plunge/retract: the tool at its lowest Z holds every higher position ([R131], [R149])
        pieces.push({kind: 'line', z: Math.min(pos[2], nxt[2]), x0: pos[0], y0: pos[1], x1: pos[0], y1: pos[1], flat: true});
        pos = nxt;
        continue;
      }
      const n = Math.max(1, Math.ceil(Math.abs(dz) / GOUGE_Z_BIN));
      for (let i = 0; i < n; i++) {
        const fa = i / n, fb = (i + 1) / n;
        pieces.push({
          kind: 'line',
          z: Math.min(pos[2] + dz * fa, pos[2] + dz * fb),
          x0: pos[0] + (nxt[0] - pos[0]) * fa, y0: pos[1] + (nxt[1] - pos[1]) * fa,
          x1: pos[0] + (nxt[0] - pos[0]) * fb, y1: pos[1] + (nxt[1] - pos[1]) * fb,
          flat: Math.abs(dz) < 1e-9,
        });
      }
    }
    pos = nxt;
  }
  return mergeCollinear(pieces);
}

/** Joins consecutive flat line pieces at the same Z that continue in the same direction. */
export function mergeCollinear(pieces: readonly SweepPiece[]): SweepPiece[] {
  const out: SweepPiece[] = [];
  for (const pc of pieces) {
    const last = out[out.length - 1];
    if (last && pc.kind == 'line' && last.kind == 'line' && Math.abs(last.z - pc.z) < 1e-9 && pc.flat && last.flat) {
      if (Math.abs(last.x1 - pc.x0) < 1e-9 && Math.abs(last.y1 - pc.y0) < 1e-9) {
        const ux = last.x1 - last.x0, uy = last.y1 - last.y0;
        const vx = pc.x1 - last.x1, vy = pc.y1 - last.y1;
        const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
        if (lu > 1e-9 && lv > 1e-9 && Math.abs(ux * vy - uy * vx) <= 1e-6 * lu * lv && ux * vx + uy * vy > 0) {
          out[out.length - 1] = {kind: 'line', z: last.z, x0: last.x0, y0: last.y0, x1: pc.x1, y1: pc.y1, flat: true};
          continue;
        }
      }
    }
    out.push(pc);
  }
  return out;
}

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * Groups pieces into Z levels: horizontal moves keep their exact Z; a ramp/plunge
 * piece joins the horizontal level at most `GOUGE_Z_BIN` below it, otherwise ramp pieces cluster at
 * the lowest Z of each `GOUGE_Z_BIN` window. Returns `[z, pieces]` in ascending Z.
 */
export function clusterLevels(pieces: readonly SweepPiece[]): Array<[number, SweepPiece[]]> {
  const flatSet = new Set<number>();
  for (const pc of pieces) if (pc.flat) flatSet.add(round4(pc.z));
  const flat = [...flatSet].sort((a, b) => a - b);
  const levels = new Map<number, SweepPiece[]>();
  const add = (z: number, pc: SweepPiece) => {
    const lv = levels.get(z);
    if (lv) lv.push(pc); else levels.set(z, [pc]);
  };
  const loose: SweepPiece[] = [];
  for (const pc of pieces) {
    const z = round4(pc.z);
    if (pc.flat) {
      add(z, pc);
      continue;
    }
    let lo = 0, hi = flat.length;  // bisect_right(flat, z + 1e-9)
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (flat[mid] <= z + 1e-9) lo = mid + 1; else hi = mid;
    }
    const i = lo - 1;
    if (i >= 0 && z - flat[i] <= GOUGE_Z_BIN + 1e-9) add(flat[i], pc);
    else loose.push(pc);
  }
  let start: number | null = null;
  for (const pc of [...loose].sort((a, b) => a.z - b.z)) {
    const z = round4(pc.z);
    if (start == null || z > start + GOUGE_Z_BIN + 1e-9) start = z;
    add(start, pc);
  }
  return [...levels.entries()].sort((a, b) => a[0] - b[0]);
}

/** Hashable rounded XY signature of a piece, ignoring Z. */
export function pieceXYKey(pc: SweepPiece): string {
  return pc.kind == 'line'
    ? `L${round4(pc.x0)},${round4(pc.y0)},${round4(pc.x1)},${round4(pc.y1)}`
    : `A${round4(pc.cx)},${round4(pc.cy)},${round4(pc.ra)},${round4(pc.a0)},${round4(pc.sweep)}`;
}

// ------------------------------------------------------------------ Piece polygons

/** Polygon steps for an arc of radius r and sweep (rad) with chord error ≤ GOUGE_SAGITTA. */
export function circleSteps(r: number, sweep: number): number {
  if (r <= GOUGE_SAGITTA * 2) return Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 4)));
  const da = 2.0 * Math.acos(Math.max(-1.0, Math.min(1.0, 1.0 - GOUGE_SAGITTA / r)));
  return Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(da, 1e-3)));
}

function arcPts(out: Poly2, cx: number, cy: number, r: number, a0: number, sweep: number): void {
  const n = circleSteps(r, sweep);
  for (let i = 0; i <= n; i++) {
    const a = a0 + sweep * i / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
}

/** Closed CCW polygon of a disc of radius r around (cx, cy) (no repeated closing vertex). */
export function discPoly(cx: number, cy: number, r: number): Poly2 {
  const pts: Poly2 = [];
  arcPts(pts, cx, cy, r, 0, 2 * Math.PI);
  pts.pop();
  return pts;
}

/** Closed CCW polygon of a disc of radius r swept along the segment p0 → p1 (`_stadium`). */
export function stadiumPoly(x0: number, y0: number, x1: number, y1: number, r: number): Poly2 {
  const dx = x1 - x0, dy = y1 - y0;
  if (Math.hypot(dx, dy) <= 1e-9) return discPoly(x0, y0, r);
  const a = Math.atan2(dy, dx);
  const pts: Poly2 = [];
  arcPts(pts, x1, y1, r, a - Math.PI / 2, Math.PI);
  arcPts(pts, x0, y0, r, a + Math.PI / 2, Math.PI);
  return pts;
}

/** Closed CCW polygon of a disc of radius r swept along an arc (|sweep| ≤ π, ra > r). */
export function arcBandPoly(cx: number, cy: number, ra: number, a0: number, sweep: number, r: number): Poly2 {
  if (sweep < 0) {  // same area traversed the other way: keep every polygon CCW for the Positive fill rule
    a0 += sweep;
    sweep = -sweep;
  }
  const a1 = a0 + sweep;
  const pts: Poly2 = [];
  arcPts(pts, cx, cy, ra + r, a0, sweep);
  arcPts(pts, cx + ra * Math.cos(a1), cy + ra * Math.sin(a1), r, a1, Math.PI);
  arcPts(pts, cx, cy, ra - r, a1, -sweep);
  arcPts(pts, cx + ra * Math.cos(a0), cy + ra * Math.sin(a0), r, a0 + Math.PI, Math.PI);
  return pts;
}

/** Swept-disc polygons of one piece with cutter radius r. */
export function piecePolys(pc: SweepPiece, r: number): Poly2[] {
  if (pc.kind == 'line') return [stadiumPoly(pc.x0, pc.y0, pc.x1, pc.y1, r)];
  const {cx, cy, ra, a0, sweep} = pc;
  if (ra > r + 1e-6) return [arcBandPoly(cx, cy, ra, a0, sweep, r)];
  // tight arc: sweep as short chords
  const n = Math.max(1, circleSteps(Math.max(ra, 1e-3), sweep));
  const out: Poly2[] = [];
  let px = cx + ra * Math.cos(a0), py = cy + ra * Math.sin(a0);
  for (let i = 1; i <= n; i++) {
    const a = a0 + sweep * i / n;
    const nx = cx + ra * Math.cos(a), ny = cy + ra * Math.sin(a);
    out.push(stadiumPoly(px, py, nx, ny, r));
    px = nx;
    py = ny;
  }
  return out;
}

/** Hierarchical Clipper2 union of CCW polygons (flat unions of thousands of pieces are very slow). */
export function unionSweepPolys(wasm: ManifoldToplevel, polys: readonly Poly2[]): CrossSection {
  const {CrossSection: CS} = wasm;
  const valid = polys.filter(p => p.length >= 3);
  if (valid.length == 0) return CS.compose([]);
  const live = new Set<CrossSection>();
  let layer: CrossSection[] = [];
  try {
    for (let i = 0; i < valid.length; i += UNION_CHUNK) {
      const cs = new CS(valid.slice(i, i + UNION_CHUNK) as SimplePolygon[], 'Positive');
      live.add(cs);
      layer.push(cs);
    }
    while (layer.length > 1) {
      const next: CrossSection[] = [];
      for (let i = 0; i < layer.length; i += UNION_CHUNK) {
        const batch = layer.slice(i, i + UNION_CHUNK);
        if (batch.length == 1) {
          next.push(batch[0]);
        } else {
          const u = CS.union(batch);
          live.add(u);
          next.push(u);
          for (const c of batch) {
            c.delete();
            live.delete(c);
          }
        }
      }
      layer = next;
    }
    const res = layer[0];
    live.delete(res);
    return res;
  } finally {
    for (const c of live) c.delete();
  }
}

// ------------------------------------------------------------------ Regions → bands

/**
 * Splits `region` into faces (`decompose`), keeps those larger than `SWEEP_MIN_FACE_AREA` and returns
 * them as one new CrossSection plus their band rings (holes whose bbox spans ≤ `minHoleSpan` in X and
 * Y are left out of the rings: shrink-artifact pinholes covered by the unshrunk cutter).
 * `region` itself is not deleted.
 */
export function keepRegionFaces(
  wasm: ManifoldToplevel,
  region: CrossSection,
  minHoleSpan: number,
): { kept: CrossSection | null, rings: Poly2[] } {
  const comps = region.decompose();
  const keep: CrossSection[] = [];
  const rings: Poly2[] = [];
  try {
    for (const c of comps) {
      if (c.area() <= SWEEP_MIN_FACE_AREA) continue;
      keep.push(c);
      for (const poly of c.toPolygons() as Poly2[]) {
        if (poly.length < 3) continue;
        if (polyArea(poly) < 0 && minHoleSpan > 0) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const [x, y] of poly) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
          if (x1 - x0 <= minHoleSpan && y1 - y0 <= minHoleSpan) continue;
        }
        rings.push(poly.map(p => [p[0], p[1]] as [number, number]));
      }
    }
    const kept = keep.length == 0 ? null : wasm.CrossSection.compose(keep);
    return {kept, rings};
  } finally {
    for (const c of comps) c.delete();
  }
}

/** A band from rings over `[zLo, zHi]` (`_band`); null without rings. */
export function makeBand(rings: Poly2[], zLo: number, zHi: number, shrinkMm: number): SweptBand | null {
  if (rings.length == 0) return null;
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
  }
  return {rings, zLo, zHi, shrinkMm, bbox: {xMin, yMin, xMax, yMax}};
}

/** Merges overlapping or touching `[z0, z1]` intervals. */
function mergeZIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...intervals].sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]))) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1e-6) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// ------------------------------------------------------------------ Part bounds

const boundsCache = new WeakMap<StepModel, Map<string, PartBounds>>();

/** Bounds of the part mesh in work coordinates (cached per model and setup transform). */
export function partWorkBounds(model: StepModel, setup: CamGenerateSetupPayload): PartBounds {
  const key = JSON.stringify([setup.basis, setup.originOriented]);
  let perModel = boundsCache.get(model);
  const hit = perModel?.get(key);
  if (hit) return hit;
  const bb: PartBounds = {xMin: Infinity, yMin: Infinity, zMin: Infinity, xMax: -Infinity, yMax: -Infinity, zMax: -Infinity};
  for (const part of model.parts) {
    const pos = part.positions;
    const idx = part.indexBuffer;
    const used = new Uint8Array(pos.length / 3);
    for (let i = 0; i < idx.length; i++) used[idx[i]] = 1;
    for (let v = 0; v < used.length; v++) {
      if (!used[v]) continue;
      const w = toWorkPoint([pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]], setup);
      if (w[0] < bb.xMin) bb.xMin = w[0];
      if (w[1] < bb.yMin) bb.yMin = w[1];
      if (w[2] < bb.zMin) bb.zMin = w[2];
      if (w[0] > bb.xMax) bb.xMax = w[0];
      if (w[1] > bb.yMax) bb.yMax = w[1];
      if (w[2] > bb.zMax) bb.zMax = w[2];
    }
  }
  if (!isFinite(bb.xMin)) {
    const {min, max} = setup.workModelBounds;
    bb.xMin = min[0]; bb.yMin = min[1]; bb.zMin = min[2];
    bb.xMax = max[0]; bb.yMax = max[1]; bb.zMax = max[2];
  }
  if (!perModel) {
    perModel = new Map();
    boundsCache.set(model, perModel);
  }
  perModel.set(key, bb);
  return bb;
}

/** Sweep context for `model` in `setup` (part bounds, stock top, cap height). */
export function makeSweepContext(
  wasm: ManifoldToplevel,
  model: StepModel,
  setup: CamGenerateSetupPayload,
  bb: PartBounds = partWorkBounds(model, setup),
): SweepContext {
  const stockTop = Number(setup.workStockBounds.max[2]);
  return {wasm, bb, stockTop, zCap: Math.max(stockTop, bb.zMax) + 1.0};
}

// ------------------------------------------------------------------ Sweep

/**
 * Builds the swept bands of one op, in gouge check order (Woodruff corridors first, then
 * levels bottom-up and profile slices bottom-up), calling `onSlice` for every slice with its live
 * region (the gouge check intersects it with the part).
 */
export async function sweepOpBands(
  vop: NativeVerifyOp,
  ctx: SweepContext,
  onSlice?: (slice: SweepSlice) => void | Promise<void>,
): Promise<SweptBand[]> {
  const {wasm, bb, stockTop, zCap} = ctx;
  const CS = wasm.CrossSection;
  const tool = normalizeSweepTool(vop.tool);
  const tol = opTolerance(vop.op);
  const bands: SweptBand[] = [];
  if (!(tool.diameterMm > 0)) return bands;
  const isWoodruff = tool.type == 'WOODRUFF';
  const isFace = vop.op.type == 'face';
  const corridors: VerticalCorridor[] | null = isWoodruff ? [] : null;
  const zPieceMax = isFace ? Math.max(stockTop, bb.zMax) + 1e-4 : bb.zMax - tol;
  const pieces = toolpathPieces(parseSweepCommands(vop.gcodeLines), stockTop, !isWoodruff, corridors)
    .filter(pc => pc.z < zPieceMax);
  const minHoleSpan = 2.0 * tol + 1e-3;

  const hasHolder = !!(tool.stickoutMm && tool.stickoutMm > 0 && tool.holderSegments && tool.holderSegments.length > 0);
  const holderStickout = hasHolder ? tool.stickoutMm! : Infinity;
  const holderSegs = hasHolder ? tool.holderSegments! : [];
  const holderMaxR = hasHolder ? holderMaxDiameter(holderSegs) / 2 : 0;

  const emit = async (region: CrossSection, z0: number, z1: number, rEff: number, lv: SweepPiece[], kind: SweepSlice['kind']) => {
    const {kept, rings} = keepRegionFaces(wasm, region, minHoleSpan);
    if (!kept) return;
    try {
      // Holder slices never remove material: omit from leftover bands ([R262])
      const band = kind == 'holder' ? null : makeBand(rings, z0, z1, tol);
      if (band) bands.push(band);
      if (onSlice) await onSlice({region: kept, z0, z1, rEff, tol, pieces: lv, band, kind});
    } finally {
      kept.delete();
    }
    if (ctx.yieldNow) await ctx.yieldNow();
  };

  // Collapsed Woodruff vertical plunge/retract corridors as single cylinders ([R124])
  if (corridors && corridors.length) {
    const rDisc = tool.diameterMm / 2;
    const fl = tool.fluteLengthMm || 1.0;
    const rShank = tool.shankDiameterMm ? tool.shankDiameterMm / 2 : Math.min(rDisc, 8.0) / 2;
    const byXY = new Map<string, VerticalCorridor[]>();
    for (const c of corridors) {
      if (c.zLo >= bb.zMax - tol) continue;
      const key = `${round4(c.x)},${round4(c.y)}`;
      const item = {x: c.x, y: c.y, zLo: c.zLo, zHi: Math.min(c.zHi, zCap)};
      const list = byXY.get(key);
      if (list) list.push(item); else byXY.set(key, [item]);
    }
    for (const items of byXY.values()) {
      ctx.checkBudget?.();
      const {x, y} = items[0];
      const point: SweepPiece[] = [{kind: 'line', z: items[0].zLo, x0: x, y0: y, x1: x, y1: y, flat: true}];
      const discIvs = mergeZIntervals(items.map(c => [c.zLo + tol, Math.min(c.zHi + fl, zCap)] as [number, number]));
      const rEff = rDisc - tol;
      if (rEff > 0.01) {
        for (const [z0, z1] of discIvs) {
          if (z1 <= z0 + 1e-6 || z0 >= bb.zMax || z1 <= bb.zMin) continue;
          const disc = new CS([discPoly(x, y, rEff)] as SimplePolygon[], 'Positive');
          try {
            await emit(disc, z0, z1, rEff, point, 'corridor');
          } finally {
            disc.delete();
          }
        }
      }
      // Shank above the highest disc top of this plunge location up to holder nose (or zCap)
      const rSEff = rShank - tol;
      const zShankLo = discIvs.length ? Math.max(...discIvs.map(iv => iv[1])) : zCap;
      const zMinCorr = Math.min(...items.map(c => c.zLo));
      const zShankHi = hasHolder ? Math.min(zCap, zMinCorr + holderStickout) : zCap;
      if (rSEff > 0.01 && zShankHi > zShankLo + 1e-6 && zShankLo < bb.zMax) {
        const shank = new CS([discPoly(x, y, rSEff)] as SimplePolygon[], 'Positive');
        try {
          await emit(shank, zShankLo, zShankHi, rSEff, point, 'corridor');
        } finally {
          shank.delete();
        }
      }
      // Holder slices along the vertical corridor when holder dips below part top ([R262])
      if (hasHolder && onSlice && zMinCorr + holderStickout < bb.zMax - tol) {
        const zMaxCorr = Math.max(...items.map(c => c.zHi));
        const hSlices = holderProfileSlices(holderStickout, holderSegs, bb.zMax - zMinCorr);
        for (const [h0, h1, rad] of hSlices) {
          const rHEff = rad - tol;
          if (rHEff <= 0.01) continue;
          if (x - rHEff > bb.xMax || x + rHEff < bb.xMin || y - rHEff > bb.yMax || y + rHEff < bb.yMin) continue;
          const z0 = zMinCorr + h0 + (Math.abs(h0 - holderStickout) <= 1e-9 ? tol : 0);
          const z1 = Math.min(zMaxCorr + h1, bb.zMax);
          if (z1 <= z0 + 1e-6 || z0 >= bb.zMax || z1 <= bb.zMin) continue;
          const disc = new CS([discPoly(x, y, rHEff)] as SimplePolygon[], 'Positive');
          try {
            await emit(disc, z0, z1, rHEff, point, 'holder');
          } finally {
            disc.delete();
          }
        }
      }
    }
  }

  if (pieces.length == 0) return bands;
  const levels = clusterLevels(pieces);
  const rMax = Math.max(tool.diameterMm / 2, holderMaxR);
  const xyPad = LEFTOVER_RAY_MAX;
  const sweptUnion = new Map<string, CrossSection>();  // (h0, radius) of the cap slice -> union of lower levels
  const seenXY = new Map<string, Set<string>>();       // (h0, radius) -> XY keys of pieces already unioned
  try {
    for (const [z, lv] of levels) {
      // keep pieces within the part XY bbox padded by LEFTOVER_RAY_MAX (outside leftover, [R153])
      const lvIn = lv.filter(pc => {
        let xa: number, xb: number, ya: number, yb: number;
        if (pc.kind == 'line') {
          xa = Math.min(pc.x0, pc.x1); xb = Math.max(pc.x0, pc.x1);
          ya = Math.min(pc.y0, pc.y1); yb = Math.max(pc.y0, pc.y1);
        } else {
          xa = pc.cx - pc.ra; xb = pc.cx + pc.ra; ya = pc.cy - pc.ra; yb = pc.cy + pc.ra;
        }
        return !(xa - rMax > bb.xMax + xyPad || xb + rMax < bb.xMin - xyPad
          || ya - rMax > bb.yMax + xyPad || yb + rMax < bb.yMin - xyPad);
      });
      if (lvIn.length == 0) continue;

      const cutterHeight = hasHolder ? Math.min(zCap - z, holderStickout) : zCap - z;
      const prof = toolProfile(tool, cutterHeight, vop.verify?.coneFineMm);
      const zSliceMax = isFace ? zCap - 1e-6 : bb.zMax;
      const active: Array<{ si: number, h0: number, rad: number, rEff: number, z0: number, z1: number }> = [];
      prof.forEach(([h0, h1, rad], si) => {
        const rEff = rad - tol;
        const z0 = z + h0 + (h0 <= 1e-9 ? tol : 0.0);
        const z1 = Math.min(z + h1, hasHolder ? z + holderStickout : zCap, zCap);
        if (rEff <= 0.01 || z1 <= z0 + 1e-6 || z0 >= zSliceMax || z1 <= bb.zMin) return;
        active.push({si, h0, rad, rEff, z0, z1});
      });
      const capKey = (h0: number, rad: number) => `${round6(h0)}|${round6(rad)}`;

      // Skip cap-reaching single-slice levels whose XY pieces were already swept at a lower Z
      const skipCutter = active.length == 1 && active[0].si == prof.length - 1 && active[0].z1 >= zCap - 1e-6
        && (() => {
          const prev = seenXY.get(capKey(active[0].h0, active[0].rad));
          return !!prev && lvIn.every(pc => prev.has(pieceXYKey(pc)));
        })();

      if (!skipCutter) {
        for (const s of active) {
          ctx.checkBudget?.();
          const isCap = s.si == prof.length - 1 && s.z1 >= zCap - 1e-6;
          const key = capKey(s.h0, s.rad);
          let lvEff = lvIn;
          if (isCap) {
            const prev = seenXY.get(key);
            if (prev) {
              lvEff = lvIn.filter(pc => !prev.has(pieceXYKey(pc)));
              if (lvEff.length == 0) continue;
            }
          }
          const polys: Poly2[] = [];
          for (const pc of lvEff) for (const poly of piecePolys(pc, s.rEff)) polys.push(poly);
          if (polys.length == 0) continue;
          let region = unionSweepPolys(wasm, polys);
          let stored = false;
          try {
            if (region.isEmpty()) continue;
            if (isCap) {
              let seen = seenXY.get(key);
              if (!seen) seenXY.set(key, seen = new Set());
              for (const pc of lvEff) seen.add(pieceXYKey(pc));
              const prev = sweptUnion.get(key);
              if (prev) {
                const merged = CS.union(prev, region);
                let fresh: CrossSection;
                try {
                  fresh = region.subtract(prev);
                } catch (e) {
                  merged.delete();
                  throw e;
                }
                prev.delete();
                region.delete();
                sweptUnion.set(key, merged);
                region = fresh;
              } else {
                sweptUnion.set(key, region);
                stored = true;
              }
            }
            await emit(region, s.z0, s.z1, s.rEff, lvEff, 'level');
          } finally {
            if (!stored) region.delete();
          }
        }
      }

      // Tool holder slices above stickoutMm ([R262]): O(1) skipped when holder nose clears bb.zMax
      if (hasHolder && onSlice && z + holderStickout < bb.zMax - tol) {
        const hSlices = holderProfileSlices(holderStickout, holderSegs, bb.zMax - z);
        for (const [h0, h1, rad] of hSlices) {
          ctx.checkBudget?.();
          const rEff = rad - tol;
          const z0 = z + h0 + (Math.abs(h0 - holderStickout) <= 1e-9 ? tol : 0.0);
          const z1 = Math.min(z + h1, bb.zMax);
          if (rEff <= 0.01 || z1 <= z0 + 1e-6 || z0 >= bb.zMax || z1 <= bb.zMin) continue;
          const lvHolder = lvIn.filter(pc => {
            let xa: number, xb: number, ya: number, yb: number;
            if (pc.kind == 'line') {
              xa = Math.min(pc.x0, pc.x1); xb = Math.max(pc.x0, pc.x1);
              ya = Math.min(pc.y0, pc.y1); yb = Math.max(pc.y0, pc.y1);
            } else {
              xa = pc.cx - pc.ra; xb = pc.cx + pc.ra; ya = pc.cy - pc.ra; yb = pc.cy + pc.ra;
            }
            return !(xa - rEff > bb.xMax || xb + rEff < bb.xMin
              || ya - rEff > bb.yMax || yb + rEff < bb.yMin);
          });
          if (lvHolder.length == 0) continue;
          const polys: Poly2[] = [];
          for (const pc of lvHolder) for (const poly of piecePolys(pc, rEff)) polys.push(poly);
          if (polys.length == 0) continue;
          const region = unionSweepPolys(wasm, polys);
          try {
            if (!region.isEmpty()) {
              await emit(region, z0, z1, rEff, lvHolder, 'holder');
            }
          } finally {
            region.delete();
          }
        }
      }
    }
  } finally {
    for (const u of sweptUnion.values()) u.delete();
  }
  return bands;
}

/** Yields to the event loop at most every `intervalMs` (keeps the renderer responsive). */
export function makeYielder(intervalMs = 30): () => Promise<void> {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < intervalMs) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    last = Date.now();
  };
}

/**
 * Swept bands of one op ([R126]): prisms of material removed per cutter slice with the cutter shrunk
 * by the op tolerance (`shrinkMm`), in gouge check order, kept up to `LEFTOVER_RAY_MAX` beyond the
 * part bounds. Same bands as `gougeCheckNativeOps` returns for the op.
 */
export async function buildOpSweptBands(
  vop: NativeVerifyOp,
  setup: CamGenerateSetupPayload,
  model: StepModel,
): Promise<SweptBand[]> {
  const wasm = await loadManifold();
  const ctx = makeSweepContext(wasm, model, setup);
  ctx.yieldNow = makeYielder();
  return sweepOpBands(vop, ctx);
}
