import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {LineSegments2} from 'three/examples/jsm/lines/LineSegments2.js';
import {LineSegmentsGeometry} from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import {LineMaterial} from 'three/examples/jsm/lines/LineMaterial.js';
import {cssVar} from '../ui/theme';
import {themeChannel} from '../events/eventbus';
import {extractBrepEdgePositions, findFaceForTriangle, StepEdge, StepFace, StepModel, StepPart, traceEdgeContour} from './stepModel';
import type {EvaluatedSetup} from '../cam/camSetup';
import type {FixtureBoxPart, FixtureGeometry} from '../cam/camHolding';
import {GCodeModel, MoveKind, Tool} from '../toolpath/gcodeModel';
import type {StockMesh} from '../toolpath/stockBox';
import type {DexelTileMesh} from '../toolpath/dexelSim';
import type {SimViewer} from '../toolpath/simPlayer';
import {buildToolAssembly, disposeToolGroup, toolAssemblyKey} from '../toolpath/toolMesh';

export interface StepSimulatedStock {
  evalSetup: EvaluatedSetup
  stockMesh: StockMesh
  gcodeModel?: GCodeModel
  showPaths?: boolean
}

export type StepViewName = 'top' | 'front' | 'left' | 'right' | 'iso';

/**
 * A setup's starting stock as a triangle mesh in model coordinates (in-process stock, [R190]); drawn
 * instead of the shared stock primitive when given to {@link StepViewer3D.setSetupOverlay}.
 */
export interface StockSolidMesh {
  positions: Float32Array
  index?: Uint32Array
}

const DEFAULT_PART_COLOR = new THREE.Color(0x9eb2c4);
const FACE_HIGHLIGHT_COLOR = 0x38bdf8;
/** Setup origin reference features and suggested touch points ([R185]). */
const ORIGIN_REF_COLOR = 0xd946ef;
const FACE_HIGHLIGHT_OPACITY = 0.5;
const EDGE_SELECT_COLOR = 0xf59e0b;
const EDGE_SELECT_WIDTH_PX = 3;
const EDGE_HOVER_COLOR = 0x3b82f6;
const EDGE_HOVER_WIDTH_PX = 2;
const SIM_PATH_COLOR = new THREE.Color(0x38bdf8);
const SIM_PATH_DONE_COLOR = new THREE.Color(0xb0b0b0);
/** How close (px) the pointer must be to an edge to hover/pick it: mouse/pen and touch. */
export const EDGE_PICK_PX = 8;
export const EDGE_PICK_TOUCH_PX = 14;
const TAP_THRESHOLD_PX = 6;

interface PartVisual {
  part: StepPart
  mesh: THREE.Mesh
  materials: THREE.Material[]
  edges?: THREE.LineSegments
  visible: boolean
}

export interface SelectionSnapshot {
  faces: StepFace[]
  edges: StepEdge[]
}

function disposeObject(obj: THREE.Object3D) {
  obj.traverse(child => {
    if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) {
        child.material.forEach(m => m.dispose());
      } else {
        child.material.dispose();
      }
    }
  });
}

function colorKey(c: [number, number, number] | undefined): string {
  if (!c) {
    return 'default';
  }
  return `${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)}`;
}

/** Distance (px) from point P to segment AB in 2D, and the parameter t (0..1) of the closest point. */
export function pointSegmentDistance2D(
    px: number, py: number, ax: number, ay: number, bx: number, by: number,
): { dist: number, t: number } {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return {dist: Math.hypot(px - cx, py - cy), t};
}

/** A matrix's identity for change detection (rounded, `-0` as `0`). */
function matrixKey(m: THREE.Matrix4): string {
  return m.elements.map(v => (Math.abs(v) < 1e-9 ? 0 : v).toFixed(6)).join(',');
}

/** Flat segment-pair positions of the polylines of `edges`, as LineSegmentsGeometry expects. */
function edgeSegmentPositions(edges: StepEdge[]): number[] {
  const out: number[] = [];
  for (const e of edges) {
    const p = e.points;
    for (let i = 0; i + 5 < p.length; i += 3) {
      out.push(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5]);
    }
  }
  return out;
}

/**
 * Three.js orthographic Z-up 3D viewer for STEP CAD models.
 * Renders on demand, syncs background to `--viewer-bg`, draws B-rep face boundary edges,
 * supports per-part visibility toggles, edge hover highlighting (thin blue line) and picking,
 * translucent cyan face selection and thin amber edge selection, camera presets, selection
 * framing, and synchronous PNG viewport snapshots.
 */
export class StepViewer3D implements SimViewer {
  readonly canvas: HTMLCanvasElement
  private readonly container: HTMLElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera: THREE.OrthographicCamera
  private readonly controls: OrbitControls
  /**
   * Everything drawn in model coordinates (model, highlights, stock, triad, origin references and
   * the simulation, whose own transform is work → model) hangs under this group, whose matrix is the
   * shown setup's model → work transform (identity: model coordinates, [R193]).
   */
  private readonly workRoot = new THREE.Group()
  private workFrameKey = matrixKey(new THREE.Matrix4())
  private readonly modelGroup = new THREE.Group()
  private readonly faceHighlightGroup = new THREE.Group()
  private readonly edgeHighlightGroup = new THREE.Group()
  private readonly edgeHoverGroup = new THREE.Group()
  private readonly setupOverlayGroup = new THREE.Group()
  private readonly originRefGroup = new THREE.Group()
  private originRefEdgeMaterial?: LineMaterial
  private readonly simStockGroup = new THREE.Group()
  private setupStockGroup?: THREE.Group
  private setupTriadGroup?: THREE.Group
  private simStaticStockObj?: THREE.Mesh
  private simPathsObj?: THREE.LineSegments
  private simPathColors?: Float32Array
  private simPathOffsets?: Uint32Array
  private simPathDoneCount = 0
  private simStockVisible = true
  private simGcodeModel?: GCodeModel
  private liveStockGroup?: THREE.Group
  private liveStockTiles: (THREE.Mesh | undefined)[] = []
  private liveStockMaterial?: THREE.MeshStandardMaterial
  private simToolGroup?: THREE.Group
  private simToolKey = ''
  private simActive = false
  private setupUpAxis: [number, number, number] = [0, 0, 1]
  private readonly edgeSelectMaterial: LineMaterial
  private readonly edgeHoverMaterial: LineMaterial
  private readonly edgeMaterial: THREE.LineBasicMaterial
  private readonly resizeObserver: ResizeObserver
  private readonly raycaster = new THREE.Raycaster()
  private visuals: PartVisual[] = []
  private model?: StepModel
  private selectedFaceIds: number[] = []
  private selectedEdgeIds: number[] = []
  private showEdges = true
  private showAxes = true
  private fitHalfWidth = 50
  private fitHalfHeight = 50
  private renderQueued = false
  private pointerDownPos?: { x: number, y: number, id: number }
  private onSelectionChanged?: (selection: SelectionSnapshot) => void
  private hoveredEdgeId?: number
  private pendingHover?: { x: number, y: number }
  private hoverQueued = false
  /** Called when the hovered edge changes (undefined: none). */
  onHoverChanged?: (edge: StepEdge | undefined) => void

