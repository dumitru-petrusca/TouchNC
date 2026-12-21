/**
 * @jest-environment node
 */
// The WASM binary is normally inlined by the build (gulpfile.js); load the real file instead.
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

// manifold-3d ships as an ES module (import.meta.url, top-level `await import("module")`), which Jest's
// CommonJS runtime cannot load: evaluate the real file with just those constructs replaced.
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

import {Coordinate} from '../events/eventbus';
import {formatHolderComment, getPredefinedHolder} from '../machine/toolHolders';
import {buildModel, Move, MoveKind, setToolHolderFallback, Tool} from './gcodeModel';
import {StockBox, stockVolume} from './stockBox';
import {footprints, loadManifold, simulateStock, simulateStockWith, SimOptions, STOCK_COLORS, tipSlices} from './stockSim';

const STOCK: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};
const TOOL: Tool = {diameter: 6, shape: 'flat', angle: 90, source: 'comment'};

let logSpy: jest.SpyInstance;
beforeAll(() => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);  // buildModel timing logs
});
afterAll(() => logSpy.mockRestore());

function model(gcode: string) {
  return buildModel(`(TOOL T1 D=6)\n${gcode}`, new Coordinate(0, 0, 10));
}

async function sim(gcode: string, stock = STOCK, options: SimOptions = {}) {
  const levels: [number, number][] = [];
  const mesh = await simulateStock(model(gcode), stock, {...options, onLevel: (z, a) => levels.push([z, a])});
  return {mesh, levels};
}

/** Colours of all triangles (first vertex of each), as strings for easy membership checks. */
function triangleColors(colors: Float32Array): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < colors.length; i += 9) {
    out.add([colors[i], colors[i + 1], colors[i + 2]].map(v => v.toFixed(3)).join(','));
  }
  return out;
}

function expectColor(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(3);
  actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 6));
}

const key = (c: [number, number, number]) => c.map(v => Math.fround(v).toFixed(3)).join(',');

/** Area swept by a 6 mm disc along a straight line of length L. */
const stadiumArea = (L: number, R = 3) => 2 * R * L + Math.PI * R * R;

function move(partial: Partial<Move>): Move {
  return {
    kind: MoveKind.Feed, line: 1, tool: TOOL, toolDiameter: 6,
    x0: 0, y0: 0, z0: -1, x1: 0, y1: 0, z1: -1, ...partial,
  };
}

describe('loadManifold', () => {
  test('loads the WASM module once and reuses it', async () => {
    const a = loadManifold();
    const b = loadManifold();
    expect(a).toBe(b);
    const wasm = await a;
    expect(typeof wasm.CrossSection).toBe('function');
    expect(typeof wasm.Manifold).toBe('function');
  });
});

