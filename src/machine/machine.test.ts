import * as http from '../http/http';
import {
  ALARM_BLOCK_REASON, currentState, ESTOP_BLOCK_REASON, FAULT_BLOCK_REASON, gcodeMovesOrSpins, gotoAxisPosition, homeAll,
  markCriticalAlarm, motionBlockReason, onControllerReset, processMachineState, refuseIfMotionBlocked, unlock,
} from './machine';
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

describe('motion safety block', () => {
  let sent: string[];
  let statusCmdSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    sent = [];
    statusCmdSpy = jest.spyOn(http, 'sendCommandAndGetStatus').mockImplementation(async cmd => { sent.push(cmd); });
    errorSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    statusCmdSpy.mockRestore();
    errorSpy.mockRestore();
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
  });

  test('[R360] [M91] reason for E-Stop, Fault and Alarm; homing allowed in Alarm', () => {
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    expect(motionBlockReason()).toBeUndefined();
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
    expect(motionBlockReason()).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
    expect(motionBlockReason({allowAlarm: true})).toBe(ESTOP_BLOCK_REASON);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:F>');
    expect(motionBlockReason()).toBe(FAULT_BLOCK_REASON);
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|Pn:XY>');
    expect(motionBlockReason()).toBe('Machine is in alarm. Unlock first.');
    expect(motionBlockReason({allowAlarm: true})).toBeUndefined();
  });

  test('[E371] [R360] [R28] homing is refused only on E-Stop/Fault, DRO Go is refused in Alarm', async () => {
    processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
    await homeAll();
    expect(sent).toEqual(['$H']);
    gotoAxisPosition('X', 0);
    expect(sent).toEqual(['$H']);
    expect(errorSpy).toHaveBeenCalledWith(ALARM_BLOCK_REASON);

    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|Pn:E>');
    await homeAll();
    expect(sent).toEqual(['$H']);
    expect(errorSpy).toHaveBeenLastCalledWith(ESTOP_BLOCK_REASON);
    expect(refuseIfMotionBlocked()).toBe(true);

    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    expect(refuseIfMotionBlocked()).toBe(false);
    gotoAxisPosition('X', 0);
    expect(sent).toEqual(['$H', 'G90 G0 X0']);
  });

  test('[R35] [R360] MDI lines that move or start the spindle', () => {
    for (const line of ['G0 X10', 'g1 z-1 f100', 'X5', 'M3 S1000', 'm04', 'G28', 'G38.2 Z-10 F50', 'G53 G0 Z0', 'G2 X1 Y1 I1 J0']) {
      expect([line, gcodeMovesOrSpins(line)]).toEqual([line, true]);
    }
    for (const line of ['$X', '$H', '$J=G91 X1', 'G21', 'G90', 'M5', 'M9', 'M8', 'G10 L20 P1 X0', 'G92 Z0', 'G43.1 Z1.5', 'G4 P1', 'M30', '(X10 comment)', '[ESP800]', '']) {
      expect([line, gcodeMovesOrSpins(line)]).toEqual([line, false]);
    }
  });
});
