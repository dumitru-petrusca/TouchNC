import * as THREE from 'three';
import {detectFlange, FLANGE_SPECS, FlangeSpec, formatHolderComment, HolderFinish, HolderSegment} from '../machine/toolHolders';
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
function latheZ(pts: THREE.Vector2[]): THREE.BufferGeometry {
  const g = new THREE.LatheGeometry(pts, RADIAL_SEGMENTS).rotateX(Math.PI / 2);
  g.computeVertexNormals();
  return g;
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

const FLANGE_ARC_STEPS = 20;
/** CAT orientation notch: a 6 mm wide, 3 mm deep U-notch through the flange rim at +X ([R287]). */
const CAT_NOTCH_HALF_W = 3;
const CAT_NOTCH_DEPTH = 3;

interface FlangeRing {
  pts: [number, number][];
  /** `arc[i]` is true when edge `i → i+1` lies on the round flange rim (smooth normals). */
  arc: boolean[];
}

/**
 * Returns the CCW 2D perimeter of a flange cross-section of radius `r` with two opposing drive
 * slots on ±Y (`spec.driveSlotWidthMm` wide down to `spec.driveSlotFloorMm`) and, on CAT flanges,
 * the orientation notch at +X ([R287]). The point count only depends on `spec`, so rings of
 * different radii can be stitched together.
 */
function flangeRingPoints(r: number, spec: FlangeSpec): FlangeRing {
  const w = Math.min(spec.driveSlotWidthMm / 2, r * 0.85);
  const floorY = Math.min(spec.driveSlotFloorMm, Math.sqrt(Math.max(0, r * r - w * w)) - 0.5);
  const alpha = Math.asin(w / r);
  const pts: [number, number][] = [];
  const arc: boolean[] = [];
  const arcPts = (a0: number, a1: number, steps: number) => {
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((a1 - a0) * i) / steps;
      pts.push([r * Math.cos(a), r * Math.sin(a)]);
      arc.push(i < steps);
    }
  };
  const flat = (...p: [number, number][]) => {
    for (const q of p) {
      pts.push(q);
      arc.push(false);
    }
  };
  // Left arc: +pi/2 + alpha .. 3*pi/2 - alpha (includes -X outer rim), then the -Y drive slot
  arcPts(Math.PI / 2 + alpha, (3 * Math.PI) / 2 - alpha, FLANGE_ARC_STEPS);
  arc[arc.length - 1] = false;
  flat([-w, -floorY], [w, -floorY]);
  // Right arc: -pi/2 + alpha .. +pi/2 - alpha (includes +X outer rim), split by the CAT notch
  if (spec.orientationNotch) {
    const nw = Math.min(CAT_NOTCH_HALF_W, r * 0.3);
    const beta = Math.asin(nw / r);
    const xr = Math.sqrt(Math.max(0, r * r - nw * nw));
    const half = FLANGE_ARC_STEPS / 2;
    arcPts(-Math.PI / 2 + alpha, -beta, half);
    arc[arc.length - 1] = false;
    flat([xr - CAT_NOTCH_DEPTH, -nw], [xr - CAT_NOTCH_DEPTH, nw]);
    arcPts(beta, Math.PI / 2 - alpha, half);
  } else {
    arcPts(-Math.PI / 2 + alpha, Math.PI / 2 - alpha, FLANGE_ARC_STEPS);
  }
  arc[arc.length - 1] = false;
  // +Y drive slot interior corners
  flat([w, floorY], [-w, floorY]);
  return {pts, arc};
}

/**
 * Builds one V-flange segment (`z0..z1`, radii `r0..r1`) of `spec` with its two milled opposing
 * drive slots (±Y) and CAT orientation notch, crisp flat slot walls and optional end caps ([R287]).
 */
