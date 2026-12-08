import {Toolpath} from './toolpath';
import {Modal2} from './types';
import {Coordinate} from '../events/eventbus';
import {buildModel} from './gcodeModel';

interface LineCall {
  motion: string
  plane: string
  start: Coordinate
  end: Coordinate
}

interface ArcCall extends LineCall {
  center: Coordinate
  rotations: number
}

/** A Toolpath whose callbacks record every line and arc (with a snapshot of the modal state). */
function recorder(start = new Coordinate(0, 0, 0), modal = new Modal2()) {
  const lines: LineCall[] = [];
  const arcs: ArcCall[] = [];
  const tp = new Toolpath(start, modal,
      (m, s, e) => lines.push({motion: m.motion, plane: m.plane, start: s, end: e}),
      (m, s, e, c, r) => arcs.push({motion: m.motion, plane: m.plane, start: s, end: e, center: c, rotations: r}));
  const run = (gcode: string) => tp.loadFromLinesSync(gcode.split('\n'));
  return {tp, lines, arcs, run};
}

function xyz(c: Coordinate): number[] {
  return [c.x, c.y, c.z];
}

function close(a: number[], b: number[], eps = 1e-6) {
  expect(a.length).toBe(b.length);
  a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(eps));
}

let logSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;
beforeEach(() => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe('Toolpath construction', () => {
  test('starts at the given position and copies the modal state', () => {
    const modal = new Modal2();
    const start = new Coordinate(1, 2, 3);
    const {tp} = recorder(start, modal);
    expect(xyz(tp.position)).toEqual([1, 2, 3]);
    expect(tp.position).not.toBe(start);
    tp.handlers.G91();
    expect(tp.modal.distance).toBe('G91');
    expect(modal.distance).toBe('G90');
  });

  test('loadFromLinesSync skips blank lines and reports the time', () => {
    const {tp, lines} = recorder();
    tp.loadFromLinesSync(['', '   ', '  G1 X1  ', '\t']);
    expect(lines).toHaveLength(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Rendered file in .*sec$/));
  });
});

describe('linear moves', () => {
  test('G0 and G1 emit lines with the motion mode and move the position', () => {
    const {tp, lines, run} = recorder();
    run('G0 X10 Y5\nG1 Z-2\nX12');
    expect(lines.map(l => l.motion)).toEqual(['G0', 'G1', 'G1']);
    close(xyz(lines[0].start), [0, 0, 0]);
    close(xyz(lines[0].end), [10, 5, 0]);
    close(xyz(lines[1].end), [10, 5, -2]);
    close(xyz(lines[2].start), [10, 5, -2]);
    close(xyz(lines[2].end), [12, 5, -2]);
    close(xyz(tp.position), [12, 5, -2]);
  });

  test('G91 incremental and G90 absolute distance', () => {
    const {tp, lines, run} = recorder(new Coordinate(1, 1, 1));
    run('G91 G1 X2 Y-1\nZ-3\nG90 X0');
    close(xyz(lines[0].end), [3, 0, 1]);
    close(xyz(lines[1].end), [3, 0, -2]);
    close(xyz(lines[2].end), [0, 0, -2]);
    expect(tp.modal.distance).toBe('G90');
  });

  test('G20 converts inches to mm, G21 back to mm', () => {
    const {tp, lines, run} = recorder();
    run('G20\nG0 X1 Y-0.5 Z2\nG91 X1\nG21 G90 X3');
    close(xyz(lines[0].end), [25.4, -12.7, 50.8]);
    close(xyz(lines[1].end), [50.8, -12.7, 50.8]);
    close(xyz(lines[2].end), [3, -12.7, 50.8]);
    expect(tp.modal.units).toBe('G21');
  });

  test('a rotary-only move keeps X/Y/Z', () => {
    const {lines, run} = recorder(new Coordinate(4, 5, 6));
    run('G1 A90');
    expect(lines).toHaveLength(1);
    close(xyz(lines[0].end), [4, 5, 6]);
  });
});

