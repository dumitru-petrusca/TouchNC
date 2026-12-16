import {Coordinate} from '../events/eventbus';
import {buildModel} from './gcodeModel';
import {StockBox} from './stockBox';
import {buildGridInput, simulateGrid} from './heightGrid';
import {
  buildMoveLoads, DEFAULT_MATERIAL, hotSpots, LOAD_COLORS, loadColor, loadScaleMax, materialKc, programMaterial,
} from './cutLoad';

const ORIGIN = new Coordinate(0, 0, 5);
const STOCK: StockBox = {x0: 0, y0: 0, x1: 100, y1: 50, top: 0, bottom: -10};

/** Ø10 flat: plunge at X10 Y25 to Z-2, then a 50 mm full-width slot at F600 (5 s). */
const SLOT = [
  '(TOOL T1 TYPE=FLAT D=10)',
  'G21 G90',
  'G0 X10 Y25',
  'G1 Z-2 F300',
  'G1 X60 F600',
  'G0 Z5',
  'M30',
].join('\n');

const lineMove = (model: ReturnType<typeof buildModel>, line: number) => model.moves.findIndex(m => m.line == line);

const near = (a: ArrayLike<number>, b: ArrayLike<number>) => [0, 1, 2].every(k => Math.abs(a[k] - b[k]) < 1e-5);

describe('cutting load from the height grid [R160]', () => {
  test('[E95] [R160] full-width slot: exact removed volume, MRR, power and engagement', async () => {
    const model = buildModel(SLOT, ORIGIN);
    const mesh = await simulateGrid(model, STOCK);
    const moves = mesh.load!;
    expect(moves).toBeDefined();
    const slot = lineMove(model, 5);
    const plunge = lineMove(model, 4);
    expect(moves.material).toEqual(DEFAULT_MATERIAL);
    expect(moves.seconds[slot]).toBeCloseTo(5, 6);
    expect(Math.abs(moves.volume[slot] - 1000)).toBeLessThan(20);
    expect(moves.mrr[slot]).toBeCloseTo(moves.volume[slot] / 5 * 60, 1);
    expect(Math.abs(moves.mrr[slot] - 12000)).toBeLessThan(240);
    expect(Math.abs(moves.power[slot] - 140)).toBeLessThan(2.8);
    expect(moves.engagement[slot]).toBeGreaterThan(0.97);
    expect(moves.engagement[slot]).toBeLessThanOrEqual(1);
    // the plunge (Z5 to Z-2 at F300: 1.4 s) removes a Ø10 disc 2 mm deep (157 mm³): 78.5 W
    expect(moves.seconds[plunge]).toBeCloseTo(1.4, 6);
    expect(Math.abs(moves.volume[plunge] - 50 * Math.PI)).toBeLessThan(5);
    expect(Math.abs(moves.power[plunge] - 78.5)).toBeLessThan(3);
    expect(moves.engagement[plunge]).toBe(0);  // no XY length
    // the moves together remove the slot: 50 × 10 × 2 + a Ø10 disc 2 mm deep
    const total = moves.volume.reduce((a, b) => a + b, 0);
    expect(Math.abs(total - (1000 + 50 * Math.PI)) / total).toBeLessThan(0.01);
    // moves that remove nothing (rapids above the stock, the retract) have no load
    expect(moves.power[lineMove(model, 3)]).toBe(0);
    expect(moves.power[lineMove(model, 6)]).toBe(0);
  });

  test('[R160] loads off: no per-move loads', async () => {
    const mesh = await simulateGrid(buildModel(SLOT, ORIGIN), STOCK, {loads: false});
    expect(mesh.load).toBeUndefined();
  });

  test('[R160] [R161] the material sets kc: the same slot in steel draws 2.0 / 0.7 times the power', async () => {
    const model = buildModel(SLOT, ORIGIN);
    const alu = (await simulateGrid(model, STOCK)).load!;
    const steel = (await simulateGrid(model, STOCK, {material: materialKc('4140 steel')})).load!;
    const slot = lineMove(model, 5);
    expect(steel.volume[slot]).toBeCloseTo(alu.volume[slot], 6);
    expect(steel.power[slot] / alu.power[slot]).toBeCloseTo(2.0 / 0.7, 4);
  });

  test('[R160] round stock: cells outside the cylinder do not count', async () => {
    const round: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true};
    // facing pass across the whole box: only the disc (r = 20) is stock
    const model = buildModel('(TOOL T1 D=50)\nG0 X-60 Y0\nG1 Z-1 F600\nG1 X60\nG0 Z5\n', ORIGIN);
    const v = (await simulateGrid(model, round)).load!.volume[lineMove(model, 4)];
    expect(Math.abs(v - Math.PI * 400) / (Math.PI * 400)).toBeLessThan(0.02);
  });
});

