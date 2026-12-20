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

import type {ManifoldToplevel} from 'manifold-3d';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {assembleNativeProgram, loadManifold, NativeOpResult, NativeOpSuccess, toWorkPoint} from './nativeCamCommon';
import {gougeCheckNativeOps} from './nativeGouge';
import {leftoverCheckNativeOps} from './nativeLeftover';
import {generateNativeReam} from './nativeReam';
import type {NativeVerifyOp} from './nativeVerifyTypes';

type V3 = [number, number, number];

let wasm: ManifoldToplevel;

// ------------------------------------------------------------------ Synthetic B-rep builders

class MeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];
  private vmap = new Map<string, number>();
  private first = 0;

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

  tri(a: V3, b: V3, c: V3): void {
    const ia = this.vert(a), ib = this.vert(b), ic = this.vert(c);
    if (ia != ib && ib != ic && ic != ia) this.indices.push(ia, ib, ic);
  }

  quad(a: V3, b: V3, c: V3, d: V3): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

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
  /** Blind cylindrical depth; through-hole when omitted. */
  depth?: number
  /** Optional conical drill-point depth below `depth` (blind cone bottom). */
  coneDepth?: number
  /** Split the cylindrical wall into two 180-degree half-cylinder faces. */
  split?: boolean
  /** Blind hole opening from the bottom face instead of the top (covered from above). */
  fromBottom?: boolean
}

/**
 * Watertight L x W x H plate (Z in [-H, 0], centred in XY) with vertical round holes.
 * Returns the StepModel, top/bottom face IDs, and wall face ID list(s) per hole.
 */
function makePlate(
  L: number,
  W: number,
  H: number,
  holes: PlateHole[],
  segs = 64,
): { model: StepModel, topFace: number, botFace: number, walls: number[][] } {
  const b = new MeshBuilder();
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

  const topRings = holes.filter(h => !h.fromBottom).map(h => ring(h, 0));
  const botRings = holes.filter(h => h.depth == undefined || h.fromBottom).map(h => ring(h, -H));
  const topFace = planar(0, topRings, true);
  const botFace = planar(-H, botRings, false);

  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();

  const walls: number[][] = [];
  for (const h of holes) {
    const zHi = h.fromBottom ? -H + (h.depth ?? H / 2) : 0;
    const zLo = h.fromBottom ? -H : (h.depth == undefined ? -H : -h.depth);
    const top = ring(h, zHi), bot = ring(h, zLo);
    if (h.split) {
      const half = segs / 2;
      for (let i = 0; i < half; i++) {
        const j = (i + 1) % segs;
        b.quad(bot[i], top[i], top[j], bot[j]);
      }
      const f1 = b.endFace();
      for (let i = half; i < segs; i++) {
        const j = (i + 1) % segs;
        b.quad(bot[i], top[i], top[j], bot[j]);
      }
      const f2 = b.endFace();
      walls.push([f1, f2]);
    } else {
      for (let i = 0; i < segs; i++) {
        const j = (i + 1) % segs;
        b.quad(bot[i], top[i], top[j], bot[j]);
      }
      walls.push([b.endFace()]);
    }
    if (h.fromBottom) {
      const cap = ring(h, zHi);
      for (let i = 0; i < segs; i++) b.tri([h.x, h.y, zHi], cap[(i + 1) % segs], cap[i]);
      b.endFace();
    } else if (h.depth != undefined) {
      const botR = ring(h, -h.depth);
      if (h.coneDepth && h.coneDepth > 0) {
        const apex: V3 = [h.x, h.y, -h.depth - h.coneDepth];
        for (let i = 0; i < segs; i++) b.tri(apex, botR[i], botR[(i + 1) % segs]);
        b.endFace();
      } else {
        for (let i = 0; i < segs; i++) b.tri([h.x, h.y, -h.depth], botR[i], botR[(i + 1) % segs]);
        b.endFace();
      }
    }
  }
  return {model: b.build('plate'), topFace, botFace, walls};
}

