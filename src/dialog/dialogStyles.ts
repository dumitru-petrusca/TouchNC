import {css, cssClass} from '../ui/commonStyles';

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

export const contentClass = cssClass("content", css`
  display: grid;
  grid-template-rows: auto auto;
  gap: 14px;
  border: 2px solid #337AB7;
  border-radius: 8px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
  margin: 0 auto;
  padding: 16px;
  box-sizing: border-box;
  background-color: var(--panel-bg);
  color: var(--text);
  font-size: var(--text-small);
  width: min(92vw, 540px);
`)

export const titleRowClass = cssClass("titleRow", css`
  display: grid;
  grid-template-columns: 1fr;
  width: 100%;
  max-width: 100%;
`)

export const titleClass = cssClass("title", css`
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--card-header);
  border: 1px solid var(--card-border);
  border-radius: 5px;
  padding: 8px 14px;
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
  text-align: left;
  box-sizing: border-box;
`)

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

export const oneButtonRowClass = cssClass("oneButtonRow", css`
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  width: 100%;
  padding-top: 10px;
  border-top: 1px solid var(--row-sep);
  box-sizing: border-box;
`)

export const twoButtonRowStyle = cssClass("twoButtonRow", css`
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  width: 100%;
  padding-top: 10px;
  border-top: 1px solid var(--row-sep);
  box-sizing: border-box;
`)

export const dialogBtnClass = cssClass("dialogBtn", css`
  width: auto;
  min-width: 108px;
  height: 44px;
  padding: 0 20px;
  font-size: var(--text-small);
`)

export const dialogPrimaryBtnClass = cssClass("dialogPrimaryBtn", css`
  width: auto;
  min-width: 108px;
  height: 44px;
  padding: 0 20px;
  font-size: var(--text-small);
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
`)

export const dialogDangerBtnClass = cssClass("dialogDangerBtn", css`
  width: auto;
  min-width: 108px;
  height: 44px;
  padding: 0 20px;
  font-size: var(--text-small);
  font-weight: 600;
  background-color: #c93737;
  color: white;
`)

export const dialogIconClass = cssClass("dialogIcon", css`
  width: 22px;
  height: 22px;
  flex-shrink: 0;
`)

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
  border-radius: 5px;
  box-sizing: border-box;
  outline: none;
`)

cssClass("dialogInput:focus", css`
  border-color: #337AB7;
  box-shadow: 0 0 0 2px rgba(51, 122, 183, 0.28);
`)

/** Small inline SVG badge for dialog headers (info / warning / error / question). */
export function dialogBadge(kind: 'info' | 'warning' | 'danger' | 'question'): HTMLElement {
  const colors = {
    info: '#337AB7',
    warning: '#e5a000',
    danger: '#e03e3e',
    question: '#337AB7',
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
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[kind]}</svg>`;
  return wrap;
}
