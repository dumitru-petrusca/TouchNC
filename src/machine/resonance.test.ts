import '../ui/ui';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(),
}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn(), message: jest.fn()},
}));

import {CANCEL_JOG_CMD, sendCommand, sendCommandAndGetStatus, sendHttpRequest} from '../http/http';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';
import {messages} from '../messages/messages';
import {processMachineState} from './machine';
import {
  abortReasonFor, bandsConfigLine, bandsOf, bandStats, feedLevels, formatStats, formatBand, formatFeed, levelLines, levelPlan, readAxisSettings,
  refineStepPct, ResonanceSweep, startBlockReason, stepRateHz,
} from './resonance';
import {State} from '../events/eventbus';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));
const flush = () => new Promise(r => setTimeout(r, 0));

/** Each jog line waits for its `ok`: the test acknowledges it (or replies `error:`). */
let replies: {cmd: string, ok: () => void, fail: (r: string) => void}[] = [];
const lines = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const cancels = () => (sendCommand as jest.Mock).mock.calls.filter(c => c[0] == CANCEL_JOG_CMD).length;
async function ack(n = 1) {
  for (let i = 0; i < n; i++) {
    const r = replies.shift()!;
    r.ok();
    await flush();
  }
}
const report = (s: string) => processMachineState(s);

