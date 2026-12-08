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
// coordinate buttons open a numpad: record the setter of each, by its title (the setting name)
const numpadSetters: Record<string, (v: string) => void> = {};
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
  openCalculator: jest.fn(),
  numpadButton: jest.fn((id: string, title: string, value: string, _type: number, set: (v: string) => void) => {
    const b = document.createElement('button');
    b.id = id;
    b.title = title;
    b.textContent = value;
    numpadSetters[title] = set;
    return b;
  }),
}));
jest.mock('./program', () => ({
  canStopProgram: jest.fn(() => false),
  stopProgram: jest.fn(),
}));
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
import {latheControls, latheNavPanel, latheTabClass, LatheUI} from './lathe';
import {currentModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {setProgramRunning} from './ui';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sentWithStatus = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
const sentPlain = () => (sendCommand as jest.Mock).mock.calls.map(c => c[0]);
const byTitle = (title: string) => document.querySelector(`button[title="${title}"]`) as HTMLButtonElement;
const byId = (id: string) => document.getElementById(id) as HTMLElement;

describe('Lathe UI', () => {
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

  describe('LatheUI', () => {
    test('the manual tab has the nav bar, DRO, lathe controls, MDI and messages', () => {
      const tab = new LatheUI().manualTab()!;
      document.body.appendChild(tab);
      expect(tab.id).toBe('tablettab');
      expect(tab.className).toBe(latheTabClass.name);
      expect(tab.children.length).toBe(5);
      expect(byId('dropdown-menu-button')).not.toBeNull();
      expect(byId('x-dro')).not.toBeNull();
      expect(byId('lathe_rpm')).not.toBeNull();
      expect(byId('mdi')).not.toBeNull();
      expect(byId('messages')).not.toBeNull();
    });

    test('the lathe has no program or tools tab', () => {
      expect(new LatheUI().programTab()).toBeNull();
      expect(new LatheUI().toolsTab()).toBeNull();
    });

    test('lathe controls and MDI are locked while a program runs', () => {
      document.body.appendChild(new LatheUI().manualTab()!);
      setProgramRunning(true);
      byTitle('Rapid Left').click();
      byId('btn_mditext0').click();
      expect(sentWithStatus()).toEqual([]);
    });
  });

  describe('lathe controls', () => {
    beforeEach(() => {
      document.body.appendChild(latheControls());
    });

    test('min, max and pitch buttons and the rpm label', () => {
      expect(byTitle('Min').textContent).toBe('Min 0.00');
      expect(byTitle('Max').textContent).toBe('Max 0.00');
      expect(byTitle('Pitch').textContent).toBe('Pitch 0.00');
      expect(byId('lathe-rpm').textContent).toBe('70 rpm');
      for (const t of ['Cut Left', 'Cut Right', 'Rapid Left', 'Rapid Right']) {
        expect(byTitle(t)).not.toBeNull();
      }
      expect(byTitle('Cut Left').textContent).toBe('\u25C0');
      expect(byTitle('Rapid Right').textContent).toBe('\u25B6\u25B6');
    });

    test('cuts thread (G32) at the pitch feed to min or max X; rapids go there with G0', () => {
      numpadSetters['Min']('-10');
      numpadSetters['Max']('20.5');
      numpadSetters['Pitch']('1.5');
      expect(byTitle('Min').textContent).toBe('Min -10.00');
      expect(byTitle('Max').textContent).toBe('Max 20.50');
      expect(byTitle('Pitch').textContent).toBe('Pitch 1.50');

      byTitle('Cut Left').click();
      byTitle('Cut Right').click();
      byTitle('Rapid Left').click();
      byTitle('Rapid Right').click();
      expect(sentWithStatus()).toEqual([
        'F1.5 G32 X-10',
        'F1.5 G32 X20.5',
        'G0 X-10',
        'G0 X20.5',
      ]);
    });

    test('values are rounded to 4 decimals', () => {
      numpadSetters['Max']('1.234567');
      byTitle('Rapid Right').click();
      expect(sentWithStatus()).toEqual(['G0 X1.2346']);
    });

    test('values are entered and sent in the current units', () => {
      currentModal.units = 'G20';
      numpadSetters['Min']('-1');
      numpadSetters['Pitch']('0.05');
      byTitle('Cut Left').click();
      expect(sentWithStatus()).toEqual(['F0.05 G32 X-1']);
      // the same setting is kept in mm: in mm mode it shows and sends mm
      currentModal.units = 'G21';
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      byTitle('Rapid Left').click();
      expect(sentWithStatus()).toEqual(['G0 X-25.4']);
    });
  });

  describe('nav panel', () => {
    beforeEach(() => {
      document.body.appendChild(latheNavPanel());
    });

    const menuItem = (text: string) => byId(text);
    const openMenu = () => byId('dropdown-menu-button').click();

    test('has the menu with all items and the status/mode buttons', () => {
      for (const t of ['Stop program', 'Calculator', 'Status', 'Pins', 'Files', 'Homing', 'Restart']) {
        expect(menuItem(t)).not.toBeNull();
      }
      expect(byId('tool').textContent).toBe('T0');
      expect(byId('plane').textContent).toBe('XY');
      expect(byId('units').textContent).toBe('mm');
      expect(byId('wpos-label').textContent).toBe('WPos');
      expect(byId('active-state').textContent).toBe('Idle');
      expect(byId('distance').textContent).toBe('ABS');
      expect(byId('spindle').textContent).toContain('Spindle');
      expect(byId('coolant').textContent).toContain('Coolant');
      expect(byId('btn-start')).not.toBeNull();
      expect(byId('fullscreen')).not.toBeNull();
    });

    test('opening the menu shows it; Stop program is greyed out and inert unless it can stop', () => {
      openMenu();
      const content = byId('dropdownmenu-content');
      expect(content.style.display).toBe('block');
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(true);
      menuItem('Stop program').click();
      expect(stopProgram).not.toHaveBeenCalled();

      (canStopProgram as jest.Mock).mockReturnValue(true);
      openMenu();
      expect(menuItem('Stop program').classList.contains('menuItemDisabled')).toBe(false);
      menuItem('Stop program').click();
      expect(stopProgram).toHaveBeenCalledTimes(1);
      expect(content.style.display).toBe('none');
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
      expect(sendHttpRequest).not.toHaveBeenCalled();
      const [text, action] = (ConfirmDialog as jest.Mock).mock.calls[0];
      expect(text).toContain('Restart');
      action();
      expect(sendHttpRequest).toHaveBeenCalledWith('/command?plain=' + encodeURIComponent('[ESP444]RESTART'));
    });

    test('unsafe menu items do nothing while a program runs', () => {
      setProgramRunning(true);
      menuItem('Homing').click();
      menuItem('Files').click();
      menuItem('Restart').click();
      expect(sentWithStatus()).toEqual([]);
      expect(FSDialog).not.toHaveBeenCalled();
      expect(ConfirmDialog).not.toHaveBeenCalled();
      // safe ones still work
      menuItem('Status').click();
      expect(StatusDialog).toHaveBeenCalledTimes(1);
    });

    test('mode buttons toggle units, coordinate system, distance mode, spindle and coolant', () => {
      currentModal.units = 'G21';
      currentModal.wcs = 'G54';
      currentModal.distance = 'G90';
      currentModal.spindle = 'M5';
      currentModal.mist = 'M9';
      currentModal.flood = 'M9';
      byId('units').click();
      byId('wpos-label').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(sentWithStatus()).toEqual(['G20']);
      expect(sentPlain()).toEqual(['$G', 'G55', 'G91', 'M3', 'M7']);
    });

    test('mode buttons except coolant are locked while a program runs', () => {
      currentModal.flood = 'M8';
      setProgramRunning(true);
      byId('units').click();
      byId('wpos-label').click();
      byId('distance').click();
      byId('spindle').click();
      byId('coolant').click();
      expect(sentWithStatus()).toEqual([]);
      expect(sentPlain()).toEqual(['M9']);
    });
  });
});
