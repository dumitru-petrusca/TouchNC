import '../ui/ui';
import * as http from '../http/http';
import * as m from './machine';
import {LATHE, MILL, processMachineState, processSettingRead} from './machine';
import {currentModal} from './modal';
import {machineSettings} from '../config/machinesettings';
import {messages} from '../messages/messages';
import {Firmware} from '../dialog/connectdlg';
import {State} from '../events/eventbus';

// jsdom doesn't provide structuredClone, which processMachineState uses.
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const label = (id: string) => document.getElementById(id)!.innerHTML;
const flush = () => new Promise(r => setTimeout(r, 0));

let sent: string[];
let cmdSpy: jest.SpyInstance;
let statusSpy: jest.SpyInstance;

beforeEach(() => {
  sent = [];
  cmdSpy = jest.spyOn(http, 'sendCommand').mockImplementation(async cmd => { sent.push(cmd); });
  statusSpy = jest.spyOn(http, 'sendCommandAndGetStatus').mockImplementation(async cmd => { sent.push(cmd); });
  document.body.innerHTML = ['feed-ovr', 'spindle-ovr', 'time-of-day', 'runtime', 'active-state', 'line',
    'lathe-rpm', 'wpos-x', 'wpos-y', 'wpos-z', 'mpos-x', 'mpos-y', 'mpos-z']
      .map(id => `<div id="${id}"></div>`).join('');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  currentModal.units = 'G21';
  // Return to a quiet Idle state so nothing leaks between tests.
  processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|FS:0,0|Ov:100,100,100>');
  document.body.innerHTML = '';
});

describe('axis positions', () => {
  test('getAxisPosition / getAxisMachinePosition read wpos and mpos case-insensitively', () => {
    processMachineState('<Idle|MPos:10,20,30|WCO:1,2,3>');
    expect(m.getAxisPosition('X')).toBe(9);
    expect(m.getAxisPosition('z')).toBe(27);
    expect(m.getAxisMachinePosition('Y')).toBe(20);
    expect(m.getAxisMachinePosition('z')).toBe(30);
  });

  test('unknown axis throws', () => {
    expect(() => m.getAxisPosition('q')).toThrow('No such axis q');
    expect(() => m.getAxisMachinePosition('Q')).toThrow('No such axis q');
  });

  test('wposToXYZ builds a Coordinate from the work position', () => {
    const s = new State();
    s.wpos = [1, 2, 3];
    const c = m.wposToXYZ(s);
    expect([c.x, c.y, c.z]).toEqual([1, 2, 3]);
    const c2 = new m.Coordinate2(4, 5);
    expect([c2.x, c2.y]).toEqual([4, 5]);
  });
});

describe('commands', () => {
  test('setAxisPosition / gotoAxisPosition / lockAxis', () => {
    m.setAxisPosition('X', 12.5);
    m.gotoAxisPosition('Y', -3);
    const btn = document.createElement('button');
    btn.value = 'Z';
    const span = document.createElement('span');
    btn.appendChild(span);
    document.body.appendChild(btn);
    span.addEventListener('click', e => m.lockAxis(e));
    span.click();
    expect(sent).toEqual(['G10 L20 P0 X12.5', 'G90 G0 Y-3', '$TLZ']);
  });

  test('pauseGCode / resumeGCode send feed hold and resume', () => {
    m.pauseGCode();
    m.resumeGCode();
    expect(sent).toEqual([http.FEED_HOLD_CMD, http.FEED_RESUME_CMD]);
    expect(sent).toEqual(['!', '~']);
  });

  test('homeAll and requestModes', () => {
    m.homeAll();
    m.requestModes();
    expect(sent).toEqual([http.HOME_CMD, http.GET_PARSER_STATE_CMD]);
  });

  test('restart asks for confirmation and sends [ESP444]RESTART only on Yes', () => {
    const req = jest.spyOn(http, 'sendHttpRequest').mockResolvedValue('');
    m.restart();
    let buttons = Array.from(document.querySelectorAll('button'));
    buttons.find(b => b.textContent?.includes('No'))!.click();
    expect(req).not.toHaveBeenCalled();

    m.restart();
    buttons = Array.from(document.querySelectorAll('button'));
    buttons.find(b => b.textContent?.includes('Yes'))!.click();
    expect(req).toHaveBeenCalledWith('/command?plain=' + encodeURIComponent('[ESP444]RESTART'));
  });

  test('reset sends Ctrl-X and then $G after the controller reset', async () => {
    m.reset();
    await flush();
    expect(sent).toEqual([http.RESET_CMD]);
    m.onControllerReset();
    await flush();
    expect(sent).toEqual([http.RESET_CMD, http.GET_PARSER_STATE_CMD]);
  });
});

