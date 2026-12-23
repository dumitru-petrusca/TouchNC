/**
 * @jest-environment node
 */
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fs = require('fs');
  const path = require('path');
  const url = require('url');
  const file = path.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fs.readFileSync(file, 'utf8') as string)
    .split('import.meta.url').join(JSON.stringify(url.pathToFileURL(file).href))
    .replace('await import("module")', '({createRequire: () => __require})')
    .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {assembleNativeProgram} from './nativeCamCommon';
import {generateNativeEngrave} from './nativeEngrave';

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

interface FaceBuilder {
  addQuad(a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]): void
  addTri(a: [number, number, number], b: [number, number, number], c: [number, number, number]): void
  finishFace(): void
  build(name?: string): StepModel
}

function createBrepMeshBuilder(): FaceBuilder {
  const positions: number[] = [];
  const indices: number[] = [];
  const brepFaces: OcctBrepFace[] = [];
  const vertMap = new Map<string, number>();
  let faceFirstTri = 0;

  const vKey = (p: [number, number, number]) =>
    `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)},${Math.round(p[2] * 1e5)}`;

  const addVert = (p: [number, number, number]): number => {
    const k = vKey(p);
    let idx = vertMap.get(k);
    if (idx === undefined) {
      idx = positions.length / 3;
      positions.push(p[0], p[1], p[2]);
      vertMap.set(k, idx);
    }
    return idx;
  };

  const addTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const ia = addVert(a), ib = addVert(b), ic = addVert(c);
    if (ia == ib || ib == ic || ic == ia) return;
    indices.push(ia, ib, ic);
  };

  const addQuad = (a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]) => {
    addTri(a, b, c);
    addTri(a, c, d);
  };

  const finishFace = () => {
    const triCount = indices.length / 3;
    if (triCount > faceFirstTri) {
      brepFaces.push({first: faceFirstTri, last: triCount - 1});
      faceFirstTri = triCount;
    }
  };

  const build = (name = 'synthetic.step'): StepModel => {
    finishFace();
    const raw: OcctResult = {
      success: true,
      meshes: [{
        name: 'Part',
        brep_faces: brepFaces,
        attributes: {position: {array: positions}},
        index: {array: indices},
      }],
    };
    return buildStepModel(raw, name, 'local');
  };

  return {addQuad, addTri, finishFace, build};
}

/** Builds a clean watertight box [x0..x1] x [y0..y1] x [z0..z1] with 6 B-rep faces. */
function makeBoxModel(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): StepModel {
  const b = createBrepMeshBuilder();
  // Top (+Z)
  b.addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]); b.finishFace();
  // Bottom (-Z)
  b.addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]); b.finishFace();
  // Front (-Y)
  b.addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]); b.finishFace();
  // Back (+Y)
  b.addQuad([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]); b.finishFace();
  // Left (-X)
  b.addQuad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]); b.finishFace();
  // Right (+X)
  b.addQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]); b.finishFace();
  return b.build('box.step');
}

/**
 * Builds a 40 x 40 x 10 mm plate ([-20..20] x [-20..20] x [-10..0]) with a Ø12 circular hole at (0, 0).
 */
function makePlateWithCircleModel(radius = 6): StepModel {
  const b = createBrepMeshBuilder();
  const N = 48;
  const ring = (r: number, z: number): [number, number, number][] =>
    Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      return [r * Math.cos(a), r * Math.sin(a), z];
    });
  const projBox = (a: number, z: number): [number, number, number] => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? 20 / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-9 ? 20 / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    return [t * dx, t * dy, z];
  };

  const topHole = ring(radius, 0);
  const botHole = ring(radius, -10);

  // Top face (+Z at z=0)
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(topHole[i], projBox(a0, 0), projBox(a1, 0), topHole[j]);
  }
  b.finishFace();

  // Bottom face (-Z at z=-10)
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const a0 = (2 * Math.PI * i) / N;
    const a1 = (2 * Math.PI * j) / N;
    b.addQuad(botHole[j], projBox(a1, -10), projBox(a0, -10), botHole[i]);
  }
  b.finishFace();

  // Hole cylindrical wall
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    b.addQuad(botHole[i], topHole[i], topHole[j], botHole[j]);
  }
  b.finishFace();

  // Outer 4 walls
  const collectWallPts = (pred: (p: [number, number, number]) => boolean, key: (p: [number, number, number]) => number) => {
    const pts: [number, number, number][] = [];
    for (let i = 0; i < N; i++) {
      const p = projBox((2 * Math.PI * i) / N, 0);
      if (pred(p)) pts.push(p);
    }
    pts.sort((a, c) => key(a) - key(c));
    return pts.filter((p, i) => i == 0 || Math.abs(key(p) - key(pts[i - 1])) > 1e-4);
  };
  const fPts = collectWallPts(p => Math.abs(p[1] + 20) < 1e-4, p => p[0]);
  for (let i = 0; i < fPts.length - 1; i++) {
    b.addQuad([fPts[i][0], -20, -10], [fPts[i + 1][0], -20, -10], fPts[i + 1], fPts[i]);
  }
  b.finishFace();
  const bPts = collectWallPts(p => Math.abs(p[1] - 20) < 1e-4, p => -p[0]);
  for (let i = 0; i < bPts.length - 1; i++) {
    b.addQuad([bPts[i][0], 20, -10], [bPts[i + 1][0], 20, -10], bPts[i + 1], bPts[i]);
  }
  b.finishFace();
  const lPts = collectWallPts(p => Math.abs(p[0] + 20) < 1e-4, p => -p[1]);
  for (let i = 0; i < lPts.length - 1; i++) {
    b.addQuad([-20, lPts[i][1], -10], [-20, lPts[i + 1][1], -10], lPts[i + 1], lPts[i]);
  }
  b.finishFace();
  const rPts = collectWallPts(p => Math.abs(p[0] - 20) < 1e-4, p => p[1]);
  for (let i = 0; i < rPts.length - 1; i++) {
    b.addQuad([20, rPts[i][1], -10], [20, rPts[i + 1][1], -10], rPts[i + 1], rPts[i]);
  }
  b.finishFace();

  return b.build('plate-circle.step');
}

