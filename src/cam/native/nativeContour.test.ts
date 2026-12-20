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
  assembleNativeProgram, crossSectionFromPolys, getWorkEdges, getWorkFaces, loadManifold, NativeOpSuccess,
  overhangShadowCrossSection, unionCrossSections,
} from './nativeCamCommon';
import {generateNativeContour} from './nativeContour';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

// ------------------------------------------------------------------ Synthetic B-rep meshes (shared vertices)

type V3 = [number, number, number];

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];
  private vmap = new Map<string, number>();

  private vert(p: V3): number {
    const k = `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)},${Math.round(p[2] * 1e6)}`;
    let i = this.vmap.get(k);
    if (i == undefined) {
      i = this.positions.length / 3;
      this.positions.push(p[0], p[1], p[2]);
      this.vmap.set(k, i);
    }
    return i;
  }

  /** Adds one B-rep face from triangles wound CCW seen from outside the solid; returns its 1-based id. */
  addFace(tris: Array<[V3, V3, V3]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) this.indices.push(this.vert(a), this.vert(b), this.vert(c));
    this.faces.push({first, last: this.indices.length / 3 - 1});
    return this.faces.length;
  }

  addQuad(a: V3, b: V3, c: V3, d: V3): number {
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

/** Outer side walls and bottom of an `L × W` block from `z0` up to `z1` (top left to the caller). */
function addBlockSides(b: BrepMeshBuilder, hx: number, hy: number, z0: number, z1: number): void {
  b.addQuad([-hx, hy, z0], [hx, hy, z0], [hx, -hy, z0], [-hx, -hy, z0]);
  b.addQuad([-hx, -hy, z0], [hx, -hy, z0], [hx, -hy, z1], [-hx, -hy, z1]);
  b.addQuad([hx, -hy, z0], [hx, hy, z0], [hx, hy, z1], [hx, -hy, z1]);
  b.addQuad([hx, hy, z0], [-hx, hy, z0], [-hx, hy, z1], [hx, hy, z1]);
  b.addQuad([-hx, hy, z0], [-hx, -hy, z0], [-hx, -hy, z1], [-hx, hy, z1]);
}

/** Horizontal frame face at `z` between an outer rectangle and an inner rectangular opening (normal ±Z). */
function frameTris(hx: number, hy: number, px: number, py: number, z: number, up = true): Array<[V3, V3, V3]> {
  const t: Array<[V3, V3, V3]> = [
    [[-hx, -hy, z], [hx, -hy, z], [px, -py, z]], [[-hx, -hy, z], [px, -py, z], [-px, -py, z]],
    [[hx, -hy, z], [hx, hy, z], [px, py, z]], [[hx, -hy, z], [px, py, z], [px, -py, z]],
    [[hx, hy, z], [-hx, hy, z], [-px, py, z]], [[hx, hy, z], [-px, py, z], [px, py, z]],
    [[-hx, hy, z], [-hx, -hy, z], [-px, -py, z]], [[-hx, hy, z], [-px, -py, z], [-px, py, z]],
  ];
  return up ? t : t.map(([a, b, c]) => [a, c, b]);
}

/** `L × W × H` box, top at Z0, centred in XY. */
function makeBox(L: number, W: number, H: number): StepModel {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  b.addQuad([-hx, -hy, 0], [hx, -hy, 0], [hx, hy, 0], [-hx, hy, 0]);
  addBlockSides(b, hx, hy, -H, 0);
  return b.build('box');
}

/** Block with a centred `pw × ph × d` rectangular pocket. */
function makeRectPocket(L: number, W: number, H: number, pw: number, ph: number, d: number) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, px = pw / 2, py = ph / 2;
  const topFaceId = b.addFace(frameTris(hx, hy, px, py, 0));
  addBlockSides(b, hx, hy, -H, 0);
  const floorFaceId = b.addQuad([-px, -py, -d], [px, -py, -d], [px, py, -d], [-px, py, -d]);
  const wallFaceIds = [
    b.addQuad([-px, -py, -d], [-px, -py, 0], [px, -py, 0], [px, -py, -d]),
    b.addQuad([px, -py, -d], [px, -py, 0], [px, py, 0], [px, py, -d]),
    b.addQuad([px, py, -d], [px, py, 0], [-px, py, 0], [-px, py, -d]),
    b.addQuad([-px, py, -d], [-px, py, 0], [-px, -py, 0], [-px, -py, -d]),
  ];
  return {model: b.build('rect-pocket'), topFaceId, floorFaceId, wallFaceIds};
}

/** Ring of `segs` points of radius `r` at height `z` around the origin. */
function ringPt(r: number, i: number, segs: number, z: number): V3 {
  const a = (2 * Math.PI * (i % segs)) / segs;
  return [r * Math.cos(a), r * Math.sin(a), z];
}

