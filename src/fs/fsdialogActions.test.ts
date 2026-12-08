import {FSFile, FSType} from './fs';
import {FSDialog, sortFiles} from './fsdialog';
import {closeModal} from '../dialog/modaldlg';
import {AlertDialog} from '../dialog/alertdlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {InputDialog} from '../dialog/inputdlg';

jest.mock('../dialog/alertdlg', () => ({AlertDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));
jest.mock('../dialog/inputdlg', () => ({InputDialog: jest.fn()}));

const alertMock = AlertDialog as unknown as jest.Mock;
const confirmMock = ConfirmDialog as unknown as jest.Mock;
const inputMock = InputDialog as unknown as jest.Mock;

type Listing = { files: { name: string, size: number }[], total?: string, used?: string };

const flush = () => new Promise(r => setTimeout(r, 0));

function listResponse(path: string, l: Listing) {
  return {
    ok: true, status: 200,
    text: async () => JSON.stringify({
      path: path.replace(/\/$/, ''), status: 'Ok', files: l.files,
      total: l.total ?? '100 KB', used: l.used ?? '10 KB',
    }),
  };
}

/** Fetch mock: routes list requests by path query, records all urls. */
function installFetch(listings: Record<string, Listing>, override?: (url: string, init?: any) => any) {
  const fn = jest.fn(async (url: any, init?: any) => {
    const u = String(url);
    if (override) {
      const r = override(u, init);
      if (r !== undefined) {
        return r;
      }
    }
    const q = new URL(u, 'http://x').searchParams;
    const path = q.get('path') ?? '/';
    return listResponse(path, listings[path] ?? {files: []});
  });
  globalThis.fetch = fn as any;
  return fn;
}

const urls = (fn: jest.Mock) => fn.mock.calls.map(c => decodeURIComponent(String(c[0])));

function crumbs() {
  return [...document.querySelectorAll('#file-path .fsCrumbBtn')] as HTMLButtonElement[];
}

function rowFor(name: string): HTMLElement {
  const row = [...document.querySelectorAll('.fsFileRow')]
      .find(r => r.querySelector('.fsFileName')!.textContent == name);
  if (!row) {
    throw new Error('no row ' + name);
  }
  return row as HTMLElement;
}

function btnByTitle(row: HTMLElement, prefix: string): HTMLButtonElement | null {
  return [...row.querySelectorAll('button')].find(b => (b.title ?? '').startsWith(prefix)) as HTMLButtonElement ?? null;
}

describe('FSDialog actions', () => {
  const origFetch = globalThis.fetch;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    document.body.innerHTML = '';
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    alertMock.mockClear();
    confirmMock.mockClear();
    inputMock.mockClear();
  });

  afterEach(() => {
    let guard = 20;
    while (document.querySelector('.modal') && guard-- > 0) {
      closeModal('');
    }
    globalThis.fetch = origFetch;
    document.body.innerHTML = '';
    logSpy.mockRestore();
  });

  async function open(type: FSType, listings: Record<string, Listing>, override?: (url: string, init?: any) => any) {
    const fetch = installFetch(listings, override);
    const dlg = new FSDialog(type);
    await flush();
    return {dlg, fetch};
  }

  test('title shows Local FS vs SD Card', async () => {
    await open(FSType.Local, {});
    expect(document.querySelector('.titleText')!.textContent).toBe('FluidNC');
    closeModal('');
    await open(FSType.SDCard, {});
    expect(document.querySelector('.titleText')!.textContent).toBe('SD Card');
  });

  test('empty folder shows empty state and count', async () => {
    await open(FSType.SDCard, {'/': {files: []}});
    expect(document.querySelector('.dialogEmptyState')!.textContent).toBe('Folder is empty');
    expect(document.getElementById('fs-count')!.textContent).toBe('0 items');
    expect((document.getElementById('file-up') as HTMLButtonElement).disabled).toBe(true);
  });

  test('single item count and no-match empty state', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'a.nc', size: 10}]}});
    expect(document.getElementById('fs-count')!.textContent).toBe('1 item');
    const search = document.getElementById('fs-search') as HTMLInputElement;
    search.value = '  zzz ';
    search.dispatchEvent(new Event('input'));
    expect(document.querySelector('.dialogEmptyState')!.textContent).toBe('No files matching "zzz"');
    expect(document.getElementById('fs-count')!.textContent).toBe('0 of 1');
    expect(document.getElementById('fs-search-clear')!.style.display).toBe('');
  });

  test('folder rows have no download button but keep alignment spacer', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'dir', size: -1}, {name: 'f.nc', size: 2048}]}});
    const dir = rowFor('dir');
    expect(btnByTitle(dir, 'Download')).toBeNull();
    expect(dir.querySelector('.fsRowActionSpacer')).not.toBeNull();
    expect(btnByTitle(dir, 'Rename dir')).not.toBeNull();
    expect(btnByTitle(dir, 'Delete dir')).not.toBeNull();
    expect(dir.querySelector('.fsFileSize')!.textContent).toBe('Folder');
    const file = rowFor('f.nc');
    expect(btnByTitle(file, 'Download f.nc')).not.toBeNull();
    expect(file.querySelector('.fsRowActionSpacer')).toBeNull();
    expect(file.querySelector('.fsFileSize')!.textContent).toBe('2.0K');
  });

  test('without an action file rows are not clickable', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'f.nc', size: 1}]}});
    expect(rowFor('f.nc').querySelector('.fsRowMainClick')).toBeNull();
    expect(rowFor('f.nc').querySelector('.fsRowMain')).not.toBeNull();
  });

  test('storage bar classes and text', async () => {
    const fill = () => document.querySelector('.storageFill') as HTMLElement;
    await open(FSType.SDCard, {'/': {files: [], total: '100 KB', used: '50 KB'}});
    expect(fill().style.width).toBe('50%');
    expect(fill().classList.contains('storageWarn')).toBe(false);
    expect(fill().classList.contains('storageDanger')).toBe(false);
    expect(document.getElementById('fs-summary')!.textContent).toBe('Free: 50.0K / 100.0K (50% used)');
    closeModal('');

    await open(FSType.SDCard, {'/': {files: [], total: '100 KB', used: '75 KB'}});
    expect(fill().classList.contains('storageWarn')).toBe(true);
    expect(fill().classList.contains('storageDanger')).toBe(false);
    closeModal('');

    await open(FSType.SDCard, {'/': {files: [], total: '100 KB', used: '95 KB'}});
    expect(fill().classList.contains('storageWarn')).toBe(false);
    expect(fill().classList.contains('storageDanger')).toBe(true);
    closeModal('');

    await open(FSType.SDCard, {'/': {files: [], total: '0', used: '0'}});
    expect(fill().style.width).toBe('0%');
    expect(document.getElementById('fs-summary')!.textContent).toBe('Free: 0 / 0 (0% used)');
  });

  test('breadcrumbs navigation: root, intermediate, current', async () => {
    const {fetch} = await open(FSType.SDCard, {
      '/': {files: [{name: 'a', size: -1}]},
      '/a/': {files: [{name: 'b', size: -1}]},
      '/a/b/': {files: [{name: 'deep.nc', size: 1}]},
    });
    // root only, current
    expect(crumbs().map(c => c.textContent)).toEqual(['/']);
    expect(crumbs()[0].classList.contains('fsCrumbCurrent')).toBe(true);
    // clicking current root does nothing
    const n0 = fetch.mock.calls.length;
    crumbs()[0].click();
    await flush();
    expect(fetch.mock.calls.length).toBe(n0);

    (rowFor('a').querySelector('.fsRowMainClick') as HTMLElement).click();
    await flush();
    (rowFor('b').querySelector('.fsRowMainClick') as HTMLElement).click();
    await flush();
    expect(crumbs().map(c => c.textContent)).toEqual(['/', 'a', 'b']);
    expect(crumbs().map(c => c.classList.contains('fsCrumbCurrent'))).toEqual([false, false, true]);
    expect(document.querySelectorAll('#file-path .fsCrumbSep').length).toBe(2);
    expect(crumbs()[1].title).toBe('/a/');
    expect((document.getElementById('file-up') as HTMLButtonElement).disabled).toBe(false);

    // clicking current crumb does nothing
    const n1 = fetch.mock.calls.length;
    crumbs()[2].click();
    await flush();
    expect(fetch.mock.calls.length).toBe(n1);

    // intermediate crumb navigates
    crumbs()[1].click();
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=list&filename=all&path=/a/');
    expect(crumbs().map(c => c.textContent)).toEqual(['/', 'a']);
    expect(rowFor('b')).toBeTruthy();

    // root crumb navigates to root
    crumbs()[0].click();
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=list&filename=all&path=/');
    expect(crumbs().map(c => c.textContent)).toEqual(['/']);
    expect((document.getElementById('file-up') as HTMLButtonElement).disabled).toBe(true);
  });

  test('up button goes to parent and is a no-op at root', async () => {
    const {fetch, dlg} = await open(FSType.SDCard, {
      '/': {files: [{name: 'a', size: -1}]},
      '/a/': {files: []},
    });
    const up = document.getElementById('file-up') as HTMLButtonElement;
    (rowFor('a').querySelector('.fsRowMainClick') as HTMLElement).click();
    await flush();
    expect(dlg.fs.getCurrentPath()).toBe('/a/');
    up.click();
    await flush();
    expect(dlg.fs.getCurrentPath()).toBe('/');
    const n = fetch.mock.calls.length;
    (dlg as any).goUp();
    expect(fetch.mock.calls.length).toBe(n);
  });

  test('navigate clears active filter on success', async () => {
    await open(FSType.SDCard, {
      '/': {files: [{name: 'a', size: -1}, {name: 'x.nc', size: 1}]},
      '/a/': {files: [{name: 'in.nc', size: 1}]},
    });
    const search = document.getElementById('fs-search') as HTMLInputElement;
    search.value = 'a';
    search.dispatchEvent(new Event('input'));
    (rowFor('a').querySelector('.fsRowMainClick') as HTMLElement).click();
    await flush();
    expect(search.value).toBe('');
    expect(document.getElementById('fs-search-clear')!.style.display).toBe('none');
    expect(rowFor('in.nc')).toBeTruthy();
  });

  test('navigate error shows alert and re-renders previous list', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'a', size: -1}]}},
        u => u.includes('path=%2Fa%2F') ? {ok: false, status: 500} : undefined);
    (rowFor('a').querySelector('.fsRowMainClick') as HTMLElement).click();
    expect(document.querySelector('.dialogEmptyState')!.textContent).toBe('Loading\u2026');
    await flush();
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0][0]).toBe('Error');
    expect(String(alertMock.mock.calls[0][1])).toContain('Response:');
    expect(rowFor('a')).toBeTruthy();
  });

  test('initial load failure closes dialog and alerts', async () => {
    installFetch({}, () => ({ok: false, status: 500}));
    new FSDialog(FSType.SDCard);
    expect((document.getElementById('fs-refresh') as HTMLButtonElement).disabled).toBe(true);
    await flush();
    expect(document.getElementById('fs-modal')).toBeNull();
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0][0]).toBe('Error');
  });

  test('refresh reloads current folder', async () => {
    const {fetch} = await open(FSType.SDCard, {'/': {files: []}});
    const refresh = document.getElementById('fs-refresh') as HTMLButtonElement;
    expect(refresh.disabled).toBe(false);
    refresh.click();
    expect(refresh.disabled).toBe(true);
    await flush();
    expect(refresh.disabled).toBe(false);
    expect(fetch.mock.calls.length).toBe(2);
  });

  test('responses arriving after close are ignored', async () => {
    let resolve: (v: any) => void = () => {};
    globalThis.fetch = jest.fn(() => new Promise(r => resolve = r)) as any;
    new FSDialog(FSType.SDCard);
    closeModal('');
    resolve(listResponse('/', {files: [{name: 'late.nc', size: 1}]}));
    await flush();
    expect(document.querySelector('.fsFileRow')).toBeNull();

    globalThis.fetch = jest.fn(() => new Promise((_r, rej) => resolve = rej)) as any;
    new FSDialog(FSType.SDCard);
    closeModal('');
    resolve(new Error('late'));
    await flush();
    expect(alertMock).not.toHaveBeenCalled();
  });

  test('sorting before first listing keeps loading state', async () => {
    let resolve: (v: any) => void = () => {};
    globalThis.fetch = jest.fn(() => new Promise(r => resolve = r)) as any;
    new FSDialog(FSType.SDCard);
    const sizeBtn = document.getElementById('fs-sort-size')!;
    const nameBtn = document.getElementById('fs-sort-name')!;
    const onClass = [...nameBtn.classList].find(c => !sizeBtn.classList.contains(c));
    expect(onClass).toBeDefined();
    sizeBtn.click();
    expect(sizeBtn.classList.contains(onClass!)).toBe(true);
    expect(nameBtn.classList.contains(onClass!)).toBe(false);
    expect(document.querySelector('.dialogEmptyState')!.textContent).toBe('Loading files\u2026');
    resolve(listResponse('/', {files: [{name: 'a.nc', size: 1}, {name: 'b.nc', size: 9}]}));
    await flush();
    expect([...document.querySelectorAll('.fsFileName')].map(e => e.textContent)).toEqual(['b.nc', 'a.nc']);
  });

  test('typing then erasing filter hides clear button; folders sort first in any order', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'z.nc', size: 5}, {name: 'dir', size: -1}, {name: 'a.nc', size: 5}]}});
    expect([...document.querySelectorAll('.fsFileName')].map(e => e.textContent)).toEqual(['dir', 'a.nc', 'z.nc']);
    const search = document.getElementById('fs-search') as HTMLInputElement;
    const clear = document.getElementById('fs-search-clear')!;
    search.value = 'z';
    search.dispatchEvent(new Event('input'));
    expect(clear.style.display).toBe('');
    search.value = '';
    search.dispatchEvent(new Event('input'));
    expect(clear.style.display).toBe('none');
    expect(document.querySelectorAll('.fsFileRow').length).toBe(3);
    expect(sortFiles([new FSFile('f', '/f', 1, false), new FSFile('d', '/d', -1, true)], 'name')
        .map(f => f.name)).toEqual(['d', 'f']);
    expect(sortFiles([new FSFile('d', '/d', -1, true), new FSFile('f', '/f', 1, false)], 'size')
        .map(f => f.name)).toEqual(['d', 'f']);
  });

  test('backdrop click closes; click inside does not', async () => {
    await open(FSType.SDCard, {});
    document.getElementById('fs-dialog')!.click();
    expect(document.getElementById('fs-modal')).not.toBeNull();
    document.getElementById('fs-modal')!.click();
    expect(document.getElementById('fs-modal')).toBeNull();
  });

  test('close button closes', async () => {
    await open(FSType.SDCard, {});
    document.getElementById('fs-close')!.click();
    expect(document.getElementById('fs-modal')).toBeNull();
  });

  test('close is blocked while uploading', async () => {
    const {dlg} = await open(FSType.SDCard, {});
    jest.spyOn(dlg.fs, 'getUploadingFile').mockReturnValue('big.nc');
    document.getElementById('fs-close')!.click();
    expect(document.getElementById('fs-modal')).not.toBeNull();
    expect(alertMock).toHaveBeenCalledWith('Busy...', 'Upload is ongoing, please wait and retry.');
    // Escape and the backdrop go through the same check
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    document.getElementById('fs-modal')!.click();
    expect(document.getElementById('fs-modal')).not.toBeNull();
    expect(alertMock).toHaveBeenCalledTimes(3);
  });

  test('Escape closes', async () => {
    await open(FSType.SDCard, {});
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(document.getElementById('fs-modal')).toBeNull();
  });

  // BUG.md #31: LittleFS allows any name, and the dialog's own Folder button can create one
  test('file and folder names are shown as text, never as HTML', async () => {
    const evil = '<img src=x onerror=alert(1)>&amp;';
    await open(FSType.Local, {'/': {files: [{name: evil, size: -1}, {name: 'a<b>.nc', size: 10}]}});
    expect(document.querySelector('#fs-dialog img, #fs-dialog b')).toBeNull();
    expect([...document.querySelectorAll('.fsFileName')].map(e => e.textContent)).toEqual([evil, 'a<b>.nc']);
    expect(btnByTitle(rowFor(evil), 'Delete')!.title).toBe(`Delete ${evil}`);
  });

  test('createDir via InputDialog: blank ignored, trimmed name sent', async () => {
    const {fetch} = await open(FSType.SDCard, {'/': {files: []}});
    document.getElementById('fs-newdir')!.click();
    expect(inputMock).toHaveBeenCalledTimes(1);
    expect(inputMock.mock.calls[0][0]).toBe('Enter Directory Name');
    expect(inputMock.mock.calls[0][2]).toBe('');
    const cb = inputMock.mock.calls[0][3];
    const n = fetch.mock.calls.length;
    cb('   ');
    expect(fetch.mock.calls.length).toBe(n);
    cb('  New Dir ');
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=createdir&filename=New Dir&path=/');
  });

  test('download creates anchor with SD prefix and download attribute', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'my job.nc', size: 1}]}});
    const anchors: HTMLAnchorElement[] = [];
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchors.push(this);
      expect(this.isConnected).toBe(true);
    });
    btnByTitle(rowFor('my job.nc'), 'Download')!.click();
    expect(anchors.length).toBe(1);
    expect(anchors[0].getAttribute('href')).toBe('/SD/my%20job.nc');
    expect(anchors[0].download).toBe('my job.nc');
    expect(anchors[0].isConnected).toBe(false);
    clickSpy.mockRestore();
  });

  test('download from local FS has no SD prefix', async () => {
    await open(FSType.Local, {'/': {files: [{name: 'config.yaml', size: 1}]}});
    const anchors: HTMLAnchorElement[] = [];
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchors.push(this);
    });
    btnByTitle(rowFor('config.yaml'), 'Download')!.click();
    expect(anchors[0].getAttribute('href')).toBe('/config.yaml');
    expect(anchors[0].download).toBe('config.yaml');
    clickSpy.mockRestore();
  });

  test('delete file: confirm → delete → refresh', async () => {
    let deleted = false;
    const {fetch} = await open(FSType.SDCard, {'/': {files: [{name: 'x.nc', size: 1}]}}, u => {
      if (u.includes('action=delete')) {
        deleted = true;
        return listResponse('/', {files: []});
      }
      return undefined;
    });
    btnByTitle(rowFor('x.nc'), 'Delete')!.click();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0][0]).toBe('Delete file x.nc?');
    expect(deleted).toBe(false);
    confirmMock.mock.calls[0][1]();
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=delete&filename=x.nc&path=/');
    expect(document.querySelector('.dialogEmptyState')!.textContent).toBe('Folder is empty');
  });

  test('delete folder uses deletedir; error shows alert', async () => {
    const {fetch} = await open(FSType.SDCard, {'/': {files: [{name: 'd', size: -1}]}},
        u => u.includes('action=deletedir') ? {ok: false, status: 500} : undefined);
    btnByTitle(rowFor('d'), 'Delete')!.click();
    expect(confirmMock.mock.calls[0][0]).toBe('Delete folder d?');
    confirmMock.mock.calls[0][1]();
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=deletedir&filename=d&path=/');
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0][0]).toBe('Error');
    expect(rowFor('d')).toBeTruthy();
  });

  test('rename via InputDialog: blank ignored, trimmed, refreshes', async () => {
    const {fetch} = await open(FSType.SDCard, {'/': {files: [{name: 'old.nc', size: 1}]}}, u =>
        u.includes('action=rename') ? listResponse('/', {files: [{name: 'new.nc', size: 1}]}) : undefined);
    btnByTitle(rowFor('old.nc'), 'Rename')!.click();
    expect(inputMock.mock.calls[0][0]).toBe('New File Name');
    expect(inputMock.mock.calls[0][2]).toBe('old.nc');
    const cb = inputMock.mock.calls[0][3];
    const n = fetch.mock.calls.length;
    cb('  ');
    cb(null);
    expect(fetch.mock.calls.length).toBe(n);
    cb(' new.nc ');
    await flush();
    expect(urls(fetch).pop()).toBe('/upload?action=rename&filename=old.nc&path=/&newname=new.nc');
    expect(rowFor('new.nc')).toBeTruthy();
  });

  test('rename error shows alert', async () => {
    await open(FSType.SDCard, {'/': {files: [{name: 'old.nc', size: 1}]}},
        u => u.includes('action=rename') ? {ok: false, status: 500} : undefined);
    btnByTitle(rowFor('old.nc'), 'Rename')!.click();
    inputMock.mock.calls[0][3]('x.nc');
    await flush();
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0][0]).toBe('Error');
  });

  function clickUpload(): HTMLInputElement {
    const clickSpy = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    document.getElementById('fs-upload')!.click();
    const clicks = clickSpy.mock.calls.length;
    clickSpy.mockRestore();
    expect(clicks).toBe(1);
    const input = document.querySelector('input[type=file]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.style.display).toBe('none');
    expect(input.name).toBe('myfiles[]');
    expect(input.multiple).toBe(false);
    return input;
  }

  function setFiles(input: HTMLInputElement, files: File[] | null) {
    const list: any = files == null ? null : {length: files.length, item: (i: number) => files[i] ?? null};
    files?.forEach((f, i) => list[i] = f);
    Object.defineProperty(input, 'files', {value: list, configurable: true});
  }

  test('upload: file selected → status text → upload → list updated', async () => {
    let resolveUpload: (v: any) => void = () => {};
    const {fetch} = await open(FSType.SDCard, {'/': {files: []}}, (u, init) =>
        init?.method == 'POST' ? new Promise(r => resolveUpload = r) : undefined);
    const input = clickUpload();
    setFiles(input, [new File(['abc'], 'part.nc')]);
    input.dispatchEvent(new Event('change'));
    expect(input.isConnected).toBe(false);
    expect(document.getElementById('fs-summary')!.textContent).toBe('Uploading part.nc\u2026');
    const post = fetch.mock.calls.find(c => c[1]?.method == 'POST')!;
    expect(post[0]).toBe('/upload');
    const entries = [...(post[1].body as FormData).entries()];
    expect(entries[1]).toEqual(['/part.ncS', '3']);
    resolveUpload(listResponse('/', {files: [{name: 'part.nc', size: 3}]}));
    await flush();
    expect(rowFor('part.nc')).toBeTruthy();
    expect(document.getElementById('fs-summary')!.textContent).toContain('Free:');
  });

  test('upload failure alerts and restores storage text', async () => {
    await open(FSType.SDCard, {'/': {files: []}}, (u, init) =>
        init?.method == 'POST' ? {ok: false, status: 507} : undefined);
    const before = document.getElementById('fs-summary')!.textContent;
    const input = clickUpload();
    setFiles(input, [new File(['abc'], 'part.nc')]);
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0][0]).toBe('Error');
    expect(alertMock.mock.calls[0][1]).toContain('Upload failed:');
    expect(alertMock.mock.calls[0][1]).toContain('507');
    expect(document.getElementById('fs-summary')!.textContent).toBe(before);
  });

  test('upload failure before any listing leaves status text', async () => {
    let resolveList: (v: any) => void = () => {};
    globalThis.fetch = jest.fn((_u: any, init: any) => init?.method == 'POST'
        ? Promise.resolve({ok: false, status: 500})
        : new Promise(r => resolveList = r)) as any;
    new FSDialog(FSType.SDCard);
    const input = clickUpload();
    setFiles(input, [new File(['abc'], 'p.nc')]);
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(document.getElementById('fs-summary')!.textContent).toBe('Uploading p.nc\u2026');
    resolveList(listResponse('/', {files: []}));
  });

  test('upload with no file selected does nothing', async () => {
    const {fetch} = await open(FSType.SDCard, {'/': {files: []}});
    const n = fetch.mock.calls.length;
    const input = clickUpload();
    setFiles(input, []);
    input.dispatchEvent(new Event('change'));
    expect(input.isConnected).toBe(false);
    const input2 = clickUpload();
    setFiles(input2, null);
    input2.dispatchEvent(new Event('change'));
    await flush();
    expect(fetch.mock.calls.length).toBe(n);
    expect(document.getElementById('fs-summary')!.textContent).toContain('Free:');
  });
});
