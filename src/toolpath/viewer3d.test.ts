// Viewer3D logic tests. Only the WebGL renderer is replaced (jsdom has no WebGL); the rest of
// three.js (cameras, geometry, boxes, colours) is real, so framing, progress colouring,
// visibility, stock outlines and tool shapes are tested as they run in the app.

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
    enableDamping = true;
    zoomToCursor = false;
    screenSpacePanning = false;
    touches: any = {};
    listeners: Record<string, (() => void)[]> = {};
    update = jest.fn();
    dispose = jest.fn();
    constructor(public camera: any, public dom: HTMLElement) {}
    addEventListener(type: string, cb: () => void) {
      (this.listeners[type] ??= []).push(cb);
    }
    emit(type: string) {
      (this.listeners[type] ?? []).forEach(cb => cb());
    }
  }
  return {OrbitControls};
});

import * as THREE from 'three';
import {BoxBounds, visibleSceneBounds, Viewer3D} from './viewer3d';
import {buildModel, GCodeModel, MoveKind, setToolHolderFallback, Tool} from './gcodeModel';
import {getDefaultHolder, holderMaxDiameter, holderTotalHeight} from '../machine/toolHolders';
import {Coordinate, themeChannel} from '../events/eventbus';
import {StockBox, StockMesh} from './stockBox';

// ------------------------------------------------------------------ test environment

let frames: FrameRequestCallback[] = [];
let resizeCallbacks: (() => void)[] = [];
const disconnect = jest.fn();

beforeAll(() => {
  (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  };
  (globalThis as any).ResizeObserver = class {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    disconnect = disconnect;
  };
});

beforeEach(() => {
  frames = [];
  resizeCallbacks = [];
  disconnect.mockClear();
  document.body.innerHTML = '';
  document.documentElement.style.removeProperty('--viewer-bg');
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  setToolHolderFallback(undefined);
  jest.restoreAllMocks();
});

function flushFrames() {
  const pending = frames;
  frames = [];
  pending.forEach(cb => cb(0));
}

function container(width = 800, height = 400): HTMLElement {
  const div = document.createElement('div');
  Object.defineProperty(div, 'clientWidth', {configurable: true, get: () => width});
  Object.defineProperty(div, 'clientHeight', {configurable: true, get: () => height});
  document.body.appendChild(div);
  return div;
}

function setSize(div: HTMLElement, width: number, height: number) {
  Object.defineProperty(div, 'clientWidth', {configurable: true, get: () => width});
  Object.defineProperty(div, 'clientHeight', {configurable: true, get: () => height});
}

/** The viewer's private parts, for assertions. */
function inner(v: Viewer3D): any {
  return v as any;
}

const model = (gcode: string): GCodeModel => buildModel(gcode, new Coordinate(0, 0, 10));

// A 100 x 20 mm rectangle cut 5 mm deep: one rapid approach, one plunge, four feed moves, one retract.
const RECT = [
  'G0 X0 Y0 Z5',
  'G1 Z-5 F100',
  'G1 X100',
  'G1 Y20',
  'G1 X0',
  'G1 Y0',
  'G0 Z5',
].join('\n') + '\n';

const color = (hex: number) => new THREE.Color(hex);
const FEED = color(0x1f5fd6), PLUNGE = color(0x00a0a0), RAPID = color(0xe8590c), DONE = color(0xb0b0b0);
const LINK = color(0x8b949e);

function segmentColor(lines: THREE.LineSegments, i: number): THREE.Color {
  const c = lines.geometry.getAttribute('color') as THREE.BufferAttribute;
  return new THREE.Color(c.getX(2 * i), c.getY(2 * i), c.getZ(2 * i));
}

function expectColor(actual: THREE.Color, expected: THREE.Color) {
  expect(actual.r).toBeCloseTo(expected.r, 5);
  expect(actual.g).toBeCloseTo(expected.g, 5);
  expect(actual.b).toBeCloseTo(expected.b, 5);
}

const flatTool = (diameter: number, fluteLength?: number): Tool =>
    ({diameter, shape: 'flat', angle: 90, source: 'override', cornerRadius: 0, fluteLength});

// ------------------------------------------------------------------ visibleSceneBounds (pure)

const paths: BoxBounds = {min: [10, 10, -5], max: [30, 20, 0]};
const rapids: BoxBounds = {min: [0, 0, 0], max: [40, 25, 30]};
const stock: BoxBounds = {min: [-50, -40, -20], max: [50, 40, 0]};

