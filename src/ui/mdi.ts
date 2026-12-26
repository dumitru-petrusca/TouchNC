import { textInput } from './ui';
import { button, getButton, getButtonValueAsString, getParentButton } from './button';
import { sendCommandAndGetStatus } from '../http/http';
import { css, cssClass } from './commonStyles';
import { row, column } from './panel';
import { currentState, gcodeMovesOrSpins, refuseIfMotionBlocked, runningOrHeld } from '../machine/machine';
import { mdiSpindleBlockReason } from '../machine/tools';
import { messages } from '../messages/messages';
import { followMachine, LastShown, setControlsEnabled } from './stateView';

/** Three MDI lines (the lathe's Manual tab), disabled while a program runs. */
export function mdi() {
  const e = column('mdi')
    .add("1fr", mdiInput('mditext0'))
    .add("1fr", mdiInput('mditext1'))
    .add("1fr", mdiInput('mditext2'))
    .build()
  const running = new LastShown<boolean>()
  followMachine(() => {
    if (running.changed(runningOrHeld(currentState))) {
      setControlsEnabled(e, !runningOrHeld(currentState))
    }
  }, 'mdi')
  return e
}

/**
 * A list of MDI lines (the MDI entry on the Manual page). Each line keeps its text on this device,
 * so frequently used commands stay ready: tap ▶ (or press Enter) to send a line again.
 */
export function mdiRows(count: number) {
  const rows = Array.from({length: count}, (_, i) => {
    const id = `manual-mdi-${i}`
    const r = mdiInput(id)
    r.style.height = 'auto'  // one line each, not the whole list's height
    const input = r.querySelector('input') as HTMLInputElement
    const key = `touchnc.mdi.${i}`
    input.value = localStorage.getItem(key) ?? ''
    input.addEventListener('input', () => localStorage.setItem(key, input.value))
    return r
  })
  const list = column('manual-mdi').height('auto').addAll('auto', rows).build()
  list.style.alignContent = 'start'
  list.style.rowGap = '10px'
  list.style.overflowY = 'auto'
  return list
}

function mdiInput(id: string) {
  const input = textInput(id, "G-code", "", undefined, mdiInputClass);
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'characters');
  input.addEventListener('keyup', mdiEnterKey);
  const send = button('btn_' + id, sendIcon(), 'Submit GCode Command', btnMDI, id, mdiBtnClass);
  return row().gap("8px")
    .add("1fr", input)
    .add("56px", send)
    .build()
}

/** A filled, rounded play triangle centred in its box (the shared icon set is offset). */
function sendIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '28');
  svg.setAttribute('height', '28');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  // centroid at (12, 12): vertices (8,5) (19,12) (8,19), nudged right for optical balance
  path.setAttribute('d', 'M8.5 5.6v12.8a1 1 0 0 0 1.53.85l10.1-6.4a1 1 0 0 0 0-1.7l-10.1-6.4A1 1 0 0 0 8.5 5.6z');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('transform', 'translate(-2.3 0)');
  svg.appendChild(path);
  return svg;
}

function submitMdi(line: string, btn: HTMLElement | null) {
  // No motion or spindle start while E-Stop/Fault is active or in alarm ([R35], [R360]).
  if (gcodeMovesOrSpins(line) && refuseIfMotionBlocked()) {
    return;
  }
  const blocked = mdiSpindleBlockReason(line);
  if (blocked) {
    messages.error(blocked);
    return;
  }
  sendCommandAndGetStatus(line);
  flashButton(btn);
}

function btnMDI(e: Event) {
  let id = getButtonValueAsString(e);
  submitMdi(getButton(id).value, getParentButton(e));  // value refers to the adjacent text entry box
}

const mdiEnterKey = (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    let input = e.target as HTMLInputElement;
    input.blur();

    // Find the associated button and flash it (unless blocked by safety interlock)
    const btn = document.getElementById('btn_' + input.id);
    submitMdi(input.value, btn);
  }
}

function flashButton(btn: HTMLElement | null) {
  if (btn) {
    btn.style.backgroundColor = "#3f9a3f"; // green: sent
    setTimeout(() => {
      btn.style.backgroundColor = "";
    }, 200);
  }
}

const mdiInputClass = cssClass("mdiInput", css`
  height: var(--ctrl-md);
  box-sizing: border-box;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.8em;
  letter-spacing: 0.02em;
  cursor: text;
  transition: border-color 0.15s, box-shadow 0.15s;
`)

cssClass("mdiInput:focus", css`
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
`)

cssClass("mdiInput::placeholder", css`
  color: var(--muted);
  opacity: 0.7;
`)

cssClass("mdiInput:disabled", css`
  opacity: 0.55;
`)

const mdiBtnClass = cssClass("mdiBtn", css`
  height: var(--ctrl-md);
  width: 56px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  background-color: var(--accent);
  color: white;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 1px 3px rgba(0, 0, 0, 0.35);
  transition: background-color 0.2s, filter 0.15s, transform 0.05s;
`)

cssClass("mdiBtn:active", css`
  transform: translateY(1px);
  filter: brightness(0.9);
`)

cssClass("mdiBtn:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  box-shadow: none;
`)

cssClass("mdiBtn svg", css`
  pointer-events: none;
`)
