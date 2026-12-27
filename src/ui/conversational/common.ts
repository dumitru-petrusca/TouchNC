import {NumpadType} from '../numpad';
import {css, cssClass, CssClass} from '../commonStyles';
import {
  numFieldButton, numFieldInlineClass, numFieldInlineLabelClass, numFieldInlineLabelledClass, numFieldInlineValueClass,
} from '../controls';
import {beep} from '../feedback';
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

/**
 * An inline-labelled `--card-bg` number button (muted label left, bold value right) that opens the
 * numpad, as on `Tools` and `Settings` ([R375]).
 */
export function labelledNumberButton(id: string, label: string, text: string, type: NumpadType, get: () => string,
                                     set: (v: number) => void, extraClass?: CssClass, title?: string): HTMLButtonElement {
  return numFieldButton({
    id,
    label,
    title: title ?? label,
    valueText: text,
    type,
    getNumpadValue: get,
    css: manualCardClass.plus(extraClass),
    onCommit: s => {
      const x = Number(s);
      if (isFinite(x)) {
        set(x);
      }
    },
  });
}

/** A plain action button styled like {@link labelledNumberButton}: `label` left, `valueText` right ([R375]). */
export function cardButton(id: string, label: string, valueText: string, title: string, onClick: () => void,
                           extraClass?: CssClass): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  if (id) btn.id = id;
  btn.title = title;
  btn.className = numFieldInlineClass.plus(numFieldInlineLabelledClass).plus(manualCardClass).plus(extraClass).name;
  const lbl = document.createElement('span');
  lbl.className = numFieldInlineLabelClass.name;
  lbl.textContent = label;
  const val = document.createElement('span');
  val.className = numFieldInlineValueClass.name;
  val.textContent = valueText;
  btn.append(lbl, val);
  btn.onclick = () => {
    beep();
    onClick();
  };
  return btn;
}

/** Card height for the Manual setup panels' inline-labelled buttons ([R375]). */
export const manualCardClass = cssClass("manualCard", css`
  height: var(--ctrl-md);
`)

const manualNumBtnClass = cssClass("manualNumBtn", css`
  width: 100%;
  height: var(--ctrl-lg);
  padding: 0;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  font-size: 0.85em;
  font-weight: 400;
`)
