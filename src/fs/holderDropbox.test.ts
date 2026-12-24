/**
 * @jest-environment node
 */
import {DropboxClient, DropboxError} from './dropbox';
import {
  exportHoldersToDropbox, fetchHoldersFromDropbox, holderExportJson, HOLDERS_DROPBOX_PATH, parseHolderExport,
} from './holderDropbox';
import {DEFAULT_HOLDERS, FLANGE_SPECS, LEGACY_FLANGE_SEGMENTS, ToolHolder} from '../machine/toolHolders';

const body = {heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel' as const};

function client(over: Partial<Record<'overwriteFile' | 'download', jest.Mock>>) {
  return {overwriteFile: jest.fn(), download: jest.fn(), ...over} as unknown as DropboxClient;
}

describe('holder library Dropbox export/import (holderDropbox.ts)', () => {
  test('[E271] [R294] [C8] export writes {version: 1, exportedAt, holders} with stored segments to /TouchNC/holders.json', async () => {
    const overwriteFile = jest.fn().mockResolvedValue({});
    const holders = DEFAULT_HOLDERS.map(h => ({...h, segments: [...h.segments]}));
    await exportHoldersToDropbox(client({overwriteFile}), holders);
    expect(HOLDERS_DROPBOX_PATH).toBe('/TouchNC/holders.json');
    expect(overwriteFile).toHaveBeenCalledWith('/TouchNC/holders.json', expect.any(Uint8Array));
    const js = JSON.parse(new TextDecoder().decode(overwriteFile.mock.calls[0][1]));
    expect(js.version).toBe(1);
    expect(new Date(js.exportedAt).toISOString()).toBe(js.exportedAt);
    expect(js.holders).toHaveLength(13);
    const er16 = DEFAULT_HOLDERS.find(h => h.id == 'er16')!;
    expect(js.holders.find((h: ToolHolder) => h.id == 'er16')).toEqual(JSON.parse(JSON.stringify(er16)));
    expect(JSON.parse(holderExportJson([], new Date('2026-12-24T00:00:00Z'))))
        .toEqual({version: 1, exportedAt: '2026-12-24T00:00:00.000Z', holders: []});
  });

  test('[R295] [R287] import sanitizes holders and migrates legacy flange stacks', () => {
    const text = JSON.stringify({version: 1, holders: [
      {id: ' a ', name: 'A', style: 'COLLET', segments: [body, ...LEGACY_FLANGE_SEGMENTS.CAT40], extra: 1},
    ]});
    const [a] = parseHolderExport(text);
    expect(a).toEqual({id: 'a', name: 'A', style: 'collet', segments: [body, ...FLANGE_SPECS.CAT40.segments]});
  });

  test('[E273] [R295] [M70] invalid JSON, version, holders, duplicate IDs or no holders are rejected', () => {
    const ok = {id: 'a', name: 'A', segments: [body]};
    expect(() => parseHolderExport('{')).toThrow('Invalid holders.json: not JSON');
    expect(() => parseHolderExport(JSON.stringify({version: 2, holders: [ok]})))
        .toThrow('Invalid holders.json: expected {version: 1, holders: [...]}');
    expect(() => parseHolderExport(JSON.stringify({version: 1})))
        .toThrow('Invalid holders.json: expected {version: 1, holders: [...]}');
    expect(() => parseHolderExport(JSON.stringify({version: 1, holders: [ok, {id: 'b', name: 'B', segments: []}]})))
        .toThrow('Invalid holders.json: holder 2 is invalid');
    expect(() => parseHolderExport(JSON.stringify({version: 1, holders: [ok, ok]})))
        .toThrow('Invalid holders.json: duplicate holder ID a');
    expect(() => parseHolderExport(JSON.stringify({version: 1, holders: []})))
        .toThrow('Invalid holders.json: no holders');
  });

  test('[E273] [R295] [M70] a missing export file says to export first; other Dropbox errors pass through', async () => {
    const enc = (s: string) => ({bytes: new TextEncoder().encode(s), path: HOLDERS_DROPBOX_PATH, name: 'holders.json', rev: '1'});
    const download = jest.fn()
        .mockRejectedValueOnce(new DropboxError('path/not_found/...', 409))
        .mockRejectedValueOnce(new DropboxError('too_many_requests', 429))
        .mockResolvedValueOnce(enc(JSON.stringify({version: 1, holders: [{id: 'a', name: 'A', segments: [body]}]})));
    const c = client({download});
    await expect(fetchHoldersFromDropbox(c)).rejects.toThrow('No holders.json in Dropbox \u2014 export first');
    await expect(fetchHoldersFromDropbox(c)).rejects.toBeInstanceOf(DropboxError);
    expect(await fetchHoldersFromDropbox(c)).toEqual([{id: 'a', name: 'A', segments: [body]}]);
    expect(download).toHaveBeenCalledWith('/TouchNC/holders.json');
  });
});
