jest.mock('../http/http', () => ({
  GET_PARSER_STATE_CMD: '$G',
  sendCommand: jest.fn(),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import * as modal from './modal';
import {ModalEvent, modalChannel} from '../events/eventbus';
import {sendCommand, sendCommandAndGetStatus} from '../http/http';
import {messages} from '../messages/messages';

// jsdom doesn't provide structuredClone, which processModal uses.
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('processModal publishes the parser state', () => {
  test('modalChannel gets every report, with the parser state it replaced', () => {
    const seen: ModalEvent[] = [];
    const listener = (e: ModalEvent) => seen.push(e);
    modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    modalChannel.register(listener);
    try {
      modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');  // nothing changed: still sent
      modal.processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
      modal.processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T3 F0 S0]');
      expect(seen).toHaveLength(3);
      expect(seen[2].modal).toBe(modal.currentModal);  // currentModal was already the new one
      expect(seen[1].previous).toBe(seen[0].modal);
      expect(seen.map(e => [e.unitsChanged(), e.toolChanged()])).toEqual([[false, false], [true, false], [false, true]]);
    } finally {
      modalChannel.unregister(listener);
    }
  });

  test('[R20] [R43] toggleDisplayUnits flips display formatting without sending commands; clearing restores controller units', () => {
    jest.clearAllMocks();
    modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    expect(modal.isMmMode()).toBe(true);
    expect(modal.mmToDisplay(25.4)).toBe('25.40');

    const seen: ModalEvent[] = [];
    const listener = (e: ModalEvent) => seen.push(e);
    modalChannel.register(listener);
    try {
      modal.toggleDisplayUnits();
      expect(modal.isInchMode()).toBe(true);
      expect(modal.mmToDisplay(25.4)).toBe('1.000');
      expect(modal.currentModal.units).toBe('G21');  // controller modal state untouched
      expect(sendCommand).not.toHaveBeenCalled();
      expect(sendCommandAndGetStatus).not.toHaveBeenCalled();
      expect(seen.length).toBe(1);
      expect(seen[0].unitsChanged()).toBe(true);

      // Clearing the override (initProgram does it when the run ends) restores the controller's units
      modal.clearDisplayUnitsOverride();
      expect(modal.isMmMode()).toBe(true);
      expect(modal.mmToDisplay(25.4)).toBe('25.40');
      expect(seen.length).toBe(2);
    } finally {
      modalChannel.unregister(listener);
      modal.clearDisplayUnitsOverride();
    }
  });

  test('[E247] [R284] [I10] [M64] toggleSpindleState blocks M3 when probe safety check rejects active tool, while allowing M5', () => {
    jest.clearAllMocks();
    messages.clear();
    modal.setSpindleSafetyCheck(n => n == 15 ? 'Cannot start spindle while touch probe T15 is loaded' : undefined);
    try {
      modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
      modal.toggleSpindleState();
      expect(sendCommand).not.toHaveBeenCalled();
      expect(messages.latestEntry?.level).toBe('error');
      expect(messages.latestEntry?.text).toBe('Cannot start spindle while touch probe T15 is loaded');

      // Always allow stopping the spindle (M5) if spinning
      modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M3 M9 T15 F0 S1000]');
      modal.toggleSpindleState();
      expect(sendCommand).toHaveBeenCalledWith('M5');

      // Non-probe tool starts normally
      (sendCommand as jest.Mock).mockClear();
      modal.processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
      modal.toggleSpindleState();
      expect(sendCommand).toHaveBeenCalledWith('M3');
    } finally {
      modal.setSpindleSafetyCheck(undefined);
    }
  });
});
