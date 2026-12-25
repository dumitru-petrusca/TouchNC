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
  }
  return {OrbitControls};
});

// Fat-line modules are ES modules (not transformed by Jest): small stand-ins built on real three.js.
jest.mock('three/examples/jsm/lines/LineSegmentsGeometry.js', () => {
  const THREE = jest.requireActual('three');
  class LineSegmentsGeometry extends THREE.BufferGeometry {
    positions: number[] = [];
    setPositions(p: number[]) {
      this.positions = p;
      return this;
    }
  }
  return {LineSegmentsGeometry};
});
jest.mock('three/examples/jsm/lines/LineMaterial.js', () => {
  const THREE = jest.requireActual('three');
  class LineMaterial extends THREE.Material {
    resolution = new THREE.Vector2();
    color: any;
    linewidth: number;
    constructor(p: any) {
      super();
      this.color = new THREE.Color(p.color);
      this.linewidth = p.linewidth;
      this.opacity = p.opacity;
    }
  }
  return {LineMaterial};
});
jest.mock('three/examples/jsm/lines/LineSegments2.js', () => {
  const THREE = jest.requireActual('three');
  class LineSegments2 extends THREE.Mesh {}
  return {LineSegments2};
});

import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult} from './stepModel';
import {pointSegmentDistance2D, StepViewer3D} from './stepViewer3d';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

class NoopResizeObserver {
  observe() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = NoopResizeObserver;

describe('StepViewer3D (stepViewer3d.ts)', () => {
  test('[R97] [R98] builds meshes, B-rep edges, toggles part visibility/edges/axes, and highlights selected face', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');

    const container = document.createElement('div');
    const onFace = jest.fn();
    const viewer = new StepViewer3D(container, onFace);
    viewer.setModel(model);

    expect(viewer.getShowEdges()).toBe(true);
    expect(viewer.getShowAxes()).toBe(true);

    viewer.setShowEdges(false);
    expect(viewer.getShowEdges()).toBe(false);
    viewer.setShowAxes(false);
    expect(viewer.getShowAxes()).toBe(false);

    const face = viewer.selectFace(2);
    expect(face?.id).toBe(2);
    expect(viewer.selectFaces([1, 2]).map(f => f.id)).toEqual([1, 2]);
    expect(viewer.selectEdges([1, 2, 3]).map(e => e.id)).toEqual([1, 2, 3]);
    viewer.focusSelection();
    viewer.clearSelection();
    expect(viewer.getSelectedFaceIds()).toEqual([]);
    expect(viewer.getSelectedEdgeIds()).toEqual([]);
    expect(viewer.selectFace(undefined)).toBeUndefined();

    viewer.setPartVisible(0, false);
    viewer.setView('top');
    viewer.setView('front');
    viewer.setView('right');
    viewer.setView('iso');
    viewer.fit();

    viewer.setModel(undefined);
    viewer.dispose();
  });

  test('[E41] [R103] hovering the top-face outline in Top view highlights Edge #10; clicking selects it', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');

    const container = document.createElement('div');
    const onSelection = jest.fn();
    const viewer = new StepViewer3D(container, onSelection);
    const onHover = jest.fn();
    viewer.onHoverChanged = onHover;
    // jsdom has no layout: the viewer falls back to a 400 x 400 view; give the canvas the same box
    viewer.canvas.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({})}) as DOMRect;
    viewer.setModel(model);
    viewer.setView('top');

    // Top view: X right, Y up, the 10 mm cube spans 10 / (2 * 5 * 1.15) of the height around the
    // centre, so the outline at x = +5 is at 200 + 400 * 0.4348 = 373.9 px. Just inside it:
    // the top edge (#10, faces +X/+Z) wins over the coinciding bottom edge (#7) behind it.
    viewer.updateHover(371, 200);
    expect(viewer.getHoveredEdgeId()).toBe(10);
    expect(onHover).toHaveBeenLastCalledWith(model.edges[9]);
    expect(model.edges[9].faceIds).toEqual([3, 4]);
    expect(viewer.canvas.style.cursor).toBe('pointer');

    // far from any edge (middle of the top face): no hover
    viewer.updateHover(200, 200);
    expect(viewer.getHoveredEdgeId()).toBeUndefined();
    expect(onHover).toHaveBeenLastCalledWith(undefined);

