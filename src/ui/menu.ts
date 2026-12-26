import {Content, element} from './ui';
import {css, cssClass} from './commonStyles';
import {popupMenu, popupMenuItemClass} from './controls';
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
  /** When given, the item is hidden while this returns false (checked whenever the menu refreshes). */
  isVisible?: () => boolean

  constructor(name: string, onclick: EventHandler, unsafe = false, isEnabled?: () => boolean,
              isVisible?: () => boolean) {
    this.text = name;
    this.onClick = onclick;
    this.unsafe = unsafe;
    this.isEnabled = isEnabled;
    this.isVisible = isVisible;
  }
}

/** A single dropdown, anchored to the sidebar trigger rather than a tab's top row. */
export function createMenu(trigger: HTMLButtonElement, items: MenuItem[]) {
  const handle = popupMenu({
    trigger,
    menuId: 'dropdownmenu-content',
    menuCss: menuClass,
    itemCss: menuItemClass,
    requireOpen: true,
    items: items.map(item => ({
      id: item.text,
      label: item.text,
      unsafe: item.unsafe,
      isEnabled: () => item.isEnabled?.() !== false && item.isVisible?.() !== false,
      onClick: e => item.onClick?.(e),
    })),
    onOpenChange: open => {
      content.style.display = open ? 'block' : 'none';
      if (open) refresh();
    },
  });
  const content = handle.menu;
  const buttons = Array.from(content.children) as HTMLButtonElement[];

  const refresh = () => {
    if (!handle.isOpen()) return;
    items.forEach((item, i) => {
      const disabled = item.isEnabled?.() === false;
      buttons[i].disabled = disabled;
      buttons[i].classList.toggle(menuItemDisabledClass.name, disabled);
      buttons[i].style.display = item.isVisible?.() === false ? 'none' : '';
    });
  };
  // Reconnect, draft sync and running state can change command availability while open.
  connectionChannel.register(refresh, 'menu');
  toolTableChannel.register(refresh, 'menu');
  statusReportChannel.register(e => { if (e.nameChanged()) refresh(); }, 'menu');

  function close() {
    handle.close();
    content.style.display = 'none';
    trigger.setAttribute('aria-expanded', 'false');
  }
  function toggle() {
    beep();
    if (handle.isOpen()) return close();
    handle.open();
  }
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
  user-select: none;
  max-height: 50vh;
  min-width: 160px;
  z-index: 100;
  left: 100%;
  top: 0;
`)

const menuItemClass = cssClass("menuItem", {style: `${popupMenuItemClass.style}
  padding: 10px 16px;
`})

cssClass("menuItem:hover:not(:disabled), .menuItem:focus-visible", css`
  background: var(--menu-hover);
  outline: none;
`)

cssClass("menuItem:active:not(:disabled)", css`
  background: var(--btn-on-bg);
`)

const menuItemDisabledClass = cssClass("menuItemDisabled", css`
  color: var(--muted);
  cursor: default;
`)
