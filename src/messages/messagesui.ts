import {ifPresent, panel} from '../ui/ui';
import {button} from '../ui/button';
import {css, cssClass, globalCss} from '../ui/commonStyles';
import {messageChannel, tabSelectChannel} from '../events/eventbus';
import {MessageEntry, MessageLevel, messages} from './messages';
import {Icon, svgIcon} from '../ui/icons';

const INFO_TOAST_MS = 4200;
const MAX_TOASTS = 3;

const SEVERITY: Record<MessageLevel, number> = {info: 1, warning: 2, error: 3};

export function refreshMessages() {
  ifPresent('messages', e => {
    e.innerHTML = messages.messagesText;
    e.scrollTop = e.scrollHeight;
  })
}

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

    btn.onclick = () => this.setOpen(!this.drawerOpen);
    this.toggleBtn = btn;
    this.badge = badge;
    this.ensureRegistered();
    this.updateBadge();
    return panel('', sidebarFooterClass, [btn]);
  }

  /** Mounts the scrim, left slide-over drawer, and bottom-left toast stack onto the app root. */
  mount(container: HTMLElement) {
    if (this.drawer?.isConnected) {
      return;
    }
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
  }

  private ensureRegistered() {
    if (this.registered) {
      return;
    }
    this.registered = true;
    this.lastSeenId = messages.latestEntry?.id ?? 0;
    messageChannel.register(() => this.onMessagesChanged());
    tabSelectChannel.register(() => {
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

    let sawError = false;
    for (const entry of newEntries) {
      this.unread++;
      this.unreadSeverity = Math.max(this.unreadSeverity, SEVERITY[entry.level]);
      if (entry.level == 'error') {
        sawError = true;
      }
    }

    if (sawError) {
      this.setOpen(true);
      return;
    }

    this.updateBadge();
    this.renderLog();
    for (const entry of newEntries) {
      this.showToast(entry);
    }
  }

  private position() {
    const top = workspaceTop();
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

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = toastDismissClass.name;
    dismiss.title = 'Dismiss';
    dismiss.textContent = '\u00d7';
    dismiss.onclick = e => {
      e.stopPropagation();
      toast.remove();
    };

    body.append(copy, dismiss);
    toast.appendChild(body);

    if (entry.level == 'info') {
      const bar = document.createElement('div');
      bar.className = toastBarClass.name;
      toast.appendChild(bar);
      setTimeout(() => toast.remove(), INFO_TOAST_MS);
    }

    toast.onclick = () => this.setOpen(true);
    this.toastsEl.appendChild(toast);
  }
}

function entryLevelClass(level: MessageLevel): string {
  return level == 'error' ? entryErrClass.name
    : level == 'warning' ? entryWarnClass.name
    : entryInfoClass.name;
}

/** Pixel Y where the workspace begins (just below the DRO when present, else 0). */
function workspaceTop(): number {
  if (typeof document == 'undefined') {
    return 0;
  }
  const dro = document.getElementById('axis-position');
  if (dro) {
    const rect = dro.getBoundingClientRect();
    if (rect.height > 0) {
      return Math.round(rect.bottom + 10);
    }
  }
  return 0;
}

const overlay = new MessagesOverlay();

export const messagesSidebarButton = () => overlay.sidebarButton();
export const mountMessagesOverlay = (container: HTMLElement) => overlay.mount(container);
export const setMessagesDrawerOpen = (open: boolean) => overlay.setOpen(open);
export const isMessagesDrawerOpen = () => overlay.isOpen();
export const resetMessagesOverlayForTest = () => overlay.reset();

// ---- Styles: inline Lathe panel ----

const messagePaneClass = cssClass("messagePane", css`
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-height: 0;
  height: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  overflow: hidden;
`)

const messageHeaderClass = cssClass("messageHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px 4px 10px;
  background: var(--card-header);
  border-bottom: 1px solid var(--border);
`)

const messageTitleClass = cssClass("messageTitle", css`
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--text);
  text-align: left;
`)

const messageClearClass = cssClass("messageClear", css`
  width: 36px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
`)

const messagesClass = cssClass("messages", css`
  box-sizing: border-box;
  text-align: left;
  font-size: var(--text-small);
  line-height: 1.3;
  padding: 6px 10px;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overflow-wrap: break-word;
  user-select: text;
`)

// ---- Styles: global sidebar toggle, left slide-over drawer, and toasts ----

const sidebarFooterClass = cssClass("msgSidebarFooter", css`
  border-top: 1px solid rgba(128, 128, 128, 0.35);
  padding-bottom: 4px;
  display: flex;
  justify-content: center;
`)

const sidebarBtnClass = cssClass("msgSidebarBtn", css`
  position: relative;
  width: 60px;
  height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  outline: none;
  touch-action: manipulation;
`)

const sidebarBtnOpenClass = cssClass("msgSidebarBtnOpen", css`
  background: #2f74d0;
  color: #ffffff;
`)

const badgeClass = cssClass("msgBadge", css`
  position: absolute;
  top: 6px;
  right: 5px;
  min-width: 22px;
  height: 22px;
  padding: 0 5px;
  box-sizing: border-box;
  border-radius: 11px;
  font-size: 13px;
  font-weight: 700;
  align-items: center;
  justify-content: center;
  line-height: 1;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
  pointer-events: none;
`)

const badgeInfoClass = cssClass("msgBadgeInfo", css`
  background: #2f74d0;
  color: #ffffff;
`)

const badgeWarnClass = cssClass("msgBadgeWarn", css`
  background: #ffb547;
  color: #111111;
`)

const badgeErrClass = cssClass("msgBadgeErr", css`
  background: #e53935;
  color: #ffffff;
  animation: msgBadgePulse 1.4s ease-in-out infinite;
`)

globalCss('@keyframes msgBadgePulse', css`
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.14); }
`)

const scrimClass = cssClass("msgScrim", css`
  position: fixed;
  top: 0;
  left: 60px;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.28);
  opacity: 0;
  pointer-events: none;
  transition: opacity 180ms ease-out;
  z-index: 35;
