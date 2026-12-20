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

import * as fs from 'fs';
import * as path from 'path';
import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, GCodeModel, Move, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {
  assembleNativeProgram, crossSectionFromPolys, crossSectionToPolys, loadManifold, NativeOpResult, NativeOpSuccess,
  overhangShadowCrossSection, Poly2, unionCrossSections,
} from './nativeCamCommon';
import {generateNativePocket} from './nativePocket';

type P3 = [number, number, number];
type Tri = [P3, P3, P3];

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Tri[]): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.indices.push(base, base + 1, base + 2);
    }
    const last = this.indices.length / 3 - 1;
    this.faces.push({first, last});
    return this.faces.length; // 1-based face ID
  }

  addQuadFace(a: P3, b: P3, c: P3, d: P3): number {
    return this.addFace([[a, b, c], [a, c, d]]);
  }

  build(name: string): StepModel {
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

const p = (x: number, y: number, z: number): P3 => [x, y, z];

/** Outer sides and bottom of an `L x W x H` block centred in XY with its top at Z = 0. */
function addBlockSides(b: BrepMeshBuilder, hx: number, hy: number, H: number) {
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
}

/** Rectangular frame at height `z` between the outer rectangle and an inner `px x py` opening (normal +Z or -Z). */
function frameTris(hx: number, hy: number, px: number, py: number, z: number, up = true): Tri[] {
  const t: Tri[] = [
    [p(-hx, -hy, z), p(hx, -hy, z), p(px, -py, z)], [p(-hx, -hy, z), p(px, -py, z), p(-px, -py, z)],
    [p(hx, -hy, z), p(hx, hy, z), p(px, py, z)], [p(hx, -hy, z), p(px, py, z), p(px, -py, z)],
    [p(hx, hy, z), p(-hx, hy, z), p(-px, py, z)], [p(hx, hy, z), p(-px, py, z), p(px, py, z)],
    [p(-hx, hy, z), p(-hx, -hy, z), p(-px, -py, z)], [p(-hx, hy, z), p(-px, -py, z), p(-px, py, z)],
  ];
  return up ? t : t.map(([a, b2, c]) => [a, c, b2] as Tri);
}

/** Four inner walls of a `px x py` rectangular opening from `z0` to `z1` (normals pointing into the opening). */
function addInnerWalls(b: BrepMeshBuilder, px: number, py: number, z0: number, z1: number): number[] {
  return [
    b.addQuadFace(p(-px, -py, z0), p(-px, -py, z1), p(px, -py, z1), p(px, -py, z0)),
    b.addQuadFace(p(px, -py, z0), p(px, -py, z1), p(px, py, z1), p(px, py, z0)),
    b.addQuadFace(p(px, py, z0), p(px, py, z1), p(-px, py, z1), p(-px, py, z0)),
    b.addQuadFace(p(-px, py, z0), p(-px, py, z1), p(-px, -py, z1), p(-px, -py, z0)),
  ];
}

/** `L x W x H` block with a centred `pw x ph x depth` rectangular pocket. */
function makeBlockWithRectPocket(
  L: number, W: number, H: number, pw: number, ph: number, depth: number,
): { model: StepModel, topFaceId: number, floorFaceId: number, wallFaceIds: number[] } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, px = pw / 2, py = ph / 2;
  addBlockSides(b, hx, hy, H);
  const topFaceId = b.addFace(frameTris(hx, hy, px, py, 0));
  const floorFaceId = b.addQuadFace(p(-px, -py, -depth), p(px, -py, -depth), p(px, py, -depth), p(-px, py, -depth));
  const wallFaceIds = addInnerWalls(b, px, py, -depth, 0);
  return {model: b.build('rect-pocket'), topFaceId, floorFaceId, wallFaceIds};
}

/** `L x W x H` block with a `pocketDia x depth` circular pocket centred at (cx, cy). */
function makeBlockWithCircularPocket(
  L: number, W: number, H: number, pocketDia: number, depth: number, cx = 0, cy = 0, segs = 64,
): { model: StepModel, floorFaceId: number, wallFaceId: number } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = pocketDia / 2;
  addBlockSides(b, hx, hy, H);
  const topTris: Tri[] = [];
  const floorTris: Tri[] = [];
  const wallTris: Tri[] = [];
  const ringPt = (i: number, z: number): P3 => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
  };
  const projectToRect = (a: number): P3 => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? ((dx > 0 ? hx - cx : -hx - cx) / dx) : 1e9;
    const ty = Math.abs(dy) > 1e-9 ? ((dy > 0 ? hy - cy : -hy - cy) / dy) : 1e9;
    const t = Math.min(tx, ty);
    return [cx + t * dx, cy + t * dy, 0];
  };
  for (let i = 0; i < segs; i++) {
    const a0 = (2 * Math.PI * i) / segs, a1 = (2 * Math.PI * (i + 1)) / segs;
    const i0 = ringPt(i, 0), i1 = ringPt(i + 1, 0);
    const f0 = ringPt(i, -depth), f1 = ringPt(i + 1, -depth);
    topTris.push([i0, projectToRect(a0), projectToRect(a1)], [i0, projectToRect(a1), i1]);
    floorTris.push([[cx, cy, -depth], f0, f1]);
    wallTris.push([f0, i0, i1], [f0, i1, f1]);
  }
  b.addFace(topTris);
  const floorFaceId = b.addFace(floorTris);
  const wallFaceId = b.addFace(wallTris);
  return {model: b.build('circular-pocket'), floorFaceId, wallFaceId};
}

