import '../ui';
import '../button';

jest.mock('../../http/http', () => ({
  sendHttpRequest: jest.fn(),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../../http/connection', () => ({
  isOffline: jest.fn(() => false),
}));
jest.mock('../../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()},
}));
jest.mock('../numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));
jest.mock('../../dialog/inputdlg', () => ({
  InputDialog: jest.fn(),
}));

import {writeFile} from '../../http/http';
import {isOffline} from '../../http/connection';
import {Numpad, NumpadType} from '../numpad';
import {InputDialog} from '../../dialog/inputdlg';
import {connectionChannel} from '../../events/eventbus';
import {processMachineState} from '../../machine/machine';
import {processModal} from '../../machine/modal';
import {getMachineProfile, MACHINE_PROFILE_FILE_NAME, setMachineProfileForTests} from '../../cam/machineProfile';
import {autoComputeCut, DEFAULT_TOOL_PRESETS, MachineCuttingProfile} from '../../cam/feedsSpeeds';
import {feedsPanel} from './feedsPage';

const flush = () => new Promise(r => setTimeout(r, 0));
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('FeedsPage ([U91], [R270], [P10])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (isOffline as jest.Mock).mockReturnValue(false);
    document.body.innerHTML = '';
    localStorage.clear();
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    setMachineProfileForTests();
  });

  const lastNumpad = () =>
    (Numpad as unknown as jest.Mock).mock.calls.at(-1) as [NumpadType, () => string, (v: string) => void];
  const row = (page: HTMLElement, id: string) =>
    page.querySelector(`#cam-machine-cuts-table tr[data-cut-id="${id}"]`) as HTMLTableRowElement;
  const presetRow = (page: HTMLElement, presetId: string) =>
    page.querySelector(`#cam-machine-cuts-table tr[data-preset-id="${presetId}"]`) as HTMLTableRowElement;
  const cell = (page: HTMLElement, id: string, field: string) =>
    row(page, id).querySelector(`[data-field="${field}"]`) as HTMLButtonElement;
  const presetCell = (page: HTMLElement, presetId: string, field: string) =>
    presetRow(page, presetId).querySelector(`[data-field="${field}"]`) as HTMLButtonElement;
  const setCategory = (page: HTMLElement, id: string, category: string) => {
    const sel = row(page, id).querySelector('select[data-field="category"]') as HTMLSelectElement;
    sel.value = category;
    sel.dispatchEvent(new Event('change'));
  };

  test('[E230] [R270] [P10] renders 10 read-only auto default rows per material, updates them live on machine strip edits, supports Override/Auto toggle & custom + Override rows', async () => {
    const page = feedsPanel();
    document.body.appendChild(page);
    expect(page.id).toBe('feeds-page');

    // Settings-style top title bar with "Feeds & Speeds" and fullscreen toggle
    const header = page.querySelector('.settingsHeaderBar') as HTMLElement;
    expect(header).not.toBeNull();
    expect(header.querySelector('.settingsPageTitle')?.textContent).toBe('Feeds & Speeds');
    const fsBtn = page.querySelector('#feeds-fullscreen') as HTMLButtonElement;
    expect(fsBtn).not.toBeNull();
    expect(fsBtn.title).toBe('Toggle Fullscreen');

    // Zero <input type="number"> anywhere
    expect(page.querySelector('input[type="number"]')).toBeNull();

    // 4-field Machine strip right below header
    const strip = page.querySelector('#feeds-machine-strip') as HTMLElement;
    expect(strip).not.toBeNull();
    const rigBtn = strip.querySelector('#cam-machine-rigidity') as HTMLButtonElement;
    const pwrBtn = strip.querySelector('#cam-machine-spindle-power') as HTMLButtonElement;
    const rpmBtn = strip.querySelector('#cam-machine-max-rpm') as HTMLButtonElement;
    const feedBtn = strip.querySelector('#cam-machine-max-feed') as HTMLButtonElement;
    expect(rigBtn.textContent).toContain('Rigidity');
    expect(rigBtn.textContent).toContain('5 / 10');
    expect(pwrBtn.textContent).toContain('Spindle');
    expect(pwrBtn.textContent).toContain('1500 W');
    expect(rpmBtn.textContent).toContain('Max RPM');
    expect(rpmBtn.textContent).toContain('6000');
    expect(feedBtn.textContent).toContain('Max Feed');
    expect(feedBtn.textContent).toContain('2000 mm/min');

    // Table always renders header and all 10 read-only default presets (no empty-state hint, cuts stay empty)
    const heads = [...page.querySelectorAll('#cam-machine-cuts-table thead th')].map(th => th.textContent);
    expect(heads).toEqual(['Tool', '\u00d8 (mm)', 'FL', 'Cutter', 'Feed (mm/min)', 'Plunge %', 'Stepdown (mm)', 'Stepover %', 'RPM', '']);
    expect(page.querySelector('.feedsEmptyRow')).toBeNull();
    const initialRows = [...page.querySelectorAll('#cam-machine-cuts-table tbody tr')] as HTMLTableRowElement[];
    expect(initialRows.map(r => r.dataset.presetId)).toEqual(DEFAULT_TOOL_PRESETS.map(p => p.id));
    expect(initialRows.every(r => r.dataset.rowMode == 'auto')).toBe(true);
    expect(getMachineProfile().materials[0].cuts).toEqual([]);

    // On auto rows the tool definition cells are editable (machine-wide tool set); computed cells stay read-only
    for (const preset of DEFAULT_TOOL_PRESETS) {
      const tr = presetRow(page, preset.id);
      const expected = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', preset);
      expect((tr.querySelector('[data-field="category"]') as HTMLSelectElement).disabled).toBe(false);
      expect((tr.querySelector('[data-field="cutterMaterial"]') as HTMLSelectElement).disabled).toBe(false);
      expect(presetCell(page, preset.id, 'diameter').disabled).toBe(false);
      expect(presetCell(page, preset.id, 'flutes').disabled).toBe(false);
      expect(presetCell(page, preset.id, 'feed').disabled).toBe(true);
      expect(presetCell(page, preset.id, 'rpm').disabled).toBe(true);
      expect(presetCell(page, preset.id, 'rpm').textContent).toBe(String(expected.spindleRpm));
      expect(presetCell(page, preset.id, 'feed').textContent).toBe(String(expected.feedMmPerMin));
      const overrideBtn = tr.querySelector('button[data-action="override"]') as HTMLButtonElement;
      expect(overrideBtn).not.toBeNull();
      expect(overrideBtn.textContent).toBe('Override');
      expect(overrideBtn.disabled).toBe(false);
    }

    // Drill default rows keep drill formatting (dashes + Peck)
    expect(presetCell(page, 'drill-1-4', 'plungePct').textContent).toBe('\u2014');
    expect(presetCell(page, 'drill-1-4', 'stepover').textContent).toBe('\u2014');
    expect(presetCell(page, 'drill-1-4', 'stepdown').textContent).toMatch(/^Peck /);

    // Clicking disabled cells on auto rows does not open Numpad
    const callsBeforeDisabledClick = (Numpad as unknown as jest.Mock).mock.calls.length;
    presetCell(page, 'endmill-1-4', 'rpm').click();
    expect((Numpad as unknown as jest.Mock).mock.calls.length).toBe(callsBeforeDisabledClick);

    // Override the 1/2" endmill row -> snapshots auto values into mat.cuts with presetId and unlocks it
    const autoBeforeOverride = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[3]);
    (presetRow(page, 'endmill-1-2').querySelector('button[data-action="override"]') as HTMLButtonElement).click();
    await flush();
    expect(getMachineProfile().materials[0].cuts).toHaveLength(1);
    expect(getMachineProfile().materials[0].cuts[0].presetId).toBe('endmill-1-2');
    expect(getMachineProfile().materials[0].cuts[0].spindleRpm).toBe(autoBeforeOverride.spindleRpm);
    expect(getMachineProfile().materials[0].cuts[0].feedMmPerMin).toBe(autoBeforeOverride.feedMmPerMin);
    expect(presetRow(page, 'endmill-1-2').dataset.rowMode).toBe('override');
    expect(presetCell(page, 'endmill-1-2', 'rpm').disabled).toBe(false);
    const autoBtn = presetRow(page, 'endmill-1-2').querySelector('button[data-action="revert"]') as HTMLButtonElement;
    expect(autoBtn.textContent).toBe('Auto');
    expect(autoBtn.title).toBe('Revert to auto-calculated values');
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"presetId": "endmill-1-2"'));

    // Edit the overridden 1/2" endmill RPM to 2400 via Numpad
    presetCell(page, 'endmill-1-2', 'rpm').click();
    expect(lastNumpad()[0]).toBe(NumpadType.INTEGER);
    lastNumpad()[2]('2400');
    await flush();
    expect(presetCell(page, 'endmill-1-2', 'rpm').textContent).toBe('2400');

    // Editing machine strip (Rigidity, Spindle, Max RPM, Max Feed) updates auto rows live, while keeping overridden row frozen!
    const em14StepdownBefore = presetCell(page, 'endmill-1-4', 'stepdown').textContent;
    (page.querySelector('#cam-machine-rigidity') as HTMLButtonElement).click();
    expect(lastNumpad()[0]).toBe(NumpadType.FLOAT);
    expect(lastNumpad()[1]()).toBe('5');
    lastNumpad()[2]('7.5');
    await flush();
    expect(getMachineProfile().rigidity).toBe(7.5);
    expect(page.querySelector('#cam-machine-rigidity')!.textContent).toContain('7.5 / 10');
    expect(presetCell(page, 'endmill-1-4', 'stepdown').textContent).not.toBe(em14StepdownBefore);
    expect(presetCell(page, 'endmill-1-4', 'stepdown').textContent).toBe(
      String(autoComputeCut(getMachineProfile(), 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[1]).stepdownMm),
    );
    expect(presetCell(page, 'endmill-1-2', 'rpm').textContent).toBe('2400');
    expect(presetCell(page, 'endmill-1-2', 'feed').textContent).toBe(String(autoBeforeOverride.feedMmPerMin));

    // Out-of-range rigidity is rejected
    (page.querySelector('#cam-machine-rigidity') as HTMLButtonElement).click();
    lastNumpad()[2]('12');
    await flush();
    expect(getMachineProfile().rigidity).toBe(7.5);

    // Spindle power change updates face mill stepdown live
    const faceStepBefore = presetCell(page, 'facemill-50', 'stepdown').textContent;
    (page.querySelector('#cam-machine-spindle-power') as HTMLButtonElement).click();
    expect(lastNumpad()[0]).toBe(NumpadType.INTEGER);
    lastNumpad()[2]('4500');
    await flush();
    expect(getMachineProfile().spindlePowerW).toBe(4500);
    expect(page.querySelector('#cam-machine-spindle-power')!.textContent).toContain('4500 W');
    expect(presetCell(page, 'facemill-50', 'stepdown').textContent).not.toBe(faceStepBefore);

    // Max RPM change updates small endmill RPM live
    (page.querySelector('#cam-machine-max-rpm') as HTMLButtonElement).click();
    lastNumpad()[2]('10000');
    await flush();
    expect(getMachineProfile().maxRpm).toBe(10000);
    expect(presetCell(page, 'endmill-1-8', 'rpm').textContent).toBe('10000');
    expect(presetCell(page, 'endmill-1-2', 'rpm').textContent).toBe('2400');

    // Max Feed change updates auto feed live
    (page.querySelector('#cam-machine-max-feed') as HTMLButtonElement).click();
    lastNumpad()[2]('900');
    await flush();
    expect(getMachineProfile().maxFeedMmPerMin).toBe(900);
    expect(Number(presetCell(page, 'endmill-1-4', 'feed').textContent)).toBeLessThanOrEqual(900);
    // Restore higher max feed for subsequent checks
    (page.querySelector('#cam-machine-max-feed') as HTMLButtonElement).click();
    lastNumpad()[2]('3000');
    await flush();

    // Clicking Auto on overridden 1/2" endmill reverts it to read-only live physics and removes it from mat.cuts
    (presetRow(page, 'endmill-1-2').querySelector('button[data-action="revert"]') as HTMLButtonElement).click();
    await flush();
    expect(getMachineProfile().materials[0].cuts).toEqual([]);
    expect(presetRow(page, 'endmill-1-2').dataset.rowMode).toBe('auto');
    expect(presetCell(page, 'endmill-1-2', 'rpm').disabled).toBe(true);
    expect(presetCell(page, 'endmill-1-2', 'rpm').textContent).toBe(
      String(autoComputeCut(getMachineProfile(), 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[3]).spindleRpm),
    );
    expect(presetRow(page, 'endmill-1-2').querySelector('button[data-action="override"]')?.textContent).toBe('Override');

    // Starter materials & toolbar controls
    const pills = page.querySelectorAll('#cam-machine-materials button[data-material-id]');
    expect(pills.length).toBe(2);
    expect(pills[0].textContent).toBe('Aluminum (6061)');
    expect(pills[1].textContent).toBe('Mild Steel (1018)');

    const actionsEl = page.querySelector('#feeds-actions') as HTMLElement;
    const addMatBtn = actionsEl.querySelector('#cam-machine-add-material') as HTMLButtonElement;
    const delMatBtn = actionsEl.querySelector('#cam-machine-delete-material') as HTMLButtonElement;
    const addCutBtn = actionsEl.querySelector('#cam-machine-add-cut') as HTMLButtonElement;
    expect(addMatBtn.textContent).toBe('+ Material');
    expect(delMatBtn.textContent).toBe('- Material');
    expect(addCutBtn.textContent).toBe('+ Override');
    expect(addMatBtn.className).toBe(addCutBtn.className);
    expect(page.querySelector('#cam-machine-reset')).toBeNull();

    // Clicking "+ Material" opens dropdown; Escape & outside click close it
    const menu = page.querySelector('#cam-machine-add-material-menu') as HTMLElement;
    expect(menu.hidden).toBe(true);
    addMatBtn.click();
    expect(menu.hidden).toBe(false);
    expect(menu.querySelector('[data-template-id="aluminum-7075"]')?.textContent).toBe('Aluminum (7075)');
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(menu.hidden).toBe(true);
    addMatBtn.click();
    document.body.click();
    expect(menu.hidden).toBe(true);

    // Add Brass (360) from dropdown -> starts with cuts: [] and renders 10 auto rows for Brass (360)
    addMatBtn.click();
    (menu.querySelector('[data-template-id="brass-360"]') as HTMLButtonElement).click();
    await flush();
    const pillsAfterBrass = page.querySelectorAll('#cam-machine-materials button[data-material-id]');
    expect(pillsAfterBrass.length).toBe(3);
    expect(pillsAfterBrass[2].textContent).toBe('Brass (360)');
    expect(pillsAfterBrass[2].getAttribute('aria-pressed')).toBe('true');
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(DEFAULT_TOOL_PRESETS.length);
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr[data-cut-id]').length).toBe(0);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"Brass (360)"'));

    // Tapping "+ Override" adds a custom editable row BELOW the 10 default presets with a × remove button
    const expectedOverride = autoComputeCut(getMachineProfile(), 'Brass (360)', {category: 'endmill'}, 'cut-1');
    (page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).click();
    await flush();
    const allRowsAfterAdd = [...page.querySelectorAll('#cam-machine-cuts-table tbody tr')] as HTMLTableRowElement[];
    expect(allRowsAfterAdd.length).toBe(DEFAULT_TOOL_PRESETS.length + 1);
    const customRow = allRowsAfterAdd.at(-1)!;
    expect(customRow.dataset.cutId).toBe('cut-1');
    expect(customRow.dataset.rowMode).toBe('custom');
    expect(customRow.querySelector('button[data-action="remove-cut"]')?.textContent).toBe('\u00d7');
    expect(cell(page, 'cut-1', 'rpm').textContent).toBe(String(expectedOverride.spindleRpm));
    expect(cell(page, 'cut-1', 'feed').textContent).toBe(String(expectedOverride.feedMmPerMin));

    // Edit RPM and Diameter via Numpad -> updates immediately and persists
    const rowRpmBtn = cell(page, 'cut-1', 'rpm');
    rowRpmBtn.click();
    expect(lastNumpad()[0]).toBe(NumpadType.INTEGER);
    lastNumpad()[2]('4800');
    await flush();
    expect(rowRpmBtn.textContent).toBe('4800');
    expect(getMachineProfile().materials.find(m => m.name == 'Brass (360)')!.cuts[0].spindleRpm).toBe(4800);

    const diaBtn = cell(page, 'cut-1', 'diameter');
    diaBtn.click();
    expect(lastNumpad()[0]).toBe(NumpadType.FLOAT);
    lastNumpad()[2]('8');
    await flush();
    expect(diaBtn.textContent).toBe('8');
    expect(getMachineProfile().materials.find(m => m.name == 'Brass (360)')!.cuts[0].diameterMm).toBe(8);

    // Add Custom material via dropdown -> InputDialog
    (page.querySelector('#cam-machine-add-material') as HTMLButtonElement).click();
    (page.querySelector('#cam-machine-add-material-menu [data-template-id="__custom__"]') as HTMLButtonElement).click();
    expect(InputDialog).toHaveBeenCalledTimes(1);
    const onName = (InputDialog as unknown as jest.Mock).mock.calls[0][3] as (v: string) => void;
    onName('6061-T6 Plate');
    await flush();
    expect(page.querySelectorAll('#cam-machine-materials button[data-material-id]').length).toBe(4);
    expect(getMachineProfile().materials.some(m => m.name == '6061-T6 Plate')).toBe(true);

    // Delete active custom material -> returns to Brass (360)
    (page.querySelector('#cam-machine-delete-material') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-materials button[data-material-id]').length).toBe(3);

    // Remove custom override row leaves the 10 default auto rows intact
    (row(page, 'cut-1').querySelector('button[data-action="remove-cut"]') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr[data-cut-id]').length).toBe(0);
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(DEFAULT_TOOL_PRESETS.length);

    // ProgramLocked disables machine strip, toolbar, and Override buttons while connected, but stays editable offline
    processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
    expect((page.querySelector('#cam-machine-rigidity') as HTMLButtonElement).disabled).toBe(true);
    expect((page.querySelector('#cam-machine-spindle-power') as HTMLButtonElement).disabled).toBe(true);
    expect((page.querySelector('#cam-machine-add-material') as HTMLButtonElement).disabled).toBe(true);
    expect((page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).disabled).toBe(true);
    expect((presetRow(page, 'endmill-1-4').querySelector('button[data-action="override"]') as HTMLButtonElement).disabled).toBe(true);
    expect(presetCell(page, 'endmill-1-4', 'diameter').disabled).toBe(true);
    expect((presetRow(page, 'endmill-1-4').querySelector('[data-field="category"]') as HTMLSelectElement).disabled).toBe(true);

    (isOffline as jest.Mock).mockReturnValue(true);
    connectionChannel.sendEvent(false);
    expect((page.querySelector('#cam-machine-rigidity') as HTMLButtonElement).disabled).toBe(false);
    expect((page.querySelector('#cam-machine-add-material') as HTMLButtonElement).disabled).toBe(false);
    expect((page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).disabled).toBe(false);
    expect((presetRow(page, 'endmill-1-4').querySelector('button[data-action="override"]') as HTMLButtonElement).disabled).toBe(false);
  });

  test('[E230] [R270] [P10] switching override Tool category to Woodruff or Drill refreshes defaults from physics; drill rows show Z feed, disabled dashes, and Peck stepdown', async () => {
    const page = feedsPanel();
    document.body.appendChild(page);

    // Add an override on Aluminum (6061)
    (page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).click();
    await flush();

    // Tool selector includes Woodruff
    const catOptions = [...row(page, 'cut-1').querySelectorAll('select[data-field="category"] option')].map(o => o.textContent);
    expect(catOptions).toContain('Woodruff');

    // Switch to Woodruff -> refreshes defaults (Ø12, 6FL) and physics-computed numbers
    const expectedWoodruff = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', {category: 'woodruff'}, 'cut-1');
    setCategory(page, 'cut-1', 'woodruff');
    await flush();
    expect(cell(page, 'cut-1', 'diameter').textContent).toBe('12');
    expect(cell(page, 'cut-1', 'flutes').textContent).toBe('6');
    expect(cell(page, 'cut-1', 'rpm').textContent).toBe(String(expectedWoodruff.spindleRpm));
    expect(cell(page, 'cut-1', 'feed').textContent).toBe(String(expectedWoodruff.feedMmPerMin));
    expect(cell(page, 'cut-1', 'stepover').textContent).toBe(String(expectedWoodruff.stepoverPct));

    // Switch to Drill -> refreshes drill defaults (Ø6.35, 2FL HSS) with disabled dashes and Peck stepdown
    const expectedDrill = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', {category: 'drill'}, 'cut-1');
    setCategory(page, 'cut-1', 'drill');
    await flush();
    expect(row(page, 'cut-1').dataset.category).toBe('drill');
    expect(cell(page, 'cut-1', 'diameter').textContent).toBe('6.35');
    expect(cell(page, 'cut-1', 'flutes').textContent).toBe('2');
    expect(cell(page, 'cut-1', 'feed').textContent).toBe(String(expectedDrill.feedMmPerMin));
    expect(cell(page, 'cut-1', 'feed').title).toBe('Z feed (mm/min)');
    const numpadCalls = (Numpad as unknown as jest.Mock).mock.calls.length;
    for (const field of ['plungePct', 'stepover']) {
      const b = cell(page, 'cut-1', field);
      expect(b.textContent).toBe('\u2014');
      expect(b.disabled).toBe(true);
      expect(b.title).toBe('Not used by drills');
      b.click();
    }
    expect((Numpad as unknown as jest.Mock).mock.calls.length).toBe(numpadCalls);

    const peck = cell(page, 'cut-1', 'stepdown');
    expect(peck.textContent).toBe(`Peck ${expectedDrill.stepdownMm}`);
    expect(peck.title).toBe('Peck depth (mm)');
    expect(peck.querySelector('.feedsCellPrefix')?.textContent).toBe('Peck');
    peck.click();
    expect(lastNumpad()[0]).toBe(NumpadType.FLOAT);
    expect(lastNumpad()[1]()).toBe(String(expectedDrill.stepdownMm));
    lastNumpad()[2]('2.5');
    await flush();
    expect(peck.textContent).toBe('Peck 2.5');

    // Inch mode updates machine strip Max Feed and drill peck depth/tooltips
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(page.querySelector('#cam-machine-max-feed')!.textContent).toContain('ipm');
    expect(cell(page, 'cut-1', 'stepdown').title).toBe('Peck depth (in)');
    expect(cell(page, 'cut-1', 'stepdown').textContent).toBe(`Peck ${+(2.5 / 25.4).toFixed(4)}`);
    expect(cell(page, 'cut-1', 'feed').title).toBe('Z feed (ipm)');

    // Switching back to Endmill restores non-drill layout and physics values
    setCategory(page, 'cut-1', 'endmill');
    await flush();
    expect(cell(page, 'cut-1', 'plungePct').disabled).toBe(false);
    expect(cell(page, 'cut-1', 'plungePct').textContent).toBe('30');
    expect(cell(page, 'cut-1', 'stepover').disabled).toBe(false);
  });

  test('[E230] [R270] [P10] editing Tool/Ø/FL/Cutter on an auto row updates the machine-wide tool set, stays auto, recomputes live, shows in every material; Override snapshots it, Auto reverts to it', async () => {
    const page = feedsPanel();
    document.body.appendChild(page);
    const sel = (presetId: string, field: string) =>
      presetRow(page, presetId).querySelector(`select[data-field="${field}"]`) as HTMLSelectElement;
    const choose = (presetId: string, field: string, value: string) => {
      const s = sel(presetId, field);
      s.value = value;
      s.dispatchEvent(new Event('change'));
    };
    const toolOf = (presetId: string) => getMachineProfile().toolSet?.find(e => e.presetId == presetId);

    // Ø via Numpad (FLOAT) -> persisted machine-wide, row stays auto, computed cells recomputed
    presetCell(page, 'endmill-1-4', 'diameter').click();
    expect(lastNumpad()[0]).toBe(NumpadType.FLOAT);
    expect(lastNumpad()[1]()).toBe('6.35');
    lastNumpad()[2]('8');
    await flush();
    expect(toolOf('endmill-1-4')).toEqual({presetId: 'endmill-1-4', category: 'endmill', diameterMm: 8, flutes: 3, cutterMaterial: 'Carbide'});
    expect(getMachineProfile().materials.every(m => m.cuts.length == 0)).toBe(true);
    expect(presetRow(page, 'endmill-1-4').dataset.rowMode).toBe('auto');
    expect(presetCell(page, 'endmill-1-4', 'diameter').textContent).toBe('8');
    let expected = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', {category: 'endmill', diameterMm: 8, flutes: 3, cutterMaterial: 'Carbide'});
    expect(presetCell(page, 'endmill-1-4', 'rpm').textContent).toBe(String(expected.spindleRpm));
    expect(presetCell(page, 'endmill-1-4', 'feed').textContent).toBe(String(expected.feedMmPerMin));
    expect(presetCell(page, 'endmill-1-4', 'rpm').disabled).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"toolSet"'));

    // Out-of-range Ø / FL are rejected
    presetCell(page, 'endmill-1-4', 'diameter').click();
    lastNumpad()[2]('0');
    presetCell(page, 'endmill-1-4', 'flutes').click();
    lastNumpad()[2]('40');
    await flush();
    expect(toolOf('endmill-1-4')!.diameterMm).toBe(8);
    expect(toolOf('endmill-1-4')!.flutes).toBe(3);

    // FL (INTEGER) and Cutter -> recomputed
    presetCell(page, 'endmill-1-4', 'flutes').click();
    expect(lastNumpad()[0]).toBe(NumpadType.INTEGER);
    lastNumpad()[2]('2');
    choose('endmill-1-4', 'cutterMaterial', 'HSS');
    await flush();
    expect(toolOf('endmill-1-4')).toEqual({presetId: 'endmill-1-4', category: 'endmill', diameterMm: 8, flutes: 2, cutterMaterial: 'HSS'});
    expected = autoComputeCut(getMachineProfile(), 'Aluminum (6061)', {category: 'endmill', diameterMm: 8, flutes: 2, cutterMaterial: 'HSS'});
    expect(presetCell(page, 'endmill-1-4', 'rpm').textContent).toBe(String(expected.spindleRpm));
    expect(presetCell(page, 'endmill-1-4', 'feed').textContent).toBe(String(expected.feedMmPerMin));

    // Category: suitable geometry is kept (8 mm 2FL endmill -> chamfer), unsuitable gets defaults (-> face mill)
    choose('endmill-1-4', 'category', 'chamfer');
    await flush();
    expect(toolOf('endmill-1-4')).toEqual({presetId: 'endmill-1-4', category: 'chamfer', diameterMm: 8, flutes: 2, cutterMaterial: 'HSS'});
    expect(presetRow(page, 'endmill-1-4').dataset.rowMode).toBe('auto');
    choose('endmill-1-8', 'category', 'facemill');
    await flush();
    expect(toolOf('endmill-1-8')).toEqual({presetId: 'endmill-1-8', category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'});
    expect(presetRow(page, 'endmill-1-8').dataset.category).toBe('facemill');
    // Switching a row to Drill shows drill layout while staying auto
    choose('endmill-3-8', 'category', 'drill');
    await flush();
    expect(presetRow(page, 'endmill-3-8').dataset.rowMode).toBe('auto');
    expect(presetCell(page, 'endmill-3-8', 'plungePct').textContent).toBe('\u2014');
    expect(presetCell(page, 'endmill-3-8', 'stepdown').textContent).toMatch(/^Peck /);
    expect(getMachineProfile().materials.every(m => m.cuts.length == 0)).toBe(true);

    // The edit shows in every material (machine-wide)
    (page.querySelector('#cam-machine-materials button[data-material-id="mild-steel"]') as HTMLButtonElement).click();
    expect(presetCell(page, 'endmill-1-4', 'diameter').textContent).toBe('8');
    expect(sel('endmill-1-4', 'category').value).toBe('chamfer');
    expect(sel('endmill-1-4', 'cutterMaterial').value).toBe('HSS');
    const steel = autoComputeCut(getMachineProfile(), 'Mild Steel (1018)', {category: 'chamfer', diameterMm: 8, flutes: 2, cutterMaterial: 'HSS'});
    expect(presetCell(page, 'endmill-1-4', 'rpm').textContent).toBe(String(steel.spindleRpm));

    // Inch mode shows Ø in inches and Numpad commits inches
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(presetCell(page, 'endmill-1-4', 'diameter').textContent).toBe(String(+(8 / 25.4).toFixed(4)));
    presetCell(page, 'endmill-1-2', 'diameter').click();
    lastNumpad()[2]('0.75');
    await flush();
    expect(toolOf('endmill-1-2')!.diameterMm).toBeCloseTo(19.05, 6);
    presetCell(page, 'endmill-1-2', 'diameter').click();
    lastNumpad()[2]('0.5');
    await flush();
    expect(toolOf('endmill-1-2')).toBeUndefined(); // 0.5" == built-in 12.7 mm: no edit stored
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');

    // Override snapshots the edited tool + current computed values; editing it changes only the override
    (presetRow(page, 'endmill-1-4').querySelector('button[data-action="override"]') as HTMLButtonElement).click();
    await flush();
    const steelCuts = () => getMachineProfile().materials.find(m => m.id == 'mild-steel')!.cuts;
    expect(steelCuts()).toHaveLength(1);
    expect(steelCuts()[0]).toMatchObject({
      presetId: 'endmill-1-4', category: 'chamfer', diameterMm: 8, flutes: 2, cutterMaterial: 'HSS',
      spindleRpm: steel.spindleRpm, feedMmPerMin: steel.feedMmPerMin,
    });
    expect(presetRow(page, 'endmill-1-4').dataset.rowMode).toBe('override');
    presetCell(page, 'endmill-1-4', 'diameter').click();
    lastNumpad()[2]('9');
    await flush();
    expect(steelCuts()[0].diameterMm).toBe(9);
    expect(toolOf('endmill-1-4')!.diameterMm).toBe(8);

    // Auto removes the override and shows the machine-wide tool again
    (presetRow(page, 'endmill-1-4').querySelector('button[data-action="revert"]') as HTMLButtonElement).click();
    await flush();
    expect(steelCuts()).toEqual([]);
    expect(presetRow(page, 'endmill-1-4').dataset.rowMode).toBe('auto');
    expect(presetCell(page, 'endmill-1-4', 'diameter').textContent).toBe('8');
    expect(presetCell(page, 'endmill-1-4', 'rpm').textContent).toBe(String(steel.spindleRpm));
  });

  test('[E230] [R270] legacy machine.json cuts with an absolute plunge show their Plunge % of feed; a legacy drill shows its plunge as Feed', () => {
    setMachineProfileForTests({version: 1, materials: [{id: 'alu', name: 'Aluminum (6061)', cuts: [
      {id: 'em', category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin: 900, plungeFeedMmPerMin: 250, stepdownMm: 4, stepoverPct: 40},
      {id: 'dr', category: 'drill', diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS', spindleRpm: 2500, feedMmPerMin: 900, plungeFeedMmPerMin: 180, stepdownMm: 3, stepoverPct: 100},
    ]}]} as unknown as MachineCuttingProfile);
    const page = feedsPanel();
    document.body.appendChild(page);
    expect(cell(page, 'em', 'plungePct').textContent).toBe('28');
    expect(cell(page, 'dr', 'feed').textContent).toBe('180');
    expect(cell(page, 'dr', 'plungePct').textContent).toBe('\u2014');
  });
});
