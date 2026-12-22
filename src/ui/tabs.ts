import {Consumer} from '../common/common';
import {getParentButton} from './button';
import {panel} from './ui';
import {Icon, svgIcon} from './icons';
import {createMenu, menuItem, MenuItem} from './menu';
import {css, cssClass} from './commonStyles';
import {tabSelectChannel, TabSelectEvent} from '../events/eventbus';
import {TAB_CAM, TAB_MANUAL, TAB_PREFERENCES, TAB_PROGRAM, TAB_SETTINGS, TAB_TOOLS, TAB_WIFI} from '../config/preferences';
import {StatusDialog} from '../dialog/statusdlg';
import {NOT_CONNECTED} from '../http/connection';

/** What the run button does while the machine is Idle, when a tab offers its own action. */
export interface PrimaryAction {
  enabled: boolean
  label: string
  run: () => void
}

/**
 * A tab's primary action, asked for each time the run button is set: undefined when the tab has
 * none (right now), and the run button runs the loaded program. When the answer changes while the
 * tab stays selected, the tab sends primaryActionChannel.
 */
export type PrimaryActionProvider = () => PrimaryAction | undefined

/** A tab's content, and its primary action if it has one. */
export interface TabPage {
  content: HTMLElement
  primaryAction?: PrimaryActionProvider
  /** The element that overlays (the Messages drawer) start below while the tab is shown: its DRO. */
  anchor?: HTMLElement
  /** Called each time the tab is selected, after its content joined the page. */
  onSelect?: () => void
}

let tabs: Map<string, Tab> = new Map()
let selectedTab = TAB_MANUAL

/** The tabs that need the controller: locked while offline ([R220]). Tools, CAM and Preferences stay usable. */
export const MACHINE_TABS = [TAB_MANUAL, TAB_PROGRAM, TAB_SETTINGS, TAB_WIFI];
let offline = false
/**
 * The tab to show again when the connection opens: the machine tab that was shown when it was lost,
 * or (at startup) the Default Tab. Forgotten as soon as the operator taps a tab.
 */
let returnTab: (() => string) | undefined
const tabButtons = new Map<string, HTMLButtonElement>()

/** Whether the tab can't be selected now: a machine tab while offline. */
export function isTabLocked(id: string): boolean {
  return offline && MACHINE_TABS.includes(id);
}

/** The tab shown instead of a locked one: CAM, or Preferences on a lathe (no CAM tab). */
function offlineTab(): string {
  return tabs.has(TAB_CAM) ? TAB_CAM : TAB_PREFERENCES;
}

function lockButtons() {
  tabButtons.forEach((btn, id) => {
    if (MACHINE_TABS.includes(id)) {
      btn.disabled = offline;
      btn.title = offline ? NOT_CONNECTED : tabs.get(id)?.title ?? '';
    }
  });
}

/**
 * Shows the first tab once the main menu exists: `initialTab()` (the Default Tab), or while offline
 * the offline tab, returning to the Default Tab when the controller connects ([R220]).
 */
export function showFirstTab(initialTab: () => string, isOffline: boolean) {
  offline = isOffline;
  lockButtons();
  if (offline) {
    returnTab = initialTab;
    selectTab(offlineTab());
  } else {
    returnTab = undefined;
    selectTab(initialTab());
  }
}

/**
 * Locks the machine tabs while offline, moving off a shown one (remembered), and unlocks them when
 * the connection opens, going back to the remembered tab unless the operator picked another ([R220]).
 */
export function setTabsOffline(value: boolean) {
  if (value == offline) {
    return;
  }
  offline = value;
  if (offline) {
    if (MACHINE_TABS.includes(selectedTab)) {
      const shown = selectedTab;
      returnTab = () => shown;
      selectTab(offlineTab());
    }
    lockButtons();
  } else {
    lockButtons();
    const back = returnTab;
    returnTab = undefined;
    if (back) {
      selectTab(back());
    }
  }
}

export function getSelectedTab(): string {
  return selectedTab;
}

/** The selected tab's primary action, if it has one right now. */
export function selectedPrimaryAction(): PrimaryAction | undefined {
  return tabs.get(selectedTab)?.primaryAction?.();
}

export class Tab {
  id: string
  content: HTMLElement
  onSelect?: Consumer<void>
  c?: HTMLElement
  icon: SVGSVGElement;
  title: string;
  primaryAction?: PrimaryActionProvider

