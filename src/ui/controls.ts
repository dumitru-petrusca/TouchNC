import {css, cssClass, CssClass, setToggled} from './commonStyles';
import {button} from './button';
import {beep} from './feedback';
import {Numpad, NumpadType} from './numpad';
import {Content, element, panel, unsafeWhileRunning} from './ui';

// Shared touch-first UI primitives built on [P11] design tokens.
// Every interactive control calls beep() on click and avoids <input type="number"> ([P10]).

// ---- Numeric field button

export type NumFieldVariant = 'inline' | 'tile';
export type NumFieldAlign = 'left' | 'center' | 'right';

export interface NumFieldOptions {
  id?: string;
  title?: string;
  label?: string;
  valueText: string;
  getNumpadValue: () => string;
  onCommit: (raw: string) => void;
  type?: NumpadType;
  variant?: NumFieldVariant;
  align?: NumFieldAlign;
  disabled?: boolean;
  css?: CssClass;
  onBeforeOpen?: () => boolean;
}

/**
 * Touch-friendly numeric field button that opens TouchNC's Numpad popup on click.
 * Supports a compact 'inline' value button (with optional left-aligned muted label),
 * and a stacked 2-line 'tile' card.
 */
export function numFieldButton(opts: NumFieldOptions): HTMLButtonElement {
  const variant = opts.variant ?? 'inline';
  const btn = document.createElement('button');
  btn.type = 'button';
  if (opts.id) btn.id = opts.id;
  if (opts.title) {
    btn.title = opts.title;
  } else if (opts.label) {
    btn.title = opts.label;
  }
  if (opts.disabled) btn.disabled = true;

  const baseCss = variant == 'tile'
    ? numFieldTileClass
    : opts.label != undefined
      ? numFieldInlineClass.plus(numFieldInlineLabelledClass)
      : numFieldInlineClass;
  const alignCss = opts.align == 'left'
    ? numFieldAlignLeftClass
    : opts.align == 'right'
      ? numFieldAlignRightClass
      : opts.align == 'center'
        ? numFieldAlignCenterClass
        : undefined;
  btn.className = baseCss.plus(alignCss).plus(opts.css).name;

  if (variant == 'tile') {
    if (opts.label != undefined) {
      const lbl = document.createElement('span');
      lbl.className = numFieldTileLabelClass.name;
      lbl.textContent = opts.label;
      btn.appendChild(lbl);
    }
    const val = document.createElement('span');
    val.className = numFieldTileValueClass.name;
    val.textContent = opts.valueText;
    btn.appendChild(val);
  } else if (opts.label != undefined) {
    const lbl = document.createElement('span');
    lbl.className = numFieldInlineLabelClass.name;
    lbl.textContent = opts.label;
    const val = document.createElement('span');
    val.className = numFieldInlineValueClass.name;
    val.textContent = opts.valueText;
    btn.append(lbl, val);
  } else {
    btn.textContent = opts.valueText;
  }

  btn.onclick = () => {
    beep();
    if (opts.onBeforeOpen && !opts.onBeforeOpen()) return;
    new Numpad(opts.type ?? NumpadType.FLOAT, opts.getNumpadValue, opts.onCommit);
  };
  return btn;
}

// ---- Segmented control

export type SegmentedVariant = 'track' | 'pills' | 'tiles';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  title?: string;
  id?: string;
  iconSvg?: string;
  dataset?: Record<string, string>;
  disabled?: boolean;
}

export interface SegmentedOptions<T extends string> {
  id?: string;
  variant?: SegmentedVariant;
  options: SegmentedOption<T>[];
  value: T | null | undefined;
  onSelect: (value: T) => void;
  columns?: number;
  disabled?: boolean;
  css?: CssClass;
  ariaLabel?: string;
}

/**
 * Single-choice touch segmented control in three visual variants:
 * - 'track': recessed grid track with inner pill buttons (e.g. Stock / Setup / Workholding)
 * - 'pills': flex-wrap row of pill buttons (e.g. material tabs)
 * - 'tiles': grid of icon-above-label cards (e.g. Stock shape / Workholding kind)
 */
