import * as THREE from 'three';
import {formatHolderComment, HolderFinish, HolderSegment} from '../machine/toolHolders';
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
      return new THREE.MeshPhongMaterial({color: 0x111418, specular: 0x4a5564, shininess: 50});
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
        new THREE.MeshPhongMaterial({color: 0x0c0e12, specular: 0x556272, shininess: 55}),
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
    if (child instanceof THREE.Mesh) {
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

/**
 * Builds (or populates `target` with) the 3D tool assembly with its tip at `(0, 0, 0)` pointing
 * down (`-Z`) and extending upward along `+Z` ([R261]):
 * - Without a holder: single translucent purple cutter/shank mesh (identical to legacy look).
 * - With a holder: bright metallic carbide flutes, brushed-steel shank up to `stickout`, and
 *   revolved holder segments shaded by finish (`nut`, `steel`, `dark`, `knurled`).
 */
export function buildToolAssembly(tool: Tool, fallbackHeight = 20, target?: THREE.Group): THREE.Group {
  const group = target ?? new THREE.Group();
  const resolved = resolveToolHolder(tool);

  if (!resolved) {
    const h = tool.fluteLength || fallbackHeight;
    const shank = tool.fluteLength && Math.abs(shankDiameterOf(tool) - tool.diameter) > 1e-6
        ? shankDiameterOf(tool)
        : undefined;
    const mesh = new THREE.Mesh(toolGeometry(tool, h, shank), plainCutterMaterial());
    mesh.name = 'cutter';
    group.add(mesh);
    return group;
  }

  const stickout = resolved.stickoutMm;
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
        frustumGeometry(shankR, shankR, fluteTop, stickout, false, false),
        brushedSteelShankMaterial(),
    );
    shank.name = 'shank';
    group.add(shank);
  }

  // 3. Revolved holder segments stacked bottom-up starting at z = stickout
  let z = stickout;
  const segs = resolved.segments;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const z1 = z + seg.heightMm;
    const stepBottom = i == 0 || Math.abs(segs[i - 1].topDiameterMm - seg.bottomDiameterMm) > 1e-4;
    const stepTop = i == segs.length - 1 || Math.abs(segs[i + 1].bottomDiameterMm - seg.topDiameterMm) > 1e-4;
    addHolderSegment(group, seg, i, z, z1, stepBottom, stepTop);
    z = z1;
  }

  return group;
}
