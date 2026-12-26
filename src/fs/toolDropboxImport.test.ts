import {TextDecoder, TextEncoder} from 'util';
import {DropboxClient, DropboxError} from './dropbox';
import {fetchToolTableFromDropbox, parseToolTableExport, TOOLS_EXPORT_MISSING} from './toolDropbox';

Object.assign(globalThis, {TextDecoder, TextEncoder});  // jsdom lacks them

const holder = {id: 'my-shrink', name: 'My shrink', segments: [{heightMm: 30, bottomDiameterMm: 20, topDiameterMm: 24}]};
const doc = (over: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, exportedAt: '2026-12-25T10:00:00.000Z', units: 'mm', referenceTool: 1,
  tools: [
    {number: 1, name: '6mm flat', offsetMm: 0, measured: true, type: 'FLAT', diameterMm: 6},
    {number: 2, name: '3mm ball', offsetMm: -2.5, measured: true, type: 'BALL', diameterMm: 3, holderId: 'my-shrink'},
    {number: 3, name: '--', offsetMm: 0, measured: false},
    {number: 4, name: '--', offsetMm: 7, measured: false, type: 'DRILL', diameterMm: 5},
  ],
  holders: [holder],
  ...over,
});
const client = (download: jest.Mock) => ({download} as unknown as DropboxClient);

describe('tool table Dropbox import parsing (toolDropbox.ts)', () => {
  test('[E296] [R307] valid file: defined slots with names and geometry, holders sanitized, offsets dropped', () => {
    const res = parseToolTableExport(doc());
    expect(res.count).toBe(3);
    expect(res.tools).toEqual([
      {number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6},
      {number: 2, name: '3mm ball', type: 'BALL', diameterMm: 3, holderId: 'my-shrink'},
      {number: 4, name: '--', type: 'DRILL', diameterMm: 5},
    ]);
    // imported offsets and measured flags are never carried over
    for (const t of res.tools) {
      expect(t).not.toHaveProperty('offsetMm');
      expect(t).not.toHaveProperty('measured');
    }
    expect(res.holders.map(h => h.id)).toEqual(['my-shrink']);
  });

  test('[E397] [R307] version 1 and 2 are accepted; a holderId may name a library holder instead of a file holder', () => {
    expect(parseToolTableExport(doc({version: 2})).count).toBe(3);
    const res = parseToolTableExport(doc({version: 2, holders: [],
      tools: [{number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6, holderId: 'er16'}]}));
    expect(res.tools).toEqual([{number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6, holderId: 'er16'}]);
    expect(res.holders).toEqual([]);
  });

  test('[E397] [R307] [M77] a holderId in neither the file nor the library rejects the file', () => {
    const text = doc({version: 2, tools: [{number: 2, name: '3mm ball', holderId: 'ghost'}]});
    expect(() => parseToolTableExport(text)).toThrow('Invalid tools.json: T2 uses unknown holder ghost');
  });

  test('[R315] [R307] lengths and referenceZ are returned separately; unusable offsets are unmeasured', () => {
    const res = parseToolTableExport(doc({referenceZ: -50}));
    expect(res.referenceZ).toBe(-50);
    expect(res.lengths).toEqual([
      {number: 1, offsetMm: 0, measured: true},
      {number: 2, offsetMm: -2.5, measured: true},
      {number: 4, offsetMm: 7, measured: false},
    ]);
    const bad = parseToolTableExport(doc({referenceZ: 'x', tools: [
      {number: 1, name: 'a', offsetMm: 'nope', measured: true},
      {number: 2, name: 'b', offsetMm: 1e6, measured: true},
      {number: 3, name: 'c', offsetMm: 1, measured: 'yes'},
    ]}));
    expect(bad.referenceZ).toBeUndefined();
    expect(bad.lengths.every(l => !l.measured)).toBe(true);
    expect(parseToolTableExport(doc()).referenceZ).toBeUndefined();  // older exports
  });

  test.each([
    ['{', 'Invalid tools.json: not JSON'],
    [JSON.stringify({version: 3, tools: []}), 'Invalid tools.json: expected {version: 1 or 2, tools: [...]}'],
    [JSON.stringify({version: 1}), 'Invalid tools.json: expected {version: 1 or 2, tools: [...]}'],
    [doc({holders: {}}), 'Invalid tools.json: expected {version: 1 or 2, tools: [...]}'],
    [doc({tools: [{number: 16, name: 'x'}]}), 'Invalid tools.json: tool 1 is invalid'],
    [doc({tools: [{number: 2, name: 'a'}, {number: 2, name: 'b'}]}), 'Invalid tools.json: duplicate tool T2'],
    [doc({tools: [{number: 1, name: 'a,b'}]}), 'Invalid tools.json: T1 has an invalid name'],
    [doc({tools: [{number: 1, name: 'x'.repeat(32)}]}), 'Invalid tools.json: T1 has an invalid name'],
    [doc({tools: [{number: 1, name: 'x', diameterMm: -3}]}), 'Invalid tools.json: T1 has an invalid diameterMm'],
    [doc({tools: [{number: 1, name: 'x', type: 'BANANA'}]}), 'Invalid tools.json: T1 has an invalid type'],
    [doc({tools: [{number: 1, name: 'p', type: 'PROBE'}, {number: 2, name: 'q', type: 'PROBE'}]}),
      'Invalid tools.json: more than one PROBE tool'],
    [doc({holders: [{id: 'bad', name: 'Bad', segments: []}]}), 'Invalid tools.json: holder 1 is invalid'],
    [doc({holders: [holder, holder]}), 'Invalid tools.json: duplicate holder ID my-shrink'],
  ])('[E296] [R307] [M77] invalid file is rejected: %s', (text, msg) => {
    expect(() => parseToolTableExport(text)).toThrow(msg);
  });

  test('[E296] [R307] [M77] missing file: "No tools.json in Dropbox — export first"', async () => {
    const download = jest.fn().mockRejectedValue(new DropboxError('path/not_found/...', 409));
    await expect(fetchToolTableFromDropbox(client(download))).rejects.toThrow(TOOLS_EXPORT_MISSING);
    expect(TOOLS_EXPORT_MISSING).toBe('No tools.json in Dropbox \u2014 export first');
    expect(download).toHaveBeenCalledWith('/TouchNC/tools.json');
  });

  test('[R307] other Dropbox errors pass through; a valid download parses', async () => {
    const err = new DropboxError('too_many_requests', 429);
    await expect(fetchToolTableFromDropbox(client(jest.fn().mockRejectedValue(err)))).rejects.toBe(err);
    const bytes = new TextEncoder().encode(doc());
    const res = await fetchToolTableFromDropbox(client(jest.fn().mockResolvedValue({bytes})));
    expect(res.count).toBe(3);
  });
});
