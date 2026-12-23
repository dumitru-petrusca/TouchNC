import {Coordinate} from '../events/eventbus';
import {buildModel, Tool} from './gcodeModel';
import {STOCK_COLORS, StockBox} from './stockBox';
import {dexelCellSize, DEXEL_MAX_CELLS, DexelSimulator} from './dexelSim';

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

  test('[E218] [R155] [R198] startMesh slices a horizontal through-hole into multi-interval columns at t=0, renders ceilings/walls, cuts cleanly, and restores on reset', () => {
    // Closed CCW-outward 40x20x20 block [0,40]x[0,20]x[-20,0] with a horizontal through-hole along X: y=[6,14], z=[-12,-6]
    const vert: number[] = [];
    const tri: number[] = [];
    const quad = (a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]) => {
      const base = vert.length / 3;
      vert.push(...a, ...b, ...c, ...d);
      tri.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    // Outer horizontal faces
    quad([0, 0, 0], [40, 0, 0], [40, 20, 0], [0, 20, 0]);              // top (+Z)
    quad([0, 0, -20], [0, 20, -20], [40, 20, -20], [40, 0, -20]);      // bottom (-Z)
    // Outer vertical walls
    quad([0, 0, -20], [40, 0, -20], [40, 0, 0], [0, 0, 0]);            // front (-Y)
    quad([0, 20, -20], [0, 20, 0], [40, 20, 0], [40, 20, -20]);        // back (+Y)
    // Horizontal through-hole interior faces (normals point into the void)
    quad([0, 6, -12], [40, 6, -12], [40, 14, -12], [0, 14, -12]);      // bore floor (+Z)
    quad([0, 6, -6], [0, 14, -6], [40, 14, -6], [40, 6, -6]);          // bore ceiling (-Z)
    quad([0, 6, -12], [0, 6, -6], [40, 6, -6], [40, 6, -12]);          // bore front wall (+Y)
    quad([0, 14, -12], [40, 14, -12], [40, 14, -6], [0, 14, -6]);      // bore back wall (-Y)

    const stock: StockBox = {
      x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -20,
      startMesh: {vert: new Float32Array(vert), tri: new Uint32Array(tri)},
    };
    const gcode = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      '(OP Skim)',
      'G0 X10 Y10 Z5',
      'G1 Z-3 F200',
      'G1 X30 Y10 F600',
      'G0 Z5',
      '(OP Breakthrough)',
      'G0 X20 Y10 Z5',
      'G1 Z-10 F200',
      'G0 Z5',
      'M30',
    ].join('\n');
    const model = buildModel(gcode, ORIGIN);
    // Use cellSize=1 so column centers land at half-integers AND diagonal edges of quads are exercised
    const sim = new DexelSimulator(model, stock, {cellSize: 1});

    const expectedVol = 40 * 20 * 20 - 40 * 8 * 6;  // 14080 mm^3
    expect(sim.remainingVolume()).toBeCloseTo(expectedVol, 0);

    // At t=0: columns over the horizontal bore have TWO disjoint solid intervals; outside have ONE
    expect(sim.columnIntervalsAt(20.5, 10.5)).toEqual([[-20, -12], [-6, 0]]);
    expect(sim.columnIntervalsAt(20.5, 2.5)).toEqual([[-20, 0]]);
    expect(sim.columnIntervalsAt(20.5, 17.5)).toEqual([[-20, 0]]);

    // Mesh at t=0 must emit bore ceiling (-Z at z=-6, wall colour), bore floor (+Z at z=-12), and bore walls
    const tiles = sim.flushDirtyTiles();
    let ceilings = 0, boreFloors = 0, boreWalls = 0;
    for (const tile of tiles) {
      for (let v = 0; v < tile.positions.length / 3; v++) {
        const y = tile.positions[3 * v + 1], z = tile.positions[3 * v + 2];
        const ny = tile.normals[3 * v + 1], nz = tile.normals[3 * v + 2];
        if (nz < -0.9 && Math.abs(z - (-6)) < 0.01) {
          expect(tile.colors[3 * v]).toBeCloseTo(STOCK_COLORS.wall[0], 3);
          ceilings++;
        }
        if (nz > 0.9 && Math.abs(z - (-12)) < 0.01) boreFloors++;
        if (Math.abs(ny) > 0.9 && (Math.abs(y - 6) < 0.01 || Math.abs(y - 14) < 0.01) && z >= -12.01 && z <= -5.99) boreWalls++;
      }
    }
    expect(ceilings).toBeGreaterThan(0);
    expect(boreFloors).toBeGreaterThan(0);
    expect(boreWalls).toBeGreaterThan(0);

    // After Op 1 (skim to Z-3 above the bore): bore stays open and upper interval trims to [-6, -3]
    const op2Start = sim.opStartTimeSec(1);
    sim.stepToTime(op2Start);
    expect(sim.columnIntervalsAt(20.5, 10.5)).toEqual([[-20, -12], [-6, -3]]);
    expect(sim.columnIntervalsAt(15.5, 10.5)).toEqual([[-20, -12], [-6, -3]]);

    // After Op 2 (plunge to Z-10 at X20 Y10): upper ceiling breaks through into the bore, leaving only [-20, -12]
    sim.stepToTime(sim.totalTimeSec);
    expect(sim.columnIntervalsAt(20.5, 10.5)).toEqual([[-20, -12]]);
    expect(sim.columnIntervalsAt(10.5, 10.5)).toEqual([[-20, -12], [-6, -3]]);  // away from X20 plunge, ceiling intact

    // Scrubbing back to t=0 and reset() restore the exact initial multi-interval state and volume
    sim.stepToTime(0);
    expect(sim.columnIntervalsAt(20.5, 10.5)).toEqual([[-20, -12], [-6, 0]]);
    expect(sim.remainingVolume()).toBeCloseTo(expectedVol, 0);

    sim.stepToTime(sim.totalTimeSec);
    sim.reset();
    expect(sim.columnIntervalsAt(20.5, 10.5)).toEqual([[-20, -12], [-6, 0]]);
    expect(sim.remainingVolume()).toBeCloseTo(expectedVol, 0);
  });

  test('[R155] startMesh slicing is watertight when column centers land directly on shared triangle edges and vertices', () => {
    // 10x10x10 cube [0,10]x[0,10]x[-10,0] with cellSize=0.5 -> column centers at 0.25, 0.75, ...
    // Split top & bottom along diagonal y = x (which passes directly through EVERY (k+0.25, k+0.25) center!)
    const vert = new Float32Array([
      0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0,       // top (z=0)
      0, 0, -10, 10, 0, -10, 10, 10, -10, 0, 10, -10, // bottom (z=-10)
    ]);
    const tri = new Uint32Array([
      0, 1, 2, 0, 2, 3,  // top (+Z), shared diagonal 0->2 (y = x)
      4, 6, 5, 4, 7, 6,  // bottom (-Z), shared diagonal 4->6 (y = x)
    ]);
    const stock: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -10, startMesh: {vert, tri}};
    const sim = new DexelSimulator(buildModel('G21 G90\nG0 Z5\n', ORIGIN), stock, {cellSize: 0.5});
    // Every single column (including all 20 diagonal columns directly on the shared edge!) must have [-10, 0]
    for (let j = 0; j < sim.ny; j++) {
      for (let i = 0; i < sim.nx; i++) {
        expect(sim.columnIntervals(i, j)).toEqual([[-10, 0]]);
      }
    }
    expect(sim.remainingVolume()).toBeCloseTo(1000, 3);
  });

  test('[R155] carves sloped moves with flat, ball, bull, V-bit (shallow & steep), and tapered ball/bull tools, plus plunges and sloped normals', () => {
    const empty = buildModel('G21 G90\nG0 Z5\n', ORIGIN);
    const stock: StockBox = {x0: -15, y0: -15, x1: 15, y1: 15, top: 0, bottom: -15};

    // Sloped flat move + plunge with fluteLength
    const flatSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    flatSim.carveSegment(-5, 0, -1, 5, 0, -5, flatTool(6));
    expect(flatSim.columnIntervalsAt(-4, 0)[0][1]).toBeLessThan(-1);
    expect(flatSim.columnIntervalsAt(4, 0)[0][1]).toBeCloseTo(-5, 1);
    // Vertical plunge (L2 == 0) with ball tool
    flatSim.carveSegment(0, 8, 0, 0, 8, -4, {diameter: 6, shape: 'ball', angle: 90, source: 'comment'});
    expect(flatSim.columnIntervalsAt(0, 8)[0][1]).toBeCloseTo(-4, 1);
    // Sloped ball move -> produces sloped top normals
    const ballSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    ballSim.carveSegment(-6, 0, -1, 6, 0, -6, {diameter: 6, shape: 'ball', angle: 90, source: 'comment'});
    const tiles = ballSim.flushDirtyTiles();
    let tiltedTopNormals = 0;
    for (const tile of tiles) {
      for (let i = 0; i < tile.normals.length; i += 3) {
        if (tile.normals[i + 2] > 0.1 && tile.normals[i + 2] < 0.99) tiltedTopNormals++;
      }
    }
    expect(tiltedTopNormals).toBeGreaterThan(0);

    // Sloped bull move + tapered bull & tapered ball tools
    const bullSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    bullSim.carveSegment(-5, 0, -1, 5, 0, -4, {diameter: 6, shape: 'bull', angle: 90, cornerRadius: 1.5, source: 'comment'});
    expect(bullSim.columnIntervalsAt(0, 0)[0][1]).toBeLessThan(-2);

    const taperBallSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    taperBallSim.carveSegment(-4, 0, -5, 4, 0, -5, {diameter: 4, shape: 'ball', angle: 90, fluteLength: 8, taper: 12, source: 'comment'});
    expect(taperBallSim.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5, 1);

    const taperBullSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    taperBullSim.carveSegment(-4, 0, -5, 4, 0, -5, {diameter: 4, shape: 'bull', angle: 90, cornerRadius: 1, fluteLength: 8, taper: 12, source: 'comment'});
    expect(taperBullSim.columnIntervalsAt(0, 0)[0][1]).toBeCloseTo(-5, 1);

    // Sloped V-bit: shallow slope (|r| < 1) and steep slope (|r| >= 1, both ascending and descending)
    const vSim = new DexelSimulator(empty, stock, {cellSize: 0.5});
    vSim.carveSegment(-5, -4, -1, 5, -4, -3, {diameter: 6, shape: 'v', angle: 90, source: 'comment'});
    vSim.carveSegment(-2, 4, -1, 0, 4, -7, {diameter: 6, shape: 'v', angle: 90, source: 'comment'});
    vSim.carveSegment(0, 4, -7, 2, 4, -1, {diameter: 6, shape: 'v', angle: 90, source: 'comment'});
    expect(vSim.columnIntervalsAt(0, -4)[0][1]).toBeLessThan(-1.5);
    expect(vSim.columnIntervalsAt(0, 4)[0][1]).toBeLessThan(-5);
  });

  test('[R155] multi-interval column splits, bottom trims, full clear, startTop heightmap, and odd-parity startMesh', () => {
    const empty = buildModel('G21 G90\nG0 Z5\n', ORIGIN);

    // 1. startTop / startBottom in-process heightmap (with a zero-thickness region masked out)
    const hmStock: StockBox = {
      x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -10,
      startTop: {x0: 0, y0: 0, cell: 5, nx: 2, ny: 2, z: new Float32Array([-10, -2, -2, 0])},
      startBottom: {x0: 0, y0: 0, cell: 5, nx: 2, ny: 2, z: new Float32Array([-10, -10, -10, -8])},
    };
    const hmSim = new DexelSimulator(empty, hmStock, {cellSize: 1});
    expect(hmSim.columnIntervalsAt(0.5, 0.5)).toEqual([]); // hi <= lo -> masked out
    expect(hmSim.columnIntervalsAt(5.5, 5.5)[0]).toEqual([-8, 0]);

    // 2. Single-column full clear, bottom trim, double split (3 intervals), and clearing all multi-intervals
    const stock: StockBox = {x0: 0, y0: 0, x1: 20, y1: 20, top: 0, bottom: -20};
    const sim = new DexelSimulator(empty, stock, {cellSize: 1});
    // Trim from bottom at (4, 4): Z-20..Z-16 with FL=4
    sim.carveSegment(4, 4, -20, 4, 4, -20, flatTool(4, {fluteLength: 4}));
    expect(sim.columnIntervalsAt(4.5, 4.5)).toEqual([[-16, 0]]);
    // Clear entire column at (15, 15)
    sim.carveSegment(15, 15, -20, 15, 15, -20, flatTool(4));
    expect(sim.columnIntervalsAt(15.5, 15.5)).toEqual([]);
    // Split into 2 intervals at (10, 10): remove [-12, -10]
    sim.carveSegment(10, 10, -12, 10, 10, -12, flatTool(4, {fluteLength: 2}));
    expect(sim.columnIntervalsAt(10.5, 10.5)).toEqual([[-20, -12], [-10, 0]]);
    // Non-overlapping cut on multi-interval column (inside gap [-11.5, -10.5]) -> no change
    sim.carveSegment(10, 10, -11.5, 10, 10, -11.5, flatTool(4, {fluteLength: 1}));
    expect(sim.columnIntervalsAt(10.5, 10.5)).toEqual([[-20, -12], [-10, 0]]);
    // Split upper interval further -> 3 intervals: remove [-6, -4]
    sim.carveSegment(10, 10, -6, 10, 10, -6, flatTool(4, {fluteLength: 2}));
    expect(sim.columnIntervalsAt(10.5, 10.5)).toEqual([[-20, -12], [-10, -6], [-4, 0]]);
    // Flush tiles with multi-interval columns adjacent to single-interval & multi-interval neighbors
    const tiles = sim.flushDirtyTiles();
    expect(tiles.length).toBeGreaterThan(0);
    // Clear entire multi-interval column -> empty
    sim.carveSegment(10, 10, -20, 10, 10, -20, flatTool(4));
    expect(sim.columnIntervalsAt(10.5, 10.5)).toEqual([]);

    // 3. startMesh with 3 intersections (odd parity fallback) + degenerate/out-of-bounds triangles + touching intervals
    const oddVert = new Float32Array([
      // Degenerate zero-area triangle in XY
      0, 0, 0, 0, 0, -5, 0, 0, -10,
      // Out-of-bounds triangle
      50, 50, 0, 60, 50, 0, 50, 60, 0,
      // Bottom (-Z, det < 0) at z = -10
      0, 0, -10, 0, 10, -10, 10, 10, -10, 10, 0, -10,
      // Top (+Z, det > 0) at z = 0
      0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0,
      // Stray extra (+Z) plane at z = -5 (creating 3 hits -> odd parity branch!)
      0, 0, -5, 10, 0, -5, 10, 10, -5, 0, 10, -5,
    ]);
    const oddTri = new Uint32Array([
      0, 1, 2,
      3, 4, 5,
      6, 7, 8, 6, 8, 9,
      10, 11, 12, 10, 12, 13,
      14, 15, 16, 14, 16, 17,
    ]);
    const oddStock: StockBox = {x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -10, startMesh: {vert: oddVert, tri: oddTri}};
    const oddSim = new DexelSimulator(empty, oddStock, {cellSize: 2});
    expect(oddSim.columnIntervalsAt(5, 5)).toEqual([[-10, -5]]);
  });

  test('[R155] cursor edge cases: empty model, zero-duration moves, advanceToMoveFraction, stepToMove, opEndTimeSec, out-of-bounds column', () => {
    const emptyModel = buildModel('G21 G90\n', ORIGIN);
    const stock: StockBox = {x0: 0, y0: 0, x1: 20, y1: 20, top: 0, bottom: -10};
    const emptySim = new DexelSimulator(emptyModel, stock, {cellSize: 2});
    expect(emptySim.getPose().charOffset).toBe(-1);
    expect(emptySim.columnIntervals(-1, 0)).toEqual([]);
    expect(emptySim.columnIntervals(999, 0)).toEqual([]);
    expect(emptySim.opStartTimeSec(99)).toBe(0);
    expect(emptySim.opEndTimeSec(99)).toBe(0);

    // Program with zero-length move + two ops
    const gcode = [
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=4)',
      '(OP A)',
      'G0 X5 Y5 Z5',
      'G1 Z-2 F300',
      'G1 X5 Y5 F300',   // zero-duration move
      'G1 X15 Y5 F600',
      '(OP B)',
      'G1 X15 Y15 F600',
      'M30',
    ].join('\n');
    const model = buildModel(gcode, ORIGIN);
    const sim = new DexelSimulator(model, stock, {cellSize: 1});
    expect(sim.opEndTimeSec(0)).toBeGreaterThan(0);
    expect(sim.opEndTimeSec(1)).toBeCloseTo(sim.totalTimeSec, 6);

    // advanceToMoveFraction forward, partial, monotonic no-op backward, and past end
    sim.advanceToMoveFraction(2, 0.5);
    expect(sim.moveIndex).toBe(2);
    expect(sim.moveT).toBeCloseTo(0.5, 6);
    const poseBefore = sim.getPose();
    sim.advanceToMoveFraction(1, 0.5); // backward -> no-op
    expect(sim.moveIndex).toBe(poseBefore.moveIndex);
    sim.advanceToMoveFraction(model.moves.length, 0);
    expect(sim.moveIndex).toBe(model.moves.length);

    // stepToMove back to same move with moveT > 0
    sim.reset();
    sim.stepToTime(sim.totalTimeSec * 0.5);
    const curM = sim.moveIndex;
    sim.stepToMove(curM);
    expect(sim.moveIndex).toBe(curM);
    expect(sim.moveT).toBe(0);
  });
});
