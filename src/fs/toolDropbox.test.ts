/**
 * @jest-environment node
 */
jest.mock('../machine/tools', () => {
  const {DEFAULT_HOLDERS} = jest.requireActual('../machine/toolHolders');
  const EMPTY_NAME = '--';
  const KEYS = ['type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes',
    'tipAngleDeg', 'taperAngleDeg', 'material', 'stickoutMm', 'holderId'];
  const tools: any[] = Array.from({length: 16}, (_, n) => ({number: n, name: EMPTY_NAME, offset: 0}));
  const extractToolParams = (e: any) => Object.fromEntries(KEYS.filter(k => e?.[k] != undefined).map(k => [k, e[k]]));
  return {
    EMPTY_NAME, TOOL_COUNT: 15, tools, extractToolParams,
    measured: new Set<number>(),
    isEmpty: (n: number) => tools[n].name == EMPTY_NAME && Object.keys(extractToolParams(tools[n])).length == 0,
    isMeasured: jest.fn((n: number) => jest.requireMock('../machine/tools').measured.has(n)),
    referenceToolNumber: jest.fn(() => 1),
    getToolHolder: (id: string) => DEFAULT_HOLDERS.find((h: any) => h.id == id),
  };
});

import {DropboxClient} from './dropbox';
import {exportToolsToDropbox, TOOLS_DROPBOX_PATH, toolTableExport, toolTableExportJson, toolTableHash} from './toolDropbox';
import * as toolsModule from '../machine/tools';
import {currentModal} from '../machine/modal';
import {DEFAULT_HOLDERS} from '../machine/toolHolders';

const mock = toolsModule as unknown as {tools: any[]; measured: Set<number>; referenceToolNumber: jest.Mock};

function setTable() {
  mock.tools.forEach((t, n) => {
    for (const k of Object.keys(t)) delete t[k];
    Object.assign(t, {number: n, name: '--', offset: 0});
  });
  mock.measured.clear();
  Object.assign(mock.tools[1], {name: '6mm flat', offset: 0, type: 'FLAT', diameterMm: 6, holderId: 'er32'});
  Object.assign(mock.tools[2], {name: '3mm ball', offset: -2.5, type: 'BALL', diameterMm: 3, stickoutMm: 20,
    holderId: 'er16'});
  Object.assign(mock.tools[4], {name: '--', offset: 0, type: 'DRILL', diameterMm: 5, holderId: 'er16'});
  Object.assign(mock.tools[5], {name: 'mystery', offset: 1.25, holderId: 'no-such-holder'});
  mock.measured.add(1);
  mock.measured.add(2);
  mock.referenceToolNumber.mockReturnValue(1);
}

describe('tool table Dropbox export (toolDropbox.ts)', () => {
  beforeEach(setTable);

  test('[E292] [R304] [C8] export JSON: version, mm units, reference tool, all 15 slots and referenced holders only', () => {
    currentModal.units = 'G20';
    try {
      const doc = toolTableExport(new Date('2026-12-25T10:00:00Z'));
      expect(doc).toMatchObject({version: 1, exportedAt: '2026-12-25T10:00:00.000Z', units: 'mm', referenceTool: 1});
      expect(doc.tools).toHaveLength(15);
      expect(doc.tools.map(t => t.number)).toEqual(Array.from({length: 15}, (_, i) => i + 1));
      // offsets stay in mm under G20
      expect(doc.tools[1]).toEqual({number: 2, name: '3mm ball', offsetMm: -2.5, measured: true, type: 'BALL',
        diameterMm: 3, stickoutMm: 20, holderId: 'er16'});
      expect(doc.tools[0]).toMatchObject({number: 1, name: '6mm flat', offsetMm: 0, measured: true});
      // empty slots are included with name "--"
      expect(doc.tools[2]).toEqual({number: 3, name: '--', offsetMm: 0, measured: false});
      expect(doc.tools[14]).toEqual({number: 15, name: '--', offsetMm: 0, measured: false});
      // geometry-only slot keeps its "--" name and geometry; unmeasured offset is still exported
      expect(doc.tools[3]).toMatchObject({number: 4, name: '--', type: 'DRILL', measured: false});
      expect(doc.tools[4]).toMatchObject({number: 5, name: 'mystery', offsetMm: 1.25, measured: false});
      // holders: only referenced, existing library holders, each once
      expect(doc.holders.map(h => h.id)).toEqual(['er32', 'er16']);
      const er16 = DEFAULT_HOLDERS.find(h => h.id == 'er16')!;
      expect(doc.holders[1]).toEqual(JSON.parse(JSON.stringify(
          {id: er16.id, name: er16.name, ...(er16.style ? {style: er16.style} : {}), segments: er16.segments})));
    } finally {
      currentModal.units = 'G21';
    }
  });

  test('[R304] referenceTool follows the master reference slot ([R283])', () => {
    mock.referenceToolNumber.mockReturnValue(7);
    expect(toolTableExport().referenceTool).toBe(7);
  });

  test('[R304] [R315] referenceZ is exported only while the reference tool is measured', () => {
    mock.tools[0].offset = -50;
    expect(toolTableExport().referenceZ).toBe(-50);
    mock.measured.delete(1);
    expect(toolTableExport()).not.toHaveProperty('referenceZ');
    mock.tools[0].offset = 0;
  });

  test('[R316] the table hash ignores exportedAt and sub-micron noise but sees edits', () => {
    const a = toolTableHash(toolTableExport(new Date('2026-01-01T00:00:00Z')));
    expect(toolTableHash(toolTableExport(new Date('2026-06-01T00:00:00Z')))).toBe(a);
    mock.tools[2].offset = -2.50001;
    expect(toolTableHash(toolTableExport())).toBe(a);
    mock.tools[2].offset = -2.6;
    expect(toolTableHash(toolTableExport())).not.toBe(a);
  });

  test('[R304] export text is UTF-8 JSON with 2-space indent', () => {
    const text = toolTableExportJson(new Date('2026-12-25T10:00:00Z'));
    expect(text.startsWith('{\n  "version": 1,\n  "exportedAt": "2026-12-25T10:00:00.000Z",\n  "units": "mm"')).toBe(true);
  });

  test('[E292] [R304] [C8] uploads /TouchNC/tools.json via overwrite and returns the non-empty slot count', async () => {
    const overwriteFile = jest.fn().mockResolvedValue({});
    const n = await exportToolsToDropbox({overwriteFile} as unknown as DropboxClient);
    expect(TOOLS_DROPBOX_PATH).toBe('/TouchNC/tools.json');
    expect(overwriteFile).toHaveBeenCalledTimes(1);
    expect(overwriteFile).toHaveBeenCalledWith('/TouchNC/tools.json', expect.any(Uint8Array));
    const js = JSON.parse(new TextDecoder().decode(overwriteFile.mock.calls[0][1]));
    expect(js.tools).toHaveLength(15);
    expect(n).toBe(4);  // T1, T2, T4 (geometry only), T5
  });
});
