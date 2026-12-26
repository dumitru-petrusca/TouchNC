import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('')),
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
import {axesDRO, axesDROPanel, compactAxesDRO, toolsDROStrip} from './dro';
import {axisNames, processMachineState} from '../machine/machine';
import {currentModal, processModal} from '../machine/modal';
import {processTools, replaceTools, setCurrentToolOffset, tools} from '../machine/tools';
import {messages} from '../messages/messages';
import {setProgramRunning} from './ui';
import {machineSettings} from '../config/machinesettings';
import {connectionChannel} from '../events/eventbus';
import {closeModal, getActiveModal} from '../dialog/modaldlg';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const btn = (id: string) => document.getElementById(id) as HTMLButtonElement;

/** Clicks the icon inside the button, as a finger would: the handlers look up the parent button. */
const tap = (id: string) => {
  const b = btn(id);
  const inner = b.querySelector('span, svg') as HTMLElement | null;
  (inner ?? b).dispatchEvent(new MouseEvent('click', {bubbles: true}));
};

const closeAllModals = () => {
  let guard = 0;
  while (getActiveModal() != null && guard++ < 20) {
    closeModal();
  }
};

describe('axes DRO', () => {
  beforeEach(() => {
    closeAllModals();
    document.body.innerHTML = '';
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    machineSettings.settings = undefined;
    currentModal.units = 'G21';
    processMachineState('<Idle|MPos:10,5,15|FS:0,0|WCO:0,0,0>');
    document.body.appendChild(axesDRO());
  });

  afterEach(() => {
    closeAllModals();
    setProgramRunning(false);
    machineSettings.settings = undefined;
    document.body.innerHTML = '';
  });

  test('[R266] [R22] disconnect closes an open axis keypad without changing the offset', () => {
    tap('wpos-z');
    expect(btn('zero-z')).not.toBeNull();
    connectionChannel.sendEvent(false);
    expect(getActiveModal()).toBeNull();
    expect(sent()).toEqual([]);
  });

  test('[P1] [R21] 2-row layout: single-row XYZ DRO cards above the jog strip, with Zero/Half/Go to 0 moved to the axis dialog', () => {
    const container = document.getElementById('axis-position')!;
    expect(container).not.toBeNull();
    expect(container.children.length).toBe(2);
    const axesRow = container.children[0] as HTMLElement;
    expect(axesRow.style.gridTemplateColumns).toBe(`repeat(${axisNames.length}, minmax(0, 1fr))`);
    expect(container.children[1].id).toBe('fake-jog-panel');

    for (const axis of axisNames) {
      const card = document.getElementById(`${axis}-dro`)!;
      expect(card).not.toBeNull();
      expect(axesRow.contains(card)).toBe(true);
      expect(card.textContent).toContain(axis.toUpperCase());
      expect(document.getElementById(`wpos-${axis}`)).not.toBeNull();
      expect(document.getElementById(`mpos-${axis}`)).not.toBeNull();
      // Quick actions are no longer on the main DRO bar
      expect(document.getElementById(`zero-${axis}`)).toBeNull();
      expect(document.getElementById(`half-${axis}`)).toBeNull();
      expect(document.getElementById(`goto0-${axis}`)).toBeNull();
      // MPG lock stays in the DOM but hidden when no MPG is configured (no "No MPG" clutter)
      const lock = btn(`lock-${axis}`);
      expect(lock).not.toBeNull();
      expect(lock.hidden).toBe(true);
      expect(lock.style.display).toBe('none');
      expect(card.textContent).not.toContain('No MPG');
    }
    expect(btn('wpos-z').title).toBe('Modify z position');
  });

  test('[R21] positions from the status report are shown with numeric-only wpos text', () => {
    processMachineState('<Idle|MPos:10,5,16.5|FS:0,0|WCO:1,2,3>');
    expect(btn('wpos-x').textContent).toBe('9.00');
    expect(btn('wpos-y').textContent).toBe('3.00');
    expect(document.getElementById('mpos-z')!.textContent).toBe('16.50');
  });

  test('[U20] [R22] Zero in the axis dialog sets the axis work position to 0 and closes the dialog', () => {
    btn('wpos-x').click();
    expect(document.getElementById('numWrap')).not.toBeNull();
    expect(btn('zero-x').textContent).toContain('Zero');
    expect(btn('zero-x').title).toBe('Set X to 0');
    tap('zero-x');
    expect(document.getElementById('numWrap')).toBeNull();

    btn('wpos-z').click();
    tap('zero-z');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 X0', 'G10 L20 P1 Z0']);
  });

  test('[E283] [E284] [R300] [R22] [M75] DRO Z Zero requires T<ref> (clearing stale TLO with G43.1 Z0), blocks non-ref tools (measured or unmeasured), and leaves X/Y and T0 working', async () => {
    const errSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    try {
      replaceTools([]);
      for (let n = 1; n <= 15; n++) {
        tools[n].name = '--';
        tools[n].offset = 0;
      }
      processTools('[TOOLS:1,ref,0;4,6mm flat,0;5,3mm ball,0]');

      // Before any tool or probe is measured, Z Zero with T4 succeeds with G43.1 Z0
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 4;
      btn('wpos-z').click();
      tap('zero-z');
      expect(sent()).toEqual(['G43.1 Z0', 'G10 L20 P1 Z0']);

      // Measure T1 (ref) and T4 (-20 mm)
      currentModal.tool = 1;
      await setCurrentToolOffset(-50);
      currentModal.tool = 4;
      await setCurrentToolOffset(-70);

      // Measured non-ref T4: Z Zero is blocked with [M75], closes numpad, opens alert, sends nothing
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      btn('wpos-z').click();
      tap('zero-z');
      await Promise.resolve();
      const t4Msg = 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(t4Msg);
      expect(document.getElementById('numWrap')).toBeNull();
      expect(document.body.textContent).toContain(t4Msg);
      closeAllModals();

      // Unmeasured non-ref T5: also blocked with [M75], sends nothing
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 5;
      btn('wpos-z').click();
      tap('zero-z');
      await Promise.resolve();
      const t5Msg = 'Cannot zero Z with T5 selected. Load reference tool T1 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(t5Msg);
      expect(document.getElementById('numWrap')).toBeNull();
      expect(document.body.textContent).toContain(t5Msg);
      closeAllModals();

      // X Zero still works with non-ref tool and sends no G43.1
      btn('wpos-x').click();
      tap('zero-x');
      expect(sent()).toEqual(['G10 L20 P1 X0']);

      // Reference T1: Z Zero sends G43.1 Z0 before G10 L20 P1 Z0 (clears any stale TLO)
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 1;
      btn('wpos-z').click();
      tap('zero-z');
      expect(sent()).toEqual(['G43.1 Z0', 'G10 L20 P1 Z0']);

      // T0: Z Zero sends only G10 L20 P1 Z0
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 0;
      btn('wpos-z').click();
      tap('zero-z');
      expect(sent()).toEqual(['G10 L20 P1 Z0']);
    } finally {
      errSpy.mockRestore();
      currentModal.tool = 0;
      replaceTools([]);
      localStorage.clear();
      closeAllModals();
    }
  });

  test('[E232] [R272] [R22] Zero selects G54 first while the controller reports another work offset', () => {
    processModal('[GC:G0 G55 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    try {
      btn('wpos-x').click();
      tap('zero-x');
      expect(sent()).toEqual(['G54', 'G10 L20 P1 X0']);
      // once the controller reports G54, only the G10 is sent
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      btn('wpos-y').click();
      tap('zero-y');
      expect(sent()).toEqual(['G10 L20 P1 Y0']);
    } finally {
      processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    }
  });

  test('[U20] [R22] 1/2 in the axis dialog halves the current work position and closes the dialog', () => {
    processMachineState('<Idle|MPos:10,5,15|FS:0,0|WCO:0,0,0>');
    btn('wpos-x').click();
    expect(btn('half-x').textContent).toBe('1/2');
    tap('half-x');
    expect(document.getElementById('numWrap')).toBeNull();

    btn('wpos-y').click();
    tap('half-y');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 X5', 'G10 L20 P1 Y2.5']);
  });

  test('[U20] [R22] 1/2 works in the current units', () => {
    processMachineState('<Idle|MPos:25.4,0,0|FS:0,0|WCO:0,0,0>');
    currentModal.units = 'G20';
    btn('wpos-x').click();
    tap('half-x');
    expect(sent()).toEqual(['G10 L20 P1 X0.5']);
  });

  test('[U20] [R22] Go to 0 in the axis dialog moves the axis to work 0 in absolute mode and closes', () => {
    btn('wpos-y').click();
    expect(btn('goto0-y').textContent).toContain('Go to 0');
    tap('goto0-y');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G90 G0 Y0']);
  });

  test('[E371] [R360] [R22] Go and Go to 0 are disabled with the reason in Alarm and refuse to move', async () => {
    const errorSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    btn('wpos-y').click();
    const wrap = document.getElementById('numWrap')!;
    const go = Array.from(wrap.querySelectorAll('button')).find(el => el.textContent == 'Go') as HTMLButtonElement;
    expect(btn('goto0-y').disabled).toBe(true);
    expect(btn('goto0-y').title).toBe('Machine is in alarm. Unlock first.');
    expect(go.disabled).toBe(true);
    expect(go.title).toBe('Machine is in alarm. Unlock first.');
    // the buttons follow the state while the dialog is open
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    expect(btn('goto0-y').disabled).toBe(false);
    expect(btn('goto0-y').title).toBe('Goto 0 in Y');
    expect(go.title).toBe('Move axis to this value');
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    expect(go.disabled).toBe(true);
    // the handler refuses even if invoked
    (btn('goto0-y').onclick as any)(new MouseEvent('click'));
    expect(sent()).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Machine is in alarm. Unlock first.');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    errorSpy.mockRestore();
  });

  test('[U19] [R22] tapping the axis label or machine position also opens the axis dialog', () => {
    document.getElementById('mpos-x')!.click();
    expect(document.getElementById('numWrap')).not.toBeNull();
    expect(document.getElementById('zero-x')).not.toBeNull();
    closeAllModals();

    const axisLabel = document.getElementById('y-dro')!.firstElementChild as HTMLElement;
    axisLabel.click();
    expect(document.getElementById('numWrap')).not.toBeNull();
    expect(document.getElementById('zero-y')).not.toBeNull();
  });

  test('[U21] [R23] the lock button toggles the MPG lock of the axis when configured', async () => {
    await loadConfig('axes:\n  z:\n    mpg:\n      a_pin: gpio.32\n');
    expect(btn('lock-z').hidden).toBe(false);
    tap('lock-z');
    expect(sent()).toEqual(['$TLZ']);
    // Tapping lock does not open the axis dialog
    expect(document.getElementById('numWrap')).toBeNull();
  });

  test('[U19] [R22] [R38] tapping the position opens a numpad that reads, sets and moves to the position', () => {
    processMachineState('<Idle|MPos:12.5,5,15|FS:0,0|WCO:0,0,0>');
    btn('wpos-x').click();
    const wrap = document.getElementById('numWrap')!;
    expect(wrap).not.toBeNull();
    expect(document.getElementById('numDisplay')!.textContent).toBe('12.5');
    const clickKey = (label: string) => {
      const b = Array.from(wrap.querySelectorAll('button')).find(el => el.textContent == label) as HTMLButtonElement;
      b.click();
    };
    clickKey('3'); clickKey('.'); clickKey('2'); clickKey('5'); clickKey('Set');
    expect(document.getElementById('numWrap')).toBeNull();

    btn('wpos-x').click();
    const wrap2 = document.getElementById('numWrap')!;
    const clickKey2 = (label: string) => {
      const b = Array.from(wrap2.querySelectorAll('button')).find(el => el.textContent == label) as HTMLButtonElement;
      b.click();
    };
    clickKey2('7'); clickKey2('Go');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 x3.25', 'G90 G0 x7']);
  });

  test('[I1] [R23.1] the controls ignore taps while a program runs and do not open the axis dialog', async () => {
    await loadConfig('axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n');
    setProgramRunning(true);
    btn('lock-x').click();
    btn('wpos-x').click();
    document.getElementById('mpos-x')!.click();
    expect(sent()).toEqual([]);
    expect(document.getElementById('numWrap')).toBeNull();
  });

  test('[U21] [R23] hides unconfigured MPG buttons and reveals configured ones once machineSettings loads asynchronously', async () => {
    machineSettings.settings = undefined;
    const lockX = btn('lock-x');
    const lockY = btn('lock-y');

    // Status arrives before config.yaml has finished loading: buttons stay hidden and disabled.
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.hidden).toBe(true);
    expect(lockX.style.display).toBe('none');
    expect(lockX.disabled).toBe(true);
    expect(lockY.hidden).toBe(true);
    expect(lockY.disabled).toBe(true);

    // config.yaml loads asynchronously with X MPG configured: X appears immediately without a tab switch (icon-only).
    await loadConfig('axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n');
    expect(lockX.hidden).toBe(false);
    expect(lockX.style.display).toBe('');
    expect(lockX.textContent).toBe('');
    expect(lockX.classList.contains('btnOn')).toBe(true);
    expect(lockX.getAttribute('aria-label')).toBe('X MPG unlocked');
    expect(lockX.disabled).toBe(false);
    expect(lockX.dataset.noTapFeedback).toBe('');  // [P6] no amber tap flash on the bare icon
    expect(lockY.hidden).toBe(true);
    expect(lockY.disabled).toBe(true);

    // locked by the controller
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:0>');
    expect(lockX.textContent).toBe('');
    expect(lockX.classList.contains('btnOn')).toBe(false);
    expect(lockX.getAttribute('aria-label')).toBe('X MPG locked');
    expect(lockX.disabled).toBe(false);

    // Transitioning Run -> Idle without an MPG state change keeps unconfigured axes hidden & disabled.
    processMachineState('<Run|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.disabled).toBe(true);
    expect(lockY.hidden).toBe(true);
    expect(lockY.disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.hidden).toBe(false);
    expect(lockX.disabled).toBe(false);
    expect(lockY.hidden).toBe(true);
    expect(lockY.disabled).toBe(true);
  });

  test('[I1] [R23.1] the axis controls are disabled while a program runs or is paused', async () => {
    await loadConfig('axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n');
    const controls = () => ['wpos-x', 'wpos-y', 'wpos-z', 'lock-x'].map(btn);
    expect(controls().every(b => !b.disabled)).toBe(true);
    processMachineState('<Run|MPos:0,0,0|FS:0,0>');
    expect(controls().every(b => b.disabled)).toBe(true);
    document.getElementById('mpos-x')!.click();
    expect(document.getElementById('numWrap')).toBeNull();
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
    expect(inHidden('wpos-x').disabled).toBe(true);
    expect(btn('wpos-x').textContent).toBe('25.40');

    // a units change ($G report) shows the positions in the new units, in every copy
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
    expect(inHidden('wpos-x').textContent).toBe('1.000');
    expect(btn('wpos-x').textContent).toBe('1.000');
    expect((hidden.querySelector('#mpos-x') as HTMLElement).textContent).toBe('1.000');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:25.4,5,15|FS:0,0|WCO:0,0,0>');
  });

  test('axesDROPanel returns the stacked DRO + jog container as both element and positions anchor', () => {
    const dro = axesDROPanel();
    expect(dro.positions.id).toBe('axis-position');
    expect(dro.positions).toBe(dro.element);
    expect(dro.element.contains(dro.positions)).toBe(true);
    for (const axis of axisNames) {
      expect(dro.positions.querySelector(`#${axis}-dro`)).not.toBeNull();
    }
    expect(dro.positions.querySelector('#fake-jog-panel')).not.toBeNull();
  });

  test('a new copy shows the current values at once', () => {
    processMachineState('<Idle|MPos:7,8,9|FS:0,0|WCO:0,0,0>');
    const late = axesDRO();
    expect((late.querySelector('#wpos-y') as HTMLElement).textContent).toBe('8.00');
    expect((late.querySelector('#mpos-z') as HTMLElement).textContent).toBe('9.00');
  });

  test('[P1] [R21] [R22] compactAxesDRO shows stacked Work/Mach positions without header and tapping an axis opens the axis dialog when idle', () => {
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

    // Tapping does not zero: it opens the Manual-tab axis dialog preloaded with the work position
    xRow.click();
    expect(sent()).toEqual([]);
    expect(document.getElementById('numWrap')).not.toBeNull();
    expect(document.getElementById('numDisplay')!.textContent).toBe('20');
    expect(document.getElementById('zero-x')).not.toBeNull();
    tap('zero-x');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 X0']);

    zRow.click();
    expect(document.getElementById('goto0-z')).not.toBeNull();
    tap('goto0-z');
    expect(sent()).toEqual(['G10 L20 P1 X0', 'G90 G0 Z0']);

    processMachineState('<Run|MPos:25.4,10,5|FS:500,0|WCO:5.4,2,1>');
    expect(xRow.disabled).toBe(true);
    xRow.click();
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 X0', 'G90 G0 Z0']);

    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
    expect(compact.querySelector('#mpos-x')!.textContent).toBe('1.000');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });

  test('[P1] [R21] [R22] toolsDROStrip shows XYZ + Mach Z, opens axis dialog on tap when live and idle, and shows Z MPG only when configured', async () => {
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

    // Tapping an axis opens the axis dialog preloaded with its work position ([R21], [R22])
    const xBtn = strip.querySelector('#x-dro') as HTMLButtonElement;
    const zBtn = strip.querySelector('#z-dro') as HTMLButtonElement;
    expect(xBtn.tagName).toBe('BUTTON');
    expect(xBtn.hasAttribute('data-unsafe-while-running')).toBe(true);
    expect(xBtn.disabled).toBe(false);
    xBtn.click();
    expect(document.getElementById('numWrap')).not.toBeNull();
    expect(document.getElementById('numDisplay')!.textContent).toBe('20');
    tap('zero-x');
    expect(document.getElementById('numWrap')).toBeNull();
    expect(sent()).toEqual(['G10 L20 P1 X0']);

    zBtn.click();
    expect(document.getElementById('numDisplay')!.textContent).toBe('10');
    tap('goto0-z');
    expect(sent()).toEqual(['G10 L20 P1 X0', 'G90 G0 Z0']);

    // Z MPG toggle stays hidden until Z MPG is configured in config.yaml
    const zLock = strip.querySelector('#lock-z') as HTMLButtonElement;
    expect(zLock.hidden).toBe(true);

    await loadConfig('axes:\n  z:\n    mpg:\n      a_pin: gpio.22\n');
    expect(zLock.hidden).toBe(false);
    expect(zLock.disabled).toBe(false);
    expect(zLock.dataset.noTapFeedback).toBe('');
    expect(zLock.textContent).toBe('');
    expect(zLock.getAttribute('aria-label')).toBe('Z MPG locked');
    expect(zLock.classList.contains('btnOn')).toBe(false);
    processMachineState('<Idle|MPos:25.4,10,15|FS:0,0|WCO:5.4,2,5|MPG:4>');
    expect(zLock.getAttribute('aria-label')).toBe('Z MPG unlocked');
    expect(zLock.classList.contains('btnOn')).toBe(true);
    processMachineState('<Run|MPos:25.4,10,15|FS:500,0|WCO:5.4,2,5|MPG:4>');
    expect(zLock.disabled).toBe(true);
    expect(xBtn.disabled).toBe(true);
    expect(zBtn.disabled).toBe(true);
    xBtn.click();
    expect(document.getElementById('numWrap')).toBeNull();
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