export function segmentedControl<T extends string>(opts: SegmentedOptions<T>): HTMLElement {
  const variant = opts.variant ?? 'track';
  const containerCss = variant == 'pills'
    ? segPillsClass
    : variant == 'tiles'
      ? segTilesClass
      : segTrackClass;
  const container = panel(opts.id ?? '', containerCss.plus(opts.css));
  container.setAttribute('role', 'group');
  if (opts.ariaLabel) container.setAttribute('aria-label', opts.ariaLabel);
  if (variant == 'track' || variant == 'tiles') {
    const cols = opts.columns ?? Math.max(1, opts.options.length);
    container.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  }

  const btnCss = variant == 'pills'
    ? segPillBtnClass
    : variant == 'tiles'
      ? segTileBtnClass
      : segTrackBtnClass;

  for (const opt of opts.options) {
    const active = opts.value === opt.value;
    const btn = document.createElement('button');
    btn.type = 'button';
    if (opt.id) btn.id = opt.id;
    if (opt.title) btn.title = opt.title;
    btn.className = btnCss.name;
    btn.setAttribute('aria-pressed', String(active));
    setToggled(btn, active);
    if (opts.disabled || opt.disabled) btn.disabled = true;
    if (opt.dataset) {
      for (const [k, v] of Object.entries(opt.dataset)) {
        btn.dataset[k] = v;
      }
    }

    if (variant == 'tiles') {
      if (opt.iconSvg) {
        const iconWrap = document.createElement('span');
        iconWrap.className = segTileIconClass.name;
        const trimmed = opt.iconSvg.trim();
        // constant SVG icon markup provided by callers, never untrusted user text
        iconWrap.innerHTML = trimmed.startsWith('<svg')
          ? trimmed
          : `<svg viewBox="0 0 44 36" width="40" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${trimmed}</svg>`;
        btn.appendChild(iconWrap);
      }
      const lbl = document.createElement('span');
      lbl.className = segTileLabelClass.name;
      lbl.textContent = opt.label;
      btn.appendChild(lbl);
    } else {
      btn.textContent = opt.label;
    }

    btn.onclick = () => {
      beep();
      opts.onSelect(opt.value);
    };
    container.appendChild(btn);
  }
  return container;
}

// ---- Popup menu

export interface PopupMenuItem {
  id?: string;
  label: string;
  title?: string;
  onClick?: (e: Event) => void;
  disabled?: boolean;
  hidden?: boolean;
  dividerBefore?: boolean;
  danger?: boolean;
  unsafe?: boolean;
  isEnabled?: () => boolean;
  dataset?: Record<string, string>;
}

export interface PopupMenuOptions {
  id?: string;
  /** Optional externally-owned trigger button (e.g. sidebar logo tile). */
  trigger?: HTMLButtonElement;
  triggerId?: string;
  triggerLabel?: Content;
  triggerTitle?: string;
  triggerCss?: CssClass;
  caret?: boolean;
  align?: 'left' | 'right';
  menuId?: string;
  menuCss?: CssClass;
  /** Base class for menu items (defaults to popupMenuItemClass). */
  itemCss?: CssClass;
  items?: PopupMenuItem[];
  onOpen?: () => void;
  onOpenChange?: (open: boolean) => void;
  /** When true, programmatic clicks on menu items while closed are ignored. */
  requireOpen?: boolean;
  disabled?: boolean;
}

export interface PopupMenuHandle {
  element: HTMLElement;
  trigger: HTMLButtonElement;
  menu: HTMLElement;
  open: () => void;
  close: () => void;
  toggle: () => void;
  isOpen: () => boolean;
  setItems: (items: PopupMenuItem[]) => void;
  setDisabled: (disabled: boolean) => void;
}

