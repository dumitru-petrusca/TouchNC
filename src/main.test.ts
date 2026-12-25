export {};

// Tests for startup (start/handshake), the top-level UI composition (buildUI), what runs on each
// connection (onConnected) and the global page guards in main.ts. main.ts keeps the app container in
// module state and builds the UI only once, so each test loads a fresh copy of the module with
// lightweight mocks of the building blocks.

let mockMachineType = 'MILL';

jest.mock('./http/firmware', () => ({
  requestFirmware: jest.fn(() => new Promise(() => {})),
  cachedMachine: jest.fn(() => ({machine: 'MILL', axes: 3})),
  cacheMachine: jest.fn(() => true),
}));
jest.mock('./http/connection', () => ({isOffline: jest.fn(() => true)}));
jest.mock('./ui/feedback', () => ({initTouchFeedback: jest.fn()}));
jest.mock('./config/microphoneRow', () => ({microphoneRow: jest.fn()}));
jest.mock('./fs/dropboxAccount', () => ({dropboxAccountRow: jest.fn()}));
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
jest.mock('./cam/machineProfile', () => ({loadMachineProfile: jest.fn(() => Promise.resolve())}));
jest.mock('./events/eventbus', () => ({tabSelectChannel: {register: jest.fn()}, connectionChannel: {register: jest.fn()}}));
jest.mock('./ui/navBar', () => ({navMenuItems: () => ['menu-items']}));
jest.mock('./ui/tabs', () => ({
  addTab: jest.fn(),
  createMainMenu: jest.fn(() => {
    const menu = document.createElement('nav');
    menu.id = 'main-menu';
    return menu;
  }),
  showFirstTab: jest.fn(),
  setTabsOffline: jest.fn(),
  Tab: jest.fn().mockImplementation(function (this: any, name, icon, title, content, onSelect, primaryAction) {
    Object.assign(this, {name, icon, title, content, onSelect, primaryAction});
  }),
}));
jest.mock('./config/machinesettings', () => ({machineSettings: {load: jest.fn(() => Promise.resolve()), id: 'machineSettings'}}));
jest.mock('./config/preferences', () => ({
  preferences: {
    defaultTab: jest.fn(() => 'Program'),
    id: 'preferences',
    loadCached: jest.fn(),
    reload: jest.fn(() => Promise.resolve()),
    theme: jest.fn(() => 'pref-theme'),
  },
  TAB_MANUAL: 'Manual',
  TAB_PROGRAM: 'Program',
  TAB_CAM: 'CAM',
  TAB_TOOLS: 'Tools',
  TAB_FEEDS: 'FS',
  TAB_WIFI: 'WiFi',
  TAB_SETTINGS: 'Settings',
  TAB_PREFERENCES: 'Preferences',
}));
jest.mock('./ui/icons', () => ({
  Icon: {manual: 'manual', playCircle: 'playCircle', cam: 'cam', tools: 'tools', feeds: 'feeds', cog: 'cog', wifi: 'wifi', prefs: 'prefs'},
}));

