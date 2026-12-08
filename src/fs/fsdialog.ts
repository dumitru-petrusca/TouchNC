import {panel} from '../ui/ui';
import {btnIcon, button, labelledButton} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {css, cssClass, setToggled} from '../ui/commonStyles';
import {Consumer} from '../common/common';
import {httpCommunicationLocked, serverUrl} from '../http/http';
import {encodePath, FS, FSFile, FSResponse, FSType, toSizeString} from './fs';
import {closeModal, pushModal} from '../dialog/modaldlg';
import {AlertDialog} from '../dialog/alertdlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {InputDialog} from '../dialog/inputdlg';
import {modalClass} from '../dialog/dialogStyles';
import {translate} from '../translate';

export type SortMode = 'name' | 'size';

/** Sorts folders first, then files by name (natural A-Z) or size (largest first). */
export function sortFiles(files: FSFile[], mode: SortMode): FSFile[] {
  return [...files].sort((a, b) => {
    if (a.isDir != b.isDir) {
      return a.isDir ? -1 : 1;
    }
    if (mode == 'size' && !a.isDir && a.size != b.size) {
      return b.size - a.size;
    }
    return a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: 'base'});
  });
}

export class FSDialog {
  readonly fs: FS
  readonly action?: Consumer<FSFile>
  readonly dialog: HTMLElement

  private readonly listEl: HTMLElement
  private readonly breadcrumbsEl: HTMLElement
  private readonly upBtn: HTMLButtonElement
  private readonly countEl: HTMLElement
  private readonly sortNameBtn: HTMLButtonElement
  private readonly sortSizeBtn: HTMLButtonElement
  private readonly searchInput: HTMLInputElement
  private readonly clearSearchBtn: HTMLButtonElement
  private readonly storageTextEl: HTMLElement
  private readonly storageFillEl: HTMLElement
  private readonly refreshBtn: HTMLButtonElement

  private lastResponse?: FSResponse
  private sortMode: SortMode = 'name'
  private filterText = ''
  private closed = false

  constructor(type: FSType, action?: Consumer<FSFile>) {
    this.action = action;
    this.fs = new FS(type);

    this.countEl = panel('fs-count', headerCountClass, '');
    this.sortNameBtn = button('fs-sort-name', 'A\u2013Z', 'Sort by name', () => this.setSort('name'), '', sortBtnClass);
    this.sortSizeBtn = button('fs-sort-size', 'Size', 'Sort by size', () => this.setSort('size'), '', sortBtnClass);

    const header = panel('', headerRowClass, [
      panel('', headerLeftClass, [
        panel('', headerTitleClass, this.fs.name),
        this.countEl,
      ]),
      panel('', sortGroupClass, [
        panel('', sortLabelClass, 'Sort'),
        this.sortNameBtn,
        this.sortSizeBtn,
      ]),
    ]);

    this.upBtn = button('file-up', btnIcon(Icon.folderUp), 'Go to parent folder', () => this.goUp(), '', toolbarIconBtnClass);
    this.upBtn.disabled = true;
    this.breadcrumbsEl = panel('file-path', breadcrumbsClass, '/');

    this.searchInput = document.createElement('input');
    this.searchInput.id = 'fs-search';
    this.searchInput.type = 'text';
    this.searchInput.placeholder = 'Filter files\u2026';
    this.searchInput.className = searchInputClass.name;
    this.searchInput.oninput = () => {
      this.filterText = this.searchInput.value;
      this.clearSearchBtn.style.display = this.filterText ? '' : 'none';
      this.renderList(true);
    };

    this.clearSearchBtn = button('fs-search-clear', '\u00d7', 'Clear filter', () => {
      this.searchInput.value = '';
      this.filterText = '';
      this.clearSearchBtn.style.display = 'none';
      this.renderList(true);
    }, '', searchClearClass);
    this.clearSearchBtn.style.display = 'none';

    const searchWrap = panel('', searchWrapClass, [this.searchInput, this.clearSearchBtn]);
    const uploadBtn = labelledButton('fs-upload', Icon.upload, 'Upload', 'Upload file', () => this.uploadFile());
    uploadBtn.classList.add(toolbarBtnClass.name);
    const newDirBtn = labelledButton('fs-newdir', Icon.folderNew, 'Folder', 'New folder', () => this.createDir());
    newDirBtn.classList.add(toolbarBtnClass.name);

    const toolbar = panel('', toolbarRowClass, [
      this.upBtn,
      this.breadcrumbsEl,
      searchWrap,
      uploadBtn,
      newDirBtn,
    ]);

    this.listEl = panel('files', filesListClass, [
      panel('', emptyStateClass, 'Loading files\u2026'),
    ]);

    this.storageTextEl = panel('fs-summary', storageTextClass, '');
    this.storageFillEl = panel('', storageFillClass);
    const storageWrap = panel('', storageWrapClass, [
      this.storageTextEl,
      panel('', storageTrackClass, this.storageFillEl),
    ]);

    this.refreshBtn = button('fs-refresh', 'Refresh', 'Reload folder', () => this.reload(), '', footerBtnClass);
    const closeBtn = button('fs-close', 'Close', 'Close', () => this.close(), '', footerBtnClass);
    const footer = panel('', footerRowClass, [
      storageWrap,
      panel('', footerBtnsClass, [this.refreshBtn, closeBtn]),
    ]);

    const content = panel('fs-dialog', filesContentClass, [header, toolbar, this.listEl, footer]);
    this.dialog = panel('fs-modal', modalClass.plus(fsModalClass), content);
    this.dialog.onclick = e => {
      if (e.target === this.dialog) {
        this.close();
      }
    };

    this.syncSortButtons();
    document.body.appendChild(this.dialog);
    pushModal(this.dialog, () => {
      this.closed = true;
      this.dialog.remove();
    });

    this.reload();
  }