describe('unlock guards', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(messages, 'warning').mockImplementation(() => {});
  });

  test.each([
    ['F', 'Fault pin'],
    ['R', 'Reset pin'],
  ])('refuses while pin %s is active', async (pin, msg) => {
    processMachineState(`<Alarm|MPos:0,0,0|Pn:${pin}>`);
    await m.unlock();
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(msg));
  });

  test('ignores a second unlock while one is in flight', async () => {
    jest.useFakeTimers();
    processMachineState('<Idle|MPos:0,0,0>');
    const p1 = m.unlock();
    await m.unlock();
    await jest.advanceTimersByTimeAsync(350);
    await p1;
    expect(sent).toEqual([http.UNLOCK_CMD]);
    // after completion a new unlock is accepted again
    const p2 = m.unlock();
    await jest.advanceTimersByTimeAsync(350);
    await p2;
    expect(sent).toEqual([http.UNLOCK_CMD, http.UNLOCK_CMD]);
  });

  test('swallows a failing command and clears the in-flight flag', async () => {
    jest.useFakeTimers();
    statusSpy.mockRejectedValueOnce(new Error('offline'));
    processMachineState('<Idle|MPos:0,0,0>');
    await m.unlock();
    const p = m.unlock();
    await jest.advanceTimersByTimeAsync(350);
    await p;
    expect(statusSpy).toHaveBeenCalledTimes(2);
  });
});