/** Point on the rectangle `±hx × ±hy` in the direction of ring point `i`. */
function rectPt(hx: number, hy: number, i: number, segs: number, z: number): V3 {
  const a = (2 * Math.PI * (i % segs)) / segs;
  const dx = Math.cos(a), dy = Math.sin(a);
  const t = Math.min(Math.abs(dx) > 1e-9 ? hx / Math.abs(dx) : 1e9, Math.abs(dy) > 1e-9 ? hy / Math.abs(dy) : 1e9);
  return [t * dx, t * dy, z];
}

/** Block with a centred circular pocket of diameter `D` and depth `d`. */
function makeCircPocket(L: number, W: number, H: number, D: number, d: number, segs = 96) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = D / 2;
  const top: Array<[V3, V3, V3]> = [], floor: Array<[V3, V3, V3]> = [], wall: Array<[V3, V3, V3]> = [];
  for (let i = 0; i < segs; i++) {
    const i0 = ringPt(r, i, segs, 0), i1 = ringPt(r, i + 1, segs, 0);
    const f0 = ringPt(r, i, segs, -d), f1 = ringPt(r, i + 1, segs, -d);
    const o0 = rectPt(hx, hy, i, segs, 0), o1 = rectPt(hx, hy, i + 1, segs, 0);
    top.push([i0, o0, o1], [i0, o1, i1]);
    floor.push([[0, 0, -d], f0, f1]);
    wall.push([f0, i0, i1], [f0, i1, f1]);
  }
  b.addFace(top);
  addBlockSides(b, hx, hy, -H, 0);
  const floorFaceId = b.addFace(floor);
  const wallFaceId = b.addFace(wall);
  return {model: b.build('circ-pocket'), floorFaceId, wallFaceId};
}

/** Block with a centred through-hole of diameter `D`. */
function makeThroughHole(L: number, W: number, H: number, D: number, segs = 96) {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = D / 2;
  const top: Array<[V3, V3, V3]> = [], bottom: Array<[V3, V3, V3]> = [], wall: Array<[V3, V3, V3]> = [];
  for (let i = 0; i < segs; i++) {
    const t0 = ringPt(r, i, segs, 0), t1 = ringPt(r, i + 1, segs, 0);
    const b0 = ringPt(r, i, segs, -H), b1 = ringPt(r, i + 1, segs, -H);
    const o0 = rectPt(hx, hy, i, segs, 0), o1 = rectPt(hx, hy, i + 1, segs, 0);
    const p0 = rectPt(hx, hy, i, segs, -H), p1 = rectPt(hx, hy, i + 1, segs, -H);
    top.push([t0, o0, o1], [t0, o1, t1]);
    bottom.push([b0, p1, p0], [b0, b1, p1]);
    wall.push([b0, t0, t1], [b0, t1, b1]);
  }
  const topFaceId = b.addFace(top);
  b.addQuad([-hx, -hy, -H], [hx, -hy, -H], [hx, -hy, 0], [-hx, -hy, 0]);
  b.addQuad([hx, -hy, -H], [hx, hy, -H], [hx, hy, 0], [hx, -hy, 0]);
  b.addQuad([hx, hy, -H], [-hx, hy, -H], [-hx, hy, 0], [hx, hy, 0]);
  b.addQuad([-hx, hy, -H], [-hx, -hy, -H], [-hx, -hy, 0], [-hx, hy, 0]);
  b.addFace(bottom);
  const wallFaceId = b.addFace(wall);
  return {model: b.build('through-hole'), topFaceId, wallFaceId};
}

/** 60 × 40 × 5 mm plate (Z −15…−10) with a 30 × 20 × 10 mm boss on top (Z −10…0). */
function makeBossPlate() {
  const b = new BrepMeshBuilder();
  const bossTopId = b.addQuad([-15, -10, 0], [15, -10, 0], [15, 10, 0], [-15, 10, 0]);
  b.addQuad([-15, -10, -10], [15, -10, -10], [15, -10, 0], [-15, -10, 0]);
  b.addQuad([15, -10, -10], [15, 10, -10], [15, 10, 0], [15, -10, 0]);
  b.addQuad([15, 10, -10], [-15, 10, -10], [-15, 10, 0], [15, 10, 0]);
  b.addQuad([-15, 10, -10], [-15, -10, -10], [-15, -10, 0], [-15, 10, 0]);
  const plateTopId = b.addFace(frameTris(30, 20, 15, 10, -10));
  addBlockSides(b, 30, 20, -15, -10);
  return {model: b.build('boss-plate'), bossTopId, plateTopId};
}

// ------------------------------------------------------------------ Setup, tools & verification helpers