describe('visibleSceneBounds', () => {
  test('fits only paths when stock and rapids are hidden', () => {
    const box = visibleSceneBounds({paths: true, rapids: false, stock: false}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([10, 10, -5]);
    expect(box.max.toArray()).toEqual([30, 20, 0]);
  });

  test('fits only stock when paths and rapids are hidden', () => {
    const box = visibleSceneBounds({paths: false, rapids: false, stock: true}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([-50, -40, -20]);
    expect(box.max.toArray()).toEqual([50, 40, 0]);
  });

  test('fits only rapids when paths and stock are hidden', () => {
    const box = visibleSceneBounds({paths: false, rapids: true, stock: false}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([0, 0, 0]);
    expect(box.max.toArray()).toEqual([40, 25, 30]);
  });

  test('combines all currently visible layers', () => {
    const pathsAndRapids = visibleSceneBounds({paths: true, rapids: true, stock: false}, {paths, rapids, stock});
    expect(pathsAndRapids.min.toArray()).toEqual([0, 0, -5]);
    expect(pathsAndRapids.max.toArray()).toEqual([40, 25, 30]);

    const pathsAndStock = visibleSceneBounds({paths: true, rapids: false, stock: true}, {paths, rapids, stock});
    expect(pathsAndStock.min.toArray()).toEqual([-50, -40, -20]);
    expect(pathsAndStock.max.toArray()).toEqual([50, 40, 0]);
  });

  test('falls back cleanly when all layers are hidden or empty', () => {
    const allHidden = visibleSceneBounds({paths: false, rapids: false, stock: false}, {paths, rapids, stock});
    expect(allHidden.min.toArray()).toEqual([-50, -40, -20]);
    expect(allHidden.max.toArray()).toEqual([50, 40, 0]);

    const onlyAll = visibleSceneBounds({paths: false, rapids: false, stock: false}, {all: rapids});
    expect(onlyAll.min.toArray()).toEqual([0, 0, 0]);
    expect(onlyAll.max.toArray()).toEqual([40, 25, 30]);

    const empty = visibleSceneBounds({paths: true, rapids: true, stock: true}, {});
    expect(empty.min.toArray()).toEqual([-50, -50, -10]);
    expect(empty.max.toArray()).toEqual([50, 50, 10]);
  });

  test('ignores layers with non-finite bounds (empty geometry)', () => {
    const inf: BoxBounds = {min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity]};
    const box = visibleSceneBounds({paths: true, rapids: false, stock: true}, {paths: inf, stock});
    expect(box.min.toArray()).toEqual([-50, -40, -20]);
    expect(box.max.toArray()).toEqual([50, 40, 0]);
  });
});

// ------------------------------------------------------------------ Viewer3D

describe('Viewer3D setup', () => {
  test('attaches a touch-ready canvas, sizes the renderer, and starts in the iso view', () => {
    const div = container(800, 400);
    const v = new Viewer3D(div);
    expect(div.contains(v.canvas)).toBe(true);
    expect(v.canvas.style.touchAction).toBe('none');
    expect(v.canvas.style.width).toBe('100%');
    expect(inner(v).renderer.setSize).toHaveBeenCalledWith(800, 400, false);
    expect(v.getVisibility()).toEqual({paths: true, rapids: false, stock: true});
    expect(inner(v).tool.visible).toBe(false);
    // iso: looking from +X, -Y, +Z
    const dir = inner(v).camera.position.clone().sub(inner(v).controls.target);
    expect(dir.x).toBeGreaterThan(0);
    expect(dir.y).toBeLessThan(0);
    expect(dir.z).toBeGreaterThan(0);
  });

  test('a zero-size container falls back to 400 x 400', () => {
    const v = new Viewer3D(container(0, 0));
    expect(inner(v).renderer.setSize).toHaveBeenCalledWith(400, 400, false);
  });

  test('renders on demand, once per frame however many times it is asked', () => {
    const v = new Viewer3D(container());
    flushFrames();
    const render = inner(v).renderer.render as jest.Mock;
    render.mockClear();
    v.render();
    v.render();
    v.render();
    expect(render).not.toHaveBeenCalled();
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);
    v.render();
    flushFrames();
    expect(render).toHaveBeenCalledTimes(2);
  });

  test('[N4] a viewer in a tab that is not shown (detached) does not render until it is shown again', () => {
    const div = container();
    const v = new Viewer3D(div);
    flushFrames();
    const render = inner(v).renderer.render as jest.Mock;
    render.mockClear();
    div.remove();
    v.render();
    flushFrames();
    expect(render).not.toHaveBeenCalled();
    document.body.appendChild(div);
    resizeCallbacks.forEach(cb => cb());  // shown again: the resize observer fires
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);
  });

  test('orbiting (controls change) re-renders', () => {
    const v = new Viewer3D(container());
    flushFrames();
    const render = inner(v).renderer.render as jest.Mock;
    render.mockClear();
    inner(v).controls.emit('change');
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);
  });

  test('the background follows the theme', () => {
    document.documentElement.style.setProperty('--viewer-bg', '#123456');
    const v = new Viewer3D(container());
    expect(inner(v).scene.background.getHexString()).toBe('123456');
    document.documentElement.style.setProperty('--viewer-bg', '#abcdef');
    themeChannel.sendEvent('Light');
    expect(inner(v).scene.background.getHexString()).toBe('abcdef');
  });

  test('without a theme colour the background stays as it was', () => {
    const v = new Viewer3D(container());
    const before = inner(v).scene.background.getHexString();
    themeChannel.sendEvent('Light');
    expect(inner(v).scene.background.getHexString()).toBe(before);
  });

  test('dispose releases listeners, controls, geometry and the renderer', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    v.dispose();
    expect(disconnect).toHaveBeenCalled();
    expect(inner(v).controls.dispose).toHaveBeenCalled();
    expect(inner(v).renderer.dispose).toHaveBeenCalled();
    expect(inner(v).cuts).toBeUndefined();
    expect(inner(v).rapids).toBeUndefined();
    // the theme listener is gone
    document.documentElement.style.setProperty('--viewer-bg', '#112233');
    themeChannel.sendEvent('Light');
    expect(inner(v).scene.background.getHexString()).not.toBe('112233');
  });
});

