import * as THREE from 'three';
import type {FixtureBoxPart, FixtureGeometry, ViseFixtureGeometry} from '../cam/camHolding';

/**
 * Three.js meshes of a workholding fixture ([R191], [R281]), shared by the CAM viewport ([U63]) and
 * the Program tab's 3D view ([U30]): translucent unlit parts with crisp edges, coloured for the light
 * or dark theme — plain jaw blocks, a Kurt-style vise (cast-iron body with a swooped end, side
 * windows and a slotted base flange, dark jaw bodies with bolted ground-steel jaw plates), or a
 * hollow cylindrical chuck body below stepped jaws. The meshes are in the geometry's frame (model or
 * work coordinates).
 */

type FixturePart = FixtureBoxPart['role'] | 'chuck-body'
  | 'vise-plate' | 'vise-jaw' | 'vise-body' | 'vise-window' | 'vise-base' | 'vise-screw';

interface PartColors {
  fill: number
  edge: number
}

interface PartStyle {
  name: string
  opacity: number
  edgeOpacity: number
  light: PartColors
  /** Lighter fills and edges that stand out on the dark viewer background. */
  dark: PartColors
}

const STYLE: Record<FixturePart, PartStyle> = {
  jaw: {name: 'cam-setup-jaw', opacity: 0.38, edgeOpacity: 0.85, light: {fill: 0x64748b, edge: 0x334155}, dark: {fill: 0x94a3b8, edge: 0xcbd5e1}},
  'jaw-step': {name: 'cam-setup-jaw-step', opacity: 0.34, edgeOpacity: 0.8, light: {fill: 0x64748b, edge: 0x334155}, dark: {fill: 0x94a3b8, edge: 0xcbd5e1}},
  housing: {name: 'cam-setup-vise-housing', opacity: 0.28, edgeOpacity: 0.72, light: {fill: 0x2c5282, edge: 0x1e3a5f}, dark: {fill: 0x4a78c2, edge: 0x93b4e6}},
  bed: {name: 'cam-setup-vise-bed', opacity: 0.22, edgeOpacity: 0.62, light: {fill: 0x1e3a5f, edge: 0x1e293b}, dark: {fill: 0x3b5f94, edge: 0x7f9cc8}},
  parallel: {name: 'cam-setup-vise-parallel', opacity: 0.35, edgeOpacity: 0.75, light: {fill: 0x94a3b8, edge: 0x475569}, dark: {fill: 0xcbd5e1, edge: 0xe2e8f0}},
  'chuck-body': {name: 'cam-setup-chuck-body', opacity: 0.3, edgeOpacity: 0.78, light: {fill: 0x475569, edge: 0x334155}, dark: {fill: 0x8394aa, edge: 0xcbd5e1}},
  // Kurt vise: bright ground-steel plates and cap screws on dark cast iron
  'vise-plate': {name: 'cam-setup-vise-jaw-plate', opacity: 0.42, edgeOpacity: 0.9, light: {fill: 0xa3afbb, edge: 0x475569}, dark: {fill: 0xe2e8f0, edge: 0xf8fafc}},
  'vise-jaw': {name: 'cam-setup-vise-jaw', opacity: 0.36, edgeOpacity: 0.8, light: {fill: 0x3a4048, edge: 0x1c2126}, dark: {fill: 0x6b7480, edge: 0xb8c1cc}},
  'vise-body': {name: 'cam-setup-vise-body', opacity: 0.3, edgeOpacity: 0.75, light: {fill: 0x33383e, edge: 0x15191d}, dark: {fill: 0x5f6873, edge: 0xa9b3be}},
  'vise-window': {name: 'cam-setup-vise-window', opacity: 0.45, edgeOpacity: 0.8, light: {fill: 0x0f1215, edge: 0x0b0d10}, dark: {fill: 0x1f2429, edge: 0x8a949f}},
  'vise-base': {name: 'cam-setup-vise-base', opacity: 0.3, edgeOpacity: 0.72, light: {fill: 0x2a2f35, edge: 0x111418}, dark: {fill: 0x58616c, edge: 0x9ca6b1}},
  'vise-screw': {name: 'cam-setup-vise-screw', opacity: 0.6, edgeOpacity: 0.9, light: {fill: 0x1a1d21, edge: 0x0b0d10}, dark: {fill: 0x2b3036, edge: 0xd1d9e1}},
};

