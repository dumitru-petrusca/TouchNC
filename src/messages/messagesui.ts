import {button} from '../ui/button';
import {css, cssClass, floatingButtonClass} from '../ui/commonStyles';
import {messageChannel, tabSelectChannel} from '../events/eventbus';
import {messages} from './messages';
import {ifPresent, panel} from '../ui/ui';
import {Icon, svgIcon} from '../ui/icons';

export function refreshMessages() {
  ifPresent('messages', e => {
    e.innerHTML = messages.messagesText;
    e.scrollTop = e.scrollHeight;
  })
}

export function messagesPanel() {
  return panel('messagepane', messagePaneClass, [
    panel('messages', messagesClass),
    button('messages-clear', svgIcon(Icon.x, "1.1em", "1.1em"), 'Clear', () => messages.clear(), "", floatingButtonClass)
  ])
}

const messagePaneClass = cssClass("messagePane", css`
  position: relative;
  overflow: auto;
`)

const messagesClass = cssClass("messages", css`
  box-sizing: border-box;
  text-align: left;
  font-size: var(--text-small);
  border: 0.05rem solid var(--border);
  max-height: 100%;
  overflow-x: auto;
  overflow-y: scroll;
  user-select: text;
  height: 100%;
`)

tabSelectChannel.register(refreshMessages, "messages", 10)
messageChannel.register(refreshMessages)

/**
 * Messages as a one-line strip under the viewer: the newest message, and the whole log on a tap
 * (it opens over the viewer). It also opens by itself when an error arrives.
 */
export function messageStrip(): HTMLElement {
  const log = panel('message-log', logClass)
  const last = panel('message-last', lastClass)
  const toggle = button('message-toggle', svgIcon(Icon.up, "1.1em", "1.1em"), 'Show all messages', () => setOpen(!open))
  const clear = button('message-clear', svgIcon(Icon.x, "1.1em", "1.1em"), 'Clear the messages', () => messages.clear())
  let open = false
  let seenErrors = messages.errorCount
  const setOpen = (o: boolean) => {
    open = o
    log.style.display = o ? '' : 'none'
    toggle.replaceChildren(svgIcon(o ? Icon.down : Icon.up, "1.1em", "1.1em"))
    toggle.title = o ? 'Hide the messages' : 'Show all messages'
    log.scrollTop = log.scrollHeight
  }
  last.onclick = () => setOpen(!open)
  const refresh = () => {
    log.innerHTML = messages.messagesText
    last.innerHTML = messages.lastMessage
    if (messages.errorCount != seenErrors) {
      seenErrors = messages.errorCount
      setOpen(true)
    }
    log.scrollTop = log.scrollHeight
  }
  setOpen(false)
  refresh()
  messageChannel.register(refresh)
  tabSelectChannel.register(refresh, "message-strip", 10)
  return panel('message-strip', stripClass, [log, last, toggle, clear])
}

const stripClass = cssClass("messageStrip", css`
  position: relative;
  display: grid;
  grid-template-columns: 1fr 2.5em 2.5em;
  gap: 10px;
  align-items: center;
`)

const lastClass = cssClass("messageLast", css`
  font-size: var(--text-small);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
`)

const logClass = cssClass("messageLog", css`
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 4px);
  max-height: 40vh;
  min-height: 3em;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 0.2em 0.4em;
  text-align: left;
  font-size: var(--text-small);
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 -2px 8px rgba(0, 0, 0, 0.15);
  user-select: text;
  z-index: 5;
`)