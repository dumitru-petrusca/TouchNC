import {encodePath, FS, FSFile, FSType, parseResponse, toSizeString} from './fs';

const okList = (path = '/', files: any[] = [], total = '1 MB', used = '0 B') =>
    JSON.stringify({path, total, used, status: 'Ok', files});

function mockFetch(impl?: (url: string, init?: any) => any) {
  const fn = jest.fn(async (url: any, init?: any) => {
    if (impl) {
      return impl(String(url), init);
    }
    return {ok: true, status: 200, text: async () => okList()};
  });
  globalThis.fetch = fn as any;
  return fn;
}

function formEntries(init: any): [string, any][] {
  return [...(init.body as FormData).entries()];
}

describe('FS', () => {
  const origFetch = globalThis.fetch;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    logSpy.mockRestore();
  });

  test('constructor sets name and base url per type', async () => {
    const local = new FS(FSType.Local);
    const sd = new FS(FSType.SDCard);
    expect(local.name).toBe('FluidNC');
    expect(sd.name).toBe('SD Card');
    expect(local.type).toBe(FSType.Local);
    expect(local.getCurrentPath()).toBe('/');
    expect(local.getUploadingFile()).toBe('');

    const fetch = mockFetch();
    await local.loadFiles();
    await sd.loadFiles();
    expect(fetch.mock.calls[0][0]).toBe('/files?action=list&filename=all&path=%2F');
    expect(fetch.mock.calls[1][0]).toBe('/upload?action=list&filename=all&path=%2F');
  });

  test('cd, cdChild and cdParent manage the current path', async () => {
    const fetch = mockFetch();
    const fs = new FS(FSType.SDCard);
    await fs.cdChild(new FSFile('jobs', '/jobs', -1, true));
    expect(fs.getCurrentPath()).toBe('/jobs/');
    await fs.cdChild(new FSFile('my dir', '/jobs/my dir', -1, true));
    expect(fs.getCurrentPath()).toBe('/jobs/my dir/');
    expect(fetch.mock.calls[1][0]).toBe('/upload?action=list&filename=all&path=%2Fjobs%2Fmy%20dir%2F');
    await fs.cdParent();
    expect(fs.getCurrentPath()).toBe('/jobs/');
    await fs.cdParent();
    expect(fs.getCurrentPath()).toBe('/');
    // at root stays at root
    await fs.cdParent();
    expect(fs.getCurrentPath()).toBe('/');
    await fs.cd('/a/b/');
    expect(fs.getCurrentPath()).toBe('/a/b/');
    expect(logSpy).toHaveBeenCalledWith('Current path: /a/b/');
  });

  test('cd returns parsed response', async () => {
    mockFetch(async () => ({ok: true, text: async () => okList('/x', [{name: 'a.nc', size: '10'}])}));
    const fs = new FS(FSType.Local);
    const res = await fs.cd('/x/');
    expect(res.files.map(f => f.path)).toEqual(['/x/a.nc']);
  });

  test('renameFile sends rename with newname and encodes special characters', async () => {
    const fetch = mockFetch();
    const fs = new FS(FSType.Local);
    await fs.cd('/my jobs/');
    await fs.renameFile(new FSFile('a b&c.nc', '/my jobs/a b&c.nc', 5, false), 'new #1.nc');
    expect(fetch.mock.calls[1][0]).toBe(
        '/files?action=rename&filename=a%20b%26c.nc&path=%2Fmy%20jobs%2F&newname=new%20%231.nc');
  });

  test('deleteFile uses delete for files and deletedir for directories', async () => {
    const fetch = mockFetch();
    const fs = new FS(FSType.SDCard);
    await fs.deleteFile(new FSFile('x.nc', '/x.nc', 5, false));
    await fs.deleteFile(new FSFile('sub', '/sub', -1, true));
    expect(fetch.mock.calls[0][0]).toBe('/upload?action=delete&filename=x.nc&path=%2F');
    expect(fetch.mock.calls[1][0]).toBe('/upload?action=deletedir&filename=sub&path=%2F');
    expect(fetch.mock.calls[0][0]).not.toContain('newname');
  });

  test('createDir trims the name', async () => {
    const fetch = mockFetch();
    const fs = new FS(FSType.SDCard);
    await fs.createDir('  new folder  ');
    expect(fetch.mock.calls[0][0]).toBe('/upload?action=createdir&filename=new%20folder&path=%2F');
  });

  test('sendFileCommand rejects on HTTP error', async () => {
    mockFetch(async () => ({ok: false, status: 500, text: async () => ''}));
    const fs = new FS(FSType.SDCard);
    await expect(fs.loadFiles()).rejects.toThrow('Response:');
  });

  function fileList(...files: File[]): FileList {
    const list: any = {length: files.length, item: (i: number) => files[i] ?? null};
    files.forEach((f, i) => list[i] = f);
    return list as FileList;
  }

  test('uploadFile posts multipart form, tracks uploading file and rewrites status', async () => {
    let resolveFetch: (v: any) => void = () => {};
    mockFetch();
    const fs = new FS(FSType.SDCard);
    await fs.cd('/jobs/');
    const fetch = jest.fn((_url: any, _init: any) => new Promise(r => resolveFetch = r));
    globalThis.fetch = fetch as any;

    const file = new File(['hello'], 'part.nc');
    const p = fs.uploadFile(fileList(file));
    expect(fs.getUploadingFile()).toBe('part.nc');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/upload');
    expect(fetch.mock.calls[0][1].method).toBe('POST');
    const entries = formEntries(fetch.mock.calls[0][1]);
    expect(entries.map(e => e[0])).toEqual(['path', '/jobs/part.ncS', 'myfile[]']);
    expect(entries[0][1]).toBe('/jobs/');
    expect(entries[1][1]).toBe('5');
    expect((entries[2][1] as File).name).toBe('/jobs/part.nc');

    resolveFetch({ok: true, text: async () => okList('/jobs', [{name: 'part.nc', size: '5'}])});
    const res = await p;
    expect(fs.getUploadingFile()).toBe('');
    expect(res.files[0].path).toBe('/jobs/part.nc');
  });

  test('uploadFile rewrites "Ok" status to "Upload done" before parsing', async () => {
    const fs = new FS(FSType.Local);
    const raw = okList('', [{name: 'a', size: '1'}]);
    mockFetch(async () => ({ok: true, text: async () => raw}));
    const spy = jest.spyOn(JSON, 'parse');
    await fs.uploadFile(fileList(new File(['x'], 'a')));
    expect(spy.mock.calls.some(c => String(c[0]).includes('"status":"Upload done"'))).toBe(true);
    spy.mockRestore();
  });

  test('uploadFile with multiple files does not track a single uploading file', async () => {
    let resolveFetch: (v: any) => void = () => {};
    const fetch = jest.fn((_u: any, _i: any) => new Promise(r => resolveFetch = r));
    globalThis.fetch = fetch as any;
    const fs = new FS(FSType.Local);
    const p = fs.uploadFile(fileList(new File(['ab'], 'a.nc'), new File(['abc'], 'b.nc')));
    expect(fs.getUploadingFile()).toBe('');
    const entries = formEntries(fetch.mock.calls[0][1]);
    expect(entries.map(e => e[0])).toEqual(['path', '/a.ncS', 'myfile[]', '/b.ncS', 'myfile[]']);
    expect(entries[1][1]).toBe('2');
    expect(entries[3][1]).toBe('3');
    resolveFetch({ok: true, text: async () => okList()});
    await p;
  });

  test('uploadFile skips null items', async () => {
    const fetch = mockFetch();
    const fs = new FS(FSType.Local);
    const list: any = {length: 1, item: () => null, 0: new File(['a'], 'a')};
    await fs.uploadFile(list);
    expect(formEntries(fetch.mock.calls[0][1]).map(e => e[0])).toEqual(['path']);
  });

  test('uploadFile HTTP error resets uploading file and rejects', async () => {
    mockFetch(async () => ({ok: false, status: 500, text: async () => ''}));
    const fs = new FS(FSType.SDCard);
    await expect(fs.uploadFile(fileList(new File(['x'], 'x.nc')))).rejects.toThrow('HTTP error! status: 500');
    expect(fs.getUploadingFile()).toBe('');
  });

  test('uploadFile network error resets uploading file and rejects', async () => {
    globalThis.fetch = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as any;
    const fs = new FS(FSType.SDCard);
    await expect(fs.uploadFile(fileList(new File(['x'], 'x.nc')))).rejects.toThrow('Failed to fetch');
    expect(fs.getUploadingFile()).toBe('');
  });

  test('uploadTextFile normalizes dir and name and returns path', async () => {
    let resolveFetch: (v: any) => void = () => {};
    const fetch = jest.fn((_u: any, _i: any) => new Promise(r => resolveFetch = r));
    globalThis.fetch = fetch as any;
    const fs = new FS(FSType.Local);
    const p = fs.uploadTextFile('//macro.nc', 'G0 X1', '/macros');
    expect(fs.getUploadingFile()).toBe('macro.nc');
    expect(fetch.mock.calls[0][0]).toBe('/files');
    const entries = formEntries(fetch.mock.calls[0][1]);
    expect(entries.map(e => e[0])).toEqual(['path', '/macros/macro.ncS', 'myfile[]']);
    expect(entries[0][1]).toBe('/macros/');
    expect(entries[1][1]).toBe('5');
    expect((entries[2][1] as File).name).toBe('/macros/macro.nc');
    resolveFetch({ok: true});
    await expect(p).resolves.toBe('/macros/macro.nc');
    expect(fs.getUploadingFile()).toBe('');
  });

  test('uploadTextFile defaults to current path and keeps trailing slash', async () => {
    const fetch = mockFetch(async () => ({ok: true, text: async () => okList()}));
    const fs = new FS(FSType.SDCard);
    await fs.cd('/sub/');
    await expect(fs.uploadTextFile('a.txt', '')).resolves.toBe('/sub/a.txt');
    expect(fetch.mock.calls[1][0]).toBe('/upload');
    expect(formEntries(fetch.mock.calls[1][1])[1]).toEqual(['/sub/a.txtS', '0']);
    await expect(fs.uploadTextFile('b.txt', 'x', '/other/')).resolves.toBe('/other/b.txt');
  });

  test('uploadTextFile HTTP error rejects and resets', async () => {
    mockFetch(async () => ({ok: false, status: 404}));
    const fs = new FS(FSType.SDCard);
    await expect(fs.uploadTextFile('a', 'b')).rejects.toThrow('HTTP error! status: 404');
    expect(fs.getUploadingFile()).toBe('');
  });

  test('uploadTextFile wraps non-Error rejections', async () => {
    globalThis.fetch = jest.fn(() => Promise.reject('boom')) as any;
    const fs = new FS(FSType.SDCard);
    const err = await fs.uploadTextFile('a', 'b').catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('boom');
    expect(fs.getUploadingFile()).toBe('');
  });

  test('uploadTextFile passes Error rejections through', async () => {
    const e = new Error('net');
    globalThis.fetch = jest.fn(() => Promise.reject(e)) as any;
    const fs = new FS(FSType.SDCard);
    await expect(fs.uploadTextFile('a', 'b')).rejects.toBe(e);
  });
});

