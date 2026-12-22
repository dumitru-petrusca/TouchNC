import {panel} from '../ui/ui';
import {button} from '../ui/button';
import {beep} from '../ui/feedback';
import {messageChannel, tabSelectChannel} from '../events/eventbus';
import {MessageEntry, MessageLevel, messages} from './messages';
import {Icon, svgIcon} from '../ui/icons';
import {
  badgeClass, badgeErrClass, badgeInfoClass, badgeWarnClass, drawerActionsClass, drawerClass, drawerClearBtnClass,
  drawerCloseBtnClass, drawerCountClass, drawerEmptyClass, drawerEntryClass, drawerEntryMetaClass,
  drawerEntryTextClass, drawerHeaderClass, drawerLogClass, drawerOpenClass, drawerTagClass, drawerTitleClass,
  drawerTitleWrapClass, entryErrClass, entryInfoClass, entryWarnClass, messageClearClass, messageHeaderClass,
  messagePaneClass, messageTitleClass, messagesClass, scrimClass, scrimOpenClass, sidebarBtnClass,
  sidebarBtnOpenClass, sidebarFooterClass, toastBarClass, toastBarErrClass, toastBarWarnClass, toastBodyClass,
  toastClass, toastCopyClass, toastDismissClass, toastErrClass, toastLabelClass, toastTextClass, toastWarnClass,
  toastsClass,
} from './messagesStyles';

const TOAST_MS: Record<MessageLevel, number> = {
  info: 4200,
  warning: 8000,
  error: 12000,
};
const MAX_TOASTS = 3;

const SEVERITY: Record<MessageLevel, number> = {info: 1, warning: 2, error: 3};

/** Inline scrollable messages pane (still used by the Lathe UI). */
export function messagesPanel() {
  const body = panel('messages', messagesClass);
  const header = panel('', messageHeaderClass, [
    panel('', messageTitleClass, 'Messages'),
    button('messages-clear', svgIcon(Icon.x, "1em", "1em"), 'Clear messages', () => messages.clear(), "", messageClearClass)
  ]);
  const refresh = () => {
    body.innerHTML = messages.messagesText;
    body.scrollTop = body.scrollHeight;
  };
  refresh();
  messageChannel.register(refresh);
  tabSelectChannel.register(refresh, "messages", 10);
  return panel('messagepane', messagePaneClass, [header, body]);
}

// ---- Global sidebar toggle button + left slide-over drawer + bottom-left toasts ----

class MessagesOverlay {
  private drawerOpen = false
  private unread = 0
  private unreadSeverity = 0
  private lastSeenId = 0
  private toggleBtn?: HTMLButtonElement
  private badge?: HTMLElement
  private scrim?: HTMLElement
  private drawer?: HTMLElement
  private countEl?: HTMLElement
  private logEl?: HTMLElement
  private toastsEl?: HTMLElement
  private registered = false
  // The drawer starts below the shown tab's anchor (its DRO), given by mount()'s caller per tab id.
  private anchorOf?: (tabId: string) => HTMLElement | undefined
  private anchor?: HTMLElement

  /** Sidebar toggle button with unread count & severity badge. */
  sidebarButton(): HTMLElement {
    const icon = svgIcon(Icon.messages, '38px', '38px', 'currentColor');
    const btn = document.createElement('button');
    btn.id = 'messages-toggle';
    btn.type = 'button';
    btn.title = 'Messages';
    btn.className = sidebarBtnClass.name;
    btn.appendChild(icon);

    const badge = document.createElement('span');
    badge.id = 'messages-badge';
    badge.className = badgeClass.name;
    badge.style.display = 'none';
    btn.appendChild(badge);

    btn.onclick = () => {
      beep();
      this.setOpen(!this.drawerOpen);
    };
    this.toggleBtn = btn;
    this.badge = badge;
    this.ensureRegistered();
    this.updateBadge();
    return panel('', sidebarFooterClass, [btn]);
  }