describe('Viewer3D toolpaths', () => {
  test('splits cutting moves and rapids into separate layers with the right colours', () => {
    const m = model(RECT);
    const v = new Viewer3D(container());
    v.setModel(m);
    const cuts = inner(v).cuts.object as THREE.LineSegments;
    const rapidLines = inner(v).rapids.object as THREE.LineSegments;

    let nCut = 0, nRapid = 0;
    for (let i = 0; i < m.segmentCount; i++) {
      m.kinds[i] == MoveKind.Rapid ? nRapid++ : nCut++;
    }
    expect(cuts.geometry.getAttribute('position').count).toBe(2 * nCut);
    expect(rapidLines.geometry.getAttribute('position').count).toBe(2 * nRapid);
    expect(nCut).toBe(5);  // plunge + 4 sides

    // first cut is the plunge, the rest are feed moves; every rapid is orange
    expectColor(segmentColor(cuts, 0), PLUNGE);
    for (let i = 1; i < nCut; i++) {
      expectColor(segmentColor(cuts, i), FEED);
    }
    for (let i = 0; i < nRapid; i++) {
      expectColor(segmentColor(rapidLines, i), RAPID);
    }
  });

  test('[P4] feed moves marked (LINK) are drawn grey in the cutting layer', () => {
    const m = model('G0 X0 Y0 Z5\nG1 Z-1 F100\nG1 X10 F100\nG1 Z-0.75 F1600 (LINK)\nG1 X10 Y10 (LINK)\nG3 X0 Y10 I-5 J0 (LINK)\nG1 Z-1 F100\nG1 X0 Y0\n');
    const v = new Viewer3D(container());
    v.setModel(m);
    const cuts = inner(v).cuts.object as THREE.LineSegments;
    expect(Array.from(m.kinds)).toContain(MoveKind.Link);
    expectColor(segmentColor(cuts, 0), PLUNGE);
    expectColor(segmentColor(cuts, 1), FEED);
    expectColor(segmentColor(cuts, 2), LINK);
    expectColor(segmentColor(cuts, 3), LINK);
    expectColor(segmentColor(cuts, 4), LINK);  // first chord of the (LINK) arc
    const n = cuts.geometry.getAttribute('position').count / 2;
    expectColor(segmentColor(cuts, n - 1), FEED);
  });

  test('paths are lifted slightly above the floors they cut, and rapids start hidden', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    expect(inner(v).cuts.object.position.z).toBeCloseTo(0.02);
    expect(inner(v).rapids.object.position.z).toBeCloseTo(0.02);
    expect(inner(v).cuts.object.visible).toBe(true);
    expect(inner(v).rapids.object.visible).toBe(false);
    expect(inner(v).content.children).toHaveLength(2);
  });

  test('[R52] [R111] the origin triad is drawn like the CAM view: labelled X/Y/Z arrows on top, sized by the program then the stock', () => {
    const v = new Viewer3D(container());
    v.setModel(model('G1 X1 Y1 Z0 F100\n'));
    const triad = inner(v).axes as THREE.Group;
    expect(triad.name).toBe('program-triad');
    const arrows = ['x', 'y', 'z'].map(a => triad.getObjectByName(`axis-${a}`) as THREE.ArrowHelper);
    expect(arrows.every(a => a instanceof THREE.ArrowHelper)).toBe(true);
    expect(((arrows[0].line.material as THREE.LineBasicMaterial).color.getHex())).toBe(0xef4444);
    expect(((arrows[1].line.material as THREE.LineBasicMaterial).color.getHex())).toBe(0x22c55e);
    expect(((arrows[2].line.material as THREE.LineBasicMaterial).color.getHex())).toBe(0x3b82f6);
    expect((arrows[2].line.material as THREE.Material).depthTest).toBe(false);
    expect(arrows[0].position.toArray()).toEqual([0, 0, 0]);
    expect(inner(v).axesLength).toBeCloseTo(2.5);  // never below 2.5 mm

    v.setModel(model('G1 X100 Y50 Z0 F100\n'));
    expect(inner(v).axesLength).toBeCloseTo(22);   // 22% of the largest dimension
    v.setStock({x0: 0, y0: 0, x1: 1000, y1: 20, top: 0, bottom: -10}, undefined);
    expect(inner(v).axesLength).toBeCloseTo(40);   // capped at 40 mm
  });

  test('replacing or clearing the model disposes the previous layers and the stock', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    const oldCuts = inner(v).cuts.object.geometry as THREE.BufferGeometry;
    const dispose = jest.spyOn(oldCuts, 'dispose');
    v.setStock({x0: 0, y0: 0, x1: 100, y1: 20, top: 0, bottom: -10}, undefined);
    v.setModel(undefined);
    expect(dispose).toHaveBeenCalled();
    expect(inner(v).content.children).toHaveLength(0);
    expect(inner(v).stockOutline).toBeUndefined();
  });
});

