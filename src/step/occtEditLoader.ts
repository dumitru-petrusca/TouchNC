import type {EngineEdit, EngineMeshLayout, EngineResult} from './occtEditEngine';
import {createEditEngine, instantiateOcct, isValidEditEngineScript, prepareOcctScript} from './occtEditEngine';
import {isValidWasmBinary} from './occtLoader';

/**
 * On-demand loader of the model edit engine ([R251], [D17]): full OpenCascade
 * (`replicad-opencascadejs`, ~23 MB WASM) in a Blob Web Worker, with a main-thread fallback. It is
 * never bundled into `index.html.gz` and never fetched at startup ([N1]): only when a STEP file with
 * model edits opens or the first edit is made. Asset lookup order:
 *  1. Electron IPC (`window.touchncOcct.loadEditAssets()`), for offline `file://` builds;
 *  2. optional override base URL (`window.occtBaseUrl`);
 *  3. same-origin `./occt/` (local simulator, proxy or dev server);
 *  4. pinned jsDelivr CDN (when served straight from the ESP32).
 */

export const EDIT_ENGINE_VERSION = '1.2.1';
export const EDIT_ENGINE_CDN_BASE = `https://cdn.jsdelivr.net/npm/replicad-opencascadejs@${EDIT_ENGINE_VERSION}/dist/`;
export const EDIT_ENGINE_JS = 'replicad_single.js';
export const EDIT_ENGINE_WASM = 'replicad_single.wasm';

export interface EditEngineAssets {
  jsText: string
  wasmBinary: ArrayBuffer
}

interface EditEngineWindow extends Window {
  touchncOcct?: { loadEditAssets?(): Promise<{ jsText: string, wasmBinary: ArrayBuffer | Uint8Array }> }
  occtBaseUrl?: string
}

export type EditApplier = (bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[],
                           onStatus?: (status: string) => void, linearDeflection?: number) => Promise<EngineResult>;

function exactBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

async function fetchFromBase(baseUrl: string): Promise<EditEngineAssets> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const [jsRes, wasmRes] = await Promise.all([fetch(`${base}${EDIT_ENGINE_JS}`), fetch(`${base}${EDIT_ENGINE_WASM}`)]);
  if (!jsRes.ok) throw new Error(`HTTP ${jsRes.status} loading ${EDIT_ENGINE_JS} from ${base}`);
  if (!wasmRes.ok) throw new Error(`HTTP ${wasmRes.status} loading ${EDIT_ENGINE_WASM} from ${base}`);
  const [jsText, wasmBinary] = await Promise.all([jsRes.text(), wasmRes.arrayBuffer()]);
  if (!isValidEditEngineScript(jsText)) throw new Error(`Invalid ${EDIT_ENGINE_JS} response from ${base}`);
  if (!isValidWasmBinary(wasmBinary)) throw new Error(`Invalid ${EDIT_ENGINE_WASM} response from ${base}`);
  return {jsText, wasmBinary};
}

/** Acquires the edit engine's script and WASM following the [R251] lookup order. */
export async function acquireEditEngineAssets(onStatus?: (status: string) => void): Promise<EditEngineAssets> {
  const win = (typeof window != 'undefined' ? window : undefined) as EditEngineWindow | undefined;
  const errors: string[] = [];
  if (win?.touchncOcct?.loadEditAssets) {
    try {
      onStatus?.('Loading local model edit engine\u2026');
      const raw = await win.touchncOcct.loadEditAssets();
      const wasmBinary = exactBuffer(raw.wasmBinary);
      if (isValidEditEngineScript(raw.jsText) && isValidWasmBinary(wasmBinary)) return {jsText: raw.jsText, wasmBinary};
      errors.push('Electron IPC returned invalid edit engine assets');
    } catch (e) {
      errors.push(`Electron IPC: ${e}`);
    }
  }
  const bases: Array<{ label: string, url: string }> = [];
  if (win?.occtBaseUrl) bases.push({label: 'model edit engine', url: win.occtBaseUrl});
  if (typeof location != 'undefined' && /^https?:$/i.test(location.protocol)) bases.push({label: 'local model edit engine', url: './occt/'});
  bases.push({label: 'model edit engine from CDN', url: EDIT_ENGINE_CDN_BASE});
  for (const b of bases) {
    try {
      onStatus?.(`Loading ${b.label}\u2026`);
      return await fetchFromBase(b.url);
    } catch (e) {
      errors.push(String(e));
    }
  }
  throw new Error(`Could not load the model edit engine (${errors[errors.length - 1] ?? 'offline'})`);
}

interface EditRunner {
  apply(bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[], linearDeflection?: number): Promise<EngineResult>
  dispose(): void
}

