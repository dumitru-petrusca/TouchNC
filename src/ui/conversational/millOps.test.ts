import {Coordinate} from '../../events/eventbus';
import {buildModel} from '../../toolpath/gcodeModel';
import {validateProgram} from '../../toolpath/validate';
import {chooseSimulation} from '../../toolpath/simMethod';
import {circPocketOp, faceOp, formatLength, MILL_OPS, MillOp, rectPocketOp, slotOp, withMillDefaults, zLevels} from './millOps';

function checkValid(op: MillOp, overrides: Record<string, number> = {}, inches = false) {
  const values = {...withMillDefaults(op, {}), ...overrides};
  const res = op.generate(values, {inches, toolNumber: 2});
  expect(res.errors).toEqual([]);
  expect(res.gcode).not.toBe('');
  expect(res.passes).toBeGreaterThan(0);

  const model = buildModel(res.gcode, new Coordinate(0, 0, 10));
  expect(model.badArcs).toEqual([]);
  expect(model.hasCuts()).toBe(true);
  expect(model.inches).toBe(inches);
  expect(model.tools.length).toBeGreaterThan(0);
  expect(model.tools[0].diameter).toBeCloseTo(values.toolDia, 2);

  const issues = validateProgram(res.gcode, model, res.stock);
  const errors = issues.filter(i => i.severity == 'error');
  expect(errors).toEqual([]);

  const sim = chooseSimulation(model, res.stock);
  expect(sim.method).toBe('layers');

  const expectedMinZ = values.zTop - values.depth;
  expect(model.cutBounds.min[2]).toBeCloseTo(expectedMinZ, 2);
  return {res, model, issues};
}

describe('Conversational mill operations', () => {
  test.each(MILL_OPS.map(op => [op.name, op]))('%s generates valid G-code in mm and inches', (_, op) => {
    checkValid(op, {}, false);
    checkValid(op, {}, true);
  });

  test('Facing supports Corner/Center origin, Along X/Y, One-Way, and Finish Z', () => {
    const a = checkValid(faceOp, {origin: 1, x: 10, y: -5, dir: 1, pattern: 1, depth: 2.2, stepdown: 1.0, finish: 0.2});
    expect(a.res.passes).toBe(3); // two 1.0mm rough passes + one 0.2mm finish pass
    expect(a.res.gcode).not.toMatch(/\bM[789]\b/);

    checkValid(faceOp, {origin: 0, x: 0, y: 0, width: 5, length: 40, toolDia: 10});
  });

  test('Circular pocket cuts exact diameter with Helix, Plunge, Climb, Conventional', () => {
    const climb = checkValid(circPocketOp, {cx: 15, cy: -10, dia: 32, depth: 4.5, stepdown: 1.5, toolDia: 6, finish: 0.25, entry: 0, cutDir: 0});
    expect(climb.res.gcode).toContain('G3');
    expect(climb.model.cutBounds.min[0]).toBeCloseTo(15 - 16, 1);
    expect(climb.model.cutBounds.max[0]).toBeCloseTo(15 + 16, 1);
    expect(climb.model.cutBounds.min[1]).toBeCloseTo(-10 - 16, 1);
    expect(climb.model.cutBounds.max[1]).toBeCloseTo(-10 + 16, 1);

    const conv = checkValid(circPocketOp, {dia: 20, toolDia: 6, entry: 1, cutDir: 1, finish: 0});
    expect(conv.res.gcode).toContain('G2');
  });

  test('Rectangular pocket supports rounded corners, Ramp/Helix/Plunge, and Corner origin', () => {
    const rounded = checkValid(rectPocketOp, {origin: 1, x: 10, y: 20, width: 44, length: 28, cornerR: 8, toolDia: 6, entry: 0, cutDir: 0});
    expect(rounded.res.gcode).toContain('G3');
    expect(rounded.model.cutBounds.min[0]).toBeCloseTo(10, 1);
    expect(rounded.model.cutBounds.max[0]).toBeCloseTo(54, 1);
    expect(rounded.model.cutBounds.min[1]).toBeCloseTo(20, 1);
    expect(rounded.model.cutBounds.max[1]).toBeCloseTo(48, 1);

    checkValid(rectPocketOp, {width: 40, length: 30, cornerR: 0, entry: 1, cutDir: 1});
    checkValid(rectPocketOp, {width: 40, length: 30, cornerR: 6, entry: 2, cutDir: 1}, true);
  });

  test('Slot supports exact tool width, wide obround, arbitrary angle, and Start origin', () => {
    // Exact tool width (centerline ramp only)
    const exact = checkValid(slotOp, {length: 35, width: 6, toolDia: 6, angle: 0, entry: 0});
    expect(exact.res.gcode).not.toMatch(/\bG2\b/);
    expect(exact.res.gcode).not.toMatch(/\bG3\b/);

    // Wide rotated slot at 37° with Start origin and Conventional cut
    const angled = checkValid(slotOp, {origin: 1, x: 5, y: 8, length: 45, width: 14, toolDia: 6, angle: 37, cutDir: 1, entry: 0});
    expect(angled.res.gcode).toContain('G2');

    // Wide slot in inches at -25° with Plunge entry
    checkValid(slotOp, {length: 50, width: 12.7, toolDia: 6.35, angle: -25, cutDir: 0, entry: 1}, true);
  });

  test('Validates invalid parameters clearly', () => {
    expect(circPocketOp.generate({dia: 6, toolDia: 6.35}, {inches: false}).errors[0]).toContain('Pocket diameter');
    expect(rectPocketOp.generate({width: 5, length: 30, toolDia: 6.35}, {inches: false}).errors[0]).toContain('Width and Length');
    expect(rectPocketOp.generate({width: 20, length: 20, cornerR: 15, toolDia: 6}, {inches: false}).errors[0]).toContain('Corner radius');
    expect(slotOp.generate({width: 5, length: 30, toolDia: 6.35}, {inches: false}).errors[0]).toContain('Slot width');
    expect(slotOp.generate({width: 20, length: 15, toolDia: 6}, {inches: false}).errors[0]).toContain('Slot length');
    expect(faceOp.generate({rpm: 0}, {inches: false}).errors[0]).toContain('RPM');
    expect(faceOp.generate({zTop: 2, safeZ: 2}, {inches: false}).errors[0]).toContain('Safe Z');
  });
});

