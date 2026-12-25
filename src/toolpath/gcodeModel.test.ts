import {buildModel, diameterFromDescription, GCodeModel, MoveKind, resolveToolHolder} from './gcodeModel';
import {defaultStock, guessStock, parseLength, resolveStock, stockVolume} from './stockBox';
import {Coordinate} from '../events/eventbus';

const origin = () => new Coordinate(0, 0, 0);

function points(model: GCodeModel): number[][] {
  const p: number[][] = [];
  for (let i = 0; i < model.positions.length; i += 3) {
    p.push([model.positions[i], model.positions[i + 1], model.positions[i + 2]]);
  }
  return p;
}

function last(model: GCodeModel): number[] {
  const n = model.positions.length;
  return [model.positions[n - 3], model.positions[n - 2], model.positions[n - 1]];
}

function close(a: number[], b: number[], eps = 1e-3) {
  expect(a.length).toBe(b.length);
  a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(eps));
}

describe('G-code model', () => {
  test('axis words after a non-motion G-code belong to the motion', () => {
    const m = buildModel('G0 G90 X10 Y5\nZ-1\n', origin());
    close(last(m), [10, 5, -1]);
    expect(m.kinds[0]).toBe(MoveKind.Rapid);
  });

  test('lines without axis words do not move', () => {
    const m = buildModel('G0 G54 G17 G21 G40 G90 G94\nG1 F100\n', origin());
    expect(m.segmentCount).toBe(0);
  });

  test('plunge, feed and modal motion', () => {
    const m = buildModel('G0 X1 Y1 Z5\nG1 Z-1 F50\nX3\n', origin());
    expect(Array.from(m.kinds)).toEqual([MoveKind.Rapid, MoveKind.Plunge, MoveKind.Feed]);
    close(last(m), [3, 1, -1]);
  });

  test('[P4] an inline (LINK) comment marks feed lines and arcs as non-cutting links; rapids stay rapids', () => {
    const m = buildModel('G0 X0 Y0 Z5\nG1 Z-1 F50\nG1 X5 Y0 F1600 (LINK)\nG3 X0 Y5 I-5 J0 (link)\nG0 Z5 (LINK)\nG1 X1\n', origin());
    const kinds = m.moves.map(mv => mv.kind);
    expect(kinds).toEqual([MoveKind.Rapid, MoveKind.Plunge, MoveKind.Link, MoveKind.Link, MoveKind.Rapid, MoveKind.Feed]);
    expect(m.moves[3].arc).toBeDefined();
    close(last(m), [1, 5, 5]);
  });

  test('relative and inch moves', () => {
    close(last(buildModel('G91 G1 X1\nX1\n', origin())), [2, 0, 0]);
    close(last(buildModel('G20 G1 X1\n', origin())), [25.4, 0, 0]);
  });

  test('XY arc with I/J keeps exact geometry for the simulation', () => {
    const m = buildModel('G0 X10 Y0\nG3 X-10 Y0 I-10 J0\n', origin());
    const arc = m.moves[1].arc!;
    expect(arc.r).toBeCloseTo(10);
    expect(arc.sweep).toBeCloseTo(Math.PI);
    const ys = points(m).map(p => p[1]);
    expect(Math.max(...ys)).toBeCloseTo(10, 1);  // CCW from +X to -X passes through +Y
  });

  test('R arcs: positive R takes the short arc, negative R the long one', () => {
    const short = buildModel('G2 X10 Y0 R5\n', origin());
    expect(Math.max(...points(short).map(p => p[1]))).toBeCloseTo(5, 1);  // CW semicircle above
    const long = buildModel('G2 X6 Y0 R-5\n', origin());
    expect(Math.abs(long.moves[0].arc!.sweep)).toBeGreaterThan(Math.PI);
  });

  test('G18 arcs are drawn in the XZ plane', () => {
    const m = buildModel('G18 G2 X10 Z0 I5 K0\n', origin());
    const p = points(m);
    expect(Math.max(...p.map(q => Math.abs(q[1])))).toBeLessThan(1e-6);
    expect(Math.max(...p.map(q => Math.abs(q[2])))).toBeCloseTo(5, 1);
    close(last(m), [10, 0, 0]);
    expect(m.moves[0].arc).toBeUndefined();  // the simulation gets chords
  });

  test('G19 arcs are drawn in the YZ plane', () => {
    const m = buildModel('G19 G3 Y10 Z0 J5 K0\n', origin());
    const p = points(m);
    expect(Math.max(...p.map(q => Math.abs(q[0])))).toBeLessThan(1e-6);
    expect(Math.max(...p.map(q => Math.abs(q[2])))).toBeCloseTo(5, 1);
  });

  test('tool diameter from comments', () => {
    expect(diameterFromDescription('1/4 end mill')).toBeCloseTo(6.35);
    expect(diameterFromDescription('6mm flat endmill')).toBeCloseTo(6);
    expect(diameterFromDescription('0.125" ball mill')).toBeCloseTo(3.175);
    expect(diameterFromDescription('1-1/2 inch cutter')).toBeCloseTo(38.1);

    const described = buildModel('(1/4 end mill)\nG1 Z-1\n', origin());
    expect(described.moves[0].toolDiameter).toBeCloseTo(6.35);

    const explicit = buildModel('(TOOL T1 D=3.175)\n(1/4 end mill)\nG1 Z-1\n', origin());
    expect(explicit.moves[0].toolDiameter).toBeCloseTo(3.175);

    const none = buildModel('G1 Z-1\n', origin(), {defaultToolDiameter: 2});
    expect(none.moves[0].toolDiameter).toBe(2);
    expect(none.warnings.length).toBe(1);

    const override = buildModel('(TOOL T1 D=3.175)\nG1 Z-1\n', origin(), {toolDiameterOverride: 8});
    expect(override.moves[0].toolDiameter).toBe(8);
  });

  test('[R48] older GRBL-Post tool lines: type, corner radius, flute length, shank diameter, angle', () => {
    const tool = (lines: string) => buildModel(`(TOOL T3 D=6)\n${lines}G1 Z-1\n`, origin()).tools[0];
    const end = tool('(TOOL_CR=0)\n(TOOL_FL=19.)\n(TOOL_TYPE=201.)\n(TOOL_SHAPE=ENDMILL)\n(TOOL_ANGLE=0.)\n');
    expect(end).toMatchObject({diameter: 6, shape: 'flat', cornerRadius: 0, fluteLength: 19, number: 3, kind: 'FLAT'});
    expect(tool('(TOOL_TYPE=202.)\n')).toMatchObject({shape: 'ball', cornerRadius: 3, kind: 'BALL'});
    expect(tool('(TOOL_CR=1)\n(TOOL_TYPE=203.)\n')).toMatchObject({shape: 'bull', cornerRadius: 1});
    expect(tool('(TOOL_CR=1)\n(TOOL_TYPE=201.)\n')).toMatchObject({shape: 'bull', cornerRadius: 1});  // end mill with a radius
    expect(tool('(TOOL_CR=3)\n')).toMatchObject({shape: 'ball', cornerRadius: 3});
    expect(tool('(TOOL_TYPE=204.)\n(TOOL_ANGLE=0.)\n')).toMatchObject({shape: 'v', angle: 118, kind: 'DRILL'});
    expect(tool('(TOOL_TYPE=210.)\n(TOOL_ANGLE=82.)\n')).toMatchObject({shape: 'v', angle: 82});
    expect(tool('(TOOL_SHAPE=BALLNOSE)\n')).toMatchObject({shape: 'ball', kind: 'BALL'});  // name without the code
    expect(tool('(TOOL_TYPE=214.)\n')).toMatchObject({shape: 'flat', kind: 'WOODRUFF'});
    expect(tool('(TOOL_SHAPE=KEYWAY)\n')).toMatchObject({kind: 'WOODRUFF'});
    // inch files: lengths in inches
    const inch = buildModel('G20\n(TOOL T1 D=0.25)\n(TOOL_CR=0.05)\n(TOOL_FL=0.75)\nG1 Z-0.1\n', origin()).tools[0];
    expect(inch.cornerRadius).toBeCloseTo(1.27);
    expect(inch.fluteLength).toBeCloseTo(19.05);
    // [R48] shank diameter: TOOL_SD, in active units; 0 means none (the cutting diameter)
    expect(tool('(TOOL_FL=3.)\n(TOOL_SD=4.)\n')).toMatchObject({fluteLength: 3, shankDiameter: 4});
    expect(tool('(TOOL_SD=0)\n').shankDiameter).toBeUndefined();
    const inchShank = buildModel('G20\n(TOOL T1 D=0.75)\n(TOOL_SD=0.25)\nG1 Z-0.1\n', origin()).tools[0];
    expect(inchShank.shankDiameter).toBeCloseTo(6.35);
    // TOOL_xx lines without a (TOOL ...) comment are ignored
    expect(buildModel('(TOOL_TYPE=202.)\nG1 Z-1\n', origin()).tools[0].shape).toBe('flat');
  });

  test('[E33] [R48] the standard tool line: TYPE, D, CR, FL, SD, ANGLE and TAPER in one comment', () => {
    const tool = (line: string, units = 'G21') => buildModel(`${units}\n${line}\nG1 Z-0.1\n`, origin()).tools[0];
    expect(tool('(TOOL T1 TYPE=FLAT D=6.35 CR=0 FL=19. SD=6.35)')).toMatchObject(
        {diameter: 6.35, shape: 'flat', kind: 'FLAT', cornerRadius: 0, fluteLength: 19, shankDiameter: 6.35, number: 1});
    expect(tool('(TOOL T2 TYPE=WOODRUFF D=20. CR=0 FL=3. SD=8.)')).toMatchObject(
        {diameter: 20, shape: 'flat', kind: 'WOODRUFF', fluteLength: 3, shankDiameter: 8});
    expect(tool('(TOOL T3 TYPE=DRILL D=5. CR=0 FL=40. SD=5. ANGLE=135.)')).toMatchObject({shape: 'v', angle: 135, kind: 'DRILL'});
    expect(tool('(TOOL T3 TYPE=DRILL D=5. CR=0 FL=40. SD=5. ANGLE=0.)')).toMatchObject({shape: 'v', angle: 118});
    expect(tool('(TOOL T3 TYPE=COUNTER D=10.)')).toMatchObject({shape: 'v', angle: 90, kind: 'COUNTER'});
    expect(tool('(TOOL T3 TYPE=COUNTERSINK D=10.)')).toMatchObject({kind: 'COUNTER'});  // older name
    expect(tool('(TOOL T4 TYPE=BULL D=6. CR=1.)')).toMatchObject({shape: 'bull', cornerRadius: 1});
    expect(tool('(TOOL T4 TYPE=FLAT D=6. CR=1.)')).toMatchObject({shape: 'bull', cornerRadius: 1, kind: 'FLAT'});
    expect(tool('(TOOL T5 TYPE=TAPER_BALL D=1. CR=0.5 FL=20. SD=6. TAPER=1.5)')).toMatchObject(
        {shape: 'ball', kind: 'TAPER_BALL', taper: 1.5, diameter: 1});
    expect(tool('(TOOL T5 TYPE=FLAT D=6. TAPER=1.5)').taper).toBeUndefined();  // only tapered types have a taper
    // older forms: TYPE=BALL|V, a CAMWorks code as TYPE, no TYPE at all
    expect(tool('(TOOL T6 D=6 TYPE=V ANGLE=60)')).toMatchObject({shape: 'v', angle: 60});
    expect(tool('(TOOL T6 D=6 TYPE=202.)')).toMatchObject({shape: 'ball', kind: 'BALL'});
    expect(tool('(TOOL T6 D=6 CR=0 FL=10.)')).toMatchObject({shape: 'flat', kind: undefined, fluteLength: 10});
    // inch files: lengths in inches, angles in degrees
    const inch = tool('(TOOL T7 TYPE=WOODRUFF D=0.75 CR=0 FL=0.125 SD=0.25)', 'G20');
    expect(inch.diameter).toBeCloseTo(19.05);
    expect(inch.fluteLength).toBeCloseTo(3.175);
    expect(inch.shankDiameter).toBeCloseTo(6.35);
    expect(tool('(TOOL T7 TYPE=TAPER_FLAT D=0.125 TAPER=2.)', 'G20').taper).toBe(2);
  });

  test('progress offsets point at the end of the source line', () => {
    const text = 'G0 X1\nG1 X2\n';
    const m = buildModel(text, origin());
    expect(Array.from(m.offsets)).toEqual([5, 11]);
  });
});

