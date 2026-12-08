import './ui';
import './icons';
import './button';

jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('')),
}));
jest.mock('../machine/jogPanel', () => ({
  JogPanel: jest.fn().mockImplementation(() => ({create: () => document.createElement('div')})),
}));
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
  openCalculator: jest.fn(),
}));
// the 3D viewer, program, conversational and tools pages are heavy and tested elsewhere: stand-ins
const fakeEl = (id: string) => {
  const e = document.createElement('div');
  e.id = id;
  return e;
};
jest.mock('../toolpath/display', () => ({
  display: {toolbar: jest.fn(() => fakeEl('fake-viewer-toolbar'))},
}));
jest.mock('./program', () => ({
  canStopProgram: jest.fn(() => false),
  stopProgram: jest.fn(),
  toolPathPanel: jest.fn(() => fakeEl('fake-toolpath')),
}));
jest.mock('./conversational', () => ({manualPanel: jest.fn(() => fakeEl('fake-manual'))}));
jest.mock('./toolsPage', () => ({toolsPanel: jest.fn(() => fakeEl('fake-tools'))}));
jest.mock('../fs/fsdialog', () => ({FSDialog: jest.fn()}));
jest.mock('../dialog/statusdlg', () => ({StatusDialog: jest.fn()}));
jest.mock('../dialog/pinsdlg', () => ({PinsDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));

import {sendCommand, sendCommandAndGetStatus, sendHttpRequest} from '../http/http';
import {openCalculator} from './numpad';
import {canStopProgram, stopProgram} from './program';
import {FSDialog} from '../fs/fsdialog';
import {FSType} from '../fs/fs';
import {StatusDialog} from '../dialog/statusdlg';
import {PinsDialog} from '../dialog/pinsdlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {millNavPanel, MillUI} from './mill';
import {currentModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {setProgramRunning} from './ui';
import {tabletTabClass} from './commonStyles';
import {display} from '../toolpath/display';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sentWithStatus = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const sentPlain = () => (sendCommand as jest.Mock).mock.calls.map(c => c[0]);
const byId = (id: string) => document.getElementById(id) as HTMLElement;

describe('Mill UI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    currentModal.units = 'G21';
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
  });

  afterEach(() => {
    setProgramRunning(false);
    document.body.innerHTML = '';
  });

  describe('tabs', () => {
    const checkLayout = (tab: HTMLElement) => {
      document.body.appendChild(tab);
      expect(tab.id).toBe('tablettab');
      expect(tab.className).toBe(tabletTabClass.name);
      expect(tab.style.gridTemplateRows).toBe('auto auto minmax(0, 1fr)');
      expect(tab.children.length).toBe(3);
      expect(tab.children[0].querySelector('#dropdown-menu-button')).not.toBeNull();
      expect(tab.children[1].querySelector('#x-dro')).not.toBeNull();
      return tab.children[2] as HTMLElement;
    };

    test('the manual tab: nav bar, DRO, then the manual page (locked while running)', () => {
      const body = checkLayout(new MillUI().manualTab()!);
      expect(body.id).toBe('fake-manual');
      const inner = document.createElement('button');
      let clicks = 0;
      inner.onclick = () => clicks++;
      body.appendChild(inner);
      setProgramRunning(true);
      inner.click();
      expect(clicks).toBe(0);
    });

    test('the program tab: nav bar, DRO, then the toolpath viewer beside the overrides and viewer toolbar', () => {
      const body = checkLayout(new MillUI().programTab()!);
      expect(body.id).toBe('program-body');
      expect(body.style.minHeight).toBe('0');
      expect(body.querySelector('#fake-toolpath')).not.toBeNull();
      expect(body.querySelector('#ovr-feed')).not.toBeNull();
      expect(body.querySelector('#ovr-spindle')).not.toBeNull();
      expect(body.querySelector('#fake-viewer-toolbar')).not.toBeNull();
      // the viewer comes first, the overrides on the right
      expect(body.children[0].id).toBe('fake-toolpath');
      expect(display.toolbar).toHaveBeenCalledTimes(1);
    });

    test('the tools tab: nav bar, DRO, then the tools page (locked while running)', () => {
      const body = checkLayout(new MillUI().toolsTab()!);
      expect(body.id).toBe('fake-tools');
      const inner = document.createElement('button');
      let clicks = 0;
      inner.onclick = () => clicks++;
      body.appendChild(inner);
      inner.click();
      setProgramRunning(true);
      inner.click();
      expect(clicks).toBe(1);
    });
  });

  describe('nav panel', () => {
    beforeEach(() => {
      document.body.appendChild(millNavPanel());
    });

    const menuItem = (text: string) => byId(text);
    const openMenu = () => byId('dropdown-menu-button').click();

    test('has the menu with all items and the status/mode buttons', () => {
      for (const t of ['Stop program', 'Calculator', 'Status', 'Pins', 'Files', 'Homing', 'Restart']) {
        expect(menuItem(t)).not.toBeNull();
      }
      expect(byId('dropdownmenu-content').children.length).toBe(7);
      expect(byId('tool').textContent).toBe('T0');
      expect(byId('plane').textContent).toBe('XY');
      expect(byId('units').textContent).toBe('mm');
      expect(byId('wpos-label').textContent).toBe('WPos');
      expect(byId('active-state').textContent).toBe('Idle');
      expect(byId('active-state').title).toBe('Machine state (tap to unlock an alarm)');
      expect(byId('distance').textContent).toBe('ABS');
      expect(byId('spindle').textContent).toContain('Spindle');
      expect(byId('coolant').textContent).toContain('Coolant');
      expect(byId('btn-start').title).toBe('Run, Pause or Resume the Program');
      expect(byId('fullscreen').title).toBe('Toggle Fullscreen');
    });

    test('Stop program is greyed out and inert unless a program can be stopped', () => {
      openMenu();
      expect(byId('dropdownmenu-content').style.display).toBe('block');
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(true);
      menuItem('Stop program').click();
      expect(stopProgram).not.toHaveBeenCalled();

      (canStopProgram as jest.Mock).mockReturnValue(true);
      openMenu();
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(false);
      menuItem('Stop program').click();
      expect(stopProgram).toHaveBeenCalledTimes(1);
      expect(byId('dropdownmenu-content').style.display).toBe('none');
      (canStopProgram as jest.Mock).mockReturnValue(false);
    });

    test('Stop program stays available while a program runs', () => {
      (canStopProgram as jest.Mock).mockReturnValue(true);
      setProgramRunning(true);
      menuItem('Stop program').click();
      expect(stopProgram).toHaveBeenCalledTimes(1);
      (canStopProgram as jest.Mock).mockReturnValue(false);
    });

    test('menu items open their dialogs or run their commands', () => {
      menuItem('Calculator').click();
      expect(openCalculator).toHaveBeenCalledTimes(1);
      menuItem('Status').click();
      expect(StatusDialog).toHaveBeenCalledTimes(1);
      menuItem('Pins').click();
      expect(PinsDialog).toHaveBeenCalledTimes(1);
      menuItem('Files').click();
      expect(FSDialog).toHaveBeenCalledWith(FSType.Local);
      menuItem('Homing').click();
      expect(sentWithStatus()).toEqual(['$H']);
    });

    test('Restart asks first, then restarts FluidNC', () => {
      menuItem('Restart').click();
      expect(ConfirmDialog).toHaveBeenCalledTimes(1);
      const [text, action] = (ConfirmDialog as jest.Mock).mock.calls[0];
      expect(text).toContain('Restart');
      expect(sendHttpRequest).not.toHaveBeenCalled();
      action();
      expect(sendHttpRequest).toHaveBeenCalledWith('/command?plain=' + encodeURIComponent('[ESP444]RESTART'));
    });

    test('Files, Homing and Restart are locked while a program runs; Calculator, Status and Pins are not', () => {
      setProgramRunning(true);
      menuItem('Files').click();
      menuItem('Homing').click();
      menuItem('Restart').click();
      expect(FSDialog).not.toHaveBeenCalled();
      expect(ConfirmDialog).not.toHaveBeenCalled();
      expect(sentWithStatus()).toEqual([]);
      menuItem('Calculator').click();
      menuItem('Status').click();
      menuItem('Pins').click();
      expect(openCalculator).toHaveBeenCalledTimes(1);
      expect(StatusDialog).toHaveBeenCalledTimes(1);
      expect(PinsDialog).toHaveBeenCalledTimes(1);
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

    test('mode buttons toggle units, coordinate system, distance mode, spindle and coolant', () => {
      currentModal.units = 'G20';
      currentModal.wcs = 'G59';
      currentModal.distance = 'G91';
      currentModal.spindle = 'M3';
      currentModal.mist = 'M9';
      currentModal.flood = 'M8';
      byId('units').click();
      byId('wpos-label').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(sentWithStatus()).toEqual(['G21']);
      expect(sentPlain()).toEqual(['$G', 'G54', 'G90', 'M5', 'M9']);
    });

    test('units, coordinate system, distance and spindle are locked while running; coolant is not', () => {
      currentModal.mist = 'M9';
      currentModal.flood = 'M9';
      setProgramRunning(true);
      byId('units').click();
      byId('wpos-label').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(sentWithStatus()).toEqual([]);
      expect(sentPlain()).toEqual(['M7']);
    });
  });
});
