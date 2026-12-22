import {contentHash} from '../cam/camPlanFile';
import {closeModal} from '../dialog/modaldlg';
import {createSdJob, pickSdFolder, removeSdJob} from './sdJob';

const origFetch = globalThis.fetch;
const dir = '/My jobs/';
const name = 'Body #1.STEP';
const stepPath = dir + name, planPath = dir + 'Body #1.touchnc';
const step = new Uint8Array([0, 255, 1]), plan = new Uint8Array([2, 3]);
const source = {stepPath, planPath, stepKnown: contentHash(step), planKnown: contentHash(plan)};
const allowed = () => true;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function read(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

/** In-memory ESP3D mock; POST intentionally overwrites like the controller would. */
function card(withJob = false) {
  const files = new Map<string, Uint8Array>();
  if (withJob) files.set(stepPath, step).set(planPath, plan);
  const writes: string[] = [], deletes: string[] = [], reads: string[] = [];
  const options = {after: (_action: string, _path: string) => {}, status: 'Ok'};
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const {pathname, searchParams} = new URL(url, 'http://test');
    const action = searchParams.get('action');
    const path = searchParams.get('path') ?? dir;
    if (pathname.startsWith('/SD/')) {
      expect(init?.cache).toBe('no-store');
      const key = decodeURIComponent(pathname.slice(3));
      const file = files.get(key);
      reads.push(key);
      options.after('read', key);
      return file ? {ok: true, status: 200, arrayBuffer: async () => file.slice().buffer} : {ok: false, status: 404};
    }
    expect(pathname).toBe('/upload');
    if (init?.method === 'POST') {
      const data = init.body as FormData;
      const file = data.get('myfile[]') as File;
      expect(data.get('path')).toBe(dir);
      expect(data.get(file.name + 'S')).toBe(String(file.size));
      files.set(file.name, await read(file));
      writes.push(file.name);
      options.after('write', file.name);
    } else if (action === 'delete') {
      const key = path + searchParams.get('filename');
      if (options.status === 'Ok') files.delete(key);
      deletes.push(key);
      options.after('delete', key);
    } else {
      expect(action).toBe('list');
    }
    const rows = path === '/' ? [{name: 'My jobs', size: -1}, {name: 'junk.nc', size: 10}]
        : [...files].map(([key, data]) => ({name: key.slice(dir.length), size: data.length}));
    const reply = {files: rows, path: path.slice(0, -1), total: '10 KB', used: '1 KB', status: options.status};
    return {ok: true, text: async () => JSON.stringify(reply)};
  }) as any;
  return {files, writes, deletes, reads, options};
}

afterEach(() => {
  while (document.getElementById('fs-modal')) closeModal('');
  globalThis.fetch = origFetch;
});

test('[R267] [R74] SD Move lists folders only and confirms the current folder after navigation finishes', async () => {
  const sd = card(true);
  const result = pickSdFolder();
  const move = document.querySelector<HTMLButtonElement>('#fs-move-here')!;
  expect(move.textContent).toBe('Move here');
  expect(move.disabled).toBe(true);
  await flush();
  expect(move.disabled).toBe(false);
  expect(document.querySelectorAll('.fsFileRow')).toHaveLength(1);
  expect(document.querySelector('#fs-upload, #fs-newdir, .fsFileRow button')).toBeNull();
  document.querySelector<HTMLElement>('.fsRowMainClick')!.click();
  expect(move.disabled).toBe(true);
  await flush();
  expect(document.querySelectorAll('.fsFileRow')).toHaveLength(0);
  move.click();
  await expect(result).resolves.toBe(dir);
  expect(sd.writes).toEqual([]);
  expect(sd.deletes).toEqual([]);
});

test('[R267] SD picker supports root, Cancel and Escape, even during load', async () => {
  card();
  const root = pickSdFolder();
  await flush();
  document.getElementById('fs-move-here')!.click();
  await expect(root).resolves.toBe('/');
  const cancel = pickSdFolder();
  document.getElementById('fs-close')!.click();
  await expect(cancel).resolves.toBeUndefined();
  const dismiss = pickSdFolder();
  window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
  await expect(dismiss).resolves.toBeUndefined();
});

const create = (ok = allowed) => createSdJob(dir, name, step, plan, ok);

test('[R267] [R240] upload a binary SD job without deleting or replacing and verify both final files', async () => {
  const sd = card();
  await expect(createSdJob('/My jobs', name, step, plan, allowed)).resolves.toEqual({stepPath, planPath});
  expect(sd.files).toEqual(new Map([[stepPath, step], [planPath, plan]]));
  expect(sd.deletes).toEqual([]);
  expect(sd.reads.slice(-2)).toEqual([stepPath, planPath]);
});

