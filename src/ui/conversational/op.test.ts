import {circleOp, gridOp, lineOp, moveCommands, pointsOp, rectangleOp, withDefaults} from './op';

const round = (pts: { x: number, y: number }[]) => pts.map(p => [+p.x.toFixed(3), +p.y.toFixed(3)]);

describe('manual operations', () => {
  test('bolt circle: full circle spaced evenly, partial circle with holes at both ends', () => {
    const v = withDefaults(circleOp, {cx: 10, cy: 20, dia: 20, count: 4, start: 0, span: 360});
    expect(round(circleOp.points(v))).toEqual([[20, 20], [10, 30], [0, 20], [10, 10]]);
    const half = withDefaults(circleOp, {cx: 0, cy: 0, dia: 2, count: 3, start: 0, span: 180});
    expect(round(circleOp.points(half))).toEqual([[1, 0], [0, 1], [-1, 0]]);
    expect(circleOp.points(withDefaults(circleOp, {count: 1})).length).toBe(1);
  });

  test('grid: zig-zag rows, rotated about the start', () => {
    const v = withDefaults(gridOp, {sx: 0, sy: 0, nx: 3, ny: 2, dx: 10, dy: 5, angle: 0});
    expect(round(gridOp.points(v))).toEqual([[0, 0], [10, 0], [20, 0], [20, 5], [10, 5], [0, 5]]);
    const r = withDefaults(gridOp, {sx: 1, sy: 1, nx: 2, ny: 1, dx: 10, dy: 5, angle: 90});
    expect(round(gridOp.points(r))).toEqual([[1, 1], [1, 11]]);
  });

  test('line: evenly spaced from start to end', () => {
    const v = withDefaults(lineOp, {sx: 0, sy: 0, ex: 30, ey: -30, count: 4});
    expect(round(lineOp.points(v))).toEqual([[0, 0], [10, -10], [20, -20], [30, -30]]);
  });

  test('rectangle: corners counter-clockwise, optionally with the mid points', () => {
    const v = withDefaults(rectangleOp, {x: 0, y: 0, w: 4, h: 2, angle: 0, mid: 0});
    expect(round(rectangleOp.points(v))).toEqual([[0, 0], [4, 0], [4, 2], [0, 2]]);
    expect(round(rectangleOp.points({...v, mid: 1}))).toEqual([[0, 0], [2, 0], [4, 0], [4, 1], [4, 2], [2, 2], [0, 2], [0, 1]]);
  });

  test('points: the list as entered', () => {
    expect(pointsOp.points({n: 2, x0: 1, y0: 2, x1: 3, y1: 4})).toEqual([{x: 1, y: 2}, {x: 3, y: 4}]);
    expect(pointsOp.points({})).toEqual([]);
  });

  test('defaults fill missing or invalid values', () => {
    const v = withDefaults(circleOp, {dia: NaN, count: 8});
    expect(v.dia).toBe(50);
    expect(v.count).toBe(8);
  });
});

describe('moves', () => {
  const p = {x: 12.5, y: -3};

  test('with lift: up to the clearance first, then across', () => {
    expect(moveCommands(p, {clearance: 5, lift: true, currentZ: 0, decimals: 3}))
        .toEqual(['G90 G0 Z5.000', 'G0 X12.500 Y-3.000']);
  });

  test('never moves Z down: already above the clearance, or lift off', () => {
    expect(moveCommands(p, {clearance: 5, lift: true, currentZ: 20, decimals: 3})).toEqual(['G90 G0 X12.500 Y-3.000']);
    expect(moveCommands(p, {clearance: 5, lift: false, currentZ: -2, decimals: 3})).toEqual(['G90 G0 X12.500 Y-3.000']);
  });
});
