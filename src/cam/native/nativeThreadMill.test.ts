/**
 * @jest-environment node
 */
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fsMod = require('fs');
  const pathMod = require('path');
  const urlMod = require('url');
  const file = pathMod.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fsMod.readFileSync(file, 'utf8') as string)
    .split('import.meta.url').join(JSON.stringify(urlMod.pathToFileURL(file).href))
    .replace('await import("module")', '({createRequire: () => __require})')
    .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import type {ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, GCodeModel, Move, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {assembleNativeProgram, loadManifold, NativeOpSuccess} from './nativeCamCommon';
import {generateNativeThreadMill, threadMillCenterFeed} from './nativeThreadMill';

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

type V3 = [number, number, number];
type P2 = [number, number];

class SharedMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];
  private vmap = new Map<string, number>();
  private faceStart = 0;

  private vert(p: V3): number {
    const k = `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)},${Math.round(p[2] * 1e5)}`;
    let i = this.vmap.get(k);
    if (i === undefined) {
      i = this.positions.length / 3;
      this.positions.push(p[0], p[1], p[2]);
      this.vmap.set(k, i);
    }
    return i;
  }

  tri(a: V3, b: V3, c: V3) {
    const ia = this.vert(a), ib = this.vert(b), ic = this.vert(c);
    if (ia == ib || ib == ic || ia == ic) return;
    this.indices.push(ia, ib, ic);
  }

  quad(a: V3, b: V3, c: V3, d: V3) {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  face(): number {
    const n = this.indices.length / 3;
    if (n > this.faceStart) {
      this.faces.push({first: this.faceStart, last: n - 1});
      this.faceStart = n;
    }
    return this.faces.length;
  }

  build(name: string): StepModel {
    this.face();
    const res: OcctResult = {
      success: true,
      meshes: [{
        name,
        brep_faces: this.faces,
        attributes: {position: {array: new Float32Array(this.positions)}},
        index: {array: new Uint32Array(this.indices)},
      }],
    };
    return buildStepModel(res, `${name}.step`, 'local');
  }
}

function ringPt(cx: number, cy: number, r: number, i: number, segs: number): P2 {
  const a = (2 * Math.PI * (((i % segs) + segs) % segs)) / segs;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

function ring(cx: number, cy: number, r: number, segs: number): P2[] {
  return Array.from({length: segs}, (_, i) => ringPt(cx, cy, r, i, segs));
}

function signedArea(poly: P2[]): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  }
  return a / 2;
}

function addPlanarRegion(b: SharedMeshBuilder, wasm: ManifoldToplevel, outer: P2[], holes: P2[][], z: number, up: boolean) {
  const polys: P2[][] = [
    signedArea(outer) > 0 ? outer : [...outer].reverse(),
    ...holes.map(h => (signedArea(h) < 0 ? h : [...h].reverse())),
  ];
  const flat = polys.flat();
  const tris = wasm.triangulate(polys as SimplePolygon[], 1e-7);
  for (const [i, j, k] of tris) {
    const a = flat[i];
    let p = flat[j], q = flat[k];
    const area2 = (p[0] - a[0]) * (q[1] - a[1]) - (p[1] - a[1]) * (q[0] - a[0]);
    if (Math.abs(area2) < 1e-12) continue;
    if ((area2 > 0) != up) [p, q] = [q, p];
    b.tri([a[0], a[1], z], [p[0], p[1], z], [q[0], q[1], z]);
  }
}

function addWall(
  b: SharedMeshBuilder, cx: number, cy: number, r: number, z0: number, z1: number,
  segs: number, internal: boolean, from = 0, to = segs,
) {
  for (let i = from; i < to; i++) {
    const p0 = ringPt(cx, cy, r, i, segs), p1 = ringPt(cx, cy, r, i + 1, segs);
    const b0: V3 = [p0[0], p0[1], z0], b1: V3 = [p1[0], p1[1], z0];
    const t0: V3 = [p0[0], p0[1], z1], t1: V3 = [p1[0], p1[1], z1];
    if (internal) {
      b.tri(b0, t0, t1);
      b.tri(b0, t1, b1);
    } else {
      b.tri(b0, t1, t0);
      b.tri(b0, b1, t1);
    }
  }
}

function addDisk(b: SharedMeshBuilder, cx: number, cy: number, r: number, z: number, segs: number, up = true) {
  for (let i = 0; i < segs; i++) {
    const p0 = ringPt(cx, cy, r, i, segs), p1 = ringPt(cx, cy, r, i + 1, segs);
    if (up) b.tri([cx, cy, z], [p0[0], p0[1], z], [p1[0], p1[1], z]);
    else b.tri([cx, cy, z], [p1[0], p1[1], z], [p0[0], p0[1], z]);
  }
}

