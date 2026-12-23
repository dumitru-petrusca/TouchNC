import * as fs from 'fs';
import * as path from 'path';
import {
  acquireEditEngineAssets, applyModelEdits, EDIT_ENGINE_CDN_BASE, editEngineRequested,
  resetEditEngineForTests, setEditApplierForTests,
} from './occtEditLoader';
import {buildStepModel, OcctResult} from './stepModel';
import {alignEdgeIds, meshLayout} from './modelEdits';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{ ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult }> = require('occt-import-js');

const DIST = path.join(__dirname, '..', '..', 'node_modules', 'replicad-opencascadejs', 'dist');
const JS = fs.readFileSync(path.join(DIST, 'replicad_single.js'), 'utf8');
const WASM = new Uint8Array(fs.readFileSync(path.join(DIST, 'replicad_single.wasm')));
const WASM_HEADER = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).buffer;
const FAKE_EDIT_JS = 'async function Module(){instantiateWasm} export default Module;';

class FakeEditWorker {
  static instances: FakeEditWorker[] = [];
  static throwOnConstruct = false;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  posted: any[] = [];
  terminated = false;

  constructor(public url: string) {
    if (FakeEditWorker.throwOnConstruct) {
      throw new Error('Edit worker blocked');
    }
    FakeEditWorker.instances.push(this);
  }

  postMessage(msg: any) {
    this.posted.push(msg);
  }

  terminate() {
    this.terminated = true;
  }

  emitMessage(data: any) {
    this.onmessage?.({data} as MessageEvent);
  }

  emitError(message: string) {
    this.onerror?.({message} as ErrorEvent);
  }
}

jest.setTimeout(60000);

const origWorker = globalThis.Worker;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

afterEach(() => {
  resetEditEngineForTests();
  FakeEditWorker.instances = [];
  FakeEditWorker.throwOnConstruct = false;
  globalThis.Worker = origWorker;
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
  delete (window as any).touchncOcct;
  delete (window as any).occtBaseUrl;
  delete (globalThis as any).fetch;
});

