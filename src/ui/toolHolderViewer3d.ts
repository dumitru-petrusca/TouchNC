import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {HolderSegment} from '../machine/toolHolders';
import {standardToolType, Tool, toolFromProps} from '../toolpath/gcodeModel';
import {buildToolAssembly, disposeToolGroup} from '../toolpath/toolMesh';

/** Optional preview cutter parameters mounted inside the holder preview. */
export interface HolderPreviewTool {
  type?: string;
  diameterMm?: number;
  fluteLengthMm?: number;
  shankDiameterMm?: number;
  cornerRadiusMm?: number;
  tipAngleDeg?: number;
  taperAngleDeg?: number;
  stickoutMm?: number;
}

/** Resolves a `HolderPreviewTool` + holder segments into the exact `Tool` geometry rendered in the preview. */
export function buildPreviewToolModel(
    preview: HolderPreviewTool | undefined,
    segments: readonly HolderSegment[],
): Tool {
  const kind = preview?.type ? standardToolType(preview.type) : undefined;
  const isProbe = kind == 'PROBE';
  const cutD = preview?.diameterMm && preview.diameterMm > 0 ? preview.diameterMm : (isProbe ? 2 : 6.35);
  const fluteL = !isProbe && preview?.fluteLengthMm && preview.fluteLengthMm > 0 ? preview.fluteLengthMm : undefined;
  const shankD = preview?.shankDiameterMm && preview.shankDiameterMm > 0 ? preview.shankDiameterMm : (isProbe ? 10 : undefined);
  const stickout = preview?.stickoutMm && preview.stickoutMm > 0
      ? preview.stickoutMm
      : isProbe
          ? 65
          : (segments.length > 0
              ? Math.max((fluteL ?? 0) + 5, cutD * 2, 15)
              : Math.max((fluteL ?? 0) + cutD * 2.5, cutD * 5, 38));
  return toolFromProps({
    diameter: cutD,
    kind,
    angle: preview?.tipAngleDeg && preview.tipAngleDeg > 0 ? preview.tipAngleDeg : undefined,
    cornerRadius: preview?.cornerRadiusMm != undefined && preview.cornerRadiusMm >= 0 ? preview.cornerRadiusMm : undefined,
    fluteLength: fluteL != undefined ? Math.min(fluteL, stickout) : undefined,
    shankDiameter: shankD,
    taper: preview?.taperAngleDeg && preview.taperAngleDeg > 0 ? preview.taperAngleDeg : undefined,
    stickout,
    holder: [...segments],
  }, 'comment');
}

export interface ToolHolderViewerOptions {
  onSelectSegment?: (index: number) => void;
}

export interface ToolHolderSceneOptions {
  previewTool?: HolderPreviewTool;
  /** Number of editable body segments (from index 0); indices >= bodyCount are non-selectable (e.g. CAT40 flange). */
  bodyCount: number;
  selectedSegmentIndex?: number;
  /** Re-frame the camera to isometric 3/4 view (true when switching holders, false when editing the current holder). */
  resetCamera?: boolean;
}

const SELECT_EMISSIVE = new THREE.Color(0x061b2e);
const SELECT_OUTLINE_COLOR = 0x4dc3ff;
const PICK_DRAG_THRESHOLD_PX = 5;
const HOLDER_SEG_NAME_RE = /^holder-seg-(\d+)(?:$|-)/;

/** Extracts the holder segment index from a 3D mesh name (`holder-seg-<idx>`, including `-nut-slots` and `-knurl-<k>`). */
export function parseHolderSegmentMeshIndex(name: string): number | undefined {
  const m = name.match(HOLDER_SEG_NAME_RE);
  return m ? parseInt(m[1], 10) : undefined;
}

/**
 * Self-contained Three.js 3D viewer for the Tool Holder Manager dialog ([U89], [R259]):
 * renders the preview tool + stickout + revolved holder (+Z up) with smooth orbit/zoom,
 * pointer-click raycast segment selection, cyan selection highlighting, and preserved camera
 * framing during live segment edits.
 */
export class ToolHolderViewer3D {
  readonly canvas: HTMLCanvasElement;
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly toolGroup = new THREE.Group();
  private readonly selectionOutlineGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNdc = new THREE.Vector2();
  private readonly resizeObserver?: ResizeObserver;
  private readonly onSelectSegment?: (index: number) => void;

  private segments: HolderSegment[] = [];
  private stickoutMm = 25;
  private bodyCount = 0;
  private selectedIndex = -1;
  private hasFramed = false;
  private disposed = false;
  private rafId: number | null = null;
  private pointerDown: { x: number; y: number; pointerId: number } | null = null;

