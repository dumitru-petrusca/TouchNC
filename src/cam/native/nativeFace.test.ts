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
import {buildModel, GCodeModel, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox, StockMesh} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {faceZLevels, generateNativeFace} from './nativeFace';
import {
  assembleNativeProgram, crossSectionFromPolys, loadManifold, NativeOpResult, NativeOpSuccess, sliceWorkMeshAtZ,
  unionCrossSections,
} from './nativeCamCommon';

type V3 = [number, number, number];

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[V3, V3, V3]>): number {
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

  addQuadFace(a: V3, b: V3, c: V3, d: V3): number {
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

/** Box `[x0, x1] × [y0, y1] × [z0, z1]` side walls (outward normals). */
function addBoxSides(b: BrepMeshBuilder, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): number[] {
  return [
    b.addQuadFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]),
    b.addQuadFace([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]),
    b.addQuadFace([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]),
    b.addQuadFace([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]),
  ];
}

/** `L × W × H` block centred in XY, Z in [-H, 0]. */
function makeBoxModel(L: number, W: number, H: number) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const topFaceId = b.addQuadFace([-hx, -hy, 0], [hx, -hy, 0], [hx, hy, 0], [-hx, hy, 0]);
  const bottomFaceId = b.addQuadFace([-hx, hy, -H], [hx, hy, -H], [hx, -hy, -H], [-hx, -hy, -H]);
  const sideFaceIds = addBoxSides(b, -hx, hx, -hy, hy, -H, 0);
  return {model: b.build('box'), topFaceId, bottomFaceId, sideFaceIds};
}

/** 60 × 40 × 10 mm base (Z -20..-10) with a raised 20 × 20 × 10 mm centre boss (Z -10..0). */
function makeSteppedModel() {
  const b = new BrepMeshBuilder();
  const hx = 30, hy = 20, bx = 10, by = 10, zb = -20, zs = -10, zt = 0;
  b.addQuadFace([-hx, hy, zb], [hx, hy, zb], [hx, -hy, zb], [-hx, -hy, zb]);
  addBoxSides(b, -hx, hx, -hy, hy, zb, zs);
  const shelfFaceId = b.addFace([
    [[-hx, -hy, zs], [hx, -hy, zs], [bx, -by, zs]], [[-hx, -hy, zs], [bx, -by, zs], [-bx, -by, zs]],
    [[hx, -hy, zs], [hx, hy, zs], [bx, by, zs]], [[hx, -hy, zs], [bx, by, zs], [bx, -by, zs]],
    [[hx, hy, zs], [-hx, hy, zs], [-bx, by, zs]], [[hx, hy, zs], [-bx, by, zs], [bx, by, zs]],
    [[-hx, hy, zs], [-hx, -hy, zs], [-bx, -by, zs]], [[-hx, hy, zs], [-bx, -by, zs], [-bx, by, zs]],
  ]);
  const bossWallIds = addBoxSides(b, -bx, bx, -by, by, zs, zt);
  const bossTopFaceId = b.addQuadFace([-bx, -by, zt], [bx, -by, zt], [bx, by, zt], [-bx, by, zt]);
  return {model: b.build('stepped'), shelfFaceId, bossTopFaceId, bossWallIds};
}

/** U-shaped 60 × 40 × 10 mm prism: a 20 mm wide, 25 mm deep slot open towards +Y, Z in [-10, 0]. */
function makeUModel() {
  const b = new BrepMeshBuilder();
  const H = 10;
  const quad = (x0: number, y0: number, x1: number, y1: number, z: number, up: boolean): Array<[V3, V3, V3]> => up
    ? [[[x0, y0, z], [x1, y0, z], [x1, y1, z]], [[x0, y0, z], [x1, y1, z], [x0, y1, z]]]
    : [[[x0, y0, z], [x1, y1, z], [x1, y0, z]], [[x0, y0, z], [x0, y1, z], [x1, y1, z]]];
  const topFaceId = b.addFace([...quad(-30, -20, 30, -5, 0, true), ...quad(-30, -5, -10, 20, 0, true), ...quad(10, -5, 30, 20, 0, true)]);
  b.addFace([...quad(-30, -20, 30, -5, -H, false), ...quad(-30, -5, -10, 20, -H, false), ...quad(10, -5, 30, 20, -H, false)]);
  const u: Array<[number, number]> = [[-30, -20], [30, -20], [30, 20], [10, 20], [10, -5], [-10, -5], [-10, 20], [-30, 20]];
  for (let i = 0; i < u.length; i++) {
    const [ax, ay] = u[i], [bx, by] = u[(i + 1) % u.length];
    b.addQuadFace([ax, ay, -H], [bx, by, -H], [bx, by, 0], [ax, ay, 0]);
  }
  return {model: b.build('u-prism'), topFaceId};
}

