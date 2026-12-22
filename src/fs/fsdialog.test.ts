import {FSFile, FSType} from './fs';
import {FSDialog, sortFiles} from './fsdialog';
import {closeModal} from '../dialog/modaldlg';
import * as ui from '../ui/ui';

describe('FSDialog', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    while (document.getElementById('fs-modal')) {
      closeModal('');
    }
    globalThis.fetch = origFetch;
    document.body.innerHTML = '';
  });

  test('sortFiles puts folders first and sorts naturally by name or largest by size', () => {
    const files = [
      new FSFile('job10.nc', '/job10.nc', 500, false),
      new FSFile('job2.nc', '/job2.nc', 2000, false),
      new FSFile('sub', '/sub', -1, true),
      new FSFile('alpha', '/alpha', -1, true),
    ];

    expect(sortFiles(files, 'name').map(f => f.name)).toEqual(['alpha', 'sub', 'job2.nc', 'job10.nc']);
    expect(sortFiles(files, 'size').map(f => f.name)).toEqual(['alpha', 'sub', 'job2.nc', 'job10.nc']);

    const files2 = [
      new FSFile('small.nc', '/small.nc', 100, false),
      new FSFile('big.nc', '/big.nc', 9000, false),
    ];
    expect(sortFiles(files2, 'name').map(f => f.name)).toEqual(['big.nc', 'small.nc']);
    expect(sortFiles(files2, 'size').map(f => f.name)).toEqual(['big.nc', 'small.nc']);
  });

  test('renders many files, filters, sorts, navigates folders, and selects files', async () => {
    const manyFiles = [
      {name: 'brackets', size: -1},
      ...Array.from({length: 25}, (_, i) => ({name: `part-${i + 1}.nc`, size: (i + 1) * 1024})),
    ];
    globalThis.fetch = jest.fn(async (url: any) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('path=/brackets/')) {
        return {ok: true, text: async () => JSON.stringify({files: [{name: 'inner.nc', size: 4096}], path: '/brackets', total: '4.0 MB', used: '1.0 MB'})} as any;
      }
      return {ok: true, text: async () => JSON.stringify({files: manyFiles, path: '/', total: '4.0 MB', used: '1.0 MB'})} as any;
    }) as any;

    const selected: FSFile[] = [];
    new FSDialog(FSType.SDCard, f => selected.push(f));
    await new Promise(r => setTimeout(r, 20));

    expect(document.querySelectorAll('.fsFileRow').length).toBe(26);
    expect(document.getElementById('fs-count')!.textContent).toBe('26 items');

    // Filter down to part-2* and verify search input tracks focus for keyboard jog guard
    const search = document.getElementById('fs-search') as HTMLInputElement;
    search.focus();
    expect(ui.isInputFocused).toBe(true);
    search.value = 'part-20';
    search.dispatchEvent(new Event('input'));
    expect(document.querySelectorAll('.fsFileRow').length).toBe(1);
    expect(document.getElementById('fs-count')!.textContent).toBe('1 of 26');
    search.blur();
    expect(ui.isInputFocused).toBe(false);

    // Clear filter
    document.getElementById('fs-search-clear')!.click();
    expect(document.querySelectorAll('.fsFileRow').length).toBe(26);

    // Sort by size: folder still first, then part-25.nc (largest)
    document.getElementById('fs-sort-size')!.click();
    const names = [...document.querySelectorAll('.fsFileName')].map(e => e.textContent);
    expect(names[0]).toBe('brackets');
    expect(names[1]).toBe('part-25.nc');

    // Open folder -> navigate inside -> select file
    (document.querySelectorAll('.fsRowMainClick')[0] as HTMLElement).click();
    await new Promise(r => setTimeout(r, 20));
    expect(document.querySelectorAll('.fsFileName')[0].textContent).toBe('inner.nc');

    (document.querySelector('.fsRowMainClick') as HTMLElement).click();
    expect(selected.length).toBe(1);
    expect(selected[0].name).toBe('inner.nc');
    expect(document.getElementById('fs-modal')).toBeNull();
  });
});