test('[R267] fail closed on any case-insensitive path collision or a failed directory listing', async () => {
  for (const filename of ['body #1.step', 'Body #1.stp', 'Body #1.TOUCHNC']) {
    const sd = card();
    sd.files.set(dir + filename, plan);
    await expect(create()).rejects.toThrow();
    expect(sd.writes).toEqual([]);
  }
  const sd = card();
  sd.options.status = 'Cannot access SD card';
  await expect(create()).rejects.toThrow();
  expect(sd.writes).toEqual([]);
});

test('[R267] reject noncanonical or unsafe SD paths before any SD operation', async () => {
  card();
  for (const path of ['/../jobs/', '/a//b/', '/a/./', 'jobs/', '//', '/bad./']) {
    await expect(createSdJob(path, name, step, plan, allowed)).rejects.toThrow();
    await expect(removeSdJob({...source, stepPath: path + name, planKnown: '', planPath: undefined}, allowed)).rejects.toThrow();
  }
  for (const invalid of ['job.txt', '/a.step', 'b\\a.stp', 'c:.stp', '.step', '.hidden.step', 'a\0.stp']) {
    await expect(createSdJob('/', invalid, step, plan, allowed)).rejects.toThrow();
  }
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('[R267] partial upload, late sidecar collision or altered final bytes cannot complete a move', async () => {
  for (const key of [stepPath, planPath]) {
    const sd = card();
    sd.options.after = action => {
      if (action === 'write' && sd.writes.length === 2) sd.files.get(key)![0]++;
    };
    await expect(create()).rejects.toThrow();
    expect(sd.deletes).toEqual([]);
  }
  const sd = card();
  sd.options.after = action => { if (action === 'write') sd.files.set(planPath, step); };
  await expect(create()).rejects.toThrow();
  expect(sd.writes).toEqual([stepPath]);
  expect(sd.files.get(planPath)).toBe(step);
});

test('[R267] handle HTTP-200 ESP3D failures without continuing to the next file', async () => {
  const dest = card();
  dest.options.after = action => { if (action === 'write') dest.options.status = 'Cannot upload'; };
  await expect(create()).rejects.toThrow('Cannot upload');
  expect(dest.writes).toEqual([stepPath]);
  expect(dest.deletes).toEqual([]);
  const src = card(true);
  src.options.after = action => { if (action === 'read') src.options.status = 'Cannot delete'; };
  await expect(removeSdJob(source, allowed)).rejects.toThrow('Cannot delete');
  expect(src.deletes).toEqual([stepPath]);
  expect(src.files.size).toBe(2);
});

test('[R267] [R141] recheck permission before every SD mutation, including after reads', async () => {
  for (const stopAt of [1, 2]) {
    const dest = card();
    await expect(create(() => dest.reads.length < stopAt + 1)).rejects.toThrow();
    expect(dest.writes.length).toBe(stopAt - 1);
    const src = card(true);
    let ok = true;
    src.options.after = (action, key) => {
      if (action === 'read' && key === (stopAt === 1 ? stepPath : planPath) && src.deletes.length === stopAt - 1) ok = false;
    };
    await expect(removeSdJob(source, () => ok)).rejects.toThrow();
    expect(src.deletes.length).toBe(stopAt - 1);
  }
});

test('[R267] delete only both known matching originals or just the STEP for a job without a sidecar', async () => {
  const sd = card(true);
  await removeSdJob(source, allowed);
  expect(sd.deletes).toEqual([stepPath, planPath]);
  sd.files.set(stepPath, step);
  await removeSdJob({...source, planPath: undefined, planKnown: ''}, allowed);
  expect(sd.deletes).toEqual([stepPath, planPath, stepPath]);
});

test('[R267] [R243] unknown, changed, unpaired or newly added SD files block both deletes', async () => {
  const sd = card(true);
  for (const change of [{stepKnown: ''}, {stepKnown: '*'}, {planKnown: '?'}, {planKnown: ''},
    {planPath: '/other.touchnc'}, {planPath: undefined}, {stepKnown: contentHash(plan)}, {planKnown: contentHash(step)}]) {
    await expect(removeSdJob({...source, ...change}, allowed)).rejects.toThrow();
  }
  expect(sd.deletes).toEqual([]);
});

test('[R267] preserve a plan changed during cleanup and report partial deletion', async () => {
  const sd = card(true);
  sd.options.after = action => { if (action === 'delete') sd.files.set(planPath, step); };
  await expect(removeSdJob(source, allowed)).rejects.toThrow();
  expect(sd.deletes).toEqual([stepPath]);
  expect(sd.files.get(planPath)).toBe(step);
});