  constructor(container: HTMLElement, options: ToolHolderViewerOptions = {}) {
    this.container = container;
    this.onSelectSegment = options.onSelectSegment;

    // Throws cleanly when WebGL is unavailable (e.g. jsdom or software-disabled environments).
    // Transparent canvas so `.toolHoldersPreview`'s `var(--viewer-bg)` shines through in Light and Dark themes.
    this.renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.touchAction = 'none';
    this.canvas.style.cursor = 'grab';
    container.appendChild(this.canvas);

    const w = container.clientWidth || 300;
    const h = container.clientHeight || 300;
    this.camera = new THREE.PerspectiveCamera(32, w / Math.max(h, 1), 0.5, 2500);
    this.camera.up.set(0, 0, 1);
    this.scene.add(this.camera);

    // Workshop studio lighting: balanced HemisphereLight (keeps black nuts rich black) + key & subtle rim light.
    this.scene.add(new THREE.HemisphereLight(0xf2f7ff, 0x1c222c, 1.15));
    const key = new THREE.DirectionalLight(0xffffff, 1.55);
    key.position.set(0.65, 1.0, 1.0);
    this.camera.add(key);
    this.camera.add(key.target);
    key.target.position.set(0, 0, -1);

    const rim = new THREE.DirectionalLight(0x88b4e6, 0.45);
    rim.position.set(-0.9, -0.5, 0.35);
    this.camera.add(rim);
    this.camera.add(rim.target);
    rim.target.position.set(0, 0, -1);

    this.toolGroup.name = 'holder-preview-assembly';
    this.scene.add(this.toolGroup);
    this.selectionOutlineGroup.name = 'holder-selection-outline';
    this.scene.add(this.selectionOutlineGroup);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 3.5;
    this.controls.touches = {ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN};
    this.controls.addEventListener('change', this.onControlsChange);

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('pointermove', this.onPointerMove);

    if (typeof ResizeObserver != 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    }
    this.resize();
  }

  /** Updates the displayed holder + mounted cutter mesh (or standalone cutter when `segments` is empty and `previewTool` is set). */
  setHolder(segments: readonly HolderSegment[], options: ToolHolderSceneOptions): void {
    if (this.disposed) return;
    this.segments = [...segments];
    this.bodyCount = Math.max(0, Math.min(options.bodyCount, segments.length));
    this.selectedIndex = options.selectedSegmentIndex ?? -1;

    disposeToolGroup(this.toolGroup);
    disposeToolGroup(this.selectionOutlineGroup);
    if (segments.length > 0 || options.previewTool != undefined) {
      const tool = buildPreviewToolModel(options.previewTool, segments);
      this.stickoutMm = tool.stickout!;
      buildToolAssembly(tool, 20, this.toolGroup, {solidCutter: true});
      this.captureBaseMaterials();
      this.applySelectionHighlight();
      if (options.resetCamera || !this.hasFramed) {
        this.fitCamera();
        if (this.container.clientWidth > 0 && this.container.clientHeight > 0) {
          this.hasFramed = true;
        }
      }
    } else {
      this.hasFramed = false;
    }
    this.render();
  }

  /** Highlights the specified body segment index (or clears highlight if out of range). */
  setSelection(index: number): void {
    if (this.disposed) return;
    this.selectedIndex = index;
    this.applySelectionHighlight();
    this.render();
  }

  /** Frames the mounted tool assembly in a 3/4 view from slightly below (+Z up, tool end toward the viewer). */
  fitCamera(): void {
    const box = new THREE.Box3().setFromObject(this.toolGroup);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const aspect = Math.max(0.25, this.camera.aspect || 1);
    const vHalfRad = (this.camera.fov * Math.PI) / 360;
    const hHalfRad = Math.atan(Math.tan(vHalfRad) * aspect);

    const distV = (size.z * 0.58) / Math.tan(vHalfRad);
    const distH = (Math.max(size.x, size.y) * 0.72) / Math.tan(hHalfRad);
    const dist = Math.max(distV, distH, 40) * 1.15;

    // Slightly from below, so the tool end tilts toward the viewer (nose face and cutter visible)
    const dir = new THREE.Vector3(0.76, -0.86, -0.36).normalize();
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = Math.max(0.2, dist * 0.01);
    this.camera.far = Math.max(1500, dist * 12);
    this.camera.updateProjectionMatrix();
    this.controls.minDistance = Math.max(20, dist * 0.25);
    this.controls.maxDistance = Math.max(400, dist * 4.5);
    this.controls.update();
  }

