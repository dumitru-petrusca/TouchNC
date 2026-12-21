import * as fs from 'fs';
import * as path from 'path';
import {
  acquireEditEngineAssets, applyModelEdits, EDIT_ENGINE_CDN_BASE, editEngineRequested, resetEditEngineForTests,
} from './occtEditLoader';
import {buildStepModel, OcctResult} from './stepModel';
import {alignEdgeIds, meshLayout} from './modelEdits';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{ ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult }> = require('occt-import-js');

const DIST = path.join(__dirname, '..', '..', 'node_modules', 'replicad-opencascadejs', 'dist');
const JS = fs.readFileSync(path.join(DIST, 'replicad_single.js'), 'utf8');
const WASM = new Uint8Array(fs.readFileSync(path.join(DIST, 'replicad_single.wasm')));
const WASM_HEADER = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).buffer;

jest.setTimeout(60000);

afterEach(() => {
  resetEditEngineForTests();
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
        text: async () => 'async function Module(){instantiateWasm} export default Module;',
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

    (globalThis as any).fetch = jest.fn(async () => ({ok: true, status: 200, text: async () => '<!doctype html>', arrayBuffer: async () => WASM_HEADER}));
    await expect(acquireEditEngineAssets()).rejects.toThrow('Could not load the model edit engine');
  });
});
