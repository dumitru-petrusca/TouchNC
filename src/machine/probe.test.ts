(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

jest.mock('../http/http', () => ({
  sendCommand: jest.fn(() => Promise.resolve()),
}));
jest.mock('./tools', () => ({
  setCurrentToolOffset: jest.fn(),
  toolsReady: jest.fn(() => true),
  toolSyncBusy: () => false,
  toolReferenceRequired: jest.fn(() => false),
  referenceToolNumber: jest.fn(() => 1),
  sameHeightMeasurement: jest.fn(() => undefined),
  sameHeightMessage: jest.fn(() => 'same height'),
}));
jest.mock('./machine', () => ({
  getAxisMachinePosition: jest.fn(() => -25),
  setAxisPosition: jest.fn(),
  refuseIfMotionBlocked: jest.fn(() => false),
}));
jest.mock('../dialog/confirmdlg', () => ({
  ConfirmDialog: jest.fn(),
}));
jest.mock('../dialog/alertdlg', () => ({
  AlertDialog: jest.fn(),
}));
jest.mock('../ui/feedback', () => ({
  beep: jest.fn(),
}));

let probeType = 'probe';
const floats: Record<string, number> = {Offset: 19.8, Feed: 100, Travel: 50, Retract: 10};
jest.mock('../config/preferences', () => ({
  PROBE_TYPE: 'type',
  PROBE_OFFSET: 'Offset',
  PROBE_FEED: 'Feed',
  PROBE_MAX_TRAVEL: 'Travel',
  PROBE_RETRACT: 'Retract',
  preferences: {
    getSelect: () => ({getValue: () => probeType}),
    floatSetting: (k: string) => ({getValue: () => floats[k]}),
  },
}));

import {sendCommand} from '../http/http';
import {referenceToolNumber, sameHeightMeasurement, setCurrentToolOffset, toolReferenceRequired, toolsReady} from './tools';
import {refuseIfMotionBlocked, setAxisPosition} from './machine';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentModal} from './modal';
import {initProbe, probe} from './probe';
import {resetChannel} from '../events/eventbus';

initProbe();  // main.ts registers the probe's reset listener at startup