describe('resonance test logic ([R385], [R387], [R388], [R394])', () => {
  test('[E407] [R385] feed levels rise geometrically to 0.01 mm/min, skip repeats and end at Max feed', () => {
    const levels = feedLevels(20, 3000, 5);
    expect(levels).toHaveLength(104);
    expect(levels.slice(0, 7)).toEqual([20, 21, 22.05, 23.15, 24.31, 25.53, 26.8]);
    expect(levels.slice(-4)).toEqual([2630.03, 2761.53, 2899.6, 3000]);
    const ten = feedLevels(1000, 2000, 5);
    expect(ten.slice(0, 4)).toEqual([1000, 1050, 1102.5, 1157.63]);
    expect(ten.slice(-3)).toEqual([1885.65, 1979.93, 2000]);
    expect(feedLevels(15, 18, 5)).toEqual([15, 15.75, 16.54, 17.36, 18]);
    expect(feedLevels(1, 1.05, 0.1).every((f, i, a) => i == 0 || f > a[i - 1])).toBe(true);  // repeats skipped
  });

  test('[E408] [R385] stroke, repeat count and the not reached tag', () => {
    expect(levelPlan(20, 20, 2, 500)).toEqual({feed: 20, s: 20 * 2 / 120, n: 1, reached: true});
    expect(levelPlan(1500, 20, 2, 500)).toMatchObject({s: 20, n: 2, reached: true});
    expect(levelPlan(3000, 20, 2, 500)).toMatchObject({s: 20, n: 3, reached: true});
    expect(levelPlan(3000, 20, 2, 100)).toMatchObject({s: 20, n: 3, reached: false});
  });

  test('[E410] [R387] a level returns to the start, then strokes + and back in G53 mm jogs', () => {
    expect(levelLines('x', -100, levelPlan(1500, 20, 2, 500))).toEqual([
      '$J=G53 G21 F1500 X-100.000',
      '$J=G53 G21 F1500 X-80.000', '$J=G53 G21 F1500 X-100.000',
      '$J=G53 G21 F1500 X-80.000', '$J=G53 G21 F1500 X-100.000',
    ]);
  });

  test('[E411] [R388] step rate in Hz', () => {
    expect(stepRateHz(1500, 800)).toBe(20000);
  });

  test('[E415] [R387] [R388] fractional feeds go into the F word with up to 2 decimals', () => {
    expect(levelLines('x', -100, levelPlan(16.54, 20, 2, 500))).toEqual([
      '$J=G53 G21 F16.54 X-100.000', '$J=G53 G21 F16.54 X-99.724', '$J=G53 G21 F16.54 X-100.000',
    ]);
    expect(levelLines('x', 0, levelPlan(16.5, 20, 2, 500))[0]).toBe('$J=G53 G21 F16.5 X0.000');
    expect(formatFeed(1157.625)).toBe('1157.63');
    expect(formatFeed(2000)).toBe('2000');
    expect(stepRateHz(16.54, 800)).toBe(221);
  });

  test('[E413] [R394] consecutive rated levels merge into bands', () => {
    const levels = feedLevels(1000, 2000, 5);
    const ratings = levels.map(() => 0);
    [ratings[0], ratings[1], ratings[2], ratings[levels.length - 1]] = [3, 7, 5, 2];
    const bands = bandsOf(ratings);
    expect(bands).toEqual([{first: 0, last: 2}, {first: levels.length - 1, last: levels.length - 1}]);
    expect(bands.map(b => formatBand(levels[b.first], levels[b.last], 800)))
        .toEqual(['1000\u20131102.5 mm/min (13333\u201314700 Hz)', '2000 mm/min (26667 Hz)']);
  });

  test('[E421] [R399] resonance_bands_mm_per_min as <mean>+-<range>: weighted mean, range covering the widened band', () => {
    const levels = feedLevels(1000, 2000, 5);
    const last = levels.length - 1;
    const ratings = levels.map(() => 0);
    [ratings[0], ratings[1], ratings[2], ratings[last]] = [3, 7, 5, 2];
    expect(bandsConfigLine([{levels, ratings, first: last, last, stepPct: 5}, {levels, ratings, first: 0, last: 2, stepPct: 5}]))
        .toBe('resonance_bands_mm_per_min: 1057.5+-82.5 2000+-10.04');
    // a single level in the middle: edges halfway to 15 and 16.54 (15.375 … 16.145)
    expect(bandsConfigLine([{levels: [15, 15.75, 16.54], ratings: [0, 4, 0], first: 1, last: 1, stepPct: 5}]))
        .toBe('resonance_bands_mm_per_min: 15.75+-0.4');
    // a one-level sweep: half its step % on each side
    expect(bandsConfigLine([{levels: [100], ratings: [6], first: 0, last: 0, stepPct: 5}]))
        .toBe('resonance_bands_mm_per_min: 100+-2.5');
    // never a range of 0, and mean - range stays above 0
    expect(bandsConfigLine([{levels: [0.02, 1], ratings: [5, 0], first: 0, last: 0, stepPct: 5}]))
        .toBe('resonance_bands_mm_per_min: 0.02+-0.01');
  });

  test('[E417] [R397] band figures: peak, weighted mean and deviation, FWHM', () => {
    const feeds = [1000, 1050, 1102.5, 1157.63, 1215.51];
    const st = bandStats(feeds, [0, 2, 6, 4, 0], 1, 3);
    expect(st.peakRating).toBe(6);
    expect(st.peakFeed).toBe(1102.5);
    expect(st.mean).toBeCloseTo(1112.1267, 3);
    expect(st.std).toBeCloseTo(37.1458, 3);
    expect(st.fwhm).toBeCloseTo(1172.1 - 1063.125, 6);
    expect(formatStats(st, 800)).toBe('peak 1102.5 mm/min (14700 Hz), rating 6/10 \u00b7 mean 1112.13 \u00b1 37.15 mm/min'
        + ' (14828 \u00b1 495 Hz) \u00b7 FWHM 108.98 mm/min (1453 Hz)');
    // tied peaks: their rating-weighted centre
    expect(bandStats(feeds, [0, 5, 5, 0, 0], 1, 2).peakFeed).toBe(1076.25);
    // a band at the start of the sweep ends at its first level
    expect(bandStats(feeds, [4, 4, 0, 0, 0], 0, 1).fwhm).toBeCloseTo(1050 + (2 - 0) / 4 * 52.5 - 1000, 6);
  });

  test('[E414] [E416] [R395] refine at a fifth of the step (at least 0.1 %), again and again', () => {
    expect(refineStepPct(5)).toBe(1);
    expect(refineStepPct(1)).toBe(0.2);
    expect(refineStepPct(0.2)).toBe(0.1);
    const levels = feedLevels(1000, 1157.63, 1);
    expect(levels.slice(0, 5)).toEqual([1000, 1010, 1020.1, 1030.3, 1040.6]);
    expect(levels.slice(-2)).toEqual([1149.47, 1157.63]);
    expect(levels[9]).toBe(1093.69);
    expect(formatBand(1030.3, 1093.69, 800)).toBe('1030.3\u20131093.69 mm/min (13737\u201314583 Hz)');
    const again = feedLevels(levels[2], levels[10], 0.2);
    expect(again.slice(0, 3)).toEqual([1020.1, 1022.14, 1024.18]);
    expect(again.slice(-2)).toEqual([1102.77, 1104.62]);
  });

  test('[R391] states and pins that end the sweep', () => {
    const st = (name: string, pins = '') => Object.assign(new State(), {name, pins});
    expect(abortReasonFor(st('Idle'))).toBeUndefined();
    expect(abortReasonFor(st('Jog'))).toBeUndefined();
    expect(abortReasonFor(st('Alarm'))).toBe('alarm');
    expect(abortReasonFor(st('Door1'))).toBe('door open');
    expect(abortReasonFor(st('Hold'))).toBe('feed hold');
    expect(abortReasonFor(st('Jog', 'E'))).toBe('E-Stop or fault input');
    expect(abortReasonFor(st('Home'))).toBe('machine state Home');
  });
});

