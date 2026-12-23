jest.mock('../http/http', () => ({
  sendCommand: jest.fn(() => Promise.resolve()),
}));
jest.mock('./tools', () => ({
  setCurrentToolOffset: jest.fn(),
  toolsReady: jest.fn(() => true),
  toolSyncBusy: () => false,
  toolReferenceRequired: jest.fn(() => false),
  referenceToolNumber: jest.fn(() => 1),
}));
jest.mock('./machine', () => ({
  getAxisMachinePosition: jest.fn(() => -25),
  setAxisPosition: jest.fn(),
}));
jest.mock('../dialog/alertdlg', () => ({
  AlertDialog: jest.fn(),
}));
jest.mock('../ui/feedback', () => ({
  beep: jest.fn(),
}));

const floats: Record<string, number> = {Offset: 19.8, Feed: 100, Travel: 50, Retract: 10};
jest.mock('../config/preferences', () => ({
  PROBE_TYPE: 'type',
  PROBE_OFFSET: 'Offset',
  PROBE_FEED: 'Feed',
  PROBE_MAX_TRAVEL: 'Travel',
  PROBE_RETRACT: 'Retract',
  preferences: {
    getSelect: () => ({getValue: () => 'probe'}),
    floatSetting: (k: string) => ({getValue: () => floats[k]}),
  },
}));

import {sendCommand} from '../http/http';
import {referenceToolNumber, setCurrentToolOffset, toolReferenceRequired, toolsReady} from './tools';
import {setAxisPosition} from './machine';
import {currentModal} from './modal';
import {initProbe, probe} from './probe';
import {resetChannel} from '../events/eventbus';

initProbe();  // main.ts registers the probe's reset listener at startup

describe('Probe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    probe.cancel();
  });

  test('[R266] measurement cannot start while offline or awaiting fresh reports', () => {
    jest.mocked(toolsReady).mockReturnValueOnce(false);
    probe.measure();
    expect(probe.isCurrentlyProbing()).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(setCurrentToolOffset).not.toHaveBeenCalled();
    expect(setAxisPosition).not.toHaveBeenCalled();
  });

  test('probe mode keeps G38.6 P offset and retracts incrementally', () => {
    probe.measure();
    expect(probe.isCurrentlyProbing()).toBe(true);
    expect(sendCommand).toHaveBeenCalledWith('G38.6 Z-50 F100 P19.8');

    probe.processProbeResult('[PRB:0.000,0.000,-30.250:1]');
    expect(probe.isCurrentlyProbing()).toBe(false);
    expect(setCurrentToolOffset).toHaveBeenCalledWith(-30.25);
    expect(setAxisPosition).not.toHaveBeenCalled();  // must not overwrite P with Z0
    expect(sendCommand).toHaveBeenCalledWith('$J=G91 G21 F1000 Z10');
  });

  test('reset cancels an in-flight probe so later PRB responses are ignored', () => {
    probe.measure();
    expect(probe.isCurrentlyProbing()).toBe(true);

    resetChannel.sendEvent();
    expect(probe.isCurrentlyProbing()).toBe(false);

    probe.processProbeResult('[PRB:0.000,0.000,-12.000:1]');
    expect(setCurrentToolOffset).not.toHaveBeenCalled();
  });

  test('[R283] [R63] probe.measure respects dynamic referenceToolNumber when reference is required', () => {
    jest.mocked(toolReferenceRequired).mockReturnValue(true);
    jest.mocked(referenceToolNumber).mockReturnValue(15);
    try {
      currentModal.tool = 2;
      probe.measure();
      expect(probe.isCurrentlyProbing()).toBe(false);
      expect(sendCommand).not.toHaveBeenCalled();

      currentModal.tool = 15;
      probe.measure();
      expect(probe.isCurrentlyProbing()).toBe(true);
      expect(sendCommand).toHaveBeenCalledWith('G38.6 Z-50 F100 P19.8');
    } finally {
      jest.mocked(toolReferenceRequired).mockReturnValue(false);
      jest.mocked(referenceToolNumber).mockReturnValue(1);
    }
  });
});
