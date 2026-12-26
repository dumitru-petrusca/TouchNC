import type * as EventBusModule from '../events/eventbus';
import type * as WorkZeroProbeModule from './workZeroProbe';

function load() {
  let bus!: typeof EventBusModule;
  let wz!: typeof WorkZeroProbeModule;
  jest.isolateModules(() => {
    bus = require('../events/eventbus');
    wz = require('./workZeroProbe');
    wz.initWorkZeroProbe();
  });
  return {bus, wz};
}

function state(name: string, bus: typeof EventBusModule) {
  const s = new bus.State();
  s.name = name;
  return s;
}

describe('[R299] workZeroProbe tracker', () => {
  test('[R299] starts unprobed and accumulates axes in X, Y, Z order', () => {
    const {wz} = load();
    expect(wz.isWorkZeroProbed()).toBe(false);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    wz.recordWorkZeroProbed(['Z']);
    expect(wz.isWorkZeroProbed()).toBe(false);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y']);

    wz.recordWorkZeroProbed(['X']);
    expect(wz.isWorkZeroProbed()).toBe(false);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['Y']);

    // Duplicate axes are harmless
    wz.recordWorkZeroProbed(['X', 'Z']);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['Y']);

    wz.recordWorkZeroProbed(['Y']);
    expect(wz.isWorkZeroProbed()).toBe(true);
    expect(wz.missingProbedWorkZeroAxes()).toEqual([]);

    wz.clearWorkZeroProbed();
    expect(wz.isWorkZeroProbed()).toBe(false);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
  });

  test('[E281] [R299] clears on disconnect and controller reset', () => {
    const {bus, wz} = load();

    // Disconnect clears; reconnect does not clear already-recorded axes
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    bus.connectionChannel.sendEvent(true);
    expect(wz.isWorkZeroProbed()).toBe(true);
    bus.connectionChannel.sendEvent(false);
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Controller reset clears
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    bus.resetChannel.sendEvent();
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

  });

  test('[E395] [R299] probe moves, Measure Go and MDI moves (Run -> Idle) keep the evidence', () => {
    const {bus, wz} = load();
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    for (const [prev, next] of [['Idle', 'Jog'], ['Jog', 'Idle'], ['Idle', 'Run'], ['Run', 'Idle'], ['Run', 'Hold'], ['Hold', 'Idle']]) {
      bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state(next, bus), state(prev, bus)));
    }
    expect(wz.isWorkZeroProbed()).toBe(true);
  });
});