/** The six faces of an 8-corner box (bit 2 = depth, bit 1 = width, bit 0 = height). */
const BOX_QUADS = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];

const colorsOf = (part: FixturePart, dark: boolean): PartColors => dark ? STYLE[part].dark : STYLE[part].light;

type Materials = Map<FixturePart, {fill: THREE.MeshBasicMaterial, edge: THREE.LineBasicMaterial}>;

/** Adds `geom` to `parent` as one fixture part: a translucent fill and its edges above it (materials shared per part). */
function addPart(parent: THREE.Object3D, geom: THREE.BufferGeometry, part: FixturePart, edgeAngle: number, dark: boolean, mats: Materials) {
  const st = STYLE[part];
  let m = mats.get(part);
  if (!m) {
    const colors = colorsOf(part, dark);
    m = {
      fill: new THREE.MeshBasicMaterial({color: colors.fill, transparent: true, opacity: st.opacity, depthWrite: false, side: THREE.DoubleSide}),
      edge: new THREE.LineBasicMaterial({color: colors.edge, transparent: true, opacity: st.edgeOpacity}),
    };
    mats.set(part, m);
  }
  const mesh = new THREE.Mesh(geom, m.fill);
  mesh.name = st.name;
  mesh.renderOrder = 2;
  mesh.userData.fixturePart = part;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, edgeAngle), m.edge);
  edges.renderOrder = 3;
  edges.userData.fixturePart = part;
  edges.userData.fixtureEdge = true;
  parent.add(mesh, edges);
}

const v3 = (c: [number, number, number]) => new THREE.Vector3(...c);

/** Matrix mapping shape space `(x, y, z)` to `origin + x·u + y·v + z·w`. */
const frame = (origin: THREE.Vector3, u: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3) =>
  new THREE.Matrix4().makeBasis(u, v, w).setPosition(origin);

/** Extrudes `shape` by `depth` along +z and maps it with `m`. */
function extrude(shape: THREE.Shape, depth: number, m: THREE.Matrix4, curveSegments = 8): THREE.BufferGeometry {
  const g = new THREE.ExtrudeGeometry(shape, {depth, bevelEnabled: false, curveSegments});
  g.applyMatrix4(m);
  return g;
}

/** A stadium (rounded slot) outline centred at `(cx, cy)`, `len` × `h` with semicircular ends. */
function stadium(path: THREE.Path, cx: number, cy: number, len: number, h: number, clockwise = false) {
  const r = h / 2;
  const half = Math.max(0, len / 2 - r);
  if (!clockwise) {
    path.moveTo(cx - half, cy - r);
    path.lineTo(cx + half, cy - r);
    path.absarc(cx + half, cy, r, -Math.PI / 2, Math.PI / 2, false);
    path.lineTo(cx - half, cy + r);
    path.absarc(cx - half, cy, r, Math.PI / 2, Math.PI * 1.5, false);
  } else {
    path.moveTo(cx - half, cy - r);
    path.absarc(cx - half, cy, r, Math.PI * 1.5, Math.PI / 2, true);
    path.lineTo(cx + half, cy + r);
    path.absarc(cx + half, cy, r, Math.PI / 2, -Math.PI / 2, true);
    path.lineTo(cx - half, cy - r);
  }
}

/** An 8-corner box's origin, unit axes (depth, width, height) and their lengths. */
function boxFrame(c: Array<[number, number, number]>) {
  const o = v3(c[0]);
  const d = v3(c[4]).sub(o), t = v3(c[2]).sub(o), z = v3(c[1]).sub(o);
  return {o, L: d.length(), W: t.length(), H: z.length(), d: d.normalize(), t: t.normalize(), z: z.normalize()};
}

/**
 * A Kurt-style vise from the preset's boxes: the bed box becomes a cast-iron body (flat top, end
 * swooping down toward the base past the jaw farther from its end) with a recessed stadium window on
 * each long side, standing on a wider base flange with rounded ends and two hold-down slots. Jaw
 * housings become dark jaw bodies; jaw plates stay exactly where they are, each with 2 counterbored
 * socket-head cap screws in its clamping face. Parallels are unchanged.
 */