function addBoxSides(b: SharedMeshBuilder, hx: number, hy: number, z0: number, z1: number): number[] {
  const p = (x: number, y: number, z: number): V3 => [x, y, z];
  const ids: number[] = [];
  b.quad(p(-hx, -hy, z0), p(hx, -hy, z0), p(hx, -hy, z1), p(-hx, -hy, z1));
  ids.push(b.face());
  b.quad(p(hx, -hy, z0), p(hx, hy, z0), p(hx, hy, z1), p(hx, -hy, z1));
  ids.push(b.face());
  b.quad(p(hx, hy, z0), p(-hx, hy, z0), p(-hx, hy, z1), p(hx, hy, z1));
  ids.push(b.face());
  b.quad(p(-hx, hy, z0), p(-hx, -hy, z0), p(-hx, -hy, z1), p(-hx, hy, z1));
  ids.push(b.face());
  return ids;
}

interface HoleSpec {
  cx: number
  cy: number
  r: number
  zBot: number
  split?: boolean
  post?: { r: number, zTop: number }
}

/** `L × W × H` block (Z in `[-H, 0]`) with vertical through/blind holes from the top face. */
function makeHoleBlock(
  wasm: ManifoldToplevel, L: number, W: number, H: number, holes: HoleSpec[], segs = 64,
): { model: StepModel, top: number, bottom: number, walls: number[][], floors: Array<number | undefined> } {
  const b = new SharedMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const rect: P2[] = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  addPlanarRegion(b, wasm, rect, holes.map(h => ring(h.cx, h.cy, h.r, segs)), 0, true);
  const top = b.face();
  const through = holes.filter(h => h.zBot <= -H + 1e-9);
  addPlanarRegion(b, wasm, rect, through.map(h => ring(h.cx, h.cy, h.r, segs)), -H, false);
  const bottom = b.face();
  addBoxSides(b, hx, hy, -H, 0);

  const walls: number[][] = [];
  const floors: Array<number | undefined> = [];
  for (const h of holes) {
    const wf: number[] = [];
    if (h.split) {
      addWall(b, h.cx, h.cy, h.r, h.zBot, 0, segs, true, 0, segs / 2);
      wf.push(b.face());
      addWall(b, h.cx, h.cy, h.r, h.zBot, 0, segs, true, segs / 2, segs);
      wf.push(b.face());
    } else {
      addWall(b, h.cx, h.cy, h.r, h.zBot, 0, segs, true);
      wf.push(b.face());
    }
    walls.push(wf);
    if (h.zBot > -H + 1e-9) {
      if (h.post) {
        addPlanarRegion(b, wasm, ring(h.cx, h.cy, h.r, segs), [ring(h.cx, h.cy, h.post.r, segs)], h.zBot, true);
        floors.push(b.face());
        addWall(b, h.cx, h.cy, h.post.r, h.zBot, h.post.zTop, segs, false);
        b.face();
        addDisk(b, h.cx, h.cy, h.post.r, h.post.zTop, segs, true);
        b.face();
      } else {
        addDisk(b, h.cx, h.cy, h.r, h.zBot, segs, true);
        floors.push(b.face());
      }
    } else {
      floors.push(undefined);
    }
  }
  return {model: b.build('thread-hole-block'), top, bottom, walls, floors};
}

/** 60 × 60 base block (Z in `[-20, -12]`) with an external cylindrical boss (radius `bossR`, Z in `[-12, 0]`). */
function makeBossBlock(
  wasm: ManifoldToplevel, bossR = 8, bossH = 12, segs = 64,
): { model: StepModel, shoulder: number, bossWall: number, bossTop: number } {
  const b = new SharedMeshBuilder();
  const hx = 30, hy = 30;
  const zBase = -bossH;
  const zBottom = -20;
  const rect: P2[] = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  addPlanarRegion(b, wasm, rect, [ring(0, 0, bossR, segs)], zBase, true);
  const shoulder = b.face();
  addPlanarRegion(b, wasm, rect, [], zBottom, false);
  b.face();
  addBoxSides(b, hx, hy, zBottom, zBase);
  addWall(b, 0, 0, bossR, zBase, 0, segs, false);
  const bossWall = b.face();
  addDisk(b, 0, 0, bossR, 0, segs, true);
  const bossTop = b.face();
  return {model: b.build('thread-boss-block'), shoulder, bossWall, bossTop};
}

