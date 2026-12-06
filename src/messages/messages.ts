import {messageChannel, startupChannel} from '../events/eventbus';
import {css, cssClass} from '../ui/commonStyles';

const maxCount = 100

// colours come from the theme (see commonStyles.ts), readable on light and dark backgrounds
const errorClass = cssClass("msgError", css`color: var(--msg-error);`)
const warningClass = cssClass("msgWarning", css`color: var(--msg-warning);`)
const infoClass = cssClass("msgInfo", css`color: var(--msg-info);`)

export class Messages {
  messagesText = ""
  count = 0;
  /** The newest message (HTML), for the one-line message strip. */
  lastMessage = ""
  /** Counts the errors so far: the message strip opens when it changes. */
  errorCount = 0

  error(msg: string) {
    this.errorCount++
    this.message(`<span class="${errorClass.name}">${msg}</span>`)
  }

  warning(msg: string) {
    this.message(`<span class="${warningClass.name}">${msg}</span>`)
  }

  info(msg: string) {
    this.message(`<span class="${infoClass.name}">${msg}</span>`)
  }

  message(msg: string) {
    msg = msg.trim()
    if (shouldIgnore(msg.trim())) {
      return;
    }
    this.lastMessage = msg
    this.messagesText += this.count == 0 ? msg : `<br>` + msg
    if (this.count == maxCount) {
      let i = this.messagesText.indexOf("<br>");
      this.messagesText = this.messagesText.substring(i + 4)
    } else {
      this.count++
    }
    messageChannel.sendEvent();
  }

  clear() {
    this.messagesText = ""
    this.lastMessage = ""
    this.count = 0
    messageChannel.sendEvent();
  }

}

function shouldIgnore(msg: string) {
  return msg == '' ||
      msg.startsWith('ok') ||
      msg.startsWith('[GC') ||
      msg.startsWith("[G54:") ||
      msg.startsWith("[TOOL") ||
      msg.startsWith("websocket auto report interval set to")
}

export let messages = new Messages()

startupChannel.register(_ => messages.info("Welcome to TouchNC!"))