describe('undercut load [R162]', () => {
  const STOCK_E30: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};
  const SLOT_E30 = '(TOOL T1 D=10)\nG0 X-10 Y10 Z5\nG1 Z-3 F100\nX50\nG0 Z5\n';
  const WOODRUFF = '(TOOL T2 D=20)\n(TOOL_FL=3.)\n(TOOL_SD=8.)\nG0 X-20 Y10 Z5\nG1 Z-6 F100\nX60\nG0 Z5\n';

  test('[E97] [R162] a Woodruff pass under a slot has load, but leaves the grid surface beside the slot alone', async () => {
    const model = buildModel(SLOT_E30 + WOODRUFF, ORIGIN);
    const mesh = await simulateGrid(model, STOCK_E30);
    const load = {moves: mesh.load!};
    const pass = model.moves.findIndex(m => m.tool.number == 2 && m.x1 == 60);
    // band Z-6..Z-3 over the whole 20 mm wide, 40 mm long stock: under the slot (lowers cells) and beside it (undercut)
    expect(Math.abs(load.moves.volume[pass] - 2400) / 2400).toBeLessThan(0.03);
    expect(load.moves.power[pass]).toBeGreaterThan(0);
    // beside the slot (10 wide; the Woodruff is 20) the grid surface stays at Z0
    const {input} = buildGridInput(model, STOCK_E30);
    const v = Math.round((18 - input.y0) / input.cell) * input.nx + Math.round((20 - input.x0) / input.cell);
    expect(mesh.positions[3 * v + 2]).toBeCloseTo(0, 5);
    // the hot spots include the undercut pass
    expect(hotSpots(model, load.moves).map(s => s.moveIndex)).toContain(pass);
  });

  test('[R162] a second Woodruff pass in the same band removes nothing more', async () => {
    const model = buildModel(SLOT_E30 + WOODRUFF + 'G0 X-20 Y10\nG1 Z-6 F100\nX60\nG0 Z5\n', ORIGIN);
    const load = {moves: (await simulateGrid(model, STOCK_E30)).load!};
    const passes = model.moves.map((m, i) => i).filter(i => {
      const m = model.moves[i];
      return m.tool.number == 2 && m.z0 == -6 && m.z1 == -6 && m.x1 == 60;
    });
    expect(passes).toHaveLength(2);
    expect(load.moves.volume[passes[1]]).toBeLessThan(1);
  });
});

describe('material kc [R161]', () => {
  test('[E96] [R161] kc from the material name', () => {
    expect(materialKc('304 stainless').kc).toBe(2.5);
    expect(materialKc('Stainless steel').kc).toBe(2.5);
    expect(materialKc('Mild steel 1018').kc).toBe(2.0);
    expect(materialKc('4140').kc).toBe(2.0);
    expect(materialKc('C360 brass').kc).toBe(0.8);
    expect(materialKc('Delrin').kc).toBe(0.1);
    expect(materialKc('HDPE plastic').kc).toBe(0.1);
    expect(materialKc('6061-T6').kc).toBe(0.7);
    expect(materialKc('walnut').kc).toBe(0.7);
    expect(materialKc('').kc).toBe(0.7);
    expect(materialKc(undefined)).toEqual(DEFAULT_MATERIAL);
  });

  test('[E96] [R161] the program material comes from a (MATERIAL ...) comment', () => {
    expect(programMaterial('(MATERIAL 304 stainless)\nG0 X0\n')).toBe('304 stainless');
    expect(programMaterial('G21\n(Material: Aluminum 6061)\n')).toBe('Aluminum 6061');
    expect(programMaterial('(MATERIAL=Delrin)')).toBe('Delrin');
    expect(programMaterial('G0 X0\n(TOOL T1 D=6)\n')).toBeUndefined();
    expect(programMaterial(undefined)).toBeUndefined();
    expect(materialKc(programMaterial('(MATERIAL 304 stainless)')).kc).toBe(2.5);
  });
});