describe('translate helpers', () => {
  test('undefined and NaN keep the current position', () => {
    const {tp} = recorder(new Coordinate(7, 8, 9));
    expect(tp.translatePosition(5, undefined as any, false)).toBe(5);
    expect(tp.translatePosition(5, NaN, false)).toBe(5);
    expect(tp.translatePosition(5, 2, true)).toBe(7);
    expect(tp.translatePosition(5, 2, false)).toBe(2);
    expect(tp.translateX(1, true)).toBe(8);
    expect(tp.translateY(1, false)).toBe(1);
    expect(tp.translateZ(undefined as any, false)).toBe(9);
  });

  test('translateR: NaN gives 0, inches are converted', () => {
    const {tp} = recorder();
    expect(tp.translateR(NaN)).toBe(0);
    expect(tp.translateR('abc' as any)).toBe(0);
    expect(tp.translateR(2)).toBe(2);
    tp.handlers.G20(undefined);
    expect(tp.translateR(2)).toBeCloseTo(50.8);
    expect(tp.translateI(1)).toBeCloseTo(25.4);
    expect(tp.translateJ(-1)).toBeCloseTo(-25.4);
    expect(tp.translateK(0.5)).toBeCloseTo(12.7);
  });
});

describe('arcs, I/J/K format', () => {
  test('G17 G2 quarter circle: centre from I/J, CW, position updated', () => {
    const {tp, arcs, run} = recorder(new Coordinate(0, 10, 0));
    run('G2 X10 Y0 I0 J-10');
    expect(arcs).toHaveLength(1);
    const a = arcs[0];
    expect(a.motion).toBe('G2');
    expect(a.plane).toBe('G17');
    expect(a.rotations).toBe(1);
    close(xyz(a.start), [0, 10, 0]);
    close(xyz(a.end), [10, 0, 0]);
    close(xyz(a.center), [0, 0, 0]);
    close(xyz(tp.position), [10, 0, 0]);
    expect(tp.modal.motion).toBe('G2');
  });

  test('G3 with missing J uses the start Y as centre Y', () => {
    const {arcs, run} = recorder(new Coordinate(10, 0, 0));
    run('G3 X-10 Y0 I-10');
    expect(arcs[0].motion).toBe('G3');
    close(xyz(arcs[0].center), [0, 0, 0]);
  });

  test('I/J are always incremental, even in G91 and G90', () => {
    const {arcs, run} = recorder(new Coordinate(5, 5, 0));
    run('G90 G2 X15 Y5 I5 J0\nG91 G3 X-10 Y0 I-5 J0');
    close(xyz(arcs[0].center), [10, 5, 0]);
    close(xyz(arcs[0].end), [15, 5, 0]);
    close(xyz(arcs[1].start), [15, 5, 0]);
    close(xyz(arcs[1].end), [5, 5, 0]);
    close(xyz(arcs[1].center), [10, 5, 0]);
  });

  test('G20 converts end point and I/J', () => {
    const {arcs, run} = recorder();
    run('G20 G2 X1 Y0 I0.5 J0');
    close(xyz(arcs[0].end), [25.4, 0, 0]);
    close(xyz(arcs[0].center), [12.7, 0, 0]);
  });

  test('helix: Z changes linearly between start and end', () => {
    const {arcs, run} = recorder(new Coordinate(10, 0, 0));
    run('G3 X10 Y0 Z-3 I-10 J0 P2');
    close(xyz(arcs[0].start), [10, 0, 0]);
    close(xyz(arcs[0].end), [10, 0, -3]);
    close(xyz(arcs[0].center), [0, 0, 0]);
    expect(arcs[0].rotations).toBe(2);
  });

  test('G18 (ZX plane) arcs arrive permuted as (Z, X, Y)', () => {
    const {tp, arcs, run} = recorder(new Coordinate(10, 2, 0));
    run('G18 G2 X0 Z10 I-10 K0');
    const a = arcs[0];
    expect(a.plane).toBe('G18');
    close(xyz(a.start), [0, 10, 2]);   // (z, x, y)
    close(xyz(a.end), [10, 0, 2]);
    close(xyz(a.center), [0, 0, 2]);
    close(xyz(tp.position), [0, 2, 10]); // the real position is not permuted
  });

  test('G19 (YZ plane) arcs arrive permuted as (Y, Z, X)', () => {
    const {tp, arcs, run} = recorder(new Coordinate(3, 10, 0));
    run('G19 G3 Y0 Z10 J-10 K0');
    const a = arcs[0];
    expect(a.plane).toBe('G19');
    close(xyz(a.start), [10, 0, 3]);   // (y, z, x)
    close(xyz(a.end), [0, 10, 3]);
    close(xyz(a.center), [0, 0, 3]);
    close(xyz(tp.position), [3, 0, 10]);
  });

  test('invalid plane: error, no arc, position unchanged', () => {
    for (const cmd of ['G2', 'G3']) {
      const {tp, arcs, run} = recorder(new Coordinate(1, 2, 3));
      tp.modal.plane = 'G99';
      run(`${cmd} X5 Y5 I1 J1`);
      expect(arcs).toHaveLength(0);
      close(xyz(tp.position), [1, 2, 3]);
      expect(errSpy).toHaveBeenCalledWith('The plane mode is invalid', 'G99');
      errSpy.mockClear();
    }
  });
});

