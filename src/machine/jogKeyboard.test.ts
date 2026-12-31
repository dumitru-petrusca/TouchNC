// Safety behaviour of keyboard jogging (JogController) and the JogPanel speed buttons.
jest.mock('../http/http', () => ({
  CANCEL_JOG_CMD: '\x85',
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
const jogRates = [0, 10, 25, 50, 75, 100];
jest.mock('../config/preferences', () => ({
  FeedbackMode: {None: 0, Audio: 1, Tactile: 2},
  preferences: {
    jogRate: (i: number) => jogRates[i],
    feedbackMode: () => 0,
    showJogBar: () => true,
  },
}));
const maxRates: Record<string, number> = {
  '/axes/X/max_rate_mm_per_min': 2000,
  '/axes/Y/max_rate_mm_per_min': 3000,
  '/axes/Z/max_rate_mm_per_min': 1000,
};
jest.mock('../config/machinesettings', () => ({
  machineSettings: {
    getOrTemplateDefault: (path: string, fallback: number) => maxRates[path] ?? fallback,
  },
}));
let units: 'G21' | 'G20' = 'G21';
jest.mock('./modal', () => ({
  isMmMode: () => units == 'G21',
  mmToCurrent: (x: number) => units == 'G20' ? x / 25.4 : x,
  mmToDisplay: (x: number) => (units == 'G20' ? x / 25.4 : x).toFixed(units == 'G20' ? 3 : 2),
}));

import '../ui/ui';
import '../ui/icons';
import {element} from '../ui/ui';
import {sendCommand, sendCommandAndGetStatus} from '../http/http';
import {JogPanel, setJoggingAllowed, setKeyboardJogBlocked} from './jogPanel';
import {KEYBOARD_JOGGING_ONLY} from '../config/jogConfig';
import {processMachineState} from './machine';
import {messages} from '../messages/messages';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const jogCmd = sendCommandAndGetStatus as jest.Mock;
const cmd = sendCommand as jest.Mock;

const jogs = () => jogCmd.mock.calls.map(([c]) => c);
const cancels = () => cmd.mock.calls.filter(([c]) => c == '\x85').length;

function keyDown(key: string, opts: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', {key, cancelable: true, ...opts});
  window.dispatchEvent(e);
  return e;
}

function keyUp(key: string) {
  const e = new KeyboardEvent('keyup', {key, cancelable: true});
  window.dispatchEvent(e);
  return e;
}

let panel: HTMLElement;
let feedButtons: HTMLButtonElement[];

function selectSpeed(i: number) {
  feedButtons[i].click();
}

beforeAll(() => {
  jest.useFakeTimers();
  panel = new JogPanel().create();
  feedButtons = Array.from(panel.querySelectorAll('button'));
  jest.runOnlyPendingTimers();
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  setJoggingAllowed(true);
  units = 'G21';
  window.dispatchEvent(new Event('blur'));  // reset every key debouncer
  selectSpeed(0);
  jogCmd.mockClear();
  cmd.mockClear();
});

afterEach(() => {
  jest.runOnlyPendingTimers();
});

test('keyboard-only layout: one speed button per option, Step first', () => {
  expect(KEYBOARD_JOGGING_ONLY).toBe(true);
  expect(panel.className).toBe('keyboardJogPanelClass');
  expect(feedButtons).toHaveLength(6);
  expect(feedButtons.map(b => b.textContent)).toEqual(['Step', '10%', '25%', '50%', '75%', '100%']);
  expect(feedButtons.map(b => b.id)).toEqual(['step', '1', '2', '3', '4', '5']);
});

describe('step mode', () => {
  test.each([
    ['ArrowLeft', 'X+'],
    ['ArrowRight', 'X-'],
    ['ArrowUp', 'Y-'],
    ['ArrowDown', 'Y+'],
    ['PageDown', 'Z-'],
    ['PageUp', 'Z+'],
  ])('%s sends one 0.01 mm step on %s', (key, axisDir) => {
    const e = keyDown(key);
    expect(jogs()).toEqual([`$J=G91 F100.00 ${axisDir}0.01`]);
    expect(e.defaultPrevented).toBe(true);
  });

  test('inch mode steps 0.001" at the inch equivalent of 100 mm/min', () => {
    units = 'G20';
    keyDown('ArrowRight');
    expect(jogs()).toEqual(['$J=G91 F3.937 X-0.001']);
  });

  test('every tap is a discrete step and keyup never cancels', () => {
    keyDown('ArrowLeft');
    keyUp('ArrowLeft');
    keyDown('ArrowLeft');
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(1000);
    expect(jogs()).toEqual(['$J=G91 F100.00 X+0.01', '$J=G91 F100.00 X+0.01']);
    expect(cmd).not.toHaveBeenCalled();
  });

  test('auto-repeat of a held key does not send more steps', () => {
    keyDown('ArrowUp');
    keyDown('ArrowUp', {repeat: true});
    keyDown('ArrowUp', {repeat: true});
    expect(jogs()).toHaveLength(1);
  });
});

test('[R392] keyboard jogging sends nothing while the resonance test blocks it', () => {
  setKeyboardJogBlocked(true);
  try {
    keyDown('ArrowLeft');
    keyDown('PageUp');
    expect(jogs()).toEqual([]);
  } finally {
    setKeyboardJogBlocked(false);
  }
  keyDown('ArrowLeft');
  expect(jogs()).toEqual(['$J=G91 F100.00 X+0.01']);
});

test('unmapped keys are ignored and not prevented', () => {
  const down = keyDown('a');
  const up = keyUp('a');
  jest.advanceTimersByTime(1000);
  expect(jogCmd).not.toHaveBeenCalled();
  expect(cmd).not.toHaveBeenCalled();
  expect(down.defaultPrevented).toBe(false);
  expect(up.defaultPrevented).toBe(false);
});

describe('continuous mode', () => {
  test('uses the selected % of the axis max rate and a long move', () => {
    selectSpeed(2);  // 25%
    const e = keyDown('ArrowUp');
    expect(jogs()).toEqual(['$J=G91 F750.00 Y-1000']);
    expect(e.defaultPrevented).toBe(true);
  });

  test.each([
    [1, 'ArrowLeft', '$J=G91 F200.00 X+1000'],
    [3, 'PageUp', '$J=G91 F500.00 Z+1000'],
    [5, 'ArrowDown', '$J=G91 F3000.00 Y+1000'],
  ])('speed %i, %s -> %s', (speed, key, expected) => {
    selectSpeed(speed);
    keyDown(key);
    expect(jogs()).toEqual([expected]);
  });

  test('inch mode converts the feed to inches/min', () => {
    units = 'G20';
    selectSpeed(4);  // 75% of 2000 mm/min = 1500 mm/min
    keyDown('ArrowRight');
    expect(jogs()).toEqual([`$J=G91 F${(1500 / 25.4).toFixed(2)} X-1000`]);
  });

  test('keyup cancels the jog after the debounce delay', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    const up = keyUp('ArrowLeft');
    expect(up.defaultPrevented).toBe(true);
    jest.advanceTimersByTime(99);
    expect(cancels()).toBe(0);
    jest.advanceTimersByTime(1);
    expect(cmd.mock.calls).toEqual([['\x85']]);
  });

  test('a quick release and re-press keeps jogging without a new jog or a cancel', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(50);
    keyDown('ArrowLeft');
    jest.advanceTimersByTime(1000);
    expect(jogs()).toHaveLength(1);
    expect(cancels()).toBe(0);
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(100);
    expect(cancels()).toBe(1);
  });

  test('held-key auto-repeat is ignored', () => {
    selectSpeed(1);
    keyDown('ArrowDown');
    keyDown('ArrowDown', {repeat: true});
    keyDown('ArrowDown', {repeat: true});
    expect(jogs()).toHaveLength(1);
  });

  test('pressing another key cancels the first key\'s pending stop so it cannot abort the new jog', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    keyUp('ArrowLeft');           // X stop pending
    jest.advanceTimersByTime(50);
    keyDown('ArrowUp');           // Y jog starts
    jest.advanceTimersByTime(1000);
    expect(jogs()).toEqual(['$J=G91 F200.00 X+1000', '$J=G91 F300.00 Y-1000']);
    expect(cancels()).toBe(0);    // the pending X cancel would have stopped the Y jog
    keyUp('ArrowUp');
    jest.advanceTimersByTime(100);
    expect(cancels()).toBe(1);
  });

  test('pressing a key while another is still held does not reset the held key', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    keyDown('ArrowUp');
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(100);
    expect(cancels()).toBe(1);
  });

  test('window blur cancels immediately and resets every debouncer', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    keyDown('PageUp');
    keyUp('PageUp');              // Z stop pending
    window.dispatchEvent(new Event('blur'));
    expect(cmd.mock.calls).toEqual([['\x85']]);
    // Pending stop timers are cleared and later keyups are no-ops.
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(1000);
    expect(cancels()).toBe(1);
    // After focus returns the same key starts a fresh jog (not stuck in JOGGING).
    keyDown('ArrowLeft');
    expect(jogs()).toEqual(['$J=G91 F200.00 X+1000', '$J=G91 F100.00 Z+1000', '$J=G91 F200.00 X+1000']);
  });
});

