import { currentState, processMachineState } from './machine';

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
});
