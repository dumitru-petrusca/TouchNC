/**
 * @jest-environment node
 */
import {DropboxClient, DropboxError} from './dropbox';
import {
  exportFixturesToDropbox, fetchFixturesFromDropbox, fixtureExportJson, FIXTURES_DROPBOX_PATH, parseFixtureExport,
} from './fixtureDropbox';
import {DEFAULT_FIXTURES} from '../cam/fixtures';

function client(over: Partial<Record<'overwriteFile' | 'download', jest.Mock>>) {
  return {overwriteFile: jest.fn(), download: jest.fn(), ...over} as unknown as DropboxClient;
}

describe('[R310] [R311] fixture library Dropbox export/import (fixtureDropbox.ts)', () => {
  test('[E301] [R310] [C8] export writes {version: 1, exportedAt, fixtures} to /TouchNC/fixtures.json', async () => {
    const overwriteFile = jest.fn().mockResolvedValue({});
    await exportFixturesToDropbox(client({overwriteFile}), DEFAULT_FIXTURES);
    expect(FIXTURES_DROPBOX_PATH).toBe('/TouchNC/fixtures.json');
    expect(overwriteFile).toHaveBeenCalledWith('/TouchNC/fixtures.json', expect.any(Uint8Array));
    const js = JSON.parse(new TextDecoder().decode(overwriteFile.mock.calls[0][1]));
    expect(js.version).toBe(1);
    expect(new Date(js.exportedAt).toISOString()).toBe(js.exportedAt);
    expect(js.fixtures).toEqual(JSON.parse(JSON.stringify(DEFAULT_FIXTURES)));
    expect(JSON.parse(fixtureExportJson([], new Date('2026-12-25T00:00:00Z'))))
        .toEqual({version: 1, exportedAt: '2026-12-25T00:00:00.000Z', fixtures: []});
  });

  test('[E302] [R311] [M80] import validates: invalid JSON, version, fixtures, duplicate IDs, no fixtures or no file', async () => {
    const ok = DEFAULT_FIXTURES[0];
    expect(parseFixtureExport(JSON.stringify({version: 1, fixtures: [ok]}))).toEqual([ok]);
    expect(() => parseFixtureExport('{')).toThrow('Invalid fixtures.json: not JSON');
    expect(() => parseFixtureExport(JSON.stringify({version: 2, fixtures: [ok]})))
        .toThrow('Invalid fixtures.json: expected {version: 1, fixtures: [...]}');
    expect(() => parseFixtureExport(JSON.stringify({version: 1, fixtures: [ok, {...ok, id: 'b', jawWidthMm: 0}]})))
        .toThrow('Invalid fixtures.json: fixture 2 is invalid');
    expect(() => parseFixtureExport(JSON.stringify({version: 1, fixtures: [ok, ok]})))
        .toThrow('Invalid fixtures.json: duplicate fixture ID kurt-4');
    expect(() => parseFixtureExport(JSON.stringify({version: 1, fixtures: []}))).toThrow('Invalid fixtures.json: no fixtures');
    const download = jest.fn()
        .mockRejectedValueOnce(new DropboxError('path/not_found/...', 409))
        .mockRejectedValueOnce(new DropboxError('too_many_requests', 429))
        .mockResolvedValueOnce({bytes: new TextEncoder().encode(JSON.stringify({version: 1, fixtures: [ok]}))});
    await expect(fetchFixturesFromDropbox(client({download}))).rejects.toThrow('No fixtures.json in Dropbox \u2014 export first');
    await expect(fetchFixturesFromDropbox(client({download}))).rejects.toThrow('too_many_requests');
    expect(await fetchFixturesFromDropbox(client({download}))).toEqual([ok]);
    expect(download).toHaveBeenCalledWith('/TouchNC/fixtures.json');
  });
});