/** Plate with a protruding outer cylindrical boss on top (for boss refusal tests). */
function makePlateWithBoss(L = 50, W = 40, H = 10, bossR = 5, bossH = 5, segs = 48): { model: StepModel, bossWall: number, bossTop: number } {
  const b = new MeshBuilder();
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2;
  const ring = (z: number): V3[] => Array.from({length: segs}, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [bossR * Math.cos(a), bossR * Math.sin(a), z];
  });
  const topRing = ring(0);
  const polys: Array<Array<[number, number]>> = [
    [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
    topRing.map(p => [p[0], p[1]] as [number, number]).reverse(),
  ];
  const pts = polys.flat();
  for (const [i, j, k] of wasm.triangulate(polys)) {
    const A: V3 = [pts[i][0], pts[i][1], 0], B: V3 = [pts[j][0], pts[j][1], 0], C: V3 = [pts[k][0], pts[k][1], 0];
    const ccw = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) > 0;
    if (ccw) b.tri(A, B, C); else b.tri(A, C, B);
  }
  b.endFace();
  b.quad([x0, y0, -H], [x0, y1, -H], [x1, y1, -H], [x1, y0, -H]);
  b.endFace();
  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();

  const bBot = ring(0), bTop = ring(bossH);
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    // Outward normals away from axis
    b.quad(bBot[i], bBot[j], bTop[j], bTop[i]);
  }
  const bossWall = b.endFace();
  for (let i = 0; i < segs; i++) b.tri([0, 0, bossH], bTop[i], bTop[(i + 1) % segs]);
  const bossTop = b.endFace();
  return {model: b.build('boss_plate'), bossWall, bossTop};
}

/** Plate with an annular groove (outer inward cylindrical wall surrounding a solid central core). */
function makeAnnularGroovePlate(L = 50, W = 40, H = 12, rOuter = 6, rInner = 2.5, depth = 6, segs = 48): { model: StepModel, outerWall: number } {
  const b = new MeshBuilder();
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2;
  const ring = (r: number, z: number): V3[] => Array.from({length: segs}, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  });
  const oTop = ring(rOuter, 0), iTop = ring(rInner, 0);
  const polys: Array<Array<[number, number]>> = [
    [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
    oTop.map(p => [p[0], p[1]] as [number, number]).reverse(),
  ];
  const pts = polys.flat();
  for (const [i, j, k] of wasm.triangulate(polys)) {
    const A: V3 = [pts[i][0], pts[i][1], 0], B: V3 = [pts[j][0], pts[j][1], 0], C: V3 = [pts[k][0], pts[k][1], 0];
    const ccw = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) > 0;
    if (ccw) b.tri(A, B, C); else b.tri(A, C, B);
  }
  b.endFace();
  // Solid core top cap at Z = 0
  for (let i = 0; i < segs; i++) b.tri([0, 0, 0], iTop[i], iTop[(i + 1) % segs]);
  b.endFace();
  // Bottom and 4 outer walls
  b.quad([x0, y0, -H], [x0, y1, -H], [x1, y1, -H], [x1, y0, -H]);
  b.endFace();
  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();
  // Outer groove wall (inward normals)
  const oBot = ring(rOuter, -depth), iBot = ring(rInner, -depth);
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(oBot[i], oTop[i], oTop[j], oBot[j]);
  }
  const outerWall = b.endFace();
  // Inner core wall (outward normals)
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(iBot[i], iBot[j], iTop[j], iTop[i]);
  }
  b.endFace();
  // Annular floor
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(iBot[i], oBot[i], oBot[j], iBot[j]);
  }
  b.endFace();
  return {model: b.build('annular_groove'), outerWall};
}

