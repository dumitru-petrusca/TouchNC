import '../ui/ui';
import '../ui/icons';
import '../ui/button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(),
}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn(), message: jest.fn()},
}));
jest.mock('../ui/numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));
jest.mock('../machine/jogPanel', () => ({setKeyboardJogBlocked: jest.fn()}));

import {CANCEL_JOG_CMD, sendCommand, sendCommandAndGetStatus, sendHttpRequest} from '../http/http';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';
import {Numpad} from '../ui/numpad';
import {setKeyboardJogBlocked} from '../machine/jogPanel';
import {processMachineState, setMachineProperties} from '../machine/machine';
import {ResonanceDialog} from './resonanceDlg';
import {closeModal, getActiveModal} from './modaldlg';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const flush = () => new Promise(r => setTimeout(r, 0));
const byId = (id: string) => document.getElementById(id) as HTMLElement;
const btn = (id: string) => byId(id) as HTMLButtonElement;
const text = (id: string) => byId(id)?.textContent ?? '';

const SETTINGS: Record<string, Record<string, string>> = {
  x: {steps_per_mm: '800', max_rate_mm_per_min: '2000', acceleration_mm_per_sec2: '500'},
  y: {steps_per_mm: '800', max_rate_mm_per_min: '2000', acceleration_mm_per_sec2: '500'},
  z: {steps_per_mm: '400', max_rate_mm_per_min: '5000', acceleration_mm_per_sec2: '200'},
};
let replies: {cmd: string, ok: () => void}[] = [];
const lines = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const cancels = () => (sendCommand as jest.Mock).mock.calls.filter(c => c[0] == CANCEL_JOG_CMD).length;

/** Acknowledges every jog line of the current level and reports Idle: the next level starts. */
async function finishLevel() {
  while (replies.length) {
    replies.shift()!.ok();
    await flush();
  }
  processMachineState('<Idle|MPos:-100,0,0|FS:0,0>');
  await flush();
}

/** Enters a value through the field's numpad (the Numpad mock hands over its `set` callback). */
function enter(id: string, value: string) {
  btn(id).click();
  const calls = (Numpad as unknown as jest.Mock).mock.calls;
  calls[calls.length - 1][2](value);
}

async function open() {
  const dlg = new ResonanceDialog();
  await flush();
  await flush();
  return dlg;
}

describe('ResonanceDialog ([U113]–[U115])', () => {
  beforeAll(() => setMachineProperties({machine: 'MILL', axes: 3} as any));

  beforeEach(() => {
    jest.clearAllMocks();
    while (getActiveModal()) closeModal();
    document.body.innerHTML = '';
    replies = [];
    (sendCommandAndGetStatus as jest.Mock).mockImplementation((cmd: string) =>
        new Promise<void>(ok => replies.push({cmd, ok})));
    (sendHttpRequest as jest.Mock).mockImplementation((url: string) => {
      const name = decodeURIComponent(url.replace('/command?plain=', ''));
      const [, , axis, key] = name.split('/');
      return Promise.resolve(SETTINGS[axis] ? `${name}=${SETTINGS[axis][key]}\nok\n` : 'error:3\n');
    });
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0>');
  });

  afterEach(() => {
    while (getActiveModal()) closeModal();
  });

  test('[R396] [E409] [R386] [M94] Start waits for the axis settings, then needs Idle', async () => {
    new ResonanceDialog();
    expect(text('res-reason')).toBe('Reading X settings\u2026');
    expect(btn('res-start').disabled).toBe(true);
    await flush();
    await flush();
    expect(text('res-reason')).toBe('');
    expect(btn('res-start').disabled).toBe(false);
    processMachineState('<Jog|MPos:-100,0,0|FS:0,0>');
    expect(text('res-reason')).toBe('Machine must be Idle');
    expect(btn('res-start').disabled).toBe(true);
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0|Pn:E>');
    expect(text('res-reason')).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
  });

  test('[R396] [M94] a failed read keeps Start disabled', async () => {
    (sendHttpRequest as jest.Mock).mockResolvedValue('error:3\n');
    await open();
    expect(text('res-reason')).toBe('Cannot read X settings from FluidNC');
    expect(btn('res-start').disabled).toBe(true);
  });

  test('[E406] [R384] [R393] Max feed follows the axis max rate; out-of-range values are refused', async () => {
    await open();
    expect(text('res-feed-max')).toContain('2000 mm/min');
    btn('res-axis-z').click();
    expect(text('res-feed-max')).toContain('3000 mm/min');
    btn('res-axis-x').click();
    enter('res-feed-max', '2500');
    expect(text('res-feed-max')).toContain('2000 mm/min');
    enter('res-feed-max', '1500');
    expect(text('res-feed-max')).toContain('1500 mm/min');
    enter('res-step', '30');
    expect(text('res-step')).toContain('5 %');
    enter('res-step', '0.25');
    expect(text('res-step')).toContain('0.3 %');
    enter('res-feed-min', '16.04');
    expect(text('res-feed-min')).toContain('16 mm/min');
    enter('res-feed-min', '0.5');  // below 1 mm/min: refused
    expect(text('res-feed-min')).toContain('16 mm/min');
    enter('res-step', '5');
    enter('res-feed-min', '20');
    btn('res-axis-z').click();  // a new axis resets Max feed to its default
    expect(text('res-feed-max')).toContain('3000 mm/min');
    btn('res-axis-x').click();
  });

  test('[E419] [R398] the setup view shows the handwheel feed and its step rate while Idle', async () => {
    await open();
    expect(text('res-hw-feed')).toBe('\u2014');
    expect(text('res-hw-hz')).toBe('\u2014');
    processMachineState('<Idle|MPos:-100,0,0|FS:16.42,0>');
    expect(text('res-hw-feed')).toBe('16.42 mm/min');
    expect(text('res-hw-hz')).toBe('219 Hz');
    processMachineState('<Idle|MPos:-100,0,0|FS:16.5,0>');
    expect(text('res-hw-feed')).toBe('16.5 mm/min');
    btn('res-axis-z').click();  // steps/mm 400
    expect(text('res-hw-hz')).toBe('110 Hz');
    processMachineState('<Idle|MPos:-100,0,0|FS:16.42,0>');
    expect(text('res-hw-hz')).toBe('109 Hz');
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(text('res-hw-feed')).toBe('\u2014');
    expect(text('res-hw-hz')).toBe('\u2014');
    processMachineState('<Jog|MPos:-100,0,0|FS:500,0>');  // not Idle: a jog feed, not the handwheel
    expect(text('res-hw-feed')).toBe('\u2014');
    btn('res-axis-x').click();
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0>');
  });

  test('[R392] keyboard jogging is blocked while the dialog is open', async () => {
    await open();
    expect(setKeyboardJogBlocked).toHaveBeenLastCalledWith(true);
    closeModal();
    expect(setKeyboardJogBlocked).toHaveBeenLastCalledWith(false);
  });

  test('[E418] [R388] [R387] [R389] the sweep shows feed, Hz, level and rating; buttons and keys rate it', async () => {
    await open();
    enter('res-feed-min', '1500');
    btn('res-start').click();
    expect(lines()).toEqual(['$J=G53 G21 F1500 X-100.000']);
    expect(text('res-feed')).toBe('1500 mm/min');
    expect(text('res-hz')).toBe('20000 Hz');
    expect(text('res-level')).toBe('1 / 7');
    expect(text('res-rating')).toBe('Not rated');
    expect(byId('res-rates').querySelectorAll('button')).toHaveLength(10);
    btn('res-rate-7').click();
    btn('res-rate-4').click();  // the last tap wins
    expect(text('res-rating')).toBe('Rating 4');
    expect(btn('res-rate-4').classList.contains('resonanceRateActive')).toBe(true);
    expect(btn('res-rate-7').classList.contains('resonanceRateActive')).toBe(false);
    btn('res-rate-0').click();
    expect(text('res-rating')).toBe('Not rated');
    const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', {key: k, cancelable: true}));
    key('0');
    expect(text('res-rating')).toBe('Rating 10');
    key('3');
    expect(text('res-rating')).toBe('Rating 3');
    key('Delete');
    expect(text('res-rating')).toBe('Not rated');
    key('Backspace');
    key('a');  // other keys are ignored
    expect(text('res-rating')).toBe('Not rated');
  });

  test('[R386] [R388] status reports and level changes update the buttons in place, so a tap in progress still lands', async () => {
    await open();
    const start = btn('res-start');
    const minFeed = btn('res-feed-min');
    processMachineState('<Jog|MPos:-100,0,0|FS:0,0>');
    expect(btn('res-start')).toBe(start);
    expect(start.disabled).toBe(true);
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0|Pn:P>');
    processMachineState('<Idle|MPos:-100,0,0|FS:0,0>');
    expect(btn('res-start')).toBe(start);
    expect(btn('res-feed-min')).toBe(minFeed);
    expect(start.disabled).toBe(false);

    enter('res-feed-min', '1500');
    btn('res-start').click();
    const rate6 = btn('res-rate-6');
    const pause = btn('res-pause');
    rate6.dispatchEvent(new Event('pointerdown'));  // pressed at level 1 ...
    await finishLevel();
    expect(text('res-level')).toBe('2 / 7');
    expect(btn('res-rate-6')).toBe(rate6);  // ... the same button is still there when the tap ends
    expect(btn('res-pause')).toBe(pause);
    rate6.click();
    expect(text('res-rating')).toBe('Not rated');  // the rating went to level 1, shown when pressed
    btn('res-rate-3').click();
    expect(text('res-rating')).toBe('Rating 3');
    pause.click();
    expect(pause.textContent).toBe('Resume');
    expect(pause.disabled).toBe(true);  // until the cancel settles
    btn('res-stop').click();
    expect(byId('res-chart').children[0].getAttribute('title')).toBe('1500 mm/min: 6/10');
  });

  test('[R390] [U114] Escape during the sweep is Stop and shows the results', async () => {
    await open();
    enter('res-feed-min', '1500');
    btn('res-start').click();
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(cancels()).toBe(1);
    expect(byId('resonance-dialog')).not.toBeNull();
    expect(text('res-bands')).toBe('No feeds rated');
    expect(byId('res-bands-config')).toBeNull();
    expect(byId('res-chart').children).toHaveLength(1);  // only the swept level ([R394])
  });

  test('[E413] [E414] [E416] [E421] [R394] [R395] [R397] [R399] results chart the ratings and list the bands with figures; Refine narrows a band again and again or tags it not confirmed', async () => {
    await open();
    enter('res-feed-min', '1000');
    enter('res-feed-max', '2000');
    btn('res-start').click();
    const levels = 16;  // 1000, 1050, 1102.5, 1157.63, …, 1979.93, 2000
    const rated: Record<number, number> = {0: 3, 1: 7, 2: 5, [levels - 1]: 2};
    for (let k = 0; k < levels; k++) {
      if (rated[k]) btn(`res-rate-${rated[k]}`).click();
      await finishLevel();
    }
    expect(Array.from(byId('res-bands').querySelectorAll('span')).map(s => s.textContent))
        .toEqual(['1000\u20131102.5 mm/min (13333\u201314700 Hz)', '2000 mm/min (26667 Hz)']);
    expect(byId('res-chart').children).toHaveLength(levels);
    expect((byId('res-chart').children[1] as HTMLElement).style.height).toBe('70%');  // rating vs feed
    expect(text('res-band-stats-1')).toContain('peak 1050 mm/min (14000 Hz), rating 7/10');
    expect(text('res-band-stats-2')).toContain('peak 2000 mm/min (26667 Hz), rating 2/10');
    expect(text('res-bands-config')).toBe('resonance_bands_mm_per_min: 975-1130.07 1989.96-2010.04');  // [E421] [R399]

    btn('res-refine-1').click();  // 1000 … 1157.63 at 1 %
    expect(lines().slice(-1)).toEqual(['$J=G53 G21 F1000 X-100.000']);
    for (let k = 0; k < 16; k++) {
      if (k >= 3 && k <= 9) btn(k == 6 ? 'res-rate-9' : 'res-rate-5').click();  // 1030.3 … 1093.69, peak 1061.52
      await finishLevel();
    }
    expect(byId('res-bands').querySelector('span')!.textContent).toBe('1030.3\u20131093.69 mm/min (13737\u201314583 Hz)');
    expect(text('res-band-stats-1')).toContain('peak 1061.52 mm/min (14154 Hz), rating 9/10');  // from the refine sweep
    expect(text('res-bands-config')).toBe('resonance_bands_mm_per_min: 1025.2-1099.16 1989.96-2010.04');

    btn('res-refine-1').click();  // again: 1020.1 … 1104.62 at 0.2 % ([E416])
    expect(lines().slice(-1)).toEqual(['$J=G53 G21 F1020.1 X-100.000']);
    expect(text('res-level')).toBe('1 / 41');
    btn('res-stop').click();
    expect(byId('res-bands').querySelector('span')!.textContent)
        .toBe('1030.3\u20131093.69 mm/min (13737\u201314583 Hz) \u00b7 not confirmed');

    btn('res-refine-2').click();
    btn('res-stop').click();
    expect(byId('res-bands').querySelectorAll('span')[1].textContent)
        .toBe('2000 mm/min (26667 Hz) \u00b7 not confirmed');
    btn('res-new').click();
    expect(byId('res-start')).not.toBeNull();
  });

  test('[R391] [M95] an abort shows its reason above the results', async () => {
    await open();
    btn('res-start').click();
    processMachineState('<Alarm|MPos:-100,0,0|FS:0,0>');
    expect(text('res-stopped')).toBe('Resonance test stopped: alarm');
  });
});
