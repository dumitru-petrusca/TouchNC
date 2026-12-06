jest.mock('../http/http', () => ({
  CANCEL_JOG_CMD: '\x85',
  sendCommand: jest.fn(() => Promise.resolve()),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/preferences', () => ({
  preferences: { jogRate: () => 10 },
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
