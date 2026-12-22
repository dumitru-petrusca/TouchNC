import {btnDangerClass, btnPrimaryClass, css, cssClass} from '../ui/commonStyles';

// Styles shared by all dialogs. Dialogs get them through DialogShell (dialogShell.ts); only the
// numpad (a keypad, not a dialog with header and footer) uses the backdrop class directly.

// ---- Backdrop and box

/** The full-screen dimmed backdrop; the dialog box sits near the top, centred horizontally. */
export const modalClass = cssClass("modal", css`
  position: fixed;
  z-index: 10000;
  padding: clamp(24px, 16vh, 140px) 16px 16px;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  overflow: auto;
  background-color: rgba(0, 0, 0, 0.52);
`)

/** The dialog box: header, body and footer stacked. */
export const contentClass = cssClass("content", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto;
  gap: 14px;
  border: 2px solid var(--accent);
  border-radius: var(--radius-lg);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
  margin: 0 auto;
  padding: 16px;
  box-sizing: border-box;
  background-color: var(--panel-bg);
  color: var(--text);
  font-size: var(--text-small);
  width: min(92vw, 540px);
`)

/** Large dialogs (Pins, Status, Files) sit higher and pack a little tighter; each sets its own width. */
export const modalLargeClass = cssClass("modalLarge", css`
  padding: clamp(16px, 12vh, 96px) 16px 16px;
`)

export const contentLargeClass = cssClass("contentLarge", css`
  padding: 14px;
  gap: 10px;
  border-radius: var(--radius-lg);
`)

/** Vertically centered modal backdrop (paired with dataset.display = 'flex' for showModal()). */
export const modalCenteredClass = cssClass("modalCentered", css`
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
`)

cssClass("modalCentered .content", css`
  margin: auto;
`)

/** Sheet variant: light scrim, borderless header row, no footer divider. */
export const modalSheetClass = cssClass("modalSheet", css`
  background-color: rgba(0, 0, 0, 0.18);
`)

export const contentSheetClass = cssClass("contentSheet", css`
  width: min(92vw, 440px);
  margin: auto;
  padding: 18px 20px 16px;
  gap: 14px;
  border: 1px solid var(--card-border);
  border-radius: var(--radius-lg);
`)

cssClass("contentSheet .dialogFooter", css`
  border-top: none;
  padding-top: 2px;
`)

export const sheetHeaderClass = cssClass("sheetHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  text-align: left;
  min-width: 0;
`)

export const sheetTitleGroupClass = cssClass("sheetTitleGroup", css`
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
`)

export const sheetTitleClass = cssClass("sheetTitle", css`
  font-size: 2.3rem;
  font-weight: 700;
  color: var(--text);
  letter-spacing: -0.01em;
  line-height: 1.25;
  min-width: 0;
  overflow-wrap: anywhere;
`)

export const sheetHeaderBadgeClass = cssClass("sheetHeaderBadge", css`
  padding: 4px 11px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 1.45rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
`)

// ---- Header

export const titleRowClass = cssClass("titleRow", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  max-width: 100%;
  min-width: 0;
`)

/** The header bar: optional badge, title, optional subtitle, and optional items on the right. */
export const titleClass = cssClass("title", css`
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--card-header);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  padding: 8px 14px;
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
  text-align: left;
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
`)

export const titleTextClass = cssClass("titleText", css`
  min-width: 0;
  overflow-wrap: anywhere;
  line-height: 1.25;
`)

/** Muted text right after the title (item count, machine name...). */
export const subtitleClass = cssClass("subtitle", css`
  font-size: 1.7rem;
  font-weight: 400;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`)

/** Items at the right end of the header (sort buttons, state, summary). */
export const headerRightClass = cssClass("headerRight", css`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-shrink: 0;
  font-size: var(--text-small);
  font-weight: 400;
`)

// ---- Body

export const textRowClass = cssClass("textRow", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  padding: 2px 4px;
  font-size: 1.95rem;
  line-height: 1.45;
  color: var(--text);
  text-align: left;
  word-break: break-word;
  max-height: 50vh;
  overflow-y: auto;
  box-sizing: border-box;
`)

/** A message: at least one label high, vertically centred; line breaks in the text are kept. */
export const messageClass = cssClass("dialogMessage", css`
  display: flex;
  align-items: center;
  min-height: 40px;
`)

