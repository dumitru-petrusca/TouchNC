import {EventHandler} from '../common/common';
import {css, cssClass, CssClass, textInputClass} from './commonStyles';

export type ContentElement = HTMLElement | SVGSVGElement | string
export type Content = ContentElement | ContentElement[]

export let isInputFocused = false; // Reports whether a text input box has focus

// Basic

export function setEnabled(id: string, enabled: boolean) {
  ifPresent(id, e => (e as any).disabled = !enabled);
}

/** Tracks focus on a text input or textarea so keyboard jogging pauses while typing. */
export function trackInputFocus<T extends HTMLElement>(el: T): T {
  const isTextControl = () => {
    const tag = el.tagName.toLowerCase();
    return tag == "textarea" ||
      (tag == "input" && ["text", "password", "search"].includes((el as unknown as HTMLInputElement).type));
  };
  el.addEventListener('focus', () => {
    if (isTextControl()) {
      isInputFocused = true;
    }
  });
  el.addEventListener('blur', () => {
    if (isTextControl()) {
      isInputFocused = false;
    }
  });
  return el;
}

// Element

export function element(type: string, id: string, css?: CssClass, content?: Content, onChange?: EventHandler): HTMLElement {
  const e = document.createElement(type);
  if (id != "") {
    e.id = id;
  }
  if (css != null) {
    e.className = css.name;
  }
  if (onChange != undefined) {
    e.onchange = onChange
  }
  trackInputFocus(e);
  appendContent(e, content)
  return e
}

/**
 * Appends content to an element. Strings are always added as plain text (never parsed as HTML), so
 * file names, server replies and other untrusted text can't inject markup (BUG.md #31). To show
 * structure (bold, line breaks, icons), pass elements instead.
 */
export function appendContent(e: HTMLElement, content?: Content | null) {
  if (content != null) {
    switch (typeof (content)) {
      case 'string':
        e.append(content);
        break;
      case 'object':
        if (content?.constructor === Array) {
          content.forEach((item) => appendContent(e, item));
        } else {
          e.appendChild(content as any)
        }
        break;
      default:
        throw new Error("Unsupported child: " + e)
    }
  }
}

export function getElement(id: string): HTMLElement {
  let e = document.getElementById(id);
  if (e == null) {
    throw Error("Cannot find element with id: " + id);
  }
  return e;
}

export function ifPresent(name: string, action: (e: HTMLElement) => void) {
  let e = document.getElementById(name);
  if (e != null) {
    action(e);
  }
}

// Label

/** A label: the default label style (flex row, 40 px high), or `css` instead of it when given. */
export function label(id: string, content: Content, css?: CssClass): HTMLElement {
  return panel(id, css ?? labelClass, content);
}

const labelClass = cssClass("label", css`
  display: flex;
  align-items: center;
  height: 40px;
`)

// TextInput

export function textInput(id: string, placeholder: string, value: string = "", onChange?: EventHandler, css?: CssClass): HTMLInputElement {
  const e = element('input', id, textInputClass.plus(css), undefined, onChange) as HTMLInputElement
  e.type = "text"
  e.value = value
  e.placeholder = placeholder
  return e
}

export function setTextInput(id: string, value: string) {
  ifPresent(id, e => (e as HTMLInputElement).value = value)
}

export function getTextInput(id: string): string {
  return (getElement(id) as HTMLInputElement).value
}

// Checkbox

export function checkbox(id: string, value: boolean, css?: CssClass, onChange?: EventHandler) {
  const e = element("input", id, css, undefined, onChange) as HTMLInputElement;
  e.type = "checkbox"
  e.checked = value;
  return e
}

// Panels

export function panel(id: string, css?: CssClass, content?: Content): HTMLDivElement {
  let e = element('div', id, css, content) as HTMLDivElement;
  if (css != null) {
    e.className = css.name;
  }
  return e
}

export function spacer(size: number): HTMLElement {
  return panel('', spacerClass, '')
}

// Various

export const toggleFullscreen = () => {
  if (document.fullscreenElement) {
    document.exitFullscreen()
  } else {
    document.documentElement.requestFullscreen()
  }
}

const spacerClass = cssClass("spacer", css`
  width: 60px;
  height: 40px;
  border: none;
`)


// Program lock: controls that are unsafe while a program runs (they send G-code, change offsets,
// settings or files, restart the controller...) are marked with unsafeWhileRunning(). While a
// program runs they are dimmed and every click, touch, key press and focus inside them is blocked.
// This does not touch their `disabled` state, which other code manages.

const UNSAFE_ATTR = 'data-unsafe-while-running';
let programRunning = false;

/** Marks an element (and everything inside it) as unusable while a program runs. */
export function unsafeWhileRunning<T extends HTMLElement>(e: T, unsafe = true): T {
  e.toggleAttribute(UNSAFE_ATTR, unsafe);
  return e;
}

export function isProgramRunning(): boolean {
  return programRunning;
}

export function setProgramRunning(running: boolean) {
  programRunning = running;
  document.body.classList.toggle(programRunningClass.name, running);
  if (running) {
    const focused = document.activeElement as HTMLElement | null;
    if (focused?.closest?.(`[${UNSAFE_ATTR}]`)) {
      focused.blur();
    }
  }
}

if (typeof document != 'undefined') {
  for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown', 'touchstart', 'keydown', 'focusin', 'change']) {
    document.addEventListener(type, e => {
      const target = e.target as Element | null;
      if (programRunning && target?.closest?.(`[${UNSAFE_ATTR}]`)) {
        e.stopPropagation();
        e.preventDefault();
        if (type == 'focusin') {
          (target as HTMLElement).blur();
        }
      }
    }, {capture: true, passive: false});
  }
}

const programRunningClass = cssClass("programRunning", css``)

cssClass(`programRunning [${UNSAFE_ATTR}]`, css`
  opacity: 0.4;
  pointer-events: none;
`)
