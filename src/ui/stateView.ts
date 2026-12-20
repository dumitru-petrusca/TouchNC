import {connectionChannel, modalChannel, statusReportChannel} from '../events/eventbus';

/**
 * Helpers for widgets that show the machine's state (DRO, nav bar, overrides, ...). machine.ts and
 * modal.ts only keep the state and publish it; each widget holds references to its own elements and
 * renders them from currentState / currentModal. Every tab builds its own copy of these widgets, and
 * tabs that are not shown are detached from the page, so a widget must never look its elements up by
 * id: holding them means every copy stays current, shown or not.
 */

/**
 * Keeps a widget in step with the machine: calls `render` now and after every status report, every
 * parser-state ($G) report and every change of the connection (offline widgets show it, [R220]). `render` should compare with what it last showed and leave the DOM
 * alone when nothing changed: status reports arrive several times a second.
 */
export function followMachine(render: () => void, name: string = '') {
  render();
  statusReportChannel.register(() => render(), name);
  modalChannel.register(() => render(), name);
  connectionChannel.register(() => render(), name);
}

/** Sets an element's text (as plain text), only when it differs from what is shown. */
export function setText(e: HTMLElement, text: string) {
  if (e.textContent != text) {
    e.textContent = text;
  }
}

/** Enables or disables the form controls (buttons, inputs, selects, text areas) inside `root`. */
export function setControlsEnabled(root: HTMLElement, enabled: boolean) {
  root.querySelectorAll<HTMLButtonElement>('input, button, select, textarea').forEach(e => e.disabled = !enabled);
}

/** Remembers the last value shown: changed(v) is true the first time and whenever v differs from the last one. */
export class LastShown<T> {
  private shown = false
  private value?: T

  changed(value: T): boolean {
    if (this.shown && this.value === value) {
      return false;
    }
    this.shown = true;
    this.value = value;
    return true;
  }

  /** Forgets the value, so the next changed() is true. */
  reset() {
    this.shown = false;
  }
}
