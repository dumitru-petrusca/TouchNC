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
import {MachineCuttingProfile} from '../../cam/feedsSpeeds';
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

  test('[E230] [R270] [P10] shows clean full-page reference cuts table with Numpad cells, adds template & custom materials, and auto-saves to machine.json', async () => {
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

    // No limits bar, no duplicate material-name input, no <input type="number">
    expect(page.querySelector('#cam-machine-limits')).toBeNull();
    expect(page.querySelector('#cam-machine-material-name')).toBeNull();
    expect(page.querySelector('input[type="number"]')).toBeNull();

    // Starter materials: Aluminum (6061) and Mild Steel (1018) (no <select> pill beside them)
    expect(page.querySelector('#cam-machine-materials select')).toBeNull();
    const pills = page.querySelectorAll('#cam-machine-materials button[data-material-id]');
    expect(pills.length).toBe(2);
    expect(pills[0].textContent).toBe('Aluminum (6061)');
    expect(pills[1].textContent).toBe('Mild Steel (1018)');
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);

    // "+ Material", "- Material", "+ Cut" in #feeds-actions (no Reset button)
    const actionsEl = page.querySelector('#feeds-actions') as HTMLElement;
    const addMatBtn = actionsEl.querySelector('#cam-machine-add-material') as HTMLButtonElement;
    const delMatBtn = actionsEl.querySelector('#cam-machine-delete-material') as HTMLButtonElement;
    const addCutBtn = actionsEl.querySelector('#cam-machine-add-cut') as HTMLButtonElement;
    expect(addMatBtn.tagName).toBe('BUTTON');
    expect(addMatBtn.textContent).toBe('+ Material');
    expect(delMatBtn.textContent).toBe('- Material');
    expect(addCutBtn.textContent).toBe('+ Cut');
    expect(addMatBtn.className).toBe(addCutBtn.className);
    expect(addMatBtn.closest('.popupMenuAnchor')?.nextElementSibling).toBe(delMatBtn);
    expect(delMatBtn.nextElementSibling).toBe(addCutBtn);
    expect(page.querySelector('#cam-machine-reset')).toBeNull();

    // Clicking "+ Add material" opens dropdown; Escape & outside click close it
    const menu = page.querySelector('#cam-machine-add-material-menu') as HTMLElement;
    expect(menu.hidden).toBe(true);
    addMatBtn.click();
    expect(menu.hidden).toBe(false);
    expect(addMatBtn.getAttribute('aria-expanded')).toBe('true');
    expect(menu.querySelector('[data-template-id="aluminum-7075"]')?.textContent).toBe('Aluminum (7075)');
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(menu.hidden).toBe(true);
    addMatBtn.click();
    expect(menu.hidden).toBe(false);
    document.body.click();
    expect(menu.hidden).toBe(true);

    // Add Brass (360) from dropdown -> auto-populates scaled cuts and auto-saves to machine.json
    addMatBtn.click();
    (menu.querySelector('[data-template-id="brass-360"]') as HTMLButtonElement).click();
    await flush();
    const pillsAfterBrass = page.querySelectorAll('#cam-machine-materials button[data-material-id]');
    expect(pillsAfterBrass.length).toBe(3);
    expect(pillsAfterBrass[2].textContent).toBe('Brass (360)');
    expect(pillsAfterBrass[2].getAttribute('aria-pressed')).toBe('true');
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"Brass (360)"'));

    // Edit RPM on row 0 via Numpad (INTEGER) -> updates button text and auto-saves immediately
    const rpmBtn = page.querySelector('#cam-machine-cuts-table tbody tr button[data-field="rpm"]') as HTMLButtonElement;
    rpmBtn.click();
    expect(Numpad).toHaveBeenCalledWith(NumpadType.INTEGER, expect.any(Function), expect.any(Function));
    const rpmCommit = (Numpad as unknown as jest.Mock).mock.calls.at(-1)[2] as (v: string) => void;
    rpmCommit('4800');
    await flush();
    expect(rpmBtn.textContent).toBe('4800');
    const brass = getMachineProfile().materials.find(m => m.name == 'Brass (360)')!;
    expect(brass.cuts[0].spindleRpm).toBe(4800);

    // Edit Diameter on row 0 via Numpad (FLOAT)
    const diaBtn = page.querySelector('#cam-machine-cuts-table tbody tr button[data-field="diameter"]') as HTMLButtonElement;
    diaBtn.click();
    expect(Numpad).toHaveBeenLastCalledWith(NumpadType.FLOAT, expect.any(Function), expect.any(Function));
    const diaCommit = (Numpad as unknown as jest.Mock).mock.calls.at(-1)[2] as (v: string) => void;
    diaCommit('8');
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

    // Delete active custom material
    (page.querySelector('#cam-machine-delete-material') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-materials button[data-material-id]').length).toBe(3);

    // Add cut row & remove row
    (page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(7);

    (page.querySelector('#cam-machine-cuts-table tbody tr button[data-action="remove-cut"]') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);

    // ProgramLocked disables controls while connected, but stays editable offline
    processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
    expect((page.querySelector('#cam-machine-add-material') as HTMLButtonElement).disabled).toBe(true);
    expect((page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).disabled).toBe(true);
    expect((page.querySelector('#cam-machine-cuts-table tbody tr button[data-field="rpm"]') as HTMLButtonElement).disabled).toBe(true);

    (isOffline as jest.Mock).mockReturnValue(true);
    connectionChannel.sendEvent(false);
    expect((page.querySelector('#cam-machine-add-material') as HTMLButtonElement).disabled).toBe(false);
    expect((page.querySelector('#cam-machine-add-cut') as HTMLButtonElement).disabled).toBe(false);
  });

  const row = (page: HTMLElement, id: string) =>
    page.querySelector(`#cam-machine-cuts-table tr[data-cut-id="${id}"]`) as HTMLTableRowElement;
  const cell = (page: HTMLElement, id: string, field: string) =>
    row(page, id).querySelector(`[data-field="${field}"]`) as HTMLButtonElement;
  const lastNumpad = () =>
    (Numpad as unknown as jest.Mock).mock.calls.at(-1) as [NumpadType, () => string, (v: string) => void];
  const setCategory = (page: HTMLElement, id: string, category: string) => {
    const sel = row(page, id).querySelector('select[data-field="category"]') as HTMLSelectElement;
    sel.value = category;
    sel.dispatchEvent(new Event('change'));
  };

  test('[E230] [R270] [P10] Plunge % column edits the stored % of feed; drill rows show a Z feed, a disabled \u2014 for Plunge % and Stepover, and a Peck stepdown', async () => {
    const page = feedsPanel();
    document.body.appendChild(page);
    const heads = [...page.querySelectorAll('#cam-machine-cuts-table thead th')].map(th => th.textContent);
    expect(heads).toEqual(['Tool', '\u00d8 (mm)', 'FL', 'Cutter', 'Feed (mm/min)', 'Plunge %', 'Stepdown (mm)', 'Stepover %', 'RPM', '']);

    // Plunge % of an endmill row: integer Numpad 1..100, saved as plungePct
    const plunge = cell(page, 'alu-em-14', 'plungePct');
    expect(plunge.textContent).toBe('28');
    expect(plunge.title).toBe('Plunge (% of feed)');
    expect(plunge.disabled).toBe(false);
    plunge.click();
    expect(lastNumpad()[0]).toBe(NumpadType.INTEGER);
    lastNumpad()[2]('35');
    await flush();
    expect(plunge.textContent).toBe('35');
    expect(getMachineProfile().materials[0].cuts[1].plungePct).toBe(35);
    expect(writeFile).toHaveBeenLastCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"plungePct": 35'));
    plunge.click();
    lastNumpad()[2]('150');
    lastNumpad()[2]('0');
    await flush();
    expect(plunge.textContent).toBe('35');
    expect(getMachineProfile().materials[0].cuts[1].plungePct).toBe(35);

    // Drill row: Feed is the editable Z feed; Plunge % and Stepover are a disabled muted dash in a value-sized cell
    expect(row(page, 'alu-drill-14').dataset.category).toBe('drill');
    const zFeed = cell(page, 'alu-drill-14', 'feed');
    expect(zFeed.textContent).toBe('180');
    expect(zFeed.title).toBe('Z feed (mm/min)');
    expect(zFeed.disabled).toBe(false);
    const numpadCalls = (Numpad as unknown as jest.Mock).mock.calls.length;
    for (const field of ['plungePct', 'stepover']) {
      const b = cell(page, 'alu-drill-14', field);
      expect(b.textContent).toBe('\u2014');
      expect(b.disabled).toBe(true);
      expect(b.title).toBe('Not used by drills');
      expect(b.classList.contains('feedsCellNumBtn')).toBe(true);
      expect(b.classList.contains('feedsCellUnusedBtn')).toBe(true);
      b.click();
    }
    expect((Numpad as unknown as jest.Mock).mock.calls.length).toBe(numpadCalls);

    // Stepdown is the peck depth: `Peck <n>`, Numpad edits the bare number
    const peck = cell(page, 'alu-drill-14', 'stepdown');
    expect(peck.textContent).toBe('Peck 3');
    expect(peck.title).toBe('Peck depth (mm)');
    expect(peck.querySelector('.feedsCellPrefix')?.textContent).toBe('Peck');
    peck.click();
    expect(lastNumpad()[0]).toBe(NumpadType.FLOAT);
    expect(lastNumpad()[1]()).toBe('3');
    lastNumpad()[2]('2.5');
    await flush();
    expect(peck.textContent).toBe('Peck 2.5');
    zFeed.click();
    lastNumpad()[2]('150');
    await flush();
    expect(zFeed.textContent).toBe('150');
    const drill = getMachineProfile().materials[0].cuts[4];
    expect([drill.stepdownMm, drill.feedMmPerMin]).toEqual([2.5, 150]);

    // Switching a row to Drill sets Plunge % and Stepover % to 100 and redraws it; switching back restores defaults
    setCategory(page, 'alu-em-14', 'drill');
    await flush();
    expect(cell(page, 'alu-em-14', 'plungePct').textContent).toBe('\u2014');
    expect(cell(page, 'alu-em-14', 'stepover').disabled).toBe(true);
    expect(cell(page, 'alu-em-14', 'stepdown').textContent).toBe('Peck 4');
    expect(cell(page, 'alu-em-14', 'feed').textContent).toBe('900');
    let em14 = getMachineProfile().materials[0].cuts[1];
    expect([em14.category, em14.plungePct, em14.stepoverPct]).toEqual(['drill', 100, 100]);
    setCategory(page, 'alu-em-14', 'endmill');
    await flush();
    expect(cell(page, 'alu-em-14', 'plungePct').textContent).toBe('30');
    expect(cell(page, 'alu-em-14', 'plungePct').disabled).toBe(false);
    expect(cell(page, 'alu-em-14', 'stepover').textContent).toBe('40');
    expect(cell(page, 'alu-em-14', 'stepdown').textContent).toBe('4');
    em14 = getMachineProfile().materials[0].cuts[1];
    expect([em14.category, em14.plungePct, em14.stepoverPct]).toEqual(['endmill', 30, 40]);

    // Inch mode: the drill's tooltips and peck depth follow the active units
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(cell(page, 'alu-drill-14', 'stepdown').title).toBe('Peck depth (in)');
    expect(cell(page, 'alu-drill-14', 'stepdown').textContent).toBe(`Peck ${+(2.5 / 25.4).toFixed(4)}`);
    expect(cell(page, 'alu-drill-14', 'feed').title).toBe('Z feed (ipm)');

    // Unused drill cells stay disabled when the page is unlocked offline
    (isOffline as jest.Mock).mockReturnValue(true);
    connectionChannel.sendEvent(false);
    expect(cell(page, 'alu-drill-14', 'plungePct').disabled).toBe(true);
    expect(cell(page, 'alu-drill-14', 'feed').disabled).toBe(false);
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
