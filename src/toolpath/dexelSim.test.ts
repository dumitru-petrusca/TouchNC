import {Coordinate} from '../events/eventbus';
import {buildModel, Tool} from './gcodeModel';
import {STOCK_COLORS, StockBox} from './stockBox';
import {dexelCellSize, DEXEL_MAX_CELLS, DexelSimulator} from './dexelSim';
import {loadColor} from './cutLoad';

const ORIGIN = new Coordinate(0, 0, 0);

const BOX: StockBox = {x0: 0, y0: 0, x1: 60, y1: 30, top: 0, bottom: -20};

function flatTool(diameter: number, extra: Partial<Tool> = {}): Tool {
  return {diameter, shape: 'flat', angle: 90, source: 'comment', cornerRadius: 0, ...extra};
}

describe('DexelSimulator [R155]', () => {
  test('[R155] dexelCellSize stays within [0.08, 1.0] mm and caps columns at 500,000', () => {
    const small: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -10};
    expect(dexelCellSize(small)).toBe(0.08);

    const medium: StockBox = {x0: 0, y0: 0, x1: 200, y1: 150, top: 0, bottom: -20};
    const cell = dexelCellSize(medium);
    expect(cell).toBeGreaterThanOrEqual(0.08);
    expect(cell).toBeLessThanOrEqual(1.0);
    const cols = Math.round(200 / cell) * Math.round(150 / cell);
    expect(cols).toBeLessThanOrEqual(DEXEL_MAX_CELLS + 2000);

    const huge: StockBox = {x0: 0, y0: 0, x1: 2000, y1: 2000, top: 0, bottom: -20};
    expect(dexelCellSize(huge)).toBe(1.0);
  });

  test('[R155] curved cylinder walls emit smooth radial normals rather than axis-snapped barcode stripes', () => {
    const empty = buildModel('G21 G90\nG0 Z5\n', ORIGIN);
    const cyl: StockBox = {x0: -20, x1: 20, y0: -20, y1: 20, top: 0, bottom: -10, round: true};
    const sim = new DexelSimulator(empty, cyl, {cellSize: 0.5});
    const tiles = sim.flushDirtyTiles();
    let angledWalls = 0;
    for (const t of tiles) {
      for (let i = 0; i < t.normals.length; i += 3) {
        const nx = t.normals[i], ny = t.normals[i + 1], nz = t.normals[i + 2];
        if (Math.abs(nz) < 1e-3 && Math.abs(nx) > 0.2 && Math.abs(ny) > 0.2) {
          angledWalls++;
        }
      }
    }
    expect(angledWalls).toBeGreaterThan(100);
  });

  test('[R155] supports box, cylinder, and hollow tube raw stock volumes', () => {
    const empty = buildModel('G21 G90\nG0 Z5\n', ORIGIN);

    const boxSim = new DexelSimulator(empty, {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10}, {cellSize: 0.5});
    expect(boxSim.remainingVolume()).toBeCloseTo(40 * 20 * 10, 0);

    const cylStock: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true};
    const cylSim = new DexelSimulator(empty, cylStock, {cellSize: 0.5});
    const expectedCyl = Math.PI * 20 * 20 * 10;
    expect(Math.abs(cylSim.remainingVolume() - expectedCyl) / expectedCyl).toBeLessThan(0.02);
    expect(cylSim.columnIntervalsAt(19, 19)).toEqual([]);  // outside cylinder
    expect(cylSim.columnIntervalsAt(0, 0)).toEqual([[-10, 0]]);

    const tubeStock: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true, inner: 20};
    const tubeSim = new DexelSimulator(empty, tubeStock, {cellSize: 0.5});
    const expectedTube = Math.PI * (20 * 20 - 10 * 10) * 10;
    expect(Math.abs(tubeSim.remainingVolume() - expectedTube) / expectedTube).toBeLessThan(0.02);
    expect(tubeSim.columnIntervalsAt(0, 0)).toEqual([]);  // inside tube bore
    expect(tubeSim.columnIntervalsAt(15, 0)).toEqual([[-10, 0]]);
  });

  test('[R155] carves flat, ball, bull-nose, V-bit, and tapered tools accurately', () => {
    const empty = buildModel('G21 G90\nG0 Z5\n', ORIGIN);
    const stock: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -15};

    // Flat Ø10 at Z-5 along X
    const flat = new DexelSimulator(empty, stock, {cellSize: 0.25});
    flat.carveSegment(-5, 0, -5, 5, 0, -5, flatTool(10));
    expect(flat.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5, 2);
    expect(flat.columnIntervalsAt(0, 4.5)[0][1]).toBeCloseTo(-5, 2);
    expect(flat.columnIntervalsAt(0, 6)[0][1]).toBeCloseTo(0, 2);

    // Ball Ø10 (R=5) at Z-5 -> at radial d=3 (cell center 2.875 or 3.125), height = 5 - sqrt(25 - d^2)
    const ball = new DexelSimulator(empty, stock, {cellSize: 0.25});
    ball.carveSegment(-5, 0, -5, 5, 0, -5, {diameter: 10, shape: 'ball', angle: 90, source: 'comment', cornerRadius: 5});
    expect(ball.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5, 1);
    const ySample = 3.125;  // exact center of cell containing y=3.0 (cellSize=0.25)
    expect(ball.columnIntervalsAt(0, 3)[0][1]).toBeCloseTo(-5 + (5 - Math.sqrt(25 - ySample * ySample)), 3);

    // Bull Ø10 CR=2 at Z-5 -> flat out to d=3, rounded at cell center y=4.125 (e=1.125)
    const bull = new DexelSimulator(empty, stock, {cellSize: 0.25});
    bull.carveSegment(-5, 0, -5, 5, 0, -5, {diameter: 10, shape: 'bull', angle: 90, source: 'comment', cornerRadius: 2});
    expect(bull.columnIntervalsAt(0, 2.5)[0][1]).toBeCloseTo(-5, 2);
    const eBull = 4.125 - 3;
    expect(bull.columnIntervalsAt(0, 4.0)[0][1]).toBeCloseTo(-5 + (2 - Math.sqrt(4 - eBull * eBull)), 3);

    // 90° V-bit Ø10 at Z-5 -> at cell center y=0.125 Z=-4.875, at cell center y=2.125 Z=-2.875
    const vbit = new DexelSimulator(empty, stock, {cellSize: 0.25});
    vbit.carveSegment(-5, 0, -5, 5, 0, -5, {diameter: 10, shape: 'v', angle: 90, source: 'comment'});
    expect(vbit.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5 + 0.125, 3);
    expect(vbit.columnIntervalsAt(0, 2)[0][1]).toBeCloseTo(-5 + 2.125, 3);

    // Tapered flat Ø2 FL=10 TAPER=10° at Z-5 -> at cell center y=1.5 (cellSize=0.2 -> [1.4, 1.6], center=1.5)
    const tapered = new DexelSimulator(empty, stock, {cellSize: 0.2});
    tapered.carveSegment(-5, 0, -5, 5, 0, -5, {
      diameter: 2, shape: 'flat', angle: 90, source: 'comment', fluteLength: 10, taper: 10,
    });
    expect(tapered.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5, 2);
    const expectedZ = -5 + 0.5 / Math.tan(10 * Math.PI / 180);
    expect(tapered.columnIntervalsAt(0, 1.5)[0][1]).toBeCloseTo(expectedZ, 2);
  });

  test('[E87] [R155] Woodruff narrow-neck undercut preserves overhang and undercut ceiling at Z-4', () => {
    const gcode = [
      '(STOCK L=60 W=30 H=20)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=10 FL=25 SD=10)',
      'G0 X-10 Y15 Z5',
      'G1 Z-4 F200',
      'G1 X70 F600',
      'G0 Z25',
      '(TOOL T2 TYPE=WOODRUFF D=20 FL=3 SD=8)',
      'G0 X-20 Y15 Z5',
      'G1 Z-7 F200',
      'G1 X80 F300',
      'G0 Z25',
      'M30',
    ].join('\n');
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, BOX, {cellSize: 0.5});
    sim.stepToTime(sim.totalTimeSec);

    // Center of slot (Y=15): cleared by T1 (to Z-4) and T2 (Z-7..Z-4) -> single solid interval [-20, -7]
    expect(sim.columnIntervalsAt(30, 15)).toEqual([[-20, -7]]);

    // Undercut shelf (Y=22 -> 7 mm from center: outside T1 R=5, inside T2 R=10):
    // T2 removes [-7, -4], leaving TWO disjoint solid intervals: [-20, -7] and [-4, 0]
    const shelf = sim.columnIntervalsAt(30, 22);
    expect(shelf).toHaveLength(2);
    expect(shelf[0][0]).toBeCloseTo(-20, 3);
    expect(shelf[0][1]).toBeCloseTo(-7, 3);
    expect(shelf[1][0]).toBeCloseTo(-4, 3);
    expect(shelf[1][1]).toBeCloseTo(0, 3);

    // Verify mesh emits downward-facing (-Z) undercut ceiling triangles at Z=-4 in wall colour
    const tiles = sim.flushDirtyTiles();
    let foundCeiling = false;
    for (const tile of tiles) {
      for (let v = 0; v < tile.positions.length / 3; v++) {
        const z = tile.positions[3 * v + 2];
        const nz = tile.normals[3 * v + 2];
        if (nz < -0.9 && Math.abs(z - (-4)) < 0.01) {
          expect(tile.colors[3 * v]).toBeCloseTo(STOCK_COLORS.wall[0], 3);
          expect(tile.colors[3 * v + 1]).toBeCloseTo(STOCK_COLORS.wall[1], 3);
          expect(tile.colors[3 * v + 2]).toBeCloseTo(STOCK_COLORS.wall[2], 3);
          foundCeiling = true;
          break;
        }
      }
      if (foundCeiling) break;
    }
    expect(foundCeiling).toBe(true);
  });

  test('[R155] carves exact XY arcs and helical arcs', () => {
    const gcode = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=4)',
      'G0 X10 Y0 Z5',
      'G1 Z0 F200',
      'G3 X-10 Y0 Z-4 I-10 J0 F400',  // 180 deg CCW helical arc around (0,0), r=10
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: -15, y0: -15, x1: 15, y1: 15, top: 0, bottom: -10};
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, stock, {cellSize: 0.25});
    sim.stepToTime(sim.totalTimeSec);

    // Halfway along the CCW semicircle is (0, +10), where helix Z = -2
    expect(sim.columnIntervalsAt(0, 10)[0][1]).toBeCloseTo(-2, 0);
    // Opposite side (0, -10) was NOT visited by the 180 deg arc -> still uncut at Z=0
    expect(sim.columnIntervalsAt(0, -10)[0][1]).toBeCloseTo(0, 2);
    // Center (0, 0) is inside the ring (r=10, tool R=2) -> uncut
    expect(sim.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(0, 2);
  });

  test('[E88] [R155] short move dirties only the 1-4 touched spatial tiles', () => {
    const gcode = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=4)',
      'G0 X10 Y10 Z5',
      'G1 Z-2 F200',
      'G1 X12 Y10 F400',
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: 0, y0: 0, x1: 100, y1: 100, top: 0, bottom: -10};
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, stock, {cellSize: 0.5});  // 200x200 -> 9x9 = 81 tiles
    expect(sim.tileCount).toBeGreaterThan(20);

    // Flush initial uncut tiles
    const initial = sim.flushDirtyTiles();
    expect(initial).toHaveLength(sim.tileCount);
    expect(sim.dirtyTileCount()).toBe(0);

    // Step through the short 2 mm cut around (10..12, 10)
    sim.stepToTime(sim.totalTimeSec);
    const dirtyCount = sim.dirtyTileCount();
    expect(dirtyCount).toBeGreaterThanOrEqual(1);
    expect(dirtyCount).toBeLessThanOrEqual(4);
    const updated = sim.flushDirtyTiles();
    expect(updated).toHaveLength(dirtyCount);
    expect(sim.dirtyTileCount()).toBe(0);
  });

  test('[R155] stepping backward restores cached op snapshot and matches forward state exactly', () => {
    const gcode = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      '(OP Op1)',
      'G0 X10 Y10 Z5',
      'G1 Z-2 F300',
      'G1 X30 Y10 F600',
      'G0 Z5',
      '(OP Op2)',
      'G0 X10 Y20 Z5',
      'G1 Z-5 F300',
      'G1 X30 Y20 F600',
      'G0 Z5',
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: 0, y0: 0, x1: 40, y1: 30, top: 0, bottom: -10};
    const model = buildModel(gcode, ORIGIN);
    expect(model.operations).toHaveLength(2);

    const sim = new DexelSimulator(model, stock, {cellSize: 0.5});
    const op2StartSec = sim.opStartTimeSec(1);

    // Step forward to Op2 start and record volume
    sim.stepToTime(op2StartSec);
    const volAtOp2Start = sim.remainingVolume();
    expect(sim.columnIntervalsAt(20, 10)[0][1]).toBeCloseTo(-2, 2);
    expect(sim.columnIntervalsAt(20, 20)[0][1]).toBeCloseTo(0, 2);

    // Step forward to end (Op2 carved)
    sim.stepToTime(sim.totalTimeSec);
    const volAtEnd = sim.remainingVolume();
    expect(volAtEnd).toBeLessThan(volAtOp2Start);
    expect(sim.columnIntervalsAt(20, 20)[0][1]).toBeCloseTo(-5, 2);

    // Step backward to Op2 start -> Op2 cut disappears, Op1 remains exact
    sim.stepToTime(op2StartSec);
    expect(sim.remainingVolume()).toBeCloseTo(volAtOp2Start, 3);
    expect(sim.columnIntervalsAt(20, 10)[0][1]).toBeCloseTo(-2, 2);
    expect(sim.columnIntervalsAt(20, 20)[0][1]).toBeCloseTo(0, 2);

    // Step backward to t=0 -> full uncut stock
    sim.stepToTime(0);
    expect(sim.remainingVolume()).toBeCloseTo(40 * 30 * 10, 0);
  });

  test('[R155] [R156] initial rapid from below Z0 and pure vertical upward retracts do not carve phantom holes', () => {
    const gcode = [
      '(STOCK L=40 W=40 H=10)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      'G0 Z25',         // initial retract from machine wpos (10, 10, -4) -> must NOT carve at (10, 10)
      'G0 X-10 Y-10',
      'G1 Z-2 F300',
      'G1 X-5 Y-10 F600',
      'G0 Z25',         // pure vertical upward retract -> no extra carving
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: -20, x1: 20, y0: -20, y1: 20, top: 0, bottom: -10};
    const model = buildModel(gcode, new Coordinate(10, 10, -4));
    const sim = new DexelSimulator(model, stock, {cellSize: 0.5});
    sim.stepToTime(sim.totalTimeSec);
    // (10, 10) where the machine happened to sit at Z=-4 before start must remain uncut
    expect(sim.columnIntervalsAt(10, 10)).toEqual([[-10, 0]]);
    // Actual cut at (-8, -10) is carved to Z=-2
    expect(sim.columnIntervalsAt(-8, -10)[0][1]).toBeCloseTo(-2, 1);
  });
});

