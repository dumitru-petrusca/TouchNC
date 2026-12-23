import {
  acquireOcctAssets, isValidOcctScript, isValidWasmBinary, OCCT_CDN_BASE, parseStepBytes,
  resetOcctLoaderForTests, setStepParserForTests,
} from './occtLoader';
import type {OcctResult} from './stepModel';

const VALID_JS = 'var occtimportjs = () => Promise.resolve({ ReadStepFile: () => ({ success: true, meshes: [] }) });';
const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;
const FAKE_RESULT: OcctResult = {success: true, meshes: []};

class FakeWorker {
  static instances: FakeWorker[] = [];
  static throwOnConstruct = false;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  posted: any[] = [];
  terminated = false;

  constructor(public url: string) {
    if (FakeWorker.throwOnConstruct) {
      throw new Error('Worker blocked');
    }
    FakeWorker.instances.push(this);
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

describe('OpenCascade on-demand asset loader (occtLoader.ts)', () => {
  const origFetch = globalThis.fetch;
  const origWorker = globalThis.Worker;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    resetOcctLoaderForTests();
    FakeWorker.instances = [];
    FakeWorker.throwOnConstruct = false;
    delete (window as any).touchncOcct;
    delete (window as any).occtBaseUrl;
  });

  afterEach(() => {
    resetOcctLoaderForTests();
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    delete (window as any).touchncOcct;
    delete (window as any).occtBaseUrl;
  });

  test('[R96] [D9] validates script and WASM headers, rejecting HTML 404 fallbacks', () => {
    expect(isValidOcctScript(VALID_JS)).toBe(true);
    expect(isValidOcctScript('<!DOCTYPE html><html>404</html>')).toBe(false);
    expect(isValidOcctScript('')).toBe(false);

    expect(isValidWasmBinary(VALID_WASM)).toBe(true);
    expect(isValidWasmBinary(Uint8Array.from(Buffer.from('<!DOCTYPE html>')).buffer)).toBe(false);
    expect(isValidWasmBinary(new ArrayBuffer(4))).toBe(false);
  });

  test('[R96] [D9] [N1] prefers Electron IPC preload bridge before any network fetch (Uint8Array and ArrayBuffer)', async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock as any;

    // Uint8Array subarray with non-zero byteOffset
    const padded = new Uint8Array(12);
    padded.set(new Uint8Array(VALID_WASM), 2);
    const sub = padded.subarray(2, 10);
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: sub})),
    };
    const assets1 = await acquireOcctAssets();
    expect(assets1.jsText).toBe(VALID_JS);
    expect(assets1.wasmBinary.byteLength).toBe(8);
    expect(isValidWasmBinary(assets1.wasmBinary)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Direct ArrayBuffer passthrough
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: VALID_WASM})),
    };
    const assets2 = await acquireOcctAssets();
    expect(assets2.wasmBinary).toBe(VALID_WASM);
  });

  test('[R96] [D9] falls back past invalid/throwing IPC, window.occtBaseUrl, ./occt/, to CDN and validates both JS and WASM', async () => {
    // Electron IPC throws -> falls through to occtBaseUrl (without trailing slash) -> fails invalid WASM -> ./occt/ fails 500 on wasm -> CDN succeeds
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => { throw new Error('IPC error'); }),
    };
    (window as any).occtBaseUrl = 'https://mirror.example/occt';
    const requested: string[] = [];
    const statuses: string[] = [];
    globalThis.fetch = jest.fn(async (url: string): Promise<any> => {
      requested.push(url);
      if (url.startsWith('https://mirror.example/occt/')) {
        if (url.endsWith('.js')) return {ok: true, status: 200, text: async () => VALID_JS};
        return {ok: true, status: 200, arrayBuffer: async () => new Uint8Array(10).buffer}; // bad wasm magic
      }
      if (url.startsWith('./occt/')) {
        if (url.endsWith('.js')) return {ok: true, status: 200, text: async () => VALID_JS};
        return {ok: false, status: 500};
      }
      if (url == `${OCCT_CDN_BASE}occt-import-js.js`) return {ok: true, status: 200, text: async () => VALID_JS};
      if (url == `${OCCT_CDN_BASE}occt-import-js.wasm`) return {ok: true, status: 200, arrayBuffer: async () => VALID_WASM.slice(0)};
      return {ok: false, status: 404};
    }) as any;

    const assets = await acquireOcctAssets(s => statuses.push(s));
    expect(assets.jsText).toBe(VALID_JS);
    expect(requested).toContain('https://mirror.example/occt/occt-import-js.js');
    expect(requested).toContain('./occt/occt-import-js.wasm');
    expect(requested).toContain(`${OCCT_CDN_BASE}occt-import-js.wasm`);
    expect(statuses.length).toBeGreaterThanOrEqual(3);

    // Invalid assets from Electron IPC and invalid JS from fetch
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: '<html>bad</html>', wasmBinary: VALID_WASM})),
    };
    (window as any).occtBaseUrl = 'https://mirror.example/occt/';
    globalThis.fetch = jest.fn(async (url: string): Promise<any> => {
      if (url.endsWith('.js')) return {ok: true, status: 200, text: async () => '<html>bad</html>'};
      return {ok: true, status: 200, arrayBuffer: async () => VALID_WASM.slice(0)};
    }) as any;
    await expect(acquireOcctAssets()).rejects.toThrow(/Invalid occt-import-js\.js/);
  });

  test('[R96] [D9] throws a clear error when all OpenCascade sources are unreachable', async () => {
    globalThis.fetch = jest.fn(async () => ({ok: false, status: 503})) as any;
    await expect(acquireOcctAssets()).rejects.toThrow(/Could not load OpenCascade WASM/);
  });

  test('[R96] setStepParserForTests overrides parseStepBytes without loading assets', async () => {
    const custom = jest.fn(async () => FAKE_RESULT);
    setStepParserForTests(custom);
    const res = await parseStepBytes(new Uint8Array([1, 2, 3]));
    expect(res).toBe(FAKE_RESULT);
    expect(custom).toHaveBeenCalledTimes(1);
    setStepParserForTests(undefined);
  });

  test('[R96] [D9] Web Worker runner initializes once, caches across parses, handles parse errors, crashes, and reset', async () => {
    (globalThis as any).Worker = FakeWorker;
    const revokeMock = jest.fn();
    URL.createObjectURL = jest.fn(() => 'blob:fake-occt');
    URL.revokeObjectURL = revokeMock;
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: VALID_WASM.slice(0)})),
    };

    const statuses: string[] = [];
    const p1 = parseStepBytes(new Uint8Array([10, 20]), s => statuses.push(s));
    await new Promise(r => setTimeout(r, 0));
    expect(FakeWorker.instances).toHaveLength(1);
    const w1 = FakeWorker.instances[0];
    expect(w1.posted[0].type).toBe('init');

    // Ready -> sends parse message
    w1.emitMessage({type: 'ready'});
    await new Promise(r => setTimeout(r, 0));
    expect(w1.posted[1].type).toBe('parse');
    // Unknown ID is safely ignored
    w1.emitMessage({type: 'result', id: 999, result: FAKE_RESULT});
    w1.emitMessage({type: 'error', id: 999, error: 'ignored'});
    w1.emitMessage({type: 'result', id: w1.posted[1].id, result: FAKE_RESULT});
    expect(await p1).toEqual(FAKE_RESULT);
    expect(statuses).toContain('Initializing OpenCascade\u2026');
    expect(statuses).toContain('Parsing STEP geometry\u2026');

    // Second call reuses the warm worker; worker parse error rejects only that call
    const p2 = parseStepBytes(new Uint8Array([30]));
    await new Promise(r => setTimeout(r, 0));
    expect(FakeWorker.instances).toHaveLength(1);
    w1.emitMessage({type: 'error', id: w1.posted[2].id, error: 'bad step'});
    await expect(p2).rejects.toThrow('bad step');

    // Worker crash (onerror after init) rejects in-flight parse and resets cache so next call creates a fresh worker
    const p3 = parseStepBytes(new Uint8Array([40]));
    await new Promise(r => setTimeout(r, 0));
    w1.emitError('oom');
    await expect(p3).rejects.toThrow('oom');
    expect(w1.terminated).toBe(true);
    expect(revokeMock).toHaveBeenCalledWith('blob:fake-occt');

    // Next call spawns a new worker; resetOcctLoaderForTests() disposes and fails pending parse
    const p4 = parseStepBytes(new Uint8Array([50]));
    await new Promise(r => setTimeout(r, 0));
    expect(FakeWorker.instances).toHaveLength(2);
    const w2 = FakeWorker.instances[1];
    w2.emitMessage({type: 'ready'});
    await new Promise(r => setTimeout(r, 0));
    resetOcctLoaderForTests();
    await expect(p4).rejects.toThrow('OpenCascade worker stopped');
    expect(w2.terminated).toBe(true);
  });

  test('[R96] [D9] falls back to main thread when Worker fails to construct, fails init, or is unavailable', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: VALID_WASM.slice(0)})),
    };

    // 1. Worker constructor throws -> falls back to main thread runner
    (globalThis as any).Worker = FakeWorker;
    FakeWorker.throwOnConstruct = true;
    URL.createObjectURL = jest.fn(() => 'blob:fake-occt');
    URL.revokeObjectURL = jest.fn();
    expect(await parseStepBytes(new Uint8Array([1]))).toEqual(FAKE_RESULT);
    expect(warnSpy).toHaveBeenCalled();

    // 2. Worker emits init-error -> falls back to main thread runner
    resetOcctLoaderForTests();
    FakeWorker.throwOnConstruct = false;
    FakeWorker.instances = [];
    const pInitErr = parseStepBytes(new Uint8Array([2]));
    await new Promise(r => setTimeout(r, 0));
    FakeWorker.instances[0].emitMessage({type: 'init-error', error: 'wasm bad'});
    expect(await pInitErr).toEqual(FAKE_RESULT);

    // 3. Worker emits onerror before ready -> falls back to main thread runner
    resetOcctLoaderForTests();
    FakeWorker.instances = [];
    const pErr = parseStepBytes(new Uint8Array([3]));
    await new Promise(r => setTimeout(r, 0));
    FakeWorker.instances[0].emitError('');
    expect(await pErr).toEqual(FAKE_RESULT);

    // 4. Asset failure clears runnerPromise so a later retry can succeed
    resetOcctLoaderForTests();
    (globalThis as any).Worker = undefined;
    (window as any).touchncOcct = undefined;
    globalThis.fetch = jest.fn(async () => ({ok: false, status: 500})) as any;
    await expect(parseStepBytes(new Uint8Array([4]))).rejects.toThrow(/Could not load OpenCascade WASM/);

    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: VALID_WASM.slice(0)})),
    };
    expect(await parseStepBytes(new Uint8Array([5]))).toEqual(FAKE_RESULT);
    warnSpy.mockRestore();
  });
});