describe('parseResponse', () => {
  test('filters hidden files, flags dirs, sorts and joins paths', () => {
    const r = parseResponse(okList('/sd', [
      {name: '.hidden', size: '10'},
      {name: 'System Volume Information', size: '-1'},
      {name: 'b.nc', size: '100'},
      {name: 'A.nc', size: '100'},
      {name: 'sub', size: '-1'},
      {name: 'big.nc', size: '5000'},
    ], '2 GB', '1.5 MB'));
    expect(r.files.map(f => f.name)).toEqual(['big.nc', 'A.nc', 'b.nc', 'sub']);
    expect(r.files.map(f => f.path)).toEqual(['/sd/big.nc', '/sd/A.nc', '/sd/b.nc', '/sd/sub']);
    expect(r.files.map(f => f.isDir)).toEqual([false, false, false, true]);
    expect(r.files[3].size).toBe(-1);
    expect(r.total).toBe(2 * 1024 * 1024 * 1024);
    expect(r.used).toBe(1.5 * 1024 * 1024);
  });

  test('prefixes slash for relative paths and parses KB/B sizes', () => {
    const r = parseResponse(okList('sd', [{name: 'x', size: '1'}], '3 KB', '12 B'));
    expect(r.files[0].path).toBe('/sd/x');
    expect(r.total).toBe(3072);
    expect(r.used).toBe(12);
    const r2 = parseResponse(okList('', [], '42', '0'));
    expect(r2.total).toBe(42);
    expect(r2.files).toEqual([]);
  });
});

describe('helpers', () => {
  test('encodePath', () => {
    expect(encodePath('/a b/c%d.nc')).toBe('/a%20b/c%25d.nc');
    expect(encodePath('')).toBe('');
  });

  test('toSizeString thresholds', () => {
    expect(toSizeString(0)).toBe('0');
    expect(toSizeString(1023)).toBe('1023');
    expect(toSizeString(1024)).toBe('1.0K');
    expect(toSizeString(1536)).toBe('1.5K');
    expect(toSizeString(1024 * 1024 - 1)).toBe('1024.0K');
    expect(toSizeString(1024 * 1024)).toBe('1.0M');
    expect(toSizeString(1024 * 1024 * 1024)).toBe('1.0G');
    expect(toSizeString(2.5 * 1024 * 1024 * 1024)).toBe('2.5G');
  });
});