/** Accessible touch popup menu with Escape, outside-pointer/click, and focusout dismissal. */
export function popupMenu(opts: PopupMenuOptions): PopupMenuHandle {
  const menuAlignCss = opts.align == 'right' ? popupMenuRightClass : popupMenuLeftClass;
  const menu = panel(opts.menuId ?? '', popupMenuListClass.plus(menuAlignCss).plus(opts.menuCss));
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  let openState = false;
  let anchor: HTMLElement;
  const externalTrigger = opts.trigger;

  const isInside = (target: Node | null) =>
    Boolean(target && (menu.contains(target) || trigger.contains(target) || anchor.contains(target)));

  const outside = (e: Event) => {
    if (!isInside(e.target as Node | null)) close();
  };

  const onEscape = (e: KeyboardEvent) => {
    if (e.key == 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      trigger.focus();
    }
  };

  const close = () => {
    if (!openState) return;
    openState = false;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', onEscape);
    opts.onOpenChange?.(false);
  };

  const open = () => {
    if (trigger.disabled || openState) return;
    opts.onOpen?.();
    openState = true;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', onEscape);
    opts.onOpenChange?.(true);
  };

  const toggle = () => {
    if (trigger.disabled) return;
    if (openState) {
      close();
    } else {
      open();
    }
  };

  let trigger: HTMLButtonElement;
  if (externalTrigger) {
    trigger = externalTrigger;
  } else {
    const labelContent = opts.triggerLabel ?? '';
    const triggerContent: Content = opts.caret
      ? [...[labelContent].flat(), createCaret()]
      : labelContent;
    trigger = button(
      opts.triggerId ?? '',
      triggerContent,
      opts.triggerTitle ?? '',
      toggle,
      '',
      opts.triggerCss,
    );
    trigger.type = 'button';
  }
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  if (menu.id) trigger.setAttribute('aria-controls', menu.id);
  if (opts.disabled) trigger.disabled = true;

  const onFocusOut = (e: FocusEvent) => {
    if (openState && e.relatedTarget instanceof Node && !isInside(e.relatedTarget)) {
      close();
    }
  };

  if (externalTrigger) {
    anchor = panel(opts.id ?? '', popupMenuAnchorClass);
    trigger.addEventListener('focusout', onFocusOut);
    menu.addEventListener('focusout', onFocusOut);
  } else {
    anchor = panel(opts.id ?? '', popupMenuAnchorClass, [trigger, menu]);
    anchor.addEventListener('focusout', onFocusOut);
  }

  const itemBaseCss = opts.itemCss ?? popupMenuItemClass;
  const setItems = (items: PopupMenuItem[]) => {
    const nodes: HTMLElement[] = [];
    for (const item of items) {
      if (item.hidden) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      if (item.id) btn.id = item.id;
      if (item.title) btn.title = item.title;
      btn.className = itemBaseCss
        .plus(item.dividerBefore ? popupMenuItemDividerClass : undefined)
        .plus(item.danger ? popupMenuItemDangerClass : undefined)
        .name;
      btn.setAttribute('role', 'menuitem');
      if (item.disabled) btn.disabled = true;
      if (item.unsafe) unsafeWhileRunning(btn);
      if (item.dataset) {
        for (const [k, v] of Object.entries(item.dataset)) {
          btn.dataset[k] = v;
        }
      }
      btn.textContent = item.label;
      btn.onclick = e => {
        if ((opts.requireOpen && !openState) || btn.disabled || item.isEnabled?.() === false) return;
        beep();
        close();
        item.onClick?.(e);
      };
      nodes.push(btn);
    }
    menu.replaceChildren(...nodes);
  };

  const setDisabled = (disabled: boolean) => {
    trigger.disabled = disabled;
    if (disabled) close();
  };

  if (opts.items) setItems(opts.items);

  return {
    element: anchor,
    trigger,
    menu,
    open,
    close,
    toggle,
    isOpen: () => openState,
    setItems,
    setDisabled,
  };
}

function createCaret(): HTMLSpanElement {
  const caret = document.createElement('span');
  caret.className = popupMenuCaretClass.name;
  caret.setAttribute('aria-hidden', 'true');
  caret.textContent = '\u25BE';
  return caret;
}

// ---- Select field

export interface SelectFieldOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectFieldGroup {
  label: string;
  options: SelectFieldOption[];
}

export type SelectFieldItem = SelectFieldOption | SelectFieldGroup;

export interface SelectFieldOptions {
  id?: string;
  title?: string;
  ariaLabel?: string;
  options: SelectFieldItem[];
  value?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  css?: CssClass;
}

