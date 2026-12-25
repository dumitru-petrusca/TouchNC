import * as THREE from 'three';
import {
  colletFrontDiameterMm, FLANGE_SPECS, FlangeSpec, formatHolderComment, HolderFinish, HolderSegment, holderColletSystem,
  matchFlange,
} from '../machine/toolHolders';
import {resolveToolHolder, shankDiameterOf, Tool} from './gcodeModel';

const PLAIN_TOOL_COLOR = 0xd400d4;
const RADIAL_SEGMENTS = 32;

/**
 * The tool as a solid of revolution with its tip at the origin, pointing down (-Z), extending
 * upward along +Z: the cutting part (tip shape, then the cutting diameter) up to `height`, and
 * with `shankDiameter` the shank above it (a narrower neck for Woodruff cutters).
 */
export function toolGeometry(tool: Tool, height: number, shankDiameter?: number): THREE.BufferGeometry {
  const R = tool.diameter / 2;
  const pts: THREE.Vector2[] = [new THREE.Vector2(0, 0)];
  const arc = (cx: number, r: number) => {  // quarter circle from the bottom (cx, 0) out to (cx + r, r)
    for (let i = 0; i <= 12; i++) {
      const a = i / 12 * Math.PI / 2;
      pts.push(new THREE.Vector2(cx + r * Math.sin(a), r - r * Math.cos(a)));
    }
  };
  let tip = 0;
  if (tool.shape == 'ball') {
    arc(0, R);
    tip = R;
  } else if (tool.shape == 'bull') {
    const r = Math.min(tool.cornerRadius ?? 0, R);
    arc(R - r, r);
    tip = r;
  } else if (tool.shape == 'v') {
    tip = R / Math.tan(Math.max(1, Math.min(179, tool.angle)) * Math.PI / 360);
    pts.push(new THREE.Vector2(R, tip));
  } else {
    pts.push(new THREE.Vector2(R, 0));
  }
  const top = Math.max(height, tip);
  // tapered sides widen from the tip shape up to the top of the flutes
  const taper = tool.taper ? Math.tan(tool.taper * Math.PI / 180) : 0;
  pts.push(new THREE.Vector2(R + (top - tip) * taper, top));
  if (shankDiameter) {
    const shankTop = top + Math.max(10, height);
    pts.push(new THREE.Vector2(shankDiameter / 2, top), new THREE.Vector2(shankDiameter / 2, shankTop),
        new THREE.Vector2(0, shankTop));
  } else {
    pts.push(new THREE.Vector2(0, top));
  }
  // LatheGeometry revolves around +Y: turn +Y into +Z
  return new THREE.LatheGeometry(pts, RADIAL_SEGMENTS).rotateX(Math.PI / 2);
}

/** Minimum axial height required by the cutter's tip shape (ball, bull, V, or flat). */
function toolTipHeight(tool: Tool): number {
  const R = tool.diameter / 2;
  if (tool.shape == 'ball') return R;
  if (tool.shape == 'bull') return Math.min(tool.cornerRadius ?? 0, R);
  if (tool.shape == 'v') return R / Math.tan(Math.max(1, Math.min(179, tool.angle)) * Math.PI / 360);
  return 0;
}

/** Revolves a 2D (radius, z) profile around +Z with clean vertex normals. */
/** Profile turns sharper than this get a hard crease instead of blended (rounded-looking) normals. */
const CREASE_ANGLE_RAD = (20 * Math.PI) / 180;

/**
 * Revolves a (radius, z) profile about +Z. Normals are smooth around the revolution (no seam) and
 * along gently curving profile stretches, but each sharp profile corner (cone ↔ shoulder, wall ↔
 * end face) gets a hard crease: the corner point is doubled so the zero-length segment separates
 * the two faces' normals. Without this, a frustum's flank blends into its end faces and reads as
 * a rounded dome.
 */
function latheZ(pts: THREE.Vector2[]): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    profile.push(p);
    if (i == 0 || i == pts.length - 1) continue;
    const a = pts[i - 1], c = pts[i + 1];
    const ux = p.x - a.x, uy = p.y - a.y, vx = c.x - p.x, vy = c.y - p.y;
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (lu < 1e-9 || lv < 1e-9) continue;
    const cos = (ux * vx + uy * vy) / (lu * lv);
    if (Math.acos(Math.max(-1, Math.min(1, cos))) > CREASE_ANGLE_RAD) profile.push(p.clone());
  }
  // LatheGeometry's own normals: per-point average of the adjacent segment normals (a doubled
  // point sees one real segment on each copy) and seamless around the axis.
  return new THREE.LatheGeometry(profile, RADIAL_SEGMENTS).rotateX(Math.PI / 2);
}

/** Builds a closed cylinder or frustum along +Z from `z0` to `z1`, with optional chamfer bevels on cylindrical ends. */
function frustumGeometry(
    r0: number, r1: number, z0: number, z1: number,
    chamferBottom: boolean, chamferTop: boolean,
): THREE.BufferGeometry {
  const h = z1 - z0;
  const isCyl = Math.abs(r0 - r1) < 1e-4;
  const pts: THREE.Vector2[] = [new THREE.Vector2(0, z0)];
  if (isCyl) {
    const r = r0;
    const b = Math.min(0.4, h * 0.12, r * 0.08);
    const useBot = chamferBottom && b > 0.03 && h > b * 3.5 && r > b * 2.5;
    const useTop = chamferTop && b > 0.03 && h > b * 3.5 && r > b * 2.5;
    const wallStart = useBot ? z0 + b : z0;
    const wallEnd = useTop ? z1 - b : z1;
    if (useBot) {
      pts.push(new THREE.Vector2(r - b, z0), new THREE.Vector2(r, wallStart));
    } else {
      pts.push(new THREE.Vector2(r, z0));
    }
    // Slight inset rings keep cylindrical wall normals purely radial rather than blended into chamfers
    const eps = Math.min(0.05, (wallEnd - wallStart) * 0.1);
    if (wallEnd - wallStart > eps * 4) {
      pts.push(new THREE.Vector2(r, wallStart + eps), new THREE.Vector2(r, wallEnd - eps));
    }
    if (useTop) {
      pts.push(new THREE.Vector2(r, wallEnd), new THREE.Vector2(r - b, z1));
    } else {
      pts.push(new THREE.Vector2(r, z1));
    }
  } else {
    pts.push(new THREE.Vector2(r0, z0), new THREE.Vector2(r1, z1));
  }
  pts.push(new THREE.Vector2(0, z1));
  return latheZ(pts);
}