/** Plate with a counterbored through-hole (rTop down to -cbDepth, then rBot through to -H). */
function makeCounterboredPlate(
  L = 50,
  W = 40,
  H = 15,
  rTop = 5,
  cbDepth = 4,
  rBot = 3,
  segs = 64,
): { model: StepModel, cbWall: number, boreWall: number } {
  const b = new MeshBuilder();
  const x0 = -L / 2, x1 = L / 2, y0 = -W / 2, y1 = W / 2;
  const ring = (r: number, z: number): V3[] => Array.from({length: segs}, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  });
  const planar = (z: number, r: number, up: boolean) => {
    const hr = ring(r, z);
    const polys: Array<Array<[number, number]>> = [
      [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
      hr.map(p => [p[0], p[1]] as [number, number]).reverse(),
    ];
    const pts = polys.flat();
    for (const [i, j, k] of wasm.triangulate(polys)) {
      const A: V3 = [pts[i][0], pts[i][1], z], B: V3 = [pts[j][0], pts[j][1], z], C: V3 = [pts[k][0], pts[k][1], z];
      const ccw = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) > 0;
      if (ccw == up) b.tri(A, B, C); else b.tri(A, C, B);
    }
    return b.endFace();
  };
  planar(0, rTop, true);
  planar(-H, rBot, false);
  b.quad([x0, y0, -H], [x1, y0, -H], [x1, y0, 0], [x0, y0, 0]);
  b.endFace();
  b.quad([x1, y0, -H], [x1, y1, -H], [x1, y1, 0], [x1, y0, 0]);
  b.endFace();
  b.quad([x1, y1, -H], [x0, y1, -H], [x0, y1, 0], [x1, y1, 0]);
  b.endFace();
  b.quad([x0, y1, -H], [x0, y0, -H], [x0, y0, 0], [x0, y1, 0]);
  b.endFace();

  const cbTop = ring(rTop, 0), cbBot = ring(rTop, -cbDepth);
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(cbBot[i], cbTop[i], cbTop[j], cbBot[j]);
  }
  const cbWall = b.endFace();

  const bTop = ring(rBot, -cbDepth), bBot = ring(rBot, -H);
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(bTop[i], cbBot[i], cbBot[j], bTop[j]);
  }
  b.endFace();

  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    b.quad(bBot[i], bTop[i], bTop[j], bBot[j]);
  }
  const boreWall = b.endFace();

  return {model: b.build('cbore_plate'), cbWall, boreWall};
}

// ------------------------------------------------------------------ Helpers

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

function makeTool(diameterMm: number, type = 'REAMER', extra: Partial<CamGenerateToolPayload> = {}, number = 1): CamGenerateToolPayload {
  return {number, name: `${diameterMm}mm ${type.toLowerCase() || 'untyped'}`, type, diameterMm, ...extra};
}

function reamOp(
  faceIds: number[],
  edgeFaces: [number, number][] = [],
  extra: Partial<CamGenerateOpPayload> = {},
): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Ream holes',
    type: 'ream',
    toolNumber: 1,
    faceIds,
    edgeFaces,
    side: 'inside',
    cutDirection: 'climb',
    ...extra,
  };
}

function expectOk(res: NativeOpResult): NativeOpSuccess {
  if (!res.ok) throw new Error(`Expected success, got error: ${res.error}`);
  return res;
}

function expectErr(res: NativeOpResult): string {
  if (res.ok) throw new Error(`Expected error, got success: ${res.message}`);
  return res.error;
}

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

const CANNED_CYCLE_RE = /\bG0?(73|8[1-9]|98|99)\b/;