/** Tube part (outer / inner diameter, height H), Z in [-H, 0]. */
function makeTubeModel(od: number, id: number, H: number, segs = 72) {
  const b = new BrepMeshBuilder();
  const ro = od / 2, ri = id / 2;
  const pt = (r: number, i: number, z: number): V3 => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const outer: Array<[V3, V3, V3]> = [], inner: Array<[V3, V3, V3]> = [];
  const top: Array<[V3, V3, V3]> = [], bottom: Array<[V3, V3, V3]> = [];
  for (let i = 0; i < segs; i++) {
    outer.push([pt(ro, i, -H), pt(ro, i + 1, -H), pt(ro, i + 1, 0)], [pt(ro, i, -H), pt(ro, i + 1, 0), pt(ro, i, 0)]);
    inner.push([pt(ri, i, -H), pt(ri, i, 0), pt(ri, i + 1, 0)], [pt(ri, i, -H), pt(ri, i + 1, 0), pt(ri, i + 1, -H)]);
    top.push([pt(ri, i, 0), pt(ro, i, 0), pt(ro, i + 1, 0)], [pt(ri, i, 0), pt(ro, i + 1, 0), pt(ri, i + 1, 0)]);
    bottom.push([pt(ri, i, -H), pt(ro, i + 1, -H), pt(ro, i, -H)], [pt(ri, i, -H), pt(ri, i + 1, -H), pt(ro, i + 1, -H)]);
  }
  b.addFace(outer);
  b.addFace(inner);
  const topFaceId = b.addFace(top);
  b.addFace(bottom);
  return {model: b.build('tube'), topFaceId};
}

/** `L × W × H` block with a centred `pw × ph × depth` rectangular pocket, Z in [-H, 0]. */
function makeBlockWithRectPocket(L: number, W: number, H: number, pw: number, ph: number, depth: number) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, px = pw / 2, py = ph / 2;
  b.addQuadFace([-hx, hy, -H], [hx, hy, -H], [hx, -hy, -H], [-hx, -hy, -H]);
  addBoxSides(b, -hx, hx, -hy, hy, -H, 0);
  b.addFace([
    [[-hx, -hy, 0], [hx, -hy, 0], [px, -py, 0]], [[-hx, -hy, 0], [px, -py, 0], [-px, -py, 0]],
    [[hx, -hy, 0], [hx, hy, 0], [px, py, 0]], [[hx, -hy, 0], [px, py, 0], [px, -py, 0]],
    [[hx, hy, 0], [-hx, hy, 0], [-px, py, 0]], [[hx, hy, 0], [-px, py, 0], [px, py, 0]],
    [[-hx, hy, 0], [-hx, -hy, 0], [-px, -py, 0]], [[-hx, hy, 0], [-px, -py, 0], [-px, py, 0]],
  ]);
  const floorFaceId = b.addQuadFace([-px, -py, -depth], [px, -py, -depth], [px, py, -depth], [-px, py, -depth]);
  // pocket walls (normals into the pocket)
  b.addQuadFace([-px, -py, -depth], [-px, -py, 0], [px, -py, 0], [px, -py, -depth]);
  b.addQuadFace([px, -py, -depth], [px, -py, 0], [px, py, 0], [px, py, -depth]);
  b.addQuadFace([px, py, -depth], [px, py, 0], [-px, py, 0], [-px, py, -depth]);
  b.addQuadFace([-px, py, -depth], [-px, py, 0], [-px, -py, 0], [-px, -py, -depth]);
  return {model: b.build('rect-pocket'), floorFaceId};
}

// ------------------------------------------------------------------ Setup, verification & sweep helpers

const MARGINS = {marginSideMm: 3, marginTopMm: 2, marginBottomMm: 0};

function setupFromModel(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): { payload: CamGenerateSetupPayload, stockBox: StockBox } {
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
  const stockBox: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1],
    top: max[2], bottom: min[2],
    ...(stock.shape == 'cylinder' || stock.shape == 'tube' ? {round: true} : {}),
    ...(stock.shape == 'tube' && ev.stockInnerDiameter ? {inner: ev.stockInnerDiameter} : {}),
  };
  return {payload, stockBox};
}

function makeTool(diameterMm: number, type: string, name = `${diameterMm}mm ${type.toLowerCase() || 'untyped'}`): CamGenerateToolPayload {
  return {number: 1, name, type, diameterMm, fluteLengthMm: 30, shankDiameterMm: Math.min(diameterMm, 12), flutes: 4};
}

function faceOp(extra: Partial<CamGenerateOpPayload> = {}): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Face',
    type: 'face',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'outside',
    cutDirection: 'climb',
    ...extra,
  };
}

function expectOk(res: NativeOpResult): NativeOpSuccess {
  if (!res.ok) throw new Error(`face op failed: ${res.error}`);
  return res;
}

interface ParsedMove {
  g: number
  x0: number, y0: number, z0: number
  x1: number, y1: number, z1: number
  /** Arc centre (G2/G3 with I/J). */
  cx?: number, cy?: number
  line: string
}

/** Parses an operation body (G0-G3, absolute mm, arcs with I/J) into moves starting from `startZ`. */
function parseMoves(lines: string[], startZ: number): ParsedMove[] {
  let x = 0, y = 0, z = startZ;
  const out: ParsedMove[] = [];
  for (const raw of lines) {
    const s = raw.trim();
    const gm = /^G0?([0123])\b/.exec(s);
    if (!gm) continue;
    const w: Record<string, number> = {};
    for (const m of s.matchAll(/([XYZIJ])(-?\d+(?:\.\d+)?)/g)) w[m[1]] = Number(m[2]);
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    const g = Number(gm[1]);
    const arc = (g == 2 || g == 3) && (w.I != undefined || w.J != undefined)
      ? {cx: x + (w.I ?? 0), cy: y + (w.J ?? 0)} : {};
    out.push({g, x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, ...arc, line: s});
    x = nx;
    y = ny;
    z = nz;
  }
  return out;
}

