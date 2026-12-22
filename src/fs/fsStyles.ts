import {css, cssClass} from '../ui/commonStyles';

/**
 * The CSS of the Files dialog (fsdialog.ts): toolbar, breadcrumbs, search, file list and storage bar.
 * The classes register (in this order) when this module is first imported.
 */

// the Files dialog is tall: closer to the top, and its list scrolls instead of the backdrop
export const fsModalClass = cssClass("fsModal", css`
  padding: clamp(14px, 6vh, 48px) 16px 16px;
  overflow: hidden;
`)

// header, toolbar, the file list (takes the free height and scrolls), footer
export const filesContentClass = cssClass("filesContent", css`
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  width: min(94vw, 920px);
  height: min(86vh, 660px);
`)

export const sortLabelClass = cssClass("fsSortLabel", css`
  font-size: 1.55rem;
  color: var(--muted);
  margin-right: 2px;
`)

export const sortBtnClass = cssClass("fsSortBtn", css`
  width: auto;
  height: 34px;
  padding: 0 12px;
  font-size: 1.55rem;
`)

export const toolbarRowClass = cssClass("fsToolbarRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`)

export const toolbarIconBtnClass = cssClass("fsToolbarIconBtn", css`
  width: 50px;
  min-width: 50px;
  height: 44px;
  padding: 0;
  font-size: 2.1rem;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
`)

export const toolbarBtnClass = cssClass("fsToolbarBtn", css`
  width: auto;
  height: 44px;
  padding: 0 14px;
  font-size: 1.7rem;
  flex-shrink: 0;
`)

export const breadcrumbsClass = cssClass("fsBreadcrumbs", css`
  flex: 1;
  min-width: 0;
  height: 44px;
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  overflow-x: auto;
  white-space: nowrap;
  box-sizing: border-box;
`)

export const crumbBtnClass = cssClass("fsCrumbBtn", css`
  width: auto;
  height: 30px;
  padding: 0 7px;
  font-size: 1.65rem;
  background: transparent;
  color: var(--text);
  border: none;
  border-radius: var(--radius-sm);
`)

export const crumbCurrentClass = cssClass("fsCrumbCurrent", css`
  font-weight: 700;
  color: var(--text);
`)

export const crumbSepClass = cssClass("fsCrumbSep", css`
  font-size: 1.7rem;
  color: var(--muted);
  user-select: none;
`)

export const searchWrapClass = cssClass("fsSearchWrap", css`
  position: relative;
  width: 190px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
`)

export const searchInputClass = cssClass("fsSearchInput", css`
  width: 100%;
  height: 44px;
  padding: 0 30px 0 10px;
  font-size: 1.65rem;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  box-sizing: border-box;
  outline: none;
`)

export const searchClearClass = cssClass("fsSearchClear", css`
  position: absolute;
  right: 4px;
  width: 28px;
  height: 28px;
  padding: 0;
  font-size: 2rem;
  line-height: 1;
  background: transparent;
  color: var(--muted);
  border: none;
`)

export const filesListClass = cssClass("files", css`
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  touch-action: pan-y;
  -webkit-overflow-scrolling: touch;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  padding: 4px;
  gap: 2px;
  box-sizing: border-box;
`)

cssClass("files::-webkit-scrollbar", css`
  width: 12px;
`)

cssClass("files::-webkit-scrollbar-track", css`
  background: transparent;
`)

cssClass("files::-webkit-scrollbar-thumb", css`
  background: var(--card-border);
  border-radius: var(--radius-sm);
  border: 2px solid transparent;
  background-clip: content-box;
`)

export const fileRowClass = cssClass("fsFileRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 54px;
  padding: 4px 8px 4px 4px;
  border-radius: var(--radius-sm);
  border-bottom: 1px solid var(--row-sep);
  box-sizing: border-box;
  flex-shrink: 0;
`)

cssClass("fsFileRow:last-child", css`
  border-bottom: none;
`)

cssClass("fsFileRow:hover", css`
  background: var(--card-header);
`)

export const rowMainClass = cssClass("fsRowMain", css`
  flex: 1;
  min-width: 0;
  min-height: 42px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  box-sizing: border-box;
`)

// the whole left side of a folder (or of a file, when picking one) opens it
export const rowClickableClass = cssClass("fsRowMainClick", css`
  cursor: pointer;
  touch-action: pan-y;
`)

export const folderIconClass = cssClass("fsFolderIcon", css`
  color: #e5a000;
  flex-shrink: 0;
`)

export const fileIconClass = cssClass("fsFileIcon", css`
  color: var(--muted);
  flex-shrink: 0;
`)

export const fileNameClass = cssClass("fsFileName", css`
  flex: 1;
  min-width: 0;
  font-size: 1.85rem;
  color: var(--text);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

export const fileSizeClass = cssClass("fsFileSize", css`
  width: 82px;
  flex-shrink: 0;
  font-size: 1.6rem;
  color: var(--muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

export const rowActionsClass = cssClass("fsRowActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
`)

export const rowActionBtnClass = cssClass("fsRowActionBtn", css`
  width: 52px;
  min-width: 52px;
  height: 44px;
  padding: 0;
  font-size: 2.1rem;
  display: flex;
  align-items: center;
  justify-content: center;
`)

export const rowActionSpacerClass = cssClass("fsRowActionSpacer", css`
  width: 52px;
  min-width: 52px;
  height: 44px;
  flex-shrink: 0;
`)

export const storageWrapClass = cssClass("fsStorageWrap", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 220px;
  max-width: 340px;
  flex: 1;
`)

export const storageTextClass = cssClass("fsStorageText", css`
  white-space: nowrap;
`)

