import {Content, element, getElement, panel, unsafeWhileRunning} from './ui';
import {css, cssClass} from './commonStyles';
import {EventHandler} from '../common/common';
import {button} from './button';
import {Icon, svgIcon} from './icons';
import {connectionChannel, toolTableChannel} from '../events/eventbus';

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

export const createMenu = (id: string, title: string, position: string, items: MenuItem[]) => {
  let buttonId = id + '-menu-button';
  let menuId = id + 'menu-content';
  let menuItems = items.map(item => mi(menuId, item))
  const content = panel(menuId, menuClass, menuItems);
  const refresh = () => {
    if (content.style.display != 'block') return;
    items.forEach((item, i) => menuItems[i].classList.toggle(menuItemDisabledClass.name, item.isEnabled?.() === false));
  };
  // A reconnect or a draft sync can change which commands are available in an open dropdown.
  connectionChannel.register(refresh, 'menu');
  toolTableChannel.register(refresh, 'menu');
  const button = menuButton(buttonId, svgIcon(Icon.menu), () => {
    content.style.display = "block";
    refresh();
  });
  // close the menu when clicking or touching anywhere else (the menu button opens it itself)
  document.addEventListener('pointerdown', e => {
    const target = e.target as Node;
    if (content.style.display == "block" && !content.contains(target) && !button.contains(target)) {
      content.style.display = "none";
    }
  }, true);
  return panel(id, undefined, [button, content])
}

const mi = (id: string, item: MenuItem, show = true) => {
  const anchor = element('div', item.text, menuItemClass, item.text)
  if (item.unsafe) {
    unsafeWhileRunning(anchor);
  }
  if (show) {
    anchor.onclick = (e) => {
      if (item.isEnabled?.() === false) {
        return;
      }
      item.onClick?.(e)
      getElement(id).style.display = "none";
    };
  } else {
    anchor.hidden = true;
  }
  return anchor;
}

const menuButton = (id: string, content: Content, onclick: EventHandler) => {
  return button(id, content, "", onclick)
}

export function menuItem(id: string, content: Content, title: string, click?: EventHandler, value: string = ""): HTMLButtonElement {
  const btn = element('button', id, btnMenuClass, content) as HTMLButtonElement
  btn.title = title
  btn.value = value
  if (click != undefined) {
    btn.onclick = click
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
  overflow-y: auto;
  position: absolute;
  background-color: var(--menu-bg);
  color: var(--text);
  box-shadow: 0 8px 16px 0 rgba(0, 0, 0, 0.2);
  border: 1px solid var(--border);
  user-select: none;
  max-height: 50vh;
  min-width: 160px;
  z-index: 100;
  left: inherit;
  right: inherit;
`)

const menuItemClass = cssClass("menuItem", css`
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