/**
 * Builds a block [0..30] x [0..20] x [-10..0] with a D-shaped (semicircle + 3 straight sides)
 * raised pad on top at z=0 (base block at z=-2, D-pad spanning x in [5..20], y in [5..15], semicircle R=5 at x=20).
 */
function makeDShapeArcModel(): StepModel {
  const b = createBrepMeshBuilder();
  const N = 24;
  const cx = 15, cy = 10, r = 5;
  // Semicircle from -pi/2 to +pi/2 on right side (x >= 15)
  const arcPts = (z: number): [number, number, number][] =>
    Array.from({length: N + 1}, (_, i) => {
      const a = -Math.PI / 2 + (Math.PI * i) / N;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
    });

  const topArc = arcPts(0);
  const botArc = arcPts(-5);
  const tl: [number, number, number] = [5, 15, 0];
  const bl: [number, number, number] = [5, 5, 0];
  const btl: [number, number, number] = [5, 15, -5];
  const bbl: [number, number, number] = [5, 5, -5];

  // Face 1: Top D-shape (+Z at z=0)
  b.addQuad(bl, topArc[0], topArc[N], tl);
  for (let i = 0; i < N; i++) {
    b.addTri([cx, cy, 0], topArc[i], topArc[i + 1]);
  }
  b.finishFace();

  // Face 2: Bottom D-shape (-Z at z=-5)
  b.addQuad(bbl, btl, botArc[N], botArc[0]);
  for (let i = 0; i < N; i++) {
    b.addTri([cx, cy, -5], botArc[i + 1], botArc[i]);
  }
  b.finishFace();

  // Face 3: Straight front wall (-Y at y=5)
  b.addQuad(bbl, botArc[0], topArc[0], bl); b.finishFace();
  // Face 4: Curved semicircular wall (cylindrical)
  for (let i = 0; i < N; i++) {
    b.addQuad(botArc[i], botArc[i + 1], topArc[i + 1], topArc[i]);
  }
  b.finishFace();
  // Face 5: Straight back wall (+Y at y=15)
  b.addQuad(botArc[N], btl, tl, topArc[N]); b.finishFace();
  // Face 6: Straight left wall (-X at x=5)
  b.addQuad(btl, bbl, bl, tl); b.finishFace();

  return b.build('d-shape.step');
}

/**
 * Builds a sloped wedge: x in [0..20], y in [-10..10], bottom at z=-10,
 * top sloped face descends linearly from z=0 at x=0 down to z=-5 at x=20.
 */
function makeSlopedWedgeModel(): StepModel {
  const b = createBrepMeshBuilder();
  // Face 1: Sloped top face: (0, y, 0) -> (20, y, -5)
  b.addQuad([0, -10, 0], [20, -10, -5], [20, 10, -5], [0, 10, 0]); b.finishFace();
  // Face 2: Bottom (-Z at z=-10)
  b.addQuad([0, -10, -10], [0, 10, -10], [20, 10, -10], [20, -10, -10]); b.finishFace();
  // Face 3: Front (-Y at y=-10)
  b.addQuad([0, -10, -10], [20, -10, -10], [20, -10, -5], [0, -10, 0]); b.finishFace();
  // Face 4: Back (+Y at y=+10)
  b.addQuad([20, 10, -10], [0, 10, -10], [0, 10, 0], [20, 10, -5]); b.finishFace();
  // Face 5: Left (-X at x=0)
  b.addQuad([0, 10, -10], [0, -10, -10], [0, -10, 0], [0, 10, 0]); b.finishFace();
  // Face 6: Right (+X at x=20)
  b.addQuad([20, -10, -10], [20, 10, -10], [20, 10, -5], [20, -10, -5]); b.finishFace();
  return b.build('wedge.step');
}

/**
 * Builds a block with a shallow recessed rectangular groove face on top at z=-0.5
 * (groove floor x in [-10..10], y in [-5..5], z=-0.5) so face-based engraving can target it.
 */