/** 80 x 50 x 20 block with a 44 x 30 x 6 pocket around a centred 12 x 10 island rising to Z = 0. */
function makePocketWithIsland(): { model: StepModel, floorFaceId: number } {
  const b = new BrepMeshBuilder();
  const hx = 40, hy = 25, H = 20, px = 22, py = 15, ix = 6, iy = 5, d = 6;
  addBlockSides(b, hx, hy, H);
  b.addFace(frameTris(hx, hy, px, py, 0));
  const floorFaceId = b.addFace(frameTris(px, py, ix, iy, -d));
  addInnerWalls(b, px, py, -d, 0);
  b.addQuadFace(p(-ix, -iy, 0), p(ix, -iy, 0), p(ix, iy, 0), p(-ix, iy, 0));
  b.addQuadFace(p(-ix, -iy, -d), p(ix, -iy, -d), p(ix, -iy, 0), p(-ix, -iy, 0));
  b.addQuadFace(p(ix, -iy, -d), p(ix, iy, -d), p(ix, iy, 0), p(ix, -iy, 0));
  b.addQuadFace(p(ix, iy, -d), p(-ix, iy, -d), p(-ix, iy, 0), p(ix, iy, 0));
  b.addQuadFace(p(-ix, iy, -d), p(-ix, -iy, -d), p(-ix, -iy, 0), p(-ix, iy, 0));
  return {model: b.build('pocket-with-island'), floorFaceId};
}

/** `L x W x H` block with a centred `hw x hh` rectangular hole all the way through. */
function makeBlockWithThroughHole(
  L: number, W: number, H: number, hw: number, hh: number,
): { model: StepModel, wallFaceIds: number[] } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, px = hw / 2, py = hh / 2;
  b.addFace(frameTris(hx, hy, px, py, -H, false));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
  b.addFace(frameTris(hx, hy, px, py, 0));
  const wallFaceIds = addInnerWalls(b, px, py, -H, 0);
  return {model: b.build('through-hole'), wallFaceIds};
}

/**
 * 80 x 40 x 20 block with a stepped pocket: a 40 x 30 upper pocket to Z-4 whose floor surrounds a
 * 20 x 14 lower pocket to Z-8.
 */
function makeSteppedPocket(): { model: StepModel, upperFloorId: number, lowerFloorId: number } {
  const b = new BrepMeshBuilder();
  const hx = 40, hy = 20, H = 20, ux = 20, uy = 15, lx = 10, ly = 7;
  addBlockSides(b, hx, hy, H);
  b.addFace(frameTris(hx, hy, ux, uy, 0));
  addInnerWalls(b, ux, uy, -4, 0);
  const upperFloorId = b.addFace(frameTris(ux, uy, lx, ly, -4));
  addInnerWalls(b, lx, ly, -8, -4);
  const lowerFloorId = b.addQuadFace(p(-lx, -ly, -8), p(lx, -ly, -8), p(lx, ly, -8), p(-lx, ly, -8));
  return {model: b.build('stepped-pocket'), upperFloorId, lowerFloorId};
}

/**
 * Open-top L-shaped pocket to Z-4 in a 100 x 60 x 20 block: a 40 x 30 main floor and a 15 x 15 side lobe
 * (two coplanar floor faces).
 */
function makeLShapedPocket(): { model: StepModel, floorFaceIds: number[] } {
  const b = new BrepMeshBuilder();
  addBlockSides(b, 50, 30, 20);
  const d = -4;
  const main = b.addQuadFace(p(-20, -15, d), p(20, -15, d), p(20, 15, d), p(-20, 15, d));
  const lobe = b.addQuadFace(p(20, -7.5, d), p(35, -7.5, d), p(35, 7.5, d), p(20, 7.5, d));
  const outline: Array<[number, number]> = [[-20, -15], [20, -15], [20, -7.5], [35, -7.5], [35, 7.5], [20, 7.5], [20, 15], [-20, 15]];
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i], [x1, y1] = outline[(i + 1) % outline.length];
    b.addQuadFace(p(x0, y0, d), p(x0, y0, 0), p(x1, y1, 0), p(x1, y1, d));
  }
  return {model: b.build('l-pocket'), floorFaceIds: [main, lobe]};
}

/** Tube (od / id / height H) with a counterbore of diameter `cbDia` and depth `cbDepth` from the top. */
function makeTubeWithCounterbore(
  od: number, id: number, H: number, cbDia: number, cbDepth: number, segs = 96,
): { model: StepModel, topRimFaceId: number, cbWallFaceId: number, cbFloorFaceId: number } {
  const b = new BrepMeshBuilder();
  const rOut = od / 2, rIn = id / 2, rCb = cbDia / 2;
  const pt = (r: number, i: number, z: number): P3 => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const outerWall: Tri[] = [], boreWall: Tri[] = [], cbWall: Tri[] = [], topRim: Tri[] = [], cbFloor: Tri[] = [], bottom: Tri[] = [];
  for (let i = 0; i < segs; i++) {
    outerWall.push([pt(rOut, i, -H), pt(rOut, i + 1, -H), pt(rOut, i + 1, 0)], [pt(rOut, i, -H), pt(rOut, i + 1, 0), pt(rOut, i, 0)]);
    boreWall.push([pt(rIn, i, -H), pt(rIn, i, -cbDepth), pt(rIn, i + 1, -cbDepth)], [pt(rIn, i, -H), pt(rIn, i + 1, -cbDepth), pt(rIn, i + 1, -H)]);
    cbWall.push([pt(rCb, i, -cbDepth), pt(rCb, i, 0), pt(rCb, i + 1, 0)], [pt(rCb, i, -cbDepth), pt(rCb, i + 1, 0), pt(rCb, i + 1, -cbDepth)]);
    topRim.push([pt(rCb, i, 0), pt(rOut, i, 0), pt(rOut, i + 1, 0)], [pt(rCb, i, 0), pt(rOut, i + 1, 0), pt(rCb, i + 1, 0)]);
    cbFloor.push([pt(rIn, i, -cbDepth), pt(rCb, i, -cbDepth), pt(rCb, i + 1, -cbDepth)], [pt(rIn, i, -cbDepth), pt(rCb, i + 1, -cbDepth), pt(rIn, i + 1, -cbDepth)]);
    bottom.push([pt(rIn, i, -H), pt(rOut, i + 1, -H), pt(rOut, i, -H)], [pt(rIn, i, -H), pt(rIn, i + 1, -H), pt(rOut, i + 1, -H)]);
  }
  b.addFace(outerWall);
  b.addFace(boreWall);
  const cbWallFaceId = b.addFace(cbWall);
  const topRimFaceId = b.addFace(topRim);
  const cbFloorFaceId = b.addFace(cbFloor);
  b.addFace(bottom);
  return {model: b.build('tube-counterbore'), topRimFaceId, cbWallFaceId, cbFloorFaceId};
}

