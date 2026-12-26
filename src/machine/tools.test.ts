jest.mock('../http/http', () => ({
  GET_TOOL_TABLE_CMD: '$T',
  GET_PARSER_STATE_CMD: '$G',
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.reject('404')),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()}}));

import {sendCommandAndGetStatus, sendHttpRequest, writeFile} from '../http/http';
import {
  addTool, assembledToolLengthMm, autoToolName, checkToolOffsetConsistency, cleanName, clearTool, deleteToolHolder,
  effectiveToolParams, formatSignedOffset, formatSpindleToTipLength, formatToolSummary, getProbeTool, getToolHolder, getToolHolders,
  hasMeasuredTools, hasProbeTool, importToolHolders, initTools, isMeasured, isProbeTool, loadTool, loadToolParams,
  mdiSpindleBlockReason, mismatchedProgramTools, OFFSET_CONSISTENCY_TOLERANCE_MM, processTool, processTools,
  programProbeSpindleBlockReason, referenceToolNumber, replaceTools, resolveSlotHolder, sameHeightMeasurement, sameHeightMessage, sanitizeToolParams,
  saveToolHolder, setCurrentToolOffset, setToolParams, spindleToTipLengthMm, toolLengthOffsetCommand, toolReferenceRequired,
  tools, TOOLS_FILE_NAME, unmeasuredProgramTools, updateTool, validateToolStickout, zZeroToolCheck,
  CORNER_RADIUS_TYPES, defaultHolderFor, setToolType, TAPER_ANGLE_TYPES, TIP_ANGLE_TYPES, TOOL_TYPE_DEFAULTS,
  TOOL_TYPE_OPTIONS, toolTypeFill, ToolParams, extractToolParams,
} from './tools';
import {currentModal, ModalType} from './modal';
import {DEFAULT_HOLDERS, getDefaultHolder, holderShankFit, holderTotalHeight, splitFlange, withFlange} from './toolHolders';
import {buildModel, resolveToolHolder} from '../toolpath/gcodeModel';
import {Coordinate, ModalEvent, modalChannel, toolTableChannel} from '../events/eventbus';

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);