  private setSort(mode: SortMode) {
    this.sortMode = mode;
    this.syncSortButtons();
    this.renderList(true);
  }

  private syncSortButtons() {
    setToggled(this.sortNameBtn, this.sortMode == 'name');
    setToggled(this.sortSizeBtn, this.sortMode == 'size');
  }

  private reload() {
    this.refreshBtn.disabled = true;
    this.fs.loadFiles()
        .then(res => {
          if (!this.closed) {
            this.refreshBtn.disabled = false;
            this.updateFiles(res);
          }
        })
        .catch(reason => {
          if (!this.closed) {
            this.refreshBtn.disabled = false;
            this.close();
            new AlertDialog(translate('Error'), String(reason));
          }
        });
  }

  private navigate(promise: Promise<FSResponse>) {
    this.listEl.replaceChildren(panel('', emptyStateClass, 'Loading\u2026'));
    promise.then(res => {
      if (!this.closed) {
        this.searchInput.value = '';
        this.filterText = '';
        this.clearSearchBtn.style.display = 'none';
        this.updateFiles(res);
      }
    }).catch(reason => {
      if (!this.closed) {
        new AlertDialog(translate('Error'), String(reason));
        this.renderList(false);
      }
    });
  }

  private goUp() {
    if (this.fs.getCurrentPath() != '/') {
      this.navigate(this.fs.cdParent());
    }
  }

  updateFiles(response: FSResponse) {
    this.lastResponse = response;
    this.renderBreadcrumbs();
    this.upBtn.disabled = this.fs.getCurrentPath() == '/';
    this.renderStorage(response);
    this.renderList(true);
  }

  private renderBreadcrumbs() {
    const path = this.fs.getCurrentPath();
    const parts = path.split('/').filter(Boolean);
    const nodes: HTMLElement[] = [];

    const rootBtn = button('', '/', 'Go to root folder', () => {
      if (path != '/') {
        this.navigate(this.fs.cd('/'));
      }
    }, '', crumbBtnClass);
    if (parts.length == 0) {
      rootBtn.classList.add(crumbCurrentClass.name);
    }
    nodes.push(rootBtn);

    let acc = '/';
    parts.forEach((part, idx) => {
      acc += part + '/';
      const target = acc;
      const isLast = idx == parts.length - 1;
      nodes.push(panel('', crumbSepClass, '\u203a'));
      const b = button('', part, target, () => {
        if (!isLast) {
          this.navigate(this.fs.cd(target));
        }
      }, '', crumbBtnClass);
      if (isLast) {
        b.classList.add(crumbCurrentClass.name);
      }
      nodes.push(b);
    });

    this.breadcrumbsEl.replaceChildren(...nodes);
  }

