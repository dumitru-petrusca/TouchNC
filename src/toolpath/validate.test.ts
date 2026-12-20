import {buildModel} from './gcodeModel';
import {describeLines, validateProgram} from './validate';
import {defaultStock} from './stockBox';
import {Coordinate} from '../events/eventbus';

const OK_HEADER = 'G21 G90 G17\n(TOOL T1 D=6)\nM3 S10000\n';

function check(gcode: string, machine?: Parameters<typeof validateProgram>[3]) {
  const model = buildModel(gcode, new Coordinate(0, 0, 0));
  const stock = model.hasCuts() ? defaultStock(model) : undefined;
  return validateProgram(gcode, model, stock, machine);
}

const messages = (gcode: string) => check(gcode).map(i => `${i.severity}: ${i.message} @${i.lines.join(',')}`);

describe('G-code validation', () => {
  test('a clean program has no issues', () => {
    expect(check(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1 F100\nX20\nG2 X40 Y0 I10 J0\nG0 Z5\nM5\nM30\n')).toEqual([]);
  });

  test('[R50] [R94] cutting deeper than the flute length is left to the stock simulation (shank hits)', () => {
    // stepping down: the first pass cleared the way for the shank, so this is not a problem
    const m = messages('G21 G90 G17\n(TOOL T2 D=6)\n(TOOL_FL=3.)\nM3 S10000\nG0 X0 Y0 Z5\nG1 Z-2 F100\nX10\nZ-4\nX0\nG0 Z5\nM5\nM30\n');
    expect(m).toEqual([]);
  });

  test('unsupported codes, with the reason', () => {
    const m = messages(OK_HEADER + 'G0 X0 Y0 Z5\nG41 D1\nG81 X1 Y1 Z-2 R1 F100\nM98 P100\nM30\n');
    expect(m).toContain('error: G41 is not supported (cutter compensation) @5');
    expect(m).toContain('error: Unsupported word D @5');
    expect(m).toContain('error: G81 is not supported (canned cycle (drilling)) @6');
    expect(m).toContain('error: M98 is not supported (subprogram call) @7');
  });

  test('feed moves need a feed rate', () => {
    const m = messages(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1\nX10 F200\nX20\nM30\n');
    expect(m).toContain('error: Feed move without a feed rate (F) @5');
    expect(m.filter(x => x.includes('feed rate')).length).toBe(1);
  });

  test('cutting with the spindle off', () => {
    const m = messages('G21 G90\n(TOOL T1 D=6)\nG0 X0 Y0 Z5\nG1 Z-1 F100\nX10\nM3 S1000\nX20\nM30\n');
    expect(m).toContain('error: Cutting with the spindle off @4,5');
  });

  test('rapids into the stock', () => {
    const m = messages(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1 F100\nG0 X10\nG0 Z5\nM30\n');
    expect(m).toContain('error: Rapid move (G0) into the stock @6');
    expect(m.some(x => x.includes('@7'))).toBe(false);  // retracting out of the stock is fine
  });

  test('[R49] [R230] [R211] with a starting solid\'s top surface a rapid below the stock top is an error only where it dips below that surface', () => {
    // a 20 × 10 box, top Z0, whose starting solid is 6 mm lower over X > 10
    const nx = 21, ny = 11;
    const z = new Float32Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[j * nx + i] = i > 10 ? -6 : 0;
    const stock = {x0: 0, y0: 0, x1: 20, y1: 10, top: 0, bottom: -10, startTop: {x0: 0, y0: 0, cell: 1, nx, ny, z}};
    const run = (body: string) => {
      const gcode = OK_HEADER + body + 'M30\n';
      return validateProgram(gcode, buildModel(gcode, new Coordinate(0, 0, 5)), stock)
        .filter(i => i.severity == 'error').map(i => `${i.message} @${i.lines.join(',')}`);
    };
    expect(run('G0 X15 Y5 Z5\nG0 Z-4\nG1 Z-8 F100\nG0 Z5\n')).toEqual([]);  // 2 mm above the lower part
    expect(run('G0 X15 Y5 Z5\nG0 Z-7\nG0 Z5\n')).toEqual(['Rapid move (G0) into the stock @5']);
    expect(run('G0 X5 Y5 Z5\nG0 Z-1\nG0 Z5\n')).toEqual(['Rapid move (G0) into the stock @5']);
    expect(run('G0 X15 Y5 Z5\nG0 Z-4\nG0 X5\nG0 Z5\n')).toEqual(['Rapid move (G0) into the stock @6']);  // sideways into the higher part
  });

  test('invalid arcs', () => {
    const m = messages(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1 F100\nG2 X20 Y0 I12 J0\nM30\n');
    expect(m).toContain('error: Invalid arc: the end point is not on the circle @6');
  });

  test('over-long lines and unreadable text', () => {
    const m = messages(OK_HEADER + 'G0 X0 Y0 Z5 ' + '(' + 'x'.repeat(300) + ')\nG1 X1 Y1 Z-1 F100 ???\nM30\n');
    expect(m.some(x => x.startsWith('error: Line longer than 255'))).toBe(true);
    expect(m.some(x => x.startsWith('error: Unreadable text'))).toBe(true);
  });

  test('warnings: no program end, nothing below Z0, machine coordinates', () => {
    expect(messages(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1 F100\nX10\n'))
        .toContain('warning: No M2 or M30 at the end: the spindle may keep running @');
    expect(messages(OK_HEADER + 'G0 X0 Y0 Z5\nG1 X10 F100\nM30\n'))
        .toContain('warning: Nothing is cut below Z0: is Z0 at the top of the stock? @');
    expect(messages(OK_HEADER + 'G53 G0 Z0\nG0 X0 Y0\nG1 Z-1 F100\nM30\n'))
        .toContain('warning: G53 moves in machine coordinates: correct only if the machine is homed @4');
  });

  test('machine travel', () => {
    const machine = {min: [0, 0] as [number, number], max: [300, 200] as [number, number], wco: [250, 50] as [number, number]};
    const issues = check(OK_HEADER + 'G0 X0 Y0 Z5\nG1 Z-1 F100\nX100\nM30\n', machine);
    expect(issues.map(i => i.message)).toContain('Goes outside the machine travel in X (if the machine is homed)');
  });

  test('line lists', () => {
    expect(describeLines([5])).toBe('line 5');
    expect(describeLines([1, 2, 3, 4, 5])).toBe('lines 1, 2, 3 (+2 more)');
  });
});
