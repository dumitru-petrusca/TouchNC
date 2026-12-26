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
import {remapCamModel} from '../../step/camModel';
import {buildModel, GCodeModel, Move, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {
  assembleNativeProgram, CHORD_TOL, chordCountForArc, crossSectionFromPolys, getWorkEdges, getWorkFaces, loadManifold,
  MAX_CHORD_MM, NativeOpSuccess,
  overhangShadowCrossSection, unionCrossSections,
} from './nativeCamCommon';
import {generateNativeContour} from './nativeContour';
import {NativeIpw} from './nativeIpw';
import type {StartSolidMesh} from './nativeStartSolid';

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
    name: s.name, basis: ev.basis, originOriented: ev.originOriented,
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

  test('[E53] [R116] [R282] outside contour of rounded-cube.step with a 3 mm flat: valid FluidNC G-code with corner arcs', async () => {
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
    expect(gcode).toContain('(STOCK L=10.000 W=10.000 H=10.000 X=-5.000 Y=-5.000 Z=-10.000)\nG0 G54 G17 G21 G40 G90 G94');
    expect(gcode).toContain('(TOOL T1 TYPE=FLAT D=3.000)');
    expect(gcode).not.toMatch(/G43\s*H/);
    expect(gcode).toContain('M3 S14000\nG4 P3');

    // expected: the whole-part outline down to the stock bottom, 2 mm steps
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
    // reference top = rim Z0, final depth = the floor face
    expect(cutLevels(gm, stockBox.top)).toEqual([-3, -6, -8]);
    const wasm = await loadManifold();
    const cut = sweptCutRegion(wasm, gm, 3, -7.9);
    const bb = cut.bounds();
    expect(bb.max[0]).toBeCloseTo(15, 2);
    expect(bb.max[1]).toBeCloseTo(10, 2);
    cut.delete();

    // Without the face only the rim's own Z is used (default depth of a top edge loop: one pass at Z0)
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

    // depthMm through the plate: refused instead of cutting through the plate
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

    // outside without targets profiles only the outer outline (inner holes are not profiled)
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
  const topStepPath = path.resolve(__dirname, '../../step/testdata/top-curved-wall.step');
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

  testTop('[E350] [R350] Top.STEP edge 33 (R42.4 concave wall): one exact G3 of radius 42.4 − 3.175 about the exact centre, tangent lead-in and exit, no G1 chords', async () => {
    const bytes = new Uint8Array(fs.readFileSync(topStepPath));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, null), 'Top.STEP', 'local');
    const {setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'auto', marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
    });
    const edge = getWorkEdges(model, setup).find(e => e.id == 33)!;
    expect(edge.kind).toBe('circular');
    const tool = flatTool(6.35);
    const res = await generateOk({
      op: contourOp({edgeFaces: [[edge.faceIds[0], edge.faceIds[1]]], side: 'outside', depthMm: 12.7, stepdownMm: 12.7}),
      tool, setup, model,
    });
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    const z = cutLevels(gm, stockBox.top)[0];
    const cutting = gm.moves.filter(m => m.kind != MoveKind.Rapid && Math.abs(m.z0 - z) < 1e-6 && Math.abs(m.z1 - z) < 1e-6
      && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6);
    // lead-in line, one arc, exit line: at most 3 motion blocks, the curve itself all G2/G3
    expect(cutting.length).toBeLessThanOrEqual(3);
    const arcs = cutting.filter(m => m.arc);
    expect(arcs.length).toBe(1);
    const a = arcs[0].arc!;
    expect(a.r).toBeCloseTo(42.4 - 3.175, 2);
    expect(Math.hypot(a.cx - edge.center![0], a.cy - edge.center![1])).toBeLessThan(0.002);
    const lines = res.gcodeLines.filter(l => /^G[23]\b/.test(l));
    expect(lines.every(l => l.startsWith('G3'))).toBe(true);   // climb, tool inside the concave circle
    // the lead-in and exit lines are tangent to the arc
    for (const m of cutting.filter(c => !c.arc)) {
      const onArc = Math.abs(Math.hypot(m.x1 - a.cx, m.y1 - a.cy) - a.r) < 0.002 ? [m.x1, m.y1] : [m.x0, m.y0];
      const dx = m.x1 - m.x0, dy = m.y1 - m.y0, L = Math.hypot(dx, dy);
      const radial = [(onArc[0] - a.cx) / a.r, (onArc[1] - a.cy) / a.r];
      expect(Math.abs((dx * radial[0] + dy * radial[1]) / L)).toBeLessThan(0.002);
    }
  });

  test('[R351] exact arcs that must become G1 chords: sagitta <= CHORD_TOL (0.005 mm), chords <= 1 mm', () => {
    expect(CHORD_TOL).toBe(0.005);
    expect(MAX_CHORD_MM).toBe(1);
    for (const [r, sweep] of [[39.4, 1.2], [3, Math.PI], [0.5, 2 * Math.PI], [500, 0.1], [0.004, 1]]) {
      const n = chordCountForArc(r, sweep);
      const chord = 2 * r * Math.sin(sweep / n / 2);
      const sag = r * (1 - Math.cos(sweep / n / 2));
      expect(sag).toBeLessThanOrEqual(CHORD_TOL + 1e-12);
      expect(chord).toBeLessThanOrEqual(MAX_CHORD_MM + 1e-12);
    }
  });

  test('[E354] [R352] [R351] a gentle curved edge on the fine CAM model: emitted G1 chords stay within CHORD_TOL of the true offset curve', async () => {
    // open top edge y = 0.5·sin(x/10), x ∈ [−30, 30] (curvature ≤ 0.005/mm: arcs do not fit near the inflections)
    const curveY = (x: number) => 0.5 * Math.sin(x / 10);
    const build = (n: number) => {
      const b = new BrepMeshBuilder();
      const top: V3[] = Array.from({length: n + 1}, (_, i) => {
        const x = -30 + (60 * i) / n;
        return [x, curveY(x), 0];
      });
      const bot: V3[] = top.map(([x, y]) => [x, y, -8]);
      const topTris: Array<[V3, V3, V3]> = [[[0, -10, 0], [30, -10, 0], top[n]], [[0, -10, 0], top[0], [-30, -10, 0]]];
      const botTris: Array<[V3, V3, V3]> = [[[0, -10, -8], bot[n], [30, -10, -8]], [[0, -10, -8], [-30, -10, -8], bot[0]]];
      const wall: Array<[V3, V3, V3]> = [];
      for (let i = 0; i < n; i++) {
        topTris.push([[0, -10, 0], top[i + 1], top[i]].reverse() as [V3, V3, V3]);
        botTris.push([[0, -10, -8], bot[i], bot[i + 1]].reverse() as [V3, V3, V3]);
        wall.push([bot[i + 1], bot[i], top[i]], [bot[i + 1], top[i], top[i + 1]]);
      }
      const topId = b.addFace(topTris);
      b.addFace(botTris);
      const wallId = b.addFace(wall);
      b.addQuad([30, -10, -8], bot[n], top[n], [30, -10, 0]);
      b.addQuad([-30, -10, -8], [30, -10, -8], [30, -10, 0], [-30, -10, 0]);
      b.addQuad(bot[0], [-30, -10, -8], [-30, -10, 0], top[0]);
      return {model: b.build(`sine-${n}`), topId, wallId};
    };
    const coarse = build(20);   // 3 mm chords: up to 0.006 mm off the true curve
    const fine = build(60);     // 1 mm chords: <= 0.001 mm off (as the fine CAM tessellation, <= 0.004 mm)
    const remap = remapCamModel(coarse.model, fine.model)!;
    expect(remap).not.toBeNull();
    expect(remap.coarseEdgeIds).toEqual([]);
    const model = remap.model;
    const {setup, stockBox} = setupFromModel(model);
    const edge = getWorkEdges(model, setup).find(e => e.faceIds.includes(fine.topId) && e.faceIds.includes(fine.wallId))!;
    expect(edge.kind).toBe('curved');
    const tool = flatTool(6);
    const res = await generateOk({op: contourOp({edgeFaces: [[fine.topId, fine.wallId]], depthMm: 8, stepdownMm: 8}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    // work → model offset from the edge's first point
    const p0 = edge.points[0], m0 = fine.model.edges.find(e => e.id == edge.id)!.points;
    const dx = p0[0] - m0[0], dy = p0[1] - m0[1];
    const distToCurve = (x: number, y: number) => {
      const px = x - dx, py = y - dy;
      let best = Infinity;
      for (let k = 0; k <= 6000; k++) {
        const cx = -30 + (60 * k) / 6000;
        best = Math.min(best, Math.hypot(px - cx, py - curveY(cx)));
      }
      return best;
    };
    const z = cutLevels(gm, stockBox.top)[0];
    const chords = gm.moves.filter(m => m.kind != MoveKind.Rapid && !m.arc && Math.abs(m.z0 - z) < 1e-6 && Math.abs(m.z1 - z) < 1e-6
      && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-3
      && Math.abs(distToCurve(m.x0, m.y0) - 3) < 0.02 && Math.abs(distToCurve(m.x1, m.y1) - 3) < 0.02);
    expect(chords.length).toBeGreaterThan(0);
    let maxSag = 0;
    for (const m of chords) {
      for (const t of [0.25, 0.5, 0.75]) {
        maxSag = Math.max(maxSag, Math.abs(distToCurve(m.x0 + (m.x1 - m.x0) * t, m.y0 + (m.y1 - m.y0) * t) - 3));
      }
    }
    expect(maxSag).toBeLessThanOrEqual(CHORD_TOL);
  });

  test('[E351] [R350] exact circular edges: outside/inside × climb/conventional loops and a partial arc are exact G2/G3 on R ± toolR, no G1 chords', async () => {
    const N = 24;   // coarse tessellation: 15° chords, sagitta 0.10 mm on R12
    const tool = flatTool(6);
    const onCircle = (x: number, y: number, cx: number, cy: number, r: number) => Math.abs(Math.hypot(x - cx, y - cy) - r) < 0.05;
    /** `dr`: tool-centre radius offset (+3 outside, −3 inside); centre and radius from the exact work edge. */
    const check = async (model: StepModel, op: CamGenerateOpPayload, dr: number, g: 'G2' | 'G3') => {
      const {setup, stockBox} = setupFromModel(model);
      const [fa, fb] = op.edgeFaces![0];
      const edge = getWorkEdges(model, setup).find(e => e.faceIds.includes(fa) && e.faceIds.includes(fb))!;
      expect(edge.kind).toBe('circular');
      const [cx, cy] = edge.center!;
      const r = edge.radius! + dr;
      const res = await generateOk({op, tool, setup, model});
      const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      expect(gm.badArcs).toEqual([]);
      const levels = cutLevels(gm, stockBox.top);
      const z = levels[levels.length - 1];
      const atZ = gm.moves.filter(m => m.kind != MoveKind.Rapid && Math.abs(m.z0 - z) < 1e-6 && Math.abs(m.z1 - z) < 1e-6
        && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6);
      const arcs = atZ.filter(m => m.arc);
      expect(arcs.length).toBeGreaterThanOrEqual(1);
      for (const m of arcs) {
        expect(m.arc!.r).toBeCloseTo(r, 2);
        expect(Math.hypot(m.arc!.cx - cx, m.arc!.cy - cy)).toBeLessThan(0.003);   // I/J rounded to 0.001
      }
      // no G1 chord on the circle: no line move has both ends on it
      const chords = atZ.filter(m => !m.arc && onCircle(m.x0, m.y0, cx, cy, r) && onCircle(m.x1, m.y1, cx, cy, r));
      expect(chords).toEqual([]);
      const words = res.gcodeLines.filter(l => /^G[23]\b/.test(l)).map(l => l.slice(0, 2));
      expect(new Set(words)).toEqual(new Set([g]));
      return {arcs, setup};
    };
    // (a) cylinder boss R12 on a plate, by its top edge loop: outside, R + 3
    const cb = new BrepMeshBuilder();
    const top: Array<[V3, V3, V3]> = [], wall: Array<[V3, V3, V3]> = [], plate: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < N; i++) {
      const t0 = ringPt(12, i, N, 0), t1 = ringPt(12, i + 1, N, 0);
      const b0 = ringPt(12, i, N, -10), b1 = ringPt(12, i + 1, N, -10);
      const o0 = rectPt(30, 30, i, N, -10), o1 = rectPt(30, 30, i + 1, N, -10);
      top.push([[0, 0, 0], t0, t1]);
      wall.push([b0, b1, t1], [b0, t1, t0]);
      plate.push([b0, o0, o1], [b0, o1, b1]);
    }
    const bossTopId = cb.addFace(top);
    const bossWallId = cb.addFace(wall);
    const plateId = cb.addFace(plate);
    addBlockSides(cb, 30, 30, -15, -10);
    const boss = cb.build('cyl-boss-plate');
    const bossEdge: [number, number] = [bossTopId, bossWallId];
    const full = await check(boss, contourOp({edgeFaces: [bossEdge], faceIds: [plateId], stepdownMm: 10}), 3, 'G2');
    // a full circle is split into (at least) two arcs
    expect(full.arcs.length).toBeGreaterThanOrEqual(2);
    await check(boss, contourOp({edgeFaces: [bossEdge], faceIds: [plateId], stepdownMm: 10, cutDirection: 'conventional'}), 3, 'G3');
    // (b) through-hole Ø24 by its top edge loop: inside, R − 3
    const hole = makeThroughHole(60, 60, 10, 24, N);
    const holeEdge = getWorkEdges(hole.model, setupFromModel(hole.model).setup)
      .find(e => e.faceIds.includes(hole.topFaceId) && e.faceIds.includes(hole.wallFaceId))!;
    expect(holeEdge.kind).toBe('circular');
    const holeFaces: [number, number] = [holeEdge.faceIds[0], holeEdge.faceIds[1]];
    await check(hole.model, contourOp({edgeFaces: [holeFaces], side: 'inside', depthMm: 10, stepdownMm: 10}), -3, 'G3');
    await check(hole.model, contourOp({edgeFaces: [holeFaces], side: 'inside', depthMm: 10, stepdownMm: 10, cutDirection: 'conventional'}), -3, 'G2');
    // (c) partial arc: the open semicircular top edge of a D-shape (R8 about (10, 0)), R + 3
    const db = new BrepMeshBuilder();
    const M = 12;
    const arcTop: V3[] = Array.from({length: M + 1}, (_, i) => {
      const a = -Math.PI / 2 + (Math.PI * i) / M;
      return [10 + 8 * Math.cos(a), 8 * Math.sin(a), 0];
    });
    const arcBot: V3[] = arcTop.map(([x, y]) => [x, y, -8]);
    const dTop: Array<[V3, V3, V3]> = [[[0, -8, 0], arcTop[0], arcTop[M]], [[0, -8, 0], arcTop[M], [0, 8, 0]]];
    const dBot: Array<[V3, V3, V3]> = [[[0, -8, -8], arcBot[M], arcBot[0]], [[0, -8, -8], [0, 8, -8], arcBot[M]]];
    const dWall: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < M; i++) {
      dTop.push([[10, 0, 0], arcTop[i], arcTop[i + 1]]);
      dBot.push([[10, 0, -8], arcBot[i + 1], arcBot[i]]);
      dWall.push([arcBot[i], arcBot[i + 1], arcTop[i + 1]], [arcBot[i], arcTop[i + 1], arcTop[i]]);
    }
    const dTopId = db.addFace(dTop);
    db.addFace(dBot);
    const dWallId = db.addFace(dWall);
    db.addQuad([0, -8, -8], arcBot[0], arcTop[0], [0, -8, 0]);
    db.addQuad(arcBot[M], [0, 8, -8], [0, 8, 0], arcTop[M]);
    db.addQuad([0, 8, -8], [0, -8, -8], [0, -8, 0], [0, 8, 0]);
    const dModel = db.build('d-partial-arc');
    for (const [dir, g] of [['climb', 'G2'], ['conventional', 'G3']] as const) {
      const {arcs} = await check(dModel, contourOp({edgeFaces: [[dTopId, dWallId]], depthMm: 8, stepdownMm: 8, cutDirection: dir}), 3, g);
      // 180° split into two arcs covering the whole semicircle
      const sweep = arcs.reduce((s, m) => s + Math.abs(m.arc!.sweep), 0);
      expect(sweep).toBeGreaterThan(Math.PI - 0.01);
    }
  });

  test('[E352] [R351] a tessellated non-circular curve (ellipse edge) still arc-fits within the tessellation-aware tolerance', async () => {
    // D-shape whose curved side is half an ellipse (a = 12, b = 8), 48 chords: kind 'curved', no exact geometry
    const db = new BrepMeshBuilder();
    const M = 48, ea = 12, eb = 8;
    const arcTop: V3[] = Array.from({length: M + 1}, (_, i) => {
      const t = -Math.PI / 2 + (Math.PI * i) / M;
      return [ea * Math.cos(t), eb * Math.sin(t), 0];
    });
    const arcBot: V3[] = arcTop.map(([x, y]) => [x, y, -8]);
    const dTop: Array<[V3, V3, V3]> = [], dBot: Array<[V3, V3, V3]> = [], dWall: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < M; i++) {
      dTop.push([[0, 0, 0], arcTop[i], arcTop[i + 1]]);
      dBot.push([[0, 0, -8], arcBot[i + 1], arcBot[i]]);
      dWall.push([arcBot[i], arcBot[i + 1], arcTop[i + 1]], [arcBot[i], arcTop[i + 1], arcTop[i]]);
    }
    const topId = db.addFace(dTop);
    db.addFace(dBot);
    const wallId = db.addFace(dWall);
    db.addQuad(arcBot[M], arcBot[0], arcTop[0], arcTop[M]);
    const model = db.build('half-ellipse');
    const {setup, stockBox} = setupFromModel(model);
    const edge = getWorkEdges(model, setup).find(e => e.faceIds.includes(topId) && e.faceIds.includes(wallId))!;
    expect(edge.kind).toBe('curved');
    const tool = flatTool(6);
    const res = await generateOk({op: contourOp({edgeFaces: [[topId, wallId]], depthMm: 8, stepdownMm: 8}), tool, setup, model});
    const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    // work frame: map work XY back to the model via the setup's origin
    const e0 = getWorkEdges(model, setup).find(e => e.id == edge.id)!;
    const dxo = e0.points[0][0] - arcTop[0][0], dyo = e0.points[0][1] - arcTop[0][1];
    /** Distance from a work point to the true ellipse (dense sampling). */
    const distToEllipse = (x: number, y: number) => {
      const px = x - dxo, py = y - dyo;
      let best = Infinity;
      for (let k = 0; k <= 4000; k++) {
        const t = -Math.PI / 2 + (Math.PI * k) / 4000;
        best = Math.min(best, Math.hypot(px - ea * Math.cos(t), py - eb * Math.sin(t)));
      }
      return best;
    };
    const z = cutLevels(gm, stockBox.top)[0];
    const onCurve = gm.moves.filter(m => m.kind != MoveKind.Rapid && Math.abs(m.z0 - z) < 1e-6 && Math.abs(m.z1 - z) < 1e-6
      && Math.abs(distToEllipse(m.x0, m.y0) - 3) < 0.1 && Math.abs(distToEllipse(m.x1, m.y1) - 3) < 0.1);
    // mostly arcs (far fewer blocks than the 48 source chords), every sample within 0.05 mm of the offset curve
    const arcCount = onCurve.filter(m => m.arc).length;
    expect(arcCount).toBeGreaterThan(0);
    expect(onCurve.length).toBeLessThan(M / 2);
    for (const m of onCurve) {
      for (const [x, y] of samplePoints(m, 0.1)) expect(Math.abs(distToEllipse(x, y) - 3)).toBeLessThan(0.05);
    }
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

  test('[R159] IPW air-Z skip skips already-cleared upper levels for loop, open, and tube-stock passes while preserving finalZ and restMachining:false', async () => {
    const wasm = await loadManifold();
    const model = makeBox(40, 30, 12);
    const {setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6);

    // (a) Loop pass with box stock: pre-clear Z >= -4.5 in IPW -> Z-3 skipped, Z-6/-9/-12 kept!
    const ipwBox = new NativeIpw(wasm, stockBox.top);
    try {
      ipwBox.addCleared(-4.5, 5, crossSectionFromPolys(wasm, [[[-50, -50], [50, -50], [50, 50], [-50, 50]]], 'Positive'));
      const res = await generateOk({
        op: contourOp({stepdownMm: 3, depthMm: 12}), tool, setup, model, ipw: ipwBox,
      });
      const {gm, errors} = runAndValidate(setup, stockBox, tool, res);
      expect(errors).toEqual([]);
      expect(cutLevels(gm, stockBox.top)).toEqual([-6, -9, -12]);

      // restMachining: false disables air-Z skip and keeps Z-3
      const noRest = await generateOk({
        op: contourOp({stepdownMm: 3, depthMm: 12, restMachining: false}), tool, setup, model, ipw: ipwBox,
      });
      const nr = runAndValidate(setup, stockBox, tool, noRest);
      expect(nr.errors).toEqual([]);
      expect(cutLevels(nr.gm, stockBox.top)).toEqual([-3, -6, -9, -12]);

      // Even if IPW clears all the way down to Z-15, finalZ (-12) is never skipped!
      ipwBox.addCleared(-15, 5, crossSectionFromPolys(wasm, [[[-50, -50], [50, -50], [50, 50], [-50, 50]]], 'Positive'));
      const finOnly = await generateOk({
        op: contourOp({stepdownMm: 3, depthMm: 12}), tool, setup, model, ipw: ipwBox,
      });
      expect(cutLevels(runAndValidate(setup, stockBox, tool, finOnly).gm, stockBox.top)).toEqual([-12]);
    } finally {
      ipwBox.dispose();
    }

    // (b) Open pass with IPW air-Z skip (exercises stadiumPoly + unionSweepPolys branch with side stock margin)
    const {setup: openMarginSetup, stockBox: openMarginBox} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'auto', marginSideMm: 5, marginTopMm: 0, marginBottomMm: 0},
    });
    const wall = getWorkFaces(model, openMarginSetup).find(f => f.normal && f.normal[0] > 0.99)!;
    const ipwOpen = new NativeIpw(wasm, openMarginBox.top);
    try {
      ipwOpen.addCleared(-5.5, 5, crossSectionFromPolys(wasm, [[[-50, -50], [50, -50], [50, 50], [-50, 50]]], 'Positive'));
      const openRes = await generateOk({
        op: contourOp({faceIds: [wall.id], stepdownMm: 3, depthMm: 12}), tool, setup: openMarginSetup, model, ipw: ipwOpen,
      });
      expect(cutLevels(runAndValidate(openMarginSetup, openMarginBox, tool, openRes).gm, openMarginBox.top)).toEqual([-6, -9, -12]);
    } finally {
      ipwOpen.dispose();
    }

    // (c) Tube stock + IPW air-Z skip (exercises tubeBorePoly & round/bore stockAir)
    const {model: holeModel, wallFaceId} = makeThroughHole(60, 60, 12, 30, 64);
    const {setup: tubeSetup, stockBox: tubeBox} = setupFromModel(holeModel, {
      stock: {
        shape: 'tube', mode: 'fixed', diameterMm: 70, innerDiameterMm: 22, heightMm: 12,
        marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const ipwTube = new NativeIpw(wasm, tubeBox.top);
    try {
      ipwTube.addCleared(-4.5, 5, crossSectionFromPolys(wasm, [[[-50, -50], [50, -50], [50, 50], [-50, 50]]], 'Positive'));
      const tubeRes = await generateOk({
        op: contourOp({side: 'inside', faceIds: [wallFaceId], stepdownMm: 3, depthMm: 12}),
        tool: flatTool(6), setup: tubeSetup, model: holeModel, ipw: ipwTube,
      });
      const tv = runAndValidate(tubeSetup, tubeBox, flatTool(6), tubeRes);
      expect(tv.errors).toEqual([]);
      expect(cutLevels(tv.gm, tubeBox.top)).toEqual([-6, -9, -12]);
      // Plunges in open tube bore (Ø22 -> R=11, R-tool=8) and leads in without ramping!
      expect(tubeRes.message).toMatch(/lead-in/);
    } finally {
      ipwTube.dispose();
    }
  });

  test('[R210] [R211] startSolid anchors Z levels to depthRef, prunes air levels above solid, and lowers plunge clearance', async () => {
    // 40 x 30 x 10 boss on top of stock box with +6 mm top margin; startSolid only rises to Z=-4 (4 mm below stock top)
    const model = makeBox(40, 30, 10);
    const {setup, stockBox} = setupFromModel(model, {
      stock: {shape: 'box', mode: 'auto', marginSideMm: 4, marginTopMm: 6, marginBottomMm: 0},
      originZ: 'stock-top',
    });
    // In stock-top origin, stockTop=0, modelTop=-6, modelBottom=-16.
    // Build a StartSolidMesh box covering [-24..24] x [-19..19] x [-16..-8] (below modelTop=-6!)
    const solidModel = makeBox(48, 38, 8); // z in [-8..0]; shift down by -8 -> [-16..-8]
    const rawPos = solidModel.parts[0].positions;
    const vert = new Float32Array(rawPos.length);
    for (let i = 0; i < rawPos.length; i += 3) {
      vert[i] = rawPos[i];
      vert[i + 1] = rawPos[i + 1];
      vert[i + 2] = rawPos[i + 2] - 8;
    }
    const startSolid: StartSolidMesh = {vert, tri: new Uint32Array(solidModel.parts[0].indexBuffer)};
    const topFace = getWorkFaces(model, setup).find(f => f.planar && f.normal && f.normal[2] > 0.95)!;
    const tool = flatTool(6);

    const res = await generateOk({
      op: contourOp({faceIds: [topFace.id], depthMm: 10, stepdownMm: 2}),
      tool, setup, model, startSolid,
    });
    // Validate against the startSolid's top Z (-8) since [R211] intentionally rapids to 2 mm above startSolid (-6)
    const {gm, errors} = runAndValidate(setup, {...stockBox, top: -8}, tool, res);
    expect(errors).toEqual([]);
    expect(gm.badArcs).toEqual([]);
    // Model top is Z=-6, depth=10 -> finalZ=-16, stepdown=2 anchored at -6 -> -8,-10,-12,-14,-16,
    // and startSolid top is -8, so levels >= -8 are pruned -> -10, -12, -14, -16!
    expect(cutLevels(gm, stockBox.top)).toEqual([-10, -12, -14, -16]);
    // Entry rapid clearance drops well below stockTop=0 (per [R211] startSolid clearance)
    expect(res.gcodeLines.some(l => /^G0 Z-/.test(l))).toBe(true);
  });

  test('[R115] cylindrical walls (full hole/boss + partial arc), multi-circle bayonet recess snapping, and cylinder stock', async () => {
    // (a) Full cylindrical boss wall face targeted directly + cylinder stock
    const cb = new BrepMeshBuilder();
    const N = 64;
    const r = 12;
    const top: Array<[V3, V3, V3]> = [], bot: Array<[V3, V3, V3]> = [], wall: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < N; i++) {
      const t0 = ringPt(r, i, N, 0), t1 = ringPt(r, i + 1, N, 0);
      const b0 = ringPt(r, i, N, -10), b1 = ringPt(r, i + 1, N, -10);
      top.push([[0, 0, 0], t0, t1]);
      bot.push([[0, 0, -10], b1, b0]);
      wall.push([b0, b1, t1], [b0, t1, t0]);
    }
    cb.addFace(top);
    cb.addFace(bot);
    const bossWallId = cb.addFace(wall);
    const cylModel = cb.build('cyl-boss');
    const {setup: cylSetup, stockBox: cylBox} = setupFromModel(cylModel, {
      stock: {shape: 'cylinder', mode: 'fixed', diameterMm: 30, heightMm: 10, marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0},
      originXY: 'centre', originZ: 'stock-top',
    });
    const tool = flatTool(6);
    const bossRes = await generateOk({
      op: contourOp({side: 'outside', faceIds: [bossWallId], stepdownMm: 5}),
      tool, setup: cylSetup, model: cylModel,
    });
    const bv = runAndValidate(cylSetup, cylBox, tool, bossRes);
    expect(bv.errors).toEqual([]);
    expect(cutLevels(bv.gm, cylBox.top)).toEqual([-5, -10]);
    for (const rad of arcRadii(bossRes.gcodeLines)) expect(rad).toBeCloseTo(15, 2);

    // (b) Partial cylindrical wall (D-shape 180° curved wall as open pass)
    const db = new BrepMeshBuilder();
    const M = 32;
    const arcTop: V3[] = Array.from({length: M + 1}, (_, i) => {
      const a = -Math.PI / 2 + (Math.PI * i) / M;
      return [10 + 8 * Math.cos(a), 8 * Math.sin(a), 0];
    });
    const arcBot: V3[] = arcTop.map(([x, y]) => [x, y, -8]);
    const dTopTris: Array<[V3, V3, V3]> = [[[0, -8, 0], arcTop[0], arcTop[M]], [[0, -8, 0], arcTop[M], [0, 8, 0]]];
    const dBotTris: Array<[V3, V3, V3]> = [[[0, -8, -8], arcBot[M], arcBot[0]], [[0, -8, -8], [0, 8, -8], arcBot[M]]];
    const dArcWall: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < M; i++) {
      dTopTris.push([[10, 0, 0], arcTop[i], arcTop[i + 1]]);
      dBotTris.push([[10, 0, -8], arcBot[i + 1], arcBot[i]]);
      dArcWall.push([arcBot[i], arcBot[i + 1], arcTop[i + 1]], [arcBot[i], arcTop[i + 1], arcTop[i]]);
    }
    db.addFace(dTopTris);
    db.addFace(dBotTris);
    const arcWallId = db.addFace(dArcWall);
    db.addQuad([0, -8, -8], arcBot[0], arcTop[0], [0, -8, 0]);
    db.addQuad(arcBot[M], [0, 8, -8], [0, 8, 0], arcTop[M]);
    db.addQuad([0, 8, -8], [0, -8, -8], [0, -8, 0], [0, 8, 0]);
    const dModel = db.build('d-partial-wall');
    const {setup: dSetup, stockBox: dBox} = setupFromModel(dModel);
    const partialRes = await generateOk({
      op: contourOp({side: 'outside', faceIds: [arcWallId], stepdownMm: 4}),
      tool, setup: dSetup, model: dModel,
    });
    const pv = runAndValidate(dSetup, dBox, tool, partialRes);
    expect(pv.errors).toEqual([]);
    expect(partialRes.message).toMatch(/1 open path/);

    // Selecting the D-shape's open semicircular top edge (between planar top and cylindrical wall) exercises airLeftBySlices!
    const dArcTopEdge = getWorkEdges(dModel, dSetup).find(
      e => e.faceIds.includes(arcWallId) && Math.abs(e.bounds.max[2]) < 0.01 && Math.abs(e.bounds.min[2]) < 0.01,
    )!;
    expect(dArcTopEdge).toBeDefined();
    const arcEdgeRes = await generateOk({
      op: contourOp({edgeFaces: [[dArcTopEdge.faceIds[0], dArcTopEdge.faceIds[1]]], depthMm: 4, stepdownMm: 4}),
      tool, setup: dSetup, model: dModel,
    });
    expect(runAndValidate(dSetup, dBox, tool, arcEdgeRes).errors).toEqual([]);

    // (c) Double-lobe boss (outside) and pocket (inside): exercises snapRingToCircles, circleJunction, fitStretch, cleanRing!
    const lb = new BrepMeshBuilder();
    const Rl = 12, cx0 = 7;
    const yInt = Math.sqrt(Rl * Rl - cx0 * cx0); // ~9.747
    const aL0 = Math.atan2(yInt, cx0), aL1 = 2 * Math.PI - aL0;
    const aR0 = Math.atan2(-yInt, -cx0), aR1 = Math.atan2(yInt, -cx0);
    const K = 32;
    const lLoop: [number, number][] = [];
    for (let i = 0; i < K; i++) {
      const a = aL0 + ((aL1 - aL0) * i) / K;
      lLoop.push([-cx0 + Rl * Math.cos(a), Rl * Math.sin(a)]);
    }
    let swR = aR1 - aR0;
    if (swR < 0) swR += 2 * Math.PI;
    for (let i = 0; i < K; i++) {
      const a = aR0 + (swR * i) / K;
      lLoop.push([cx0 + Rl * Math.cos(a), Rl * Math.sin(a)]);
    }
    const P = lLoop.length;
    const projBoxPt = (x: number, y: number, z: number): V3 => {
      const t = Math.min(Math.abs(x) > 1e-9 ? 30 / Math.abs(x) : 1e9, Math.abs(y) > 1e-9 ? 22 / Math.abs(y) : 1e9);
      return [t * x, t * y, z];
    };
    const lTop: Array<[V3, V3, V3]> = [], lFloor: Array<[V3, V3, V3]> = [];
    const lWall1: Array<[V3, V3, V3]> = [], lWall2: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < P; i++) {
      const j = (i + 1) % P;
      const p0: V3 = [lLoop[i][0], lLoop[i][1], 0], p1: V3 = [lLoop[j][0], lLoop[j][1], 0];
      const f0: V3 = [lLoop[i][0], lLoop[i][1], -6], f1: V3 = [lLoop[j][0], lLoop[j][1], -6];
      const o0 = projBoxPt(lLoop[i][0], lLoop[i][1], 0), o1 = projBoxPt(lLoop[j][0], lLoop[j][1], 0);
      lTop.push([p0, o0, o1], [p0, o1, p1]);
      lFloor.push([[0, 0, -6], f0, f1]);
      const wTris: Array<[V3, V3, V3]> = [[f0, p0, p1], [f0, p1, f1]];
      if (i < K) lWall1.push(...wTris);
      else lWall2.push(...wTris);
    }
    lb.addFace(lTop);
    addBlockSides(lb, 30, 22, -12, 0);
    const lobeFloorId = lb.addFace(lFloor);
    lb.addFace(lWall1);
    lb.addFace(lWall2);
    const lobeModel = lb.build('double-lobe-pocket');
    const {setup: lobeSetup, stockBox: lobeBox} = setupFromModel(lobeModel);
    const lobeRes = await generateOk({
      op: contourOp({side: 'inside', faceIds: [lobeFloorId], stepdownMm: 6}),
      tool: flatTool(6), setup: lobeSetup, model: lobeModel,
    });
    const lv = runAndValidate(lobeSetup, lobeBox, flatTool(6), lobeRes);
    expect(lv.errors).toEqual([]);
    expect(lv.gm.badArcs).toEqual([]);
    // Snapped arcs have exact offset radius 12 - 3 = 9 mm!
    expect(arcRadii(lobeRes.gcodeLines).some(rad => Math.abs(rad - 9) < 0.05)).toBe(true);

    // Double-lobe BOSS (outside contour): two offset circles (R=15) intersect directly -> exercises circleJunction!
    const bb = new BrepMeshBuilder();
    const bTop: Array<[V3, V3, V3]> = [], bBot: Array<[V3, V3, V3]> = [];
    const bWall1: Array<[V3, V3, V3]> = [], bWall2: Array<[V3, V3, V3]> = [];
    for (let i = 0; i < P; i++) {
      const j = (i + 1) % P;
      const p0: V3 = [lLoop[i][0], lLoop[i][1], 0], p1: V3 = [lLoop[j][0], lLoop[j][1], 0];
      const d0: V3 = [lLoop[i][0], lLoop[i][1], -6], d1: V3 = [lLoop[j][0], lLoop[j][1], -6];
      bTop.push([[0, 0, 0], p0, p1]);
      bBot.push([[0, 0, -6], d1, d0]);
      const wTris: Array<[V3, V3, V3]> = [[d0, d1, p1], [d0, p1, p0]];
      if (i < K) bWall1.push(...wTris);
      else bWall2.push(...wTris);
    }
    bb.addFace(bTop);
    bb.addFace(bBot);
    bb.addFace(bWall1);
    bb.addFace(bWall2);
    const lobeBossModel = bb.build('double-lobe-boss');
    const {setup: lbSetup, stockBox: lbBox} = setupFromModel(lobeBossModel);
    const lbRes = await generateOk({
      op: contourOp({side: 'outside', stepdownMm: 6}),
      tool: flatTool(6), setup: lbSetup, model: lobeBossModel,
    });
    const lbv = runAndValidate(lbSetup, lbBox, flatTool(6), lbRes);
    expect(lbv.errors).toEqual([]);
    expect(lbv.gm.badArcs).toEqual([]);
    expect(arcRadii(lbRes.gcodeLines).some(rad => Math.abs(rad - 15) < 0.05)).toBe(true);
  });

  test('[R115] [R132] multi-edge open chains (convex+concave corners, obstacle clipping, zig-zag ramp) and multi-loop keepToolDown links', async () => {
    const tool = flatTool(6);

    // (a) L-shaped boss (3 conformal 15x15 squares) -> select 4 connected edges around the L-corner (1 concave + 1 convex corner!)
    const lb = new BrepMeshBuilder();
    const lPoly: [number, number][] = [[-15, -15], [0, -15], [15, -15], [15, 0], [0, 0], [0, 15], [-15, 15], [-15, 0]];
    const lTopId = lb.addFace([
      [[-15, -15, 0], [0, -15, 0], [0, 0, 0]], [[-15, -15, 0], [0, 0, 0], [-15, 0, 0]],
      [[0, -15, 0], [15, -15, 0], [15, 0, 0]], [[0, -15, 0], [15, 0, 0], [0, 0, 0]],
      [[-15, 0, 0], [0, 0, 0], [0, 15, 0]], [[-15, 0, 0], [0, 15, 0], [-15, 15, 0]],
    ]);
    for (let i = 0; i < lPoly.length; i++) {
      const a = lPoly[i], b = lPoly[(i + 1) % lPoly.length];
      lb.addQuad([a[0], a[1], -10], [b[0], b[1], -10], [b[0], b[1], 0], [a[0], a[1], 0]);
    }
    lb.addFace([
      [[-15, -15, -10], [0, 0, -10], [0, -15, -10]], [[-15, -15, -10], [-15, 0, -10], [0, 0, -10]],
      [[0, -15, -10], [15, 0, -10], [15, -15, -10]], [[0, -15, -10], [0, 0, -10], [15, 0, -10]],
      [[-15, 0, -10], [0, 15, -10], [0, 0, -10]], [[-15, 0, -10], [-15, 15, -10], [0, 15, -10]],
    ]);
    const lModel = lb.build('l-block');
    const {setup: lSetup, stockBox: lBox} = setupFromModel(lModel);
    // Pick 4 edges around the concave (0,0) + convex (15,0) corners, omitting the left (-15) & bottom (-15) edges -> open chain!
    const lEdges = getWorkEdges(lModel, lSetup).filter(e =>
      e.faceIds.includes(lTopId) && Math.abs(e.bounds.max[2]) < 0.01 &&
      !(Math.abs(e.bounds.min[0] + 15) < 0.01 && Math.abs(e.bounds.max[0] + 15) < 0.01) &&
      !(Math.abs(e.bounds.min[1] + 15) < 0.01 && Math.abs(e.bounds.max[1] + 15) < 0.01),
    );
    expect(lEdges.length).toBe(4);
    const openCornerRes = await generateOk({
      op: contourOp({
        edgeFaces: lEdges.map(e => [e.faceIds[0], e.faceIds[1]] as [number, number]),
        depthMm: 6, stepdownMm: 3,
      }),
      tool, setup: lSetup, model: lModel,
    });
    const ocv = runAndValidate(lSetup, lBox, tool, openCornerRes);
    expect(ocv.errors).toEqual([]);
    expect(openCornerRes.message).toMatch(/1 open path/);

    // (b) Open wall inside a rectangular pocket -> cannot extend into air (walls at both ends!), so it zig-zag ramps!
    const {model: pkModel, wallFaceIds} = makeRectPocket(80, 50, 15, 36, 20, 6);
    const {setup: pkSetup, stockBox: pkBox} = setupFromModel(pkModel);
    const openInPocket = await generateOk({
      op: contourOp({side: 'inside', faceIds: [wallFaceIds[0]], stepdownMm: 3, keepToolDown: false}),
      tool, setup: pkSetup, model: pkModel,
    });
    const opv = runAndValidate(pkSetup, pkBox, tool, openInPocket);
    expect(opv.errors).toEqual([]);
    expect(openInPocket.message).toMatch(/ramped/);
    expect(materialPlunges(opv.gm, pkBox.top, () => false)).toEqual([]);

    // (c) Open edge chain partially blocked by a nearby island (clipPolylineOutside splits it into 2 clear pieces)
    // Two boxes side-by-side in one mesh: main box [-20..20] x [-10..0] x [-10..0] and island [-2..2] x [2..12] x [-10..0]
    const cb = new BrepMeshBuilder();
    cb.addQuad([-20, -10, 0], [20, -10, 0], [20, 0, 0], [-20, 0, 0]);
    const mainBackWall = cb.addQuad([20, 0, -10], [-20, 0, -10], [-20, 0, 0], [20, 0, 0]);
    cb.addQuad([-20, -10, -10], [20, -10, -10], [20, -10, 0], [-20, -10, 0]);
    cb.addQuad([20, -10, -10], [20, 0, -10], [20, 0, 0], [20, -10, 0]);
    cb.addQuad([-20, 0, -10], [-20, -10, -10], [-20, -10, 0], [-20, 0, 0]);
    cb.addQuad([-20, 0, -10], [20, 0, -10], [20, -10, -10], [-20, -10, -10]);
    // Island blocking y in [2..12] across x in [-2..2] (offset wall at y=+3 collides with island!)
    cb.addQuad([-2, 2, 0], [2, 2, 0], [2, 12, 0], [-2, 12, 0]);
    cb.addQuad([-2, 12, -10], [2, 12, -10], [2, 2, -10], [-2, 2, -10]);
    cb.addQuad([-2, 2, -10], [2, 2, -10], [2, 2, 0], [-2, 2, 0]);
    cb.addQuad([2, 2, -10], [2, 12, -10], [2, 12, 0], [2, 2, 0]);
    cb.addQuad([2, 12, -10], [-2, 12, -10], [-2, 12, 0], [2, 12, 0]);
    cb.addQuad([-2, 12, -10], [-2, 2, -10], [-2, 2, 0], [-2, 12, 0]);
    const clipModel = cb.build('clipped-wall');
    const {setup: clipSetup, stockBox: clipBox} = setupFromModel(clipModel);
    const clipRes = await generateOk({
      op: contourOp({faceIds: [mainBackWall], stepdownMm: 5}),
      tool, setup: clipSetup, model: clipModel,
    });
    const clv = runAndValidate(clipSetup, clipBox, tool, clipRes);
    expect(clv.errors).toEqual([]);
    expect(clipRes.message).toMatch(/2 open path/);

    // (d) Two nearby bosses on a plate (exercises multi-loop startPointOf, linkOK, keepToolDown horizontal link!)
    const tb = new BrepMeshBuilder();
    const b1Top = tb.addQuad([-14, -6, 0], [-4, -6, 0], [-4, 6, 0], [-14, 6, 0]);
    tb.addQuad([-14, -6, -6], [-4, -6, -6], [-4, -6, 0], [-14, -6, 0]);
    tb.addQuad([-4, -6, -6], [-4, 6, -6], [-4, 6, 0], [-4, -6, 0]);
    tb.addQuad([-4, 6, -6], [-14, 6, -6], [-14, 6, 0], [-4, 6, 0]);
    tb.addQuad([-14, 6, -6], [-14, -6, -6], [-14, -6, 0], [-14, 6, 0]);
    const b2Top = tb.addQuad([4, -6, 0], [14, -6, 0], [14, 6, 0], [4, 6, 0]);
    tb.addQuad([4, -6, -6], [14, -6, -6], [14, -6, 0], [4, -6, 0]);
    tb.addQuad([14, -6, -6], [14, 6, -6], [14, 6, 0], [14, -6, 0]);
    tb.addQuad([14, 6, -6], [4, 6, -6], [4, 6, 0], [14, 6, 0]);
    tb.addQuad([4, 6, -6], [4, -6, -6], [4, -6, 0], [4, 6, 0]);
    // Base plate z in [-10..-6]
    tb.addQuad([-20, -12, -6], [20, -12, -6], [20, 12, -6], [-20, 12, -6]);
    addBlockSides(tb, 20, 12, -10, -6);
    const twoBossModel = tb.build('two-bosses');
    const {setup: twoSetup, stockBox: twoBox} = setupFromModel(twoBossModel);
    const twoRes = await generateOk({
      op: contourOp({faceIds: [b1Top, b2Top], depthMm: 6, stepdownMm: 3, keepToolDown: true}),
      tool: flatTool(4), setup: twoSetup, model: twoBossModel,
    });
    const twv = runAndValidate(twoSetup, twoBox, flatTool(4), twoRes);
    expect(twv.errors).toEqual([]);
    expect(twoRes.message).toMatch(/2 loop\(s\)/);

    // (e) Pocket floor selected with one of its vertical walls + error paths (unmatched edgeFaces, tool too large)
    const {model: rpModel, floorFaceId: rpFloor, wallFaceIds: rpWalls} = makeRectPocket(60, 40, 15, 20, 12, 6);
    const {setup: rpSetup, stockBox: rpBox} = setupFromModel(rpModel);
    const fwRes = await generateOk({
      op: contourOp({side: 'inside', faceIds: [rpFloor, rpWalls[0]], depthMm: 6, stepdownMm: 3}),
      tool: flatTool(4), setup: rpSetup, model: rpModel,
    });
    expect(runAndValidate(rpSetup, rpBox, flatTool(4), fwRes).errors).toEqual([]);

    const badEdges = await generateNativeContour({
      op: contourOp({edgeFaces: [[99, 100]]}), tool: flatTool(4), setup: rpSetup, model: rpModel,
    });
    expect(badEdges.ok).toBe(false);

    const tooBig = await generateNativeContour({
      op: contourOp({side: 'inside', faceIds: [rpFloor]}), tool: flatTool(20), setup: rpSetup, model: rpModel,
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error).toMatch(/does not fit/);

    // (f) Chamfered-bottom pocket floor (floor -> 45° bevel -> rising vertical wall) exercises 2-hop findRisingOuterWallTop!
    const chb = new BrepMeshBuilder();
    chb.addFace(frameTris(30, 20, 12, 8, 0));
    addBlockSides(chb, 30, 20, -12, 0);
    // Rising vertical walls from z=-5 to z=0 at ±12 x ±8
    chb.addQuad([-12, -8, -5], [-12, -8, 0], [12, -8, 0], [12, -8, -5]);
    chb.addQuad([12, -8, -5], [12, -8, 0], [12, 8, 0], [12, 8, -5]);
    chb.addQuad([12, 8, -5], [12, 8, 0], [-12, 8, 0], [-12, 8, -5]);
    chb.addQuad([-12, 8, -5], [-12, 8, 0], [-12, -8, 0], [-12, -8, -5]);
    // 45° bevels from z=-6 (±11 x ±7) up to z=-5 (±12 x ±8)
    chb.addQuad([-11, -7, -6], [-12, -8, -5], [12, -8, -5], [11, -7, -6]);
    chb.addQuad([11, -7, -6], [12, -8, -5], [12, 8, -5], [11, 7, -6]);
    chb.addQuad([11, 7, -6], [12, 8, -5], [-12, 8, -5], [-11, 7, -6]);
    chb.addQuad([-11, 7, -6], [-12, 8, -5], [-12, -8, -5], [-11, -7, -6]);
    const chFloorId = chb.addQuad([-11, -7, -6], [11, -7, -6], [11, 7, -6], [-11, 7, -6]);
    const chModel = chb.build('beveled-pocket');
    const {setup: chSetup, stockBox: chBox} = setupFromModel(chModel);
    const chRes = await generateOk({
      op: contourOp({side: 'inside', faceIds: [chFloorId], stepdownMm: 3}),
      tool: flatTool(4), setup: chSetup, model: chModel,
    });
    const chv = runAndValidate(chSetup, chBox, flatTool(4), chRes);
    expect(chv.errors).toEqual([]);
    expect(cutLevels(chv.gm, chBox.top)).toEqual([-3, -6]);
  });
});