/** Arc vertices per half of the flange rim (between the two drive slots). */
const FLANGE_ARC_STEPS = 24;
/** Visual 45° edge break on both flange faces (manufacturer's discretion in ISO 7388-1/-2). */
const FLANGE_EDGE_CHAMFER_MM = 0.5;
/** Stations approximating the b/2 radius at the closed end of a BT drive slot. */
const SLOT_END_STEPS = 8;
/** Facets of the CAT orientation spot-face. */
const NOTCH_STEPS = 32;

/** One drive slot at a flange station: `halfW < 0` means no slot at this height. */
interface SlotCut {
  halfW: number;
  floor: number;
}

type FlangeEdge = 'arc' | 'flat' | 'floorPos' | 'floorNeg';

interface FlangeRing {
  pts: [number, number][];
  /** `edges[i]` classifies edge `i → i+1` (`arc`: round rim with smooth normals). */
  edges: FlangeEdge[];
}

/**
 * Where a slot (axis along +Y in slot-local coordinates) meets a rim circle of radius `r`: the rim
 * end point `(xe, ye)` and the floor corner `(xf, yf)`. Where the floor lies outside the slot
 * walls' reach (a shallow slot crossing the V-groove), the walls vanish and the floor meets the
 * rim directly; without a slot all points collapse onto the rim.
 */
function slotCorner(r: number, cut: SlotCut): { xe: number; ye: number; xf: number; yf: number } {
  if (cut.halfW < 0 || cut.floor >= r) return {xe: 0, ye: r, xf: 0, yf: r};
  const w = cut.halfW, f = cut.floor;
  if (w * w + f * f <= r * r) return {xe: w, ye: Math.sqrt(r * r - w * w), xf: w, yf: f};
  const xi = Math.sqrt(r * r - f * f);
  return {xe: xi, ye: f, xf: xi, yf: f};
}

/**
 * CCW perimeter of a flange cross-section of radius `r` with drive slots on +Y (`pos`) and -Y
 * (`neg`), 180° apart ([R287]). The point count is fixed, so rings at different heights stitch.
 */
function flangeRing(r: number, pos: SlotCut, neg: SlotCut): FlangeRing {
  const P = slotCorner(r, pos), N = slotCorner(r, neg);
  const pts: [number, number][] = [];
  const edges: FlangeEdge[] = [];
  const arc = (a0: number, a1: number) => {
    for (let i = 0; i <= FLANGE_ARC_STEPS; i++) {
      const a = a0 + ((a1 - a0) * i) / FLANGE_ARC_STEPS;
      pts.push([r * Math.cos(a), r * Math.sin(a)]);
      edges.push(i < FLANGE_ARC_STEPS ? 'arc' : 'flat');
    }
  };
  // Right rim (+X) from the -Y slot to the +Y slot, the +Y slot wall + floor, the left rim (-X),
  // then the -Y slot wall + floor (the last edge climbs the -Y slot's +X wall back to the start).
  arc(Math.atan2(-N.ye, N.xe), Math.atan2(P.ye, P.xe));
  pts.push([P.xf, P.yf]);
  edges.push('floorPos');
  pts.push([-P.xf, P.yf]);
  edges.push('flat');
  arc(Math.atan2(P.ye, -P.xe), Math.atan2(-N.ye, -N.xe) + 2 * Math.PI);
  pts.push([-N.xf, -N.yf]);
  edges.push('floorNeg');
  pts.push([N.xf, -N.yf]);
  edges.push('flat');
  return {pts, edges};
}

interface FlangeStation {
  z: number;
  r: number;
  ring: FlangeRing;
}

/**
 * Axial stations of a standard flange ([R287]) whose V-flange starts at `zTool` (tool-side face):
 * the revolved profile breakpoints (with the face chamfers), heights where a slot's walls vanish
 * in the V-groove, and the rounded closed end of BT drive slots.
 */
function flangeStations(spec: FlangeSpec, zTool: number): FlangeStation[] {
  const vSegs = spec.segments.slice(0, -1);
  // Revolved profile (z, r) with 45° edge breaks on both faces
  const prof: [number, number][] = [];
  let z = zTool;
  for (const s of vSegs) {
    if (prof.length == 0) prof.push([z, s.bottomDiameterMm / 2]);
    z += s.heightMm;
    prof.push([z, s.topDiameterMm / 2]);
  }
  const zBack = z;
  const c = Math.min(FLANGE_EDGE_CHAMFER_MM, vSegs[0].heightMm / 2, vSegs[vSegs.length - 1].heightMm / 2);
  const rAtRaw = (zq: number) => {
    for (let i = 1; i < prof.length; i++) {
      const [z0, r0] = prof[i - 1], [z1, r1] = prof[i];
      if (zq <= z1 + 1e-9) return z1 - z0 > 1e-9 ? r0 + ((r1 - r0) * (zq - z0)) / (z1 - z0) : r1;
    }
    return prof[prof.length - 1][1];
  };
  const chamfered: [number, number][] = [[zTool, prof[0][1] - c], [zTool + c, rAtRaw(zTool + c)]];
  for (const p of prof) if (p[0] > zTool + c + 1e-9 && p[0] < zBack - c - 1e-9) chamfered.push(p);
  chamfered.push([zBack - c, rAtRaw(zBack - c)], [zBack, prof[prof.length - 1][1] - c]);
  const rAt = (zq: number) => {
    for (let i = 1; i < chamfered.length; i++) {
      const [z0, r0] = chamfered[i - 1], [z1, r1] = chamfered[i];
      if (zq <= z1 + 1e-9) return z1 - z0 > 1e-9 ? r0 + ((r1 - r0) * (zq - z0)) / (z1 - z0) : r1;
    }
    return chamfered[chamfered.length - 1][1];
  };

  const w = spec.driveSlotWidthMm / 2;
  const zs = chamfered.map(p => p[0]);
  // Split linear pieces where a slot's walls start/stop meeting the rim
  for (const f of spec.driveSlotFloorsMm) {
    const rc = Math.hypot(w, f);
    for (let i = 1; i < chamfered.length; i++) {
      const [z0, r0] = chamfered[i - 1], [z1, r1] = chamfered[i];
      if ((r0 - rc) * (r1 - rc) < 0) zs.push(z0 + ((rc - r0) * (z1 - z0)) / (r1 - r0));
    }
  }
  const len = spec.driveSlotLengthMm;
  const zEnd = len != undefined && len < spec.flangeThicknessMm ? zBack - len : undefined;
  if (zEnd != undefined) {
    for (let k = 0; k <= SLOT_END_STEPS; k++) {
      zs.push(zEnd + w * (1 - Math.cos((k / SLOT_END_STEPS) * (Math.PI / 2))));
    }
  }
  zs.sort((a, b) => a - b);
  const uniq = zs.filter((v, i) => i == 0 || v - zs[i - 1] > 1e-6);

  const stations: FlangeStation[] = [];
  const push = (zq: number, halfW: number) => {
    const r = rAt(zq);
    const [fPos, fNeg] = spec.driveSlotFloorsMm;
    stations.push({z: zq, r, ring: flangeRing(r, {halfW, floor: fPos}, {halfW, floor: fNeg})});
  };
  for (const zq of uniq) {
    if (zEnd == undefined || zq > zEnd + w - 1e-6) {
      push(zq, w);
    } else if (zq < zEnd - 1e-6) {
      push(zq, -1);
    } else if (Math.abs(zq - zEnd) <= 1e-6) {
      // Closed slot end: solid ring, then the zero-width start of the slot at the same height
      push(zq, -1);
      push(zq, 0);
    } else {
      const dz = zEnd + w - zq;
      push(zq, Math.sqrt(Math.max(0, w * w - dz * dz)));
    }
  }
  return stations;
}