  resize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth || 300;
    const h = this.container.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
    this.render();
  }

  render(): void {
    if (this.disposed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.disposed) return;
      this.renderer.render(this.scene, this.camera);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.controls.removeEventListener('change', this.onControlsChange);
    this.resizeObserver?.disconnect();
    this.controls.dispose();
    disposeToolGroup(this.toolGroup);
    disposeToolGroup(this.selectionOutlineGroup);
    this.renderer.dispose();
    this.canvas.remove();
  }

  private captureBaseMaterials(): void {
    this.toolGroup.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      if (parseHolderSegmentMeshIndex(child.name) === undefined) return;
      const mat = child.material;
      if (mat instanceof THREE.MeshLambertMaterial || mat instanceof THREE.MeshPhongMaterial || mat instanceof THREE.MeshStandardMaterial) {
        child.userData.baseColor = mat.color.clone();
        child.userData.baseEmissive = mat.emissive.clone();
      }
    });
  }

  private applySelectionHighlight(): void {
    const active = this.selectedIndex >= 0 && this.selectedIndex < this.bodyCount ? this.selectedIndex : -1;
    this.toolGroup.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      const idx = parseHolderSegmentMeshIndex(child.name);
      if (idx === undefined) return;
      const mat = child.material;
      if (!(mat instanceof THREE.MeshLambertMaterial || mat instanceof THREE.MeshPhongMaterial || mat instanceof THREE.MeshStandardMaterial)) return;
      const baseColor = child.userData.baseColor as THREE.Color | undefined;
      const baseEmissive = child.userData.baseEmissive as THREE.Color | undefined;
      if (!baseColor || !baseEmissive) return;
      // Preserve the segment's real finish color (so black nuts stay black) and use a subtle emissive + crisp cyan rings.
      mat.color.copy(baseColor);
      mat.emissive.copy(idx === active ? SELECT_EMISSIVE : baseEmissive);
    });
    this.rebuildSelectionOutline(active);
  }

  private rebuildSelectionOutline(active: number): void {
    disposeToolGroup(this.selectionOutlineGroup);
    if (active < 0 || active >= this.segments.length) return;
    let z0 = this.stickoutMm;
    for (let i = 0; i < active; i++) {
      z0 += this.segments[i].heightMm;
    }
    const seg = this.segments[active];
    const z1 = z0 + seg.heightMm;
    const mat = new THREE.LineBasicMaterial({color: SELECT_OUTLINE_COLOR});
    const addRing = (radius: number, z: number, name: string) => {
      const pts: THREE.Vector3[] = [];
      const steps = 48;
      const r = radius + 0.3;
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r, z));
      }
      const geom = new THREE.BufferGeometry().setFromPoints(pts);
      const ring = new THREE.LineLoop(geom, mat);
      ring.name = name;
      this.selectionOutlineGroup.add(ring);
    };
    addRing(seg.bottomDiameterMm / 2, z0, 'holder-selection-ring-bottom');
    addRing(seg.topDiameterMm / 2, z1, 'holder-selection-ring-top');
  }

  private pickSegmentAt(clientX: number, clientY: number): number | undefined {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    this.pointerNdc.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.toolGroup.children, true);
    for (const hit of hits) {
      const idx = parseHolderSegmentMeshIndex(hit.object.name);
      if (idx !== undefined) {
        return idx >= 0 && idx < this.bodyCount ? idx : undefined;
      }
    }
    return undefined;
  }

  private readonly onControlsChange = () => this.render();

  private readonly onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    this.pointerDown = {x: e.clientX, y: e.clientY, pointerId: e.pointerId};
  };

  private readonly onPointerCancel = () => {
    this.pointerDown = null;
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    const down = this.pointerDown;
    this.pointerDown = null;
    if (!this.onSelectSegment || !down || down.pointerId !== e.pointerId) return;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= PICK_DRAG_THRESHOLD_PX) return;
    const idx = this.pickSegmentAt(e.clientX, e.clientY);
    if (idx !== undefined) {
      this.onSelectSegment(idx);
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (e.buttons !== 0) {
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (!this.onSelectSegment) {
      this.canvas.style.cursor = 'grab';
      return;
    }
    const idx = this.pickSegmentAt(e.clientX, e.clientY);
    this.canvas.style.cursor = idx !== undefined ? 'pointer' : 'grab';
  };
}
