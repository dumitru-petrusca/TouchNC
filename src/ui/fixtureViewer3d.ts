import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {fixtureGeometryWork, fixturePreview} from '../cam/camHolding';
import type {FixtureParams} from '../cam/fixtures';
import {buildFixtureGroup, disposeFixtureGroup} from '../toolpath/fixtureMesh';

/**
 * Interactive 3D preview of a library fixture for [U97] ([R309]): the fixture as the CAM viewport
 * draws it ([R191]) clamping a translucent sample stock, Z up, orbit/zoom/pan. Throws when WebGL is
 * unavailable (the dialog then shows a text hint).
 */
export class FixtureViewer3D {
  readonly canvas: HTMLCanvasElement;
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly group = new THREE.Group();
  private readonly resizeObserver?: ResizeObserver;
  private rafId: number | null = null;
  private disposed = false;

  constructor(container: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.touchAction = 'none';
    this.canvas.style.cursor = 'grab';
    container.appendChild(this.canvas);

    const w = container.clientWidth || 300, h = container.clientHeight || 300;
    this.camera = new THREE.PerspectiveCamera(30, w / Math.max(h, 1), 1, 20000);
    this.camera.up.set(0, 0, 1);
    this.group.name = 'fixture-preview-assembly';
    this.scene.add(this.group);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = true;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 2.5;
    this.controls.touches = {ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN};
    this.controls.addEventListener('change', this.onChange);

    if (typeof ResizeObserver != 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    }
    this.resize();
  }

  /** Shows `fixture` around its sample stock; `resetCamera` frames it in a 3/4 view. */
  setFixture(fixture: FixtureParams | undefined, resetCamera: boolean): void {
    if (this.disposed) return;
    disposeFixtureGroup(this.group);
    this.group.clear();
    if (fixture) {
      const dark = document.documentElement.dataset.theme == 'dark';
      const {spec, stock} = fixturePreview(fixture);
      const geometry = fixtureGeometryWork(spec);
      if (geometry) this.group.add(buildFixtureGroup(geometry, dark));
      this.group.add(stockMesh(stock, dark));
    }
    if (resetCamera) this.fitCamera();
    this.render();
  }

  private fitCamera(): void {
    const box = new THREE.Box3().setFromObject(this.group);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const dir = new THREE.Vector3(0.9, -1.25, 0.85).normalize();
    // fit the box's 8 corners as seen from `dir`: half extents across and up the view
    const look = dir.clone().negate();
    const right = new THREE.Vector3().crossVectors(look, new THREE.Vector3(0, 0, 1)).normalize();
    const up = new THREE.Vector3().crossVectors(right, look).normalize();
    let halfW = 0, halfH = 0, depth = 0;
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
      const v = new THREE.Vector3(x, y, z).sub(center);
      halfW = Math.max(halfW, Math.abs(v.dot(right)));
      halfH = Math.max(halfH, Math.abs(v.dot(up)));
      depth = Math.max(depth, Math.abs(v.dot(look)));
    }
    const vTan = Math.tan((this.camera.fov * Math.PI) / 360);
    const hTan = vTan * Math.max(0.3, this.camera.aspect || 1);
    const dist = Math.max(halfH / vTan, halfW / hTan) * 1.12 + depth;
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = Math.max(0.5, dist * 0.01);
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
    this.controls.minDistance = dist * 0.2;
    this.controls.maxDistance = dist * 5;
    this.controls.update();
  }

  private resize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth || 300, h = this.container.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
    this.render();
  }

  private readonly onChange = () => this.render();

  render(): void {
    if (this.disposed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (!this.disposed) this.renderer.render(this.scene, this.camera);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.controls.removeEventListener('change', this.onChange);
    this.controls.dispose();
    disposeFixtureGroup(this.group);
    this.renderer.dispose();
    this.canvas.remove();
  }
}

/** The translucent sample stock (box or round bar) with its edges. */
function stockMesh(
  stock: ReturnType<typeof fixturePreview>['stock'],
  dark: boolean,
): THREE.Object3D {
  let geom: THREE.BufferGeometry;
  if (stock.shape == 'box') {
    const size = new THREE.Vector3(...stock.max).sub(new THREE.Vector3(...stock.min));
    geom = new THREE.BoxGeometry(size.x, size.y, size.z);
    geom.translate(...new THREE.Vector3(...stock.min).addScaledVector(size, 0.5).toArray());
  } else {
    geom = new THREE.CylinderGeometry(stock.radius, stock.radius, stock.height, 48);
    geom.rotateX(Math.PI / 2);
    geom.translate(stock.center[0], stock.center[1], stock.center[2] + stock.height / 2);
  }
  const g = new THREE.Group();
  g.name = 'fixture-preview-stock';
  const fill = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({
    color: dark ? 0xfbbf24 : 0xd97706, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide,
  }));
  fill.renderOrder = 1;
  fill.userData.fixturePart = undefined;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 25),
      new THREE.LineBasicMaterial({color: dark ? 0xfcd34d : 0xb45309, transparent: true, opacity: 0.8}));
  g.add(fill, edges);
  return g;
}