/** Extracts XY hole visit order from G0 X.. Y.. positioning moves. */
function visitOrder(lines: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const l of lines) {
    const m = /^G0 X(-?\d+\.\d+) Y(-?\d+\.\d+)/.exec(l);
    if (!m) continue;
    out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

/** Returns any G0 move that moves sideways or plunges below `stockTop`, or rapids upward while still inside a hole (`z0 < holeTop`). */
function badRapids(lines: string[], stockTop: number, holeTop: number): string[] {
  let x = 0, y = 0, z = Infinity;
  const bad: string[] = [];
  for (const ln of lines) {
    const m = /^G([01])\b/.exec(ln);
    if (!m) continue;
    const word = (k: string) => {
      const r = new RegExp(`${k}(-?\\d+(?:\\.\\d+)?)`).exec(ln);
      return r ? Number(r[1]) : undefined;
    };
    const nx = word('X') ?? x, ny = word('Y') ?? y, nz = word('Z') ?? z;
    if (m[1] == '0') {
      const subSurface = nz < stockTop - 1e-6 && (nx != x || ny != y || nz < z);
      const rapidOutOfHole = z < holeTop - 1e-6 && nz > z;
      if (subSurface || rapidOutOfHole) bad.push(ln);
    }
    x = nx;
    y = ny;
    z = nz;
  }
  return bad;
}

async function run3DVerify(
  model: StepModel,
  setup: CamGenerateSetupPayload,
  op: CamGenerateOpPayload,
  tool: CamGenerateToolPayload,
  res: NativeOpSuccess,
) {
  const vops: NativeVerifyOp[] = [{op: {...op, toolNumber: tool.number}, tool, gcodeLines: res.gcodeLines, verify: res.verify}];
  const gouge = await gougeCheckNativeOps(vops, setup, model);
  const leftover = await leftoverCheckNativeOps(vops, gouge.bands, setup, model);
  return {gouge, leftover};
}

// ------------------------------------------------------------------ Tests

describe('nativeReam', () => {
  beforeAll(async () => {
    wasm = await loadManifold();
  });

  test('single through-hole reaming: single plunge, breakthrough, G4 dwell, G1 feed-out retract, zero canned cycles, 0 gouge & ~100% leftover', async () => {
    const {model, walls} = makePlate(50, 40, 15, [{x: 10, y: -5, r: 3}]);
    const {setup, stock} = setupFromModel(model);
    const reamer = makeTool(6, 'REAMER');
    const op = reamOp(walls[0], [], {peckDepthMm: 3});  // peckDepthMm must be ignored (never peck!)

    const res = expectOk(await generateNativeReam({op, tool: reamer, setup, model}));

    // Breakthrough = min(1.0, 6 * 0.15) = 0.9 mm -> Z-15.900
    expect(res.gcodeLines).toEqual([
      'G0 Z5.000',
      'G0 X10.000 Y-5.000',
      'G0 Z2.000',
      'G1 Z-15.900 F150.000',
      'G4 P0.3',
      'G1 Z2.000 F225.000',
      'G0 Z5.000',
    ]);
    expect(res.verify).toEqual({targets: walls[0], targetZMin: -15.9});
    expect(res.moves).toBe(6);  // 6 G0/G1 motion lines (G4 dwell excluded)
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(badRapids(res.gcodeLines, stock.top, 0)).toEqual([]);

    const {gcode, errors} = validate(setup, stock, [reamer], [res]);
    expect(errors).toEqual([]);
    expect(gcode).not.toMatch(CANNED_CYCLE_RE);

    // Larger Ø10 reamer caps breakthrough at 1.0 mm (10 * 0.15 = 1.5 -> 1.0)
    const {model: m10, walls: w10} = makePlate(50, 40, 15, [{x: 0, y: 0, r: 5}]);
    const {setup: s10} = setupFromModel(m10);
    const res10 = expectOk(await generateNativeReam({op: reamOp(w10[0]), tool: makeTool(10, 'REAMER'), setup: s10, model: m10}));
    expect(res10.gcodeLines).toContain('G1 Z-16.000 F150.000');

    // 3D gouge & leftover verification
    const {gouge, leftover} = await run3DVerify(model, setup, op, reamer, res);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBe(0);
    expect(leftover.checked).toBe(true);
    expect(leftover.operations?.[0]?.checked).toBe(true);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);
  });

  test('single blind-hole reaming: stops cleanly at hole.zMin with no breakthrough, 0 gouge & ~100% leftover', async () => {
    const {model, walls} = makePlate(50, 40, 15, [{x: -8, y: 4, r: 4, depth: 9}]);
    const {setup, stock} = setupFromModel(model);
    const reamer = makeTool(8, 'REAMER');
    const op = reamOp(walls[0], [], {feedMmPerMin: 120, spindleRpm: 2000});

    const res = expectOk(await generateNativeReam({op, tool: reamer, setup, model}));

    expect(res.spindleRpm).toBe(2000);
    expect(res.gcodeLines).toEqual([
      'G0 Z5.000',
      'G0 X-8.000 Y4.000',
      'G0 Z2.000',
      'G1 Z-9.000 F120.000',
      'G4 P0.3',
      'G1 Z2.000 F180.000',
      'G0 Z5.000',
    ]);
    expect(res.verify).toEqual({targets: walls[0], targetZMin: -9});
    expect(badRapids(res.gcodeLines, stock.top, 0)).toEqual([]);

    const {gcode, errors, warnings} = validate(setup, stock, [reamer], [res]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(gcode).not.toMatch(CANNED_CYCLE_RE);

    const {gouge, leftover} = await run3DVerify(model, setup, op, reamer, res);
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBe(0);
    expect(leftover.checked).toBe(true);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);
  });

  test('blind hole with conical drill-point bottom stops at cylindrical wall bottom (no cone gouge)', async () => {
    const {model, walls} = makePlate(50, 40, 18, [{x: 0, y: 0, r: 3, depth: 8, coneDepth: 1.8}]);
    const {setup} = setupFromModel(model);
    const reamer = makeTool(6, 'REAMER');
    const op = reamOp(walls[0]);

    const res = expectOk(await generateNativeReam({op, tool: reamer, setup, model}));
    expect(res.gcodeLines).toContain('G1 Z-8.000 F150.000');

    const {gouge, leftover} = await run3DVerify(model, setup, op, reamer, res);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBe(0);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);
  });

  test('top/bottom circular rim edges, split half-cylinders, and counterbore sub-hole', async () => {
    const {model, topFace, botFace, walls} = makePlate(60, 40, 12, [{x: -12, y: 5, r: 4, split: true}]);
    const {setup, stock} = setupFromModel(model);
    const reamer = makeTool(8, 'REAMER');

    // Selecting both split half-cylinder faces merges into one hole
    const byFaces = expectOk(await generateNativeReam({op: reamOp(walls[0]), tool: reamer, setup, model}));
    expect(visitOrder(byFaces.gcodeLines)).toEqual([[-12, 5]]);
    expect(byFaces.verify?.targets).toEqual([...walls[0]].sort((a, b) => a - b));

    // Selecting top rim edge or bottom rim edge produces the exact same motion and targets
    const byTopRim = expectOk(await generateNativeReam({
      op: reamOp([], [[topFace, walls[0][0]]]),
      tool: reamer, setup, model,
    }));
    const byBotRim = expectOk(await generateNativeReam({
      op: reamOp([], [[botFace, walls[0][1]]]),
      tool: reamer, setup, model,
    }));
    expect(byTopRim.gcodeLines).toEqual(byFaces.gcodeLines);
    expect(byBotRim.gcodeLines).toEqual(byFaces.gcodeLines);
    expect(byTopRim.verify?.targets).toEqual(byFaces.verify?.targets);
    expect(byBotRim.verify?.targets).toEqual(byFaces.verify?.targets);
    expect(validate(setup, stock, [reamer], [byFaces]).errors).toEqual([]);

    // Reaming the Ø6 through-hole beneath a Ø10 counterbore (hole top at Z-4, stock top at Z0)
    const cb = makeCounterboredPlate(50, 40, 15, 5, 4, 3);
    const {setup: cbSetup, stock: cbStock} = setupFromModel(cb.model);
    const r6 = makeTool(6, 'REAMER');
    const cbRes = expectOk(await generateNativeReam({op: reamOp([cb.boreWall]), tool: r6, setup: cbSetup, model: cb.model}));
    // zClear stays above stockTop (Z2.000), never sub-surface
    expect(cbRes.gcodeLines).toContain('G0 Z2.000');
    expect(cbRes.gcodeLines).toContain('G1 Z-15.900 F150.000');
    expect(badRapids(cbRes.gcodeLines, cbStock.top, -4)).toEqual([]);
    expect(validate(cbSetup, cbStock, [r6], [cbRes]).errors).toEqual([]);
    const {gouge, leftover} = await run3DVerify(cb.model, cbSetup, reamOp([cb.boreWall]), r6, cbRes);
    expect(gouge.report.ok).toBe(true);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);
  });

  test('multi-hole nearest-neighbor ordering from [0, 0] with 3D verification', async () => {
    // Deliberately unsorted holes; nearest-neighbor chain from [0,0] is:
    // (4, 0) [d=4] -> (12, 2) [d=8.25] -> (20, -4) [d=10] -> (-15, -10) [d=35.5]
    const spec: PlateHole[] = [
      {x: -15, y: -10, r: 3},
      {x: 20, y: -4, r: 3, depth: 8},
      {x: 4, y: 0, r: 3},
      {x: 12, y: 2, r: 3, split: true},
    ];
    const {model, walls} = makePlate(80, 50, 12, spec);
    const {setup, stock} = setupFromModel(model);
    const reamer = makeTool(6, 'REAMER');
    const allWalls = walls.flat();
    const op = reamOp(allWalls);

    const res = expectOk(await generateNativeReam({op, tool: reamer, setup, model}));

    expect(visitOrder(res.gcodeLines)).toEqual([
      [4, 0],
      [12, 2],
      [20, -4],
      [-15, -10],
    ]);
    expect(res.message).toBe('Ream 4 hole(s), deepest Z-12.900');
    expect(badRapids(res.gcodeLines, stock.top, 0)).toEqual([]);
    expect(validate(setup, stock, [reamer], [res]).errors).toEqual([]);

    // Every hole has a G1 feed-out retract before G0 Z5.000
    const feedOuts = res.gcodeLines.filter((l, i) =>
      /^G1 Z2\.000 F/.test(l) && res.gcodeLines[i + 1] == 'G0 Z5.000',
    );
    expect(feedOuts).toHaveLength(4);

    const {gouge, leftover} = await run3DVerify(model, setup, op, reamer, res);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBe(0);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);
  });

  test('explicit depthMm partial-depth ream sets verify.targetZMin and refuses plunging through blind floor', async () => {
    const {model, walls} = makePlate(50, 40, 15, [
      {x: -10, y: 0, r: 3, depth: 8},
      {x: 10, y: 0, r: 3, depth: 8, coneDepth: 1.8},
    ]);
    const {setup, stock} = setupFromModel(model);
    const reamer = makeTool(6, 'REAMER');

    // Partial depth 5 mm inside 8 mm blind hole -> succeeds with targetZMin = -5
    const partialOp = reamOp(walls[0], [], {depthMm: 5});
    const partial = expectOk(await generateNativeReam({op: partialOp, tool: reamer, setup, model}));
    expect(partial.gcodeLines).toContain('G1 Z-5.000 F150.000');
    expect(partial.verify).toEqual({targets: walls[0], targetZMin: -5});
    expect(validate(setup, stock, [reamer], [partial]).errors).toEqual([]);

    const {gouge, leftover} = await run3DVerify(model, setup, partialOp, reamer, partial);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBe(0);
    expect(leftover.operations?.[0]?.inTolPercent).toBeGreaterThanOrEqual(99);

    // Exact blind depth 8 mm -> succeeds
    expectOk(await generateNativeReam({op: reamOp(walls[0], [], {depthMm: 8}), tool: reamer, setup, model}));

    // Exceeds flat blind floor (depth 10 mm on 8 mm blind hole) -> refused
    const errFlat = expectErr(await generateNativeReam({op: reamOp(walls[0], [], {depthMm: 10}), tool: reamer, setup, model}));
    expect(errFlat).toMatch(/blind hole floor/i);

    // Exceeds flat blind floor all the way past plate bottom (depth 20 mm) -> refused
    const errThroughFloor = expectErr(await generateNativeReam({op: reamOp(walls[0], [], {depthMm: 20}), tool: reamer, setup, model}));
    expect(errThroughFloor).toMatch(/blind hole floor/i);

    // Exceeds cylinder bottom into conical drill-point bottom (depth 9 mm on 8 mm cyl + 1.8 mm cone) -> refused
    const errCone = expectErr(await generateNativeReam({op: reamOp(walls[1], [], {depthMm: 9}), tool: reamer, setup, model}));
    expect(errCone).toMatch(/blind hole floor/i);
  });

  test('tool type and diameter validation: accepts REAMER/FLAT/untyped, refuses invalid types and oversized/undersized tools', async () => {
    const {model, walls} = makePlate(50, 40, 12, [{x: 0, y: 0, r: 3}]);  // Ø6 hole
    const {setup} = setupFromModel(model);

    // Accepted tool types
    for (const type of ['REAMER', 'FLAT', '']) {
      expectOk(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(6, type), setup, model}));
    }

    // Refused tool types
    for (const type of ['DRILL', 'SPOT_DRILL', 'BALL', 'WOODRUFF', 'CHAMFER', 'V', 'FACE', 'TAP', 'THREAD_MILL', 'BULL', 'CENTER']) {
      const err = expectErr(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(6, type), setup, model}));
      expect(err).toContain(`is ${type}.`);
    }

    // Invalid diameter & wrong op type
    expect(expectErr(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(0, 'REAMER'), setup, model}))).toMatch(/valid diameter/i);
    expect(expectErr(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(-4, 'REAMER'), setup, model}))).toMatch(/valid diameter/i);
    expect(expectErr(await generateNativeReam({
      op: {...reamOp(walls[0]), type: 'drill'},
      tool: makeTool(6, 'REAMER'), setup, model,
    }))).toMatch(/does not handle "drill"/i);

    // Diameter tolerance bounds: accept [5.5, 6.05], refuse > 6.05 or < 5.5
    expectOk(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(6.04, 'REAMER'), setup, model}));
    expectOk(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(5.6, 'REAMER'), setup, model}));

    const overErr = expectErr(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(6.06, 'REAMER'), setup, model}));
    expect(overErr).toMatch(/larger than hole|gouge/i);

    const underErr = expectErr(await generateNativeReam({op: reamOp(walls[0]), tool: makeTool(5.4, 'REAMER'), setup, model}));
    expect(underErr).toMatch(/too small|bore or pocket/i);
  });

  test('refuses covered/obstructed holes, solid centres, outer bosses, and non-hole selections', async () => {
    // 1. Covered hole opening from the bottom of the plate
    const covered = makePlate(50, 40, 15, [{x: 5, y: 0, r: 3, depth: 6, fromBottom: true}]);
    const {setup: covSetup} = setupFromModel(covered.model);
    const covErr = expectErr(await generateNativeReam({
      op: reamOp(covered.walls[0]),
      tool: makeTool(6, 'REAMER'), setup: covSetup, model: covered.model,
    }));
    expect(covErr).toMatch(/covered by the part above/i);

    // 2. Solid-centre annular groove (inward cylindrical wall surrounding solid central core)
    const groove = makeAnnularGroovePlate(50, 40, 12, 3, 1.2, 6);
    const {setup: grooveSetup} = setupFromModel(groove.model);
    const grooveErr = expectErr(await generateNativeReam({
      op: reamOp([groove.outerWall]),
      tool: makeTool(6, 'REAMER'), setup: grooveSetup, model: groove.model,
    }));
    expect(grooveErr).toMatch(/solid material/i);

    // 3. Outer cylindrical boss (face and circular rim edge)
    const boss = makePlateWithBoss(50, 40, 10, 3, 5);
    const {setup: bossSetup} = setupFromModel(boss.model);
    expect(expectErr(await generateNativeReam({
      op: reamOp([boss.bossWall]),
      tool: makeTool(6, 'REAMER'), setup: bossSetup, model: boss.model,
    }))).toMatch(/outer cylindrical boss/i);
    expect(expectErr(await generateNativeReam({
      op: reamOp([], [[boss.bossTop, boss.bossWall]]),
      tool: makeTool(6, 'REAMER'), setup: bossSetup, model: boss.model,
    }))).toMatch(/outer boss/i);

    // 4. Planar face, straight edge, empty targets
    const {model, topFace} = makePlate(50, 40, 12, [{x: 0, y: 0, r: 3}]);
    const {setup} = setupFromModel(model);
    expect(expectErr(await generateNativeReam({
      op: reamOp([topFace]),
      tool: makeTool(6, 'REAMER'), setup, model,
    }))).toMatch(/not a vertical cylindrical hole face/i);
    expect(expectErr(await generateNativeReam({
      op: reamOp([], [[topFace, 3]]),  // straight outer plate edge
      tool: makeTool(6, 'REAMER'), setup, model,
    }))).toMatch(/not a horizontal circular hole rim edge/i);
    expect(expectErr(await generateNativeReam({
      op: reamOp([]),
      tool: makeTool(6, 'REAMER'), setup, model,
    }))).toMatch(/requires cylindrical hole/i);
  });

  test('rotated and flipped setups transform hole coordinates and depths accurately', async () => {
    const {model, walls} = makePlate(50, 40, 12, [{x: 12, y: 4, r: 3}]);
    const reamer = makeTool(6, 'REAMER');
    const variants: Array<Partial<CamSetup>> = [
      {rotationDeg: 90},
      {up: {kind: 'axis', axis: '-Z'}},
      {up: {kind: 'axis', axis: '-Z'}, rotationDeg: 180, originXY: 'front-left'},
    ];
    for (const opts of variants) {
      const {setup, stock} = setupFromModel(model, opts);
      const res = expectOk(await generateNativeReam({op: reamOp(walls[0]), tool: reamer, setup, model}));
      const expected = toWorkPoint([12, 4, -6], setup);
      const order = visitOrder(res.gcodeLines);
      expect(order).toHaveLength(1);
      expect(order[0][0]).toBeCloseTo(expected[0], 2);
      expect(order[0][1]).toBeCloseTo(expected[1], 2);
      expect(validate(setup, stock, [reamer], [res]).errors).toEqual([]);
    }
  });
});
