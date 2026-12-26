import {Content, element, isProgramRunning, unsafeWhileRunning} from './ui';
import {css, cssClass} from './commonStyles';
import {popupMenu, popupMenuItemClass} from './controls';
import {beep} from './feedback';
import {Icon, svgIcon} from './icons';
import {EventHandler} from '../common/common';
import {connectionChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';

/** How a sidebar menu row looks and why it is unavailable ([R370], [R371]). */
export interface MenuItemLook {
  /** Element ID (defaults to the label), kept stable for tests when a label changes. */
  id?: string
  icon?: Icon
  /** Group header the row is listed under; consecutive rows with the same group share it. */
  group?: string
  /** Danger colour (destructive or emergency commands) while the row is enabled. */
  danger?: boolean
  /** Tooltip while the row is disabled, e.g. `Not connected to FluidNC`. */
  whyDisabled?: () => string | undefined
}

export const LOCKED_WHILE_RUNNING = 'Locked while a program runs';

export class MenuItem {
  text: string
  onClick: EventHandler
  /** Not available while a program runs. */
  unsafe: boolean
  /** When given, the item is greyed out and does nothing while this returns false. */
  isEnabled?: () => boolean
  /** When given, the item is hidden while this returns false (checked whenever the menu refreshes). */
  isVisible?: () => boolean
  look: MenuItemLook

  constructor(name: string, onclick: EventHandler, unsafe = false, isEnabled?: () => boolean,
              isVisible?: () => boolean, look: MenuItemLook = {}) {
    this.text = name;
    this.onClick = onclick;
    this.unsafe = unsafe;
    this.isEnabled = isEnabled;
    this.isVisible = isVisible;
    this.look = look;
  }

  get id(): string {
    return this.look.id ?? this.text;
  }
}

/**
 * The sidebar menu, anchored to the logo: rows grouped under small headers, each with an icon,
 * scrolling inside itself when the window is short ([R370]).
 */
export function createMenu(trigger: HTMLButtonElement, items: MenuItem[]) {
  const handle = popupMenu({
    trigger,
    menuId: 'dropdownmenu-content',
    menuCss: menuClass,
    onOpenChange: open => {
      content.style.display = open ? 'block' : 'none';
      if (open) refresh();
    },
  });
  const content = handle.menu;

  const rows = items.map(item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = item.id;
    btn.className = menuItemClass.plus(item.look.danger ? menuItemDangerClass : undefined).name;
    btn.setAttribute('role', 'menuitem');
    if (item.unsafe) unsafeWhileRunning(btn);
    if (item.look.icon != undefined) {
      btn.appendChild(svgIcon(item.look.icon, '28px', '28px', 'currentColor', menuItemIconClass));
    }
    const text = document.createElement('span');
    text.className = menuItemLabelClass.name;
    text.textContent = item.text;
    btn.appendChild(text);
    btn.onclick = e => {
      if (!handle.isOpen() || btn.disabled || item.isEnabled?.() === false || item.isVisible?.() === false) return;
      beep();
      handle.close();
      item.onClick?.(e);
    };
    return btn;
  });

  // consecutive items of one group share a role="group" labelled by its (non-focusable) header
  const groups: {name?: string, box: HTMLElement, rows: HTMLButtonElement[]}[] = [];
  items.forEach((item, i) => {
    const name = item.look.group;
    let group = groups[groups.length - 1];
    if (!group || group.name != name) {
      const box = document.createElement('div');
      box.className = menuGroupClass.name;
      box.setAttribute('role', 'group');
      if (name != undefined) {
        const header = document.createElement('div');
        header.id = `menu-group-${groups.length}`;
        header.className = menuGroupHeaderClass.name;
        header.setAttribute('role', 'presentation');
        header.textContent = name;
        box.setAttribute('aria-labelledby', header.id);
        box.appendChild(header);
      }
      group = {name, box, rows: []};
      groups.push(group);
    }
    group.box.appendChild(rows[i]);
    group.rows.push(rows[i]);
  });
  content.replaceChildren(...groups.map(g => g.box));

  const refresh = () => {
    if (!handle.isOpen()) return;
    items.forEach((item, i) => {
      const btn = rows[i];
      const disabled = item.isEnabled?.() === false;
      btn.disabled = disabled;
      btn.classList.toggle(menuItemDisabledClass.name, disabled);
      btn.style.display = item.isVisible?.() === false ? 'none' : '';
      const why = disabled ? item.look.whyDisabled?.()
          : item.unsafe && isProgramRunning() ? LOCKED_WHILE_RUNNING : undefined;
      if (why) btn.title = why; else btn.removeAttribute('title');
    });
    // a header whose rows are all hidden goes too
    for (const g of groups) g.box.style.display = g.rows.every(r => r.style.display == 'none') ? 'none' : '';
  };
  // Reconnect, draft sync and running state can change command availability while open.
  connectionChannel.register(refresh, 'menu');
  toolTableChannel.register(refresh, 'menu');
  statusReportChannel.register(e => { if (e.nameChanged()) refresh(); }, 'menu');

  // arrow keys move between the usable rows (role="menu"); Escape is handled by popupMenu
  content.addEventListener('keydown', e => {
    const usable = rows.filter(r => !r.disabled && r.style.display != 'none');
    if (!usable.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const at = usable.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key == 'Home' ? 0
        : e.key == 'End' ? usable.length - 1
        : e.key == 'ArrowDown' ? (at + 1) % usable.length
        : (at <= 0 ? usable.length : at) - 1;
    usable[next].focus();
  });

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

// fits a 768 px tall window; shorter windows scroll inside the menu, never off-screen ([R370])
const menuClass = cssClass("menu", css`
  display: none;
  animation: slide-down .15s ease 1;
  user-select: none;
  box-sizing: border-box;
  max-height: calc(100vh - 16px);
  max-height: calc(100dvh - 16px);
  overflow: hidden auto;
  overscroll-behavior: contain;
  min-width: 248px;
  padding: 4px 0;
  z-index: 100;
  left: calc(100% + 6px);
  top: 8px;
`)

const menuGroupClass = cssClass("menuGroup", css`
  padding: 2px 0 4px;
`)

cssClass("menuGroup + .menuGroup", css`
  border-top: 1px solid var(--card-border);
`)

const menuGroupHeaderClass = cssClass("menuGroupHeader", css`
  padding: 8px 16px 2px;
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
  pointer-events: none;
`)

const menuItemClass = cssClass("menuItem", {style: `${popupMenuItemClass.style}
  display: flex;
  align-items: center;
  gap: 14px;
  min-height: 48px;
  padding: 0 20px 0 16px;
  font-size: var(--text-md);
  line-height: 1.2;
`})

const menuItemIconClass = cssClass("menuItemIcon", css`
  flex: none;
  opacity: 0.85;
`)

const menuItemLabelClass = cssClass("menuItemLabel", css`
  flex: 1;
`)

cssClass("menuItem:hover:not(:disabled), .menuItem:focus-visible", css`
  background: var(--menu-hover);
  outline: none;
`)

cssClass("menuItem:active:not(:disabled)", css`
  background: var(--btn-on-bg);
`)

const menuItemDangerClass = cssClass("menuItemDanger", css`
  color: var(--msg-error);
`)

const menuItemDisabledClass = cssClass("menuItemDisabled", css`
  color: var(--btn-disabled-text);
  cursor: default;
`)

cssClass("menuItemDisabled .menuItemIcon", css`
  opacity: 0.6;
`)
