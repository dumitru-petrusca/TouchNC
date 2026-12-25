let classes: CssClass[] = []

export class Css {
  public readonly style: string

  constructor(style: string) {
    this.style = style;
  }
}

export class CssClass {
  public readonly name: string
  style: string;

  constructor(name: string, style: string) {
    this.name = name;
    this.style = style;
  }

  plus(css?: CssClass) {
    if (css == undefined) {
      return this;
    }
    return new CssClass(this.name + " " + css.name, "")
  }
}

export function css(css: TemplateStringsArray): Css {
  return new Css(css.toString())
}

export function cssClass(name: string, css: Css): CssClass {
  let cssClass = new CssClass(name, css.style);
  classes.push(cssClass)
  return cssClass
}

const STYLESHEET_ID = 'touchnc-styles';

/**
 * Writes all CSS (the global rules, then every cssClass() in the order they were defined) into one
 * <style> element in the head. The order matters for the cascade, exactly as with one tag per rule.
 * Calling it again rewrites the same element, so it never adds duplicate rules.
 */
export function registerClasses(): void {
  let style = document.getElementById(STYLESHEET_ID) as HTMLStyleElement | null;
  if (style == null) {
    style = document.createElement('style');
    style.id = STYLESHEET_ID;
    document.head.appendChild(style);
  }
  style.textContent = [
    ...globalRules,
    ...classes.map(c => `.${c.name} { ${c.style} }`),
  ].join('\n');
}

const globalRules: string[] = []

/** A rule for any selector (not only a class), e.g. the theme variables on :root. */
export function globalCss(selector: string, css: Css) {
  globalRules.push(`${selector} { ${css.style} }`)
}

// ---- Theme: design tokens, colours and text sizes. Light is the default; Dark is chosen in Preferences.
// Text sizes are in rem (the root font is 10px), so they don't compound when nested.
globalCss(':root', css`
  color-scheme: light;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --radius-pill: 999px;

  --ctrl-sm: 36px;
  --ctrl-md: 44px;
  --ctrl-lg: 50px;

  --text-xs: 1.35rem;
  --text-sm: 1.65rem;
  --text-md: 2.0rem;
  --text-lg: 2.4rem;
  --text-xl: 2.72rem;
  --text-normal: 2.72rem;
  --text-small: 2.08rem;

  --bg: #ffffff;
  --text: #000000;
  --muted: #8a8a8a;
  --panel-bg: #ffffff;
  --card-bg: #f6f8fa;
  --card-header: #e6ecf2;
  --card-configured-header: #d8eedc;
  --card-configured-accent: #3f9a3f;
  --card-border: #c5d1dc;
  --row-sep: rgba(0, 0, 0, 0.08);
  --border: #5755d9;
  --btn-bg: #add8e6;
  --btn-text: #000000;
  --btn-disabled-bg: #f0f0f0;
  --btn-disabled-text: #9a9a9a;
  --btn-on-bg: #9bd89b;
  --btn-on-ring: #3f9a3f;
  --input-bg: #e0ffff;
  --calc-util-bg: #eef2f6;
  --menu-bg: #f9f9f9;
  --menu-hover: #e0e0e0;
  --viewer-bg: #ffffff;
  --accent: #2f74d0;
  --accent-soft: rgba(47, 116, 208, 0.14);
  --accent-text: #1d5cb8;
  --danger: #c93737;
  --danger-soft: rgba(201, 55, 55, 0.14);
  --warning: #d97706;
  --warning-soft: rgba(217, 119, 6, 0.14);
  --success: #2c6e49;
  --success-soft: rgba(44, 110, 73, 0.14);
  --msg-error: #c00000;
  --msg-warning: #9a4d00;
  --msg-info: #1d6b1d;
`)