describe('arcs, R format', () => {
  const s3 = Math.sqrt(3) * 5; // 8.660...

  test('G2 positive R: centre on the right of the chord (minor arc)', () => {
    const {arcs, run} = recorder();
    run('G2 X10 Y0 R10');
    close(xyz(arcs[0].center), [5, -s3, 0]);
  });

  test('G2 negative R: centre on the left (arc > 180°)', () => {
    const {arcs, run} = recorder();
    run('G2 X10 Y0 R-10');
    close(xyz(arcs[0].center), [5, s3, 0]);
  });

  test('G3 positive R: centre on the left (minor arc)', () => {
    const {arcs, run} = recorder();
    run('G3 X10 Y0 R10');
    close(xyz(arcs[0].center), [5, s3, 0]);
  });

  test('G3 negative R: centre on the right (arc > 180°)', () => {
    const {arcs, run} = recorder();
    run('G3 X10 Y0 R-10');
    close(xyz(arcs[0].center), [5, -s3, 0]);
  });

  test('half circle (R = chord / 2) has its centre on the chord midpoint', () => {
    const {arcs, run} = recorder(new Coordinate(0, 0, 0));
    run('G2 X0 Y10 R5\nG3 X0 Y0 R5');
    close(xyz(arcs[0].center), [0, 5, 0]);
    close(xyz(arcs[1].center), [0, 5, 0]);
  });

  test('too small R is clamped to a half circle', () => {
    const {arcs, run} = recorder();
    run('G3 X10 Y0 R1');
    close(xyz(arcs[0].center), [5, 0, 0]);
  });

  test('R in inches is converted', () => {
    const {arcs, run} = recorder();
    run('G20 G3 X1 Y0 R1');
    const r = 25.4;
    close(xyz(arcs[0].end), [r, 0, 0]);
    close(xyz(arcs[0].center), [r / 2, Math.sqrt(3) / 2 * r, 0]);
  });

  test('R arc in G18 computes the centre in (Z, X)', () => {
    const {arcs, run} = recorder();
    run('G18 G2 Z10 X0 R10');
    // permuted: start (0,0), end (10,0) in (z, x)
    close(xyz(arcs[0].center), [5, -s3, 0]);
  });

  test('R arc in G19 computes the centre in (Y, Z)', () => {
    const {arcs, run} = recorder();
    run('G19 G3 Y10 R10');
    close(xyz(arcs[0].center), [5, s3, 0]);
  });
});

