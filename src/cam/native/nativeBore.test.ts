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
import {spawnSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, GCodeModel, Move, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox, StockMesh} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {boreArcFeedRate, generateNativeBore} from './nativeBore';
import {assembleNativeProgram, getWorkFaces, loadManifold, NativeOpSuccess, toWorkPoint} from './nativeCamCommon';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

function findFreeCad(): string | undefined {
  for (const p of [process.env.FREECAD_CMD, '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd']) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

type V3 = [number, number, number];
type P2 = [number, number];

/** Builds an `occt-import-js`-like mesh with shared vertices so B-rep edges (hole rims) are reconstructed. */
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

  /** Closes the current B-rep face and returns its 1-based ID. */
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
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  return a / 2;
}

/** Triangulated horizontal planar face (outer boundary minus holes) facing +Z (`up`) or -Z. */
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

/** Vertical cylinder wall segment [from, to) of a `segs`-gon; internal walls face the axis. */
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

function addDisk(b: SharedMeshBuilder, cx: number, cy: number, r: number, z: number, segs: number) {
  for (let i = 0; i < segs; i++) {
    const p0 = ringPt(cx, cy, r, i, segs), p1 = ringPt(cx, cy, r, i + 1, segs);
    b.tri([cx, cy, z], [p0[0], p0[1], z], [p1[0], p1[1], z]);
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

interface HoleSection {
  r: number
  zTop: number
  zBot: number
}

interface HoleDef {
  cx: number
  cy: number
  /** Coaxial sections from the top down (counterbores, necks, through/blind parts). */
  sections: HoleSection[]
  /** Split every wall into two half-cylinder faces (like many STEP exporters). */
  split?: boolean
  /** Solid round post rising from a blind hole's floor (radius, top Z). */
  post?: { r: number, zTop: number }
}

interface HoleIds {
  /** Wall face IDs per section. */
  walls: number[][]
  /** Horizontal ring face between sections k and k+1 (seat facing up or ceiling facing down). */
  steps: number[]
  floor?: number
  postWall?: number
}

/** `L × W × H` block (X/Y centred, Z in [-H, 0]) with vertical coaxial-section holes from the top face. */
function makeBlockWithHoles(
  wasm: ManifoldToplevel, L: number, W: number, H: number, holes: HoleDef[], segs = 64,
): { model: StepModel, top: number, bottom: number, sides: number[], holes: HoleIds[] } {
  const b = new SharedMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const rect: P2[] = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  addPlanarRegion(b, wasm, rect, holes.map(h => ring(h.cx, h.cy, h.sections[0].r, segs)), 0, true);
  const top = b.face();
  const through = holes.filter(h => h.sections[h.sections.length - 1].zBot <= -H + 1e-9);
  addPlanarRegion(b, wasm, rect, through.map(h => ring(h.cx, h.cy, h.sections[h.sections.length - 1].r, segs)), -H, false);
  const bottom = b.face();
  const sides = addBoxSides(b, hx, hy, -H, 0);

  const ids: HoleIds[] = [];
  for (const h of holes) {
    const hid: HoleIds = {walls: [], steps: []};
    h.sections.forEach((s, k) => {
      const walls: number[] = [];
      if (h.split) {
        addWall(b, h.cx, h.cy, s.r, s.zBot, s.zTop, segs, true, 0, segs / 2);
        walls.push(b.face());
        addWall(b, h.cx, h.cy, s.r, s.zBot, s.zTop, segs, true, segs / 2, segs);
        walls.push(b.face());
      } else {
        addWall(b, h.cx, h.cy, s.r, s.zBot, s.zTop, segs, true);
        walls.push(b.face());
      }
      hid.walls.push(walls);
      const next = h.sections[k + 1];
      if (next) {
        if (next.r < s.r) {
          addPlanarRegion(b, wasm, ring(h.cx, h.cy, s.r, segs), [ring(h.cx, h.cy, next.r, segs)], s.zBot, true);
        } else {
          addPlanarRegion(b, wasm, ring(h.cx, h.cy, next.r, segs), [ring(h.cx, h.cy, s.r, segs)], s.zBot, false);
        }
        hid.steps.push(b.face());
      } else if (s.zBot > -H + 1e-9) {
        if (h.post) {
          addPlanarRegion(b, wasm, ring(h.cx, h.cy, s.r, segs), [ring(h.cx, h.cy, h.post.r, segs)], s.zBot, true);
          hid.floor = b.face();
          addWall(b, h.cx, h.cy, h.post.r, s.zBot, h.post.zTop, segs, false);
          hid.postWall = b.face();
          addDisk(b, h.cx, h.cy, h.post.r, h.post.zTop, segs);
          b.face();
        } else {
          addDisk(b, h.cx, h.cy, s.r, s.zBot, segs);
          hid.floor = b.face();
        }
      }
    });
    ids.push(hid);
  }
  return {model: b.build('bore-block'), top, bottom, sides, holes: ids};
}

/** [E82] block: 80 × 40 × 20 with a Ø12 × 10 blind bore, a Ø20 through bore and a Ø6 × 10 hole. */
function makeE82Block(wasm: ManifoldToplevel, splitThrough = false) {
  const r = makeBlockWithHoles(wasm, 80, 40, 20, [
    {cx: -15, cy: 0, sections: [{r: 6, zTop: 0, zBot: -10}]},
    {cx: 15, cy: 0, sections: [{r: 10, zTop: 0, zBot: -20}], split: splitThrough},
    {cx: 0, cy: 12, sections: [{r: 3, zTop: 0, zBot: -10}]},
  ]);
  return {
    ...r,
    bore12: r.holes[0].walls[0],
    floor12: r.holes[0].floor!,
    bore20: r.holes[1].walls[0],
    bore6: r.holes[2].walls[0],
  };
}

/** Edge (as `[faceA, faceB]`) shared by both faces, e.g. a hole rim between the top face and its wall. */
function edgeBetween(model: StepModel, a: number, b: number): [number, number] {
  const e = model.edges.find(x => x.faceIds.includes(a) && x.faceIds.includes(b));
  if (!e) throw new Error(`no edge between faces ${a} and ${b}`);
  return [a, b];
}

/** 40 × 40 × 20 solid block whose top face is split by a Ø12 circle (no hole below it). */
function makeImprintedCircleBlock(wasm: ManifoldToplevel, segs = 64) {
  const b = new SharedMeshBuilder();
  const rect: P2[] = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
  addPlanarRegion(b, wasm, rect, [ring(0, 0, 6, segs)], 0, true);
  const outer = b.face();
  addDisk(b, 0, 0, 6, 0, segs);
  const disk = b.face();
  addPlanarRegion(b, wasm, rect, [], -20, false);
  b.face();
  addBoxSides(b, 20, 20, -20, 0);
  return {model: b.build('imprinted-circle'), outer, disk};
}

/** 40 × 40 block (Z -20..-5) with a Ø10 × 5 cylindrical boss on top (Z -5..0) at the centre. */
function makeBossBlock(wasm: ManifoldToplevel, segs = 64) {
  const b = new SharedMeshBuilder();
  const hx = 20, hy = 20;
  addPlanarRegion(b, wasm, [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]], [ring(0, 0, 5, segs)], -5, true);
  const shoulder = b.face();
  addPlanarRegion(b, wasm, [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]], [], -20, false);
  b.face();
  addBoxSides(b, hx, hy, -20, -5);
  addWall(b, 0, 0, 5, -5, 0, segs, false);
  const bossWall = b.face();
  addDisk(b, 0, 0, 5, 0, segs);
  const bossTop = b.face();
  return {model: b.build('boss-block'), shoulder, bossWall, bossTop};
}

