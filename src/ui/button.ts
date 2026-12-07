import {EventHandler, valueOrError} from '../common/common';
import {btnClass, css, cssClass, CssClass} from './commonStyles';
import {Icon, svgIcon} from './icons';
import {beep, Content, ContentElement, element, getElement, ifPresent} from './ui';

export function button(id: string, content: Content, title: string,
                       click?: EventHandler, value: string = "", css?: CssClass): HTMLButtonElement {
  const btn = element('button', id, btnClass.plus(css), content) as HTMLButtonElement
  btn.title = title
  btn.value = value
  btn.onclick = e => {
    beep()
    click?.(e)
  }
  return btn
}

export function setButtonText(id: string, text: string) {
  ifPresent(id, button => {
    button.replaceChildren(text)
  })
}

export function setButton(id: string, isEnabled: boolean, iconName: Icon, onClick?: EventHandler) {
  ifPresent(id, button => {
    (button as HTMLButtonElement).disabled = !isEnabled;
    button.replaceChildren(btnIcon(iconName))
    if (onClick != undefined) {
      button.onclick = onClick
    }
  })
}

export function setButtonIcon(id: string, iconName: Icon) {
  ifPresent(id, button => {
    const text = button.dataset.label;
    button.replaceChildren(...(text ? iconText(iconName, text) : [btnIcon(iconName)]))
  })
}

/** An icon with a short label after it, on one line, as button content. */
export function iconText(icon: Icon, text: string): ContentElement[] {
  const wrapper = document.createElement('span')  // not a bare string: appendContent() would replace the icon
  wrapper.style.whiteSpace = 'nowrap'
  wrapper.append(svgIcon(icon, "1.3em", "1.3em", "currentColor", btnIconTextClass), text)
  return [wrapper]
}

/** A button with an icon and a short label; setButtonIcon() keeps the label. */
export function labelledButton(id: string, icon: Icon, text: string, title: string, click?: EventHandler,
                               value: string = ""): HTMLButtonElement {
  const btn = button(id, iconText(icon, text), title, click, value)
  btn.dataset.label = text
  return btn
}

export function getButton(id: string) {
  return getElement(id) as HTMLButtonElement
}

export function getButtonValuesAsNumber(e: Event): number {
  return Number(getButtonValueAsString(e));
}

export function getButtonValueAsString(e: Event): string {
  let btn = getParentButtonOrError(e);
  return btn.value;
}

export function getParentButton(e: Event): HTMLButtonElement | null {
  let c: HTMLElement | null = e.target as HTMLElement
  while (c != null && !(c instanceof HTMLButtonElement)) {
    c = c.parentElement
  }
  return c;
}

function getParentButtonOrError(e: Event): HTMLButtonElement {
  return valueOrError(getParentButton(e), () => `Cannot find parent button of ${(e.target as HTMLElement).id}`);
}

/** An icon for a button, in the button's text colour (so it follows the theme and the disabled look). */
export function btnIcon(icon: Icon, color: string = "currentColor"): SVGSVGElement {
  return svgIcon(icon, "1.3em", "1.3em", color, btnIconClass)
}

const btnIconClass = cssClass("btnIcon", css`
    vertical-align: text-top;
    user-select: none; /* Disable text selection (standard) */
    touch-action: manipulation;
`)

const btnIconTextClass = cssClass("btnIconText", css`
    vertical-align: text-top;
    margin-right: 0.3em;
    user-select: none;
    touch-action: manipulation;
`)