/** Unified touch-friendly <select> styled with [P11] design tokens. */
export function selectField(opts: SelectFieldOptions): HTMLSelectElement {
  const sel = element('select', opts.id ?? '', selectFieldClass.plus(opts.css)) as HTMLSelectElement;
  if (opts.title) sel.title = opts.title;
  if (opts.ariaLabel) sel.setAttribute('aria-label', opts.ariaLabel);
  if (opts.disabled) sel.disabled = true;

  const makeOption = (opt: SelectFieldOption) => {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    if (opt.disabled) o.disabled = true;
    return o;
  };

  for (const item of opts.options) {
    if ('options' in item) {
      const grp = document.createElement('optgroup');
      grp.label = item.label;
      for (const opt of item.options) grp.appendChild(makeOption(opt));
      sel.appendChild(grp);
    } else {
      sel.appendChild(makeOption(item));
    }
  }
  if (opts.value != undefined) sel.value = opts.value;

  sel.onchange = () => {
    beep();
    opts.onChange(sel.value);
  };
  return sel;
}

// ---- Section label

/** Compact uppercase muted section label. */
export function sectionLabel(text: string, id?: string, css?: CssClass): HTMLElement {
  return element('div', id ?? '', sectionLabelClass.plus(css), text);
}

// ---- Badge

export type BadgeTone = 'neutral' | 'accent' | 'info' | 'warning' | 'danger';

/** Compact pill badge with theme-aware semantic tones. */
export function badge(text: string, tone: BadgeTone = 'neutral', id?: string, css?: CssClass): HTMLElement {
  const toneCss = badgeToneClasses[tone];
  return element('span', id ?? '', badgeClass.plus(toneCss).plus(css), text);
}

// ---- Alert banner

export type AlertBannerTone = 'info' | 'warning' | 'danger';

/** Inline theme-aware status or warning banner. */
export function alertBanner(text: string, tone: AlertBannerTone, id?: string, css?: CssClass): HTMLElement {
  const toneCss = alertToneClasses[tone];
  const el = element('div', id ?? '', alertBannerClass.plus(toneCss).plus(css), text);
  el.setAttribute('role', tone == 'danger' ? 'alert' : 'status');
  return el;
}

// ---- Styles

export const numFieldInlineClass = cssClass("numFieldInline", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--ctrl-md);
  padding: 0 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
`)

cssClass("numFieldInline:hover:not(:disabled)", css`
  background: var(--menu-hover);
`)

cssClass("numFieldInline:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

cssClass("numFieldInline:disabled .numFieldInlineLabel, .numFieldInline:disabled .numFieldInlineValue", css`
  color: var(--btn-disabled-text);
`)

export const numFieldInlineLabelledClass = cssClass("numFieldInlineLabelled", css`
  display: flex;
  width: 100%;
  min-width: 0;
  justify-content: space-between;
  gap: 8px;
  padding: 0 12px;
  text-align: left;
`)

export const numFieldInlineLabelClass = cssClass("numFieldInlineLabel", css`
  color: var(--muted);
  font-size: 1.45rem;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`)

export const numFieldInlineValueClass = cssClass("numFieldInlineValue", css`
  color: var(--text);
  font-size: 1.85rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
`)

export const numFieldTileClass = cssClass("numFieldTile", css`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 3px;
  min-height: 62px;
  padding: 10px 12px;
  border: none;
  border-radius: var(--radius-md);
  background: var(--card-bg);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
`)

cssClass("numFieldTile:hover:not(:disabled)", css`
  background: var(--menu-hover);
`)

cssClass("numFieldTile:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

cssClass("numFieldTile:disabled .numFieldTileValue", css`
  color: var(--btn-disabled-text);
`)

export const numFieldTileLabelClass = cssClass("numFieldTileLabel", css`
  font-size: 1.1rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  white-space: nowrap;
`)

export const numFieldTileValueClass = cssClass("numFieldTileValue", css`
  font-size: 1.85rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  white-space: nowrap;
`)

const numFieldAlignLeftClass = cssClass("numFieldAlignLeft", css`
  text-align: left;