/** Flat quad `a0 b0 b1 a1` (bottom edge at `z0`, top edge at `z1`) with a robust face normal. */
function pushFlatQuad(
    out: { positions: number[]; normals: number[] },
    a0: [number, number], b0: [number, number], b1: [number, number], a1: [number, number],
    z0: number, z1: number,
) {
  // Normal from the diagonals (b1 - a0) × (a1 - b0): valid even when one edge is degenerate
  const d1 = [b1[0] - a0[0], b1[1] - a0[1], z1 - z0];
  const d2 = [a1[0] - b0[0], a1[1] - b0[1], z1 - z0];
  let nx = d1[1] * d2[2] - d1[2] * d2[1];
  let ny = d1[2] * d2[0] - d1[0] * d2[2];
  let nz = d1[0] * d2[1] - d1[1] * d2[0];
  const l = Math.hypot(nx, ny, nz);
  if (l < 1e-12) return;
  nx /= l; ny /= l; nz /= l;
  const v = (p: [number, number], z: number) => {
    out.positions.push(p[0], p[1], z);
    out.normals.push(nx, ny, nz);
  };
  v(a0, z0); v(b0, z0); v(b1, z1);
  v(a0, z0); v(b1, z1); v(a1, z1);
}

/** Triangulated flat cap of `ring` at height `z` facing -Z (`flip`) or +Z, with an optional round hole of radius `holeR`. */
function pushCap(out: { positions: number[]; normals: number[] }, ring: [number, number][], z: number, flip: boolean, holeR?: number) {
  const pts = ring.filter((p, i) => {
    const q = ring[(i + ring.length - 1) % ring.length];
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6;
  });
  const shape = new THREE.Shape();
  pts.forEach(([x, y], idx) => (idx == 0 ? shape.moveTo(x, y) : shape.lineTo(x, y)));
  shape.closePath();
  if (holeR && holeR > 0) {
    // Explicit polygon: the cap is triangulated with 1 curve segment, which would collapse an arc
    const hole = new THREE.Path();
    for (let i = 0; i < RADIAL_SEGMENTS; i++) {
      const a = (-i / RADIAL_SEGMENTS) * 2 * Math.PI;
      if (i == 0) hole.moveTo(holeR, 0); else hole.lineTo(holeR * Math.cos(a), holeR * Math.sin(a));
    }
    hole.closePath();
    shape.holes.push(hole);
  }
  const cap = new THREE.ShapeGeometry(shape, 1);
  const pos = cap.getAttribute('position') as THREE.BufferAttribute;
  const idx = cap.getIndex();
  const nz = flip ? -1 : 1;
  const emit = (ia: number, ib: number, ic: number) => {
    for (const k of flip ? [ia, ic, ib] : [ia, ib, ic]) {
      out.positions.push(pos.getX(k), pos.getY(k), z);
      out.normals.push(0, 0, nz);
    }
  };
  if (idx) {
    for (let t = 0; t < idx.count; t += 3) emit(idx.getX(t), idx.getX(t + 1), idx.getX(t + 2));
  } else {
    for (let t = 0; t < pos.count; t += 3) emit(t, t + 1, t + 2);
  }
  cap.dispose();
}

function bufferGeometry(out: { positions: number[]; normals: number[] }): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(out.normals, 3));
  return g;
}

/**
 * Builds the V-flange of `spec` ([R287]) from its tool-side face at `zTool`: the revolved 60°
 * V-groove profile with both 180°-opposed drive slots milled in (CAT through the flange with
 * asymmetric floors, BT symmetric and closed toward the tool with a b/2 radius), and on CAT the
 * `notch` mesh: the Ø9.52 × 0.4 mm orientation spot-face in the +Y (shallower) slot floor.
 */
