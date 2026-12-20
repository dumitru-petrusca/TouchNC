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
import * as zlib from 'zlib';
import type {ManifoldToplevel} from 'manifold-3d';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import {buildGridInput, computeHeightGrid, simulateGrid} from '../../toolpath/heightGrid';
import type {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {assembleNativeProgram, loadManifold, NativeOpResult, NativeOpSuccess, toWorkPoint} from './nativeCamCommon';
import {generateNativeDrill} from './nativeDrill';
import {generateNativeBore} from './nativeBore';
import {generateNativeReam} from './nativeReam';
import {setupStart} from '../inProcessStock';
import {emptyPlan} from '../machiningPlan';
import {solidTopNear} from './nativeStartSolid';
import {generateNativeThreadMill} from './nativeThreadMill';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

// ------------------------------------------------------------------ Parts

type V3 = [number, number, number];
type Occt = { ReadStepFile(bytes: Uint8Array, params: unknown): OcctResult };

let occt: Occt;
let wasm: ManifoldToplevel;
const timings: Array<{ label: string, ms: number }> = [];

/**
 * Loads one of the FreeCAD-made STEP parts below (gzip + base64) like the app does
 * (occt-import-js -> buildStepModel), so face numbers and tessellation are the real ones.
 */
function loadStep(gzBase64: string, name: string): StepModel {
  const bytes = new Uint8Array(zlib.gunzipSync(Buffer.from(gzBase64.replace(/\s+/g, ''), 'base64')));
  return buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), name, 'local');
}

/** Shared-vertex B-rep mesh builder: each face is a contiguous triangle range, as from occt-import-js. */
class MeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];
  private vmap = new Map<string, number>();
  private first = 0;

  /** `xf` maps every vertex (e.g. a rotation of the whole part). */
  constructor(private readonly xf?: (p: V3) => V3) {}

  private vert(p: V3): number {
    if (this.xf) p = this.xf(p);
    const k = `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)},${Math.round(p[2] * 1e6)}`;
    let i = this.vmap.get(k);
    if (i == undefined) {
      i = this.positions.length / 3;
      this.positions.push(p[0], p[1], p[2]);
      this.vmap.set(k, i);
    }
    return i;
  }

  tri(a: V3, b: V3, c: V3): void {
    const ia = this.vert(a), ib = this.vert(b), ic = this.vert(c);
    if (ia != ib && ib != ic && ic != ia) this.indices.push(ia, ib, ic);
  }

  quad(a: V3, b: V3, c: V3, d: V3): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /** Closes the current face and returns its 1-based ID. */
  endFace(): number {
    const last = this.indices.length / 3 - 1;
    this.faces.push({first: this.first, last});
    this.first = last + 1;
    return this.faces.length;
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

interface PlateHole {
  x: number
  y: number
  r: number
  /** Blind depth (flat floor); a through hole when omitted. */
  depth?: number
}

/**
 * Synthetic L × W × H plate (Z in [-H, 0], centred in XY) with vertical round holes: top and
 * bottom faces triangulated around the holes with manifold's `triangulate`, 4 sides, one inward
 * 48-segment cylindrical wall per hole and a flat floor per blind hole. Returns the wall face IDs.
 */
function makePlate(L: number, W: number, H: number, holes: PlateHole[], segs = 48,
                   xf?: (p: V3) => V3): { model: StepModel, walls: number[] } {
  const b = new MeshBuilder(xf);
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2;
  const ring = (h: PlateHole, z: number): V3[] => Array.from({length: segs}, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [h.x + h.r * Math.cos(a), h.y + h.r * Math.sin(a), z];
  });
  const planar = (z: number, rings: V3[][], up: boolean) => {
    const polys: Array<Array<[number, number]>> = [
      [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
      ...rings.map(r => r.map(p => [p[0], p[1]] as [number, number]).reverse()),
    ];
    const pts = polys.flat();
    for (const [i, j, k] of wasm.triangulate(polys)) {
      const A: V3 = [pts[i][0], pts[i][1], z], B: V3 = [pts[j][0], pts[j][1], z], C: V3 = [pts[k][0], pts[k][1], z];
      const ccw = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) > 0;
      if (ccw == up) b.tri(A, B, C); else b.tri(A, C, B);
    }
    return b.endFace();
  };
  planar(0, holes.map(h => ring(h, 0)), true);
  planar(-H, holes.filter(h => h.depth == undefined).map(h => ring(h, -H)), false);
  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();
  const walls = holes.map(h => {
    const top = ring(h, 0), bot = ring(h, h.depth == undefined ? -H : -h.depth);
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      b.quad(bot[i], top[i], top[j], bot[j]);  // normals toward the axis (into the hole)
    }
    return b.endFace();
  });
  for (const h of holes) {
    if (h.depth == undefined) continue;
    const bot = ring(h, -h.depth);
    for (let i = 0; i < segs; i++) b.tri([h.x, h.y, -h.depth], bot[i], bot[(i + 1) % segs]);
    b.endFace();
  }
  return {model: b.build('plate'), walls};
}

interface CounterboredHole {
  x: number
  y: number
  /** Counterbore radius and depth below the top. */
  R: number
  depth: number
  /** Through-hole radius. */
  r: number
}

/**
 * L × W × H plate (Z in [-H, 0], centred in XY) with counterbored through holes: top, bottom, 4 sides,
 * and per hole a counterbore wall, its annular floor and the through-hole wall (all `segs`-gons).
 */
function makeCounterborePlate(L: number, W: number, H: number, holes: CounterboredHole[], segs = 48,
                              xf?: (p: V3) => V3): { model: StepModel, holeWalls: number[] } {
  const b = new MeshBuilder(xf);
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2;
  const ring = (cx: number, cy: number, r: number, z: number): V3[] => Array.from({length: segs}, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
  });
  const planar = (z: number, outer: Array<[number, number]>, rings: V3[][], up: boolean) => {
    const polys: Array<Array<[number, number]>> = [outer, ...rings.map(r => r.map(p => [p[0], p[1]] as [number, number]).reverse())];
    const pts = polys.flat();
    for (const [i, j, k] of wasm.triangulate(polys)) {
      const A: V3 = [pts[i][0], pts[i][1], z], B: V3 = [pts[j][0], pts[j][1], z], C: V3 = [pts[k][0], pts[k][1], z];
      const ccw = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) > 0;
      if (ccw == up) b.tri(A, B, C); else b.tri(A, C, B);
    }
    return b.endFace();
  };
  const box: Array<[number, number]> = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  planar(0, box, holes.map(h => ring(h.x, h.y, h.R, 0)), true);
  planar(-H, box, holes.map(h => ring(h.x, h.y, h.r, -H)), false);
  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();
  const wall = (cx: number, cy: number, r: number, zTop: number, zBot: number) => {
    const top = ring(cx, cy, r, zTop), bot = ring(cx, cy, r, zBot);
    for (let i = 0; i < segs; i++) b.quad(bot[i], top[i], top[(i + 1) % segs], bot[(i + 1) % segs]);
    return b.endFace();
  };
  const holeWalls = holes.map(h => {
    wall(h.x, h.y, h.R, 0, -h.depth);
    const outer = ring(h.x, h.y, h.R, -h.depth).map(p => [p[0], p[1]] as [number, number]);
    planar(-h.depth, outer, [ring(h.x, h.y, h.r, -h.depth)], true);
    return wall(h.x, h.y, h.r, -h.depth, -H);
  });
  return {model: b.build('counterbored'), holeWalls};
}

// ------------------------------------------------------------------ Setup, tools, ops

function setupFromModel(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): { setup: CamGenerateSetupPayload, stock: StockBox } {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const s: CamSetup = {...base, ...setupOpts};
  const camStock = stockAlong(s, {...stockOpts});
  const ev = evaluateSetup(s, model, camStock);
  const setup: CamGenerateSetupPayload = {
    name: s.name,
    wcs: s.wcs,
    basis: ev.basis,
    originOriented: ev.originOriented,
    stockShape: ev.stockShape,
    stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds,
    workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stock: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2],
    ...(camStock.shape == 'cylinder' || camStock.shape == 'tube' ? {round: true} : {}),
    ...(camStock.shape == 'tube' && ev.stockInnerDiameter ? {inner: ev.stockInnerDiameter} : {}),
  };
  return {setup, stock};
}