describe('tool table', () => {
  beforeEach(() => {
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    localStorage.clear();
    currentModal.units = 'G21';
  });

  test('a tool is measured once its length is measured; an old non-zero offset also counts', () => {
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,-4.2]');
    replaceTools([]);  // forget earlier measurements
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,-4.2]');
    expect(isMeasured(1)).toBe(false);  // the reference: only after measuring
    expect(isMeasured(2)).toBe(false);  // offset 0: unknown
    expect(isMeasured(3)).toBe(true);
    currentModal.tool = 1;
    setCurrentToolOffset(-50);  // T1 at machine Z -50: the reference
    currentModal.tool = 2;
    setCurrentToolOffset(-47.5);  // T2 2.5 mm shorter
    expect(isMeasured(1)).toBe(true);
    expect(isMeasured(2)).toBe(true);
    expect(sent()).toContain('$T2=ball,2.5');
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-50');
  });

  test('[E373] [R361] [M92] a manual measurement at the reference or previous tool height is suspicious', () => {
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,0;4,drill,0]');
    replaceTools([]);
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,0;4,drill,0]');
    currentModal.tool = 1;
    setCurrentToolOffset(-30);  // reference
    expect(sameHeightMeasurement(1, -30)).toBeUndefined();  // the reference itself never asks
    const same = sameHeightMeasurement(2, -30.004)!;
    expect(same).toEqual({tool: 1, z: -30, offset: expect.closeTo(-0.004, 6)});
    expect(sameHeightMessage(2, same)).toBe('T2 is at the same height as T1 (Z -30.000). Did you move Z to touch off this tool? Its offset would be -0.004.');
    expect(sameHeightMessage(2, {tool: 1, z: -30, offset: 0})).toBe('T2 is at the same height as T1 (Z -30.000). Did you move Z to touch off this tool? Its offset would be 0.000.');
    expect(sameHeightMeasurement(2, -25.5)).toBeUndefined();
    currentModal.tool = 2;
    setCurrentToolOffset(-25.5);
    // T3 at the height T2 was just measured at
    expect(sameHeightMeasurement(3, -25.495)).toEqual({tool: 2, z: -25.5, offset: expect.closeTo(4.505, 6)});
    expect(sameHeightMeasurement(2, -25.5)).toBeUndefined();  // re-measuring T2 itself
    expect(sameHeightMeasurement(3, -25.0)).toBeUndefined();
  });

  test('replacing the table with the program tools empties the other slots and forgets measurements', () => {
    replaceTools([{number: 1, name: '1/4 end mill'}, {number: 3, name: '60, deg V'}]);
    const s = sent();
    expect(s).toContain('$T1=1/4 end mill,0');
    expect(s).toContain('$T2=--,0');
    expect(s).toContain('$T3=60  deg V,0');  // no commas: the field separator
    expect(s.length).toBe(15);
    expect(isMeasured(1)).toBe(false);
  });

  test('clearing a tool', () => {
    currentModal.tool = 4;
    setCurrentToolOffset(10);
    clearTool(4);
    expect(sent()).toContain('$T4=--,0');
    tools[4].name = '--';
    tools[4].offset = 0;
    expect(isMeasured(4)).toBe(false);
  });

  test('[R59] loading a tool selects it, syncs G43.1, then asks for the parser state', async () => {
    loadTool(2);
    await new Promise(r => setTimeout(r, 0));
    expect(sent()).toEqual(['T2', 'G43.1 Z0', '$G']);
  });

  test('[E283] [R59] [R64] loadTool and setCurrentToolOffset sync G43.1 in G21 and G20 and update offset synchronously', async () => {
    const flush = () => new Promise(r => setTimeout(r, 0));
    replaceTools([]);
    processTools('[TOOLS:1,ref,0;4,6mm flat,0;5,3mm ball,0]');
    (sendCommandAndGetStatus as jest.Mock).mockClear();

    // Measure T1 (reference) at -50 -> $T1=ref,0 then G43.1 Z0
    currentModal.tool = 1;
    await setCurrentToolOffset(-50);
    expect(tools[1].offset).toBe(0);
    expect(sent()).toEqual(['$T1=ref,0', 'G43.1 Z0']);

    // Measure T4 at -70 (-20 mm) -> $T4=6mm flat,-20 then G43.1 Z-20; tools[4].offset updated synchronously
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.tool = 4;
    const p = setCurrentToolOffset(-70);
    expect(tools[4].offset).toBe(-20);
    expect(sent()).toEqual(['$T4=6mm flat,-20', 'G43.1 Z-20']);
    await p;

    // Load measured T4 in G21 -> T4, G43.1 Z-20, $G
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    loadTool(4);
    await flush();
    expect(sent()).toEqual(['T4', 'G43.1 Z-20', '$G']);

    // Load measured T4 in G20 -> converts -20 mm to inches (-0.7874)
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.units = 'G20';
    loadTool(4);
    await flush();
    expect(sent()).toEqual(['T4', 'G43.1 Z-0.7874', '$G']);

    // Measure T4 in G20 at -75.4 (-25.4 mm = -1 in) -> $T4=6mm flat,-1 then G43.1 Z-1
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await setCurrentToolOffset(-75.4);
    expect(tools[4].offset).toBeCloseTo(-25.4, 5);
    expect(sent()).toEqual(['$T4=6mm flat,-1', 'G43.1 Z-1']);
    currentModal.units = 'G21';

    // Load reference T1 and unmeasured T5 -> both sync G43.1 Z0
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    loadTool(1);
    await flush();
    expect(sent()).toEqual(['T1', 'G43.1 Z0', '$G']);

    (sendCommandAndGetStatus as jest.Mock).mockClear();
    loadTool(5);
    await flush();
    expect(sent()).toEqual(['T5', 'G43.1 Z0', '$G']);
  });

  test('[E283] [E284] [R300] [M75] toolLengthOffsetCommand and zZeroToolCheck require T<ref> for work-Z zeroing and allow non-ref only for tool measurement', async () => {
    const flush = () => new Promise(r => setTimeout(r, 0));
    replaceTools([]);
    for (let n = 1; n <= 15; n++) {
      tools[n].name = '--';
      tools[n].offset = 0;
    }
    processTools('[TOOLS:1,ref,0;4,6mm flat,0;15,--,0]');

    // T0 or out-of-range: unaffected
    expect(zZeroToolCheck(0)).toEqual({});
    expect(zZeroToolCheck(99)).toEqual({});
    expect(toolLengthOffsetCommand(0)).toBe('G43.1 Z0');

    // Before any tool or probe is measured, non-ref T4 is allowed with G43.1 Z0
    expect(zZeroToolCheck(4)).toEqual({tloCommand: 'G43.1 Z0'});
    expect(zZeroToolCheck(1)).toEqual({tloCommand: 'G43.1 Z0'});

    // Once T1 (reference) is measured, unmeasured non-ref T4 is blocked with [M75]
    currentModal.tool = 1;
    await setCurrentToolOffset(-50);
    expect(zZeroToolCheck(1)).toEqual({tloCommand: 'G43.1 Z0'});
    expect(zZeroToolCheck(4)).toEqual({
      block: 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.',
    });

    // Even AFTER measuring T4 (-20 mm), work-Z zeroing STILL requires T1; tool measurement opts in with allowNonReference
    currentModal.tool = 4;
    await setCurrentToolOffset(-70);
    expect(zZeroToolCheck(4)).toEqual({
      block: 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.',
    });
    expect(zZeroToolCheck(4, {allowNonReference: true})).toEqual({tloCommand: 'G43.1 Z-20'});
    currentModal.units = 'G20';
    expect(zZeroToolCheck(4, {allowNonReference: true})).toEqual({tloCommand: 'G43.1 Z-0.7874'});
    currentModal.units = 'G21';

    // Configuring T15 as PROBE invalidates prior measurements and requires T15 (blocks both T4 and T1)
    await setToolParams(15, {type: 'PROBE', diameterMm: 2});
    expect(zZeroToolCheck(15)).toEqual({tloCommand: 'G43.1 Z0'});
    expect(zZeroToolCheck(4)).toEqual({
      block: 'Cannot zero Z with T4 selected. Load reference tool T15 to zero Z.',
    });
    expect(zZeroToolCheck(1)).toEqual({
      block: 'Cannot zero Z with T1 selected. Load reference tool T15 to zero Z.',
    });

    // Invalidated slot: failed $T15= returns false and sends no G43.1; retry succeeds and sends G43.1 Z0
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.tool = 15;
    (sendCommandAndGetStatus as jest.Mock).mockRejectedValueOnce('Write failed');
    expect(await setCurrentToolOffset(-40)).toBe(false);
    expect(sent()).toEqual(['$T15=2mm probe,0']);
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    expect(await setCurrentToolOffset(-40)).toBe(true);
    await flush();
    expect(sent()).toEqual(['$T15=2mm probe,0', 'G43.1 Z0']);

    clearTool(15);
    replaceTools([]);
    currentModal.tool = 0;
  });

  test('names strip separators and fit in 31 chars (+ NUL)', () => {
    expect(cleanName('  a,b;c&d#e  ')).toBe('a b c d e');
    expect(cleanName('')).toBe('--');
    expect(cleanName('x'.repeat(40)).length).toBe(31);
  });

  test('tool offsets are sent in inches when G20 is active', async () => {
    processTools('[TOOLS:1,ref,0;2,endmill,25.4]');
    currentModal.units = 'G20';
    currentModal.tool = 1;
    setCurrentToolOffset(-50);
    currentModal.tool = 2;
    setCurrentToolOffset(-24.6);  // +25.4 mm = +1 inch
    expect(sent()).toContain('$T2=endmill,1');

    (sendCommandAndGetStatus as jest.Mock).mockClear();
    tools[2].offset = 12.7;  // 0.5 inch in mm
    await setToolParams(2, {type: 'FLAT', diameterMm: 12.7});
    expect(sent()).toEqual(['$T2=12.7mm flat,0.5']);
  });

  test('program tools carry the description written before their (TOOL ...) line', () => {
    const m = buildModel('(1/4 end mill)\n(TOOL T1 D=6.35)\nG1 Z-1 F100\n(TOOL T2 D=3)\nG1 Z-2\n', new Coordinate(0, 0, 0));
    expect(m.tools.map(t => [t.number, t.description])).toEqual([[1, '1/4 end mill'], [2, undefined]]);
  });

  test('unmeasured tool lengths only block programs that use more than one tool', () => {
    replaceTools([{number: 1, name: '1/4 end mill'}, {number: 2, name: 'ball'}]);
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0]');
    expect(unmeasuredProgramTools([])).toEqual([]);
    expect(unmeasuredProgramTools([1])).toEqual([]);
    expect(unmeasuredProgramTools([1, 1])).toEqual([]);
    expect(unmeasuredProgramTools([1, 2])).toEqual([1, 2]);
    currentModal.tool = 1;
    setCurrentToolOffset(-50);
    expect(unmeasuredProgramTools([1, 2])).toEqual([2]);
    currentModal.tool = 2;
    setCurrentToolOffset(-47.5);
    expect(unmeasuredProgramTools([1, 2])).toEqual([]);
  });

  test('[E60] [R122] structured parameters persist in tools.json, auto-generate firmware names while keeping Z offsets, and drop on $TT mismatch', async () => {
    (writeFile as jest.Mock).mockClear();
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    processTools('[TOOLS:1,1/4 flat,0;2,6mm endmill,-3.1;3,--,0]');

    await setToolParams(2, {
      type: 'WOODRUFF',
      diameterMm: 12,
      fluteLengthMm: 4,
      shankDiameterMm: 6,
      flutes: 6,
      material: 'Carbide',
    });
    // Editing geometry auto-generates the internal firmware name and preserves offset -3.1
    expect(sent()).toEqual(['$T2=12mm woodruff 4mm 6FL,-3.1']);
    expect(tools[2].offset).toBe(-3.1);
    expect(tools[2]).toMatchObject({
      name: '12mm woodruff 4mm 6FL', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4,
      shankDiameterMm: 6, flutes: 6, material: 'Carbide',
    });
    expect(formatToolSummary(2)).toBe('Woodruff \u00b7 \u00d812 \u00b7 \u21954 \u00b7 6FL');
    expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.any(String));
    const savedJson = JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)[1]);
    expect(savedJson.tools['2']).toMatchObject({
      name: '12mm woodruff 4mm 6FL', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6,
    });

    // Updating a field that doesn't change the auto-generated name does not resend $T2=
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await setToolParams(2, {material: 'HSS'});
    expect(sent()).toEqual([]);

    // Reloading tools.json re-attaches when $TT name matches
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify(savedJson));
    await loadToolParams();
    expect(tools[2].diameterMm).toBe(12);
    expect(tools[2].type).toBe('WOODRUFF');

    // External rename on controller drops stale geometry and falls back to name parsing
    processTools('[TOOLS:2,3mm drill,0]');
    expect(tools[2].diameterMm).toBeUndefined();
    expect(tools[2].type).toBeUndefined();
    expect(effectiveToolParams(2)).toMatchObject({type: 'DRILL', diameterMm: 3});

    // Editing geometry on an empty slot auto-generates the firmware name and saves tools.json
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    (writeFile as jest.Mock).mockClear();
    await setToolParams(3, {type: 'FLAT', diameterMm: 8, flutes: 3});
    expect(sent()).toEqual(['$T3=8mm flat 3FL,0']);
    expect(tools[3]).toMatchObject({name: '8mm flat 3FL', type: 'FLAT', diameterMm: 8, flutes: 3});
    expect(writeFile).toHaveBeenCalledWith(TOOLS_FILE_NAME, expect.stringContaining('"diameterMm": 8'));

    // Corner radius and tip angle appear in formatToolSummary and autoToolName
    await setToolParams(3, {type: 'V', diameterMm: 12.7, tipAngleDeg: 90, fluteLengthMm: 10, flutes: 4});
    expect(autoToolName(tools[3])).toBe('12.7mm v 90deg 4FL');
    expect(formatToolSummary(3)).toBe('V \u00b7 \u00d812.7 \u00b7 90\u00b0 \u00b7 \u219510 \u00b7 4FL');

    // Stale [TOOL:] echo while a newer geometry write is still in flight does not wipe newer geometry
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    (sendCommandAndGetStatus as jest.Mock)
        .mockImplementationOnce(() => new Promise<void>(r => { resolveFirst = r; }))
        .mockImplementationOnce(() => new Promise<void>(r => { resolveSecond = r; }));
    const p1 = setToolParams(3, {type: 'BULL', diameterMm: 10, cornerRadiusMm: 1, tipAngleDeg: undefined});
    const p2 = setToolParams(3, {diameterMm: 12});
    processTool('[TOOL:3,10mm bull R1 4FL,0]');
    expect(tools[3]).toMatchObject({name: '12mm bull R1 4FL', type: 'BULL', diameterMm: 12, cornerRadiusMm: 1});
    resolveFirst();
    resolveSecond();
    await Promise.all([p1, p2]);
    expect(formatToolSummary(3)).toBe('Bull \u00b7 \u00d812 \u00b7 R1 \u00b7 \u219510 \u00b7 4FL');

    // addTool with params + updateTool preserving offset + clearTool removing from tools.json
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await addTool(4, 'Bull 10', {type: 'BULL', diameterMm: 10, cornerRadiusMm: 1.5});
    expect(sent()).toEqual(['$T4=Bull 10,0']);
    tools[4].offset = 2.25;
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await updateTool(4, {params: {fluteLengthMm: 25}});
    expect(sent()).toEqual([]);  // geometry-only update never sends $T4=
    expect(tools[4]).toMatchObject({offset: 2.25, diameterMm: 10, cornerRadiusMm: 1.5, fluteLengthMm: 25});
    clearTool(4);
    expect(tools[4].diameterMm).toBeUndefined();
  });
  test('[R116] hasMeasuredTools is false when all offsets are zero and unmeasured, true when any tool is measured or offset', () => {
    replaceTools([]);
    for (let n = 1; n <= 15; n++) {
      tools[n].name = '--';
      tools[n].offset = 0;
    }
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;3,--,0]');
    expect(hasMeasuredTools()).toBe(false);

    // Non-zero firmware offset on T2 counts as measured
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,-12.5;3,--,0]');
    expect(hasMeasuredTools()).toBe(true);

    // Measuring T1 (reference, offset 0) also sets hasMeasuredTools
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;3,--,0]');
    expect(hasMeasuredTools()).toBe(false);
    currentModal.tool = 1;
    setCurrentToolOffset(-50);
    expect(hasMeasuredTools()).toBe(true);
  });
});