describe('Probe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    probeType = 'probe';
    currentModal.tool = 0;
    currentModal.units = 'G21';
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

  test('[R63] [R64] [R360] Measure is refused while E-Stop/Fault is active or in alarm', () => {
    jest.mocked(refuseIfMotionBlocked).mockReturnValueOnce(true);
    probe.measure();
    expect(probe.isCurrentlyProbing()).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
    probeType = 'manual';
    jest.mocked(refuseIfMotionBlocked).mockReturnValueOnce(true);
    probe.measure();
    expect(setCurrentToolOffset).not.toHaveBeenCalled();
  });

  test('[E373] [R361] [M92] a manual measurement at the same height asks first; Probe mode never asks', async () => {
    probeType = 'manual';
    currentModal.tool = 2;
    jest.mocked(sameHeightMeasurement).mockReturnValue({tool: 1, z: -25, offset: 0});
    probe.measure();
    expect(sameHeightMeasurement).toHaveBeenCalledWith(2, -25);
    expect(setCurrentToolOffset).not.toHaveBeenCalled();
    expect(ConfirmDialog).toHaveBeenCalledWith('same height', expect.any(Function),
        {title: 'Same height', confirmLabel: 'Measure anyway', cancelLabel: 'Cancel', danger: true});
    // Measure anyway
    jest.mocked(ConfirmDialog).mock.calls[0][1]!();
    expect(setCurrentToolOffset).toHaveBeenCalledWith(-25);
    await new Promise(r => setTimeout(r, 0));
    expect(setAxisPosition).toHaveBeenCalledWith('Z', 19.8, {allowNonReference: true});

    jest.clearAllMocks();
    probeType = 'probe';
    probe.measure();
    expect(ConfirmDialog).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalledWith('G38.6 Z-50 F100 P19.8');
    probe.cancel();
    jest.mocked(sameHeightMeasurement).mockReturnValue(undefined);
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

  test('[E283] [R63] [R64] probe mode rewrites G54 Z to plate before retracting for non-reference tools only', async () => {
    // Reference tool T1: G38.6 P<plate> already sets G54 Z accurately with TLO 0 -> no setAxisPosition
    currentModal.tool = 1;
    jest.mocked(setCurrentToolOffset).mockResolvedValueOnce(true);
    probe.measure();
    probe.processProbeResult('[PRB:0.000,0.000,-50.000:1]');
    await new Promise(r => setTimeout(r, 0));
    expect(setCurrentToolOffset).toHaveBeenCalledWith(-50);
    expect(setAxisPosition).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalledWith('$J=G91 G21 F1000 Z10');

    // Non-reference tool T4: calls setAxisPosition('Z', plate) BEFORE retracting
    jest.clearAllMocks();
    currentModal.tool = 4;
    jest.mocked(setCurrentToolOffset).mockResolvedValueOnce(true);
    probe.measure();
    probe.processProbeResult('[PRB:0.000,0.000,-70.000:1]');
    await new Promise(r => setTimeout(r, 0));
    expect(setCurrentToolOffset).toHaveBeenCalledWith(-70);
    expect(setAxisPosition).toHaveBeenCalledWith('Z', 19.8, {allowNonReference: true});
    expect(sendCommand).toHaveBeenLastCalledWith('$J=G91 G21 F1000 Z10');
    const setZOrder = jest.mocked(setAxisPosition).mock.invocationCallOrder[0];
    const retractOrder = jest.mocked(sendCommand).mock.invocationCallOrder.at(-1)!;
    expect(setZOrder).toBeLessThan(retractOrder);

    // Failed $T4= write (returns false): skips setAxisPosition, still retracts off probe
    jest.clearAllMocks();
    currentModal.tool = 4;
    jest.mocked(setCurrentToolOffset).mockResolvedValueOnce(false);
    probe.measure();
    probe.processProbeResult('[PRB:0.000,0.000,-70.000:1]');
    await new Promise(r => setTimeout(r, 0));
    expect(setAxisPosition).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenLastCalledWith('$J=G91 G21 F1000 Z10');
  });

  test('[E283] [R64] manual mode awaits setCurrentToolOffset before setting work Z to plate and skips on failure', async () => {
    probeType = 'manual';
    currentModal.tool = 4;

    let resolveOffset!: (ok: boolean) => void;
    jest.mocked(setCurrentToolOffset).mockReturnValueOnce(new Promise<boolean>(r => { resolveOffset = r; }));
    probe.measure();
    expect(setCurrentToolOffset).toHaveBeenCalledWith(-25);
    expect(setAxisPosition).not.toHaveBeenCalled();
    resolveOffset(true);
    await new Promise(r => setTimeout(r, 0));
    expect(setAxisPosition).toHaveBeenCalledWith('Z', 19.8, {allowNonReference: true});

    jest.clearAllMocks();
    jest.mocked(setCurrentToolOffset).mockResolvedValueOnce(false);
    probe.measure();
    await new Promise(r => setTimeout(r, 0));
    expect(setAxisPosition).not.toHaveBeenCalled();
  });

  test('[E283] [R63] [R64] [R300] measuring T4 in Probe and Manual modes sends $T4=, G43.1, and G10 L20 with new TLO before retracting', async () => {
    const flush = () => new Promise(r => setTimeout(r, 0));
    const commands: string[] = [];
    let mode = 'probe';

    jest.resetModules();
    jest.unmock('./tools');
    jest.unmock('./machine');
    jest.doMock('../http/http', () => ({
      GET_PARSER_STATE_CMD: '$G',
      GET_TOOL_TABLE_CMD: '$TT',
      sendCommand: jest.fn(async (cmd: string) => { commands.push(cmd); }),
      sendCommandAndGetStatus: jest.fn(async (cmd: string) => { commands.push(cmd); }),
      sendHttpRequest: jest.fn(() => Promise.reject({status: 404})),
      writeFile: jest.fn(() => Promise.resolve({ok: true})),
    }));
    jest.doMock('../config/preferences', () => ({
      PROBE_TYPE: 'type',
      PROBE_OFFSET: 'Offset',
      PROBE_FEED: 'Feed',
      PROBE_MAX_TRAVEL: 'Travel',
      PROBE_RETRACT: 'Retract',
      preferences: {
        getSelect: () => ({getValue: () => mode}),
        floatSetting: (k: string) => ({getValue: () => ({Offset: 15, Feed: 100, Travel: 50, Retract: 10} as Record<string, number>)[k]}),
      },
    }));
    jest.doMock('../messages/messages', () => ({
      messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()},
    }));
    jest.doMock('../dialog/alertdlg', () => ({AlertDialog: jest.fn()}));
    jest.doMock('../ui/feedback', () => ({beep: jest.fn()}));

    let realProbe!: typeof import('./probe');
    let realTools!: typeof import('./tools');
    let realModal!: typeof import('./modal');
    let realMachine!: typeof import('./machine');
    jest.isolateModules(() => {
      realMachine = require('./machine');
      realModal = require('./modal');
      realTools = require('./tools');
      realProbe = require('./probe');
    });

    localStorage.clear();
    realTools.processTools('[TOOLS:1,ref,0;4,6mm flat,0]');
    realModal.currentModal.units = 'G21';
    realModal.currentModal.wcs = 'G54';
    realModal.currentModal.tool = 1;
    await realTools.setCurrentToolOffset(-50);

    // Probe mode on non-ref T4 touching at -70 (-20 mm offset)
    commands.length = 0;
    realModal.currentModal.tool = 4;
    realProbe.probe.measure();
    realProbe.probe.processProbeResult('[PRB:0.000,0.000,-70.000:1]');
    await flush();
    expect(commands[0]).toBe('G38.6 Z-50 F100 P15');
    expect(commands[1]).toBe('$T4=6mm flat,-20');
    expect(commands[2]).toBe('G43.1 Z-20');
    const g10Idx = commands.indexOf('G10 L20 P1 Z15');
    const retractIdx = commands.indexOf('$J=G91 G21 F1000 Z10');
    expect(g10Idx).toBeGreaterThan(2);
    expect(retractIdx).toBeGreaterThan(g10Idx);

    // Manual mode on T4 touching at -68 (-18 mm offset)
    commands.length = 0;
    mode = 'manual';
    realMachine.processMachineState('<Idle|MPos:0,0,-68|WCO:0,0,0>');
    realProbe.probe.measure();
    await flush();
    expect(commands[0]).toBe('$T4=6mm flat,-18');
    expect(commands[1]).toBe('G43.1 Z-18');
    expect(commands.at(-1)).toBe('G10 L20 P1 Z15');
  });
});