// ------------------------------------------------------------------ Setup, op & verification helpers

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

function endmill(diameterMm = 6, type = 'FLAT', number = 1): CamGenerateToolPayload {
  return {
    number,
    name: `${diameterMm}mm ${type ? type.toLowerCase() : 'endmill'} 3FL`,
    type,
    diameterMm,
    fluteLengthMm: 25,
    shankDiameterMm: diameterMm,
    flutes: 3,
  };
}

function boreOp(over: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Bore',
    type: 'bore',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'inside',
    cutDirection: 'climb',
    spindleRpm: 12000,
    feedMmPerMin: 800,
    ...over,
  };
}

async function bore(
  model: StepModel, setup: CamGenerateSetupPayload, op: CamGenerateOpPayload, tool = endmill(),
): Promise<NativeOpSuccess> {
  const res = await generateNativeBore({op, tool, setup, model});
  if (!res.ok) throw new Error(res.error);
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

const arcMoves = (gm: GCodeModel): Move[] => gm.moves.filter(m => !!m.arc);
const helicalMoves = (gm: GCodeModel): Move[] => arcMoves(gm).filter(m => m.z1 < m.z0 - 1e-4);

/** Lines of `G0` moves going sideways or down below the stock top (straight-up retracts are fine). */
function rapidsIntoStock(gm: GCodeModel, top: number): number[] {
  return gm.moves
    .filter(m => m.kind == MoveKind.Rapid && Math.min(m.z0, m.z1) < top - 1e-6)
    .filter(m => Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6 || m.z1 < m.z0)
    .map(m => m.line);
}

/** Smallest radial distance from `(cx, cy)` of remaining-stock vertices within `rMax` and `[zLo, zHi]`. */
function stockWallRadius(mesh: StockMesh, cx: number, cy: number, rMax: number, zLo: number, zHi: number): number {
  const p = mesh.positions;
  let best = Infinity;
  for (let i = 0; i + 2 < p.length; i += 3) {
    if (p[i + 2] < zLo - 1e-3 || p[i + 2] > zHi + 1e-3) continue;
    const r = Math.hypot(p[i] - cx, p[i + 1] - cy);
    if (r < rMax && r < best) best = r;
  }
  return best;
}

interface ParsedMove {
  g: number
  x: number
  y: number
  z: number
  i?: number
  j?: number
  f?: number
}

/** Motion lines → absolute end positions (modal X/Y/Z), dropping moves that go nowhere. */
function parseMotion(lines: string[], start: [number, number, number] = [NaN, NaN, NaN]): ParsedMove[] {
  const out: ParsedMove[] = [];
  let [x, y, z] = start;
  for (const raw of lines) {
    const s = raw.trim();
    const gm = /^G0?([0123])\b/.exec(s);
    if (!gm) continue;
    const w: Record<string, number> = {};
    for (const m of s.matchAll(/([XYZIJF])(-?\d+(?:\.\d+)?)/g)) w[m[1]] = Number(m[2]);
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    const g = Number(gm[1]);
    const moved = !(Math.abs(nx - x) < 1e-9 && Math.abs(ny - y) < 1e-9 && Math.abs(nz - z) < 1e-9);
    if (moved || g >= 2) {
      out.push({g, x: nx, y: ny, z: nz, i: w.I, j: w.J, f: g == 0 ? undefined : w.F});
    }
    x = nx;
    y = ny;
    z = nz;
  }
  return out;
}

/** Same motion (G word, end point, arc centre offset, feed) up to the 3-decimal output resolution. */
function expectSameMotion(native: string[], freecad: string[]) {
  const norm = (m: ParsedMove) => [m.g, m.x, m.y, m.z, m.i, m.j, m.f]
    .map(v => (v == undefined ? null : Math.round(v * 1000) / 1000 + 0));
  expect(parseMotion(native).map(norm)).toEqual(parseMotion(freecad).map(norm));
}

// FreeCAD Path.Op.Helix output (scripts/touchnc_cam.py, FreeCAD 1.1, same [E82] block) for reference.
const FREECAD_BORE12_FINISH = `G0 Z5.000
G0 X-12.000 Y0.000
G0 Z3.000
G0 X-12.000 Y0.000
G1 Z0.000 F266.667
G3 X-18.000 Y0.000 Z-1.000 F400.562 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-2.000 F400.562 I3.000 J0.000
G3 X-18.000 Y0.000 Z-3.000 F400.562 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-4.000 F400.562 I3.000 J0.000
G3 X-18.000 Y0.000 Z-5.000 F400.562 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-6.000 F400.562 I3.000 J0.000
G3 X-18.000 Y0.000 Z-7.000 F400.562 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-8.000 F400.562 I3.000 J0.000
G3 X-18.000 Y0.000 Z-9.000 F400.562 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-10.000 F400.562 I3.000 J0.000
G3 X-18.000 Y0.000 Z-10.000 F400.000 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-10.000 F400.000 I3.000 J0.000
G0 Z3.000
G0 Z5.000`.split('\n');

const FREECAD_BORE12_EDGE_CONV_DEPTH5 = `G0 Z5.000
G0 X-12.000 Y0.000
G0 Z3.000
G0 X-12.000 Y0.000
G1 Z0.000 F266.667
G2 X-18.000 Y0.000 Z-1.250 F400.879 I-3.000 J-0.000
G2 X-12.000 Y0.000 Z-2.500 F400.879 I3.000 J0.000
G2 X-18.000 Y0.000 Z-3.750 F400.879 I-3.000 J-0.000
G2 X-12.000 Y0.000 Z-5.000 F400.879 I3.000 J0.000
G2 X-18.000 Y0.000 Z-5.000 F400.000 I-3.000 J-0.000
G2 X-12.000 Y0.000 Z-5.000 F400.000 I3.000 J0.000
G0 Z3.000
G0 Z5.000`.split('\n');

const FREECAD_BORE12_DEFAULT_PITCH = `G0 Z5.000
G0 X-12.000 Y0.000
G0 Z3.000
G1 Z0.000 F266.667
G3 X-18.000 Y0.000 Z-2.500 F403.503 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-5.000 F403.503 I3.000 J0.000
G3 X-18.000 Y0.000 Z-7.500 F403.503 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-10.000 F403.503 I3.000 J0.000
G3 X-18.000 Y0.000 Z-10.000 F400.000 I-3.000 J-0.000
G3 X-12.000 Y0.000 Z-10.000 F400.000 I3.000 J0.000
G0 Z3.000
G0 Z5.000`.split('\n');

function freecadBore20Through(): string[] {
  const out = ['G0 Z5.000', 'G0 X12.000 Y0.000', 'G0 Z3.000'];
  const passes: Array<[number, string, string]> = [[3, '402.245', '400.000'], [5, '501.581', '500.000'], [7, '561.134', '560.000']];
  passes.forEach(([r, fHelix, fFinish], k) => {
    if (k > 0) out.push(`G0 X${(15 - r).toFixed(3)} Y0.000`);
    out.push('G1 Z0.000 F266.667');
    for (let t = 1; t <= 10; t++) {
      const far = t % 2 == 1;
      out.push(`G3 X${(far ? 15 + r : 15 - r).toFixed(3)} Y0.000 Z${(-2 * t).toFixed(3)} F${fHelix} I${(far ? r : -r).toFixed(3)} J0.000`);
    }
    out.push(`G3 X${(15 + r).toFixed(3)} Y0.000 Z-20.000 F${fFinish} I${r.toFixed(3)} J0.000`);
    out.push(`G3 X${(15 - r).toFixed(3)} Y0.000 Z-20.000 F${fFinish} I${(-r).toFixed(3)} J0.000`);
    out.push('G0 Z3.000');
  });
  out.push('G0 Z5.000');
  return out;
}

let wasm: ManifoldToplevel;
beforeAll(async () => {
  wasm = await loadManifold();
});

// ------------------------------------------------------------------ Tests

describe('nativeBore ([R151], [E82])', () => {
  test('[R151] synthetic bore walls classify as vertical cylinders and the rims as circular edges', () => {
    const blk = makeE82Block(wasm);
    for (const fid of [...blk.bore12, ...blk.bore20, ...blk.bore6]) {
      const f = blk.model.faces[fid - 1];
      expect(f.surfaceType).toBe('cylindrical');
      expect(Math.abs(f.axis![2])).toBeGreaterThan(0.99);
    }
    expect(blk.model.faces[blk.bore12[0] - 1].radius!).toBeCloseTo(6, 3);
    const rim = blk.model.edges.find(e => e.faceIds.includes(blk.top) && e.faceIds.includes(blk.bore12[0]))!;
    expect(rim.kind).toBe('circular');
    expect(rim.radius!).toBeCloseTo(6, 3);
  });

  test('[E82] [R151] Ø12 × 10 blind bore: 6 mm flat helixes G3 at R3 with stepdown 2, 0 validator errors, stock sim removes the bore', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(6);
    const t0 = performance.now();
    const res = await bore(blk.model, setup, boreOp({faceIds: blk.bore12, stepdownMm: 2, stockToLeaveMm: 0}), tool);
    const ms = performance.now() - t0;

    expect(res.gcodeLines[0]).toBe('G0 Z5.000');
    expect(res.gcodeLines[res.gcodeLines.length - 1]).toBe('G0 Z5.000');
    expect(res.toolNumber).toBe(1);
    expect(res.spindleRpm).toBe(12000);
    expect(res.message).toBe('Helical bore 1 hole(s) (Ø12 mm), deepest Z-10.000');
    expect(res.moves).toBeGreaterThan(10);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    // Body only: no header, tool change, spindle or program end
    expect(res.gcodeLines.some(l => /^(M\d|T\d|\(STOCK)/.test(l))).toBe(false);

    const {gcode, gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const helix = helicalMoves(gm);
    expect(helix.length).toBe(10); // 5 turns of 2 mm as 180° halves
    expect(helix.every(m => m.arc!.sweep > 0 && Math.abs(m.arc!.r - 3) < 1e-3)).toBe(true);
    expect(arcMoves(gm).every(m => Math.abs(Math.abs(m.arc!.sweep) - Math.PI) < 1e-3)).toBe(true);
    expect(arcMoves(gm).every(m => Math.hypot(m.arc!.cx + 15, m.arc!.cy) < 1e-3)).toBe(true);
    // pitch per revolution <= stepdownMm
    for (let k = 0; k + 1 < helix.length; k += 2) {
      expect(helix[k].z0 - helix[k + 1].z1).toBeLessThanOrEqual(2 + 1e-6);
    }
    expect(Math.min(...gm.moves.filter(m => m.kind != MoveKind.Rapid).map(m => m.z1))).toBeCloseTo(-10, 3);
    // never a sideways or downward rapid below the stock top
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);
    expect(gcode).toMatch(/\nG3 X-18\.000 Y0\.000 Z-1\.000 I-3\.000 J0\.000 F400\.562\n/);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(1100); // π · 6² · 10 ≈ 1131 mm³
    expect(mesh.removedVolume).toBeLessThan(1160);
    expect(stockWallRadius(mesh, -15, 0, 8, -10, 0)).toBeCloseTo(6, 1);
    console.log(`[E82] native Ø12 bore: ${ms.toFixed(1)} ms, ${res.moves} moves, cycle ${res.cycleTime}`);
  });

  test('[E82] [R151] stockToLeaveMm = 0.5 leaves ≈ 0.5 mm on the Ø12 wall (single helix at R2.5)', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(6);
    const res = await bore(blk.model, setup, boreOp({faceIds: blk.bore12, stepdownMm: 2, stockToLeaveMm: 0.5}), tool);
    expect(res.message).toBe('Helical bore 1 hole(s) (Ø12 mm), deepest Z-10.000, 0.5 mm wall stock');
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const arcs = arcMoves(gm);
    expect(arcs.length).toBe(12);
    expect(arcs.every(m => Math.abs(m.arc!.r - 2.5) < 1e-3)).toBe(true);
    // swept wall = helix radius + tool radius = 5.5 → 0.5 mm left on the R6 wall
    const maxCutR = Math.max(...arcs.map(m => Math.hypot(m.arc!.cx + 15, m.arc!.cy) + m.arc!.r)) + 3;
    expect(6 - maxCutR).toBeCloseTo(0.5, 3);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const wallR = stockWallRadius(mesh, -15, 0, 8, -10, 0);
    expect(6 - wallR).toBeGreaterThan(0.47);
    expect(6 - wallR).toBeLessThan(0.53);
  });

  test('[E82] [R151] Ø20 through bore, stepover 50%: concentric inner-to-outer passes R3 → R5 → R7 clear centre and wall', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(6);
    const res = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, stepdownMm: 4, stepoverPercent: 50}), tool);
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const arcs = arcMoves(gm);
    // passes in order, each from the top down to the through depth with its own finishing circle
    const radiiInOrder: number[] = [];
    for (const m of arcs) {
      const r = Math.round(m.arc!.r * 1000) / 1000;
      if (radiiInOrder[radiiInOrder.length - 1] !== r) radiiInOrder.push(r);
    }
    expect(radiiInOrder).toEqual([3, 5, 7]);
    expect(arcs.every(m => m.arc!.sweep > 0 && Math.hypot(m.arc!.cx - 15, m.arc!.cy) < 1e-3)).toBe(true);
    // centre cleared (first pass radius <= tool radius), no ring left between passes (gap <= tool
    // diameter) and the wall reached exactly (7 + 3 = 10)
    expect(Math.min(...arcs.map(m => m.arc!.r))).toBeLessThanOrEqual(3 + 1e-6);
    for (let k = 1; k < radiiInOrder.length; k++) expect(radiiInOrder[k] - radiiInOrder[k - 1]).toBeLessThanOrEqual(6);
    expect(Math.max(...arcs.map(m => m.arc!.r)) + 3).toBeCloseTo(10, 3);
    expect(Math.min(...gm.moves.filter(m => m.kind != MoveKind.Rapid).map(m => m.z1))).toBeCloseTo(-20, 3);
    // retract straight up between passes (RetractFromWall = false), sideways rapids only above the stock
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);
    const retracts = gm.moves.filter(m => m.kind == MoveKind.Rapid && m.z0 < stockBox.top - 1e-6);
    expect(retracts.length).toBe(3);
    expect(retracts.every(m => m.z1 == stockBox.top + 3 && m.x1 == m.x0 && m.y1 == m.y0)).toBe(true);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(6150); // π · 10² · 20 ≈ 6283 mm³
    expect(mesh.removedVolume).toBeLessThan(6400);
    expect(stockWallRadius(mesh, 15, 0, 12, -20, 0)).toBeCloseTo(10, 1);
  });

  test('[R151] reproduces FreeCAD Path.Op.Helix moves, depths and override feeds exactly', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup} = setupFor(blk.model);
    const fin = await bore(blk.model, setup, boreOp({faceIds: blk.bore12, stepdownMm: 2, stockToLeaveMm: 0}));
    expectSameMotion(fin.gcodeLines, FREECAD_BORE12_FINISH);

    const rim = edgeBetween(blk.model, blk.top, blk.bore12[0]);
    const edge = await bore(blk.model, setup, boreOp({edgeFaces: [rim], depthMm: 5, stepdownMm: 2.5, cutDirection: 'conventional'}));
    expectSameMotion(edge.gcodeLines, FREECAD_BORE12_EDGE_CONV_DEPTH5);

    // no stepdownMm: HelixMaxPitch defaults to the tool diameter (6 mm → 2 turns of 5 mm)
    const dflt = await bore(blk.model, setup, boreOp({faceIds: blk.bore12}));
    expectSameMotion(dflt.gcodeLines, FREECAD_BORE12_DEFAULT_PITCH);

    const wide = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, stepdownMm: 4, stepoverPercent: 50}));
    expectSameMotion(wide.gcodeLines, freecadBore20Through());

    // blind-bore floor face alone bores the same hole (stepdown 3 → 4 turns of 2.5 mm)
    const floor = await bore(blk.model, setup, boreOp({faceIds: [blk.floor12], stepdownMm: 3}));
    const helix = parseMotion(floor.gcodeLines).filter(m => m.g == 3);
    expect(helix.map(m => m.z)).toEqual([-1.25, -2.5, -3.75, -5, -6.25, -7.5, -8.75, -10, -10, -10]);
    expect(helix[0].f).toBeCloseTo(400.879, 3);

    // the override formula itself (circular-toolpath feed correction like FreeCAD's overrideArcFeed)
    expect(boreArcFeedRate(3, 6, 1, 800, 800 / 3)).toBeCloseTo(400.562, 3);
    expect(boreArcFeedRate(7, 6, 2, 800, 800 / 3)).toBeCloseTo(561.134, 3);
    expect(boreArcFeedRate(5, 6, 0, 800, 800 / 3)).toBeCloseTo(500, 6);
  });

  test('[R151] climb cuts CCW G3 and conventional cuts CW G2 inside the hole', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(6);
    const climb = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, stepdownMm: 5, cutDirection: 'climb'}), tool);
    const conv = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, stepdownMm: 5, cutDirection: 'conventional'}), tool);
    const arcsOf = (r: NativeOpSuccess) => r.gcodeLines.filter(l => /^G[23]\b/.test(l));
    expect(arcsOf(climb).length).toBeGreaterThan(0);
    expect(arcsOf(climb).every(l => l.startsWith('G3 '))).toBe(true);
    expect(arcsOf(conv).length).toBe(arcsOf(climb).length);
    expect(arcsOf(conv).every(l => l.startsWith('G2 '))).toBe(true);
    for (const r of [climb, conv]) {
      const {gm, errors} = runAndValidate(setup, stockBox, tool, r);
      expect(errors).toEqual([]);
      expect(gm.badArcs).toEqual([]);
      const sweeps = arcMoves(gm).map(m => Math.sign(m.arc!.sweep));
      expect(new Set(sweeps).size).toBe(1);
      expect(sweeps[0]).toBe(r === climb ? 1 : -1);
    }
  });

  test('[R151] multiple holes of different depths group top-down (shallow before deep, upper start before lower)', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(6);
    const res = await bore(blk.model, setup, boreOp({faceIds: [...blk.bore20, ...blk.bore12], stepdownMm: 4, stepoverPercent: 50}), tool);
    expect(res.message).toBe('Helical bore 2 hole(s) (Ø12–Ø20 mm), deepest Z-20.000');
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const arcs = arcMoves(gm);
    const firstDeep = arcs.findIndex(m => Math.abs(m.arc!.cx - 15) < 1e-3);
    expect(firstDeep).toBeGreaterThan(0);
    expect(arcs.slice(0, firstDeep).every(m => Math.abs(m.arc!.cx + 15) < 1e-3 && m.z1 >= -10 - 1e-6)).toBe(true);
    expect(arcs.slice(firstDeep).every(m => Math.abs(m.arc!.cx - 15) < 1e-3)).toBe(true);
    // rapids between the holes stay above the stock
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(1100 + 6150);
    expect(mesh.removedVolume).toBeLessThan(1160 + 6400);

    // counterbore Ø20 × 5 over a Ø10 through hole: seat group (Z0 → -5) before the lower hole (Z-5 → -20)
    const cb = makeBlockWithHoles(wasm, 60, 40, 20, [
      {cx: 0, cy: 0, sections: [{r: 10, zTop: 0, zBot: -5}, {r: 5, zTop: -5, zBot: -20}]},
      {cx: 20, cy: 8, sections: [{r: 5, zTop: 0, zBot: -20}]},
    ]);
    const {payload: cbSetup, stockBox: cbStock} = setupFor(cb.model);
    const cbTool = endmill(4);
    const cbRes = await bore(cb.model, cbSetup, boreOp({
      faceIds: [...cb.holes[0].walls[1], ...cb.holes[1].walls[0], ...cb.holes[0].walls[0]], stepdownMm: 2,
    }), cbTool);
    const cbRun = runAndValidate(cbSetup, cbStock, cbTool, cbRes);
    expect(cbRun.errors).toEqual([]);
    expect(cbRun.gm.badArcs).toEqual([]);
    const cbHelix = helicalMoves(cbRun.gm);
    // order of first helix per hole: counterbore (start Z0, final Z-5), Ø10 at X20 (Z0 → -20), Ø10 under the seat (Z-5 → -20)
    const firstOf = (pred: (m: Move) => boolean) => cbHelix.findIndex(pred);
    const iCb = firstOf(m => Math.abs(m.arc!.cx) < 1e-3 && m.z0 > -5 + 1e-6);
    const iSide = firstOf(m => Math.abs(m.arc!.cx - 20) < 1e-3);
    const iUnder = firstOf(m => Math.abs(m.arc!.cx) < 1e-3 && m.z0 <= -5 + 1e-6);
    expect(iCb).toBe(0);
    expect(iSide).toBeGreaterThan(iCb);
    expect(iUnder).toBeGreaterThan(iSide);
    expect(cbHelix[iUnder].z0).toBeCloseTo(-5, 3); // the lower hole starts at the seat
    expect(cbRes.message).toBe('Helical bore 3 hole(s) (Ø10–Ø20 mm), deepest Z-20.000');
  });

  test('[R151] blind-bore floor faces, hole-rim edges and split half-cylinders resolve to the same hole', async () => {
    const blk = makeE82Block(wasm, true);
    const {payload: setup} = setupFor(blk.model);
    expect(blk.bore20.length).toBe(2);
    const wallOnly = await bore(blk.model, setup, boreOp({faceIds: [blk.bore20[0]], stepdownMm: 4, stepoverPercent: 50}));
    const both = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, stepdownMm: 4, stepoverPercent: 50}));
    const rim = await bore(blk.model, setup, boreOp({edgeFaces: [edgeBetween(blk.model, blk.top, blk.bore20[1])], stepdownMm: 4, stepoverPercent: 50}));
    expect(both.message).toBe('Helical bore 1 hole(s) (Ø20 mm), deepest Z-20.000');
    expect(wallOnly.gcodeLines).toEqual(both.gcodeLines);
    expect(rim.gcodeLines).toEqual(both.gcodeLines);

    const viaWall = await bore(blk.model, setup, boreOp({faceIds: blk.bore12, stepdownMm: 2}));
    const viaFloor = await bore(blk.model, setup, boreOp({faceIds: [blk.floor12], stepdownMm: 2}));
    const viaWallAndFloor = await bore(blk.model, setup, boreOp({faceIds: [blk.floor12, ...blk.bore12], stepdownMm: 2}));
    expect(viaFloor.gcodeLines).toEqual(viaWall.gcodeLines);
    expect(viaWallAndFloor.gcodeLines).toEqual(viaWall.gcodeLines);
  });

  test('[E82] [R151] a Ø10 endmill on the Ø6 hole, a DRILL tool and other non-endmills are refused', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup} = setupFor(blk.model);
    const big = await generateNativeBore({op: boreOp({faceIds: blk.bore6}), tool: endmill(10), setup, model: blk.model});
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error).toBe('Tool Ø10 mm is too large for Ø6.0 mm bore at (0.00, 12.00).');
    const equal = await generateNativeBore({op: boreOp({faceIds: blk.bore6}), tool: endmill(6), setup, model: blk.model});
    expect(equal.ok).toBe(false);
    if (!equal.ok) expect(equal.error).toContain('Tool Ø6 mm is too large for Ø6.0 mm bore');
    const leave = await generateNativeBore({op: boreOp({faceIds: blk.bore12, stockToLeaveMm: 3}), tool: endmill(6), setup, model: blk.model});
    expect(leave.ok).toBe(false);
    if (!leave.ok) expect(leave.error).toBe('Tool Ø6 mm with 3 mm stock to leave does not fit inside Ø12.0 mm bore at (-15.00, 0.00).');

    for (const bad of ['DRILL', 'WOODRUFF', 'V', 'CHAMFER', 'SPOT_DRILL', 'COUNTER', 'CENTER', 'THREAD_MILL', 'TAP', 'FACE', 'REAMER']) {
      const r = await generateNativeBore({op: boreOp({faceIds: blk.bore12}), tool: endmill(6, bad), setup, model: blk.model});
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^Bore needs a flat, bull-nose or ball endmill; T1 \(.*\) is /);
    }
    for (const good of ['FLAT', 'BULL', 'BALL', '', 'flat']) {
      const r = await generateNativeBore({op: boreOp({faceIds: blk.bore12, stepdownMm: 2}), tool: endmill(6, good), setup, model: blk.model});
      expect(r.ok).toBe(true);
    }
    const noDia = await generateNativeBore({op: boreOp({faceIds: blk.bore12}), tool: {...endmill(6), diameterMm: 0}, setup, model: blk.model});
    expect(noDia.ok).toBe(false);
  });

  test('[R151] a tool within 0.02 mm of the bore diameter pecks straight down (FreeCAD zero-radius mode) instead of degenerate arcs', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model);
    const tool = endmill(5.99);
    const res = await bore(blk.model, setup, boreOp({faceIds: blk.bore6, stepdownMm: 4}), tool);
    expect(res.gcodeLines.some(l => /^G[23]\b/.test(l))).toBe(false);
    const feeds = parseMotion(res.gcodeLines).filter(m => m.g == 1);
    expect(feeds.map(m => m.z)).toEqual([-4, -8, -10]);
    expect(feeds.every(m => Math.hypot(m.x, m.y - 12) < 0.01)).toBe(true);
    const {errors, gm} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);
  });

  test('[R151] refuses external bosses, non-circular faces and edges, and missing targets', async () => {
    const boss = makeBossBlock(wasm);
    const {payload: bossSetup} = setupFor(boss.model);
    const run = (model: StepModel, setup: CamGenerateSetupPayload, op: Partial<CamGenerateOpPayload>, d = 6) =>
      generateNativeBore({op: boreOp(op), tool: endmill(d), setup, model});
    const errorOf = async (p: ReturnType<typeof run>) => {
      const r = await p;
      expect(r.ok).toBe(false);
      return r.ok ? '' : r.error;
    };

    expect(await errorOf(run(boss.model, bossSetup, {faceIds: [boss.bossWall]}, 3)))
      .toBe(`Face #${boss.bossWall} is an external cylinder (boss), not an internal bore.`);
    expect(await errorOf(run(boss.model, bossSetup, {edgeFaces: [edgeBetween(boss.model, boss.bossTop, boss.bossWall)]}, 3)))
      .toBe('Circular edge at (0.00, 0.00) belongs to an external boss, not an internal bore.');
    expect(await errorOf(run(boss.model, bossSetup, {edgeFaces: [edgeBetween(boss.model, boss.shoulder, boss.bossWall)]}, 3)))
      .toBe('Circular edge at (0.00, 0.00) belongs to an external boss, not an internal bore.');
    expect(await errorOf(run(boss.model, bossSetup, {faceIds: [boss.bossTop]}, 3)))
      .toBe(`Face #${boss.bossTop} is not a circular bore floor (no vertical cylindrical bore wall rises from it).`);

    const blk = makeE82Block(wasm);
    const {payload: setup} = setupFor(blk.model);
    expect(await errorOf(run(blk.model, setup, {faceIds: [blk.sides[0]]})))
      .toBe(`Face #${blk.sides[0]} is not a vertical cylindrical bore face.`);
    expect(await errorOf(run(blk.model, setup, {faceIds: [blk.top]})))
      .toBe(`Face #${blk.top} is not a circular bore floor (no vertical cylindrical bore wall rises from it).`);
    expect(await errorOf(run(blk.model, setup, {edgeFaces: [edgeBetween(blk.model, blk.top, blk.sides[0])]})))
      .toBe('Edge at Z0.000 is not a horizontal circular hole rim.');
    expect(await errorOf(run(blk.model, setup, {})))
      .toBe('Bore operation requires target cylindrical bore face(s) or circular hole edge(s).');
    expect(await errorOf(run(blk.model, setup, {faceIds: [9999]})))
      .toBe('Bore operation requires target cylindrical bore face(s) or circular hole edge(s).');
  });

  test('[R151] depthMm overrides the depth from the hole top; stock above the model top starts the helix at the stock top', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model, {stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 2, marginBottomMm: 0}});
    expect(stockBox.top).toBeCloseTo(0, 6);
    expect(setup.workModelBounds.max[2]).toBeCloseTo(-2, 6);
    const tool = endmill(6);
    const res = await bore(blk.model, setup, boreOp({faceIds: blk.bore12, stepdownMm: 2}), tool);
    const helix = parseMotion(res.gcodeLines).filter(m => m.g == 3);
    // helix from the stock top (Z0) to the bore floor (model top -2 - 10)
    expect(parseMotion(res.gcodeLines).find(m => m.g == 1)!.z).toBeCloseTo(0, 6);
    expect(helix[helix.length - 1].z).toBeCloseTo(-12, 6);
    expect(helix.length).toBe(14); // ceil(12 / 2) = 6 turns + finishing circle

    const deep = await bore(blk.model, setup, boreOp({faceIds: blk.bore20, depthMm: 7, stepdownMm: 2}), tool);
    expect(Math.min(...parseMotion(deep.gcodeLines).map(m => m.z))).toBeCloseTo(-9, 6); // hole top -2, depth 7
    const {errors, gm} = runAndValidate(setup, stockBox, tool, deep);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
  });

  test('[R151] work transform: a rotated setup bores the holes at their work coordinates', async () => {
    const blk = makeE82Block(wasm);
    const {payload: setup, stockBox} = setupFor(blk.model, {rotationDeg: 90});
    const tool = endmill(6);
    const res = await bore(blk.model, setup, boreOp({faceIds: [...blk.bore12, ...blk.bore20], stepdownMm: 5}), tool);
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const c12 = toWorkPoint([-15, 0, 0], setup), c20 = toWorkPoint([15, 0, 0], setup);
    const centres = arcMoves(gm).map(m => [m.arc!.cx, m.arc!.cy]);
    expect(centres.every(([x, y]) => Math.hypot(x - c12[0], y - c12[1]) < 1e-3 || Math.hypot(x - c20[0], y - c20[1]) < 1e-3)).toBe(true);
    expect(centres.some(([x, y]) => Math.hypot(x - c12[0], y - c12[1]) < 1e-3)).toBe(true);
    expect(centres.some(([x, y]) => Math.hypot(x - c20[0], y - c20[1]) < 1e-3)).toBe(true);
    const cyl = getWorkFaces(blk.model, setup)[blk.bore12[0] - 1];
    expect(Math.abs(cyl.axis![2])).toBeGreaterThan(0.99);
  });

  test('[R151] refuses a bore whose circle is covered by part material above its top (neck over a wider bore)', async () => {
    const neck = makeBlockWithHoles(wasm, 60, 40, 20, [
      {cx: 0, cy: 0, sections: [{r: 5, zTop: 0, zBot: -5}, {r: 10, zTop: -5, zBot: -20}]},
    ]);
    const {payload: setup} = setupFor(neck.model);
    const res = await generateNativeBore({op: boreOp({faceIds: neck.holes[0].walls[1], stepdownMm: 2}), tool: endmill(6), setup, model: neck.model});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('Bore at (0.00, 0.00) is covered by part material above its top (Z-5.000): the tool cannot reach it from above.');
    // the neck itself bores fine
    const top = await generateNativeBore({op: boreOp({faceIds: neck.holes[0].walls[0], stepdownMm: 2}), tool: endmill(6), setup, model: neck.model});
    expect(top.ok).toBe(true);
  });

  test('[R151] refuses part material inside the bore circle (post on the floor, imprinted circle) but honours depthMm past a blind floor', async () => {
    const post = makeBlockWithHoles(wasm, 60, 40, 20, [
      {cx: 0, cy: 0, sections: [{r: 10, zTop: 0, zBot: -10}], post: {r: 2, zTop: -4}},
    ]);
    const {payload: setup} = setupFor(post.model);
    const viaWall = await generateNativeBore({op: boreOp({faceIds: post.holes[0].walls[0], stepdownMm: 2}), tool: endmill(4), setup, model: post.model});
    expect(viaWall.ok).toBe(false);
    if (!viaWall.ok) {
      expect(viaWall.error).toBe('Bore at (0.00, 0.00) has part material inside its Ø20.0 mm circle between Z-10.000 and Z0.000 ' +
        '(not an open round hole there); select the wall of a plain hole.');
    }
    const postWall = await generateNativeBore({op: boreOp({faceIds: [post.holes[0].postWall!]}), tool: endmill(4), setup, model: post.model});
    expect(postWall.ok).toBe(false);
    if (!postWall.ok) expect(postWall.error).toBe(`Face #${post.holes[0].postWall} is an external cylinder (boss), not an internal bore.`);

    const imp = makeImprintedCircleBlock(wasm);
    const {payload: impSetup} = setupFor(imp.model);
    const rim = edgeBetween(imp.model, imp.outer, imp.disk);
    const noDepth = await generateNativeBore({op: boreOp({edgeFaces: [rim]}), tool: endmill(6), setup: impSetup, model: imp.model});
    expect(noDepth.ok).toBe(false);
    if (!noDepth.ok) expect(noDepth.error).toBe('Circular edge at (0.00, 0.00) has no cylindrical wall; specify depthMm.');
    const withDepth = await generateNativeBore({op: boreOp({edgeFaces: [rim], depthMm: 5}), tool: endmill(6), setup: impSetup, model: imp.model});
    expect(withDepth.ok).toBe(false);
    if (!withDepth.ok) expect(withDepth.error).toMatch(/^Bore at \(0\.00, 0\.00\) has part material inside its Ø12\.0 mm circle between Z-5\.000 and Z0\.000/);

    // like FreeCAD, an explicit depthMm may go past the modelled blind floor (the floor is not checked)
    const blk = makeE82Block(wasm);
    const {payload: blkSetup, stockBox} = setupFor(blk.model);
    const deeper = await bore(blk.model, blkSetup, boreOp({faceIds: blk.bore12, depthMm: 12, stepdownMm: 3}));
    expect(Math.min(...parseMotion(deeper.gcodeLines).map(m => m.z))).toBeCloseTo(-12, 6);
    expect(runAndValidate(blkSetup, stockBox, endmill(6), deeper).errors).toEqual([]);
  });

  const bodyStep = path.resolve(__dirname, '../../../models/Body.STEP');
  (fs.existsSync(bodyStep) ? test : test.skip)('[R151] Body.STEP Setup 1 (-Y up): through bore halves bore as one hole; lug ring, bayonet groove and outer wall are refused', async () => {
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(new Uint8Array(fs.readFileSync(bodyStep)), {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const {payload: setup, stockBox} = setupFor(model, {up: {kind: 'axis', axis: '-Y'}});
    const work = getWorkFaces(model, setup);
    const cyl = (r: number, zMin: number, zMax: number) => work.filter(f => f.surfaceType == 'cylindrical' && Math.abs(f.axis![2]) > 0.95
      && Math.abs(f.radius! - r) < 0.05 && Math.abs(f.bounds.min[2] - zMin) < 0.05 && Math.abs(f.bounds.max[2] - zMax) < 0.05).map(f => f.id);
    const throughBore = cyl(29.55, -27, -14);
    const lugRingWall = cyl(38.4, -10.2, 0);
    const groove = cyl(7.66, -10.2, -5);
    const outer = cyl(42.4, -27, 0);
    expect(throughBore.length).toBe(2);
    expect(lugRingWall.length).toBeGreaterThan(0);
    expect(groove.length).toBeGreaterThan(0);
    expect(outer.length).toBeGreaterThan(0);

    const tool = endmill(6.35);
    const t0 = performance.now();
    const res = await bore(model, setup, boreOp({faceIds: [throughBore[0]], stepdownMm: 1.5, stepoverPercent: 40}), tool);
    const ms = performance.now() - t0;
    expect(res.message).toBe('Helical bore 1 hole(s) (Ø59.1 mm), deepest Z-27.000');
    const both = await bore(model, setup, boreOp({faceIds: throughBore, stepdownMm: 1.5, stepoverPercent: 40}), tool);
    expect(both.gcodeLines).toEqual(res.gcodeLines);
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const arcs = arcMoves(gm);
    expect(Math.max(...arcs.map(m => m.arc!.r)) + 3.175).toBeCloseTo(29.55, 2);
    expect(Math.min(...arcs.map(m => m.arc!.r))).toBeCloseTo(3.175, 3);
    expect(rapidsIntoStock(gm, stockBox.top)).toEqual([]);
    console.log(`[R151] native Body.STEP Ø59.1 bore: ${ms.toFixed(1)} ms, ${res.moves} moves, cycle ${res.cycleTime}`);

    const errorOf = async (faceIds: number[]) => {
      const r = await generateNativeBore({op: boreOp({faceIds, stepdownMm: 2}), tool, setup, model});
      return r.ok ? '' : r.error;
    };
    expect(await errorOf(lugRingWall.slice(0, 1))).toMatch(/has part material inside its Ø76\.8 mm circle/);
    expect(await errorOf(groove.slice(0, 1))).toMatch(/is covered by part material above its top \(Z-5\.000\)/);
    expect(await errorOf(outer.slice(0, 1))).toMatch(/is an external cylinder \(boss\), not an internal bore\.$/);
  });

  const freecad = findFreeCad();
  (freecad ? test : test.skip)('[E82] [R151] matches scripts/touchnc_cam.py (FreeCAD Path.Op.Helix) on a real STEP for 8 bore ops', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-native-bore-'));
    try {
      const stepPath = path.join(td, 'bore-block.step');
      const mk = path.join(td, 'mk.py');
      fs.writeFileSync(mk, [
        'import Part',
        'from FreeCAD import Vector as V',
        'box = Part.makeBox(80, 40, 20, V(-40, -20, -20))',
        'h12 = Part.makeCylinder(6.0, 10.0, V(-15, 0, -10))',
        'h20 = Part.makeCylinder(10.0, 24.0, V(15, 0, -22))',
        'h6 = Part.makeCylinder(3.0, 10.0, V(0, 12, -10))',
        `box.cut(h12).cut(h20).cut(h6).removeSplitter().exportStep(${JSON.stringify(stepPath)})`,
      ].join('\n'));
      expect(spawnSync(freecad!, [mk], {timeout: 60_000}).status).toBe(0);
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(new Uint8Array(fs.readFileSync(stepPath)), {linearUnit: 'millimeter'}), 'bore-block.step', 'local');
      const cyl = (cx: number, cy: number, r: number) => model.faces.filter(f => f.surfaceType == 'cylindrical'
        && Math.abs(f.radius! - r) < 0.05 && Math.hypot(f.center![0] - cx, f.center![1] - cy) < 0.05).map(f => f.id);
      const bore12 = cyl(-15, 0, 6), bore20 = cyl(15, 0, 10);
      const top = model.faces.find(f => f.planar && f.normal![2] > 0.99 && Math.abs(f.bounds.max[2]) < 1e-3)!.id;
      const floor12 = model.faces.find(f => f.planar && f.normal![2] > 0.99 && Math.abs(f.bounds.max[2] + 10) < 1e-3
        && Math.abs(f.centroid[0] + 15) < 0.1)!.id;
      expect(bore12.length).toBeGreaterThan(0);
      expect(bore20.length).toBeGreaterThan(0);

      const {payload: setup, stockBox} = setupFor(model);
      const tool = endmill(6);
      const ops: CamGenerateOpPayload[] = [
        boreOp({id: 1, name: 'Bore12 finish', faceIds: bore12, stepdownMm: 2, stockToLeaveMm: 0}),
        boreOp({id: 2, name: 'Bore12 rough', faceIds: bore12, stepdownMm: 2, stockToLeaveMm: 0.5}),
        boreOp({id: 3, name: 'Bore12 edge conv', edgeFaces: [[top, bore12[0]]], depthMm: 5, stepdownMm: 2.5, cutDirection: 'conventional'}),
        boreOp({id: 4, name: 'Bore20 through', faceIds: bore20, stepdownMm: 4, stepoverPercent: 50}),
        boreOp({id: 5, name: 'Bore both', faceIds: [...bore12, ...bore20], stepdownMm: 4, stepoverPercent: 50}),
        boreOp({id: 6, name: 'Bore12 default pitch', faceIds: bore12}),
        boreOp({id: 7, name: 'Bore12 floor', faceIds: [floor12], stepdownMm: 3}),
        boreOp({id: 8, name: 'Bore20 conv 30pct', faceIds: bore20, stepdownMm: 6, stepoverPercent: 30, cutDirection: 'conventional', feedMmPerMin: 1200}),
      ];
      const inPath = path.join(td, 'in.json'), outPath = path.join(td, 'out.json');
      fs.writeFileSync(inPath, JSON.stringify({step: stepPath, setup, tools: [tool], operations: ops}));
      const t0 = performance.now();
      const run = spawnSync(freecad!, [path.join(__dirname, '../../../scripts/touchnc_cam.py')], {
        env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
        timeout: 120_000,
      });
      const fcMs = performance.now() - t0;
      expect(run.status).toBe(0);
      const fc = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(fc.ok).toBe(true);
      const fcLines: string[] = fc.gcode.split('\n').map((l: string) => l.trim());
      const starts = ops.map(o => fcLines.indexOf(`(${o.name})`));
      expect(starts.every(i => i >= 0)).toBe(true);

      let nativeMs = 0;
      for (let k = 0; k < ops.length; k++) {
        const end = k + 1 < ops.length ? starts[k + 1] : fcLines.findIndex((l, i) => i > starts[k] && l.startsWith('G90 G0 Z'));
        const t1 = performance.now();
        const res = await bore(model, setup, ops[k], tool);
        nativeMs += performance.now() - t1;
        expectSameMotion(res.gcodeLines, fcLines.slice(starts[k] + 1, end));
        expect(res.message).toBe(fc.operations[k].message);
        const {errors, gm} = runAndValidate(setup, stockBox, tool, res);
        expect(errors).toEqual([]);
        expect(gm.badArcs).toEqual([]);
      }
      console.log(`[E82] native bore x${ops.length}: ${nativeMs.toFixed(1)} ms vs FreeCAD touchnc_cam.py ${fcMs.toFixed(0)} ms`);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 180_000);
});
