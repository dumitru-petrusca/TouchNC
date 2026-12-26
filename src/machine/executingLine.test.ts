import {blockDistance, EXEC_LOOKBACK_BLOCKS, estimateExecutingLine, parseMotionBlocks} from './executingLine';

// The program from the analysed flight log: the machine was on L61 (a long X move) while SD progress
// had read up to L66 (a Z plunge).
const program = [
  'G21 G90',            // 1
  'G0 Z5',              // 2
  'G0 X10 Y-18.484',    // 3
  'G1 Z-1 F300',        // 4
  ...Array.from({length: 56}, (_, i) => `G1 X${(10 + i * 0.1).toFixed(1)} Y-18.484`),  // 5-60
  'G1 X0.889 Y-18.484', // 61
  'G0 Z5',              // 62
  'G0 X20',             // 63
  'G0 Y-10',            // 64
  '(plunge)',           // 65
  'G1 Z-2 F100',        // 66
  'M30',                // 67
].join('\n');

describe('executing line', () => {
  test('[E374] [R362] the executing block is the one whose path is closest to WPos, not the read line', () => {
    expect(estimateExecutingLine(program, 66, [8, -18.484, -1])).toEqual({line: 61, text: 'G1 X0.889 Y-18.484'});
    // at the plunge position the read line itself is executing
    expect(estimateExecutingLine(program, 66, [20, -10, -1.5])).toEqual({line: 66, text: 'G1 Z-2 F100'});
  });

  test('[R362] ties go to the earliest block; the look-back is limited to 16 motion blocks', () => {
    // WPos at the junction of L62 (G0 Z5 ends at X0.889) and L63 (starts there): both at distance 0
    expect(estimateExecutingLine(program, 66, [0.889, -18.484, 5])?.line).toBe(62);
    // a position on L4 (the first plunge at X10) is more than 16 motion blocks behind L66
    expect(EXEC_LOOKBACK_BLOCKS).toBe(16);
    const far = estimateExecutingLine(program, 66, [10, -18.484, 2]);
    expect(far!.line).toBeGreaterThan(60 - EXEC_LOOKBACK_BLOCKS);
    expect(estimateExecutingLine(program, 1, [0, 0, 0])).toBeUndefined();  // no motion block yet
  });

  test('[R362] tracks G91, G20 and G17 arcs (IJ and R)', () => {
    const blocks = parseMotionBlocks([
      'G20 G90 G0 X0 Y0 Z0',  // 1: inches
      'G91 G1 X1',            // 2: incremental 25.4 mm
      'G90 G21 G2 X50.8 Y0 I12.7 J0',  // 3: half circle CW around (38.1, 0) r=12.7
      'G3 X76.2 Y0 R12.7',    // 4: CCW, centre (63.5, 0)
    ].join('\n'));
    expect(blocks.map(b => b.line)).toEqual([1, 2, 3, 4]);
    expect(blocks[1].start).toEqual([0, 0, 0]);
    expect(blocks[1].end).toEqual([25.4, 0, 0]);
    expect(blocks[2].arc!.cx).toBeCloseTo(38.1, 6);
    expect(blocks[2].arc!.cy).toBeCloseTo(0, 6);
    expect(blocks[2].arc!.cw).toBe(true);
    expect(blocks[3].arc!.cx).toBeCloseTo(63.5, 6);
    expect(blocks[3].arc!.cy).toBeCloseTo(0, 6);
    // the top of the CW half circle (G2 from the left goes over the top)
    expect(blockDistance([38.1, 12.7, 0], blocks[2])).toBeCloseTo(0, 6);
    expect(blockDistance([38.1, -12.7, 0], blocks[2])).toBeCloseTo(Math.hypot(12.7, 12.7), 6);
    // the bottom of the CCW half circle
    expect(blockDistance([63.5, -12.7, 0], blocks[3])).toBeCloseTo(0, 6);
  });

  test('[R362] comments, G53 and non-motion axis words are not motion blocks', () => {
    const blocks = parseMotionBlocks('G0 X1 (X99)\nG10 L20 P1 X0\nG92 Z0\nG43.1 Z2\nG53 G0 Z0\nG0 X2 ; X3\n');
    expect(blocks.map(b => [b.line, b.end[0]])).toEqual([[1, 1], [6, 2]]);
    expect(Number.isNaN(blocks[1].start[2])).toBe(true);  // Z unknown after the machine-coordinate move
  });
});
