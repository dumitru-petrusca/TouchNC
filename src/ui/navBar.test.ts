import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('')),
}));
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
  openCalculator: jest.fn(),
}));
// the run button is tested with program.ts: a stand-in
jest.mock('./program', () => ({
  canStopProgram: jest.fn(() => false),
  stopProgram: jest.fn(),
  runButton: jest.fn(() => {
    const b = document.createElement('button');
    b.id = 'btn-start';
    b.title = 'Run, Pause or Resume the Program';
    return b;
  }),
}));
jest.mock('../fs/fsdialog', () => ({FSDialog: jest.fn()}));
jest.mock('../dialog/statusdlg', () => ({StatusDialog: jest.fn()}));
jest.mock('../dialog/pinsdlg', () => ({PinsDialog: jest.fn()}));
jest.mock('../dialog/flightLogDlg', () => ({FlightLogDialog: jest.fn()}));
jest.mock('../dialog/toolPickerDlg', () => ({ToolPickerDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));
jest.mock('../dialog/resonanceDlg', () => ({openResonanceTest: jest.fn()}));

import {sendCommand, sendCommandAndGetStatus, sendHttpRequest} from '../http/http';
import {openCalculator} from './numpad';
import {canStopProgram, stopProgram} from './program';
import {FSDialog} from '../fs/fsdialog';
import {FSType} from '../fs/fs';
import {StatusDialog} from '../dialog/statusdlg';
import {PinsDialog} from '../dialog/pinsdlg';
import {FlightLogDialog} from '../dialog/flightLogDlg';
import {ToolPickerDialog} from '../dialog/toolPickerDlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {openResonanceTest} from '../dialog/resonanceDlg';
import {navBar, navMenuItems, stateText} from './navBar';
import {createMainMenu} from './tabs';
import {clearDisplayUnitsOverride, currentModal, processModal} from '../machine/modal';
import {processMachineState, setMachineProperties} from '../machine/machine';
import {clearTool, processTools, setToolParams} from '../machine/tools';
import {setProgramRunning} from './ui';
import {State} from '../events/eventbus';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';
import {firmware} from '../http/firmware';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sentWithStatus = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const sentPlain = () => (sendCommand as jest.Mock).mock.calls.map(c => c[0]);
const byId = (id: string) => document.getElementById(id) as HTMLElement;

const MODAL = '[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]';

describe('nav bar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    processModal(MODAL);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });

  afterEach(() => {
    setProgramRunning(false);
    document.body.innerHTML = '';
  });

  describe('controls (mill options)', () => {
    beforeEach(() => {
      document.body.append(createMainMenu(navMenuItems()), navBar({stateUnlocksAlarm: true}));
    });

    const menuItem = (text: string) => byId(text);
    const toggleMenu = () => document.querySelector<HTMLButtonElement>('.logoTile')!.click();

    test('[R32] [P1] [R20] has the sidebar menu with all items and the status/mode buttons, but no work offset selector', () => {
      expect(byId('dropdown-menu-button')).toBeNull();
      expect(document.querySelector('.navRow')!.children).toHaveLength(8);
      for (const t of ['Stop program', 'Calculator', 'Status', 'Pins', 'Flight Log', 'Files', 'Homing', 'Restart']) {
        expect(menuItem(t)).not.toBeNull();
      }
      expect(byId('dropdownmenu-content').querySelectorAll('[role=menuitem]')).toHaveLength(11);
      expect(byId('tool').textContent).toBe('T0');
      expect(document.getElementById('plane')).toBeNull();  // [R19] no plane label
      expect(byId('units').textContent).toBe('mm');
      expect(byId('wpos-label')).toBeNull();  // TouchNC uses only G54 ([D18])
      expect(byId('active-state').textContent).toBe('Manual');  // Idle
      expect(byId('active-state').title).toBe('Machine state (tap to unlock an alarm)');
      expect(byId('distance').textContent).toBe('ABS');
      expect(byId('spindle').textContent).toContain('Spindle');
      expect(byId('coolant').textContent).toContain('Coolant');
      expect(byId('btn-start').title).toBe('Run, Pause or Resume the Program');
      expect(byId('fullscreen').title).toBe('Toggle Fullscreen');
    });

    test('[E390] [R370] [U8] rows are grouped Machine / Files & tools / Diagnostics / System with icons and the old element IDs', () => {
      toggleMenu();
      const menu = byId('dropdownmenu-content');
      expect(menu.getAttribute('role')).toBe('menu');
      const groups = Array.from(menu.querySelectorAll('[role=group]'));
      const layout = groups.map(g => ({
        header: g.querySelector('.menuGroupHeader')!.textContent,
        rows: Array.from(g.querySelectorAll('[role=menuitem]')).map(r => `${r.id}=${r.textContent}`),
      }));
      expect(layout).toEqual([
        {header: 'Machine', rows: ['Homing=Home all', 'Stop program=Stop program']},
        {header: 'Files & tools', rows: ['Files=Files', 'Calculator=Calculator']},
        {header: 'Diagnostics', rows: ['Status=Status', 'Pins=Pins', 'Flight Log=Flight Log', 'Resonance test=Resonance test', 'Sim panel=Sim panel']},
        // Sleep computer only in the Electron app ([R401]); Restart FluidNC always last
        {header: 'System', rows: ['Sleep computer=Sleep computer', 'Restart=Restart FluidNC']},
      ]);
      for (const g of groups) {
        const header = g.querySelector('.menuGroupHeader') as HTMLElement;
        expect(g.getAttribute('aria-labelledby')).toBe(header.id);
        expect(header.tabIndex).toBe(-1);  // headers are not focusable
        expect(header.getAttribute('role')).toBe('presentation');
      }
      for (const row of Array.from(menu.querySelectorAll('[role=menuitem]'))) {
        expect(row.querySelector('svg')).not.toBeNull();
      }
      expect(menuItem('Stop program').classList.contains('menuItemDanger')).toBe(true);
      expect(menuItem('Restart').classList.contains('menuItemDanger')).toBe(true);
    });

    test('[E391] [R371] disabled rows say why: offline, nothing to stop, locked while running', () => {
      setConnectionStatus(ConnectionStatus.DISCONNECTED);
      try {
        toggleMenu();
        for (const id of ['Homing', 'Restart', 'Files', 'Status', 'Pins', 'Stop program']) {
          expect(menuItem(id).title).toBe('Not connected to FluidNC');
        }
        expect(menuItem('Calculator').hasAttribute('title')).toBe(false);
        setConnectionStatus(ConnectionStatus.CONNECTED);
        expect(menuItem('Stop program').title).toBe('No program running');
        expect(menuItem('Stop program').style.display).toBe('');  // stays in place, disabled
        expect(menuItem('Homing').hasAttribute('title')).toBe(false);
        toggleMenu();
        setProgramRunning(true);
        (canStopProgram as jest.Mock).mockReturnValue(true);
        toggleMenu();
        expect(menuItem('Homing').title).toBe('Locked while a program runs');
        expect(menuItem('Stop program').hasAttribute('title')).toBe(false);
      } finally {
        setConnectionStatus(ConnectionStatus.CONNECTED);
        (canStopProgram as jest.Mock).mockReturnValue(false);
      }
    });

    test('[R383] [U112] Resonance test is in the Diagnostics group on a Mill, enabled only while Idle with motion allowed', () => {
      setConnectionStatus(ConnectionStatus.CONNECTED);
      toggleMenu();
      const item = menuItem('Resonance test') as HTMLButtonElement;
      expect(item.style.display).toBe('');
      expect(item.disabled).toBe(false);
      expect(item.hasAttribute('title')).toBe(false);
      item.click();
      expect(openResonanceTest).toHaveBeenCalledTimes(1);
      toggleMenu();
      processMachineState('<Jog|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      expect(item.disabled).toBe(true);
      expect(item.title).toBe('Machine must be Idle');
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      expect(item.title).toBe('Machine is in alarm. Unlock first.');
      item.click();
      expect(openResonanceTest).toHaveBeenCalledTimes(1);
      setConnectionStatus(ConnectionStatus.DISCONNECTED);
      expect(item.title).toBe('Not connected to FluidNC');
      setConnectionStatus(ConnectionStatus.CONNECTED);
      processMachineState('<Run|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      setProgramRunning(true);
      toggleMenu();
      toggleMenu();
      expect(item.title).toBe('Locked while a program runs');
    });

    test('[R383] Resonance test is hidden on a Lathe', () => {
      setMachineProperties({machine: 'LATHE', axes: 3} as any);
      try {
        toggleMenu();
        expect(menuItem('Resonance test').style.display).toBe('none');
      } finally {
        setMachineProperties({machine: 'MILL', axes: 3} as any);
      }
    });

    test('[R32] [U8] arrow keys move between usable rows and Escape closes back to the logo', () => {
      setConnectionStatus(ConnectionStatus.CONNECTED);
      toggleMenu();
      const menu = byId('dropdownmenu-content');
      const key = (k: string) => menu.dispatchEvent(new KeyboardEvent('keydown', {key: k, bubbles: true}));
      key('Home');
      expect(document.activeElement!.id).toBe('Homing');
      key('ArrowDown');  // Stop program is disabled: skipped
      expect(document.activeElement!.id).toBe('Files');
      key('ArrowUp');
      expect(document.activeElement!.id).toBe('Homing');
      key('ArrowUp');  // wraps to the last visible row: Restart FluidNC
      expect(document.activeElement!.id).toBe('Restart');
      key('ArrowUp');  // Sleep computer and Sim panel are hidden here
      expect(document.activeElement!.id).toBe('Resonance test');
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
      expect(menu.style.display).toBe('none');
      expect(document.activeElement).toBe(document.querySelector('.logoTile'));
    });

    test('[R32] [R220] [E287] [R301] only Calculator and Flight Log remain available offline, including when the connection drops with the menu open', () => {
      setConnectionStatus(ConnectionStatus.CONNECTED);
      (canStopProgram as jest.Mock).mockReturnValue(true);
      try {
        toggleMenu();
        setConnectionStatus(ConnectionStatus.DISCONNECTED);
        for (const action of ['Stop program', 'Status', 'Pins', 'Files', 'Homing', 'Restart']) {
          const button = menuItem(action) as HTMLButtonElement;
          expect(button.disabled).toBe(true);
          button.click();
        }
        expect(StatusDialog).not.toHaveBeenCalled();
        expect(stopProgram).not.toHaveBeenCalled();
        expect(sentWithStatus()).toEqual([]);
        expect((menuItem('Flight Log') as HTMLButtonElement).disabled).toBe(false);
        menuItem('Flight Log').click();
        expect(FlightLogDialog).toHaveBeenCalledTimes(1);
        toggleMenu();
        menuItem('Calculator').click();
        expect(openCalculator).toHaveBeenCalledTimes(1);
        toggleMenu();
        expect((menuItem('Status') as HTMLButtonElement).disabled).toBe(true);
        setConnectionStatus(ConnectionStatus.CONNECTED);
        menuItem('Status').click();
        expect(StatusDialog).toHaveBeenCalledTimes(1);
      } finally {
        setConnectionStatus(ConnectionStatus.CONNECTED);
        (canStopProgram as jest.Mock).mockReturnValue(false);
      }
    });

    test('[R31] [R32] Stop program is greyed out and inert unless a program can be stopped', () => {
      toggleMenu();
      expect(byId('dropdownmenu-content').style.display).toBe('block');
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(true);
      menuItem('Stop program').click();
      expect(stopProgram).not.toHaveBeenCalled();

      (canStopProgram as jest.Mock).mockReturnValue(true);
      processMachineState('<Run|MPos:0,0,0|FS:400,12000|A:S>');
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(false);
      menuItem('Stop program').click();
      expect(stopProgram).toHaveBeenCalledTimes(1);
      expect(byId('dropdownmenu-content').style.display).toBe('none');
      (canStopProgram as jest.Mock).mockReturnValue(false);
    });

    test('[R31] [R32] Stop program stays available while a program runs', () => {
      (canStopProgram as jest.Mock).mockReturnValue(true);
      setProgramRunning(true);
      toggleMenu();
      menuItem('Stop program').click();
      expect(stopProgram).toHaveBeenCalledTimes(1);
      (canStopProgram as jest.Mock).mockReturnValue(false);
    });

    test('[E223] [R32] [R13] menu items open their dialogs or run their commands', () => {
      toggleMenu();
      toggleMenu();
      expect(StatusDialog).not.toHaveBeenCalled();
      expect(sentWithStatus()).toEqual([]);
      toggleMenu();
      menuItem('Calculator').click();
      expect(openCalculator).toHaveBeenCalledTimes(1);
      toggleMenu();
      menuItem('Status').click();
      expect(byId('dropdownmenu-content').style.display).toBe('none');
      expect(StatusDialog).toHaveBeenCalledTimes(1);
      toggleMenu();
      menuItem('Pins').click();
      expect(PinsDialog).toHaveBeenCalledTimes(1);
      toggleMenu();
      menuItem('Flight Log').click();
      expect(FlightLogDialog).toHaveBeenCalledTimes(1);
      toggleMenu();
      menuItem('Files').click();
      expect(FSDialog).toHaveBeenCalledWith(FSType.Local);
      toggleMenu();
      menuItem('Homing').click();
      expect(sentWithStatus()).toEqual(['$H']);
    });

    test('[E424] [R401] Sleep computer shows only in the Electron app, asks, and is refused while the machine moves', async () => {
      const visible = () => menuItem('Sleep computer').style.display != 'none';
      const sleep = jest.fn(() => Promise.resolve({ok: true}));
      try {
        setConnectionStatus(ConnectionStatus.CONNECTED);
        processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
        toggleMenu();
        expect(visible()).toBe(false);  // a browser: no bridge
        toggleMenu();
        (window as any).touchncSystem = {sleep};
        toggleMenu();
        expect(visible()).toBe(true);
        menuItem('Sleep computer').click();
        const calls = (ConfirmDialog as jest.Mock).mock.calls;
        const [text, action, opts] = calls[calls.length - 1];
        expect(text).toBe('Put the computer to sleep? Touch the screen or press a key to wake it.');
        expect(opts).toEqual(expect.objectContaining({title: 'Sleep computer', confirmLabel: 'Sleep'}));
        action();
        expect(sleep).toHaveBeenCalledTimes(1);
        processMachineState('<Jog|MPos:0,0,0|FS:100,0>');
        toggleMenu();
        expect((menuItem('Sleep computer') as HTMLButtonElement).disabled).toBe(true);
        expect(menuItem('Sleep computer').title).toBe('Machine is moving');
        action();  // confirmed after the machine started moving: nothing
        expect(sleep).toHaveBeenCalledTimes(1);
      } finally {
        delete (window as any).touchncSystem;
        processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      }
    });

    test('[E330] [E331] [R330] [R32] Sim panel shows only while connected to the simulator and opens its window', () => {
      const open = jest.spyOn(window, 'open').mockImplementation(() => null);
      const visible = () => menuItem('Sim panel').style.display != 'none';
      try {
        setConnectionStatus(ConnectionStatus.CONNECTED);
        firmware.simulator = false;
        toggleMenu();
        expect(visible()).toBe(false);
        menuItem('Sim panel').click();
        expect(open).not.toHaveBeenCalled();
        toggleMenu();
        firmware.simulator = true;
        toggleMenu();
        expect(visible()).toBe(true);
        menuItem('Sim panel').click();
        expect(open).toHaveBeenCalledWith(expect.stringMatching(/\/__sim\/$/), 'touchnc-sim-panel', expect.any(String));
        toggleMenu();
        setConnectionStatus(ConnectionStatus.DISCONNECTED);  // refreshes the open menu
        expect(visible()).toBe(false);
      } finally {
        open.mockRestore();
        firmware.simulator = false;
        setConnectionStatus(ConnectionStatus.CONNECTED);
      }
    });

    test('[R15] [R32] Restart asks first, then restarts FluidNC', () => {
      toggleMenu();
      menuItem('Restart').click();
      expect(ConfirmDialog).toHaveBeenCalledTimes(1);
      const [text, action] = (ConfirmDialog as jest.Mock).mock.calls[0];
      expect(text).toContain('Restart');
      expect(sendHttpRequest).not.toHaveBeenCalled();
      action();
      expect(sendHttpRequest).toHaveBeenCalledWith('/command?plain=' + encodeURIComponent('[ESP444]RESTART'));
    });

    test('[I1] [R32] [R301] Files, Homing and Restart are locked while a program runs; Calculator, Status, Pins and Flight Log are not', () => {
      setProgramRunning(true);
      toggleMenu();
      menuItem('Files').click();
      menuItem('Homing').click();
      menuItem('Restart').click();
      expect(FSDialog).not.toHaveBeenCalled();
      expect(ConfirmDialog).not.toHaveBeenCalled();
      expect(sentWithStatus()).toEqual([]);
      menuItem('Calculator').click();
      toggleMenu();
      menuItem('Status').click();
      toggleMenu();
      menuItem('Pins').click();
      toggleMenu();
      menuItem('Flight Log').click();
      expect(openCalculator).toHaveBeenCalledTimes(1);
      expect(StatusDialog).toHaveBeenCalledTimes(1);
      expect(PinsDialog).toHaveBeenCalledTimes(1);
      expect(FlightLogDialog).toHaveBeenCalledTimes(1);
    });

    // the unlock is cleared after it settles: let it finish so the next test can unlock again
    const unlocked = async () => {
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      await new Promise(r => setTimeout(r, 350));
    };

    test('tapping the state unlocks an alarm, and does nothing otherwise', async () => {
      byId('active-state').click();
      expect(sentWithStatus()).toEqual([]);
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
      byId('active-state').click();
      expect(sentWithStatus()).toEqual(['$X']);
      await unlocked();
      expect(sentWithStatus()).toEqual(['$X']);  // no reset needed: the alarm cleared
    });

    test('the state button still works while a program runs', async () => {
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
      setProgramRunning(true);
      byId('active-state').click();
      expect(sentWithStatus()).toEqual(['$X']);
      await unlocked();
    });

    test('[R30] [R360] [M91] spindle on is refused (disabled with the reason) while E-Stop is active; spindle off and coolant stay usable', () => {
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
      currentModal.spindle = 'M5';
      currentModal.mist = 'M9';
      currentModal.flood = 'M8';
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');  // re-render with the modal state
      expect((byId('spindle') as HTMLButtonElement).disabled).toBe(true);
      expect(byId('spindle').title).toBe('E-Stop is active. Release E-Stop, then reset and unlock.');
      (byId('spindle').onclick as any)(new MouseEvent('click'));
      byId('coolant').click();
      expect(sentPlain()).toEqual(['M9']);
      currentModal.spindle = 'M3';
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:E>');
      expect((byId('spindle') as HTMLButtonElement).disabled).toBe(false);
      byId('spindle').click();
      expect(sentPlain()).toEqual(['M9', 'M5']);
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    });

    test('[R20] [R30] mode buttons toggle units, distance mode, spindle and coolant', () => {
      currentModal.units = 'G20';
      currentModal.distance = 'G91';
      currentModal.spindle = 'M3';
      currentModal.mist = 'M9';
      currentModal.flood = 'M8';
      byId('units').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(sentWithStatus()).toEqual(['G21']);
      expect(sentPlain()).toEqual(['$G', 'G90', 'M5', 'M9']);
    });

    test('[R20] [R43] distance and spindle are locked while running; coolant and display-only units stay active', () => {
      currentModal.mist = 'M9';
      currentModal.flood = 'M9';
      setProgramRunning(true);
      byId('units').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(byId('units').textContent).toBe('in');  // display-only toggle, no G20 sent
      expect(sentWithStatus()).toEqual([]);
      expect(sentPlain()).toEqual(['M7']);
      byId('units').click();
      expect(byId('units').textContent).toBe('mm');
    });
  });

  describe('follows the machine', () => {
    /** A nav bar copy, by element id. */
    const copy = () => {
      const bar = navBar({stateUnlocksAlarm: true});
      return (id: string) => bar.querySelector(`#${id}`) as HTMLButtonElement;
    };

    test('the modal state from a $G report, in every copy (also one not in the page)', () => {
      const shown = copy();
      const hidden = copy();
      processModal('[GC:G1 G55 G18 G20 G91 G94 M3 M8 T4 F100 S1000]');
      for (const bar of [shown, hidden]) {
        expect(bar('tool').textContent).toBe('T4');
        expect(bar('units').textContent).toBe('in');
        expect(bar('wpos-label')).toBeNull();  // the active work offset is not shown ([D18])
        expect(bar('distance').textContent).toBe('INC');
        expect(bar('spindle').textContent).toContain('Spindle');
        expect(bar('coolant').textContent).toContain('Coolant');
      }
      const icon = (b: HTMLElement) => b.querySelector('svg')!.innerHTML;
      const spindleCw = icon(shown('spindle'));
      const coolantOn = icon(shown('coolant'));
      processModal('[GC:G0 G54 G19 G21 G90 G94 M4 M7 T4 F0 S0]');
      expect(icon(shown('spindle'))).not.toBe(spindleCw);  // counter-clockwise
      expect(icon(shown('coolant'))).toBe(coolantOn);       // mist is on too
      processModal(MODAL);
      expect(icon(hidden('spindle'))).not.toBe(spindleCw);  // off
      expect(icon(hidden('coolant'))).not.toBe(coolantOn);
      expect(hidden('units').textContent).toBe('mm');
    });

    test('a new copy shows the current values at once', () => {
      processModal('[GC:G0 G57 G17 G20 G90 G94 M5 M9 T7 F0 S0]');
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
      const late = copy();
      expect(late('tool').textContent).toBe('T7');
      expect(late('units').textContent).toBe('in');
      expect(late('active-state').textContent).toBe('Alarm');
      processModal(MODAL);
    });

    test('the machine state, in its colours', () => {
      const bar = copy();
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
      expect(bar('active-state').textContent).toBe('Alarm');
      const alarm = bar('active-state').style.backgroundColor;
      expect(alarm).not.toBe('');
      processMachineState('<Run|MPos:0,0,0|FS:120,9000|A:S>');
      expect(bar('active-state').textContent).toBe('120 mm/min 9000 CW');
      expect(bar('active-state').style.backgroundColor).not.toBe(alarm);
      // the feed in the current units, at the next report
      processModal('[GC:G0 G54 G17 G20 G90 G94 M3 M9 T0 F0 S0]');
      expect(bar('active-state').textContent).toBe('4.72 in/min 9000 CW');
      processModal(MODAL);
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      expect(bar('active-state').textContent).toBe('Manual');
    });

    test('[R20] [R43] distance and spindle are disabled while running or paused; units and coolant stay enabled', () => {
      const bar = copy();
      const modes = () => ['distance', 'spindle'].map(bar);
      expect(modes().every(b => !b.disabled)).toBe(true);
      processMachineState('<Run|MPos:0,0,0|FS:0,0>');
      expect(modes().every(b => b.disabled)).toBe(true);
      expect(bar('units').disabled).toBe(false);
      expect(bar('coolant').disabled).toBe(false);
      processMachineState('<Hold:0|MPos:0,0,0|FS:0,0>');
      expect(modes().every(b => b.disabled)).toBe(true);
      expect(bar('units').disabled).toBe(false);
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      expect(modes().every(b => !b.disabled)).toBe(true);
    });
  });

  describe('program options', () => {
    test('[P1] [R20] simplified Program nav bar has 6 controls (no work offset/plane/distance/spindle) and keeps units enabled display-only while running', () => {
      const bar = navBar({stateUnlocksAlarm: true, program: true});
      document.body.appendChild(bar);
      expect(bar.children.length).toBe(6);
      for (const id of ['tool', 'units', 'active-state', 'coolant', 'btn-start', 'fullscreen']) {
        expect(bar.querySelector(`#${id}`)).not.toBeNull();
      }
      for (const omitted of ['dropdown-menu-button', 'plane', 'wpos-label', 'distance', 'spindle']) {
        expect(bar.querySelector(`#${omitted}`)).toBeNull();
      }
      const units = bar.querySelector('#units') as HTMLButtonElement;
      expect(units.disabled).toBe(false);
      processMachineState('<Run|MPos:0,0,0|FS:400,12000|A:S>');
      expect(units.disabled).toBe(false);
      expect((bar.querySelector('#coolant') as HTMLButtonElement).disabled).toBe(false);
      expect(bar.querySelector('#active-state')!.textContent).toBe('400 mm/min 12000 CW');
      units.click();
      expect(units.textContent).toBe('in');
      expect(bar.querySelector('#active-state')!.textContent).toBe('15.75 in/min 12000 CW');
      expect(sentWithStatus()).toEqual([]);  // zero G20 sent to controller mid-run
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      clearDisplayUnitsOverride();  // initProgram does this when the run ends (program.test.ts)
      expect(units.textContent).toBe('mm');  // synced back to controller units
    });

    test('[P1] [R20] simplified Tools nav bar embeds optional inline content between units and fullscreen', () => {
      const mid = document.createElement('div');
      mid.id = 'tools-dro';
      const bar = navBar({stateUnlocksAlarm: true, tools: true, toolsContent: mid});
      document.body.appendChild(bar);
      expect(bar.children.length).toBe(4);
      for (const id of ['tool', 'units', 'tools-dro', 'fullscreen']) {
        expect(bar.querySelector(`#${id}`)).not.toBeNull();
      }
      for (const omitted of ['dropdown-menu-button', 'plane', 'wpos-label', 'active-state', 'distance', 'spindle', 'coolant', 'btn-start']) {
        expect(bar.querySelector(`#${omitted}`)).toBeNull();
      }
    });

    test('[R288] [P1] Tools nav bar places action buttons just left of a fixed 50 px Fullscreen', () => {
      const mid = document.createElement('div');
      mid.id = 'tools-dro';
      const holders = document.createElement('button');
      holders.id = 'tools-holders-btn';
      const bar = navBar({stateUnlocksAlarm: true, tools: true, toolsContent: mid, toolsActions: [holders]});
      document.body.appendChild(bar);
      expect(bar.className).toBe('toolsNavRow toolsNavRowActions');
      expect([...bar.children].map(c => c.id || c.firstElementChild?.id)).toEqual(
          ['tool', 'units', 'tools-dro', 'tools-holders-btn', 'fullscreen']);
      expect(bar.lastElementChild!.className).toContain('fullscreenBtn');
    });

    test('[P1] hideRun omits #btn-start and uses the 7-column manualNavRow layout (no work offset selector)', () => {
      const bar = navBar({stateUnlocksAlarm: true, hideRun: true});
      document.body.appendChild(bar);
      expect(bar.className).toBe('manualNavRow');
      expect(bar.children).toHaveLength(7);
      for (const id of ['tool', 'units', 'active-state', 'distance', 'spindle', 'coolant', 'fullscreen']) {
        expect(bar.querySelector(`#${id}`)).not.toBeNull();
      }
      expect(bar.querySelector('#btn-start')).toBeNull();
      expect(bar.querySelector('#wpos-label')).toBeNull();
    });
  });

  describe('lathe options', () => {
    test('the machine state is a plain label, in the state colours', () => {
      const bar = navBar({stateUnlocksAlarm: false});
      document.body.appendChild(bar);
      const state = byId('active-state');
      expect(state.tagName).toBe('DIV');
      processMachineState('<Alarm|MPos:0,0,0|FS:0,0>');
      expect(state.textContent).toBe('Alarm');
      expect(state.style.backgroundColor).not.toBe('');
      state.click();
      expect(sentWithStatus()).toEqual([]);
      processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
      // otherwise the same bar
      expect(bar.children.length).toBe(navBar({stateUnlocksAlarm: true}).children.length);
    });
  });
});

describe('stateText', () => {
  const state = (fields: Partial<State>) => Object.assign(new State(), fields);

  test('Idle is shown as Manual; other states by name', () => {
    expect(stateText(state({name: 'Idle'}), true)).toBe('Manual');
    for (const name of ['Jog', 'Home', 'Check', 'Sleep', 'Alarm', 'Hold', 'Door1']) {
      expect(stateText(state({name}), true)).toBe(name);
    }
  });

  test('Run shows feed, speed and spindle direction (mm and inch)', () => {
    expect(stateText(state({name: 'Run', feedRate: 120, spindleSpeed: 9000, spindleDirection: 'M3'}), true)).toBe('120 mm/min 9000 CW');
    expect(stateText(state({name: 'Run', feedRate: 120, spindleSpeed: 9000, spindleDirection: 'M4'}), true)).toBe('120 mm/min 9000 CCW');
    expect(stateText(state({name: 'Run', feedRate: 254, spindleSpeed: 9000, spindleDirection: 'M5'}), false)).toBe('10.00 in/min 9000 Off');
  });
});

describe('nav bar while not connected ([R220])', () => {
  const {ConnectionStatus, setConnectionStatus} = require('../http/connection') as typeof import('../http/connection');

  afterEach(() => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    document.body.innerHTML = '';
  });

  test('[E167] [R220] [P3] every state button copy shows "Connecting…" in grey, then the live state on connect', () => {
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    const mill = navBar({stateUnlocksAlarm: true, hideRun: true});
    const program = navBar({stateUnlocksAlarm: true, program: true});
    const lathe = navBar({stateUnlocksAlarm: false});
    const states = [mill, program, lathe].map(bar => bar.querySelector('#active-state') as HTMLElement);
    for (const s of states) {
      expect(s.textContent).toBe('Connecting\u2026');
      expect(s.style.backgroundColor).toBe('rgb(108, 117, 125)');  // #6c757d
      expect(s.style.color).toBe('white');
    }

    setConnectionStatus(ConnectionStatus.CONNECTED);
    for (const s of states) {
      expect(s.textContent).toBe('Manual');
    }

    // a drop mid-session: back to "Connecting…" even though the last report said Run
    processMachineState('<Run|MPos:0,0,0|FS:500,0|WCO:0,0,0>');
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    for (const s of states) {
      expect(s.textContent).toBe('Connecting\u2026');
    }
  });

  test('[E247] [R284] [I10] [M64] #spindle disables when touch probe is loaded and off, updates on toolTableChannel, and allows M5 when spinning', async () => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processTools('[TOOLS:1,6mm flat,0;15,--,0]');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T15 F0 S0]');
    const bar = navBar({stateUnlocksAlarm: true, hideRun: true});
    document.body.append(bar);
    const spindle = bar.querySelector('#spindle') as HTMLButtonElement;
    expect(spindle.disabled).toBe(false);

    // Mark T15 as PROBE -> #spindle disables immediately with clear tooltip
    await setToolParams(15, {type: 'PROBE', diameterMm: 2});
    expect(spindle.disabled).toBe(true);
    expect(spindle.title).toBe('Cannot start spindle while touch probe T15 is loaded');
    expect(spindle.classList.contains('spindleProbeBlocked')).toBe(true);

    // If spindle is spinning (M3), #spindle stays enabled so operator can stop it (M5)
    processModal('[GC:G0 G54 G17 G21 G90 G94 M3 M9 T15 F0 S1000]');
    expect(spindle.disabled).toBe(false);
    expect(spindle.title).toBe('Spindle');
    (sendCommand as jest.Mock).mockClear();
    spindle.click();
    expect(sentPlain()).toEqual(['M5']);

    // Switch back to non-probe T1 -> re-enabled
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    expect(spindle.disabled).toBe(false);
    expect(spindle.classList.contains('spindleProbeBlocked')).toBe(false);

    clearTool(15);
  });

  test('[E288] [U94] [R302] #tool is a tappable picker button on Mill tabs, disabled when not Idle or offline, and a plain label on Lathe', () => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T4 F0 S0]');

    const manual = navBar({stateUnlocksAlarm: true, hideRun: true});
    const program = navBar({stateUnlocksAlarm: true, program: true});
    const lathe = navBar({stateUnlocksAlarm: false});
    document.body.append(manual, program, lathe);

    const manualTool = manual.querySelector('#tool') as HTMLButtonElement;
    const programTool = program.querySelector('#tool') as HTMLButtonElement;
    const latheTool = lathe.querySelector('#tool') as HTMLElement;

    expect(manualTool.tagName).toBe('BUTTON');
    expect(programTool.tagName).toBe('BUTTON');
    expect(latheTool.tagName).toBe('DIV');
    expect(manualTool.disabled).toBe(false);
    expect(programTool.disabled).toBe(false);

    manualTool.click();
    expect(ToolPickerDialog).toHaveBeenCalledTimes(1);
    programTool.click();
    expect(ToolPickerDialog).toHaveBeenCalledTimes(2);

    // Run / Alarm / Offline disable #tool and ignore taps
    processMachineState('<Run|MPos:0,0,0|FS:500,1000|WCO:0,0,0>');
    expect(manualTool.disabled).toBe(true);
    expect(programTool.disabled).toBe(true);
    manualTool.click();
    expect(ToolPickerDialog).toHaveBeenCalledTimes(2);

    processMachineState('<Alarm|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    expect(manualTool.disabled).toBe(true);

    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    expect(manualTool.disabled).toBe(true);
  });
});
