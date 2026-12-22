import {NumpadType} from '../numpad';
import {css, cssClass, CssClass} from '../commonStyles';
import {numFieldButton} from '../controls';
import {isInchMode} from '../../machine/modal';

/** Helpers shared by the panels of the Manual page (pointPanel.ts, millPanel.ts, centerPanel.ts). */

/** Decimals shown for lengths in the active units (as the DRO). */
export const decimals = () => isInchMode() ? 3 : 2;

/** A value button that opens the numpad; `set` gets the typed number, if it is a number. */
export function numberButton(id: string, text: string, type: NumpadType, get: () => string, set: (v: number) => void, extraClass?: CssClass): HTMLElement {
  return numFieldButton({
    id,
    title: 'Change',
    valueText: text,
    type,
    getNumpadValue: get,
    css: manualNumBtnClass.plus(extraClass),
    onCommit: s => {
      const x = Number(s);
      if (isFinite(x)) {
        set(x);
      }
    },
  });
}

const manualNumBtnClass = cssClass("manualNumBtn", css`
  width: 100%;
  height: var(--ctrl-lg);
  padding: 0;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  font-size: 0.85em;
  font-weight: 400;
`)
