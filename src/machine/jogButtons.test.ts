// On-screen jog buttons. They are only built when KEYBOARD_JOGGING_ONLY is false; that flag is a
// compile-time constant (in config/jogConfig.ts), so these tests flip that module's exported binding
// before the first JogPanel (and so the shared controller and its speed setting) is created.
jest.mock('../http/http', () => ({
  CANCEL_JOG_CMD: '\x85',
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/preferences', () => ({
  FeedbackMode: {None: 0, Audio: 1, Tactile: 2},
  preferences: {
    jogRate: (i: number) => [0, 10, 25, 50][i],
    feedbackMode: () => 0,
    showJogBar: () => true,
  },
}));
jest.mock('../config/machinesettings', () => ({
  machineSettings: {getOrTemplateDefault: () => 1000},
}));
jest.mock('./modal', () => ({
  isMmMode: () => true,
  mmToCurrent: (x: number) => x,
  mmToDisplay: (x: number) => x.toFixed(2),
}));

import '../ui/ui';
import '../ui/icons';
import {btnOnClass} from '../ui/commonStyles';
import {sendCommand, sendCommandAndGetStatus} from '../http/http';
import * as jogPanelModule from './jogPanel';
import * as jogConfig from '../config/jogConfig';

const jogCmd = sendCommandAndGetStatus as jest.Mock;
const cmd = sendCommand as jest.Mock;

let panel: HTMLElement;
const btn = (id: string) => panel.querySelector(`[id="${id}"]`) as HTMLButtonElement;

beforeAll(() => {
  jest.useFakeTimers();
  (jogConfig as any).KEYBOARD_JOGGING_ONLY = false;
  panel = new jogPanelModule.JogPanel().create();
  jest.runOnlyPendingTimers();
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  jogPanelModule.setJoggingAllowed(true);
  btn('step').click();
  jogCmd.mockClear();
  cmd.mockClear();
});

afterEach(() => {
  window.dispatchEvent(new Event('pointerup'));
  jest.runOnlyPendingTimers();
});

test('grid layout with speed buttons and one jog button per axis direction', () => {
  expect(panel.className).toBe('jogPanel');
  const ids = Array.from(panel.children).map(c => c.id);
  expect(ids).toEqual(['step', 'Y+', '1', 'Z+', 'X+', 'X/Y', 'X-', 'Z', '2', 'Y-', '3', 'Z-']);
  expect(btn('X+').title).toBe('Move X');
  expect(btn('Z-').value).toBe('Z');
  expect(panel.querySelectorAll('button')).toHaveLength(10);
});

test('pressing a jog button starts a step jog and toggles it; release cancels after the debounce', () => {
  const b = btn('X+');
  b.dispatchEvent(new Event('pointerdown'));
  expect(jogCmd.mock.calls).toEqual([['$J=G91 F100.00 X+0.01']]);
  expect(b.classList.contains(btnOnClass.name)).toBe(true);

  window.dispatchEvent(new Event('pointerup'));
  jest.advanceTimersByTime(99);
  expect(cmd).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(cmd.mock.calls).toEqual([['\x85']]);
  expect(b.classList.contains(btnOnClass.name)).toBe(false);  // untoggled by cancelJog(btn)
});

test('continuous speed uses the selected rate on the pressed axis', () => {
  btn('2').click();  // 25%
  btn('Z-').dispatchEvent(new Event('pointerdown'));
  expect(jogCmd.mock.calls).toEqual([['$J=G91 F250.00 Z-1000']]);
});

test('jog and speed buttons are disabled and dimmed while jogging is not allowed', () => {
  jogPanelModule.setJoggingAllowed(false);
  const buttons = Array.from(panel.querySelectorAll('button'));
  expect(buttons.every(b => b.disabled && b.style.opacity == '0.4')).toBe(true);
  jogPanelModule.setJoggingAllowed(true);
  expect(buttons.every(b => !b.disabled && b.style.opacity == '')).toBe(true);
});
