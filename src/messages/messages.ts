import {messageChannel, startupChannel} from '../events/eventbus';
import {css, cssClass} from '../ui/commonStyles';

const maxCount = 100

export type MessageLevel = 'info' | 'warning' | 'error';

export interface MessageEntry {
  id: number
  level: MessageLevel
  text: string
  html: string
  time: string
}

// colours come from the theme (see commonStyles.ts), readable on light and dark backgrounds
const errorClass = cssClass("msgError", css`color: var(--msg-error);`)
const warningClass = cssClass("msgWarning", css`color: var(--msg-warning);`)
const infoClass = cssClass("msgInfo", css`color: var(--msg-info);`)

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function nowTime(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function levelClass(level: MessageLevel): string {
  return level == 'error' ? errorClass.name : level == 'warning' ? warningClass.name : infoClass.name;
}

export class Messages {
  messagesText = ""
  count = 0;
  /** The newest message (HTML), for compact displays. */
  lastMessage = ""
  /** Counts the errors so far. */
  errorCount = 0
  /** Structured message log (oldest first, capped at maxCount). */
  entries: MessageEntry[] = []
  /** Most recently appended entry (cleared by clear()). */
  latestEntry?: MessageEntry
  private nextId = 1

  error(msg: string) {
    this.append(msg, 'error');
  }

  warning(msg: string) {
    this.append(msg, 'warning');
  }

  info(msg: string) {
    this.append(msg, 'info');
  }

  message(msg: string, level: MessageLevel = 'info') {
    this.append(msg, level);
  }

  private append(raw: string, level: MessageLevel) {
    const text = raw.trim();
    if (shouldIgnore(text)) {
      return;
    }
    if (level == 'error') {
      this.errorCount++;
    }
    const html = `<span class="${levelClass(level)}">${escapeHtml(text)}</span>`;
    const entry: MessageEntry = {id: this.nextId++, level, text, html, time: nowTime()};
    this.entries.push(entry);
    if (this.entries.length > maxCount) {
      this.entries.shift();
    }
    this.latestEntry = entry;
    this.lastMessage = html;
    this.count = this.entries.length;
    this.messagesText = this.entries.map(e => e.html).join('<br>');
    messageChannel.sendEvent();
  }

  clear() {
    this.entries = [];
    this.latestEntry = undefined;
    this.messagesText = "";
    this.lastMessage = "";
    this.count = 0;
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

/** Registers the message log's event listeners. Called once, by main.ts at startup. */
export function initMessages() {
  startupChannel.register(_ => messages.info("Welcome to TouchNC!"))
}