export const messageTextClass = cssClass("dialogMessageText", css`
  white-space: pre-line;
`)

/** Card section title inside a dialog body ("LIMITS & PROBE", "NETWORK"). */
export const sectionTitleClass = cssClass("dialogSectionTitle", css`
  font-size: 1.55rem;
  font-weight: 700;
  color: var(--muted);
  text-align: left;
  text-transform: uppercase;
  letter-spacing: 0.04em;
`)

/** Centred grey text while a list is loading or empty. */
export const emptyStateClass = cssClass("dialogEmptyState", css`
  margin: auto;
  padding: 36px 16px;
  font-size: 1.85rem;
  color: var(--muted);
  text-align: center;
`)

// ---- Footer

/** The footer: optional info on the left (hint, storage, last update), the buttons on the right. */
export const footerClass = cssClass("dialogFooter", css`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  width: 100%;
  padding-top: 8px;
  border-top: 1px solid var(--row-sep);
  box-sizing: border-box;
`)

export const footerInfoClass = cssClass("dialogFooterInfo", css`
  flex: 1;
  min-width: 0;
  font-size: 1.5rem;
  color: var(--muted);
  text-align: left;
  font-variant-numeric: tabular-nums;
`)

export const footerButtonsClass = cssClass("dialogFooterBtns", css`
  display: flex;
  gap: 10px;
  flex-shrink: 0;
`)

// ---- Buttons. The three kinds share their size (one rule for all three classes).

export const dialogBtnClass = cssClass("dialogBtn", css``)
export const dialogPrimaryBtnClass = cssClass("dialogPrimaryBtn", {style: btnPrimaryClass.style})
export const dialogDangerBtnClass = cssClass("dialogDangerBtn", {style: btnDangerClass.style})

cssClass("dialogPrimaryBtn:disabled, .dialogDangerBtn:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)

cssClass("dialogBtn, .dialogPrimaryBtn, .dialogDangerBtn", css`
  width: auto;
  min-width: 108px;
  height: var(--ctrl-md);
  padding: 0 20px;
  font-size: var(--text-small);
`)

// ---- Input dialog

export const dialogInputLabelClass = cssClass("dialogInputLabel", css`
  font-size: 1.6rem;
  color: var(--muted);
  text-align: left;
`)

export const dialogInputClass = cssClass("dialogInput", css`
  width: 100%;
  height: 46px;
  padding: 0 12px;
  font-size: 2rem;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  box-sizing: border-box;
  outline: none;
`)

cssClass("dialogInput:focus", css`
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
`)

// ---- Storage bar (storageBar.ts): blue, amber from 75 % used, red from 90 %

export const storageTrackClass = cssClass("storageTrack", css`
  width: 100%;
  height: 8px;
  border-radius: var(--radius-pill);
  background: var(--row-sep);
  overflow: hidden;
`)

export const storageFillClass = cssClass("storageFill", css`
  height: 100%;
  min-width: 2px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  transition: width 160ms ease;
`)

export const storageWarnClass = cssClass("storageWarn", css`
  background: var(--warning);
`)

export const storageDangerClass = cssClass("storageDanger", css`
  background: var(--danger);
`)

// ---- Header badge

const dialogIconClass = cssClass("dialogIcon", css`
  display: inline-flex;
  align-items: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
`)

export type BadgeKind = 'info' | 'warning' | 'danger' | 'question';

/** Small inline SVG badge for dialog headers (info / warning / error / question). */
export function dialogBadge(kind: BadgeKind): HTMLElement {
  const colors = {
    info: 'var(--accent)',
    warning: 'var(--warning)',
    danger: 'var(--danger)',
    question: 'var(--accent)',
  };
  const paths = {
    info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8" r="0.8" fill="currentColor"/>',
    warning: '<path d="M10.3 3.6 1.8 18.4A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.6L13.7 3.6a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13.5"/><circle cx="12" cy="17" r="0.8" fill="currentColor"/>',
    danger: '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
    question: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4"/><circle cx="12" cy="17.5" r="0.8" fill="currentColor"/>',
  };
  const wrap = document.createElement('span');
  wrap.className = dialogIconClass.name;
  wrap.style.color = colors[kind];
  // constant markup from the table above, never user text
  wrap.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[kind]}</svg>`;
  return wrap;
}
