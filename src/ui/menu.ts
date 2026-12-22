import {Content, element, panel, unsafeWhileRunning} from './ui';
import {css, cssClass} from './commonStyles';
import {beep} from './feedback';
import {EventHandler} from '../common/common';
import {connectionChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';

export class MenuItem {
  text: string
  onClick: EventHandler
  /** Not available while a program runs. */
  unsafe: boolean
  /** When given, the item is greyed out and does nothing while this returns false. */
  isEnabled?: () => boolean

  constructor(name: string, onclick: EventHandler, unsafe = false, isEnabled?: () => boolean) {
    this.text = name;
    this.onClick = onclick;
    this.unsafe = unsafe;
    this.isEnabled = isEnabled;
  }
}

/** A single dropdown, anchored to the sidebar trigger rather than a tab's top row. */
export function createMenu(trigger: HTMLButtonElement, items: MenuItem[]) {
  const buttons = items.map(item => {
    const btn = element('button', item.text, menuItemClass, item.text) as HTMLButtonElement;
    if (item.unsafe) unsafeWhileRunning(btn);
    btn.onclick = e => {
      if (!isOpen() || item.isEnabled?.() === false) return;
      beep();
      close();
      item.onClick?.(e);
    };
    return btn;
  });
  const content = panel('dropdownmenu-content', menuClass, buttons);
  const isOpen = () => content.style.display === 'block';
  const refresh = () => {
    if (!isOpen()) return;
    items.forEach((item, i) => {
      const disabled = item.isEnabled?.() === false;
      buttons[i].disabled = disabled;
      buttons[i].classList.toggle(menuItemDisabledClass.name, disabled);
    });
  };
  // Reconnect, draft sync and running state can change command availability while open.
  connectionChannel.register(refresh, 'menu');
  toolTableChannel.register(refresh, 'menu');
  statusReportChannel.register(e => { if (e.nameChanged()) refresh(); }, 'menu');

  function close() {
    content.style.display = 'none';
    trigger.setAttribute('aria-expanded', 'false');
  }
  function toggle() {
    beep();
    if (isOpen()) return close();
    content.style.display = 'block';
    trigger.setAttribute('aria-expanded', 'true');
    refresh();
  }
  const dismissOutside = (e: Event) => {
    const target = e.target as Node;
    if (isOpen() && !content.contains(target) && !trigger.contains(target)) close();
  };
  document.addEventListener('pointerdown', dismissOutside, true);
  document.addEventListener('click', dismissOutside, true);
  document.addEventListener('keydown', e => {
    if (isOpen() && e.key === 'Escape') {
      close();
      trigger.focus();
    }
  });
  return {content, toggle, close};
}

export function menuItem(id: string, content: Content, title: string, click?: EventHandler, value: string = ""): HTMLButtonElement {
  const btn = element('button', id, btnMenuClass, content) as HTMLButtonElement
  btn.title = title
  btn.value = value
  if (click != undefined) {
    btn.onclick = e => {
      beep()
      click(e)
    }
  }
  return btn
}

const btnMenuClass = cssClass("btnMenu", css`
  width: 60px;
  height: 60px;
  border: none;
  border-radius: 0;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  font-size: x-large;
  cursor: pointer;
`)

const menuClass = cssClass("menu", css`
  display: none;
  animation: slide-down .15s ease 1;
  overflow: hidden auto;
  position: absolute;
  background-color: var(--menu-bg);
  color: var(--text);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  user-select: none;
  max-height: 50vh;
  min-width: 160px;
  z-index: 100;
  left: 100%;
  top: 0;
`)

const menuItemClass = cssClass("menuItem", css`
  display: block;
  width: 100%;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  font-size: var(--text-small);
  padding: 10px 16px;
  white-space: nowrap;
  cursor: pointer;
`)

cssClass("menuItem:hover", css`
  background: var(--menu-hover)
`)

cssClass("menuItem:active", css`
  background: var(--btn-on-bg)
`)

const menuItemDisabledClass = cssClass("menuItemDisabled", css`
  color: var(--muted);
  cursor: default;
`)