test('[E372] [R26] [I8] window blur with no active jog (e.g. during a program run) sends no cancel-jog byte', () => {
  processMachineState('<Run|MPos:0,0,0|FS:100,0>');
  window.dispatchEvent(new Event('blur'));
  expect(cmd.mock.calls).toEqual([]);
  processMachineState('<Jog|MPos:0,0,0|FS:100,0>');  // a jog started elsewhere (e.g. a step)
  window.dispatchEvent(new Event('blur'));
  expect(cmd.mock.calls).toEqual([['\x85']]);
  processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
});

test('[E371] [R25] [R360] [M91] jogging is refused while in alarm or with E-Stop active', () => {
  const errorSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
  processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
  keyDown('ArrowLeft');
  expect(jogs()).toEqual([]);
  expect(errorSpy).toHaveBeenCalledWith('Machine is in alarm. Unlock first.');
  processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
  selectSpeed(1);
  keyDown('PageUp');
  expect(jogs()).toEqual([]);
  expect(errorSpy).toHaveBeenLastCalledWith('E-Stop is active. Release E-Stop, then reset and unlock.');
  keyUp('PageUp');
  processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
  keyDown('ArrowLeft');
  expect(jogs()).toEqual(['$J=G91 F200.00 X+1000']);
  keyUp('ArrowLeft');
  errorSpy.mockRestore();
});