describe('machine bounding box settings', () => {
  test('askMachineBbox asks each setting once and stores the results', async () => {
    const values: Record<string, string> = {
      '$/axes/x/homing/mpos_mm': '-5',
      '$/axes/x/homing/positive_direction': 'true',
      '$/axes/x/max_travel_mm': '300',
      '$/axes/y/homing/mpos_mm': '7.5',
      '$/axes/y/homing/positive_direction': 'false',
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const req = jest.spyOn(http, 'sendHttpRequest').mockImplementation(async url => {
      const name = decodeURIComponent(url.replace('/command?plain=', ''));
      if (!(name in values)) {
        throw 'no such setting';
      }
      return `${name}=${values[name]}`;
    });
    m.askMachineBbox();
    m.askMachineBbox();
    await flush();
    expect(req).toHaveBeenCalledTimes(6);
    expect(req.mock.calls.map(c => decodeURIComponent(c[0]))).toEqual([
      '/command?plain=$/axes/x/homing/mpos_mm',
      '/command?plain=$/axes/x/homing/positive_direction',
      '/command?plain=$/axes/x/max_travel_mm',
      '/command?plain=$/axes/y/homing/mpos_mm',
      '/command?plain=$/axes/y/homing/positive_direction',
      '/command?plain=$/axes/y/max_travel_mm',
    ]);
    expect(m.machineBboxAsked).toBe(true);
    expect(m.xHomePos).toBe(-5);
    expect(m.xHomeDir).toBe(1);
    expect(m.xMaxTravel).toBe(300);
    expect(m.yHomePos).toBe(7.5);
    expect(m.yHomeDir).toBe(-1);
    expect(m.yMaxTravel).toBe(Infinity);
    expect(log).toHaveBeenCalledWith('Error no such setting');
  });

  test('processSettingRead parses values and ignores malformed / unknown input', () => {
    processSettingRead('$/axes/y/max_travel_mm=450.5');
    expect(m.yMaxTravel).toBe(450.5);
    processSettingRead('$/axes/x/homing/positive_direction=false');
    expect(m.xHomeDir).toBe(-1);
    processSettingRead('$/axes/y/homing/positive_direction=true');
    expect(m.yHomeDir).toBe(1);
    processSettingRead('$/axes/x/max_travel_mm');      // no value
    processSettingRead('$/axes/x/max_travel_mm=');     // empty value
    processSettingRead('$/axes/z/max_travel_mm=99');   // unknown
    processSettingRead('error:3');
    expect(m.xMaxTravel).toBe(300);
    expect(m.yMaxTravel).toBe(450.5);
  });
});

describe('processMachineState fields', () => {
  test('Door and Hold set the name and message', () => {
    processMachineState('<Door:1|MPos:0,0,0>');
    expect(m.currentState.name).toBe('Door1');
    expect(m.currentState.message).toBe('Door:1');
    processMachineState('<Door:0|MPos:0,0,0>');
    expect(m.currentState.name).toBe('Door0');
    processMachineState('<Hold:0|MPos:0,0,0>');
    expect(m.currentState.name).toBe('Hold');
    expect(m.currentState.message).toBe('Hold:0');
    processMachineState('<Hold:1|MPos:0,0,0>');
    expect(m.currentState.message).toBe('Hold:1');
  });

  test.each(['Jog', 'Home', 'Check', 'Sleep', 'Alarm'])('state %s', name => {
    processMachineState(`<${name}|MPos:0,0,0>`);
    expect(m.currentState.name).toBe(name);
    expect(label('active-state')).toBe(name);
  });

  test('Idle is shown as Manual', () => {
    processMachineState('<Alarm|MPos:0,0,0>');
    processMachineState('<Idle|MPos:0,0,0>');
    expect(label('active-state')).toBe('Manual');
  });

  test('Ln sets the line number label', () => {
    processMachineState('<Run|MPos:0,0,0|Ln:42>');
    expect(m.currentState.lineNumber).toBe(42);
    expect(label('line')).toBe('42');
  });

  test('WPos derives MPos from WCO and updates position labels', () => {
    processMachineState('<Idle|WPos:1,2,3|WCO:10,20,30>');
    expect(m.currentState.wpos).toEqual([1, 2, 3]);
    expect(m.currentState.mpos).toEqual([11, 22, 33]);
    expect(label('wpos-x')).toBe('1.00');
    expect(label('mpos-z')).toBe('33.00');
  });

  test('WPos with fewer WCO components treats missing offsets as 0', () => {
    processMachineState('<Idle|WPos:1,2,3,4|WCO:10,20,30>');
    expect(m.currentState.mpos).toEqual([11, 22, 33, 4]);
    processMachineState('<Idle|MPos:1,2,3,4|WCO:1,1,1>');
    expect(m.currentState.wpos).toEqual([0, 1, 2, 4]);
  });

  test('FS and Ov update state and the override labels (mm)', () => {
    processMachineState('<Run|MPos:0,0,0|FS:1234.5,12000|Ov:120,50,80>');
    expect(m.currentState.feedRate).toBe(1234.5);
    expect(m.currentState.spindleSpeed).toBe(12000);
    expect(m.currentState.ovr).toEqual(expect.objectContaining({feed: 120, rapid: 50, spindle: 80}));
    expect(label('feed-ovr')).toBe('F 1235 \u00b7 120%');
    expect(label('spindle-ovr')).toBe('S 12000 \u00b7 80%');
  });

  test('feed override label in inches', () => {
    currentModal.units = 'G20';
    processMachineState('<Run|MPos:0,0,0|FS:254,1000|Ov:90,100,100>');
    expect(label('feed-ovr')).toBe('F 10.0 \u00b7 90%');
  });

  test('Run label shows feed, speed and spindle direction (mm and inch)', () => {
    processMachineState('<Run|MPos:0,0,0|FS:120,9000|A:S>');
    expect(label('active-state')).toBe('120 mm/min 9000 CW');
    processMachineState('<Run|MPos:0,0,0|FS:120,9000|A:C>');
    expect(label('active-state')).toBe('120 mm/min 9000 CCW');
    currentModal.units = 'G20';
    processMachineState('<Run|MPos:0,0,0|FS:254,9000|A:>');
    expect(label('active-state')).toBe('10.00 in/min 9000 Off');
  });

  test('A: accessory field', () => {
    processMachineState('<Idle|MPos:0,0,0|A:SFM>');
    expect(m.currentState.spindleDirection).toBe('M3');
    expect(m.currentState.flood).toBe(true);
    expect(m.currentState.mist).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|A:C>');
    expect(m.currentState.spindleDirection).toBe('M4');
    processMachineState('<Idle|MPos:0,0,0|A:>');
    expect(m.currentState.spindleDirection).toBe('M5');
  });

  // A: lists everything that is on: turning coolant off (A:SF -> A:S) must be reflected.
  test('A: field clears flood/mist that are no longer reported', () => {
    processMachineState('<Idle|MPos:0,0,0|A:SFM>');
    processMachineState('<Idle|MPos:0,0,0|A:S>');
    expect(m.currentState.flood).toBe(false);
    expect(m.currentState.mist).toBe(false);
  });

  // FluidNC (Report.cpp) sends A: together with Ov: and omits it when spindle and coolant are all off.
  test('Ov: report without A: means spindle and coolant are off', () => {
    processMachineState('<Idle|MPos:0,0,0|Ov:100,100,100|A:SF>');
    processMachineState('<Idle|MPos:0,0,0|Ov:100,100,100>');
    expect(m.currentState.spindleDirection).toBe('M5');
    expect(m.currentState.flood).toBe(false);
  });

  test('SD: sets percent and name, and turns Idle into Run', () => {
    processMachineState('<Idle|MPos:0,0,0|SD:45.5,/sd/job.nc>');
    expect(m.currentState.sdPercent).toBe(45.5);
    expect(m.currentState.sdName).toBe('/sd/job.nc');
    expect(m.currentState.name).toBe('Run');
    processMachineState('<Hold:0|MPos:0,0,0|SD:50,/sd/job.nc>');
    expect(m.currentState.name).toBe('Hold');
  });

  test('Pn and MPG fields', () => {
    processMachineState('<Idle|MPos:0,0,0|Pn:XYP|MPG:3>');
    expect(m.currentState.pins).toBe('XYP');
    expect(m.currentState.mpgs).toBe(3);
  });

  test('unknown fields are ignored', () => {
    processMachineState('<Idle|MPos:1,2,3|Bf:15,128|Foo:bar>');
    expect(m.currentState.mpos).toEqual([1, 2, 3]);
  });

  test('time of day and runtime labels', () => {
    jest.useFakeTimers();
    const t0 = new Date(2024, 0, 1, 9, 5, 0).getTime();
    jest.setSystemTime(t0);
    processMachineState('<Idle|MPos:0,0,0>');
    expect(label('time-of-day')).toBe('9:05');
    jest.setSystemTime(t0 + 1000);
    processMachineState('<Run|MPos:0,0,0>');   // previous state Idle: start time reset
    jest.setSystemTime(t0 + 1000 + 65000);
    processMachineState('<Run|MPos:0,0,0>');
    expect(label('runtime')).toBe('1:5');
    jest.setSystemTime(t0 - 10000);           // clock went backwards
    processMachineState('<Run|MPos:0,0,0>');
    expect(label('runtime')).toBe('0:0');
  });

  test('lathe RPM label only on lathes', () => {
    processMachineState('<Idle|MPos:0,0,0|RPM:1234.4>');
    expect(m.currentState.lathe_rpm).toBe(1234.4);
    expect(label('lathe-rpm')).toBe('');
    m.setMachineProperties({machine: LATHE, axes: 3} as Firmware);
    try {
      expect(m.machine).toBe(LATHE);
      processMachineState('<Idle|MPos:0,0,0|RPM:800.2>');
      expect(label('lathe-rpm')).toBe('800 rpm');
    } finally {
      m.setMachineProperties({machine: MILL, axes: 3} as Firmware);
    }
    expect(m.axisNames).toEqual(['x', 'y', 'z']);
  });
});

describe('MPG lock buttons and enabled state', () => {
  beforeEach(() => {
    document.body.innerHTML += `
      <button id="units"></button>
      <div id="axis-position"><input id="ax-in"><button id="lock-x"></button><button id="lock-y"></button><button id="lock-z"></button></div>
      <div id="ovr-feed"><button id="feed-plus"></button></div>`;
    machineSettings.settings = machineSettings.parseSettings(
        'axes:\n  x:\n    mpg:\n      a_pin: gpio.32\n  y:\n    mpg:\n      a_pin: gpio.33\n');
  });
  afterEach(() => {
    machineSettings.settings = undefined;
  });

  test('shows No MPG / Unlocked / Locked and disables while running', () => {
    const btn = (a: string) => document.getElementById(`lock-${a}`) as HTMLButtonElement;
    processMachineState('<Idle|MPos:0,0,0|MPG:1>');
    expect(btn('x').textContent).toContain('Unlocked');
    expect(btn('y').textContent).toContain('Locked');
    expect(btn('y').textContent).not.toContain('Unlocked');
    expect(btn('z').textContent).toBe('No MPG');
    expect(btn('x').disabled).toBe(false);
    expect(btn('y').disabled).toBe(false);
    expect(btn('z').disabled).toBe(true);

    processMachineState('<Idle|MPos:0,0,0|MPG:2>');
    expect(btn('x').textContent).not.toContain('Unlocked');
    expect(btn('y').textContent).toContain('Unlocked');

    processMachineState('<Run|MPos:0,0,0|MPG:2>');
    expect(btn('x').disabled).toBe(true);
    expect(btn('y').disabled).toBe(true);
    expect((document.getElementById('ax-in') as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById('feed-plus') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('units') as HTMLButtonElement).disabled).toBe(true);

    processMachineState('<Idle|MPos:0,0,0|MPG:2>');
    expect(btn('y').disabled).toBe(false);
    expect((document.getElementById('ax-in') as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById('feed-plus') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('units') as HTMLButtonElement).disabled).toBe(false);
  });
});