function flangeSegmentGeometry(
    r0: number, r1: number, z0: number, z1: number,
    capBottom: boolean, capTop: boolean, spec: FlangeSpec,
): THREE.BufferGeometry {
  const {pts: ring0, arc} = flangeRingPoints(r0, spec);
  const ring1 = flangeRingPoints(r1, spec).pts;
  const positions: number[] = [];
  const normals: number[] = [];

  const pushVert = (x: number, y: number, z: number, nx: number, ny: number, nz: number) => {
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
  };
  const pushFlatQuad = (
      a0: [number, number], b0: [number, number], b1: [number, number], a1: [number, number],
  ) => {
    const ux = b0[0] - a0[0], uy = b0[1] - a0[1], uz = 0;
    const vx = a1[0] - a0[0], vy = a1[1] - a0[1], vz = z1 - z0;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    pushVert(a0[0], a0[1], z0, nx, ny, nz);
    pushVert(b0[0], b0[1], z0, nx, ny, nz);
    pushVert(b1[0], b1[1], z1, nx, ny, nz);
    pushVert(a0[0], a0[1], z0, nx, ny, nz);
    pushVert(b1[0], b1[1], z1, nx, ny, nz);
    pushVert(a1[0], a1[1], z1, nx, ny, nz);
  };

  // Slope normal components for the circular outer arcs
  const dz = z1 - z0;
  const dr = r1 - r0;
  const slopeLen = Math.hypot(dz, dr) || 1;
  const nr = dz / slopeLen;
  const nzSlope = -dr / slopeLen;
  const pushArcQuad = (i0: number, i1: number) => {
    const a0 = ring0[i0], b0 = ring0[i1], b1 = ring1[i1], a1 = ring1[i0];
    const lenA = Math.hypot(a0[0], a0[1]) || 1;
    const lenB = Math.hypot(b0[0], b0[1]) || 1;
    const nAx = (a0[0] / lenA) * nr, nAy = (a0[1] / lenA) * nr;
    const nBx = (b0[0] / lenB) * nr, nBy = (b0[1] / lenB) * nr;
    pushVert(a0[0], a0[1], z0, nAx, nAy, nzSlope);
    pushVert(b0[0], b0[1], z0, nBx, nBy, nzSlope);
    pushVert(b1[0], b1[1], z1, nBx, nBy, nzSlope);
    pushVert(a0[0], a0[1], z0, nAx, nAy, nzSlope);
    pushVert(b1[0], b1[1], z1, nBx, nBy, nzSlope);
    pushVert(a1[0], a1[1], z1, nAx, nAy, nzSlope);
  };

  const n = ring0.length;
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    if (arc[i]) {
      pushArcQuad(i, next);
    } else {
      pushFlatQuad(ring0[i], ring0[next], ring1[next], ring1[i]);
    }
  }

  const appendCap = (ring: [number, number][], z: number, flip: boolean) => {
    const shape = new THREE.Shape();
    ring.forEach(([x, y], idx) => (idx == 0 ? shape.moveTo(x, y) : shape.lineTo(x, y)));
    shape.closePath();
    const cap = new THREE.ShapeGeometry(shape, 1);
    const pos = cap.getAttribute('position') as THREE.BufferAttribute;
    const idx = cap.getIndex();
    const nz = flip ? -1 : 1;
    const emit = (ia: number, ib: number, ic: number) => {
      const order = flip ? [ia, ic, ib] : [ia, ib, ic];
      for (const k of order) pushVert(pos.getX(k), pos.getY(k), z, 0, 0, nz);
    };
    if (idx) {
      for (let t = 0; t < idx.count; t += 3) emit(idx.getX(t), idx.getX(t + 1), idx.getX(t + 2));
    } else {
      for (let t = 0; t < pos.count; t += 3) emit(t, t + 1, t + 2);
    }
    cap.dispose();
  };
  if (capBottom) appendCap(ring0, z0, true);
  if (capTop) appendCap(ring1, z1, false);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return g;
}

/**
 * Extruded 3D collet-nut spanner ring with 6 recessed radial wrench slots, strictly inscribed
 * within outer radius `r` (slot centers offset by 15° so 0°/90°/180°/270° stay on full radius `r`).
 */
function nutSpannerBandGeometry(r: number, depth: number, z0: number, z1: number): THREE.BufferGeometry {
  const slots = 6;
  const rInner = Math.max(r * 0.5, r - depth);
  const slotHalf = (7.5 * Math.PI) / 180;
  const arcSteps = 4;
  const shape = new THREE.Shape();
  let first = true;
  const moveOrLine = (x: number, y: number) => {
    if (first) {
      shape.moveTo(x, y);
      first = false;
    } else {
      shape.lineTo(x, y);
    }
  };
  for (let k = 0; k < slots; k++) {
    const center = ((15 + k * 60) * Math.PI) / 180;
    const nextCenter = ((15 + (k + 1) * 60) * Math.PI) / 180;
    const aSlotStart = center - slotHalf;
    const aSlotEnd = center + slotHalf;
    const aArcEnd = nextCenter - slotHalf;
    // Step into the radial spanner slot, sweep across its floor, step back out
    moveOrLine(r * Math.cos(aSlotStart), r * Math.sin(aSlotStart));
    shape.lineTo(rInner * Math.cos(aSlotStart), rInner * Math.sin(aSlotStart));
    shape.lineTo(rInner * Math.cos(aSlotEnd), rInner * Math.sin(aSlotEnd));
    shape.lineTo(r * Math.cos(aSlotEnd), r * Math.sin(aSlotEnd));
    // Outer arc land between consecutive slots
    for (let s = 1; s < arcSteps; s++) {
      const a = aSlotEnd + ((aArcEnd - aSlotEnd) * s) / arcSteps;
      shape.lineTo(r * Math.cos(a), r * Math.sin(a));
    }
  }
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, {depth: z1 - z0, bevelEnabled: false, curveSegments: 1});
  g.translate(0, 0, z0);
  g.computeVertexNormals();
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
    case 'steel':
    default:
      return new THREE.MeshPhongMaterial({color: 0xb8c2cc, specular: 0xf4f8fc, shininess: 90});
  }
}

