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
  padding: 10px 10px 0 10px;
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
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  width: 100%;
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
  padding: 0 14px;
  border-radius: var(--radius-sm);
  font-size: 1.8rem;
  white-space: nowrap;
  background-color: var(--calc-util-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
`)

cssClass("settingsFilterPill.btnOn", css`
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-color: transparent;
`)

export const filterCountClass = cssClass("settingsFilterCount", css`
  font-size: 1.45rem;
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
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
  border-radius: var(--radius-sm);
  font-size: 1.9rem;
  white-space: nowrap;
`)

export const saveDirtyClass = cssClass("settingsSaveDirty", {style: btnPrimaryClass.style})

export const settingsIconActionClass = cssClass("settingsIconAction", css`
  width: 48px;
  height: var(--ctrl-md);
  border-radius: var(--radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

export const settingsPanelClass = cssClass("settingsPanel", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-rows: max-content;
  gap: 12px;
  align-content: start;
  padding-bottom: 12px;
  box-sizing: border-box;
  height: 100%;
  font-size: var(--text-small);
  overflow: auto;
`)

export const settingsPaneClass = cssClass("settingsPane", css`
  display: flex;
  flex-direction: column;
  background-color: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  text-align: left;
`)

export const settingsPaneHeaderClass = cssClass("settingsPaneHeader", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  background: var(--card-header);
  color: var(--text);
  padding: 8px 12px;
  border-bottom: 1px solid var(--card-border);
  border-radius: calc(var(--radius-md) - 1px) calc(var(--radius-md) - 1px) 0 0;
  min-height: 44px;
  box-sizing: border-box;
`)

export const settingsPaneTitleClass = cssClass("settingsPaneTitle", css`
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 2.1rem;
  font-weight: 600;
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
  height: 32px;
  padding: 0 12px;
  font-size: 1.6rem;
  border-radius: var(--radius-sm);
  background-color: var(--calc-util-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  flex-shrink: 0;
`)

export const settingsListClass = cssClass("settingsList", css`
  display: flex;
  flex-direction: column;
  padding: 4px 12px 8px 12px;
`)

export const settingsRowClass = cssClass("settingsRow", css`
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  padding: 5px 0;
  border-bottom: 1px solid var(--row-sep);
`)

cssClass("settingsRow:last-child", css`
  border-bottom: none;
`)

export const settingsLabelClass = cssClass("settingsLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
  min-height: 40px;
  font-size: 1.95rem;
  line-height: 1.15;
  color: var(--text);
`)

export const disabledLabelClass = cssClass("settingsLabelDisabled", css`
  color: var(--muted);
  opacity: 0.55;
`)

export const settingsValueClass = cssClass("settingsValue", css`
  text-align: right;
  font-size: 1.95rem;
`)

export const settingsControlClass = cssClass("settingsControl", css`
  height: 42px;
  border-radius: var(--radius-sm);
  font-size: 1.9rem;
  padding: 0 6px;
  box-sizing: border-box;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

export const settingsSelectClass = cssClass("settingsSelect", css`
  width: 100%;
  height: 42px;
  border: none;
  border-radius: var(--radius-sm);
  background-color: var(--btn-bg);
  color: var(--btn-text);
  font-size: 1.9rem;
  padding: 0 6px;
  box-sizing: border-box;
  text-align: center;
  text-align-last: center;
`)

export const settingsInputClass = cssClass("settingsInput", css`
  height: 42px;
  border-radius: var(--radius-sm);
  font-size: 1.9rem;
  padding: 0 8px;
  border: 1px solid var(--card-border);
  background: var(--input-bg);
  color: var(--text);
  box-sizing: border-box;
`)

export const settingsToggleClass = cssClass("settingsToggle", css`
  height: 42px;
  border-radius: var(--radius-sm);
  font-size: 1.9rem;
  background-color: var(--calc-util-bg);
  color: var(--muted);
  border: 1px solid var(--card-border);
`)

cssClass("settingsToggle.btnOn", css`
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-color: transparent;
`)

cssClass("settingsToggle:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  box-shadow: none;
`)

export const configuredPaneClass = cssClass("configuredPane", css`
  border-left: 4px solid var(--card-configured-accent);
`)

cssClass("configuredPane .settingsPaneHeader", css`
  background: var(--card-configured-header);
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
