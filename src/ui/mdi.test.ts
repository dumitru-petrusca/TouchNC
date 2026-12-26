import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import {sendCommandAndGetStatus} from '../http/http';
import {mdi, mdiRows} from './mdi';
import {processMachineState} from '../machine/machine';
import {processModal} from '../machine/modal';
import {clearTool, processTools, setToolParams} from '../machine/tools';
import {messages} from '../messages/messages';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const btn = (id: string) => document.getElementById(id) as HTMLButtonElement;
const type = (id: string, text: string) => {
  input(id).value = text;
  input(id).dispatchEvent(new Event('input', {bubbles: true}));
};
const key = (id: string, k: string) =>
    input(id).dispatchEvent(new KeyboardEvent('keyup', {key: k, bubbles: true}));

describe('MDI', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '';
    localStorage.clear();
    (sendCommandAndGetStatus as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    document.body.innerHTML = '';
  });

  test('[E371] [R35] [R360] [M91] in Alarm, lines that move or spin are refused; $ commands and modes are sent', () => {
    const errorSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    document.body.appendChild(mdi());
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
    for (const line of ['G0 X10', 'M3 S1000']) {
      type('mditext0', line);
      key('mditext0', 'Enter');
    }
    expect(sent()).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Machine is in alarm. Unlock first.');
    for (const line of ['$X', 'G21', 'M5']) {
      type('mditext0', line);
      key('mditext0', 'Enter');
    }
    expect(sent()).toEqual(['$X', 'G21', 'M5']);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
    type('mditext0', 'G1 Z-1 F100');
    btn('btn_mditext0').click();
    expect(sent()).toEqual(['$X', 'G21', 'M5']);
    expect(errorSpy).toHaveBeenLastCalledWith('E-Stop is active. Release E-Stop, then reset and unlock.');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    errorSpy.mockRestore();
  });

  test('mdi() has three G-code lines, each with a send button', () => {
    document.body.appendChild(mdi());
    for (const id of ['mditext0', 'mditext1', 'mditext2']) {
      expect(input(id).placeholder).toBe('G-code');
      expect(btn('btn_' + id).title).toBe('Submit GCode Command');
      expect(btn('btn_' + id).value).toBe(id);
    }
    expect(document.getElementById('mdi')).not.toBeNull();
  });

  test('mdi() lines are disabled while a program runs or is paused', () => {
    const e = mdi();  // also when its tab is not shown
    const controls = () => Array.from(e.querySelectorAll('input, button')) as HTMLInputElement[];
    processMachineState('<Run|MPos:0,0,0|FS:0,0>');
    expect(controls().every(c => c.disabled)).toBe(true);
    processMachineState('<Hold:0|MPos:0,0,0|FS:0,0>');
    expect(controls().every(c => c.disabled)).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    expect(controls().every(c => !c.disabled)).toBe(true);
  });

  test('the send button sends its line and flashes', () => {
    document.body.appendChild(mdi());
    input('mditext1').value = 'G0 X10';
    // tap the icon inside the button, as a finger would
    const icon = btn('btn_mditext1').querySelector('svg')!;
    icon.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(sent()).toEqual(['G0 X10']);
    expect(btn('btn_mditext1').style.backgroundColor).not.toBe('');
    jest.advanceTimersByTime(250);
    expect(btn('btn_mditext1').style.backgroundColor).toBe('');
  });

  test('Enter sends the line, leaves the field and flashes its button; other keys do nothing', () => {
    document.body.appendChild(mdi());
    input('mditext0').value = 'M3 S1000';
    input('mditext0').focus();
    key('mditext0', 'a');
    expect(sent()).toEqual([]);
    key('mditext0', 'Enter');
    expect(sent()).toEqual(['M3 S1000']);
    expect(document.activeElement).not.toBe(input('mditext0'));
    expect(btn('btn_mditext0').style.backgroundColor).not.toBe('');
    jest.advanceTimersByTime(250);
    expect(btn('btn_mditext0').style.backgroundColor).toBe('');
  });

  test('Enter in a field without a button in the page still sends', () => {
    const list = mdi();
    const field = list.querySelector('#mditext2') as HTMLInputElement;
    list.querySelector('#btn_mditext2')!.remove();
    document.body.appendChild(list);
    field.value = 'G4 P1';
    field.dispatchEvent(new KeyboardEvent('keyup', {key: 'Enter', bubbles: true}));
    expect(sent()).toEqual(['G4 P1']);
  });

  test('mdiRows keeps each line on this device', () => {
    localStorage.setItem('touchnc.mdi.1', 'G28');
    const list = mdiRows(3);
    document.body.appendChild(list);
    expect(list.id).toBe('manual-mdi');
    expect(list.style.overflowY).toBe('auto');
    expect(input('manual-mdi-0').value).toBe('');
    expect(input('manual-mdi-1').value).toBe('G28');
    expect(input('manual-mdi-2').value).toBe('');
    expect(input('manual-mdi-0').parentElement!.style.height).toBe('auto');

    type('manual-mdi-2', 'G0 Z5');
    expect(localStorage.getItem('touchnc.mdi.2')).toBe('G0 Z5');

    // a fresh list (e.g. after a reload) shows the saved lines
    document.body.innerHTML = '';
    document.body.appendChild(mdiRows(3));
    expect(input('manual-mdi-2').value).toBe('G0 Z5');
    expect(input('manual-mdi-1').value).toBe('G28');
  });

  test('mdiRows lines can be sent again with their button', () => {
    localStorage.setItem('touchnc.mdi.0', '$H');
    document.body.appendChild(mdiRows(2));
    btn('btn_manual-mdi-0').click();
    expect(sent()).toEqual(['$H']);
  });

  test('mdiRows(0) is an empty list', () => {
    const list = mdiRows(0);
    expect(list.querySelectorAll('input').length).toBe(0);
  });

  test('[E247] [R284] [I10] [M64] MDI blocks M3/M03/M4/M04 while touch probe is loaded or selected', async () => {
    messages.clear();
    processTools('[TOOLS:1,6mm flat,0;15,--,0]');
    await setToolParams(15, {type: 'PROBE', diameterMm: 2});
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    document.body.appendChild(mdi());

    try {
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
      for (const cmd of ['M3 S1000', 'M03', 'M4 S500', 'M04']) {
        input('mditext0').value = cmd;
        btn('btn_mditext0').click();
        expect(sent()).toEqual([]);
        expect(btn('btn_mditext0').style.backgroundColor).toBe('');
        expect(messages.latestEntry?.level).toBe('error');
        expect(messages.latestEntry?.text).toBe('Cannot start spindle while touch probe T15 is loaded');
      }

      // Enter key also blocks
      input('mditext1').value = 'M3 S500';
      key('mditext1', 'Enter');
      expect(sent()).toEqual([]);

      // Non-probe loaded, but MDI selects probe with M3 -> blocked
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
      input('mditext0').value = 'T15 M6 M04 S100';
      btn('btn_mditext0').click();
      expect(sent()).toEqual([]);

      // M5 and motion commands remain allowed while probe is loaded
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
      input('mditext0').value = 'M5';
      btn('btn_mditext0').click();
      input('mditext1').value = 'T1 M6 M3 S1000';
      btn('btn_mditext1').click();
      expect(sent()).toEqual(['M5', 'T1 M6 M3 S1000']);
    } finally {
      clearTool(15);
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    }
  });
});