// ------------------------------------------------------------------ Setup, verification & sweep helpers

function setupFromModel(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): { setup: CamGenerateSetupPayload, stockBox: StockBox } {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const s: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(s, {...stockOpts});
  const ev = evaluateSetup(s, model, stock);
  const setup: CamGenerateSetupPayload = {
    name: s.name,
    wcs: s.wcs,
    basis: ev.basis,
    originOriented: ev.originOriented,
    stockShape: stock.shape,
    stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds,
    workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stockBox: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2],
    ...(stock.shape == 'cylinder' || stock.shape == 'tube' ? {round: true} : {}),
    ...(stock.shape == 'tube' && ev.stockInnerDiameter ? {inner: ev.stockInnerDiameter} : {}),
  };
  return {setup, stockBox};
}

function flatTool(diameterMm = 6, number = 1, type = 'FLAT'): CamGenerateToolPayload {
  return {
    number, name: `${diameterMm}mm flat 3FL`, type, diameterMm,
    fluteLengthMm: Math.max(18, diameterMm * 3), shankDiameterMm: diameterMm, flutes: 3,
  };
}

function pocketOp(over: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1, name: 'Pocket', type: 'pocket', toolNumber: 1, faceIds: [], edgeFaces: [], side: 'inside',
    cutDirection: 'climb', ...over,
  };
}

function expectOk(res: NativeOpResult): NativeOpSuccess {
  if (!res.ok) throw new Error(`pocket failed: ${res.error}`);
  return res;
}

function runAndValidate(
  setup: CamGenerateSetupPayload, stockBox: StockBox, tool: CamGenerateToolPayload, res: NativeOpSuccess,
): { gcode: string, gm: GCodeModel, errors: string[] } {
  const gcode = assembleNativeProgram(setup, [tool], [res]);
  const gm = buildModel(gcode, new Coordinate(0, 0, stockBox.top + 5));
  const errors = validateProgram(gcode, gm, stockBox)
    .filter(i => i.severity == 'error')
    .map(i => `${i.message} (${i.lines.slice(0, 3).join(',')})`);
  return {gcode, gm, errors};
}

/** Horizontal cutting moves (feeds and arcs) below the stock top. */
function cuttingMoves(gm: GCodeModel, top: number): Move[] {
  return gm.moves.filter(m => m.kind != MoveKind.Rapid && Math.abs(m.z1 - m.z0) < 1e-4 && m.z1 < top - 0.05
    && (m.arc != undefined || Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4));
}

function cutLevels(gm: GCodeModel, top: number): number[] {
  return [...new Set(cuttingMoves(gm, top).map(m => Math.round(m.z1 * 100) / 100))].sort((a, b) => b - a);
}

/** Rapids rising from inside the stock to above its top: retracts out of the stock ([E69]). */
function stockRetracts(gm: GCodeModel, top: number): number {
  return gm.moves.filter(m => m.kind == MoveKind.Rapid && m.z0 < top - 0.05 && m.z1 > top).length;
}

function helicalMoves(gm: GCodeModel): number {
  return gm.moves.filter(m => m.arc != undefined && Math.abs(m.z1 - m.z0) > 1e-4).length;
}

function arcPoints(m: Move, step = 0.5): Array<[number, number]> {
  const pts: Array<[number, number]> = [[m.x0, m.y0]];
  if (m.arc) {
    const {cx, cy, r, a0, sweep} = m.arc;
    const n = Math.max(4, Math.ceil((Math.abs(sweep) * Math.max(r, 1)) / step));
    for (let i = 1; i <= n; i++) {
      const a = a0 + (sweep * i) / n;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  } else {
    pts.push([m.x1, m.y1]);
  }
  return pts;
}

function stadium(x0: number, y0: number, x1: number, y1: number, R: number): SimplePolygon {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const poly: SimplePolygon = [];
  const n = 16;
  if (len < 1e-5) {
    for (let i = 0; i < 2 * n; i++) {
      const a = (Math.PI * i) / n;
      poly.push([x1 + R * Math.cos(a), y1 + R * Math.sin(a)]);
    }
    return poly;
  }
  const phi = Math.atan2(y1 - y0, x1 - x0);
  for (let i = 0; i <= n; i++) {
    const a = phi - Math.PI / 2 + (Math.PI * i) / n;
    poly.push([x1 + R * Math.cos(a), y1 + R * Math.sin(a)]);
  }
  for (let i = 0; i <= n; i++) {
    const a = phi + Math.PI / 2 + (Math.PI * i) / n;
    poly.push([x0 + R * Math.cos(a), y0 + R * Math.sin(a)]);
  }
  return poly;
}

function moveFootprints(m: Move, R: number): SimplePolygon[] {
  const pts = arcPoints(m);
  const out: SimplePolygon[] = [];
  for (let i = 0; i + 1 < pts.length; i++) out.push(stadium(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], R));
  return out;
}