describe('arc geometry through buildModel', () => {
  const origin = () => new Coordinate(0, 0, 0);

  function at(model: ReturnType<typeof buildModel>, x: number, y: number, z: number, eps = 0.05) {
    return model.moves.some(m => Math.hypot(m.x1 - x, m.y1 - y, m.z1 - z) < eps);
  }

  test('G17 G2 sweep is negative (CW), G3 positive, P adds full turns', () => {
    const m = buildModel('G0 X0 Y0\nG2 X10 Y0 I5 J0\nG3 X0 Y0 I-5 J0 P3\n', origin());
    const arcs = m.moves.filter(mv => mv.arc);
    expect(arcs).toHaveLength(2);
    expect(arcs[0].arc!.sweep).toBeCloseTo(-Math.PI);
    expect(arcs[0].arc!.r).toBeCloseTo(5);
    expect(arcs[0].arc!.cx).toBeCloseTo(5);
    expect(arcs[0].arc!.cy).toBeCloseTo(0);
    expect(arcs[1].arc!.sweep).toBeCloseTo(Math.PI + 4 * Math.PI);
  });

  test('G2 from (0,0) to (10,0) passes over the top (CW, centre right of travel)', () => {
    const m = buildModel('G2 X10 Y0 I5 J0\n', origin());
    expect(m.moves).toHaveLength(1);
    const arc = m.moves[0].arc!;
    // start angle π, CW sweep of -π: midpoint at angle π/2 → (5, 5)
    const mid = arc.a0 + arc.sweep / 2;
    expect(arc.cx + arc.r * Math.cos(mid)).toBeCloseTo(5);
    expect(arc.cy + arc.r * Math.sin(mid)).toBeCloseTo(5);
  });

  test('G17 helix: Z goes from start to end', () => {
    const m = buildModel('G0 X10 Y0 Z0\nG3 X10 Y0 Z-4 I-10 J0\n', origin());
    const arc = m.moves[1];
    expect(arc.z0).toBeCloseTo(0);
    expect(arc.z1).toBeCloseTo(-4);
    expect(arc.arc!.sweep).toBeCloseTo(2 * Math.PI);
  });

  test('G18 G2 is CW viewed from +Y (right-handed Z→X)', () => {
    // from X10 Z0 to X0 Z10 around the origin: the short quarter through X=Z=7.07
    const m = buildModel('G0 X10 Y0 Z0\nG18 G2 X0 Z10 I-10 K0\n', origin());
    const d = 10 / Math.SQRT2;
    expect(at(m, d, 0, d, 0.6)).toBe(true);
    expect(at(m, -d, 0, -d, 0.6)).toBe(false);
    const last = m.moves[m.moves.length - 1];
    close([last.x1, last.y1, last.z1], [0, 0, 10], 1e-4);
  });

  test('G19 G2 is CW viewed from +X (right-handed Y→Z)', () => {
    // from Y10 Z0 to Y0 Z10 around the origin: CW is the long way, through Y=Z=-7.07
    const m = buildModel('G0 X0 Y10 Z0\nG19 G2 Y0 Z10 J-10 K0\n', origin());
    const d = 10 / Math.SQRT2;
    expect(at(m, 0, -d, -d, 0.6)).toBe(true);
    expect(at(m, 0, d, d, 0.6)).toBe(false);
    const m3 = buildModel('G0 X0 Y10 Z0\nG19 G3 Y0 Z10 J-10 K0\n', origin());
    expect(at(m3, 0, d, d, 0.6)).toBe(true);
  });

  test('G18 helix: Y changes linearly', () => {
    const m = buildModel('G0 X10 Y0 Z0\nG18 G3 X10 Z0 Y5 I-10 K0\n', origin());
    const last = m.moves[m.moves.length - 1];
    expect(last.y1).toBeCloseTo(5);
    const mid = m.moves[Math.floor(m.moves.length / 2)];
    expect(mid.y1).toBeGreaterThan(1);
    expect(mid.y1).toBeLessThan(4);
  });
});