describe('simulateStock', () => {
  test('a straight slot removes length x width x depth plus the round ends', async () => {
    const {mesh, levels} = await sim('G0 X10 Y10\nG1 Z-2\nX30\n');
    const expectedArea = stadiumArea(20);
    expect(mesh.removedVolume).toBeCloseTo(expectedArea * 2, 0);
    expect(mesh.volume + mesh.removedVolume).toBeCloseTo(stockVolume(STOCK), 6);
    expect(mesh.levels).toBe(1);
    expect(mesh.warnings).toEqual([]);
    expect(levels).toHaveLength(1);
    expect(levels[0][0]).toBe(-2);
    expect(levels[0][1]).toBeCloseTo(expectedArea, 0);
    expect(mesh.millis).toBeGreaterThanOrEqual(0);
  });

  test('produces flat, non-indexed triangles with one colour per vertex', async () => {
    const {mesh} = await sim('G0 X10 Y10\nG1 Z-2\nX30\n');
    expect(mesh.positions.length).toBeGreaterThan(0);
    expect(mesh.positions.length % 9).toBe(0);
    expect(mesh.colors.length).toBe(mesh.positions.length);
    expect(mesh.index).toBeUndefined();
    expect(mesh.normals).toBeUndefined();
    // every coordinate lies within the stock
    for (let i = 0; i < mesh.positions.length; i += 3) {
      expect(mesh.positions[i]).toBeGreaterThanOrEqual(STOCK.x0 - 1e-3);
      expect(mesh.positions[i]).toBeLessThanOrEqual(STOCK.x1 + 1e-3);
      expect(mesh.positions[i + 1]).toBeGreaterThanOrEqual(STOCK.y0 - 1e-3);
      expect(mesh.positions[i + 1]).toBeLessThanOrEqual(STOCK.y1 + 1e-3);
      expect(mesh.positions[i + 2]).toBeGreaterThanOrEqual(STOCK.bottom - 1e-3);
      expect(mesh.positions[i + 2]).toBeLessThanOrEqual(STOCK.top + 1e-3);
    }
    const colors = triangleColors(mesh.colors);
    expect(colors.has(key(STOCK_COLORS.top))).toBe(true);
    expect(colors.has(key(STOCK_COLORS.side))).toBe(true);
    expect(colors.has(key(STOCK_COLORS.wall))).toBe(true);
    // the single floor gets the deepest colour
    expect(colors.has(key(STOCK_COLORS.floorDeep))).toBe(true);
    expect(mesh.legend.map(l => l.label)).toEqual(['uncut', 'walls', '2 mm']);
    expectColor(mesh.legend[2].color, STOCK_COLORS.floorDeep);
  });

  test('the floor is at the cut depth and covers the slot', async () => {
    const {mesh} = await sim('G0 X10 Y10\nG1 Z-2\nX30\n');
    // area of the upward triangles at Z = -2
    let floorArea = 0;
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 9) {
      if ([p[i + 2], p[i + 5], p[i + 8]].every(z => Math.abs(z + 2) < 1e-4)) {
        const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], wx = p[i + 6] - p[i], wy = p[i + 7] - p[i + 1];
        floorArea += (ux * wy - uy * wx) / 2;
      }
    }
    expect(floorArea).toBeCloseTo(stadiumArea(20), 0);
  });

  test('moves at or above the stock top cut nothing', async () => {
    const {mesh, levels} = await sim('G0 X10 Y10\nG1 Z0\nX30\nG1 Z1\nX10\n');
    expect(mesh.removedVolume).toBeCloseTo(0, 6);
    expect(mesh.volume).toBeCloseTo(stockVolume(STOCK), 6);
    expect(mesh.levels).toBe(0);
    expect(levels).toEqual([]);
    expect(mesh.warnings).toEqual([]);
    expect(mesh.legend.map(l => l.label)).toEqual(['uncut', 'walls']);
    // the plain box: 12 triangles, top and sides only
    expect(mesh.positions.length / 9).toBe(12);
    const colors = triangleColors(mesh.colors);
    expect(colors.has(key(STOCK_COLORS.wall))).toBe(false);
  });

  test('a plunge (drilling) removes a disc down to the deepest point', async () => {
    const {mesh} = await sim('G0 X20 Y10\nG1 Z-3\nG0 Z5\n');
    expect(mesh.removedVolume).toBeCloseTo(Math.PI * 9 * 3, 0);
    expect(mesh.levels).toBe(1);
    expect(mesh.warnings).toEqual([]);  // the rapid retract is fine
  });

  test('several depths: one level each, cut regions accumulate from the deepest level up', async () => {
    const {mesh, levels} = await sim(
        'G0 X10 Y5\nG1 Z-1\nX30\nG0 Z5\nG0 X10 Y15\nG1 Z-3\nX30\nG0 Z5\n');
    expect(mesh.levels).toBe(2);
    expect(levels.map(l => l[0])).toEqual([-3, -1]);
    const a = stadiumArea(20);
    expect(levels[0][1]).toBeCloseTo(a - 0, 0);   // only the deep slot (it is clipped at y=20... its edge is at 18)
    expect(levels[1][1]).toBeCloseTo(2 * a, 0);   // both slots, no overlap (centres 10 mm apart, radius 3)
    expect(mesh.removedVolume).toBeCloseTo(a * 1 + a * 3, 0);
    expect(mesh.legend.map(l => l.label)).toEqual(['uncut', 'walls', '1 mm', '3 mm']);
  });

  test('footprints are clipped to the stock outline', async () => {
    // slot along the edge Y=0: half of it is outside the stock
    const {mesh, levels} = await sim('G0 X10 Y0\nG1 Z-2\nX30\n');
    expect(levels[0][1]).toBeCloseTo(stadiumArea(20) / 2, 0);
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20), 0);
  });

  test('warns about rapid moves cutting into the stock, but not about retracts', async () => {
    const one = await sim('G0 X10 Y10\nG1 Z-2\nG0 X30\nG0 Z5\n');
    expect(one.mesh.warnings).toEqual(['1 rapid move (G0) cut into the stock']);
    const two = await sim('G0 X10 Y10\nG0 Z-2\nG0 X30\nG0 Z5\n');
    expect(two.mesh.warnings).toEqual(['2 rapid moves (G0) cut into the stock']);
  });

  test('warns when cuts go below the bottom of the stock, and clamps them to a through cut', async () => {
    const {mesh, levels} = await sim('G0 X10 Y10\nG1 Z-12\nX30\n');
    expect(mesh.warnings).toEqual(['Cuts go 2.00 mm below the bottom of the stock']);
    expect(levels[0][0]).toBe(-11);  // bottom - 1
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20) * 10, 0);
    // no floor: the through cut has only walls, top and bottom
    const floorColors = [...triangleColors(mesh.colors)].filter(c =>
        c != key(STOCK_COLORS.top) && c != key(STOCK_COLORS.side) && c != key(STOCK_COLORS.wall));
    expect(floorColors).toEqual([]);
  });

  test('a cut exactly to the bottom of the stock does not warn', async () => {
    const {mesh} = await sim('G0 X10 Y10\nG1 Z-10\nX30\n');
    expect(mesh.warnings).toEqual([]);
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20) * 10, 0);
  });

  test('a full circle arc removes an annulus', async () => {
    // centre (20,10), radius 6, tool radius 3: annulus between r=3 and r=9 ... clipped by the stock
    const stock: StockBox = {x0: 0, y0: -10, x1: 40, y1: 30, top: 0, bottom: -10};
    const {mesh} = await sim('G0 X26 Y10\nG1 Z-1\nG2 X26 Y10 I-6 J0\n', stock);
    const annulus = Math.PI * (9 * 9 - 3 * 3);
    expect(mesh.removedVolume).toBeCloseTo(annulus, 0);
    expect(mesh.levels).toBe(1);
  });

  test('counter-clockwise and clockwise arcs remove the same material', async () => {
    const stock: StockBox = {x0: 0, y0: -10, x1: 40, y1: 30, top: 0, bottom: -10};
    const cw = await sim('G0 X20 Y20\nG1 Z-2\nG2 X30 Y10 I0 J-10\n', stock);
    const ccw = await sim('G0 X30 Y10\nG1 Z-2\nG3 X20 Y20 I-10 J0\n', stock);
    // quarter annulus between r=7 and r=13 plus two half discs at the ends
    const expected = (Math.PI * (13 * 13 - 7 * 7) / 4 + Math.PI * 9) * 2;
    expect(cw.mesh.removedVolume).toBeCloseTo(expected, 0);
    expect(ccw.mesh.removedVolume).toBeCloseTo(expected, 0);
  });

  test('an arc tighter than the tool radius falls back to chords and cuts a full disc', async () => {
    const stock: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};
    // radius 2 around (20,10) with a 6 mm tool: everything within 5 mm of the centre
    const {mesh} = await sim('G0 X22 Y10\nG1 Z-1\nG3 X22 Y10 I-2 J0\n', stock);
    expect(mesh.removedVolume).toBeCloseTo(Math.PI * 25, 0);
  });

  test('a helix is sliced by the ramp step into several levels', async () => {
    const stock: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};
    const gcode = 'G0 X25 Y10\nG1 Z0\nG3 X25 Y10 Z-1 I-5 J0\n';
    const fine = await sim(gcode, stock);
    expect(fine.mesh.levels).toBe(10);
    const coarse = await sim(gcode, stock, {rampStep: 0.5});
    expect(coarse.mesh.levels).toBe(4);   // 4 quarter turns (90 degree limit), each 0.25 deep
    // the deepest slice always reaches the final depth
    expect(fine.levels[0][0]).toBe(-1);
    expect(coarse.levels[0][0]).toBe(-1);
    // more slices: closer to the true (shallower on average) helix
    expect(fine.mesh.removedVolume).toBeLessThan(coarse.mesh.removedVolume);
    expect(fine.mesh.removedVolume).toBeGreaterThan(0);
  });

  test('a ramp is sliced into short pieces, each cut at its deepest Z', async () => {
    const gcode = 'G0 X10 Y10\nG1 Z0\nG1 X30 Z-2\n';
    const fine = await sim(gcode);
    expect(fine.mesh.levels).toBe(20);
    const coarse = await sim(gcode, STOCK, {rampStep: 1});
    expect(coarse.mesh.levels).toBe(2);
    expect(coarse.levels.map(l => l[0])).toEqual([-2, -1]);
    // a ramp removes about half of the full-depth slot
    expect(fine.mesh.removedVolume).toBeGreaterThan(stadiumArea(20) * 2 * 0.45);
    expect(fine.mesh.removedVolume).toBeLessThan(stadiumArea(20) * 2 * 0.65);
    expect(coarse.mesh.removedVolume).toBeGreaterThan(fine.mesh.removedVolume);
  });

  test('a ramp starting above the stock skips the slices above the top', async () => {
    const {mesh} = await sim('G0 X10 Y10\nG1 Z2\nG1 X30 Z-2\n', STOCK, {rampStep: 1});
    // slices: 2..1, 1..0 above the top (skipped), 0..-1 and -1..-2
    expect(mesh.levels).toBe(2);
  });

  test('a coarser tolerance gives fewer triangles and about the same volume', async () => {
    const gcode = 'G0 X10 Y10\nG1 Z-2\nX30\n';
    const fine = await sim(gcode);
    const coarse = await sim(gcode, STOCK, {tolerance: 0.2});
    expect(coarse.mesh.positions.length).toBeLessThan(fine.mesh.positions.length);
    expect(coarse.mesh.removedVolume).toBeCloseTo(fine.mesh.removedVolume, -1);
    expect(coarse.mesh.removedVolume).toBeLessThan(fine.mesh.removedVolume);  // inscribed polygons
  });

  test('more than six depths: the legend shows only the shallowest and deepest', async () => {
    let gcode = '';
    for (let i = 1; i <= 8; i++) {
      gcode += `G0 X${4 * i} Y10\nG1 Z-${i * 0.5}\nG0 Z5\n`;
    }
    const {mesh} = await sim(gcode, {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10});
    expect(mesh.levels).toBe(8);
    expect(mesh.legend.map(l => l.label)).toEqual(['uncut', 'walls', '0.5 mm', '4 mm']);
    expectColor(mesh.legend[3].color, STOCK_COLORS.floorDeep);
  });

  test('round stock: the cross-section is a cylinder, its sides use the side colour', async () => {
    const stock: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true};
    const {mesh, levels} = await sim('G0 X-30 Y0\nG1 Z-2\nX30\n', stock);
    expect(mesh.volume + mesh.removedVolume).toBeCloseTo(stockVolume(stock), 6);
    // a slot ending inside the cylinder has walls
    const half = await sim('G0 X-30 Y0\nG1 Z-2\nX0\n', stock);
    expect(triangleColors(half.mesh.colors).has(key(STOCK_COLORS.wall))).toBe(true);
    // (the stock circle is a polygon: within a few mm3 of the exact cylinder)
    expect(mesh.volume).toBeCloseTo(Math.PI * 400 * 10 - levels[0][1] * 2, -1);
    // the slot across the whole cylinder: 40 mm long and 6 mm wide, minus the circle segments
    expect(levels[0][1]).toBeGreaterThan(6 * 39);
    expect(levels[0][1]).toBeLessThan(6 * 40);
    const colors = triangleColors(mesh.colors);
    expect(colors.has(key(STOCK_COLORS.side))).toBe(true);
  });

  // Machined walls that run from one edge of the stock to the other (e.g. a slot right across the part) have all
  // their corners on the stock outline, but they are walls, not stock sides.
  test('walls of a slot running from edge to edge are coloured as walls', async () => {
    const {mesh} = await sim('G0 X-10 Y10\nG1 Z-2\nX50\n');
    expect(triangleColors(mesh.colors).has(key(STOCK_COLORS.wall))).toBe(true);
    const round: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true};
    const r = await sim('G0 X-30 Y0\nG1 Z-2\nX30\n', round);
    expect(triangleColors(r.mesh.colors).has(key(STOCK_COLORS.wall))).toBe(true);
  });

  test('tube stock: the hole is not cut again', async () => {
    const stock: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true, inner: 20};
    const plain = await sim('', stock);
    expect(plain.mesh.volume).toBeCloseTo(stockVolume(stock), -1);
    expect(Math.abs(plain.mesh.removedVolume)).toBeLessThan(5);
    // a plunge inside the hole cuts nothing
    const inHole = await sim('G0 X0 Y0\nG1 Z-5\n', stock);
    expect(inHole.mesh.removedVolume).toBeCloseTo(plain.mesh.removedVolume, 3);
    expect(inHole.levels[0][1]).toBeCloseTo(0, 6);
    // a plunge in the wall removes a disc
    const inWall = await sim('G0 X15 Y0\nG1 Z-5\n', stock);
    expect(inWall.mesh.removedVolume - plain.mesh.removedVolume).toBeCloseTo(Math.PI * 9 * 5, 0);
    const colors = triangleColors(inWall.mesh.colors);
    expect(colors.has(key(STOCK_COLORS.side))).toBe(true);
  });

  test('simulateStockWith runs with an already loaded module', async () => {
    const wasm = await loadManifold();
    const mesh = simulateStockWith(wasm, model('G0 X10 Y10\nG1 Z-2\nX30\n'), STOCK);
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20) * 2, 0);
    const viaDefault = await simulateStock(model('G0 X10 Y10\nG1 Z-2\nX30\n'), STOCK);
    expect(viaDefault.removedVolume).toBeCloseTo(mesh.removedVolume, 6);
  });

  test('a cut covering the whole stock leaves an empty slab above it', async () => {
    const big = buildModel('(TOOL T1 D=100)\nG0 X20 Y10\nG1 Z-2\nG0 Z5\n', new Coordinate(0, 0, 10));
    const levels: number[] = [];
    const mesh = await simulateStock(big, STOCK, {onLevel: (_, a) => levels.push(a)});
    expect(levels[0]).toBeCloseTo(40 * 20, 6);
    expect(mesh.removedVolume).toBeCloseTo(40 * 20 * 2, 3);
    expect(mesh.volume).toBeCloseTo(40 * 20 * 8, 3);
    // the faced top is a floor at the only depth
    const colors = triangleColors(mesh.colors);
    expect(colors.has(key(STOCK_COLORS.floorDeep))).toBe(true);
    expect(colors.has(key(STOCK_COLORS.top))).toBe(false);
  });

  test('stock with a top above zero', async () => {
    const stock: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 5, bottom: -5};
    const {mesh} = await sim('G0 X10 Y10\nG1 Z3\nX30\n', stock);
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20) * 2, 0);
    expect(mesh.legend.map(l => l.label)).toEqual(['uncut', 'walls', '2 mm']);
  });
});