describe('resonance settings and start checks ([R386], [R396])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setConnectionStatus(ConnectionStatus.CONNECTED);
    report('<Idle|MPos:0,0,0|FS:0,0>');
  });

  test('[R396] reads steps/mm, max rate and acceleration of the axis over plain HTTP', async () => {
    (sendHttpRequest as jest.Mock).mockImplementation((url: string) => {
      const name = decodeURIComponent(url.replace('/command?plain=', ''));
      const v = {steps_per_mm: '800.000', max_rate_mm_per_min: '2000.000', acceleration_mm_per_sec2: '500.000'}[name.split('/').pop()!];
      return Promise.resolve(`${name}=${v}\nok\n`);
    });
    await expect(readAxisSettings('x')).resolves.toEqual({stepsPerMm: 800, maxRate: 2000, accel: 500});
    expect((sendHttpRequest as jest.Mock).mock.calls.map(c => decodeURIComponent(c[0]))).toEqual([
      '/command?plain=$/axes/x/steps_per_mm',
      '/command?plain=$/axes/x/max_rate_mm_per_min',
      '/command?plain=$/axes/x/acceleration_mm_per_sec2',
    ]);
  });

  test('[R396] [M94] a missing setting fails the read', async () => {
    (sendHttpRequest as jest.Mock).mockResolvedValue('error:3\n');
    await expect(readAxisSettings('z')).rejects.toBeTruthy();
  });

  test('[E409] [R386] [M94] Start reasons: Idle with settings read; not Idle; E-Stop; reading; failed; offline', () => {
    const s = {stepsPerMm: 800, maxRate: 2000, accel: 500};
    expect(startBlockReason('x', s)).toBeUndefined();
    report('<Jog|MPos:0,0,0|FS:0,0>');
    expect(startBlockReason('x', s)).toBe('Machine must be Idle');
    report('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
    expect(startBlockReason('x', s)).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
    report('<Idle|MPos:0,0,0|FS:0,0>');
    expect(startBlockReason('x', 'reading')).toBe('Reading X settings\u2026');
    expect(startBlockReason('x', 'failed')).toBe('Cannot read X settings from FluidNC');
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    expect(startBlockReason('x', s)).toBe('Not connected to FluidNC');
  });
});

