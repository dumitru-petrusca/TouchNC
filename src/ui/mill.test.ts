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
  runButton: jest.fn(() => fakeEl('btn-start')),
  toolPathPanel: jest.fn(() => fakeEl('fake-toolpath')),
}));
const mockManualAction = jest.fn();
jest.mock('./conversational', () => ({
  manualPage: jest.fn(() => ({content: fakeEl('fake-manual'), primaryAction: mockManualAction})),
}));
jest.mock('./toolsPage', () => ({
  toolsPanel: jest.fn(() => fakeEl('fake-tools')),
  toolHoldersButton: jest.fn(() => { const b = document.createElement('button'); b.id = 'tools-holders-btn'; return b; }),
}));
jest.mock('./toolsExport', () => ({
  toolsExportButton: jest.fn(() => { const b = document.createElement('button'); b.id = 'tools-export-btn'; return b; }),
  toolsImportButton: jest.fn(() => { const b = document.createElement('button'); b.id = 'tools-import-btn'; return b; }),
}));
jest.mock('./conversational/feedsPage', () => ({feedsPanel: jest.fn(() => fakeEl('fake-feeds'))}));
const mockCamSelect = jest.fn();
jest.mock('./camPage', () => ({camPage: jest.fn(() => ({content: fakeEl('fake-cam'), onSelect: mockCamSelect}))}));
jest.mock('../fs/fsdialog', () => ({FSDialog: jest.fn()}));
jest.mock('../dialog/statusdlg', () => ({StatusDialog: jest.fn()}));
jest.mock('../dialog/pinsdlg', () => ({PinsDialog: jest.fn()}));
jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));

