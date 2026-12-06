import {buildModel} from './gcodeModel';
import {estimateJobTime, formatDuration, remainingTime} from './jobTime';
import {Coordinate} from '../events/eventbus';

const rapid = {x: 6000, y: 6000, z: 600};

describe('job time estimate', () => {
  test('feed moves at their F, rapids at the slowest axis rate', () => {
    // rapid 60 mm in X at 6000 = 0.6 s; Z down 6 mm at 600 = 0.6 s; feed 100 mm at 600 mm/min = 10 s
    const m = buildModel('G0 X60\nG0 Z-6\nG1 X-40 F600\n', new Coordinate(0, 0, 0));
    const job = estimateJobTime(m, rapid);
    expect(job.total).toBeCloseTo(0.6 + 0.6 + 10, 5);
  });

  test('inch feed rates, arcs by their length, moves without a feed are skipped', () => {
    // a half circle of radius 10 mm (31.4 mm) at F 600 mm/min = 3.14 s
    const arc = buildModel('G1 Z-1\nG0 Z0\nG17 G2 X20 Y0 I10 J0 F600\n', new Coordinate(0, 0, 0));
    expect(estimateJobTime(arc, rapid).total).toBeCloseTo(0.1 + Math.PI, 2);  // the first G1 has no F: 0 s
    // F 10 in/min = 254 mm/min; 1" = 25.4 mm takes 6 s
    const inch = buildModel('G20\nG1 X1 F10\n', new Coordinate(0, 0, 0));
    expect(estimateJobTime(inch, rapid).total).toBeCloseTo(6, 5);
  });

  test('time left from the position in the file', () => {
    const text = 'G1 X10 F600\nG1 X20\nG1 X30\n';
    const job = estimateJobTime(buildModel(text, new Coordinate(0, 0, 0)), rapid);
    expect(job.total).toBeCloseTo(3, 5);
    expect(remainingTime(job, 0)).toBeCloseTo(3, 5);
    expect(remainingTime(job, text.indexOf('G1 X20'))).toBeCloseTo(2, 5);  // the first line is done
    expect(remainingTime(job, text.length)).toBeCloseTo(0, 5);
  });

  test('durations', () => {
    expect(formatDuration(75)).toBe('1:15');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(-3)).toBe('0:00');
  });
});
