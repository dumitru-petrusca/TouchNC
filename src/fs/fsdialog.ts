import {panel, trackInputFocus} from '../ui/ui';
import {btnIcon, button, labelledButton} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {setToggled} from '../ui/commonStyles';
import {Consumer} from '../common/common';
import {serverUrl} from '../http/http';
import {encodePath, FS, FSFile, FSResponse, FSType, toSizeString} from './fs';
import {AlertDialog} from '../dialog/alertdlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {InputDialog} from '../dialog/inputdlg';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {emptyStateClass, subtitleClass} from '../dialog/dialogStyles';
import {setStorageBar, storageBar} from '../dialog/storageBar';
import {
  breadcrumbsClass, crumbBtnClass, crumbCurrentClass, crumbSepClass, fileIconClass, fileNameClass, fileRowClass,
  fileSizeClass, filesContentClass, filesListClass, folderIconClass, fsModalClass, rowActionBtnClass,
  rowActionSpacerClass, rowActionsClass, rowClickableClass, rowMainClass, searchClearClass, searchInputClass,
  searchWrapClass, sortBtnClass, sortLabelClass, storageTextClass, storageWrapClass, toolbarBtnClass,
  toolbarIconBtnClass, toolbarRowClass,
} from './fsStyles';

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
  private readonly shell: DialogShell

  private readonly listEl: HTMLElement
  private readonly breadcrumbsEl: HTMLElement
  private readonly upBtn: HTMLButtonElement
  private readonly countEl: HTMLElement
  private readonly sortNameBtn: HTMLButtonElement
  private readonly sortSizeBtn: HTMLButtonElement
  private readonly searchInput: HTMLInputElement
  private readonly clearSearchBtn: HTMLButtonElement
  private readonly storageTextEl: HTMLElement
  private readonly storageBarEl: HTMLElement
  private readonly refreshBtn: HTMLButtonElement
  private readonly moveHereBtn?: HTMLButtonElement

  private lastResponse?: FSResponse
  private sortMode: SortMode = 'name'
  private filterText = ''
  private closed = false
  private readonly fileFilter?: (file: FSFile) => boolean

  constructor(type: FSType, action?: Consumer<FSFile>, fileFilter?: (file: FSFile) => boolean,
              pickFolder?: Consumer<string | undefined>) {
    this.action = action;
    this.fileFilter = fileFilter;
    this.fs = new FS(type);

    this.countEl = panel('fs-count', subtitleClass, '');
    this.sortNameBtn = button('fs-sort-name', 'A\u2013Z', 'Sort by name', () => this.setSort('name'), '', sortBtnClass);
    this.sortSizeBtn = button('fs-sort-size', 'Size', 'Sort by size', () => this.setSort('size'), '', sortBtnClass);

    this.upBtn = button('file-up', btnIcon(Icon.folderUp), 'Go to parent folder', () => this.goUp(), '', toolbarIconBtnClass);
    this.upBtn.disabled = true;
    this.breadcrumbsEl = panel('file-path', breadcrumbsClass, '/');

    this.searchInput = trackInputFocus(document.createElement('input'));
    this.searchInput.id = 'fs-search';
    this.searchInput.type = 'text';
    this.searchInput.placeholder = pickFolder ? 'Filter folders\u2026' : 'Filter files\u2026';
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
      ...(pickFolder ? [] : [uploadBtn, newDirBtn]),
    ]);

    this.listEl = panel('files', filesListClass, [
      panel('', emptyStateClass, 'Loading files\u2026'),
    ]);

    this.storageTextEl = panel('fs-summary', storageTextClass, '');
    this.storageBarEl = storageBar();
    this.refreshBtn = dialogButton('fs-refresh', 'Refresh', () => this.reload(), 'normal', 'Reload folder');

    let folder: string | undefined;
    const actions = [this.refreshBtn, dialogButton('fs-close', pickFolder ? 'Cancel' : 'Close', () => this.close())];
    if (pickFolder) {
      this.moveHereBtn = dialogButton('fs-move-here', 'Move here', () => {
        if (!this.shell.isActive() || !this.lastResponse) return;
        folder = this.fs.getCurrentPath();
        this.close();
      }, 'primary');
      actions.push(this.moveHereBtn);
    }
    this.shell = new DialogShell({
      title: this.fs.name,
      subtitle: this.countEl,
      headerRight: pickFolder ? [] : [panel('', sortLabelClass, 'Sort'), this.sortNameBtn, this.sortSizeBtn],
      body: [toolbar, this.listEl],
      footerInfo: panel('', storageWrapClass, [this.storageTextEl, this.storageBarEl]),
      actions,
      size: 'large',
      id: 'fs-modal',
      contentId: 'fs-dialog',
      modalCss: fsModalClass,
      contentCss: filesContentClass,
      onDismiss: () => this.close(),
      onClosed: () => {
        this.closed = true;
        pickFolder?.(folder);
      },
    });
    this.dialog = this.shell.element;

    this.syncSortButtons();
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
    if (this.moveHereBtn) return this.navigate(this.fs.loadFiles());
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
            new AlertDialog('Error', String(reason));
          }
        });
  }

  private navigate(promise: Promise<FSResponse>) {
    // cd() changes the current path synchronously. Don't allow selecting an unlisted
    // destination or re-opening a stale row while its listing is in flight ([R267]).
    if (this.moveHereBtn) {
      this.moveHereBtn.disabled = this.upBtn.disabled = this.refreshBtn.disabled = true;
      this.lastResponse = undefined;
      this.breadcrumbsEl.replaceChildren();
    }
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
        if (this.moveHereBtn && this.shell.isActive()) this.close();
        new AlertDialog('Error', String(reason));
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
    if (this.moveHereBtn) this.moveHereBtn.disabled = this.refreshBtn.disabled = false;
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
    const {free, total, percent} = setStorageBar(this.storageBarEl, response.used, response.total);
    this.storageTextEl.textContent = `${'Free:'} ${toSizeString(free)} / ${toSizeString(total)} (${percent}% used)`;
  }

  private renderList(scrollTop: boolean) {
    if (!this.lastResponse) {
      return;
    }
    const sorted = sortFiles(this.lastResponse.files, this.sortMode);
    const all = this.moveHereBtn ? sorted.filter(f => f.isDir)
        : this.fileFilter ? sorted.filter(f => f.isDir || this.fileFilter!(f)) : sorted;
    const q = this.filterText.trim().toLowerCase();
    const shown = q ? all.filter(f => f.name.toLowerCase().includes(q)) : all;

    this.countEl.textContent = q
        ? `${shown.length} of ${all.length}`
        : `${all.length} ${all.length == 1 ? 'item' : 'items'}`;

    if (shown.length == 0) {
      const emptyMsg = this.moveHereBtn ? (q ? 'No matching folders' : 'No subfolders') : q
          ? `No files matching "${this.filterText.trim()}"`
          : (this.fileFilter && sorted.length > 0 ? 'No matching files in this folder' : 'Folder is empty');
      this.listEl.replaceChildren(panel('', emptyStateClass, emptyMsg));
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
    const main = panel('', clickable ? rowMainClass.plus(rowClickableClass) : rowMainClass, [icon, nameEl, sizeEl]);
    if (clickable) {
      main.onclick = () => {
        if (file.isDir) {
          this.navigate(this.fs.cdChild(file));
        } else {
          this.fileSelected(file);
        }
      };
    }

    if (this.moveHereBtn) return panel('', fileRowClass, [main]);
    const actions: HTMLElement[] = [];
    if (!file.isDir) {
      actions.push(button('', btnIcon(Icon.download), `Download ${file.name}`, () => this.download(file), '', rowActionBtnClass));
    } else {
      actions.push(panel('', rowActionSpacerClass));
    }
    actions.push(
        button('', btnIcon(Icon.edit), `Rename ${file.name}`, () => this.rename(file), '', rowActionBtnClass),
        button('', btnIcon(Icon.delete), `Delete ${file.name}`, () => this.delete(file), '', rowActionBtnClass),
    );

    return panel('', fileRowClass, [main, panel('', rowActionsClass, actions)]);
  }

  close() {
    if (this.fs.getUploadingFile() != '') {
      new AlertDialog('Busy...', 'Upload is ongoing, please wait and retry.');
      return;
    }
    this.shell.close();
  }

  createDir() {
    new InputDialog('Enter Directory Name', 'Name:', '', (fileName: string) => {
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
    new ConfirmDialog(`Delete ${type} ${file.name}?`,
        () => this.fs.deleteFile(file)
            .then(files => this.updateFiles(files))
            .catch(reason => new AlertDialog('Error', String(reason))));
  }

  rename(file: FSFile) {
    new InputDialog('New File Name', 'Name:', file.name, (newFileName: string) => {
      if (newFileName != null && newFileName.trim() != '') {
        this.fs.renameFile(file, newFileName.trim())
            .then(files => this.updateFiles(files))
            .catch(reason => new AlertDialog('Error', String(reason)));
      }
    });
  }

  fileSelected(file: FSFile) {
    this.close();
    this.action?.(file);
  }

  uploadFile() {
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
              new AlertDialog('Error', `Upload failed: ${reason}`);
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