/**
 * Setup with work = model coordinates and the stock = the model's box, as the FreeCAD reference runs
 * were made (for BLIND the stock top is then the boss top at Z4 and the holes start at Z0).
 */
function modelFrameSetup(model: StepModel): { setup: CamGenerateSetupPayload, stock: StockBox } {
  const min: V3 = [...model.bounds.min], max: V3 = [...model.bounds.max];
  const setup: CamGenerateSetupPayload = {
    name: 'Setup 1', wcs: 'G54', basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], originOriented: [0, 0, 0], stockShape: 'box',
    workStockBounds: {min, max}, workModelBounds: {min: [...min], max: [...max]},
  };
  return {setup, stock: {x0: min[0], y0: min[1], x1: max[0], y1: max[1], top: max[2], bottom: min[2]}};
}

function tool(diameterMm: number, type: string, extra: Partial<CamGenerateToolPayload> = {}, number = 1): CamGenerateToolPayload {
  return {number, name: `${diameterMm}mm ${type.toLowerCase() || 'untyped'}`, type, diameterMm, ...extra};
}

const DRILL6 = tool(6, 'DRILL', {name: '6mm drill'});
const SPOT10 = tool(10, 'SPOT_DRILL', {name: '10mm 90deg spot drill', tipAngleDeg: 90}, 2);

function drillOp(type: 'drill' | 'spot_drill', faceIds: number[], edgeFaces: [number, number][] = [],
                 extra: Partial<CamGenerateOpPayload> = {}): CamGenerateOpPayload {
  return {
    id: 1, name: type == 'drill' ? 'Drill holes' : 'Spot holes', type, toolNumber: 1, faceIds, edgeFaces,
    side: 'outside', cutDirection: 'climb', ...extra,
  };
}

async function gen(label: string, model: StepModel, setup: CamGenerateSetupPayload, op: CamGenerateOpPayload,
                   t: CamGenerateToolPayload): Promise<NativeOpResult> {
  const t0 = performance.now();
  const res = await generateNativeDrill({op: {...op, toolNumber: t.number}, tool: t, setup, model});
  timings.push({label, ms: performance.now() - t0});
  return res;
}

function ok(res: NativeOpResult): NativeOpSuccess {
  if (!res.ok) throw new Error(`expected success, got: ${res.error}`);
  return res;
}

function errorOf(res: NativeOpResult): string {
  if (res.ok) throw new Error(`expected an error, got: ${res.message}`);
  return res.error;
}

/** Assembles the FluidNC program, parses it from stockTop + 5 and runs the program checker. */
function validate(setup: CamGenerateSetupPayload, stock: StockBox, tools: CamGenerateToolPayload[], ops: NativeOpSuccess[]) {
  const gcode = assembleNativeProgram(setup, tools, ops);
  const model = buildModel(gcode, new Coordinate(0, 0, stock.top + 5));
  const issues = validateProgram(gcode, model, stock);
  return {
    gcode,
    model,
    errors: issues.filter(i => i.severity == 'error').map(i => `${i.message} (lines ${i.lines.slice(0, 3)})`),
    warnings: issues.filter(i => i.severity == 'warning').map(i => i.message),
  };
}

const CANNED = /\bG0?(73|8[0-9]|98|99)\b/;

/** `G0` moves that go sideways or down below the stock top (the body must have none). */
function subSurfaceRapids(lines: string[], stockTop: number): string[] {
  let x = 0, y = 0, z = Infinity;
  const bad: string[] = [];
  for (const ln of lines) {
    const m = /^G([01])\b/.exec(ln);
    if (!m) continue;
    const w = (k: string) => {
      const r = new RegExp(`${k}(-?\\d+(?:\\.\\d+)?)`).exec(ln);
      return r ? Number(r[1]) : undefined;
    };
    const nx = w('X') ?? x, ny = w('Y') ?? y, nz = w('Z') ?? z;
    if (m[1] == '0' && nz < stockTop - 1e-6 && (nx != x || ny != y || nz < z)) bad.push(ln);
    x = nx;
    y = ny;
    z = nz;
  }
  return bad;
}

/** Plunge depths of the `G1` moves at (x, y), in order. */
function plungesAt(lines: string[], x: number, y: number): number[] {
  const tag = `G1 X${x.toFixed(3)} Y${y.toFixed(3)} Z`;
  return lines.filter(l => l.startsWith(tag)).map(l => Number(/Z(-?\d+\.\d+)/.exec(l)![1]));
}

/** Hole centres in visiting order (from the first `G0 X Y` reaching each new XY). */
function visitOrder(lines: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const l of lines) {
    const m = /^G0 X(-?\d+\.\d+) Y(-?\d+\.\d+)/.exec(l);
    if (!m) continue;
    const p: [number, number] = [Number(m[1]), Number(m[2])];
    const last = out[out.length - 1];
    if (!last || last[0] != p[0] || last[1] != p[1]) out.push(p);
  }
  return out;
}

const pathLength = (start: [number, number], pts: Array<[number, number]>) =>
  pts.reduce((acc, p, i) => acc + Math.hypot(p[0] - (i ? pts[i - 1][0] : start[0]), p[1] - (i ? pts[i - 1][1] : start[1])), 0);

/** Lines of a reference block (one G-code line per text line). */
const ref = (text: string) => text.trim().split('\n').map(l => l.trim());

// ------------------------------------------------------------------ FreeCAD references
//
// Op bodies produced by `scripts/touchnc_cam.py` (FreeCAD `Path.Op.Drilling`, `grbl` post with
// `translate_drill_cycles`, then `fluidnc_fixups`) for the same STEP parts and operations, with the
// `(…)` comments and the repeated clearance move between two Drilling groups left out.

/** [E80] `6mm drill` on faces 7 and 8. */
const REF_E80_DRILL = ref(`
  G0 Z5.000
  G0 X-15.000 Y0.000
  G0 Z3.000
  G1 X-15.000 Y0.000 Z-16.803 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-16.803 F150.000
  G0 X15.000 Y0.000 Z3.000
  G0 Z5.000
`);

/** [E80] `6mm drill`, `peckDepthMm = 4`. */
const REF_E80_PECK = ref(`
  G0 Z5.000
  G0 X-15.000 Y0.000
  G0 Z3.000
  G1 X-15.000 Y0.000 Z-1.000 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G1 X-15.000 Y0.000 Z-0.800 F150.000
  G1 X-15.000 Y0.000 Z-5.000 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G1 X-15.000 Y0.000 Z-4.800 F150.000
  G1 X-15.000 Y0.000 Z-9.000 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G1 X-15.000 Y0.000 Z-8.800 F150.000
  G1 X-15.000 Y0.000 Z-13.000 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G1 X-15.000 Y0.000 Z-12.800 F150.000
  G1 X-15.000 Y0.000 Z-16.803 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-1.000 F150.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-0.800 F150.000
  G1 X15.000 Y0.000 Z-5.000 F150.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-4.800 F150.000
  G1 X15.000 Y0.000 Z-9.000 F150.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-8.800 F150.000
  G1 X15.000 Y0.000 Z-13.000 F150.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-12.800 F150.000
  G1 X15.000 Y0.000 Z-16.803 F150.000
  G0 X15.000 Y0.000 Z3.000
  G0 Z5.000
`);

/** [E80] `10mm 90deg spot drill` on faces 7 and 8. */
const REF_E80_SPOT = ref(`
  G0 Z5.000
  G0 X-15.000 Y0.000
  G0 Z3.000
  G1 X-15.000 Y0.000 Z-1.500 F150.000
  G0 X-15.000 Y0.000 Z3.000
  G0 X15.000 Y0.000 Z3.000
  G1 X15.000 Y0.000 Z-1.500 F150.000
  G0 X15.000 Y0.000 Z3.000
  G0 Z5.000
`);