  /**
   * Mounts the scrim, left slide-over drawer, and bottom-left toast stack onto the app root.
   * `anchorOf` gives the element of a tab that the drawer starts below (its DRO), if any.
   */
  mount(container: HTMLElement, anchorOf?: (tabId: string) => HTMLElement | undefined) {
    if (this.drawer?.isConnected) {
      return;
    }
    this.anchorOf = anchorOf;
    const scrim = panel('messages-scrim', scrimClass);
    scrim.onclick = () => this.setOpen(false);

    const countEl = panel('messages-drawer-count', drawerCountClass, '');
    const titleWrap = panel('', drawerTitleWrapClass, [panel('', drawerTitleClass, 'Messages'), countEl]);
    const clearBtn = button('messages-drawer-clear', 'Clear', 'Clear messages', () => messages.clear(), '', drawerClearBtnClass);
    const closeBtn = button('messages-drawer-close', svgIcon(Icon.x, '0.95em', '0.95em'), 'Close messages', () => this.setOpen(false), '', drawerCloseBtnClass);
    const header = panel('', drawerHeaderClass, [titleWrap, panel('', drawerActionsClass, [clearBtn, closeBtn])]);
    const logEl = panel('messages-drawer-log', drawerLogClass);
    const drawer = panel('messages-drawer', drawerClass, [header, logEl]);
    const toastsEl = panel('messages-toasts', toastsClass);

    this.scrim = scrim;
    this.drawer = drawer;
    this.countEl = countEl;
    this.logEl = logEl;
    this.toastsEl = toastsEl;

    container.append(scrim, toastsEl, drawer);
    this.ensureRegistered();
    this.renderLog();
    this.position();
  }

  setOpen(open: boolean) {
    this.drawerOpen = open;
    this.drawer?.classList.toggle(drawerOpenClass.name, open);
    this.scrim?.classList.toggle(scrimOpenClass.name, open);
    this.toggleBtn?.classList.toggle(sidebarBtnOpenClass.name, open);
    if (open) {
      this.unread = 0;
      this.unreadSeverity = 0;
      this.clearToasts();
      this.position();
      this.renderLog();
    }
    this.updateBadge();
  }

  isOpen(): boolean {
    return this.drawerOpen;
  }

  /** Test helper: resets unread state and removes mounted overlay elements. */
  reset() {
    this.drawerOpen = false;
    this.unread = 0;
    this.unreadSeverity = 0;
    this.lastSeenId = messages.latestEntry?.id ?? 0;
    this.clearToasts();
    this.scrim?.remove();
    this.drawer?.remove();
    this.toastsEl?.remove();
    this.scrim = undefined;
    this.drawer = undefined;
    this.toastsEl = undefined;
    this.toggleBtn = undefined;
    this.badge = undefined;
    this.anchorOf = undefined;
    this.anchor = undefined;
  }

  private ensureRegistered() {
    if (this.registered) {
      return;
    }
    this.registered = true;
    this.lastSeenId = messages.latestEntry?.id ?? 0;
    messageChannel.register(() => this.onMessagesChanged());
    tabSelectChannel.register(e => {
      this.anchor = this.anchorOf?.(e.tabId);
      this.position();
      if (typeof requestAnimationFrame != 'undefined') {
        requestAnimationFrame(() => this.position());
      }
    }, 'messages-overlay', 10);
    if (typeof window != 'undefined') {
      window.addEventListener('resize', () => this.position());
    }
  }

  private onMessagesChanged() {
    const latest = messages.latestEntry;
    if (!latest) {
      // Cleared
      this.unread = 0;
      this.unreadSeverity = 0;
      this.clearToasts();
      this.renderLog();
      this.updateBadge();
      return;
    }

    const newEntries = messages.entries.filter(e => e.id > this.lastSeenId);
    this.lastSeenId = latest.id;

    if (this.drawerOpen) {
      this.renderLog();
      return;
    }

    if (newEntries.length == 0) {
      this.renderLog();
      return;
    }

    for (const entry of newEntries) {
      this.unread++;
      this.unreadSeverity = Math.max(this.unreadSeverity, SEVERITY[entry.level]);
    }

    this.updateBadge();
    this.renderLog();
    for (const entry of newEntries) {
      this.showToast(entry);
    }
  }

  private position() {
    const top = workspaceTop(this.anchor);
    if (this.scrim) {
      this.scrim.style.top = `${top}px`;
    }
    if (this.drawer) {
      this.drawer.style.top = `${top}px`;
    }
  }

  private updateBadge() {
    if (!this.badge) {
      return;
    }
    if (this.unread <= 0 || this.drawerOpen) {
      this.badge.style.display = 'none';
      return;
    }
    this.badge.style.display = 'flex';
    this.badge.textContent = this.unread > 9 ? '9+' : '' + this.unread;
    const sevClass = this.unreadSeverity >= 3 ? badgeErrClass.name
      : this.unreadSeverity == 2 ? badgeWarnClass.name
      : badgeInfoClass.name;
    this.badge.className = `${badgeClass.name} ${sevClass}`;
  }

