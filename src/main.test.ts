export {};

// Tests for the top-level UI composition (initUI/buildUI) and the global page guards in main.ts.
// main.ts keeps the app container in module state and builds the UI only once, so each test
// loads a fresh copy of the module with lightweight mocks of the UI building blocks.

let mockMachineType = 'MILL';

jest.mock('./dialog/connectdlg', () => ({firmware: {authentication: false, target: 'esp32'}}));
jest.mock('./machine/machine', () => ({
  MILL: 'MILL',
  get machine() {
    return mockMachineType;
  },
  currentState: {name: 'Idle'},
  askMachineBbox: jest.fn(),
  requestModes: jest.fn(),
}));
jest.mock('./machine/tools', () => ({requestTools: jest.fn()}));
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
  Tab: jest.fn().mockImplementation(function (this: any, name, icon, title, content, onSelect) {
    Object.assign(this, {name, icon, title, content, onSelect});
  }),
}));
jest.mock('./config/machinesettings', () => ({machineSettings: {load: jest.fn(), id: 'machineSettings'}}));
jest.mock('./config/preferences', () => ({
  preferences: {defaultTab: jest.fn(() => 'Program'), id: 'preferences'},
  TAB_MANUAL: 'Manual',
  TAB_PROGRAM: 'Program',
  TAB_TOOLS: 'Tools',
  TAB_WIFI: 'WiFi',
  TAB_SETTINGS: 'Settings',
  TAB_PREFERENCES: 'Preferences',
}));
jest.mock('./ui/icons', () => ({
  Icon: {person: 'person', playCircle: 'playCircle', tools: 'tools', cog: 'cog', wifi: 'wifi', prefs: 'prefs'},
}));

const mockTabs = {manual: true, program: true, tools: true};
function mockMachineUI(kind: string) {
  return jest.fn().mockImplementation(function (this: any) {
    this.kind = kind;
    this.manualTab = () => (mockTabs.manual ? Object.assign(document.createElement('div'), {id: `${kind}-manual`}) : null);
    this.programTab = () => (mockTabs.program ? Object.assign(document.createElement('div'), {id: `${kind}-program`}) : null);
    this.toolsTab = () => (mockTabs.tools ? Object.assign(document.createElement('div'), {id: `${kind}-tools`}) : null);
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
  };
}

type Ctx = ReturnType<typeof load>;
const tabsAdded = (ctx: Ctx) => ctx.tabs.addTab.mock.calls.map((c: any[]) => c[0]);

beforeEach(() => {
  mockMachineType = 'MILL';
  mockTabs.manual = mockTabs.program = mockTabs.tools = true;
  document.body.innerHTML = '';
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
      ['Tools', 'tools', 'Tool Table'],
      ['Settings', 'cog', 'Settings'],
      ['WiFi', 'wifi', 'WiFi'],
      ['Preferences', 'prefs', 'Preferences'],
    ]);
    expect(tabs[0].content.id).toBe('mill-manual');
    expect(tabs[1].content.id).toBe('mill-program');
    expect(tabs[2].content.id).toBe('mill-tools');

    const button = ctx.messagesui.messagesSidebarButton.mock.results[0].value;
    expect(ctx.tabs.createMainMenu).toHaveBeenCalledWith(button);
    expect(document.body.querySelector('#main-menu')).not.toBeNull();
    expect(ctx.messagesui.mountMessagesOverlay).toHaveBeenCalledWith(document.body);
    expect(ctx.tabs.selectTab).toHaveBeenCalledWith('Program');
  });

  test('settings, WiFi and preferences tabs are locked while running; machine tabs are not', () => {
    const ctx = load();
    ctx.main.initUI();
    const tabs = tabsAdded(ctx);

    expect(tabs.slice(0, 3).map((t: any) => t.content.dataset.unsafe)).toEqual([undefined, undefined, undefined]);
    expect(tabs.slice(3).map((t: any) => t.content.dataset.unsafe)).toEqual(['true', 'true', 'true']);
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
    expect(tabs[3].content.id).toBe('machineSettings-ui');
    expect(tabs[5].content.id).toBe('preferences-ui');

    expect(tabs[0].onSelect).toBeUndefined();
    expect(tabs[1].onSelect).toBeUndefined();
    expect(tabs[2].onSelect).toBe(ctx.tools.requestTools);

    tabs[3].onSelect();
    expect(machineSettingsUI.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[4].onSelect();
    expect(ctx.wifi.loadAndDisplay).toHaveBeenCalledTimes(1);
    tabs[5].onSelect();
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
    mockTabs.tools = false;
    const ctx = load();

    ctx.main.initUI();

    expect(tabsAdded(ctx).map((t: any) => t.name)).toEqual(['Settings', 'WiFi', 'Preferences']);
  });

  test('selected tab content is appended to the app container', () => {
    const ctx = load();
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
    ctx.machine.currentState.name = state;
    const event = new Event('beforeunload', {cancelable: true});

    (window.onbeforeunload as any)(event);

    expect(event.defaultPrevented).toBe(true);
  });

  test.each(['Idle', 'Alarm', 'Check', 'Sleep'])('allows page unload in %s', state => {
    const ctx = load();
    ctx.machine.currentState.name = state;
    const event = new Event('beforeunload', {cancelable: true});

    (window.onbeforeunload as any)(event);

    expect(event.defaultPrevented).toBe(false);
  });

  test('suppresses the browser context menu', () => {
    const spy = jest.spyOn(document, 'addEventListener');
    try {
      load();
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
