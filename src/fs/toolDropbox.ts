import {
  EMPTY_NAME, extractToolParams, getToolHolder, isEmpty, isMeasured, referenceToolNumber, ReplaceToolSpec,
  sanitizeToolParams, TOOL_COUNT, ToolParams, tools,
} from '../machine/tools';
import {sanitizeHolder, ToolHolder} from '../machine/toolHolders';
import {DropboxClient, DropboxError} from './dropbox';

/** Fixed Dropbox file of the tool table export, from the API root ([R304], [C8]). */
export const TOOLS_DROPBOX_PATH = '/TouchNC/tools.json';
/** `version` of the tool table export format ([R304]). */
export const TOOLS_EXPORT_VERSION = 1;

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
  tools: ExportedTool[];
  holders: Pick<ToolHolder, 'id' | 'name' | 'style' | 'segments'>[];
}

/**
 * Snapshot of the current (live, cached or offline draft) tool table: all `T1`–`T{@link TOOL_COUNT}`
 * slots (empty ones named `--`), offsets in mm regardless of `G20`, and only the library holders a
 * slot references ([R304]).
 */
export function toolTableExport(now: Date = new Date()): ToolTableExport {
  const out: ExportedTool[] = [];
  const holderIds: string[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const entry = tools[n];
    const params = extractToolParams(entry);
    out.push({
      number: n,
      name: isEmpty(n) || !entry.name ? EMPTY_NAME : entry.name,
      offsetMm: entry.offset,
      measured: isMeasured(n),
      ...params,
    });
    if (params.holderId && !holderIds.includes(params.holderId)) holderIds.push(params.holderId);
  }
  const holders = holderIds
      .map(id => getToolHolder(id))
      .filter((h): h is ToolHolder => !!h)
      .map(({id, name, style, segments}) => ({id, name, ...(style ? {style} : {}), segments}));
  return {
    version: TOOLS_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    units: 'mm',
    referenceTool: referenceToolNumber(),
    tools: out,
    holders,
  };
}

/** The export file text: UTF-8 JSON with 2-space indent ([R304]). */
export function toolTableExportJson(now: Date = new Date()): string {
  return JSON.stringify(toolTableExport(now), null, 2);
}

/** Number of non-empty slots the export would contain ([R304], [M76]). */
export function exportedToolCount(): number {
  let n = 0;
  for (let i = 1; i <= TOOL_COUNT; i++) if (!isEmpty(i)) n++;
  return n;
}

/** [M77] when `tools.json` does not exist in Dropbox ([R307]). */
export const TOOLS_EXPORT_MISSING = 'No tools.json in Dropbox \u2014 export first';

/** A validated import ([R307]): defined slots to install (offsets dropped), holders to merge, count. */
export interface ToolTableImport {
  tools: ReplaceToolSpec[];
  holders: ToolHolder[];
  count: number;
}

const PARAM_KEYS: (keyof ToolParams)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes', 'tipAngleDeg',
  'taperAngleDeg', 'material', 'stickoutMm', 'holderId',
];

function invalid(why: string): Error {
  return new Error(`Invalid tools.json: ${why}`);
}

/**
 * Parses and validates an export file for import ([R307]): `version: 1`, `tools` slots `1`–`15` with
 * firmware-safe names and valid [R122] geometry (at most one `PROBE`), and `holders` sanitized like
 * [R295]. `offsetMm` and `measured` are ignored: imported lengths are never trusted. Throws [M77]
 * `Invalid tools.json: …`.
 */
export function parseToolTableExport(text: string): ToolTableImport {
  let js: any;
  try {
    js = JSON.parse(text);
  } catch {
    throw invalid('not JSON');
  }
  if (!js || typeof js != 'object' || js.version !== TOOLS_EXPORT_VERSION || !Array.isArray(js.tools)
      || (js.holders != null && !Array.isArray(js.holders))) {
    throw invalid('expected {version: 1, tools: [...]}');
  }
  const specs: ReplaceToolSpec[] = [];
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
    if (trimmed != EMPTY_NAME || Object.keys(params).length) specs.push({number: n, name: trimmed, ...params});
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
  specs.sort((a, b) => a.number - b.number);
  return {tools: specs, holders, count: specs.length};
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
 * Writes the tool table to {@link TOOLS_DROPBOX_PATH}, replacing any earlier export ([R304]).
 * Resolves with the number of non-empty slots exported; never writes to the controller.
 */
export async function exportToolsToDropbox(client: DropboxClient): Promise<number> {
  const doc = toolTableExport();
  const count = doc.tools.filter(t => !isEmpty(t.number)).length;
  await client.overwriteFile(TOOLS_DROPBOX_PATH, new TextEncoder().encode(JSON.stringify(doc, null, 2)));
  return count;
}
