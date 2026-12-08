import {add, intersection, Set2} from './set';

describe('Set2', () => {
  test('constructs from elements, without duplicates', () => {
    const s = new Set2(3, 1, 3, 2);
    expect(s.size).toBe(3);
    expect([...s]).toEqual([3, 1, 2]);
    expect(new Set2().size).toBe(0);
  });

  test('addIfDefined skips undefined (and other falsy values)', () => {
    const s = new Set2<string>();
    expect(s.addIfDefined('a')).toBe(s);
    s.addIfDefined(undefined).addIfDefined('');
    expect([...s]).toEqual(['a']);
  });

  test('addAll adds every element and chains', () => {
    const s = new Set2(1);
    expect(s.addAll(2, 3, 1)).toBe(s);
    expect([...s]).toEqual([1, 2, 3]);
  });

  test('map makes a new Set2, merging equal results', () => {
    const s = new Set2(1, 2, 3, 4);
    const m = s.map(e => e % 2);
    expect(m).toBeInstanceOf(Set2);
    expect([...m]).toEqual([1, 0]);
    expect(s.size).toBe(4);
  });

  test('remove deletes every element of another set, ignoring missing ones', () => {
    const s = new Set2('a', 'b', 'c');
    expect(s.remove(new Set2('b', 'x'))).toBe(s);
    expect([...s]).toEqual(['a', 'c']);
  });

  test('list keeps insertion order; sortedList sorts', () => {
    const s = new Set2(10, 2, 33);
    expect(s.list().list).toEqual([10, 2, 33]);
    expect(s.sortedList((a, b) => a - b).list).toEqual([2, 10, 33]);
    expect(s.sortedList().list).toEqual([10, 2, 33]);  // default sort: as strings
    expect(new Set2('b', 'a').sortedList().list).toEqual(['a', 'b']);
  });

  test('elements compare by identity', () => {
    const o = {k: 1};
    const s = new Set2(o, {k: 1});
    expect(s.size).toBe(2);
    expect(s.has(o)).toBe(true);
    expect(s.has({k: 1})).toBe(false);
  });
});

describe('set functions', () => {
  test('add returns the union without changing its arguments', () => {
    const a = new Set([1, 2]), b = new Set([2, 3]);
    expect([...add(a, b)]).toEqual([1, 2, 3]);
    expect([...a]).toEqual([1, 2]);
    expect([...b]).toEqual([2, 3]);
  });

  test('intersection', () => {
    expect([...intersection(new Set([1, 2, 3]), new Set([3, 2, 4]))]).toEqual([3, 2]);
    expect(intersection(new Set([1]), new Set([2])).size).toBe(0);
  });
});
