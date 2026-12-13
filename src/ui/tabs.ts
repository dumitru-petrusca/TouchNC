import {Consumer} from '../common/common';
import {getParentButton} from './button';
import {panel} from './ui';
import {Icon, svgIcon} from './icons';
import {menuItem} from './menu';
import {css, cssClass} from './commonStyles';
import {tabSelectChannel, TabSelectEvent} from '../events/eventbus';
import {TAB_MANUAL} from '../config/preferences';
import {StatusDialog} from '../dialog/statusdlg';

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
  if (selectedButton != null) {
    selectTab(selectedButton.id)
  }
}

export function selectTab(newTab: string) {
  const selectedButton = document.getElementById(newTab) as HTMLButtonElement | null;
  if (selectedButton == null) {
    return;  // unknown tab: keep the current one shown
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

export function createMainMenu(footer?: HTMLElement) {
  let buttons = panel('', tabsClass, []);
  tabs.forEach((tab, _) => buttons.appendChild(menuItem(tab.id, tab.icon, tab.title, clickTab)));
  // the app name as the sidebar logo: "Touch" with "NC" below, indented
  const name = document.createElement('div');
  name.className = logoTextClass.name;
  name.innerHTML = '<span>Touch</span><span>NC</span>';
  let logo = menuItem("", name, "TouchNC", _ => new StatusDialog())
  logo.style.padding = '0';
  logo.classList.add(logoTileClass.name);
  const children: HTMLElement[] = [logo, buttons];
  if (footer) {
    children.push(footer);
  }
  return panel('', mainMenuClass, children);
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