/** XY points along a move (arcs sampled every <= 0.25 mm). */
function movePoints(m: ParsedMove): Array<[number, number]> {
  if (m.cx == undefined || m.cy == undefined) return [[m.x0, m.y0], [m.x1, m.y1]];
  const r = Math.hypot(m.x0 - m.cx, m.y0 - m.cy);
  const a0 = Math.atan2(m.y0 - m.cy, m.x0 - m.cx);
  let sw = Math.atan2(m.y1 - m.cy, m.x1 - m.cx) - a0;
  if (m.g == 3) {
    while (sw <= 0) sw += 2 * Math.PI;
  } else {
    while (sw >= 0) sw -= 2 * Math.PI;
  }
  const n = Math.max(2, Math.ceil((Math.abs(sw) * r) / 0.25));
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) pts.push([m.cx + r * Math.cos(a0 + (sw * i) / n), m.cy + r * Math.sin(a0 + (sw * i) / n)]);
  return pts;
}

/** Distinct Z (3 decimals) of feed moves that cut sideways below the stock top. */
function cutLevels(moves: ParsedMove[], stockTop: number): number[] {
  const zs = new Set<number>();
  for (const m of moves) {
    if (m.g == 0) continue;
    const sideways = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6;
    if (sideways && Math.abs(m.z1 - m.z0) < 1e-6 && m.z1 < stockTop - 1e-6) zs.add(Math.round(m.z1 * 1000) / 1000);
  }
  return [...zs].sort((a, b) => b - a);
}

/** Every G0 stays at/above the stock top and never moves down into it. */
function rapidViolations(moves: ParsedMove[], stockTop: number): string[] {
  const bad: string[] = [];
  for (const m of moves) {
    if (m.g != 0) continue;
    const sideways = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6;
    if ((sideways && Math.min(m.z0, m.z1) < stockTop - 1e-6) || (m.z1 < m.z0 && m.z1 < stockTop - 1e-6)) bad.push(m.line);
  }
  return bad;
}

function countSafeRetracts(lines: string[], safeZ: number): number {
  let n = 0;
  for (const raw of lines) {
    const m = /^G0?0\b.*\bZ(-?\d+(?:\.\d+)?)/.exec(raw.trim());
    if (m && Number(m[1]) >= safeZ - 0.01) n++;
  }
  return n;
}

function runAndValidate(setup: CamGenerateSetupPayload, stockBox: StockBox, tool: CamGenerateToolPayload, res: NativeOpSuccess) {
  const gcode = assembleNativeProgram(setup, [tool], [res]);
  const gcodeModel = buildModel(gcode, new Coordinate(0, 0, stockBox.top + 5));
  const issues = validateProgram(gcode, gcodeModel, stockBox);
  const errors = issues.filter(i => i.severity == 'error').map(i => `${i.message} (${i.lines.slice(0, 3).join(',')})`);
  return {gcode, gcodeModel, errors};
}

/** Area of the simulated stock's upward-facing triangles, keyed by Z (0.01 mm). */
function upFacingAreaByZ(mesh: StockMesh): Map<number, number> {
  const out = new Map<number, number>();
  const p = mesh.positions;
  const tri = (k: number) => (mesh.index ? mesh.index[k] : k) * 3;
  const nTri = (mesh.index ? mesh.index.length : p.length / 3) / 3;
  for (let t = 0; t < nTri; t++) {
    const a = tri(3 * t), b = tri(3 * t + 1), c = tri(3 * t + 2);
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12 || nz / len < 0.99) continue;
    const z = Math.round(((p[a + 2] + p[b + 2] + p[c + 2]) / 3) * 100) / 100;
    out.set(z, (out.get(z) ?? 0) + 0.5 * len);
  }
  return out;
}

function areaNear(map: Map<number, number>, z: number, tol = 0.02): number {
  let s = 0;
  for (const [k, a] of map) if (Math.abs(k - z) <= tol) s += a;
  return s;
}

/** Exact union of all cutting moves' swept tool discs at `z <= maxZ`. */
function sweptCutRegion(wasm: ManifoldToplevel, gcodeModel: GCodeModel, toolRadius: number, maxZ: number): CrossSection {
  const parts: CrossSection[] = [];
  const addStadium = (x0: number, y0: number, x1: number, y1: number) => {
    const dx = x1 - x0, dy = y1 - y0;
    const poly: SimplePolygon = [];
    const n = 24;
    if (Math.hypot(dx, dy) < 1e-5) {
      for (let i = 0; i < 2 * n; i++) poly.push([x1 + toolRadius * Math.cos((Math.PI * i) / n), y1 + toolRadius * Math.sin((Math.PI * i) / n)]);
    } else {
      const phi = Math.atan2(dy, dx);
      for (let i = 0; i <= n; i++) poly.push([x1 + toolRadius * Math.cos(phi - Math.PI / 2 + (Math.PI * i) / n), y1 + toolRadius * Math.sin(phi - Math.PI / 2 + (Math.PI * i) / n)]);
      for (let i = 0; i <= n; i++) poly.push([x0 + toolRadius * Math.cos(phi + Math.PI / 2 + (Math.PI * i) / n), y0 + toolRadius * Math.sin(phi + Math.PI / 2 + (Math.PI * i) / n)]);
    }
    parts.push(new wasm.CrossSection([poly], 'Positive'));
  };
  for (const m of gcodeModel.moves) {
    if (m.kind == MoveKind.Rapid) continue;
    if (Math.min(m.z0, m.z1) > maxZ + 1e-4) continue;
    if (m.arc) {
      const {cx, cy, r, a0, sweep} = m.arc;
      const steps = Math.max(4, Math.ceil((Math.abs(sweep) * Math.max(r, 1)) / 0.5));
      let px = m.x0, py = m.y0;
      for (let i = 1; i <= steps; i++) {
        const a = a0 + (sweep * i) / steps;
        addStadium(px, py, cx + r * Math.cos(a), cy + r * Math.sin(a));
        px = cx + r * Math.cos(a);
        py = cy + r * Math.sin(a);
      }
    } else {
      addStadium(m.x0, m.y0, m.x1, m.y1);
    }
  }
  if (parts.length == 0) return new wasm.CrossSection([]);
  const merged = unionCrossSections(wasm, parts);
  for (const p of parts) if (p !== merged) p.delete();
  return merged;
}