const mockTabs = {manual: true, program: true, cam: true, tools: true, feeds: true};
const mockCamSelect = jest.fn();
// the tab pages' primary (run button) actions: only the manual page has one
const mockPrimaryActions: Record<string, (() => undefined) | undefined> = {manual: () => undefined};
function mockMachineUI(kind: string) {
  return jest.fn().mockImplementation(function (this: any) {
    this.kind = kind;
    // the manual and program pages have an overlay anchor (their DRO), the tools/cam/feeds pages none
    const page = (id: string) => ({
      content: Object.assign(document.createElement('div'), {id: `${kind}-${id}`}),
      primaryAction: mockPrimaryActions[id],
      anchor: id == 'tools' || id == 'cam' || id == 'feeds' ? undefined : Object.assign(document.createElement('div'), {id: `${kind}-${id}-dro`}),
      onSelect: id == 'cam' ? mockCamSelect : undefined,
    });
    this.manualTab = () => (mockTabs.manual ? page('manual') : null);
    this.programTab = () => (mockTabs.program ? page('program') : null);
    this.camTab = () => (mockTabs.cam ? page('cam') : null);
    this.toolsTab = () => (mockTabs.tools ? page('tools') : null);
    this.feedsTab = () => (mockTabs.feeds ? page('feeds') : null);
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
jest.mock('./messages/messages', () => ({initMessages: jest.fn(), messages: {warning: jest.fn()}}));
jest.mock('./ui/program', () => ({initProgram: jest.fn()}));
jest.mock('./machine/probe', () => ({initProbe: jest.fn()}));
jest.mock('./machine/workZeroProbe', () => ({initWorkZeroProbe: jest.fn()}));
jest.mock('./machine/flightRecorder', () => ({initFlightRecorder: jest.fn()}));
jest.mock('./ui/toolHolderDialog', () => ({initPhoneCapture: jest.fn()}));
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
    firmware: require('./http/firmware'),
    connection: require('./http/connection'),
    messages: require('./messages/messages').messages,
    machine: require('./machine/machine'),
    tools: require('./machine/tools'),
    machineProfile: require('./cam/machineProfile'),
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
      require('./machine/workZeroProbe').initWorkZeroProbe,
      require('./machine/flightRecorder').initFlightRecorder,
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
  mockTabs.manual = mockTabs.program = mockTabs.cam = mockTabs.tools = mockTabs.feeds = true;
  document.body.innerHTML = '';
});

describe('start', () => {
  test('importing main.ts only hooks window.onload: no listeners, no connection', () => {
    const ctx = load();
    expect(window.onload).toBe(ctx.main.start);
    ctx.inits.forEach(init => expect(init).not.toHaveBeenCalled());
    expect(ctx.eventbus.tabSelectChannel.register).not.toHaveBeenCalled();
    expect(ctx.firmware.requestFirmware).not.toHaveBeenCalled();
  });

  test('registers every module\'s event listeners, in order, before building the UI and connecting', () => {
    const ctx = load();
    const calls: string[] = [];
    const names = ['messages', 'tools', 'program', 'probe', 'workZeroProbe', 'flightRecorder', 'socket'];
    ctx.inits.forEach((init, i) => init.mockImplementation(() => calls.push(names[i])));
    ctx.eventbus.tabSelectChannel.register.mockImplementation(() => calls.push('main'));
    ctx.mill.MillUI.mockImplementationOnce(function (this: any) {
      calls.push('ui');
      this.manualTab = this.programTab = this.camTab = this.toolsTab = this.feedsTab = () => null;
    });
    ctx.firmware.requestFirmware.mockImplementation(() => {
      calls.push('connect');
      return new Promise(() => {});
    });

    ctx.main.start();

    expect(calls).toEqual(['messages', 'tools', 'program', 'probe', 'workZeroProbe', 'flightRecorder', 'main', 'socket', 'ui', 'connect']);
    expect(ctx.eventbus.tabSelectChannel.register).toHaveBeenCalledWith(expect.any(Function), 'main', -10);
  });

  test('[E165] [R2] [R220] builds the UI at once from the cached machine and preferences, without a dialog', () => {
    const ctx = load();
    ctx.firmware.cachedMachine.mockReturnValue({machine: 'MILL', axes: 4});

    ctx.main.start();

    expect(ctx.machine.setMachineProperties).toHaveBeenCalledWith({machine: 'MILL', axes: 4});
    expect(ctx.preferences.loadCached).toHaveBeenCalled();
    expect(ctx.theme.applyTheme).toHaveBeenLastCalledWith('pref-theme');
    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('#main-menu')).not.toBeNull();
    // offline: the first tab is chosen by the tab module, returning to the Default Tab on connect
    expect(ctx.tabs.showFirstTab).toHaveBeenCalledWith(expect.any(Function), true);
    expect(ctx.tabs.showFirstTab.mock.calls[0][0]()).toBe('Program');
    expect(document.body.querySelector('.modal, dialog')).toBeNull();
    expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(1);
  });

  test('[R220] connection changes lock and unlock the machine tabs', () => {
    const ctx = load();
    ctx.main.start();
    const [listener, name] = ctx.eventbus.connectionChannel.register.mock.calls[0];
    expect(name).toBe('tabs');

    listener(true);
    expect(ctx.tabs.setTabsOffline).toHaveBeenLastCalledWith(false);
    listener(false);
    expect(ctx.tabs.setTabsOffline).toHaveBeenLastCalledWith(true);
  });

  test('asks for the server URL when none is configured (UI already built), then connects', () => {
    const ctx = load();
    ctx.http.serverUrl.mockReturnValue('');

    ctx.main.start();

    expect(ctx.styles.registerClasses).toHaveBeenCalled();
    expect(ctx.theme.applyTheme).toHaveBeenCalledWith('saved-theme');
    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(ctx.inputdlg.InputDialog).toHaveBeenCalledTimes(1);
    const [prompt, , placeholder, onValue] = ctx.inputdlg.InputDialog.mock.calls[0];
    expect(prompt).toBe('Please enter the server URL');
    expect(placeholder).toBe('http://fluidnc.local');
    expect(ctx.firmware.requestFirmware).not.toHaveBeenCalled();

    onValue('http://192.168.1.10');
    expect(ctx.http.setServerUrl).toHaveBeenCalledWith('http://192.168.1.10');
    expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(1);
    ctx.http.serverUrl.mockReturnValue('http://fluidnc.local');
  });

  test('connects straight away when a server URL is configured', () => {
    const ctx = load();

    ctx.main.start();

    expect(ctx.inputdlg.InputDialog).not.toHaveBeenCalled();
    expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(1);
  });

  test('[R2] after the firmware handshake, caches the machine, reloads preferences, applies the theme and opens the socket', async () => {
    const ctx = load();
    ctx.firmware.requestFirmware.mockResolvedValue({machine: 'MILL', axes: 3, port: 81});

    ctx.main.start();
    await flushPromises();

    expect(ctx.firmware.cacheMachine).toHaveBeenCalledWith({machine: 'MILL', axes: 3});
    expect(ctx.preferences.reload).toHaveBeenCalled();
    expect(ctx.theme.applyTheme).toHaveBeenLastCalledWith('pref-theme');
    expect(ctx.socket.setupSocketWatchdog).toHaveBeenCalledWith(ctx.main.onConnected);
    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);  // the UI is not rebuilt
  });

  test('[E165] [R2] an unreachable controller logs once and is retried every 2 s, without an alert', async () => {
    jest.useFakeTimers();
    try {
      const ctx = load();
      ctx.firmware.requestFirmware.mockRejectedValue(new Error('Failed to fetch'));

      ctx.main.start();
      await flushPromises();
      expect(ctx.messages.warning).toHaveBeenCalledWith('Cannot reach FluidNC at http://fluidnc.local; retrying every 2 s');

      jest.advanceTimersByTime(1999);
      expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(2);
      await flushPromises();
      jest.advanceTimersByTime(2000);
      expect(ctx.firmware.requestFirmware).toHaveBeenCalledTimes(3);
      await flushPromises();
      expect(ctx.messages.warning).toHaveBeenCalledTimes(1);
      expect(ctx.inputdlg.InputDialog).not.toHaveBeenCalled();

      // the controller appears: preferences and socket follow
      ctx.firmware.requestFirmware.mockResolvedValue({machine: 'MILL', axes: 3, port: 81});
      jest.advanceTimersByTime(2000);
      await flushPromises();
      expect(ctx.socket.setupSocketWatchdog).toHaveBeenCalledWith(ctx.main.onConnected);
    } finally {
      jest.useRealTimers();
    }
  });

  test('[E166] [R2] a controller of another machine type caches it and reloads the page once', async () => {
    const ctx = load();
    const reload = jest.spyOn(ctx.main.page, 'reload').mockImplementation(() => {});
    ctx.firmware.requestFirmware.mockResolvedValue({machine: 'LATHE', axes: 3, port: 81});

    ctx.main.start();
    await flushPromises();

    expect(ctx.firmware.cacheMachine).toHaveBeenCalledWith({machine: 'LATHE', axes: 3});
    expect(reload).toHaveBeenCalledTimes(1);
    expect(ctx.preferences.reload).not.toHaveBeenCalled();
    expect(ctx.socket.setupSocketWatchdog).not.toHaveBeenCalled();
  });

  test('[R2] another axis count reloads too; when it cannot be cached the built UI stays (no reload loop)', async () => {
    const ctx = load();
    const reload = jest.spyOn(ctx.main.page, 'reload').mockImplementation(() => {});
    ctx.firmware.requestFirmware.mockResolvedValue({machine: 'MILL', axes: 4, port: 81});
    ctx.firmware.cacheMachine.mockReturnValue(false);

    ctx.main.start();
    await flushPromises();

    expect(reload).not.toHaveBeenCalled();
    expect(ctx.socket.setupSocketWatchdog).toHaveBeenCalledWith(ctx.main.onConnected);
  });
});

