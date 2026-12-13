export {};

// Tests for startup (start/connect), the top-level UI composition (initUI/buildUI) and the global
// page guards in main.ts. main.ts keeps the app container in module state and builds the UI only
// once, so each test loads a fresh copy of the module with lightweight mocks of the building blocks.

let mockMachineType = 'MILL';

jest.mock('./dialog/connectdlg', () => ({ConnectDialog: jest.fn(), firmware: {authentication: false, target: 'esp32'}}));
jest.mock('./machine/machine', () => ({
  MILL: 'MILL',
  get machine() {
    return mockMachineType;
  },
  currentState: {name: 'Idle'},
  askMachineBbox: jest.fn(),
  requestModes: jest.fn(),
  setMachineProperties: jest.fn(),
}));
jest.mock('./machine/tools', () => ({requestTools: jest.fn(), initTools: jest.fn(), loadToolParams: jest.fn(() => Promise.resolve())}));
jest.mock('./dialog/modaldlg', () => ({closeModal: jest.fn()}));
jest.mock('./events/eventbus', () => ({tabSelectChannel: {register: jest.fn()}}));
jest.mock('./ui/tabs', () => ({
  addTab: jest.fn(),
  createMainMenu: jest.fn(() => {
    const menu = document.createElement('nav');
    menu.id = 'main-menu';
    return menu;
  }),
  selectTab: jest.fn(),
  Tab: jest.fn().mockImplementation(function (this: any, name, icon, title, content, onSelect, primaryAction) {
    Object.assign(this, {name, icon, title, content, onSelect, primaryAction});
  }),
}));
jest.mock('./config/machinesettings', () => ({machineSettings: {load: jest.fn(() => Promise.resolve()), id: 'machineSettings'}}));
jest.mock('./config/preferences', () => ({
  preferences: {
    defaultTab: jest.fn(() => 'Program'),
    id: 'preferences',
    load: jest.fn(() => Promise.resolve()),
    theme: jest.fn(() => 'pref-theme'),
  },
  TAB_MANUAL: 'Manual',
  TAB_PROGRAM: 'Program',
  TAB_CAM: 'CAM',
  TAB_TOOLS: 'Tools',
  TAB_WIFI: 'WiFi',
  TAB_SETTINGS: 'Settings',
  TAB_PREFERENCES: 'Preferences',
}));
jest.mock('./ui/icons', () => ({
  Icon: {person: 'person', playCircle: 'playCircle', cam: 'cam', tools: 'tools', cog: 'cog', wifi: 'wifi', prefs: 'prefs'},
}));