describe('DexelSimulator cutting load colours [R163]', () => {
  const STOCK: StockBox = {x0: 0, y0: 0, x1: 100, y1: 50, top: 0, bottom: -10};
  const SLOT = [
    '(TOOL T1 TYPE=FLAT D=10)',
    'G21 G90',
    'G0 X10 Y25 Z5',
    'G1 Z-2 F300',
    'G1 X60 F600',
    'G0 Z5',
    'M30',
  ].join('\n');

  /** Distinct colours of the upward top caps at height z, as strings. */
  function capColors(tiles: { positions: Float32Array, normals: Float32Array, colors: Float32Array }[], z: number) {
    const out = new Set<string>();
    for (const t of tiles) {
      for (let v = 0; v < t.positions.length / 3; v++) {
        if (t.normals[3 * v + 2] > 0.9 && Math.abs(t.positions[3 * v + 2] - z) < 1e-3) {
          out.add([0, 1, 2].map(k => t.colors[3 * v + k].toFixed(3)).join(','));
        }
      }
    }
    return out;
  }
  const key = (c: readonly number[]) => c.map(v => v.toFixed(3)).join(',');

  function loadsFor(model: ReturnType<typeof buildModel>, byLine: Record<number, number>) {
    return Float32Array.from(model.moves, m => byLine[m.line] ?? 0);
  }

  test('[E98] [R163] Load colours each cut top cap by the move that last lowered it; Depth restores [P4]', () => {
    const model = buildModel(SLOT, ORIGIN);
    const moveLoads = loadsFor(model, {4: 79, 5: 140});
    const sim = new DexelSimulator(model, STOCK, {cellSize: 0.5, moveLoads, loadMax: 140, colorMode: 'load'});
    sim.stepToTime(sim.totalTimeSec);
    expect(sim.columnLoad(80, 50)).toBeCloseTo(140, 4);   // X40 Y25
    expect(sim.columnLoad(20, 50)).toBeCloseTo(79, 4);    // X10 Y25: the plunge disc
    expect(sim.columnLoad(180, 20)).toBe(-1);             // X90 Y10: never cut
    const loaded = capColors(sim.flushDirtyTiles(), -2);
    expect(loaded).toEqual(new Set([key(loadColor(140, 140)), key(loadColor(79, 140))]));

    sim.setColorMode('depth');
    expect(sim.dirtyTileCount()).toBe(sim.tileCount);
    const depth = capColors(sim.flushDirtyTiles(), -2);
    expect(depth.has(key(loadColor(140, 140)))).toBe(false);
    expect(depth.size).toBe(1);
    // the uncut top stays maple in every mode
    sim.setColorMode('load');
    expect(capColors(sim.flushDirtyTiles(), 0)).toEqual(new Set([key(STOCK_COLORS.top)]));
  });

  test('[R163] Peak load keeps the heaviest cut; stepping back restores the loads of that time', () => {
    const gcode = [
      '(TOOL T1 TYPE=FLAT D=10)',
      '(OP One)',
      'G0 X10 Y25 Z5',
      'G1 Z-1 F3000',
      'G1 X60 F1200',
      'G0 Z5',
      '(OP Two)',
      'G0 X10 Y25',
      'G1 Z-2 F3000',
      'G1 X60 F300',
      'G0 Z5',
    ].join('\n');
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, STOCK, {cellSize: 0.5, moveLoads: loadsFor(model, {5: 140, 10: 35}), loadMax: 140});
    sim.stepToTime(sim.totalTimeSec);
    expect(sim.columnLoad(80, 50)).toBeCloseTo(35, 4);
    expect(sim.columnLoad(80, 50, true)).toBeCloseTo(140, 4);
    sim.setColorMode('peak');
    expect(capColors(sim.flushDirtyTiles(), -2).has(key(loadColor(140, 140)))).toBe(true);
    // back to the start of op Two (snapshot): only the first pass has cut
    sim.stepToMove(model.operations[1].startMove);
    expect(sim.columnLoad(80, 50)).toBeCloseTo(140, 4);
    sim.stepToTime(0);
    expect(sim.columnLoad(80, 50)).toBe(-1);
  });

  test('[E97] [R162] undercuts take no load colour: only columns whose top was lowered', () => {
    const gcode = [
      '(STOCK L=60 W=30 H=20)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=10 FL=25 SD=10)',
      'G0 X-10 Y15 Z5',
      'G1 Z-4 F200',
      'G1 X70 F600',
      'G0 Z25',
      '(TOOL T2 TYPE=WOODRUFF D=20 FL=3 SD=8)',
      'G0 X-20 Y15 Z5',
      'G1 Z-7 F200',
      'G1 X80 F300',
      'G0 Z25',
      'M30',
    ].join('\n');
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, BOX, {cellSize: 0.5, moveLoads: loadsFor(model, {6: 50, 11: 100}), loadMax: 100});
    sim.stepToTime(sim.totalTimeSec);
    expect(sim.columnIntervalsAt(30, 22)).toHaveLength(2);  // the undercut shelf
    expect(sim.columnLoad(60, 44)).toBe(-1);               // X30 Y22: undercut only, top untouched
    expect(sim.columnLoad(60, 30)).toBeCloseTo(100, 4);    // X30 Y15: T2 lowered the slot floor
  });

  test('[R163] without loads every mode shows the depth colours', () => {
    const model = buildModel(SLOT, ORIGIN);
    const plain = new DexelSimulator(model, STOCK, {cellSize: 0.5});
    plain.stepToTime(plain.totalTimeSec);
    const depth = capColors(plain.flushDirtyTiles(), -2);
    plain.setColorMode('load');
    expect(capColors(plain.flushDirtyTiles(), -2)).toEqual(depth);
    expect(plain.columnLoad(80, 50)).toBe(-1);
  });
});