describe('G92 offsets', () => {
  test('G92 X sets the current position; output is shifted back to the original frame', () => {
    const {tp, lines, run} = recorder(new Coordinate(10, 20, 30));
    run('G92 X0\nG1 X5');
    close(xyz(tp.g92offset), [10, 0, 0]);
    close(xyz(lines[0].start), [10, 20, 30]);
    close(xyz(lines[0].end), [15, 20, 30]);
    close(xyz(tp.position), [5, 20, 30]);
  });

  test('G92 with all axes, then G91 moves are relative to the new position', () => {
    const {tp, lines, run} = recorder(new Coordinate(10, 20, 30));
    run('G92 X1 Y2 Z3\nG91 G0 X1 Y1 Z1');
    close(xyz(tp.g92offset), [9, 18, 27]);
    close(xyz(lines[0].end), [11, 21, 31]);
    close(xyz(tp.position), [2, 3, 4]);
  });

  test('G92 values are absolute even in G91, and converted in G20', () => {
    const {tp, run} = recorder(new Coordinate(0, 0, 0));
    run('G91 G20 G92 X1 Y-1');
    close(xyz(tp.position), [25.4, -25.4, 0]);
    close(xyz(tp.g92offset), [-25.4, 25.4, 0]);
  });

  test('G92 offsets accumulate', () => {
    const {tp, lines, run} = recorder(new Coordinate(10, 0, 0));
    run('G92 X0\nG0 X5\nG92 X0\nG0 X1');
    close(xyz(tp.g92offset), [15, 0, 0]);
    close(xyz(lines[1].end), [16, 0, 0]);
  });

  test('G92.1 cancels the offset; the physical position is kept', () => {
    const {tp, lines, run} = recorder(new Coordinate(10, 20, 30));
    run('G92 X0 Y0 Z0\nG92.1\nG0 X1');
    close(xyz(tp.g92offset), [0, 0, 0]);
    close(xyz(tp.position), [1, 20, 30]);
    close(xyz(lines[0].start), [10, 20, 30]);
    close(xyz(lines[0].end), [1, 20, 30]);
  });

  test('G92 without axes resets the offset like G92.1', () => {
    const {tp, run} = recorder(new Coordinate(10, 20, 30));
    run('G92 X0 Y0 Z0\nG92');
    close(xyz(tp.g92offset), [0, 0, 0]);
    close(xyz(tp.position), [10, 20, 30]);
  });

  test('G92 offset shifts G17 arcs', () => {
    const {arcs, run} = recorder(new Coordinate(100, 0, 0));
    run('G92 X0\nG2 X10 Y0 I5 J0');
    close(xyz(arcs[0].start), [100, 0, 0]);
    close(xyz(arcs[0].end), [110, 0, 0]);
    close(xyz(arcs[0].center), [105, 0, 0]);
  });

  // A G92 offset is a plain translation of the coordinate system (RS274NGC 3.5.18 / LinuxCNC G92),
  // so arcs in G18/G19 (whose points are permuted to the plane's axes) are translated by it too.
  test('G92 offset translates G18 arcs by the same X/Y/Z offset', () => {
    const m = buildModel('G0 X100 Y0 Z0\nG92 X0\nG18 G2 X0 Z0 I5 K0\n', new Coordinate(0, 0, 0));
    // X0 in the G92 frame is X100 in the work frame: the full circle spans X100..X110 and
    // ends where it started, X100 Z0
    const last = m.moves[m.moves.length - 1];
    close([last.x1, last.y1, last.z1], [100, 0, 0], 1e-4);
    for (const mv of m.moves.slice(1)) {
      expect(mv.x1).toBeGreaterThanOrEqual(100 - 1e-6);
      expect(mv.x1).toBeLessThanOrEqual(110 + 1e-6);
    }
  });
});