describe('initTools', () => {
  test('a $G report tells the tool table listeners only when the units or the current tool changed', () => {
    const listener = jest.fn();
    toolTableChannel.register(listener);
    initTools();
    const modal = (units: 'G20' | 'G21', tool: number, feedRate = 0) =>
        Object.assign(new ModalType(), {units, tool, feedRate});
    const report = (m: ModalType, previous: ModalType) => modalChannel.sendEvent(new ModalEvent(m, previous));
    try {
      report(modal('G21', 1, 100), modal('G21', 1, 0));  // only the feed rate
      expect(listener).not.toHaveBeenCalled();
      report(modal('G20', 1), modal('G21', 1));
      expect(listener).toHaveBeenCalledTimes(1);
      report(modal('G20', 2), modal('G20', 1));
      expect(listener).toHaveBeenCalledTimes(2);
      report(modal('G21', 3), modal('G20', 2));  // both: told once
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      toolTableChannel.unregister(listener);
    }
  });
});

describe('tool table cache ([R223])', () => {
  /** A fresh tools.ts (as after a page reload), started like main.ts does. */
  function reloadTools(): typeof import('./tools') {
    let fresh!: typeof import('./tools');
    jest.isolateModules(() => {
      fresh = require('./tools');
    });
    fresh.initTools();
    return fresh;
  }

  beforeEach(() => localStorage.clear());

  test('[E173] [R223] the table read from the controller is cached and restored after a reload without a controller', () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-2.5]');
    expect(JSON.parse(localStorage.getItem('touchnc.tools.cache')!).tools[0]).toMatchObject({number: 1, name: '6mm flat'});

    const fresh = reloadTools();
    expect(fresh.tools[1].name).toBe('6mm flat');
    expect(fresh.tools[2].name).toBe('3mm ball');
    expect(fresh.tools[2].offset).toBe(-2.5);
    expect(fresh.effectiveToolParams(1)).toMatchObject({type: 'FLAT', diameterMm: 6});
    expect(fresh.toolTableReported).toBe(false);  // the cache is not a controller read
  });

  test('[R223] structured parameters from tools.json are cached too', async () => {
    processTools('[TOOLS:3,12mm woodruff 4mm,0]');
    (sendHttpRequest as jest.Mock).mockReturnValueOnce(Promise.resolve(JSON.stringify({
      version: 1, tools: {3: {name: '12mm woodruff 4mm', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6}},
    })));
    await loadToolParams();

    const fresh = reloadTools();
    expect(fresh.tools[3]).toMatchObject({type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6});
  });

  test('[R223] nothing is cached before the controller\'s table was read; no cache leaves the slots empty', async () => {
    const fresh = reloadTools();
    expect(fresh.tools[1].name).toBe('--');
    await fresh.addTool(5, '3mm drill');  // a change, but no read yet
    expect(localStorage.getItem('touchnc.tools.cache')).toBeNull();
  });

  test('[R223] an unreadable cache leaves the slots empty', () => {
    localStorage.setItem('touchnc.tools.cache', '{broken');
    expect(reloadTools().tools[1].name).toBe('--');
  });

  test('[R259] [U89] getToolHolders lists holders alphabetically by name (natural, case-insensitive)', async () => {
    processTools('[TOOLS:1,6.35mm flat,0]');
    const seg = [{heightMm: 20, bottomDiameterMm: 20, topDiameterMm: 20, finish: 'steel' as const}];
    await saveToolHolder({id: 'zz', name: 'aa holder 10', segments: seg});
    await saveToolHolder({id: 'yy', name: 'AA holder 9', segments: seg});
    const names = getToolHolders().map(h => h.name);
    const sorted = [...names].sort((a, b) => a.localeCompare(b, undefined, {numeric: true, sensitivity: 'base'}));
    expect(names).toEqual(sorted);
    expect(names.indexOf('AA holder 9')).toBeLessThan(names.indexOf('aa holder 10'));
    await deleteToolHolder('zz');
    await deleteToolHolder('yy');
  });

  test('[E210] [R258] [R223] holders persist in tools.json and localStorage cache', async () => {
    processTools('[TOOLS:1,6.35mm flat,0]');
    (writeFile as jest.Mock).mockClear();

    const bad = await saveToolHolder({id: 'bad', name: 'No segments', segments: []});
    expect(bad.ok).toBe(false);

    const saved = await saveToolHolder({
      id: 'tts-3-8-weldon',
      name: 'TTS 3/8" Weldon',
      style: 'weldon',
      segments: [
        {heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'},
        {heightMm: 28, bottomDiameterMm: 38, topDiameterMm: 38, finish: 'dark'},
      ],
    });
    expect(saved.ok).toBe(true);
    expect(getToolHolders().map(h => h.id)).toContain('tts-3-8-weldon');
    expect(getToolHolders().some(h => h.id == 'er32')).toBe(true);
    expect(getToolHolder('tts-3-8-weldon')?.name).toBe('TTS 3/8" Weldon');

    const writtenJson = JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)[1]);
    expect(writtenJson.version).toBe(2);
    expect(writtenJson.holders.map((h: {id: string}) => h.id)).toEqual([...DEFAULT_HOLDERS.map(h => h.id), 'tts-3-8-weldon']);
    expect(writtenJson.holders.at(-1)).toMatchObject({id: 'tts-3-8-weldon', name: 'TTS 3/8" Weldon'});

    // Survives reload via localStorage cache ([R223])
    const fresh = reloadTools();
    expect(fresh.getToolHolder('tts-3-8-weldon')?.name).toBe('TTS 3/8" Weldon');

    // Survives reload via tools.json (and backwards-compatible with tools.json lacking holders)
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify(writtenJson));
    await loadToolParams();
    expect(getToolHolder('tts-3-8-weldon')?.segments).toHaveLength(2);

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
    expect(getToolHolders().map(h => h.id).sort()).toEqual(DEFAULT_HOLDERS.map(h => h.id).sort());
  });

  test('[E256] [R286] a never-saved library is seeded with the defaults; legacy custom holders follow them', async () => {
    const tts = {id: 'tts', name: 'TTS', segments: [{heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25}]};
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}, holders: [tts]}));
    await loadToolParams();
    expect(getToolHolders().map(h => h.id).sort()).toEqual([...DEFAULT_HOLDERS.map(h => h.id), 'tts'].sort());
    expect(getToolHolder('er16')).toEqual(getDefaultHolder('er16'));

    // A missing tools.json (404) seeds the defaults too
    (sendHttpRequest as jest.Mock).mockRejectedValueOnce({status: 404});
    await loadToolParams();
    expect(getToolHolders().map(h => h.id).sort()).toEqual(DEFAULT_HOLDERS.map(h => h.id).sort());

    // A cache written before [R286] (custom holders only, no holderLibrary flag) is seeded on restore
    localStorage.setItem('touchnc.tools.cache', JSON.stringify({
      tools: tools.slice(1).map(t => ({number: t.number, name: t.name, offset: t.offset})), saved: {}, holders: [tts],
    }));
    expect(reloadTools().getToolHolders().map(h => h.id).sort()).toEqual([...DEFAULT_HOLDERS.map(h => h.id), 'tts'].sort());
  });

  test('[E256] [R286] deleted defaults never return; an edited default persists', async () => {
    processTools('[TOOLS:1,6.35mm flat,0]');
    (writeFile as jest.Mock).mockClear();
    expect(await deleteToolHolder('er11')).toBe(true);
    const edited = await saveToolHolder({...getToolHolder('er16')!, name: 'ER16 long', segments: [
      {heightMm: 40, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
    ]});
    expect(edited.ok).toBe(true);
    const json = JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)[1]);
    expect(json.version).toBe(2);
    expect(json.holders.some((h: {id: string}) => h.id == 'er11')).toBe(false);
    expect(json.holders.find((h: {id: string}) => h.id == 'er16')).toMatchObject({name: 'ER16 long'});

    // Reload from the localStorage cache and from tools.json: er11 stays deleted, er16 stays edited
    const fresh = reloadTools();
    expect(fresh.getToolHolder('er11')).toBeUndefined();
    expect(fresh.getToolHolder('er16')?.name).toBe('ER16 long');
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify(json));
    await loadToolParams();
    expect(getToolHolder('er11')).toBeUndefined();
    expect(getToolHolder('er16')?.segments).toEqual([{heightMm: 40, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'}]);

    // Even an empty saved library stays empty
    for (const h of getToolHolders()) await deleteToolHolder(h.id);
    const empty = JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)[1]);
    expect(empty).toMatchObject({version: 2, holders: []});
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify(empty));
    await loadToolParams();
    expect(getToolHolders()).toEqual([]);

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
  });

  test('[E257] [R286] [R259] deleting a holder used by tools clears their holderId; unknown IDs resolve to no holder', async () => {
    processTools('[TOOLS:1,6.35mm flat,0;2,3mm ball,0]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6.35, stickoutMm: 25, holderId: 'er32'});
    await setToolParams(2, {type: 'BALL', diameterMm: 3, holderId: 'er32'});
    expect(resolveSlotHolder(1)?.holderName).toBe('ER32');
    expect(await deleteToolHolder('er32')).toBe(true);
    expect(tools[1].holderId).toBeUndefined();
    expect(tools[2].holderId).toBeUndefined();
    expect(resolveSlotHolder(1)).toBeUndefined();

    // A dangling ID (e.g. from an older tools.json) means no holder
    await setToolParams(1, {holderId: 'gone'});
    expect(getToolHolder('gone')).toBeUndefined();
    expect(resolveSlotHolder(1)).toBeUndefined();
    expect(await deleteToolHolder('gone')).toBe(false);

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
  });

  test('[E272] [R295] importToolHolders merges by ID in one tools.json write; slot holderIds stay; an invalid holder changes nothing', async () => {
    processTools('[TOOLS:1,6.35mm flat,0]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6.35, stickoutMm: 25, holderId: 'er16'});
    const before = getToolHolders().length;
    (writeFile as jest.Mock).mockClear();
    const seg = {heightMm: 30, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'nut' as const};
    const res = await importToolHolders([
      {id: 'er16', name: 'ER16 imported', segments: [seg]},
      {id: 'my-shrink', name: 'My shrink', style: 'chuck', segments: [seg]},
    ]);
    expect(res).toEqual({ok: true, added: 1, replaced: 1});
    expect(writeFile).toHaveBeenCalledTimes(1);
    const saved = JSON.parse((writeFile as jest.Mock).mock.calls[0][1]);
    expect(saved.holders).toHaveLength(before + 1);
    expect(getToolHolder('er16')?.name).toBe('ER16 imported');
    expect(getToolHolder('my-shrink')?.style).toBe('chuck');
    expect(getToolHolder('er32')).toBeDefined();
    expect(tools[1].holderId).toBe('er16');
    expect(resolveSlotHolder(1)?.holderName).toBe('ER16 imported');

    (writeFile as jest.Mock).mockClear();
    expect(await importToolHolders([{id: 'x', name: 'X', segments: [seg]}, {id: 'bad', name: 'Bad', segments: []}]))
        .toEqual({ok: false, error: expect.any(String)});
    expect(getToolHolder('x')).toBeUndefined();
    expect(writeFile).not.toHaveBeenCalled();

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
  });

  test('[E211] [R259] [R260] stickoutMm and holderId save without changing $TT or Z offset; deleteToolHolder clears slot references; fallback resolves external G-code', async () => {
    processTools('[TOOLS:1,6.35mm flat,-4.25]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 19});
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    (writeFile as jest.Mock).mockClear();

    // Setting stickout & holder does not alter firmware $TT name or measured Z offset
    await setToolParams(1, {stickoutMm: 25, holderId: 'er16'});
    expect(sent()).toEqual([]);
    expect(tools[1]).toMatchObject({offset: -4.25, stickoutMm: 25, holderId: 'er16'});
    const json = JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)[1]);
    expect(json.tools['1']).toMatchObject({stickoutMm: 25, holderId: 'er16'});

    // Stickout < fluteLengthMm is rejected by validator and dropped by sanitizeToolParams
    expect(validateToolStickout(15, 19)).toBeDefined();
    expect(validateToolStickout(25, 19)).toBeUndefined();
    expect(sanitizeToolParams({fluteLengthMm: 19, stickoutMm: 15}).stickoutMm).toBeUndefined();

    // Fallback for external G-code without HOLDER=/SO= ([R260])
    const ext = buildModel('(TOOL T1 TYPE=FLAT D=6.35)\nG1 Z-1 F100\n', new Coordinate(0, 0, 0));
    expect(ext.tools[0].holder).toBeUndefined();
    const resolved = resolveToolHolder(ext.tools[0]);
    expect(resolved).toMatchObject({stickoutMm: 25, holderName: 'ER16'});
    expect(resolved!.segments[0]).toMatchObject({bottomDiameterMm: 28, heightMm: 18, finish: 'nut'});
    expect(resolveSlotHolder(1)?.holderName).toBe('ER16');

    // Deleting a holder clears holderId on any tool slot referencing it
    await saveToolHolder({
      id: 'my-holder',
      name: 'My Holder',
      segments: [{heightMm: 20, bottomDiameterMm: 30, topDiameterMm: 30, finish: 'steel'}],
    });
    await setToolParams(1, {holderId: 'my-holder'});
    expect(tools[1].holderId).toBe('my-holder');
    expect(await deleteToolHolder('unknown')).toBe(false);
    expect(await deleteToolHolder('my-holder')).toBe(true);
    expect(tools[1].holderId).toBeUndefined();
    expect(getToolHolder('my-holder')).toBeUndefined();
  });

  test('[E246] [R283] [R64] [M12] Probe tool becomes dynamic master reference, enforces single probe slot, formats summary without flutes, and requires measuring probe first', async () => {
    replaceTools([]);
    for (let n = 1; n <= 15; n++) {
      tools[n].name = '--';
      tools[n].offset = 0;
    }
    processTools('[TOOLS:1,6mm flat,0;2,3mm ball,0;15,--,0]');
    expect(hasProbeTool()).toBe(false);
    expect(getProbeTool()).toBeUndefined();
    expect(referenceToolNumber()).toBe(1);

    // Measure T1 and T2 under T1 reference first
    currentModal.tool = 1;
    setCurrentToolOffset(-50);
    currentModal.tool = 2;
    setCurrentToolOffset(-46);
    expect(isMeasured(1)).toBe(true);
    expect(isMeasured(2)).toBe(true);

    // Configure T15 as Probe -> becomes master reference, invalidates prior measurements
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await setToolParams(15, {type: 'PROBE', diameterMm: 2, flutes: 4});
    expect(isProbeTool(15)).toBe(true);
    expect(hasProbeTool()).toBe(true);
    expect(getProbeTool()?.number).toBe(15);
    expect(referenceToolNumber()).toBe(15);
    expect(formatToolSummary(15)).toBe('\u00d82mm probe');
    expect(autoToolName(tools[15])).toBe('2mm probe');
    expect(toolReferenceRequired()).toBe(true);
    expect(isMeasured(1)).toBe(false);
    expect(isMeasured(2)).toBe(false);

    // Inch formatting for probe summary
    currentModal.units = 'G20';
    expect(formatToolSummary(15)).toBe('\u00d80.079" probe');
    currentModal.units = 'G21';

    // Measuring T2 before T15 is blocked while reference is unmeasured
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.tool = 2;
    setCurrentToolOffset(-35);
    expect(sent()).toEqual([]);
    expect(isMeasured(2)).toBe(false);

    // Measure T15 (probe reference) -> offset 0 and referenceZ saved after firmware ack
    const flush = () => new Promise(r => setTimeout(r, 0));
    currentModal.tool = 15;
    setCurrentToolOffset(-40);
    await flush();
    expect(sent()).toContain('$T15=2mm probe,0');
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-40');
    expect(isMeasured(15)).toBe(true);
    expect(toolReferenceRequired()).toBe(false);

    // Measure T2 relative to T15 -> offset = -35 - (-40) = +5
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.tool = 2;
    setCurrentToolOffset(-35);
    await flush();
    expect(sent()).toContain('$T2=3mm ball,5');
    expect(isMeasured(2)).toBe(true);

    // Single probe slot enforcement: setting T14 as PROBE clears PROBE from T15
    await setToolParams(14, {type: 'PROBE', diameterMm: 3});
    expect(isProbeTool(14)).toBe(true);
    expect(isProbeTool(15)).toBe(false);
    expect(referenceToolNumber()).toBe(14);

    // Single-tool program guard when probe is configured ([E249] [R42] [I5])
    expect(unmeasuredProgramTools([2])).toEqual([14, 2]);
    currentModal.tool = 14;
    setCurrentToolOffset(-40);
    await flush();
    expect(unmeasuredProgramTools([2])).toEqual([2]);
    currentModal.tool = 2;
    setCurrentToolOffset(-35);
    await flush();
    expect(unmeasuredProgramTools([2])).toEqual([]);

    // Clearing T14 reverts reference to T1
    clearTool(14);
    expect(hasProbeTool()).toBe(false);
    expect(referenceToolNumber()).toBe(1);
  });

  test('[E247] [E248] [R284] [R42] [I10] mdiSpindleBlockReason and programProbeSpindleBlockReason guard probe slots accurately', () => {
    const isProbe = (n: number) => n == 15;

    // MDI checks
    expect(mdiSpindleBlockReason('M3 S1000', 15, isProbe)).toBe('Cannot start spindle while touch probe T15 is loaded');
    expect(mdiSpindleBlockReason('M03', 15, isProbe)).toContain('T15');
    expect(mdiSpindleBlockReason('M04 S500', 15, isProbe)).toContain('T15');
    expect(mdiSpindleBlockReason('T2 M3 S1000', 15, isProbe)).toContain('T15');  // T2 without M6 leaves T15 in spindle
    expect(mdiSpindleBlockReason('T15 M6 M3 S1000', 1, isProbe)).toContain('T15');
    expect(mdiSpindleBlockReason('T15 M4 S500', 1, isProbe)).toContain('T15');
    expect(mdiSpindleBlockReason('T2 M6 M3 S1000', 15, isProbe)).toBeUndefined();  // explicit M6 to non-probe
    expect(mdiSpindleBlockReason('M5', 15, isProbe)).toBeUndefined();
    expect(mdiSpindleBlockReason('(M3 comment) G0 X10', 15, isProbe)).toBeUndefined();
    expect(mdiSpindleBlockReason('M30', 15, isProbe)).toBeUndefined();
    expect(mdiSpindleBlockReason('$H', 15, isProbe)).toBeUndefined();

    // Program checks
    expect(programProbeSpindleBlockReason('G21\nM3 S10000\nG1 X10 F500\nM30\n', 15, isProbe)).toContain('M3, line 2');
    expect(programProbeSpindleBlockReason('G21\nT2\nM3 S10000\n', 15, isProbe)).toContain('T15');
    expect(programProbeSpindleBlockReason('T1 M6\nM3 S10000\nM5\nT15 M6\nM04 S500\n', 1, isProbe)).toContain('M4, line 5');
    expect(programProbeSpindleBlockReason('T15\nM6\nM3 S200\n', 1, isProbe)).toContain('M3, line 3');
    // Normal workflow: T15 loaded after probing G54, program starts with T2 M6 before M3 -> allowed!
    expect(programProbeSpindleBlockReason('G21 G90\nG0 Z25\nM5\nT2 M6\nM3 S12000\nG1 X10 F500\nM5\nM30\n', 15, isProbe)).toBeUndefined();
    // Probing program using T15 without M3/M4 -> allowed!
    expect(programProbeSpindleBlockReason('T15 M6\nG38.2 Z-20 F100\nG0 Z5\nM30\n', 1, isProbe)).toBeUndefined();
  });
});