import {MillUI} from './mill';
import {addTab, createMainMenu, selectTab, Tab} from './tabs';
import {navMenuItems} from './navBar';
import {Icon} from './icons';
import {connectionChannel, toolTableChannel} from '../events/eventbus';
import * as connection from '../http/connection';
import * as toolTable from '../machine/tools';
import {currentModal} from '../machine/modal';
import {processMachineState} from '../machine/machine';
import {setProgramRunning} from './ui';
import {tabletTabClass} from './commonStyles';
import {display} from '../toolpath/display';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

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
      expect(tab.children[0].querySelector('#dropdown-menu-button')).toBeNull();
      // the mill's nav bar: tapping the machine state unlocks an alarm
      expect(tab.children[0].querySelector('#active-state')!.tagName).toBe('BUTTON');
      expect(tab.children[1].querySelector('#x-dro')).not.toBeNull();
      return tab.children[2] as HTMLElement;
    };

    test('[P1] Manual anchors below its DRO; Tools and Program anchor below their single top nav bar', () => {
      const ui = new MillUI();
      const manual = ui.manualTab()!;
      expect(manual.anchor).toBeDefined();
      expect(manual.anchor!.id).toBe('axis-position');
      expect(manual.content.children[1].contains(manual.anchor!)).toBe(true);

      const tools = ui.toolsTab()!;
      expect(tools.anchor).toBe(tools.content.children[0]);
      expect(tools.anchor!.querySelector('#tools-dro')).not.toBeNull();

      const prog = ui.programTab()!;
      expect(prog.anchor).toBe(prog.content.children[0]);
    });

    test('[P1] [I1] the manual tab: 7-column nav bar without Run or work offset selector, DRO, then the manual page (locked while running)', () => {
      const page = new MillUI().manualTab()!;
      // the manual page's milling ops offer the run button's action
      expect(page.primaryAction).toBe(mockManualAction);
      const body = checkLayout(page.content);
      const nav = page.content.children[0] as HTMLElement;
      expect(nav.className).toBe('manualNavRow');
      expect(nav.children).toHaveLength(7);
      for (const id of ['tool', 'units', 'active-state', 'distance', 'spindle', 'coolant', 'fullscreen']) {
        expect(nav.querySelector(`#${id}`)).not.toBeNull();
      }
      expect(nav.querySelector('#btn-start')).toBeNull();
      expect(nav.querySelector('#wpos-label')).toBeNull();
      expect(body.id).toBe('fake-manual');
      const inner = document.createElement('button');
      let clicks = 0;
      inner.onclick = () => clicks++;
      body.appendChild(inner);
      setProgramRunning(true);
      inner.click();
      expect(clicks).toBe(0);
    });

    test('[P1] [R21] the program tab: simplified nav bar above full-height viewer beside compact DRO, overrides and viewer toolbar', () => {
      const page = new MillUI().programTab()!;
      expect(page.primaryAction).toBeUndefined();  // the run button runs the loaded program
      const tab = page.content;
      document.body.appendChild(tab);
      expect(tab.id).toBe('tablettab');
      expect(tab.className).toBe(tabletTabClass.name);
      expect(tab.style.gridTemplateRows).toBe('auto minmax(0, 1fr)');
      expect(tab.children.length).toBe(2);
      const nav = tab.children[0] as HTMLElement;
      expect(nav.children).toHaveLength(6);
      expect(nav.querySelector('#dropdown-menu-button')).toBeNull();
      expect(nav.querySelector('#active-state')!.tagName).toBe('BUTTON');
      expect(nav.querySelector('#tool')).not.toBeNull();
      expect(nav.querySelector('#units')).not.toBeNull();
      expect(nav.querySelector('#wpos-label')).toBeNull();
      expect(nav.querySelector('#coolant')).not.toBeNull();
      expect(nav.querySelector('#btn-start')).not.toBeNull();
      expect(nav.querySelector('#plane')).toBeNull();
      expect(nav.querySelector('#distance')).toBeNull();
      expect(nav.querySelector('#spindle')).toBeNull();
      const body = tab.children[1] as HTMLElement;
      expect(body.id).toBe('program-body');
      expect(body.style.minHeight).toBe('0');
      expect(body.querySelector('#fake-toolpath')).not.toBeNull();
      expect(body.querySelector('#compact-dro')).not.toBeNull();
      expect(body.querySelector('#wpos-x')).not.toBeNull();
      expect(body.querySelector('#zero-x')).toBeNull();
      expect(body.querySelector('#ovr-feed')).not.toBeNull();
      expect(body.querySelector('#ovr-spindle')).not.toBeNull();
      expect(body.querySelector('#fake-viewer-toolbar')).not.toBeNull();
      // the viewer comes first, the sidebar (compact DRO + overrides + toolbar) on the right
      expect(body.children[0].id).toBe('fake-toolpath');
      expect(body.children[1].children[0].id).toBe('compact-dro');
      expect(display.toolbar).toHaveBeenCalledTimes(1);
    });

    test('[P1] [R21] [R288] the tools tab: single combined top bar (nav + inline XYZ & jog strip) above full-height tools page (locked while running)', () => {
      const page = new MillUI().toolsTab()!;
      expect(page.primaryAction).toBeUndefined();
      const tab = page.content;
      document.body.appendChild(tab);
      expect(tab.id).toBe('tablettab');
      expect(tab.className).toBe(tabletTabClass.name);
      expect(tab.style.gridTemplateRows).toBe('auto minmax(0, 1fr)');
      expect(tab.children.length).toBe(2);
      const nav = tab.children[0] as HTMLElement;
      expect(nav.children.length).toBe(5);
      // [R288] Holders sits just left of Fullscreen
      expect(nav.children[3].querySelector('#tools-holders-btn')).not.toBeNull();
      // [U96] [U95] [R307] [R304] Import then Export sit just left of Holders
      expect([...nav.children[3].children].map(c => c.id)).toEqual(['tools-import-btn', 'tools-export-btn', 'tools-holders-btn']);
      expect(nav.children[4].id).toBe('fullscreen');
      expect(nav.querySelector('#dropdown-menu-button')).toBeNull();
      expect(nav.querySelector('#active-state')).toBeNull();
      expect(nav.querySelector('#units')).not.toBeNull();
      expect(nav.querySelector('#coolant')).toBeNull();
      expect(nav.querySelector('#btn-start')).toBeNull();
      const strip = nav.querySelector('#tools-dro') as HTMLElement;
      expect(strip).not.toBeNull();
      expect(strip.querySelector('#wpos-z')).not.toBeNull();
      expect(strip.querySelector('#zero-x')).toBeNull();
      const body = tab.children[1] as HTMLElement;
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

    test('[R266] [I1] [R32] Tools hides stale DRO and loaded tool; only local edits escape stale Run lock', () => {
      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(false);
      const ready = jest.spyOn(toolTable, 'toolsReady').mockReturnValue(true);
      try {
        currentModal.tool = 4;
        const tab = new MillUI().toolsTab()!.content;
        addTab(new Tab('Tools', Icon.tools, 'Tools', tab));
        document.body.append(createMainMenu(navMenuItems()), tab);
        selectTab('Tools');
        const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
        const edit = document.createElement('button');
        edit.onclick = jest.fn();
        byId('fake-tools').appendChild(edit);
        setProgramRunning(true);
        expect(byId('tool').textContent).toBe('T4');
        const logo = document.querySelector<HTMLButtonElement>('.logoTile')!;
        logo.click();
        offline.mockReturnValue(true);
        connectionChannel.sendEvent(false);
        expect(byId('tool').textContent).toBe('Connecting…');
        expect(byId('wpos-x').textContent).toBe('—');
        expect(byId('mpos-z').textContent).toBe('—');
        expect(byId('lock-z').disabled).toBe(true);
        expect(byId('units').disabled).toBe(true);
        for (const action of ['Homing', 'Restart', 'Files', 'Pins', 'Status', 'Stop program']) {
          expect(byId(action).classList.contains('menuItemDisabled')).toBe(true);
        }
        expect(byId('Calculator').disabled).toBe(false);
        edit.click();
        expect(logo.getAttribute('aria-expanded')).toBe('false');
        ready.mockReturnValue(false);
        offline.mockReturnValue(false);
        connectionChannel.sendEvent(true);
        edit.click();
        expect(edit.onclick).toHaveBeenCalledTimes(1);
        expect(byId('units').disabled).toBe(true);
        expect(byId('wpos-x').textContent).toBe('—');
        logo.click();
        expect(byId('Homing').disabled).toBe(true);
        currentModal.tool = 2;
        processMachineState('<Idle|MPos:5,2,1|FS:0,0|WCO:0,0,0>');
        ready.mockReturnValue(true);
        toolTableChannel.sendEvent();
        expect(byId('tool').textContent).toBe('T2');
        expect(byId('Homing').classList.contains('menuItemDisabled')).toBe(false);
        expect(byId('wpos-x').textContent).toBe('5.00');
        expect(byId('units').disabled).toBe(false);
      } finally {
        offline.mockRestore();
        ready.mockRestore();
      }
    });

    test('[R96] the CAM tab: the CAM page as is, with no nav bar, DRO or run action', () => {
      const page = new MillUI().camTab()!;
      expect(page.content.id).toBe('fake-cam');
      expect(page.onSelect).toBe(mockCamSelect);
      expect(page.primaryAction).toBeUndefined();
      expect(page.anchor).toBeUndefined();
    });

    test('[R270] [P1] the FS tab: full-height feeds page, locked while running when connected and editable offline', () => {
      const offline = jest.spyOn(connection, 'isOffline').mockReturnValue(false);
      try {
        const page = new MillUI().feedsTab()!;
        expect(page.primaryAction).toBeUndefined();
        expect(page.anchor).toBeUndefined();
        const tab = page.content;
        document.body.appendChild(tab);
        expect(tab.id).toBe('tablettab');
        expect(tab.style.gridTemplateRows).toBe('minmax(0, 1fr)');
        expect(tab.children.length).toBe(1);
        const body = tab.children[0] as HTMLElement;
        expect(body.id).toBe('fake-feeds');
        const inner = document.createElement('button');
        let clicks = 0;
        inner.onclick = () => clicks++;
        body.appendChild(inner);
        setProgramRunning(true);
        inner.click();
        expect(clicks).toBe(0);
        offline.mockReturnValue(true);
        connectionChannel.sendEvent(false);
        inner.click();
        expect(clicks).toBe(1);
      } finally {
        offline.mockRestore();
      }
    });
  });
});
