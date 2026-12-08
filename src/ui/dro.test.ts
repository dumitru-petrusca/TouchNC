import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('')),
}));
jest.mock('./numpad', () => ({
  ...jest.requireActual('./numpad'),
  Numpad: jest.fn(),
}));

// the jog speed buttons need loaded preferences; not under test here
jest.mock('../machine/jogPanel', () => ({
  JogPanel: jest.fn().mockImplementation(() => ({
    create: () => {
      const e = document.createElement('div');
      e.id = 'fake-jog-panel';
      return e;
    }
  })),
}));

import {sendCommandAndGetStatus} from '../http/http';
import {Numpad, NumpadType} from './numpad';
import {axesDRO} from './dro';
import {axisNames, processMachineState} from '../machine/machine';
import {currentModal} from '../machine/modal';
import {setProgramRunning} from './ui';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const btn = (id: string) => document.getElementById(id) as HTMLButtonElement;

/** Clicks the icon inside the button, as a finger would: the handlers look up the parent button. */
const tap = (id: string) => {
  const b = btn(id);
  const inner = b.querySelector('span, svg') as HTMLElement | null;
  (inner ?? b).dispatchEvent(new MouseEvent('click', {bubbles: true}));
};

describe('axes DRO', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    (Numpad as unknown as jest.Mock).mockClear();
    currentModal.units = 'G21';
    processMachineState('<Idle|MPos:10,5,15|FS:0,0|WCO:0,0,0>');
    document.body.appendChild(axesDRO());
  });

  afterEach(() => {
    setProgramRunning(false);
    document.body.innerHTML = '';
  });

  test('one row per axis, with its label and all controls', () => {
    for (const axis of axisNames) {
      const row = document.getElementById(`${axis}-dro`)!;
      expect(row).not.toBeNull();
      expect(row.textContent).toContain(axis.toUpperCase());
      for (const id of ['wpos', 'mpos', 'zero', 'lock', 'half', 'goto0']) {
        expect(document.getElementById(`${id}-${axis}`)).not.toBeNull();
      }
    }
    expect(btn('zero-x').textContent).toContain('Zero');
    expect(btn('lock-x').textContent).toContain('Locked');
    expect(btn('half-x').textContent).toBe('1/2');
    expect(btn('goto0-x').textContent).toContain('Go to 0');
    expect(btn('zero-y').title).toBe('Set Y to 0');
    expect(btn('wpos-z').title).toBe('Modify z position');
    expect(document.getElementById('fake-jog-panel')).not.toBeNull();
  });

  test('positions from the status report are shown', () => {
    processMachineState('<Idle|MPos:10,5,16.5|FS:0,0|WCO:1,2,3>');
    expect(btn('wpos-x').textContent).toBe('9.00');
    expect(btn('wpos-y').textContent).toBe('3.00');
    expect(document.getElementById('mpos-z')!.textContent).toBe('16.50');
  });

  test('Zero sets the axis work position to 0', () => {
    tap('zero-x');
    tap('zero-z');
    expect(sent()).toEqual(['G10 L20 P0 X0', 'G10 L20 P0 Z0']);
  });

  test('1/2 halves the current work position', () => {
    processMachineState('<Idle|MPos:10,5,15|FS:0,0|WCO:0,0,0>');
    tap('half-x');
    tap('half-y');
    expect(sent()).toEqual(['G10 L20 P0 X5', 'G10 L20 P0 Y2.5']);
  });

  test('1/2 works in the current units', () => {
    processMachineState('<Idle|MPos:25.4,0,0|FS:0,0|WCO:0,0,0>');
    currentModal.units = 'G20';
    tap('half-x');
    expect(sent()).toEqual(['G10 L20 P0 X0.5']);
  });

  test('Go to 0 moves the axis to work 0 in absolute mode', () => {
    tap('goto0-y');
    expect(sent()).toEqual(['G90 G0 Y0']);
  });

  test('the lock button toggles the MPG lock of the axis', () => {
    tap('lock-z');
    expect(sent()).toEqual(['$TLZ']);
  });

  test('tapping the position opens a numpad that reads, sets and moves to the position', () => {
    processMachineState('<Idle|MPos:12.5,5,15|FS:0,0|WCO:0,0,0>');
    btn('wpos-x').click();
    const mock = Numpad as unknown as jest.Mock;
    expect(mock).toHaveBeenCalledTimes(1);
    const [type, get, set, goto] = mock.mock.calls[0];
    expect(type).toBe(NumpadType.FLOAT);
    expect(get()).toBe('12.50');
    set('3.25');
    goto('7');
    expect(sent()).toEqual(['G10 L20 P0 x3.25', 'G90 G0 x7']);
  });

  test('the controls ignore taps while a program runs', () => {
    setProgramRunning(true);
    btn('zero-x').click();
    btn('half-x').click();
    btn('goto0-x').click();
    btn('lock-x').click();
    btn('wpos-x').click();
    expect(sent()).toEqual([]);
    expect(Numpad).not.toHaveBeenCalled();
  });
});