/** The worker script: the module as a classic script, the engine from its source text, a message loop. */
function workerSource(jsText: string): string {
  return `${prepareOcctScript(jsText)}
const engine = (${createEditEngine.toString()})();
let ocPromise = null;
self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    try {
      ocPromise = Module({
        instantiateWasm: (imports, done) => {
          WebAssembly.instantiate(msg.wasmBinary, imports).then(r => done(r.instance));
          return {};
        },
        print: () => {},
        printErr: () => {},
      });
      await ocPromise;
      self.postMessage({type: 'ready'});
    } catch (e) {
      self.postMessage({type: 'init-error', error: String(e && e.message || e)});
    }
    return;
  }
  if (msg.type === 'apply') {
    try {
      const oc = await ocPromise;
      const r = engine.applyEditsWithOcct(oc, new Uint8Array(msg.buffer), msg.edits, msg.layout, msg.linearDeflection);
      const transfer = [];
      for (const m of r.result.meshes) {
        transfer.push(m.attributes.position.array.buffer, m.attributes.normal.array.buffer, m.index.array.buffer);
      }
      self.postMessage({type: 'result', id: msg.id, result: r}, transfer);
    } catch (e) {
      self.postMessage({type: 'error', id: msg.id, error: String(e && e.message || e)});
    }
  }
};`;
}

function createWorkerRunner(assets: EditEngineAssets, onFatal: () => void): Promise<EditRunner> {
  const url = URL.createObjectURL(new Blob([workerSource(assets.jsText)], {type: 'text/javascript'}));
  let worker: Worker;
  try {
    worker = new Worker(url);
  } catch (e) {
    URL.revokeObjectURL(url);
    return Promise.reject(e);
  }
  let nextId = 1;
  const pending = new Map<number, { resolve: (r: EngineResult) => void, reject: (e: Error) => void }>();
  const failAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  const cleanup = () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
  return new Promise<EditRunner>((resolveInit, rejectInit) => {
    let ready = false;
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg.type == 'ready') {
        ready = true;
        resolveInit({
          apply(bytes, edits, layout, linearDeflection) {
            const id = nextId++;
            const copy = bytes.slice();
            return new Promise<EngineResult>((resolve, reject) => {
              pending.set(id, {resolve, reject});
              worker.postMessage({type: 'apply', id, buffer: copy.buffer, edits, layout, linearDeflection}, [copy.buffer]);
            });
          },
          dispose() {
            failAll(new Error('Model edit engine stopped'));
            cleanup();
          },
        });
      } else if (msg.type == 'init-error') {
        cleanup();
        onFatal();
        rejectInit(new Error(msg.error || 'Failed to initialize the model edit engine'));
      } else if (msg.type == 'result' || msg.type == 'error') {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.type == 'result') p.resolve(msg.result as EngineResult);
        else p.reject(new Error(msg.error || 'Model edit failed'));
      }
    };
    worker.onerror = (ev: ErrorEvent) => {
      const err = new Error(ev.message || 'Model edit engine crashed');
      cleanup();
      onFatal();
      if (!ready) rejectInit(err);
      else failAll(err);
    };
    const wasm = assets.wasmBinary.slice(0);
    worker.postMessage({type: 'init', wasmBinary: wasm}, [wasm]);
  });
}

async function createMainThreadRunner(assets: EditEngineAssets): Promise<EditRunner> {
  const oc = await instantiateOcct(assets.jsText, assets.wasmBinary);
  const engine = createEditEngine();
  return {
    apply: async (bytes, edits, layout, linearDeflection) => engine.applyEditsWithOcct(oc, bytes, edits, layout, linearDeflection),
    dispose() {
    },
  };
}

let runnerPromise: Promise<EditRunner> | undefined;
let testApplier: EditApplier | undefined;

async function ensureRunner(onStatus?: (status: string) => void): Promise<EditRunner> {
  runnerPromise ??= (async () => {
    const assets = await acquireEditEngineAssets(onStatus);
    onStatus?.('Starting the model edit engine\u2026');
    if (typeof Worker != 'undefined' && typeof URL != 'undefined' && typeof URL.createObjectURL == 'function') {
      try {
        return await createWorkerRunner(assets, () => {
          runnerPromise = undefined;
        });
      } catch (e) {
        console.warn('Model edit worker unavailable, falling back to the main thread', e);
      }
    }
    return createMainThreadRunner(assets);
  })().catch(err => {
    runnerPromise = undefined;  // try again on the next edit
    throw err;
  });
  return runnerPromise;
}

/** Whether the edit engine was requested in this session (it never is without model edits, [R251]). */
export function editEngineRequested(): boolean {
  return runnerPromise != undefined;
}

/**
 * Applies model edits to STEP geometry (edit block stripped) in the layout of its base mesh ([R251]).
 * Loads the edit engine on first use.
 */
export async function applyModelEdits(bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[],
                                      onStatus?: (status: string) => void,
                                      linearDeflection?: number): Promise<EngineResult> {
  if (testApplier) return testApplier(bytes, edits, layout, onStatus, linearDeflection);
  const runner = await ensureRunner(onStatus);
  onStatus?.('Applying model edits\u2026');
  return runner.apply(bytes, edits, layout, linearDeflection);
}

/** Replaces the engine in unit tests; `undefined` restores normal loading. */
export function setEditApplierForTests(fn?: EditApplier) {
  testApplier = fn;
}

/** Stops the worker and forgets the loaded engine (tests). */
export function resetEditEngineForTests() {
  const prev = runnerPromise;
  runnerPromise = undefined;
  testApplier = undefined;
  prev?.then(r => r.dispose()).catch(() => undefined);
}
