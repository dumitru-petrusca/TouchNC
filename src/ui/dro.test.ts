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
import {axesDRO, axesDROPanel, compactAxesDRO, toolsDROStrip} from './dro';
import {axisNames, processMachineState} from '../machine/machine';
import {currentModal, processModal} from '../machine/modal';
import {setProgramRunning} from './ui';
import {machineSettings} from '../config/machinesettings';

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
    expect(btn('lock-x').textContent).toBe('No MPG');  // config.yaml has no handwheel (not loaded)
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

  test('the lock button toggles the MPG lock of the axis', async () => {
    await loadConfig('axes:\n  z:\n    mpg:\n      a_pin: gpio.32\n');
    tap('lock-z');
    expect(sent()).toEqual(['$TLZ']);
    machineSettings.settings = undefined;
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

  test('refreshes the MPG buttons once machineSettings finishes loading asynchronously', async () => {
    machineSettings.settings = undefined;
    const lockX = btn('lock-x');
    const lockY = btn('lock-y');

    // Status arrives before config.yaml has finished loading: buttons show "No MPG".
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.textContent).toBe('No MPG');
    expect(lockX.disabled).toBe(true);
    expect(lockY.textContent).toBe('No MPG');
    expect(lockY.disabled).toBe(true);

    // config.yaml loads asynchronously with X MPG configured: X updates immediately without a tab switch.
    await loadConfig('axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n');
    expect(lockX.textContent).toContain('Unlocked');
    expect(lockX.disabled).toBe(false);
    expect(lockY.textContent).toBe('No MPG');
    expect(lockY.disabled).toBe(true);

    // locked by the controller
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:0>');
    expect(lockX.textContent).toContain('Locked');
    expect(lockX.disabled).toBe(false);

    // Transitioning Run -> Idle without an MPG state change keeps unconfigured axes disabled.
    processMachineState('<Run|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.disabled).toBe(true);
    expect(lockY.disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.disabled).toBe(false);
    expect(lockY.disabled).toBe(true);

    machineSettings.settings = undefined;
  });

  test('the row controls are disabled while a program runs or is paused', () => {
    const controls = () => ['wpos-x', 'zero-x', 'half-x', 'goto0-x', 'zero-y'].map(btn);
    expect(controls().every(b => !b.disabled)).toBe(true);
    processMachineState('<Run|MPos:0,0,0|FS:0,0>');
    expect(controls().every(b => b.disabled)).toBe(true);
    processMachineState('<Hold:0|MPos:0,0,0|FS:0,0>');
    expect(controls().every(b => b.disabled)).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    expect(controls().every(b => !b.disabled)).toBe(true);
  });

  test('every copy follows the machine, also one that is not in the page (a hidden tab)', () => {
    const hidden = axesDRO();  // another tab's copy, detached
    const inHidden = (id: string) => hidden.querySelector(`#${id}`) as HTMLButtonElement;
    processMachineState('<Run|MPos:25.4,5,15|FS:0,0|WCO:0,0,0>');
    expect(inHidden('wpos-x').textContent).toBe('25.40');
    expect(inHidden('zero-x').disabled).toBe(true);
    expect(btn('wpos-x').textContent).toBe('25.40');

    // a units change ($G report) shows the positions in the new units, in every copy
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
    expect(inHidden('wpos-x').textContent).toBe('1.000');
    expect(btn('wpos-x').textContent).toBe('1.000');
    expect((hidden.querySelector('#mpos-x') as HTMLElement).textContent).toBe('1.000');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:25.4,5,15|FS:0,0|WCO:0,0,0>');
  });

  test('axesDROPanel gives the DRO and its column of axis rows', () => {
    const dro = axesDROPanel();
    expect(dro.positions.id).toBe('axis-position');
    expect(dro.element.contains(dro.positions)).toBe(true);
    for (const axis of axisNames) {
      expect(dro.positions.querySelector(`#${axis}-dro`)).not.toBeNull();
    }
  });

  test('a new copy shows the current values at once', () => {
    processMachineState('<Idle|MPos:7,8,9|FS:0,0|WCO:0,0,0>');
    const late = axesDRO();
    expect((late.querySelector('#wpos-y') as HTMLElement).textContent).toBe('8.00');
    expect((late.querySelector('#mpos-z') as HTMLElement).textContent).toBe('9.00');
  });

  test('[P1] [R21] [R22] compactAxesDRO shows stacked Work/Mach positions without header and clicking an axis zeroes it when idle', () => {
    document.body.innerHTML = '';
    const compact = compactAxesDRO();
    document.body.appendChild(compact);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:25.4,10,5|FS:0,0|WCO:5.4,2,1>');
    expect(compact.id).toBe('compact-dro');
    expect(compact.textContent).not.toContain('Work');
    expect(compact.textContent).not.toContain('Mach');
    expect(compact.querySelector('#wpos-x')!.textContent).toBe('20.00');
    expect(compact.querySelector('#mpos-x')!.textContent).toBe('25.40');
    expect(compact.querySelector('#wpos-y')!.textContent).toBe('8.00');
    expect(compact.querySelector('#wpos-z')!.textContent).toBe('4.00');

    const xRow = compact.querySelector('#x-dro') as HTMLButtonElement;
    const zRow = compact.querySelector('#z-dro') as HTMLButtonElement;
    expect(xRow.tagName).toBe('BUTTON');
    expect(xRow.hasAttribute('data-unsafe-while-running')).toBe(true);
    xRow.click();
    expect(sent()).toEqual(['G10 L20 P0 X0']);
    zRow.click();
    expect(sent()).toEqual(['G10 L20 P0 X0', 'G10 L20 P0 Z0']);

    processMachineState('<Run|MPos:25.4,10,5|FS:500,0|WCO:5.4,2,1>');
    expect(xRow.disabled).toBe(true);
    xRow.click();
    expect(sent()).toEqual(['G10 L20 P0 X0', 'G10 L20 P0 Z0']);

    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
    expect(compact.querySelector('#mpos-x')!.textContent).toBe('1.000');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });

  test('[P1] [R21] toolsDROStrip shows read-only XYZ + Mach Z, inline jog controls, and Z MPG only when configured', async () => {
    document.body.innerHTML = '';
    const strip = toolsDROStrip();
    document.body.appendChild(strip);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    processMachineState('<Idle|MPos:25.4,10,15|FS:0,0|WCO:5.4,2,5>');
    expect(strip.id).toBe('tools-dro');
    expect(strip.querySelector('#wpos-x')!.textContent).toBe('20.00');
    expect(strip.querySelector('#wpos-y')!.textContent).toBe('8.00');
    expect(strip.querySelector('#wpos-z')!.textContent).toBe('10.00');
    expect(strip.querySelector('#mpos-z')!.textContent).toBe('15.00');
    expect(strip.querySelector('#zero-x')).toBeNull();
    expect(strip.querySelector('#half-z')).toBeNull();
    expect(strip.querySelector('#goto0-z')).toBeNull();
    // Z MPG toggle stays hidden until Z MPG is configured in config.yaml
    const zLock = strip.querySelector('#lock-z') as HTMLButtonElement;
    expect(zLock.hidden).toBe(true);

    await loadConfig('axes:\n  z:\n    mpg:\n      a_pin: gpio.22\n');
    expect(zLock.hidden).toBe(false);
    expect(zLock.disabled).toBe(false);
    expect(zLock.textContent).toContain('Z Locked');
    processMachineState('<Idle|MPos:25.4,10,15|FS:0,0|WCO:5.4,2,5|MPG:4>');
    expect(zLock.textContent).toContain('Z Unlocked');
    processMachineState('<Run|MPos:25.4,10,15|FS:500,0|WCO:5.4,2,5|MPG:4>');
    expect(zLock.disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });
});

/** Loads config.yaml (the machine settings) from `yaml`. */
async function loadConfig(yaml: string) {
  const spy = jest.spyOn(machineSettings, 'loadSettings').mockResolvedValue(machineSettings.parseSettings(yaml));
  try {
    await machineSettings.load();
  } finally {
    spy.mockRestore();
  }
}
