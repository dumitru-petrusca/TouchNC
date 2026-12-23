import * as THREE from 'three';
import type {FixtureBoxPart, FixtureGeometry} from '../cam/camHolding';

/**
 * Three.js meshes of a workholding fixture ([R191], [R281]), shared by the CAM viewport ([U63]) and
 * the Program tab's 3D view ([U30]): translucent unlit boxes with crisp edges and, for a chuck, a
 * hollow cylindrical body below the jaws, coloured for the light or dark theme. The meshes are in
 * the geometry's frame (model or work coordinates).
 */

type FixturePart = FixtureBoxPart['role'] | 'chuck-body';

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
};

/** The six faces of an 8-corner box (bit 2 = depth, bit 1 = width, bit 0 = height). */
const BOX_QUADS = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];

const colorsOf = (part: FixturePart, dark: boolean): PartColors => dark ? STYLE[part].dark : STYLE[part].light;

/** Adds `geom` to `parent` as one fixture part: a translucent fill and its edges above it. */
function addPart(parent: THREE.Object3D, geom: THREE.BufferGeometry, part: FixturePart, edgeAngle: number, dark: boolean) {
  const st = STYLE[part];
  const colors = colorsOf(part, dark);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({
    color: colors.fill, transparent: true, opacity: st.opacity, depthWrite: false, side: THREE.DoubleSide,
  }));
  mesh.name = st.name;
  mesh.renderOrder = 2;
  mesh.userData.fixturePart = part;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, edgeAngle),
      new THREE.LineBasicMaterial({color: colors.edge, transparent: true, opacity: st.edgeOpacity}));
  edges.renderOrder = 3;
  edges.userData.fixturePart = part;
  edges.userData.fixtureEdge = true;
  parent.add(mesh, edges);
}

/**
 * The fixture as a `cam-setup-jaws` group: one translucent box per part (jaws, chuck jaw steps,
 * Kurt housings, bed and parallels) and for a chuck its hollow body under `topCenter` along
 * `basis[2]`. Boxes without 8 corners are skipped.
 */
export function buildFixtureGroup(fixture: FixtureGeometry, dark = false): THREE.Group {
  const group = new THREE.Group();
  group.name = 'cam-setup-jaws';
  const addBox = (corners: Array<[number, number, number]>, role: FixtureBoxPart['role']) => {
    if (corners.length != 8) return;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(corners.flat()), 3));
    geom.setIndex(BOX_QUADS.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]));
    geom.computeVertexNormals();
    addPart(group, geom, role, 1, dark);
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
    addPart(bodyGroup, bodyGeom, 'chuck-body', 25, dark);
    bodyGroup.position.set(...fixture.topCenter);
    bodyGroup.setRotationFromMatrix(new THREE.Matrix4().makeBasis(
        new THREE.Vector3(...fixture.basis[0]),
        new THREE.Vector3(...fixture.basis[1]),
        new THREE.Vector3(...fixture.basis[2]),
    ));
    group.add(bodyGroup);
    for (const p of fixture.jaws) addBox(p.corners, p.role);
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

/** Frees the geometries and materials of a group built by {@link buildFixtureGroup}. */
export function disposeFixtureGroup(group: THREE.Object3D) {
  group.traverse(obj => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
      obj.geometry.dispose();
      (obj.material as THREE.Material).dispose();
    }
  });
}