describe('Viewer3D progress', () => {
  test('greys out executed segments, and restores them when progress goes back', () => {
    const m = model(RECT);
    const v = new Viewer3D(container());
    v.setModel(m);
    const cuts = inner(v).cuts.object as THREE.LineSegments;
    const offsets: Uint32Array = inner(v).cuts.offsets;

    // the controller has read up to the end of the 3rd cutting move's line
    v.setProgress(offsets[2]);
    for (let i = 0; i <= 2; i++) {
      expectColor(segmentColor(cuts, i), DONE);
    }
    expectColor(segmentColor(cuts, 3), FEED);
    expectColor(segmentColor(cuts, 4), FEED);

    // back to just before the second cut (e.g. a new run): only the plunge stays grey
    v.setProgress(offsets[1] - 1);
    expectColor(segmentColor(cuts, 0), DONE);
    expectColor(segmentColor(cuts, 1), FEED);
    expectColor(segmentColor(cuts, 2), FEED);

    // back to the start: original colours
    v.setProgress(0);
    expectColor(segmentColor(cuts, 0), PLUNGE);
    expectColor(segmentColor(cuts, 1), FEED);
  });

  test('a segment is done only once the controller has read its whole line', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    const cuts = inner(v).cuts.object as THREE.LineSegments;
    const offsets: Uint32Array = inner(v).cuts.offsets;
    v.setProgress(offsets[0] - 1);
    expectColor(segmentColor(cuts, 0), PLUNGE);
    v.setProgress(offsets[0]);
    expectColor(segmentColor(cuts, 0), DONE);
  });

  test('the end of the program greys everything, rapids included', () => {
    const m = model(RECT);
    const v = new Viewer3D(container());
    v.setModel(m);
    v.setProgress(m.length + 10);
    const cuts = inner(v).cuts.object as THREE.LineSegments;
    const rapidLines = inner(v).rapids.object as THREE.LineSegments;
    for (let i = 0; i < cuts.geometry.getAttribute('position').count / 2; i++) {
      expectColor(segmentColor(cuts, i), DONE);
    }
    for (let i = 0; i < rapidLines.geometry.getAttribute('position').count / 2; i++) {
      expectColor(segmentColor(rapidLines, i), DONE);
    }
  });

  test('re-renders only when the colours actually change', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    flushFrames();
    const render = inner(v).renderer.render as jest.Mock;
    const offsets: Uint32Array = inner(v).cuts.offsets;
    render.mockClear();

    v.setProgress(offsets[1]);
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);

    v.setProgress(offsets[1]);  // same position
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);

    v.setProgress(offsets[1] + 1);  // still inside the next line: nothing new is done
    flushFrames();
    expect(render).toHaveBeenCalledTimes(1);
  });

  test('progress without a model is harmless', () => {
    const v = new Viewer3D(container());
    expect(() => v.setProgress(100)).not.toThrow();
  });
});

describe('Viewer3D visibility', () => {
  test('toggles each layer and returns a copy of the state', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    v.setStock({x0: 0, y0: 0, x1: 100, y1: 20, top: 0, bottom: -10}, undefined);

    v.setVisibility({paths: false, rapids: true});
    expect(inner(v).cuts.object.visible).toBe(false);
    expect(inner(v).rapids.object.visible).toBe(true);
    expect(inner(v).stockOutline.visible).toBe(true);

    v.setVisibility({stock: false});
    expect(inner(v).stockOutline.visible).toBe(false);

    const state = v.getVisibility();
    state.paths = true;
    expect(v.getVisibility().paths).toBe(false);
  });

  test('the raw stock outline hides once the simulated stock is shown', () => {
    const v = new Viewer3D(container());
    const box: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -5};
    v.setStock(box, undefined);
    expect(inner(v).stockOutline.visible).toBe(true);
    v.setStock(box, mesh());
    expect(inner(v).stockOutline.visible).toBe(false);
    expect(inner(v).stockMesh.visible).toBe(true);
    v.setVisibility({stock: false});
    expect(inner(v).stockMesh.visible).toBe(false);
  });
});

function mesh(extra: Partial<StockMesh> = {}): StockMesh {
  return {
    positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, -5]),
    colors: new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0]),
    legend: [],
    volume: 500,
    removedVolume: 0,
    levels: 1,
    warnings: [],
    millis: 1,
    ...extra,
  };
}

describe('Viewer3D stock', () => {
  const vertices = (v: Viewer3D) => inner(v).stockOutline.geometry.getAttribute('position').count;

  test('a box stock is drawn as its 12 edges, at its position', () => {
    const v = new Viewer3D(container());
    v.setStock({x0: 10, y0: 20, x1: 60, y1: 50, top: 0, bottom: -12}, undefined);
    expect(vertices(v)).toBe(24);
    const g = inner(v).stockOutline.geometry as THREE.BufferGeometry;
    g.computeBoundingBox();
    expect(g.boundingBox!.min.toArray()).toEqual([10, 20, -12]);
    expect(g.boundingBox!.max.toArray()).toEqual([60, 50, 0]);
  });

  test('a cylinder is drawn as top and bottom circles; a tube adds its hole', () => {
    const v = new Viewer3D(container());
    v.setStock({x0: -25, y0: -25, x1: 25, y1: 25, top: 0, bottom: -10, round: true}, undefined);
    expect(vertices(v)).toBe(96 * 2 * 2);
    const g = inner(v).stockOutline.geometry as THREE.BufferGeometry;
    g.computeBoundingBox();
    expect(g.boundingBox!.max.x).toBeCloseTo(25);
    expect(g.boundingBox!.min.z).toBeCloseTo(-10);

    v.setStock({x0: -25, y0: -25, x1: 25, y1: 25, top: 0, bottom: -10, round: true, inner: 20}, undefined);
    expect(vertices(v)).toBe(96 * 2 * 2 * 2);
  });

  test('replacing the stock disposes the old outline and mesh', () => {
    const v = new Viewer3D(container());
    const box: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -5};
    v.setStock(box, mesh());
    const outline = jest.spyOn(inner(v).stockOutline.geometry, 'dispose');
    const meshGeometry = jest.spyOn(inner(v).stockMesh.geometry, 'dispose');
    v.setStock(undefined, undefined);
    expect(outline).toHaveBeenCalled();
    expect(meshGeometry).toHaveBeenCalled();
    expect(inner(v).stockOutline).toBeUndefined();
    expect(inner(v).stockMesh).toBeUndefined();
  });

  test('a simulated mesh without normals is flat shaded; one with normals and an index is smooth', () => {
    const v = new Viewer3D(container());
    const box: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -5};
    v.setStock(box, mesh());
    expect(inner(v).stockMesh.material.flatShading).toBe(true);
    expect(inner(v).stockMesh.geometry.getAttribute('normal')).toBeDefined();  // computed
    expect(inner(v).stockMesh.material.vertexColors).toBe(true);

    v.setStock(box, mesh({
      positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      index: new Uint32Array([0, 1, 2]),
    }));
    expect(inner(v).stockMesh.material.flatShading).toBe(false);
    expect(inner(v).stockMesh.geometry.getIndex().count).toBe(3);
  });
});

