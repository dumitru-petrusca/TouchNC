jest.mock('../http/http', () => ({
  CANCEL_JOG_CMD: '\x85',
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/preferences', () => ({
  FeedbackMode: { None: 0, Audio: 1, Tactile: 2 },
  preferences: { jogRate: () => 10, feedbackMode: () => 0 },
}));

import { sendCommandAndGetStatus } from '../http/http';
import { JogPanel } from './jogPanel';

test('one key press starts one jog, however many jog panels exist', () => {
  // MillUI builds one JogPanel per tab (Manual, Program and Tools).
  new JogPanel().create();
  new JogPanel().create();
  new JogPanel().create();

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));

  const jogs = (sendCommandAndGetStatus as jest.Mock).mock.calls.filter(([cmd]) => cmd.startsWith('$J='));
  expect(jogs).toHaveLength(1);
});

test('continuous jogging uses the template max rate while the machine settings are not loaded', () => {
  // the real machine settings, never loaded (e.g. config.yaml failed to load)
  const panel = new JogPanel().create();
  window.dispatchEvent(new Event('blur'));  // reset the key debouncers of the test above
  (sendCommandAndGetStatus as jest.Mock).mockClear();
  // the first speed button is "step", the next ones jog continuously
  (panel.querySelectorAll('button')[1] as HTMLButtonElement).click();

  expect(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))).not.toThrow();

  // 10% (preferences.jogRate) of the template's 1000 mm/min
  const jogs = (sendCommandAndGetStatus as jest.Mock).mock.calls.filter(([cmd]) => cmd.startsWith('$J='));
  expect(jogs).toEqual([['$J=G91 F100.00 X+1000']]);
});
