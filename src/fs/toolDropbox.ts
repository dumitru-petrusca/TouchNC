import {
  EMPTY_NAME, extractToolParams, getToolHolder, getToolHolders, ImportedToolLength, isEmpty, isMeasured, referenceToolNumber,
  ReplaceToolSpec, sanitizeToolParams, TOOL_COUNT, ToolParams, tools, toolsReady,
} from '../machine/tools';
import {sanitizeHolder, ToolHolder} from '../machine/toolHolders';
import {controllerAddress} from '../machine/offlineTools';
import {isOffline} from '../http/connection';
import {firmware} from '../http/firmware';
import {DropboxClient, DropboxError} from './dropbox';

/** Fixed Dropbox file of the tool table export, from the API root ([R304], [C8]). */
export const TOOLS_DROPBOX_PATH = '/TouchNC/tools.json';
/** `version` of the tool table export format ([R304]); 2 carries the whole holder library. */
export const TOOLS_EXPORT_VERSION = 2;
/** Export versions an import accepts ([R307]): 1 (referenced holders only) and 2 (whole library). */
const IMPORT_VERSIONS: readonly unknown[] = [1, 2];

/** One exported slot ([R304]): mm offset, measured state and stored geometry. */
export interface ExportedTool extends ToolParams {
  number: number;
  name: string;
  offsetMm: number;
  measured: boolean;
}

/** The export document ([R304]). */
export interface ToolTableExport {
  version: number;
  exportedAt: string;
  units: 'mm';
  referenceTool: number;
  /** Machine Z (mm) of the measured reference tool ([R63]); absent while it is unmeasured ([R315]). */
  referenceZ?: number;
  tools: ExportedTool[];
  holders: Pick<ToolHolder, 'id' | 'name' | 'style' | 'segments'>[];
}

/**
 * Snapshot of the current (live, cached or offline draft) tool table: all `T1`–`T{@link TOOL_COUNT}`
 * slots (empty ones named `--`), offsets in mm regardless of `G20`, and the whole holder library
 * ([R304]). A `holderId` not in the library is left out (it means no holder, [R286]), so every
 * exported `holderId` resolves on import ([R307]).
 */
export function toolTableExport(now: Date = new Date()): ToolTableExport {
  const out: ExportedTool[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const entry = tools[n];
    const params = extractToolParams(entry);
    if (params.holderId && !getToolHolder(params.holderId)) delete params.holderId;
    out.push({
      number: n,
      name: isEmpty(n) || !entry.name ? EMPTY_NAME : entry.name,
      offsetMm: entry.offset,
      measured: isMeasured(n),
      ...params,
    });
  }
  const holders = getToolHolders()
      .map(({id, name, style, segments}) => ({id, name, ...(style ? {style} : {}), segments}));
  const ref = referenceToolNumber();
  return {
    version: TOOLS_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    units: 'mm',
    referenceTool: ref,
    ...(isMeasured(ref) && Number.isFinite(tools[0].offset) ? {referenceZ: tools[0].offset} : {}),
    tools: out,
    holders,
  };
}

/** The export file text: UTF-8 JSON with 2-space indent ([R304]). */
export function toolTableExportJson(now: Date = new Date()): string {
  return JSON.stringify(toolTableExport(now), null, 2);
}

/** Number of library holders the export would contain ([R304], [M76]). */
export function exportedHolderCount(): number {
  return getToolHolders().length;
}

/** Number of non-empty slots the export would contain ([R304], [M76]). */
export function exportedToolCount(): number {
  let n = 0;
  for (let i = 1; i <= TOOL_COUNT; i++) if (!isEmpty(i)) n++;
  return n;
}

/** [M77] when `tools.json` does not exist in Dropbox ([R307]). */
export const TOOLS_EXPORT_MISSING = 'No tools.json in Dropbox \u2014 export first';

/**
 * A validated import ([R307]): defined slots to install (without offsets), holders to merge, count,
 * and the file's lengths, which only a simulator import applies ([R315]).
 */