describe('Mill operation subtitles and file names', () => {
  const values = (op: MillOp, overrides: Record<string, number> = {}) => ({...withMillDefaults(op, {}), ...overrides});

  test('formatLength shows mm with 2 decimals and inches with 3', () => {
    expect(formatLength(6.35, false)).toBe('6.35');
    expect(formatLength(6.35, true)).toBe('0.250');
    expect(formatLength(-1, false)).toBe('-1.00');
  });

  test.each([
    [faceOp, {}, false, '60.00 \u00d7 40.00 \u00d7 1.00 mm \u00b7 \u00d86.35'],
    [faceOp, {width: 25.4, length: 50.8, depth: 2.54}, true, '1.000 \u00d7 2.000 \u00d7 0.100 in \u00b7 \u00d80.250'],
    [circPocketOp, {}, false, '\u00d830.00 \u00d7 5.00 mm \u00b7 Tool \u00d86.35'],
    [circPocketOp, {dia: 25.4}, true, '\u00d81.000 \u00d7 0.197 in \u00b7 Tool \u00d80.250'],
    [rectPocketOp, {}, false, '50.00 \u00d7 30.00 \u00d7 5.00 mm \u00b7 \u00d86.35'],
    [slotOp, {}, false, '40.00 \u00d7 10.00 \u00d7 5.00 mm'],
    [slotOp, {angle: 0.005}, false, '40.00 \u00d7 10.00 \u00d7 5.00 mm'],
    [slotOp, {angle: -12.34}, false, '40.00 \u00d7 10.00 \u00d7 5.00 mm @ -12.3\u00b0'],
  ] as [MillOp, Record<string, number>, boolean, string][])('subtitle %#', (op, overrides, inches, expected) => {
    expect(op.subtitle(values(op, overrides), inches)).toBe(expected);
  });

  test.each([
    [faceOp, {}, false, 'face_60x40.nc'],
    [faceOp, {width: 60, length: 40}, true, 'face_2_36x1_57.nc'],
    [circPocketOp, {dia: 30.4}, false, 'pocket_d30.nc'],
    [circPocketOp, {dia: 25.4}, true, 'pocket_d1.nc'],
    [rectPocketOp, {}, false, 'pocket_50x30.nc'],
    [slotOp, {}, false, 'slot_40x10.nc'],
    [slotOp, {length: 12.7}, true, 'slot_0_5x0_39.nc'],
  ] as [MillOp, Record<string, number>, boolean, string][])('file name %#', (op, overrides, inches, expected) => {
    expect(op.fileName(values(op, overrides), inches)).toBe(expected);
  });

  test('every operation has its own subtitle and file name', () => {
    const names = MILL_OPS.map(op => op.fileName(withMillDefaults(op, {}), false));
    expect(new Set(names).size).toBe(MILL_OPS.length);
    for (const op of MILL_OPS) {
      expect(op.subtitle(withMillDefaults(op, {}), false)).toMatch(/ mm/);
    }
  });

  test('zLevels is still available from millOps', () => {
    expect(zLevels(0, 2, 1)).toEqual([-1, -2]);
    expect(zLevels(0, 2.2, 1, 0.2)).toEqual([-1, -2, -2.2]);
  });
});
