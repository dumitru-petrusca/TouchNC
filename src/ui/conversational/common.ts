import {button} from '../button';
import {Numpad, NumpadType} from '../numpad';
import {CssClass} from '../commonStyles';
import {isInchMode} from '../../machine/modal';

/** Helpers shared by the panels of the Manual page (pointPanel.ts, millPanel.ts). */

/** Decimals shown for lengths in the active units (as the DRO). */
export const decimals = () => isInchMode() ? 3 : 2;

/** A value button that opens the numpad; `set` gets the typed number, if it is a number. */
export function numberButton(id: string, text: string, type: NumpadType, get: () => string, set: (v: number) => void, extraClass?: CssClass): HTMLElement {
  return button(id, text, 'Change', () => new Numpad(type, get, s => {
    const x = Number(s);
    if (isFinite(x)) {
      set(x);
    }
  }), '', extraClass);
}
