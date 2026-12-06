import {JogDebouncer} from './jogDebouncer';

describe('JogDebouncer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('re-pressing within the debounce delay cancels the stop and keeps jogging', () => {
    const start = jest.fn();
    const end = jest.fn();
    const d = new JogDebouncer(100, start, end);

    d.handleStart();
    expect(start).toHaveBeenCalledTimes(1);

    d.handleEnd();
    expect(d.isStopping()).toBe(true);

    jest.advanceTimersByTime(50);
    d.handleStart();  // re-press before 100 ms: resume without cancelling
    expect(d.isStopping()).toBe(false);

    jest.advanceTimersByTime(200);
    expect(end).not.toHaveBeenCalled();

    d.handleEnd();
    jest.advanceTimersByTime(100);
    expect(end).toHaveBeenCalledTimes(1);
    expect(d.isStopping()).toBe(false);
  });

  test('reset clears pending timeout and allows a fresh jog immediately', () => {
    const start = jest.fn();
    const end = jest.fn();
    const d = new JogDebouncer(100, start, end);

    d.handleStart();
    d.handleEnd();
    d.reset();
    jest.advanceTimersByTime(200);
    expect(end).not.toHaveBeenCalled();

    d.handleStart();
    expect(start).toHaveBeenCalledTimes(2);
  });
});