describe('footprints', () => {
  test('nothing for moves above the top or without a tool', () => {
    const out: any[] = [];
    footprints(move({z0: 1, z1: 0}), 0, 0.01, 0.1, out);
    footprints(move({x1: 10, toolDiameter: 0}), 0, 0.01, 0.1, out);
    expect(out).toEqual([]);
  });

  test('a plunge gives one disc at the deepest Z', () => {
    const out: any[] = [];
    footprints(move({z0: 5, z1: -2, x0: 3, y0: 4, x1: 3, y1: 4}), 0, 0.01, 0.1, out);
    expect(out).toHaveLength(1);
    expect(out[0].z).toBe(-2);
    for (const [x, y] of out[0].polygon) {
      expect(Math.hypot(x - 3, y - 4)).toBeCloseTo(3, 6);
    }
  });

  test('a level line gives one stadium', () => {
    const out: any[] = [];
    footprints(move({x1: 10}), 0, 0.01, 0.1, out);
    expect(out).toHaveLength(1);
    expect(out[0].z).toBe(-1);
    const xs = out[0].polygon.map((p: number[]) => p[0]), ys = out[0].polygon.map((p: number[]) => p[1]);
    expect(Math.min(...xs)).toBeCloseTo(-3, 6);
    expect(Math.max(...xs)).toBeCloseTo(13, 6);
    expect(Math.min(...ys)).toBeCloseTo(-3, 6);
    expect(Math.max(...ys)).toBeCloseTo(3, 6);
  });

  test('arcs are split into pieces of at most 90 degrees', () => {
    const out: any[] = [];
    footprints(move({arc: {cx: 0, cy: 0, r: 10, a0: 0, sweep: -2 * Math.PI}}), 0, 0.01, 0.1, out);
    expect(out).toHaveLength(4);
    for (const f of out) {
      for (const [x, y] of f.polygon) {
        const d = Math.hypot(x, y);
        expect(d).toBeGreaterThan(7 - 1e-6);
        expect(d).toBeLessThan(13 + 1e-6);
      }
    }
  });

  test('a helix entering the stock skips its slices above the top', () => {
    const out: any[] = [];
    footprints(move({z0: 1, z1: -1, arc: {cx: 0, cy: 0, r: 10, a0: 0, sweep: Math.PI / 2}}), 0, 0.01, 0.5, out);
    // 4 slices of 0.5 mm: two above the top
    expect(out.map(f => f.z)).toEqual([-0.5, -1]);
  });

  test('a helix with a radius below the tool radius uses chord stadiums', () => {
    const out: any[] = [];
    footprints(move({z0: 1, z1: -1, arc: {cx: 0, cy: 0, r: 1, a0: 0, sweep: Math.PI}}), 0, 0.01, 1, out);
    expect(out.length).toBeGreaterThan(2);
    expect(Math.min(...out.map(f => f.z))).toBe(-1);
    expect(out.every(f => f.z < 0)).toBe(true);
  });

  test('a chord of zero length (vanishing arc radius) becomes a disc', () => {
    const out: any[] = [];
    footprints(move({arc: {cx: 5, cy: 5, r: 1e-9, a0: 0, sweep: Math.PI / 2}}), 0, 0.01, 0.1, out);
    expect(out.length).toBeGreaterThan(0);
    for (const f of out) {
      for (const [x, y] of f.polygon) {
        expect(Math.hypot(x - 5, y - 5)).toBeCloseTo(3, 6);
      }
    }
  });

  test('a tiny tool radius still produces polygons', () => {
    const out: any[] = [];
    footprints(move({x1: 1, toolDiameter: 0.004}), 0, 0.005, 0.1, out);
    expect(out).toHaveLength(1);
    expect(out[0].polygon.length).toBeGreaterThanOrEqual(6);
  });
});