function addKurtVise(group: THREE.Group, fixture: ViseFixtureGeometry, dark: boolean, mats: Materials, addBox: (c: Array<[number, number, number]>, part: FixturePart) => void) {
  const bed = fixture.parts.find(p => p.role == 'bed' && p.corners.length == 8);
  const plates = fixture.parts.filter(p => p.role == 'jaw' && p.corners.length == 8);
  for (const p of fixture.parts) {
    if (p.role == 'jaw') addBox(p.corners, 'vise-plate');
    else if (p.role == 'housing') addBox(p.corners, 'vise-jaw');
    else if (p.role != 'bed') addBox(p.corners, p.role);
  }

  // Two cap-screw heads (hex socket) recessed 0.5 mm into each plate's clamping face
  plates.forEach((plate, i) => {
    const other = plates[1 - i];
    const f = boxFrame(plate.corners);
    if (f.L < 1e-6 || f.W < 1e-6 || f.H < 1e-6) return;
    const otherCenter = other ? boxFrame(other.corners).o.add(v3(other.corners[7])).multiplyScalar(0.5) : undefined;
    const towardOther = otherCenter ? otherCenter.sub(f.o).dot(f.d) : 0;
    const contactAtStart = towardOther < f.L / 2;  // clamping face at depth 0, else at depth L
    const r = Math.max(0.5, Math.min(f.H * 0.16, f.W * 0.11, 8));
    const depth = Math.min(3, f.L * 0.4), inset = Math.min(0.5, f.L * 0.1);
    const head = new THREE.Shape();
    head.absarc(0, 0, r, 0, Math.PI * 2, false);
    const socket = new THREE.Path();
    for (let k = 0; k <= 6; k++) {
      const a = -k * Math.PI / 3;
      if (k == 0) socket.moveTo(r * 0.45 * Math.cos(a), r * 0.45 * Math.sin(a));
      else socket.lineTo(r * 0.45 * Math.cos(a), r * 0.45 * Math.sin(a));
    }
    head.holes.push(socket);
    for (const s of [-1, 1]) {
      const along = contactAtStart ? inset : f.L - inset;
      const origin = f.o.clone().addScaledVector(f.d, along).addScaledVector(f.t, f.W / 2 + s * f.W * 0.3).addScaledVector(f.z, f.H / 2);
      const w = contactAtStart ? f.d.clone() : f.d.clone().negate();
      addPart(group, extrude(head, depth, frame(origin, f.t, f.z, w), 8), 'vise-screw', 25, dark, mats);
    }
  });

  if (!bed) return;
  const b = boxFrame(bed.corners);
  if (b.L < 1e-6 || b.W < 1e-6 || b.H < 1e-6) return;
  // extents of the jaws along the bed: the swoop starts past the jaw body at the longer free end
  let dMin = Infinity, dMax = -Infinity;
  for (const p of fixture.parts) {
    if (p.role != 'jaw' && p.role != 'housing') continue;
    for (const c of p.corners) {
      const s = v3(c).sub(b.o).dot(b.d);
      dMin = Math.min(dMin, s);
      dMax = Math.max(dMax, s);
    }
  }
  if (!Number.isFinite(dMin)) { dMin = 0; dMax = b.L; }
  const swoopAtEnd = b.L - dMax >= dMin;
  // along-bed axis `u` from the plain end (s = 0) toward the swoop
  const origin = swoopAtEnd ? b.o.clone() : b.o.clone().addScaledVector(b.d, b.L);
  const u = swoopAtEnd ? b.d.clone() : b.d.clone().negate();
  const flat = Math.max(0, Math.min(b.L, swoopAtEnd ? dMax : b.L - dMin));
  const H = b.H, baseH = Math.min(fixture.baseHeightMm ?? Math.max(3, Math.min(H * 0.2, 12)), H * 0.9), bodyH = H - baseH;
  // the bed runs on past the jaw bodies (the screw end of a real Kurt) before it swoops down
  const run = Math.max(0, b.L - flat, b.W * 0.45);
  const swoop = H * 1.3;
  const sEnd = flat + run + swoop;
  const endY = baseH + bodyH * 0.18;

  // Body side profile (s, z) extruded across the width, with the swooped end
  const body = new THREE.Shape();
  body.moveTo(0, baseH);
  body.lineTo(sEnd, baseH);
  body.lineTo(sEnd, endY);
  const SEG = 12;
  for (let k = 1; k <= SEG; k++) {
    const a = (k / SEG) * Math.PI / 2;
    body.lineTo(flat + run + swoop * Math.cos(a), endY + (H - endY) * Math.sin(a));
  }
  body.lineTo(0, H);
  addPart(group, extrude(body, b.W, frame(origin, u, b.z, b.t)), 'vise-body', 20, dark, mats);

  // Recessed stadium window low on each long side, 0.3 mm inside the side faces
  const winH = bodyH * 0.36, winBottom = baseH + bodyH * 0.18;
  const winEnd = flat + run + swoop * 0.3;
  const winLen = Math.max(winH * 2.5, (flat + run) * 0.45);
  const win = new THREE.Shape();
  stadium(win, winEnd - winLen / 2, winBottom + winH / 2, winLen, winH);
  const recess = Math.min(3, b.W * 0.05), skin = Math.min(0.3, b.W * 0.01);
  addPart(group, extrude(win, recess, frame(origin.clone().addScaledVector(b.t, skin), u, b.z, b.t)), 'vise-window', 25, dark, mats);
  addPart(group, extrude(win, recess, frame(origin.clone().addScaledVector(b.t, b.W - skin), u, b.z, b.t.clone().negate())), 'vise-window', 25, dark, mats);

  // Wider base flange (s, t) with rounded ends and a hold-down slot in each side ear
  const ear = fixture.baseEarMm ?? Math.max(6, Math.min(b.W * 0.12, 22));
  const s0 = -Math.min(3, b.L * 0.02), s1 = sEnd + Math.min(8, swoop * 0.2);
  const t0 = -ear, t1 = b.W + ear;
  const R = Math.min(ear * 1.3, (t1 - t0) * 0.25, (s1 - s0) * 0.2);
  const base = new THREE.Shape();
  base.moveTo(s0 + R, t0);
  base.lineTo(s1 - R, t0);
  base.absarc(s1 - R, t0 + R, R, -Math.PI / 2, 0, false);
  base.lineTo(s1, t1 - R);
  base.absarc(s1 - R, t1 - R, R, 0, Math.PI / 2, false);
  base.lineTo(s0 + R, t1);
  base.absarc(s0 + R, t1 - R, R, Math.PI / 2, Math.PI, false);
  base.lineTo(s0, t0 + R);
  base.absarc(s0 + R, t0 + R, R, Math.PI, Math.PI * 1.5, false);
  const slotW = ear * 0.45, slotLen = Math.max(slotW * 2.5, (s1 - s0) * 0.12), slotS = (flat + run) * 0.5;
  for (const tc of [-ear / 2, b.W + ear / 2]) {
    const slot = new THREE.Path();
    stadium(slot, slotS, tc, slotLen, slotW, true);
    base.holes.push(slot);
  }
  addPart(group, extrude(base, baseH, frame(origin, u, b.t, b.z)), 'vise-base', 20, dark, mats);
}

