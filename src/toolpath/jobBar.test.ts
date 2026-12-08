jest.mock('../machine/machine', () => ({
  currentState: {name: 'Idle', message: '', sdPercent: 0},
}));

import {Coordinate, State, StatusReportEvent} from '../events/eventbus';
import {buildModel} from './gcodeModel';

type Loaded = {
  bar: ReturnType<typeof import('./jobBar').jobBar>
  jobBar: typeof import('./jobBar').jobBar
  statusReportChannel: typeof import('../events/eventbus').statusReportChannel
  state: { name: string, message: string, sdPercent: number }
  machineSettings: typeof import('../config/machinesettings').machineSettings
};

/** A fresh jobBar module (it is a singleton) with fresh event channels. */
function load(): Loaded {
  let loaded!: Loaded;
  jest.isolateModules(() => {
    const jb = require('./jobBar');
    const bus = require('../events/eventbus');
    const machine = require('../machine/machine');
    const ms = require('../config/machinesettings');
    loaded = {
      jobBar: jb.jobBar,
      bar: jb.jobBar(),
      statusReportChannel: bus.statusReportChannel,
      state: machine.currentState,
      machineSettings: ms.machineSettings,  // the real one, not loaded
    };
  });
  loaded.state.name = 'Idle';
  loaded.state.sdPercent = 0;
  return loaded;
}

// 3 feed moves of 10 mm at 600 mm/min: 1 s each
const THREE_SECONDS = 'G1 X10 F600\nG1 X20\nG1 X30\n';
const model = (gcode: string) => buildModel(gcode, new Coordinate(0, 0, 0));

/** Loads machine settings with these axis max rates (mm/min). */
function loadRates(l: Loaded, x: number, y: number, z: number) {
  const axis = (rate: number) => `  max_rate_mm_per_min: ${rate}\n`;
  l.machineSettings.settings = l.machineSettings.parseSettings(
      `axes:\n x:\n${axis(x)} y:\n${axis(y)} z:\n${axis(z)}`.replace(/^  max/gm, '    max'));
}

describe('job bar', () => {
  let now: number;
  let nowSpy: jest.SpyInstance;

  beforeEach(() => {
    now = 1_000_000;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  /** A status report: updates the (mocked) current state and sends it with the state it replaced. */
  function report(l: Loaded, name: string, sdPercent: number) {
    const previous = {...l.state} as State;
    l.state.name = name;
    l.state.sdPercent = sdPercent;
    l.statusReportChannel.sendEvent(new StatusReportEvent(l.state as State, previous));
  }

  function setState(l: Loaded, name: string, sdPercent = l.state.sdPercent) {
    report(l, name, sdPercent);
  }

  function setProgress(l: Loaded, sdPercent: number) {
    report(l, l.state.name, sdPercent);
  }

  test('is a shared element, hidden until a program is loaded', () => {
    const l = load();
    expect(l.jobBar()).toBe(l.bar);
    expect(l.bar.element.tagName).toBe('DIV');
    expect(l.bar.element.className).toContain('jobStatus');
    expect(l.bar.element.style.display).toBe('none');
    expect(l.bar.element.textContent).toBe('');
  });

  test('shows the estimated time of a loaded program and hides it for an empty one', () => {
    const l = load();
    // the settings aren't loaded: the default rapid rate, no error
    l.bar.setModel(model(THREE_SECONDS));
    expect(l.bar.element.style.display).toBe('');
    expect(l.bar.element.textContent).toBe('Estimated time ~0:03');

    l.bar.setModel(model('G21 G90\n'));  // no moves
    expect(l.bar.element.style.display).toBe('none');

    l.bar.setModel(undefined);
    expect(l.bar.element.style.display).toBe('none');
    // events while nothing is loaded keep it hidden
    setState(l, 'Run');
    setProgress(l, 40);
    expect(l.bar.element.style.display).toBe('none');
  });

  test('rapids use the machine max rates, the default when unset, invalid or not loaded', () => {
    const l = load();
    // 120 mm rapid in X
    const rapid = 'G0 X120\n';

    loadRates(l, 1200, 3000, 3000);
    l.bar.setModel(model(rapid));
    expect(l.bar.element.textContent).toBe('Estimated time ~0:06');  // 120 / 1200 * 60
    loadRates(l, 3000, 1200, 3000);
    l.bar.setModel(model('G0 Y120\n'));
    expect(l.bar.element.textContent).toBe('Estimated time ~0:06');
    loadRates(l, 3000, 3000, 1200);
    l.bar.setModel(model('G0 Z120\n'));
    expect(l.bar.element.textContent).toBe('Estimated time ~0:06');

    loadRates(l, 0, 0, 0);
    l.bar.setModel(model('G0 X500\n'));
    expect(l.bar.element.textContent).toBe('Estimated time ~0:06');  // 500 / 5000 (default) * 60

    l.machineSettings.settings = undefined;  // not loaded
    expect(() => l.bar.setModel(model('G0 X500\n'))).not.toThrow();
    expect(l.bar.element.textContent).toBe('Estimated time ~0:06');
  });

  test('while running shows the progress and time left, then how long the run took', () => {
    const l = load();
    l.bar.setModel(model(THREE_SECONDS));

    now = 10_000;
    setState(l, 'Run', 0);
    expect(l.bar.element.textContent).toBe('0% \u00b7 ~0:03 left');
    expect(l.bar.element.classList.contains('jobStatusRunning')).toBe(true);

    setProgress(l, 50);  // past the end of the first line
    expect(l.bar.element.textContent).toBe('50% \u00b7 ~0:02 left');

    // paused / door: still the same run
    now = 40_000;
    setState(l, 'Hold');
    expect(l.bar.element.textContent).toBe('50% \u00b7 ~0:02 left');
    setState(l, 'Door1');
    setState(l, 'Door0');
    setState(l, 'Run');

    setProgress(l, 100);
    expect(l.bar.element.textContent).toBe('100% \u00b7 ~0:00 left');

    now = 85_000;  // 75 s after the start
    setState(l, 'Idle');
    expect(l.bar.element.textContent).toBe('Done in 1:15');
    expect(l.bar.element.classList.contains('jobStatusRunning')).toBe(false);

    // another non-running state keeps the last run's time
    setState(l, 'Alarm');
    expect(l.bar.element.textContent).toBe('Done in 1:15');

    // loading a (new) program clears it
    l.bar.setModel(model(THREE_SECONDS));
    expect(l.bar.element.textContent).toBe('Estimated time ~0:03');
  });

  test('the percentage is clamped to 0..100 and a missing value counts as 0', () => {
    const l = load();
    l.bar.setModel(model(THREE_SECONDS));
    setState(l, 'Run', 0);

    setProgress(l, 150);
    expect(l.bar.element.textContent).toBe('100% \u00b7 ~0:00 left');
    setProgress(l, -20);
    expect(l.bar.element.textContent).toBe('0% \u00b7 ~0:03 left');
    setProgress(l, NaN);
    expect(l.bar.element.textContent).toBe('0% \u00b7 ~0:03 left');
    setProgress(l, 33.6);
    expect(l.bar.element.textContent).toMatch(/^34% \u00b7 ~0:0\d left$/);
  });

  test('a program loaded during a run shows its progress right away', () => {
    const l = load();
    setState(l, 'Run', 0);  // nothing loaded: hidden
    expect(l.bar.element.style.display).toBe('none');
    l.bar.setModel(model(THREE_SECONDS));
    expect(l.bar.element.style.display).toBe('');
    expect(l.bar.element.textContent).toBe('0% \u00b7 ~0:03 left');
  });
});
