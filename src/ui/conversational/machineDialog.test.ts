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

import {writeFile} from '../../http/http';
import {closeModal} from '../../dialog/modaldlg';
import {processMachineState} from '../../machine/machine';
import {processModal} from '../../machine/modal';
import {getMachineProfile, MACHINE_PROFILE_FILE_NAME, setMachineProfileForTests} from '../../cam/machineProfile';
import {openMachineDialog} from './machineDialog';

const flush = () => new Promise(r => setTimeout(r, 0));
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('MachineDialog ([U91], [R270])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    setMachineProfileForTests();
  });

  afterEach(() => {
    closeModal('');
  });

  test('[E230] [R270] shows tabular reference cuts per material, adds Brass 360, edits inline, and auto-saves to machine.json', async () => {
    openMachineDialog();
    const dlg = document.getElementById('cam-machine-dialog')!;
    expect(dlg).not.toBeNull();

    // Starter materials: Aluminum 6061 and Mild Steel (1018)
    const pills = dlg.querySelectorAll('#cam-machine-materials button[data-material-id]');
    expect(pills.length).toBe(2);
    expect(pills[0].textContent).toBe('Aluminum 6061');
    expect(pills[1].textContent).toBe('Mild Steel (1018)');
    expect(dlg.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);

    // Add Brass (360) from template -> auto-populates scaled cuts and auto-saves to machine.json
    const addSel = dlg.querySelector('#cam-machine-add-material') as HTMLSelectElement;
    addSel.value = 'brass-360';
    addSel.dispatchEvent(new Event('change'));
    await flush();
    expect(dlg.querySelectorAll('#cam-machine-materials button[data-material-id]').length).toBe(3);
    expect((dlg.querySelector('#cam-machine-material-name') as HTMLInputElement).value).toBe('Brass (360)');
    expect(dlg.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"Brass (360)"'));

    // Edit RPM on row 0 -> auto-saves immediately on change
    const rpmInp = dlg.querySelector('#cam-machine-cuts-table tbody tr input[data-field="rpm"]') as HTMLInputElement;
    rpmInp.value = '4800';
    rpmInp.dispatchEvent(new Event('change'));
    await flush();
    const brass = getMachineProfile().materials.find(m => m.name == 'Brass (360)')!;
    expect(brass.cuts[0].spindleRpm).toBe(4800);

    // Add cut row & delete row
    (dlg.querySelector('#cam-machine-add-cut') as HTMLButtonElement).click();
    await flush();
    expect(dlg.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(7);

    (dlg.querySelector('#cam-machine-cuts-table tbody tr button') as HTMLButtonElement).click();
    await flush();
    expect(dlg.querySelectorAll('#cam-machine-cuts-table tbody tr').length).toBe(6);

    // ProgramLocked disables controls
    processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
    expect((dlg.querySelector('#cam-machine-max-rpm') as HTMLInputElement).disabled).toBe(true);
    expect((dlg.querySelector('#cam-machine-add-cut') as HTMLButtonElement).disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });
});