/** Distinct G codes of arcs of radius `r` centred on a corner of the 20 x 20 boss. */
function bossCornerArcCodes(moves: ParsedMove[], r: number): number[] {
  const codes = new Set<number>();
  for (const m of moves) {
    if (m.cx == undefined || m.cy == undefined) continue;
    if (Math.abs(Math.hypot(m.x0 - m.cx, m.y0 - m.cy) - r) > 0.05) continue;
    if (Math.abs(Math.abs(m.cx) - 10) < 0.1 && Math.abs(Math.abs(m.cy) - 10) < 0.1) codes.add(m.g);
  }
  return [...codes].sort();
}

/** XY union of horizontal part slices every 0.25 mm between `z0` and `z1` (gouge reference). */
function solidShadow(wasm: ManifoldToplevel, model: StepModel, setup: CamGenerateSetupPayload, z0: number, z1: number): CrossSection {
  const parts: CrossSection[] = [];
  for (let z = z0; z <= z1 + 1e-9; z += 0.25) {
    const loops = sliceWorkMeshAtZ(model, setup, z).filter(p => p.length >= 3);
    if (loops.length > 0) parts.push(new wasm.CrossSection(loops as SimplePolygon[], 'EvenOdd'));
  }
  if (parts.length == 0) {
    const sq = wasm.CrossSection.square(1);
    const e = sq.subtract(sq);
    sq.delete();
    return e;
  }
  const u = unionCrossSections(wasm, parts);
  for (const p of parts) if (p !== u) p.delete();
  return u;
}

