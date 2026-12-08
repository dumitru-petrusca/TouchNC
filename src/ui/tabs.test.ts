import './ui';
import './icons';
import './button';

jest.mock('../dialog/statusdlg', () => ({StatusDialog: jest.fn()}));

type TabsModule = typeof import('./tabs');
type EventBus = typeof import('../events/eventbus');
type StatusDlgModule = {StatusDialog: jest.Mock};

/** Fresh copies of tabs.ts (its tab registry and selection are module state) and the matching event bus. */
function load() {
  let tabs!: TabsModule, bus!: EventBus, status!: StatusDlgModule, icons!: typeof import('./icons');
  jest.isolateModules(() => {
    require('./ui');
    icons = require('./icons');
    require('./button');
    bus = require('../events/eventbus');
    status = require('../dialog/statusdlg');
    tabs = require('./tabs');
  });
  return {...tabs, ...bus, StatusDialog: status.StatusDialog, Icon: icons.Icon};
}

/**
 * jsdom's CSSStyleDeclaration drops `background: var(--bg)` (it can't parse var() in the shorthand), while
 * browsers keep it. Shadow the property with a plain field so the value tabs.ts assigns can be observed.
 */
function observeBackground(e: HTMLElement) {
  Object.defineProperty(e.style, 'background', {value: '', writable: true, configurable: true});
}

function content(id: string) {
  const e = document.createElement('div');
  e.id = id;
  return e;
}