describe('flute length and shank (Woodruff cutters)', () => {
  const WOODRUFF = '(TOOL T2 D=20)\n(TOOL_FL=3.)\n(TOOL_SD=8.)\nG0 X-20 Y10 Z5\nG1 Z-6 F100\nX60\nG0 Z5\n';
  const SLOT = '(TOOL T1 D=10)\nG0 X-10 Y10 Z5\nG1 Z-3 F100\nX50\nG0 Z5\n';
  const simulate = (gcode: string) => simulateStock(buildModel(gcode, new Coordinate(0, 0, 10)), STOCK);

  /** Horizontal triangles facing down (nz < 0) or up, with the mean Z of each, and their colour. */
  function horizontal(mesh: { positions: Float32Array, colors: Float32Array }, down: boolean) {
    const out: { z: number, area: number, color: string }[] = [];
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 9) {
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
      const wx = p[i + 6] - p[i], wy = p[i + 7] - p[i + 1], wz = p[i + 8] - p[i + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const len = Math.hypot(nx, ny, nz);
      if (Math.abs(nz / len) > 0.99 && (nz < 0) == down) {
        const c = mesh.colors;
        out.push({
          z: (p[i + 2] + p[i + 5] + p[i + 8]) / 3, area: len / 2,
          color: [c[i], c[i + 1], c[i + 2]].map(v => v.toFixed(3)).join(','),
        });
      }
    }
    return out;
  }

  test('[E30] [R92] [R94] a Woodruff pass under a slot leaves an undercut and no shank warning', async () => {
    const mesh = await simulate(SLOT + WOODRUFF);
    expect(mesh.issues).toEqual([]);
    // slot: 10 wide x 40 long x 3 deep; Woodruff band: 20 wide (the whole stock) x 40 x 3 (Z-6 to Z-3)
    expect(mesh.removedVolume).toBeCloseTo(10 * 40 * 3 + 20 * 40 * 3, 0);
    // the overhang beside the slot, seen from below at Z-3, in the wall colour
    const ceiling = horizontal(mesh, true).filter(t => Math.abs(t.z + 3) < 1e-3);
    expect(ceiling.reduce((a, t) => a + t.area, 0)).toBeCloseTo((20 - 10) * 40, 0);
    expect(new Set(ceiling.map(t => t.color))).toEqual(new Set([key(STOCK_COLORS.wall)]));
  });

  test('[E31] [R94] the shank of a Woodruff entering through solid stock is reported, and does not cut', async () => {
    const mesh = await simulate(WOODRUFF);
    expect(mesh.issues).toEqual([{message: 'T2 shank hits the stock above its 3.00 mm flute length', lines: [6]}]);
    expect(mesh.removedVolume).toBeCloseTo(20 * 40 * 3, 0);  // only the band of the flutes
  });

  test('[E32] [R92] [R94] stepping down deeper than the flutes is fine when the passes above cleared the way', async () => {
    const mesh = await simulate('(TOOL T2 D=6)\n(TOOL_FL=3.)\nG0 X10 Y10 Z5\nG1 Z-2 F100\nX30\nZ-4\nX10\nG0 Z5\n');
    expect(mesh.issues).toEqual([]);
    expect(mesh.removedVolume).toBeCloseTo(stadiumArea(20) * 4, 0);
  });

  test('[R92] [R94] a single pass deeper than the flutes leaves the top of the cut and warns', async () => {
    const mesh = await simulate('(TOOL T3 D=6)\n(TOOL_FL=3.)\nG0 X-10 Y10 Z5\nG1 Z-5 F100\nX50\nG0 Z5\n');
    expect(mesh.issues).toEqual([{message: 'T3 shank hits the stock above its 3.00 mm flute length', lines: [5]}]);
    expect(mesh.removedVolume).toBeCloseTo(6 * 40 * 3, 0);  // Z-5 to Z-2 only
  });

  test('[R92] tools without a flute length cut all the way up', async () => {
    const mesh = await simulate('(TOOL T3 D=6)\nG0 X-10 Y10 Z5\nG1 Z-5 F100\nX50\nG0 Z5\n');
    expect(mesh.issues).toEqual([]);
    expect(mesh.removedVolume).toBeCloseTo(6 * 40 * 5, 0);
  });

  test('[R94] a shank wider than the cutter rubs the walls of a slot deeper than the flutes', async () => {
    const mesh = await simulate('(TOOL T4 D=3)\n(TOOL_FL=2.)\n(TOOL_SD=6.)\nG0 X10 Y10 Z5\nG1 Z-1 F100\nX30\nZ-2\nX10\nZ-3\nX30\nG0 Z5\n');
    expect(mesh.issues).toEqual([{message: 'T4 shank hits the stock above its 2.00 mm flute length', lines: [10]}]);
  });
});