function flangeGeometry(spec: FlangeSpec, zTool: number): { body: THREE.BufferGeometry; notch?: THREE.BufferGeometry } {
  const stations = flangeStations(spec, zTool);
  const notch = spec.orientationNotch;
  const body = {positions: [] as number[], normals: [] as number[]};

  for (let k = 0; k + 1 < stations.length; k++) {
    const s0 = stations[k], s1 = stations[k + 1];
    const z0 = s0.z, z1 = s1.z;
    if (z1 - z0 <= 1e-9) continue;
    const ring0 = s0.ring.pts, ring1 = s1.ring.pts, edges = s0.ring.edges;
    const dr = s1.r - s0.r, dz = z1 - z0;
    const slopeLen = Math.hypot(dz, dr) || 1;
    const nr = dz / slopeLen, nzSlope = -dr / slopeLen;
    const n = ring0.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (notch && edges[i] == 'floorPos') continue;  // drawn with the spot-face hole below
      if (edges[i] == 'arc' && s1.ring.edges[i] == 'arc') {
        const a0 = ring0[i], b0 = ring0[j], b1 = ring1[j], a1 = ring1[i];
        const nA = (p: [number, number]) => {
          const l = Math.hypot(p[0], p[1]) || 1;
          return [(p[0] / l) * nr, (p[1] / l) * nr, nzSlope];
        };
        const vtx = (p: [number, number], z: number) => {
          body.positions.push(p[0], p[1], z);
          body.normals.push(...nA(p));
        };
        vtx(a0, z0); vtx(b0, z0); vtx(b1, z1);
        vtx(a0, z0); vtx(b1, z1); vtx(a1, z1);
      } else {
        pushFlatQuad(body, ring0[i], ring0[j], ring1[j], ring1[i], z0, z1);
      }
    }
  }
  pushCap(body, stations[0].ring.pts, stations[0].z, true);
  pushCap(body, stations[stations.length - 1].ring.pts, stations[stations.length - 1].z, false);

  if (!notch) return {body: bufferGeometry(body)};

  // +Y slot floor (plane y = floor) with the round spot-face hole, centred in the flange thickness
  const f = spec.driveSlotFloorsMm[0];
  const rn = notch.diameterMm / 2;
  const zc = zTool + spec.flangeThicknessMm / 2;
  const outline: [number, number][] = [];
  for (const s of stations) {
    const x = slotCorner(s.r, {halfW: spec.driveSlotWidthMm / 2, floor: f}).xf;
    outline.push([x, s.z]);
  }
  for (let k = stations.length - 1; k >= 0; k--) outline.push([-outline[k][0], outline[k][1]]);
  const floorShape = new THREE.Shape();
  outline.forEach(([x, zz], i) => (i == 0 ? floorShape.moveTo(x, zz) : floorShape.lineTo(x, zz)));
  floorShape.closePath();
  const hole = new THREE.Path();
  hole.absarc(0, zc, rn, 0, 2 * Math.PI, true);
  floorShape.holes.push(hole);
  const floorGeom = new THREE.ShapeGeometry(floorShape, NOTCH_STEPS / 4);
  const fp = floorGeom.getAttribute('position') as THREE.BufferAttribute;
  const fi = floorGeom.getIndex();
  const tri = (out: typeof body, a: number[], b: number[], cc: number[], want: [number, number, number]) => {
    // Orient each triangle so its normal points along `want`
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = cc[0] - a[0], vy = cc[1] - a[1], vz = cc[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nzz = ux * vy - uy * vx;
    const order = nx * want[0] + ny * want[1] + nzz * want[2] >= 0 ? [a, b, cc] : [a, cc, b];
    for (const p of order) {
      out.positions.push(p[0], p[1], p[2]);
      out.normals.push(...want);
    }
  };
  const floorVert = (k: number) => [fp.getX(k), f, fp.getY(k)];
  const nTri = fi ? fi.count / 3 : fp.count / 3;
  for (let t = 0; t < nTri; t++) {
    const [ia, ib, ic] = fi ? [fi.getX(3 * t), fi.getX(3 * t + 1), fi.getX(3 * t + 2)] : [3 * t, 3 * t + 1, 3 * t + 2];
    tri(body, floorVert(ia), floorVert(ib), floorVert(ic), [0, 1, 0]);
  }
  floorGeom.dispose();

  // Spot-face: cylindrical wall (normals toward its axis) and flat bottom 0.4 mm below the floor
  const spot = {positions: [] as number[], normals: [] as number[]};
  const yb = f - notch.depthMm;
  for (let i = 0; i < NOTCH_STEPS; i++) {
    const a0 = (i / NOTCH_STEPS) * 2 * Math.PI, a1 = ((i + 1) / NOTCH_STEPS) * 2 * Math.PI;
    const p0 = [rn * Math.cos(a0), zc + rn * Math.sin(a0)], p1 = [rn * Math.cos(a1), zc + rn * Math.sin(a1)];
    const am = (a0 + a1) / 2;
    const want: [number, number, number] = [-Math.cos(am), 0, -Math.sin(am)];
    tri(spot, [p0[0], yb, p0[1]], [p1[0], yb, p1[1]], [p1[0], f, p1[1]], want);
    tri(spot, [p0[0], yb, p0[1]], [p1[0], f, p1[1]], [p0[0], f, p0[1]], want);
    tri(spot, [0, yb, zc], [p0[0], yb, p0[1]], [p1[0], yb, p1[1]], [0, 1, 0]);
  }
  return {body: bufferGeometry(body), notch: bufferGeometry(spot)};
}

/** Reference hook-spanner slots of the ER32 collet nut (Ø50 × 22.5 mm) ([R261]). */
const NUT_REF = {diameterMm: 50, heightMm: 22.5, slotWidthMm: 5.2, slotDepthMm: 2.75, slotLengthMm: 19};

/**
 * Hook-spanner slots of a `nut` segment of diameter `dia` and height `h` ([R261]): the ER32
 * reference slots (6 × 5.2 mm wide, 2.75 mm deep, 19 mm long) scaled by Ø (width, depth) and by
 * height (length); 6 slots from Ø40 mm up, 4 below.
 */
export function nutSlotParams(dia: number, h: number): { count: number; widthMm: number; depthMm: number; lengthMm: number } {
  const sx = dia / NUT_REF.diameterMm, sz = h / NUT_REF.heightMm;
  return {
    count: dia >= 40 ? 6 : 4,
    widthMm: NUT_REF.slotWidthMm * sx,
    depthMm: NUT_REF.slotDepthMm * sx,
    lengthMm: NUT_REF.slotLengthMm * sz,
  };
}

/**
 * Lower part of a collet nut from `z0` to `z1` (radius `r`) with `count` equally spaced
 * hook-spanner slots: parallel walls `width` apart, flat floor `depth` below the rim, open at the
 * nose face (`z0`): the `rim` (smooth rim normals, flat nose cap) and the machined slot `faces`.
 */
