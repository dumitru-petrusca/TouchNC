jest.mock('three', () => {
  const actual = jest.requireActual('three');
  class FakeRenderer {
    domElement = document.createElement('canvas');
    setPixelRatio = jest.fn();
    setSize = jest.fn();
    render = jest.fn();
    dispose = jest.fn();
  }
  return {...actual, WebGLRenderer: FakeRenderer};
});

jest.mock('three/examples/jsm/controls/OrbitControls.js', () => {
  const THREE = jest.requireActual('three');
  class OrbitControls {
    target = new THREE.Vector3();
    enableDamping = false;
    enablePan = true;
    screenSpacePanning = true;
    rotateSpeed = 1;
    zoomSpeed = 1;
    minDistance = 0;
    maxDistance = Infinity;
    touches: any = {};
    listeners: Record<string, (() => void)[]> = {};
    update = jest.fn();
    dispose = jest.fn();
    constructor(public camera: any, public dom: HTMLElement) {}
    addEventListener(type: string, cb: () => void) {
      (this.listeners[type] ??= []).push(cb);
    }
    removeEventListener(type: string, cb: () => void) {
      const list = this.listeners[type];
      if (!list) return;
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    }
  }
  return {OrbitControls};
});

import * as THREE from 'three';
import {getDefaultHolder, holderTotalHeight, splitFlange} from '../machine/toolHolders';
import {currentModal} from '../machine/modal';
import {registerClasses} from './commonStyles';
import {buildPreviewToolModel, parseHolderSegmentMeshIndex, ToolHolderViewer3D} from './toolHolderViewer3d';

const disconnectSpy = jest.fn();

beforeAll(() => {
  (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  (globalThis as any).cancelAnimationFrame = jest.fn();
  (globalThis as any).ResizeObserver = class {
    observe = jest.fn();
    disconnect = disconnectSpy;
  };
  if (typeof (globalThis as any).PointerEvent == 'undefined') {
    (globalThis as any).PointerEvent = class extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: any = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    };
  }
});