describe('ball and V tips in the 2.5D layers ([R55], [R93])', () => {
  test('[R55] tipSlices: a 90° V tip is stacked discs up to its cone height, a flat tool has none', () => {
    const v: Tool = {diameter: 12, shape: 'v', angle: 90, source: 'comment'};
    const t = tipSlices(move({tool: v, toolDiameter: 12}));
    expect(t.height).toBeCloseTo(6, 6);
    expect(t.slices.length).toBeGreaterThanOrEqual(120);  // at most 0.05 mm thick
    expect(t.slices[0].r).toBeCloseTo(t.slices[0].h1 / 2, 6);  // radius at the slice middle = h
    expect(t.slices.at(-1)!.r).toBeLessThan(6);
    expect(tipSlices(move({})).slices).toEqual([]);
  });

  test('[R55] [R93] a V chamfer pass in the layers removes the V groove, not a full-width slot', async () => {
    // 90° V tool Ø12 along Y10 at Z-1: groove 2 mm wide at the top, 1 mm deep, 40 mm long -> 40 mm³
    const mesh = await simulateStock(buildModel('(TOOL T3 TYPE=V D=12 ANGLE=90)\nG0 X-10 Y10 Z5\nG1 Z-1 F100\nX50\nG0 Z5\n',
        new Coordinate(0, 0, 10)), STOCK);
    expect(mesh.removedVolume).toBeGreaterThan(36);
    expect(mesh.removedVolume).toBeLessThan(44);
  });

  test('[R149] pure vertical plunges remove a round hole in 2.5D stock simulation (flat and pointed drill)', async () => {
    // Ø6 flat plunge at (20, 10) from Z5 down to Z-10: cylinder π * 3² * 10 ≈ 282.74 mm³
    const flatMesh = await simulateStock(buildModel('(TOOL T1 TYPE=FLAT D=6.000)\nG0 X20 Y10 Z5\nG1 Z-10 F150\nG0 Z5\n',
        new Coordinate(0, 0, 10)), STOCK);
    expect(flatMesh.removedVolume).toBeGreaterThan(275);
    expect(flatMesh.removedVolume).toBeLessThan(290);
    expect(flatMesh.warnings).toEqual([]);

    // Ø6 118° drill plunge at (20, 10) down to Z-10: cone tip h = 3 / tan(59°) ≈ 1.803 mm
    // Volume = π * 3² * (10 - h) + (1/3) * π * 3² * h = π * 9 * (10 - 2h/3) ≈ 248.77 mm³
    const drillMesh = await simulateStock(buildModel('(TOOL T2 TYPE=DRILL D=6.000 ANGLE=118.00)\nG0 X20 Y10 Z5\nG1 Z-10 F150\nG0 Z5\n',
        new Coordinate(0, 0, 10)), STOCK);
    expect(drillMesh.removedVolume).toBeGreaterThan(235);
    expect(drillMesh.removedVolume).toBeLessThan(260);
    expect(drillMesh.warnings).toEqual([]);
  });

  test('[R151] helical G3 bore moves remove a clean cylindrical bore without warnings', async () => {
    // Ø6 flat endmill boring a Ø12 x 6 mm blind hole centred at (20, 10) (arc radius R = 3 mm)
    const gcode = [
      '(TOOL T1 TYPE=FLAT D=6.000)',
      'G0 Z5.000',
      'G0 X23.000 Y10.000',
      'G1 Z0.000 F250',
      'G3 X17.000 Y10.000 Z-1.500 I-3.000 J0.000 F400',
      'G3 X23.000 Y10.000 Z-3.000 I3.000 J0.000 F400',
      'G3 X17.000 Y10.000 Z-4.500 I-3.000 J0.000 F400',
      'G3 X23.000 Y10.000 Z-6.000 I3.000 J0.000 F400',
      'G3 X17.000 Y10.000 Z-6.000 I-3.000 J0.000 F400',
      'G3 X23.000 Y10.000 Z-6.000 I3.000 J0.000 F400',
      'G0 Z5.000',
    ].join('\n');
    const mesh = await simulateStock(buildModel(gcode, new Coordinate(0, 0, 10)), STOCK);
    const expected = Math.PI * 6 * 6 * 6;  // ~678.6 mm³
    expect(mesh.warnings).toEqual([]);
    expect(mesh.issues).toEqual([]);
    expect(mesh.removedVolume).toBeGreaterThan(expected * 0.96);
    expect(mesh.removedVolume).toBeLessThan(expected * 1.02);
  });
});

