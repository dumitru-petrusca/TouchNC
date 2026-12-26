import type {OcctResult} from './stepModel';

/**
 * Lazy, on-demand OpenCascade (`occt-import-js`) loader and persistent Blob Web Worker.
 *
 * `occt-import-js` (~7.6 MB WASM) is NEVER bundled into `index.html.gz` ([N1], [D9]).
 * Assets are loaded only when the user actually opens a STEP file, trying in order:
 *  1. Electron IPC preload bridge (`window.touchncOcct.loadAssets()`) for offline `file://` builds;
 *  2. Optional override base URL (`window.occtBaseUrl`);
 *  3. Same-origin `./occt/` (local FluidNC simulator, proxy, or dev server);
 *  4. Pinned jsDelivr CDN fallback (when served straight from ESP32 SPIFFS).
 */

export const OCCT_VERSION = '0.0.23';
export const OCCT_CDN_BASE = `https://cdn.jsdelivr.net/npm/occt-import-js@${OCCT_VERSION}/dist/`;

export interface OcctAssets {
  jsText: string
  wasmBinary: ArrayBuffer
}

interface TouchncOcctBridge {
  loadAssets(): Promise<{ jsText: string, wasmBinary: ArrayBuffer | Uint8Array }>
}

interface OcctWindow extends Window {
  touchncOcct?: TouchncOcctBridge
  occtBaseUrl?: string
}

/** Tessellation options of `ReadStepFile` (absent: occt-import-js defaults, used for display). */
export interface StepTessellation {
  linearDeflectionType: 'absolute_value' | 'bounding_box_ratio'
  linearDeflection: number
  angularDeflection: number
}

export type StepParserFn = (bytes: Uint8Array, onStatus?: (status: string) => void, tessellation?: StepTessellation) => Promise<OcctResult>;

/** Verifies the WASM magic header `\0asm` so HTML 404/fallback pages are rejected cleanly. */
export function isValidWasmBinary(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 8) {
    return false;
  }
  const b = new Uint8Array(buf, 0, 4);
  return b[0] == 0x00 && b[1] == 0x61 && b[2] == 0x73 && b[3] == 0x6d;
}

/** Verifies the fetched script is `occt-import-js` rather than an HTML fallback page. */
export function isValidOcctScript(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.length > 0 && !trimmed.startsWith('<') && trimmed.includes('occtimportjs');
}

function toExactArrayBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (data instanceof ArrayBuffer) {
    return data;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return copy.buffer;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

async function fetchAssetsFromBase(baseUrl: string): Promise<OcctAssets> {
  const base = ensureTrailingSlash(baseUrl);
  const [jsRes, wasmRes] = await Promise.all([
    fetch(`${base}occt-import-js.js`),
    fetch(`${base}occt-import-js.wasm`),
  ]);
  if (!jsRes.ok) {
    throw new Error(`HTTP ${jsRes.status} loading occt-import-js.js from ${base}`);
  }
  if (!wasmRes.ok) {
    throw new Error(`HTTP ${wasmRes.status} loading occt-import-js.wasm from ${base}`);
  }
  const [jsText, wasmBinary] = await Promise.all([jsRes.text(), wasmRes.arrayBuffer()]);
  if (!isValidOcctScript(jsText)) {
    throw new Error(`Invalid occt-import-js.js response from ${base}`);
  }
  if (!isValidWasmBinary(wasmBinary)) {
    throw new Error(`Invalid occt-import-js.wasm response from ${base}`);
  }
  return {jsText, wasmBinary};
}

/** Acquires `occt-import-js.{js,wasm}` following the [R96] lookup order. */
export async function acquireOcctAssets(onStatus?: (status: string) => void): Promise<OcctAssets> {
  const win = (typeof window != 'undefined' ? window : undefined) as OcctWindow | undefined;
  const errors: string[] = [];

  if (win?.touchncOcct?.loadAssets) {
    try {
      onStatus?.('Loading local OpenCascade\u2026');
      const raw = await win.touchncOcct.loadAssets();
      const wasmBinary = toExactArrayBuffer(raw.wasmBinary);
      if (isValidOcctScript(raw.jsText) && isValidWasmBinary(wasmBinary)) {
        return {jsText: raw.jsText, wasmBinary};
      }
      errors.push('Electron IPC returned invalid OpenCascade assets');
    } catch (e) {
      errors.push(`Electron IPC: ${e}`);
    }
  }

  const candidateBases: Array<{ label: string, url: string }> = [];
  if (win?.occtBaseUrl) {
    candidateBases.push({label: 'OpenCascade', url: win.occtBaseUrl});
  }
  if (typeof location != 'undefined' && /^https?:$/i.test(location.protocol)) {
    candidateBases.push({label: 'local OpenCascade', url: './occt/'});
  }
  candidateBases.push({label: 'OpenCascade from CDN', url: OCCT_CDN_BASE});

  for (const candidate of candidateBases) {
    try {
      onStatus?.(`Loading ${candidate.label}\u2026`);
      return await fetchAssetsFromBase(candidate.url);
    } catch (e) {
      errors.push(String(e));
    }
  }

  throw new Error(`Could not load OpenCascade WASM (${errors[errors.length - 1] ?? 'offline'})`);
}

interface WorkerRunner {
  parse(bytes: Uint8Array, tessellation?: StepTessellation): Promise<OcctResult>
  dispose(): void
}

function buildWorkerSource(jsText: string): string {
  return `${jsText}\n
let occtPromise = null;
self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    try {
      occtPromise = occtimportjs({ wasmBinary: new Uint8Array(msg.wasmBinary) });
      await occtPromise;
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'init-error', error: String(err) });
    }
    return;
  }
  if (msg.type === 'parse') {
    try {
      const occt = await occtPromise;
      const result = occt.ReadStepFile(new Uint8Array(msg.buffer), msg.params);
      self.postMessage({ type: 'result', id: msg.id, result });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, error: String(err) });
    }
  }
};`;
}

function createWorkerRunner(assets: OcctAssets, onFatal: () => void): Promise<WorkerRunner> {
  const blobUrl = URL.createObjectURL(new Blob([buildWorkerSource(assets.jsText)], {type: 'text/javascript'}));
  let worker: Worker;
  try {
    worker = new Worker(blobUrl);
  } catch (e) {
    URL.revokeObjectURL(blobUrl);
    return Promise.reject(e);
  }

  let nextId = 1;
  const pending = new Map<number, { resolve: (r: OcctResult) => void, reject: (e: Error) => void }>();

  const failAll = (err: Error) => {
    for (const p of pending.values()) {
      p.reject(err);
    }
    pending.clear();
  };

  return new Promise<WorkerRunner>((resolveInit, rejectInit) => {
    let initialized = false;

    const cleanup = () => {
      worker.terminate();
      URL.revokeObjectURL(blobUrl);
    };

    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg.type == 'ready') {
        initialized = true;
        resolveInit({
          parse(bytes: Uint8Array, tessellation?: StepTessellation): Promise<OcctResult> {
            const id = nextId++;
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            return new Promise<OcctResult>((resolve, reject) => {
              pending.set(id, {resolve, reject});
              worker.postMessage(
                  {type: 'parse', id, buffer: copy.buffer, params: {linearUnit: 'millimeter', ...(tessellation ?? {})}},
                  [copy.buffer],
              );
            });
          },
          dispose() {
            failAll(new Error('OpenCascade worker stopped'));
            cleanup();
          },
        });
      } else if (msg.type == 'init-error') {
        cleanup();
        onFatal();
        rejectInit(new Error(msg.error || 'Failed to initialize OpenCascade'));
      } else if (msg.type == 'result') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p.resolve(msg.result as OcctResult);
        }
      } else if (msg.type == 'error') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p.reject(new Error(msg.error || 'OpenCascade parse error'));
        }
      }
    };

    worker.onerror = (ev: ErrorEvent) => {
      const err = new Error(ev.message || 'OpenCascade worker crashed');
      cleanup();
      onFatal();
      if (!initialized) {
        rejectInit(err);
      } else {
        failAll(err);
      }
    };

    // Transfer wasmBinary into the worker so it is not duplicated in memory.
    const wasmCopy = assets.wasmBinary.slice(0);
    worker.postMessage({type: 'init', wasmBinary: wasmCopy}, [wasmCopy]);
  });
}

