import '../ui/ui';
import * as http from '../http/http';
import * as connection from '../http/connection';
import * as m from './machine';
import {LATHE, MILL, processMachineState, processSettingRead} from './machine';
import {currentModal} from './modal';
import {messages} from '../messages/messages';
import {Firmware} from '../http/firmware';
import {State, StatusReportEvent, statusReportChannel} from '../events/eventbus';
import {closeModal, getActiveModal} from '../dialog/modaldlg';

// jsdom doesn't provide structuredClone, which processMachineState uses.
(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const flush = () => new Promise(r => setTimeout(r, 0));

let sent: string[];
let cmdSpy: jest.SpyInstance;
let statusSpy: jest.SpyInstance;

beforeEach(() => {
  sent = [];
  cmdSpy = jest.spyOn(http, 'sendCommand').mockImplementation(async cmd => { sent.push(cmd); });
  statusSpy = jest.spyOn(http, 'sendCommandAndGetStatus').mockImplementation(async cmd => { sent.push(cmd); });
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
    expect(sent).toEqual(['G10 L20 P1 X12.5', 'G90 G0 Y-3', '$TLZ']);
  });

  test('[E232] [R272] work zeros write G54, selecting it first while another work offset is active', () => {
    expect(currentModal.wcs).toBe('G54');
    m.setWorkPosition('X0 Y-10.01');
    expect(sent).toEqual(['G10 L20 P1 X0 Y-10.01']);
    sent.length = 0;
    for (const wcs of ['G55', 'G56', 'G59'] as const) {
      currentModal.wcs = wcs;
      try {
        m.setAxisPosition('Z', 0);
        expect(sent).toEqual(['G54', 'G10 L20 P1 Z0']);
      } finally {
        currentModal.wcs = 'G54';
        sent.length = 0;
      }
    }
  });

  test('[E283] [E284] [R300] [M75] Mill Z zeros run the TLO hook (after G54, before G10 L20) and block non-reference tools without sending', async () => {
    const errSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    try {
      m.setWorkZZeroHook(opts => opts?.allowNonReference ? {tloCommand: 'G43.1 Z-20'} : {tloCommand: 'G43.1 Z0'});

      // Mill Z zero sends G43.1 before G10 L20
      await m.setWorkPosition('Z0');
      expect(sent).toEqual(['G43.1 Z0', 'G10 L20 P1 Z0']);

      // allowNonReference option is forwarded to the hook (tool-length measurement on Tools page)
      sent.length = 0;
      await m.setWorkPosition('Z15', {allowNonReference: true});
      expect(sent).toEqual(['G43.1 Z-20', 'G10 L20 P1 Z15']);

      // With another WCS active, order is G54 -> G43.1 -> G10 L20
      sent.length = 0;
      currentModal.wcs = 'G55';
      await m.setWorkPosition('X20 Y30 Z30');
      expect(sent).toEqual(['G54', 'G43.1 Z0', 'G10 L20 P1 X20 Y30 Z30']);
      currentModal.wcs = 'G54';

      // X/Y-only zero sends no G43.1
      sent.length = 0;
      await m.setWorkPosition('X0 Y-10.01');
      expect(sent).toEqual(['G10 L20 P1 X0 Y-10.01']);

      // Lathe Z zero ignores the Mill TLO hook
      sent.length = 0;
      m.setMachineProperties({machine: LATHE, axes: 3} as Firmware);
      await m.setWorkPosition('Z0');
      expect(sent).toEqual(['G10 L20 P1 Z0']);
      m.setMachineProperties({machine: MILL, axes: 3} as Firmware);

      // Blocked Z zero logs error, opens AlertDialog, rejects, and sends NOTHING (not even G54)
      sent.length = 0;
      currentModal.wcs = 'G55';
      const blockMsg = 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.';
      m.setWorkZZeroHook(() => ({block: blockMsg}));
      await expect(m.setWorkPosition('Z0')).rejects.toBe(blockMsg);
      expect(sent).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(blockMsg);
      expect(document.body.textContent).toContain('Cannot zero Z');
      expect(document.body.textContent).toContain(blockMsg);

      // setAxisPosition('Z', 0) swallows the rejection cleanly and sends nothing
      while (getActiveModal() != null) closeModal();
      m.setAxisPosition('Z', 0);
      await flush();
      expect(sent).toEqual([]);
      expect(document.body.textContent).toContain(blockMsg);
    } finally {
      while (getActiveModal() != null) closeModal();
      currentModal.wcs = 'G54';
      m.setMachineProperties({machine: MILL, axes: 3} as Firmware);
      m.setWorkZZeroHook(undefined);
    }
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

  test('[R266] [R15] an open restart confirmation cannot issue a command after disconnect', () => {
    const req = jest.spyOn(http, 'sendHttpRequest').mockResolvedValue('');
    m.restart();
    jest.spyOn(connection, 'isOffline').mockReturnValue(true);
    Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Yes'))!.click();
    expect(req).not.toHaveBeenCalled();
  });

  test('[R15] restart asks for confirmation and sends [ESP444]RESTART only on Yes', () => {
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
    expect(m.machineLimits.x.homePos).toBe(-5);
    expect(m.machineLimits.x.homeDir).toBe(1);
    expect(m.machineLimits.x.maxTravel).toBe(300);
    expect(m.machineLimits.y.homePos).toBe(7.5);
    expect(m.machineLimits.y.homeDir).toBe(-1);
    expect(m.machineLimits.y.maxTravel).toBe(Infinity);
    // X homes to +: its travel ends at the home position
    expect(m.machineLimits.x.range()).toEqual({min: -305, max: -5});
    expect(m.machineLimits.y.range()).toBeUndefined();  // max travel unknown
    expect(log).toHaveBeenCalledWith('Error no such setting');
  });

  test('processSettingRead parses values and ignores malformed / unknown input', () => {
    processSettingRead('$/axes/y/max_travel_mm=450.5');
    expect(m.machineLimits.y.maxTravel).toBe(450.5);
    processSettingRead('$/axes/x/homing/positive_direction=false');
    expect(m.machineLimits.x.homeDir).toBe(-1);
    processSettingRead('$/axes/y/homing/positive_direction=true');
    expect(m.machineLimits.y.homeDir).toBe(1);
    processSettingRead('$/axes/x/max_travel_mm');      // no value
    processSettingRead('$/axes/x/max_travel_mm=');     // empty value
    processSettingRead('$/axes/q/max_travel_mm=99');   // unknown axis
    processSettingRead('$/axes/x/steps_per_mm=80');    // not a limit
    processSettingRead('error:3');
    expect(m.machineLimits.x.maxTravel).toBe(300);
    expect(m.machineLimits.y.maxTravel).toBe(450.5);
    expect(m.machineLimits.q).toBeUndefined();
  });

  test('every axis has its own limits', () => {
    processSettingRead('$/axes/z/max_travel_mm=99');
    processSettingRead('$/axes/z/homing/mpos_mm=0');
    processSettingRead('$/axes/z/homing/positive_direction=true');
    expect(m.machineLimits.z.range()).toEqual({min: -99, max: 0});
    processSettingRead('$/axes/z/homing/positive_direction=false');  // homes to -: travel starts at home
    expect(m.machineLimits.z.range()).toEqual({min: 0, max: 99});
    expect(m.machineLimits.x.maxTravel).toBe(300);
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
  });

  test('Ln sets the line number', () => {
    processMachineState('<Run|MPos:0,0,0|Ln:42>');
    expect(m.currentState.lineNumber).toBe(42);
  });

  test('WPos derives MPos from WCO', () => {
    processMachineState('<Idle|WPos:1,2,3|WCO:10,20,30>');
    expect(m.currentState.wpos).toEqual([1, 2, 3]);
    expect(m.currentState.mpos).toEqual([11, 22, 33]);
  });

  test('WPos with fewer WCO components treats missing offsets as 0', () => {
    processMachineState('<Idle|WPos:1,2,3,4|WCO:10,20,30>');
    expect(m.currentState.mpos).toEqual([11, 22, 33, 4]);
    processMachineState('<Idle|MPos:1,2,3,4|WCO:1,1,1>');
    expect(m.currentState.wpos).toEqual([0, 1, 2, 4]);
  });

  test('FS and Ov update the feed, speed and overrides', () => {
    processMachineState('<Run|MPos:0,0,0|FS:1234.5,12000|Ov:120,50,80>');
    expect(m.currentState.feedRate).toBe(1234.5);
    expect(m.currentState.spindleSpeed).toBe(12000);
    expect(m.currentState.ovr).toEqual(expect.objectContaining({feed: 120, rapid: 50, spindle: 80}));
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

  test('[R17] SD: sets percent and name, turns Idle into Run, and clears when absent', () => {
    processMachineState('<Idle|MPos:0,0,0|SD:45.5,/sd/job.nc>');
    expect(m.currentState.sdPercent).toBe(45.5);
    expect(m.currentState.sdName).toBe('/sd/job.nc');
    expect(m.currentState.name).toBe('Run');
    processMachineState('<Hold:0|MPos:0,0,0|SD:50,/sd/job.nc>');
    expect(m.currentState.name).toBe('Hold');
    processMachineState('<Idle|MPos:0,0,0>');
    expect(m.currentState.sdPercent).toBe(0);
    expect(m.currentState.sdName).toBe('');
    processMachineState('<Run|MPos:10,0,0>');
    expect(m.currentState.name).toBe('Run');
    expect(m.currentState.sdPercent).toBe(0);
    expect(m.currentState.sdName).toBe('');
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

  test('RPM sets the lathe spindle speed; setMachineProperties sets the machine type and axes', () => {
    processMachineState('<Idle|MPos:0,0,0|RPM:1234.4>');
    expect(m.currentState.lathe_rpm).toBe(1234.4);
    m.setMachineProperties({machine: LATHE, axes: 3} as Firmware);
    try {
      expect(m.machine).toBe(LATHE);
    } finally {
      m.setMachineProperties({machine: MILL, axes: 3} as Firmware);
    }
    expect(m.axisNames).toEqual(['x', 'y', 'z']);
  });
});

describe('publishing the state', () => {
  test('statusReportChannel gets every report, after currentState is updated', () => {
    const seen: any[] = [];
    const listener = (e: StatusReportEvent) => seen.push([e, m.currentState.wpos[0]]);
    statusReportChannel.register(listener);
    try {
      processMachineState('<Idle|MPos:5,0,0|WCO:0,0,0>');
      processMachineState('<Idle|MPos:5,0,0|WCO:0,0,0>');  // nothing changed: still sent
      expect(seen).toHaveLength(2);
      expect(seen[0][0].state.wpos[0]).toBe(5);
      expect(seen[1][0].state).toBe(m.currentState);
      expect(seen[1][0].previous).toBe(seen[0][0].state);  // the state it replaced
      expect(seen[0][1]).toBe(5);  // currentState was already the new state
    } finally {
      statusReportChannel.unregister(listener);
    }
  });

  test('the event tells which parts changed since the previous report', () => {
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0|Pn:|SD:0,>');
    processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0>');
    const counts = {position: 0, state: 0, progress: 0, pins: 0};
    const listener = (e: StatusReportEvent) => {
      counts.position += +e.positionChanged();
      counts.state += +e.nameChanged();
      counts.progress += +e.progressChanged();
      counts.pins += +e.pinsChanged();
    };
    statusReportChannel.register(listener);
    try {
      processMachineState('<Idle|MPos:0,0,0|WCO:0,0,0>');
      expect(counts).toEqual({position: 0, state: 0, progress: 0, pins: 0});
      processMachineState('<Idle|MPos:1,0,0|WCO:0,0,0>');
      expect(counts).toEqual({position: 1, state: 0, progress: 0, pins: 0});
      processMachineState('<Alarm|MPos:1,0,0|WCO:0,0,0|Pn:X>');
      expect(counts).toEqual({position: 1, state: 1, progress: 0, pins: 1});
      processMachineState('<Idle|MPos:1,0,0|WCO:0,0,0|SD:12,/a.nc>');
      expect(counts).toEqual({position: 1, state: 2, progress: 1, pins: 2});
      processMachineState('<Idle|MPos:1,0,0|WCO:1,0,0|SD:12,/a.nc>');  // a new work offset moves wpos
      expect(counts).toEqual({position: 2, state: 2, progress: 1, pins: 2});
    } finally {
      statusReportChannel.unregister(listener);
    }
  });

  test('runningOrHeld: Run and Hold', () => {
    const state = (name: string) => Object.assign(new State(), {name});
    expect(['Run', 'Hold'].map(n => m.runningOrHeld(state(n)))).toEqual([true, true]);
    expect(['Idle', 'Jog', 'Home', 'Alarm', 'Door0', 'Door1', 'Check', 'Sleep', ''].some(n => m.runningOrHeld(state(n)))).toBe(false);
  });
});