describe('layers from a starting solid ([R198])', () => {
  /** Two Ø12 helical bores 8 mm deep at 0.67 mm pitch (~80 depth levels with the 0.1 mm ramp step). */
  function deepBores(): string {
    const lines = ['(TOOL T1 TYPE=FLAT D=6.000)', 'G0 Z5.000'];
    for (const cx of [10, 30]) {
      lines.push(`G0 X${cx + 3} Y10`, 'G1 Z0 F250');
      const turns = 12;
      for (let k = 1; k <= 2 * turns; k++) {
        const x = k % 2 ? cx - 3 : cx + 3;
        lines.push(`G3 X${x} Y10 Z${(-8 * k / (2 * turns)).toFixed(3)} I${k % 2 ? -3 : 3} J0 F400`);
      }
      lines.push(`G3 X${cx - 3} Y10 I-3 J0`, `G3 X${cx + 3} Y10 I3 J0`, 'G0 Z5.000');
    }
    return lines.join('\n');
  }

  test('[R198] [R151] layers from a starting solid: a deep helical bore gives the same solid as from the box, fast', async () => {
    const wasm = await loadManifold();
    const gm = buildModel(deepBores(), new Coordinate(0, 0, 10));
    const plain = simulateStockWith(wasm, gm, STOCK);
    const startBox = wasm.Manifold.cube([40, 20, 10]).translate([0, 0, -10]);
    const inset = wasm.Manifold.cube([36, 16, 7]).translate([2, 2, -8]);  // top 1 mm below the stock top
    try {
      const t0 = performance.now();
      const fromBox = simulateStockWith(wasm, gm, STOCK, {start: startBox, keepSolid: true});
      const fromInset = simulateStockWith(wasm, gm, STOCK, {start: inset});
      const ms = performance.now() - t0;
      expect(fromBox.levels).toBeGreaterThan(70);
      expect(fromBox.volume).toBeCloseTo(plain.volume, 2);
      expect(fromBox.solid!.volume()).toBeCloseTo(plain.volume, 2);
      expect(fromBox.removedVolume).toBeCloseTo(plain.removedVolume, 2);
      // the inset block loses the two Ø12 bores between Z-8 and its top at Z-1
      const bores = 2 * Math.PI * 6 * 6 * 7;
      expect(inset.volume() - fromInset.volume).toBeGreaterThan(bores * 0.96);
      expect(inset.volume() - fromInset.volume).toBeLessThan(bores * 1.02);
      expect(fromInset.warnings).toEqual([]);
      // starting solid minus one prism per level, not a 3D union of ~80 full-outline slabs: that gave
      // ~44000 triangles each and took 4.1 s for both (now ~950 triangles, ~1.2 s)
      expect(fromBox.positions.length / 9).toBeLessThan(5000);
      expect(fromInset.positions.length / 9).toBeLessThan(5000);
      expect(ms).toBeLessThan(3000);
      fromBox.solid!.delete();
    } finally {
      startBox.delete();
      inset.delete();
    }
  }, 60_000);
});