`)

const numFieldAlignCenterClass = cssClass("numFieldAlignCenter", css`
  text-align: center;
`)

const numFieldAlignRightClass = cssClass("numFieldAlignRight", css`
  text-align: right;
`)

// An inline field lays its value out in a row, so the alignment is horizontal (justify-content) and the
// value stays vertically centred; a tile stacks label and value in a column, so it is align-items.
cssClass("numFieldInline.numFieldAlignLeft", css`
  justify-content: flex-start;
`)
cssClass("numFieldInline.numFieldAlignCenter", css`
  justify-content: center;
`)
cssClass("numFieldInline.numFieldAlignRight", css`
  justify-content: flex-end;
`)
cssClass("numFieldTile.numFieldAlignLeft", css`
  align-items: flex-start;
`)
cssClass("numFieldTile.numFieldAlignCenter", css`
  align-items: center;
`)
cssClass("numFieldTile.numFieldAlignRight", css`
  align-items: flex-end;
`)

export const segTrackClass = cssClass("segTrack", css`
  display: grid;
  gap: 4px;
  padding: 4px;
  border-radius: var(--radius-md);
  background: var(--card-bg);
  box-sizing: border-box;
`)

export const segTrackBtnClass = cssClass("segTrackBtn", css`
  height: 38px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted);
  font-size: 1.45rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
`)

cssClass("segTrackBtn.btnOn", css`
  background: var(--accent);
  color: #ffffff;
  font-weight: 600;
  box-shadow: none;
`)

cssClass("segTrackBtn:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

export const segPillsClass = cssClass("segPills", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
`)

export const segPillBtnClass = cssClass("segPillBtn", css`
  height: var(--ctrl-md);
  padding: 0 18px;
  border: none;
  border-radius: var(--radius-pill);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--text-small);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
`)

cssClass("segPillBtn.btnOn", css`
  background: var(--accent);
  color: #ffffff;
  box-shadow: none;
`)