  constructor(name: string, icon: Icon, title: string, content: HTMLElement, onSelect?: Consumer<any>,
              primaryAction?: PrimaryActionProvider) {
    this.id = name;
    this.icon = menuIcon(icon);
    this.title = title;
    this.content = content;
    this.onSelect = onSelect;
    this.primaryAction = primaryAction;
  }

  getContent() {
    return this.content
  }

  select() {
    tabSelectChannel.sendEvent(new TabSelectEvent(this.id, this.getContent()))
    this.onSelect?.()
  }
}

function clickTab(e: Event) {
  let selectedButton = getParentButton(e);
  if (selectedButton != null && !isTabLocked(selectedButton.id)) {
    returnTab = undefined;  // the operator chose: stay there when the connection comes back
    selectTab(selectedButton.id)
  }
}

export function selectTab(newTab: string) {
  const selectedButton = document.getElementById(newTab) as HTMLButtonElement | null;
  if (selectedButton == null || isTabLocked(newTab)) {
    return;  // unknown or locked tab: keep the current one shown
  }
  const oldButton = document.getElementById(selectedTab);
  if (oldButton != null) {
    oldButton.style.background = ""
  }
  tabs.get(selectedTab)?.getContent().remove()
  selectedTab = newTab
  selectedButton.style.background = "var(--bg)"  // the selected tab joins the page
  tabs.get(selectedTab)?.select();
}

export function addTab(tab: Tab) {
  tabs.set(tab.id, tab)
}

export function createMainMenu(items: MenuItem[], footer?: HTMLElement) {
  let buttons = panel('', tabsClass, []);
  tabs.forEach((tab, _) => {
    const btn = menuItem(tab.id, tab.icon, tab.title, clickTab);
    tabButtons.set(tab.id, btn);
    buttons.appendChild(btn);
  });
  // the app name as the sidebar logo: "Touch" with "NC" below, indented
  const name = document.createElement('div');
  name.className = logoTextClass.name;
  name.innerHTML = '<span>Touch</span><span>NC</span>';
  const logo = menuItem('', name, 'TouchNC');
  logo.style.padding = '0';
  logo.classList.add(logoTileClass.name);
  const children: HTMLElement[] = [logo, buttons];
  if (footer) {
    children.push(footer);
  }
  const sidebar = panel('', mainMenuClass, children);
  const menu = createMenu(logo, items);
  const updateLogo = (id: string) => {
    menu.close();
    if ([TAB_MANUAL, TAB_PROGRAM, TAB_TOOLS].includes(id)) {
      logo.after(menu.content);
      logo.title = 'TouchNC menu';
      logo.setAttribute('aria-controls', menu.content.id);
      logo.onclick = menu.toggle;
    } else {
      menu.content.remove();
      logo.title = 'TouchNC';
      logo.removeAttribute('aria-controls');
      logo.removeAttribute('aria-expanded');
      logo.onclick = () => new StatusDialog();
    }
  };
  updateLogo(selectedTab);
  tabSelectChannel.register(e => updateLogo(e.tabId), 'logo');
  return sidebar;
}

function menuIcon(icon: Icon): SVGSVGElement {
  return svgIcon(icon, "50px", "50px", "currentColor", menuIconClass);
}

const menuIconClass = cssClass("menuIcon", css`
  vertical-align: middle;
`)

const mainMenuClass = cssClass("mainMenu", css`
  display: grid;
  grid-template-rows: auto 1fr auto;
  background: var(--btn-bg);
  color: var(--btn-text);
  width: 60px;
  position: relative;
  z-index: 45;
`)

const tabsClass = cssClass("tabs", css`
  display: grid;
  grid-template-rows: repeat(5, auto) 1fr;
  width: 60px;
  background-color: var(--btn-bg);
`)

// a machine tab while offline ([R220])
cssClass("btnMenu:disabled", css`
  opacity: 0.35;
  cursor: not-allowed;
`)

const logoTextClass = cssClass("logoText", css`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  padding: 0 3px;
  box-sizing: border-box;
  font-family: -apple-system, "Helvetica Neue", Arial, sans-serif;
  font-weight: 800;
  line-height: 0.9;
  color: white;
  user-select: none;
`)

/** The logo stands out from the tab buttons: a dark tile with the name in white and amber. */
const logoTileClass = cssClass("logoTile", css`
  background-color: #14304d;
  height: 76px;
`)

cssClass("logoText span:first-child", css`
  font-size: 18.5px;
  letter-spacing: -0.6px;
`)

cssClass("logoText span:last-child", css`
  font-size: 32px;
  color: #ffc433;
  align-self: flex-end;
  margin-right: 1px;
`)