describe('[R262] tool holder collision detection in stockSim ([M56])', () => {
  const DEEP_STOCK: StockBox = {x0: -40, y0: -25, x1: 40, y1: 25, top: 0, bottom: -30};
  const ER32 = getPredefinedHolder('er32')!;
  const CHUCK13 = getPredefinedHolder('chuck-13')!;
  const er32Comment = formatHolderComment(ER32.segments);
  const chuck13Comment = formatHolderComment(CHUCK13.segments);

  test('[E213] [R262] [M56] ER32 holder with 15 mm stickout cutting 18 mm deep hits remaining stock; 30 mm stickout clears', async () => {
    const shortGcode = [
      `(TOOL T1 TYPE=FLAT D=6.35 FL=12 SO=15 HOLDER=${er32Comment})`,
      'G0 X-10 Y0 Z5',
      'G1 Z-18 F200',
      'G1 X10 F500',
      'G0 Z5',
    ].join('\n');
    const shortMesh = await simulateStock(buildModel(shortGcode, new Coordinate(0, 0, 10)), DEEP_STOCK);
    expect(shortMesh.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'T1 holder hits the stock above its 15.00 mm stickout',
        lines: expect.arrayContaining([3, 4]),
      }),
    ]));

    const longGcode = shortGcode.replace('SO=15', 'SO=30');
    const longMesh = await simulateStock(buildModel(longGcode, new Coordinate(0, 0, 10)), DEEP_STOCK);
    const holderIssues = (longMesh.issues ?? []).filter(i => i.message.includes('holder hits'));
    expect(holderIssues).toEqual([]);
  });

  test('[R262] [M56] rapid move (G0) whose holder dips into remaining stock is detected', async () => {
    // Cut down to Z=-18 at X=-50 (outside stock x0=-40), then G0 rapid horizontally to X=-20 at Z=-18:
    // cutter enters stock AND ER32 nut (R=25, bottom Z=-3) slams into stock top!
    const gcode = [
      `(TOOL T1 TYPE=FLAT D=6.35 SO=15 HOLDER=${er32Comment})`,
      'G0 X-70 Y0 Z5',
      'G0 Z-18',
      'G0 X-20 Y0',
      'G0 Z5',
    ].join('\n');
    const mesh = await simulateStock(buildModel(gcode, new Coordinate(0, 0, 10)), DEEP_STOCK);
    expect(mesh.issues).toEqual([
      {message: 'T1 holder hits the stock above its 15.00 mm stickout', lines: [4, 5]},
    ]);
  });

  test('[R262] [M56] tapered Drill chuck 13mm clears pocket wall at narrow nose and hits at wider upper sleeve', async () => {
    // T1 clears a Ø38 pocket centered at (0, 0) down to Z=-25 (wall at R=19 mm)
    const clearPocket = [
      '(TOOL T1 TYPE=FLAT D=38)',
      'G0 X0 Y0 Z5',
      'G1 Z-25 F200',
      'G0 Z5',
    ].join('\n');
    // T2 with Drill chuck 13mm (SO=10: nose Ø22->34 over 12 mm -> R=11..17 < 19; sleeve Ø43 -> R=21.5 > 19)
    const shallowT2 = [
      clearPocket,
      `(TOOL T2 TYPE=FLAT D=6 SO=10 HOLDER=${chuck13Comment})`,
      'G0 X0 Y0 Z5',
      'G1 Z-18 F200',  // nose Z=-8..+4 (<19), sleeve Z=+4..+49 (above stock) -> clears!
      'G0 Z5',
    ].join('\n');
    const shallowMesh = await simulateStock(buildModel(shallowT2, new Coordinate(0, 0, 10)), DEEP_STOCK);
    expect(shallowMesh.issues).toEqual([]);

    const deepT2 = [
      clearPocket,
      `(TOOL T2 TYPE=FLAT D=6 SO=10 HOLDER=${chuck13Comment})`,
      'G0 X0 Y0 Z5',
      'G1 Z-25 F200',  // sleeve dips to Z = -25 + 22 = -3 < 0 -> hits R=19 pocket rim!
      'G0 Z5',
    ].join('\n');
    const deepMesh = await simulateStock(buildModel(deepT2, new Coordinate(0, 0, 10)), DEEP_STOCK);
    expect(deepMesh.issues).toEqual([
      {message: 'T2 holder hits the stock above its 10.00 mm stickout', lines: [7, 8]},
    ]);
  });

  test('[E213] [R262] [M56] starting solid (stepped/tilted in-process stock): ER32 hits raised corner at 15 mm stickout and clears at 30 mm', async () => {
    const wasm = await loadManifold();
    // Stepped starting solid: low base [-40..40, -25..25, -30..-18] + raised corner [10..40, -25..25, -18..0]
    const base = wasm.Manifold.cube([80, 50, 12]).translate([-40, -25, -30]);
    const raised = wasm.Manifold.cube([30, 50, 18]).translate([10, -25, -18]);
    const startSolid = wasm.Manifold.union([base, raised]);
    base.delete();
    raised.delete();
    try {
      // Cut at X=-5, Z=-18 (cutter R=3.175 is 11.8 mm away from raised corner at X=10, cutting air/skimming base)
      const shortGcode = [
        `(TOOL T1 TYPE=FLAT D=6.35 SO=15 HOLDER=${er32Comment})`,
        'G0 X-5 Y-10 Z5',
        'G1 Z-18 F200',
        'G1 Y10 F500',
        'G0 Z5',
      ].join('\n');
      const shortRes = simulateStockWith(wasm, buildModel(shortGcode, new Coordinate(0, 0, 10)), DEEP_STOCK, {start: startSolid});
      expect(shortRes.issues).toEqual([
        {message: 'T1 holder hits the stock above its 15.00 mm stickout', lines: [3, 4, 5]},
      ]);

      const longGcode = shortGcode.replace('SO=15', 'SO=30');
      const longRes = simulateStockWith(wasm, buildModel(longGcode, new Coordinate(0, 0, 10)), DEEP_STOCK, {start: startSolid});
      expect(longRes.issues).toEqual([]);
    } finally {
      startSolid.delete();
    }
  });

  test('[R262] [R260] [M56] resolves tool holder from tool-table fallback when G-code omits HOLDER=/SO=', async () => {
    setToolHolderFallback(n => n == 1 ? {stickoutMm: 15, segments: ER32.segments, holderName: ER32.name, stickoutExplicit: true} : undefined);
    try {
      const gcode = [
        '(TOOL T1 TYPE=FLAT D=6.35)',
        'G0 X-10 Y0 Z5',
        'G1 Z-18 F200',
        'G1 X10 F500',
        'G0 Z5',
      ].join('\n');
      const mesh = await simulateStock(buildModel(gcode, new Coordinate(0, 0, 10)), DEEP_STOCK);
      expect(mesh.issues).toEqual([
        {message: 'T1 holder hits the stock above its 15.00 mm stickout', lines: [3, 4, 5]},
      ]);
    } finally {
      setToolHolderFallback(undefined);
    }
  });
});