const mockTabs = {manual: true, program: true, cam: true, tools: true};
const mockCamSelect = jest.fn();
// the tab pages' primary (run button) actions: only the manual page has one
const mockPrimaryActions: Record<string, (() => undefined) | undefined> = {manual: () => undefined};
function mockMachineUI(kind: string) {
  return jest.fn().mockImplementation(function (this: any) {
    this.kind = kind;
    // the manual and program pages have an overlay anchor (their DRO), the tools page none
    const page = (id: string) => ({
      content: Object.assign(document.createElement('div'), {id: `${kind}-${id}`}),
      primaryAction: mockPrimaryActions[id],
      anchor: id == 'tools' || id == 'cam' ? undefined : Object.assign(document.createElement('div'), {id: `${kind}-${id}-dro`}),
      onSelect: id == 'cam' ? mockCamSelect : undefined,
    });
    this.manualTab = () => (mockTabs.manual ? page('manual') : null);
    this.programTab = () => (mockTabs.program ? page('program') : null);
    this.camTab = () => (mockTabs.cam ? page('cam') : null);
    this.toolsTab = () => (mockTabs.tools ? page('tools') : null);
  });
}
jest.mock('./ui/mill', () => ({MillUI: mockMachineUI('mill')}));
jest.mock('./ui/lathe', () => ({LatheUI: mockMachineUI('lathe')}));
jest.mock('./config/wifi', () => ({
  wifiUI: {create: jest.fn(() => document.createElement('div')), loadAndDisplay: jest.fn()},
}));
jest.mock('./config/settingsui', () => ({
  SettingsUI: jest.fn().mockImplementation(function (this: any, settings, id, options) {
    Object.assign(this, {settings, id, options});
    this.create = jest.fn(() => Object.assign(document.createElement('div'), {id: `${id}-ui`}));
    this.loadAndDisplay = jest.fn();
  }),
}));
jest.mock('./ui/ui', () => ({
  unsafeWhileRunning: jest.fn((e: HTMLElement) => {
    e.dataset.unsafe = 'true';
    return e;
  }),
}));
jest.mock('./messages/messagesui', () => ({
  messagesSidebarButton: jest.fn(() => {
    const b = document.createElement('button');
    b.id = 'messages-button';
    return b;
  }),
  mountMessagesOverlay: jest.fn(),
}));
jest.mock('./messages/messages', () => ({initMessages: jest.fn()}));
jest.mock('./ui/program', () => ({initProgram: jest.fn()}));
jest.mock('./machine/probe', () => ({initProbe: jest.fn()}));
jest.mock('./http/socket', () => ({initSocket: jest.fn(), setupSocketWatchdog: jest.fn()}));
jest.mock('./http/http', () => ({serverUrl: jest.fn(() => 'http://fluidnc.local'), setServerUrl: jest.fn()}));
jest.mock('./ui/commonStyles', () => ({registerClasses: jest.fn()}));
jest.mock('./ui/theme', () => ({applyTheme: jest.fn(), savedTheme: jest.fn(() => 'saved-theme')}));
jest.mock('./dialog/inputdlg', () => ({InputDialog: jest.fn()}));

type Mod = typeof import('./main');