export interface ToolTableImport {
  tools: ReplaceToolSpec[];
  holders: ToolHolder[];
  count: number;
  /** Each defined slot's `offsetMm` and `measured` flag (`measured` false when the offset is unusable). */
  lengths: ImportedToolLength[];
  /** The file's reference machine Z in mm, when present and finite ([R315]). */
  referenceZ?: number;
}

/** Largest imported offset magnitude (mm) trusted by a simulator import ([R315]). */
const MAX_IMPORTED_OFFSET_MM = 10000;

const PARAM_KEYS: (keyof ToolParams)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes', 'tipAngleDeg',
  'taperAngleDeg', 'material', 'stickoutMm', 'holderId',
];

function invalid(why: string): Error {
  return new Error(`Invalid tools.json: ${why}`);
}

/**
 * Parses and validates an export file for import ([R307]): `version` 1 or 2, `tools` slots `1`–`15`
 * with firmware-safe names and valid [R122] geometry (at most one `PROBE`), `holders` sanitized like
 * `tools.json`, and every slot's `holderId` naming a holder in the file or the current library.
 * `offsetMm`, `measured` and `referenceZ` are returned separately and applied only by a simulator
 * import ([R315]); otherwise imported lengths are never trusted. Throws [M77] `Invalid tools.json: …`.
 */