describe('tabs', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  /** Sets up Manual/Program/Settings tabs and the main menu, with the selected tab content shown in an app div. */
  function setup(footer?: HTMLElement) {
    const m = load();
    const app = document.createElement('div');
    document.body.appendChild(app);
    const events: {tabId: string, content: HTMLElement}[] = [];
    m.tabSelectChannel.register(e => {
      events.push(e);
      app.appendChild(e.content);
    });
    const onProgram = jest.fn();
    const manual = new m.Tab('Manual', m.Icon.person, 'Manual Operation', content('manual-content'));
    const program = new m.Tab('Program', m.Icon.playCircle, 'CNC Program', content('program-content'), onProgram);
    const settings = new m.Tab('Settings', m.Icon.cog, 'Settings', content('settings-content'));
    m.addTab(manual);
    m.addTab(program);
    m.addTab(settings);
    const menu = m.createMainMenu(footer);
    document.body.appendChild(menu);
    menu.querySelectorAll<HTMLElement>('.tabs > button').forEach(observeBackground);
    return {m, app, events, onProgram, menu, manual, program, settings};
  }

  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;

  test('Tab holds its id, title, content and a 50px menu icon', () => {
    const m = load();
    const c = content('c');
    const tab = new m.Tab('Tools', m.Icon.tools, 'Tool Table', c);
    expect(tab.id).toBe('Tools');
    expect(tab.title).toBe('Tool Table');
    expect(tab.getContent()).toBe(c);
    expect(tab.icon.tagName.toLowerCase()).toBe('svg');
    expect(tab.icon.getAttribute('width')).toBe('50px');
    expect(tab.icon.getAttribute('height')).toBe('50px');
    expect(tab.onSelect).toBeUndefined();
  });

  test('Tab.select() announces the tab on tabSelectChannel and runs its onSelect hook', () => {
    const m = load();
    const received: any[] = [];
    m.tabSelectChannel.register(e => received.push(e));
    const onSelect = jest.fn();
    const c = content('c');
    new m.Tab('Tools', m.Icon.tools, 'Tool Table', c, onSelect).select();
    expect(received.length).toBe(1);
    expect(received[0]).toBeInstanceOf(m.TabSelectEvent);
    expect(received[0].tabId).toBe('Tools');
    expect(received[0].content).toBe(c);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test('the main menu has the logo tile, then one button per tab in insertion order, then the footer', () => {
    const footer = content('footer');
    const {menu} = setup(footer);
    expect(menu.className).toBe('mainMenu');
    expect(menu.children.length).toBe(3);
    const [logo, tabsPanel, last] = Array.from(menu.children) as HTMLElement[];

    expect(logo.tagName).toBe('BUTTON');
    expect(logo.classList.contains('logoTile')).toBe(true);
    expect(logo.title).toBe('TouchNC');
    expect(logo.style.padding).toBe('0px');
    expect(logo.textContent).toBe('TouchNC');
    expect(logo.querySelector('.logoText')!.children.length).toBe(2);

    expect(tabsPanel.className).toBe('tabs');
    const tabButtons = Array.from(tabsPanel.children) as HTMLButtonElement[];
    expect(tabButtons.map(b => b.id)).toEqual(['Manual', 'Program', 'Settings']);
    expect(tabButtons.map(b => b.title)).toEqual(['Manual Operation', 'CNC Program', 'Settings']);
    expect(tabButtons.every(b => b.querySelector('svg.menuIcon') != null)).toBe(true);

    expect(last).toBe(footer);
  });

  test('without a footer the main menu has only the logo and the tab buttons', () => {
    const {menu} = setup();
    expect(menu.children.length).toBe(2);
  });

  test('clicking the logo opens the status dialog', () => {
    const {m, menu} = setup();
    expect(m.StatusDialog).not.toHaveBeenCalled();
    (menu.querySelector('.logoTile') as HTMLElement).click();
    expect(m.StatusDialog).toHaveBeenCalledTimes(1);
  });

  test('selectTab swaps the displayed content, highlights the selected button and fires events', () => {
    const {m, app, events, onProgram} = setup();
    expect(m.getSelectedTab()).toBe('Manual');

    m.selectTab('Manual');
    expect(m.getSelectedTab()).toBe('Manual');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['manual-content']);
    expect(button('Manual').style.background).toBe('var(--bg)');
    expect(events.map(e => e.tabId)).toEqual(['Manual']);

    m.selectTab('Program');
    expect(m.getSelectedTab()).toBe('Program');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['program-content']);
    expect(document.getElementById('manual-content')).toBeNull();
    expect(button('Manual').style.background).toBe('');
    expect(button('Program').style.background).toBe('var(--bg)');
    expect(onProgram).toHaveBeenCalledTimes(1);
    expect(events.map(e => e.tabId)).toEqual(['Manual', 'Program']);

    // re-selecting the same tab keeps it shown (once) and selected
    m.selectTab('Program');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['program-content']);
    expect(button('Program').style.background).toBe('var(--bg)');
    expect(onProgram).toHaveBeenCalledTimes(2);
  });

  test('clicking a tab button (or its icon) selects that tab', () => {
    const {m, app} = setup();
    m.selectTab('Manual');

    button('Settings').click();
    expect(m.getSelectedTab()).toBe('Settings');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['settings-content']);

    // a tap on the icon inside the button is resolved to the parent button
    button('Program').querySelector('svg')!.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(m.getSelectedTab()).toBe('Program');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['program-content']);
    expect(button('Settings').style.background).toBe('');
  });

  test('a click event not coming from inside a button changes nothing', () => {
    const {m} = setup();
    m.selectTab('Manual');
    const stray = document.createElement('div');
    button('Program').onclick!.call(button('Program'), {target: stray} as any);
    expect(m.getSelectedTab()).toBe('Manual');
  });

  test('a button without a registered Tab can be selected (highlighted) without content', () => {
    const {m, app} = setup();
    m.selectTab('Manual');
    const extra = document.createElement('button');
    extra.id = 'Extra';
    observeBackground(extra);
    document.body.appendChild(extra);
    m.selectTab('Extra');
    expect(m.getSelectedTab()).toBe('Extra');
    expect(extra.style.background).toBe('var(--bg)');
    expect(app.children.length).toBe(0);
  });

  // Selecting an unknown tab is ignored: the current tab's content and highlight stay.
  test('selecting an unknown tab is ignored and keeps the current tab shown', () => {
    const {m, app} = setup();
    m.selectTab('Manual');
    expect(() => m.selectTab('NoSuchTab')).not.toThrow();
    expect(m.getSelectedTab()).toBe('Manual');
    expect(Array.from(app.children).map(c => c.id)).toEqual(['manual-content']);
    expect(button('Manual').style.background).toBe('var(--bg)');
  });
});