describe('Viewer3D framing', () => {
  const camera = (v: Viewer3D): THREE.OrthographicCamera => inner(v).camera;
  const target = (v: Viewer3D): THREE.Vector3 => inner(v).controls.target;

  test('fit centres on the visible toolpaths', () => {
    const v = new Viewer3D(container(800, 400));
    v.setModel(model(RECT));  // setModel fits
    expect(target(v).x).toBeCloseTo(50);
    expect(target(v).y).toBeCloseTo(10);
  });

  test('fit frames the stock alone when the toolpaths are hidden (only visible layers count)', () => {
    const v = new Viewer3D(container(800, 400));
    v.setModel(model(RECT));
    v.setStock({x0: -100, y0: -60, x1: 300, y1: 140, top: 0, bottom: -10}, undefined);
    v.setVisibility({paths: false, stock: true});
    v.fit();
    expect(target(v).x).toBeCloseTo(100);
    expect(target(v).y).toBeCloseTo(40);
    expect(target(v).z).toBeCloseTo(-5);
  });

  test('fit uses the simulated mesh bounds once it exists', () => {
    const v = new Viewer3D(container(800, 400));
    v.setStock({x0: -100, y0: -100, x1: 100, y1: 100, top: 0, bottom: -10}, mesh());
    v.setVisibility({paths: false, stock: true});
    v.fit();
    // the mesh is the single triangle (0,0,0)-(10,0,0)-(0,10,-5)
    expect(target(v).x).toBeCloseTo(5);
    expect(target(v).y).toBeCloseTo(5);
    expect(target(v).z).toBeCloseTo(-2.5);
  });

  test('the top view frames a wide part to the view: the wider extent sets the zoom', () => {
    const v = new Viewer3D(container(800, 400));
    v.setModel(model(RECT));
    v.setView('top');
    const c = camera(v);
    // the part is 100 x 20: half-width 50 needs 50 * 400 / 800 = 25 of half-height, plus a 10% margin
    expect(c.top).toBeCloseTo(27.5, 0);
    expect(c.bottom).toBeCloseTo(-27.5, 0);
    expect(c.right - c.left).toBeCloseTo(2 * 27.5 * 800 / 400, 0);
    // the frustum keeps the container's aspect ratio
    expect((c.right - c.left) / (c.top - c.bottom)).toBeCloseTo(2, 5);
  });

  test('a tall part in a wide view: the height sets the zoom', () => {
    const v = new Viewer3D(container(800, 400));
    v.setModel(model('G0 X0 Y0 Z1\nG1 Z-1 F100\nG1 Y100\nG1 X10\nG1 Y0\nG1 X0\n'));
    v.setView('top');
    expect(camera(v).top).toBeCloseTo(55, 0);  // half-height 50 + 10%
  });

  test('a toolbar covering the bottom of the canvas shifts the drawing up', () => {
    const div = container(800, 400);
    const v = new Viewer3D(div);
    v.setModel(model(RECT));
    v.setView('top');
    const before = {top: camera(v).top, bottom: camera(v).bottom};
    v.reservedBottom = 100;
    resizeCallbacks.forEach(cb => cb());
    // more world space below the centre than above it: the drawing sits in the uncovered part
    expect(Math.abs(camera(v).bottom)).toBeGreaterThan(camera(v).top);
    expect(camera(v).top).toBeGreaterThan(0);
    expect(camera(v).top).not.toBeCloseTo(before.top, 3);

    // never more than a third of the height is reserved
    v.reservedBottom = 10_000;
    resizeCallbacks.forEach(cb => cb());
    const perPixel = (camera(v).right - camera(v).left) / 800;
    expect(-camera(v).bottom - camera(v).top).toBeCloseTo(400 / 3 * perPixel, 3);
  });

  test('resizing the container resizes the renderer and keeps the part fitted', () => {
    const div = container(800, 400);
    const v = new Viewer3D(div);
    v.setModel(model(RECT));
    v.setView('top');
    setSize(div, 400, 400);
    resizeCallbacks.forEach(cb => cb());
    expect(inner(v).renderer.setSize).toHaveBeenLastCalledWith(400, 400, false);
    // square view: the 50 mm half-width now sets the zoom
    expect(camera(v).right).toBeCloseTo(55, 0);
    expect(camera(v).top).toBeCloseTo(55, 0);
  });

  test('preset views look from the expected sides', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    const dir = () => camera(v).position.clone().sub(target(v)).normalize();

    v.setView('top');
    expect(dir().z).toBeCloseTo(1, 3);
    v.setView('front');
    expect(dir().y).toBeCloseTo(-1, 5);
    v.setView('left');
    expect(dir().x).toBeCloseTo(-1, 5);
    v.setView('right');
    expect(dir().x).toBeCloseTo(1, 5);
    v.setView('iso');
    expect(dir().x).toBeGreaterThan(0);
    expect(dir().y).toBeLessThan(0);
    expect(dir().z).toBeGreaterThan(0);
  });

  test('fit keeps the current viewing direction', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    v.setView('left');
    v.fit();
    const dir = camera(v).position.clone().sub(target(v)).normalize();
    expect(dir.x).toBeCloseTo(-1, 5);
  });

  test('fit with the camera on its target falls back to the iso direction', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    camera(v).position.copy(target(v));
    v.fit();
    const dir = camera(v).position.clone().sub(target(v));
    expect(dir.x).toBeGreaterThan(0);
    expect(dir.y).toBeLessThan(0);
    expect(dir.z).toBeGreaterThan(0);
  });

  test('rotate orbits around the target at the same distance, and never flips over the poles', () => {
    const v = new Viewer3D(container());
    v.setModel(model(RECT));
    v.setView('front');
    const distance = camera(v).position.distanceTo(target(v));

    v.rotate(90, 0);  // a quarter turn around Z
    expect(camera(v).position.distanceTo(target(v))).toBeCloseTo(distance, 3);
    const dir = camera(v).position.clone().sub(target(v)).normalize();
    expect(Math.abs(dir.y)).toBeLessThan(1e-6);  // no longer in front
    expect(Math.abs(dir.x)).toBeCloseTo(1, 5);

    v.rotate(0, 500);  // far past the top
    const up = camera(v).position.clone().sub(target(v)).normalize();
    expect(up.z).toBeLessThan(1);
    expect(up.z).toBeGreaterThan(0.99);
    expect(camera(v).position.distanceTo(target(v))).toBeCloseTo(distance, 3);
  });

  test('framing with nothing to show uses a default 100 x 100 x 20 box', () => {
    const v = new Viewer3D(container(400, 400));
    v.setView('top');
    expect(target(v).toArray().map(n => Math.round(n * 1000) / 1000)).toEqual([0, 0, 0]);
    expect(camera(v).top).toBeCloseTo(55, 0);
  });
});

