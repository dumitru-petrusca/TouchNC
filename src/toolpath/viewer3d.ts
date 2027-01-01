import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {GCodeModel, MoveKind, Tool} from './gcodeModel';
import {buildToolAssembly, disposeToolGroup, toolAssemblyKey, toolGeometry} from './toolMesh';
export {toolGeometry};
import {StockBox, StockMesh} from './stockBox';
import {DexelTileMesh} from './dexelSim';
import {cssVar} from '../ui/theme';
import {themeChannel} from '../events/eventbus';
import {fixtureGeometryWork} from '../cam/camHolding';
import {buildFixtureGroup, disposeFixtureGroup, setFixtureTheme} from './fixtureMesh';
import {buildOriginTriad, disposeOriginTriad, triadAxisLength} from './originTriad';

export type ViewName = 'top' | 'front' | 'left' | 'right' | 'iso';

export interface ViewerVisibility {
  paths: boolean
  rapids: boolean
  stock: boolean
}

export interface BoxBounds {
  min: [number, number, number]
  max: [number, number, number]
}

/**
 * Bounding box of the currently visible viewer layers (paths, rapids, stock).
 * Falls back to all available geometry only when every visible layer is empty.
 */
export function visibleSceneBounds(
    visibility: ViewerVisibility,
    parts: { paths?: BoxBounds, rapids?: BoxBounds, stock?: BoxBounds, all?: BoxBounds }
): THREE.Box3 {
  const box = new THREE.Box3();
  const add = (b?: { min: number[], max: number[] }) => {
    if (b && isFinite(b.min[0])) {
      box.expandByPoint(new THREE.Vector3(b.min[0], b.min[1], b.min[2]));
      box.expandByPoint(new THREE.Vector3(b.max[0], b.max[1], b.max[2]));
    }
  };
  if (visibility.paths) {
    add(parts.paths);
  }
  if (visibility.rapids) {
    add(parts.rapids);
  }
  if (visibility.stock) {
    add(parts.stock);
  }
  if (box.isEmpty()) {
    add(parts.paths);
    add(parts.stock);
  }
  if (box.isEmpty()) {
    add(parts.all);
  }
  if (box.isEmpty()) {
    box.set(new THREE.Vector3(-50, -50, -10), new THREE.Vector3(50, 50, 10));
  }
  return box;
}

const COLORS = {
  background: 0xffffff,
  feed: new THREE.Color(0x1f5fd6),
  plunge: new THREE.Color(0x00a0a0),
  rapid: new THREE.Color(0xe8590c),
  link: new THREE.Color(0x8b949e),
  done: new THREE.Color(0xb0b0b0),
  stockOutline: 0x999999,
};

const isDarkTheme = () => document.documentElement.dataset.theme == 'dark';

/** A set of line segments drawn with one colour per segment kind, with "already executed" greying. */
class PathLines {
  readonly object: THREE.LineSegments
  private readonly colors: Float32Array
  private readonly kinds: Uint8Array
  readonly offsets: Uint32Array
  private doneCount = 0