/** BLIND part (stock top Z4 on the boss): faces 8 (cone bottom) and 9 (flat bottom), two groups. */
const REF_BLIND = ref(`
  G0 Z9.000
  G0 X0.000 Y0.000
  G0 Z7.000
  G1 X0.000 Y0.000 Z-9.803 F150.000
  G0 X0.000 Y0.000 Z7.000
  G0 Z9.000
  G0 X15.000 Y0.000
  G0 Z7.000
  G1 X15.000 Y0.000 Z-6.000 F150.000
  G0 X15.000 Y0.000 Z7.000
  G0 Z9.000
`);

/** BLIND part, faces 8 and 9 with `depthMm = 5` (one group). */
const REF_BLIND_DEPTH = ref(`
  G0 Z9.000
  G0 X0.000 Y0.000
  G0 Z7.000
  G1 X0.000 Y0.000 Z-5.000 F150.000
  G0 X0.000 Y0.000 Z7.000
  G0 X15.000 Y0.000 Z7.000
  G1 X15.000 Y0.000 Z-5.000 F150.000
  G0 X15.000 Y0.000 Z7.000
  G0 Z9.000
`);

/**
 * MISC part: rim edge (13, 11) of the Ø5 hole on the counterbore floor, `peckDepthMm = 3`. Unlike
 * FreeCAD (pecks of 3 mm from R = Z3 over the stock top, the first two in the counterbore's air) the
 * pecks count from R = 1 mm above the hole top Z-3 and retract there ([R230]).
 */
const REF_MISC_RIM_PECK = ref(`
  G0 Z5.000
  G0 X25.000 Y-10.000
  G0 Z3.000
  G1 X25.000 Y-10.000 Z-2.000 F150.000
  G1 X25.000 Y-10.000 Z-5.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-4.850 F150.000
  G1 X25.000 Y-10.000 Z-8.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-7.850 F150.000
  G1 X25.000 Y-10.000 Z-11.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-10.850 F150.000
  G1 X25.000 Y-10.000 Z-14.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-13.850 F150.000
  G1 X25.000 Y-10.000 Z-17.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-16.850 F150.000
  G1 X25.000 Y-10.000 Z-20.000 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-19.850 F150.000
  G1 X25.000 Y-10.000 Z-21.803 F150.000
  G0 X25.000 Y-10.000 Z-2.000
  G0 Z5.000
`);

/** MISC part: spot drill on rim edges (3, 8), (3, 9) (split Ø8 hole) and (3, 7) (Ø10 counterbore). */
const REF_MISC_RIM_SPOT = ref(`
  G0 Z5.000
  G0 X-25.000 Y0.000
  G0 Z3.000
  G1 X-25.000 Y0.000 Z-1.500 F150.000
  G0 X-25.000 Y0.000 Z3.000
  G0 X25.000 Y-10.000 Z3.000
  G1 X25.000 Y-10.000 Z-1.500 F150.000
  G0 X25.000 Y-10.000 Z3.000
  G0 Z5.000
`);

/**
 * MISC part: faces 9, 8 (split Ø8 hole, top Z0) and 11 (Ø5 hole under the counterbore, top Z-3),
 * `peckDepthMm = 5`, `feedMmPerMin = 120`: two (start, final) groups; the second pecks from R = Z-2,
 * 1 mm above its start ([R230]; FreeCAD: from Z3).
 */
const REF_MISC_GROUPS = ref(`
  G0 Z5.000
  G0 X-25.000 Y0.000
  G0 Z3.000
  G1 X-25.000 Y0.000 Z-2.000 F120.000
  G0 X-25.000 Y0.000 Z3.000
  G1 X-25.000 Y0.000 Z-1.750 F120.000
  G1 X-25.000 Y0.000 Z-7.000 F120.000
  G0 X-25.000 Y0.000 Z3.000
  G1 X-25.000 Y0.000 Z-6.750 F120.000
  G1 X-25.000 Y0.000 Z-12.000 F120.000
  G0 X-25.000 Y0.000 Z3.000
  G1 X-25.000 Y0.000 Z-11.750 F120.000
  G1 X-25.000 Y0.000 Z-17.000 F120.000
  G0 X-25.000 Y0.000 Z3.000
  G1 X-25.000 Y0.000 Z-16.750 F120.000
  G1 X-25.000 Y0.000 Z-21.803 F120.000
  G0 X-25.000 Y0.000 Z3.000
  G0 Z5.000
  G0 X25.000 Y-10.000
  G0 Z3.000
  G1 X25.000 Y-10.000 Z-2.000 F120.000
  G1 X25.000 Y-10.000 Z-7.000 F120.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-6.750 F120.000
  G1 X25.000 Y-10.000 Z-12.000 F120.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-11.750 F120.000
  G1 X25.000 Y-10.000 Z-17.000 F120.000
  G0 X25.000 Y-10.000 Z-2.000
  G1 X25.000 Y-10.000 Z-16.750 F120.000
  G1 X25.000 Y-10.000 Z-21.803 F120.000
  G0 X25.000 Y-10.000 Z-2.000
  G0 Z5.000
`);

// ------------------------------------------------------------------ Tests