describe('gauge colours [P8]', () => {
  test('[E105] [P8] green → yellow → red ramp up to the scale top (the limit), red above it', () => {
    expect(near(loadColor(0, 280), LOAD_COLORS.low)).toBe(true);
    expect(near(loadColor(140, 280), LOAD_COLORS.mid)).toBe(true);
    expect(near(loadColor(280, 280), LOAD_COLORS.high)).toBe(true);
    expect(near(loadColor(400, 280), LOAD_COLORS.high)).toBe(true);
    const quarter = loadColor(70, 280);
    expect(near(quarter, LOAD_COLORS.low.map((c, k) => (c + LOAD_COLORS.mid[k]) / 2))).toBe(true);
    expect(near(loadColor(-5, 280), LOAD_COLORS.low)).toBe(true);
  });

  test('[P8] scale top without a limit: 99th percentile of the power of moves removing material, a limit, at least 1 W', () => {
    const power = Float32Array.from({length: 200}, (_, i) => i + 1);  // 1..200 W
    expect(loadScaleMax(power)).toBe(198);
    // moves without volume are ignored
    const volume = Float64Array.from({length: 200}, (_, i) => i < 100 ? 1 : 0);
    expect(loadScaleMax(power, volume)).toBe(99);
    expect(loadScaleMax(power, undefined, 500)).toBe(500);
    expect(loadScaleMax(new Float32Array(3))).toBe(1);
    // one outlier does not set the scale
    const spiky = Float32Array.from({length: 300}, (_, i) => i == 7 ? 10000 : 100);
    expect(loadScaleMax(spiky)).toBe(100);
  });
});

describe('hot spots [R165]', () => {
  test('[E100] [R165] the worst moves by power, highest first, with line, MRR, engagement and op name', async () => {
    // Slotting: plunge (line 5, 78.5 W) and slot (line 6, 140 W); Light: a fast plunge (line 11:
    // 39 mm³ in 0.11 s, 250 W) and a 0.5 mm deep pass (line 12: 250 mm³ in 2.5 s, 70 W)
    const gcode = '(OP Slotting)\n' + SLOT.replace('M30', '') + '\n(OP Light)\nG0 X10 Y10\nG1 Z-0.5 F3000\nG1 X60 F1200\nG0 Z5\n';
    const model = buildModel(gcode, ORIGIN);
    const loads = (await simulateGrid(model, STOCK)).load!;
    const spots = hotSpots(model, loads);
    expect(spots.map(s => s.line)).toEqual([11, 6, 5, 12]);
    expect(spots[0]).toMatchObject({moveIndex: lineMove(model, 11), opName: 'Light', engagement: 0});
    expect(spots[1].opName).toBe('Slotting');
    expect(Math.abs(spots[1].power - 140)).toBeLessThan(3);
    expect(Math.abs(spots[1].mrr - 12000)).toBeLessThan(240);
    expect(spots[1].engagement).toBeGreaterThan(0.97);
    expect(spots[3].engagement).toBeGreaterThan(0.97);
    expect(hotSpots(model, loads, 2)).toHaveLength(2);
    // nothing removed: no hot spots
    const air = buildModel('G0 X0 Y0\nG1 X10 F100\n', ORIGIN);
    expect(hotSpots(air, buildMoveLoads(air, new Float64Array(air.moves.length), new Float64Array(air.moves.length).fill(1),
        DEFAULT_MATERIAL))).toEqual([]);
  });
});