function makeRecessedGrooveModel(): StepModel {
  const b = createBrepMeshBuilder();
  // Top face around recess (z=0, outer [-20..20] x [-15..15], inner [-10..10] x [-5..5])
  b.addQuad([-20, -15, 0], [20, -15, 0], [20, -5, 0], [-20, -5, 0]);
  b.addQuad([-20, 5, 0], [20, 5, 0], [20, 15, 0], [-20, 15, 0]);
  b.addQuad([-20, -5, 0], [-10, -5, 0], [-10, 5, 0], [-20, 5, 0]);
  b.addQuad([10, -5, 0], [20, -5, 0], [20, 5, 0], [10, 5, 0]);
  b.finishFace();
  // Recessed groove floor (+Z at z=-0.5)
  b.addQuad([-10, -5, -0.5], [10, -5, -0.5], [10, 5, -0.5], [-10, 5, -0.5]); b.finishFace();
  // 4 recess walls
  b.addQuad([-10, -5, -0.5], [-10, 5, -0.5], [-10, 5, 0], [-10, -5, 0]); b.finishFace();
  b.addQuad([10, 5, -0.5], [10, -5, -0.5], [10, -5, 0], [10, 5, 0]); b.finishFace();
  b.addQuad([10, -5, -0.5], [-10, -5, -0.5], [-10, -5, 0], [10, -5, 0]); b.finishFace();
  b.addQuad([-10, 5, -0.5], [10, 5, -0.5], [10, 5, 0], [-10, 5, 0]); b.finishFace();
  // Bottom & outer walls
  b.addQuad([-20, -15, -10], [-20, 15, -10], [20, 15, -10], [20, -15, -10]); b.finishFace();
  b.addQuad([-20, -15, -10], [20, -15, -10], [20, -15, 0], [-20, -15, 0]); b.finishFace();
  b.addQuad([20, 15, -10], [-20, 15, -10], [-20, 15, 0], [20, 15, 0]); b.finishFace();
  b.addQuad([-20, 15, -10], [-20, -15, -10], [-20, -15, 0], [-20, 15, 0]); b.finishFace();
  b.addQuad([20, -15, -10], [20, 15, -10], [20, 15, 0], [20, -15, 0]); b.finishFace();
  return b.build('recessed-groove.step');
}

function makeIdentitySetup(model: StepModel): CamGenerateSetupPayload {
  return {
    name: 'Setup 1',
    basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    originOriented: [0, 0, 0],
    stockShape: 'box',
    workStockBounds: {min: [...model.bounds.min], max: [...model.bounds.max]},
    workModelBounds: {min: [...model.bounds.min], max: [...model.bounds.max]},
  };
}

function stockBoxFromSetup(setup: CamGenerateSetupPayload): StockBox {
  const {min, max} = setup.workStockBounds;
  return {x0: min[0], x1: max[0], y0: min[1], y1: max[1], bottom: min[2], top: max[2]};
}

function makeOp(overrides: Partial<CamGenerateOpPayload> = {}): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Engrave 1',
    type: 'engrave',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'outside',
    cutDirection: 'climb',
    spindleRpm: 12000,
    feedMmPerMin: 300,
    ...overrides,
  };
}

function makeTool(overrides: Partial<CamGenerateToolPayload> = {}): CamGenerateToolPayload {
  return {
    number: 1,
    name: '3mm 60deg engraver',
    type: 'ENGRAVER',
    diameterMm: 3,
    tipAngleDeg: 60,
    ...overrides,
  };
}

// ------------------------------------------------------------------ Tests