describe('modal state codes', () => {
  test('plane, units, distance, feed mode, wcs, tlo, cutter', () => {
    const {tp, run} = recorder();
    run('G18\nG20\nG91\nG93\nG55\nG43.1\nG40');
    expect(tp.modal).toMatchObject({plane: 'G18', units: 'G20', distance: 'G91', feedMode: 'G93', wcs: 'G55', tlo: 'G43.1', cutter: 'G40'});
    run('G19 G21 G90 G94 G49');
    expect(tp.modal).toMatchObject({plane: 'G19', units: 'G21', distance: 'G90', feedMode: 'G94', tlo: 'G49'});
    run('G95\nG17');
    expect(tp.modal).toMatchObject({plane: 'G17', feedMode: 'G95'});
  });

  test.each(['G54', 'G55', 'G56', 'G57', 'G58', 'G59'])('%s selects the work coordinate system', (wcs) => {
    const {tp, run} = recorder();
    run(wcs);
    expect(tp.modal.wcs).toBe(wcs);
  });

  test('G4 dwell and G10 do not move', () => {
    const {tp, lines, run} = recorder(new Coordinate(1, 1, 1));
    run('G4 P2\nG10 L20 P1 X0 Y0 Z0');
    expect(lines).toHaveLength(0);
    close(xyz(tp.position), [1, 1, 1]);
  });

  test('G38.x probes set the motion mode but draw nothing', () => {
    for (const g of ['G38.2', 'G38.3', 'G38.4', 'G38.5']) {
      const {tp, lines, run} = recorder();
      run(`${g} Z-10 F100`);
      expect(tp.modal.motion).toBe(g);
      expect(tp.motionMode).toBe(g);
      expect(lines).toHaveLength(0);
    }
  });

  test('G80 cancels the modal motion: axis words alone no longer move', () => {
    const {tp, lines, run} = recorder();
    run('G1 X1\nG80\nX5');
    expect(lines).toHaveLength(1);
    expect(tp.motionMode).toBe('');
    tp.handlers.G80();
    expect(tp.modal.motion).toBe('G80');
  });

  test('program codes M0 M1 M30', () => {
    const {tp, run} = recorder();
    run('M1');
    expect(tp.modal.program).toBe('M1');
    run('M0');
    expect(tp.modal.program).toBe('M0');
    run('M30');
    expect(tp.modal.program).toBe('M30');
  });

  // M2 is "program end" (RS274NGC 3.6.1 / LinuxCNC M2).
  test('M2 sets the program state to M2', () => {
    const {tp, run} = recorder();
    run('M2');
    expect(tp.modal.program).toBe('M2');
  });

  test('spindle M3 M4 M5', () => {
    const {tp, run} = recorder();
    run('M3 S1000');
    expect(tp.modal.spindle).toBe('M3');
    run('M4');
    expect(tp.modal.spindle).toBe('M4');
    run('M5');
    expect(tp.modal.spindle).toBe('M5');
  });

  test('coolant M7 M8 M9 combine', () => {
    const {tp, run} = recorder();
    run('M7');
    expect(tp.modal.coolant).toBe('M7');
    run('M7');
    expect(tp.modal.coolant).toBe('M7');
    run('M8');
    expect(tp.modal.coolant).toBe('M7,M8');
    run('M8');
    expect(tp.modal.coolant).toBe('M7,M8');
    run('M7');
    expect(tp.modal.coolant).toBe('M7,M8');
    run('M9');
    expect(tp.modal.coolant).toBe('M9');
    run('M8');
    expect(tp.modal.coolant).toBe('M8');
    run('M7');
    expect(tp.modal.coolant).toBe('M7,M8');
  });

  test('T word and M6 select the tool', () => {
    const {tp, run} = recorder();
    run('T3 M6');
    expect(tp.modal.tool).toBe(3);
    run('M6');
    expect(tp.modal.tool).toBe(3);
    tp.handlers.M6({T: 7});
    expect(tp.modal.tool).toBe(7);
    tp.handlers.M6(undefined);
    tp.handlers.T(undefined as any);
    expect(tp.modal.tool).toBe(7);
  });

  test('F and S words alone do nothing', () => {
    const {tp, lines, run} = recorder();
    run('F500\nS1000');
    expect(lines).toHaveLength(0);
    close(xyz(tp.position), [0, 0, 0]);
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('no handler'));
  });

  test('G53/G28/G30 have no handler: logged, their axis words do not move', () => {
    const {tp, lines, run} = recorder(new Coordinate(1, 2, 3));
    run('G53 G0 X0 Y0\nG28 Z5\nG30 X1');
    expect(lines).toHaveLength(0);
    close(xyz(tp.position), [1, 2, 3]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('no handler for: G53'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('no handler for: G28'));
  });

  // G43.1 Z (dynamic tool length offset, Grbl/FluidNC) uses the Z word as the offset: no motion.
  test('G43.1 Z is a tool length offset, not a move', () => {
    const {tp, lines, run} = recorder();
    run('G0 X1\nG43.1 Z-5');
    expect(lines).toHaveLength(1);
    expect(tp.position.z).toBe(0);
  });
});