describe('Model edit engine loader (occtEditLoader.ts)', () => {
  test('[R251] [N1] [D17] the engine is requested only when edits are applied; it then runs them (Electron assets, main thread)', async () => {
    expect(editEngineRequested()).toBe(false);
    const loadEditAssets = jest.fn(async () => ({jsText: JS, wasmBinary: WASM}));
    (window as any).touchncOcct = {loadEditAssets};
    expect(loadEditAssets).not.toHaveBeenCalled();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'plate-hole-boss.step')));
    const base = buildStepModel((await occtImportJs()).ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'p', 'local');
    const statuses: string[] = [];
    const r = await applyModelEdits(bytes, [{kind: 'diameter', faceId: 8, diameterMm: 6.6, hole: true}], meshLayout(base),
        s => statuses.push(s));
    expect(editEngineRequested()).toBe(true);
    expect(loadEditAssets).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['Loading local model edit engine\u2026', 'Starting the model edit engine\u2026', 'Applying model edits\u2026']);
    expect(r.failures).toEqual([]);
    expect(alignEdgeIds(base, buildStepModel(r.result, 'p', 'local')).faces[7].radius).toBeCloseTo(3.3, 2);
    // the engine stays loaded
    await applyModelEdits(bytes, [], meshLayout(base));
    expect(loadEditAssets).toHaveBeenCalledTimes(1);
  });

  test('[R251] asset lookup: Electron IPC, then window.occtBaseUrl, same-origin /occt/, then the pinned CDN; HTML error pages are rejected', async () => {
    (window as any).touchncOcct = {loadEditAssets: jest.fn(async () => ({jsText: '<html>', wasmBinary: new Uint8Array(8)}))};
    (window as any).occtBaseUrl = 'https://mirror.example/occt';
    const urls: string[] = [];
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      urls.push(url);
      if (!url.startsWith('https://cdn.')) return {ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0)};
      return {
        ok: true, status: 200,
        text: async () => FAKE_EDIT_JS,
        arrayBuffer: async () => WASM_HEADER,
      };
    });
    const assets = await acquireEditEngineAssets();
    expect(assets.wasmBinary.byteLength).toBe(8);
    expect(urls).toEqual([
      'https://mirror.example/occt/replicad_single.js', 'https://mirror.example/occt/replicad_single.wasm',
      './occt/replicad_single.js', './occt/replicad_single.wasm',
      `${EDIT_ENGINE_CDN_BASE}replicad_single.js`, `${EDIT_ENGINE_CDN_BASE}replicad_single.wasm`,
    ]);
    expect(EDIT_ENGINE_CDN_BASE).toBe('https://cdn.jsdelivr.net/npm/replicad-opencascadejs@1.2.1/dist/');

    // Direct ArrayBuffer from Electron IPC
    (window as any).touchncOcct = {
      loadEditAssets: jest.fn(async () => ({jsText: FAKE_EDIT_JS, wasmBinary: WASM_HEADER})),
    };
    expect((await acquireEditEngineAssets()).wasmBinary).toBe(WASM_HEADER);

    // Electron IPC throws, wasm 500 error, invalid wasm header, invalid js
    (window as any).touchncOcct = {
      loadEditAssets: jest.fn(async () => { throw new Error('IPC down'); }),
    };
    (window as any).occtBaseUrl = 'https://mirror.example/occt/';
    (globalThis as any).fetch = jest.fn(async (url: string): Promise<any> => {
      if (url.startsWith('https://mirror.example/')) {
        if (url.endsWith('.js')) return {ok: true, status: 200, text: async () => FAKE_EDIT_JS};
        return {ok: false, status: 500};
      }
      if (url.startsWith('./occt/')) {
        if (url.endsWith('.js')) return {ok: true, status: 200, text: async () => FAKE_EDIT_JS};
        return {ok: true, status: 200, arrayBuffer: async () => new Uint8Array(8).buffer}; // invalid wasm
      }
      return {ok: true, status: 200, text: async () => '<!doctype html>', arrayBuffer: async () => WASM_HEADER};
    });
    await expect(acquireEditEngineAssets()).rejects.toThrow('Could not load the model edit engine');
  });

  test('[R251] setEditApplierForTests overrides applyModelEdits without loading the engine', async () => {
    const fakeRes = {result: {success: true, meshes: []}, failures: [], volumeMm3: 0};
    const applier = jest.fn(async () => fakeRes);
    setEditApplierForTests(applier);
    expect(await applyModelEdits(new Uint8Array([1]), [], [])).toBe(fakeRes);
    expect(editEngineRequested()).toBe(false);
    setEditApplierForTests(undefined);
  });

  test('[R251] Web Worker runner lifecycle: init, apply, per-call error, crash recovery, dispose, and fallback', async () => {
    (globalThis as any).Worker = FakeEditWorker;
    const revokeMock = jest.fn();
    URL.createObjectURL = jest.fn(() => 'blob:fake-edit');
    URL.revokeObjectURL = revokeMock;
    (window as any).touchncOcct = {
      loadEditAssets: jest.fn(async () => ({jsText: FAKE_EDIT_JS, wasmBinary: WASM_HEADER.slice(0)})),
    };

    const fakeRes = {result: {success: true, meshes: []}, failures: [], volumeMm3: 0};
    const p1 = applyModelEdits(new Uint8Array([1, 2]), [], []);
    await new Promise(r => setTimeout(r, 0));
    expect(editEngineRequested()).toBe(true);
    expect(FakeEditWorker.instances).toHaveLength(1);
    const w1 = FakeEditWorker.instances[0];
    expect(w1.posted[0].type).toBe('init');

    w1.emitMessage({type: 'ready'});
    await new Promise(r => setTimeout(r, 0));
    expect(w1.posted[1].type).toBe('apply');
    // Unknown ID is ignored
    w1.emitMessage({type: 'result', id: 999, result: fakeRes});
    w1.emitMessage({type: 'result', id: w1.posted[1].id, result: fakeRes});
    expect(await p1).toEqual(fakeRes);

    // Worker returns per-request error
    const p2 = applyModelEdits(new Uint8Array([3]), [], []);
    await new Promise(r => setTimeout(r, 0));
    w1.emitMessage({type: 'error', id: w1.posted[2].id, error: 'fillet failed'});
    await expect(p2).rejects.toThrow('fillet failed');

    // Worker crash after init rejects pending call and resets runnerPromise
    const p3 = applyModelEdits(new Uint8Array([4]), [], []);
    await new Promise(r => setTimeout(r, 0));
    w1.emitError('worker crashed');
    await expect(p3).rejects.toThrow('worker crashed');
    expect(w1.terminated).toBe(true);
    expect(editEngineRequested()).toBe(false);
    expect(revokeMock).toHaveBeenCalledWith('blob:fake-edit');

    // Reset disposes active worker and fails pending apply
    const p4 = applyModelEdits(new Uint8Array([5]), [], []);
    await new Promise(r => setTimeout(r, 0));
    const w2 = FakeEditWorker.instances[1];
    w2.emitMessage({type: 'ready'});
    await new Promise(r => setTimeout(r, 0));
    resetEditEngineForTests();
    await expect(p4).rejects.toThrow('Model edit engine stopped');
    expect(w2.terminated).toBe(true);

    // Worker init-error / onerror before ready / constructor throw fall back to main thread,
    // and if main-thread instantiation fails on fake assets, runnerPromise clears so retry works
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    FakeEditWorker.instances = [];
    const pInitErr = applyModelEdits(new Uint8Array([6]), [], []);
    await new Promise(r => setTimeout(r, 0));
    FakeEditWorker.instances[0].emitMessage({type: 'init-error', error: 'init failed'});
    await expect(pInitErr).rejects.toThrow();
    expect(editEngineRequested()).toBe(false);

    FakeEditWorker.instances = [];
    const pEarlyCrash = applyModelEdits(new Uint8Array([7]), [], []);
    await new Promise(r => setTimeout(r, 0));
    FakeEditWorker.instances[0].emitError('');
    await expect(pEarlyCrash).rejects.toThrow();
    expect(editEngineRequested()).toBe(false);

    FakeEditWorker.throwOnConstruct = true;
    await expect(applyModelEdits(new Uint8Array([8]), [], [])).rejects.toThrow();
    expect(editEngineRequested()).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