describe('tool type defaults ([R292])', () => {
  const seg = [{heightMm: 20, bottomDiameterMm: 40, topDiameterMm: 40, finish: 'steel' as const}];

  beforeEach(async () => {
    localStorage.clear();
    currentModal.units = 'G21';
    // A never-saved library: the default holders, and no saved geometry.
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
    processTools('[TOOLS:' + Array.from({length: 15}, (_, i) => `${i + 1},--,0`).join(';') + ']');
  });

  /** The geometry fields [U70] shows for a type, besides Type and Holder. */
  function shownFields(type: string): string[] {
    if (type == 'PROBE') return ['diameterMm', 'shankDiameterMm', 'stickoutMm'];
    return ['diameterMm', 'shankDiameterMm', 'fluteLengthMm', 'flutes', 'stickoutMm', 'material',
      ...(CORNER_RADIUS_TYPES.has(type) ? ['cornerRadiusMm'] : []),
      ...(TIP_ANGLE_TYPES.has(type) ? ['tipAngleDeg'] : []),
      ...(TAPER_ANGLE_TYPES.has(type) ? ['taperAngleDeg'] : [])];
  }

  test('[E269] [R292] [R293] picking a Type on an empty slot fills every shown field, a fitting holder and the name', async () => {
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    await setToolType(8, 'DRILL');
    expect(extractToolParams(tools[8])).toEqual({
      type: 'DRILL', diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 38, flutes: 2, tipAngleDeg: 118,
      stickoutMm: 45, material: 'HSS', holderId: 'chuck-10',
    });
    expect(tools[8].name).toBe('6.35mm drill 118deg 2FL');
    expect(sent()).toContain('$T8=6.35mm drill 118deg 2FL,0');
  });

  test('[E269] [R292] a partly set slot only gets its unset fields, scaled to its diameter', async () => {
    await setToolParams(3, {diameterMm: 12});
    await setToolType(3, 'FLAT');
    expect(extractToolParams(tools[3])).toEqual({
      type: 'FLAT', diameterMm: 12, shankDiameterMm: 12, fluteLengthMm: 35.91, flutes: 3, stickoutMm: 47.24,
      material: 'Carbide', holderId: 'er20',
    });
    await setToolType(3, 'BULL');  // only the newly shown corner R is unset
    expect(extractToolParams(tools[3])).toEqual({
      type: 'BULL', diameterMm: 12, shankDiameterMm: 12, fluteLengthMm: 35.91, flutes: 3, stickoutMm: 47.24,
      material: 'Carbide', holderId: 'er20', cornerRadiusMm: 0.94,
    });
    // Set flute length / stickout keep the filled ones valid
    expect(toolTypeFill({fluteLengthMm: 30}, 'FLAT')).toMatchObject({stickoutMm: 35});
    expect(toolTypeFill({stickoutMm: 10}, 'FLAT')).toMatchObject({fluteLengthMm: 10});
    expect(toolTypeFill({diameterMm: 1}, 'FLAT')).toMatchObject({shankDiameterMm: 3.175, fluteLengthMm: 2.99});
    expect(toolTypeFill({diameterMm: 0.6}, 'BULL').cornerRadiusMm).toBeLessThan(0.3);
  });

  test('[R292] a fully populated tool keeps every value: switching its Type changes only the Type', async () => {
    const full: ToolParams = {
      diameterMm: 8, shankDiameterMm: 8, fluteLengthMm: 20, flutes: 4, stickoutMm: 30, material: 'HSS',
      holderId: 'er32', cornerRadiusMm: 1,
    };
    await setToolParams(4, {type: 'BULL', ...full});
    await setToolType(4, 'BALL');
    expect(extractToolParams(tools[4])).toEqual({type: 'BALL', ...full});  // hidden corner R left alone
    expect(toolTypeFill({type: 'FLAT', ...full}, 'BALL')).toEqual({});
    // Clearing the Type fills nothing
    await setToolType(4, undefined);
    expect(extractToolParams(tools[4])).toEqual(full);
  });

  test('[R292] [R122] [R259] every Type has defaults for exactly its shown fields that pass validation', () => {
    expect(Object.keys(TOOL_TYPE_DEFAULTS).sort()).toEqual(TOOL_TYPE_OPTIONS.map(o => o.value).sort());
    for (const {value: type} of TOOL_TYPE_OPTIONS) {
      const d = TOOL_TYPE_DEFAULTS[type];
      expect([type, Object.keys(d).sort()]).toEqual([type, shownFields(type).sort()]);
      const fill = toolTypeFill({}, type);
      const params = {type, ...fill};
      expect([type, sanitizeToolParams(params)]).toEqual([type, params]);  // nothing dropped
      expect(validateToolStickout(fill.stickoutMm, fill.fluteLengthMm)).toBeUndefined();
      if (fill.fluteLengthMm != undefined) expect(fill.stickoutMm!).toBeGreaterThanOrEqual(fill.fluteLengthMm + 5);
      if (fill.cornerRadiusMm != undefined) expect(fill.cornerRadiusMm).toBeLessThan(fill.diameterMm! / 2);
      if (!['WOODRUFF', 'CHAMFER', 'FACE'].includes(type)) expect(fill.shankDiameterMm!).toBeGreaterThanOrEqual(fill.diameterMm!);
      if (fill.taperAngleDeg != undefined) {  // the tapered flutes fit under the shank
        const top = fill.diameterMm! + 2 * fill.fluteLengthMm! * Math.tan(fill.taperAngleDeg * Math.PI / 180);
        expect(top).toBeLessThanOrEqual(fill.shankDiameterMm!);
      }
      if (fill.holderId) {
        const fit = holderShankFit(getToolHolder(fill.holderId)!)!;
        expect(fill.shankDiameterMm!).toBeGreaterThanOrEqual(fit.minMm);
        expect(fill.shankDiameterMm!).toBeLessThanOrEqual(fit.maxMm);
      }
    }
  });

  test('[R292] [R283] picking Probe fills tip, shank and stickout only, with no holder', async () => {
    await setToolType(15, 'PROBE');
    expect(extractToolParams(tools[15])).toEqual({type: 'PROBE', diameterMm: 2, shankDiameterMm: 6, stickoutMm: 30});
    expect(tools[15].name).toBe('2mm probe');
    expect(isProbeTool(15)).toBe(true);
  });

  test('[R292] values parsed from a legacy $TT name count as set', async () => {
    processTools('[TOOLS:5,10mm endmill,0]');
    await setToolType(5, 'BALL');
    expect(tools[5]).toMatchObject({type: 'BALL', diameterMm: 10, shankDiameterMm: 10, fluteLengthMm: 29.92, flutes: 2});
    expect(tools[5].name).toBe('10mm ball 2FL');
  });

  test('[R293] [R292] [R258] the default holder fits the shank: chucks first for drills, collets for endmills, smallest wins', async () => {
    expect(holderShankFit({name: 'ER16 CAT40', style: 'collet'})).toEqual({grip: 'collet', minMm: 1, maxMm: 10});
    expect(holderShankFit({name: 'Weldon 1/2', style: 'collet'})).toEqual({grip: 'weldon', minMm: expect.closeTo(12.65), maxMm: expect.closeTo(12.75)});
    expect(holderShankFit({name: 'Drill Chuck 1/2', style: 'chuck'})).toEqual({grip: 'chuck', minMm: 1, maxMm: 12.7});
    expect(holderShankFit({name: 'TG100'})).toEqual({grip: 'collet', minMm: 1.6, maxMm: 25.4});
    expect(holderShankFit({name: 'Collet chuck', style: 'collet'})).toBeUndefined();  // unknown capacity
    expect(holderShankFit({name: 'My holder', style: 'custom'})).toBeUndefined();

    expect(defaultHolderFor('FLAT', 6.35)).toBe('er11');
    expect(defaultHolderFor('FLAT', 12)).toBe('er20');
    expect(defaultHolderFor('FLAT', 25)).toBe('tg100');
    expect(defaultHolderFor('FLAT', 30)).toBeUndefined();  // nothing fits
    expect(defaultHolderFor('DRILL', 6.35)).toBe('chuck-10');
    expect(defaultHolderFor('DRILL', 12)).toBe('chuck-13');
    expect(defaultHolderFor('DRILL', 16)).toBe('er25');  // too big for the chucks
    expect(defaultHolderFor('FACE', 22)).toBeUndefined();
    expect(defaultHolderFor('PROBE', 6)).toBeUndefined();
    await saveToolHolder({id: 'shell-22', name: 'Shell mill arbor 22mm', segments: seg});
    expect(defaultHolderFor('FACE', 22)).toBe('shell-22');
    expect(defaultHolderFor('FACE', 27)).toBeUndefined();
    expect(toolTypeFill({}, 'FACE').holderId).toBe('shell-22');
    // A set holder is never replaced
    expect(toolTypeFill({holderId: 'er32'}, 'FLAT').holderId).toBeUndefined();
  });
});

