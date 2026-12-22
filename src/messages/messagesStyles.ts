import {css, cssClass, globalCss} from '../ui/commonStyles';

/**
 * The CSS of the Messages UI (messagesui.ts): the inline Lathe messages pane, the sidebar toggle
 * button with its unread badge, the slide-over drawer and the toast stack.
 * The classes register (in this order) when this module is first imported.
 */

// ---- Styles: inline Lathe panel ----

export const messagePaneClass = cssClass("messagePane", css`
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-height: 0;
  height: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  overflow: hidden;
`)

export const messageHeaderClass = cssClass("messageHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px 4px 10px;
  background: var(--card-header);
  border-bottom: 1px solid var(--border);
`)

export const messageTitleClass = cssClass("messageTitle", css`
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--text);
  text-align: left;
`)

export const messageClearClass = cssClass("messageClear", css`
  width: 36px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
`)

export const messagesClass = cssClass("messages", css`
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

export const sidebarFooterClass = cssClass("msgSidebarFooter", css`
  border-top: 1px solid rgba(128, 128, 128, 0.35);
  padding-bottom: 4px;
  display: flex;
  justify-content: center;
`)

export const sidebarBtnClass = cssClass("msgSidebarBtn", css`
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

export const sidebarBtnOpenClass = cssClass("msgSidebarBtnOpen", css`
  background: var(--accent);
  color: #ffffff;
`)

export const badgeClass = cssClass("msgBadge", css`
  position: absolute;
  top: 6px;
  right: 5px;
  min-width: 22px;
  height: 22px;
  padding: 0 5px;
  box-sizing: border-box;
  border-radius: var(--radius-pill);
  font-size: 13px;
  font-weight: 700;
  align-items: center;
  justify-content: center;
  line-height: 1;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
  pointer-events: none;
`)

export const badgeInfoClass = cssClass("msgBadgeInfo", css`
  background: var(--accent);
  color: #ffffff;
`)

export const badgeWarnClass = cssClass("msgBadgeWarn", css`
  background: #ffb547;
  color: #111111;
`)

export const badgeErrClass = cssClass("msgBadgeErr", css`
  background: var(--danger);
  color: #ffffff;
  animation: msgBadgePulse 1.4s ease-in-out infinite;
`)

globalCss('@keyframes msgBadgePulse', css`
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.14); }
`)

export const scrimClass = cssClass("msgScrim", css`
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

export const scrimOpenClass = cssClass("msgScrimOpen", css`
  opacity: 1;
  pointer-events: auto;
`)

export const drawerClass = cssClass("msgDrawer", css`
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

export const drawerOpenClass = cssClass("msgDrawerOpen", css`
  transform: translateX(0);
  pointer-events: auto;
`)

export const drawerHeaderClass = cssClass("msgDrawerHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px 8px 14px;
  background: var(--card-header);
  border-bottom: 1px solid var(--border);
`)

export const drawerTitleWrapClass = cssClass("msgDrawerTitleWrap", css`
  display: flex;
  align-items: baseline;
  gap: 10px;
`)

export const drawerTitleClass = cssClass("msgDrawerTitle", css`
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--text);
`)

export const drawerCountClass = cssClass("msgDrawerCount", css`
  font-size: 1.5rem;
  color: var(--muted);
`)

export const drawerActionsClass = cssClass("msgDrawerActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
`)

export const drawerClearBtnClass = cssClass("msgDrawerClear", css`
  width: auto;
  height: var(--ctrl-sm);
  padding: 0 14px;
  font-size: 1.7rem;
  border-radius: var(--radius-sm);
`)

export const drawerCloseBtnClass = cssClass("msgDrawerClose", css`
  width: var(--ctrl-sm);
  height: var(--ctrl-sm);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-small);
  border-radius: var(--radius-sm);
`)

export const drawerLogClass = cssClass("msgDrawerLog", css`
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left;
  user-select: text;
`)

export const drawerEmptyClass = cssClass("msgDrawerEmpty", css`
  color: var(--muted);
  font-size: var(--text-small);
  text-align: center;
  padding: 24px 0;
`)

export const drawerEntryClass = cssClass("msgDrawerEntry", css`
  border-bottom: 1px solid var(--row-sep);
  padding-bottom: 6px;
`)

export const drawerEntryMetaClass = cssClass("msgDrawerEntryMeta", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 1.3rem;
  color: var(--muted);
  margin-bottom: 2px;
`)

export const drawerTagClass = cssClass("msgDrawerTag", css`
  font-weight: 700;
`)

export const drawerEntryTextClass = cssClass("msgDrawerEntryText", css`
  font-size: var(--text-small);
  line-height: 1.3;
  overflow-wrap: break-word;
`)

export const entryInfoClass = cssClass("msgLevelInfo", css`color: var(--msg-info);`)
export const entryWarnClass = cssClass("msgLevelWarn", css`color: var(--msg-warning);`)
export const entryErrClass = cssClass("msgLevelErr", css`color: var(--msg-error);`)

export const toastsClass = cssClass("msgToasts", css`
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

export const toastClass = cssClass("msgToast", css`
  pointer-events: auto;
  background: var(--panel-bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-left: 5px solid var(--msg-info);
  border-radius: var(--radius-md);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  overflow: hidden;
  cursor: pointer;
  animation: msgToastIn 180ms ease-out;
  text-align: left;
`)

export const toastWarnClass = cssClass("msgToastWarn", css`
  border-left-color: var(--msg-warning);
`)

export const toastErrClass = cssClass("msgToastErr", css`
  border-left-color: var(--msg-error);
`)

export const toastBodyClass = cssClass("msgToastBody", css`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
`)

export const toastCopyClass = cssClass("msgToastCopy", css`
  min-width: 0;
  flex: 1;
`)

export const toastLabelClass = cssClass("msgToastLabel", css`
  font-size: 1.3rem;
  font-weight: 700;
  margin-bottom: 2px;
`)

export const toastTextClass = cssClass("msgToastText", css`
  font-size: 1.9rem;
  line-height: 1.3;
  overflow-wrap: break-word;
`)

export const toastDismissClass = cssClass("msgToastDismiss", css`
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 2.2rem;
  line-height: 1;
  padding: 2px 6px;
  cursor: pointer;
`)

export const toastBarClass = cssClass("msgToastBar", css`
  height: 3px;
  background: var(--msg-info);
  transform-origin: left;
  animation: msgToastTimer 4200ms linear forwards;
`)

export const toastBarWarnClass = cssClass("msgToastBarWarn", css`
  background: var(--msg-warning);
`)

export const toastBarErrClass = cssClass("msgToastBarErr", css`
  background: var(--msg-error);
`)

globalCss('@keyframes msgToastIn', css`
  from { opacity: 0; transform: translateY(10px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
`)

globalCss('@keyframes msgToastTimer', css`
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
`)