function nutSlottedGeometry(r: number, count: number, width: number, depth: number, z0: number, z1: number, holeR?: number):
    { rim: THREE.BufferGeometry; faces: THREE.BufferGeometry } {
  const hw = Math.min(width / 2, r * 0.4);
  const ye = Math.sqrt(r * r - hw * hw);
  const rf = Math.min(r - depth, ye - 0.05);
  const alpha = Math.asin(hw / r);
  const steps = Math.max(6, Math.ceil(48 / count));
  const pts: [number, number][] = [];
  const arc: boolean[] = [];
  const local = (theta: number, u: number, v: number): [number, number] =>
    [v * Math.cos(theta) - u * Math.sin(theta), v * Math.sin(theta) + u * Math.cos(theta)];
  for (let k = 0; k < count; k++) {
    const t0 = (k * 2 * Math.PI) / count, t1 = ((k + 1) * 2 * Math.PI) / count;
    // Rim land from slot k's +u wall to slot k+1's -u wall, then down that wall and across its floor
    for (let i = 0; i <= steps; i++) {
      const a = t0 + alpha + ((t1 - alpha - (t0 + alpha)) * i) / steps;
      pts.push([r * Math.cos(a), r * Math.sin(a)]);
      arc.push(i < steps);
    }
    pts.push(local(t1, -hw, rf));
    arc.push(false);
    pts.push(local(t1, hw, rf));
    arc.push(false);
  }
  const out = {positions: [] as number[], normals: [] as number[]};
  const faces = {positions: [] as number[], normals: [] as number[]};
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (arc[i]) {
      const v = (p: [number, number], z: number) => {
        const l = Math.hypot(p[0], p[1]) || 1;
        out.positions.push(p[0], p[1], z);
        out.normals.push(p[0] / l, p[1] / l, 0);
      };
      v(pts[i], z0); v(pts[j], z0); v(pts[j], z1);
      v(pts[i], z0); v(pts[j], z1); v(pts[i], z1);
    } else {
      pushFlatQuad(faces, pts[i], pts[j], pts[j], pts[i], z0, z1);
    }
  }
  pushCap(out, pts, z0, true, holeR);
  return {rim: bufferGeometry(out), faces: bufferGeometry(faces)};
}

/** Collet seen through the front opening of an ER/TG collet nut ([R261]); all sizes in mm. */
export interface ColletNoseParams {
  /** Collet front diameter (DIN 6499 for ER), clamped inside the nut. */
  frontDiameterMm: number;
  /** Nut front opening (lip ID), slightly smaller than the collet front. */
  lipDiameterMm: number;
  /** 45° chamfer on the nut's front opening. */
  chamferMm: number;
  /** Collet front face recess behind the nut face. */
  recessMm: number;
  /** Radial slits visible on the collet face (render-only). */
  slitCount: number;
  /** Collet bore: the tool's shank diameter. */
  boreDiameterMm: number;
}

/**
 * The collet rendered inside the nose of an ER/TG collet-nut holder ([R261]): the holder name
 * identifies the collet system (as in [R293]) and its nose segment is a cylindrical `nut` /
 * `steel-nut` with spanner slots. Undefined for other holders or when the shank leaves no face.
 */
export function colletNoseParams(holderName: string | undefined, nose: HolderSegment | undefined, shankDiameterMm: number):
    ColletNoseParams | undefined {
  const front = colletFrontDiameterMm(holderName);
  if (!front || !nose || (nose.finish != 'nut' && nose.finish != 'steel-nut')) return undefined;
  const r = nose.bottomDiameterMm / 2, h = nose.heightMm;
  if (Math.abs(r - nose.topDiameterMm / 2) >= 1e-4 || h < 5 || r < 4) return undefined;
  const rIn = Math.max(0.5, r - nutSlotParams(2 * r, h).depthMm - 0.05);
  const rc = Math.min(front / 2, rIn - 0.5);
  const lipGap = Math.max(0.5, front * 0.05);
  const rLip = rc - lipGap;
  const rb = shankDiameterMm / 2;
  if (!(rb > 0) || rLip - rb < 0.4) return undefined;
  const c = holderColletSystem(holderName)!;
  return {
    frontDiameterMm: 2 * rc,
    lipDiameterMm: 2 * rLip,
    chamferMm: Math.min(0.8, Math.max(0.3, front * 0.025), lipGap * 0.6),
    recessMm: Math.min(1, h * 0.15),
    slitCount: c.system == 'TG' || c.size >= 20 ? 8 : 6,
    boreDiameterMm: shankDiameterMm,
  };
}

/**
 * Collet group `holder-seg-<index>-collet` for the nut nose at `z0` ([R261]): the bright-steel
 * front face (annulus from the bore to the front diameter, small bore chamfer) recessed
 * `recessMm` behind the nut face, and its radial slits as thin dark grooves.
 */
function buildColletGroup(c: ColletNoseParams, index: number, z0: number): THREE.Group {
  const g = new THREE.Group();
  g.name = `holder-seg-${index}-collet`;
  g.userData = {...c};
  const rb = c.boreDiameterMm / 2, rc = c.frontDiameterMm / 2;
  const zf = z0 + c.recessMm;
  const cb = Math.min(0.4, (rc - rb) * 0.1);
  const face = new THREE.Mesh(latheZ([
    new THREE.Vector2(rb, zf + cb),
    new THREE.Vector2(rb + cb, zf),
    new THREE.Vector2(rc, zf),
    new THREE.Vector2(rc, zf + 2),
  ]), new THREE.MeshPhongMaterial({color: 0xc3ccd6, specular: 0xf4f8fc, shininess: 90}));
  face.name = `holder-seg-${index}-collet-face`;
  g.add(face);
  // Slits: thin flat quads just in front of the face, from the bore chamfer to the front diameter
  const hw = Math.max(0.12, c.frontDiameterMm * 0.006);
  const zs = zf - 0.04;
  const out = {positions: [] as number[], normals: [] as number[]};
  for (let k = 0; k < c.slitCount; k++) {
    const t = (k + 0.5) * 2 * Math.PI / c.slitCount;
    const ct = Math.cos(t), st = Math.sin(t);
    const p = (v: number, u: number) => [v * ct - u * st, v * st + u * ct, zs];
    const a = p(rb + cb, -hw), b = p(rb + cb, hw), cc = p(rc, hw), d = p(rc, -hw);
    // Facing -Z (toward the nose): clockwise seen from +Z
    out.positions.push(...a, ...b, ...cc, ...a, ...cc, ...d);
    for (let i = 0; i < 6; i++) out.normals.push(0, 0, -1);
  }
  const slits = new THREE.Mesh(bufferGeometry(out), new THREE.MeshPhongMaterial({
    color: 0x1a1e23, specular: 0x202428, shininess: 10, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  }));
  slits.name = `holder-seg-${index}-collet-slits`;
  g.add(slits);
  return g;
}

/**
 * Extruded fluted grip sleeve for drill chuck sleeves (`knurled` finish): 24 axial flutes
 * alternating between full outer radius `r` and recessed trough `r - depth`.
 */
function knurledBandGeometry(r: number, depth: number, z0: number, z1: number): THREE.BufferGeometry {
  const flutes = 24;
  const rTrough = Math.max(r * 0.6, r - depth);
  const shape = new THREE.Shape();
  const steps = flutes * 2;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const rad = i % 2 == 0 ? r : rTrough;
    const x = rad * Math.cos(a);
    const y = rad * Math.sin(a);
    if (i == 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, {depth: z1 - z0, bevelEnabled: false, curveSegments: 1});
  g.translate(0, 0, z0);
  g.computeVertexNormals();
  return g;
}