  private renderStorage(response: FSResponse) {
    const total = Math.max(0, response.total);
    const used = Math.max(0, Math.min(total, response.used));
    const free = Math.max(0, total - used);
    const pct = total > 0 ? Math.round((used / total) * 100) : 0;
    this.storageTextEl.textContent = `${translate('Free:')} ${toSizeString(free)} / ${toSizeString(total)} (${pct}% used)`;
    this.storageFillEl.style.width = `${pct}%`;
    this.storageFillEl.classList.toggle(storageWarnClass.name, pct >= 75 && pct < 90);
    this.storageFillEl.classList.toggle(storageDangerClass.name, pct >= 90);
  }

  private renderList(scrollTop: boolean) {
    if (!this.lastResponse) {
      return;
    }
    const all = sortFiles(this.lastResponse.files, this.sortMode);
    const q = this.filterText.trim().toLowerCase();
    const shown = q ? all.filter(f => f.name.toLowerCase().includes(q)) : all;

    this.countEl.textContent = q
        ? `${shown.length} of ${all.length}`
        : `${all.length} ${all.length == 1 ? 'item' : 'items'}`;

    if (shown.length == 0) {
      this.listEl.replaceChildren(panel('', emptyStateClass, q ? `No files matching "${this.filterText.trim()}"` : 'Folder is empty'));
      return;
    }

    const rows = shown.map(file => this.makeRow(file));
    this.listEl.replaceChildren(...rows);
    if (scrollTop) {
      this.listEl.scrollTop = 0;
    }
  }

  private makeRow(file: FSFile): HTMLElement {
    const clickable = file.isDir || this.action != null;
    const icon = svgIcon(file.isDir ? Icon.folder : Icon.file, '22px', '22px', 'currentColor',
        file.isDir ? folderIconClass : fileIconClass);

    const nameEl = panel('', fileNameClass, file.name);
    nameEl.title = file.name;
    const sizeEl = panel('', fileSizeClass, file.isDir ? 'Folder' : toSizeString(file.size));

    // Entire left side (icon + name + size) is a single generous touch target to open/select.
    const main = panel('', clickable ? rowMainClickableClass : rowMainClass, [icon, nameEl, sizeEl]);
    if (clickable) {
      main.onclick = () => {
        if (file.isDir) {
          this.navigate(this.fs.cdChild(file));
        } else {
          this.fileSelected(file);
        }
      };
    }

    const actions: HTMLElement[] = [];
    if (!file.isDir) {
      actions.push(button('', btnIcon(Icon.download), `Download ${file.name}`, () => this.download(file), '', rowActionBtnClass));
    } else {
      actions.push(panel('', rowActionSpacerClass));
    }
    actions.push(
        button('', btnIcon(Icon.edit), `Rename ${file.name}`, () => this.rename(file), '', rowActionBtnClass),
        button('', btnIcon(Icon.delete), `Delete ${file.name}`, () => this.delete(file), '', rowDeleteBtnClass),
    );

    return panel('', fileRowClass, [main, panel('', rowActionsClass, actions)]);
  }

  close() {
    if (this.fs.getUploadingFile() != '') {
      new AlertDialog(translate('Busy...'), translate('Upload is ongoing, please wait and retry.'));
      return;
    }
    closeModal('');
  }

  createDir() {
    new InputDialog(translate('Enter Directory Name'), translate('Name:'), '', (fileName: string) => {
      if (fileName.trim().length > 0) {
        this.navigate(this.fs.createDir(fileName.trim()));
      }
    });
  }

  download(file: FSFile) {
    const url = this.fs.type == FSType.SDCard ? '/SD' + encodePath(file.path) : encodePath(file.path);
    const anchor = document.createElement('a');
    anchor.href = serverUrl(url);
    anchor.download = file.name;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }

