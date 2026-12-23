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
  runButton: jest.fn(() => {
    const b = document.createElement('button');
    b.id = 'btn-start';
    return b;
  }),
}));
jest.mock('../fs/fsdialog', () => ({FSDialog: jest.fn()}));
jest.mock('../dialog/statusdlg', () => ({StatusDialog: jest.fn()}));
jest.mock('../dialog/pinsdlg', () => ({PinsDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));

import {sendCommandAndGetStatus} from '../http/http';
import {latheControls, latheTabClass, LatheUI} from './lathe';
import {currentModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {setProgramRunning} from './ui';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sentWithStatus = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);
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
    test('[P1] [R33] the manual tab has the nav bar, DRO, lathe controls, MDI and messages', () => {
      const page = new LatheUI().manualTab()!;
      expect(page.primaryAction).toBeUndefined();
      const tab = page.content;
      document.body.appendChild(tab);
      expect(tab.id).toBe('tablettab');
      expect(tab.className).toBe(latheTabClass.name);
      expect(tab.children.length).toBe(5);
      expect(byId('dropdown-menu-button')).toBeNull();
      expect(tab.children[0].children).toHaveLength(8);
      expect(byId('wpos-label')).toBeNull();  // no work offset selector: TouchNC uses only G54
      expect(byId('active-state').tagName).toBe('DIV');  // the lathe's machine state is a plain label
      expect(byId('btn-start')).not.toBeNull();
      expect(byId('x-dro')).not.toBeNull();
      expect(byId('lathe_rpm')).not.toBeNull();
      expect(byId('mdi')).not.toBeNull();
      expect(byId('messages')).not.toBeNull();
    });

    test('the lathe has no program, tools, or feeds tab', () => {
      expect(new LatheUI().programTab()).toBeNull();
      expect(new LatheUI().toolsTab()).toBeNull();
      expect(new LatheUI().feedsTab()).toBeNull();
    });

    test('lathe controls and MDI are locked while a program runs', () => {
      document.body.appendChild(new LatheUI().manualTab()!.content);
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
      expect(byId('lathe-rpm').textContent).toBe('0 rpm');  // the current spindle speed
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

  test('the rpm label follows the spindle speed the lathe reports, also when not in the page', () => {
    const controls = latheControls();
    const rpm = controls.querySelector('#lathe-rpm') as HTMLElement;
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|RPM:800.2>');
    expect(rpm.textContent).toBe('800 rpm');
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|RPM:0>');
    expect(rpm.textContent).toBe('0 rpm');
  });
});
