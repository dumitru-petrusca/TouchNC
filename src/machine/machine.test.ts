import * as http from '../http/http';
import { currentState, markCriticalAlarm, onControllerReset, processMachineState, unlock } from './machine';
import { machineSettings } from '../config/machinesettings';
import { messages } from '../messages/messages';

// jsdom doesn't provide structuredClone, which processMachineState uses.
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('processMachineState', () => {
  test('reads the MPG lock state, which FluidNC sends as the last field', () => {
    processMachineState('<Idle|MPos:0.000,0.000,0.000|FS:0,0|MPG:1>');
    expect(currentState.mpgs).toBe(1);
    processMachineState('<Idle|MPos:0.000,0.000,0.000|FS:0,0|MPG:0>');
    expect(currentState.mpgs).toBe(0);
    processMachineState('<Idle|MPos:0.000,0.000,0.000|FS:0,0|MPG:5>');
    expect(currentState.mpgs).toBe(5);
  });

  test('keeps the full value of whichever field is last', () => {
    processMachineState('<Idle|MPos:1.000,2.000,3.000|FS:120,9000>');
    expect(currentState.feedRate).toBe(120);
    expect(currentState.spindleSpeed).toBe(9000);
  });

  test('computes WPos using WCO from the same status report', () => {
    processMachineState('<Idle|MPos:10.000,20.000,30.000|WCO:0.000,0.000,0.000>');
    expect(currentState.wpos).toEqual([10, 20, 30]);
    processMachineState('<Idle|MPos:10.000,20.000,30.000|WCO:2.000,5.000,10.000>');
    expect(currentState.wco).toEqual([2, 5, 10]);
    expect(currentState.wpos).toEqual([8, 15, 20]);
  });

  test('clears active pins when FluidNC omits Pn: after releasing E-Stop', () => {
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|Pn:E>');
    expect(currentState.pins).toBe('E');
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
    expect(currentState.pins).toBe('');
  });

  test('refreshes MPG buttons once machineSettings finishes loading asynchronously', async () => {
    document.body.innerHTML = `
      <button id="units"></button>
      <div id="axis-position">
        <button id="lock-x"></button>
        <button id="lock-y"></button>
        <button id="lock-z"></button>
      </div>`;
    machineSettings.settings = undefined;
    const lockX = document.getElementById('lock-x') as HTMLButtonElement;
    const lockY = document.getElementById('lock-y') as HTMLButtonElement;

    // Status arrives before config.yaml has finished loading: buttons show "No MPG".
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.textContent).toBe('No MPG');
    expect(lockX.disabled).toBe(true);
    expect(lockY.textContent).toBe('No MPG');
    expect(lockY.disabled).toBe(true);

    // config.yaml loads asynchronously with X MPG configured: X updates immediately without a tab switch.
    const spy = jest.spyOn(machineSettings, 'loadSettings').mockResolvedValue(
        machineSettings.parseSettings('axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n'));
    try {
      await machineSettings.load();
    } finally {
      spy.mockRestore();
    }

    expect(lockX.textContent).toContain('Unlocked');
    expect(lockX.disabled).toBe(false);
    expect(lockY.textContent).toBe('No MPG');
    expect(lockY.disabled).toBe(true);

    // Transitioning Run -> Idle without an MPG state change keeps unconfigured axes disabled.
    processMachineState('<Run|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.disabled).toBe(true);
    expect(lockY.disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|MPG:1>');
    expect(lockX.disabled).toBe(false);
    expect(lockY.disabled).toBe(true);

    machineSettings.settings = undefined;
    document.body.innerHTML = '';
  });
});

describe('unlock', () => {
  let sent: string[];
  let cmdSpy: jest.SpyInstance;
  let statusCmdSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    sent = [];
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    cmdSpy = jest.spyOn(http, 'sendCommand').mockImplementation(async cmd => { sent.push(cmd); });
    statusCmdSpy = jest.spyOn(http, 'sendCommandAndGetStatus').mockImplementation(async cmd => { sent.push(cmd); });
    warnSpy = jest.spyOn(messages, 'warning').mockImplementation(() => {});
  });

  afterEach(() => {
    cmdSpy.mockRestore();
    statusCmdSpy.mockRestore();
    warnSpy.mockRestore();
    jest.useRealTimers();
  });

  test('warns and refuses to unlock while E-Stop pin is still active', async () => {
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|Pn:E>');
    await unlock();
    expect(sent).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('E-Stop'));
  });

  test('resets then unlocks after a critical alarm (E-Stop / hard limit)', async () => {
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
    markCriticalAlarm();

    const p = unlock();
    await Promise.resolve();
    // Ctrl-X sent first; $X waits for FluidNC post-reset banner (after flushRx).
    expect(sent).toEqual([http.RESET_CMD]);

    onControllerReset();
    await p;
    expect(sent).toEqual([http.RESET_CMD, http.UNLOCK_CMD, http.GET_PARSER_STATE_CMD]);
  });

  test('unlocks regular alarms with $X alone without resetting', async () => {
    jest.useFakeTimers();
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
    statusCmdSpy.mockImplementation(async cmd => {
      sent.push(cmd);
      if (cmd == http.UNLOCK_CMD) {
        processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      }
    });

    const p = unlock();
    await jest.advanceTimersByTimeAsync(350);
    await p;
    expect(sent).toEqual([http.UNLOCK_CMD]);
  });

  test('falls back to Ctrl-X + $X if $X leaves controller stuck in State::Critical', async () => {
    jest.useFakeTimers();
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');

    const p = unlock();
    await jest.advanceTimersByTimeAsync(700);
    await p;
    expect(sent).toEqual([http.UNLOCK_CMD, http.RESET_CMD, http.UNLOCK_CMD, http.GET_PARSER_STATE_CMD]);
  });
});