describe('ToolHolderViewer3D ([U89], [R259])', () => {
  test('parseHolderSegmentMeshIndex extracts indices from main, nut-slots, and knurl meshes', () => {
    expect(parseHolderSegmentMeshIndex('holder-seg-0')).toBe(0);
    expect(parseHolderSegmentMeshIndex('holder-seg-0-nut-slots')).toBe(0);
    expect(parseHolderSegmentMeshIndex('holder-seg-2-knurl-1')).toBe(2);
    expect(parseHolderSegmentMeshIndex('holder-seg-12')).toBe(12);
    expect(parseHolderSegmentMeshIndex('cutter')).toBeUndefined();
    expect(parseHolderSegmentMeshIndex('shank')).toBeUndefined();
  });

  test('[U89] [R259] highlights selected body segment, preserves camera on live edits, picks body segments on click (ignoring drags), and disposes cleanly', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', {value: 320, configurable: true});
    Object.defineProperty(container, 'clientHeight', {value: 320, configurable: true});
    document.body.appendChild(container);

    const onSelect = jest.fn();
    const viewer = new ToolHolderViewer3D(container, {onSelectSegment: onSelect});
    const er32 = getDefaultHolder('er32')!;
    const {body} = splitFlange(er32.segments);

    viewer.setHolder(er32.segments, {bodyCount: body.length, selectedSegmentIndex: 0, resetCamera: true});

    // Selected segment (0, including nut-slots) receives subtle cyan emissive + outline rings while preserving black nut color
    const scene = (viewer as any).scene as THREE.Scene;
    const findMesh = (name: string) => scene.getObjectByName(name) as THREE.Mesh;
    const seg0Mat = findMesh('holder-seg-0').material as THREE.MeshPhongMaterial;
    expect(seg0Mat.emissive.getHex()).toBe(0x061b2e);
    expect(seg0Mat.color.getHex()).toBe(0x090b0d);
    expect((findMesh('holder-seg-0-nut-slots').material as THREE.MeshPhongMaterial).emissive.getHex()).toBe(0x061b2e);
    expect((findMesh('holder-seg-1').material as THREE.MeshPhongMaterial).emissive.getHex()).toBe(0x000000);
    expect(scene.getObjectByName('holder-selection-ring-bottom')).toBeTruthy();
    expect(scene.getObjectByName('holder-selection-ring-top')).toBeTruthy();

    // Switching selection moves highlight cleanly
    viewer.setSelection(1);
    expect((findMesh('holder-seg-0').material as THREE.MeshPhongMaterial).emissive.getHex()).toBe(0x000000);
    expect((findMesh('holder-seg-1').material as THREE.MeshPhongMaterial).emissive.getHex()).toBe(0x061b2e);

    // Simulate user orbiting camera, then editing a segment (resetCamera: false) -> camera preserved
    const camera = (viewer as any).camera as THREE.PerspectiveCamera;
    camera.position.set(120, -40, 80);
    const edited = er32.segments.map((s, i) => i == 1 ? {...s, heightMm: 12} : s);
    viewer.setHolder(edited, {bodyCount: body.length, selectedSegmentIndex: 1, resetCamera: false});
    expect(camera.position.x).toBeCloseTo(120, 4);
    expect(camera.position.y).toBeCloseTo(-40, 4);
    expect(camera.position.z).toBeCloseTo(80, 4);

    // Switching holders (resetCamera: true) re-frames camera
    const chuck = getDefaultHolder('chuck-13')!;
    const chuckBody = splitFlange(chuck.segments).body;
    viewer.setHolder(chuck.segments, {bodyCount: chuckBody.length, selectedSegmentIndex: 0, resetCamera: true});
    expect(camera.position.x).not.toBeCloseTo(120, 1);

    // Pointer pick: click (< 5px movement) selects hit body segment; drag (>= 5px) ignored; flange segment ignored
    viewer.canvas.getBoundingClientRect = () => ({left: 0, top: 0, width: 320, height: 320} as DOMRect);
    const raycaster = (viewer as any).raycaster as THREE.Raycaster;
    const spy = jest.spyOn(raycaster, 'intersectObjects');

    spy.mockReturnValue([{object: findMesh('holder-seg-1-knurl-0')} as any]);
    viewer.canvas.dispatchEvent(new PointerEvent('pointerdown', {clientX: 160, clientY: 160, button: 0, pointerId: 1}));
    viewer.canvas.dispatchEvent(new PointerEvent('pointerup', {clientX: 162, clientY: 161, button: 0, pointerId: 1}));
    expect(onSelect).toHaveBeenCalledWith(1);

    // Drag >= 5px should not trigger selection
    onSelect.mockClear();
    viewer.canvas.dispatchEvent(new PointerEvent('pointerdown', {clientX: 100, clientY: 100, button: 0, pointerId: 2}));
    viewer.canvas.dispatchEvent(new PointerEvent('pointerup', {clientX: 112, clientY: 100, button: 0, pointerId: 2}));
    expect(onSelect).not.toHaveBeenCalled();

    // Clicking the CAT40 flange ([R287], not a body segment) should not select
    spy.mockReturnValue([{object: findMesh('holder-flange')} as any]);
    viewer.canvas.dispatchEvent(new PointerEvent('pointerdown', {clientX: 160, clientY: 80, button: 0, pointerId: 3}));
    viewer.canvas.dispatchEvent(new PointerEvent('pointerup', {clientX: 160, clientY: 80, button: 0, pointerId: 3}));
    expect(onSelect).not.toHaveBeenCalled();

    // Dispose cleans up canvas, observer, controls, and renderer
    viewer.dispose();
    expect(container.contains(viewer.canvas)).toBe(false);
    expect(disconnectSpy).toHaveBeenCalled();
    container.remove();
  });

  test('[R259] renders the selected tool cutter shape, dimensions, and exact stickout in the holder', () => {
    const er16 = getDefaultHolder('er16')!;
    const {body} = splitFlange(er16.segments);

    // 90° V-bit with explicit 18.85 mm stickout
    const vTool = buildPreviewToolModel({
      type: 'V',
      diameterMm: 6.7,
      fluteLengthMm: 3,
      shankDiameterMm: 6.7,
      tipAngleDeg: 90,
      stickoutMm: 18.85,
    }, er16.segments);
    expect(vTool.shape).toBe('v');
    expect(vTool.angle).toBe(90);
    expect(vTool.diameter).toBe(6.7);
    expect(vTool.stickout).toBe(18.85);

    // Tapered bullnose with corner radius and side taper
    const bull = buildPreviewToolModel({
      type: 'TAPER_BULL',
      diameterMm: 8,
      cornerRadiusMm: 1.5,
      taperAngleDeg: 5,
      stickoutMm: 42,
    }, er16.segments);
    expect(bull.shape).toBe('bull');
    expect(bull.cornerRadius).toBe(1.5);
    expect(bull.taper).toBe(5);
    expect(bull.stickout).toBe(42);

    // Holder nose starts at exact stickoutMm in the 3D scene
    const container = document.createElement('div');
    document.body.appendChild(container);
    const viewer = new ToolHolderViewer3D(container);
    viewer.setHolder(er16.segments, {
      bodyCount: body.length,
      selectedSegmentIndex: 0,
      resetCamera: true,
      previewTool: {
        type: 'V',
        diameterMm: 6.7,
        fluteLengthMm: 3,
        shankDiameterMm: 6.7,
        tipAngleDeg: 90,
        stickoutMm: 18.85,
      },
    });
    const scene = (viewer as any).scene as THREE.Scene;
    const nutBox = new THREE.Box3().setFromObject(scene.getObjectByName('holder-seg-0')!);
    expect(nutBox.min.z).toBeCloseTo(18.85, 2);
    const cutterBox = new THREE.Box3().setFromObject(scene.getObjectByName('cutter')!);
    expect(cutterBox.min.z).toBeCloseTo(0, 2);
    expect(cutterBox.max.x - cutterBox.min.x).toBeCloseTo(6.7, 1);
    viewer.dispose();
    container.remove();
  });

  test('[R259] renders standalone metallic cutter when segments is empty, clears cleanly without previewTool, and keeps grab cursor without onSelectSegment', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', {value: 280, configurable: true});
    Object.defineProperty(container, 'clientHeight', {value: 600, configurable: true});
    document.body.appendChild(container);

    const viewer = new ToolHolderViewer3D(container);
    viewer.setHolder([], {
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera: true,
      previewTool: {type: 'DRILL', diameterMm: 5, fluteLengthMm: 18, stickoutMm: 30, tipAngleDeg: 118},
    });

    const scene = (viewer as any).scene as THREE.Scene;
    const cutter = scene.getObjectByName('cutter') as THREE.Mesh;
    const shank = scene.getObjectByName('shank') as THREE.Mesh;
    expect(cutter).toBeDefined();
    expect(shank).toBeDefined();
    expect(scene.getObjectByName('holder-seg-0')).toBeUndefined();
    expect((cutter.material as THREE.MeshPhongMaterial).transparent).toBe(false);
    expect(new THREE.Box3().setFromObject(shank).max.z).toBeCloseTo(30, 2);

    // Without onSelectSegment, pointer move stays grab and click does not throw
    viewer.canvas.dispatchEvent(new PointerEvent('pointermove', {clientX: 140, clientY: 300, buttons: 0}));
    expect(viewer.canvas.style.cursor).toBe('grab');
    viewer.canvas.dispatchEvent(new PointerEvent('pointerdown', {clientX: 140, clientY: 300, button: 0, pointerId: 1}));
    viewer.canvas.dispatchEvent(new PointerEvent('pointerup', {clientX: 140, clientY: 300, button: 0, pointerId: 1}));

    // Clearing scene for an empty slot removes cutter and shank
    viewer.setHolder([], {bodyCount: 0, selectedSegmentIndex: -1});
    expect(scene.getObjectByName('cutter')).toBeUndefined();
    expect(scene.getObjectByName('shank')).toBeUndefined();

    viewer.dispose();
    container.remove();
  });

  test('[E282] [R259] [U36] renders projected SVG CAD dimension overlay in G21/G20, tracks camera orbit/zoom, clamps inside viewport, hides when omitted or in holder editor, and cleans up on dispose', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', {value: 335, configurable: true});
    Object.defineProperty(container, 'clientHeight', {value: 678, configurable: true});
    document.body.appendChild(container);

    const er32 = getDefaultHolder('er32')!;
    const totalMm = Math.round((holderTotalHeight(er32.segments) + 33.4) * 10000) / 10000;
    expect(totalMm).toBe(113);

    const viewer = new ToolHolderViewer3D(container);
    const svg = container.querySelector('#tools-preview-dimension') as SVGSVGElement;
    const label = container.querySelector('#tools-preview-length') as SVGTextElement;
    expect(svg).not.toBeNull();
    expect(svg.classList.contains('toolViewerDimOverlay')).toBe(true);
    expect(svg.style.display).toBe('none');
    expect(label).not.toBeNull();

    // Render ER32 + 33.4 mm stickout in G21 -> 113.00 mm
    currentModal.units = 'G21';
    viewer.setHolder(er32.segments, {
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera: true,
      previewTool: {type: 'FLAT', diameterMm: 10, fluteLengthMm: 22, stickoutMm: 33.4},
      spindleToTipMm: totalMm,
    });

    expect(svg.style.display).toBe('');
    expect(label.textContent).toBe('113.00 mm');
    expect(label.getAttribute('data-length-mm')).toBe('113');

    const exts = [...svg.querySelectorAll('line.toolViewerDimExt')] as SVGLineElement[];
    const dimLine = svg.querySelector('line.toolViewerDimLine') as SVGLineElement;
    const arrows = [...svg.querySelectorAll('polygon.toolViewerDimArrow')] as SVGPolygonElement[];
    const halo = svg.querySelector('rect.toolViewerDimHalo') as SVGRectElement;
    expect(exts).toHaveLength(2);
    expect(arrows).toHaveLength(2);
    expect(exts[0].style.display).toBe('');
    expect(exts[1].style.display).toBe('');
    expect(dimLine.style.display).toBe('');
    expect(arrows[0].style.display).toBe('');
    expect(arrows[1].style.display).toBe('');

    // Spindle nose (z = 113) projects above tool tip (z = 0); horizontal extensions and vertical dimension line
    const yTop = parseFloat(exts[0].getAttribute('y1')!);
    const yBot = parseFloat(exts[1].getAttribute('y1')!);
    expect(yTop).toBeLessThan(yBot);
    expect(exts[0].getAttribute('y1')).toBe(exts[0].getAttribute('y2'));
    expect(exts[1].getAttribute('y1')).toBe(exts[1].getAttribute('y2'));
    expect(dimLine.getAttribute('x1')).toBe(dimLine.getAttribute('x2'));
    const xDimBefore = parseFloat(dimLine.getAttribute('x1')!);
    expect(xDimBefore).toBeGreaterThan(120);
    expect(xDimBefore).toBeLessThan(335);

    // Label and halo stay cleanly inside viewport bounds
    const labelX = parseFloat(label.getAttribute('x')!);
    const labelY = parseFloat(label.getAttribute('y')!);
    const haloX = parseFloat(halo.getAttribute('x')!);
    const haloW = parseFloat(halo.getAttribute('width')!);
    expect(labelX).toBeGreaterThan(0);
    expect(labelX).toBeLessThan(335);
    expect(haloX).toBeGreaterThanOrEqual(0);
    expect(haloX + haloW).toBeLessThanOrEqual(335);
    expect(labelY).toBeGreaterThan(yTop);
    expect(labelY).toBeLessThan(yBot);

    // G20 inch label formatting
    currentModal.units = 'G20';
    viewer.setHolder(er32.segments, {
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera: false,
      previewTool: {type: 'FLAT', diameterMm: 10, fluteLengthMm: 22, stickoutMm: 33.4},
      spindleToTipMm: totalMm,
    });
    expect(label.textContent).toBe('4.449"');
    currentModal.units = 'G21';

    // Zooming in closely re-projects on OrbitControls 'change' and clamps label inside viewport
    const camera = (viewer as any).camera as THREE.PerspectiveCamera;
    const controls = (viewer as any).controls as { target: THREE.Vector3; listeners: Record<string, (() => void)[]> };
    camera.position.set(60, -60, 56.5);
    camera.lookAt(controls.target);
    for (const cb of controls.listeners.change ?? []) cb();
    const ySpanZoomed = parseFloat(dimLine.getAttribute('y2')!) - parseFloat(dimLine.getAttribute('y1')!);
    expect(ySpanZoomed).toBeGreaterThan(yBot - yTop);
    const zoomedHaloX = parseFloat(halo.getAttribute('x')!);
    const zoomedHaloW = parseFloat(halo.getAttribute('width')!);
    expect(zoomedHaloX).toBeGreaterThanOrEqual(0);
    expect(zoomedHaloX + zoomedHaloW).toBeLessThanOrEqual(335);

    // Omitting spindleToTipMm hides the overlay and restores centered camera view
    viewer.setHolder(er32.segments, {
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera: false,
      previewTool: {type: 'FLAT', diameterMm: 10},
    });
    expect(svg.style.display).toBe('none');
    expect(label.textContent).toBe('');
    expect(label.getAttribute('data-length-mm')).toBeNull();
    expect(camera.view?.enabled).toBeFalsy();

    // Holder editor viewer (with onSelectSegment) keeps its overlay hidden and avoids duplicate #tools-preview IDs
    const editorContainer = document.createElement('div');
    document.body.appendChild(editorContainer);
    const editorViewer = new ToolHolderViewer3D(editorContainer, {onSelectSegment: jest.fn()});
    editorViewer.setHolder(er32.segments, {bodyCount: 4, selectedSegmentIndex: 0, resetCamera: true});
    const editorSvg = editorContainer.querySelector('svg.toolViewerDimOverlay') as SVGSVGElement;
    expect(editorSvg).not.toBeNull();
    expect(editorSvg.id).toBe('');
    expect(editorSvg.style.display).toBe('none');
    editorViewer.dispose();
    editorContainer.remove();

    // Theme-token CSS rules registered for the CAD overlay
    registerClasses();
    const cssText = document.getElementById('touchnc-styles')!.textContent!;
    expect(cssText).toContain('.toolViewerDimOverlay {');
    expect(cssText).toContain('pointer-events: none;');
    expect(cssText).toContain('var(--accent-text)');
    expect(cssText).toContain('var(--viewer-bg)');
    expect(cssText).toContain('var(--text)');
    expect(cssText).toContain('font-variant-numeric: tabular-nums;');

    viewer.dispose();
    expect(container.contains(svg)).toBe(false);
    container.remove();
  });
});
