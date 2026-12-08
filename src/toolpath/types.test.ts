import {fromPairs, LinePos, Modal2, ParsedLine, Word} from './types';

describe('toolpath types', () => {
  test('Modal2 defaults', () => {
    expect({...new Modal2()}).toEqual({
      motion: 'G0', wcs: 'G54', plane: 'G17', units: 'G21', distance: 'G90', arc: 'G91.1',
      feedMode: 'G94', tlo: 'G49', program: 'M0', spindle: 'M5', coolant: 'M9', tool: 0, cutter: 'G40',
    });
  });

  test('LinePos starts at 0', () => {
    const p = new LinePos('G0X1');
    expect(p.line).toBe('G0X1');
    expect(p.pos).toBe(0);
  });

  test('ParsedLine defaults', () => {
    const p = new ParsedLine('G1 X1');
    expect(p).toMatchObject({line: 'G1 X1', words: [], lineNumber: -1, checksum: -1, err: false});
    expect(p.partitionByGroup()).toEqual([]);
  });

  test('partitionByGroup: each G/M/T starts a group, following words join it', () => {
    const p = new ParsedLine('');
    const w = (l: string, v: number) => new Word(l, v);
    p.words = [w('X', 1), w('Y', 2), w('G', 1), w('Z', 3), w('F', 100), w('M', 3), w('S', 1000), w('T', 2)];
    expect(p.partitionByGroup()).toEqual([
      [w('X', 1), w('Y', 2)],
      [w('G', 1), w('Z', 3), w('F', 100)],
      [w('M', 3), w('S', 1000)],
      [w('T', 2)],
    ]);
  });

  test('fromPairs builds an object, later words win', () => {
    expect(fromPairs([])).toEqual({});
    expect(fromPairs([new Word('X', 1), new Word('Y', 2), new Word('X', 3)])).toEqual({X: 3, Y: 2});
  });
});