export function parseToolTableExport(text: string): ToolTableImport {
  let js: any;
  try {
    js = JSON.parse(text);
  } catch {
    throw invalid('not JSON');
  }
  if (!js || typeof js != 'object' || !IMPORT_VERSIONS.includes(js.version) || !Array.isArray(js.tools)
      || (js.holders != null && !Array.isArray(js.holders))) {
    throw invalid('expected {version: 1 or 2, tools: [...]}');
  }
  const specs: ReplaceToolSpec[] = [];
  const lengths: ImportedToolLength[] = [];
  const seen = new Set<number>();
  let probes = 0;
  js.tools.forEach((raw: any, i: number) => {
    const n = raw?.number;
    if (!raw || typeof raw != 'object' || !Number.isInteger(n) || n < 1 || n > TOOL_COUNT) {
      throw invalid(`tool ${i + 1} is invalid`);
    }
    if (seen.has(n)) throw invalid(`duplicate tool T${n}`);
    seen.add(n);
    const name = raw.name ?? EMPTY_NAME;
    if (typeof name != 'string' || name.length > 31 || /[\x00-\x1f,;&#]/.test(name)) {
      throw invalid(`T${n} has an invalid name`);
    }
    const params = sanitizeToolParams(raw);
    for (const k of PARAM_KEYS) {
      if (raw[k] != null && params[k] == undefined) throw invalid(`T${n} has an invalid ${k}`);
    }
    if (params.type == 'PROBE' && ++probes > 1) throw invalid('more than one PROBE tool');
    const trimmed = name.trim() || EMPTY_NAME;
    if (trimmed != EMPTY_NAME || Object.keys(params).length) {
      specs.push({number: n, name: trimmed, ...params});
      const off = raw.offsetMm;
      const usable = typeof off == 'number' && Number.isFinite(off) && Math.abs(off) <= MAX_IMPORTED_OFFSET_MM;
      lengths.push({number: n, offsetMm: usable ? off : 0, measured: usable && raw.measured === true});
    }
  });
  const holders: ToolHolder[] = [];
  const ids = new Set<string>();
  (js.holders ?? []).forEach((raw: unknown, i: number) => {
    const h = sanitizeHolder(raw);
    if (!h) throw invalid(`holder ${i + 1} is invalid`);
    if (ids.has(h.id)) throw invalid(`duplicate holder ID ${h.id}`);
    ids.add(h.id);
    holders.push(h);
  });
  for (const t of specs) {
    if (t.holderId && !ids.has(t.holderId) && !getToolHolder(t.holderId)) {
      throw invalid(`T${t.number} uses unknown holder ${t.holderId}`);
    }
  }
  specs.sort((a, b) => a.number - b.number);
  lengths.sort((a, b) => a.number - b.number);
  const refZ = js.referenceZ;
  return {
    tools: specs, holders, count: specs.length, lengths,
    ...(typeof refZ == 'number' && Number.isFinite(refZ) && Math.abs(refZ) <= MAX_IMPORTED_OFFSET_MM
      ? {referenceZ: refZ} : {}),
  };
}

/** Downloads and validates {@link TOOLS_DROPBOX_PATH} ([R307]); a missing file throws [M77]. */
export async function fetchToolTableFromDropbox(client: DropboxClient): Promise<ToolTableImport> {
  let bytes: Uint8Array;
  try {
    bytes = (await client.download(TOOLS_DROPBOX_PATH)).bytes;
  } catch (e) {
    if (e instanceof DropboxError && e.status == 409 && /not_found/.test(e.message)) {
      throw new Error(TOOLS_EXPORT_MISSING);
    }
    throw e;
  }
  return parseToolTableExport(new TextDecoder().decode(bytes));
}

/**
 * Writes the tool table and holder library to {@link TOOLS_DROPBOX_PATH}, replacing any earlier
 * export ([R304]). Resolves with the numbers of non-empty slots and holders exported; never writes
 * to the controller.
 */
export async function exportToolsToDropbox(client: DropboxClient): Promise<{tools: number; holders: number}> {
  const doc = toolTableExport();
  const count = doc.tools.filter(t => !isEmpty(t.number)).length;
  await client.overwriteFile(TOOLS_DROPBOX_PATH, new TextEncoder().encode(JSON.stringify(doc, null, 2)));
  markToolTableExported(doc);
  return {tools: count, holders: doc.holders.length};
}

/**
 * Whether an import goes to the local simulator ([R315]): connected, and the last `[ESP800]` carried
 * `# simulator:yes` ([C4]). Offline or on any other controller, imported lengths are never applied.
 */
export function importTargetIsSimulator(): boolean {
  return firmware.simulator === true && !isOffline();
}

/** localStorage map `{<controller address>: <hash>}` of the last successful export or import ([R316]). */
const EXPORTED_HASH_KEY = 'touchnc.tools.exportedHash';

/** 53-bit string hash (cyrb53), hex. */
function hash(text: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/**
 * Hash of an export document without `exportedAt`, with lengths rounded to 0.001 mm so a controller
 * echo of the same offsets hashes the same ([R316]).
 */
export function toolTableHash(doc: ToolTableExport = toolTableExport()): string {
  const r = (v: number) => Math.round(v * 1000) / 1000;
  const {exportedAt: _ignored, ...rest} = doc;
  return hash(JSON.stringify({
    ...rest,
    ...(rest.referenceZ != undefined ? {referenceZ: r(rest.referenceZ)} : {}),
    tools: rest.tools.map(t => ({...t, offsetMm: r(t.offsetMm)})),
  }));
}

function exportedHashes(): Record<string, string> {
  try {
    const js = JSON.parse(localStorage.getItem(EXPORTED_HASH_KEY) ?? '{}');
    return js && typeof js == 'object' && !Array.isArray(js) ? js : {};
  } catch {
    return {};
  }
}

/** Records the table (default: the current one) as exported to this controller's address ([R316]). */
export function markToolTableExported(doc: ToolTableExport = toolTableExport()): void {
  try {
    localStorage.setItem(EXPORTED_HASH_KEY, JSON.stringify({...exportedHashes(), [controllerAddress()]: toolTableHash(doc)}));
  } catch { /* the reminder is advisory */ }
}

/**
 * [R316] Whether the tool table or holder library differs from the last successful export or import
 * made from this TouchNC for this controller address (never exported: whether any slot is defined). `false` while a
 * connected table is still loading.
 */
export function toolTableExportPending(): boolean {
  if (!isOffline() && !toolsReady()) return false;
  const last = exportedHashes()[controllerAddress()];
  if (last == undefined) return exportedToolCount() > 0;
  return last != toolTableHash();
}
