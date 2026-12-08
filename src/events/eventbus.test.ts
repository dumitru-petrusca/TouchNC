import {ModalEvent, State, StatusReportEvent} from './eventbus';
import {ModalType} from '../machine/modal';

const state = (change: Partial<State>) => Object.assign(new State(), change);
const modal = (change: Partial<ModalType>) => Object.assign(new ModalType(), change);

describe('StatusReportEvent', () => {
  test('nothing changed: every check is false', () => {
    const e = new StatusReportEvent(state({name: 'Idle', wpos: [1, 2, 3]}), state({name: 'Idle', wpos: [1, 2, 3]}));
    expect([e.positionChanged(), e.nameChanged(), e.progressChanged(), e.pinsChanged()]).toEqual([false, false, false, false]);
  });

  test('each check sees only its own part', () => {
    const before = state({name: 'Idle', wpos: [0, 0, 0], sdPercent: 0, pins: ''});
    const checks = (e: StatusReportEvent) => [e.positionChanged(), e.nameChanged(), e.progressChanged(), e.pinsChanged()];
    expect(checks(new StatusReportEvent(state({...before, wpos: [0, 0, 1]}), before))).toEqual([true, false, false, false]);
    expect(checks(new StatusReportEvent(state({...before, name: 'Run'}), before))).toEqual([false, true, false, false]);
    expect(checks(new StatusReportEvent(state({...before, sdPercent: 5}), before))).toEqual([false, false, true, false]);
    expect(checks(new StatusReportEvent(state({...before, pins: 'X'}), before))).toEqual([false, false, false, true]);
  });

  test('the position is the work position: a machine move cancelled by the offset is no change', () => {
    const before = state({mpos: [0, 0, 0], wco: [0, 0, 0], wpos: [0, 0, 0]});
    const after = state({mpos: [1, 0, 0], wco: [1, 0, 0], wpos: [0, 0, 0]});
    expect(new StatusReportEvent(after, before).positionChanged()).toBe(false);
  });
});

describe('ModalEvent', () => {
  test('unitsChanged and toolChanged see only their own part', () => {
    const before = modal({units: 'G21', tool: 1, feedRate: 100});
    expect(new ModalEvent(modal({...before, feedRate: 200}), before).unitsChanged()).toBe(false);
    expect(new ModalEvent(modal({...before, feedRate: 200}), before).toolChanged()).toBe(false);
    expect(new ModalEvent(modal({...before, units: 'G20'}), before).unitsChanged()).toBe(true);
    expect(new ModalEvent(modal({...before, units: 'G20'}), before).toolChanged()).toBe(false);
    expect(new ModalEvent(modal({...before, tool: 2}), before).toolChanged()).toBe(true);
    expect(new ModalEvent(modal({...before, tool: 2}), before).unitsChanged()).toBe(false);
  });
});
