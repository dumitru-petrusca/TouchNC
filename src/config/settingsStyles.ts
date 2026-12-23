import {btnPrimaryClass, css, cssClass} from '../ui/commonStyles';
// Ensure .selectField registers before .settingsSelect overrides it.
import '../ui/controls';

/**
 * The CSS of the settings screens (settingsui.ts): header bar, filter pills, group panes and rows.
 * The classes register (in this order) when this module is first imported.
 */

export const topPanelClass = cssClass("topPanel", css`
  display: grid;
  grid-template-rows: auto 1fr;
  gap: 10px;
  height: 100%;
  overflow: hidden;
  padding: 10px 0 0 0;
  box-sizing: border-box;

  text-align: center;
  background-color: var(--bg);
  color: var(--text);
  font-family: sans-serif;
  font-size: 3.2rem;
  user-select: none;

  width: 100%;
  max-width: 100%;
  max-height: 100%;
`)

export const settingsHeaderBarClass = cssClass("settingsHeaderBar", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--ctrl-lg);
  align-items: start;
  gap: 8px;
  width: 100%;
`)

export const settingsHeaderMainClass = cssClass("settingsHeaderMain", css`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  min-width: 0;
  min-height: var(--ctrl-lg);
`)

export const settingsPageTitleClass = cssClass("settingsPageTitle", css`
  font-size: 2.4rem;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  margin-right: 4px;
`)

export const filterGroupClass = cssClass("settingsFilterGroup", css`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
`)

export const filterPillClass = cssClass("settingsFilterPill", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: auto;
  height: var(--ctrl-md);
  padding: 0 16px;
  border-radius: var(--radius-pill);
  font-size: 1.65rem;
  font-weight: 600;
  white-space: nowrap;
  background-color: var(--card-bg);
  color: var(--text);
  border: none;
`)

cssClass("settingsFilterPill:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("settingsFilterPill.btnOn", css`
  background-color: var(--accent);
  color: #ffffff;
  box-shadow: none;
`)

cssClass("settingsFilterPill.btnOn:hover:not(:disabled)", css`
  background-color: var(--accent);
`)

export const filterCountClass = cssClass("settingsFilterCount", css`
  font-size: 1.4rem;
  opacity: 0.72;
  font-variant-numeric: tabular-nums;
`)

cssClass("settingsFilterPill.btnOn .settingsFilterCount", css`
  opacity: 0.88;
`)

export const settingsActionsClass = cssClass("settingsActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
`)

export const settingsActionClass = cssClass("settingsAction", css`
  width: auto;
  height: var(--ctrl-md);
  padding: 0 16px;
  border: none;
  border-radius: var(--radius-sm);
  background-color: var(--card-bg);
  color: var(--text);
  font-size: 1.75rem;
  font-weight: 600;
  white-space: nowrap;
`)

