(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

import {closeModal} from './modaldlg';
import {FlightLogDialog} from './flightLogDlg';
import {flightRecorder, initFlightRecorder, setFlightProgramSource} from '../machine/flightRecorder';
import {processMachineState} from '../machine/machine';
import {processModal} from '../machine/modal';
import {processTools, setCurrentToolOffset} from '../machine/tools';
import {dropPendingCommands, setCommandObserver} from '../http/http';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';

const origFetch = globalThis.fetch;
const EMPTY_TOOLS = '[TOOLS:' + Array.from({length: 15}, (_, i) => `${i + 1},--,0`).join(';') + ']';
let logSpy: jest.SpyInstance;

describe('FlightLogDialog ([U93], [R301])', () => {
  beforeEach(() => {
    jest.useFakeTimers({now: 1_700_000_000_000});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () => ({ok: true, text: async () => 'ok'})) as any;
    document.body.innerHTML = '';
    localStorage.clear();
    flightRecorder.clear();
    setFlightProgramSource(undefined);
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|FS:0,0>');
    processTools(EMPTY_TOOLS);
    flightRecorder.clear();
    initFlightRecorder();
  });

  afterEach(() => {
    while (document.getElementById('flight-log-modal')) {
      closeModal('');
    }
    dropPendingCommands('test');
    setCommandObserver(undefined);
    setFlightProgramSource(undefined);
    globalThis.fetch = origFetch;
    logSpy.mockRestore();
    document.body.innerHTML = '';
    jest.useRealTimers();
  });

  test('[U93] [E286] [R301] defaults to newest frozen incident, switches to Live, and renders summary, events, and motion trail', () => {
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,-12.5]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-40);
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    setFlightProgramSource(() => ({path: '/bracket.nc', content: 'G21\nG0 Z5\nG1 Z-4 F200\nM30\n'}));

    flightRecorder.processParamLine('[G54:10.000,20.000,-100.000]');
    flightRecorder.processParamLine('[TLO:-12.500]');
    flightRecorder.recordCommand('G10 L20 P1 X0 Y0');
    flightRecorder.recordCommand('G10 L20 P1 Z0');
    flightRecorder.recordRunStart('/bracket.nc');
    processMachineState('<Run|MPos:10,20,-104|WCO:10,20,-100|FS:200,10000|SD:70.0,/bracket.nc>');
    flightRecorder.recordAlarm('ALARM:13');

    // Add a later live-only event so we can verify switching tabs shows different content
    jest.advanceTimersByTime(200);
    flightRecorder.recordCommand('G0 X55');

    new FlightLogDialog();

    const modal = document.getElementById('flight-log-modal');
    const dlg = document.getElementById('flight-log-dialog')!;
    expect(modal).not.toBeNull();
    expect(dlg).not.toBeNull();

    // Defaults to newest frozen incident tab
    const incidentTab = document.getElementById('flight-log-tab-0') as HTMLButtonElement;
    const liveTab = document.getElementById('flight-log-tab-live') as HTMLButtonElement;
    expect(incidentTab.textContent).toContain('ALARM:13');
    expect(incidentTab.classList.contains('flightLogPillActive')).toBe(true);
    expect(liveTab.classList.contains('flightLogPillActive')).toBe(false);

    // Summary shows Trigger, Active Tool, G54/TLO, Last Z/XY Zero, Program/Line
    const summary = document.getElementById('flight-log-summary')!;
    expect(summary.textContent).toContain('ALARM:13');
    expect(summary.textContent).toContain('T2');
    expect(summary.textContent).toContain('G54 X 10.00  Y 20.00  Z -100.00');
    expect(summary.textContent).toContain('TLO -12.50 mm');
    expect(summary.textContent).toContain('G10 L20 P1 Z0');
    expect(summary.textContent).toContain('G10 L20 P1 X0 Y0');
    expect(summary.textContent).toContain('/bracket.nc');
    expect(summary.textContent).toContain('L3 G1 Z-4 F200 (70.0%)');

    // Events & Motion Trail rendered
    const eventsEl = document.getElementById('flight-log-events')!;
    expect(eventsEl.textContent).toContain('ALARM:13');
    expect(eventsEl.textContent).not.toContain('G0 X55');

    const trailEl = document.getElementById('flight-log-telemetry')!;
    expect(trailEl.textContent).toContain('G1 Z-4 F200');

    // Switch to Live tab -> shows live-only event and updates when new commands arrive
    liveTab.click();
    expect(document.getElementById('flight-log-tab-live')!.classList.contains('flightLogPillActive')).toBe(true);
    expect(eventsEl.textContent).toContain('G0 X55');
    flightRecorder.recordCommand('G0 Y88');
    expect(eventsEl.textContent).toContain('G0 Y88');
  });

  test('[E376] [R364] [M93] a controller reset incident reads Reset on its pill and Controller reset on the trigger card', () => {
    processMachineState('<Run|MPos:1,0,0|WCO:0,0,0|FS:100,0>');
    flightRecorder.recordReset("Grbl 3.9 [FluidNC v3.9.6 (simulator) '$' for help]");
    new FlightLogDialog();
    const pill = document.getElementById('flight-log-tab-0') as HTMLButtonElement;
    expect(pill.textContent).toMatch(/^Reset \u00b7 /);
    expect(pill.title).toContain('Controller reset (FluidNC v3.9.6)');
    const dlg = document.getElementById('flight-log-dialog')!;
    expect(document.getElementById('flight-log-summary')!.textContent).toContain('Controller reset (FluidNC v3.9.6)');
    expect(dlg.textContent).not.toMatch(/Grbl/);
  });

  test('[U93] [E287] [R301] highlights Last Z Zero card when zeroed with non-zero offset or unmeasured tool', () => {
    // Case 1: unmeasured T2 zeroing Z -> highlighted with flightLogCardWarn
    processTools('[TOOLS:1,6mm flat,0;2,3mm flat,0]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    flightRecorder.recordCommand('G10 L20 P1 Z0');

    new FlightLogDialog();
    const cards = Array.from(document.querySelectorAll('#flight-log-summary .flightLogCard'));
    const zCard = cards.find(c => c.textContent?.includes('Last Z Zero'))!;
    expect(zCard.classList.contains('flightLogCardWarn')).toBe(true);
    expect(zCard.textContent).toContain('T2 unmeasured');
    closeModal('');

    // Case 2: measured reference tool T1 with 0 offset & 0 TLO -> NOT highlighted
    flightRecorder.clear();
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    setCurrentToolOffset(-40);
    flightRecorder.processParamLine('[TLO:0.000]');
    flightRecorder.recordCommand('G10 L20 P1 Z0');

    new FlightLogDialog();
    const zCardOk = Array.from(document.querySelectorAll('#flight-log-summary .flightLogCard'))
        .find(c => c.textContent?.includes('Last Z Zero'))!;
    expect(zCardOk.classList.contains('flightLogCardWarn')).toBe(false);
  });

  test('[U93] [E287] [R301] Copy report copies plain-text report with feedback; Clear wipes log; Escape closes', async () => {
    const writeText = jest.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {value: {writeText}, configurable: true});

    flightRecorder.recordCommand('G10 L20 P1 Z0');
    flightRecorder.recordAlarm('ALARM:1');
    new FlightLogDialog();

    const copyBtn = document.getElementById('flight-log-copy') as HTMLButtonElement;
    copyBtn.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('=== TouchNC Flight Log ===');
    expect(writeText.mock.calls[0][0]).toContain('ALARM:1');
    expect(copyBtn.textContent).toBe('Copied');

    jest.advanceTimersByTime(1500);
    expect(copyBtn.textContent).toBe('Copy report');

    // Clear removes frozen snapshots and live events
    const clearBtn = document.getElementById('flight-log-clear') as HTMLButtonElement;
    expect(clearBtn.disabled).toBe(false);
    clearBtn.click();
    expect(flightRecorder.getSnapshots()).toHaveLength(0);
    expect(document.getElementById('flight-log-tab-0')).toBeNull();
    expect(document.getElementById('flight-log-events')!.textContent).toContain('No events recorded yet');
    expect(clearBtn.disabled).toBe(true);

    // Escape closes the dialog cleanly
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(document.getElementById('flight-log-modal')).toBeNull();
  });

  test('[U93] [R301] Copy report falls back to execCommand when the clipboard API is refused or missing', async () => {
    const execCommand = jest.fn((_cmd: string) => true);
    Object.defineProperty(document, 'execCommand', {value: execCommand, configurable: true});
    // refused (e.g. Electron permission denied)
    Object.defineProperty(navigator, 'clipboard', {
      value: {writeText: jest.fn(() => Promise.reject(new Error('NotAllowedError')))}, configurable: true,
    });
    flightRecorder.recordAlarm('ALARM:13');
    new FlightLogDialog();
    const copyBtn = document.getElementById('flight-log-copy') as HTMLButtonElement;
    copyBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copyBtn.textContent).toBe('Copied');
    expect(document.querySelector('textarea')).toBeNull();  // the helper textarea is removed

    // missing (UI served over http:// from the controller)
    jest.advanceTimersByTime(1500);
    Object.defineProperty(navigator, 'clipboard', {value: undefined, configurable: true});
    execCommand.mockClear();
    copyBtn.click();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copyBtn.textContent).toBe('Copied');

    // both fail: honest feedback
    jest.advanceTimersByTime(1500);
    execCommand.mockReturnValue(false);
    copyBtn.click();
    expect(copyBtn.textContent).toBe('Copy failed');
  });
});