`)

const scrimOpenClass = cssClass("msgScrimOpen", css`
  opacity: 1;
  pointer-events: auto;
`)

const drawerClass = cssClass("msgDrawer", css`
  position: fixed;
  top: 0;
  left: 60px;
  bottom: 0;
  width: min(430px, calc(100vw - 60px));
  background: var(--panel-bg);
  color: var(--text);
  border-top: 1px solid var(--border);
  border-right: 1px solid var(--border);
  box-shadow: 10px 0 28px rgba(0, 0, 0, 0.42);
  transform: translateX(-105%);
  transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  z-index: 40;
  pointer-events: none;
`)

const drawerOpenClass = cssClass("msgDrawerOpen", css`
  transform: translateX(0);
  pointer-events: auto;
`)

const drawerHeaderClass = cssClass("msgDrawerHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px 8px 14px;
  background: var(--card-header);
  border-bottom: 1px solid var(--border);
`)

const drawerTitleWrapClass = cssClass("msgDrawerTitleWrap", css`
  display: flex;
  align-items: baseline;
  gap: 10px;
`)

const drawerTitleClass = cssClass("msgDrawerTitle", css`
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--text);
`)

const drawerCountClass = cssClass("msgDrawerCount", css`
  font-size: 1.5rem;
  color: var(--muted);
`)

const drawerActionsClass = cssClass("msgDrawerActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
`)

const drawerClearBtnClass = cssClass("msgDrawerClear", css`
  width: auto;
  height: 36px;
  padding: 0 14px;
  font-size: 1.7rem;
  border-radius: 4px;
`)

const drawerCloseBtnClass = cssClass("msgDrawerClose", css`
  width: 36px;
  height: 36px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-small);
  border-radius: 4px;
`)

const drawerLogClass = cssClass("msgDrawerLog", css`
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left;
  user-select: text;
`)

const drawerEmptyClass = cssClass("msgDrawerEmpty", css`
  color: var(--muted);
  font-size: var(--text-small);
  text-align: center;
  padding: 24px 0;
`)

const drawerEntryClass = cssClass("msgDrawerEntry", css`
  border-bottom: 1px solid var(--row-sep);
  padding-bottom: 6px;
`)

const drawerEntryMetaClass = cssClass("msgDrawerEntryMeta", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 1.3rem;
  color: var(--muted);
  margin-bottom: 2px;
`)

const drawerTagClass = cssClass("msgDrawerTag", css`
  font-weight: 700;
`)

const drawerEntryTextClass = cssClass("msgDrawerEntryText", css`
  font-size: var(--text-small);
  line-height: 1.3;
  overflow-wrap: break-word;
`)

const entryInfoClass = cssClass("msgLevelInfo", css`color: var(--msg-info);`)
const entryWarnClass = cssClass("msgLevelWarn", css`color: var(--msg-warning);`)
const entryErrClass = cssClass("msgLevelErr", css`color: var(--msg-error);`)

const toastsClass = cssClass("msgToasts", css`
  position: fixed;
  left: 72px;
  bottom: 12px;
  width: min(420px, calc(100vw - 84px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 38;
  pointer-events: none;
`)

const toastClass = cssClass("msgToast", css`
  pointer-events: auto;
  background: var(--panel-bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-left: 5px solid var(--msg-info);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  overflow: hidden;
  cursor: pointer;
  animation: msgToastIn 180ms ease-out;
  text-align: left;
`)

const toastWarnClass = cssClass("msgToastWarn", css`
  border-left-color: var(--msg-warning);
`)

const toastErrClass = cssClass("msgToastErr", css`
  border-left-color: var(--msg-error);
`)

const toastBodyClass = cssClass("msgToastBody", css`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
`)

const toastCopyClass = cssClass("msgToastCopy", css`
  min-width: 0;
  flex: 1;
`)

const toastLabelClass = cssClass("msgToastLabel", css`
  font-size: 1.3rem;
  font-weight: 700;
  margin-bottom: 2px;
`)

const toastTextClass = cssClass("msgToastText", css`
  font-size: 1.9rem;
  line-height: 1.3;
  overflow-wrap: break-word;
`)

const toastDismissClass = cssClass("msgToastDismiss", css`
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 2.2rem;
  line-height: 1;
  padding: 2px 6px;
  cursor: pointer;
`)

const toastBarClass = cssClass("msgToastBar", css`
  height: 3px;
  background: var(--msg-info);
  transform-origin: left;
  animation: msgToastTimer 4200ms linear forwards;
`)

globalCss('@keyframes msgToastIn', css`
  from { opacity: 0; transform: translateY(10px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
`)

globalCss('@keyframes msgToastTimer', css`
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
`)