describe('focused text input', () => {
  test('keys are ignored while an input has focus and work again after it blurs', () => {
    const input = element('input', 'kbd-test-input') as HTMLInputElement;
    document.body.appendChild(input);
    input.focus();
    const e = keyDown('ArrowLeft');
    expect(jogCmd).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);

    selectSpeed(1);
    keyDown('ArrowLeft');
    expect(jogCmd).not.toHaveBeenCalled();

    input.blur();
    keyDown('ArrowLeft');
    expect(jogs()).toEqual(['$J=G91 F200.00 X+1000']);
    input.remove();
  });
});

describe('jogging not allowed (program running)', () => {
  test('keys are ignored in step and continuous mode', () => {
    setJoggingAllowed(false);
    keyDown('ArrowLeft');
    selectSpeed(3);
    keyDown('ArrowUp');
    expect(jogCmd).not.toHaveBeenCalled();
  });

  test('a key held when jogging becomes disallowed is still stopped on keyup', () => {
    selectSpeed(1);
    keyDown('ArrowLeft');
    setJoggingAllowed(false);
    keyUp('ArrowLeft');
    jest.advanceTimersByTime(100);
    expect(cancels()).toBe(1);
  });

  test('speed buttons are disabled and dimmed, then restored', () => {
    setJoggingAllowed(false);
    for (const b of feedButtons) {
      expect(b.disabled).toBe(true);
      expect(b.style.opacity).toBe('0.4');
    }
    setJoggingAllowed(true);
    for (const b of feedButtons) {
      expect(b.disabled).toBe(false);
      expect(b.style.opacity).toBe('');
    }
  });

  test('a panel created while jogging is disallowed starts dimmed', () => {
    setJoggingAllowed(false);
    const p = new JogPanel().create();
    jest.runOnlyPendingTimers();
    const buttons = Array.from(p.querySelectorAll('button'));
    expect(buttons).toHaveLength(6);
    expect(buttons.every(b => b.disabled && b.style.opacity == '0.4')).toBe(true);
    // ...and still only one jog per key press once allowed (single shared controller).
    setJoggingAllowed(true);
    keyDown('ArrowLeft');
    expect(jogs()).toHaveLength(1);
  });

  test('setting the same value again does not notify listeners', () => {
    setJoggingAllowed(false);
    feedButtons[0].disabled = false;  // would be reset by a (spurious) notification
    setJoggingAllowed(false);
    expect(feedButtons[0].disabled).toBe(false);
    setJoggingAllowed(true);
  });
});