describe('tool offset vs. geometry consistency check ([R297])', () => {
  const flush = () => new Promise(r => setTimeout(r, 0));

  beforeEach(async () => {
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    localStorage.clear();
    currentModal.units = 'G21';
    currentModal.tool = 1;
    // Reset to default holder library and empty slots
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, tools: {}}));
    await loadToolParams();
    replaceTools([]);
    processTools('[TOOLS:' + Array.from({length: 15}, (_, i) => `${i + 1},--,0`).join(';') + ']');
  });

  test('[E275] [R297] checks tolerance boundary (±3.0 mm pass vs ±3.1 mm mismatch) including FluidNC-loaded offsets', async () => {
    expect(OFFSET_CONSISTENCY_TOLERANCE_MM).toBe(3);
    // Load directly from controller without re-probing T1 in this session: T2 has non-zero offset
    processTools('[TOOLS:1,6mm flat,0;2,6mm flat,28]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 25, holderId: 'er16'});
    await setToolParams(2, {type: 'FLAT', diameterMm: 6, stickoutMm: 50, holderId: 'er16'});

    const er16Height = holderTotalHeight(getDefaultHolder('er16')!.segments);
    expect(assembledToolLengthMm(1)).toBe(Math.round((er16Height + 25) * 10000) / 10000);
    expect(assembledToolLengthMm(2)).toBe(Math.round((er16Height + 50) * 10000) / 10000);

    // Exact +3.0 mm boundary -> passes
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: 28, expectedMm: 25, deltaMm: 3, mismatch: false,
    });
    // Exact -3.0 mm boundary -> passes
    processTools('[TOOLS:2,6mm flat,22]');
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: 22, expectedMm: 25, deltaMm: -3, mismatch: false,
    });
    // Exact floating-point edge (70.1 + 30.3 - (70.1 + 25) = 5.3, measured 2.3 -> delta -3.0) -> passes
    await setToolParams(2, {stickoutMm: 30.3});
    processTools('[TOOLS:2,6mm flat,2.3]');
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: 2.3, expectedMm: 5.3, deltaMm: -3, mismatch: false,
    });
    // +3.1 mm -> mismatch
    await setToolParams(2, {stickoutMm: 50});
    processTools('[TOOLS:2,6mm flat,28.1]');
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: 28.1, expectedMm: 25, deltaMm: 3.1, mismatch: true,
    });
    // -3.1 mm -> mismatch
    processTools('[TOOLS:2,6mm flat,21.9]');
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: 21.9, expectedMm: 25, deltaMm: -3.1, mismatch: true,
    });
  });

  test('[E275] [R297] [R287] sign convention for longer (+offset) and shorter (-offset) tools with same flange, CAT40 vs BT40, and bare stickout', async () => {
    processTools('[TOOLS:1,6mm flat,0;2,8mm flat,0;3,3mm ball,0]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 40, holderId: 'er16'});
    await setToolParams(2, {type: 'FLAT', diameterMm: 8, stickoutMm: 65, holderId: 'er16'});  // +25 mm longer
    await setToolParams(3, {type: 'BALL', diameterMm: 3, stickoutMm: 15, holderId: 'er16'});  // -25 mm shorter

    // Measure T1 at -50, T2 (longer -> touches higher) at -25 (+25), T3 (shorter -> touches lower) at -75 (-25)
    currentModal.tool = 1;
    setCurrentToolOffset(-50);
    currentModal.tool = 2;
    setCurrentToolOffset(-25);
    tools[2].offset = 25;
    currentModal.tool = 3;
    setCurrentToolOffset(-75);
    tools[3].offset = -25;
    expect(checkToolOffsetConsistency(2)).toEqual({measuredMm: 25, expectedMm: 25, deltaMm: 0, mismatch: false});
    expect(checkToolOffsetConsistency(3)).toEqual({measuredMm: -25, expectedMm: -25, deltaMm: 0, mismatch: false});

    // Different flange gauge length (CAT40 19.1 mm vs BT40 27 mm -> +7.9 mm on identical ER16 body)
    const er16Body = splitFlange(getDefaultHolder('er16')!.segments).body;
    await saveToolHolder({id: 'er16-bt40', name: 'ER16 BT40', style: 'collet', segments: withFlange(er16Body, 'BT40')});
    await setToolParams(2, {stickoutMm: 40, holderId: 'er16-bt40'});  // same stickout, BT40 adds +7.9 mm
    tools[2].offset = 7.9;
    expect(checkToolOffsetConsistency(2)).toEqual({measuredMm: 7.9, expectedMm: 7.9, deltaMm: 0, mismatch: false});
    tools[2].offset = 0;  // measured as if CAT40 -> off by -7.9 mm
    expect(checkToolOffsetConsistency(2)).toEqual({measuredMm: 0, expectedMm: 7.9, deltaMm: -7.9, mismatch: true});

    // Holder with flange vs holder with None (no flange) flags missing flange difference
    await saveToolHolder({id: 'er16-no-flange', name: 'ER16 body only', style: 'collet', segments: er16Body});
    await setToolParams(2, {stickoutMm: 40, holderId: 'er16-no-flange'});
    tools[2].offset = 0;  // body-only is 19.1 mm shorter than CAT40 ER16
    expect(checkToolOffsetConsistency(2)).toEqual({measuredMm: 0, expectedMm: -19.1, deltaMm: 19.1, mismatch: true});

    // Bare-shank tools (neither has a holder): uses stickout only
    await setToolParams(1, {holderId: undefined, stickoutMm: 30});
    await setToolParams(2, {holderId: undefined, stickoutMm: 55});  // +25 mm longer
    await setToolParams(3, {holderId: undefined, stickoutMm: 15});  // -15 mm shorter
    tools[2].offset = 25;
    tools[3].offset = -5;  // off by +10 mm
    expect(checkToolOffsetConsistency(2)).toEqual({measuredMm: 25, expectedMm: 25, deltaMm: 0, mismatch: false});
    expect(checkToolOffsetConsistency(3)).toEqual({measuredMm: -5, expectedMm: -15, deltaMm: 10, mismatch: true});

    await deleteToolHolder('er16-bt40');
    await deleteToolHolder('er16-no-flange');
  });

  test('[E276] [R297] [R283] anchors to dynamic PROBE reference tool and skips uncomputable cases', async () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-12.5;15,--,0]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 25, holderId: 'er16'});
    await setToolParams(2, {type: 'BALL', diameterMm: 3, stickoutMm: 50});  // no holder

    // Invalid slot numbers & reference slot itself -> undefined
    expect(checkToolOffsetConsistency(0)).toBeUndefined();
    expect(checkToolOffsetConsistency(16)).toBeUndefined();
    expect(checkToolOffsetConsistency(1.5)).toBeUndefined();
    expect(checkToolOffsetConsistency(1)).toBeUndefined();
    // Empty slot -> undefined
    expect(checkToolOffsetConsistency(5)).toBeUndefined();
    // Only reference has a holder (T2 bare) -> undefined
    expect(checkToolOffsetConsistency(2)).toBeUndefined();
    // Only T2 has a holder (T1 bare) -> undefined
    await setToolParams(1, {holderId: undefined});
    await setToolParams(2, {holderId: 'er16'});
    expect(checkToolOffsetConsistency(2)).toBeUndefined();
    // Unresolved holderId -> undefined
    await setToolParams(1, {holderId: 'missing-holder'});
    expect(assembledToolLengthMm(1)).toBeUndefined();
    expect(checkToolOffsetConsistency(2)).toBeUndefined();
    // Missing stickout on either tool -> undefined
    await setToolParams(1, {holderId: 'er16', stickoutMm: undefined});
    expect(assembledToolLengthMm(1)).toBeUndefined();
    expect(checkToolOffsetConsistency(2)).toBeUndefined();
    await setToolParams(1, {stickoutMm: 25});
    await setToolParams(2, {stickoutMm: undefined});
    expect(checkToolOffsetConsistency(2)).toBeUndefined();
    // Unmeasured slot (offset 0 and not measured) -> undefined
    processTools('[TOOLS:4,4mm flat,0]');
    await setToolParams(4, {type: 'FLAT', diameterMm: 4, stickoutMm: 50, holderId: 'er16'});
    expect(checkToolOffsetConsistency(4)).toBeUndefined();

    // Configure T15 as dynamic PROBE reference (bare 80 mm stickout) -> invalidates prior measurements
    await setToolParams(2, {holderId: undefined, stickoutMm: 55});
    await setToolParams(15, {type: 'PROBE', diameterMm: 2, stickoutMm: 80});
    expect(referenceToolNumber()).toBe(15);
    expect(checkToolOffsetConsistency(2)).toBeUndefined();  // invalidated until remeasured
    expect(checkToolOffsetConsistency(15)).toBeUndefined();  // reference itself

    // Measure T15 at -40, then T2 (expected 55 - 80 = -25) at -52.5 (offset -12.5 -> off by +12.5)
    currentModal.tool = 15;
    setCurrentToolOffset(-40);
    await flush();
    currentModal.tool = 2;
    setCurrentToolOffset(-52.5);
    await flush();
    tools[2].offset = -12.5;
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: -12.5, expectedMm: -25, deltaMm: 12.5, mismatch: true,
    });

    // Re-measure T2 at -65 (offset -25) -> consistent
    setCurrentToolOffset(-65);
    await flush();
    tools[2].offset = -25;
    expect(checkToolOffsetConsistency(2)).toEqual({
      measuredMm: -25, expectedMm: -25, deltaMm: 0, mismatch: false,
    });

    clearTool(15);
  });

  test('[E278] [R42] [R297] mismatchedProgramTools checks declared program tools and falls back to activeTool for tool-less programs', async () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-12.5;3,8mm flat,10]');
    await setToolParams(1, {type: 'FLAT', diameterMm: 6, stickoutMm: 50});
    await setToolParams(2, {type: 'BALL', diameterMm: 3, stickoutMm: 25});  // expected -25, measured -12.5 (+12.5 mismatch)
    await setToolParams(3, {type: 'FLAT', diameterMm: 8, stickoutMm: 60});  // expected +10, measured +10 (consistent)

    // Single-tool and multi-tool declared programs deduplicate and return only mismatched tools
    expect(mismatchedProgramTools([2, 2])).toEqual([
      {tool: 2, check: {measuredMm: -12.5, expectedMm: -25, deltaMm: 12.5, mismatch: true}},
    ]);
    expect(mismatchedProgramTools([1, 2, 3])).toEqual([
      {tool: 2, check: {measuredMm: -12.5, expectedMm: -25, deltaMm: 12.5, mismatch: true}},
    ]);
    expect(mismatchedProgramTools([1, 3])).toEqual([]);

    // Tool-less program falls back to activeTool (0 or out-of-range returns [])
    expect(mismatchedProgramTools([], 0)).toEqual([]);
    expect(mismatchedProgramTools([], 99)).toEqual([]);
    expect(mismatchedProgramTools([], 3)).toEqual([]);
    expect(mismatchedProgramTools([], 2)).toEqual([
      {tool: 2, check: {measuredMm: -12.5, expectedMm: -25, deltaMm: 12.5, mismatch: true}},
    ]);
    // Declared program tools take precedence over activeTool
    expect(mismatchedProgramTools([3], 2)).toEqual([]);

    // formatSignedOffset uses active units and avoids -0.00
    currentModal.units = 'G21';
    expect(formatSignedOffset(0)).toBe('0.00 mm');
    expect(formatSignedOffset(-0.0001)).toBe('0.00 mm');
    expect(formatSignedOffset(12.5)).toBe('+12.50 mm');
    expect(formatSignedOffset(-12.5)).toBe('-12.50 mm');
    currentModal.units = 'G20';
    expect(formatSignedOffset(25.4)).toBe('+1.000 in');
    currentModal.units = 'G21';
  });

  test('[E279] [R42] [I5] unmeasuredProgramTools checks activeTool and probe when a probe is configured and program declares no tools', async () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0;15,--,0]');
    // Without probe: tool-less or single-tool programs do not require measurements
    expect(unmeasuredProgramTools([], 2)).toEqual([]);
    expect(unmeasuredProgramTools([2], 2)).toEqual([]);

    // With probe T15 configured: tool-less program with T0 returns []
    await setToolParams(15, {type: 'PROBE', diameterMm: 2});
    expect(unmeasuredProgramTools([], 0)).toEqual([]);
    // With unmeasured active tool T2: requires T15 and T2
    expect(unmeasuredProgramTools([], 2)).toEqual([15, 2]);
    // With unmeasured probe T15 active: requires T15 once
    expect(unmeasuredProgramTools([], 15)).toEqual([15]);

    // Measure T15 only -> still requires T2
    currentModal.tool = 15;
    setCurrentToolOffset(-40);
    await flush();
    expect(unmeasuredProgramTools([], 15)).toEqual([]);
    expect(unmeasuredProgramTools([], 2)).toEqual([2]);

    // Measure T2 -> all clear
    currentModal.tool = 2;
    setCurrentToolOffset(-35);
    await flush();
    expect(unmeasuredProgramTools([], 2)).toEqual([]);

    clearTool(15);
  });

  test('[E282] [R259] spindleToTipLengthMm computes holder + flange + stickout, body-only holder, bare stickout, and returns undefined when unset or empty', async () => {
    processTools('[TOOLS:1,Reference endmill,0;2,6mm flat,0;3,--,0]');

    // Invalid, empty, and unconfigured stickout slots return undefined (never fabricate a dimension)
    expect(spindleToTipLengthMm(0)).toBeUndefined();
    expect(spindleToTipLengthMm(16)).toBeUndefined();
    expect(spindleToTipLengthMm(1.5)).toBeUndefined();
    expect(spindleToTipLengthMm(3)).toBeUndefined();
    expect(spindleToTipLengthMm(1)).toBeUndefined();

    // Holder assigned without stickout still returns undefined
    await setToolParams(2, {type: 'FLAT', diameterMm: 6, holderId: 'er32'});
    expect(spindleToTipLengthMm(2)).toBeUndefined();

    // CAT40 ER32 (79.6 mm including 19.1 mm CAT40 flange) + 33.4 mm stickout = 113.00 mm
    await setToolParams(2, {stickoutMm: 33.4});
    expect(spindleToTipLengthMm(2)).toBe(113);
    currentModal.units = 'G21';
    expect(formatSpindleToTipLength(113)).toBe('113.00 mm');
    currentModal.units = 'G20';
    expect(formatSpindleToTipLength(113)).toBe('4.449"');
    currentModal.units = 'G21';

    // BT40 holder (ER16 body 51 mm + 27 mm BT40 flange = 78 mm) + 25 mm stickout = 103 mm
    const er16Body = splitFlange(getDefaultHolder('er16')!.segments).body;
    await saveToolHolder({id: 'er16-bt40-dim', name: 'ER16 BT40', style: 'collet', segments: withFlange(er16Body, 'BT40')});
    await setToolParams(2, {stickoutMm: 25, holderId: 'er16-bt40-dim'});
    expect(spindleToTipLengthMm(2)).toBe(103);

    // Holder without spindle flange (body only: 51 mm) + 25 mm stickout = 76 mm
    await saveToolHolder({id: 'er16-body-dim', name: 'ER16 No Flange', style: 'collet', segments: er16Body});
    await setToolParams(2, {holderId: 'er16-body-dim'});
    expect(spindleToTipLengthMm(2)).toBe(76);

    // Unresolved holderId falls back to bare stickout ([R286]: unknown holderId means no holder)
    await setToolParams(2, {holderId: 'missing-holder', stickoutMm: 33.4});
    expect(spindleToTipLengthMm(2)).toBe(33.4);

    // Bare cutter with no holder uses stickout only
    await setToolParams(2, {holderId: undefined, stickoutMm: 33.4});
    expect(spindleToTipLengthMm(2)).toBe(33.4);

    await deleteToolHolder('er16-bt40-dim');
    await deleteToolHolder('er16-body-dim');
  });
});