  delete(file: FSFile) {
    const type = file.isDir ? 'folder' : 'file';
    new ConfirmDialog(translate(`Delete ${type} ${file.name}?`),
        () => this.fs.deleteFile(file)
            .then(files => this.updateFiles(files))
            .catch(reason => new AlertDialog(translate('Error'), String(reason))));
  }

  rename(file: FSFile) {
    new InputDialog(translate('New File Name'), translate('Name:'), file.name, (newFileName: string) => {
      if (newFileName != null && newFileName.trim() != '') {
        this.fs.renameFile(file, newFileName.trim())
            .then(files => this.updateFiles(files))
            .catch(reason => new AlertDialog(translate('Error'), String(reason)));
      }
    });
  }

  fileSelected(file: FSFile) {
    this.close();
    this.action?.(file);
  }

  uploadFile() {
    if (httpCommunicationLocked()) {
      new AlertDialog(translate('Busy...'), translate('Communications are currently locked, please wait and retry.'));
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    input.name = 'myfiles[]';
    input.multiple = false;
    input.onchange = () => {
      const files = input.files;
      input.remove();
      if (files != null && files.length > 0) {
        this.storageTextEl.textContent = `Uploading ${files[0].name}\u2026`;
        this.fs.uploadFile(files)
            .then(res => this.updateFiles(res))
            .catch(reason => {
              new AlertDialog(translate('Error'), `Upload failed: ${reason}`);
              if (this.lastResponse) {
                this.renderStorage(this.lastResponse);
              }
            });
      }
    };
    document.body.appendChild(input);
    input.click();
  }
}

const fsModalClass = cssClass("fsModal", css`
  padding: clamp(14px, 6vh, 48px) 16px 16px;
  box-sizing: border-box;
  overflow: hidden;
`)

const filesContentClass = cssClass("filesContent", css`
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  gap: 10px;
  width: min(94vw, 920px);
  height: min(86vh, 660px);
  margin: 0 auto;
  padding: 14px;
  box-sizing: border-box;
  border-radius: 6px;
  border: 2px solid #337AB7;
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.35);
  background-color: var(--panel-bg);
  color: var(--text);
`)

const headerRowClass = cssClass("fsHeaderRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--card-header);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  padding: 7px 12px;
`)

const headerLeftClass = cssClass("fsHeaderLeft", css`
  display: flex;
  align-items: baseline;
  gap: 12px;
  min-width: 0;
`)

const headerTitleClass = cssClass("fsHeaderTitle", css`
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
`)

const headerCountClass = cssClass("fsHeaderCount", css`
  font-size: 1.65rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
`)

const sortGroupClass = cssClass("fsSortGroup", css`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
`)

const sortLabelClass = cssClass("fsSortLabel", css`
  font-size: 1.55rem;
  color: var(--muted);
  margin-right: 2px;
`)

const sortBtnClass = cssClass("fsSortBtn", css`
  width: auto;
  height: 34px;
  padding: 0 12px;
  font-size: 1.55rem;
`)

const toolbarRowClass = cssClass("fsToolbarRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`)

const toolbarIconBtnClass = cssClass("fsToolbarIconBtn", css`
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

const toolbarBtnClass = cssClass("fsToolbarBtn", css`
  width: auto;
  height: 44px;
  padding: 0 14px;
  font-size: 1.7rem;
  flex-shrink: 0;
`)

const breadcrumbsClass = cssClass("fsBreadcrumbs", css`
  flex: 1;
  min-width: 0;
  height: 44px;
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  overflow-x: auto;
  white-space: nowrap;
  box-sizing: border-box;
`)

const crumbBtnClass = cssClass("fsCrumbBtn", css`
  width: auto;
  height: 30px;
  padding: 0 7px;
  font-size: 1.65rem;
  background: transparent;
  color: var(--text);
  border: none;
  border-radius: 3px;
`)

const crumbCurrentClass = cssClass("fsCrumbCurrent", css`
  font-weight: 700;
  color: var(--text);
`)

const crumbSepClass = cssClass("fsCrumbSep", css`
  font-size: 1.7rem;
  color: var(--muted);
  user-select: none;
`)

const searchWrapClass = cssClass("fsSearchWrap", css`
  position: relative;
  width: 190px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
`)

const searchInputClass = cssClass("fsSearchInput", css`
  width: 100%;
  height: 44px;
  padding: 0 30px 0 10px;
  font-size: 1.65rem;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  box-sizing: border-box;
  outline: none;
`)

const searchClearClass = cssClass("fsSearchClear", css`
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

const filesListClass = cssClass("files", css`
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
  border-radius: 6px;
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
  border-radius: 6px;
  border: 2px solid transparent;
  background-clip: content-box;
`)

const emptyStateClass = cssClass("fsEmptyState", css`
  margin: auto;
  padding: 36px 16px;
  font-size: 1.85rem;
  color: var(--muted);
  text-align: center;
`)

const fileRowClass = cssClass("fsFileRow", css`
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 54px;
  padding: 4px 8px 4px 4px;
  border-radius: 4px;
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

const rowMainClass = cssClass("fsRowMain", css`
  flex: 1;
  min-width: 0;
  min-height: 42px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px;
  border-radius: 4px;
  box-sizing: border-box;
`)

const rowMainClickableClass = cssClass("fsRowMainClick", css`
  flex: 1;
  min-width: 0;
  min-height: 42px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px;
  border-radius: 4px;
  box-sizing: border-box;
  cursor: pointer;
  touch-action: pan-y;
`)

const folderIconClass = cssClass("fsFolderIcon", css`
  color: #e5a000;
  flex-shrink: 0;
`)

const fileIconClass = cssClass("fsFileIcon", css`
  color: var(--muted);
  flex-shrink: 0;
`)

const fileNameClass = cssClass("fsFileName", css`
  flex: 1;
  min-width: 0;
  font-size: 1.85rem;
  color: var(--text);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const fileSizeClass = cssClass("fsFileSize", css`
  width: 82px;
  flex-shrink: 0;
  font-size: 1.6rem;
  color: var(--muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const rowActionsClass = cssClass("fsRowActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
`)

const rowActionBtnClass = cssClass("fsRowActionBtn", css`
  width: 52px;
  min-width: 52px;
  height: 44px;
  padding: 0;
  font-size: 2.1rem;
  display: flex;
  align-items: center;
  justify-content: center;
`)

const rowActionSpacerClass = cssClass("fsRowActionSpacer", css`
  width: 52px;
  min-width: 52px;
  height: 44px;
  flex-shrink: 0;
`)

const rowDeleteBtnClass = cssClass("fsRowDeleteBtn", css`
  width: 52px;
  min-width: 52px;
  height: 44px;
  padding: 0;
  font-size: 2.1rem;
  display: flex;
  align-items: center;
  justify-content: center;
`)

const footerRowClass = cssClass("fsFooterRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding-top: 6px;
  border-top: 1px solid var(--row-sep);
`)

const storageWrapClass = cssClass("fsStorageWrap", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 220px;
  max-width: 340px;
  flex: 1;
`)

const storageTextClass = cssClass("fsStorageText", css`
  font-size: 1.5rem;
  color: var(--muted);
  text-align: left;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const storageTrackClass = cssClass("fsStorageTrack", css`
  width: 100%;
  height: 7px;
  border-radius: 4px;
  background: var(--row-sep);
  overflow: hidden;
`)

const storageFillClass = cssClass("fsStorageFill", css`
  height: 100%;
  min-width: 2px;
  border-radius: 4px;
  background: #337AB7;
`)

const storageWarnClass = cssClass("fsStorageWarn", css`
  background: #e5a000;
`)

const storageDangerClass = cssClass("fsStorageDanger", css`
  background: #e03e3e;
`)

const footerBtnsClass = cssClass("fsFooterBtns", css`
  display: flex;
  gap: 10px;
  flex-shrink: 0;
`)

const footerBtnClass = cssClass("fsFooterBtn", css`
  width: auto;
  min-width: 104px;
  height: 44px;
  padding: 0 18px;
  font-size: var(--text-small);
`)