// Materials tuned for HemisphereLight + camera-attached DirectionalLight (no envMap required).
function plainCutterMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: PLAIN_TOOL_COLOR,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function carbideCutterMaterial(): THREE.MeshPhongMaterial {
  return new THREE.MeshPhongMaterial({
    color: 0xc69be6,
    specular: 0xf6ecff,
    shininess: 85,
  });
}

function brushedSteelShankMaterial(): THREE.MeshPhongMaterial {
  return new THREE.MeshPhongMaterial({
    color: 0xc8d0da,
    specular: 0xf0f6fc,
    shininess: 70,
  });
}

function holderMaterial(finish: HolderFinish): THREE.MeshPhongMaterial {
  switch (finish) {
    case 'nut':
      return new THREE.MeshPhongMaterial({color: 0x090b0d, specular: 0x303844, shininess: 40});
    case 'dark':
      return new THREE.MeshPhongMaterial({color: 0x3a424d, specular: 0x748294, shininess: 40});
    case 'knurled':
      return new THREE.MeshPhongMaterial({color: 0x252a30, specular: 0x525d6b, shininess: 35});
    case 'steel-nut':
      return new THREE.MeshPhongMaterial({color: 0xaab4bf, specular: 0xeef3f8, shininess: 80});
    case 'steel':
    default:
      return new THREE.MeshPhongMaterial({color: 0xb8c2cc, specular: 0xf4f8fc, shininess: 90});
  }
}

/** Builds one holder segment (and optional nut spanner slots + collet, or knurled grip bands) into `group`. */
function addHolderSegment(
    group: THREE.Group,
    seg: HolderSegment,
    index: number,
    z0: number,
    z1: number,
    stepBottom: boolean,
    stepTop: boolean,
    collet?: ColletNoseParams,
) {
  const h = z1 - z0;
  const r0 = seg.bottomDiameterMm / 2;
  const r1 = seg.topDiameterMm / 2;
  const finish: HolderFinish = seg.finish ?? 'steel';
  const isCyl = Math.abs(r0 - r1) < 1e-4;

  if ((finish == 'nut' || finish == 'steel-nut') && isCyl && h >= 5 && r0 >= 4) {
    const r = r0;
    const b = Math.min(0.6, h * 0.08, r * 0.08);
    const slot = nutSlotParams(2 * r, h);
    const ze = Math.min(z1 - b - 0.5, z0 + slot.lengthMm);
    const rIn = Math.max(0.5, r - slot.depthMm - 0.05);
    // Slotted lower part, slots open at the nose face (where the hook spanner engages); with a
    // collet the nose cap leaves the core's front opening free
    const {rim, faces} = nutSlottedGeometry(r, slot.count, slot.widthMm, slot.depthMm, z0, ze, collet ? rIn - 0.2 : undefined);
    // Nut core spanning the whole segment: inside the slot floors from the nose face up, then the
    // solid ring above the slots (small top bevel) whose bottom face closes the slot ends. With a
    // collet, the nose face has the chamfered front opening (lip) in front of the recessed collet.
    const rLip = collet ? collet.lipDiameterMm / 2 : 0, ch = collet?.chamferMm ?? 0;
    const front = collet
        ? [new THREE.Vector2(rLip, z0 + collet.recessMm), new THREE.Vector2(rLip, z0 + ch), new THREE.Vector2(rLip + ch, z0)]
        : [new THREE.Vector2(0, z0)];
    const core = new THREE.Mesh(latheZ([
      ...front,
      new THREE.Vector2(rIn, z0),
      new THREE.Vector2(rIn, ze),
      new THREE.Vector2(r, ze),
      new THREE.Vector2(r, z1 - b),
      new THREE.Vector2(r - b, z1),
      new THREE.Vector2(0, z1),
    ]), holderMaterial(finish));
    core.name = `holder-seg-${index}`;
    group.add(core);
    const band = new THREE.Mesh(rim, holderMaterial(finish));
    band.name = `holder-seg-${index}-nut-slots`;
    group.add(band);
    // Machined slot walls and floors catch a little more light than the black-oxide rim
    const slotColor = finish == 'steel-nut' ? 0x7d8792 : 0x2b323b;
    const slotFaces = new THREE.Mesh(faces, new THREE.MeshPhongMaterial({color: slotColor, specular: 0x8a96a6, shininess: 60}));
    slotFaces.name = `holder-seg-${index}-nut-slot-faces`;
    group.add(slotFaces);
    if (collet) group.add(buildColletGroup(collet, index, z0));
    return;
  }

  if (finish == 'knurled' && isCyl && h >= 8 && r0 >= 5) {
    const r = r0;
    const d = Math.min(0.65, r * 0.035);
    const b = Math.min(0.5, h * 0.06, r * 0.06);
    // Core chuck sleeve with smooth chamfered end collars and recessed groove floor
    const pts: THREE.Vector2[] = [
      new THREE.Vector2(0, z0),
      new THREE.Vector2(r - b, z0),
      new THREE.Vector2(r, z0 + b),
      new THREE.Vector2(r, z0 + h * 0.12),
      new THREE.Vector2(r - d, z0 + h * 0.14),
      new THREE.Vector2(r - d, z0 + h * 0.86),
      new THREE.Vector2(r, z0 + h * 0.88),
      new THREE.Vector2(r, z1 - b),
      new THREE.Vector2(r - b, z1),
      new THREE.Vector2(0, z1),
    ];
    const core = new THREE.Mesh(latheZ(pts), holderMaterial('knurled'));
    core.name = `holder-seg-${index}`;
    group.add(core);

    // 2–3 axial-fluted knurl grip bands separated by circumferential groove rings
    const bands = h >= 30 ? 3 : 2;
    const span0 = z0 + h * 0.15;
    const span1 = z0 + h * 0.85;
    const gap = Math.min(1.6, (span1 - span0) * 0.06);
    const bandH = (span1 - span0 - gap * (bands - 1)) / bands;
    for (let k = 0; k < bands; k++) {
      const bz0 = span0 + k * (bandH + gap);
      const bz1 = bz0 + bandH;
      const grip = new THREE.Mesh(
          knurledBandGeometry(r, d * 0.9, bz0, bz1),
          new THREE.MeshPhongMaterial({color: 0x2d333b, specular: 0x626e7d, shininess: 42}),
      );
      grip.name = `holder-seg-${index}-knurl-${k}`;
      group.add(grip);
    }
    return;
  }

  const mesh = new THREE.Mesh(
      frustumGeometry(r0, r1, z0, z1, stepBottom, stepTop),
      holderMaterial(finish),
  );
  mesh.name = `holder-seg-${index}`;
  group.add(mesh);
}