/**
 * A `plain`-style vise ([R191]): the preset's boxes as plain blocks — jaw plates, jaw bodies,
 * parallels, and the body box split into the body above a base flange box `baseEarMm` wider each side.
 */
function addPlainVise(fixture: ViseFixtureGeometry, addBox: (c: Array<[number, number, number]>, part: FixturePart) => void) {
  for (const p of fixture.parts) {
    if (p.role != 'bed' || p.corners.length != 8) {
      addBox(p.corners, p.role);
      continue;
    }
    const b = boxFrame(p.corners);
    const baseH = Math.min(fixture.baseHeightMm ?? 0, b.H * 0.9);
    const ear = fixture.baseEarMm ?? 0;
    const at = (d: number, t: number, z: number): [number, number, number] => {
      const v = b.o.clone().addScaledVector(b.d, d).addScaledVector(b.t, t).addScaledVector(b.z, z);
      return [v.x, v.y, v.z];
    };
    const box = (d0: number, d1: number, t0: number, t1: number, z0: number, z1: number) => {
      const c: Array<[number, number, number]> = [];
      for (const d of [d0, d1]) for (const t of [t0, t1]) for (const z of [z0, z1]) c.push(at(d, t, z));
      return c;
    };
    addBox(box(0, b.L, 0, b.W, baseH, b.H), 'bed');
    if (baseH > 0) addBox(box(0, b.L, -ear, b.W + ear, 0, baseH), 'vise-base');
  }
}

