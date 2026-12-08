import {parseLine} from './parser';
import {Toolpath} from './toolpath';
import {Modal2} from './types';
import {Coordinate} from '../events/eventbus';

/** Toolpath recording line end points; the handlers can be spied on. */
function setup() {
  const ends: number[][] = [];
  const tp = new Toolpath(new Coordinate(0, 0, 0), new Modal2(),
      (_m, _s, e) => ends.push([e.x, e.y, e.z]),
      () => {});
  const parse = (line: string) => parseLine(line, tp);
  return {tp, ends, parse};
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

describe('parseLine', () => {
  test('multiple words, spaces and lower case', () => {
    const {ends, parse, tp} = setup();
    parse('g1 x 1.5 y-2 z+.5 f100');
    expect(ends).toEqual([[1.5, -2, 0.5]]);
    expect(tp.modal.motion).toBe('G1');
  });

  test('no spaces between words', () => {
    const {ends, parse} = setup();
    parse('G0X10Y20Z-1');
    expect(ends).toEqual([[10, 20, -1]]);
  });

  test('parenthesised comments are removed, even mid-line and containing letters', () => {
    const {ends, parse} = setup();
    parse('G0 (move X99 here) X1 (and Y) Y2');
    expect(ends).toEqual([[1, 2, 0]]);
  });

  test('semicolon comments run to the end of the line', () => {
    const {ends, parse} = setup();
    parse('G0 X3 ; Y99 Z99');
    parse('; G0 X50');
    expect(ends).toEqual([[3, 0, 0]]);
  });

  test('a semicolon inside parentheses does not start a comment', () => {
    const {ends, parse} = setup();
    parse('G0 (a;b) X4');
    expect(ends).toEqual([[4, 0, 0]]);
  });

  test('comment-only line does nothing', () => {
    const {ends, parse} = setup();
    parse('(just a comment)');
    expect(ends).toEqual([]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('$ system commands are ignored and returned as a ParsedLine', () => {
    const {ends, parse} = setup();
    const r = parse('$H');
    expect(ends).toEqual([]);
    expect(r).toMatchObject({line: '$H', words: [], lineNumber: -1});
  });

  test('N line numbers are not axis or parameter words', () => {
    const {ends, parse} = setup();
    parse('N10 G0 X5');
    parse('N20 N30 X6'); // a second N becomes a plain (unused) word
    expect(ends).toEqual([[5, 0, 0], [6, 0, 0]]);
  });

  test('block delete "/" and "%" are tolerated (the block still runs)', () => {
    const {ends, parse} = setup();
    parse('%');
    parse('/G0 X7');
    expect(ends).toEqual([[7, 0, 0]]);
  });

  test('correct checksum is accepted', () => {
    const {ends, parse} = setup();
    const body = 'N1G0X8';
    let cs = 0;
    for (const c of body) {
      cs ^= c.charCodeAt(0);
    }
    parse(`${body}*${cs}`);
    expect(ends).toEqual([[8, 0, 0]]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('wrong checksum is reported (the line is still interpreted)', () => {
    const {ends, parse} = setup();
    parse('N1G0X8*0');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('checksum failed'));
    expect(ends).toEqual([[8, 0, 0]]);
  });

  test('a second * after the checksum is a plain word', () => {
    const {parse} = setup();
    parse('G0X1*1*2');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('checksum failed'));
  });

  // RepRap XORs every byte of the raw line before '*', spaces included.
  test('checksum includes the spaces of the raw line', () => {
    const {parse} = setup();
    const body = 'N1 G0X8'; // an odd number of spaces (an even number cancels out in the XOR)
    let cs = 0;
    for (const c of body) {
      cs ^= c.charCodeAt(0);
    }
    parse(`${body}*${cs}`);
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('# parameter words are logged and skipped', () => {
    const {ends, parse} = setup();
    parse('G0 #1 X9');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('cannot handle #'));
    // '#' itself is skipped; its "1" then has no letter... the following X9 still applies
    expect(ends).toHaveLength(1);
    expect(ends[0][0]).toBe(9);
  });

  test('malformed numbers are reported and skipped', () => {
    const {ends, parse} = setup();
    parse('G0 X1.2.3 Y4');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Bad GCode number'));
    expect(ends).toEqual([[0, 4, 0]]);
  });

  test('a lone sign is a bad number', () => {
    const {parse} = setup();
    parse('G0 X- Y1');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Bad GCode number'));
  });

  test('unknown codes are logged', () => {
    const {parse} = setup();
    parse('G64 P0.01');
    parse('M100');
    expect(logSpy).toHaveBeenCalledWith('no handler for: G64 in G64 P0.01');
    expect(logSpy).toHaveBeenCalledWith('no handler for: M100 in M100');
  });

  test('non-motion codes run before the motion, which gets all the axis words', () => {
    const {ends, parse, tp} = setup();
    parse('G1 G91 X1');
    parse('X1 G20');
    expect(ends[0]).toEqual([1, 0, 0]);
    expect(ends[1][0]).toBeCloseTo(26.4);
    expect(tp.modal.units).toBe('G20');
  });

  test('the last motion code on the line wins and becomes modal', () => {
    const {ends, parse, tp} = setup();
    parse('G0 G1 X2');
    expect(tp.modal.motion).toBe('G1');
    parse('X3');
    expect(tp.motionMode).toBe('G1');
    expect(ends).toEqual([[2, 0, 0], [3, 0, 0]]);
  });

  test('canned cycles are motion codes: their axis words draw nothing and do not become G1', () => {
    const {ends, parse, tp} = setup();
    parse('G1 X1');
    parse('G81 X5 Y5 Z-1 R1');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('no handler for: G81'));
    expect(tp.motionMode).toBe('G81');
    parse('G80');
    parse('X9');
    expect(ends).toEqual([[1, 0, 0]]);
  });

  test('axis words with no modal motion do nothing', () => {
    const {ends, parse, tp} = setup();
    tp.motionMode = '';
    parse('X5');
    expect(ends).toEqual([]);
  });

  test('T word is passed as a number', () => {
    const {parse, tp} = setup();
    parse('T12');
    expect(tp.modal.tool).toBe(12);
  });

  test('handlers receive the parameter words', () => {
    const {parse, tp} = setup();
    const spy = jest.spyOn(tp.handlers, 'G4');
    parse('G4 P1.5');
    expect(spy).toHaveBeenCalledWith({P: 1.5});
  });
});