/** Solid block with an imprinted circular rim on top (no hole underneath). */
function makeImprintedCircleBlock(wasm: ManifoldToplevel, r = 3.4, segs = 64) {
  const b = new SharedMeshBuilder();
  const rect: P2[] = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
  addPlanarRegion(b, wasm, rect, [ring(0, 0, r, segs)], 0, true);
  const outer = b.face();
  addDisk(b, 0, 0, r, 0, segs, true);
  const disk = b.face();
  addPlanarRegion(b, wasm, rect, [], -20, false);
  b.face();
  addBoxSides(b, 20, 20, -20, 0);
  return {model: b.build('imprinted-solid'), outer, disk};
}

/** Block with a hole underneath an overhanging solid lid above `z = -5`. */
function makeCoveredHoleBlock(wasm: ManifoldToplevel, r = 3.4, segs = 64) {
  const b = new SharedMeshBuilder();
  const rect: P2[] = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
  // Lower slab Z in [-20, -5] with Ø6.8 through hole
  addPlanarRegion(b, wasm, rect, [ring(0, 0, r, segs)], -5, true);
  b.face();
  addPlanarRegion(b, wasm, rect, [ring(0, 0, r, segs)], -20, false);
  b.face();
  addBoxSides(b, 20, 20, -20, -5);
  addWall(b, 0, 0, r, -20, -5, segs, true);
  const holeWall = b.face();
  // Solid lid Z in [-4, 0] completely covering the hole from above
  addPlanarRegion(b, wasm, rect, [], 0, true);
  b.face();
  addPlanarRegion(b, wasm, rect, [], -4, false);
  b.face();
  addBoxSides(b, 20, 20, -4, 0);
  return {model: b.build('covered-hole'), holeWall};
}

function edgeBetween(model: StepModel, a: number, b: number): [number, number] {
  const e = model.edges.find(x => x.faceIds.includes(a) && x.faceIds.includes(b));
  if (!e) throw new Error(`no edge between faces ${a} and ${b}`);
  return [a, b];
}

// ------------------------------------------------------------------ Setup, op & validation helpers

function setupFor(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): { payload: CamGenerateSetupPayload, stockBox: StockBox } {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, {...stockOpts});
  const ev = evaluateSetup(setup, model, stock);
  const payload: CamGenerateSetupPayload = {
    name: setup.name,
    wcs: setup.wcs,
    basis: ev.basis,
    originOriented: ev.originOriented,
    stockShape: stock.shape,
    stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds,
    workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stockBox: StockBox = {x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2]};
  return {payload, stockBox};
}

function threadTool(diameterMm = 4, type = 'THREAD_MILL', number = 1): CamGenerateToolPayload {
  return {
    number,
    name: `${diameterMm}mm ${type ? type.toLowerCase() : 'thread mill'}`,
    type,
    diameterMm,
    fluteLengthMm: 20,
    shankDiameterMm: diameterMm,
    flutes: 3,
  };
}

function threadOp(over: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Thread Mill',
    type: 'thread_mill',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'inside',
    cutDirection: 'climb',
    spindleRpm: 10000,
    feedMmPerMin: 400,
    ...over,
  };
}

async function runThreadMill(
  model: StepModel, setup: CamGenerateSetupPayload, op: CamGenerateOpPayload, tool = threadTool(),
): Promise<NativeOpSuccess> {
  const res = await generateNativeThreadMill({op, tool, setup, model});
  if (!res.ok) throw new Error(res.error);
  return res;
}

function assembleAndValidate(
  setup: CamGenerateSetupPayload, stockBox: StockBox, tool: CamGenerateToolPayload, res: NativeOpSuccess,
): { gcode: string, gm: GCodeModel, errors: string[] } {
  const gcode = assembleNativeProgram(setup, [tool], [res]);
  const gm = buildModel(gcode, new Coordinate(0, 0, stockBox.top + 5));
  const errors = validateProgram(gcode, gm, stockBox)
    .filter(i => i.severity == 'error')
    .map(i => `${i.message} (${i.lines.slice(0, 3).join(',')})`);
  return {gcode, gm, errors};
}

const arcMoves = (gm: GCodeModel): Move[] => gm.moves.filter(m => !!m.arc);

function rapidsIntoStock(gm: GCodeModel, top: number): number[] {
  return gm.moves
    .filter(m => m.kind == MoveKind.Rapid && Math.min(m.z0, m.z1) < top - 1e-6)
    .filter(m => Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6 || m.z1 < m.z0)
    .map(m => m.line);
}