/**
 * Stable cache key for a tool's 3D assembly ([R261]), incorporating cutter geometry and the
 * currently resolved holder + stickout (including `{tools}` fallback so holder edits in
 * `Tools → Geometry` invalidate the cached mesh on the next `setToolPosition`).
 */
export function toolAssemblyKey(tool: Tool, fallbackHeight = 20): string {
  const resolved = resolveToolHolder(tool);
  if (tool.kind == 'PROBE') {
    const so = resolved ? resolved.stickoutMm : (tool.stickout && tool.stickout > 0 ? tool.stickout : Math.max(fallbackHeight, 60));
    return `probe|${tool.diameter}|${shankDiameterOf(tool)}|${so}|${resolved ? formatHolderComment(resolved.segments) : ''}`;
  }
  if (!resolved) {
    const h = tool.fluteLength || fallbackHeight;
    const shank = tool.fluteLength && Math.abs(shankDiameterOf(tool) - tool.diameter) > 1e-6
        ? shankDiameterOf(tool)
        : undefined;
    return `plain|${tool.shape}|${tool.diameter}|${tool.cornerRadius ?? 0}|${tool.angle}|${h}|${shank ?? ''}|${tool.taper ?? ''}`;
  }
  return `holder|${tool.shape}|${tool.diameter}|${tool.cornerRadius ?? 0}|${tool.angle}|${tool.fluteLength ?? ''}|${shankDiameterOf(tool)}|${tool.taper ?? ''}|${resolved.stickoutMm}|${formatHolderComment(resolved.segments)}|${resolved.holderName ?? ''}`;
}

/** Disposes all geometries and materials inside a tool assembly group and removes all children. */
export function disposeToolGroup(group: THREE.Group): void {
  group.traverse(child => {
    if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) {
        child.material.forEach(m => m.dispose());
      } else {
        child.material.dispose();
      }
    }
  });
  group.clear();
}

export interface ToolAssemblyOptions {
  /** Render a solid metallic carbide + brushed-steel cutter even when no holder is mounted. */
  solidCutter?: boolean;
}

/**
 * Builds (or populates `target` with) the 3D tool assembly with its tip at `(0, 0, 0)` pointing
 * down (`-Z`) and extending upward along `+Z` ([R261]):
 * - Without a holder (unless `options.solidCutter`): single translucent purple cutter/shank mesh.
 * - With a holder (or `options.solidCutter`): bright metallic carbide flutes, brushed-steel shank
 *   up to `stickout`, and revolved holder segments shaded by finish (`nut`, `steel-nut`, `steel`, `dark`, `knurled`).
 */
/** Builds a crisp 3D touch probe (ruby ball tip at z=0, tapered stainless stylus, dark+silver body, shank up to stickout). */
function buildProbeParts(group: THREE.Group, tool: Tool, stickout: number, hasHolder: boolean): void {
  const tipD = Math.max(0.5, tool.diameter || 2);
  const tipR = tipD / 2;
  const shankR = Math.max(1.5, (tool.shankDiameter && tool.shankDiameter > 0 ? tool.shankDiameter : 10) / 2);

  // 1. Glossy ruby spherical ball tip with lowest point at exact z = 0
  const tipGeom = new THREE.SphereGeometry(tipR, 24, 16);
  tipGeom.translate(0, 0, tipR);
  const tip = new THREE.Mesh(
      tipGeom,
      new THREE.MeshPhongMaterial({color: 0xc81d3d, specular: 0xffb8c6, shininess: 120}),
  );
  tip.name = 'probe-tip';
  group.add(tip);

  const stylusStartZ = tipR * 1.45;
  const stemBotR = Math.max(0.3, Math.min(tipR * 0.65, 1.5));

  if (stickout <= tipD + 12) {
    // Very short stickout: tapered stylus straight to stickout
    const topZ = Math.max(stylusStartZ + 1, stickout);
    const stylus = new THREE.Mesh(
        frustumGeometry(stemBotR, Math.max(stemBotR, Math.min(shankR, tipR * 1.5)), stylusStartZ, topZ, false, !hasHolder),
        brushedSteelShankMaterial(),
    );
    stylus.name = 'probe-stylus';
    group.add(stylus);
    return;
  }

  // Proportions: stylus ~42% of stickout, probe body ~44%, upper shank ~14%
  const bodyR = Math.min(Math.max(shankR * 1.8, 16), Math.max(11, stickout * 0.36));
  const zBodyBot = Math.max(tipD + 6, Math.min(stickout * 0.42, stickout - 14));
  const zBodyTop = Math.min(stickout - Math.max(3, stickout * 0.12), zBodyBot + Math.max(10, (stickout - zBodyBot) * 0.78));
  const bodyH = zBodyTop - zBodyBot;

  // 2. Tapered stainless stylus with mounting boss at the base of the probe body
  const bossH = Math.min(4.5, (zBodyBot - stylusStartZ) * 0.25);
  const zBossBot = Math.max(stylusStartZ + 1, zBodyBot - bossH);
  const stemTopR = Math.min(Math.max(stemBotR * 1.4, 1.4), bodyR * 0.28);
  const bossR = Math.min(Math.max(stemTopR * 1.75, 3.0), bodyR * 0.42);
  const stylusPts: THREE.Vector2[] = [
    new THREE.Vector2(0, stylusStartZ),
    new THREE.Vector2(stemBotR, stylusStartZ),
    new THREE.Vector2(stemTopR, zBossBot),
    new THREE.Vector2(bossR, zBossBot + bossH * 0.2),
    new THREE.Vector2(bossR, zBodyBot),
    new THREE.Vector2(0, zBodyBot),
  ];
  const stylus = new THREE.Mesh(latheZ(stylusPts), brushedSteelShankMaterial());
  stylus.name = 'probe-stylus';
  group.add(stylus);

  // 3. Lower silver probe ring / boot
  const ringTopZ = zBodyBot + bodyH * 0.2;
  const ring = new THREE.Mesh(
      frustumGeometry(bodyR * 0.72, bodyR, zBodyBot, ringTopZ, false, false),
      new THREE.MeshPhongMaterial({color: 0xc8d2dc, specular: 0xf4f8fc, shininess: 95}),
  );
  ring.name = 'probe-body-ring';
  group.add(ring);

  // 4. Main dark-anodized probe housing
  const collarBotZ = zBodyTop - bodyH * 0.16;
  const body = new THREE.Mesh(
      frustumGeometry(bodyR, bodyR, ringTopZ, collarBotZ, true, true),
      new THREE.MeshPhongMaterial({color: 0x22272e, specular: 0x566270, shininess: 50}),
  );
  body.name = 'probe-body';
  group.add(body);

  // 5. Upper silver cap tapering cleanly to shank
  const collar = new THREE.Mesh(
      frustumGeometry(bodyR, Math.min(bodyR, Math.max(shankR * 1.2, shankR + 1.5)), collarBotZ, zBodyTop, false, true),
      new THREE.MeshPhongMaterial({color: 0xb8c2cc, specular: 0xf4f8fc, shininess: 90}),
  );
  collar.name = 'probe-collar';
  group.add(collar);

  // 6. Brushed-steel shank up to stickout
  if (stickout - zBodyTop > 1e-4) {
    const shank = new THREE.Mesh(
        frustumGeometry(shankR, shankR, zBodyTop, stickout, false, !hasHolder),
        brushedSteelShankMaterial(),
    );
    shank.name = 'shank';
    group.add(shank);
  }
}

