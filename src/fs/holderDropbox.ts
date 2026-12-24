import {sanitizeHolder, ToolHolder} from '../machine/toolHolders';
import {DropboxClient, DropboxError} from './dropbox';

/** Fixed Dropbox file of the holder library export, from the API root ([R294], [C8]). */
export const HOLDERS_DROPBOX_PATH = '/TouchNC/holders.json';
/** `version` of the holder library export format ([R294]). */
export const HOLDERS_EXPORT_VERSION = 1;

/** [M70] when `holders.json` does not exist in Dropbox ([R295]). */
export const HOLDERS_EXPORT_MISSING = 'No holders.json in Dropbox \u2014 export first';

/** The export file text: `{version: 1, exportedAt, holders}` with stored segments ([R294]). */
export function holderExportJson(holders: readonly ToolHolder[], now: Date = new Date()): string {
  return JSON.stringify({
    version: HOLDERS_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    holders: holders.map(({id, name, style, segments}) => ({id, name, ...(style ? {style} : {}), segments})),
  }, null, 2);
}

/**
 * Parses and sanitizes an export file ([R295]); legacy flange stacks migrate like `tools.json`.
 * Throws [M70] `Invalid holders.json: …` when the JSON, version or any holder is invalid, an ID
 * repeats, or there are no holders.
 */
export function parseHolderExport(text: string): ToolHolder[] {
  let js: any;
  try {
    js = JSON.parse(text);
  } catch {
    throw new Error('Invalid holders.json: not JSON');
  }
  if (!js || typeof js != 'object' || js.version !== HOLDERS_EXPORT_VERSION || !Array.isArray(js.holders)) {
    throw new Error('Invalid holders.json: expected {version: 1, holders: [...]}');
  }
  const out: ToolHolder[] = [];
  const ids = new Set<string>();
  js.holders.forEach((raw: unknown, i: number) => {
    const h = sanitizeHolder(raw);
    if (!h) throw new Error(`Invalid holders.json: holder ${i + 1} is invalid`);
    if (ids.has(h.id)) throw new Error(`Invalid holders.json: duplicate holder ID ${h.id}`);
    ids.add(h.id);
    out.push(h);
  });
  if (out.length == 0) throw new Error('Invalid holders.json: no holders');
  return out;
}

/** Writes the library to {@link HOLDERS_DROPBOX_PATH}, replacing any earlier export ([R294]). */
export async function exportHoldersToDropbox(client: DropboxClient, holders: readonly ToolHolder[]): Promise<void> {
  await client.overwriteFile(HOLDERS_DROPBOX_PATH, new TextEncoder().encode(holderExportJson(holders)));
}

/** Downloads and parses {@link HOLDERS_DROPBOX_PATH} ([R295]); a missing file throws [M70]. */
export async function fetchHoldersFromDropbox(client: DropboxClient): Promise<ToolHolder[]> {
  let bytes: Uint8Array;
  try {
    bytes = (await client.download(HOLDERS_DROPBOX_PATH)).bytes;
  } catch (e) {
    if (e instanceof DropboxError && e.status == 409 && /not_found/.test(e.message)) {
      throw new Error(HOLDERS_EXPORT_MISSING);
    }
    throw e;
  }
  return parseHolderExport(new TextDecoder().decode(bytes));
}