  constructor(positions: Float32Array, kinds: Uint8Array, offsets: Uint32Array) {
    this.kinds = kinds;
    this.offsets = offsets;
    this.colors = new Float32Array(positions.length);
    for (let i = 0; i < kinds.length; i++) {
      this.paint(i, false);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.colors, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.object = new THREE.LineSegments(g, new THREE.LineBasicMaterial({vertexColors: true}));
  }

  get bounds(): BoxBounds | undefined {
    const b = this.object.geometry.boundingBox;
    if (!b || b.isEmpty() || !isFinite(b.min.x)) {
      return undefined;
    }
    const z = this.object.position.z;
    return {min: [b.min.x, b.min.y, b.min.z + z], max: [b.max.x, b.max.y, b.max.z + z]};
  }

  private paint(i: number, done: boolean) {
    const k = this.kinds[i];
    const c = done ? COLORS.done : k == MoveKind.Rapid ? COLORS.rapid
        : k == MoveKind.Plunge ? COLORS.plunge : k == MoveKind.Link ? COLORS.link : COLORS.feed;
    for (let k = 0; k < 2; k++) {
      this.colors[6 * i + 3 * k] = c.r;
      this.colors[6 * i + 3 * k + 1] = c.g;
      this.colors[6 * i + 3 * k + 2] = c.b;
    }
  }

  /** Greys out segments whose source text ends before `offset`. Returns true if anything changed. */
  setProgress(offset: number): boolean {
    let n = 0;
    let lo = 0, hi = this.offsets.length;  // first segment with offsets[i] > offset
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.offsets[mid] <= offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    n = lo;
    if (n == this.doneCount) {
      return false;
    }
    const [a, b] = n > this.doneCount ? [this.doneCount, n] : [n, this.doneCount];
    for (let i = a; i < b; i++) {
      this.paint(i, n > this.doneCount);
    }
    this.doneCount = n;
    (this.object.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    return true;
  }

  dispose() {
    this.object.geometry.dispose();
    (this.object.material as THREE.Material).dispose();
  }
}

/** Splits the model's segments into cutting moves and rapids so that rapids can be hidden. */
function splitSegments(model: GCodeModel, rapid: boolean) {
  let count = 0;
  for (let i = 0; i < model.segmentCount; i++) {
    if ((model.kinds[i] == MoveKind.Rapid) == rapid) {
      count++;
    }
  }
  const positions = new Float32Array(count * 6);
  const kinds = new Uint8Array(count);
  const offsets = new Uint32Array(count);
  let j = 0;
  for (let i = 0; i < model.segmentCount; i++) {
    if ((model.kinds[i] == MoveKind.Rapid) == rapid) {
      positions.set(model.positions.subarray(6 * i, 6 * i + 6), 6 * j);
      kinds[j] = model.kinds[i];
      offsets[j] = model.offsets[i];
      j++;
    }
  }
  return new PathLines(positions, kinds, offsets);
}

/**
 * three.js view of a G-code program: toolpaths, the stock (raw outline or simulated result), the
 * workholding fixture of its `(FIXTURE …)` comments ([R281]), the current tool position.
 * Orthographic camera, Z up; drag to orbit, right-drag/two fingers to pan, wheel/pinch to zoom.
 * Renders on demand only.
 */
export class Viewer3D {
  readonly canvas: HTMLCanvasElement
  private readonly container: HTMLElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera: THREE.OrthographicCamera
  private readonly controls: OrbitControls
  private readonly content = new THREE.Group()
  /** The work-origin triad (X0 Y0 Z0), drawn like the CAM setup view's ([R111], [R52]). */
  private axes?: THREE.Group
  private axesLength = 0
  private readonly tool = new THREE.Group()
  private toolKey = ''
  private cuts?: PathLines
  private rapids?: PathLines
  private stockMesh?: THREE.Mesh
  private stockOutline?: THREE.LineSegments
  private liveStockGroup?: THREE.Group
  private liveStockTiles: (THREE.Mesh | undefined)[] = []
  private liveStockMaterial?: THREE.MeshStandardMaterial
  /** The program's vise or chuck ([R281]), shown with the stock layer. */
  private fixture?: THREE.Group
  private model?: GCodeModel
  private stock?: StockBox
  private renderQueued = false
  private readonly resizeObserver: ResizeObserver
  private visibility = {paths: true, rapids: false, stock: true}

  constructor(container: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({antialias: true});
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.touchAction = 'none';
    container.appendChild(this.canvas);

    this.scene.background = new THREE.Color(COLORS.background);
    this.applyTheme();
    themeChannel.register(this.onThemeChange, 'viewer3d');
    this.camera = new THREE.OrthographicCamera(-50, 50, 50, -50, -10000, 10000);
    this.camera.up.set(0, 0, 1);
    this.scene.add(this.camera);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a99, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);  // follows the camera
    key.position.set(0.5, 1, 1);
    this.camera.add(key);
    this.camera.add(key.target);
    key.target.position.set(0, 0, -1);

    this.setAxesSize(25);
    this.scene.add(this.content);

    this.tool.name = 'tool-assembly';
    this.tool.visible = false;
    this.scene.add(this.tool);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.zoomSpeed = 3.5;
    this.controls.screenSpacePanning = true;
    this.controls.touches = {ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN};
    this.controls.addEventListener('change', () => this.render());

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.setView('iso');
  }

  private resize() {
    const w = this.container.clientWidth || 400;
    const h = this.container.clientHeight || 400;
    this.renderer.setSize(w, h, false);
    this.updateFrustum();
    this.render();
  }

  private updateFrustum() {
    const w = this.container.clientWidth || 400;
    const h = this.container.clientHeight || 400;
    // centre the drawing in the area above the toolbar, which overlays the bottom of the canvas
    const reserved = Math.min(this.reservedBottom, h / 3);
    const visible = h - reserved;
    // keep the fitted extents visible whatever the aspect ratio of the view
    const half = Math.max(this.fitHalfHeight, this.fitHalfWidth * visible / w, 1) * 1.1;
    const perPixel = 2 * half / visible;
    this.camera.left = -w / 2 * perPixel;
    this.camera.right = w / 2 * perPixel;
    this.camera.top = half;
    this.camera.bottom = -half - reserved * perPixel;
    this.camera.updateProjectionMatrix();
  }

  /** Height (px) at the bottom of the canvas covered by the toolbar. */
  reservedBottom = 0;

  private fitHalfWidth = 50;
  private fitHalfHeight = 50;

  render() {
    if (this.renderQueued) {
      return;
    }
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      // A viewer in a tab that is not shown is detached ([N4]): drawing it would only cost frames (status
      // reports move the tool 20 times a second). The resize observer renders it when its tab is shown.
      if (!this.canvas.isConnected) {
        return;
      }
      this.renderer.render(this.scene, this.camera);
    });
  }

  // ------------------------------------------------------------------ content

  setModel(model: GCodeModel | undefined) {
    this.setLiveStockActive(false);
    this.cuts?.dispose();
    this.rapids?.dispose();
    this.cuts = this.rapids = undefined;
    this.content.clear();
    this.model = model;
    this.setStock(undefined, undefined);
    this.setFixture(model);
    if (model) {
      this.cuts = splitSegments(model, false);
      this.rapids = splitSegments(model, true);
      // lift the paths a hair so that they are not hidden by the floors they cut (z-fighting)
      this.cuts.object.position.z = this.rapids.object.position.z = 0.02;
      this.content.add(this.cuts.object, this.rapids.object);
      const b = model.bounds;
      this.setAxesSize(Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]));
    }
    this.applyVisibility();
    this.fit();
  }

  /**
   * Draws the program's workholding fixture ([R280], [R281]) in work coordinates, in the CAM
   * viewport's look for the current theme; it does not change the camera framing.
   */
  private setFixture(model: GCodeModel | undefined) {
    if (this.fixture) {
      this.scene.remove(this.fixture);
      disposeFixtureGroup(this.fixture);
      this.fixture = undefined;
    }
    const geometry = model?.fixture && fixtureGeometryWork(model.fixture);
    if (geometry) {
      this.fixture = buildFixtureGroup(geometry, isDarkTheme());
      this.fixture.name = 'program-fixture';
      this.scene.add(this.fixture);
    }
  }

  /** Shows the raw stock outline and, if given, the simulated result. */
  /** Rebuilds the origin triad for a scene whose largest dimension is `maxDim` (mm). */
  private setAxesSize(maxDim: number) {
    const len = triadAxisLength(maxDim);
    if (this.axes && Math.abs(len - this.axesLength) < 1e-6) return;
    if (this.axes) {
      this.scene.remove(this.axes);
      disposeOriginTriad(this.axes);
    }
    this.axesLength = len;
    this.axes = buildOriginTriad(new THREE.Vector3(0, 0, 0),
        [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)], len, 'program-triad');
    this.scene.add(this.axes);
    this.render();
  }

  setStock(stock: StockBox | undefined, mesh: StockMesh | undefined) {
    if (stock) {
      // sized from the stock, like the CAM setup view's triad ([R111])
      this.setAxesSize(Math.max(stock.x1 - stock.x0, stock.y1 - stock.y0, stock.top - stock.bottom));
    }
    if (this.stockMesh) {
      this.scene.remove(this.stockMesh);
      this.stockMesh.geometry.dispose();
      (this.stockMesh.material as THREE.Material).dispose();
      this.stockMesh = undefined;
    }
    if (this.stockOutline) {
      this.scene.remove(this.stockOutline);
      this.stockOutline.geometry.dispose();
      (this.stockOutline.material as THREE.Material).dispose();
      this.stockOutline = undefined;
    }
    this.stock = stock;
    if (stock) {
      const h = stock.top - stock.bottom;
      const cx = (stock.x0 + stock.x1) / 2, cy = (stock.y0 + stock.y1) / 2;
      let edges: THREE.BufferGeometry;
      if (stock.round) {
        // circles at the top and bottom of the outside (and of a tube's hole)
        const pts: number[] = [];
        for (const r of [(stock.x1 - stock.x0) / 2, (stock.inner ?? 0) / 2].filter(r => r > 0)) {
          for (const z of [stock.top, stock.bottom]) {
            for (let k = 0; k < 96; k++) {
              const a0 = 2 * Math.PI * k / 96, a1 = 2 * Math.PI * (k + 1) / 96;
              pts.push(cx + r * Math.cos(a0), cy + r * Math.sin(a0), z, cx + r * Math.cos(a1), cy + r * Math.sin(a1), z);
            }
          }
        }
        edges = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      } else {
        const box = new THREE.BoxGeometry(stock.x1 - stock.x0, stock.y1 - stock.y0, h)
            .translate(cx, cy, (stock.top + stock.bottom) / 2);
        edges = new THREE.EdgesGeometry(box);
        box.dispose();
      }
      this.stockOutline = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({color: COLORS.stockOutline}));
      this.scene.add(this.stockOutline);
    }
    if (mesh) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
      g.setAttribute('color', new THREE.BufferAttribute(mesh.colors, 3));
      if (mesh.index) {
        g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
      }
      if (mesh.normals) {
        g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
      } else {
        g.computeVertexNormals();
      }
      g.computeBoundingBox();
      const m = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.7, metalness: 0, flatShading: !mesh.normals,
      });
      this.stockMesh = new THREE.Mesh(g, m);
      this.scene.add(this.stockMesh);
    }
    this.applyVisibility();
  }

  /**
   * Switches between the static finished-stock mesh and chunked live Dexel simulation tiles ([R156]).
   * Calling `setLiveStockActive(false)` disposes all tile geometries and restores the static stock.
   */
  setLiveStockActive(active: boolean, tileCount = 0) {
    if (!active) {
      if (this.liveStockGroup) {
        for (const tile of this.liveStockTiles) {
          if (tile) {
            tile.geometry.dispose();
          }
        }
        this.liveStockTiles = [];
        this.liveStockGroup.clear();
        this.scene.remove(this.liveStockGroup);
        this.liveStockGroup = undefined;
      }
      if (this.liveStockMaterial) {
        this.liveStockMaterial.dispose();
        this.liveStockMaterial = undefined;
      }
      this.applyVisibility();
      return;
    }
    if (!this.liveStockGroup) {
      this.liveStockGroup = new THREE.Group();
      this.liveStockMaterial = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.7, metalness: 0,
      });
      this.scene.add(this.liveStockGroup);
    } else {
      for (const tile of this.liveStockTiles) {
        if (tile) {
          tile.geometry.dispose();
        }
      }
      this.liveStockGroup.clear();
    }
    this.liveStockTiles = new Array<THREE.Mesh | undefined>(tileCount);
    this.applyVisibility();
  }

  /** Replaces a single dirty spatial tile mesh in the live Dexel stock group. */
  updateLiveStockTile(data: DexelTileMesh) {
    if (!this.liveStockGroup || !this.liveStockMaterial) {
      return;
    }
    const i = data.tileIndex;
    const prev = this.liveStockTiles[i];
    if (prev) {
      this.liveStockGroup.remove(prev);
      prev.geometry.dispose();
      this.liveStockTiles[i] = undefined;
    }
    if (data.positions.length > 0 && data.index.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
      g.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
      g.setIndex(new THREE.BufferAttribute(data.index, 1));
      const mesh = new THREE.Mesh(g, this.liveStockMaterial);
      this.liveStockTiles[i] = mesh;
      this.liveStockGroup.add(mesh);
    }
    this.render();
  }

  setToolPosition(x: number, y: number, z: number, tool: Tool) {
    this.tool.position.set(x, y, z);
    const b = this.model?.bounds;
    const fallbackHeight = b && isFinite(b.max[2]) ? Math.max(10, (b.max[2] - b.min[2]) * 0.6) : 20;
    const key = toolAssemblyKey(tool, fallbackHeight);
    if (key != this.toolKey) {
      this.toolKey = key;
      disposeToolGroup(this.tool);
      buildToolAssembly(tool, fallbackHeight, this.tool);
    }
    this.tool.visible = true;
    this.render();
  }

  /** Greys out the part of the program before this character offset. */
  setProgress(offset: number) {
    const a = this.cuts?.setProgress(offset);
    const b = this.rapids?.setProgress(offset);
    if (a || b) {
      this.render();
    }
  }

  setVisibility(v: Partial<{ paths: boolean, rapids: boolean, stock: boolean }>) {
    Object.assign(this.visibility, v);
    this.applyVisibility();
  }

  getVisibility() {
    return {...this.visibility};
  }

  private applyVisibility() {
    if (this.cuts) {
      this.cuts.object.visible = this.visibility.paths;
    }
    if (this.rapids) {
      this.rapids.object.visible = this.visibility.rapids;
    }
    if (this.fixture) {
      this.fixture.visible = this.visibility.stock;
    }
    if (this.liveStockGroup) {
      this.liveStockGroup.visible = this.visibility.stock;
      if (this.stockMesh) {
        this.stockMesh.visible = false;
      }
      if (this.stockOutline) {
        this.stockOutline.visible = false;
      }
    } else {
      if (this.stockMesh) {
        this.stockMesh.visible = this.visibility.stock;
      }
      if (this.stockOutline) {
        this.stockOutline.visible = this.visibility.stock && !this.stockMesh;
      }
    }
    this.render();
  }

  // ------------------------------------------------------------------ camera

  /** What the camera frames: only the currently visible layers (paths, rapids, stock). */
  private sceneBox(): THREE.Box3 {
    let stock: BoxBounds | undefined;
    const meshBox = this.stockMesh?.geometry.boundingBox;
    if (meshBox && !meshBox.isEmpty() && isFinite(meshBox.min.x)) {
      stock = {min: [meshBox.min.x, meshBox.min.y, meshBox.min.z], max: [meshBox.max.x, meshBox.max.y, meshBox.max.z]};
    } else if (this.stock) {
      stock = {min: [this.stock.x0, this.stock.y0, this.stock.bottom], max: [this.stock.x1, this.stock.y1, this.stock.top]};
    }
    return visibleSceneBounds(this.visibility, {
      paths: this.cuts?.bounds ?? this.model?.feedBounds,
      rapids: this.rapids?.bounds,
      stock,
      all: this.model?.bounds,
    });
  }

  setView(view: ViewName) {
    const dir = {
      top: new THREE.Vector3(0, -1e-4, 1),
      front: new THREE.Vector3(0, -1, 0),
      left: new THREE.Vector3(-1, 0, 0),
      right: new THREE.Vector3(1, 0, 0),
      iso: new THREE.Vector3(1, -1, 0.9),
    }[view];
    this.frame(dir);
  }

  /** Centres and fits the drawing, keeping the current viewing direction. */
  fit() {
    const dir = this.camera.position.clone().sub(this.controls.target);
    this.frame(dir.lengthSq() > 0 ? dir : new THREE.Vector3(1, -1, 0.9));
  }

  /** Looks at the centre of the scene from direction `dir` and zooms so that all of it is visible. */
  private frame(dir: THREE.Vector3) {
    dir = dir.clone().normalize();
    const box = this.sceneBox();
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getBoundingSphere(new THREE.Sphere()).radius || 50;
    this.camera.near = -radius * 20 - 1000;
    this.camera.far = radius * 20 + 1000;
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, radius * 4);
    this.camera.zoom = 1;
    this.camera.lookAt(center);
    this.camera.updateMatrixWorld();

    // fit the box in the view: project its corners onto the camera axes
    const inv = this.camera.matrixWorldInverse;
    let w = 0, h = 0;
    for (let i = 0; i < 8; i++) {
      const p = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
          .applyMatrix4(inv).sub(center.clone().applyMatrix4(inv));
      w = Math.max(w, Math.abs(p.x));
      h = Math.max(h, Math.abs(p.y));
    }
    this.fitHalfWidth = w;
    this.fitHalfHeight = h;
    this.updateFrustum();
    this.controls.update();
    this.render();
  }

  /** Rotates the view around the target: dTheta around Z, dPhi up/down (degrees). */
  rotate(dTheta: number, dPhi: number) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const s = new THREE.Spherical().setFromVector3(new THREE.Vector3(offset.x, offset.z, -offset.y)); // Y-up spherical
    s.theta += THREE.MathUtils.degToRad(dTheta);
    s.phi = THREE.MathUtils.clamp(s.phi - THREE.MathUtils.degToRad(dPhi), 0.001, Math.PI - 0.001);
    const v = new THREE.Vector3().setFromSpherical(s);
    this.camera.position.copy(this.controls.target).add(new THREE.Vector3(v.x, -v.z, v.y));
    this.controls.update();
    this.render();
  }

  private readonly onThemeChange = () => {
    this.applyTheme();
    this.render();
  }

  /** The background (--viewer-bg) and the fixture's colours follow the theme. */
  private applyTheme() {
    const bg = cssVar('--viewer-bg');
    if (bg) {
      (this.scene.background as THREE.Color).set(bg);
    }
    if (this.fixture) {
      setFixtureTheme(this.fixture, isDarkTheme());
    }
  }

  dispose() {
    themeChannel.unregister(this.onThemeChange);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    disposeToolGroup(this.tool);
    this.toolKey = '';
    this.setModel(undefined);
    this.renderer.dispose();
  }
}