describe('Native TypeScript/WASM engrave', () => {
  let logSpy: jest.SpyInstance;
  beforeAll(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterAll(() => {
    logSpy.mockRestore();
  });

  test('connected 4-edge rectangular loop cuts continuously with single plunge, zero mid-loop retracts, and exact Z', async () => {
    const model = makeBoxModel(-20, 20, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool();

    const topEdges = model.edges.filter(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
    expect(topEdges).toHaveLength(4);

    // Default depth = 0.2 mm
    const res = await generateNativeEngrave({
      op: makeOp({edgeFaces: topEdges.map(e => [e.faceIds[0], e.faceIds[1]])}),
      tool,
      setup,
      model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.type).toBe('engrave');
    expect(res.verify?.targets).toEqual([]);
    expect(res.verify?.coneFineMm).toBeCloseTo(0.25, 3);
    expect(res.message).toContain('1 chain(s)');

    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);

    // Count plunges and cutting moves inside the op body
    const bodyGm = buildModel(res.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const plunges = bodyGm.moves.filter(m => m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1);
    const cuts = bodyGm.moves.filter(
      m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4,
    );
    const retracts = bodyGm.moves.filter(m => m.kind == MoveKind.Rapid && m.z1 > m.z0 + 0.5 && m.z0 < 0);

    expect(plunges).toHaveLength(1);
    expect(retracts).toHaveLength(1); // Only the final retract after all 4 edges
    expect(cuts).toHaveLength(4);
    expect(cuts.every(m => Math.abs(m.z1 + 0.2) < 1e-3 && Math.abs(m.z0 + 0.2) < 1e-3)).toBe(true);

    // Perimeter = 2*(40 + 20) = 120 mm
    const totalLen = cuts.reduce((s, m) => s + Math.hypot(m.x1 - m.x0, m.y1 - m.y0), 0);
    expect(totalLen).toBeCloseTo(120, 2);

    // Flat tool omits coneFineMm
    const flatRes = await generateNativeEngrave({
      op: makeOp({edgeFaces: topEdges.map(e => [e.faceIds[0], e.faceIds[1]]), depthMm: 0.35}),
      tool: makeTool({type: 'FLAT', tipAngleDeg: undefined}),
      setup,
      model,
    });
    expect(flatRes.ok).toBe(true);
    if (!flatRes.ok) return;
    expect(flatRes.verify).toEqual({targets: []});
    expect(flatRes.gcodeLines.some(l => l.includes('Z-0.350'))).toBe(true);
  });

  test('open multi-edge polyline (3-edge L/U stroke) chains smoothly with single plunge and nearest-neighbor orders disconnected strokes', async () => {
    const model = makeBoxModel(-20, 20, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool();

    // Pick 3 connected edges (omit left edge at x=-20): 40 + 20 + 40 = 100 mm open chain
    const topEdges = model.edges.filter(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
    const open3 = topEdges.filter(e => !(Math.abs(e.bounds.min[0] + 20) < 0.01 && Math.abs(e.bounds.max[0] + 20) < 0.01));
    expect(open3).toHaveLength(3);

    const res = await generateNativeEngrave({
      op: makeOp({
        edgeFaces: open3.map(e => [e.faceIds[0], e.faceIds[1]]),
        depthMm: 0.25,
      }),
      tool,
      setup,
      model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toContain('1 chain(s)');

    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const bodyGm = buildModel(res.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const plunges = bodyGm.moves.filter(m => m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1);
    const cuts = bodyGm.moves.filter(
      m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4,
    );
    expect(plunges).toHaveLength(1);
    expect(cuts).toHaveLength(3);
    const totalLen = cuts.reduce((s, m) => s + Math.hypot(m.x1 - m.x0, m.y1 - m.y0), 0);
    expect(totalLen).toBeCloseTo(100, 2);

    // Disconnected parallel opposite edges (front y=-10 and back y=+10) -> 2 chains with retract between them
    const disconnected2 = topEdges.filter(
      e => Math.abs(e.bounds.min[1] - e.bounds.max[1]) < 0.01,
    );
    expect(disconnected2).toHaveLength(2);
    const discRes = await generateNativeEngrave({
      op: makeOp({
        edgeFaces: disconnected2.map(e => [e.faceIds[0], e.faceIds[1]]),
        depthMm: 0.2,
      }),
      tool,
      setup,
      model,
    });
    expect(discRes.ok).toBe(true);
    if (!discRes.ok) return;
    expect(discRes.message).toContain('2 chain(s)');
    const discBody = buildModel(discRes.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const discPlunges = discBody.moves.filter(m => m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1);
    const discRetracts = discBody.moves.filter(m => m.kind == MoveKind.Rapid && m.z1 > m.z0 + 0.5 && m.z0 < 0);
    expect(discPlunges).toHaveLength(2);
    expect(discRetracts).toHaveLength(2);
    // Nearest-neighbor flips the second open edge so travel between chains is 20 mm along Y, not diagonal ~44.7 mm
    const xyRapids = discBody.moves.filter(
      m => m.kind == MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1,
    );
    expect(xyRapids.length).toBeGreaterThanOrEqual(2);
    const interChainRapid = xyRapids[1];
    expect(Math.hypot(interChainRapid.x1 - interChainRapid.x0, interChainRapid.y1 - interChainRapid.y0)).toBeCloseTo(20, 1);
  });

  test('circular full circle and partial arc chained with lines emit exact G2/G3 arcs', async () => {
    // (a) Full circle R=6 at (0, 0)
    const plate = makePlateWithCircleModel(6);
    const plateSetup = makeIdentitySetup(plate);
    const plateStock = stockBoxFromSetup(plateSetup);
    const tool = makeTool();

    const circEdge = plate.edges.find(
      e => e.kind == 'circular' && Math.abs(e.bounds.max[2]) < 0.01,
    )!;
    expect(circEdge).toBeDefined();

    const circRes = await generateNativeEngrave({
      op: makeOp({
        edgeFaces: [[circEdge.faceIds[0], circEdge.faceIds[1]]],
        depthMm: 0.3,
      }),
      tool,
      setup: plateSetup,
      model: plate,
    });
    expect(circRes.ok).toBe(true);
    if (!circRes.ok) return;

    const circGcode = assembleNativeProgram(plateSetup, [tool], [circRes]);
    const circGm = buildModel(circGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(circGcode, circGm, plateStock).filter(i => i.severity == 'error')).toEqual([]);
    expect(circGcode).toMatch(/G[23] X6\.000 Y0\.000 Z-0\.300 I-6\.000 J0\.000/);

    const arcMoves = circGm.moves.filter(m => m.arc);
    expect(arcMoves).toHaveLength(1);
    expect(arcMoves[0].arc!.r).toBeCloseTo(6, 2);
    expect(Math.abs(arcMoves[0].arc!.sweep)).toBeCloseTo(2 * Math.PI, 2);
    expect(arcMoves[0].z1).toBeCloseTo(-0.3, 3);

    // (b) D-shape: 3 straight lines + 180° circular arc chained into 1 closed loop
    const dModel = makeDShapeArcModel();
    const dSetup = makeIdentitySetup(dModel);
    const dStock = stockBoxFromSetup(dSetup);
    const dTopFace = dModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    expect(dTopFace).toBeDefined();

    const dRes = await generateNativeEngrave({
      op: makeOp({faceIds: [dTopFace.id], depthMm: 0.2}),
      tool,
      setup: dSetup,
      model: dModel,
    });
    expect(dRes.ok).toBe(true);
    if (!dRes.ok) return;
    expect(dRes.message).toContain('1 chain(s)');

    const dGcode = assembleNativeProgram(dSetup, [tool], [dRes]);
    const dGm = buildModel(dGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(dGcode, dGm, dStock).filter(i => i.severity == 'error')).toEqual([]);

    const dBody = buildModel(dRes.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const dPlunges = dBody.moves.filter(m => m.kind == MoveKind.Plunge && m.z1 < m.z0 - 0.1);
    const dArcs = dBody.moves.filter(m => m.arc);
    expect(dPlunges).toHaveLength(1);
    expect(dArcs.length).toBeGreaterThanOrEqual(1);
    expect(dArcs[0].arc!.r).toBeCloseTo(5, 2);
  });

  test('multi-pass stepdownMm splits equally, stays down on closed loop by default, and retracts when keepToolDown is false', async () => {
    const model = makeBoxModel(-15, 15, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool();

    const topEdges = model.edges.filter(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01);
    const edgeFaces: [number, number][] = topEdges.map(e => [e.faceIds[0], e.faceIds[1]]);

    // (a) Default keepToolDown (true): 0.6 mm / 0.2 mm -> 3 passes, 0 mid-pass retracts!
    const stayRes = await generateNativeEngrave({
      op: makeOp({edgeFaces, depthMm: 0.6, stepdownMm: 0.2}),
      tool,
      setup,
      model,
    });
    expect(stayRes.ok).toBe(true);
    if (!stayRes.ok) return;
    expect(stayRes.message).toContain('3 passes');

    const stayGcode = assembleNativeProgram(setup, [tool], [stayRes]);
    const stayGm = buildModel(stayGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(stayGcode, stayGm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const stayBody = buildModel(stayRes.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const stayCutZs = [...new Set(
      stayBody.moves
        .filter(m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4)
        .map(m => Number(m.z1.toFixed(3))),
    )].sort((a, b) => b - a);
    expect(stayCutZs).toEqual([-0.2, -0.4, -0.6]);

    // Only 1 retract at the very end (never retracts to safeZ between passes)
    const stayRetracts = stayBody.moves.filter(m => m.kind == MoveKind.Rapid && m.z1 > m.z0 + 0.5 && m.z0 < 0);
    expect(stayRetracts).toHaveLength(1);

    // (b) keepToolDown: false -> retracts to safeZ between every pass (3 retracts total)
    const retractRes = await generateNativeEngrave({
      op: makeOp({edgeFaces, depthMm: 0.6, stepdownMm: 0.2, keepToolDown: false}),
      tool,
      setup,
      model,
    });
    expect(retractRes.ok).toBe(true);
    if (!retractRes.ok) return;

    const retractGcode = assembleNativeProgram(setup, [tool], [retractRes]);
    const retractGm = buildModel(retractGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(retractGcode, retractGm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const retractBody = buildModel(retractRes.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const retractMoves = retractBody.moves.filter(m => m.kind == MoveKind.Rapid && m.z1 > m.z0 + 0.5 && m.z0 < 0);
    expect(retractMoves).toHaveLength(3);

    // (c) Floating-point exact divisor check: 0.15 / 0.05 -> 3 passes (not 4)
    const fpRes = await generateNativeEngrave({
      op: makeOp({edgeFaces, depthMm: 0.15, stepdownMm: 0.05}),
      tool,
      setup,
      model,
    });
    expect(fpRes.ok).toBe(true);
    if (!fpRes.ok) return;
    expect(fpRes.message).toContain('3 passes');
  });

  test('face-based selection (faceIds without edgeFaces) engraves the face boundary edges', async () => {
    const model = makeRecessedGrooveModel();
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool();

    // Find the recessed groove floor face at z=-0.5
    const grooveFloor = model.faces.find(
      f => f.planar && f.normal && f.normal[2] > 0.95 && Math.abs(f.bounds.max[2] + 0.5) < 0.01,
    )!;
    expect(grooveFloor).toBeDefined();

    const res = await generateNativeEngrave({
      op: makeOp({faceIds: [grooveFloor.id], edgeFaces: [], depthMm: 0.2}),
      tool,
      setup,
      model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toContain('1 chain(s)');

    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const body = buildModel(res.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const cuts = body.moves.filter(
      m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4,
    );
    expect(cuts).toHaveLength(4);
    // Floor at Z=-0.5 shifted by -0.2 -> Z=-0.700
    expect(cuts.every(m => Math.abs(m.z1 + 0.7) < 1e-3)).toBe(true);
    // Groove perimeter: 20 x 10 -> 60 mm
    const len = cuts.reduce((s, m) => s + Math.hypot(m.x1 - m.x0, m.y1 - m.y0), 0);
    expect(len).toBeCloseTo(60, 2);

    // Verify all G0 rapids stay >= stockTop + 1.0 (= 1.0)
    const rapids = body.moves.filter(m => m.kind == MoveKind.Rapid);
    for (const r of rapids) {
      const pureUp = Math.hypot(r.x1 - r.x0, r.y1 - r.y0) < 1e-6 && r.z1 >= r.z0;
      if (pureUp) {
        expect(r.z1).toBeGreaterThanOrEqual(1.0 - 1e-4);
      } else {
        expect(Math.min(r.z0, r.z1)).toBeGreaterThanOrEqual(1.0 - 1e-4);
      }
    }
  });

  test('3D sloped edge engraving follows the slope Z shifted by -depthMm', async () => {
    const model = makeSlopedWedgeModel();
    const setup = makeIdentitySetup(model);
    const stock = stockBoxFromSetup(setup);
    const tool = makeTool({type: 'BALL', diameterMm: 2, tipAngleDeg: undefined});

    // Find the front sloped edge: (0, -10, 0) -> (20, -10, -5)
    const slopedEdge = model.edges.find(
      e => e.kind == 'straight' &&
        Math.abs(e.bounds.max[2] - e.bounds.min[2] - 5) < 0.05 &&
        Math.abs(e.bounds.min[1] + 10) < 0.05,
    )!;
    expect(slopedEdge).toBeDefined();

    const res = await generateNativeEngrave({
      op: makeOp({
        edgeFaces: [[slopedEdge.faceIds[0], slopedEdge.faceIds[1]]],
        depthMm: 0.25,
      }),
      tool,
      setup,
      model,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const gcode = assembleNativeProgram(setup, [tool], [res]);
    const gm = buildModel(gcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(gcode, gm, stock).filter(i => i.severity == 'error')).toEqual([]);

    const body = buildModel(res.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const slopeMoves = body.moves.filter(
      m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4,
    );
    expect(slopeMoves).toHaveLength(1);
    const sm = slopeMoves[0];
    // Z along the slope: at x=0 -> z=-0.25; at x=20 -> z=-5.25
    const zAt0 = Math.abs(sm.x0) < 0.01 ? sm.z0 : sm.z1;
    const zAt20 = Math.abs(sm.x1 - 20) < 0.01 ? sm.z1 : sm.z0;
    expect(zAt0).toBeCloseTo(-0.25, 3);
    expect(zAt20).toBeCloseTo(-5.25, 3);

    // Multi-pass on 3D sloped edge: depthMm=0.6, stepdownMm=0.2 -> 3 passes following slope
    const mpRes = await generateNativeEngrave({
      op: makeOp({
        edgeFaces: [[slopedEdge.faceIds[0], slopedEdge.faceIds[1]]],
        depthMm: 0.6,
        stepdownMm: 0.2,
      }),
      tool,
      setup,
      model,
    });
    expect(mpRes.ok).toBe(true);
    if (!mpRes.ok) return;
    const mpGcode = assembleNativeProgram(setup, [tool], [mpRes]);
    const mpGm = buildModel(mpGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(mpGcode, mpGm, stock).filter(i => i.severity == 'error')).toEqual([]);
    const mpBody = buildModel(mpRes.gcodeLines.join('\n'), {x: 0, y: 0, z: 5} as any);
    const mpSlopes = mpBody.moves.filter(
      m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4,
    );
    expect(mpSlopes).toHaveLength(3);
    expect(mpSlopes.map(m => Number(Math.min(m.z0, m.z1).toFixed(3)))).toEqual([-5.2, -5.4, -5.6]);
  });

  test('validation accepts allowed tools and refuses empty targets, invalid tools, and bad depths', async () => {
    const model = makeBoxModel(-10, 10, -10, 10, -10, 0);
    const setup = makeIdentitySetup(model);
    const topEdge = model.edges.find(e => Math.abs(e.bounds.min[2]) < 0.01 && Math.abs(e.bounds.max[2]) < 0.01)!;
    const edgeFaces: [number, number][] = [[topEdge.faceIds[0], topEdge.faceIds[1]]];

    // Allowed tool types (including untyped '')
    for (const okType of ['ENGRAVER', 'V', 'CHAMFER', 'SPOT_DRILL', 'BALL', 'FLAT', 'TAPER_BALL', 'TAPER_FLAT', '']) {
      const r = await generateNativeEngrave({
        op: makeOp({edgeFaces}),
        tool: makeTool({type: okType}),
        setup,
        model,
      });
      expect(r.ok).toBe(true);
    }

    // Refused tool types
    for (const badType of ['WOODRUFF', 'FACE', 'TAP', 'REAMER', 'DRILL', 'THREAD_MILL']) {
      const r = await generateNativeEngrave({
        op: makeOp({edgeFaces}),
        tool: makeTool({type: badType}),
        setup,
        model,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(badType);
    }

    // Invalid tool diameter
    const badDia = await generateNativeEngrave({
      op: makeOp({edgeFaces}),
      tool: makeTool({diameterMm: 0}),
      setup,
      model,
    });
    expect(badDia.ok).toBe(false);

    // Negative depth and excessive depth (> 50 mm)
    const negDepth = await generateNativeEngrave({
      op: makeOp({edgeFaces, depthMm: -0.5}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(negDepth.ok).toBe(false);

    const hugeDepth = await generateNativeEngrave({
      op: makeOp({edgeFaces, depthMm: 55}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(hugeDepth.ok).toBe(false);

    // Empty targets (neither edgeFaces nor faceIds)
    const emptyTargets = await generateNativeEngrave({
      op: makeOp({edgeFaces: [], faceIds: []}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(emptyTargets.ok).toBe(false);

    // Missing face ID
    const badFace = await generateNativeEngrave({
      op: makeOp({faceIds: [999]}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(badFace.ok).toBe(false);

    // Purely vertical edge (no XY extent)
    const vertEdge = model.edges.find(
      e => Math.hypot(e.end[0] - e.start[0], e.end[1] - e.start[1]) < 1e-3 && Math.abs(e.end[2] - e.start[2]) > 1,
    )!;
    expect(vertEdge).toBeDefined();
    const vertRes = await generateNativeEngrave({
      op: makeOp({edgeFaces: [[vertEdge.faceIds[0], vertEdge.faceIds[1]]]}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(vertRes.ok).toBe(false);

    // Negative stepdownMm refused
    const negStep = await generateNativeEngrave({
      op: makeOp({edgeFaces, stepdownMm: -0.2}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(negStep.ok).toBe(false);
    if (!negStep.ok) expect(negStep.error).toContain('stepdownMm');

    // Non-existent edgeFaces pair refused
    const badEdge = await generateNativeEngrave({
      op: makeOp({edgeFaces: [[99, 100]]}),
      tool: makeTool(),
      setup,
      model,
    });
    expect(badEdge.ok).toBe(false);
    if (!badEdge.ok) expect(badEdge.error).toContain('None of the targeted edges');

    // Default op name/type/feed/spindle & untyped pointed tool (tipAngleDeg sets coneFineMm)
    const defRes = await generateNativeEngrave({
      op: makeOp({
        name: '',
        type: '',
        edgeFaces,
        feedMmPerMin: undefined,
        spindleRpm: undefined,
      }),
      tool: makeTool({type: '', tipAngleDeg: 90}),
      setup,
      model,
    });
    expect(defRes.ok).toBe(true);
    if (defRes.ok) {
      expect(defRes.name).toBe('Engrave 1');
      expect(defRes.spindleRpm).toBe(12000);
      expect(defRes.verify?.coneFineMm).toBeCloseTo(0.25, 3);
    }
  });

  test('horizontal non-circular curved edges (ellipse) and 3D sloped curved edges (oblique cylinder)', async () => {
    const tool = makeTool();

    // (a) Plate with a horizontal elliptical pad on top (rx=12, ry=6 -> curved, non-circular)
    const eb = createBrepMeshBuilder();
    const N = 48;
    const rx = 12, ry = 6;
    const eTop: [number, number, number][] = Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      return [rx * Math.cos(a), ry * Math.sin(a), 0];
    });
    const eBot: [number, number, number][] = eTop.map(([x, y]) => [x, y, -5]);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      eb.addTri([0, 0, 0], eTop[i], eTop[j]);
    }
    eb.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      eb.addTri([0, 0, -5], eBot[j], eBot[i]);
    }
    eb.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      eb.addQuad(eBot[i], eBot[j], eTop[j], eTop[i]);
    }
    eb.finishFace();
    const ellipseModel = eb.build('ellipse.step');
    const ellipseSetup = makeIdentitySetup(ellipseModel);
    const ellipseTop = ellipseModel.faces.find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const ellipseEdge = ellipseModel.edges.find(e => e.faceIds.includes(ellipseTop.id))!;
    expect(ellipseEdge.kind).toBe('curved');

    const eRes = await generateNativeEngrave({
      op: makeOp({faceIds: [ellipseTop.id], depthMm: 0.25}),
      tool,
      setup: ellipseSetup,
      model: ellipseModel,
    });
    expect(eRes.ok).toBe(true);
    if (!eRes.ok) return;
    const eGcode = assembleNativeProgram(ellipseSetup, [tool], [eRes]);
    const eGm = buildModel(eGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(eGcode, eGm, stockBoxFromSetup(ellipseSetup)).filter(i => i.severity == 'error')).toEqual([]);
    expect(eRes.message).toContain('1 chain(s)');

    // (b) Oblique cylinder cut by z = -0.25 * x -> closed 3D non-horizontal curved/circular edge
    const ob = createBrepMeshBuilder();
    const r = 8;
    const oTop: [number, number, number][] = Array.from({length: N}, (_, i) => {
      const a = (2 * Math.PI * i) / N;
      const x = r * Math.cos(a), y = r * Math.sin(a);
      return [x, y, -0.25 * x];
    });
    const oBot: [number, number, number][] = oTop.map(([x, y]) => [x, y, -10]);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      ob.addTri([0, 0, 0], oTop[i], oTop[j]);
    }
    ob.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      ob.addTri([0, 0, -10], oBot[j], oBot[i]);
    }
    ob.finishFace();
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      ob.addQuad(oBot[i], oBot[j], oTop[j], oTop[i]);
    }
    ob.finishFace();
    const obModel = ob.build('oblique-cyl.step');
    const obSetup = makeIdentitySetup(obModel);
    const obTopEdge = obModel.edges.find(e => e.bounds.max[2] > -1)!;
    expect(obTopEdge).toBeDefined();

    const obRes = await generateNativeEngrave({
      op: makeOp({edgeFaces: [[obTopEdge.faceIds[0], obTopEdge.faceIds[1]]], depthMm: 0.2}),
      tool,
      setup: obSetup,
      model: obModel,
    });
    expect(obRes.ok).toBe(true);
    if (!obRes.ok) return;
    const obGcode = assembleNativeProgram(obSetup, [tool], [obRes]);
    const obGm = buildModel(obGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(obGcode, obGm, stockBoxFromSetup(obSetup)).filter(i => i.severity == 'error')).toEqual([]);
    const obCuts = obGm.moves.filter(m => m.kind != MoveKind.Rapid && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4);
    expect(Math.max(...obCuts.map(m => m.z1))).toBeCloseTo(1.8, 1); // +2.0 - 0.2
    expect(Math.min(...obCuts.map(m => m.z1))).toBeCloseTo(-2.2, 1); // -2.0 - 0.2
  });

  test('chaining handles seed flip, backward growth on barbell graph, endpoint gap snapping, and mixed closed/open ordering', async () => {
    const tool = makeTool();

    // (a) Barbell graph on Z=0: triangle 1 at A=(-10,0), bridge A-B to B=(10,0), triangle 2 at B
    // All vertices have degree 2 or 3 (no degree-1 endpoints). Starting on the bridge grows forward
    // around triangle 2, stops at B, then grows backward from A around triangle 1!
    const model = makeBoxModel(-20, 20, -15, 15, -10, 0);
    const setup = makeIdentitySetup(model);
    const baseEdge = model.edges[0];
    const mkStraight = (id: number, a: [number, number, number], b: [number, number, number], f1: number, f2: number) => ({
      ...baseEdge,
      id,
      faceIds: [f1, f2],
      kind: 'straight' as const,
      closed: false,
      length: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
      points: new Float32Array([...a, ...b]),
      start: a,
      end: b,
      bounds: {
        min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])] as [number, number, number],
        max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])] as [number, number, number],
      },
    });
    const A: [number, number, number] = [-10, 0, 0];
    const B: [number, number, number] = [10, 0, 0];
    const C: [number, number, number] = [-15, 5, 0];
    const D: [number, number, number] = [-15, -5, 0];
    const E: [number, number, number] = [15, 5, 0];
    const F: [number, number, number] = [15, -5, 0];
    const barbellEdges = [
      mkStraight(1, A, B, 10, 11), // bridge (seed)
      mkStraight(2, B, E, 10, 12),
      mkStraight(3, E, F, 10, 13),
      mkStraight(4, F, B, 10, 14),
      mkStraight(5, C, A, 10, 15), // backward match by end
      mkStraight(6, C, D, 10, 16), // backward match by start (needs reverse)
      mkStraight(7, D, A, 10, 17),
    ];
    const barbellModel: StepModel = {...model, edges: barbellEdges};
    const bRes = await generateNativeEngrave({
      op: makeOp({edgeFaces: barbellEdges.map(e => [e.faceIds[0], e.faceIds[1]]), depthMm: 0.2}),
      tool,
      setup,
      model: barbellModel,
    });
    expect(bRes.ok).toBe(true);
    if (!bRes.ok) return;
    expect(bRes.message).toContain('1 chain(s)');

    // (b) Seed flip (first fragment's end has degree 1 while start has degree 2) + tiny 0.005 mm gap snapping
    // between line-line, line-arc, and arc-line + mixed closed circle + open chain ordering
    const arcPts: [number, number, number][] = Array.from({length: 9}, (_, i) => {
      const a = (Math.PI * i) / 8;
      return [5 + 3 * Math.cos(a), 3 * Math.sin(a), 0];
    });
    const mkArc = (id: number, pts: [number, number, number][], cx: number, cy: number, r: number, closed: boolean, f1: number, f2: number) => ({
      ...baseEdge,
      id,
      faceIds: [f1, f2],
      kind: 'circular' as const,
      closed,
      length: closed ? 2 * Math.PI * r : Math.PI * r,
      points: new Float32Array(pts.flat()),
      start: pts[0],
      end: pts[pts.length - 1],
      center: [cx, cy, 0] as [number, number, number],
      radius: r,
      axis: [0, 0, 1] as [number, number, number],
      bounds: {
        min: [cx - r, cy - r, 0] as [number, number, number],
        max: [cx + r, cy + r, 0] as [number, number, number],
      },
    });
    const mixedEdges = [
      // Fragment 1: starts at junction (2, 0) [deg 2], ends at free tip (-5, 0) [deg 1] -> flipSeed = true!
      mkStraight(1, [2.0, 0, 0], [-5, 0, 0], 20, 21),
      // Fragment 2: arc from (8, 0) CCW to (2, 0) with 0.005 mm gap at (2.005, 0) -> line-arc / arc-line snap!
      mkArc(2, [...arcPts.slice(0, -1), [2.005, 0, 0]], 5, 0, 3, false, 20, 22),
      // Fragment 3: line from (8.005, 0) to (12, 0) with 0.005 mm gap -> line-arc snap!
      mkStraight(3, [8.005, 0, 0], [12, 0, 0], 20, 23),
      // Fragment 4: line from (12.005, 0) to (15, 0) with 0.005 mm gap -> line-line snap!
      mkStraight(4, [12.005, 0, 0], [15, 0, 0], 20, 24),
      // Fragment 5: closed circle at (-12, 8) R=2 -> mixed closed + open nearest-neighbor ordering!
      mkArc(5, [[-10, 8, 0], [-14, 8, 0], [-10, 8, 0]], -12, 8, 2, true, 20, 25),
      // Fragment 6: non-closed full circle (start == end) at (12, 8) R=2
      mkArc(6, [[14, 8, 0], [10, 8, 0], [14, 8, 0]], 12, 8, 2, false, 20, 26),
      // Fragment 7: 2-point partial arc (midPt == null)
      mkArc(7, [[0, 10, 0], [4, 10, 0]], 2, 10, 2, false, 20, 27),
      // Fragment 8: tiny chord arc (chord < 0.004) + off-center arc needing bisector re-projection
      mkArc(8, [[-10, -10, 0], [-9.998, -10, 0]], -9.999, -10.001, 0.0015, false, 20, 28),
      mkArc(9, [[0, -10, 0], [0.02, -10.01, 0]], 50, -10, 50, false, 20, 29),
    ];
    const mixedModel: StepModel = {...model, edges: mixedEdges};
    const mRes = await generateNativeEngrave({
      op: makeOp({edgeFaces: mixedEdges.map(e => [e.faceIds[0], e.faceIds[1]]), depthMm: 0.2}),
      tool,
      setup,
      model: mixedModel,
    });
    expect(mRes.ok).toBe(true);
    if (!mRes.ok) return;
    const mGcode = assembleNativeProgram(setup, [tool], [mRes]);
    const mGm = buildModel(mGcode, {x: 0, y: 0, z: 5} as any);
    expect(validateProgram(mGcode, mGm, stockBoxFromSetup(setup)).filter(i => i.severity == 'error')).toEqual([]);
  });
});
