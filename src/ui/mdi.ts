import { textInput } from './ui';
import { button, getButton, getButtonValueAsString, getParentButton } from './button';
import { Icon, svgIcon } from './icons';
import { sendCommandAndGetStatus } from '../http/http';
import { css, cssClass } from './commonStyles';
import { row, column } from './panel';
import { currentState, runningOrHeld } from '../machine/machine';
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
  let input = textInput(id, "GCode", "");
  input.addEventListener('keyup', mdiEnterKey);
  return row().gap("0px")
    .add("1fr", button('btn_' + id, svgIcon(Icon.play), 'Submit GCode Command', btnMDI, id, mdiBtnClass))
    .add("8fr", input)
    .build()
}

function btnMDI(e: Event) {
  let id = getButtonValueAsString(e);
  sendCommandAndGetStatus(getButton(id).value);  // value refers to the adjacent text entry box
  flashButton(getParentButton(e));
}

const mdiEnterKey = (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    let input = e.target as HTMLInputElement;
    sendCommandAndGetStatus(input.value);
    input.blur();

    // Find the associated button and flash it
    const btn = document.getElementById('btn_' + input.id);
    flashButton(btn);
  }
}

function flashButton(btn: HTMLElement | null) {
  if (btn) {
    btn.style.backgroundColor = "#88dd88"; // slight green
    setTimeout(() => {
      btn.style.backgroundColor = "";
    }, 200);
  }
}

const mdiBtnClass = cssClass("mdiBtn", css`
  background-color: var(--input-bg);
  color: var(--text);
  height: 40px;
`)

