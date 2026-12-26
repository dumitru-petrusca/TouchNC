import {firmware} from '../http/firmware';
import {ConnectionStatus, setConnectionStatus} from '../http/connection';
import {setServerUrl} from '../http/http';
import {openSimPanel, SIM_PANEL_WINDOW, simPanelAvailable} from './simPanel';

const {createSimPanelOpener, simPanelUrl, panelNavigationAllowed, SIM_PANEL_FRAME, SIM_PANEL_SIZE} =
    require('../../simPanelWindow.cjs');

describe('Sim panel launcher', () => {
  let open: jest.SpyInstance;
  beforeEach(() => {
    setServerUrl('http://localhost:8090');
    open = jest.spyOn(window, 'open').mockImplementation(() => null);
  });
  afterEach(() => {
    open.mockRestore();
    firmware.simulator = false;
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
  });

  test('[E330] [R330] available only while connected to the simulator', () => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    firmware.simulator = false;
    expect(simPanelAvailable()).toBe(false);
    firmware.simulator = true;
    expect(simPanelAvailable()).toBe(true);
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    expect(simPanelAvailable()).toBe(false);
    openSimPanel();
    expect(open).not.toHaveBeenCalled();
  });

  test('[E331] [R330] opens <serverUrl>/__sim/ in the reusable touchnc-sim-panel window', () => {
    setConnectionStatus(ConnectionStatus.CONNECTED);
    firmware.simulator = true;
    const focus = jest.fn();
    open.mockImplementation(() => ({focus}) as any);
    openSimPanel();
    openSimPanel();
    expect(SIM_PANEL_WINDOW).toBe('touchnc-sim-panel');
    expect(open).toHaveBeenCalledTimes(2);
    for (const call of open.mock.calls) {
      expect(call.slice(0, 2)).toEqual(['http://localhost:8090/__sim/', 'touchnc-sim-panel']);
      expect(call[2]).toContain('width=420');
    }
    expect(focus).toHaveBeenCalledTimes(2);
  });
});

/** A stand-in for Electron's BrowserWindow. */
class FakeWindow {
  static created: FakeWindow[] = [];
  url = '';
  destroyed = false;
  handlers: Record<string, Function> = {};
  windowOpen?: Function;
  webContents = {
    getURL: () => this.url,
    setWindowOpenHandler: (f: Function) => { this.windowOpen = f; },
    on: (event: string, f: Function) => { this.handlers[event] = f; },
  };
  show = jest.fn();
  focus = jest.fn();
  constructor(public options: any) { FakeWindow.created.push(this); }
  loadURL(url: string) { this.url = url; return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  on(event: string, f: Function) { this.handlers['window:' + event] = f; }
}

describe('Electron sim panel window', () => {
  beforeEach(() => { FakeWindow.created = []; });

  test('[E332] [R330] [C3] only <origin>/__sim/ with the panel frame name opens the panel window', () => {
    expect(simPanelUrl('http://localhost:8080/__sim/')).toBe('http://localhost:8080/__sim/');
    for (const bad of ['http://localhost:8080/', 'http://localhost:8080/__sim/api/state', 'file:///__sim/',
      'http://localhost:8080/__sim/?x=1', 'http://u:p@localhost:8080/__sim/', 'javascript:alert(1)', 'nonsense']) {
      expect(simPanelUrl(bad)).toBeNull();
    }
    const panel = createSimPanelOpener({BrowserWindow: FakeWindow});
    expect(panel.handleWindowOpen({url: 'https://example.com/', frameName: SIM_PANEL_FRAME})).toBeNull();
    expect(panel.handleWindowOpen({url: 'http://localhost:8080/__sim/', frameName: '_blank'})).toBeNull();
    expect(FakeWindow.created).toHaveLength(0);
    expect(panel.handleWindowOpen({url: 'http://localhost:8080/__sim/', frameName: SIM_PANEL_FRAME}))
        .toEqual({action: 'deny'});
    expect(FakeWindow.created).toHaveLength(1);
  });

  test('[E332] [R330] [C3] the panel window has no bridges, stays on /__sim/ and is reused', () => {
    const panel = createSimPanelOpener({BrowserWindow: FakeWindow});
    expect(panel.open('http://localhost:8080/__sim/')).toBe(true);
    const win = FakeWindow.created[0];
    expect(win.options).toMatchObject({...SIM_PANEL_SIZE, width: 420, height: 800});
    expect(win.options.webPreferences).toEqual(
        {nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true});
    expect(win.options.webPreferences.preload).toBeUndefined();
    expect(win.url).toBe('http://localhost:8080/__sim/');
    expect(win.windowOpen!({url: 'https://example.com/'})).toEqual({action: 'deny'});
    const prevent = jest.fn();
    win.handlers['will-navigate']({preventDefault: prevent}, 'https://example.com/');
    expect(prevent).toHaveBeenCalledTimes(1);
    win.handlers['will-navigate']({preventDefault: prevent}, 'http://localhost:8080/__sim/');
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(panelNavigationAllowed('http://localhost:8080/__sim/', 'http://localhost:8081/__sim/')).toBe(false);

    expect(panel.open('http://localhost:8080/__sim/')).toBe(true);
    expect(FakeWindow.created).toHaveLength(1);
    expect(win.focus).toHaveBeenCalled();
    panel.open('http://localhost:9000/__sim/');  // another simulator: same window, new page
    expect(win.url).toBe('http://localhost:9000/__sim/');
    win.destroyed = true;
    win.handlers['window:closed']();
    panel.open('http://localhost:8080/__sim/');
    expect(FakeWindow.created).toHaveLength(2);
  });

  test('[C3] main.js routes window.open through the panel opener after the Dropbox rule', () => {
    const fs = require('fs');
    const path = require('path');
    const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
    expect(main).toContain("import simPanelWindow from './simPanelWindow.cjs';");
    expect(main).toMatch(/oauth2\/authorize\?'\)\) \{[\s\S]*?shell\.openExternal\(url\);[\s\S]*?const panel = simPanel\.handleWindowOpen\(\{url, frameName\}\);\s*if \(panel\) return panel;\s*return \{action: 'allow'\};/);
  });
});