describe('Viewer3D tool', () => {
  const toolMesh = (v: Viewer3D) => inner(v).tool.getObjectByName('cutter') as THREE.Mesh;
  const toolBox = (v: Viewer3D) => {
    const box = new THREE.Box3();
    inner(v).tool.traverse((c: THREE.Object3D) => {
      if (c instanceof THREE.Mesh) {
        c.geometry.computeBoundingBox();
        if (c.geometry.boundingBox) box.union(c.geometry.boundingBox);
      }
    });
    return box;
  };

  test('shows the tool at the position with its tip at the origin', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(10, 20, 5, flatTool(6, 20));
    expect(inner(v).tool.visible).toBe(true);
    expect(inner(v).tool.position.toArray()).toEqual([10, 20, 5]);
    expect(inner(v).tool.children).toHaveLength(1);
    const b = toolBox(v);
    expect(b.min.z).toBeCloseTo(0);
    expect(b.max.z).toBeCloseTo(20);       // flute length
    expect(b.max.x).toBeCloseTo(3);        // radius
    expect(b.min.x).toBeCloseTo(-3);
  });

  test('rebuilds the geometry only when the tool changes', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, flatTool(6, 20));
    const first = toolMesh(v).geometry;
    v.setToolPosition(5, 5, 5, flatTool(6, 20));
    expect(toolMesh(v).geometry).toBe(first);
    const disposeSpy = jest.spyOn(first, 'dispose');
    v.setToolPosition(5, 5, 5, flatTool(3, 20));
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(toolMesh(v).geometry).not.toBe(first);
    expect(toolBox(v).max.x).toBeCloseTo(1.5);
  });

  test('without a flute length the tool height follows the program (at least 10 mm), or 20 mm without one', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, flatTool(6));
    expect(toolBox(v).max.z).toBeCloseTo(20);

    v.setModel(model('G1 X0 Y0 Z0 F100\nG1 Z-100\n'));  // 100 mm of Z travel from Z10
    v.setToolPosition(0, 0, 0, flatTool(6));
    expect(toolBox(v).max.z).toBeCloseTo(110 * 0.6);

    v.setModel(model('G1 X1 Y0 Z10 F100\n'));  // flat program
    v.setToolPosition(0, 0, 0, flatTool(6));
    expect(toolBox(v).max.z).toBeCloseTo(10);
  });

  test('a ball end is rounded: halfway up its radius it is narrower than the shank', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {diameter: 6, shape: 'ball', angle: 90, source: 'override', cornerRadius: 3, fluteLength: 2});
    // the ball is taller than the flute length: the solid covers at least the ball
    expect(toolBox(v).max.z).toBeCloseTo(3);
    const pos = toolMesh(v).geometry.getAttribute('position') as THREE.BufferAttribute;
    let widthLow = 0;
    for (let i = 0; i < pos.count; i++) {
      if (pos.getZ(i) < 0.5) {
        widthLow = Math.max(widthLow, Math.hypot(pos.getX(i), pos.getY(i)));
      }
    }
    expect(widthLow).toBeLessThan(2);  // near the tip a ball is much narrower than its radius
  });

  test('a V bit is pointed: its cone height follows the included angle', () => {
    const v = new Viewer3D(container());
    const vbit = (angle: number): Tool => ({diameter: 6, shape: 'v', angle, source: 'override', fluteLength: 1});
    v.setToolPosition(0, 0, 0, vbit(90));
    expect(toolBox(v).max.z).toBeCloseTo(3);   // 3 / tan(45°)
    v.setToolPosition(0, 0, 0, vbit(60));
    expect(toolBox(v).max.z).toBeCloseTo(3 / Math.tan(Math.PI / 6));
    v.setToolPosition(0, 0, 0, vbit(0));        // clamped to 1°: very tall but finite
    expect(Number.isFinite(toolBox(v).max.z)).toBe(true);
    expect(toolBox(v).max.z).toBeGreaterThan(100);
  });

  test('a bull nose has a flat bottom with rounded corners', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {diameter: 6, shape: 'bull', angle: 90, source: 'override', cornerRadius: 1, fluteLength: 10});
    expect(toolBox(v).max.z).toBeCloseTo(10);
    const pos = toolMesh(v).geometry.getAttribute('position') as THREE.BufferAttribute;
    let widthAtTip = 0;
    for (let i = 0; i < pos.count; i++) {
      if (Math.abs(pos.getZ(i)) < 1e-6) {
        widthAtTip = Math.max(widthAtTip, Math.hypot(pos.getX(i), pos.getY(i)));
      }
    }
    expect(widthAtTip).toBeCloseTo(2, 3);  // flat part: radius minus the corner radius
  });

  test('a corner radius larger than the tool is clamped to the radius', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {diameter: 6, shape: 'bull', angle: 90, source: 'override', cornerRadius: 50, fluteLength: 1});
    expect(toolBox(v).max.z).toBeCloseTo(3);
    expect(toolBox(v).max.x).toBeCloseTo(3);
  });

  test('[R93] a Woodruff cutter is drawn with its narrow neck above the flutes', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {...flatTool(20, 3), shankDiameter: 8});
    const pos = toolMesh(v).geometry.getAttribute('position') as THREE.BufferAttribute;
    let widthLow = 0, widthHigh = 0;
    for (let i = 0; i < pos.count; i++) {
      const r = Math.hypot(pos.getX(i), pos.getY(i));
      if (pos.getZ(i) < 2.9) {
        widthLow = Math.max(widthLow, r);
      } else if (pos.getZ(i) > 3.1) {
        widthHigh = Math.max(widthHigh, r);
      }
    }
    expect(widthLow).toBeCloseTo(10, 3);   // the cutter
    expect(widthHigh).toBeCloseTo(4, 3);   // the neck
    expect(toolBox(v).max.z).toBeCloseTo(3 + 10);  // the shank is at least 10 mm long
  });

  test('[R93] a shank as wide as the cutter adds nothing', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {...flatTool(6, 20), shankDiameter: 6});
    expect(toolBox(v).max.z).toBeCloseTo(20);
  });

  test('[R95] a tapered tool widens along its taper up to the flute length', () => {
    const v = new Viewer3D(container());
    v.setToolPosition(0, 0, 0, {...flatTool(2, 10), taper: 5});
    expect(toolBox(v).max.z).toBeCloseTo(10);
    expect(toolBox(v).max.x).toBeCloseTo(1 + 10 * Math.tan(5 * Math.PI / 180), 3);
  });

  test('[R261] renders multi-part tool holder assembly, caches by key, updates on tool-table fallback changes, and preserves camera framing', () => {
    const er32 = getDefaultHolder('er32')!;
    const v = new Viewer3D(container(800, 400));
    v.setModel(model(RECT));
    const targetBefore = inner(v).controls.target.clone();
    const topBefore = inner(v).camera.top;

    // With explicit holder on Tool -> multi-part group matching stickout + holder bounds
    const held: Tool = {...flatTool(10, 18), number: 1, stickout: 25, holder: er32.segments};
    v.setToolPosition(10, 10, 0, held);
    expect(inner(v).tool.children.length).toBeGreaterThan(3);
    const b = toolBox(v);
    expect(b.min.z).toBeCloseTo(0, 4);
    expect(b.max.z).toBeCloseTo(25 + holderTotalHeight(er32.segments), 3);
    // -X: the CAT orientation notch ([R287]) cuts the rim at +X
    expect(-b.min.x).toBeCloseTo(holderMaxDiameter(er32.segments) / 2, 2);

    // Tall holder does not blow out sceneBox() camera framing
    v.fit();
    expect(inner(v).controls.target.toArray()).toEqual(targetBefore.toArray());
    expect(inner(v).camera.top).toBeCloseTo(topBefore, 4);

    // Same tool at a new position reuses cached children without rebuilding
    const cachedCutter = toolMesh(v);
    v.setToolPosition(20, 10, -2, held);
    expect(toolMesh(v)).toBe(cachedCutter);

    // External tool without HOLDER= picks up fallback from tool table and updates when edited
    const ext: Tool = {...flatTool(6, 15), number: 4};
    setToolHolderFallback(n => n == 4 ? {stickoutMm: 22, segments: getDefaultHolder('er16')!.segments} : undefined);
    const oldDispose = jest.spyOn(cachedCutter.geometry, 'dispose');
    v.setToolPosition(0, 0, 0, ext);
    expect(oldDispose).toHaveBeenCalledTimes(1);
    expect(toolBox(v).max.z).toBeCloseTo(22 + holderTotalHeight(getDefaultHolder('er16')!.segments), 3);

    // Disposing viewer releases tool assembly geometries
    const lastGeom = toolMesh(v).geometry;
    const finalDispose = jest.spyOn(lastGeom, 'dispose');
    v.dispose();
    expect(finalDispose).toHaveBeenCalledTimes(1);
  });
});

