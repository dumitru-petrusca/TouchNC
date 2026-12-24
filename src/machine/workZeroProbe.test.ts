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

  test('[E281] [R299] clears on disconnect, controller reset, and transitioning out of Run', () => {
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

    // Jogging and entering Run do not clear; exiting Run to Idle / Hold / Alarm clears
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Jog', bus), state('Idle', bus)));
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Idle', bus), state('Jog', bus)));
    expect(wz.isWorkZeroProbed()).toBe(true);

    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Run', bus), state('Idle', bus)));
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Run', bus), state('Run', bus)));
    expect(wz.isWorkZeroProbed()).toBe(true);

    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Idle', bus), state('Run', bus)));
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Run -> Hold also clears
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Hold', bus), state('Run', bus)));
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Run -> Alarm also clears
    wz.recordWorkZeroProbed(['X', 'Y', 'Z']);
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state('Alarm', bus), state('Run', bus)));
    expect(wz.missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
  });
});
