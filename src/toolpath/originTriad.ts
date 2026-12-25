import * as THREE from 'three';

/**
 * The work-origin axis triad shared by the CAM setup view ([R111]) and the Program view ([R52]):
 * arrows X red, Y green, Z blue, labelled `X`, `Y`, `Z`, drawn on top of everything.
 */

/** Arrow length (mm) for a scene whose largest stock/program dimension is `maxDim`. */
export function triadAxisLength(maxDim: number): number {
  return Math.max(2.5, Math.min(Math.max(maxDim, 1) * 0.22, 40));
}

const AXES: {color: number, css: string, label: string}[] = [
  {color: 0xef4444, css: '#ef4444', label: 'X'},
  {color: 0x22c55e, css: '#22c55e', label: 'Y'},
  {color: 0x3b82f6, css: '#3b82f6', label: 'Z'},
];

/** Builds the triad at `origin` along `basis` (the X, Y and Z directions) with arrows `axisLen` long. */
export function buildOriginTriad(
    origin: THREE.Vector3,
    basis: readonly [THREE.Vector3, THREE.Vector3, THREE.Vector3],
    axisLen: number,
    name: string,
): THREE.Group {
  const group = new THREE.Group();
  group.name = name;
  const headLen = axisLen * 0.22;
  const headWidth = axisLen * 0.085;
  AXES.forEach(({color, css, label}, i) => {
    const dir = basis[i].clone().normalize();
    const arrow = new THREE.ArrowHelper(dir, origin, axisLen, color, headLen, headWidth);
    arrow.name = `axis-${label.toLowerCase()}`;
    arrow.renderOrder = 10;
    (arrow.line.material as THREE.Material).depthTest = false;
    (arrow.cone.material as THREE.Material).depthTest = false;
    arrow.line.renderOrder = 10;
    arrow.cone.renderOrder = 10;
    group.add(arrow);

    const sprite = axisLabelSprite(label, css, axisLen);
    if (sprite) {
      sprite.name = `axis-label-${label.toLowerCase()}`;
      sprite.position.copy(origin).addScaledVector(dir, axisLen * 1.12);
      group.add(sprite);
    }
  });
  return group;
}

function axisLabelSprite(letter: string, color: string, axisLen: number): THREE.Sprite | undefined {
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 96;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    return undefined;
  }
  if (!ctx) return undefined;
  ctx.font = 'bold 64px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 10;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.9)';
  ctx.strokeText(letter, 48, 50);
  ctx.fillStyle = color;
  ctx.fillText(letter, 48, 50);

  const tex = new THREE.CanvasTexture(canvas);
  const mat = new THREE.SpriteMaterial({map: tex, depthTest: false, transparent: true});
  const sprite = new THREE.Sprite(mat);
  sprite.renderOrder = 11;
  const size = axisLen * 0.28;
  sprite.scale.set(size, size, 1);
  return sprite;
}

/** Frees the triad's geometries, materials and label textures. */
export function disposeOriginTriad(group: THREE.Group) {
  group.traverse(obj => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      (m as THREE.SpriteMaterial).map?.dispose();
      m.dispose();
    }
  });
}