    // click near the edge selects the edge instead of the face under it
    viewer.pickAt(371, 200);
    expect(viewer.getSelectedEdgeIds()).toEqual([10]);
    expect(viewer.getSelectedFaceIds()).toEqual([]);
    expect(onSelection).toHaveBeenLastCalledWith({faces: [], edges: [model.edges[9]]});

    // click in the middle of the top face selects the face; Shift+click on the edge adds it
    viewer.pickAt(200, 200);
    expect(viewer.getSelectedFaceIds()).toEqual([4]);
    expect(viewer.getSelectedEdgeIds()).toEqual([]);
    viewer.pickAt(371, 200, true);
    expect(viewer.getSelectedFaceIds()).toEqual([4]);
    expect(viewer.getSelectedEdgeIds()).toEqual([10]);
    viewer.pickAt(371, 200, true);
    expect(viewer.getSelectedEdgeIds()).toEqual([]);

    viewer.dispose();
  });

  test('[E141] [R193] a \u2212Z setup draws the model turned over in its work frame; picking keeps model face ids; triad at the work origin', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const THREE = jest.requireActual('three');
    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const flipped = evaluateSetup({...defaultSetup('Setup 2'), up: {kind: 'axis', axis: '-Z'}}, model, defaultStock());
    const top = model.faces.find(f => f.normal && f.normal[2] > 0.99)!;
    const bottom = model.faces.find(f => f.normal && f.normal[2] < -0.99)!;

    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.canvas.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({})}) as DOMRect;
    viewer.setModel(model);
    viewer.setSetupOverlay(flipped);
    viewer.setView('iso');
    const cam = (viewer as any).camera;
    const dirBefore = cam.getWorldDirection(new THREE.Vector3());

    // the setup's frame: the model's bottom (stock top) at work Z0, its top 10 mm below
    expect(viewer.setWorkFrame(flipped)).toBe(true);
    expect(viewer.setWorkFrame(flipped)).toBe(false);
    expect(viewer.modelToView(bottom.centroid).z).toBeCloseTo(0, 6);
    expect(viewer.modelToView(top.centroid).z).toBeCloseTo(-10, 6);
    // the camera keeps its machine-relative direction, so the part visibly turns
    expect(cam.getWorldDirection(new THREE.Vector3()).angleTo(dirBefore)).toBeCloseTo(0, 6);

    // the triad sits at the work origin along the machine axes
    const scene = (viewer as any).scene;
    scene.updateMatrixWorld(true);
    const zArrow = scene.getObjectByName('axis-z');
    const p = zArrow.getWorldPosition(new THREE.Vector3());
    expect([p.x, p.y, p.z].map((v: number) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, 0, 0]);
    const zDir = new THREE.Vector3(0, 1, 0).applyQuaternion(zArrow.getWorldQuaternion(new THREE.Quaternion()));
    expect(zDir.z).toBeCloseTo(1, 6);

    // seen from the machine's top, a tap in the middle picks the model's bottom face (by its model id)
    viewer.setView('top');
    viewer.pickAt(200, 200);
    expect(viewer.getSelectedFaceIds()).toEqual([bottom.id]);

    // model coordinates again (Inspect): the top face is on top
    expect(viewer.setWorkFrame(undefined)).toBe(true);
    viewer.setView('top');
    viewer.pickAt(200, 200);
    expect(viewer.getSelectedFaceIds()).toEqual([top.id]);

    // a setup's starting stock mesh (model coordinates) replaces the shared stock primitive ([R190])
    const solid = {positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]), index: new Uint32Array([0, 1, 2, 0, 1, 3])};
    viewer.setSetupOverlay(flipped, solid);
    const stockFill = (viewer as any).setupStockGroup.children[0];
    expect(stockFill.geometry.getAttribute('position').count).toBe(4);
    viewer.dispose();
  });

  test('[E145] [R191] [U63] the setup view draws the vise jaws as two translucent blocks', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const {jawBoxesModel} = require('../cam/camHolding');
    const setup = {...defaultSetup(), holding: {kind: 'vise', clampFaces: ['stock:-X', 'stock:+X'], jawHeightMm: 4}};
    const ev = evaluateSetup(setup, model, defaultStock());
    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.setModel(model);
    viewer.setSetupOverlay(ev, undefined, jawBoxesModel(setup, model, ev));
    const scene = (viewer as any).scene;
    const jaws = scene.getObjectByName('cam-setup-jaws');
    expect(jaws).toBeDefined();
    const blocks = jaws.children.filter((c: any) => c.name == 'cam-setup-jaw');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].material.transparent).toBe(true);
    expect(blocks[0].geometry.getAttribute('position').count).toBe(8);
    // without jaws (or after clearing the overlay) there are none
    viewer.setSetupOverlay(ev);
    expect(scene.getObjectByName('cam-setup-jaws')).toBeUndefined();
    viewer.dispose();
  });

  test('[E215] [R191] [R281] [U63] renders Kurt 4" vise (plates, housings, bed, parallels) and 3-jaw/4-jaw chucks without expanding sceneBox', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const {fixtureGeometryModel, jawBoxesModel} = require('../cam/camHolding');
    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.setModel(model);
    const boxBefore = (viewer as any).sceneBox().clone();

    // Kurt 4" vise
    const kurtSetup = {...defaultSetup(), holding: {kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5}};
    const evKurt = evaluateSetup(kurtSetup, model, defaultStock());
    viewer.setSetupOverlay(evKurt, undefined, jawBoxesModel(kurtSetup, model, evKurt), fixtureGeometryModel(kurtSetup, model, evKurt));
    const scene = (viewer as any).scene;
    const kurtGroup = scene.getObjectByName('cam-setup-jaws');
    expect(kurtGroup).toBeDefined();
    expect(kurtGroup.children.filter((c: any) => c.name == 'cam-setup-vise-jaw-plate')).toHaveLength(2);
    expect(kurtGroup.children.filter((c: any) => c.name == 'cam-setup-vise-jaw')).toHaveLength(2);
    expect(kurtGroup.children.filter((c: any) => c.name == 'cam-setup-vise-body')).toHaveLength(1);
    expect(kurtGroup.children.filter((c: any) => c.name == 'cam-setup-vise-base')).toHaveLength(1);
    expect(kurtGroup.children.filter((c: any) => c.name == 'cam-setup-vise-parallel')).toHaveLength(2);
    expect((viewer as any).sceneBox().equals(boxBefore)).toBe(true);

    // the same theme-aware look as the Program tab's fixture ([R281]): lighter in the dark theme
    const plate = kurtGroup.children.find((c: any) => c.name == 'cam-setup-vise-jaw-plate');
    expect(plate.material.color.getHex()).toBe(0xa3afbb);
    document.documentElement.dataset.theme = 'dark';
    require('../events/eventbus').themeChannel.sendEvent('Dark');
    expect(plate.material.color.getHex()).toBe(0xe2e8f0);
    delete document.documentElement.dataset.theme;
    require('../events/eventbus').themeChannel.sendEvent('Light');
    expect(plate.material.color.getHex()).toBe(0xa3afbb);

    // Kurt 4" vise shifted laterally by jawOffsetMm = 20 -> 3D jaw mesh shifts by -20 along +X
    const shiftedKurt = {...defaultSetup(), holding: {kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawOffsetMm: 20}};
    const evShifted = evaluateSetup(shiftedKurt, model, defaultStock());
    viewer.setSetupOverlay(evShifted, undefined, jawBoxesModel(shiftedKurt, model, evShifted), fixtureGeometryModel(shiftedKurt, model, evShifted));
    const shiftedGroup = scene.getObjectByName('cam-setup-jaws');
    const shiftedJaw = shiftedGroup.children.find((c: any) => c.name == 'cam-setup-vise-jaw-plate');
    const shiftedPos = shiftedJaw.geometry.getAttribute('position');
    let minX = Infinity, maxX = -Infinity;
    for (let i = 0; i < shiftedPos.count; i++) {
      const wx = evShifted.modelToWork([shiftedPos.getX(i), shiftedPos.getY(i), shiftedPos.getZ(i)])[0];
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
    }
    expect((minX + maxX) / 2).toBeCloseTo(-20, 3);
    expect((viewer as any).sceneBox().equals(boxBefore)).toBe(true);

    // 3-jaw chuck
    const c3Setup = {...defaultSetup(), holding: {kind: 'chuck', jawCount: 3, chuckDiameterMm: 100, jawHeightMm: 5}};
    const ev3 = evaluateSetup(c3Setup, model, defaultStock());
    viewer.setSetupOverlay(ev3, undefined, jawBoxesModel(c3Setup, model, ev3), fixtureGeometryModel(c3Setup, model, ev3));
    const c3Group = scene.getObjectByName('cam-setup-jaws');
    expect(c3Group.getObjectByName('cam-setup-chuck-body')).toBeDefined();
    expect(c3Group.children.filter((c: any) => c.name == 'cam-setup-jaw')).toHaveLength(3);
    expect((viewer as any).sceneBox().equals(boxBefore)).toBe(true);

    // 4-jaw chuck
    const c4Setup = {...defaultSetup(), holding: {kind: 'chuck', jawCount: 4, chuckDiameterMm: 125, jawHeightMm: 5}};
    const ev4 = evaluateSetup(c4Setup, model, defaultStock());
    viewer.setSetupOverlay(ev4, undefined, jawBoxesModel(c4Setup, model, ev4), fixtureGeometryModel(c4Setup, model, ev4));
    const c4Group = scene.getObjectByName('cam-setup-jaws');
    expect(c4Group.getObjectByName('cam-setup-chuck-body')).toBeDefined();
    expect(c4Group.children.filter((c: any) => c.name == 'cam-setup-jaw')).toHaveLength(4);
    viewer.dispose();
  });

  test('[R101] capturePngBase64(view) renders the requested angle without moving the on-screen camera', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');

    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.canvas.toDataURL = () => 'data:image/png;base64,FAKEPNG';
    viewer.setModel(model);
    viewer.setView('iso');
    const cam = (viewer as any).camera;
    const beforePos = cam.position.toArray();
    const beforeQuat = cam.quaternion.toArray();
    const beforeZoom = cam.zoom;

    const renderedPositions: number[][] = [];
    const origRender = (viewer as any).renderer.render;
    (viewer as any).renderer.render = jest.fn((scene: any, camera: any) => {
      renderedPositions.push(camera.position.toArray());
      return origRender.call((viewer as any).renderer, scene, camera);
    });

    const png = viewer.capturePngBase64('top');
    expect(png).toBe('FAKEPNG');
    expect(renderedPositions).toHaveLength(2);
    expect(renderedPositions[0]).not.toEqual(beforePos); // snapshot rendered from top view
    expect(renderedPositions[1]).toEqual(beforePos);     // live view immediately restored
    expect(cam.position.toArray()).toEqual(beforePos);
    expect(cam.quaternion.toArray()).toEqual(beforeQuat);
    expect(cam.zoom).toBe(beforeZoom);

    viewer.dispose();
  });

  test('[R103] point-to-segment distance in screen pixels', () => {
    expect(pointSegmentDistance2D(5, 3, 0, 0, 10, 0)).toEqual({dist: 3, t: 0.5});
    expect(pointSegmentDistance2D(-4, 3, 0, 0, 10, 0)).toEqual({dist: 5, t: 0});
    expect(pointSegmentDistance2D(1, 1, 2, 2, 2, 2).dist).toBeCloseTo(Math.SQRT2);
  });

  test('[E56] [R119] setSimulatedStock hides CAD model & stock outline, shows stock + toggleable paths, and restores model', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const {buildModel} = require('../toolpath/gcodeModel');
    const {Coordinate} = require('../events/eventbus');
    const ev = evaluateSetup(defaultSetup(), model, defaultStock());

    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.setModel(model);
    viewer.setSetupOverlay(ev);

    const gcodeModel = buildModel('(TOOL T1 TYPE=FLAT D=3)\nG21 G90\nG0 Z5\nG0 X0 Y0\nG1 Z-2 F200\nG1 X5 Y0 F500\nG0 Z5\n', new Coordinate(0, 0, 5));
    const stockMesh = {
      positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      colors: new Float32Array([0.8, 0.7, 0.5, 0.8, 0.7, 0.5, 0.8, 0.7, 0.5]),
      legend: [],
      volume: 100,
      removedVolume: 10,
      levels: 1,
      warnings: [],
      millis: 1,
    };

    expect(viewer.isSimulatedStockActive()).toBe(false);
    viewer.setSimulatedStock({evalSetup: ev, stockMesh, gcodeModel, showPaths: false});

    expect(viewer.isSimulatedStockActive()).toBe(true);
    expect((viewer as any).modelGroup.visible).toBe(false);
    expect((viewer as any).setupStockGroup.visible).toBe(false);
    expect((viewer as any).setupTriadGroup.visible).toBe(true);
    const simGroup = (viewer as any).simStockGroup;
    expect(simGroup.getObjectByName('cam-sim-stock-mesh')).toBeDefined();
    const pathsObj = simGroup.getObjectByName('cam-sim-paths');
    expect(pathsObj).toBeDefined();
    expect(pathsObj.visible).toBe(false);

    viewer.setSimulatedPathsVisible(true);
    expect(pathsObj.visible).toBe(true);

    // [R119] Stock toggle hides only the stock mesh (toolpath-only view)
    viewer.setSimulatedStockVisible(false);
    expect(simGroup.getObjectByName('cam-sim-stock-mesh').visible).toBe(false);
    expect(pathsObj.visible).toBe(true);
    viewer.setSimulatedStockVisible(true);
    expect(simGroup.getObjectByName('cam-sim-stock-mesh').visible).toBe(true);

    viewer.setSimulatedStock(undefined);
    expect(viewer.isSimulatedStockActive()).toBe(false);
    expect((viewer as any).modelGroup.visible).toBe(true);
    expect((viewer as any).setupStockGroup.visible).toBe(true);

    viewer.dispose();
  });

  test('[E57] [R103] pickContourAt traces and selects the full top-face contour of a cube edge', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const topFace = model.faces.find(f => f.planar && f.normal && f.normal[2] > 0.99)!;
    const seedEdge = model.edges[topFace.edgeIds[0] - 1];

    const container = document.createElement('div');
    let lastSel: any;
    const viewer = new StepViewer3D(container, sel => { lastSel = sel; });
    viewer.setModel(model);
    jest.spyOn(viewer, 'pickEdgeAt').mockReturnValue(seedEdge);

    const ids = viewer.pickContourAt(100, 100, false);
    expect([...ids].sort((a, b) => a - b)).toEqual([...topFace.edgeIds].sort((a, b) => a - b));
    expect(lastSel.edges.map((e: any) => e.id).sort((a: number, b: number) => a - b))
        .toEqual([...topFace.edgeIds].sort((a, b) => a - b));
    expect(lastSel.faces).toEqual([]);

    viewer.dispose();
  });

  test('[R158] [R155] live Dexel tiles, cutter pose/profile, progress greying, and stock toggle inside setup frame', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const {buildModel} = require('../toolpath/gcodeModel');
    const {Coordinate} = require('../events/eventbus');
    const ev = evaluateSetup(defaultSetup(), model, defaultStock());

    const container = document.createElement('div');
    const viewer = new StepViewer3D(container);
    viewer.setModel(model);
    viewer.setSetupOverlay(ev);

    const gcode = '(TOOL T1 TYPE=FLAT D=3.000)\nG21 G90\nG0 Z5\nG0 X0 Y0\nG1 Z-2 F200\nG1 X5 Y0 F500\nG1 X5 Y5 F500\nG0 Z5\n';
    const gcodeModel = buildModel(gcode, new Coordinate(0, 0, 5));
    const stockMesh = {
      positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      colors: new Float32Array([0.8, 0.7, 0.5, 0.8, 0.7, 0.5, 0.8, 0.7, 0.5]),
      legend: [],
      volume: 100,
      removedVolume: 10,
      levels: 1,
      warnings: [],
      millis: 1,
    };

    viewer.setSimulatedStock({evalSetup: ev, stockMesh, gcodeModel, showPaths: true});
    const simGroup = (viewer as any).simStockGroup;
    const staticMesh = simGroup.getObjectByName('cam-sim-stock-mesh');
    const pathsObj = simGroup.getObjectByName('cam-sim-paths');
    expect(staticMesh.visible).toBe(true);

    // Entering live Dexel mode hides static stock and creates cam-sim-live-stock inside simStockGroup
    viewer.setLiveStockActive(true, 2);
    expect(staticMesh.visible).toBe(false);
    const liveGroup = simGroup.getObjectByName('cam-sim-live-stock');
    expect(liveGroup).toBeDefined();
    expect(liveGroup.visible).toBe(true);

    // Push a dirty tile mesh and verify Stock toggle controls liveGroup visibility
    viewer.updateLiveStockTile({
      tileIndex: 0,
      positions: new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      colors: new Float32Array([0.8, 0.7, 0.5, 0.8, 0.7, 0.5, 0.8, 0.7, 0.5]),
      index: new Uint32Array([0, 1, 2]),
    });
    expect(liveGroup.children).toHaveLength(1);
    viewer.setSimulatedStockVisible(false);
    expect(liveGroup.visible).toBe(false);
    expect(staticMesh.visible).toBe(false);
    viewer.setSimulatedStockVisible(true);
    expect(liveGroup.visible).toBe(true);

    // Tool pose & geometry swap (flat -> woodruff narrow-neck -> tool with ER16 holder)
    viewer.setToolPosition(2, 3, -1, {diameter: 3, shape: 'flat', angle: 90, source: 'comment'});
    const toolObj = simGroup.getObjectByName('cam-sim-tool');
    expect(toolObj).toBeDefined();
    expect(toolObj.visible).toBe(true);
    expect(toolObj.position.toArray()).toEqual([2, 3, -1]);
    expect(toolObj.children).toHaveLength(1);
    const flatCutter = toolObj.getObjectByName('cutter');
    const flatGeom = flatCutter.geometry;
    // Repeating same tool reuses cached geometry
    viewer.setToolPosition(3, 3, -1, {diameter: 3, shape: 'flat', angle: 90, source: 'comment'});
    expect(toolObj.getObjectByName('cutter').geometry).toBe(flatGeom);
    const flatDispose = jest.spyOn(flatGeom, 'dispose');
    viewer.setToolPosition(4, 1, -2, {diameter: 15, shape: 'flat', angle: 90, fluteLength: 2.35, shankDiameter: 5, source: 'comment'});
    expect(flatDispose).toHaveBeenCalledTimes(1);
    expect(toolObj.getObjectByName('cutter').geometry).not.toBe(flatGeom);

    // [R261] Tool with holder builds multi-child assembly in CAM simulation
    const {getDefaultHolder, holderTotalHeight} = require('../machine/toolHolders');
    const er16 = getDefaultHolder('er16');
    viewer.setToolPosition(1, 2, -1, {
      diameter: 6, shape: 'flat', angle: 90, fluteLength: 15, shankDiameter: 6,
      stickout: 22, holder: er16.segments, source: 'comment',
    });
    expect(toolObj.children.length).toBeGreaterThan(3);
    expect(toolObj.getObjectByName('shank')).toBeDefined();
    expect(toolObj.getObjectByName('holder-seg-0-nut-slots')).toBeDefined();
    const THREE = jest.requireActual('three');
    const holderBox = new THREE.Box3();
    toolObj.traverse((c: any) => {
      if (c instanceof THREE.Mesh) {
        c.geometry.computeBoundingBox();
        if (c.geometry.boundingBox) holderBox.union(c.geometry.boundingBox);
      }
    });
    expect(holderBox.max.z).toBeCloseTo(22 + holderTotalHeight(er16.segments), 3);

    // Progress greys out executed cutting segments and resets when exiting live mode
    const colorAttr = pathsObj.geometry.getAttribute('color');
    const unexecutedR = colorAttr.getX(0);
    viewer.setProgress(gcode.length);
    expect(colorAttr.getX(0)).not.toBeCloseTo(unexecutedR);

    viewer.setLiveStockActive(false);
    expect(simGroup.getObjectByName('cam-sim-live-stock')).toBeUndefined();
    expect(simGroup.getObjectByName('cam-sim-tool')).toBeUndefined();
    expect(staticMesh.visible).toBe(true);
    expect(colorAttr.getX(0)).toBeCloseTo(unexecutedR);

    viewer.dispose();
  });

  test('[R97] [R101] [R123] [R170] [R185] covers reservedBottom, capturePngBase64/captureSimulatedStockPng, round/tube stock, axis sprites, origin refs, and pointer/dblclick events', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'cube-10x10.stp')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    // Also exercise colored faces and missing normals in buildPartVisual
    model.faces[0].color = [1, 0, 0];
    model.parts[0].normals = undefined;

    const {defaultSetup, defaultStock, evaluateSetup} = require('../cam/camSetup');
    const {buildModel} = require('../toolpath/gcodeModel');
    const {Coordinate} = require('../events/eventbus');

    // Mock 2D canvas context so makeAxisLabelSprite builds real sprites and clearSetupOverlay disposes textures
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = jest.fn(() => ({
      font: '', textAlign: '', textBaseline: '', lineWidth: 0, lineJoin: '', strokeStyle: '', fillStyle: '',
      strokeText: jest.fn(), fillText: jest.fn(),
    })) as any;

    try {
      const container = document.createElement('div');
      const onSel = jest.fn();
      const viewer = new StepViewer3D(container, onSel);
      viewer.canvas.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({})}) as DOMRect;
      viewer.canvas.toDataURL = () => 'data:image/png;base64,SNAP';

      // No-model selections and left view
      expect(viewer.selectFaces([1])).toEqual([]);
      expect(viewer.selectEdges([1])).toEqual([]);
      expect(viewer.getSelection()).toEqual({faces: [], edges: []});
      viewer.setView('left');
      expect(viewer.capturePngBase64()).toBe('SNAP');

      // reservedBottom getter/setter (same value is no-op)
      expect(viewer.reservedBottom).toBe(0);
      viewer.reservedBottom = 100;
      expect(viewer.reservedBottom).toBe(100);
      viewer.reservedBottom = 100;
      viewer.reservedBottom = 0;

      // setModel + keepView
      viewer.setModel(model);
      viewer.setView('top');
      const camPos = (viewer as any).camera.position.toArray();
      viewer.setModel(model, {keepView: true});
      expect((viewer as any).camera.position.toArray()).toEqual(camPos);

      // Round cylinder stock and hollow tube stock + axis label sprites
      const evCyl = evaluateSetup(defaultSetup(), model, {...defaultStock(), shape: 'cylinder', diameterMm: 20, heightMm: 12});
      viewer.setSetupOverlay(evCyl);
      expect((viewer as any).scene.getObjectByName('axis-label-x')).toBeDefined();

      const evTube = evaluateSetup(defaultSetup(), model, {...defaultStock(), shape: 'tube', diameterMm: 24, innerDiameterMm: 10, heightMm: 12});
      viewer.setSetupOverlay(evTube);
      expect((viewer as any).setupStockGroup).toBeDefined();

      // setOriginRefOverlay with faces, edges, and touch points, then clear
      viewer.setOriginRefOverlay({faceIds: [1], edgeIds: [1], points: [[0, 0, 0], [5, 5, 5]]});
      expect((viewer as any).originRefGroup.children.length).toBeGreaterThanOrEqual(3);
      viewer.setOriginRefOverlay(undefined);
      expect((viewer as any).originRefGroup.children).toHaveLength(0);

      // capturePngBase64 for 'fit' and 'selection'
      viewer.selectFace(4);
      expect(viewer.capturePngBase64('fit')).toBe('SNAP');
      expect(viewer.capturePngBase64('selection')).toBe('SNAP');

      // captureSimulatedStockPng renders offscreen without mutating visibility or camera
      const gcodeModel = buildModel('(TOOL T1 TYPE=FLAT D=3)\nG21 G90\nG0 Z5\nG1 Z-2 F200\nG1 X5 Y0 F500\n', new Coordinate(0, 0, 5));
      const stockMesh = {
        positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
        colors: new Float32Array([0.8, 0.7, 0.5, 0.8, 0.7, 0.5, 0.8, 0.7, 0.5]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        index: new Uint32Array([0, 1, 2]),
        legend: [], volume: 100, removedVolume: 10, levels: 1, warnings: [], millis: 1,
      };
      expect(viewer.captureSimulatedStockPng({evalSetup: evCyl, stockMesh, gcodeModel, showPaths: true}, 'iso')).toBe('SNAP');
      expect((viewer as any).modelGroup.visible).toBe(true);
      // Error inside toDataURL returns undefined safely
      viewer.canvas.toDataURL = () => { throw new Error('tainted'); };
      expect(viewer.captureSimulatedStockPng({evalSetup: evCyl, stockMesh}, 'top')).toBeUndefined();

      // Pointer & double-click DOM events
      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => { cb(0); return 1; };
      try {
        viewer.setView('top');
        // pointermove queues hover -> highlights Edge #10
        viewer.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 371, clientY: 200, buttons: 0}));
        expect(viewer.getHoveredEdgeId()).toBe(10);
        // pointermove with mouse button held (orbiting) clears hover
        viewer.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 371, clientY: 200, buttons: 1}));
        expect(viewer.getHoveredEdgeId()).toBeUndefined();
        // pointerleave clears hover
        viewer.canvas.dispatchEvent(new MouseEvent('pointermove', {clientX: 371, clientY: 200, buttons: 0}));
        viewer.canvas.dispatchEvent(new MouseEvent('pointerleave'));
        expect(viewer.getHoveredEdgeId()).toBeUndefined();

        // Hiding a part clears hover on its edges; invalid index is ignored
        viewer.updateHover(371, 200);
        expect(viewer.getHoveredEdgeId()).toBe(10);
        viewer.setPartVisible(0, false);
        expect(viewer.getHoveredEdgeId()).toBeUndefined();
        viewer.setPartVisible(99, false);
        viewer.setPartVisible(0, true);

        // pointerdown (right click ignored) + short left click selects face + drag ignored
        viewer.canvas.dispatchEvent(new MouseEvent('pointerdown', {button: 2, clientX: 200, clientY: 200}));
        viewer.canvas.dispatchEvent(new MouseEvent('pointerdown', {button: 0, clientX: 200, clientY: 200}));
        viewer.canvas.dispatchEvent(new MouseEvent('pointerup', {button: 0, clientX: 200, clientY: 200}));
        expect(viewer.getSelectedFaceIds()).toEqual([4]);
        // Shift+click toggles face off
        viewer.pickAt(200, 200, true);
        expect(viewer.getSelectedFaceIds()).toEqual([]);
        // Click background clears selection
        viewer.selectFace(4);
        viewer.pickAt(5, 5, false);
        expect(viewer.getSelectedFaceIds()).toEqual([]);
        // Drag > TAP_THRESHOLD_PX does not pick
        viewer.canvas.dispatchEvent(new MouseEvent('pointerdown', {button: 0, clientX: 200, clientY: 200}));
        viewer.canvas.dispatchEvent(new MouseEvent('pointerup', {button: 0, clientX: 220, clientY: 220}));
        expect(viewer.getSelectedFaceIds()).toEqual([]);

        // Double-click traces contour; Shift+pickContourAt unions; miss returns []
        viewer.canvas.dispatchEvent(new MouseEvent('dblclick', {clientX: 371, clientY: 200}));
        expect(viewer.getSelectedEdgeIds().length).toBe(4);
        expect(viewer.pickContourAt(371, 200, true).length).toBe(4);
        expect(viewer.pickContourAt(200, 200, false)).toEqual([]);
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }

      // Live stock: re-activating disposes old tiles; updating tile with empty data clears it; backward setProgress restores color
      viewer.setSimulatedStock({evalSetup: evCyl, stockMesh, gcodeModel, showPaths: true});
      viewer.setLiveStockActive(true, 1);
      viewer.updateLiveStockTile({
        tileIndex: 0,
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        colors: new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]),
        index: new Uint32Array([0, 1, 2]),
      });
      // Replace existing tile with empty tile
      viewer.updateLiveStockTile({
        tileIndex: 0,
        positions: new Float32Array(0), normals: new Float32Array(0), colors: new Float32Array(0), index: new Uint32Array(0),
      });
      // Re-activate live stock while already active
      viewer.setLiveStockActive(true, 1);
      // Forward then backward setProgress
      viewer.setProgress(1000);
      viewer.setProgress(0);
      // pickAt / pickContourAt ignored while simActive
      expect(viewer.pickContourAt(371, 200)).toEqual([]);
      viewer.pickAt(200, 200);
      // sceneBox works while simActive
      viewer.fit();

      viewer.dispose();
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
});