describe('nativeDrill ([R149], [E80])', () => {
  let e80: StepModel, blind: StepModel, misc: StepModel;

  beforeAll(async () => {
    occt = await occtImportJs();
    wasm = await loadManifold();
    e80 = loadStep(E80_STEP, 'e80.step');
    blind = loadStep(BLIND_STEP, 'blind.step');
    misc = loadStep(MISC_STEP, 'misc.step');
  });

  afterAll(() => {
    const total = timings.reduce((a, t) => a + t.ms, 0);
    const worst = timings.reduce((a, t) => (t.ms > a.ms ? t : a), {label: '', ms: 0});
    // eslint-disable-next-line no-console
    console.log(`[nativeDrill] ${timings.length} generations, total ${total.toFixed(1)} ms, `
      + `mean ${(total / Math.max(1, timings.length)).toFixed(2)} ms, slowest ${worst.ms.toFixed(1)} ms (${worst.label})`);
  });

  test('[E80] [R149] drill: two Ø6 through holes drilled to Z-16.803 exactly as the FreeCAD reference', async () => {
    const {setup, stock} = setupFromModel(e80);
    const res = ok(await gen('e80 drill', e80, setup, drillOp('drill', [7, 8]), DRILL6));
    expect(res.gcodeLines).toEqual(REF_E80_DRILL);
    expect(res.message).toBe('Drill 2 hole(s), deepest Z-16.803');
    expect(res.spindleRpm).toBe(12000);
    expect(res.moves).toBe(REF_E80_DRILL.length);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    const {errors, warnings} = validate(setup, stock, [DRILL6], [res]);
    expect(errors).toEqual([]);
    // the tip cone breaks through below the part, as with FreeCAD
    expect(warnings).toEqual(['Cuts below the bottom of the 15.00 mm stock']);
  });

  test('[E80] [R149] peck drilling (peckDepthMm = 4): pure G0/G1 pecks from R, full retracts, re-entry 0.05·Q above the last depth, zero canned cycles', async () => {
    const {setup, stock} = setupFromModel(e80);
    const res = ok(await gen('e80 peck', e80, setup, drillOp('drill', [7, 8], [], {peckDepthMm: 4}), DRILL6));
    expect(res.gcodeLines).toEqual(REF_E80_PECK);
    expect(res.message).toBe('Drill 2 hole(s), peck 4.00 mm, deepest Z-16.803');
    for (const x of [-15, 15]) {
      // pecks of 4 mm measured from R = Z3, each re-entry 0.2 mm above the previous depth (as a feed move)
      expect(plungesAt(res.gcodeLines, x, 0)).toEqual([-1, -0.8, -5, -4.8, -9, -8.8, -13, -12.8, -16.803]);
    }
    // every one of the 5 pecks per hole ends with a rapid retract to R = Z3
    const retracts = res.gcodeLines.filter((l, i) => l.startsWith('G1') && /^G0 X-?\d+\.000 Y0\.000 Z3\.000$/.test(res.gcodeLines[i + 1] ?? ''));
    expect(retracts).toHaveLength(10);
    expect(subSurfaceRapids(res.gcodeLines, stock.top)).toEqual([]);
    const {gcode, model, errors} = validate(setup, stock, [DRILL6], [res]);
    expect(errors).toEqual([]);
    expect(gcode).not.toMatch(CANNED);
    expect(gcode).toContain('(TOOL T1 TYPE=DRILL D=6.000)');

    // Both stock simulations remove two round Ø6 holes through the 15 mm block (2·π·3²·15 ≈ 848 mm³)
    const layers = await simulateStock(model, stock);
    expect(layers.removedVolume).toBeGreaterThan(830);
    expect(layers.removedVolume).toBeLessThan(860);
    expect(layers.issues ?? []).toEqual([]);
    const grid = await simulateGrid(model, stock);
    expect(grid.removedVolume).toBeGreaterThan(760);  // grid cells at the hole walls count as uncut
    expect(grid.removedVolume).toBeLessThan(910);
    const {input} = buildGridInput(model, stock, 0.25);
    const out = computeHeightGrid(input);
    const heightAt = (x: number, y: number) =>
      out.positions[3 * (Math.round((y - input.y0) / input.cell) * input.nx + Math.round((x - input.x0) / input.cell)) + 2];
    for (const cx of [-15, 15]) {
      for (const [dx, dy] of [[0, 0], [2.5, 0], [0, -2.5], [-1.75, 1.75]]) {
        expect(heightAt(cx + dx, dy)).toBeCloseTo(stock.bottom, 3);  // through, full diameter
      }
      for (const [dx, dy] of [[3.5, 0], [0, 3.5], [-2.5, -2.5]]) {
        expect(heightAt(cx + dx, dy)).toBeCloseTo(stock.top, 3);  // round: nothing cut outside R3
      }
    }
  });

  test('[E80] [R149] spot drill (10mm 90°): default depth min(1.5, R·0.6, r·0.8/tan45°) = Z-1.500 at both centres; depthMm overrides', async () => {
    const {setup, stock} = setupFromModel(e80);
    const res = ok(await gen('e80 spot', e80, setup, drillOp('spot_drill', [7, 8]), SPOT10));
    expect(res.gcodeLines).toEqual(REF_E80_SPOT);
    expect(res.message).toBe('Spot drill 2 hole(s), deepest Z-1.500');
    const {gcode, model, errors, warnings} = validate(setup, stock, [SPOT10], [res]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(gcode).not.toMatch(CANNED);
    // a 90° spot to Z-1.5 leaves a Ø3 cone at each centre
    const {input} = buildGridInput(model, stock, 0.25);
    const out = computeHeightGrid(input);
    const heightAt = (x: number, y: number) =>
      out.positions[3 * (Math.round((y - input.y0) / input.cell) * input.nx + Math.round((x - input.x0) / input.cell)) + 2];
    expect(heightAt(-15, 0)).toBeCloseTo(-1.5, 3);
    expect(heightAt(-14, 0)).toBeCloseTo(-0.5, 3);
    expect(heightAt(-13, 0)).toBeCloseTo(0, 3);

    const deep = ok(await gen('e80 spot depth', e80, setup, drillOp('spot_drill', [7, 8], [], {depthMm: 0.8}), SPOT10));
    expect(plungesAt(deep.gcodeLines, -15, 0)).toEqual([-0.8]);
    // peckDepthMm only applies to drill
    const pecked = ok(await gen('e80 spot peck', e80, setup, drillOp('spot_drill', [7, 8], [], {peckDepthMm: 0.5}), SPOT10));
    expect(pecked.gcodeLines).toEqual(REF_E80_SPOT);
    // small spot drills: R·0.6 (Ø3 -> 0.9 mm), never shallower than 0.2 mm (Ø0.3 -> 0.09 -> 0.2)
    const small = ok(await gen('e80 spot small', e80, setup, drillOp('spot_drill', [7]), tool(3, 'CENTER')));
    expect(plungesAt(small.gcodeLines, -15, 0)).toEqual([-0.9]);
    const tiny = ok(await gen('e80 spot tiny', e80, setup, drillOp('spot_drill', [7]), tool(0.3, 'SPOT_DRILL')));
    expect(plungesAt(tiny.gcodeLines, -15, 0)).toEqual([-0.2]);
    // V-bit with a 60° tip on a Ø6 hole: r·0.8/tan30° = 4.16 > 1.5 -> 1.5
    const vbit = ok(await gen('e80 spot v', e80, setup, drillOp('spot_drill', [8]), tool(12, 'V', {tipAngleDeg: 60})));
    expect(plungesAt(vbit.gcodeLines, 15, 0)).toEqual([-1.5]);
  });

  test('[R149] blind holes stop at the coaxial cone-bottom apex (Z-9.803) and the flat bottom (Z-6), in two (start, final) groups', async () => {
    const {setup, stock} = modelFrameSetup(blind);  // stock top Z4 on the boss: R = Z7, clearance Z9
    expect(stock.top).toBeCloseTo(4, 6);
    const res = ok(await gen('blind', blind, setup, drillOp('drill', [8, 9]), DRILL6));
    expect(res.gcodeLines).toEqual(REF_BLIND);
    expect(res.message).toBe('Drill 2 hole(s), deepest Z-9.803; T1 Ø6.000 is wider than 1 of 2 holes (Ø5.000)');
    const {errors, warnings} = validate(setup, stock, [DRILL6], [res]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    // selecting the cone face alone drills to the same apex (FreeCAD `_vertical_cone_info`)
    const cone = ok(await gen('blind cone face', blind, setup, drillOp('drill', [11]), DRILL6));
    expect(plungesAt(cone.gcodeLines, 0, 0)).toEqual([-9.803]);
    // a FLAT tool stops at the hole bottom too (no tip extension for blind holes)
    const flat = ok(await gen('blind flat', blind, setup, drillOp('drill', [9]), tool(4, 'FLAT')));
    expect(plungesAt(flat.gcodeLines, 15, 0)).toEqual([-6]);
  });

  test('[R149] explicit depthMm drills every hole to its top − depthMm (one group)', async () => {
    const {setup, stock} = modelFrameSetup(blind);
    const res = ok(await gen('blind depth', blind, setup, drillOp('drill', [8, 9], [], {depthMm: 5}), DRILL6));
    expect(res.gcodeLines).toEqual(REF_BLIND_DEPTH);
    expect(res.message).toMatch(/^Drill 2 hole\(s\), deepest Z-5\.000/);
    expect(validate(setup, stock, [DRILL6], [res]).errors).toEqual([]);
    // through holes too: tip at exactly Z-6, no breakthrough extension
    const {setup: s80} = setupFromModel(e80);
    const e = ok(await gen('e80 depth', e80, s80, drillOp('drill', [7, 8], [], {depthMm: 6}), DRILL6));
    expect(plungesAt(e.gcodeLines, -15, 0)).toEqual([-6]);
    expect(plungesAt(e.gcodeLines, 15, 0)).toEqual([-6]);
  });

  test('[R149] through-hole breakthrough = tip cone height r/tan(angle/2): 0 for FLAT, r for CENTER, from tipAngleDeg for DRILL', async () => {
    const {setup} = setupFromModel(e80);
    const depth = async (t: CamGenerateToolPayload) =>
      plungesAt(ok(await gen(`e80 ${t.type}`, e80, setup, drillOp('drill', [7]), t)).gcodeLines, -15, 0);
    expect(await depth(tool(6, 'FLAT'))).toEqual([-15]);
    expect(await depth(tool(6, ''))).toEqual([-15]);  // untyped = FLAT
    expect(await depth(tool(6, 'CENTER'))).toEqual([-18]);  // 90°
    expect(await depth(tool(6, 'SPOT_DRILL', {tipAngleDeg: 120}))).toEqual([-16.732]);
    expect(await depth(tool(6, 'DRILL', {tipAngleDeg: 140}))).toEqual([-16.092]);
    expect(await depth(tool(5, 'DRILL'))).toEqual([-16.502]);  // 118° default
  });

  test('[R230] [R149] rim edges, split half-cylinders and coaxial counterbores resolve to one hole each (FreeCAD reference)', async () => {
    const {setup, stock} = setupFromModel(misc);
    // rim edge of the Ø5 hole on the counterbore floor: start Z-3, pecks from R = Z-2 ([R230])
    const rim = ok(await gen('misc rim peck', misc, setup, drillOp('drill', [], [[13, 11]], {peckDepthMm: 3}), DRILL6));
    expect(rim.gcodeLines).toEqual(REF_MISC_RIM_PECK);
    expect(rim.message).toBe('Drill 1 hole(s), peck 3.00 mm, deepest Z-21.803; T1 Ø6.000 is wider than the hole (Ø5.000)');
    const spot = ok(await gen('misc rim spot', misc, setup, drillOp('spot_drill', [], [[3, 8], [3, 9], [3, 7]]), SPOT10));
    expect(spot.gcodeLines).toEqual(REF_MISC_RIM_SPOT);
    expect(spot.message).toBe('Spot drill 2 hole(s), deepest Z-1.500');
    // the two half-cylinders of the Ø8 hole are one hole; so are the counterbore and its Ø5 hole
    const split = ok(await gen('misc split', misc, setup, drillOp('drill', [8, 9]), DRILL6));
    expect(visitOrder(split.gcodeLines)).toEqual([[-25, 0]]);
    expect(plungesAt(split.gcodeLines, -25, 0)).toEqual([-21.803]);
    const cbore = ok(await gen('misc counterbore', misc, setup, drillOp('drill', [7, 11]), DRILL6));
    expect(visitOrder(cbore.gcodeLines)).toEqual([[25, -10]]);
    expect(plungesAt(cbore.gcodeLines, 25, -10)).toEqual([-21.803]);
    expect(cbore.message).toBe('Drill 1 hole(s), deepest Z-21.803; T1 Ø6.000 is wider than the hole (Ø5.000)');
    expect(validate(setup, stock, [DRILL6, SPOT10], [spot, rim, split]).errors).toEqual([]);
    // [E80] a rim edge gives the same program as the hole wall face
    const {setup: s80} = setupFromModel(e80);
    const e = ok(await gen('e80 rim', e80, s80, drillOp('drill', [], [[3, 7], [8, 3]]), DRILL6));
    expect(e.gcodeLines).toEqual(REF_E80_DRILL);
  });

  test('[R230] [R149] multiple holes per op: grouped by (start, final), FreeCAD feeds and speeds, one program with a spot drill first', async () => {
    const {setup, stock} = setupFromModel(misc);
    const spotOp = drillOp('spot_drill', [8, 9, 11, 7], [], {id: 1, name: 'Spot'});
    const drill = drillOp('drill', [9, 8, 11], [], {id: 2, name: 'Drill', peckDepthMm: 5, feedMmPerMin: 120, spindleRpm: 3000});
    const spot = ok(await gen('misc spot all', misc, setup, spotOp, SPOT10));
    const res = ok(await gen('misc groups', misc, setup, drill, DRILL6));
    expect(spot.gcodeLines).toEqual(REF_MISC_RIM_SPOT);
    expect(res.gcodeLines).toEqual(REF_MISC_GROUPS);
    expect(res.spindleRpm).toBe(3000);
    expect(res.message).toBe('Drill 2 hole(s), peck 5.00 mm, deepest Z-21.803; T1 Ø6.000 is wider than 1 of 2 holes (Ø5.000)');
    const {gcode, errors} = validate(setup, stock, [SPOT10, DRILL6], [spot, res]);
    expect(errors).toEqual([]);
    expect(gcode).not.toMatch(CANNED);
    expect(gcode).toContain('T2 M6');
    expect(gcode).toContain('T1 M6');
    expect(gcode).toContain('M3 S3000');
    expect(gcode.indexOf('(OP Spot)')).toBeLessThan(gcode.indexOf('(OP Drill)'));
  });

  test('[R149] holes are ordered nearest-neighbour (+2-opt/or-opt) from the origin, as short as the FreeCAD TSP order, chained across depth groups', async () => {
    const pts: Array<[number, number]> = [[31, -2], [-30, 12], [-2, 1], [14, 11], [-17, -9], [-8, 15], [9, -13], [-24, -16], [26, 14]];
    const {model, walls} = makePlate(80, 50, 10, pts.map(([x, y]) => ({x, y, r: 2})));
    const {setup, stock} = setupFromModel(model);
    expect(model.faces[walls[0] - 1].surfaceType).toBe('cylindrical');
    const res = ok(await gen('plate 9 holes', model, setup, drillOp('drill', walls), tool(4, 'DRILL')));
    const order = visitOrder(res.gcodeLines);
    expect(order).toHaveLength(9);
    expect(new Set(order.map(p => p.join(',')))).toEqual(new Set(pts.map(p => `${p[0].toFixed(0)},${p[1].toFixed(0)}`)));
    expect(order[0]).toEqual([-2, 1]);  // nearest to the work origin
    // FreeCAD's TSP hole sorting (`tsp_solver.solve(points, startPoint=[0, 0])`) visits them in
    // this order (158.16 mm); the exhaustive optimum is 152.93 mm and the selection order 329.3 mm
    const freecadOrder: Array<[number, number]> = [[-2, 1], [-8, 15], [-30, 12], [-24, -16], [-17, -9], [9, -13], [14, 11], [26, 14], [31, -2]];
    expect(pathLength([0, 0], order)).toBeLessThanOrEqual(pathLength([0, 0], freecadOrder) + 1e-6);
    let best = Infinity;
    const permute = (rest: Array<[number, number]>, cur: [number, number], acc: number) => {
      if (acc >= best) return;
      if (!rest.length) {
        best = acc;
        return;
      }
      rest.forEach((p, i) => permute([...rest.slice(0, i), ...rest.slice(i + 1)], p, acc + Math.hypot(p[0] - cur[0], p[1] - cur[1])));
    };
    permute(pts, [0, 0], 0);
    expect(best).toBeCloseTo(152.932, 3);
    expect(pathLength([0, 0], order)).toBeLessThanOrEqual(best * 1.05);
    expect(pathLength([0, 0], order)).toBeLessThan(0.5 * pathLength([0, 0], pts));
    expect(validate(setup, stock, [tool(4, 'DRILL')], [res]).errors).toEqual([]);

    // A blind hole selected first is its own group, drilled first; the through holes then start next to it
    const {model: m2, walls: w2} = makePlate(80, 50, 10, [{x: 30, y: 18, r: 2, depth: 4}, ...pts.map(([x, y]) => ({x, y, r: 2}))]);
    const {setup: s2, stock: st2} = setupFromModel(m2);
    const res2 = ok(await gen('plate groups', m2, s2, drillOp('drill', w2), tool(4, 'DRILL')));
    const order2 = visitOrder(res2.gcodeLines);
    expect(order2[0]).toEqual([30, 18]);
    expect(plungesAt(res2.gcodeLines, 30, 18)).toEqual([-4]);
    expect(order2[1]).toEqual([26, 14]);  // nearest to the blind hole, not to the origin
    expect(plungesAt(res2.gcodeLines, 26, 14)).toEqual([-11.202]);  // through: -10 - 2/tan(59°)
    expect(validate(s2, st2, [tool(4, 'DRILL')], [res2]).errors).toEqual([]);
  });

  test('[R149] spot drill default depth is clamped to a shallow hole\'s depth (synthetic plate)', async () => {
    const {model, walls} = makePlate(40, 30, 8, [{x: -8, y: 0, r: 3, depth: 1}, {x: 8, y: 0, r: 3, depth: 0.05}]);
    const {setup, stock} = setupFromModel(model);
    const res = ok(await gen('plate shallow spot', model, setup, drillOp('spot_drill', walls), SPOT10));
    expect(plungesAt(res.gcodeLines, -8, 0)).toEqual([-1]);  // min(1.5, 3, 2.4, depth 1)
    expect(plungesAt(res.gcodeLines, 8, 0)).toEqual([-1.5]);  // hole depths up to 0.1 mm are ignored
    expect(validate(setup, stock, [SPOT10], [res]).errors).toEqual([]);
  });

  test('[R149] hole centres follow the setup transform (rotated and flipped setups)', async () => {
    const variants: Array<Partial<CamSetup>> = [
      {rotationDeg: 90},
      {up: {kind: 'axis', axis: '-Z'}},
      {up: {kind: 'axis', axis: '-Z'}, rotationDeg: 270, originXY: 'front-left'},
    ];
    for (const opts of variants) {
      const {setup, stock} = setupFromModel(e80, opts);
      const res = ok(await gen(`e80 ${JSON.stringify(opts)}`, e80, setup, drillOp('drill', [7, 8]), DRILL6));
      const expected = [[-15, 0, -7.5], [15, 0, -7.5]].map(p => toWorkPoint(p as V3, setup));
      const order = visitOrder(res.gcodeLines);
      expect(order).toHaveLength(2);
      for (const [x, y] of order) {
        expect(expected.some(p => Math.abs(p[0] - x) < 2e-3 && Math.abs(p[1] - y) < 2e-3)).toBe(true);
        expect(plungesAt(res.gcodeLines, x, y)).toEqual([-16.803]);  // through either way up
      }
      expect(validate(setup, stock, [DRILL6], [res]).errors).toEqual([]);
    }
  });

  test('[E124] [R149] [R179] [R180] holes 10° off vertical are drilled straight down along Z in a setup tilted 10° (G55, no G68)', async () => {
    const holes: PlateHole[] = [{x: -15, y: 0, r: 3}, {x: 15, y: 0, r: 3}];
    // the 60 × 30 × 15 plate turned -10° about model Y: hole axes (-sin 10°, 0, cos 10°)
    const turn = (p: V3): V3 => {
      const t = -10 * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
    };
    const tilted = makePlate(60, 30, 15, holes, 48, turn);
    const flat = makePlate(60, 30, 15, holes);
    // Z0 at the model top: the shared stock is the model-axis box around the leaning plate, turned with it ([R189])
    const {setup, stock} = setupFromModel(tilted.model, {name: 'Setup 2', wcs: 'G55', tilt: {axis: 'Y', deg: 10}, originZ: 'model-top'});
    const res = ok(await gen('tilted plate drill', tilted.model, setup, drillOp('drill', tilted.walls), DRILL6));
    for (const x of [-15, 15]) {
      expect(plungesAt(res.gcodeLines, x, 0)).toEqual([-16.803]);  // through: -15 - 3/tan(59°), straight down Z
    }
    expect(visitOrder(res.gcodeLines)).toHaveLength(2);
    // the same plunges as the untilted plate in an untilted setup (the visiting order may tie-break differently)
    const plunges = (lines: string[]) => lines.filter(l => l.startsWith('G1')).sort();
    const {setup: flatSetup} = setupFromModel(flat.model);
    const flatRes = ok(await gen('flat plate drill', flat.model, flatSetup, drillOp('drill', flat.walls), DRILL6));
    expect(plunges(res.gcodeLines)).toEqual(plunges(flatRes.gcodeLines));
    expect(res.gcodeLines).toHaveLength(flatRes.gcodeLines.length);
    const {gcode, errors} = validate(setup, stock, [DRILL6], [res]);
    expect(errors).toEqual([]);
    expect(gcode).toContain('G0 G55 G17 G21 G40 G90 G94');
    expect(gcode).not.toMatch(/\bG68\b/);

    // untilted, the same holes lean 10° and are refused, naming the angle and the tilt that fixes it ([R181])
    const {setup: plain} = setupFromModel(tilted.model);
    const off = await gen('tilted plate untilted setup', tilted.model, plain, drillOp('drill', tilted.walls), DRILL6);
    expect(errorOf(off)).toBe(`Face #${tilted.walls[0]}: hole axis 10.0° off vertical; tilt the setup Y 10.0° to drill it.`);
  });

  test('[E124] [R181] hole ops refuse axes more than 0.5° off work Z with the angle and the tilt that makes them vertical', async () => {
    const holes: PlateHole[] = [{x: -15, y: 0, r: 3}, {x: 15, y: 0, r: 3}];
    const turnY = (deg: number) => (p: V3): V3 => {
      const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
    };
    const turnX = (deg: number) => (p: V3): V3 => {
      const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      return [p[0], c * p[1] - s * p[2], s * p[1] + c * p[2]];
    };
    const plate = (xf: (p: V3) => V3) => {
      const m = makePlate(60, 30, 15, holes, 48, xf);
      return {...m, ...setupFromModel(m.model)};
    };

    // within 0.5°: drilled as vertical
    const nearly = plate(turnY(0.3));
    ok(await gen('0.3° plate', nearly.model, nearly.setup, drillOp('drill', nearly.walls), DRILL6));

    // 1° off about Y: refused by drill and spot drill (faces and rim edges), suggesting tilt Y 1°
    const one = plate(turnY(-1));
    expect(errorOf(await gen('1° drill', one.model, one.setup, drillOp('drill', one.walls), DRILL6)))
      .toBe(`Face #${one.walls[0]}: hole axis 1.0° off vertical; tilt the setup Y 1.0° to drill it.`);
    expect(errorOf(await gen('1° spot', one.model, one.setup, drillOp('spot_drill', one.walls), SPOT10)))
      .toContain('hole axis 1.0° off vertical; tilt the setup Y 1.0° to spot drill it.');
    const rim = await gen('1° rim edge', one.model, one.setup, drillOp('drill', [], [[1, one.walls[0]]]), DRILL6);
    expect(errorOf(rim)).toMatch(/^Edge at Z-?\d+\.\d{3}: hole axis 1\.0° off vertical; tilt the setup Y 1\.0° to drill it\.$/);

    // 12° about X: suggests tilt X; bore, ream and thread mill refuse the same way
    const x12 = plate(turnX(12));
    const why = `Face #${x12.walls[0]}: hole axis 12.0° off vertical; tilt the setup X -12.0° to`;
    expect(errorOf(await gen('12° X drill', x12.model, x12.setup, drillOp('drill', x12.walls), DRILL6))).toBe(`${why} drill it.`);
    const input = (type: string, t: CamGenerateToolPayload, extra: Partial<CamGenerateOpPayload> = {}) => ({
      op: {...drillOp('drill', x12.walls), type, toolNumber: t.number, side: 'inside', ...extra} as CamGenerateOpPayload,
      tool: t, setup: x12.setup, model: x12.model,
    });
    expect(errorOf(await generateNativeBore(input('bore', tool(4, 'FLAT'))))).toBe(`${why} bore it.`);
    expect(errorOf(await generateNativeReam(input('ream', tool(6, 'REAMER'))))).toBe(`${why} ream it.`);
    expect(errorOf(await generateNativeThreadMill(input('thread_mill', tool(4, 'THREAD_MILL'), {threadPitchMm: 1}))))
      .toBe(`${why} thread-mill it.`);

    // a compound lean has no single tilt; a 60° (sideways) axis keeps the plain error
    const both = plate(p => turnX(8)(turnY(8)(p)));
    expect(errorOf(await gen('compound', both.model, both.setup, drillOp('drill', both.walls), DRILL6)))
      .toMatch(/off vertical \(leaning 8\.\d° in X and 8\.\d° in Y\); no single setup tilt makes it vertical: use a setup with the hole axis up to drill it\.$/);
    const side = plate(turnY(60));
    expect(errorOf(await gen('sideways', side.model, side.setup, drillOp('drill', side.walls), DRILL6)))
      .toContain('is not a vertical cylindrical hole face');
  });

  test('[R149] refuses outer bosses, solid-centre and covered holes, and non-hole faces/edges with clear errors', async () => {
    const {setup: sb} = setupFromModel(blind);
    const {setup: sm} = setupFromModel(misc);
    const {setup: se} = setupFromModel(e80);
    const err = async (label: string, model: StepModel, setup: CamGenerateSetupPayload, op: CamGenerateOpPayload, t = DRILL6) =>
      errorOf(await gen(label, model, setup, op, t));
    expect(await err('boss face', blind, sb, drillOp('drill', [7]))).toBe('Face #7 is an outer cylindrical boss, not a hole.');
    expect(await err('boss face spot', blind, sb, drillOp('spot_drill', [8, 7]), SPOT10)).toBe('Face #7 is an outer cylindrical boss, not a hole.');
    expect(await err('boss rim', blind, sb, drillOp('drill', [], [[10, 7]]))).toBe('Circular edge at (-18.00, 0.00) belongs to an outer boss, not a hole.');
    expect(await err('groove inner wall', misc, sm, drillOp('drill', [16]))).toBe('Face #16 is an outer cylindrical boss, not a hole.');
    // the outer wall of an annular groove faces its axis but surrounds a solid core
    expect(await err('groove outer wall', misc, sm, drillOp('drill', [10])))
      .toBe('Face #10 is not an open hole: its centre X0.000 Y0.000 is solid material.');
    // a hole opening on the bottom of the part is covered by material above it
    expect(await err('covered', misc, sm, drillOp('spot_drill', [12]), SPOT10))
      .toBe('The hole at X25.000 Y10.000 (top Z-8.000) is covered by the part above it: it cannot be drilled from the top of this setup.');
    expect(await err('planar face', e80, se, drillOp('drill', [3])))
      .toBe('Face #3 is not a vertical cylindrical hole face (select hole wall faces or circular hole-rim edges).');
    expect(await err('straight edge', e80, se, drillOp('drill', [], [[1, 3]]))).toBe('Edge at Z0.000 is not a horizontal circular hole rim edge.');
    expect(await err('no targets', e80, se, drillOp('drill', [999]))).toBe('Drill operation requires cylindrical hole face(s) or circular hole-rim edge(s).');
    expect(await err('no targets spot', e80, se, drillOp('spot_drill', []), SPOT10))
      .toBe('Spot drill operation requires cylindrical hole face(s) or circular hole-rim edge(s).');
    // the bottom rim of a hole gives no depth, so drilling it needs depthMm
    expect(await err('bottom rim', e80, se, drillOp('drill', [], [[5, 7]])))
      .toBe('Could not determine hole depth from the selected edge(s); specify depthMm or select the cylindrical hole face(s).');
    expect(plungesAt(ok(await gen('bottom rim depth', e80, se, drillOp('drill', [], [[5, 7]], {depthMm: 1}), DRILL6)).gcodeLines, -15, 0))
      .toEqual([-16]);
  });

  test('[R149] tool validation: drill takes DRILL/CENTER/SPOT_DRILL/FLAT/untyped, spot_drill takes SPOT_DRILL/CENTER/CHAMFER/V(angle)/COUNTER/DRILL', async () => {
    const {setup} = setupFromModel(e80);
    for (const type of ['DRILL', 'CENTER', 'SPOT_DRILL', 'FLAT', '']) {
      ok(await gen(`drill ${type}`, e80, setup, drillOp('drill', [7]), tool(6, type)));
    }
    for (const type of ['BALL', 'BULL', 'FACE', 'V', 'CHAMFER', 'COUNTER', 'WOODRUFF', 'TAP', 'THREAD_SP']) {
      expect(errorOf(await gen(`drill ${type}`, e80, setup, drillOp('drill', [7]), tool(6, type, {name: 'cutter'}))))
        .toBe(`Drill needs a drill, center drill, spot drill or flat tool; T1 (cutter) is ${type}.`);
    }
    for (const type of ['SPOT_DRILL', 'CENTER', 'CHAMFER', 'COUNTER', 'DRILL']) {
      ok(await gen(`spot ${type}`, e80, setup, drillOp('spot_drill', [7]), tool(6, type)));
    }
    ok(await gen('spot V', e80, setup, drillOp('spot_drill', [7]), tool(6, 'V', {tipAngleDeg: 60})));
    expect(errorOf(await gen('spot V no angle', e80, setup, drillOp('spot_drill', [7]), tool(6, 'V', {name: 'vee'}))))
      .toBe('T1 (vee) has no tip angle: set tipAngleDeg in the tool table.');
    for (const type of ['FLAT', 'BALL', 'BULL', 'FACE', 'WOODRUFF', 'THREAD_SP', 'THREAD_MP', '']) {
      expect(errorOf(await gen(`spot ${type}`, e80, setup, drillOp('spot_drill', [7]), tool(6, type, {name: 'cutter'}))))
        .toBe(`Spot drill needs a spot drill, center drill, chamfer, V-bit, countersink or drill tool; T1 (cutter) is ${type || 'FLAT'}.`);
    }
    expect(errorOf(await gen('no diameter', e80, setup, drillOp('drill', [7]), tool(0, 'DRILL')))).toBe('Tool T1 has no valid diameter.');
    for (const peckDepthMm of [0.01, 2000]) {
      expect(errorOf(await gen('bad peck', e80, setup, drillOp('drill', [7], [], {peckDepthMm}), DRILL6)))
        .toBe('peckDepthMm must be a number from 0.05 to 1000.');
    }
    // like FreeCAD an oversized drill is not refused, only pointed out
    expect(ok(await gen('oversized', e80, setup, drillOp('drill', [7, 8]), tool(8, 'DRILL'))).message)
      .toBe('Drill 2 hole(s), deepest Z-17.403; T1 Ø8.000 is wider than all 2 holes (Ø6.000)');
  });

  test('[E180] [R230] [R211] tilted counterbored holes from the turned stock: pecks start 1 mm above the counterbore floor, the rapid stops 2 mm above the material', async () => {
    // the session's Setup 2: a 60 × 30 × 15 plate with Ø9.5 × 6 counterbores over Ø6.35 through holes,
    // turned -10° about model Y and drilled in a setup tilted Y 10° from the turned stock block
    const turn = (p: V3): V3 => {
      const t = -10 * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
    };
    const {model, holeWalls} = makeCounterborePlate(60, 30, 15, [-15, 15].map(x => ({x, y: 0, R: 4.75, depth: 6, r: 3.175})), 48, turn);
    let plan = emptyPlan(model);
    plan = {...plan, setups: [{...plan.setups[0], tilt: {axis: 'Y', deg: 10}}]};
    const start = await setupStart(plan, model, new Uint8Array(0), 'Setup 1');
    expect(start.plain).toBe(false);
    const solid = start.work!;
    const ev = evaluateSetup(plan.setups[0], model, plan.stock);
    const setup: CamGenerateSetupPayload = {
      name: 'Setup 1', wcs: 'G54', basis: ev.basis, originOriented: ev.originOriented, stockShape: ev.stockShape,
      workStockBounds: start.request!.workStockBounds, workModelBounds: ev.workModelBounds,
    };
    const stockTop = setup.workStockBounds.max[2];
    const partTop = ev.workModelBounds.max[2], partBottom = ev.workModelBounds.min[2];
    const holeTop = partTop - 6;  // the counterbore floor
    expect(stockTop - holeTop).toBeGreaterThan(9);  // the turned block's top corner is far above it
    const t = tool(6.35, 'FLAT', {name: '6.35mm flat'});
    const op = drillOp('drill', holeWalls, [], {peckDepthMm: 1.5, feedMmPerMin: 80});
    const drill = (extra: Partial<CamGenerateOpPayload> = {}) =>
      generateNativeDrill({op: {...op, ...extra}, tool: t, setup, model, startSolid: solid});
    const res = ok(await drill());
    const R = holeTop + 1;
    const lines = res.gcodeLines;
    expect(visitOrder(lines)).toHaveLength(2);
    for (const [x, y] of visitOrder(lines)) {
      // pecks of 1.5 mm counted from R, 1 mm above the hole top (not from the turned stock top + 3)
      const ps = plungesAt(lines, x, y);
      expect(ps[0]).toBeCloseTo(R, 3);
      expect(ps[1]).toBeCloseTo(R - 1.5, 3);
      expect(ps[ps.length - 1]).toBeCloseTo(partBottom, 3);
      const pecks = Math.ceil((R - partBottom) / 1.5 - 1e-6);
      expect(ps).toHaveLength(1 + pecks + (pecks - 1));  // feed to R, the pecks and their re-entries
      // every peck retracts to R
      const retracts = lines.filter(l => new RegExp(`^G0 X${x.toFixed(3)} Y${y.toFixed(3)} Z`).test(l))
        .map(l => Number(/Z(-?[\d.]+)/.exec(l)![1])).filter(z => Math.abs(z - R) < 1e-3);
      expect(retracts).toHaveLength(pecks);
      // the rapid down stops 2 mm above the turned block within the tool radius + 3 mm, below the travel plane
      const first = lines.findIndex(l => l.startsWith(`G1 X${x.toFixed(3)} Y${y.toFixed(3)} Z`));
      expect(lines[first - 1]).toMatch(/^G0 /);
      const stop = Number(/Z(-?[\d.]+)/.exec(lines[first - 1])![1]);
      const near = solidTopNear(solid, [{pts: [[x, y]], closed: false}], 3.175 + 3);
      expect(stop).toBeGreaterThanOrEqual(near + 2 - 1e-3);
      expect(stop).toBeLessThan(near + 2 + 1e-2);
      expect(stop).toBeLessThan(stockTop + 3);
    }
    // the post keeps the rapid (2 mm above the material) and the program checks clean
    const gcode = assembleNativeProgram(setup, [t], [res], solid);
    const issues = validateProgram(gcode, buildModel(gcode, new Coordinate(0, 0, stockTop + 5)), start.stockBox);
    expect(issues.filter(i => i.severity == 'error')).toEqual([]);  // [R49]: the rapids stay above the turned block
    expect(gcode.split('\n').filter(l => /^G1 .*Z/.test(l)).length).toBe(lines.filter(l => l.startsWith('G1')).length);

    // startZ overrides the start: lower (the first peck then cuts from the material top, noted) or higher
    const low = ok(await drill({startZ: holeTop - 2}));
    expect(plungesAt(low.gcodeLines, 15, 0)[0]).toBeCloseTo(holeTop - 1, 3);
    expect(low.message).toContain(`; start Z${(holeTop - 2).toFixed(3)} is below the material over all 2 holes: the first peck cuts from the material top`);
    const high = ok(await drill({startZ: holeTop + 3}));
    expect(plungesAt(high.gcodeLines, 15, 0)[0]).toBeCloseTo(holeTop + 4, 3);
    expect(high.message).not.toContain('below the material');
    // validation: above the hole bottom and in range
    expect(errorOf(await drill({startZ: partBottom - 0.5})))
      .toMatch(new RegExp(`^startZ ${(partBottom - 0.5).toFixed(3)} is not above the bottom of the hole at X-?15\\.000 Y0\\.000 \\(Z${partBottom.toFixed(3)}\\)\\.$`));
    expect(errorOf(await drill({startZ: 20000}))).toBe('startZ must be a number from -10000 to 10000.');
  });

  test('[R230] [R149] startZ on a plain flat stock: pecks count from 1 mm above a start below the stock top; a start above it keeps the FreeCAD travel plane', async () => {
    const {setup} = setupFromModel(e80);
    const res = ok(await gen('e80 startZ', e80, setup, drillOp('drill', [7], [], {peckDepthMm: 4, startZ: -2}), DRILL6));
    // no starting solid: rapid to the travel plane Z3, feed to R = Z-1, pecks of 4 mm from there
    expect(res.gcodeLines.slice(0, 4)).toEqual(['G0 Z5.000', 'G0 X-15.000 Y0.000', 'G0 Z3.000', 'G1 X-15.000 Y0.000 Z-1.000 F150.000']);
    expect(plungesAt(res.gcodeLines, -15, 0)).toEqual([-1, -5, -4.8, -9, -8.8, -13, -12.8, -16.803]);
    expect(res.message).toBe('Drill 1 hole(s), peck 4.00 mm, deepest Z-16.803; start Z-2.000 is below the material over the hole: the first peck cuts from the material top');
    // depth stays measured from the hole top
    const deep = ok(await gen('e80 startZ depth', e80, setup, drillOp('drill', [7], [], {depthMm: 6, startZ: -2}), DRILL6));
    expect(plungesAt(deep.gcodeLines, -15, 0)).toEqual([-6]);
    // a spot drill starting above the stock top: R = start + 2 (FreeCAD's SafeHeight)
    const spot = ok(await gen('e80 spot startZ', e80, setup, drillOp('spot_drill', [7], [], {startZ: 2}), SPOT10));
    expect(spot.gcodeLines).toEqual(['G0 Z7.000', 'G0 X-15.000 Y0.000', 'G0 Z4.000', 'G1 X-15.000 Y0.000 Z-1.500 F150.000', 'G0 X-15.000 Y0.000 Z4.000', 'G0 Z7.000']);
  });

  const bodyStepPath = path.resolve(__dirname, '../../../models/Body.STEP');
  const testBody = fs.existsSync(bodyStepPath) ? test : test.skip;

  testBody('[R149] Body.STEP (-Y up, tube stock): holes under the bayonet lugs are refused as covered, open bores drill', async () => {
    const bytes = new Uint8Array(fs.readFileSync(bodyStepPath));
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const {setup, stock} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {
        shape: 'tube', mode: 'fixed', diameterMm: 84.8, innerDiameterMm: 59.1, heightMm: 27,
        marginSideMm: 0, marginTopMm: 0, marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });
    const drill3 = tool(3, 'DRILL');
    // Ø3.15 pin hole (split halves) whose top at Z-10.2 lies under a lug from Z-5 up
    expect(errorOf(await gen('body covered', model, setup, drillOp('drill', [2, 79]), drill3)))
      .toMatch(/^The hole at X-22\.324 Y27\.603 \(top Z-10\.200\) is covered by the part above it/);
    const res = ok(await gen('body recess', model, setup, drillOp('spot_drill', [12, 52]), tool(6, 'SPOT_DRILL')));
    expect(res.message).toBe('Spot drill 1 hole(s), deepest Z-6.500');
    expect(validate(setup, stock, [tool(6, 'SPOT_DRILL')], [res]).errors).toEqual([]);
  });
});

// ------------------------------------------------------------------ FreeCAD-made STEP parts
//
// Made with FreeCAD (`freecadcmd`) and exported with `Shape.exportStep`, then gzip -9 | base64:
//   E80:   Part.makeBox(60, 30, 15, (-30, -15, -15)) minus Ø6 cylinders at (±15, 0) (through).
//          Faces: 3 top, 5 bottom, 7 / 8 hole walls.
//   BLIND: the same block minus a Ø6 × 8 hole at (0, 0) with a 118° cone bottom (apex Z-9.803) and a
//          Ø5 × 6 flat-bottom hole at (15, 0), plus a Ø8 × 4 boss at (-18, 0) on top.
//          Faces: 3 top, 7 boss wall, 8 / 9 hole walls, 10 boss top, 11 cone bottom, 12 flat bottom.
//   MISC:  80 × 40 × 20 block (Z in [-20, 0]) minus a Ø8 through hole at (-25, 0) cut by two half
//          cylinders (faces 8, 9), an annular groove ID 6 / OD 14 × 4 at (0, 0) (outer wall 10, floor 14,
//          inner wall 16), a Ø5 hole from the bottom up to Z-8 at (25, 10) (wall 12, ceiling 15) and a
//          Ø10 × 3 counterbore (wall 7, floor 13) over a Ø5 through hole (wall 11) at (25, -10).
const E80_STEP = `
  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
  SLYK5SYAAA==
`;

const BLIND_STEP = `
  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
  BYo+vsXv/h3OTv6Dw/8Bs9wS1e8wAAA=
`;

const MISC_STEP = `
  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
`;