  private renderLog() {
    if (!this.logEl) {
      return;
    }
    if (this.countEl) {
      this.countEl.textContent = messages.entries.length > 0 ? `${messages.entries.length}` : 'empty';
    }
    if (messages.entries.length == 0) {
      const empty = document.createElement('div');
      empty.className = drawerEmptyClass.name;
      empty.textContent = 'No messages';
      this.logEl.replaceChildren(empty);
      return;
    }
    const rows = messages.entries.map(e => {
      const item = document.createElement('div');
      item.className = drawerEntryClass.name;
      const meta = document.createElement('div');
      meta.className = drawerEntryMetaClass.name;
      const tag = document.createElement('span');
      tag.className = `${drawerTagClass.name} ${entryLevelClass(e.level)}`;
      tag.textContent = e.level == 'error' ? 'ERR' : e.level == 'warning' ? 'WARN' : 'INFO';
      const time = document.createElement('span');
      time.textContent = e.time;
      meta.append(tag, time);

      const text = document.createElement('div');
      text.className = `${drawerEntryTextClass.name} ${entryLevelClass(e.level)}`;
      text.textContent = e.text;
      item.append(meta, text);
      return item;
    });
    this.logEl.replaceChildren(...rows);
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  private clearToasts() {
    this.toastsEl?.replaceChildren();
  }

  private showToast(entry: MessageEntry) {
    if (!this.toastsEl || this.drawerOpen) {
      return;
    }
    this.position();
    while (this.toastsEl.children.length >= MAX_TOASTS) {
      this.toastsEl.firstElementChild?.remove();
    }
    const toast = document.createElement('div');
    const levelCls = entry.level == 'error' ? toastErrClass.name
      : entry.level == 'warning' ? toastWarnClass.name : '';
    toast.className = levelCls ? `${toastClass.name} ${levelCls}` : toastClass.name;

    const body = document.createElement('div');
    body.className = toastBodyClass.name;

    const copy = document.createElement('div');
    copy.className = toastCopyClass.name;
    const label = document.createElement('div');
    label.className = `${toastLabelClass.name} ${entryLevelClass(entry.level)}`;
    label.textContent = entry.level == 'error' ? 'Error \u00b7 tap for log'
      : entry.level == 'warning' ? 'Warning \u00b7 tap for log'
      : 'Message \u00b7 tap for log';
    const msg = document.createElement('div');
    msg.className = toastTextClass.name;
    msg.textContent = entry.text;
    copy.append(label, msg);

    const ms = TOAST_MS[entry.level];
    const timer = setTimeout(() => toast.remove(), ms);

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = toastDismissClass.name;
    dismiss.title = 'Dismiss';
    dismiss.textContent = '\u00d7';
    dismiss.onclick = e => {
      beep();
      e.stopPropagation();
      clearTimeout(timer);
      toast.remove();
    };

    body.append(copy, dismiss);
    toast.appendChild(body);

    const bar = document.createElement('div');
    const barLevelCls = entry.level == 'error' ? toastBarErrClass.name
      : entry.level == 'warning' ? toastBarWarnClass.name : '';
    bar.className = barLevelCls ? `${toastBarClass.name} ${barLevelCls}` : toastBarClass.name;
    bar.style.animationDuration = `${ms}ms`;
    toast.appendChild(bar);

    toast.onclick = () => {
      clearTimeout(timer);
      this.setOpen(true);
    };
    this.toastsEl.appendChild(toast);
  }
}

function entryLevelClass(level: MessageLevel): string {
  return level == 'error' ? entryErrClass.name
    : level == 'warning' ? entryWarnClass.name
    : entryInfoClass.name;
}

/** Pixel Y where the workspace begins (just below the anchor, the shown tab's DRO, when present and laid out, else 0). */
function workspaceTop(anchor?: HTMLElement): number {
  if (anchor?.isConnected) {
    const rect = anchor.getBoundingClientRect();
    if (rect.height > 0) {
      return Math.round(rect.bottom + 10);
    }
  }
  return 0;
}

const overlay = new MessagesOverlay();

export const messagesSidebarButton = () => overlay.sidebarButton();
export const mountMessagesOverlay = (container: HTMLElement, anchorOf?: (tabId: string) => HTMLElement | undefined) =>
  overlay.mount(container, anchorOf);
export const setMessagesDrawerOpen = (open: boolean) => overlay.setOpen(open);
export const isMessagesDrawerOpen = () => overlay.isOpen();
export const resetMessagesOverlayForTest = () => overlay.reset();