function setupFromModel(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): { setup: CamGenerateSetupPayload, stockBox: StockBox } {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const s: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(s, {...stockOpts});
  const ev = evaluateSetup(s, model, stock);
  const setup: CamGenerateSetupPayload = {
    name: s.name, wcs: s.wcs, basis: ev.basis, originOriented: ev.originOriented,
    stockShape: stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stockBox: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2],
    ...(stock.shape == 'cylinder' || stock.shape == 'tube' ? {round: true} : {}),
    ...(stock.shape == 'tube' && ev.stockInnerDiameter ? {inner: ev.stockInnerDiameter} : {}),
  };
  return {setup, stockBox};
}

function flatTool(diameterMm: number, number = 1, type = 'FLAT'): CamGenerateToolPayload {
  return {
    number, name: `${diameterMm}mm flat 3FL`, type, diameterMm,
    fluteLengthMm: Math.max(18, diameterMm * 3), shankDiameterMm: diameterMm, flutes: 3,
  };
}

function contourOp(extra: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1, name: 'Contour', type: 'contour', toolNumber: 1, faceIds: [], edgeFaces: [],
    side: 'outside', cutDirection: 'climb', ...extra,
  };
}

async function generateOk(input: Parameters<typeof generateNativeContour>[0]): Promise<NativeOpSuccess> {
  const res = await generateNativeContour(input);
  if (!res.ok) throw new Error(`contour failed: ${res.error}`);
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

/** Distinct Z of the level (constant-Z) cutting moves below the stock top, top-down. */
function cutLevels(gm: GCodeModel, top: number): number[] {
  const zs = new Set<number>();
  for (const m of gm.moves) {
    if (m.kind == MoveKind.Rapid || Math.abs(m.z0 - m.z1) > 1e-6 || m.z1 >= top - 1e-6) continue;
    if (!m.arc && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) < 1e-6) continue;
    zs.add(Math.round(m.z1 * 1000) / 1000);
  }
  return [...zs].sort((a, b) => b - a);
}

function samplePoints(m: Move, step = 0.25): Array<[number, number]> {
  if (m.arc) {
    const {cx, cy, r, a0, sweep} = m.arc;
    const n = Math.max(2, Math.ceil((Math.abs(sweep) * r) / step));
    const out: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) out.push([cx + r * Math.cos(a0 + (sweep * i) / n), cy + r * Math.sin(a0 + (sweep * i) / n)]);
    return out;
  }
  return [[m.x0, m.y0], [m.x1, m.y1]];
}

/** Signed area of the closed constant-Z path at `z` (> 0 CCW). */
function signedAreaAtZ(gm: GCodeModel, z: number): number {
  let a = 0;
  for (const m of gm.moves) {
    if (m.kind == MoveKind.Rapid || Math.abs(m.z0 - z) > 1e-6 || Math.abs(m.z1 - z) > 1e-6) continue;
    const pts = samplePoints(m);
    for (let i = 0; i + 1 < pts.length; i++) a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
  }
  return 0.5 * a;
}

/**
 * Vertical plunges below the stock top that go into uncut material: neither in known air (`isAir`) nor down into a
 * groove already cut at least as deep by an earlier cutting move.
 */
function materialPlunges(gm: GCodeModel, top: number, isAir: (x: number, y: number) => boolean): string[] {
  const out: string[] = [];
  const earlier: Move[] = [];
  for (const m of gm.moves) {
    const vertical = !m.arc && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) < 1e-6;
    if (m.kind != MoveKind.Rapid && vertical && m.z1 < m.z0 - 1e-6 && m.z1 < top - 1e-6) {
      const inGroove = earlier.some(e => Math.min(e.z0, e.z1) <= m.z1 + 1e-3
        && samplePoints(e, 0.05).some(([x, y]) => Math.hypot(x - m.x1, y - m.y1) <= 0.06));
      if (!isAir(m.x1, m.y1) && !inGroove) out.push(`line ${m.line}: X${m.x1.toFixed(3)} Y${m.y1.toFixed(3)} Z${m.z1.toFixed(3)}`);
    }
    if (m.kind != MoveKind.Rapid && !vertical) earlier.push(m);
  }
  return out;
}

function countSafeRetracts(lines: string[], minZ: number): number {
  return lines.filter(l => {
    const m = /^G0 Z(-?\d+(?:\.\d+)?)$/.exec(l.trim());
    return m != null && Number(m[1]) >= minZ - 1e-6;
  }).length;
}

