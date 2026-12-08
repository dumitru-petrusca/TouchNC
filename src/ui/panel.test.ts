import './ui';
import {column, PanelBuilder, row} from './panel';

function div(id: string): HTMLElement {
  const e = document.createElement('div');
  e.id = id;
  return e;
}

describe('PanelBuilder (row/column grid layout)', () => {
  test('row() lays children out in grid columns with the given weights', () => {
    const a = div('a'), b = div('b'), c = div('c');
    const e = row('r1').add('1fr', a).add('2fr', b).add('auto', c).build();

    expect(e).toBeInstanceOf(HTMLDivElement);
    expect(e.id).toBe('r1');
    expect(e.style.display).toBe('grid');
    expect(e.style.height).toBe('100%');
    expect(e.style.gridTemplateColumns.trim()).toBe('1fr 2fr auto');
    expect(e.style.gridTemplateRows).toBeFalsy();
    expect(Array.from(e.children)).toEqual([a, b, c]);
  });

  test('column() lays children out in grid rows with the given weights', () => {
    const a = div('a'), b = div('b');
    const e = column('c1').add('auto', a).add('1fr', b).build();

    expect(e.id).toBe('c1');
    expect(e.style.gridTemplateRows.trim()).toBe('auto 1fr');
    expect(e.style.gridTemplateColumns).toBeFalsy();
    expect(Array.from(e.children)).toEqual([a, b]);
  });

  test('without an id the element gets no id attribute', () => {
    const e = row().build();
    expect(e.hasAttribute('id')).toBe(false);
    expect(e.children.length).toBe(0);
  });

  test('nested builders are built and inserted as child elements', () => {
    const inner = column('inner').add('1fr', div('x')).add('1fr', div('y'));
    const outer = row('outer').add('3fr', inner).add('1fr', div('z')).build();

    expect(outer.children.length).toBe(2);
    const innerEl = outer.children[0] as HTMLElement;
    expect(innerEl.id).toBe('inner');
    expect(innerEl.style.gridTemplateRows.trim()).toBe('1fr 1fr');
    expect(Array.from(innerEl.children).map(c => c.id)).toEqual(['x', 'y']);
    expect(outer.style.gridTemplateColumns.trim()).toBe('3fr 1fr');
  });

  test('addAll() adds every element with the same weight, including builders', () => {
    const e = row('all').addAll('1fr', [div('a'), div('b'), column('c')]).build();
    expect(Array.from(e.children).map(c => c.id)).toEqual(['a', 'b', 'c']);
    expect(e.style.gridTemplateColumns.trim()).toBe('1fr 1fr 1fr');
  });

  test('style setters are fluent and applied to the built element', () => {
    const b = column('styled');
    expect(b.maxWidth('500px')).toBe(b);
    expect(b.maxHeight('300px')).toBe(b);
    expect(b.height('50%')).toBe(b);
    expect(b.gap('4px')).toBe(b);
    expect(b.overflow('hidden')).toBe(b);
    expect(b.overflowY('auto')).toBe(b);

    const e = b.build();
    expect(e.style.maxWidth).toBe('500px');
    expect(e.style.maxHeight).toBe('300px');
    expect(e.style.height).toBe('50%');
    expect(e.style.gap).toBe('4px');
    expect(e.style.overflow).toBe('hidden');
    expect(e.style.overflowY).toBe('auto');
  });

  test('defaults: grid, 10px gap, full height', () => {
    const b = new PanelBuilder('row');
    expect(b.style.display).toBe('grid');
    expect(b.style.gridGap).toBe('10px');
    expect(b.style.height).toBe('100%');
    expect(b.type).toBe('row');
    expect(b.id).toBeUndefined();
  });
});