async function createMainThreadRunner(assets: OcctAssets): Promise<WorkerRunner> {
  const factory = new Function(`${assets.jsText}\nreturn occtimportjs;`)() as (opts: { wasmBinary: Uint8Array }) => Promise<{
    ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } & Partial<StepTessellation>): OcctResult
  }>;
  const occt = await factory({wasmBinary: new Uint8Array(assets.wasmBinary)});
  return {
    async parse(bytes: Uint8Array, tessellation?: StepTessellation): Promise<OcctResult> {
      return occt.ReadStepFile(bytes, {linearUnit: 'millimeter', ...(tessellation ?? {})});
    },
    dispose() {
    },
  };
}

let runnerPromise: Promise<WorkerRunner> | undefined;
let testParserOverride: StepParserFn | undefined;

async function ensureRunner(onStatus?: (status: string) => void): Promise<WorkerRunner> {
  if (!runnerPromise) {
    runnerPromise = (async () => {
      const assets = await acquireOcctAssets(onStatus);
      onStatus?.('Initializing OpenCascade\u2026');
      if (typeof Worker != 'undefined' && typeof URL != 'undefined' && typeof URL.createObjectURL == 'function') {
        try {
          return await createWorkerRunner(assets, () => {
            runnerPromise = undefined;
          });
        } catch (e) {
          console.warn('OpenCascade worker unavailable, falling back to main thread', e);
        }
      }
      return await createMainThreadRunner(assets);
    })().catch(err => {
      runnerPromise = undefined;  // allow retrying on next file open
      throw err;
    });
  }
  return runnerPromise;
}

/**
 * Parses a STEP file's raw bytes into an `OcctResult` (always converted to millimetres), with the
 * default (display) tessellation or `tessellation` (the fine CAM model, [R352]).
 * OpenCascade WASM is fetched lazily on the first call and kept warm in a Web Worker.
 */
export async function parseStepBytes(bytes: Uint8Array, onStatus?: (status: string) => void,
                                     tessellation?: StepTessellation): Promise<OcctResult> {
  if (testParserOverride) {
    return testParserOverride(bytes, onStatus, tessellation);
  }
  const runner = await ensureRunner(onStatus);
  onStatus?.('Parsing STEP geometry\u2026');
  return runner.parse(bytes, tessellation);
}

/** Replaces the parser implementation in unit tests. Pass `undefined` to restore default loading. */
export function setStepParserForTests(fn?: StepParserFn) {
  testParserOverride = fn;
}

/** Stops any active worker and resets cached OpenCascade state (for tests). */
export function resetOcctLoaderForTests() {
  const prev = runnerPromise;
  runnerPromise = undefined;
  testParserOverride = undefined;
  prev?.then(r => r.dispose()).catch(() => {
  });
}