cssClass("segPillBtn:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

export const segTilesClass = cssClass("segTiles", css`
  display: grid;
  gap: 10px;
`)

export const segTileBtnClass = cssClass("segTileBtn", css`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 12px 8px 10px;
  border-radius: var(--radius-md);
  border: 2px solid transparent;
  background: var(--card-bg);
  color: var(--muted);
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
`)

cssClass("segTileBtn.btnOn", css`
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  box-shadow: none;
`)

cssClass("segTileBtn:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

const segTileIconClass = cssClass("segTileIcon", css`
  display: flex;
  align-items: center;
  justify-content: center;
  color: inherit;
`)

const segTileLabelClass = cssClass("segTileLabel", css`
  font-size: 1.45rem;
  font-weight: 600;
  letter-spacing: 0.01em;
`)

const popupMenuAnchorClass = cssClass("popupMenuAnchor", css`
  position: relative;
  display: inline-flex;
`)

const popupMenuCaretClass = cssClass("popupMenuCaret", css`
  margin-left: 6px;
  font-size: 0.85em;
  line-height: 1;
`)

export const popupMenuListClass = cssClass("popupMenuList", css`
  position: absolute;
  z-index: 35;
  top: calc(100% + 5px);
  min-width: 200px;
  max-height: min(60vh, 420px);
  overflow: hidden auto;
  background: var(--menu-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
`)

const popupMenuLeftClass = cssClass("popupMenuLeft", css`
  left: 0;
`)

const popupMenuRightClass = cssClass("popupMenuRight", css`
  right: 0;
  left: auto;
`)

export const popupMenuItemClass = cssClass("popupMenuItem", css`
  display: block;
  width: 100%;
  min-height: var(--ctrl-md);
  padding: 8px 16px;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-small);
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("popupMenuItem:hover:not(:disabled), .popupMenuItem:focus-visible", css`
  background: var(--menu-hover);
  outline: none;
`)

cssClass("popupMenuItem:disabled", css`
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

const popupMenuItemDividerClass = cssClass("popupMenuItemDivider", css`
  border-top: 1px solid var(--row-sep);
`)

const popupMenuItemDangerClass = cssClass("popupMenuItemDanger", css`
  color: var(--danger);
  font-weight: 600;
`)

export const selectFieldClass = cssClass("selectField", css`
  height: var(--ctrl-md);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  padding: 0 12px;
  font-size: var(--text-sm);
  box-sizing: border-box;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("selectField:focus-visible", css`
  border-color: var(--accent);
  outline: none;
`)

cssClass("selectField:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

export const sectionLabelClass = cssClass("sectionLabel", css`
  font-size: 1.15rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  text-align: left;
`)

export const badgeClass = cssClass("uiBadge", css`
  display: inline-flex;
  align-items: center;
  border-radius: var(--radius-pill);
  padding: 3px 10px;
  font-size: var(--text-xs);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  white-space: nowrap;
`)

const badgeToneClasses: Record<BadgeTone, CssClass> = {
  neutral: cssClass("uiBadgeNeutral", css`
    background: var(--card-bg);
    color: var(--text);
  `),
  accent: cssClass("uiBadgeAccent", css`
    background: var(--accent-soft);
    color: var(--accent-text);
  `),
  info: cssClass("uiBadgeInfo", css`
    background: var(--success-soft);
    color: var(--msg-info);
  `),
  warning: cssClass("uiBadgeWarning", css`
    background: var(--warning-soft);
    color: var(--msg-warning);
  `),
  danger: cssClass("uiBadgeDanger", css`
    background: var(--danger-soft);
    color: var(--msg-error);
  `),
};

export const alertBannerClass = cssClass("alertBanner", css`
  border-radius: var(--radius-sm);
  padding: 8px 12px;
  font-size: var(--text-xs);
  line-height: 1.35;
  text-align: left;
  box-sizing: border-box;
`)

const alertToneClasses: Record<AlertBannerTone, CssClass> = {
  info: cssClass("alertBannerInfo", css`
    background: var(--accent-soft);
    border: 1px solid var(--accent);
    color: var(--accent-text);
  `),
  warning: cssClass("alertBannerWarning", css`
    background: var(--warning-soft);
    border: 1px solid var(--warning);
    color: var(--msg-warning);
  `),
  danger: cssClass("alertBannerDanger", css`
    background: var(--danger-soft);
    border: 1px solid var(--danger);
    color: var(--msg-error);
  `),
};

// ---- Labelled select row

/**
 * Full-row `--card-bg` select row like the Tools page and Settings fields: muted label on the left,
 * bold value on the right; pass a `selectField` styled with {@link selectInlineClass}.
 */
export function selectRow(labelText: string, sel: HTMLSelectElement, css?: CssClass): HTMLElement {
  return panel('', selectRowClass.plus(css), [
    panel('', selectRowLabelClass, labelText),
    sel,
  ]);
}

const selectRowClass = cssClass("selectRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  height: var(--ctrl-md);
  padding: 0 10px 0 12px;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  box-sizing: border-box;
  min-width: 0;
`)

cssClass("selectRow:hover:not(:has(select:disabled))", css`
  background: var(--menu-hover);
`)

cssClass("selectRow:has(select:focus-visible)", css`
  box-shadow: inset 0 0 0 1.5px var(--accent);
`)

cssClass("selectRow:has(select:disabled)", css`
  background: var(--btn-disabled-bg);
`)

cssClass("selectRow:has(select:disabled) .selectRowLabel", css`
  color: var(--btn-disabled-text);
`)

const selectRowLabelClass = cssClass("selectRowLabel", css`
  color: var(--muted);
  font-size: 1.45rem;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
`)

export const selectInlineClass = cssClass("selectInline", css`
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  background: transparent;
  color: var(--text);
  border: none;
  border-radius: 0;
  font-size: 1.75rem;
  font-weight: 600;
  text-align: right;
  text-align-last: right;
  appearance: auto;
`)

cssClass("selectInline:focus-visible", css`
  outline: none;
`)

cssClass("selectInline:disabled", css`
  background: transparent;
  color: var(--btn-disabled-text);
`)

cssClass("selectInline option, .selectInline optgroup", css`
  background: var(--card-bg);
  color: var(--text);
`)