describe('default stock', () => {
  test('from a STOCK comment, centred on the origin when the cuts are centred', () => {
    const m = buildModel('(STOCK L=100 W=80 H=20)\n(TOOL T1 D=6)\nG0 X-10 Y-10\nG1 Z-2\nX10 Y10\n', origin());
    expect(defaultStock(m)).toEqual({x0: -50, y0: -40, x1: 50, y1: 40, top: 0, bottom: -20});
  });

  test('from a STOCK comment, with the origin at the lower left corner', () => {
    const m = buildModel('(STOCK L=100 W=80 H=20)\n(TOOL T1 D=6)\nG0 X60 Y50\nG1 Z-2\nX70\n', origin());
    expect(defaultStock(m)).toEqual({x0: 0, y0: 0, x1: 100, y1: 80, top: 0, bottom: -20});
  });

  test('without a STOCK comment: the cut area plus a margin', () => {
    const m = buildModel('(TOOL T1 D=6)\nG0 X20 Y20\nG1 Z-2\nX40\n', origin());
    const s = defaultStock(m);
    expect(s.x0).toBeLessThan(17);
    expect(s.x1).toBeGreaterThan(43);
    expect(s.bottom).toBeLessThan(-2);
  });
});

describe('stock guess', () => {
  test('raster from the origin: origin at the lower left, stock ends where the tool does', () => {
    // inches, tool centre from 0 to 4.999" x 0 to 2.999", like a relief from Vectric
    let g = 'G20\nG0 X0.001 Y0.001 Z0.05\nG1 Z-0.01\n';
    for (let y = 0; y <= 3; y += 0.5) {
      g += `X4.999 Y${y.toFixed(3)}\nX0.001\n`;
    }
    g += 'X0.001 Y2.999\n';
    const s = guessStock(buildModel(g, origin()));
    expect(s.x0).toBe(0);
    expect(s.y0).toBe(0);
    expect(s.x1).toBeCloseTo(127, 5);   // snapped to 5"
    expect(s.y1).toBeCloseTo(76.2, 5);  // 3"
    expect(s.bottom).toBeCloseTo(-2 * 25.4 / 8, 5);  // depth + 3 mm, rounded up to 1/8"
  });

  test('cuts symmetric around the origin: centred stock', () => {
    const s = guessStock(buildModel('(TOOL T1 D=6)\nG0 X-20 Y-10\nG1 Z-2\nX20\nY10\nX-20\nY-10\n', origin()));
    expect(s.x0).toBeCloseTo(-s.x1, 5);
    expect(s.y0).toBeCloseTo(-s.y1, 5);
    expect(s.x1).toBeGreaterThan(23);
  });

  test('cylinder from a box size: inscribed in the box', () => {
    // STOCK comment, cuts centred: the box is centred, the cylinder too
    const m = buildModel('(STOCK L=80 W=60 H=20)\n(TOOL T1 D=6)\nG0 X-20 Y0\nG1 Z-2\nG2 X-20 Y0 I20 J0\n', origin());
    expect(resolveStock(m, {shape: 'cylinder', origin: 'auto'}))
        .toEqual({x0: -30, y0: -30, x1: 30, y1: 30, top: 0, bottom: -20, round: true});
    // a box with the origin at its lower left, sized in the settings
    expect(resolveStock(m, {shape: 'cylinder', length: 50, width: 70, origin: 'lower-left'}))
        .toEqual({x0: 0, y0: 10, x1: 50, y1: 60, top: 0, bottom: -20, round: true});
    // a diameter in the settings wins
    expect(resolveStock(m, {shape: 'cylinder', diameter: 40, origin: 'auto'}).x1).toBeCloseTo(20);
  });

  test('box from a cylinder diameter: the box around the cylinder', () => {
    const m = buildModel('(STOCK L=80 W=60 H=20)\n(TOOL T1 D=6)\nG0 X-20 Y0\nG1 Z-2\nG2 X-20 Y0 I20 J0\n', origin());
    expect(resolveStock(m, {shape: 'box', diameter: 50, origin: 'auto'}))
        .toEqual({x0: -25, y0: -25, x1: 25, y1: 25, top: 0, bottom: -20});
    // a box size typed in the settings wins over the diameter
    expect(resolveStock(m, {shape: 'box', diameter: 50, length: 90, width: 70, origin: 'center'}).x1).toBeCloseTo(45);
  });

  test('tube: the cylinder with a hole', () => {
    const m = buildModel('(STOCK L=80 W=60 H=20)\n(TOOL T1 D=6)\nG0 X-20 Y0\nG1 Z-2\nG2 X-20 Y0 I20 J0\n', origin());
    expect(resolveStock(m, {shape: 'tube', origin: 'auto'}))
        .toEqual({x0: -30, y0: -30, x1: 30, y1: 30, top: 0, bottom: -20, round: true, inner: 30});  // ID: half the OD
    expect(resolveStock(m, {shape: 'tube', diameter: 50, innerDiameter: 40, origin: 'auto'}))
        .toMatchObject({x1: 25, inner: 40});
    expect(resolveStock(m, {shape: 'tube', diameter: 50, innerDiameter: 60, origin: 'auto'}).inner).toBeLessThan(50);
    expect(stockVolume(resolveStock(m, {shape: 'tube', diameter: 50, innerDiameter: 40, origin: 'auto'})))
        .toBeCloseTo(Math.PI * (2500 - 1600) / 4 * 20);

    // (STOCK ... SHAPE=TUBE ID=...) auto-selects tube stock and inner diameter
    const mt = buildModel('(STOCK L=84.800 W=84.800 H=27.000 SHAPE=TUBE ID=69.800)\n(TOOL T1 D=6)\nG0 X-35 Y0\nG1 Z-2\nG2 X-35 Y0 I35 J0\n', origin());
    expect(mt.stock).toEqual({length: 84.8, width: 84.8, height: 27, shape: 'tube', innerDiameter: 69.8});
    expect(resolveStock(mt, {shape: 'auto', origin: 'auto'}))
        .toEqual({x0: -42.4, y0: -42.4, x1: 42.4, y1: 42.4, top: 0, bottom: -27, round: true, inner: 69.8});
  });

  test('settings: box with an origin, cylinder', () => {
    const m = buildModel('(TOOL T1 D=6)\nG0 X-20 Y0\nG1 Z-2\nG2 X-20 Y0 I20 J0\n', origin());
    expect(resolveStock(m, {shape: 'box', length: 100, width: 50, height: 10, origin: 'lower-left'}))
        .toEqual({x0: 0, y0: 0, x1: 100, y1: 50, top: 0, bottom: -10});
    const c = resolveStock(m, {shape: 'cylinder', origin: 'auto'});
    expect(c.round).toBe(true);
    expect(c.x0).toBeCloseTo(-c.x1, 5);       // axis at the origin
    expect(c.x1 - c.x0).toBeGreaterThan(46);  // covers the 20 mm circle plus the tool
    expect(c.x1 - c.x0).toBeLessThan(52);
    const d = resolveStock(m, {shape: 'cylinder', diameter: 60, height: 5, origin: 'auto'});
    expect(d).toMatchObject({x0: -30, x1: 30, bottom: -5, round: true});
  });
});

