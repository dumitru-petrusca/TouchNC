import { currentState, processMachineState } from './machine';
import { machineSettings } from '../config/machinesettings';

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
