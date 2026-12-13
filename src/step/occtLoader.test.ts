import {
  acquireOcctAssets, isValidOcctScript, isValidWasmBinary, OCCT_CDN_BASE, resetOcctLoaderForTests,
} from './occtLoader';

const VALID_JS = 'var occtimportjs = () => Promise.resolve({});';
const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;

describe('OpenCascade on-demand asset loader (occtLoader.ts)', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    resetOcctLoaderForTests();
    delete (window as any).touchncOcct;
    delete (window as any).occtBaseUrl;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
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

  test('[R96] [D9] [N1] prefers Electron IPC preload bridge before any network fetch', async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock as any;
    (window as any).touchncOcct = {
      loadAssets: jest.fn(async () => ({jsText: VALID_JS, wasmBinary: new Uint8Array(VALID_WASM)})),
    };

    const assets = await acquireOcctAssets();
    expect(assets.jsText).toBe(VALID_JS);
    expect(isValidWasmBinary(assets.wasmBinary)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('[R96] [D9] tries same-origin ./occt/ first, then falls back to jsDelivr CDN when local returns 404/HTML', async () => {
    const requested: string[] = [];
    globalThis.fetch = jest.fn(async (url: string): Promise<any> => {
      requested.push(url);
      if (url.startsWith('./occt/')) {
        return {ok: false, status: 404, text: async () => '<html>404</html>', arrayBuffer: async () => new ArrayBuffer(0)};
      }
      if (url == `${OCCT_CDN_BASE}occt-import-js.js`) {
        return {ok: true, status: 200, text: async () => VALID_JS};
      }
      if (url == `${OCCT_CDN_BASE}occt-import-js.wasm`) {
        return {ok: true, status: 200, arrayBuffer: async () => VALID_WASM.slice(0)};
      }
      return {ok: false, status: 404};
    }) as any;

    const assets = await acquireOcctAssets();
    expect(requested).toContain('./occt/occt-import-js.js');
    expect(requested).toContain(`${OCCT_CDN_BASE}occt-import-js.js`);
    expect(requested).toContain(`${OCCT_CDN_BASE}occt-import-js.wasm`);
    expect(assets.jsText).toBe(VALID_JS);
  });

  test('[R96] [D9] throws a clear error when all OpenCascade sources are unreachable', async () => {
    globalThis.fetch = jest.fn(async () => ({ok: false, status: 503})) as any;
    await expect(acquireOcctAssets()).rejects.toThrow(/Could not load OpenCascade WASM/);
  });
});