/** Minimum distance from (0, 0) to any feed move below the stock top (arcs sampled). */
function minCutRadius(moves: ParsedMove[], stockTop: number): number {
  let best = Infinity;
  for (const m of moves) {
    if (m.g == 0 || Math.min(m.z0, m.z1) >= stockTop - 1e-6) continue;
    const pts = movePoints(m);
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

// ------------------------------------------------------------------ Tests

describe('nativeFace ([R147], [E78])', () => {
  test('[R147] Z levels follow FreeCAD fixed steps (stepdown, final depth, zero depth)', () => {
    expect(faceZLevels(0, -2, 1)).toEqual([-1, -2]);
    expect(faceZLevels(0, -1.5, 1)).toEqual([-1, -1.5]);
    expect(faceZLevels(0, -2, 16)).toEqual([-2]);
    expect(faceZLevels(-2, -12, 5)).toEqual([-7, -12]);
    expect(faceZLevels(0, 0, 1)).toEqual([0]);
    const lv = faceZLevels(0, -0.3, 0.1);
    expect(lv.length).toBe(3);
    expect(lv[2]).toBeCloseTo(-0.3, 9);
  });

  test('[R147] refuses non-facing tools and accepts FLAT/BULL/FACE/untyped', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    for (const bad of ['DRILL', 'BALL', 'WOODRUFF', 'V', 'CHAMFER', 'SPOT_DRILL', 'COUNTER', 'CENTER', 'TAP', 'REAMER', 'BORING', 'THREAD_MILL']) {
      const res = await generateNativeFace({op: faceOp({stepdownMm: 1}), tool: makeTool(10, bad), setup, model});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/flat, bullnose or face mill/);
    }
    for (const good of ['FLAT', 'BULL', 'FACE', '']) {
      const res = await generateNativeFace({op: faceOp({stepdownMm: 1}), tool: makeTool(10, good), setup, model});
      expect(res.ok).toBe(true);
    }
    const noDia = await generateNativeFace({op: faceOp(), tool: makeTool(0, 'FLAT'), setup, model});
    expect(noDia.ok).toBe(false);
    if (!noDia.ok) expect(noDia.error).toMatch(/no valid diameter/);
  });

  test('[R147] refuses vertical or downward faces and a final depth above the stock top', async () => {
    const {model, sideFaceIds, bottomFaceId, topFaceId} = makeBoxModel(60, 40, 10);
    const {payload: setup} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE');
    for (const fid of [sideFaceIds[0], bottomFaceId]) {
      const res = await generateNativeFace({op: faceOp({faceIds: [fid]}), tool, setup, model});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe(`Face #${fid} is not a horizontal upward-facing planar face.`);
    }
    const high = await generateNativeFace({op: faceOp({faceIds: [topFaceId], stockToLeaveMm: 5}), tool, setup, model});
    expect(high.ok).toBe(false);
    if (!high.ok) expect(high.error).toMatch(/Face final depth \(Z3\.000\) is above stock top \(Z0\.000\)/);
  });

  test('[E78] [R147] whole-stock facing of a 60x40x10 block (2 mm top / 3 mm side stock): ZigZag at Z-1, Z-2, 0 errors, top layer removed', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    expect(stockBox.top).toBeCloseTo(0, 6);
    expect(setup.workModelBounds.max[2]).toBeCloseTo(-2, 6);
    const tool = makeTool(16, 'FACE', '16mm face mill');

    const t0 = performance.now();
    const res = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 1}), tool, setup, model}));
    const ms = performance.now() - t0;

    expect(res.gcodeLines[0]).toBe('G0 Z5.000');
    expect(res.gcodeLines[res.gcodeLines.length - 1]).toBe('G0 Z5.000');
    expect(res.spindleRpm).toBe(12000);
    expect(res.moves).toBe(res.gcodeLines.filter(l => /^G[0-3]\b/.test(l)).length);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(res.gcodeLines.some(l => /\bF800\b/.test(l))).toBe(true);   // cut feed
    expect(res.gcodeLines.some(l => /^G1 Z.*\bF267\b/.test(l))).toBe(true); // vertical feed = 800 / 3
    expect(res.gcodeLines.some(l => /^G[23]\b/.test(l))).toBe(false); // straight ZigZag rows

    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-1, -2]);
    expect(Math.min(...moves.map(m => m.z1))).toBeCloseTo(-2, 6);
    expect(rapidViolations(moves, 0)).toEqual([]);
    // Rows are 9.6 mm (60 %) or closer and cover the stock edge to edge
    const rowYs = new Set(moves.filter(m => m.g == 1 && Math.abs(m.y1 - m.y0) < 1e-6 && Math.abs(m.x1 - m.x0) > 30 && m.z1 == -2)
      .map(m => m.y1));
    expect(rowYs.size).toBeGreaterThanOrEqual(5);
    // Each level enters from the air beside the stock (plunge outside the stock + tool radius)
    for (const m of moves) {
      if (m.g == 1 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) < 1e-6 && m.z1 < m.z0 && m.z1 < -0.5) {
        const outside = m.x1 > 33 + 8 || m.x1 < -33 - 8 || m.y1 > 23 + 8 || m.y1 < -23 - 8;
        expect(outside).toBe(true);
      }
    }

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(66 * 46 * 2 * 0.995);
    expect(mesh.removedVolume).toBeLessThan(66 * 46 * 2 * 1.005);
    const up = upFacingAreaByZ(mesh);
    expect(areaNear(up, -2)).toBeGreaterThan(66 * 46 * 0.995); // whole top faced at the model top
    expect(areaNear(up, 0)).toBeLessThan(0.5);                   // nothing left at the stock top
    // eslint-disable-next-line no-console
    console.log(`[face whole-stock box] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}`);
  });

  test('[R147] cutDirection picks the first ZigZag pass direction and the vertical/cut feeds follow feedMmPerMin', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE');
    const firstCutDir = (lines: string[]) => {
      const mv = parseMoves(lines, 5).find(m => m.g == 1 && m.z0 < 0 && Math.abs(m.z1 - m.z0) < 1e-6 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1);
      return mv ? Math.sign(mv.x1 - mv.x0) : 0;
    };
    const climb = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 2}), tool, setup, model}));
    const conv = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 2, cutDirection: 'conventional'}), tool, setup, model}));
    // Rows progress towards +Y: climb keeps the uncut stock (+Y) on the cutter's right -> first pass runs -X
    expect(firstCutDir(climb.gcodeLines)).toBe(-1);
    expect(firstCutDir(conv.gcodeLines)).toBe(1);

    const fast = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 2, feedMmPerMin: 1500, spindleRpm: 9000}), tool, setup, model}));
    expect(fast.spindleRpm).toBe(9000);
    expect(fast.gcodeLines.some(l => /\bF1500\b/.test(l))).toBe(true);
    expect(fast.gcodeLines.some(l => /^G1 Z.*\bF500\b/.test(l))).toBe(true);
    const slow = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 2, feedMmPerMin: 90}), tool, setup, model}));
    expect(slow.gcodeLines.some(l => /^G1 Z.*\bF50\b/.test(l))).toBe(true); // vertical feed floor 50 mm/min
  });

  test('[E78] [R147] explicit top face with stockToLeaveMm = 0.5 stops at Z-1.5 and leaves 0.5 mm', async () => {
    const {model, topFaceId} = makeBoxModel(60, 40, 10);
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE', '16mm face mill');
    const res = expectOk(await generateNativeFace({op: faceOp({faceIds: [topFaceId], stepdownMm: 1, stockToLeaveMm: 0.5}), tool, setup, model}));
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-1, -1.5]);
    expect(Math.min(...moves.map(m => m.z1))).toBeCloseTo(-1.5, 6);
    expect(rapidViolations(moves, 0)).toEqual([]);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const up = upFacingAreaByZ(mesh);
    expect(areaNear(up, -1.5)).toBeGreaterThan(66 * 46 * 0.995); // 0.5 mm above the -2 top face
    expect(mesh.removedVolume).toBeGreaterThan(66 * 46 * 1.5 * 0.995);
    expect(mesh.removedVolume).toBeLessThan(66 * 46 * 1.5 * 1.005);
  });

  test('[R147] depthMm: whole stock faces stock top - depth; a shelf with depth = step height starts at the model top', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE');
    const shallow = expectOk(await generateNativeFace({op: faceOp({depthMm: 1}), tool, setup, model}));
    expect(cutLevels(parseMoves(shallow.gcodeLines, 5), 0)).toEqual([-1]); // default stepdown = tool diameter

    const st = makeSteppedModel();
    const {payload: stSetup, stockBox} = setupFromModel(st.model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const shelf = expectOk(await generateNativeFace({
      op: faceOp({faceIds: [st.shelfFaceId], depthMm: 10, stepdownMm: 5}), tool: makeTool(10, 'FLAT'), setup: stSetup, model: st.model,
    }));
    expect(cutLevels(parseMoves(shelf.gcodeLines, 5), stockBox.top)).toEqual([-7, -12]);
  });

  test('[E78] [R147] whole-stock facing works on cylinder stock', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'cylinder', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE', '16mm face mill');
    const res = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 1}), tool, setup, model}));
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-1, -2]);
    expect(rapidViolations(moves, 0)).toEqual([]);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const r = (stockBox.x1 - stockBox.x0) / 2;
    const disk = Math.PI * r * r;
    expect(areaNear(upFacingAreaByZ(mesh), -2)).toBeGreaterThan(disk * 0.99);
    expect(mesh.removedVolume).toBeGreaterThan(disk * 2 * 0.99);
  });

  test('[E78] [R147] [R132] stepped part: facing the lower shelf clears it around the raised boss without touching it; keepToolDown cuts retracts', async () => {
    const {model, shelfFaceId} = makeSteppedModel();
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    expect(stockBox.top).toBeCloseTo(0, 6);
    const wasm = await loadManifold();
    const boss = crossSectionFromPolys(wasm, [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], 'Positive');

    for (const tool of [makeTool(16, 'FACE', '16mm face mill'), makeTool(6, 'FLAT', '6mm flat')]) {
      const op = faceOp({faceIds: [shelfFaceId], stepdownMm: 3});
      const t0 = performance.now();
      const res = expectOk(await generateNativeFace({op, tool, setup, model}));
      const ms = performance.now() - t0;
      const moves = parseMoves(res.gcodeLines, 5);
      expect(cutLevels(moves, 0)).toEqual([-3, -6, -9, -12]);
      expect(Math.min(...moves.map(m => m.z1))).toBeCloseTo(-12, 6);
      expect(rapidViolations(moves, 0)).toEqual([]);
      // Offset rings around the island are fitted with arcs; the ring finishing the boss wall runs
      // clockwise for climb (boss wall on the cutter's right), counter-clockwise for conventional
      expect(res.gcodeLines.some(l => /^G[23]\b/.test(l))).toBe(true);
      expect(bossCornerArcCodes(moves, tool.diameterMm / 2)).toEqual([2]);
      const conv = expectOk(await generateNativeFace({op: {...op, cutDirection: 'conventional'}, tool, setup, model}));
      expect(bossCornerArcCodes(parseMoves(conv.gcodeLines, 5), tool.diameterMm / 2)).toEqual([3]);

      const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      expect(gcodeModel.badArcs).toEqual([]);

      // 0 gouge: no cutting move's tool disc reaches into the boss (at any level)
      const cut = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, stockBox.top - 0.01);
      const gouge = cut.intersect(boss);
      expect(gouge.isEmpty() ? 0 : gouge.area()).toBeLessThan(0.01);
      gouge.delete();
      cut.delete();

      // Stock simulation: shelf faced to Z-12 right up to the boss, boss column (and stock above it) intact
      const mesh = await simulateStock(gcodeModel, stockBox);
      expect(mesh.issues ?? []).toEqual([]);
      const up = upFacingAreaByZ(mesh);
      expect(areaNear(up, -12)).toBeGreaterThan((66 * 46 - 400) * 0.99);
      expect(areaNear(up, -12)).toBeLessThan((66 * 46 - 400) * 1.005);
      expect(areaNear(up, 0)).toBeGreaterThan(400 * 0.99);
      expect(areaNear(up, 0)).toBeLessThan(400 * 1.01);
      expect(mesh.removedVolume).toBeGreaterThan((66 * 46 - 400) * 12 * 0.99);

      // keepToolDown: false retracts after every pass
      const retract = expectOk(await generateNativeFace({op: {...op, keepToolDown: false}, tool, setup, model}));
      const keepN = countSafeRetracts(res.gcodeLines, 5);
      const offN = countSafeRetracts(retract.gcodeLines, 5);
      expect(offN).toBeGreaterThan(keepN);
      const {errors: errOff} = runAndValidate(setup, stockBox, tool, retract);
      expect(errOff).toEqual([]);
      // eslint-disable-next-line no-console
      console.log(`[face stepped shelf T=${tool.name}] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}, retracts keep=${keepN} off=${offN}`);
    }
    boss.delete();
  });

  test('[R147] [R132] whole-stock ZigZag keeps the tool down between levels unless keepToolDown is false', async () => {
    const {model} = makeBoxModel(60, 40, 10);
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(16, 'FACE');
    const keep = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 0.5}), tool, setup, model}));
    const off = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 0.5, keepToolDown: false}), tool, setup, model}));
    expect(cutLevels(parseMoves(keep.gcodeLines, 5), 0)).toEqual([-0.5, -1, -1.5, -2]);
    const keepN = countSafeRetracts(keep.gcodeLines, 5);
    const offN = countSafeRetracts(off.gcodeLines, 5);
    expect(offN).toBeGreaterThanOrEqual(5);   // first move + a retract per level
    expect(keepN).toBeLessThan(offN);
    for (const res of [keep, off]) {
      const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      const mesh = await simulateStock(gcodeModel, stockBox);
      expect(areaNear(upFacingAreaByZ(mesh), -2)).toBeGreaterThan(66 * 46 * 0.995);
    }
  });

  test('[R147] tube stock: whole-stock facing skips the empty bore centre with Offset rings; small bores fall back to ZigZag', async () => {
    const {model} = makeTubeModel(60, 44, 10);
    const {payload: setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 70, innerDiameterMm: 40, heightMm: 14, ...MARGINS},
    });
    expect(setup.stockInnerDiameterMm).toBeCloseTo(40, 6);
    const tool = makeTool(10, 'FLAT', '10mm flat');
    const t0 = performance.now();
    const res = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 1}), tool, setup, model}));
    const ms = performance.now() - t0;
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-1, -2]);
    expect(rapidViolations(moves, 0)).toEqual([]);
    // Skip disk radius = 20 - 10 - 2 = 8 mm: the cutter never wanders into the bore centre
    expect(minCutRadius(moves, 0)).toBeGreaterThan(8);
    expect(res.gcodeLines.some(l => /^G[23]\b/.test(l))).toBe(true);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const ring = Math.PI * (35 * 35 - 20 * 20);
    expect(areaNear(upFacingAreaByZ(mesh), -2)).toBeGreaterThan(ring * 0.99);
    expect(mesh.removedVolume).toBeGreaterThan(ring * 2 * 0.99);
    expect(mesh.removedVolume).toBeLessThan(ring * 2 * 1.01);

    // Bore too small for the skip (20 / 2 - 10 - 2 < 2 mm): plain ZigZag across the whole disk
    const small = setupFromModel(makeTubeModel(60, 24, 10).model, {
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 70, innerDiameterMm: 20, heightMm: 14, ...MARGINS},
    });
    const res2 = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 1}), tool, setup: small.payload, model}));
    expect(minCutRadius(parseMoves(res2.gcodeLines, 5), 0)).toBeLessThan(5);
    const {errors: err2} = runAndValidate(small.payload, small.stockBox, tool, res2);
    expect(err2).toEqual([]);
    // eslint-disable-next-line no-console
    console.log(`[face tube stock] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}`);
  });

  test('[R147] whole-stock depthMm below the model top keeps raised part areas (never gouges)', async () => {
    const {model} = makeSteppedModel();
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(10, 'FLAT', '10mm flat');
    const res = expectOk(await generateNativeFace({op: faceOp({depthMm: 4, stepdownMm: 2}), tool, setup, model}));
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-2, -4]);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    const wasm = await loadManifold();
    const boss = crossSectionFromPolys(wasm, [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], 'Positive');
    const cut = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -2.06);
    const gouge = cut.intersect(boss);
    expect(gouge.isEmpty() ? 0 : gouge.area()).toBeLessThan(0.01);
    gouge.delete();
    cut.delete();
    boss.delete();
  });

  test('[R147] enclosed face (pocket floor): ramps in at the centre, works outwards and never touches the walls', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {payload: setup, stockBox} = setupFromModel(model);
    const tool = makeTool(6, 'FLAT', '6mm flat');
    const t0 = performance.now();
    const res = expectOk(await generateNativeFace({op: faceOp({faceIds: [floorFaceId], stepdownMm: 4}), tool, setup, model}));
    const ms = performance.now() - t0;
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-4, -8]);
    expect(rapidViolations(moves, 0)).toEqual([]);
    // No air within reach: every level starts with a shallow ramp (G1 moving in XY while descending)
    const ramps = moves.filter(m => m.g == 1 && m.z1 < m.z0 - 1e-6 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-3);
    expect(ramps.length).toBeGreaterThan(0);
    for (const m of ramps) {
      const slope = (m.z0 - m.z1) / Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
      expect(slope).toBeLessThan(Math.tan((5.5 * Math.PI) / 180));
    }
    // No vertical plunge into the material
    expect(moves.some(m => m.g == 1 && m.z1 < m.z0 - 1e-6 && m.z1 < -0.5 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) <= 1e-3)).toBe(false);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gcodeModel, 3, -0.01);
    const bb = cut.bounds();
    expect(bb.min[0]).toBeGreaterThanOrEqual(-15.01);
    expect(bb.max[0]).toBeLessThanOrEqual(15.01);
    expect(bb.min[1]).toBeGreaterThanOrEqual(-10.01);
    expect(bb.max[1]).toBeLessThanOrEqual(10.01);
    const area = cut.area();
    cut.delete();
    expect(area).toBeGreaterThan(600 - 4 * (1 - Math.PI / 4) * 9 - 1); // all but the R3 corner fillets
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(areaNear(upFacingAreaByZ(mesh), -8)).toBeGreaterThan(590);
    // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
    console.log(`[face pocket floor] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}`);
  });

  test('[R147] [R132] non-convex (U-shaped) top face: ZigZag chains per arm, linked over faced area, fully faced', async () => {
    const {model, topFaceId} = makeUModel();
    const {payload: setup, stockBox} = setupFromModel(model, {stock: {shape: 'box', mode: 'auto', ...MARGINS}});
    const tool = makeTool(6, 'FLAT', '6mm flat');
    const res = expectOk(await generateNativeFace({op: faceOp({faceIds: [topFaceId], stepdownMm: 1}), tool, setup, model}));
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, 0)).toEqual([-1, -2]);
    expect(rapidViolations(moves, 0)).toEqual([]);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);
    // Every point of the U face is faced to Z-2 (U area 60 x 40 - 20 x 25 = 1900 mm², plus the R + 0.2 band)
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gcodeModel, 3, -1.99);
    const uFace = crossSectionFromPolys(wasm, [[[-30, -20], [30, -20], [30, 20], [10, 20], [10, -5], [-10, -5], [-10, 20], [-30, 20]]], 'Positive');
    const missed = uFace.subtract(cut);
    expect(missed.isEmpty() ? 0 : missed.area()).toBeLessThan(0.01);
    missed.delete();
    uFace.delete();
    cut.delete();
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(areaNear(upFacingAreaByZ(mesh), -2)).toBeGreaterThan(1900);
    // keepToolDown off retracts between the arms as well
    const off = expectOk(await generateNativeFace({
      op: faceOp({faceIds: [topFaceId], stepdownMm: 1, keepToolDown: false}), tool, setup, model,
    }));
    expect(countSafeRetracts(off.gcodeLines, 5)).toBeGreaterThan(countSafeRetracts(res.gcodeLines, 5));
    expect(runAndValidate(setup, stockBox, tool, off).errors).toEqual([]);
  });

  const bodyStepPath = path.resolve(__dirname, '../../../models/Body.STEP');
  const testBody = fs.existsSync(bodyStepPath) ? test : test.skip;

  testBody('[R147] Body.STEP (-Y up, tube Ø84.8/Ø59.1, 1 mm top stock): whole-stock facing, 0 errors, fast', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const occtRes = occt.ReadStepFile(new Uint8Array(fs.readFileSync(bodyStepPath)), null);
    const model = buildStepModel(occtRes, 'Body.STEP', 'local');
    const {payload: setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 28, marginSideMm: 0, marginTopMm: 1, marginBottomMm: 0},
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const tool = makeTool(6.35, 'FLAT', '6.35mm flat');
    const t0 = performance.now();
    const res = expectOk(await generateNativeFace({op: faceOp({stepdownMm: 0.5}), tool, setup, model}));
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(3000);
    const moves = parseMoves(res.gcodeLines, 5);
    expect(cutLevels(moves, stockBox.top)).toEqual([-0.5, -1]);
    expect(rapidViolations(moves, stockBox.top)).toEqual([]);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const ringArea = Math.PI * ((84.8 / 2) ** 2 - (59.1 / 2) ** 2);
    expect(areaNear(upFacingAreaByZ(mesh), -1)).toBeGreaterThan(ringArea * 0.99);
    // eslint-disable-next-line no-console
    console.log(`[face Body.STEP] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}`);
  });

  testBody('[R147] Body.STEP Face 29 (floor under bayonet lugs, tube stock): faces it without touching lugs or walls', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const occtRes = occt.ReadStepFile(new Uint8Array(fs.readFileSync(bodyStepPath)), null);
    const model = buildStepModel(occtRes, 'Body.STEP', 'local');
    const {payload: setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {shape: 'tube', mode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 27, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const tool = makeTool(6.35, 'FLAT', '6.35mm flat');
    const op = faceOp({faceIds: [29], stepdownMm: 3.4});
    const t0 = performance.now();
    const res = expectOk(await generateNativeFace({op, tool, setup, model}));
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(3000);
    const moves = parseMoves(res.gcodeLines, 5);
    expect(rapidViolations(moves, stockBox.top)).toEqual([]);
    const levels = cutLevels(moves, stockBox.top);
    expect(levels[levels.length - 1]).toBeCloseTo(-10.2, 2);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(1000);

    // 0 gouge against all part solid above the floor (lugs, walls)
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, stockBox.top - 0.01);
    const solid = solidShadow(wasm, model, setup, -10.15, 0.05);
    const gouge = cut.intersect(solid);
    const gougeArea = gouge.isEmpty() ? 0 : gouge.area();
    const deepGouge = gouge.offset(-0.01, 'Round', 2, 16);
    const hasDeepGouge = !deepGouge.isEmpty();
    deepGouge.delete();
    gouge.delete();
    solid.delete();
    cut.delete();
    expect(hasDeepGouge).toBe(false);
    expect(gougeArea).toBeLessThan(0.1);
    // eslint-disable-next-line no-console
    console.log(`[face Body.STEP Face 29] ${ms.toFixed(1)} ms, ${res.moves} moves, ${res.cycleTime}, levels ${levels.join(',')}, gouge ${gougeArea.toFixed(4)} mm²`);
  });
});