function load() {
  jest.resetModules();
  const main = require('./main') as Mod;
  return {
    main,
    firmware: require('./dialog/connectdlg').firmware,
    machine: require('./machine/machine'),
    tools: require('./machine/tools'),
    modaldlg: require('./dialog/modaldlg'),
    eventbus: require('./events/eventbus'),
    tabs: require('./ui/tabs'),
    machineSettings: require('./config/machinesettings').machineSettings,
    preferences: require('./config/preferences').preferences,
    mill: require('./ui/mill'),
    lathe: require('./ui/lathe'),
    wifi: require('./config/wifi').wifiUI,
    settingsui: require('./config/settingsui'),
    ui: require('./ui/ui'),
    messagesui: require('./messages/messagesui'),
    connectdlg: require('./dialog/connectdlg'),
    socket: require('./http/socket'),
    http: require('./http/http'),
    styles: require('./ui/commonStyles'),
    theme: require('./ui/theme'),
    inputdlg: require('./dialog/inputdlg'),
    inits: [
      require('./messages/messages').initMessages,
      require('./machine/tools').initTools,
      require('./ui/program').initProgram,
      require('./machine/probe').initProbe,
      require('./http/socket').initSocket,
    ] as jest.Mock[],
  };
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

type Ctx = ReturnType<typeof load>;
const tabsAdded = (ctx: Ctx) => ctx.tabs.addTab.mock.calls.map((c: any[]) => c[0]);

beforeEach(() => {
  mockMachineType = 'MILL';
  mockTabs.manual = mockTabs.program = mockTabs.cam = mockTabs.tools = true;
  document.body.innerHTML = '';
});

describe('start', () => {
  test('importing main.ts only hooks window.onload: no listeners, no connection', () => {
    const ctx = load();
    expect(window.onload).toBe(ctx.main.start);
    ctx.inits.forEach(init => expect(init).not.toHaveBeenCalled());
    expect(ctx.eventbus.tabSelectChannel.register).not.toHaveBeenCalled();
    expect(ctx.connectdlg.ConnectDialog).not.toHaveBeenCalled();
  });

  test('registers every module\'s event listeners, in order, before connecting', () => {
    const ctx = load();
    const calls: string[] = [];
    const names = ['messages', 'tools', 'program', 'probe', 'socket'];
    ctx.inits.forEach((init, i) => init.mockImplementation(() => calls.push(names[i])));
    ctx.eventbus.tabSelectChannel.register.mockImplementation(() => calls.push('main'));
    ctx.connectdlg.ConnectDialog.mockImplementation(() => calls.push('connect'));

    ctx.main.start();

    expect(calls).toEqual(['messages', 'tools', 'program', 'probe', 'main', 'socket', 'connect']);
    expect(ctx.eventbus.tabSelectChannel.register).toHaveBeenCalledWith(expect.any(Function), 'main', -10);
  });

  test('asks for the server URL when none is configured, then connects', () => {
    const ctx = load();
    ctx.http.serverUrl.mockReturnValue('');

    ctx.main.start();

    expect(ctx.styles.registerClasses).toHaveBeenCalled();
    expect(ctx.theme.applyTheme).toHaveBeenCalledWith('saved-theme');
    expect(ctx.inputdlg.InputDialog).toHaveBeenCalledTimes(1);
    const [prompt, , placeholder, onValue] = ctx.inputdlg.InputDialog.mock.calls[0];
    expect(prompt).toBe('Please enter the server URL');
    expect(placeholder).toBe('http://fluidnc.local');
    expect(ctx.connectdlg.ConnectDialog).not.toHaveBeenCalled();

    onValue('http://192.168.1.10');
    expect(ctx.http.setServerUrl).toHaveBeenCalledWith('http://192.168.1.10');
    expect(ctx.connectdlg.ConnectDialog).toHaveBeenCalledTimes(1);
    ctx.http.serverUrl.mockReturnValue('http://fluidnc.local');
  });

  test('connects straight away when a server URL is configured', () => {
    const ctx = load();

    ctx.main.start();

    expect(ctx.inputdlg.InputDialog).not.toHaveBeenCalled();
    expect(ctx.connectdlg.ConnectDialog).toHaveBeenCalledTimes(1);
  });

  test('after the firmware handshake, loads preferences, applies the theme and opens the socket, which builds the UI', async () => {
    const ctx = load();
    ctx.main.start();
    const onConnect = ctx.connectdlg.ConnectDialog.mock.calls[0][0];
    const fw = {target: 'esp32', machine: 'MILL'};

    onConnect(fw);
    expect(ctx.machine.setMachineProperties).toHaveBeenCalledWith(fw);
    expect(ctx.preferences.load).toHaveBeenCalled();
    expect(ctx.socket.setupSocketWatchdog).not.toHaveBeenCalled();
    await flushPromises();
    expect(ctx.theme.applyTheme).toHaveBeenLastCalledWith('pref-theme');
    expect(ctx.socket.setupSocketWatchdog).toHaveBeenCalledWith(ctx.main.initUI);
  });
});

describe('initUI', () => {
  test('closes the connect dialog, loads machine settings, builds the UI and queries the controller', () => {
    const ctx = load();

    ctx.main.initUI();

    expect(ctx.modaldlg.closeModal).toHaveBeenCalledTimes(1);
    expect(ctx.machineSettings.load).toHaveBeenCalledTimes(1);
    expect(ctx.machine.requestModes).toHaveBeenCalledTimes(1);
    expect(ctx.machine.askMachineBbox).toHaveBeenCalledTimes(1);
    expect(ctx.tabs.addTab).toHaveBeenCalled();
  });

  test('keeps the dialog open for unconfigured targets (???)', () => {
    const ctx = load();
    ctx.firmware.target = '???';
    ctx.firmware.authentication = true;

    ctx.main.initUI();

    expect(ctx.modaldlg.closeModal).not.toHaveBeenCalled();
    expect(ctx.machineSettings.load).toHaveBeenCalled();
    expect(ctx.tabs.addTab).toHaveBeenCalled();
  });

  test('a failed machine settings load is caught: no unhandled rejection, the UI is still built', async () => {
    const ctx = load();
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      ctx.machineSettings.load.mockImplementationOnce(() => Promise.reject(new Error('config.yaml: 404')));

      expect(() => ctx.main.initUI()).not.toThrow();
      await new Promise(resolve => setTimeout(resolve, 0));  // unhandled rejections are reported by now

      expect(unhandled).not.toHaveBeenCalled();
      expect(ctx.tabs.addTab).toHaveBeenCalled();
      expect(ctx.machine.requestModes).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('builds the UI only once across reconnects but re-queries the controller each time', () => {
    const ctx = load();

    ctx.main.initUI();
    const tabCount = ctx.tabs.addTab.mock.calls.length;
    ctx.main.initUI();

    expect(ctx.tabs.addTab).toHaveBeenCalledTimes(tabCount);
    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledTimes(1);
    expect(document.body.querySelectorAll('#main-menu')).toHaveLength(1);
    expect(ctx.machine.requestModes).toHaveBeenCalledTimes(2);
    expect(ctx.machine.askMachineBbox).toHaveBeenCalledTimes(2);
  });
});

describe('buildUI', () => {
  test('mill: adds all tabs in order with the messages sidebar and overlay, then selects the default tab', () => {
    const ctx = load();

    ctx.main.initUI();

    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(ctx.lathe.LatheUI).not.toHaveBeenCalled();
    const tabs = tabsAdded(ctx);
    expect(tabs.map((t: any) => [t.name, t.icon, t.title])).toEqual([
      ['Manual', 'person', 'Manual Operation'],
      ['Program', 'playCircle', 'CNC Program'],
      ['CAM', 'cam', 'CAM'],
      ['Tools', 'tools', 'Tool Table'],
      ['Settings', 'cog', 'Settings'],
      ['WiFi', 'wifi', 'WiFi'],
      ['Preferences', 'prefs', 'Preferences'],
    ]);
    expect(tabs[0].content.id).toBe('mill-manual');
    expect(tabs[1].content.id).toBe('mill-program');
    expect(tabs[2].content.id).toBe('mill-cam');
    expect(tabs[3].content.id).toBe('mill-tools');

    const button = ctx.messagesui.messagesSidebarButton.mock.results[0].value;
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledWith(button);
    expect(document.body.querySelector('#main-menu')).not.toBeNull();
    expect(ctx.messagesui.mountMessagesOverlay).toHaveBeenCalledWith(document.body, expect.any(Function));
    // the overlay gets each tab's anchor by tab id
    const anchorOf = ctx.messagesui.mountMessagesOverlay.mock.calls[0][1];
    expect(anchorOf('Manual').id).toBe('mill-manual-dro');
    expect(anchorOf('Program').id).toBe('mill-program-dro');
    expect(anchorOf('CAM')).toBeUndefined();
    expect(anchorOf('Tools')).toBeUndefined();
    expect(anchorOf('Settings')).toBeUndefined();
    expect(ctx.tabs.selectTab).toHaveBeenCalledWith('Program');
  });

  test('settings, WiFi and preferences tabs are locked while running; machine tabs are not', () => {
    const ctx = load();
    ctx.main.initUI();
    const tabs = tabsAdded(ctx);

    expect(tabs.slice(0, 4).map((t: any) => t.content.dataset.unsafe)).toEqual([undefined, undefined, undefined, undefined]);
    expect(tabs.slice(4).map((t: any) => t.content.dataset.unsafe)).toEqual(['true', 'true', 'true']);
    expect(ctx.ui.unsafeWhileRunning).toHaveBeenCalledTimes(3);
  });

  test('wires settings UIs and tab selection callbacks', () => {
    const ctx = load();
    ctx.main.initUI();
    const tabs = tabsAdded(ctx);
    const SettingsUI = ctx.settingsui.SettingsUI;

    expect(SettingsUI.mock.calls).toEqual([
      [ctx.preferences, 'preferences', {title: 'Preferences', mode: 'auto'}],
      [ctx.machineSettings, 'machineSettings', {title: 'Machine Settings', mode: 'save', filters: true}],
    ]);
    const [preferencesUI, machineSettingsUI] = SettingsUI.mock.instances;
    expect(tabs[4].content.id).toBe('machineSettings-ui');
    expect(tabs[6].content.id).toBe('preferences-ui');

    expect(tabs[0].onSelect).toBeUndefined();
    expect(tabs[1].onSelect).toBeUndefined();
    expect(tabs[2].onSelect).toBe(mockCamSelect);  // the CAM page attaches its 3D viewer
    expect(tabs[3].onSelect).toBe(ctx.tools.requestTools);
    // the tab pages' primary actions go to their tabs
    expect(tabs[0].primaryAction).toBe(mockPrimaryActions.manual);
    expect(tabs[1].primaryAction).toBeUndefined();
    expect(tabs[2].primaryAction).toBeUndefined();
    expect(tabs[3].primaryAction).toBeUndefined();

    tabs[4].onSelect();
    expect(machineSettingsUI.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[5].onSelect();
    expect(ctx.wifi.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[6].onSelect();
    expect(preferencesUI.loadAndDisplay).toHaveBeenCalledTimes(1);
  });

  test('lathe: uses LatheUI, no messages sidebar button or overlay', () => {
    mockMachineType = 'LATHE';
    const ctx = load();

    ctx.main.initUI();

    expect(ctx.lathe.LatheUI).toHaveBeenCalledTimes(1);
    expect(ctx.mill.MillUI).not.toHaveBeenCalled();
    expect(tabsAdded(ctx)[0].content.id).toBe('lathe-manual');
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledWith(undefined);
    expect(ctx.messagesui.messagesSidebarButton).not.toHaveBeenCalled();
    expect(ctx.messagesui.mountMessagesOverlay).not.toHaveBeenCalled();
  });

  test('skips machine tabs the UI does not provide', () => {
    mockTabs.manual = false;
    mockTabs.program = false;
    mockTabs.cam = false;
    mockTabs.tools = false;
    const ctx = load();

    ctx.main.initUI();

    expect(tabsAdded(ctx).map((t: any) => t.name)).toEqual(['Settings', 'WiFi', 'Preferences']);
  });

  test('selected tab content is appended to the app container', () => {
    const ctx = load();
    ctx.main.start();
    expect(ctx.eventbus.tabSelectChannel.register).toHaveBeenCalledWith(expect.any(Function), 'main', -10);
    const listener = ctx.eventbus.tabSelectChannel.register.mock.calls[0][0];
    ctx.main.initUI();

    const content = document.createElement('section');
    listener({content});

    expect(content.parentElement).toBe(document.body);
  });
});

describe('page guards', () => {
  test.each(['Hold', 'Run', 'Jog', 'Home'])('blocks page unload while the machine is in %s', state => {
    const ctx = load();
    ctx.main.start();
    ctx.machine.currentState.name = state;
    const event = new Event('beforeunload', {cancelable: true});

    (window.onbeforeunload as any)(event);

    expect(event.defaultPrevented).toBe(true);
  });

  test.each(['Idle', 'Alarm', 'Check', 'Sleep'])('allows page unload in %s', state => {
    const ctx = load();
    ctx.main.start();
    ctx.machine.currentState.name = state;
    const event = new Event('beforeunload', {cancelable: true});

    (window.onbeforeunload as any)(event);

    expect(event.defaultPrevented).toBe(false);
  });

  test('suppresses the browser context menu', () => {
    const spy = jest.spyOn(document, 'addEventListener');
    try {
      load().main.start();
      const call = spy.mock.calls.find(c => c[0] === 'contextmenu');
      expect(call).toBeDefined();
      const event = new Event('contextmenu', {cancelable: true});
      (call![1] as EventListener)(event);
      expect(event.defaultPrevented).toBe(true);
    } finally {
      spy.mockRestore();
    }

    const event = new MouseEvent('contextmenu', {cancelable: true, bubbles: true});
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
