import {
  EMPTY_NAME, extractToolParams, getToolHolder, isEmpty, isMeasured, referenceToolNumber, TOOL_COUNT, ToolParams, tools,
} from '../machine/tools';
import {ToolHolder} from '../machine/toolHolders';
import {DropboxClient} from './dropbox';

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