/** Exact 2D union of the tool discs swept by the cutting moves reaching `z <= maxZ`. */
function sweptCutRegion(wasm: ManifoldToplevel, gm: GCodeModel, R: number, maxZ: number): CrossSection {
  const parts: CrossSection[] = [];
  const stadium = (x0: number, y0: number, x1: number, y1: number) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) {
      parts.push(wasm.CrossSection.circle(R, 48).translate(x1, y1));
      return;
    }
    const phi = Math.atan2(y1 - y0, x1 - x0);
    const poly: SimplePolygon = [];
    for (let i = 0; i <= 16; i++) {
      const a = phi - Math.PI / 2 + (Math.PI * i) / 16;
      poly.push([x1 + R * Math.cos(a), y1 + R * Math.sin(a)]);
    }
    for (let i = 0; i <= 16; i++) {
      const a = phi + Math.PI / 2 + (Math.PI * i) / 16;
      poly.push([x0 + R * Math.cos(a), y0 + R * Math.sin(a)]);
    }
    parts.push(new wasm.CrossSection([poly], 'Positive'));
  };
  for (const m of gm.moves) {
    if (m.kind == MoveKind.Rapid || Math.min(m.z0, m.z1) > maxZ + 1e-4) continue;
    const pts = samplePoints(m, 0.3);
    for (let i = 0; i + 1 < pts.length; i++) stadium(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
  }
  const merged = unionCrossSections(wasm, parts);
  for (const p of parts) if (p !== merged) p.delete();
  return merged;
}

function areaOf(cs: CrossSection): number {
  return cs.isEmpty() ? 0 : cs.area();
}

function rectCS(wasm: ManifoldToplevel, hx: number, hy: number): CrossSection {
  return crossSectionFromPolys(wasm, [[[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]]], 'Positive');
}

function arcRadii(lines: string[]): number[] {
  return lines.filter(l => /^G[23]\b/.test(l)).map(l => {
    const i = Number(/I(-?[\d.]+)/.exec(l)![1]), j = Number(/J(-?[\d.]+)/.exec(l)![1]);
    return Math.hypot(i, j);
  });
}

// ------------------------------------------------------------------ Tests