  constructor(container: HTMLElement, onSelectionChanged?: (selection: SelectionSnapshot) => void) {
    this.container = container;
    this.onSelectionChanged = onSelectionChanged;
    this.renderer = new THREE.WebGLRenderer({antialias: true});
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.touchAction = 'none';
    container.appendChild(this.canvas);

    this.scene.background = new THREE.Color(0xffffff);
    this.edgeMaterial = new THREE.LineBasicMaterial({color: 0x1e293b});
    this.applyTheme();
    themeChannel.register(this.onThemeChange, 'step-viewer3d');

    this.camera = new THREE.OrthographicCamera(-50, 50, 50, -50, -10000, 10000);
    this.camera.up.set(0, 0, 1);
    this.scene.add(this.camera);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x707885, 1.35));
    const key = new THREE.DirectionalLight(0xffffff, 1.35);
    key.position.set(0.6, 1, 1);
    this.camera.add(key);
    this.camera.add(key.target);
    key.target.position.set(0, 0, -1);

    const fill = new THREE.DirectionalLight(0xdce6f5, 0.45);
    fill.position.set(-0.8, -0.5, -0.3);
    this.camera.add(fill);
    this.camera.add(fill.target);
    fill.target.position.set(0, 0, -1);

    this.workRoot.name = 'cam-work-root';
    this.workRoot.matrixAutoUpdate = false;
    this.scene.add(this.workRoot);
    this.workRoot.add(this.modelGroup);
    this.workRoot.add(this.faceHighlightGroup);
    this.workRoot.add(this.edgeHighlightGroup);
    this.workRoot.add(this.edgeHoverGroup);
    this.workRoot.add(this.setupOverlayGroup);
    this.originRefGroup.name = 'cam-origin-refs';
    this.workRoot.add(this.originRefGroup);
    this.simStockGroup.name = 'cam-sim-stock';
    this.workRoot.add(this.simStockGroup);

    // Screen-space (pixel width) lines: thin and even at any zoom, unlike WebGL lines (always 1 px).
    // They are drawn as triangle quads, so polygon offset pulls them in front of the two faces that
    // meet at the edge (otherwise half of the line width disappears into them).
    this.edgeSelectMaterial = new LineMaterial({
      color: EDGE_SELECT_COLOR, linewidth: EDGE_SELECT_WIDTH_PX, transparent: true, opacity: 0.95,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
    });
    this.edgeHoverMaterial = new LineMaterial({
      color: EDGE_HOVER_COLOR, linewidth: EDGE_HOVER_WIDTH_PX, transparent: true, opacity: 0.95,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
    });

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.zoomSpeed = 3.5;
    this.controls.screenSpacePanning = true;
    this.controls.touches = {ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN};
    this.controls.addEventListener('change', () => this.render());

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('dblclick', this.onDoubleClick);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.setView('iso');
  }

  resize() {
    const w = this.container.clientWidth || 400;
    const h = this.container.clientHeight || 400;
    this.renderer.setSize(w, h, false);
    this.edgeSelectMaterial?.resolution.set(w, h);
    this.edgeHoverMaterial?.resolution.set(w, h);
    this.originRefEdgeMaterial?.resolution.set(w, h);
    this.updateFrustum();
    this.render();
  }

  private updateFrustum() {
    const w = this.container.clientWidth || 400;
    const h = this.container.clientHeight || 400;
    // centre the drawing in the area above the simulation panel, which overlays the bottom ([R170])
    const reserved = Math.min(this.reserved, h / 3);
    const visible = h - reserved;
    const half = Math.max(this.fitHalfHeight, this.fitHalfWidth * visible / w, 1) * 1.15;
    const perPixel = 2 * half / visible;
    this.camera.left = -w / 2 * perPixel;
    this.camera.right = w / 2 * perPixel;
    this.camera.top = half;
    this.camera.bottom = -half - reserved * perPixel;
    this.camera.updateProjectionMatrix();
  }

  private reserved = 0

  /** Height (px) at the bottom of the view covered by the simulation panel ([R170]). */
  get reservedBottom(): number {
    return this.reserved;
  }

  set reservedBottom(px: number) {
    if (px == this.reserved) {
      return;
    }
    this.reserved = px;
    this.updateFrustum();
    this.render();
  }

  render() {
    if (this.renderQueued) {
      return;
    }
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.renderer.render(this.scene, this.camera);
    });
  }

  /**
   * Synchronously renders a frame and returns the canvas contents as base64 PNG (without data URL
   * prefix). When `view` is given, renders that angle off-screen in the same turn and restores the
   * user's exact camera so the on-screen viewport does not move or flicker ([R101]).
   */
  capturePngBase64(view?: StepViewName | 'fit' | 'selection'): string {
    if (!view) {
      this.renderer.render(this.scene, this.camera);
      const url = this.canvas.toDataURL('image/png');
      const comma = url.indexOf(',');
      return comma >= 0 ? url.slice(comma + 1) : url;
    }
    const saved = {
      position: this.camera.position.clone(),
      quaternion: this.camera.quaternion.clone(),
      up: this.camera.up.clone(),
      zoom: this.camera.zoom,
      near: this.camera.near,
      far: this.camera.far,
      left: this.camera.left,
      right: this.camera.right,
      top: this.camera.top,
      bottom: this.camera.bottom,
      fitHalfWidth: this.fitHalfWidth,
      fitHalfHeight: this.fitHalfHeight,
    };
    const [dir, box] = this.viewDirAndBox(view);
    this.applyCameraFrame(dir, box, false);
    this.renderer.render(this.scene, this.camera);
    const url = this.canvas.toDataURL('image/png');

    this.camera.position.copy(saved.position);
    this.camera.quaternion.copy(saved.quaternion);
    this.camera.up.copy(saved.up);
    this.camera.zoom = saved.zoom;
    this.camera.near = saved.near;
    this.camera.far = saved.far;
    this.camera.left = saved.left;
    this.camera.right = saved.right;
    this.camera.top = saved.top;
    this.camera.bottom = saved.bottom;
    this.fitHalfWidth = saved.fitHalfWidth;
    this.fitHalfHeight = saved.fitHalfHeight;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.renderer.render(this.scene, this.camera);

    const comma = url.indexOf(',');
    return comma >= 0 ? url.slice(comma + 1) : url;
  }

  // ------------------------------------------------------------------ content

  /** Shows `model`; `keepView` keeps the camera (an edited model in place of the same one, [R255]). */
  setModel(model: StepModel | undefined, opts: { keepView?: boolean } = {}) {
    this.setSimulatedStock(undefined);
    this.clearHighlights();
    this.setHoveredEdge(undefined);
    this.selectedFaceIds = [];
    this.selectedEdgeIds = [];
    for (const v of this.visuals) {
      this.modelGroup.remove(v.mesh);
      v.mesh.geometry.dispose();
      v.materials.forEach(m => m.dispose());
      if (v.edges) {
        this.modelGroup.remove(v.edges);
        v.edges.geometry.dispose();
      }
    }
    this.visuals = [];
    this.model = model;

    if (model) {
      for (const part of model.parts) {
        const visual = this.buildPartVisual(part);
        this.visuals.push(visual);
        this.modelGroup.add(visual.mesh);
        if (visual.edges) {
          this.modelGroup.add(visual.edges);
        }
      }
      if (opts.keepView) this.render();
      else this.setView('iso');
    } else {
      this.clearSetupOverlay();
      this.render();
    }
  }

  /**
   * Shows the scene in a setup's work frame (machine view: `+X` right, `+Y` away, `+Z` up, origin at
   * the work origin) or, with `undefined`, in model coordinates ([R193]). Only the root transform
   * changes: picking and selections keep model face/edge ids. When the frame changes and a model is
   * shown, the view is refitted keeping the camera's direction, so the part visibly turns.
   * Returns whether the frame changed.
   */
  setWorkFrame(ev: EvaluatedSetup | undefined): boolean {
    const m = new THREE.Matrix4();
    if (ev) {
      const [bx, by, bz] = ev.basis.map(b => new THREE.Vector3(...b));
      m.makeBasis(bx, by, bz).setPosition(...ev.originModel).invert();
    }
    const key = matrixKey(m);
    if (key == this.workFrameKey) {
      return false;
    }
    this.workFrameKey = key;
    this.workRoot.matrix.copy(m);
    this.workRoot.matrixWorldNeedsUpdate = true;
    this.workRoot.updateMatrixWorld(true);
    if (this.model) {
      this.fit();
    } else {
      this.render();
    }
    return true;
  }

  /** The current model → view transform ([R193]): identity in model coordinates. */
  getWorkFrame(): THREE.Matrix4 {
    return this.workRoot.matrix.clone();
  }

  /** A model-coordinate point in view (world) coordinates. */
  modelToView(p: [number, number, number]): THREE.Vector3 {
    return new THREE.Vector3(...p).applyMatrix4(this.workRoot.matrix);
  }

  /**
   * Draws the selected setup's translucent stock outline, optional workholding fixture ([R191])
   * and WCS origin triad without changing the view ([R111]). `stockSolid` (model coordinates)
   * replaces the shared stock primitive, e.g. the setup's in-process starting stock ([R190]).
   */
  setSetupOverlay(
    ev: EvaluatedSetup | undefined,
    stockSolid?: StockSolidMesh,
    jaws?: Array<Array<[number, number, number]>>,
    fixture?: FixtureGeometry,
  ) {
    this.clearSetupOverlay();
    this.setupUpAxis = ev ? ev.basis[2] : [0, 0, 1];
    if (!ev) {
      this.render();
      return;
    }

    // The shared stock itself, in model coordinates (the view shows the model, [R111], [R188]):
    // the same solid every setup turns into its frame ([R189]).
    const es = ev.stock;
    const rot = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(...es.basis[0]), new THREE.Vector3(...es.basis[1]), new THREE.Vector3(...es.basis[2]));

    // Translucent stock box, cylinder, or hollow tube + crisp outline
    const stockGroup = new THREE.Group();
    stockGroup.name = 'cam-setup-stock';
    const isRound = es.diameter != undefined;
    let stockGeom: THREE.BufferGeometry;
    if (stockSolid && stockSolid.positions.length >= 9) {
      stockGeom = new THREE.BufferGeometry();
      stockGeom.setAttribute('position', new THREE.BufferAttribute(stockSolid.positions, 3));
      if (stockSolid.index) stockGeom.setIndex(new THREE.BufferAttribute(stockSolid.index, 1));
    } else if (es.innerDiameter != undefined && es.diameter != undefined
        && es.innerDiameter > 0 && es.innerDiameter < es.diameter) {
      const outerR = es.diameter / 2;
      const innerR = Math.min(es.innerDiameter / 2, outerR - 0.05);
      const h = Math.max(es.height, 0.01);
      const shape = new THREE.Shape();
      shape.absarc(0, 0, outerR, 0, Math.PI * 2, false);
      const hole = new THREE.Path();
      hole.absarc(0, 0, innerR, 0, Math.PI * 2, true);
      shape.holes.push(hole);
      const g = new THREE.ExtrudeGeometry(shape, {depth: h, bevelEnabled: false, curveSegments: 48});
      g.translate(0, 0, -h / 2);
      stockGeom = g;
    } else if (isRound) {
      const g = new THREE.CylinderGeometry(es.diameter! / 2, es.diameter! / 2, Math.max(es.height, 0.01), 48);
      g.rotateX(Math.PI / 2);
      stockGeom = g;
    } else {
      stockGeom = new THREE.BoxGeometry(
          Math.max(es.size[0], 0.01),
          Math.max(es.size[1], 0.01),
          Math.max(es.size[2], 0.01),
      );
    }
    const fillMat = new THREE.MeshBasicMaterial({
      color: 0xd4a574, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide,
    });
    const fillMesh = new THREE.Mesh(stockGeom, fillMat);
    fillMesh.renderOrder = 2;
    stockGroup.add(fillMesh);

    const edgesGeom = new THREE.EdgesGeometry(stockGeom, isRound || stockSolid ? 25 : 1);
    const edgesMat = new THREE.LineBasicMaterial({color: 0xd97706, transparent: true, opacity: 0.7});
    const edgesLine = new THREE.LineSegments(edgesGeom, edgesMat);
    edgesLine.renderOrder = 3;
    stockGroup.add(edgesLine);

    if (!(stockSolid && stockSolid.positions.length >= 9)) {
      stockGroup.position.set(...es.centerModel);
      stockGroup.setRotationFromMatrix(rot);
    }
    stockGroup.visible = !this.simActive;
    this.setupStockGroup = stockGroup;
    this.setupOverlayGroup.add(stockGroup);

    // Workholding fixture ([R191]): realistic Kurt vise / custom vise / 3-jaw or 4-jaw chuck,
    // or fallback to raw 8-corner jaw boxes. Drawn inside `cam-setup-jaws` without expanding `sceneBox()`.
    if (fixture || (jaws && jaws.length > 0)) {
      const jawGroup = new THREE.Group();
      jawGroup.name = 'cam-setup-jaws';
      const quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
      const boxStyle: Record<FixtureBoxPart['role'], { name: string, fill: number, opacity: number, edge: number, edgeOpacity: number }> = {
        jaw: {name: 'cam-setup-jaw', fill: 0x64748b, opacity: 0.38, edge: 0x334155, edgeOpacity: 0.85},
        'jaw-step': {name: 'cam-setup-jaw-step', fill: 0x64748b, opacity: 0.34, edge: 0x334155, edgeOpacity: 0.8},
        housing: {name: 'cam-setup-vise-housing', fill: 0x2c5282, opacity: 0.28, edge: 0x1e3a5f, edgeOpacity: 0.72},
        bed: {name: 'cam-setup-vise-bed', fill: 0x1e3a5f, opacity: 0.22, edge: 0x1e293b, edgeOpacity: 0.62},
        parallel: {name: 'cam-setup-vise-parallel', fill: 0x94a3b8, opacity: 0.35, edge: 0x475569, edgeOpacity: 0.75},
      };
      const addBoxPart = (corners: Array<[number, number, number]>, role: FixtureBoxPart['role']) => {
        if (corners.length != 8) return;
        const st = boxStyle[role];
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(corners.flat()), 3));
        geom.setIndex(quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]));
        geom.computeVertexNormals();
        const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({
          color: st.fill, transparent: true, opacity: st.opacity, depthWrite: false, side: THREE.DoubleSide,
        }));
        mesh.name = st.name;
        mesh.renderOrder = 2;
        jawGroup.add(mesh);
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 1),
            new THREE.LineBasicMaterial({color: st.edge, transparent: true, opacity: st.edgeOpacity}));
        edges.renderOrder = 3;
        jawGroup.add(edges);
      };

      if (fixture?.kind == 'chuck') {
        // Metallic-grey cylindrical chuck body with center bore below stockBottomZ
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
        const bodyMesh = new THREE.Mesh(bodyGeom, new THREE.MeshBasicMaterial({
          color: 0x475569, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide,
        }));
        bodyMesh.name = 'cam-setup-chuck-body';
        bodyMesh.renderOrder = 2;
        const bodyEdges = new THREE.LineSegments(new THREE.EdgesGeometry(bodyGeom, 25),
            new THREE.LineBasicMaterial({color: 0x334155, transparent: true, opacity: 0.78}));
        bodyEdges.renderOrder = 3;
        const bodyGroup = new THREE.Group();
        bodyGroup.name = 'cam-setup-chuck-body-group';
        bodyGroup.add(bodyMesh, bodyEdges);
        bodyGroup.position.set(...fixture.topCenterModel);
        const fRot = new THREE.Matrix4().makeBasis(
            new THREE.Vector3(...fixture.basis[0]),
            new THREE.Vector3(...fixture.basis[1]),
            new THREE.Vector3(...fixture.basis[2]),
        );
        bodyGroup.setRotationFromMatrix(fRot);
        jawGroup.add(bodyGroup);
        for (const p of fixture.jaws) addBoxPart(p.corners, p.role);
      } else if (fixture?.kind == 'vise') {
        for (const p of fixture.parts) addBoxPart(p.corners, p.role);
      } else if (jaws) {
        for (const corners of jaws) addBoxPart(corners, 'jaw');
      }
      this.setupOverlayGroup.add(jawGroup);
    }

    // Origin axis triad (X red, Y green, Z blue, labelled X, Y, Z)
    const triadGroup = new THREE.Group();
    triadGroup.name = 'cam-setup-triad';
    triadGroup.visible = this.showAxes;
    const origin = new THREE.Vector3(...ev.originModel);
    const maxDim = Math.max(ev.stockSize[0], ev.stockSize[1], ev.stockSize[2], 1);
    const axisLen = Math.max(2.5, Math.min(maxDim * 0.22, 40));
    const headLen = axisLen * 0.22;
    const headWidth = axisLen * 0.085;

    const addAxis = (dir: THREE.Vector3, color: number, cssColor: string, label: string) => {
      const arrow = new THREE.ArrowHelper(dir, origin, axisLen, color, headLen, headWidth);
      arrow.name = `axis-${label.toLowerCase()}`;
      arrow.renderOrder = 10;
      (arrow.line.material as THREE.Material).depthTest = false;
      (arrow.cone.material as THREE.Material).depthTest = false;
      arrow.line.renderOrder = 10;
      arrow.cone.renderOrder = 10;
      triadGroup.add(arrow);

      const sprite = this.makeAxisLabelSprite(label, cssColor, axisLen);
      if (sprite) {
        sprite.name = `axis-label-${label.toLowerCase()}`;
        sprite.position.copy(origin).addScaledVector(dir, axisLen * 1.12);
        triadGroup.add(sprite);
      }
    };
    addAxis(new THREE.Vector3(...ev.basis[0]), 0xef4444, '#ef4444', 'X');
    addAxis(new THREE.Vector3(...ev.basis[1]), 0x22c55e, '#22c55e', 'Y');
    addAxis(new THREE.Vector3(...ev.basis[2]), 0x3b82f6, '#3b82f6', 'Z');

    this.setupTriadGroup = triadGroup;
    this.setupOverlayGroup.add(triadGroup);
    this.render();
  }

  private makeAxisLabelSprite(letter: string, color: string, axisLen: number): THREE.Sprite | undefined {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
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

  private clearSetupOverlay() {
    this.setupStockGroup = undefined;
    this.setupTriadGroup = undefined;
    this.setupOverlayGroup.traverse(obj => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      for (const m of mats) {
        if ((m as THREE.SpriteMaterial).map) (m as THREE.SpriteMaterial).map!.dispose();
        m.dispose();
      }
    });
    while (this.setupOverlayGroup.children.length > 0) {
      this.setupOverlayGroup.remove(this.setupOverlayGroup.children[0]);
    }
  }

  /** Whether the viewport is currently displaying a simulated stock result ([R119]). */
  isSimulatedStockActive(): boolean {
    return this.simActive;
  }

  /**
   * Switches the viewport in place between the STEP CAD model (`sim = undefined`) and just the
   * simulated stock (+ XYZ origin triad and optional toolpath lines) in the setup's coordinate
   * frame ([R119]).
   */
  setSimulatedStock(sim: StepSimulatedStock | undefined) {
    this.clearLiveStock();
    disposeObject(this.simStockGroup);
    this.simStockGroup.clear();
    this.simStaticStockObj = undefined;
    this.simPathsObj = undefined;
    this.simPathColors = undefined;
    this.simPathOffsets = undefined;
    this.simPathDoneCount = 0;
    this.simGcodeModel = undefined;

    if (!sim) {
      this.simActive = false;
      this.modelGroup.visible = true;
      this.faceHighlightGroup.visible = true;
      this.edgeHighlightGroup.visible = true;
      this.edgeHoverGroup.visible = true;
      this.originRefGroup.visible = true;
      if (this.setupStockGroup) {
        this.setupStockGroup.visible = true;
      }
      this.render();
      return;
    }

    const built = this.populateSimGroup(this.simStockGroup, sim);
    this.simStaticStockObj = built.stockMeshObj;
    this.simStaticStockObj.visible = this.simStockVisible;
    this.simPathsObj = built.pathsObj;
    this.simPathColors = built.pathColors;
    this.simPathOffsets = built.pathOffsets;
    this.simPathDoneCount = 0;
    this.simGcodeModel = sim.gcodeModel;

    this.simActive = true;
    this.setHoveredEdge(undefined);
    this.modelGroup.visible = false;
    this.faceHighlightGroup.visible = false;
    this.edgeHighlightGroup.visible = false;
    this.edgeHoverGroup.visible = false;
    this.originRefGroup.visible = false;
    if (this.setupStockGroup) {
      this.setupStockGroup.visible = false;
    }
    this.render();
  }

  private clearLiveStock() {
    if (this.liveStockGroup) {
      for (const tile of this.liveStockTiles) {
        if (tile) {
          tile.geometry.dispose();
        }
      }
      this.liveStockTiles = [];
      this.liveStockGroup.clear();
      this.simStockGroup.remove(this.liveStockGroup);
      this.liveStockGroup = undefined;
    }
    if (this.liveStockMaterial) {
      this.liveStockMaterial.dispose();
      this.liveStockMaterial = undefined;
    }
    if (this.simToolGroup) {
      this.simStockGroup.remove(this.simToolGroup);
      disposeToolGroup(this.simToolGroup);
      this.simToolGroup = undefined;
      this.simToolKey = '';
    }
  }

  /**
   * Switches between the static finished-stock mesh and chunked live Dexel simulation tiles
   * inside the active setup's coordinate frame ([R155], [R158]).
   */
  setLiveStockActive(active: boolean, tileCount = 0) {
    if (!active) {
      this.clearLiveStock();
      this.setProgress(-1);
      if (this.simStaticStockObj) {
        this.simStaticStockObj.visible = this.simStockVisible;
      }
      this.render();
      return;
    }
    if (!this.liveStockGroup) {
      this.liveStockGroup = new THREE.Group();
      this.liveStockGroup.name = 'cam-sim-live-stock';
      this.liveStockMaterial = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.7,
        metalness: 0,
      });
      this.simStockGroup.add(this.liveStockGroup);
    } else {
      for (const tile of this.liveStockTiles) {
        if (tile) {
          tile.geometry.dispose();
        }
      }
      this.liveStockGroup.clear();
    }
    this.liveStockTiles = new Array<THREE.Mesh | undefined>(tileCount);
    this.liveStockGroup.visible = this.simStockVisible;
    if (this.simStaticStockObj) {
      this.simStaticStockObj.visible = false;
    }
    this.render();
  }

  /** Replaces a single dirty spatial tile mesh in the live Dexel stock group ([R155], [R158]). */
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

  /** Positions and updates the 3D cutter & holder assembly in the active setup's work coordinate frame ([R158], [R261]). */
  setToolPosition(x: number, y: number, z: number, tool: Tool) {
    if (!this.simToolGroup) {
      this.simToolGroup = new THREE.Group();
      this.simToolGroup.name = 'cam-sim-tool';
      this.simStockGroup.add(this.simToolGroup);
    }
    this.simToolGroup.position.set(x, y, z);
    const b = this.simGcodeModel?.bounds;
    const fallbackHeight = b && isFinite(b.max[2]) ? Math.max(10, (b.max[2] - b.min[2]) * 0.6) : 20;
    const key = toolAssemblyKey(tool, fallbackHeight);
    if (key != this.simToolKey) {
      this.simToolKey = key;
      disposeToolGroup(this.simToolGroup);
      buildToolAssembly(tool, fallbackHeight, this.simToolGroup);
    }
    this.simToolGroup.visible = true;
    this.render();
  }

  /** Greys out cutting toolpath segments executed up to `offset` (`< 0` resets all to unexecuted). */
  setProgress(offset: number) {
    if (!this.simPathsObj || !this.simPathColors || !this.simPathOffsets) {
      return;
    }
    let n = 0;
    if (offset >= 0) {
      let lo = 0, hi = this.simPathOffsets.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.simPathOffsets[mid] <= offset) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      n = lo;
    }
    if (n == this.simPathDoneCount) {
      return;
    }
    const done = n > this.simPathDoneCount;
    const c = done ? SIM_PATH_DONE_COLOR : SIM_PATH_COLOR;
    const [a, b] = done ? [this.simPathDoneCount, n] : [n, this.simPathDoneCount];
    for (let i = a; i < b; i++) {
      for (let k = 0; k < 2; k++) {
        this.simPathColors[6 * i + 3 * k] = c.r;
        this.simPathColors[6 * i + 3 * k + 1] = c.g;
        this.simPathColors[6 * i + 3 * k + 2] = c.b;
      }
    }
    this.simPathDoneCount = n;
    (this.simPathsObj.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    this.render();
  }

  /**
   * Renders a simulated stock (and optional toolpath lines) from a preset view into a base64 PNG
   * without changing what the user sees: the stock is built in a temporary group, the live scene's
   * visibility and camera are swapped and fully restored within the same synchronous call, so the
   * on-screen viewport, camera, selection and any shown simulation are unchanged ([R123]).
   * Returns undefined when WebGL capture fails.
   */
  captureSimulatedStockPng(sim: StepSimulatedStock, view: StepViewName): string | undefined {
    const temp = new THREE.Group();
    temp.name = 'cam-sim-capture';
    const {pathsObj: paths} = this.populateSimGroup(temp, sim);
    if (paths) paths.visible = !!sim.showPaths;
    const hidden: THREE.Object3D[] = [
      this.modelGroup, this.faceHighlightGroup, this.edgeHighlightGroup, this.edgeHoverGroup,
      this.simStockGroup, this.setupOverlayGroup,
    ];
    const savedVisible = hidden.map(o => o.visible);
    const saved = {
      position: this.camera.position.clone(),
      quaternion: this.camera.quaternion.clone(),
      up: this.camera.up.clone(),
      zoom: this.camera.zoom,
      near: this.camera.near,
      far: this.camera.far,
      left: this.camera.left,
      right: this.camera.right,
      top: this.camera.top,
      bottom: this.camera.bottom,
      fitHalfWidth: this.fitHalfWidth,
      fitHalfHeight: this.fitHalfHeight,
    };
    let url: string | undefined;
    try {
      hidden.forEach(o => o.visible = false);
      this.workRoot.add(temp);
      temp.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(temp);
      const [dir] = this.viewDirAndBox(view);
      if (!box.isEmpty()) {
        this.applyCameraFrame(dir, box, false);
      }
      this.renderer.render(this.scene, this.camera);
      url = this.canvas.toDataURL('image/png');
    } catch {
      url = undefined;
    } finally {
      this.workRoot.remove(temp);
      disposeObject(temp);
      hidden.forEach((o, i) => o.visible = savedVisible[i]);
      this.camera.position.copy(saved.position);
      this.camera.quaternion.copy(saved.quaternion);
      this.camera.up.copy(saved.up);
      this.camera.zoom = saved.zoom;
      this.camera.near = saved.near;
      this.camera.far = saved.far;
      this.camera.left = saved.left;
      this.camera.right = saved.right;
      this.camera.top = saved.top;
      this.camera.bottom = saved.bottom;
      this.fitHalfWidth = saved.fitHalfWidth;
      this.fitHalfHeight = saved.fitHalfHeight;
      this.camera.updateProjectionMatrix();
      this.camera.updateMatrixWorld();
      this.renderer.render(this.scene, this.camera);
    }
    if (!url || !url.startsWith('data:image/png')) return undefined;
    const comma = url.indexOf(',');
    return comma >= 0 ? url.slice(comma + 1) : undefined;
  }

  /** Adds the simulated stock mesh (+ toolpath lines) to `group` in the setup's frame. */
  private populateSimGroup(group: THREE.Group, sim: StepSimulatedStock): {
    stockMeshObj: THREE.Mesh
    pathsObj?: THREE.LineSegments
    pathColors?: Float32Array
    pathOffsets?: Uint32Array
  } {
    let pathsObj: THREE.LineSegments | undefined;
    let pathColors: Float32Array | undefined;
    let pathOffsets: Uint32Array | undefined;
    const mesh = sim.stockMesh;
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
      vertexColors: true,
      roughness: 0.7,
      metalness: 0,
      flatShading: !mesh.normals,
    });
    const stockMeshObj = new THREE.Mesh(g, m);
    stockMeshObj.name = 'cam-sim-stock-mesh';
    group.add(stockMeshObj);

    if (sim.gcodeModel && sim.gcodeModel.segmentCount > 0) {
      const pos = sim.gcodeModel.positions;
      const kinds = sim.gcodeModel.kinds;
      const srcOffsets = sim.gcodeModel.offsets;
      let count = 0;
      for (let i = 0; i < kinds.length; i++) {
        if (kinds[i] != MoveKind.Rapid) count++;
      }
      if (count > 0) {
        const cutPts = new Float32Array(count * 6);
        const colors = new Float32Array(count * 6);
        const offsets = new Uint32Array(count);
        let j = 0;
        for (let i = 0; i < kinds.length; i++) {
          if (kinds[i] == MoveKind.Rapid) continue;
          cutPts.set(pos.subarray(6 * i, 6 * i + 6), 6 * j);
          for (let k = 0; k < 2; k++) {
            colors[6 * j + 3 * k] = SIM_PATH_COLOR.r;
            colors[6 * j + 3 * k + 1] = SIM_PATH_COLOR.g;
            colors[6 * j + 3 * k + 2] = SIM_PATH_COLOR.b;
          }
          offsets[j] = srcOffsets[i];
          j++;
        }
        const pg = new THREE.BufferGeometry();
        pg.setAttribute('position', new THREE.BufferAttribute(cutPts, 3));
        pg.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        const pm = new THREE.LineBasicMaterial({vertexColors: true});
        const lines = new THREE.LineSegments(pg, pm);
        lines.name = 'cam-sim-paths';
        lines.position.z = 0.02;  // avoid z-fighting on cut floors
        lines.visible = !!sim.showPaths;
        pathsObj = lines;
        pathColors = colors;
        pathOffsets = offsets;
        group.add(lines);
      }
    }

    const ev = sim.evalSetup;
    const rot = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(...ev.basis[0]),
        new THREE.Vector3(...ev.basis[1]),
        new THREE.Vector3(...ev.basis[2]),
    );
    group.position.set(...ev.originModel);
    group.setRotationFromMatrix(rot);
    return {stockMeshObj, pathsObj, pathColors, pathOffsets};
  }

  /** Shows or hides cutting toolpath lines over the simulated stock ([R119]). */
  setSimulatedPathsVisible(show: boolean) {
    if (this.simPathsObj) {
      this.simPathsObj.visible = show;
      this.render();
    }
  }

  /** Shows or hides the simulated stock mesh (static or live Dexel tiles), e.g. toolpath-only ([R119], [R158]). */
  setSimulatedStockVisible(show: boolean) {
    this.simStockVisible = show;
    if (this.liveStockGroup) {
      this.liveStockGroup.visible = show;
      if (this.simStaticStockObj) {
        this.simStaticStockObj.visible = false;
      }
      this.render();
      return;
    }
    if (this.simStaticStockObj) {
      this.simStaticStockObj.visible = show;
      this.render();
    }
  }

  private buildPartVisual(part: StepPart): PartVisual {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
    if (part.normals) {
      geom.setAttribute('normal', new THREE.BufferAttribute(part.normals, 3));
    }
    geom.setIndex(new THREE.BufferAttribute(part.indexBuffer, 1));
    if (!part.normals) {
      geom.computeVertexNormals();
    }
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const matMap = new Map<string, number>();
    const materials: THREE.Material[] = [];
    const materialFor = (rgb: [number, number, number] | undefined): number => {
      const k = colorKey(rgb);
      let idx = matMap.get(k);
      if (idx == undefined) {
        const color = rgb ? new THREE.Color(rgb[0], rgb[1], rgb[2]) : DEFAULT_PART_COLOR;
        const mat = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.45,
          metalness: 0.12,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
        idx = materials.length;
        materials.push(mat);
        matMap.set(k, idx);
      }
      return idx;
    };

    let groupStart = -1;
    let groupEnd = -1;
    let groupMat = -1;
    for (const face of part.faces) {
      const matIdx = materialFor(face.color ?? part.color);
      if (matIdx == groupMat && face.firstTriangle == groupEnd + 1) {
        groupEnd = face.lastTriangle;
      } else {
        if (groupMat >= 0) {
          geom.addGroup(groupStart * 3, (groupEnd - groupStart + 1) * 3, groupMat);
        }
        groupStart = face.firstTriangle;
        groupEnd = face.lastTriangle;
        groupMat = matIdx;
      }
    }
    if (groupMat >= 0) {
      geom.addGroup(groupStart * 3, (groupEnd - groupStart + 1) * 3, groupMat);
    }

    const mesh = new THREE.Mesh(geom, materials.length == 1 ? materials[0] : materials);
    mesh.name = part.name;
    mesh.userData.partIndex = part.index;

    let edges: THREE.LineSegments | undefined;
    const edgeCoords = extractBrepEdgePositions(part);
    if (edgeCoords.length > 0) {
      const edgeGeom = new THREE.BufferGeometry();
      edgeGeom.setAttribute('position', new THREE.BufferAttribute(edgeCoords, 3));
      edges = new THREE.LineSegments(edgeGeom, this.edgeMaterial);
      edges.visible = this.showEdges;
      edges.renderOrder = 1;
    }

    return {part, mesh, materials, edges, visible: true};
  }

  setPartVisible(partIndex: number, visible: boolean) {
    const v = this.visuals[partIndex];
    if (!v) {
      return;
    }
    v.visible = visible;
    v.mesh.visible = visible;
    if (v.edges) {
      v.edges.visible = visible && this.showEdges;
    }
    this.rebuildFaceHighlights();
    this.rebuildEdgeHighlights();
    if (!visible && this.hoveredEdgeId != undefined && this.model?.edges[this.hoveredEdgeId - 1]?.meshIndex == partIndex) {
      this.setHoveredEdge(undefined);
    }
    this.render();
  }

  setShowEdges(show: boolean) {
    this.showEdges = show;
    for (const v of this.visuals) {
      if (v.edges) {
        v.edges.visible = v.visible && show;
      }
    }
    this.render();
  }

  getShowEdges(): boolean {
    return this.showEdges;
  }

  setShowAxes(show: boolean) {
    this.showAxes = show;
    if (this.setupTriadGroup) {
      this.setupTriadGroup.visible = show;
    }
    this.render();
  }

  getShowAxes(): boolean {
    return this.showAxes;
  }

  // ------------------------------------------------------------------ face & edge selection

  getSelectedFaceIds(): number[] {
    return [...this.selectedFaceIds];
  }

  getSelectedEdgeIds(): number[] {
    return [...this.selectedEdgeIds];
  }

  getHoveredEdgeId(): number | undefined {
    return this.hoveredEdgeId;
  }

  getSelection(): SelectionSnapshot {
    if (!this.model) {
      return {faces: [], edges: []};
    }
    return {
      faces: this.selectedFaceIds.map(id => this.model!.faces[id - 1]).filter(Boolean),
      edges: this.selectedEdgeIds.map(id => this.model!.edges[id - 1]).filter(Boolean),
    };
  }

  /** Convenience single-face setter (replaces face selection). */
  selectFace(faceId: number | undefined): StepFace | undefined {
    const faces = this.selectFaces(faceId == undefined ? [] : [faceId]);
    return faces[0];
  }

  /** Selects and highlights the given 1-based face IDs in cyan. */
  selectFaces(faceIds: number[]): StepFace[] {
    if (!this.model) {
      this.selectedFaceIds = [];
      this.rebuildFaceHighlights();
      this.render();
      return [];
    }
    const unique = [...new Set(faceIds)].filter(id => id >= 1 && id <= this.model!.faces.length);
    this.selectedFaceIds = unique;
    this.rebuildFaceHighlights();
    this.render();
    return unique.map(id => this.model!.faces[id - 1]);
  }

  /** Selects and highlights the given 1-based B-rep edge IDs in bright orange tubes. */
  selectEdges(edgeIds: number[]): StepEdge[] {
    if (!this.model) {
      this.selectedEdgeIds = [];
      this.rebuildEdgeHighlights();
      this.render();
      return [];
    }
    const unique = [...new Set(edgeIds)].filter(id => id >= 1 && id <= this.model!.edges.length);
    this.selectedEdgeIds = unique;
    this.rebuildEdgeHighlights();
    this.rebuildEdgeHover();
    this.render();
    return unique.map(id => this.model!.edges[id - 1]);
  }

  clearSelection() {
    this.selectedFaceIds = [];
    this.selectedEdgeIds = [];
    this.clearHighlights();
    this.rebuildEdgeHover();
    this.render();
  }

  private clearHighlights() {
    disposeObject(this.faceHighlightGroup);
    this.faceHighlightGroup.clear();
    this.disposeLineGroup(this.edgeHighlightGroup);
  }

  /** Removes the fat lines of a group, disposing their geometry only (the materials are shared). */
  private disposeLineGroup(group: THREE.Group) {
    group.children.forEach(c => (c as LineSegments2).geometry?.dispose());
    group.clear();
  }

  private makeEdgeLines(edges: StepEdge[], material: LineMaterial, renderOrder: number): LineSegments2 | undefined {
    const positions = edgeSegmentPositions(edges);
    if (positions.length == 0) {
      return undefined;
    }
    const geom = new LineSegmentsGeometry();
    geom.setPositions(positions);
    const lines = new LineSegments2(geom, material);
    lines.renderOrder = renderOrder;
    return lines;
  }

  private rebuildFaceHighlights() {
    disposeObject(this.faceHighlightGroup);
    this.faceHighlightGroup.clear();
    if (!this.model || this.selectedFaceIds.length == 0) {
      return;
    }
    for (const mesh of this.faceMeshes(this.selectedFaceIds, FACE_HIGHLIGHT_COLOR, FACE_HIGHLIGHT_OPACITY)) {
      this.faceHighlightGroup.add(mesh);
    }
  }

  /** Translucent meshes of the given faces of visible parts, one per part. */
  private faceMeshes(faceIds: number[], color: number, opacity: number): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    if (!this.model) return out;
    // Group faces by owning part so we build at most one highlight mesh per part.
    const byPart = new Map<number, StepFace[]>();
    for (const id of faceIds) {
      const face = this.model.faces[id - 1];
      const visual = face ? this.visuals[face.meshIndex] : undefined;
      if (!face || !visual || !visual.visible) {
        continue;
      }
      const list = byPart.get(face.meshIndex);
      if (list) list.push(face);
      else byPart.set(face.meshIndex, [face]);
    }

    for (const [partIdx, faces] of byPart.entries()) {
      const part = this.visuals[partIdx].part;
      let triCount = 0;
      for (const f of faces) {
        triCount += f.triangleCount;
      }
      const subIdx = new Uint32Array(triCount * 3);
      let offset = 0;
      for (const f of faces) {
        const slice = part.indexBuffer.subarray(f.firstTriangle * 3, (f.lastTriangle + 1) * 3);
        subIdx.set(slice, offset);
        offset += slice.length;
      }
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
      if (part.normals) {
        geom.setAttribute('normal', new THREE.BufferAttribute(part.normals, 3));
      }
      geom.setIndex(new THREE.BufferAttribute(subIdx, 1));
      if (!part.normals) {
        geom.computeVertexNormals();
      }
      const mat = new THREE.MeshStandardMaterial({
        color,
        transparent: true,
        opacity,
        depthWrite: false,
        roughness: 0.5,
        metalness: 0,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.renderOrder = 2;
      out.push(mesh);
    }
    return out;
  }

  /**
   * Marks a setup's origin reference faces and edges (magenta) and the suggested touch points
   * (dots, model coordinates), or clears them ([R185]).
   */
  setOriginRefOverlay(overlay: { faceIds: number[], edgeIds: number[], points: [number, number, number][] } | undefined) {
    for (const child of [...this.originRefGroup.children]) {
      if (child instanceof LineSegments2) child.geometry.dispose();
      else disposeObject(child);
    }
    this.originRefGroup.clear();
    if (overlay && this.model) {
      for (const mesh of this.faceMeshes(overlay.faceIds, ORIGIN_REF_COLOR, 0.45)) {
        this.originRefGroup.add(mesh);
      }
      const edges = overlay.edgeIds.map(id => this.model!.edges[id - 1]).filter(e => e && this.visuals[e.meshIndex]?.visible);
      if (edges.length > 0) {
        if (!this.originRefEdgeMaterial) {
          this.originRefEdgeMaterial = new LineMaterial({
            color: ORIGIN_REF_COLOR, linewidth: EDGE_SELECT_WIDTH_PX, transparent: true, opacity: 0.95,
            polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
          });
          this.originRefEdgeMaterial.resolution.set(this.container.clientWidth || 400, this.container.clientHeight || 400);
        }
        const lines = this.makeEdgeLines(edges, this.originRefEdgeMaterial, 4);
        if (lines) this.originRefGroup.add(lines);
      }
      const size = Math.max(...this.model.size, 1);
      const r = Math.max(0.3, size * 0.012);
      for (const p of overlay.points) {
        const dot = new THREE.Mesh(
            new THREE.SphereGeometry(r, 12, 8),
            new THREE.MeshBasicMaterial({color: 0xe8a838, depthTest: false, transparent: true}),
        );
        dot.position.set(p[0], p[1], p[2]);
        dot.renderOrder = 12;
        this.originRefGroup.add(dot);
      }
      this.originRefGroup.visible = !this.simActive;
    }
    this.render();
  }

  private rebuildEdgeHighlights() {
    this.disposeLineGroup(this.edgeHighlightGroup);
    if (!this.model || this.selectedEdgeIds.length == 0) {
      return;
    }
    const edges = this.selectedEdgeIds
        .map(id => this.model!.edges[id - 1])
        .filter(e => e && this.visuals[e.meshIndex]?.visible);
    const lines = this.makeEdgeLines(edges, this.edgeSelectMaterial, 4);
    if (lines) {
      this.edgeHighlightGroup.add(lines);
    }
  }

  /** Draws the hovered edge (unless it is already selected: the selection shows it). */
  private rebuildEdgeHover() {
    this.disposeLineGroup(this.edgeHoverGroup);
    const id = this.hoveredEdgeId;
    if (!this.model || id == undefined || this.selectedEdgeIds.includes(id)) {
      return;
    }
    const edge = this.model.edges[id - 1];
    const lines = edge ? this.makeEdgeLines([edge], this.edgeHoverMaterial, 5) : undefined;
    if (lines) {
      this.edgeHoverGroup.add(lines);
    }
  }

  private setHoveredEdge(id: number | undefined) {
    if (id == this.hoveredEdgeId) {
      return;
    }
    this.hoveredEdgeId = id;
    this.canvas.style.cursor = id != undefined ? 'pointer' : '';
    this.rebuildEdgeHover();
    this.render();
    this.onHoverChanged?.(id != undefined ? this.model?.edges[id - 1] : undefined);
  }

  /** Hover-highlights the edge under the pointer at client coordinates (or clears the hover). */
  updateHover(clientX: number, clientY: number) {
    this.setHoveredEdge(this.pickEdgeAt(clientX, clientY)?.id);
  }

  /** World size of one screen pixel (orthographic camera). */
  private worldPerPixel(heightPx: number): number {
    return (this.camera.top - this.camera.bottom) / this.camera.zoom / Math.max(1, heightPx);
  }

  /** Whether a face of a visible part is in front of world point `p` (along the view direction). */
  private isOccluded(p: THREE.Vector3, heightPx: number): boolean {
    const ndc = p.clone().project(this.camera);
    this.raycaster.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), this.camera);
    const meshes = this.visuals.filter(v => v.visible).map(v => v.mesh);
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length == 0) {
      return false;
    }
    const ray = this.raycaster.ray;
    const depth = p.clone().sub(ray.origin).dot(ray.direction);
    const maxDim = this.model ? Math.max(...this.model.size, 1) : 1;
    const tol = Math.max(3 * this.worldPerPixel(heightPx), maxDim * 1e-3, 1e-3);
    return hits[0].distance < depth - tol;
  }

  /**
   * The visible B-rep edge nearest to the client point within `thresholdPx` (edges hidden behind
   * faces are skipped), or undefined.
   */
  pickEdgeAt(clientX: number, clientY: number, thresholdPx = EDGE_PICK_PX): StepEdge | undefined {
    if (!this.model) {
      return undefined;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return undefined;
    }
    this.scene.updateMatrixWorld();  // raycasts use world matrices under the work frame ([R193])
    const px = clientX - rect.left, py = clientY - rect.top;
    const v = new THREE.Vector3();
    const toView = this.workRoot.matrix;
    const toScreen = (pts: Float32Array, i: number): [number, number] => {
      v.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(toView).project(this.camera);
      return [(v.x + 1) / 2 * rect.width, (1 - v.y) / 2 * rect.height];
    };

    const candidates: Array<{ edge: StepEdge, dist: number, seg: number, t: number }> = [];
    for (const visual of this.visuals) {
      if (!visual.visible) {
        continue;
      }
      for (const edge of visual.part.edges) {
        const pts = edge.points;
        let best = {dist: Infinity, seg: 0, t: 0};
        let a = toScreen(pts, 0);
        for (let i = 3; i + 2 < pts.length; i += 3) {
          const b = toScreen(pts, i);
          const r = pointSegmentDistance2D(px, py, a[0], a[1], b[0], b[1]);
          if (r.dist < best.dist) {
            best = {dist: r.dist, seg: i - 3, t: r.t};
          }
          a = b;
        }
        if (best.dist <= thresholdPx) {
          candidates.push({edge, ...best});
        }
      }
    }
    // Orthographic projection is affine: the screen parameter t is also the world parameter.
    const viewDir = this.camera.getWorldDirection(new THREE.Vector3());
    const ranked = candidates.map(c => {
      const p = c.edge.points;
      const s = c.seg;
      const world = new THREE.Vector3(
          p[s] + (p[s + 3] - p[s]) * c.t,
          p[s + 1] + (p[s + 4] - p[s + 1]) * c.t,
          p[s + 2] + (p[s + 5] - p[s + 2]) * c.t,
      ).applyMatrix4(toView);
      return {...c, world, depth: world.clone().sub(this.camera.position).dot(viewDir)};
    });
    // nearest on screen first; edges that coincide on screen (e.g. the top and bottom outline in a
    // top view): the one nearer the camera first
    ranked.sort((c1, c2) => Math.abs(c1.dist - c2.dist) < 1 ? c1.depth - c2.depth : c1.dist - c2.dist);

    for (const c of ranked.slice(0, 8)) {
      if (!this.isOccluded(c.world, rect.height)) {
        return c.edge;
      }
    }
    return undefined;
  }

  private readonly onPointerMove = (ev: PointerEvent) => {
    if (!this.model || this.simActive || ev.pointerType == 'touch') {
      return;
    }
    if (ev.buttons != 0) {
      this.setHoveredEdge(undefined);  // orbiting or panning
      return;
    }
    this.pendingHover = {x: ev.clientX, y: ev.clientY};
    if (!this.hoverQueued) {
      this.hoverQueued = true;
      requestAnimationFrame(() => {
        this.hoverQueued = false;
        const p = this.pendingHover;
        if (p) {
          this.updateHover(p.x, p.y);
        }
      });
    }
  }

  private readonly onPointerLeave = () => {
    this.pendingHover = undefined;
    this.setHoveredEdge(undefined);
  }

  private readonly onPointerDown = (ev: PointerEvent) => {
    if (ev.button != 0) {
      return;
    }
    this.pointerDownPos = {x: ev.clientX, y: ev.clientY, id: ev.pointerId};
  }

  private readonly onPointerUp = (ev: PointerEvent) => {
    const down = this.pointerDownPos;
    this.pointerDownPos = undefined;
    if (!down || down.id != ev.pointerId || !this.model) {
      return;
    }
    if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > TAP_THRESHOLD_PX) {
      return;
    }
    this.pickAt(ev.clientX, ev.clientY, ev.shiftKey, ev.pointerType == 'touch');
  }

  private readonly onDoubleClick = (ev: MouseEvent) => {
    if (!this.model || this.simActive) {
      return;
    }
    this.pickContourAt(ev.clientX, ev.clientY, ev.shiftKey);
  }

  /**
   * Double-click at client coordinates: traces and selects the full connected contour of the
   * hovered edge using the active setup's +Z machining axis ([R103]). `add` (Shift) unions it.
   */
  pickContourAt(clientX: number, clientY: number, add = false): number[] {
    if (!this.model || this.simActive) {
      return [];
    }
    const edge = this.pickEdgeAt(clientX, clientY, EDGE_PICK_PX);
    if (!edge) {
      return [];
    }
    const contourIds = traceEdgeContour(this.model, edge.id, this.setupUpAxis);
    if (add) {
      this.selectEdges([...this.selectedEdgeIds, ...contourIds]);
    } else {
      this.selectedFaceIds = [];
      this.rebuildFaceHighlights();
      this.selectEdges(contourIds);
    }
    this.onSelectionChanged?.(this.getSelection());
    return contourIds;
  }

  /**
   * A click/tap at client coordinates: selects the edge near the point if there is one, otherwise
   * the face under it, otherwise clears the selection. `toggle` (Shift) adds/removes instead.
   */
  pickAt(clientX: number, clientY: number, toggle = false, touch = false) {
    if (!this.model || this.simActive) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const edge = this.pickEdgeAt(clientX, clientY, touch ? EDGE_PICK_TOUCH_PX : EDGE_PICK_PX);
    if (edge) {
      if (toggle) {
        const exists = this.selectedEdgeIds.includes(edge.id);
        this.selectEdges(exists
            ? this.selectedEdgeIds.filter(id => id != edge.id)
            : [...this.selectedEdgeIds, edge.id]);
      } else {
        this.selectedFaceIds = [];
        this.rebuildFaceHighlights();
        this.selectEdges([edge.id]);
      }
      this.onSelectionChanged?.(this.getSelection());
      return;
    }

    this.scene.updateMatrixWorld();
    const ndc = new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const meshes = this.visuals.filter(v => v.visible).map(v => v.mesh);
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length > 0 && hits[0].faceIndex != undefined) {
      const partIndex = hits[0].object.userData.partIndex as number;
      const visual = this.visuals[partIndex];
      const face = visual ? findFaceForTriangle(visual.part, hits[0].faceIndex) : undefined;
      if (face) {
        if (toggle) {
          const exists = this.selectedFaceIds.includes(face.id);
          this.selectFaces(exists
              ? this.selectedFaceIds.filter(id => id != face.id)
              : [...this.selectedFaceIds, face.id]);
        } else {
          this.selectedEdgeIds = [];
          this.rebuildEdgeHighlights();
          this.selectFaces([face.id]);
        }
        this.onSelectionChanged?.(this.getSelection());
      }
    } else if (!toggle) {
      this.clearSelection();
      this.onSelectionChanged?.(this.getSelection());
    }
  }

  // ------------------------------------------------------------------ camera

  private sceneBox(): THREE.Box3 {
    const box = new THREE.Box3();
    if (this.simActive && this.simStaticStockObj) {
      this.simStockGroup.updateMatrixWorld(true);
      const b = this.simStaticStockObj.geometry.boundingBox;
      if (b && !b.isEmpty()) {
        box.copy(b).applyMatrix4(this.simStockGroup.matrixWorld);
        if (!box.isEmpty()) {
          return box;
        }
      }
    }
    if (this.simActive && this.simStockGroup.children.length > 0) {
      this.simStockGroup.updateMatrixWorld(true);
      box.setFromObject(this.simStockGroup);
      if (!box.isEmpty()) {
        return box;
      }
    }
    for (const v of this.visuals) {
      if (v.visible) {
        const b = v.part.bounds;
        box.expandByPoint(new THREE.Vector3(b.min[0], b.min[1], b.min[2]));
        box.expandByPoint(new THREE.Vector3(b.max[0], b.max[1], b.max[2]));
      }
    }
    if (box.isEmpty() && this.model) {
      const b = this.model.bounds;
      box.expandByPoint(new THREE.Vector3(b.min[0], b.min[1], b.min[2]));
      box.expandByPoint(new THREE.Vector3(b.max[0], b.max[1], b.max[2]));
    }
    if (box.isEmpty()) {
      box.set(new THREE.Vector3(-50, -50, -10), new THREE.Vector3(50, 50, 10));
      return box;
    }
    return box.applyMatrix4(this.workRoot.matrix);
  }

  private selectionBox(): THREE.Box3 | undefined {
    if (!this.model) {
      return undefined;
    }
    const box = new THREE.Box3();
    for (const id of this.selectedFaceIds) {
      const f = this.model.faces[id - 1];
      if (f) {
        box.expandByPoint(new THREE.Vector3(f.bounds.min[0], f.bounds.min[1], f.bounds.min[2]));
        box.expandByPoint(new THREE.Vector3(f.bounds.max[0], f.bounds.max[1], f.bounds.max[2]));
      }
    }
    for (const id of this.selectedEdgeIds) {
      const e = this.model.edges[id - 1];
      if (e) {
        box.expandByPoint(new THREE.Vector3(e.bounds.min[0], e.bounds.min[1], e.bounds.min[2]));
        box.expandByPoint(new THREE.Vector3(e.bounds.max[0], e.bounds.max[1], e.bounds.max[2]));
      }
    }
    return box.isEmpty() ? undefined : box.applyMatrix4(this.workRoot.matrix);
  }

  private viewDirAndBox(view: StepViewName | 'fit' | 'selection'): [THREE.Vector3, THREE.Box3] {
    if (view == 'fit') {
      const dir = this.camera.position.clone().sub(this.controls.target);
      return [dir.lengthSq() > 0 ? dir : new THREE.Vector3(1, -1, 0.9), this.sceneBox()];
    }
    if (view == 'selection') {
      const dir = this.camera.position.clone().sub(this.controls.target);
      return [dir.lengthSq() > 0 ? dir : new THREE.Vector3(1, -1, 0.9), this.selectionBox() ?? this.sceneBox()];
    }
    const dir = {
      top: new THREE.Vector3(0, -1e-4, 1),
      front: new THREE.Vector3(0, -1, 0),
      left: new THREE.Vector3(-1, 0, 0),
      right: new THREE.Vector3(1, 0, 0),
      iso: new THREE.Vector3(1, -1, 0.9),
    }[view];
    return [dir, this.sceneBox()];
  }

  setView(view: StepViewName) {
    const [dir, box] = this.viewDirAndBox(view);
    this.frame(dir, box);
  }

  fit() {
    const [dir, box] = this.viewDirAndBox('fit');
    this.frame(dir, box);
  }

  /** Frames the camera tightly on the currently selected faces/edges (or full model if none). */
  focusSelection() {
    const [dir, box] = this.viewDirAndBox('selection');
    this.frame(dir, box);
  }

  private applyCameraFrame(dir: THREE.Vector3, box: THREE.Box3, updateControls: boolean) {
    dir = dir.clone().normalize();
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 2);
    this.camera.near = -radius * 20 - 1000;
    this.camera.far = radius * 20 + 1000;
    if (updateControls) {
      this.controls.target.copy(center);
    }
    this.camera.position.copy(center).addScaledVector(dir, radius * 4);
    this.camera.zoom = 1;
    this.camera.lookAt(center);
    this.camera.updateMatrixWorld();

    const inv = this.camera.matrixWorldInverse;
    let w = 0, h = 0;
    for (let i = 0; i < 8; i++) {
      const p = new THREE.Vector3(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
      ).applyMatrix4(inv).sub(center.clone().applyMatrix4(inv));
      w = Math.max(w, Math.abs(p.x));
      h = Math.max(h, Math.abs(p.y));
    }
    this.fitHalfWidth = Math.max(w, 1);
    this.fitHalfHeight = Math.max(h, 1);
    this.updateFrustum();
  }

  private frame(dir: THREE.Vector3, box: THREE.Box3) {
    this.applyCameraFrame(dir, box, true);
    this.controls.update();
    this.render();
  }

  private readonly onThemeChange = () => {
    this.applyTheme();
    this.render();
  }

  private applyTheme() {
    const bg = cssVar('--viewer-bg');
    if (bg) {
      (this.scene.background as THREE.Color).set(bg);
    }
    const isDark = document.documentElement.dataset.theme == 'dark';
    this.edgeMaterial.color.setHex(isDark ? 0x0f172a : 0x1e293b);
  }

  dispose() {
    themeChannel.unregister(this.onThemeChange);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.setModel(undefined);
    this.clearSetupOverlay();
    this.setOriginRefOverlay(undefined);
    this.originRefEdgeMaterial?.dispose();
    this.clearLiveStock();
    disposeObject(this.simStockGroup);
    this.simStockGroup.clear();
    this.disposeLineGroup(this.edgeHoverGroup);
    this.edgeMaterial.dispose();
    this.edgeSelectMaterial.dispose();
    this.edgeHoverMaterial.dispose();
    this.renderer.dispose();
  }
}