let wasm: ManifoldToplevel;
beforeAll(async () => {
  wasm = await loadManifold();
});

// ------------------------------------------------------------------ Tests

describe('nativeThreadMill', () => {
  test('internal M8x1.25 right-hand bottom-up in Ø6.8 through-hole: G3 helices +1.25/rev, exact radius (8-D)/2, arc lead-in/out, feed compensation, 0 validator errors', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 10, [{cx: -10, cy: 5, r: 3.4, zBot: -10}]);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(4);
    const res = await runThreadMill(blk.model, setup, threadOp({
      faceIds: blk.walls[0],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
      feedMmPerMin: 400,
    }), tool);

    expect(res.type).toBe('thread_mill');
    expect(res.toolNumber).toBe(1);
    expect(res.spindleRpm).toBe(10000);
    expect(res.moves).toBeGreaterThan(10);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(res.verify).toEqual({targets: []});
    // No canned cycles, no header/spindle/program end in op body
    expect(res.gcodeLines.some(l => /\bG(76|84|81|82|83)\b/.test(l))).toBe(false);
    expect(res.gcodeLines.some(l => /^(M\d|T\d|\(STOCK)/.test(l))).toBe(false);

    const {gcode, gm, errors} = assembleAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);

    const arcs = arcMoves(gm);
    expect(arcs.length).toBeGreaterThanOrEqual(4);
    // All arcs are CCW G3 for internal right-hand bottom-up
    expect(arcs.every(m => m.arc!.sweep > 0)).toBe(true);
    expect(res.gcodeLines.filter(l => /^G[23]\b/.test(l)).every(l => l.startsWith('G3 '))).toBe(true);

    // Lead-in starts at hole centre (-10, 5) and ends on the thread circle at R = (8 - 4) / 2 = 2.0
    const leadIn = arcs[0];
    const leadOut = arcs[arcs.length - 1];
    expect(Math.hypot(leadIn.x0 - (-10), leadIn.y0 - 5)).toBeLessThan(1e-3);
    expect(Math.hypot(leadIn.x1 - (-10), leadIn.y1 - 5)).toBeCloseTo(2.0, 3);
    expect(leadIn.arc!.r).toBeCloseTo(1.0, 3);
    // Lead-out returns cleanly to hole centre (-10, 5)
    expect(Math.hypot(leadOut.x1 - (-10), leadOut.y1 - 5)).toBeLessThan(1e-3);
    expect(leadOut.arc!.r).toBeCloseTo(1.0, 3);

    // Main helical half-turns: centred at (-10, 5), exact radius (8 - D)/2 = 2.0, advancing +1.25 mm/rev
    const helix = arcs.slice(1, -1);
    expect(helix.length % 2).toBe(0);
    expect(helix.length).toBeGreaterThanOrEqual(16); // >= 8 full turns for 10 mm depth at 1.25 mm pitch
    for (const m of helix) {
      expect(Math.hypot(m.arc!.cx - (-10), m.arc!.cy - 5)).toBeLessThan(1e-3);
      expect(m.arc!.r).toBeCloseTo(2.0, 3);
      expect(Math.abs(m.arc!.sweep)).toBeCloseTo(Math.PI, 2);
      expect(m.z1 - m.z0).toBeCloseTo(0.625, 2);
    }
    for (let k = 0; k + 1 < helix.length; k += 2) {
      expect(helix[k + 1].z1 - helix[k].z0).toBeCloseTo(1.25, 2);
    }
    // Exits above zTop (0 + 0.5 * 1.25 = +0.625)
    expect(leadOut.z1).toBeGreaterThanOrEqual(0.625 - 1e-3);
    expect(leadIn.z0).toBeCloseTo(-10, 3);

    // Feed rate compensation: F_center = 400 * (2 / 4) = 200 mm/min
    expect(threadMillCenterFeed(2, 8, 400, 'inside')).toBeCloseTo(200, 6);
    expect(threadMillCenterFeed(0.2, 8, 400, 'inside')).toBeCloseTo(60, 6); // 0.15 * 400 floor clamp
    expect(gcode).toMatch(/G3\s+X[^\n]*F200\.000/);

    // Stock simulation succeeds cleanly
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(450); // π * 4^2 * 10 ≈ 502 mm³
  });

  test('internal M8x1.25 blind hole leaves 0.5*pitch bottom clearance when depthMm omitted, honors explicit depthMm, refuses plunging past blind floor', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 20, [{cx: 0, cy: 0, r: 3.4, zBot: -10, split: true}]);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(4);

    // Omitted depthMm: blind floor at Z-10 → bottom clearance 0.5 * 1.25 = 0.625 → Z-9.375
    const auto = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [blk.walls[0][0]], // single half of split cylinder must auto-merge sibling
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
    }), tool);
    const both = await runThreadMill(blk.model, setup, threadOp({
      faceIds: blk.walls[0],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
    }), tool);
    expect(auto.gcodeLines).toEqual(both.gcodeLines);

    // Circular rim edge resolves to the same hole
    const rim = edgeBetween(blk.model, blk.top, blk.walls[0][0]);
    const viaRim = await runThreadMill(blk.model, setup, threadOp({
      edgeFaces: [rim],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
    }), tool);
    expect(viaRim.gcodeLines).toEqual(both.gcodeLines);

    const {gm: gmAuto, errors: errAuto} = assembleAndValidate(setup, stockBox, tool, auto);
    expect(errAuto).toEqual([]);
    expect(gmAuto.badArcs).toEqual([]);
    const minZAuto = Math.min(...gmAuto.moves.filter(m => m.kind != MoveKind.Rapid).map(m => Math.min(m.z0, m.z1)));
    expect(minZAuto).toBeCloseTo(-9.375, 3);

    // Explicit depthMm within blind floor: honored exactly
    const shallow = await runThreadMill(blk.model, setup, threadOp({
      faceIds: blk.walls[0],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
      depthMm: 7.5,
    }), tool);
    const {gm: gmShallow, errors: errShallow} = assembleAndValidate(setup, stockBox, tool, shallow);
    expect(errShallow).toEqual([]);
    const minZShallow = Math.min(...gmShallow.moves.filter(m => m.kind != MoveKind.Rapid).map(m => Math.min(m.z0, m.z1)));
    expect(minZShallow).toBeCloseTo(-7.5, 3);

    // Explicit depthMm plunging past blind floor Z-10: refused
    const tooDeep = await generateNativeThreadMill({
      op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25, threadMajorDiameterMm: 8, depthMm: 12}),
      tool, setup, model: blk.model,
    });
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.error).toMatch(/blind hole floor/i);
  });

  test('internal M10x1.5 left-hand and top-down variants emit exact G2/G3 sense and Z travel direction', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 12, [{cx: 0, cy: 0, r: 4.25, zBot: -12}]);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(6);

    const cases: Array<{
      hand: 'right' | 'left'
      dir: 'bottom_up' | 'top_down'
      expectCode: 'G2' | 'G3'
      expectDzSign: 1 | -1
    }> = [
      {hand: 'right', dir: 'bottom_up', expectCode: 'G3', expectDzSign: 1},
      {hand: 'right', dir: 'top_down', expectCode: 'G2', expectDzSign: -1},
      {hand: 'left', dir: 'bottom_up', expectCode: 'G2', expectDzSign: 1},
      {hand: 'left', dir: 'top_down', expectCode: 'G3', expectDzSign: -1},
    ];

    for (const c of cases) {
      const res = await runThreadMill(blk.model, setup, threadOp({
        faceIds: blk.walls[0],
        threadPitchMm: 1.5,
        threadMajorDiameterMm: 10,
        threadHand: c.hand,
        threadDirection: c.dir,
      }), tool);
      const {gm, errors} = assembleAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      expect(gm.badArcs).toEqual([]);
      expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);

      const arcLines = res.gcodeLines.filter(l => /^G[23]\b/.test(l));
      expect(arcLines.length).toBeGreaterThan(4);
      expect(arcLines.every(l => l.startsWith(`${c.expectCode} `))).toBe(true);

      const helix = arcMoves(gm).slice(1, -1);
      for (let k = 0; k + 1 < helix.length; k += 2) {
        expect(helix[k + 1].z1 - helix[k].z0).toBeCloseTo(c.expectDzSign * 1.5, 2);
      }
      // Never plunges below zBottom = -12
      const minZ = Math.min(...gm.moves.filter(m => m.kind != MoveKind.Rapid).map(m => Math.min(m.z0, m.z1)));
      expect(minZ).toBeGreaterThanOrEqual(-12 - 1e-3);
    }
  });

  test('multi-pass radial stepover and stockToLeaveMm produce progressive passes to the offset radius', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 10, [{cx: 0, cy: 0, r: 3.4, zBot: -10}]);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(4);

    // M8x1.25 in Ø6.8: hThread = 0.6 mm. With stockToLeaveMm = 0.1 → hCut = 0.5 mm, finalMajorR = 3.9, rFinal = 1.9
    // With stepoverPercent = 50 → radialStep = 0.25 → 2 radial passes
    const res = await runThreadMill(blk.model, setup, threadOp({
      faceIds: blk.walls[0],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
      stepoverPercent: 50,
      stockToLeaveMm: 0.1,
    }), tool);

    const {gm, errors} = assembleAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);

    // Collect distinct main-helix radii (arcs centred at (0, 0)) in order
    const mainArcs = arcMoves(gm).filter(m => Math.hypot(m.arc!.cx, m.arc!.cy) < 1e-3);
    const radiiInOrder: number[] = [];
    for (const m of mainArcs) {
      const r = Math.round(m.arc!.r * 1000) / 1000;
      if (radiiInOrder[radiiInOrder.length - 1] !== r) radiiInOrder.push(r);
    }
    expect(radiiInOrder.length).toBeGreaterThanOrEqual(2);
    // Strictly increasing radii ending at rFinal = 4.0 - 0.1 - 2.0 = 1.9
    for (let i = 1; i < radiiInOrder.length; i++) {
      expect(radiiInOrder[i]).toBeGreaterThan(radiiInOrder[i - 1]);
    }
    expect(radiiInOrder[radiiInOrder.length - 1]).toBeCloseTo(1.9, 3);
    expect(res.message).toMatch(/2 radial passes/);
    expect(res.message).toMatch(/0\.1 mm stock/);
  });

  test('external boss thread (side: outside, M16x2.0 on Ø16 boss): G2 top-down climb, G3 bottom-up, exact radius, stock sim succeeds', async () => {
    const blk = makeBossBlock(wasm, 8, 12);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(6);

    // Expected final radius: minorR = 8 - 0.6134 * 2.0 = 6.7732, rFinal = 6.7732 + 3.0 = 9.7732
    const expectedR = 8 - 0.6134 * 2.0 + 3.0;

    // External right-hand top-down: G2 CW climb
    const topDown = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [blk.bossWall],
      side: 'outside',
      threadPitchMm: 2.0,
      threadHand: 'right',
      threadDirection: 'top_down',
      feedMmPerMin: 500,
    }), tool);

    const {gm: gmTd, errors: errTd} = assembleAndValidate(setup, stockBox, tool, topDown);
    expect(errTd).toEqual([]);
    expect(gmTd.badArcs).toEqual([]);
    expect(rapidsIntoStock(gmTd, stockBox.top)).toEqual([]);

    const tdArcs = arcMoves(gmTd);
    const tdHelix = tdArcs.slice(1, -1);
    expect(tdHelix.length).toBeGreaterThanOrEqual(12);
    // Main helix is CW (sweep < 0, G2) around (0, 0) at radius expectedR, advancing -2.0 mm/rev
    expect(tdHelix.every(m => m.arc!.sweep < 0 && Math.hypot(m.arc!.cx, m.arc!.cy) < 1e-3)).toBe(true);
    expect(tdHelix.every(m => Math.abs(m.arc!.r - expectedR) < 2e-3)).toBe(true);
    for (let k = 0; k + 1 < tdHelix.length; k += 2) {
      expect(tdHelix[k + 1].z1 - tdHelix[k].z0).toBeCloseTo(-2.0, 2);
    }
    // Lead-in starts outside the boss OD + toolR (distance > 8 + 3 = 11)
    expect(Math.hypot(tdArcs[0].x0, tdArcs[0].y0)).toBeGreaterThan(11.5);
    expect(Math.hypot(tdArcs[tdArcs.length - 1].x1, tdArcs[tdArcs.length - 1].y1)).toBeGreaterThan(11.5);

    // External right-hand bottom-up: G3 CCW
    const botUp = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [blk.bossWall],
      side: 'outside',
      threadPitchMm: 2.0,
      threadHand: 'right',
      threadDirection: 'bottom_up',
      stockToLeaveMm: 0.2,
    }), tool);
    const {gm: gmBu, errors: errBu} = assembleAndValidate(setup, stockBox, tool, botUp);
    expect(errBu).toEqual([]);
    expect(gmBu.badArcs).toEqual([]);
    const buHelix = arcMoves(gmBu).slice(1, -1);
    expect(buHelix.every(m => m.arc!.sweep > 0)).toBe(true);
    // stockToLeaveMm = 0.2 expands external path radius by +0.2 mm
    expect(buHelix[0].arc!.r).toBeCloseTo(expectedR + 0.2, 3);

    // External stock simulation runs cleanly with zero errors
    const mesh = await simulateStock(gmTd, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(0);

    // External left-hand variants: top-down => G3, bottom-up => G2
    const lhTd = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [blk.bossWall], side: 'outside', threadPitchMm: 2.0, threadHand: 'left', threadDirection: 'top_down',
    }), tool);
    const {gm: gmLhTd, errors: errLhTd} = assembleAndValidate(setup, stockBox, tool, lhTd);
    expect(errLhTd).toEqual([]);
    expect(arcMoves(gmLhTd).slice(1, -1).every(m => m.arc!.sweep > 0 && m.z1 < m.z0)).toBe(true);

    const lhBu = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [blk.bossWall], side: 'outside', threadPitchMm: 2.0, threadHand: 'left', threadDirection: 'bottom_up',
      stepoverPercent: 50,
    }), tool);
    const {gm: gmLhBu, errors: errLhBu} = assembleAndValidate(setup, stockBox, tool, lhBu);
    expect(errLhBu).toEqual([]);
    const lhBuMain = arcMoves(gmLhBu).filter(m => Math.hypot(m.arc!.cx, m.arc!.cy) < 1e-3);
    expect(lhBuMain.every(m => m.arc!.sweep < 0 && m.z1 > m.z0)).toBe(true);
    // Multi-pass external radii decrease progressively inward toward expectedR
    const extRadii: number[] = [];
    for (const m of lhBuMain) {
      const r = Math.round(m.arc!.r * 1000) / 1000;
      if (extRadii[extRadii.length - 1] !== r) extRadii.push(r);
    }
    expect(extRadii.length).toBeGreaterThanOrEqual(2);
    expect(extRadii[0]).toBeGreaterThan(extRadii[extRadii.length - 1]);
    expect(extRadii[extRadii.length - 1]).toBeCloseTo(expectedR, 2);

    // Plunging past boss shoulder at Z-12 is refused
    const pastShoulder = await generateNativeThreadMill({
      op: threadOp({faceIds: [blk.bossWall], side: 'outside', threadPitchMm: 2.0, depthMm: 15}),
      tool, setup, model: blk.model,
    });
    expect(pastShoulder.ok).toBe(false);
  });

  test('internal hole modeled at major diameter (threadMajorDiameterMm omitted) uses ISO minor diameter for fit check', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 10, [{cx: 0, cy: 0, r: 4.0, zBot: -10}]);
    const {payload: setup, stockBox} = setupFor(blk.model);

    // M8x1.25 ISO minor = 8 - 2*0.6134*1.25 = 6.4665 → D=6.4 fails (< minor - 0.1), D=4 succeeds
    const tooBig = await generateNativeThreadMill({
      op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25}),
      tool: threadTool(6.4), setup, model: blk.model,
    });
    expect(tooBig.ok).toBe(false);

    const okRes = await runThreadMill(blk.model, setup, threadOp({
      faceIds: blk.walls[0], threadPitchMm: 1.25,
    }), threadTool(4));
    const {gm, errors} = assembleAndValidate(setup, stockBox, threadTool(4), okRes);
    expect(errors).toEqual([]);
    expect(arcMoves(gm).slice(1, -1)[0].arc!.r).toBeCloseTo(2.0, 3);
  });

  test('multi-hole thread milling threads two holes in one op with safe rapid transitions', async () => {
    const blk = makeHoleBlock(wasm, 80, 40, 12, [
      {cx: -20, cy: 0, r: 3.4, zBot: -12},
      {cx: 20, cy: 0, r: 3.4, zBot: -12},
    ]);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = threadTool(4);

    const res = await runThreadMill(blk.model, setup, threadOp({
      faceIds: [...blk.walls[0], ...blk.walls[1]],
      threadPitchMm: 1.25,
      threadMajorDiameterMm: 8,
    }), tool);

    expect(res.message).toMatch(/2 internal thread\(s\)/);
    const {gm, errors} = assembleAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);

    const arcs = arcMoves(gm);
    const leftArcs = arcs.filter(m => Math.hypot(m.arc!.cx - (-20), m.arc!.cy) < 1e-3);
    const rightArcs = arcs.filter(m => Math.hypot(m.arc!.cx - 20, m.arc!.cy) < 1e-3);
    expect(leftArcs.length).toBeGreaterThanOrEqual(16);
    expect(rightArcs.length).toBeGreaterThanOrEqual(16);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(1100);
  });

  test('refuses missing pitch, oversized tools, solid/covered holes, mismatched sides, and disallowed tool types', async () => {
    const blk = makeHoleBlock(wasm, 60, 40, 15, [
      {cx: -10, cy: 0, r: 3.4, zBot: -15},
      {cx: 10, cy: 0, r: 3.4, zBot: -10, post: {r: 1.5, zTop: -2}},
    ]);
    const {payload: setup} = setupFor(blk.model);

    // Missing / invalid threadPitchMm
    for (const badPitch of [undefined, 0, -1.25]) {
      const r = await generateNativeThreadMill({
        op: threadOp({faceIds: blk.walls[0], threadPitchMm: badPitch}),
        tool: threadTool(4), setup, model: blk.model,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/threadPitchMm/i);
    }

    // Tool too large for Ø6.8 bore (D >= 6.8 - 0.1)
    for (const bigD of [6.75, 7.0, 10.0]) {
      const r = await generateNativeThreadMill({
        op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25, threadMajorDiameterMm: 8}),
        tool: threadTool(bigD), setup, model: blk.model,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/too large/i);
    }

    // Zero/invalid tool diameter
    const zeroDia = await generateNativeThreadMill({
      op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25}),
      tool: {...threadTool(4), diameterMm: 0}, setup, model: blk.model,
    });
    expect(zeroDia.ok).toBe(false);

    // Disallowed tool types refused; allowed types accepted
    for (const badType of ['DRILL', 'SPOT_DRILL', 'BALL', 'WOODRUFF', 'FACE', 'REAMER', 'TAP']) {
      const r = await generateNativeThreadMill({
        op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25, threadMajorDiameterMm: 8}),
        tool: threadTool(4, badType), setup, model: blk.model,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(badType);
    }
    for (const okType of ['THREAD_MILL', 'CHAMFER', 'V', 'FLAT', '']) {
      const r = await generateNativeThreadMill({
        op: threadOp({faceIds: blk.walls[0], threadPitchMm: 1.25, threadMajorDiameterMm: 8}),
        tool: threadTool(4, okType), setup, model: blk.model,
      });
      expect(r.ok).toBe(true);
    }

    // Hole obstructed by solid centre post
    const postBlocked = await generateNativeThreadMill({
      op: threadOp({faceIds: blk.walls[1], threadPitchMm: 1.25, threadMajorDiameterMm: 8}),
      tool: threadTool(4), setup, model: blk.model,
    });
    expect(postBlocked.ok).toBe(false);
    if (!postBlocked.ok) expect(postBlocked.error).toMatch(/blocked|solid/i);

    // Solid imprinted circle (no actual hole)
    const solid = makeImprintedCircleBlock(wasm, 3.4);
    const {payload: solidSetup} = setupFor(solid.model);
    const solidRes = await generateNativeThreadMill({
      op: threadOp({
        edgeFaces: [edgeBetween(solid.model, solid.outer, solid.disk)],
        threadPitchMm: 1.25,
        threadMajorDiameterMm: 8,
        depthMm: 8,
      }),
      tool: threadTool(4), setup: solidSetup, model: solid.model,
    });
    expect(solidRes.ok).toBe(false);
    if (!solidRes.ok) expect(solidRes.error).toMatch(/blocked|solid/i);

    // Hole covered by overhang lid above it
    const covered = makeCoveredHoleBlock(wasm, 3.4);
    const {payload: coveredSetup} = setupFor(covered.model);
    const coveredRes = await generateNativeThreadMill({
      op: threadOp({faceIds: [covered.holeWall], threadPitchMm: 1.25, threadMajorDiameterMm: 8}),
      tool: threadTool(4), setup: coveredSetup, model: covered.model,
    });
    expect(coveredRes.ok).toBe(false);
    if (!coveredRes.ok) expect(coveredRes.error).toMatch(/covered/i);

    // Mismatched side: boss with side='inside', bore with side='outside'
    const boss = makeBossBlock(wasm, 8, 12);
    const {payload: bossSetup} = setupFor(boss.model);
    const bossAsInside = await generateNativeThreadMill({
      op: threadOp({faceIds: [boss.bossWall], side: 'inside', threadPitchMm: 2.0}),
      tool: threadTool(4), setup: bossSetup, model: boss.model,
    });
    expect(bossAsInside.ok).toBe(false);
    const boreAsOutside = await generateNativeThreadMill({
      op: threadOp({faceIds: blk.walls[0], side: 'outside', threadPitchMm: 1.25}),
      tool: threadTool(4), setup, model: blk.model,
    });
    expect(boreAsOutside.ok).toBe(false);

    // Missing targets
    const noTarget = await generateNativeThreadMill({
      op: threadOp({threadPitchMm: 1.25}),
      tool: threadTool(4), setup, model: blk.model,
    });
    expect(noTarget.ok).toBe(false);
  });
});