describe('nativeContour ([R115], [R116], [R132], [R159])', () => {
  beforeAll(async () => {
    await loadManifold();
  });

  test('[E52] [R115] needs a tool diameter; any endmill type with one is accepted', async () => {
    const model = makeBox(40, 30, 10);
    const {setup} = setupFromModel(model);
    for (const bad of [0, -3, NaN]) {
      const res = await generateNativeContour({op: contourOp({}), tool: {...flatTool(6), diameterMm: bad}, setup, model});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/has no valid diameter/);
    }
    for (const type of ['FLAT', 'BALL', 'BULL', '']) {
      const res = await generateNativeContour({op: contourOp({stepdownMm: 5}), tool: flatTool(6, 1, type), setup, model});
      expect(res.ok).toBe(true);
    }
    const missing = await generateNativeContour({op: contourOp({faceIds: [999]}), tool: flatTool(6), setup, model});
    expect(missing.ok).toBe(false);
  });

  test('[E53] [R116] outside contour of rounded-cube.step with a 3 mm flat: valid FluidNC G-code with corner arcs', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/rounded-cube.step')));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
    const {setup, stockBox} = setupFromModel(model);
    const tool: CamGenerateToolPayload = {number: 1, name: '3mm flat 2FL', type: 'FLAT', diameterMm: 3};
    const op = contourOp({name: 'Outer contour', stepdownMm: 2, spindleRpm: 14000, feedMmPerMin: 800});

    const t0 = performance.now();
    const res = await generateOk({op, tool, setup, model});
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1000);
    expect(res.spindleRpm).toBe(14000);
    expect(res.gcodeLines[0]).toBe('G0 Z5.000');
    expect(res.gcodeLines[res.gcodeLines.length - 1]).toBe('G0 Z5.000');
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    const {gcode, gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(gcode).toContain('(STOCK L=10.000 W=10.000 H=10.000)\nG0 G54 G17 G21 G40 G90 G94');
    expect(gcode).toContain('(TOOL T1 TYPE=FLAT D=3.000)');
    expect(gcode).not.toMatch(/G43\s*H/);
    expect(gcode).toContain('M3 S14000\nG4 P3');

    // FreeCAD reference (Path.Op.Profile): the whole-part outline down to the stock bottom, 2 mm steps
    expect(cutLevels(gm, stockBox.top)).toEqual([-2, -4, -6, -8, -10]);
    // 4 exact tool-radius corner arcs per level, climb = CW (G2) around the outside
    const arcs = res.gcodeLines.filter(l => /^G[23]\b/.test(l));
    expect(arcs.length).toBe(20);
    expect(arcs.every(l => l.startsWith('G2'))).toBe(true);
    for (const r of arcRadii(res.gcodeLines)) expect(r).toBeCloseTo(1.5, 3);
    expect(signedAreaAtZ(gm, -10)).toBeLessThan(0);
    // offset R = 1.5 outside the 10 x 10 outline
    const feedXY = gm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -0.5);
    expect(Math.max(...feedXY.map(m => Math.max(Math.abs(m.x1), Math.abs(m.y1))))).toBeCloseTo(6.5, 3);
    // plunges only in air outside the stock; the tool stays down between levels
    expect(materialPlunges(gm, stockBox.top, (x, y) => Math.max(Math.abs(x), Math.abs(y)) >= 5 + 1.5 - 0.02)).toEqual([]);
    expect(countSafeRetracts(res.gcodeLines, stockBox.top + 5)).toBe(2);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R115] [R116] inside contour of a rectangular pocket floor leaves stockToLeaveMm on the walls, ramping in', async () => {
    const {model, floorFaceId} = makeRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = await generateOk({
      op: contourOp({side: 'inside', faceIds: [floorFaceId], stepdownMm: 4, stockToLeaveMm: 0.3}), tool, setup, model,
    });
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-4, -8]);
    expect(signedAreaAtZ(gm, -8)).toBeGreaterThan(0); // climb inside = CCW
    // no plunge into the uncut pocket: ramps along the profile
    expect(materialPlunges(gm, stockBox.top, () => false)).toEqual([]);
    expect(res.message).toMatch(/ramped/);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(3000);

    // walls at exactly 0.3 mm, no gouge into them
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -7.9);
    const bb = cut.bounds();
    expect(15 - bb.max[0]).toBeCloseTo(0.3, 2);
    expect(bb.min[0] + 15).toBeCloseTo(0.3, 2);
    expect(10 - bb.max[1]).toBeCloseTo(0.3, 2);
    expect(bb.min[1] + 10).toBeCloseTo(0.3, 2);
    const outside = cut.subtract(rectCS(wasm, 14.7 + 0.005, 9.7 + 0.005));
    expect(areaOf(outside)).toBeLessThan(1e-3);
    outside.delete();
    cut.delete();
  });

  test('[R115] inside contour of a circular pocket: exact G3 arcs, helical ramp, stockToLeaveMm on the wall', async () => {
    const {model, floorFaceId} = makeCircPocket(80, 40, 20, 16, 6);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const res = await generateOk({
      op: contourOp({side: 'inside', faceIds: [floorFaceId], stepdownMm: 3, stockToLeaveMm: 0.2}), tool, setup, model,
    });
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-3, -6]);
    // full circle of radius 8 − 3 − 0.2 = 4.8 in CCW (climb) G3 arcs, ramped helically (G3 with Z)
    expect(res.gcodeLines.some(l => /^G2\b/.test(l))).toBe(false);
    expect(res.gcodeLines.some(l => /^G3\b.*Z-/.test(l))).toBe(true);
    for (const r of arcRadii(res.gcodeLines)) expect(r).toBeCloseTo(4.8, 2);
    expect(materialPlunges(gm, stockBox.top, () => false)).toEqual([]);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -5.9);
    const bb = cut.bounds();
    expect(8 - bb.max[0]).toBeGreaterThan(0.17);
    expect(8 - bb.max[0]).toBeLessThan(0.23);
    expect(8 + bb.min[1]).toBeGreaterThan(0.17);
    cut.delete();
  });

  test('[R115] edge loops take priority and faceIds only set the depth (pocket rim edges + floor face)', async () => {
    const {model, topFaceId, floorFaceId} = makeRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const rim = getWorkEdges(model, setup).filter(e => e.faceIds.includes(topFaceId)
      && Math.abs(e.bounds.max[2]) < 1e-3 && Math.max(Math.abs(e.bounds.min[0]), Math.abs(e.bounds.max[0])) < 15.01
      && Math.max(Math.abs(e.bounds.min[1]), Math.abs(e.bounds.max[1])) < 10.01);
    expect(rim.length).toBe(4);
    const edgeFaces = rim.map(e => [e.faceIds[0], e.faceIds[1]] as [number, number]);
    const res = await generateOk({
      op: contourOp({side: 'inside', edgeFaces, faceIds: [floorFaceId], stepdownMm: 3}), tool, setup, model,
    });
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    // reference top = rim Z0, final depth = the floor face (touchnc_cam.py lines 4474-4477)
    expect(cutLevels(gm, stockBox.top)).toEqual([-3, -6, -8]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -7.9);
    const bb = cut.bounds();
    expect(bb.max[0]).toBeCloseTo(15, 2);
    expect(bb.max[1]).toBeCloseTo(10, 2);
    cut.delete();

    // Without the face only the rim's own Z is used (FreeCAD default depth of a top edge loop: one pass at Z0)
    const noDepth = await generateOk({op: contourOp({side: 'inside', edgeFaces, stepdownMm: 3}), tool, setup, model});
    const nd = runAndValidate(setup, stockBox, tool, noDepth);
    expect(nd.errors).toEqual([]);
    expect(cutLevels(nd.gm, stockBox.top + 1)).toEqual([0]);
  });

  test('[R115] outside contour of a boss by its top edges, depth from the plate face; never gouges the plate', async () => {
    const {model, bossTopId, plateTopId} = makeBossPlate();
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const edgeFaces = getWorkEdges(model, setup)
      .filter(e => e.faceIds.includes(bossTopId) && e.faceIds.length == 2)
      .map(e => [e.faceIds[0], e.faceIds[1]] as [number, number]);
    expect(edgeFaces.length).toBe(4);
    const res = await generateOk({op: contourOp({edgeFaces, faceIds: [plateTopId], stepdownMm: 4}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-4, -8, -10]);
    expect(signedAreaAtZ(gm, -10)).toBeLessThan(0);
    for (const r of arcRadii(res.gcodeLines)) expect(r).toBeCloseTo(3, 3);
    // the tool never enters the boss; plunges only in air (outside the stock) with a short lead-in
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -0.05);
    const boss = rectCS(wasm, 15 - 0.005, 10 - 0.005);
    expect(areaOf(cut.intersect(boss))).toBeLessThan(1e-3);
    expect(materialPlunges(gm, stockBox.top, (x, y) => Math.abs(x) >= 33 - 0.02 || Math.abs(y) >= 23 - 0.02)).toEqual([]);
    expect(res.message).toMatch(/lead-in/);
    boss.delete();
    cut.delete();

    // depthMm through the plate: refused instead of gouging the plate (FreeCAD would cut through it)
    const deep = await generateNativeContour({op: contourOp({faceIds: [bossTopId], depthMm: 12, stepdownMm: 6}), tool, setup, model});
    expect(deep.ok).toBe(false);
    if (!deep.ok) expect(deep.error).toMatch(/covered by part material/);
  });

  test('[R115] climb is CW outside / CCW inside; conventional reverses both', async () => {
    const box = makeBox(40, 30, 10);
    const b = setupFromModel(box);
    const pocket = makeRectPocket(80, 40, 20, 30, 20, 8);
    const p = setupFromModel(pocket.model);
    const tool = flatTool(6);
    const area = async (model: StepModel, s: { setup: CamGenerateSetupPayload, stockBox: StockBox }, op: CamGenerateOpPayload) => {
      const res = await generateOk({op, tool, setup: s.setup, model});
      const {gm, errors} = runAndValidate(s.setup, s.stockBox, tool, res);
      expect(errors).toEqual([]);
      const levels = cutLevels(gm, s.stockBox.top);
      return {area: signedAreaAtZ(gm, levels[levels.length - 1]), lines: res.gcodeLines};
    };
    const outClimb = await area(box, b, contourOp({stepdownMm: 10}));
    const outConv = await area(box, b, contourOp({stepdownMm: 10, cutDirection: 'conventional'}));
    expect(outClimb.area).toBeLessThan(0);
    expect(outConv.area).toBeGreaterThan(0);
    expect(outClimb.lines.filter(l => /^G[23]\b/.test(l)).every(l => l.startsWith('G2'))).toBe(true);
    expect(outConv.lines.filter(l => /^G[23]\b/.test(l)).every(l => l.startsWith('G3'))).toBe(true);
    const inClimb = await area(pocket.model, p, contourOp({side: 'inside', faceIds: [pocket.floorFaceId], stepdownMm: 8}));
    const inConv = await area(pocket.model, p, contourOp({side: 'inside', faceIds: [pocket.floorFaceId], stepdownMm: 8, cutDirection: 'conventional'}));
    expect(inClimb.area).toBeGreaterThan(0);
    expect(inConv.area).toBeLessThan(0);
  });

  test('[R132] multi-level stepdown keeps the tool down between levels; keepToolDown false retracts every pass', async () => {
    const {model, floorFaceId} = makeRectPocket(80, 40, 20, 30, 20, 8);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);
    const op = contourOp({side: 'inside', faceIds: [floorFaceId], stepdownMm: 2, stockToLeaveMm: 0.1});
    const down = await generateOk({op, tool, setup, model});
    const dv = runAndValidate(setup, stockBox, tool, down);
    expect(dv.errors).toEqual([]);
    expect(cutLevels(dv.gm, stockBox.top)).toEqual([-2, -4, -6, -8]);
    // one approach + one final retract: the tool ramps from level to level along the profile
    expect(countSafeRetracts(down.gcodeLines, stockBox.top + 5)).toBe(2);
    expect(materialPlunges(dv.gm, stockBox.top, () => false)).toEqual([]);

    const up = await generateOk({op: {...op, keepToolDown: false}, tool, setup, model});
    const uv = runAndValidate(setup, stockBox, tool, up);
    expect(uv.errors).toEqual([]);
    expect(countSafeRetracts(up.gcodeLines, stockBox.top + 5)).toBe(5);
    // after a retract the tool returns down the cut groove and ramps on: still no plunge into material
    expect(materialPlunges(uv.gm, stockBox.top, () => false)).toEqual([]);
    const mesh = await simulateStock(uv.gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
  });

  test('[R115] outside contour in oversized stock plunges in air outside the stock and leads in', async () => {
    const model = makeBox(40, 30, 15);
    const {setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'fixed', lengthMm: 46, widthMm: 36, heightMm: 15, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
    });
    const tool = flatTool(6);
    const res = await generateOk({op: contourOp({depthMm: 10, stepdownMm: 5, stockToLeaveMm: 0.2}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-5, -10]);
    expect(res.message).toMatch(/lead-in/);
    expect(materialPlunges(gm, stockBox.top, (x, y) => Math.abs(x) >= 23 + 3 - 0.02 || Math.abs(y) >= 18 + 3 - 0.02)).toEqual([]);
    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -9.9);
    const part = rectCS(wasm, 20, 15);
    const block = part.offset(0.2 - 0.005, 'Round', 2, 128);
    expect(areaOf(cut.intersect(block))).toBeLessThan(1e-3); // 0.2 mm left on the walls
    const near = part.offset(0.2 + 0.01, 'Round', 2, 128);
    expect(areaOf(cut.intersect(near))).toBeGreaterThan(0.5); // ...and the walls are reached
    part.delete();
    block.delete();
    near.delete();
    cut.delete();
  });

  test('[R115] inside contour without targets finishes through-holes only; a part without holes is refused', async () => {
    const {model} = makeThroughHole(50, 30, 12, 10);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(4);
    const res = await generateOk({op: contourOp({side: 'inside', stepdownMm: 6}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-6, -12]);
    expect(res.message).toMatch(/through-holes only/);
    const cutting = gm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -0.01);
    for (const m of cutting) expect(Math.hypot(m.x1, m.y1)).toBeLessThan(3 + 1e-3);
    for (const r of arcRadii(res.gcodeLines)) expect(r).toBeCloseTo(3, 2);

    const none = await generateNativeContour({op: contourOp({side: 'inside'}), tool, setup: setupFromModel(makeBox(20, 20, 5)).setup, model: makeBox(20, 20, 5)});
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toMatch(/through-holes/);

    // outside without targets profiles only the outer outline (FreeCAD processHoles = False)
    const out = await generateOk({op: contourOp({stepdownMm: 12}), tool, setup, model});
    const ov = runAndValidate(setup, stockBox, tool, out);
    expect(ov.errors).toEqual([]);
    expect(ov.gm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -0.01).every(m => Math.abs(m.x1) > 26.9 || Math.abs(m.y1) > 16.9)).toBe(true);
  });

  test('[R115] a single vertical wall face gives an open pass on its air side', async () => {
    const model = makeBox(40, 30, 10);
    const {setup, stockBox} = setupFromModel(model);
    const wall = getWorkFaces(model, setup).find(f => f.normal && f.normal[0] > 0.99)!;
    const tool = flatTool(6);
    const res = await generateOk({op: contourOp({faceIds: [wall.id], stepdownMm: 5}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-5, -10]);
    const cutting = gm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -0.01 && Math.abs(m.z0 - m.z1) < 1e-6);
    expect(cutting.length).toBeGreaterThan(0);
    for (const m of cutting) expect(m.x1).toBeCloseTo(23, 3);
    // climb: part on the right while travelling along X+ at x = 23 → moving towards −Y
    expect(cutting.every(m => m.y1 <= m.y0 + 1e-6)).toBe(true);
  });

  test('[E115] [R115] an open wall ending at the stock sides extends past both ends: plunges in air, no zig-zag ramp', async () => {
    const model = makeBox(40, 30, 10);
    const {setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'fixed', lengthMm: 46, widthMm: 30, heightMm: 10, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
    });
    const wall = getWorkFaces(model, setup).find(f => f.normal && f.normal[0] > 0.99)!;
    const tool = flatTool(6);
    const res = await generateOk({op: contourOp({faceIds: [wall.id], stepdownMm: 5}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(res.message ?? '').not.toMatch(/ramped/);
    expect(materialPlunges(gm, stockBox.top, (_x, y) => Math.abs(y) >= 15 + 3 - 0.02)).toEqual([]);
    const cutting = gm.moves.filter(m => m.kind != MoveKind.Rapid && m.z1 < -0.01 && Math.abs(m.z0 - m.z1) < 1e-6);
    for (const m of cutting) expect(m.x1).toBeCloseTo(23, 3);
    const ys = cutting.flatMap(m => [m.y0, m.y1]);
    expect(Math.max(...ys)).toBeGreaterThanOrEqual(18 - 0.02);  // starts with the whole cutter off the stock
    expect(Math.min(...ys)).toBeLessThanOrEqual(-18 + 0.02);    // and leaves it completely at the far end
  });

  const bodyStepPath = path.resolve(__dirname, '../../../models/Body.STEP');
  const testBody = fs.existsSync(bodyStepPath) ? test : test.skip;
  const topStepPath = path.resolve(__dirname, '../../../models/Top.STEP');
  const testTop = fs.existsSync(topStepPath) ? test : test.skip;

  testTop('[E116] [R115] Top.STEP curved open edge (faces 9/14): one open pass per level, entered in air, no ramps', async () => {
    const bytes = new Uint8Array(fs.readFileSync(topStepPath));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occt = await require('occt-import-js')();
    const model = buildStepModel(occt.ReadStepFile(bytes, null), 'Top.STEP', 'local');
    const {setup} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
    });
    const res = await generateOk({
      op: contourOp({faceIds: [], edgeFaces: [[9, 14]], side: 'outside', depthMm: 12.7, stepdownMm: 3.175, stockToLeaveMm: 0.2}),
      tool: flatTool(6.35), setup, model,
    });
    expect(res.message).toMatch(/0 loop\(s\) \+ 1 open path\(s\)/);
    expect(res.message ?? '').not.toMatch(/ramped/);
  });

  testBody('[R115] [R116] Body.STEP bayonet recess (Face 29, tube Ø84.8/Ø59.1, T1 6.35 mm): inside finish contour, 0 errors, nothing cut under the lugs', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(bodyStepPath));
    const model = buildStepModel(occt.ReadStepFile(bytes, null), 'Body.STEP', 'local');
    const {setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {
        shape: 'tube', mode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 27,
        marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const tool = flatTool(6.35);
    const op = contourOp({
      id: 10, name: 'Bayonet finish', side: 'inside', faceIds: [29], depthMm: 10.2, stepdownMm: 5.1,
    });
    const t0 = performance.now();
    const res = await generateOk({op, tool, setup, model});
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2000);

    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    expect(cutLevels(gm, stockBox.top)).toEqual([-5.1, -10.2]);
    // exact arcs of the offset recess wall (R38.4 − 3.175) and lug faces (R34.8 − 3.175), CCW climb
    const radii = arcRadii(res.gcodeLines);
    expect(radii.some(r => Math.abs(r - 35.225) < 0.01)).toBe(true);
    expect(radii.some(r => Math.abs(r - 31.625) < 0.01)).toBe(true);
    expect(signedAreaAtZ(gm, -10.2)).toBeGreaterThan(0);
    // plunges only in the open tube bore (Ø59.1), led in to the wall; the tool stays down between levels
    expect(materialPlunges(gm, stockBox.top, (x, y) => Math.hypot(x, y) <= 29.55 - 3.175 + 0.02)).toEqual([]);
    expect(countSafeRetracts(res.gcodeLines, stockBox.top + 5)).toBe(2);

    const mesh = await simulateStock(gm, stockBox);
    expect(mesh.issues ?? []).toEqual([]);

    // nothing cut under the bayonet lugs or into the walls above the Face 29 floor (Z −10.2); the shadow is
    // shrunk by the mesh chord tolerance since the toolpath follows the exact walls, not their facets
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, tool.diameterMm / 2, -0.05);
    const shadow = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const solidAbove = shadow.offset(-0.05, 'Round', 2, 64);
    shadow.delete();
    const gouge = cut.intersect(solidAbove);
    const gougeArea = areaOf(gouge);
    expect(gougeArea).toBeLessThan(0.05);
    // ...while the recess wall itself is reached (finish pass, 0 stock to leave)
    let maxR = 0;
    for (const poly of cut.toPolygons()) for (const [x, y] of poly) maxR = Math.max(maxR, Math.hypot(x, y));
    expect(maxR).toBeGreaterThan(38.4 - 0.03);
    expect(maxR).toBeLessThan(38.4 + 0.03);
    gouge.delete();
    solidAbove.delete();
    cut.delete();
    // eslint-disable-next-line no-console
    console.log(`[Body.STEP contour] time=${ms.toFixed(1)}ms moves=${res.moves} cycle=${res.cycleTime} gougeArea=${gougeArea.toFixed(4)}mm² maxR=${maxR.toFixed(3)}`);
  });
});