cssClass("settingsAction:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("settingsAction:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

export const saveDirtyClass = cssClass("settingsSaveDirty", {style: btnPrimaryClass.style})

cssClass("settingsAction.settingsSaveDirty:hover:not(:disabled)", css`
  background-color: var(--accent);
  filter: brightness(1.08);
`)

export const settingsPanelClass = cssClass("settingsPanel", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-rows: max-content;
  gap: 20px 16px;
  align-content: start;
  padding-bottom: 16px;
  box-sizing: border-box;
  height: 100%;
  font-size: var(--text-small);
  overflow: auto;
`)

export const settingsPaneClass = cssClass("settingsPane", css`
  display: flex;
  flex-direction: column;
  background: transparent;
  color: var(--text);
  border: none;
  text-align: left;
  min-width: 0;
`)

export const settingsPaneHeaderClass = cssClass("settingsPaneHeader", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  background: transparent;
  color: var(--text);
  padding: 2px 2px 8px 2px;
  border: none;
  min-height: 36px;
  box-sizing: border-box;
`)

export const settingsPaneTitleClass = cssClass("settingsPaneTitle", css`
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 2.0rem;
  font-weight: 700;
  text-align: left;
  min-width: 0;
`)

export const configuredDotClass = cssClass("configuredDot", css`
  display: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--card-configured-accent);
`)

export const resetBtnClass = cssClass("settingsResetBtn", css`
  width: auto;
  height: 30px;
  padding: 0 12px;
  font-size: 1.45rem;
  font-weight: 600;
  border-radius: var(--radius-sm);
  background-color: var(--card-bg);
  color: var(--muted);
  border: none;
  flex-shrink: 0;
`)

cssClass("settingsResetBtn:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
  color: var(--text);
`)

export const settingsListClass = cssClass("settingsList", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
`)

export const settingsRowClass = cssClass("settingsRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: var(--ctrl-md);
  padding: 0 12px;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  border-bottom: none;
  box-sizing: border-box;
  min-width: 0;
`)

export const settingsSelectRowClass = cssClass("settingsSelectRow", css`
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

cssClass("settingsSelectRow:hover:not(:has(select:disabled))", css`
  background: var(--menu-hover);
`)

cssClass("settingsSelectRow:has(select:focus-visible)", css`
  box-shadow: inset 0 0 0 1.5px var(--accent);
`)

cssClass("settingsSelectRow:has(select:disabled)", css`
  background: var(--btn-disabled-bg);
`)

cssClass("settingsSelectRow:has(select:disabled) .settingsLabel", css`
  color: var(--btn-disabled-text);
`)

export const settingsInputRowClass = cssClass("settingsInputRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  height: var(--ctrl-md);
  padding: 0 12px;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  box-sizing: border-box;
  min-width: 0;
`)

cssClass("settingsInputRow:hover:not(:has(input:disabled))", css`
  background: var(--menu-hover);
`)

cssClass("settingsInputRow:focus-within", css`
  box-shadow: inset 0 0 0 1.5px var(--accent);
`)

cssClass("settingsInputRow:has(input:disabled)", css`
  background: var(--btn-disabled-bg);
`)

cssClass("settingsInputRow:has(input:disabled) .settingsLabel", css`
  color: var(--btn-disabled-text);
`)

export const settingsLabelClass = cssClass("settingsLabel", css`
  color: var(--muted);
  font-size: 1.45rem;
  font-weight: 600;
  line-height: 1.15;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex-shrink: 0;
`)

export const disabledLabelClass = cssClass("settingsLabelDisabled", css`
  color: var(--btn-disabled-text);
`)

export const settingsValueClass = cssClass("settingsValue", css`
  text-align: right;
  font-size: 1.75rem;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
`)

export const settingsControlClass = cssClass("settingsControl", css`
  width: 100%;
  height: var(--ctrl-md);
  border-radius: var(--radius-sm);
  box-sizing: border-box;
`)

export const settingsSelectClass = cssClass("settingsSelect", css`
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

cssClass("settingsSelect:focus-visible", css`
  outline: none;
`)

cssClass("settingsSelect:disabled", css`
  background: transparent;
  color: var(--btn-disabled-text);
`)

cssClass("settingsSelect option, .settingsSelect optgroup", css`
  background: var(--card-bg);
  color: var(--text);
`)

export const settingsInputClass = cssClass("settingsInput", css`
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--text);
  font-size: 1.75rem;
  font-weight: 600;
  text-align: right;
  box-sizing: border-box;
  cursor: text;
`)

cssClass("settingsInput:focus", css`
  outline: none;
`)

cssClass("settingsInput:disabled", css`
  background: transparent;
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

export const settingsToggleClass = cssClass("settingsToggle", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  height: var(--ctrl-md);
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-sm);
  background-color: var(--card-bg);
  color: var(--text);
  font-size: var(--text-sm);
  text-align: left;
  box-sizing: border-box;
`)

cssClass("settingsToggle:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("settingsToggle.btnOn", css`
  background-color: var(--card-bg);
  color: var(--text);
  box-shadow: none;
`)

cssClass("settingsToggle.btnOn:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("settingsToggle:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  box-shadow: none;
  cursor: not-allowed;
`)

cssClass("settingsToggle:disabled .settingsLabel, .settingsToggle:disabled .settingsToggleState", css`
  color: var(--btn-disabled-text);
  background: transparent;
`)

export const settingsToggleStateClass = cssClass("settingsToggleState", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--radius-pill);
  font-size: 1.4rem;
  font-weight: 700;
  background: var(--row-sep);
  color: var(--muted);
  flex-shrink: 0;
`)

cssClass("settingsToggle.btnOn .settingsToggleState", css`
  background: var(--success-soft);
  color: var(--msg-info);
`)

export const settingsInlineActionClass = cssClass("settingsInlineAction", css`
  width: auto;
  height: 30px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-sm);
  background-color: var(--row-sep);
  color: var(--text);
  font-size: 1.45rem;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
`)

cssClass("settingsInlineAction:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("settingsInlineAction.btnPrimary", css`
  background-color: var(--accent);
  color: #ffffff;
`)

cssClass("settingsInlineAction.btnPrimary:hover:not(:disabled)", css`
  background-color: var(--accent);
  filter: brightness(1.08);
`)

export const configuredPaneClass = cssClass("configuredPane", css`
  border: none;
`)

cssClass("configuredPane .settingsPaneHeader", css`
  color: var(--text);
`)

cssClass("configuredPane .configuredDot", css`
  display: inline-block;
`)

export const defaultPaneClass = cssClass("defaultPane", css`
  opacity: 0.78;
`)

cssClass("defaultPane .settingsPaneTitle", css`
  color: var(--muted);
`)