describe('onConnected', () => {
  test('[R3] loads machine settings and queries the controller, without rebuilding the UI', () => {
    const ctx = load();
    ctx.main.start();

    ctx.main.onConnected();
    ctx.main.onConnected();

    expect(ctx.machineSettings.load).toHaveBeenCalledTimes(2);
    expect(ctx.machine.requestModes).toHaveBeenCalledTimes(2);
    expect(ctx.machine.askMachineBbox).toHaveBeenCalledTimes(2);
    expect(ctx.tools.requestTools).toHaveBeenCalledTimes(2);
    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledTimes(1);
    expect(document.body.querySelectorAll('#main-menu')).toHaveLength(1);
  });

  test('a failed machine settings load is caught: no unhandled rejection', async () => {
    const ctx = load();
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      ctx.machineSettings.load.mockImplementationOnce(() => Promise.reject(new Error('config.yaml: 404')));

      expect(() => ctx.main.onConnected()).not.toThrow();
      await new Promise(resolve => setTimeout(resolve, 0));  // unhandled rejections are reported by now

      expect(unhandled).not.toHaveBeenCalled();
      expect(ctx.machine.requestModes).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('buildUI', () => {
  test('[P1] [R32] mill: adds all tabs in order with the messages sidebar and overlay, then selects the default tab', () => {
    const ctx = load();

    ctx.main.start();

    expect(ctx.mill.MillUI).toHaveBeenCalledTimes(1);
    expect(ctx.lathe.LatheUI).not.toHaveBeenCalled();
    const tabs = tabsAdded(ctx);
    expect(tabs.map((t: any) => [t.name, t.icon, t.title])).toEqual([
      ['Manual', 'manual', 'Manual Operation'],
      ['Program', 'playCircle', 'CNC Program'],
      ['CAM', 'cam', 'CAM'],
      ['Tools', 'tools', 'Tool Table'],
      ['FS', 'feeds', 'Feeds & Speeds'],
      ['Settings', 'cog', 'Settings'],
      ['WiFi', 'wifi', 'WiFi'],
      ['Preferences', 'prefs', 'Preferences'],
    ]);
    expect(tabs[0].content.id).toBe('mill-manual');
    expect(tabs[1].content.id).toBe('mill-program');
    expect(tabs[2].content.id).toBe('mill-cam');
    expect(tabs[3].content.id).toBe('mill-tools');
    expect(tabs[4].content.id).toBe('mill-feeds');

    const button = ctx.messagesui.messagesSidebarButton.mock.results[0].value;
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledWith(['menu-items'], button);
    expect(document.body.querySelector('#main-menu')).not.toBeNull();
    expect(ctx.messagesui.mountMessagesOverlay).toHaveBeenCalledWith(document.body, expect.any(Function));
    // the overlay gets each tab's anchor by tab id
    const anchorOf = ctx.messagesui.mountMessagesOverlay.mock.calls[0][1];
    expect(anchorOf('Manual').id).toBe('mill-manual-dro');
    expect(anchorOf('Program').id).toBe('mill-program-dro');
    expect(anchorOf('CAM')).toBeUndefined();
    expect(anchorOf('Tools')).toBeUndefined();
    expect(anchorOf('FS')).toBeUndefined();
    expect(anchorOf('Settings')).toBeUndefined();
    expect(ctx.tabs.showFirstTab).toHaveBeenCalledWith(expect.any(Function), true);
  });

  test('settings, WiFi and preferences tabs are locked while running; machine tabs are not', () => {
    const ctx = load();
    ctx.main.start();
    const tabs = tabsAdded(ctx);

    expect(tabs.slice(0, 5).map((t: any) => t.content.dataset.unsafe)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(tabs.slice(5).map((t: any) => t.content.dataset.unsafe)).toEqual(['true', 'true', 'true']);
    expect(ctx.ui.unsafeWhileRunning).toHaveBeenCalledTimes(3);
  });

  test('[R265] wires settings UIs and tab selection callbacks', () => {
    const ctx = load();
    ctx.main.start();
    const tabs = tabsAdded(ctx);
    const SettingsUI = ctx.settingsui.SettingsUI;

    expect(SettingsUI.mock.calls).toEqual([
      [ctx.preferences, 'preferences', {title: 'Preferences', mode: 'auto', paneExtras: {'/ai': expect.any(Function), '/dropbox': expect.any(Function)}}],
      [ctx.machineSettings, 'machineSettings', {title: 'Settings', mode: 'save', filters: true}],
    ]);
    const [preferencesUI, machineSettingsUI] = SettingsUI.mock.instances;
    expect(tabs[5].content.id).toBe('machineSettings-ui');
    expect(tabs[7].content.id).toBe('preferences-ui');

    expect(tabs[0].onSelect).toBeUndefined();
    expect(tabs[1].onSelect).toBeUndefined();
    expect(tabs[2].onSelect).toBe(mockCamSelect);  // the CAM page attaches its 3D viewer
    expect(tabs[3].onSelect).toBe(ctx.tools.requestTools);
    // the tab pages' primary actions go to their tabs
    expect(tabs[0].primaryAction).toBe(mockPrimaryActions.manual);
    expect(tabs[1].primaryAction).toBeUndefined();
    expect(tabs[2].primaryAction).toBeUndefined();
    expect(tabs[3].primaryAction).toBeUndefined();
    expect(tabs[4].primaryAction).toBeUndefined();

    tabs[4].onSelect();
    expect(ctx.machineProfile.loadMachineProfile).toHaveBeenCalledTimes(1);
    tabs[5].onSelect();
    expect(machineSettingsUI.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[6].onSelect();
    expect(ctx.wifi.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[7].onSelect();
    expect(preferencesUI.loadAndDisplay).toHaveBeenCalledTimes(1);
  });

  test('[P1] [R32] lathe: uses LatheUI, no messages sidebar button or overlay', () => {
    mockMachineType = 'LATHE';
    const ctx = load();

    ctx.main.start();

    expect(ctx.lathe.LatheUI).toHaveBeenCalledTimes(1);
    expect(ctx.mill.MillUI).not.toHaveBeenCalled();
    expect(tabsAdded(ctx)[0].content.id).toBe('lathe-manual');
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledWith(['menu-items'], undefined);
    expect(ctx.messagesui.messagesSidebarButton).not.toHaveBeenCalled();
    expect(ctx.messagesui.mountMessagesOverlay).not.toHaveBeenCalled();
  });

  test('skips machine tabs the UI does not provide', () => {
    mockTabs.manual = false;
    mockTabs.program = false;
    mockTabs.cam = false;
    mockTabs.tools = false;
    mockTabs.feeds = false;
    const ctx = load();

    ctx.main.start();

    expect(tabsAdded(ctx).map((t: any) => t.name)).toEqual(['Settings', 'WiFi', 'Preferences']);
  });

  test('selected tab content is appended to the app container', () => {
    const ctx = load();
    ctx.main.start();
    expect(ctx.eventbus.tabSelectChannel.register).toHaveBeenCalledWith(expect.any(Function), 'main', -10);
    const listener = ctx.eventbus.tabSelectChannel.register.mock.calls[0][0];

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
