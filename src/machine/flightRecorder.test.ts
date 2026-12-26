(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

import {
  classifyCommand,
  displayFlightText,
  estimateGcodeLine,
  FLIGHT_LOG_STORAGE_KEY,
  FlightRecorder,
  flightRecorder,
  formatFlightReport,
  formatSampleLine,
  initFlightRecorder,
  lastZeroZWarning,
  MAX_FLIGHT_EVENTS,
  MAX_FLIGHT_SNAPSHOTS,
  MAX_FLIGHT_TELEMETRY,
  parseParamValues,
  setFlightProgramSource,
} from './flightRecorder';
import {processMachineState} from './machine';
import {processModal} from './modal';
import {processTools, setCurrentToolOffset} from './tools';
import {connectionChannel} from '../events/eventbus';
import {dropPendingCommands, sendCommand, setCommandObserver} from '../http/http';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';

const origFetch = globalThis.fetch;
const EMPTY_TOOLS = '[TOOLS:' + Array.from({length: 15}, (_, i) => `${i + 1},--,0`).join(';') + ']';
let logSpy: jest.SpyInstance;

describe('FlightRecorder ([R301])', () => {
  beforeEach(() => {
    jest.useFakeTimers({now: 1_700_000_000_000});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () => ({ok: true, text: async () => 'ok'})) as any;
    localStorage.clear();
    flightRecorder.clear();
    setFlightProgramSource(undefined);
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|FS:0,0>');
    processTools(EMPTY_TOOLS);
    flightRecorder.clear();
  });

  afterEach(() => {
    dropPendingCommands('test');
    setCommandObserver(undefined);
    setFlightProgramSource(undefined);
    globalThis.fetch = origFetch;
    logSpy.mockRestore();
    jest.useRealTimers();
  });

  test('[R301] classifyCommand filters noise and classifies zero/tool/probe/run/reset/cmd', () => {
    expect(classifyCommand('?')).toBeUndefined();
    expect(classifyCommand('$Report/Interval=50')).toBeUndefined();
    expect(classifyCommand('   ')).toBeUndefined();

    expect(classifyCommand('G10 L20 P1 Z0')).toEqual({kind: 'zero', text: 'G10 L20 P1 Z0'});
    expect(classifyCommand('G10 L2 P1 X-10 Y-20')).toEqual({kind: 'zero', text: 'G10 L2 P1 X-10 Y-20'});
    expect(classifyCommand('G92 Z0')).toEqual({kind: 'zero', text: 'G92 Z0'});
    expect(classifyCommand('G92.1')).toEqual({kind: 'zero', text: 'G92.1'});

    expect(classifyCommand('T2 M6')).toEqual({kind: 'tool', text: 'T2 M6'});
    expect(classifyCommand('G43.1 Z-12.5')).toEqual({kind: 'tool', text: 'G43.1 Z-12.5'});
    expect(classifyCommand('G49')).toEqual({kind: 'tool', text: 'G49'});
    expect(classifyCommand('$T2=3mm flat,-12.5')).toEqual({kind: 'tool', text: '$T2=3mm flat,-12.5'});

    expect(classifyCommand('G38.2 Z-30 F100')).toEqual({kind: 'probe', text: 'G38.2 Z-30 F100'});
    expect(classifyCommand('$sd/run=/part.nc')).toEqual({kind: 'run', text: '$sd/run=/part.nc'});
    expect(classifyCommand('\x18')).toEqual({kind: 'reset', text: 'Ctrl-X (soft reset)', isReset: true});
    expect(classifyCommand('!')).toEqual({kind: 'cmd', text: '! (Feed Hold)'});
    expect(classifyCommand('~')).toEqual({kind: 'cmd', text: '~ (Cycle Resume)'});
    expect(classifyCommand('\x91')).toEqual({kind: 'cmd', text: 'Feed +10% (0x91)'});
    expect(classifyCommand('G0 X10 Y20')).toEqual({kind: 'cmd', text: 'G0 X10 Y20'});
  });

  test('[R301] parseParamValues parses G54, G92, 1-value TLO, and 3-value TLO', () => {
    expect(parseParamValues('[G54:10.000,-20.500,-105.200]', 'G54')).toEqual([10, -20.5, -105.2]);
    expect(parseParamValues('[TLO:-12.500]', 'TLO')).toEqual([-12.5]);
    expect(parseParamValues('[TLO:0.000,0.000,-15.250]', 'TLO')).toEqual([0, 0, -15.25]);
    expect(parseParamValues('[G54:bad]', 'G54')).toBeUndefined();

    flightRecorder.processParamLine('[G54:10.000,20.000,-105.200]');
    flightRecorder.processParamLine('[G92:1.000,2.000,3.000]');
    flightRecorder.processParamLine('[TLO:-12.500]');
    expect(flightRecorder.getLiveSnapshot().tlo).toBe(-12.5);
    expect(flightRecorder.getLiveSnapshot().g54).toEqual([10, 20, -105.2]);
    expect(flightRecorder.getLiveSnapshot().g92).toEqual([1, 2, 3]);

    // 3-value TLO selects the 3rd value (Z axis)
    flightRecorder.processParamLine('[TLO:0.000,0.000,-18.750]');
    expect(flightRecorder.getLiveSnapshot().tlo).toBe(-18.75);
  });

  test('[R301] estimateGcodeLine maps sdPercent byte offsets to 1-based line numbers and text', () => {
    const gcode = 'G21 G90\nG0 Z5\nG1 X10 F500\nG1 Z-2 F200\nM30\n';
    expect(estimateGcodeLine(gcode, 0)).toBeUndefined();
    expect(estimateGcodeLine('', 50)).toBeUndefined();

    const mid = estimateGcodeLine(gcode, 50);
    expect(mid).toEqual({line: 3, text: 'G1 X10 F500'});

    const end = estimateGcodeLine(gcode, 100);
    expect(end).toEqual({line: 5, text: 'M30'});
  });

  test('[E286] [R301] end-to-end crash capture: zeroing, $# snapshot, SD line lookup, E-Stop dedup, and reload persistence', () => {
    initFlightRecorder();
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,-12.5]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-40);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    processMachineState('<Idle|MPos:10.000,20.000,-105.200|WCO:10.000,20.000,-105.200|FS:0,0>');

    const programText = 'G21 G90\nT2 M6\nG0 Z5\nG1 X12 Y22 Z-5 F400\nM30\n';
    setFlightProgramSource(() => ({path: '/part.nc', content: programText}));

    // Zero XY and Z while T2 is active with TLO=-12.5
    flightRecorder.processParamLine('[TLO:-12.500]');
    flightRecorder.recordCommand('G10 L20 P1 X0 Y0');
    flightRecorder.recordCommand('G10 L20 P1 Z0');

    // Run start + $# replies
    flightRecorder.recordRunStart('/part.nc');
    flightRecorder.recordCommand('$sd/run=/part.nc');  // deduplicated with recordRunStart ([R363])
    flightRecorder.processParamLine('[G54:10.000,20.000,-105.200]');
    flightRecorder.processParamLine('[TLO:-12.500]');
    flightRecorder.recordProbe('[PRB:10.000,20.000,-105.200:1]');

    // Running cut telemetry with SD progress
    jest.advanceTimersByTime(100);
    processMachineState('<Run|MPos:22.000,42.000,-110.200|WCO:10.000,20.000,-105.200|FS:400,12000|SD:65.0,/part.nc>');

    // E-Stop triggers ALARM:13, Pn:E, and Run -> Alarm within 100 ms -> ONE deduplicated snapshot!
    jest.advanceTimersByTime(50);
    processMachineState('<Alarm|MPos:12.000,22.000,-110.200|WCO:10.000,20.000,-105.200|FS:0,0|Pn:E>');
    jest.advanceTimersByTime(20);
    flightRecorder.recordAlarm('ALARM:13');

    const snaps = flightRecorder.getSnapshots();
    expect(snaps).toHaveLength(1);
    const snap = snaps[0];
    expect(snap.program).toBe('/part.nc');
    expect(snap.activeTool).toBe(2);
    expect(snap.g54).toEqual([10, 20, -105.2]);
    expect(snap.tlo).toBe(-12.5);
    expect(snap.prb).toBe('[PRB:10.000,20.000,-105.200:1]');
    expect(snap.lastZeroZ?.text).toBe('G10 L20 P1 Z0');
    expect(snap.lastZeroZ?.tool).toBe(2);
    expect(snap.lastZeroZ?.tlo).toBe(-12.5);
    expect(snap.lastZeroXY?.text).toBe('G10 L20 P1 X0 Y0');
    expect(snap.tools.find(t => t.number == 2)?.offset).toBe(-12.5);
    expect(snap.events.filter(e => e.kind == 'run')).toHaveLength(1);

    // Motion trail includes the SD line estimate before E-Stop and the Alarm sample with Pn:E
    const cutSample = snap.telemetry.find(s => s.state == 'Run');
    expect(cutSample?.gcodeLine).toBe(4);
    expect(cutSample?.gcodeText).toBe('G1 X12 Y22 Z-5 F400');
    expect(cutSample?.execLine).toBe(4);  // WPos 12, 22, -5 is on L4 ([R362])
    const stopSample = snap.telemetry[snap.telemetry.length - 1];
    expect(stopSample.state).toBe('Alarm');
    expect(stopSample.pins).toBe('E');

    // Warning detects Z zero taken with non-zero TLO / tool offset
    expect(lastZeroZWarning(snap)).toContain('TLO -12.500 mm');

    // Subsequent live activity must NOT mutate the frozen snapshot
    jest.advanceTimersByTime(500);
    flightRecorder.recordCommand('G0 X99');
    expect(snap.events.some(e => e.text == 'G0 X99')).toBe(false);

    // Persisted to localStorage and restored cleanly into a fresh FlightRecorder instance (simulating reload)
    expect(localStorage.getItem(FLIGHT_LOG_STORAGE_KEY)).not.toBeNull();
    const restored = new FlightRecorder();
    restored.restore();
    expect(restored.getSnapshots()).toHaveLength(1);
    expect(restored.getSnapshots()[0].g54).toEqual([10, 20, -105.2]);
    expect(restored.getSnapshots()[0].lastZeroZ?.text).toBe('G10 L20 P1 Z0');

    // Plain-text report contains all diagnostic sections
    const report = formatFlightReport(snap);
    expect(report).toContain('=== TouchNC Flight Log ===');
    expect(report).toContain('G54:      X=10.000  Y=20.000  Z=-105.200');
    expect(report).toContain('TLO:      -12.500 mm');
    expect(report).toContain('Last Z0:');
    expect(report).toContain('G10 L20 P1 Z0');
    expect(report).toContain('--- Tool Table');
    expect(report).toContain('--- Events');
    expect(report).toContain('--- Telemetry');
    expect(report).toContain('t | state | MPos | WPos | WCO | pins | line');
    expect(report).toContain('L4 G1 X12 Y22 Z-5 F400 (read L4)');
  });

  test('[E287] [R301] telemetry deduplicates consecutive static samples (keeping first and last) and caps ring buffers', () => {
    initFlightRecorder();

    // Motion samples (moving 1 mm per step) are all kept
    for (let i = 1; i <= 5; i++) {
      jest.advanceTimersByTime(50);
      processMachineState(`<Run|MPos:${i},0,-2|WCO:0,0,0|FS:500,10000>`);
    }
    const afterMotion = flightRecorder.getLiveSnapshot().telemetry.length;

    // 50 identical Idle samples (including sub-0.005 mm jitter) collapse to just 2 (first and last)!
    const firstIdleT = Date.now() + 50;
    for (let i = 0; i < 50; i++) {
      jest.advanceTimersByTime(50);
      const jitter = (i % 2) * 0.002;
      processMachineState(`<Idle|MPos:${(5 + jitter).toFixed(3)},0,-2|WCO:0,0,0|FS:0,0>`);
    }
    const lastIdleT = Date.now();

    const trail = flightRecorder.getLiveSnapshot().telemetry;
    expect(trail.length).toBe(afterMotion + 2);
    expect(trail[trail.length - 2].t).toBe(firstIdleT);
    expect(trail[trail.length - 1].t).toBe(lastIdleT);
    expect(trail[trail.length - 1].state).toBe('Idle');

    // Ring buffer caps at MAX_FLIGHT_TELEMETRY (120) and MAX_FLIGHT_EVENTS (100)
    for (let i = 0; i < 150; i++) {
      jest.advanceTimersByTime(50);
      processMachineState(`<Run|MPos:${10 + i},0,0|WCO:0,0,0|FS:500,0>`);
      flightRecorder.recordCommand(`G0 X${i}`);
    }
    const live = flightRecorder.getLiveSnapshot();
    expect(live.telemetry.length).toBe(MAX_FLIGHT_TELEMETRY);
    expect(live.events.length).toBe(MAX_FLIGHT_EVENTS);
  });

  test('[R301] freeze triggers for Fault pin, Run->Alarm, error during Run, active reset, File job error, and 5-snapshot cap', () => {
    initFlightRecorder();

    // 1. Fault pin edge triggers freeze; staying active does not re-freeze even after > 1 s
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|Pn:F>');
    expect(flightRecorder.getSnapshots()).toHaveLength(1);
    expect(flightRecorder.getSnapshots()[0].reason).toContain('Fault');
    jest.advanceTimersByTime(2000);
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|Pn:F>');
    expect(flightRecorder.getSnapshots()).toHaveLength(1);
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0>');

    // 2. Run -> Alarm freezes
    jest.advanceTimersByTime(2000);
    processMachineState('<Run|MPos:5,0,0|WCO:0,0,0|FS:300,0>');
    processMachineState('<Alarm|MPos:5,0,0|WCO:0,0,0|FS:0,0>');
    expect(flightRecorder.getSnapshots()).toHaveLength(2);
    expect(flightRecorder.getSnapshots()[0].reason).toBe('Run -> Alarm');

    // 3. error: during Idle does NOT freeze; error: during Run DOES freeze
    jest.advanceTimersByTime(2000);
    processMachineState('<Idle|MPos:5,0,0|WCO:0,0,0|FS:0,0>');
    flightRecorder.recordError('error:20');
    expect(flightRecorder.getSnapshots()).toHaveLength(2);
    processMachineState('<Run|MPos:6,0,0|WCO:0,0,0|FS:300,0>');
    flightRecorder.recordError('error:20');
    expect(flightRecorder.getSnapshots()).toHaveLength(3);
    expect(flightRecorder.getSnapshots()[0].reason).toBe('error:20');

    // 4. Reset while Idle does NOT freeze; reset while Run DOES freeze
    jest.advanceTimersByTime(2000);
    processMachineState('<Idle|MPos:6,0,0|WCO:0,0,0|FS:0,0>');
    flightRecorder.recordReset('Grbl 3.9');
    expect(flightRecorder.getSnapshots()).toHaveLength(3);
    processMachineState('<Run|MPos:7,0,0|WCO:0,0,0|FS:300,0>');
    flightRecorder.recordCommand('\x18');
    expect(flightRecorder.getSnapshots()).toHaveLength(4);
    expect(flightRecorder.getSnapshots()[0].reason).toBe('Ctrl-X (soft reset)');

    // 5. File job error freezes, and a 6th freeze evicts the oldest (cap = 5, newest first)
    jest.advanceTimersByTime(2000);
    flightRecorder.recordControllerMessage('[MSG:ERR: File job error:20]');
    expect(flightRecorder.getSnapshots()).toHaveLength(5);

    jest.advanceTimersByTime(2000);
    flightRecorder.recordAlarm('ALARM:1');
    expect(flightRecorder.getSnapshots()).toHaveLength(MAX_FLIGHT_SNAPSHOTS);
    expect(flightRecorder.getSnapshots()[0].reason).toBe('ALARM:1');
    expect(flightRecorder.getSnapshots().some(s => s.reason.includes('Fault'))).toBe(false);
  });

  test('[R301] persists on disconnect, tolerates corrupt storage and QuotaExceededError, and hooks http sendCommand', async () => {
    globalThis.fetch = jest.fn(async () => ({ok: true, text: async () => 'ok'})) as any;
    initFlightRecorder();

    // Outbound command observed via setCommandObserver
    await sendCommand('G0 X42');
    expect(flightRecorder.getLiveSnapshot().events.some(e => e.text == 'G0 X42')).toBe(true);

    // Disconnect persists live buffer
    localStorage.removeItem(FLIGHT_LOG_STORAGE_KEY);
    connectionChannel.sendEvent(false);
    expect(localStorage.getItem(FLIGHT_LOG_STORAGE_KEY)).not.toBeNull();

    // Corrupt localStorage JSON does not throw on restore
    localStorage.setItem(FLIGHT_LOG_STORAGE_KEY, '{not valid json');
    expect(() => new FlightRecorder().restore()).not.toThrow();

    // QuotaExceededError on setItem does not throw or disrupt recording
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    try {
      expect(() => flightRecorder.recordAlarm('ALARM:2')).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  test('[R301] does not attach G-code line text when SD filename does not match loaded program', () => {
    initFlightRecorder();
    setFlightProgramSource(() => ({path: '/part.nc', content: 'G21\nG1 X10 F100\nM30\n'}));
    processMachineState('<Run|MPos:1,0,0|WCO:0,0,0|FS:100,0|SD:50.0,/other.nc>');
    const last = flightRecorder.getLiveSnapshot().telemetry[flightRecorder.getLiveSnapshot().telemetry.length - 1];
    expect(last.sdFile).toBe('/other.nc');
    expect(last.gcodeLine).toBeUndefined();
  });
});

describe('Flight Recorder executing line, noise and reset labels', () => {
  beforeEach(() => {
    jest.useFakeTimers({now: 1_700_000_000_000});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    localStorage.clear();
    setFlightProgramSource(undefined);
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|FS:0,0>');
    processTools(EMPTY_TOOLS);
    flightRecorder.clear();
    initFlightRecorder();
  });

  afterEach(() => {
    setCommandObserver(undefined);
    setFlightProgramSource(undefined);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('[E374] [R362] samples carry the executing line; the report keeps the read line', () => {
    const lines = ['G21 G90', 'G0 Z5', 'G0 X10 Y-18.484', 'G1 Z-1 F300', 'G1 X0.889 Y-18.484', 'G0 Z5', 'G0 X20', 'G0 Y-10', 'G1 Z-2 F100', 'M30'];
    const content = lines.join('\n') + '\n';
    setFlightProgramSource(() => ({path: '/part.nc', content}));
    // SD progress has read up to L9 (G1 Z-2) while the machine is still on L5
    const readOffset = content.indexOf('G1 Z-2');
    const pct = (readOffset + 2) / content.length * 100;
    processMachineState(`<Run|MPos:5.000,-18.484,-1.000|WCO:0,0,0|FS:300,0|SD:${pct.toFixed(3)},/part.nc>`);
    const live = flightRecorder.getLiveSnapshot();
    const sample = live.telemetry[live.telemetry.length - 1];
    expect(sample.gcodeLine).toBe(9);
    expect(sample.execLine).toBe(5);
    expect(formatSampleLine(sample)).toBe('L5 G1 X0.889 Y-18.484');
    expect(formatFlightReport(live)).toContain('L5 G1 X0.889 Y-18.484 (read L9)');
    expect(formatFlightReport(live)).toContain('Program:  /part.nc (line 5: G1 X0.889 Y-18.484, read L9)');
    // without an executing estimate the read line is marked ≈
    expect(formatSampleLine({...sample, execLine: undefined, execText: undefined})).toBe('\u2248L9 G1 Z-2 F100');
    expect(formatSampleLine({t: 0, state: 'Idle', mpos: [], wpos: [], wco: []}, '\u2014')).toBe('\u2014');
  });

  test('[E375] [R363] $sd/run= is recorded once and a repeated G43.1 within 50 ms is collapsed', () => {
    flightRecorder.recordRunStart('/part.nc');
    flightRecorder.recordCommand('$#');
    jest.advanceTimersByTime(300);
    flightRecorder.recordCommand('$sd/run=/part.nc');
    let events = flightRecorder.getLiveSnapshot().events;
    expect(events.filter(e => e.kind == 'run')).toHaveLength(1);

    flightRecorder.recordCommand('$T2=3mm flat,4.5');
    flightRecorder.recordCommand('G43.1 Z4.5');
    jest.advanceTimersByTime(20);
    flightRecorder.recordCommand('G43.1 Z4.5');
    events = flightRecorder.getLiveSnapshot().events;
    expect(events.filter(e => e.text == 'G43.1 Z4.5')).toHaveLength(1);
    // the same command later (another measurement) is a new event
    jest.advanceTimersByTime(100);
    flightRecorder.recordCommand('G43.1 Z4.5');
    expect(flightRecorder.getLiveSnapshot().events.filter(e => e.text == 'G43.1 Z4.5')).toHaveLength(2);
    // a run started again later is recorded again
    jest.advanceTimersByTime(5000);
    flightRecorder.recordCommand('$sd/run=/part.nc');
    expect(flightRecorder.getLiveSnapshot().events.filter(e => e.kind == 'run')).toHaveLength(2);
  });

  test('[E376] [R364] [M93] a reset banner is recorded as Controller reset, never Grbl', () => {
    processMachineState('<Run|MPos:1,0,0|WCO:0,0,0|FS:100,0>');
    flightRecorder.recordReset("Grbl 3.9 [FluidNC v3.9.6 (simulator) '$' for help]");
    const snap = flightRecorder.getSnapshots()[0];
    expect(snap.reason).toBe('Controller reset (FluidNC v3.9.6)');
    expect(snap.events.some(e => e.kind == 'reset' && e.text == 'Controller reset (FluidNC v3.9.6)')).toBe(true);
    expect(formatFlightReport(snap)).not.toMatch(/Grbl/);
    // logs stored by older versions show the same label
    expect(displayFlightText("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]")).toBe('Controller reset (FluidNC v3.7.8)');
    expect(formatFlightReport({...snap, reason: 'Grbl 3.9'})).toContain('Trigger:  Controller reset');
  });
});