/** 2D union of every non-rapid move's swept tool disc that reaches `maxZ` or below. */
function sweptCutRegion(wasm: ManifoldToplevel, gm: GCodeModel, R: number, maxZ: number): CrossSection {
  const parts: CrossSection[] = [];
  for (const m of gm.moves) {
    if (m.kind == MoveKind.Rapid || Math.min(m.z0, m.z1) > maxZ + 1e-4) continue;
    for (const fp of moveFootprints(m, R)) parts.push(new wasm.CrossSection([fp], 'Positive'));
  }
  if (parts.length == 0) return new wasm.CrossSection([]);
  const merged = unionCrossSections(wasm, parts);
  for (const pp of parts) if (pp !== merged) pp.delete();
  return merged;
}

/**
 * Straight plunges into solid: every plunge below the stock top must land where the tool disc (shrunk by
 * 0.1 mm) lies in pre-cleared air or in material already cut at that depth by earlier moves lying wholly
 * at or below it. Returns the offending line numbers.
 */
function solidPlunges(wasm: ManifoldToplevel, gm: GCodeModel, R: number, top: number, air: Poly2[] = []): number[] {
  const bad: number[] = [];
  const done: Array<{ z: number, polys: SimplePolygon[] }> = [];
  for (const m of gm.moves) {
    if (m.kind == MoveKind.Plunge && m.z1 < top - 1e-3) {
      const polys = done.filter(d => d.z <= m.z1 + 1e-3).flatMap(d => d.polys);
      const all = [...polys, ...air];
      const region = all.length > 0 ? new wasm.CrossSection(all as SimplePolygon[], 'Positive') : new wasm.CrossSection([]);
      const disc = wasm.CrossSection.circle(Math.max(0.05, R - 0.1), 48).translate(m.x1, m.y1);
      const rest = disc.subtract(region);
      if (!rest.isEmpty() && rest.area() > 0.01) bad.push(m.line);
      region.delete();
      disc.delete();
      rest.delete();
    }
    if (m.kind != MoveKind.Rapid) done.push({z: Math.max(m.z0, m.z1), polys: moveFootprints(m, R)});
  }
  return bad;
}

function areaOf(cs: CrossSection): number {
  return cs.isEmpty() ? 0 : cs.area();
}

/** Signed turning of the given moves around (cx, cy): > 0 when they run CCW around it, < 0 when CW. */
function turnAround(moves: Move[], cx: number, cy: number): number {
  let sum = 0;
  for (const m of moves) {
    const pts = arcPoints(m, 0.2);
    for (let i = 0; i + 1 < pts.length; i++) {
      sum += (pts[i][0] - cx) * (pts[i + 1][1] - pts[i][1]) - (pts[i][1] - cy) * (pts[i + 1][0] - pts[i][0]);
    }
  }
  return sum;
}

// ------------------------------------------------------------------ Tests