globalCss(':root[data-theme="dark"]', css`
  color-scheme: dark;
  --bg: #15181c;
  --text: #e8e8e8;
  --muted: #8d97a1;
  --panel-bg: #1e2227;
  --card-bg: #1e2227;
  --card-header: #252b33;
  --card-configured-header: #1d3226;
  --card-configured-accent: #4aa85b;
  --card-border: #36404d;
  --row-sep: rgba(255, 255, 255, 0.07);
  --border: #3b4452;
  --btn-bg: #27496d;
  --btn-text: #eef4fa;
  --btn-disabled-bg: #23272c;
  --btn-disabled-text: #5f6973;
  --btn-on-bg: #2e7a3a;
  --btn-on-ring: #7fd68e;
  --input-bg: #1f3a44;
  --calc-util-bg: #2a3038;
  --menu-bg: #1e2227;
  --menu-hover: #2c333b;
  --viewer-bg: #1e2227;
  --accent: #2f74d0;
  --accent-soft: rgba(47, 116, 208, 0.22);
  --accent-text: #6db3ff;
  --danger: #c93737;
  --danger-soft: rgba(201, 55, 55, 0.22);
  --warning: #f59e0b;
  --warning-soft: rgba(245, 158, 11, 0.18);
  --success: #22c55e;
  --success-soft: rgba(34, 197, 94, 0.18);
  --msg-error: #ff6b6b;
  --msg-warning: #ffb547;
  --msg-info: #7bd88f;
`)

globalCss('html, body', css`
  background: var(--bg);
  color: var(--text);
`)

export const textInputClass = cssClass("textInput", css`
  display: inline-block;
  text-align: left;
  font-size: 0.85em;
  user-select: auto;
  outline: none;
  cursor: pointer;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--input-bg);
  color: var(--text);
  padding: 0;
  width: 100%;
  height: 40px;
`)

