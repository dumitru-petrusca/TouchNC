import '../ui/ui';
import '../ui/button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.reject(Object.assign(new Error('404'), {status: 404}))),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn(), message: jest.fn()},
}));

import {sendCommandAndGetStatus} from '../http/http';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';
import {processMachineState} from '../machine/machine';
import {processModal} from '../machine/modal';
import {clearTool, processTools, setCurrentToolOffset, setToolParams, toolSlotLabel} from '../machine/tools';
import {ToolPickerDialog} from './toolPickerDlg';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const flush = () => new Promise(r => setTimeout(r, 0));

describe('ToolPickerDialog ([U94], [R302])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    document.body.innerHTML = '';
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    processTools('[TOOLS:' + Array.from({length: 15}, (_, i) => `${i + 1},--,0`).join(';') + ']');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('[R302] [R60] rows use the Tools list label (structured summary over the $TT name)', async () => {
    processTools('[TOOLS:1,6.35mm flat 2FL,0;3,6.5mm v 90deg 4FL,-7.135;15,--,0]');
    await setToolParams(3, {type: 'CHAMFER', diameterMm: 6.5, tipAngleDeg: 90, flutes: 4});
    await flush();
    new ToolPickerDialog();
    const row3 = document.getElementById('tool-picker-slot-3')!;
    expect(row3.textContent).toContain(toolSlotLabel(3));
    expect(toolSlotLabel(3)).toContain('Ø6.5');
    expect(row3.textContent).not.toContain('6.5mm v 90deg 4FL');
  });

  test('[E288] [R302] [R59] lists defined tools with badges and offsets, loads selected tool with G43.1, and closes', async () => {
    processTools('[TOOLS:1,6mm flat,0;4,3mm flat,-20;15,--,0]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-50);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T4 F0 S0]');
    setCurrentToolOffset(-70);
    await flush();
    (sendCommandAndGetStatus as jest.Mock).mockClear();

    new ToolPickerDialog();

    const dlg = document.getElementById('tool-picker-dialog')!;
    expect(dlg).not.toBeNull();
    const rows = [...dlg.querySelectorAll<HTMLButtonElement>('button[data-tool-slot]')];
    expect(rows.map(r => r.dataset.toolSlot)).toEqual(['1', '4']);

    expect(rows[0].textContent).toContain('T1');
    expect(rows[0].textContent).toContain('reference');
    expect(rows[0].textContent).toContain('0.00');
    expect(rows[1].textContent).toContain('T4');
    expect(rows[1].textContent).toContain('loaded');
    expect(rows[1].textContent).toContain('-20.00');

    // Selecting T1 loads it (T1 -> G43.1 Z0 -> $G) and closes the dialog
    rows[0].click();
    await flush();
    expect(sent()).toEqual(['T1', 'G43.1 Z0', '$G']);
    expect(document.getElementById('tool-picker-dialog')).toBeNull();
  });

  test('[R302] tapping the already-loaded slot closes without sending commands; empty slots are hidden', async () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm ball,-5]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    (sendCommandAndGetStatus as jest.Mock).mockClear();

    new ToolPickerDialog();
    expect(document.getElementById('tool-picker-toggle-empty')).toBeNull();
    const rows = [...document.querySelectorAll<HTMLButtonElement>('#tool-picker-list button[data-tool-slot]')];
    expect(rows.map(r => r.dataset.toolSlot)).toEqual(['1', '2']);

    document.getElementById('tool-picker-slot-2')!.click();
    await flush();
    expect(sent()).toEqual([]);
    expect(document.getElementById('tool-picker-dialog')).toBeNull();
  });

  test('[R302] shows all 15 slots automatically when all slots are empty, and badges probe / unmeasured tools', async () => {
    new ToolPickerDialog();
    expect(document.querySelectorAll('#tool-picker-list button[data-tool-slot]')).toHaveLength(15);
    document.getElementById('tool-picker-close')!.click();

    await setToolParams(15, {type: 'PROBE', diameterMm: 2});
    processTools('[TOOLS:1,6mm flat,0;15,2mm probe,0]');
    new ToolPickerDialog();
    const t15 = document.getElementById('tool-picker-slot-15')!;
    expect(t15.textContent).toContain('reference');
    expect(t15.textContent).toContain('probe');
    expect(t15.textContent).toContain('unmeasured');
    clearTool(15);
  });
});