describe('[R281] Viewer3D workholding fixture', () => {
  // A Kurt 4" vise gripping the ±Y sides of a stock whose bottom is at Z-20, jaws 10 high ([E242])
  const KURT = [
    '(FIXTURE VISE Z=-20.000 H=10.000 PRESET=KURT-4)',
    '(FIXTURE JAW X=0.000 Y=-15.000 A=270.000 W=101.600 T=15.880)',
    '(FIXTURE JAW X=0.000 Y=15.000 A=90.000 W=101.600 T=15.880)',
  ].join('\n') + '\n';
  const CHUCK = [
    '(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-20.000 H=8.000)',
    '(FIXTURE JAW X=25.000 Y=0.000 A=0.000 W=16.000 T=25.000)',
    '(FIXTURE JAW X=-12.500 Y=21.651 A=120.000 W=16.000 T=25.000)',
    '(FIXTURE JAW X=-12.500 Y=-21.651 A=240.000 W=16.000 T=25.000)',
  ].join('\n') + '\n';
  const named = (group: THREE.Object3D, name: string) => group.children.filter(c => c.name == name);
  const fill = (o: THREE.Object3D) => ((o as THREE.Mesh).material as THREE.MeshBasicMaterial).color.getHex();
  const edgesOf = (group: THREE.Object3D) => group.children.filter(c => c.userData.fixtureEdge) as THREE.LineSegments[];

  afterEach(() => {
    delete document.documentElement.dataset.theme;
  });

  test('[E244] [R281] [R280] draws the program\'s vise in work coordinates with the stock layer, without changing the framing', () => {
    const v = new Viewer3D(container());
    const scene = inner(v).scene as THREE.Scene;
    v.setModel(model(RECT));
    expect(scene.getObjectByName('program-fixture')).toBeUndefined();
    const framed = inner(v).sceneBox().clone();

    v.setModel(model(KURT + RECT));
    const fixture = scene.getObjectByName('program-fixture')!;
    expect(fixture).toBeDefined();
    expect(named(fixture, 'cam-setup-vise-jaw-plate')).toHaveLength(2);
    expect(named(fixture, 'cam-setup-vise-jaw')).toHaveLength(2);
    expect(named(fixture, 'cam-setup-vise-body')).toHaveLength(1);
    expect(named(fixture, 'cam-setup-vise-window')).toHaveLength(2);
    expect(named(fixture, 'cam-setup-vise-base')).toHaveLength(1);
    expect(named(fixture, 'cam-setup-vise-screw')).toHaveLength(4);
    expect(named(fixture, 'cam-setup-vise-parallel')).toHaveLength(2);
    // the -Y jaw plate: 15.88 thick out from Y-15, 101.6 wide around X0, up to the jaw top Z-10
    const plate = new THREE.Box3().setFromObject(named(fixture, 'cam-setup-vise-jaw-plate')[0]);
    expect(plate.min.y).toBeCloseTo(-15 - 15.88, 3);
    expect(plate.max.y).toBeCloseTo(-15, 3);
    expect(plate.min.x).toBeCloseTo(-50.8, 3);
    expect(plate.max.x).toBeCloseTo(50.8, 3);
    expect(plate.max.z).toBeCloseTo(-10, 3);
    expect((named(fixture, 'cam-setup-vise-jaw-plate')[0] as THREE.Mesh).material).toMatchObject({transparent: true, depthWrite: false});
    // not part of the framing
    expect(inner(v).sceneBox().equals(framed)).toBe(true);

    // shown and hidden with the stock, also while live carving replaces the static stock
    v.setVisibility({stock: false});
    expect(fixture.visible).toBe(false);
    v.setVisibility({stock: true});
    expect(fixture.visible).toBe(true);
    v.setLiveStockActive(true, 4);
    expect(fixture.visible).toBe(true);
    v.setLiveStockActive(false);
    expect(fixture.visible).toBe(true);

    // a program without a fixture draws none, and the old meshes are freed
    const dispose = jest.spyOn((named(fixture, 'cam-setup-vise-jaw-plate')[0] as THREE.Mesh).geometry, 'dispose');
    v.setModel(model(RECT));
    expect(scene.getObjectByName('program-fixture')).toBeUndefined();
    expect(dispose).toHaveBeenCalled();
  });

  test('[E244] [R281] the CAM look in the light theme, lighter edges in the dark theme', () => {
    const v = new Viewer3D(container());
    v.setModel(model(KURT + RECT));
    const fixture = inner(v).scene.getObjectByName('program-fixture') as THREE.Object3D;
    const jaw = named(fixture, 'cam-setup-vise-jaw-plate')[0];
    expect(fill(jaw)).toBe(0xa3afbb);
    expect(edgesOf(fixture).map(fill)).toContain(0x475569);
    document.documentElement.dataset.theme = 'dark';
    themeChannel.sendEvent('Dark');
    expect(fill(jaw)).toBe(0xe2e8f0);
    expect(edgesOf(fixture).map(fill)).toContain(0xf8fafc);
    expect(edgesOf(fixture).map(fill)).not.toContain(0x475569);
    // a fixture built while dark starts dark
    v.setModel(model(KURT + RECT));
    const again = inner(v).scene.getObjectByName('program-fixture') as THREE.Object3D;
    expect(fill(named(again, 'cam-setup-vise-jaw-plate')[0])).toBe(0xe2e8f0);
  });

  test('[E244] [R281] a chuck: hollow body below the stock bottom and stepped radial jaws', () => {
    const v = new Viewer3D(container());
    v.setModel(model(CHUCK + RECT));
    const fixture = inner(v).scene.getObjectByName('program-fixture') as THREE.Object3D;
    const body = fixture.getObjectByName('cam-setup-chuck-body-group')!;
    expect(body.position.toArray()).toEqual([0, 0, -20]);
    fixture.updateMatrixWorld(true);
    const bodyBox = new THREE.Box3().setFromObject(fixture.getObjectByName('cam-setup-chuck-body')!);
    expect(bodyBox.max.z).toBeCloseTo(-20, 3);
    expect(bodyBox.max.x).toBeCloseTo(50, 1);
    expect(named(fixture, 'cam-setup-jaw')).toHaveLength(3);
    expect(named(fixture, 'cam-setup-jaw-step')).toHaveLength(3);
    // the 0° jaw grips at X25 and stands from Z-20 to the jaw top Z-12
    const jaw = new THREE.Box3().setFromObject(named(fixture, 'cam-setup-jaw')[0]);
    expect(jaw.min.x).toBeCloseTo(25, 3);
    expect(jaw.min.z).toBeCloseTo(-20, 3);
    expect(jaw.max.z).toBeCloseTo(-12, 3);
  });
});