describe('typed lengths', () => {
  test('mm by default, units and fractions converted', () => {
    expect(parseLength('15')).toBe(15);
    expect(parseLength(' 15mm ')).toBe(15);
    expect(parseLength('15 mm')).toBe(15);
    expect(parseLength('1.5cm')).toBeCloseTo(15);
    expect(parseLength('3"')).toBeCloseTo(76.2);
    expect(parseLength('3 in')).toBeCloseTo(76.2);
    expect(parseLength('.5in')).toBeCloseTo(12.7);
    expect(parseLength('1/2"')).toBeCloseTo(12.7);
    expect(parseLength('1 1/2"')).toBeCloseTo(38.1);
    expect(parseLength('1-1/2in')).toBeCloseTo(38.1);
    expect(parseLength('2 inches')).toBeCloseTo(50.8);
  });

  test('blank or invalid', () => {
    expect(parseLength('')).toBeUndefined();
    expect(parseLength('abc')).toBeUndefined();
    expect(parseLength('3ft')).toBeUndefined();
    expect(parseLength('0')).toBeUndefined();
    expect(parseLength('-5')).toBeUndefined();
  });
});

describe('operation boundaries [R154]', () => {
  test('[E85] [R154] parses explicit (OP ...) and (begin operation: ...) on the same tool', () => {
    const gcode = [
      '(TOOL T1 TYPE=FLAT D=6)',
      'G21 G90',
      '(OP Rough)',
      'G0 Z5',
      'G1 Z-2 F200',
      'G1 X20 F600',
      'G0 Z5',
      '(OP Finish)',
      'G0 X0 Y5',
      'G1 Z-2.5 F200',
      'G1 X20 F400',
      'G0 Z5',
      'M30',
    ].join('\n');
    const m = buildModel(gcode, new Coordinate(0, 0, 0));
    expect(m.operations).toHaveLength(2);
    expect(m.operations[0]).toMatchObject({index: 0, name: 'Rough', startMove: 0});
    expect(m.operations[1]).toMatchObject({index: 1, name: 'Finish', startMove: m.operations[0].endMove, endMove: m.moves.length});
    expect(m.operations[0].endTimeSec).toBeGreaterThan(0);
    expect(m.operations[1].startTimeSec).toBeCloseTo(m.operations[0].endTimeSec, 6);
    expect(m.operations[1].endTimeSec).toBeGreaterThan(m.operations[1].startTimeSec);

    const beginOp = buildModel([
      '(TOOL T1 TYPE=FLAT D=6)',
      '(begin operation: Pocket)',
      'G1 Z-2 F200',
      'G1 X10 F500',
      '(finish operation: Pocket)',
      '(begin operation: Contour)',
      'G1 X20 F500',
      'M30',
    ].join('\n'), new Coordinate(0, 0, 0));
    expect(beginOp.operations.map(o => o.name)).toEqual(['Pocket', 'Contour']);
    expect(beginOp.operations[0].endMove).toBe(beginOp.operations[1].startMove);
    expect(beginOp.operations[1].endMove).toBe(beginOp.moves.length);
  });

  test('[E86] [R154] splits multi-tool programs on T<n> M6 and mid-program (TOOL ...) comments', () => {
    const m6Prog = buildModel([
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-2 F200',
      'G1 X10 F400',
      'G0 Z5',
      'T2 M6',
      'G0 X20 Y0 Z5',
      'G1 Z-1 F200',
      'G1 X30 F400',
      'M30',
    ].join('\n'), new Coordinate(0, 0, 0));
    expect(m6Prog.operations.map(o => o.name)).toEqual(['T1', 'T2']);
    expect(m6Prog.operations[0].startMove).toBe(0);
    expect(m6Prog.operations[1].startMove).toBe(m6Prog.operations[0].endMove);
    expect(m6Prog.operations[1].endMove).toBe(m6Prog.moves.length);

    // TouchNC CAM assembled multi-op (same tool + tool change + metadata comments)
    const camProg = buildModel([
      '(STOCK L=20 W=20 H=10)',
      'G0 G54 G17 G21 G40 G90 G94',
      '(Machine: TouchNC FluidNC)',
      '(T1=6mm flat 3FL)',
      '(Fixture: G54)',
      '(6mm flat 3FL)',
      '(TOOL T1 TYPE=FLAT D=6.000 FL=15.000)',
      'G90 G0 Z25.000',
      'M9',
      'M5',
      'T1 M6',
      'G90 G54',
      'M3 S12000',
      'G4 P3',
      '(Pocket)',
      'G0 Z5.000',
      'G1 Z-2.000 F100',
      'G1 X5.000 F800',
      'G0 Z5.000',
      '(Outline)',
      'G0 X8.000 Y0.000',
      'G1 Z-3.000 F100',
      'G1 Y5.000 F600',
      'G0 Z5.000',
      '(12mm 90deg chamfer)',
      '(TOOL T2 TYPE=CHAMFER D=12.000 ANGLE=90.00)',
      'G90 G0 Z25.000',
      'M9',
      'M5',
      'T2 M6',
      'G90 G54',
      'M3 S9000',
      'G4 P3',
      '(Chamfer)',
      'G0 X1.000 Y1.000',
      'G1 Z-1.100 F100',
      'G1 X3.000 F300',
      'G0 Z5.000',
      'G90 G0 Z25.000',
      'M30',
    ].join('\n'), new Coordinate(0, 0, 0));
    expect(camProg.operations.map(o => o.name)).toEqual(['Pocket', 'Outline', 'Chamfer']);
    expect(camProg.operations[0].tool?.number).toBe(1);
    expect(camProg.operations[1].tool?.number).toBe(1);
    expect(camProg.operations[2].tool?.number).toBe(2);
    expect(camProg.operations[0].startMove).toBe(0);
    expect(camProg.operations[2].endMove).toBe(camProg.moves.length);
  });

  test('[R154] falls back to a single operation when no boundaries exist', () => {
    const m = buildModel('G21 G90\nG0 X0 Y0 Z5\nG1 Z-2 F200\nG1 X10 F400\n(End of Tape)\nM30\n', new Coordinate(0, 0, 0));
    expect(m.operations).toHaveLength(1);
    expect(m.operations[0]).toMatchObject({index: 0, name: 'Program', startMove: 0, endMove: m.moves.length});
  });

  test('[E212] [R260] parses SO= and HOLDER= from (TOOL ...) comments in G21/G20 and resolves fallback for external files', () => {
    const mm = buildModel(
        'G21\n(TOOL T1 TYPE=FLAT D=6.350 FL=19.000 SD=6.350 SO=25.000 HOLDER=28-28x18:nut,32-32x25:steel)\nG1 Z-1 F100\n',
        origin(),
    );
    expect(mm.tools[0].stickout).toBeCloseTo(25, 3);
    expect(mm.tools[0].holder).toEqual([
      {bottomDiameterMm: 28, topDiameterMm: 28, heightMm: 18, finish: 'nut'},
      {bottomDiameterMm: 32, topDiameterMm: 32, heightMm: 25, finish: 'steel'},
    ]);

    // Inch mode (G20) scales SO and HOLDER dimensions to mm
    const inch = buildModel(
        'G20\n(TOOL T2 TYPE=FLAT D=0.25 SO=1.0 HOLDER=1-1x0.5:nut)\nG1 Z-0.1 F10\n',
        origin(),
    );
    expect(inch.tools[0].stickout).toBeCloseTo(25.4, 3);
    expect(inch.tools[0].holder).toEqual([
      {bottomDiameterMm: 25.4, topDiameterMm: 25.4, heightMm: 12.7, finish: 'nut'},
    ]);

    // External file without HOLDER=/SO= falls back to provided tool-table lookup
    const ext = buildModel('G21\n(TOOL T3 TYPE=FLAT D=6)\nG1 Z-1 F100\n', origin());
    expect(ext.tools[0].holder).toBeUndefined();
    const fallback = (n: number) => n == 3 ? {
      stickoutMm: 30,
      holderName: 'ER16',
      segments: [{bottomDiameterMm: 28, topDiameterMm: 28, heightMm: 18, finish: 'nut' as const}],
    } : undefined;
    expect(resolveToolHolder(ext.tools[0], fallback)).toMatchObject({
      stickoutMm: 30,
      holderName: 'ER16',
      segments: [{bottomDiameterMm: 28, topDiameterMm: 28, heightMm: 18, finish: 'nut'}],
    });
    // Comment holder takes precedence over fallback
    expect(resolveToolHolder(mm.tools[0], fallback)).toMatchObject({
      stickoutMm: 25,
      segments: mm.tools[0].holder,
    });
  });
});

