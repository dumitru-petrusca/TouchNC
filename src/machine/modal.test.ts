jest.mock('../http/http', () => ({
  GET_PARSER_STATE_CMD: '$G',
  sendCommand: jest.fn(),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import * as modal from './modal';
import {ModalEvent, modalChannel, State, StatusReportEvent, statusReportChannel} from '../events/eventbus';
import {sendCommand, sendCommandAndGetStatus} from '../http/http';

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

  test('[R20] [R43] toggleDisplayUnits flips display formatting without sending commands and resets on Idle', () => {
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

      // Leaving Run -> Idle automatically clears the display-only override back to controller units
      const prev = Object.assign(new State(), {name: 'Run'});
      const next = Object.assign(new State(), {name: 'Idle'});
      statusReportChannel.sendEvent(new StatusReportEvent(next, prev));
      expect(modal.isMmMode()).toBe(true);
      expect(modal.mmToDisplay(25.4)).toBe('25.40');
    } finally {
      modalChannel.unregister(listener);
      modal.clearDisplayUnitsOverride();
    }
  });
});
