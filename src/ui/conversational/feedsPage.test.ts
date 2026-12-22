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

    // "+ Add material" is a button placed right next to "+ Add cut" in #feeds-actions
    const actionsEl = page.querySelector('#feeds-actions') as HTMLElement;
    const addMatBtn = actionsEl.querySelector('#cam-machine-add-material') as HTMLButtonElement;
    const addCutBtn = actionsEl.querySelector('#cam-machine-add-cut') as HTMLButtonElement;
    expect(addMatBtn.tagName).toBe('BUTTON');
    expect(addMatBtn.textContent).toBe('+ Add material');
    expect(addMatBtn.className).toBe(addCutBtn.className);
    expect(addMatBtn.closest('.feedsAddMatAnchor')?.nextElementSibling).toBe(addCutBtn);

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

    // Reset restores starter materials
    (isOffline as jest.Mock).mockReturnValue(false);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    (page.querySelector('#cam-machine-reset') as HTMLButtonElement).click();
    await flush();
    expect(page.querySelectorAll('#cam-machine-materials button[data-material-id]').length).toBe(2);
  });
});