export function buildToolAssembly(
    tool: Tool,
    fallbackHeight = 20,
    target?: THREE.Group,
    options?: ToolAssemblyOptions,
): THREE.Group {
  const group = target ?? new THREE.Group();
  const resolved = resolveToolHolder(tool);

  if (tool.kind == 'PROBE') {
    const stickout = resolved
        ? resolved.stickoutMm
        : (tool.stickout && tool.stickout > 0 ? tool.stickout : Math.max(fallbackHeight, 60));
    buildProbeParts(group, tool, stickout, Boolean(resolved));
    if (!resolved) {
      return group;
    }
    addHolderSegments(group, resolved.segments, stickout);
    return group;
  }

  if (!resolved && !options?.solidCutter) {
    const h = tool.fluteLength || fallbackHeight;
    const shank = tool.fluteLength && Math.abs(shankDiameterOf(tool) - tool.diameter) > 1e-6
        ? shankDiameterOf(tool)
        : undefined;
    const mesh = new THREE.Mesh(toolGeometry(tool, h, shank), plainCutterMaterial());
    mesh.name = 'cutter';
    group.add(mesh);
    return group;
  }

  const stickout = resolved
      ? resolved.stickoutMm
      : (tool.stickout && tool.stickout > 0
          ? tool.stickout
          : Math.max((tool.fluteLength ?? 0) + 5, tool.diameter * 2, 15));
  const tipH = toolTipHeight(tool);
  const rawFluteTop = tool.fluteLength && tool.fluteLength > 0
      ? tool.fluteLength
      : Math.min(stickout * 0.65, Math.max(tool.diameter * 2.5, tipH));
  const fluteTop = Math.max(tipH, Math.min(stickout, rawFluteTop));
  // ER/TG collet nut nose: the collet face shows through the nut's front opening ([R261])
  const collet = resolved
      ? colletNoseParams(resolved.holderName, matchFlange(resolved.segments)?.length == resolved.segments.length
          ? undefined : resolved.segments[0], shankDiameterOf(tool))
      : undefined;

  // 1. Cutting flutes (0..fluteTop)
  const cutterGeom = toolGeometry(tool, fluteTop);
  cutterGeom.computeVertexNormals();
  const cutter = new THREE.Mesh(cutterGeom, carbideCutterMaterial());
  cutter.name = 'cutter';
  group.add(cutter);

  // 2. Brushed-steel shank (fluteTop..stickout), continuing up into the collet bore
  const shankTop = stickout + (collet ? collet.recessMm + 1 : 0);
  if (shankTop - fluteTop > 1e-4) {
    const shankR = shankDiameterOf(tool) / 2;
    const shank = new THREE.Mesh(
        frustumGeometry(shankR, shankR, fluteTop, shankTop, true, !resolved),
        brushedSteelShankMaterial(),
    );
    shank.name = 'shank';
    group.add(shank);
  }

  if (!resolved) {
    return group;
  }

  // 3. Revolved holder segments stacked bottom-up starting at z = stickout
  addHolderSegments(group, resolved.segments, stickout, collet);
  return group;
}

/**
 * Stacks revolved holder segments bottom-up from `z0`; a trailing standard (or legacy) flange
 * ([R287]) is rendered parametrically from `FLANGE_SPECS` as one `holder-flange` mesh (V-groove,
 * drive slots), the CAT orientation spot-face `holder-flange-notch` and the plain gauge neck.
 */
function addHolderSegments(group: THREE.Group, segs: readonly HolderSegment[], z0: number, collet?: ColletNoseParams) {
  const match = matchFlange(segs);
  const spec = match ? FLANGE_SPECS[match.flange] : undefined;
  const bodyCount = match ? segs.length - match.length : segs.length;
  let z = z0;
  for (let i = 0; i < bodyCount; i++) {
    const seg = segs[i];
    const z1 = z + seg.heightMm;
    const next = i + 1 < bodyCount ? segs[i + 1] : spec?.segments[0];
    const stepBottom = i == 0 || Math.abs(segs[i - 1].topDiameterMm - seg.bottomDiameterMm) > 1e-4;
    const stepTop = !next || Math.abs(next.bottomDiameterMm - seg.topDiameterMm) > 1e-4;
    addHolderSegment(group, seg, i, z, z1, stepBottom, stepTop, i == 0 ? collet : undefined);
    z = z1;
  }
  if (!spec) return;
  const {body, notch} = flangeGeometry(spec, z);
  const flangeMesh = new THREE.Mesh(body, holderMaterial('steel'));
  flangeMesh.name = 'holder-flange';
  group.add(flangeMesh);
  if (notch) {
    const notchMesh = new THREE.Mesh(notch, holderMaterial('dark'));
    notchMesh.name = 'holder-flange-notch';
    group.add(notchMesh);
  }
  const neck = spec.segments[spec.segments.length - 1];
  const zNeck = z + spec.flangeThicknessMm;
  addHolderSegment(group, neck, bodyCount + spec.segments.length - 1, zNeck, zNeck + neck.heightMm, true, true);
}