describe('ResonanceSweep ([R387]–[R391])', () => {
  let done: jest.Mock;
  let sweep: ResonanceSweep;
  const plans = [levelPlan(1500, 20, 2, 500), levelPlan(1575, 20, 2, 500), levelPlan(1654, 20, 2, 500)];

  beforeEach(() => {
    jest.clearAllMocks();
    replies = [];
    (sendCommandAndGetStatus as jest.Mock).mockImplementation((cmd: string) =>
        new Promise<void>((ok, fail) => replies.push({cmd, ok, fail})));
    setConnectionStatus(ConnectionStatus.CONNECTED);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    done = jest.fn();
  });

  afterEach(() => {
    sweep?.stop();
  });

  const startSweep = () => {
    sweep = new ResonanceSweep({axis: 'x', start: -100, levels: plans, onUpdate: () => {}, onDone: done});
  };

  test('[R387] one line outstanding at a time; the next level starts on Idle after the last ok', async () => {
    startSweep();
    expect(lines()).toEqual(['$J=G53 G21 F1500 X-100.000']);
    await ack();
    expect(lines()).toHaveLength(2);
    report('<Jog|MPos:-90,0,0|FS:1500,0>');
    await ack(3);
    expect(lines()).toHaveLength(5);
    report('<Idle|MPos:-95,0,0|FS:0,0>');  // a report before the last ok does not end the level
    expect(lines()).toHaveLength(5);
    await ack();
    expect(sweep.level).toBe(0);
    report('<Jog|MPos:-90,0,0|FS:1500,0>');
    expect(sweep.level).toBe(0);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(sweep.level).toBe(1);
    expect(lines()[5]).toBe('$J=G53 G21 F1575 X-100.000');
  });

  test('[R387] the sweep ends after the last level', async () => {
    sweep = new ResonanceSweep({axis: 'x', start: -100, levels: [plans[0]], onUpdate: () => {}, onDone: done});
    await ack(5);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(done).toHaveBeenCalledWith(undefined);
    expect(sweep.phase).toBe('done');
  });

  test('[E418] [R389] ratings 1–10 of the current level; the last tap wins and 0 clears', async () => {
    startSweep();
    sweep.rate(7);
    sweep.rate(4);
    expect(sweep.rating).toBe(4);
    await ack(5);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(sweep.rating).toBe(0);  // a new level starts unrated
    sweep.rate(10);
    sweep.rate(11);  // ignored
    expect(sweep.ratingList()).toEqual([4, 10, 0]);
    sweep.rate(0);
    expect(sweep.ratingList()).toEqual([4, 0, 0]);
  });

  test('[R390] Pause cancels with 0x85, cancels again after a late ack, and Resume restarts the level', async () => {
    startSweep();
    await ack();
    sweep.pause();
    expect(cancels()).toBe(1);
    expect(sweep.phase).toBe('paused');
    sweep.rate(3);  // ratings can be set while paused
    expect(sweep.rating).toBe(3);
    await ack();  // the line already sent: cancel again
    expect(cancels()).toBe(2);
    expect(lines()).toHaveLength(2);
    report('<Idle|MPos:-93,0,0|FS:0,0>');
    expect(sweep.cancelling).toBe(false);
    sweep.resume();
    expect(lines()[2]).toBe('$J=G53 G21 F1500 X-100.000');
    expect(sweep.level).toBe(0);
  });

  test('[R390] a cancel acknowledged late settles on the next Idle report, not on the stale Idle state', async () => {
    startSweep();
    sweep.pause();  // the first line is outstanding; the last report (before it) says Idle
    expect(sweep.cancelling).toBe(true);
    await ack();
    expect(cancels()).toBe(2);
    expect(sweep.cancelling).toBe(true);  // the line may still be moving the axis: Resume waits
    sweep.resume();
    expect(lines()).toHaveLength(1);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(sweep.cancelling).toBe(false);
    expect(sweep.phase).toBe('paused');
    sweep.resume();
    expect(lines()).toHaveLength(2);
  });

  test('[R389] a rating can name the level it is for (the one shown when the button went down)', async () => {
    startSweep();
    await ack(5);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(sweep.level).toBe(1);
    sweep.rate(6, 0);
    sweep.rate(5, 7);  // no such level: ignored
    expect(sweep.ratingList()).toEqual([6, 0, 0]);
  });

  test('[R390] Back restarts the previous level once the cancel settled', async () => {
    startSweep();
    await ack(5);
    report('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(sweep.level).toBe(1);
    sweep.back();
    expect(cancels()).toBe(1);
    const sent = lines().length;
    report('<Idle|MPos:-97,0,0|FS:0,0>');  // ignored: level 1's first line is still outstanding
    expect(lines()).toHaveLength(sent);
    await ack();
    expect(cancels()).toBe(2);
    report('<Idle|MPos:-97,0,0|FS:0,0>');
    expect(sweep.level).toBe(0);
    expect(lines().slice(-1)).toEqual(['$J=G53 G21 F1500 X-100.000']);
  });

  test('[R390] Stop cancels and ends the sweep', async () => {
    startSweep();
    sweep.stop();
    expect(cancels()).toBe(1);
    expect(done).toHaveBeenCalledWith(undefined);
    await ack();
    expect(cancels()).toBe(2);  // the outstanding line was acknowledged after the cancel
    expect(lines()).toHaveLength(1);
  });

  test('[E412] [R391] [M95] the door opening aborts: no more lines, 0x85, warning logged', async () => {
    startSweep();
    await ack();
    report('<Door:1|MPos:-95,0,0|FS:0,0>');
    expect(done).toHaveBeenCalledWith('door open');
    expect(messages.warning).toHaveBeenCalledWith('Resonance test stopped: door open');
    expect(cancels()).toBe(1);
    await ack();
    expect(lines()).toHaveLength(2);
  });

  test('[R391] an alarm or an error reply aborts', async () => {
    startSweep();
    replies.shift()!.fail('error:15');
    await flush();
    expect(done).toHaveBeenCalledWith('FluidNC error error:15');
    startSweep();
    report('<Alarm|MPos:-95,0,0|FS:0,0>');
    expect(done).toHaveBeenLastCalledWith('alarm');
  });

  test('[R391] [I4] a lost connection aborts and sends nothing', async () => {
    startSweep();
    (sendCommand as jest.Mock).mockClear();
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    expect(done).toHaveBeenCalledWith('connection lost');
    expect(sendCommand).not.toHaveBeenCalled();
  });

  test('[R390] a window blur pauses', () => {
    startSweep();
    window.dispatchEvent(new Event('blur'));
    expect(sweep.phase).toBe('paused');
  });
});