/**
 * The fixture as a `cam-setup-jaws` group: one translucent box per jaw block, chuck jaw step and
 * parallel, a Kurt preset vise drawn as a Kurt-style vise ({@link addKurtVise}), and for a chuck its
 * hollow body under `topCenter` along `basis[2]`. Boxes without 8 corners are skipped.
 */
export function buildFixtureGroup(fixture: FixtureGeometry, dark = false): THREE.Group {
  const group = new THREE.Group();
  group.name = 'cam-setup-jaws';
  const mats: Materials = new Map();
  const addBox = (corners: Array<[number, number, number]>, part: FixturePart) => {
    if (corners.length != 8) return;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(corners.flat()), 3));
    geom.setIndex(BOX_QUADS.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]));
    geom.computeVertexNormals();
    addPart(group, geom, part, 1, dark, mats);
  };

  if (fixture.kind == 'chuck') {
    // Metallic-grey cylindrical chuck body with center bore below the jaws
    const outerR = Math.max(fixture.chuckRadiusMm, 1);
    const boreR = Math.max(0, Math.min(fixture.boreRadiusMm, outerR - 0.5));
    const bodyH = Math.max(fixture.bodyHeightMm, 1);
    const bodyShape = new THREE.Shape();
    bodyShape.absarc(0, 0, outerR, 0, Math.PI * 2, false);
    if (boreR >= 0.5) {
      const bore = new THREE.Path();
      bore.absarc(0, 0, boreR, 0, Math.PI * 2, true);
      bodyShape.holes.push(bore);
    }
    const bodyGeom = new THREE.ExtrudeGeometry(bodyShape, {depth: bodyH, bevelEnabled: false, curveSegments: 48});
    bodyGeom.translate(0, 0, -bodyH);
    const bodyGroup = new THREE.Group();
    bodyGroup.name = 'cam-setup-chuck-body-group';
    addPart(bodyGroup, bodyGeom, 'chuck-body', 25, dark, mats);
    bodyGroup.position.set(...fixture.topCenter);
    bodyGroup.setRotationFromMatrix(new THREE.Matrix4().makeBasis(
        new THREE.Vector3(...fixture.basis[0]),
        new THREE.Vector3(...fixture.basis[1]),
        new THREE.Vector3(...fixture.basis[2]),
    ));
    group.add(bodyGroup);
    for (const p of fixture.jaws) addBox(p.corners, p.role);
  } else if (fixture.style == 'kurt' || (fixture.preset && !fixture.style)) {
    addKurtVise(group, fixture, dark, mats, addBox);
  } else if (fixture.style == 'plain') {
    addPlainVise(fixture, addBox);
  } else {
    for (const p of fixture.parts) addBox(p.corners, p.role);
  }
  return group;
}

/** Recolours a group built by {@link buildFixtureGroup} for the light or dark theme. */
export function setFixtureTheme(group: THREE.Object3D, dark: boolean) {
  group.traverse(obj => {
    const part = obj.userData.fixturePart as FixturePart | undefined;
    if (!part) return;
    const colors = colorsOf(part, dark);
    ((obj as THREE.Mesh).material as THREE.MeshBasicMaterial).color.setHex(obj.userData.fixtureEdge ? colors.edge : colors.fill);
  });
}

/** Frees the geometries and (shared) materials of a group built by {@link buildFixtureGroup}. */
export function disposeFixtureGroup(group: THREE.Object3D) {
  const materials = new Set<THREE.Material>();
  group.traverse(obj => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
      obj.geometry.dispose();
      materials.add(obj.material as THREE.Material);
    }
  });
  materials.forEach(m => m.dispose());
}
