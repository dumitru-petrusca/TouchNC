import {
  arraysEqual, capitalize, charAt, countCharInstances, drop, dropLast, first, isDigit, last, randomString, range,
  structuredEquals, substring, valueOrError, WeightList
} from './common';

describe('valueOrError', () => {
  test('returns defined values, including falsy ones', () => {
    expect(valueOrError(5, () => 'x')).toBe(5);
    expect(valueOrError(0, () => 'x')).toBe(0);
    expect(valueOrError('', () => 'x')).toBe('');
  });

  test('throws the produced error for null and undefined, producing it lazily', () => {
    const error = jest.fn(() => 'missing');
    valueOrError(1, error);
    expect(error).not.toHaveBeenCalled();
    expect(() => valueOrError(null, error)).toThrow('missing');
    expect(() => valueOrError(undefined, error)).toThrow('missing');
  });
});

describe('countCharInstances', () => {
  test('counts occurrences', () => {
    expect(countCharInstances('a/b/c/', '/')).toBe(3);
    expect(countCharInstances('', '/')).toBe(0);
    expect(countCharInstances('abc', 'z')).toBe(0);
  });

  test('rejects anything but a single character', () => {
    expect(() => countCharInstances('abc', '')).toThrow('single character');
    expect(() => countCharInstances('abc', 'ab')).toThrow('single character');
  });
});

describe('equality', () => {
  test('arraysEqual compares elements by identity and lengths', () => {
    expect(arraysEqual([1, 2], [1, 2])).toBe(true);
    expect(arraysEqual([], [])).toBe(true);
    expect(arraysEqual([1, 2], [2, 1])).toBe(false);
    expect(arraysEqual([1], [1, 2])).toBe(false);
    expect(arraysEqual([{}], [{}])).toBe(false);
  });

  test('structuredEquals compares nested objects and arrays by value', () => {
    expect(structuredEquals(1, 1)).toBe(true);
    expect(structuredEquals('a', 'b')).toBe(false);
    expect(structuredEquals({a: 1, b: {c: [1, 2]}}, {b: {c: [1, 2]}, a: 1})).toBe(true);
    expect(structuredEquals({a: 1, b: {c: [1, 2]}}, {a: 1, b: {c: [1, 3]}})).toBe(false);
    expect(structuredEquals({a: 1}, {a: 1, b: 2})).toBe(false);
    expect(structuredEquals({a: 1}, {b: 1})).toBe(false);
    expect(structuredEquals(null, {})).toBe(false);
    expect(structuredEquals({}, null)).toBe(false);
    expect(structuredEquals(null, null)).toBe(true);
    expect(structuredEquals(1, {})).toBe(false);
    expect(structuredEquals([], {})).toBe(true);  // only keys are compared
  });
});

describe('WeightList', () => {
  test('iterates by ascending weight, stable for equal weights, and removes by identity', () => {
    const l = new WeightList<string>();
    l.add('c', 30, 'C');
    l.add('a', 10, 'A');
    l.add('b', 20, 'B');
    l.add('b2', 20, 'B2');
    const seen: string[] = [];
    l.forEach(i => seen.push(i));
    expect(seen).toEqual(['A', 'B', 'B2', 'C']);
    expect(l.items.map(i => i.name)).toEqual(['a', 'b', 'b2', 'c']);
    l.remove('B');
    l.remove('nope');
    const after: string[] = [];
    l.forEach(i => after.push(i));
    expect(after).toEqual(['A', 'B2', 'C']);
  });
});

describe('string helpers', () => {
  test('isDigit', () => {
    expect(['0', '5', '9'].every(isDigit)).toBe(true);
    expect(['a', '/', ':', ' '].some(isDigit)).toBe(false);
  });

  test('first, last and charAt with negative indexes', () => {
    expect(first('abc')).toBe('a');
    expect(last('abc')).toBe('c');
    expect(first('')).toBe('');
    expect(last('')).toBe('');
    expect(charAt('abc', 1)).toBe('b');
    expect(charAt('abc', -2)).toBe('b');
    expect(charAt('abc', -4)).toBe('c');  // wraps around
    expect(charAt('abc')).toBe('a');
  });

  test('drop and dropLast', () => {
    expect(drop('abcdef', 2)).toBe('cdef');
    expect(drop('abc')).toBe('abc');
    expect(dropLast('abcdef')).toBe('abcde');
    expect(dropLast('abcdef', 3)).toBe('abc');
  });

  test('substring with negative indexes; the default end drops the last char', () => {
    expect(substring('')).toBe('');
    expect(substring('abcdef')).toBe('abcde');
    expect(substring('abcdef', 1, 3)).toBe('bc');
    expect(substring('abcdef', -3, -1)).toBe('de');
    expect(substring('abcdef', -3, 6)).toBe('def');
  });

  test('capitalize leaves parenthesised text alone', () => {
    expect(capitalize('hello')).toBe('Hello');
    expect(capitalize('(note)')).toBe('(note)');
    expect(capitalize('')).toBe('');
  });

  test('randomString has the requested length and alphabet', () => {
    expect(randomString(0)).toBe('');
    const s = randomString(200);
    expect(s).toHaveLength(200);
    expect(s).toMatch(/^[A-Za-z0-9]+$/);
    jest.spyOn(Math, 'random').mockReturnValue(0);
    expect(randomString(3)).toBe('AAA');
    jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    expect(randomString(2)).toBe('99');
    jest.restoreAllMocks();
  });

  test('range is inclusive', () => {
    expect(range(1, 4)).toEqual([1, 2, 3, 4]);
    expect(range(-1, 1)).toEqual([-1, 0, 1]);
    expect(range(3, 3)).toEqual([3]);
    expect(range(3, 2)).toEqual([]);
  });
});
