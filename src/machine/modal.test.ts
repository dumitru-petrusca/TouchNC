jest.mock('../http/http', () => ({
  GET_PARSER_STATE_CMD: '$G',
  sendCommand: jest.fn(),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import * as modal from './modal';
import {ModalEvent, modalChannel} from '../events/eventbus';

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
});