cssClass("textInput:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)

export const btnClass = cssClass("btn", css`
  display: inline-block;
  text-align: center;
  font-size: 0.85em;
  outline: none;
  cursor: pointer;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  border: none;
  border-radius: var(--radius-sm);
  padding: 0;
  width: 100%;
  height: var(--ctrl-lg);
  vertical-align: middle;
  user-select: none;           /* Disable text selection (standard) */
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
`)

cssClass("btn:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)

export const btnPrimaryClass = cssClass("btnPrimary", css`
  background-color: var(--accent);
  color: #ffffff;
  font-weight: 600;
`)

cssClass("btnPrimary:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)

export const btnDangerClass = cssClass("btnDanger", css`
  background-color: var(--danger);
  color: #ffffff;
  font-weight: 600;
`)

cssClass("btnDanger:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)

export const btnGhostClass = cssClass("btnGhost", css`
  background-color: transparent;
  color: var(--text);
`)

cssClass("btnGhost:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("btnGhost:disabled", css`
  background-color: transparent;
  color: var(--btn-disabled-text);
`)

export const btnSmClass = cssClass("btnSm", css`
  height: var(--ctrl-sm);
  font-size: var(--text-xs);
  width: auto;
  padding: 0 12px;
`)

export const btnMdClass = cssClass("btnMd", css`
  height: var(--ctrl-md);
  font-size: var(--text-sm);
  width: auto;
  padding: 0 16px;
`)

export const fullscreenBtnClass = cssClass("fullscreenBtn", css`
  width: var(--ctrl-lg);
  height: var(--ctrl-lg);
  min-width: var(--ctrl-lg);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
`)

/** A toggle that is on (or a button being held): a darker fill with a ring, clearly pressed. */
export const btnOnClass = cssClass("btnOn", css`
  background-color: var(--btn-on-bg);
  box-shadow: inset 0 0 0 3px var(--btn-on-ring);
`)

/** Shows a toggle button as on or off. */
export function setToggled(e: HTMLElement, on: boolean) {
  e.classList.toggle(btnOnClass.name, on);
}

// labels on the main screens (T0, XY, the axis letters) use the normal text size, like the buttons
cssClass("tablettab .label", css`
  font-size: var(--text-normal);
`)

export const floatingButtonClass = cssClass("floatingButton", css`
  position: absolute;
  top: 0.25em;
  right: 0.25em;
  z-index: 1;
  width: 2em;

  display: inline-block;
  text-align: center;
  font-size: 0.85em;
  outline: none;
  cursor: pointer;
  background-color: transparent;
  border: none;
  padding: 0;
  height: 40px;
`)

export const navRowClass = cssClass("navRow", css`
  display: grid;
  grid-template-columns: auto 1.05fr 7.05fr 1.15fr 1.9fr 1.9fr 3.2fr var(--ctrl-lg);
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

export const manualNavRowClass = cssClass("manualNavRow", css`
  display: grid;
  grid-template-columns: auto 1.05fr 7.05fr 1.15fr 1.9fr 1.9fr var(--ctrl-lg);
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

export const programNavRowClass = cssClass("programNavRow", css`
  display: grid;
  grid-template-columns: auto minmax(56px, 1.05fr) minmax(0, 8fr) minmax(105px, 1.9fr) minmax(160px, 3.2fr) var(--ctrl-lg);
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

export const toolsNavRowClass = cssClass("toolsNavRow", css`
  display: grid;
  grid-template-columns: auto 56px minmax(0, 1fr) var(--ctrl-lg);
  gap: 8px;
  align-items: center;
  width: 100%;
  max-width: 100%;
`)

/** Tools bar with action buttons (e.g. `Holders`, [R288]) between the inline strip and Fullscreen. */
export const toolsNavRowActionsClass = cssClass("toolsNavRowActions", css`
  grid-template-columns: auto 56px minmax(0, 1fr) auto var(--ctrl-lg);
`)

cssClass("toolsNavRow #tools-holders-btn, .toolsNavRow #tools-export-btn", css`
  height: var(--ctrl-lg);
  padding: 0 12px;
  font-size: var(--text-small);
  white-space: nowrap;
`)

cssClass("navRow #tool, .manualNavRow #tool, .programNavRow #tool, .toolsNavRow #tool", css`
  height: 50px;
  min-width: 56px;
  padding: 0 12px;
  justify-content: center;
  white-space: nowrap;
`)

cssClass("navRow #active-state, .manualNavRow #active-state, .programNavRow #active-state", css`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 0 0.25em;
`)

cssClass("navRow #spindle, .navRow #coolant, .manualNavRow #spindle, .manualNavRow #coolant, .programNavRow #coolant", css`
  font-size: var(--text-small);
`)

export const tabletTabClass = cssClass("tablettab", css`
  display: grid;
  grid-template-rows: auto auto auto 1fr;
  gap: 10px;
  text-align: center;
  background-color: var(--bg);
  color: var(--text);
  font-family: sans-serif;
  font-size: 3.2rem;
  user-select: none;

  padding-top: 10px;
  padding-bottom: 10px;

  width: 100%;
  max-width: 100%;
  max-height: 100%;
  overflow: auto;
`)

/** The machine position next to the work position: small and grey. */
export const droMposClass = cssClass("droMpos", css`
  font-size: var(--text-small);
  color: var(--muted);
  justify-self: right;
  align-self: center;
  font-variant-numeric: tabular-nums;
`)

/** The work position: the biggest number on the screen. */
export const wposClass = cssClass("wpos", css`
  font-size: 1em;  /* of the tab font: as big as the button allows (other buttons use 0.85em) */
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  overflow: hidden;  /* never widens its column */
  display: flex;
  align-items: center;
  justify-content: center;
`)

// While a program runs the position can't be edited, but it is what you watch: instead of being
// dimmed with the other locked controls it becomes a plain readout, even bigger, on the page colour.
cssClass("programRunning .btn.wpos", css`
  opacity: 1;
  font-size: 1.15em;
  background: transparent;
  color: var(--text);
  box-shadow: inset 0 0 0 2px var(--btn-bg);
`)