/** Builds one holder segment (and optional nut spanner slots or knurled grip bands) into `group`. */
function addHolderSegment(
    group: THREE.Group,
    seg: HolderSegment,
    index: number,
    z0: number,
    z1: number,
    stepBottom: boolean,
    stepTop: boolean,
) {
  const h = z1 - z0;
  const r0 = seg.bottomDiameterMm / 2;
  const r1 = seg.topDiameterMm / 2;
  const finish: HolderFinish = seg.finish ?? 'steel';
  const isCyl = Math.abs(r0 - r1) < 1e-4;

  if (finish == 'nut' && isCyl && h >= 5 && r0 >= 4) {
    const r = r0;
    const d = Math.min(1.4, r * 0.08);
    const b = Math.min(0.6, h * 0.08, r * 0.08);
    // Core nut body with nose bevel, recessed extraction grooves, and top collar
    const pts: THREE.Vector2[] = [
      new THREE.Vector2(0, z0),
      new THREE.Vector2(r - b, z0),
      new THREE.Vector2(r, z0 + b),
      new THREE.Vector2(r, z0 + h * 0.24),
      new THREE.Vector2(r - d, z0 + h * 0.28),
      new THREE.Vector2(r - d, z0 + h * 0.84),
      new THREE.Vector2(r, z0 + h * 0.88),
      new THREE.Vector2(r, z1 - b),
      new THREE.Vector2(r - b, z1),
      new THREE.Vector2(0, z1),
    ];
    const core = new THREE.Mesh(latheZ(pts), holderMaterial('nut'));
    core.name = `holder-seg-${index}`;
    group.add(core);

    // Slotted spanner band wrapping the middle of the collet nut
    const band = new THREE.Mesh(
        nutSpannerBandGeometry(r, d * 0.92, z0 + h * 0.30, z0 + h * 0.82),
        new THREE.MeshPhongMaterial({color: 0x050608, specular: 0x38414e, shininess: 45}),
    );
    band.name = `holder-seg-${index}-nut-slots`;
    group.add(band);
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
  return `holder|${tool.shape}|${tool.diameter}|${tool.cornerRadius ?? 0}|${tool.angle}|${tool.fluteLength ?? ''}|${shankDiameterOf(tool)}|${tool.taper ?? ''}|${resolved.stickoutMm}|${formatHolderComment(resolved.segments)}`;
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
 *   up to `stickout`, and revolved holder segments shaded by finish (`nut`, `steel`, `dark`, `knurled`).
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

  // 1. Cutting flutes (0..fluteTop)
  const cutterGeom = toolGeometry(tool, fluteTop);
  cutterGeom.computeVertexNormals();
  const cutter = new THREE.Mesh(cutterGeom, carbideCutterMaterial());
  cutter.name = 'cutter';
  group.add(cutter);

  // 2. Brushed-steel shank (fluteTop..stickout)
  if (stickout - fluteTop > 1e-4) {
    const shankR = shankDiameterOf(tool) / 2;
    const shank = new THREE.Mesh(
        frustumGeometry(shankR, shankR, fluteTop, stickout, true, !resolved),
        brushedSteelShankMaterial(),
    );
    shank.name = 'shank';
    group.add(shank);
  }

  if (!resolved) {
    return group;
  }

  // 3. Revolved holder segments stacked bottom-up starting at z = stickout
  addHolderSegments(group, resolved.segments, stickout);
  return group;
}

/**
 * Stacks revolved holder segments bottom-up from `z0`; a trailing standard flange ([R287]) is
 * rendered parametrically (V-flange segments with drive slots and CAT orientation notch; the last
 * flange segment is the plain gauge neck).
 */
function addHolderSegments(group: THREE.Group, segs: readonly HolderSegment[], z0: number) {
  const flange = detectFlange(segs);
  const spec = flange ? FLANGE_SPECS[flange] : undefined;
  const flangeStart = spec ? segs.length - spec.segments.length : -1;
  const flangeEnd = spec ? segs.length - 2 : -1;
  let z = z0;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const z1 = z + seg.heightMm;
    if (spec && i >= flangeStart && i <= flangeEnd) {
      const mesh = new THREE.Mesh(
          flangeSegmentGeometry(
              seg.bottomDiameterMm / 2, seg.topDiameterMm / 2, z, z1,
              i == flangeStart, i == flangeEnd, spec,
          ),
          holderMaterial(seg.finish ?? 'steel'),
      );
      mesh.name = `holder-seg-${i}`;
      group.add(mesh);
    } else {
      const stepBottom = i == 0 || Math.abs(segs[i - 1].topDiameterMm - seg.bottomDiameterMm) > 1e-4;
      const stepTop = i == segs.length - 1 || Math.abs(segs[i + 1].bottomDiameterMm - seg.topDiameterMm) > 1e-4;
      addHolderSegment(group, seg, i, z, z1, stepBottom, stepTop);
    }
    z = z1;
  }
}
