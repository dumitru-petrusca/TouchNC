jest.mock('./http', () => ({
  GET_STATUS_CMD: '?',
  sendCommand: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/preferences', () => ({
  ReportType: {NONE: 0, AUTO: 1, POLLING: 2},
  preferences: {
    reportType: jest.fn(),
    reportInterval: jest.fn(),
  },
}));

import {sendCommand} from './http';
import {preferences, ReportType} from '../config/preferences';
import {reporting, Reporting} from './reporting';

const sendCommandMock = sendCommand as jest.Mock;
const reportTypeMock = preferences.reportType as jest.Mock;
const reportIntervalMock = preferences.reportInterval as jest.Mock;

function configure(type: ReportType, interval: number) {
  reportTypeMock.mockReturnValue(type);
  reportIntervalMock.mockReturnValue(interval);
}

describe('Reporting', () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    sendCommandMock.mockClear();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    logSpy.mockRestore();
  });

  test('a shared instance exists and starts disabled', () => {
    expect(reporting).toBeInstanceOf(Reporting);
    expect(reporting.type).toBe(ReportType.NONE);
    expect(reporting.intervalMs).toBe(0);
    expect(reporting.pollingInterval).toBeUndefined();
  });

  test('polling sends a status request every interval until disabled', () => {
    configure(ReportType.POLLING, 200);
    const r = new Reporting();
    r.start();
    expect(r.type).toBe(ReportType.POLLING);
    expect(r.intervalMs).toBe(200);
    expect(r.pollingInterval).toBeDefined();
    expect(sendCommandMock).not.toHaveBeenCalled();

    jest.advanceTimersByTime(199);
    expect(sendCommandMock).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).toHaveBeenLastCalledWith('?');
    jest.advanceTimersByTime(600);
    expect(sendCommandMock).toHaveBeenCalledTimes(4);

    r.disableReporting();
    expect(r.pollingInterval).toBeUndefined();
    expect(r.type).toBe(ReportType.NONE);
    jest.advanceTimersByTime(2000);
    expect(sendCommandMock).toHaveBeenCalledTimes(4);  // no more polling, and no $Report command
  });

  test('disabling polling twice (no timer left) is harmless', () => {
    configure(ReportType.POLLING, 100);
    const r = new Reporting();
    r.start();
    r.disableReporting();
    // simulate the type still being POLLING but the timer already gone
    r.type = ReportType.POLLING;
    r.disableReporting();
    expect(r.type).toBe(ReportType.NONE);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  test('auto reporting asks the controller to report at the interval, and turns it off on disable', () => {
    configure(ReportType.AUTO, 250);
    const r = new Reporting();
    r.start();
    expect(r.type).toBe(ReportType.AUTO);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).toHaveBeenCalledWith('$Report/Interval=250');
    expect(r.pollingInterval).toBeUndefined();

    jest.advanceTimersByTime(5000);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);  // the controller pushes reports, nothing to poll

    r.disableReporting();
    expect(sendCommandMock).toHaveBeenCalledTimes(2);
    expect(sendCommandMock).toHaveBeenLastCalledWith('$Report/Interval=0');
    expect(r.type).toBe(ReportType.NONE);
  });

  test.each([0, -10])('an interval of %p disables reporting regardless of the type', (interval) => {
    for (const type of [ReportType.POLLING, ReportType.AUTO]) {
      configure(type, interval);
      const r = new Reporting();
      r.start();
      expect(r.type).toBe(type);  // the type is remembered...
      expect(r.pollingInterval).toBeUndefined();  // ...but nothing is started
      jest.advanceTimersByTime(1000);
    }
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  test('type NONE starts nothing and disabling it sends nothing', () => {
    configure(ReportType.NONE, 100);
    const r = new Reporting();
    r.start();
    jest.advanceTimersByTime(1000);
    expect(r.pollingInterval).toBeUndefined();
    r.disableReporting();
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(r.type).toBe(ReportType.NONE);
  });

  // start() is called again on every reconnect (socket.onopen) and after every controller reset
  // (socket.ts processReset): it must not leave the previous polling timer running.
  test('restarting polling keeps a single polling timer', () => {
    configure(ReportType.POLLING, 100);
    const r = new Reporting();
    r.start();
    r.start();  // e.g. after a controller reset
    jest.advanceTimersByTime(100);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    r.disableReporting();
    jest.advanceTimersByTime(1000);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  test('start logs the selected reporting settings', () => {
    configure(ReportType.AUTO, 75);
    new Reporting().start();
    expect(logSpy).toHaveBeenCalledWith('Enable reporting: 1, 75');
  });
});
