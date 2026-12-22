import {css, cssClass} from '../commonStyles';

/**
 * The CSS of the Manual page (conversational.ts) and of its panels: the 2D point ops (pointPanel.ts)
 * and the milling form (millPanel.ts). The 3D preview has its own styles in preview3d.ts.
 */

export const pageClass = cssClass("manualPage", css`
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  gap: 10px;
  height: 100%;
  min-height: 0;
`)

export const topClass = cssClass("manualTop", css`
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) minmax(350px, 0.48fr);
  gap: 10px;
  min-height: 0;
`)

export const opsClass = cssClass("manualOps", css`
  display: flex;
  flex-direction: column;
  gap: 7px;
  overflow-y: auto;
  min-height: 0;
`)

export const opsDividerClass = cssClass("manualOpsDiv", css`
  height: 1px;
  background: var(--row-sep);
  margin: 2px 4px;
  flex-shrink: 0;
`)

export const opBtnClass = cssClass("manualOpBtn", css`
  height: 48px;
  flex-shrink: 0;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 0.45em;
  padding: 0 0.55em;
  font-size: 2.15rem;
  white-space: nowrap;
`)

export const previewClass = cssClass("manualPreview", css`
  position: relative;
  min-height: 0;
  overflow: hidden;
  border: 0.05rem solid var(--border);
`)

cssClass("manualPreview canvas", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  touch-action: manipulation;
`)

export const setupClass = cssClass("manualSetup", css`
  display: grid;
  grid-template-columns: 1fr 1.2fr;
  grid-auto-rows: max-content;
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("manualSetup .btn", css`
  font-size: var(--text-small);
  height: 46px;
`)

export const paramLabelClass = cssClass("manualParamLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
`)

export const mdiPanelClass = cssClass("manualMdi", css`
  grid-column: 2 / -1;
  min-height: 0;
  font-size: var(--text-normal);
`)

export const goClass = cssClass("manualGo", css`
  grid-column: 1 / -1;
  background-color: var(--accent);
  color: white;
`)

cssClass("manualSetup .manualGo", css`
  height: 50px;
`)

// ---- Conversational Milling setup styles

export const millSetupClass = cssClass("convSetup", css`
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  gap: 8px;
  min-height: 0;
  height: 100%;
`)

export const subTabsClass = cssClass("convSubTabs", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
`)

export const subTabBtnClass = cssClass("convSubTabBtn", css`
  height: 36px;
  font-size: 1.85rem;
  font-weight: 600;
`)

export const millFieldsClass = cssClass("convFields", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  overflow-y: auto;
  min-height: 0;
`)

export const pairRowClass = cssClass("convPairRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
`)

export const xyRowClass = cssClass("convXyRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr 0.72fr;
  gap: 7px;
`)

export const fieldCellClass = cssClass("convFieldCell", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`)

export const microLabelClass = cssClass("convMicroLabel", css`
  font-size: 1.35rem;
  color: var(--muted);
  text-align: left;
  line-height: 1.15;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

export const millValBtnClass = cssClass("convValBtn", css`
  height: 34px;
  font-size: 1.85rem;
  font-variant-numeric: tabular-nums;
  padding: 0 8px;
`)

export const hereBtnClass = cssClass("convHereBtn", css`
  height: 34px;
  font-size: 1.65rem;
  padding: 0 6px;
`)

export const toolSyncBtnClass = cssClass("convToolSyncBtn", css`
  height: 34px;
  font-size: 1.55rem;
  padding: 0 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

export const choiceRowClass = cssClass("convChoiceRow", css`
  display: grid;
  grid-template-columns: 74px minmax(0, 1fr);
  align-items: center;
  gap: 7px;
`)

export const choiceLabelClass = cssClass("convChoiceLabel", css`
  font-size: 1.55rem;
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

export const choiceGroupClass = cssClass("convChoiceGroup", css`
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 5px;
`)

export const choiceBtnClass = cssClass("convChoiceBtn", css`
  height: 32px;
  font-size: 1.65rem;
  padding: 0 6px;
  white-space: nowrap;
`)

export const summaryChipClass = cssClass("convSummaryChip", css`
  margin-top: 4px;
  height: auto;
  min-height: 38px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 1.45rem;
  text-align: left;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
`)

cssClass("convChipArrow", css`
  font-size: 2.1rem;
  color: var(--muted);
  line-height: 1;
  flex-shrink: 0;
`)

export const millActionsClass = cssClass("convActions", css`
  display: grid;
  grid-template-columns: 1.35fr 1fr 0.9fr;
  gap: 7px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

export const runBtnClass = cssClass("convRunBtn", css`
  height: 46px;
  font-size: 1.95rem;
  font-weight: 600;
  background-color: var(--accent);
  color: white;
`)

cssClass("convRunBtn:disabled", css`
  background-color: var(--btn-bg);
  color: var(--muted);
  opacity: 0.5;
`)

export const actionBtnClass = cssClass("convActionBtn", css`
  height: 46px;
  font-size: 1.8rem;
  padding: 0 8px;
`)