describe('nativePocket ([R121], [E59], [R132], [E69])', () => {
  test('[R121] validates targets and tools (flat, bull-nose and ball endmills only)', async () => {
    const {model, floorFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const {setup} = setupFromModel(model);
    const op = pocketOp({faceIds: [floorFaceId], stepdownMm: 3});
    for (const bad of ['DRILL', 'WOODRUFF', 'V', 'CHAMFER', 'SPOT_DRILL', 'COUNTER', 'TAP']) {
      const res = await generateNativePocket({op, tool: flatTool(6, 1, bad), setup, model});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/flat, bull-nose or ball endmill/);
    }
    for (const good of ['FLAT', 'BULL', 'BALL', '']) {
      const res = await generateNativePocket({op, tool: flatTool(6, 1, good), setup, model});
      expect(res.ok).toBe(true);
    }
    const none = await generateNativePocket({op: pocketOp({}), tool: flatTool(6), setup, model});
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toBe('Pocket operation requires target face(s) or edge loop(s).');
    const noDia = await generateNativePocket({op, tool: {...flatTool(6), diameterMm: 0}, setup, model});
    expect(noDia.ok).toBe(false);
  });

  test('[E59] [R121] blind 30 x 20 x 8 pocket by its floor face: 2 levels, 0.5 mm wall stock, 0 validator errors, no solid plunge', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const op = pocketOp({
      name: 'Blind rect pocket', faceIds: [floorFaceId], cutDirection: 'climb', depthMm: 8, stepdownMm: 4,
      stepoverPercent: 50, stockToLeaveMm: 0.5, spindleRpm: 12000, feedMmPerMin: 800,
    });
    const t0 = performance.now();
    const res = expectOk(await generateNativePocket({op, tool, setup, model}));
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1500);
    expect(res.gcodeLines[0]).toBe('G0 Z5.000');
    expect(res.gcodeLines[res.gcodeLines.length - 1]).toBe('G0 Z5.000');
    expect(res.moves).toBe(res.gcodeLines.filter(l => /^G[0-3]\b/.test(l)).length);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(res.spindleRpm).toBe(12000);
    // body only: no header, tool change, spindle or program end
    expect(res.gcodeLines.some(l => /^(M[0-9]|T\d|\(STOCK)/.test(l))).toBe(false);
    // FreeCAD tc_for feeds: cut 800, vertical 266.667 -> 267
    expect(res.gcodeLines.some(l => /F800\b/.test(l))).toBe(true);
    expect(res.gcodeLines.some(l => /F267\b/.test(l))).toBe(true);

    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-4, -8]);
    expect(Math.min(...gm.moves.map(m => m.z1))).toBeCloseTo(-8, 3); // never below the floor

    // tool centre box: pocket X[-15..15] Y[-10..10], R = 3, stock to leave 0.5 -> X[-11.5..11.5] Y[-6.5..6.5]
    const cm = cuttingMoves(gm, stockBox.top);
    const xs = cm.flatMap(m => arcPoints(m).map(q => q[0]));
    const ys = cm.flatMap(m => arcPoints(m).map(q => q[1]));
    expect(Math.min(...xs)).toBeCloseTo(-11.5, 2);
    expect(Math.max(...xs)).toBeCloseTo(11.5, 2);
    expect(Math.min(...ys)).toBeCloseTo(-6.5, 2);
    expect(Math.max(...ys)).toBeCloseTo(6.5, 2);

    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    expect(helicalMoves(gm)).toBeGreaterThanOrEqual(2); // a helical ramp entry per level

    // the whole floor is cleared except the 0.5 mm wall stock (and the R3 corner fillets)
    const cut = sweptCutRegion(wasm, gm, 3, -7.99);
    const inset = crossSectionFromPolys(wasm, [[[-14.5, -9.5], [14.5, -9.5], [14.5, 9.5], [-14.5, 9.5]]], 'Positive');
    const missed = inset.subtract(cut);
    expect(areaOf(missed)).toBeLessThan(4 * (9 - Math.PI * 9 / 4) + 0.5);
    const outside = cut.subtract(inset);
    expect(areaOf(outside)).toBeLessThan(0.05);
    deleteAll([cut, inset, missed, outside]);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(29 * 19 * 8 * 0.95);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[E59] [R121] a Ø25 mm cutter larger than a Ø16 mm pocket fails with no cutting moves', async () => {
    const {model, floorFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const {setup} = setupFromModel(model);
    const res = await generateNativePocket({op: pocketOp({faceIds: [floorFaceId]}), tool: flatTool(25), setup, model});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('no cutting moves');
  });

  test('[R121] circular pocket: climb cuts CCW (G3 only), conventional CW (G2 only), walls left at stockToLeaveMm', async () => {
    const {model, floorFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const wasm = await loadManifold();
    for (const dir of ['climb', 'conventional'] as const) {
      const res = expectOk(await generateNativePocket({
        op: pocketOp({faceIds: [floorFaceId], cutDirection: dir, stepdownMm: 3, stepoverPercent: 40, stockToLeaveMm: 0.2}),
        tool, setup, model,
      }));
      const g2 = res.gcodeLines.filter(l => /^G2\b/.test(l)).length;
      const g3 = res.gcodeLines.filter(l => /^G3\b/.test(l)).length;
      if (dir == 'climb') {
        expect(g3).toBeGreaterThan(0);
        expect(g2).toBe(0);
      } else {
        expect(g2).toBeGreaterThan(0);
        expect(g3).toBe(0);
      }
      const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      expect(gm.badArcs).toEqual([]);
      expect(cutLevels(gm, stockBox.top)).toEqual([-3, -6]);
      expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
      // wall leftover against the R8 wall: 0.2 mm
      const cut = sweptCutRegion(wasm, gm, 3, -5.99);
      let maxR = 0;
      for (const poly of crossSectionToPolys(cut)) for (const [x, y] of poly) maxR = Math.max(maxR, Math.hypot(x, y));
      cut.delete();
      expect(8 - maxR).toBeGreaterThan(0.17);
      expect(8 - maxR).toBeLessThan(0.24);
      const mesh = await simulateStock(gm, stockBox);
      expect(mesh.removedVolume).toBeGreaterThan(Math.PI * 7.8 * 7.8 * 6 * 0.95);
    }
  });

  test('[R121] pocket with a real island keeps the island and its stock to leave', async () => {
    const {model, floorFaceId} = makePocketWithIsland();
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({faceIds: [floorFaceId], stepdownMm: 3, stepoverPercent: 50, stockToLeaveMm: 0.25}),
      tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    // exact clearance of every tool-centre position below the top from the 12 x 10 island: R + 0.25
    let minIsland = Infinity;
    for (const m of gm.moves) {
      if (m.kind == MoveKind.Rapid || Math.min(m.z0, m.z1) > -0.05) continue;
      for (const [x, y] of arcPoints(m, 0.05)) {
        const dx = Math.max(Math.abs(x) - 6, 0), dy = Math.max(Math.abs(y) - 5, 0);
        minIsland = Math.min(minIsland, Math.abs(x) <= 6 && Math.abs(y) <= 5 ? -1 : Math.hypot(dx, dy));
      }
    }
    expect(minIsland).toBeGreaterThan(3.25 - 0.006);
    // climb keeps the material on the right: the ring closing in on the island runs CW around it,
    // the outermost ring CCW
    const finalMoves = cuttingMoves(gm, stockBox.top).filter(m => Math.abs(m.z1 + 6) < 1e-3);
    const islandDist = (x: number, y: number) => Math.hypot(Math.max(Math.abs(x) - 6, 0), Math.max(Math.abs(y) - 5, 0));
    const islandRing = finalMoves.filter(m => arcPoints(m).every(([x, y]) => Math.abs(islandDist(x, y) - 3.25) < 0.02));
    const outerRing = finalMoves.filter(m => arcPoints(m).every(([x, y]) => Math.abs(x) > 18.74 || Math.abs(y) > 11.74));
    expect(islandRing.length).toBeGreaterThan(3);
    expect(outerRing.length).toBeGreaterThan(3);
    expect(turnAround(islandRing, 0, 0)).toBeLessThan(0);
    expect(turnAround(outerRing, 0, 0)).toBeGreaterThan(0);
    const cut = sweptCutRegion(wasm, gm, 3, -0.05);
    const island = crossSectionFromPolys(wasm, [[[-6.22, -5.22], [6.22, -5.22], [6.22, 5.22], [-6.22, 5.22]]], 'Positive');
    const gouge = cut.intersect(island);
    expect(areaOf(gouge)).toBeLessThan(0.05);
    // the outer walls keep their 0.25 mm too
    const inner = crossSectionFromPolys(wasm, [[[-21.78, -14.78], [21.78, -14.78], [21.78, 14.78], [-21.78, 14.78]]], 'Positive');
    const beyond = cut.subtract(inner);
    expect(areaOf(beyond)).toBeLessThan(0.02);
    // and the floor around the island is cleared, except the R3 corner fillets the round tool cannot reach
    const floorBox = crossSectionFromPolys(wasm, [[[-21.7, -14.7], [21.7, -14.7], [21.7, 14.7], [-21.7, 14.7]]], 'Positive');
    const ring = floorBox.subtract(crossSectionFromPolys(wasm, [[[-6.5, -5.5], [6.5, -5.5], [6.5, 5.5], [-6.5, 5.5]]], 'Positive'));
    const missed = ring.subtract(cut);
    expect(areaOf(missed)).toBeLessThan(4 * (9 - Math.PI * 9 / 4) + 0.3);
    deleteAll([cut, island, gouge, inner, beyond, floorBox, ring, missed]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan((43.5 * 29.5 - 12.5 * 10.5) * 6 * 0.9);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] through pocket by its vertical walls cuts down to the wall bottoms', async () => {
    const {model, wallFaceIds} = makeBlockWithThroughHole(80, 40, 20, 16, 16);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({faceIds: wallFaceIds, stepdownMm: 5, stockToLeaveMm: 0}), tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-5, -10, -15, -20]);
    expect(Math.min(...gm.moves.map(m => m.z1))).toBeCloseTo(-20, 3);
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    const cut = sweptCutRegion(wasm, gm, 3, -19.99);
    const bb = cut.bounds();
    cut.delete();
    expect(bb.max[0]).toBeCloseTo(8, 1);
    expect(bb.min[1]).toBeCloseTo(-8, 1);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(16 * 16 * 20 * 0.95);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] edge-loop pocket (top rim of a blind pocket) infers the depth from the walls below the loop', async () => {
    const {model, topFaceId, wallFaceIds} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({edgeFaces: wallFaceIds.map(w => [topFaceId, w] as [number, number]), stepdownMm: 4}),
      tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-4, -8]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -7.99);
    const bb = cut.bounds();
    cut.delete();
    expect(bb.max[0]).toBeCloseTo(15, 1);
    expect(bb.min[1]).toBeCloseTo(-10, 1);
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(30 * 20 * 8 * 0.95);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] edge-loop pocket on tube stock skips the empty bore centre and plunges in the bore', async () => {
    const {model, topRimFaceId, cbWallFaceId} = makeTubeWithCounterbore(80, 40, 20, 60, 5);
    const {setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 80, innerDiameterMm: 40, heightMm: 20, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
    });
    const tool = flatTool(6);
    const op = pocketOp({edgeFaces: [[topRimFaceId, cbWallFaceId]], depthMm: 5, stepdownMm: 2.5, stepoverPercent: 40});
    // conventional: every ring runs CW around the bore (the material is always outside the rings)
    const conv = expectOk(await generateNativePocket({op: {...op, cutDirection: 'conventional'}, tool, setup, model}));
    const cg = runAndValidate(setup, stockBox, tool, conv);
    expect(cg.errors).toEqual([]);
    expect(turnAround(cuttingMoves(cg.gm, stockBox.top), 0, 0)).toBeLessThan(0);
    const res = expectOk(await generateNativePocket({op, tool, setup, model}));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    const cuts = cuttingMoves(gm, stockBox.top);
    // climb: every ring runs CCW around the bore, rings cut outward from the open bore included
    expect(turnAround(cuts, 0, 0)).toBeGreaterThan(0);
    for (const level of [-2.5, -5]) {
      const lv = cuts.filter(m => Math.abs(m.z1 - level) < 1e-3);
      const rings = new Set(lv.map(m => Math.round(Math.hypot(m.x1, m.y1))));
      for (const r of rings) {
        expect(turnAround(lv.filter(m => Math.round(Math.hypot(m.x0, m.y0)) == r && Math.round(Math.hypot(m.x1, m.y1)) == r), 0, 0))
          .toBeGreaterThanOrEqual(0);
      }
    }
    const radii = cuts.flatMap(m => arcPoints(m).map(q => Math.hypot(q[0], q[1])));
    // skip disk R = 20 - 6 - 2 = 12: tool centres stay outside it, and inside the R30 rim
    expect(Math.min(...radii)).toBeGreaterThan(12);
    expect(Math.max(...radii)).toBeLessThan(30 - 3 + 0.02);
    expect(cutLevels(gm, stockBox.top)).toEqual([-2.5, -5]);
    expect(helicalMoves(gm)).toBe(0); // plunges in the open bore instead of ramping
    const wasm = await loadManifold();
    const bore: Poly2[] = [[...Array(96)].map((_, i) => [20 * Math.cos(i * Math.PI / 48), 20 * Math.sin(i * Math.PI / 48)] as [number, number])];
    expect(solidPlunges(wasm, gm, 3, stockBox.top, bore)).toEqual([]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(Math.PI * (29.9 * 29.9 - 20 * 20) * 5 * 0.95);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] a floor with its redundant sidewalls pockets like the floor alone; depthMm starts that far above the floor', async () => {
    const {model, floorFaceId, wallFaceIds} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const base = pocketOp({faceIds: [floorFaceId], stepdownMm: 2, stockToLeaveMm: 0.2});
    const alone = expectOk(await generateNativePocket({op: base, tool, setup, model}));
    const withWalls = expectOk(await generateNativePocket({op: {...base, faceIds: [floorFaceId, ...wallFaceIds]}, tool, setup, model}));
    expect(withWalls.gcodeLines).toEqual(alone.gcodeLines);
    const {gm, errors} = runAndValidate(setup, stockBox, tool, alone);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-2, -4, -6, -8]);
    // depthMm on a floor face: start depthMm above the floor (FreeCAD explicit StartDepth), never below it
    const partial = expectOk(await generateNativePocket({op: {...base, depthMm: 3}, tool, setup, model}));
    const pg = runAndValidate(setup, stockBox, tool, partial);
    expect(pg.errors).toEqual([]);
    expect(cutLevels(pg.gm, stockBox.top)).toEqual([-7, -8]);
  });

  test('[R121] a 90 % stepover still clears the whole floor (extra rings where the next ring would miss a core)', async () => {
    const {model, floorFaceIds} = makeLShapedPocket();
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({faceIds: floorFaceIds, stepdownMm: 4, stepoverPercent: 90}), tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    const cut = sweptCutRegion(wasm, gm, 3, -3.99);
    const floor = crossSectionFromPolys(wasm, [[[-19.95, -14.95], [19.95, -14.95], [19.95, -7.45], [34.95, -7.45], [34.95, 7.45],
      [19.95, 7.45], [19.95, 14.95], [-19.95, 14.95]]], 'Positive');
    const missed = floor.subtract(cut);
    // only the six convex R3 corner fillets stay (9 - 9 pi / 4 = 1.93 mm² each); the 9 mm wide lobe's
    // core, which the 5.4 mm stepover's next ring would skip, is cleared by an extra ring
    expect(areaOf(missed)).toBeLessThan(6 * (9 - Math.PI * 9 / 4) + 0.5);
    deleteAll([cut, floor, missed]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] floors selected at two heights are pocketed per floor: nothing is cut below the upper floor', async () => {
    const {model, upperFloorId, lowerFloorId} = makeSteppedPocket();
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({faceIds: [lowerFloorId, upperFloorId], stepdownMm: 2, stockToLeaveMm: 0}), tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-2, -4, -6, -8]);
    // below the upper floor only inside the 20 x 14 lower pocket (tool centres within 7 x 4)
    for (const m of gm.moves) {
      if (m.kind == MoveKind.Rapid || Math.min(m.z0, m.z1) > -4.01) continue;
      for (const [x, y] of arcPoints(m, 0.1)) {
        expect(Math.abs(x)).toBeLessThanOrEqual(7.01);
        expect(Math.abs(y)).toBeLessThanOrEqual(4.01);
      }
    }
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    // the upper floor is cleared around the lower pocket, the lower floor to Z-8
    const upper = sweptCutRegion(wasm, gm, 3, -3.99);
    const upperBox = crossSectionFromPolys(wasm, [[[-19.95, -14.95], [19.95, -14.95], [19.95, 14.95], [-19.95, 14.95]]], 'Positive');
    const missedUpper = upperBox.subtract(upper);
    expect(areaOf(missedUpper)).toBeLessThan(4 * (9 - Math.PI * 9 / 4) + 0.5);
    const lower = sweptCutRegion(wasm, gm, 3, -7.99);
    const lb = lower.bounds();
    expect(lb.max[0]).toBeCloseTo(10, 1);
    expect(lb.max[1]).toBeCloseTo(7, 1);
    deleteAll([upper, upperBox, missedUpper, lower]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan((40 * 30 * 4 + 20 * 14 * 4) * 0.95);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R121] a slot barely wider than the tool ramps along its ring instead of plunging', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 40, 6.6, 5);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = expectOk(await generateNativePocket({
      op: pocketOp({faceIds: [floorFaceId], stepdownMm: 2.5}), tool, setup, model,
    }));
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-2.5, -5]);
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, gm, 3, stockBox.top)).toEqual([]);
    // ramps: feed moves going down while moving sideways, never steeper than ~5 deg
    const ramps = gm.moves.filter(m => m.kind == MoveKind.Feed && m.z1 < m.z0 - 1e-4 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 0.1);
    expect(ramps.length).toBeGreaterThan(0);
    for (const m of ramps) {
      expect((m.z0 - m.z1) / Math.hypot(m.x1 - m.x0, m.y1 - m.y0)).toBeLessThan(Math.tan(5.5 * Math.PI / 180));
    }
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(39 * 6.6 * 5 * 0.9);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R132] [E69] keepToolDown keeps the tool in the stock between rings and levels; false retracts after every ring', async () => {
    // 60 x 40 x 15 block with a 40 x 24 x 6 pocket (the FreeCAD [E69] keep-tool-down fixture)
    const {model, floorFaceId} = makeBlockWithRectPocket(60, 40, 15, 40, 24, 6);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const base = pocketOp({faceIds: [floorFaceId], stepdownMm: 2, stepoverPercent: 40});
    const down = expectOk(await generateNativePocket({op: base, tool, setup, model}));
    const every = expectOk(await generateNativePocket({op: {...base, keepToolDown: false}, tool, setup, model}));
    const a = runAndValidate(setup, stockBox, tool, down);
    const b = runAndValidate(setup, stockBox, tool, every);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    const rDown = stockRetracts(a.gm, stockBox.top);
    const rEvery = stockRetracts(b.gm, stockBox.top);
    expect(rDown).toBeLessThanOrEqual(3);
    expect(rEvery).toBeGreaterThan(rDown);
    const ringsPerLevel = cuttingMoves(b.gm, stockBox.top).length > 0 ? rEvery / 3 : 0;
    expect(ringsPerLevel).toBeGreaterThanOrEqual(3); // one retract per ring per level
    const wasm = await loadManifold();
    expect(solidPlunges(wasm, a.gm, 3, stockBox.top)).toEqual([]);
    expect(solidPlunges(wasm, b.gm, 3, stockBox.top)).toEqual([]);
    // both clear the same material
    const ma = await simulateStock(a.gm, stockBox);
    const mb = await simulateStock(b.gm, stockBox);
    expect(Math.abs(ma.removedVolume - mb.removedVolume)).toBeLessThan(ma.removedVolume * 0.01);
  });

  const bodyStepPath = path.resolve(__dirname, '../../../models/Body.STEP');
  const testBody = fs.existsSync(bodyStepPath) ? test : test.skip;

  testBody('[E69] [R132] [R121] Body.STEP rough bayonet recess (Face 29, Ø6.35, 6 levels): retracts once vs every ring, plunges in the bore, never under the lugs', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const model = buildStepModel(occt.ReadStepFile(new Uint8Array(fs.readFileSync(bodyStepPath)), null), 'Body.STEP', 'local');
    const {setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 27, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const tool = flatTool(6.35);
    const op = pocketOp({
      name: 'Rough bayonet recess', faceIds: [29], depthMm: 10.2, stepdownMm: 2, stepoverPercent: 50,
      stockToLeaveMm: 0.2, cutDirection: 'climb', spindleRpm: 12000, feedMmPerMin: 800,
    });
    const t0 = performance.now();
    const down = expectOk(await generateNativePocket({op, tool, setup, model}));
    const msDown = performance.now() - t0;
    const t1 = performance.now();
    const every = expectOk(await generateNativePocket({op: {...op, keepToolDown: false}, tool, setup, model}));
    const msEvery = performance.now() - t1;
    expect(msDown).toBeLessThan(2000);
    expect(msEvery).toBeLessThan(2000);

    const a = runAndValidate(setup, stockBox, tool, down);
    const b = runAndValidate(setup, stockBox, tool, every);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    expect(a.gm.badArcs).toEqual([]);
    expect(cutLevels(a.gm, stockBox.top)).toEqual([-2, -4, -6, -8, -10, -10.2]);
    expect(Math.min(...a.gm.moves.map(m => m.z1))).toBeCloseTo(-10.2, 3);

    const rDown = stockRetracts(a.gm, stockBox.top);
    const rEvery = stockRetracts(b.gm, stockBox.top);
    expect(rDown).toBe(1);
    expect(rEvery).toBeGreaterThanOrEqual(12);

    // plunges in the open Ø59.1 bore, no helical ramps, never into solid
    expect(helicalMoves(a.gm)).toBe(0);
    const firstPlunge = a.gm.moves.find(m => m.kind == MoveKind.Plunge && m.z1 < -0.05)!;
    expect(Math.hypot(firstPlunge.x1, firstPlunge.y1)).toBeLessThan(29.55 - 3.175 + 0.06);
    // the first ring, cut outward from the bore, runs CCW (climb: the bore wall material on the right)
    const firstRing = cuttingMoves(a.gm, stockBox.top).filter(m => Math.abs(m.z1 + 2) < 1e-3
      && arcPoints(m).every(([x, y]) => Math.abs(Math.hypot(x, y) - 27.35) < 0.05));
    expect(firstRing.length).toBeGreaterThan(0);
    expect(turnAround(firstRing, 0, 0)).toBeGreaterThan(0);
    const wasm = await loadManifold();
    const bore: Poly2[] = [[...Array(180)].map((_, i) => [29.55 * Math.cos(i * Math.PI / 90), 29.55 * Math.sin(i * Math.PI / 90)] as [number, number])];
    expect(solidPlunges(wasm, a.gm, 3.175, stockBox.top, bore)).toEqual([]);
    expect(solidPlunges(wasm, b.gm, 3.175, stockBox.top, bore)).toEqual([]);

    // nothing cut under the bayonet lugs or into the walls above the Z-10.2 floor
    const cut = sweptCutRegion(wasm, a.gm, 3.175, -0.05);
    const solidAbove = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const gouge = cut.intersect(solidAbove);
    const gougeArea = areaOf(gouge);
    deleteAll([cut, solidAbove, gouge]);
    expect(gougeArea).toBeLessThan(0.05);

    const mesh = await simulateStock(a.gm, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(5000);
    expect(mesh.issues ?? []).toEqual([]);

    // the recess under the lugs at a 40 % stepover with 0.1 mm stock and no depth: the offsets split
    // into four crescents between the lugs, so each level needs re-entries; FreeCAD retracts 19 vs 48 times
    const lugOp = pocketOp({faceIds: [29], stepdownMm: 2, stepoverPercent: 40, stockToLeaveMm: 0.1});
    const lugDown = runAndValidate(setup, stockBox, tool, expectOk(await generateNativePocket({op: lugOp, tool, setup, model})));
    const lugEvery = runAndValidate(setup, stockBox, tool,
      expectOk(await generateNativePocket({op: {...lugOp, keepToolDown: false}, tool, setup, model})));
    expect(lugDown.errors).toEqual([]);
    expect(lugEvery.errors).toEqual([]);
    const lugRDown = stockRetracts(lugDown.gm, stockBox.top);
    const lugREvery = stockRetracts(lugEvery.gm, stockBox.top);
    expect(lugRDown).toBeLessThanOrEqual(19);
    expect(lugREvery).toBeGreaterThan(2 * lugRDown);
    expect(solidPlunges(wasm, lugDown.gm, 3.175, stockBox.top, bore)).toEqual([]);
    const lugCut = sweptCutRegion(wasm, lugDown.gm, 3.175, -0.05);
    const lugSolid = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const lugGouge = lugCut.intersect(lugSolid);
    expect(areaOf(lugGouge)).toBeLessThan(0.05);
    deleteAll([lugCut, lugSolid, lugGouge]);
    // eslint-disable-next-line no-console
    console.log(`[Body.STEP pocket] keepToolDown: ${msDown.toFixed(0)} ms, ${down.moves} moves, ${down.cycleTime}, `
      + `${rDown} retract(s); keepToolDown false: ${msEvery.toFixed(0)} ms, ${every.moves} moves, ${every.cycleTime}, `
      + `${rEvery} retracts; removed ${mesh.removedVolume.toFixed(0)} mm³, gouge ${gougeArea.toFixed(4)} mm²; `
      + `40 % stepover: ${lugRDown} vs ${lugREvery} retracts`);
  });
});

function deleteAll(list: CrossSection[]) {
  for (const cs of list) cs.delete();
}