describe('[R280] workholding fixture comments', () => {
  // what CAM posts for a Kurt 4" vise on the ±Y sides of an 80 x 30 x 20 block ([E240], [E242])
  const KURT = [
    '(STOCK L=80.000 W=30.000 H=20.000 X=-40.000 Y=-15.000 Z=-20.000)',
    '(FIXTURE VISE Z=-20.000 H=10.000 PRESET=KURT-4)',
    '(FIXTURE JAW X=0.000 Y=-15.000 A=270.000 W=101.600 T=15.880)',
    '(FIXTURE JAW X=0.000 Y=15.000 A=90.000 W=101.600 T=15.880)',
  ];
  const BODY = [
    'G0 G54 G17 G21 G40 G90 G94', '(6mm flat)', '(TOOL T1 TYPE=FLAT D=6.000)', 'T1 M6', 'M3 S12000',
    '(OP Outline)', 'G0 X-50 Y-20 Z5', 'G1 Z-4 F300', 'X50', 'G0 Z5', 'M30',
  ];
  const parse = (lines: string[]) => buildModel(lines.join('\n') + '\n', origin());

  test('[E242] [R280] a Kurt vise and its two jaws, in work coordinates', () => {
    const m = parse([...KURT, ...BODY]);
    expect(m.fixture).toEqual({
      kind: 'vise', preset: 'kurt-4', bottomZ: -20, jawHeightMm: 10,
      jaws: [
        {point: [0, -15], normal: [0, -1], widthMm: 101.6, thicknessMm: 15.88},
        {point: [0, 15], normal: [0, 1], widthMm: 101.6, thicknessMm: 15.88},
      ],
    });
    expect(m.operations.map(o => o.name)).toEqual(parse(BODY).operations.map(o => o.name));
  });

  test('[E242] [R280] a chuck in a G20 program: lengths in inches, angles in degrees', () => {
    const m = parse([
      'G20', '(FIXTURE CHUCK X=0 Y=0 D=4 Z=-1 H=0.25)', '(FIXTURE JAW X=0.5 Y=0 A=0 W=0.5 T=1)',
      '(FIXTURE JAW X=-0.25 Y=0.433 A=120 W=0.5 T=1)', '(FIXTURE JAW X=-0.25 Y=-0.433 A=240 W=0.5 T=1)', 'G0 X0 Y0',
    ]);
    const f = m.fixture!;
    expect(f.kind).toBe('chuck');
    expect(f.chuck).toEqual({center: [0, 0], diameterMm: 101.6});
    expect(f.bottomZ).toBeCloseTo(-25.4, 6);
    expect(f.jawHeightMm).toBeCloseTo(6.35, 6);
    expect(f.jaws).toHaveLength(3);
    close(f.jaws[1].point, [-6.35, 10.998]);
    close(f.jaws[1].normal, [-0.5, Math.sqrt(3) / 2], 1e-9);
    expect(f.jaws[2].thicknessMm).toBeCloseTo(25.4, 6);
  });

  test('[R280] [R282] a library vise body and chuck extras are read in active units; a STYLE without every body key draws no body', () => {
    const jaws = ['(FIXTURE JAW X=0 Y=-15 A=270 W=101.6 T=15.88)', '(FIXTURE JAW X=0 Y=15 A=90 W=101.6 T=15.88)'];
    const vise = parse(['(FIXTURE VISE Z=-20 H=10 STYLE=PLAIN JH=31.75 BH=73 HD=38 BW=109.6 FW=135.904 FH=8.25)', ...jaws, 'G0 X0']).fixture!;
    expect(vise).toMatchObject({kind: 'vise', vise: {style: 'plain', plateHeightMm: 31.75, bodyHeightMm: 73, housingDepthMm: 38, bodyWidthMm: 109.6, baseWidthMm: 135.904, baseHeightMm: 8.25}});
    expect(vise.preset).toBeUndefined();
    const partial = parse(['(FIXTURE VISE Z=-20 H=10 STYLE=KURT JH=31.75 BH=73)', ...jaws, 'G0 X0']).fixture!;
    expect(partial.vise).toBeUndefined();
    const chuck = parse(['G20', '(FIXTURE CHUCK X=0 Y=0 D=4 Z=-1 H=0.25 BH=2 JZ=-1.5 STEPS=3)', '(FIXTURE JAW X=0.5 Y=0 A=0 W=0.5 T=1)',
      '(FIXTURE JAW X=-0.25 Y=0.433 A=120 W=0.5 T=1)', 'G0 X0']).fixture!;
    expect(chuck.chuck).toMatchObject({diameterMm: 101.6, jawSteps: 3});
    expect(chuck.chuck!.bodyHeightMm).toBeCloseTo(50.8, 6);
    expect(chuck.chuck!.faceZ).toBeCloseTo(-38.1, 6);
  });

  test('[E243] [R280] [R154] fixture comments are never operation names', () => {
    const cut = ['G0 X0 Y0 Z5', 'G1 Z-1 F100', 'X10', 'M30'];
    expect(parse(['(FIXTURE VISE Z=-10 H=5)', ...cut]).operations.map(o => o.name)).toEqual(['Program']);
    // a label that only starts like one stays an operation name
    expect(parse(['(Fixture vise setup)', ...cut]).operations.map(o => o.name)).toEqual(['Fixture vise setup']);
    expect(parse(['(Fixture vise setup)', ...cut]).fixture).toBeUndefined();
  });

  test('[E243] [R280] files without a complete fixture parse as before', () => {
    const plain = parse(BODY);
    const variants: string[][] = [
      [],
      [KURT[1], KURT[2]],  // a vise with one jaw
      [KURT[1], KURT[2], KURT[3].replace(' T=15.880', '')],  // a jaw without its thickness
      [KURT[2], KURT[3]],  // jaws without a VISE line
      [KURT[1].replace('H=10.000', 'H=0'), KURT[2], KURT[3]],  // no jaw height
      ['(FIXTURE CHUCK X=0 Y=0 Z=-20 H=8)', KURT[2], KURT[3]],  // a chuck without its diameter
      ['(FIXTURE CHUCK X=0 Y=0 D=100 Z=-20 H=8)', KURT[2]],  // a chuck with one jaw
    ];
    for (const extra of variants) {
      const m = parse([...extra, ...BODY]);
      expect(m.fixture).toBeUndefined();
      expect(points(m)).toEqual(points(plain));
      expect(m.operations.map(o => o.name)).toEqual(plain.operations.map(o => o.name));
      expect(m.tools).toEqual(plain.tools);
    }
    // only the last VISE or CHUCK line counts
    const twice = parse(['(FIXTURE CHUCK X=0 Y=0 D=100 Z=-20 H=8)', ...KURT.slice(1), ...BODY]);
    expect(twice.fixture?.kind).toBe('vise');
  });

  test('[E245] [R48] [R54] the STOCK comment\'s lowest corner places the stock exactly, its top may be above Z0', () => {
    const cut = '(TOOL T1 D=6)\nG0 X-20 Y0 Z5\nG1 Z-2 F100\nX20\n';
    const m = buildModel('(STOCK L=80 W=30 H=20 X=-30 Y=-10 Z=-18)\n' + cut, origin());
    expect(m.stock).toEqual({length: 80, width: 30, height: 20, min: [-30, -10, -18]});
    expect(resolveStock(m, {shape: 'auto', origin: 'auto'})).toEqual({x0: -30, y0: -10, x1: 50, y1: 20, top: 2, bottom: -18});
    // a typed thickness keeps the top; a typed origin places X and Y, the top stays
    expect(resolveStock(m, {shape: 'auto', origin: 'auto', height: 10})).toEqual({x0: -30, y0: -10, x1: 50, y1: 20, top: 2, bottom: -8});
    expect(resolveStock(m, {shape: 'box', origin: 'center'})).toEqual({x0: -40, y0: -15, x1: 40, y1: 15, top: 2, bottom: -18});
    // round stock: the cylinder inscribed in the placed box
    const c = buildModel('(STOCK L=40 W=40 H=10 SHAPE=CYLINDER X=0 Y=0 Z=0)\n(TOOL T1 D=6)\nG0 X20 Y20 Z15\nG1 Z8 F100\nX25\n', origin());
    expect(resolveStock(c, {shape: 'auto', origin: 'auto'})).toEqual({x0: 0, y0: 0, x1: 40, y1: 40, top: 10, bottom: 0, round: true});
    // without the whole corner: around the cuts with the top at Z0, as before
    const partial = buildModel('(STOCK L=80 W=30 H=20 X=-30)\n' + cut, origin());
    expect(partial.stock).toEqual({length: 80, width: 30, height: 20});
    expect(resolveStock(partial, {shape: 'auto', origin: 'auto'})).toEqual({x0: -40, y0: -15, x1: 40, y1: 15, top: 0, bottom: -20});
  });
});
