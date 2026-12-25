import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {HolderSegment} from '../machine/toolHolders';
import {isInchMode, mmToDisplay} from '../machine/modal';
import {standardToolType, Tool, toolFromProps} from '../toolpath/gcodeModel';
import {buildToolAssembly, disposeToolGroup} from '../toolpath/toolMesh';
import {css, cssClass} from './commonStyles';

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
    holderName?: string,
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
  const tool = toolFromProps({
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
  // The holder name picks the ER/TG collet rendered in a collet-nut nose ([R261])
  return holderName && segments.length > 0 ? {...tool, holderName} : tool;
}

export interface ToolHolderViewerOptions {
  onSelectSegment?: (index: number) => void;
}

export interface ToolHolderSceneOptions {
  previewTool?: HolderPreviewTool;
  /** Holder name; an ER/TG collet system name adds the collet in the nut nose ([R261]). */
  holderName?: string;
  /** Number of editable body segments (from index 0); indices >= bodyCount are non-selectable (e.g. CAT40 flange). */
  bodyCount: number;
  selectedSegmentIndex?: number;
  /** Re-frame the camera to isometric 3/4 view (true when switching holders, false when editing the current holder). */
  resetCamera?: boolean;
  /**
   * Configured total length (mm) from spindle nose (gauge line, or collet nose without a holder)
   * to tool tip ([R259]). When positive and finite, renders the projected CAD dimension overlay.
   */
  spindleToTipMm?: number;
  /** Optional formatted dimension text (defaults to active mm/in formatting via `mmToDisplay`). */
  spindleToTipLabel?: string;
}

interface ProfileBand {
  z0: number;
  z1: number;
  r: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SELECT_EMISSIVE = new THREE.Color(0x061b2e);
const SELECT_OUTLINE_COLOR = 0x4dc3ff;
const PICK_DRAG_THRESHOLD_PX = 5;
const HOLDER_SEG_NAME_RE = /^holder-seg-(\d+)(?:$|-)/;
const DIM_EXT_GAP_PX = 6;
const DIM_EXT_OVERHANG_PX = 5;
const DIM_MIN_OFFSET_PX = 18;
const DIM_LABEL_GAP_PX = 10;
const DIM_HALO_PAD_X = 6;
const DIM_HALO_HEIGHT_PX = 22;
const DIM_VIEWPORT_PAD_X = 8;
const DIM_VIEWPORT_PAD_Y = 18;
const DIM_MIN_ARROW_SPAN_PX = 18;
const DIM_CAMERA_SHIFT_FRAC = 0.13;
const DIM_CAMERA_SHIFT_MAX_PX = 56;

/** Extracts the holder segment index from a 3D mesh name (`holder-seg-<idx>`, including `-nut-slots` and `-knurl-<k>`). */
export function parseHolderSegmentMeshIndex(name: string): number | undefined {
  const m = name.match(HOLDER_SEG_NAME_RE);
  return m ? parseInt(m[1], 10) : undefined;
}

function defaultFormatLength(mm: number): string {
  return isInchMode() ? `${mmToDisplay(mm)}"` : `${mmToDisplay(mm)} mm`;
}

function tipRadiusForTool(tool: Tool): number {
  if (tool.kind == 'PROBE' || tool.shape == 'ball' || tool.shape == 'v') return 0;
  const r = tool.diameter / 2;
  if (tool.shape == 'bull') return Math.max(0, r - Math.min(tool.cornerRadius ?? 0, r));
  return r;
}

function topRadiusForAssembly(tool: Tool, segments: readonly HolderSegment[]): number {
  if (segments.length > 0) return segments[segments.length - 1].topDiameterMm / 2;
  if (tool.shankDiameter && tool.shankDiameter > 0) return tool.shankDiameter / 2;
  return (tool.kind == 'PROBE' ? 10 : tool.diameter) / 2;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, className: string): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  el.setAttribute('class', className);
  return el;
}

function clamp(v: number, lo: number, hi: number): number {
  return lo <= hi ? Math.max(lo, Math.min(hi, v)) : (lo + hi) / 2;
}

function snapHalf(v: number): number {
  return Math.round(v) + 0.5;
}

/**
 * Self-contained Three.js 3D viewer for the Tools page preview ([U36], [R259]) and the Tool Holder
 * Manager dialog ([U89], [R259]): renders the preview tool + stickout + revolved holder (+Z up)
 * with smooth orbit/zoom, optional pointer-click raycast segment selection, cyan selection
 * highlighting, preserved camera framing during live edits, and an optional projected SVG CAD
 * dimension overlay from the spindle nose (gauge line) to the tool tip.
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

  private readonly dimSvg: SVGSVGElement;
  private readonly dimExtTop: SVGLineElement;
  private readonly dimExtBot: SVGLineElement;
  private readonly dimLine: SVGLineElement;
  private readonly dimArrowTop: SVGPolygonElement;
  private readonly dimArrowBot: SVGPolygonElement;
  private readonly dimHalo: SVGRectElement;
  private readonly dimLabel: SVGTextElement;

  private segments: HolderSegment[] = [];
  private stickoutMm = 25;
  private spindleToTipMm: number | undefined;
  private spindleToTipLabel: string | undefined;
  private dimTopRadiusMm = 0;
  private dimTipRadiusMm = 0;
  private dimProfileBands: ProfileBand[] = [];
  private viewportW = 300;
  private viewportH = 300;
  private bodyCount = 0;
  private selectedIndex = -1;
  private hasFramed = false;
  private disposed = false;
  private rafId: number | null = null;
  private pointerDown: { x: number; y: number; pointerId: number } | null = null;

  constructor(container: HTMLElement, options: ToolHolderViewerOptions = {}) {
    this.container = container;
    this.onSelectSegment = options.onSelectSegment;

    // Ensure the host container anchors the absolute-positioned CAD dimension overlay.
    const pos = container.style.position
        || (typeof getComputedStyle == 'function' ? getComputedStyle(container).position : '');
    if (!pos || pos == 'static') {
      container.style.position = 'relative';
    }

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

    this.dimSvg = svgEl('svg', dimOverlayClass.name);
    this.dimSvg.style.display = 'none';
    this.dimSvg.setAttribute('role', 'img');
    this.dimExtTop = svgEl('line', dimExtClass.name);
    this.dimExtBot = svgEl('line', dimExtClass.name);
    this.dimLine = svgEl('line', dimLineClass.name);
    this.dimArrowTop = svgEl('polygon', dimArrowClass.name);
    this.dimArrowBot = svgEl('polygon', dimArrowClass.name);
    this.dimHalo = svgEl('rect', dimHaloClass.name);
    this.dimHalo.setAttribute('rx', '4');
    this.dimLabel = svgEl('text', dimLabelClass.name);
    this.dimLabel.setAttribute('text-anchor', 'middle');
    this.dimLabel.setAttribute('dominant-baseline', 'central');
    if (!this.onSelectSegment) {
      this.dimSvg.id = 'tools-preview-dimension';
      this.dimLabel.id = 'tools-preview-length';
    }
    this.dimSvg.append(
        this.dimExtTop, this.dimExtBot, this.dimLine,
        this.dimArrowTop, this.dimArrowBot, this.dimHalo, this.dimLabel,
    );
    container.appendChild(this.dimSvg);

    const w = container.clientWidth || 300;
    const h = container.clientHeight || 300;
    this.viewportW = w;
    this.viewportH = h;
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

    const rawLen = options.spindleToTipMm;
    const validLen = rawLen != undefined && Number.isFinite(rawLen) && rawLen > 0 ? rawLen : undefined;

    disposeToolGroup(this.toolGroup);
    disposeToolGroup(this.selectionOutlineGroup);
    if (segments.length > 0 || options.previewTool != undefined) {
      const tool = buildPreviewToolModel(options.previewTool, segments, options.holderName);
      this.stickoutMm = tool.stickout!;
      this.spindleToTipMm = validLen;
      this.spindleToTipLabel = validLen != undefined
          ? (options.spindleToTipLabel ?? defaultFormatLength(validLen))
          : undefined;
      this.dimTipRadiusMm = tipRadiusForTool(tool);
      this.dimTopRadiusMm = topRadiusForAssembly(tool, segments);

      buildToolAssembly(tool, 20, this.toolGroup, {solidCutter: true});
      this.captureProfileBands();
      this.captureBaseMaterials();
      this.applySelectionHighlight();
      this.applyCameraViewOffset();
      if (options.resetCamera || !this.hasFramed) {
        this.fitCamera();
        if (this.container.clientWidth > 0 && this.container.clientHeight > 0) {
          this.hasFramed = true;
        }
      }
      if (this.spindleToTipMm == undefined) {
        this.hideDimensionOverlay();
      }
    } else {
      this.spindleToTipMm = undefined;
      this.spindleToTipLabel = undefined;
      this.dimTopRadiusMm = 0;
      this.dimTipRadiusMm = 0;
      this.dimProfileBands = [];
      this.hasFramed = false;
      this.applyCameraViewOffset();
      this.hideDimensionOverlay();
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
    const cw = this.container.clientWidth;
    const ch = this.container.clientHeight;
    if (cw > 0 && ch > 0 && (cw !== this.viewportW || ch !== this.viewportH)) {
      this.viewportW = cw;
      this.viewportH = ch;
      this.renderer.setSize(cw, ch, false);
      this.camera.aspect = cw / Math.max(ch, 1);
    }
    const box = new THREE.Box3().setFromObject(this.toolGroup);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const aspect = Math.max(0.25, this.camera.aspect || 1);
    const vHalfRad = (this.camera.fov * Math.PI) / 360;
    const hHalfRad = Math.atan(Math.tan(vHalfRad) * aspect);

    const hasDim = this.spindleToTipMm != undefined;
    const distV = (size.z * 0.58) / Math.tan(vHalfRad);
    const distH = (Math.max(size.x, size.y) * (hasDim ? 0.84 : 0.72)) / Math.tan(hHalfRad);
    const dist = Math.max(distV, distH, 40) * 1.15;

    // Slightly from below, so the tool end tilts toward the viewer (nose face and cutter visible)
    const dir = new THREE.Vector3(0.76, -0.86, -0.36).normalize();
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.lookAt(center);
    this.camera.near = Math.max(0.2, dist * 0.01);
    this.camera.far = Math.max(1500, dist * 12);
    this.applyCameraViewOffset();
    this.controls.minDistance = Math.max(20, dist * 0.25);
    this.controls.maxDistance = Math.max(400, dist * 4.5);
    this.controls.update();
    this.render();
  }

  resize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth || 300;
    const h = this.container.clientHeight || 300;
    this.viewportW = w;
    this.viewportH = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(h, 1);
    this.applyCameraViewOffset();
    this.render();
  }

  render(): void {
    if (this.disposed || this.rafId !== null) return;
    let pending = true;
    const id = requestAnimationFrame(() => {
      pending = false;
      this.rafId = null;
      if (this.disposed) return;
      this.renderer.render(this.scene, this.camera);
      this.updateDimensionOverlay();
    });
    if (pending) this.rafId = id;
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
    this.dimSvg.remove();
    this.canvas.remove();
  }

  /**
   * Shifts the projection frustum slightly left when the right-side CAD dimension callout is shown,
   * keeping the orbit pivot on the tool's Z axis while balancing tool + dimension inside the frame.
   */
  private applyCameraViewOffset(): void {
    if (this.spindleToTipMm != undefined) {
      const w = Math.max(this.viewportW, 1);
      const h = Math.max(this.viewportH, 1);
      const offsetX = Math.min(w * DIM_CAMERA_SHIFT_FRAC, DIM_CAMERA_SHIFT_MAX_PX);
      this.camera.setViewOffset(w, h, offsetX, 0, w, h);
    } else if (this.camera.view?.enabled) {
      this.camera.clearViewOffset();
    } else {
      this.camera.updateProjectionMatrix();
    }
  }

  private captureProfileBands(): void {
    const bands: ProfileBand[] = [];
    const meshBox = new THREE.Box3();
    this.toolGroup.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      meshBox.setFromObject(child);
      if (meshBox.isEmpty()) return;
      const r = Math.max(
          Math.abs(meshBox.min.x), Math.abs(meshBox.max.x),
          Math.abs(meshBox.min.y), Math.abs(meshBox.max.y),
      );
      bands.push({z0: meshBox.min.z, z1: meshBox.max.z, r});
    });
    this.dimProfileBands = bands;
  }

  private hideDimensionOverlay(): void {
    this.dimSvg.style.display = 'none';
    this.dimSvg.removeAttribute('aria-label');
    this.dimLabel.textContent = '';
    this.dimLabel.removeAttribute('data-length-mm');
  }

  /** Projects the spindle-nose and tool-tip 3D anchors into SVG screen space on every rendered frame. */
  private updateDimensionOverlay(): void {
    const totalMm = this.spindleToTipMm;
    const label = this.spindleToTipLabel;
    if (totalMm == undefined || !label || this.toolGroup.children.length == 0) {
      this.hideDimensionOverlay();
      return;
    }

    const w = this.viewportW;
    const h = this.viewportH;
    if (w <= 0 || h <= 0) {
      this.hideDimensionOverlay();
      return;
    }

    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();

    // Camera-right horizontal unit vector in world XY so extension lines always project cleanly to the right.
    const camRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const rightXY = new THREE.Vector3(camRight.x, camRight.y, 0);
    if (rightXY.lengthSq() < 1e-6) {
      rightXY.set(1, 0, 0);
    } else {
      rightXY.normalize();
    }

    const tmp = new THREE.Vector3();
    const project = (x: number, y: number, z: number): { x: number; y: number } | null => {
      tmp.set(x, y, z);
      tmp.applyMatrix4(this.camera.matrixWorldInverse);
      if (tmp.z >= -this.camera.near) return null;
      tmp.set(x, y, z).project(this.camera);
      return {
        x: (tmp.x * 0.5 + 0.5) * w,
        y: (-tmp.y * 0.5 + 0.5) * h,
      };
    };

    const topAnchor = project(rightXY.x * this.dimTopRadiusMm, rightXY.y * this.dimTopRadiusMm, totalMm);
    const botAnchor = project(rightXY.x * this.dimTipRadiusMm, rightXY.y * this.dimTipRadiusMm, 0);
    if (!topAnchor || !botAnchor) {
      this.hideDimensionOverlay();
      return;
    }

    const yTop = topAnchor.y;
    const yBot = botAnchor.y;
    const yMin = Math.min(yTop, yBot);
    const yMax = Math.max(yTop, yBot);
    if (yMax < 0 || yMin > h) {
      this.hideDimensionOverlay();
      return;
    }

    const yVisMin = Math.max(DIM_VIEWPORT_PAD_X, yMin);
    const yVisMax = Math.min(h - DIM_VIEWPORT_PAD_X, yMax);
    const yLabel = clamp((yVisMin + yVisMax) / 2, DIM_VIEWPORT_PAD_Y, h - DIM_VIEWPORT_PAD_Y);

    let xMaxRight = Math.max(topAnchor.x, botAnchor.x);
    let xMinLeft = Math.min(topAnchor.x, botAnchor.x);
    let xMidRight = Math.min(topAnchor.x, botAnchor.x);
    let xTopRight = topAnchor.x;
    let xBotRight = botAnchor.x;
    for (const band of this.dimProfileBands) {
      const p0 = project(rightXY.x * band.r, rightXY.y * band.r, band.z0);
      const p1 = project(rightXY.x * band.r, rightXY.y * band.r, band.z1);
      const pm = project(rightXY.x * band.r, rightXY.y * band.r, (band.z0 + band.z1) / 2);
      const pL = project(-rightXY.x * band.r, -rightXY.y * band.r, (band.z0 + band.z1) / 2);
      if (p0) xMaxRight = Math.max(xMaxRight, p0.x);
      if (p1) xMaxRight = Math.max(xMaxRight, p1.x);
      if (pm) xMaxRight = Math.max(xMaxRight, pm.x);
      if (pL) xMinLeft = Math.min(xMinLeft, pL.x);
      if (p0 && p1) {
        const bMinY = Math.min(p0.y, p1.y);
        const bMaxY = Math.max(p0.y, p1.y);
        const bRight = Math.max(p0.x, p1.x, pm ? pm.x : -Infinity);
        if (yLabel >= bMinY - DIM_HALO_HEIGHT_PX / 2 && yLabel <= bMaxY + DIM_HALO_HEIGHT_PX / 2) {
          xMidRight = Math.max(xMidRight, bRight);
        }
        if (yTop >= bMinY - 4 && yTop <= bMaxY + 4) {
          xTopRight = Math.max(xTopRight, bRight);
        }
        if (yBot >= bMinY - 4 && yBot <= bMaxY + 4) {
          xBotRight = Math.max(xBotRight, bRight);
        }
      }
    }

    if (xMaxRight < -20 || xMinLeft > w + 20) {
      this.hideDimensionOverlay();
      return;
    }

    // Show overlay & populate label before measuring text width so browsers can compute exact metrics.
    this.dimSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.dimSvg.setAttribute('aria-label', `Spindle to tip length: ${label}`);
    this.dimSvg.style.display = '';
    this.dimLabel.textContent = label;
    this.dimLabel.setAttribute('data-length-mm', String(totalMm));

    let textW = label.length * 8.2;
    if (typeof this.dimLabel.getComputedTextLength == 'function') {
      try {
        const measured = this.dimLabel.getComputedTextLength();
        if (Number.isFinite(measured) && measured > 0) textW = measured;
      } catch { /* jsdom or unrendered SVG */ }
    }
    const haloW = textW + DIM_HALO_PAD_X * 2;
    const haloH = DIM_HALO_HEIGHT_PX;

    const xDimRaw = Math.max(xMaxRight + DIM_MIN_OFFSET_PX, xMidRight + haloW / 2 + DIM_LABEL_GAP_PX);
    const xDim = snapHalf(clamp(xDimRaw, 16, w - 16));
    const xLabel = clamp(xDim, DIM_VIEWPORT_PAD_X + haloW / 2, w - DIM_VIEWPORT_PAD_X - haloW / 2);

    // Extension lines at spindle nose (z = totalMm) and tool tip (z = 0)
    const setExt = (el: SVGLineElement, anchorX: number, y: number) => {
      const xStart = Math.min(anchorX + DIM_EXT_GAP_PX, xDim - 4);
      const xEnd = xDim + DIM_EXT_OVERHANG_PX;
      if (y >= 0 && y <= h && xStart < xEnd) {
        const ys = snapHalf(y);
        el.setAttribute('x1', xStart.toFixed(1));
        el.setAttribute('y1', ys.toFixed(1));
        el.setAttribute('x2', xEnd.toFixed(1));
        el.setAttribute('y2', ys.toFixed(1));
        el.style.display = '';
      } else {
        el.style.display = 'none';
      }
    };
    setExt(this.dimExtTop, xTopRight, yTop);
    setExt(this.dimExtBot, xBotRight, yBot);

    // Main vertical dimension line
    const yLineTop = Math.max(0, yMin);
    const yLineBot = Math.min(h, yMax);
    if (yLineBot - yLineTop >= 2) {
      this.dimLine.setAttribute('x1', xDim.toFixed(1));
      this.dimLine.setAttribute('y1', yLineTop.toFixed(1));
      this.dimLine.setAttribute('x2', xDim.toFixed(1));
      this.dimLine.setAttribute('y2', yLineBot.toFixed(1));
      this.dimLine.style.display = '';
    } else {
      this.dimLine.style.display = 'none';
    }

    // Crisp CAD arrowheads at top and bottom endpoints when vertical span permits
    const span = yMax - yMin;
    const showArrows = span >= DIM_MIN_ARROW_SPAN_PX;
    const ah = Math.min(8, span * 0.25);
    const aw = 2.8;
    if (showArrows && yMin >= 0 && yMin <= h) {
      this.dimArrowTop.setAttribute(
          'points',
          `${xDim.toFixed(1)},${yMin.toFixed(1)} ${(xDim - aw).toFixed(1)},${(yMin + ah).toFixed(1)} ${(xDim + aw).toFixed(1)},${(yMin + ah).toFixed(1)}`,
      );
      this.dimArrowTop.style.display = '';
    } else {
      this.dimArrowTop.style.display = 'none';
    }
    if (showArrows && yMax >= 0 && yMax <= h) {
      this.dimArrowBot.setAttribute(
          'points',
          `${xDim.toFixed(1)},${yMax.toFixed(1)} ${(xDim - aw).toFixed(1)},${(yMax - ah).toFixed(1)} ${(xDim + aw).toFixed(1)},${(yMax - ah).toFixed(1)}`,
      );
      this.dimArrowBot.style.display = '';
    } else {
      this.dimArrowBot.style.display = 'none';
    }

    // Label + subtle --viewer-bg break halo
    this.dimHalo.setAttribute('x', (xLabel - haloW / 2).toFixed(1));
    this.dimHalo.setAttribute('y', (yLabel - haloH / 2).toFixed(1));
    this.dimHalo.setAttribute('width', haloW.toFixed(1));
    this.dimHalo.setAttribute('height', haloH.toFixed(1));
    this.dimLabel.setAttribute('x', xLabel.toFixed(1));
    this.dimLabel.setAttribute('y', yLabel.toFixed(1));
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

const dimOverlayClass = cssClass("toolViewerDimOverlay", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  overflow: visible;
  user-select: none;
`)

const dimExtClass = cssClass("toolViewerDimExt", css`
  stroke: var(--accent-text);
  stroke-opacity: 0.48;
  stroke-width: 1;
  fill: none;
`)

const dimLineClass = cssClass("toolViewerDimLine", css`
  stroke: var(--accent-text);
  stroke-opacity: 0.9;
  stroke-width: 1.25;
  fill: none;
`)

const dimArrowClass = cssClass("toolViewerDimArrow", css`
  fill: var(--accent-text);
`)

const dimHaloClass = cssClass("toolViewerDimHalo", css`
  fill: var(--viewer-bg);
`)

const dimLabelClass = cssClass("toolViewerDimLabel", css`
  fill: var(--text);
  font-family: sans-serif;
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
`)
