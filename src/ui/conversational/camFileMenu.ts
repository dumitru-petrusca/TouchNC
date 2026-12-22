import {button} from '../button';
import {css, cssClass, CssClass} from '../commonStyles';
import {panel} from '../ui';

/** Compact CAM file actions. Only listen for outside taps while a popup is open. [R267] */
export function camFileMenu(id: string, label: string, items: HTMLButtonElement[], style: CssClass) {
  const trigger = button(id, label, label, () => {
    if (!popup.hidden) return close();
    popup.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', escape);
  }, '', style);
  trigger.classList.add('camFileTrigger');
  const popup = panel(`${id}-menu`, menuClass, items);
  popup.hidden = true;
  trigger.setAttribute('aria-controls', popup.id);
  trigger.setAttribute('aria-expanded', 'false');
  const element = panel('', anchorClass, [trigger, popup]);
  const outside = (e: Event) => { if (!element.contains(e.target as Node)) close(); };
  const escape = (e: KeyboardEvent) => {
    if (e.key == 'Escape') {
      close();
      trigger.focus();
    }
  };
  function close() {
    popup.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', escape);
  }
  popup.addEventListener('click', close, true);
  element.addEventListener('focusout', e => {
    if (e.relatedTarget instanceof Node && !element.contains(e.relatedTarget)) close();
  });
  return {element, trigger, close};
}

const anchorClass = cssClass('camFileAnchor', css`
  position: relative;
`);
const menuClass = cssClass('camFileMenu', css`
  position: absolute;
  z-index: 35;
  top: calc(100% + 5px);
  left: 0;
  background: var(--menu-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: 0 6px 18px rgba(0,0,0,.32);
  overflow: hidden auto;
  max-height: calc(100vh - 78px);
`);
cssClass('camFileTrigger::after', css`
  content: '';
  display: inline-block;
  margin-left: 12px;
  vertical-align: middle;
  border: 6px solid transparent;
  border-bottom: none;
  border-top-color: currentColor;
`);
cssClass('camFileBar .camFileMenu .btn', css`
  display: block;
  text-align: left;
  border-radius: var(--radius-sm);
  padding: 0 16px;
  font-size: 1.8rem;
  color: var(--text);
  background: transparent;
`);
cssClass('camFileMenu .btn:not(:disabled):hover, .camFileMenu .btn:focus-visible', css`
  background-color: var(--menu-hover);
  outline: 2px solid var(--btn-on-ring);
  outline-offset: -2px;
`);
cssClass('camFileMenu .btn:disabled', css`opacity: .45;`);
cssClass('camFileMenu #step-clear', css`border-top: 1px solid var(--border);`);
