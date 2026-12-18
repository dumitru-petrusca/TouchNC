jest.mock('../http/http', () => ({
  CANCEL_JOG_CMD: '\x85',
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
let jogBarVisible = false;
jest.mock('../config/preferences', () => ({
  FeedbackMode: { None: 0, Audio: 1, Tactile: 2 },
  preferences: { jogRate: () => 10, feedbackMode: () => 0, showJogBar: () => jogBarVisible },
}));

import { sendCommandAndGetStatus } from '../http/http';
import { preferencesChannel } from '../events/eventbus';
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

test('[R24] [R78] jog bar is hidden by default and toggles live when Show Jog Bar preference changes', () => {
  jogBarVisible = false;
  const manualJog = new JogPanel().create();
  const inlineJog = new JogPanel().create(true);
  expect(manualJog.hidden).toBe(true);
  expect(manualJog.style.display).toBe('none');
  expect(inlineJog.hidden).toBe(true);
  expect(inlineJog.style.display).toBe('none');

  jogBarVisible = true;
  preferencesChannel.sendEvent();
  expect(manualJog.hidden).toBe(false);
  expect(manualJog.style.display).toBe('');
  expect(inlineJog.hidden).toBe(false);
  expect(inlineJog.style.display).toBe('');

  jogBarVisible = false;
  preferencesChannel.sendEvent();
  expect(manualJog.hidden).toBe(true);
  expect(manualJog.style.display).toBe('none');
});
