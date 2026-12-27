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
  grid-template-columns: 1fr 1fr;
  grid-auto-rows: max-content;
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("manualSetup .btn, .manualSetup .manualNumBtn", css`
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

/** A Manual setup card that spans the whole row ([R375]). */
export const spanRowClass = cssClass("manualSpanRow", css`
  grid-column: 1 / -1;
`)

export const goClass = cssClass("manualGo", css`
  grid-column: 1 / -1;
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
  height: var(--ctrl-md);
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
`)

export const actionBtnClass = cssClass("convActionBtn", css`
  height: 46px;
  font-size: 1.8rem;
  padding: 0 8px;
`)

// ---- Shared Measure panel styles (centerPanel.ts & setupOriginPanel.ts)

export const measureHintClass = cssClass("measureHint", css`
  font-size: 1.55rem;
  color: var(--muted);
  line-height: 1.3;
`)

export const measureWarnClass = cssClass("measureWarn", css`
  font-size: 1.55rem;
  color: var(--msg-warning);
  line-height: 1.25;
`)

export const measureOkTextClass = cssClass("measureOkText", css`
  color: var(--msg-info);
  white-space: nowrap;
`)

export const measureCaptureRowClass = cssClass("measureCaptureRow", css`
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 7px;
`)

export const measureRecordBtnClass = cssClass("measureRecordBtn", css`
  height: 46px;
  font-size: 2.0rem;
  border-radius: var(--radius-sm);
`)

export const measureClearBtnClass = cssClass("measureClearBtn", css`
  height: 46px;
  width: auto;
  padding: 0 14px;
  font-size: 1.8rem;
  border-radius: var(--radius-sm);
`)

export const measureResultClass = cssClass("measureResult", css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  text-align: left;
`)

// nothing to report yet (e.g. still touching points): no empty box
cssClass("measureResult:empty", css`
  display: none;
`)

export const measureKvRowClass = cssClass("measureKvRow", css`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 1.65rem;
  line-height: 1.25;
`)

export const measureKvKeyClass = cssClass("measureKvKey", css`
  font-size: 1.5rem;
  color: var(--muted);
  white-space: nowrap;
`)

export const measureKvValClass = cssClass("measureKvVal", css`
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: right;
`)

export const measureActionsRowClass = cssClass("measureActionsRow", css`
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 7px;
  padding-top: 4px;
`)

export const measureZeroBtnClass = cssClass("measureZeroBtn", css`
  height: 46px;
  font-size: 1.9rem;
  font-weight: 600;
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-radius: var(--radius-sm);
`)
