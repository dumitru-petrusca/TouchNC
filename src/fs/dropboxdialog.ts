import {panel} from '../ui/ui';
import {btnIcon, button} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {preferences} from '../config/preferences';
import {messages} from '../messages/messages';
import {InputDialog} from '../dialog/inputdlg';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {emptyStateClass, subtitleClass} from '../dialog/dialogStyles';
import {sortFiles} from './fsdialog';
import {FSFile, toSizeString} from './fs';
import {
  authorizeUrl, createPkcePair, DropboxAuthError, DropboxClient, DropboxEntry, isStepName, normalizeDropboxFolder,
} from './dropbox';
import {
  breadcrumbsClass, crumbBtnClass, crumbCurrentClass, crumbSepClass, fileIconClass, fileNameClass, fileRowClass,
  fileSizeClass, filesContentClass, filesListClass, folderIconClass, fsModalClass, rowClickableClass, rowMainClass,
  toolbarIconBtnClass, toolbarRowClass,
} from './fsStyles';

/** The Dropbox account of the preferences ([R174]): app key, refresh token in touchnc.json. */
export const dropbox = new DropboxClient({
  appKey: () => preferences.dropboxAppKey(),
  refreshToken: () => preferences.dropboxRefreshToken(),
  setRefreshToken: token => preferences.setDropboxRefreshToken(token),
});

/**
 * Connect Dropbox ([R174]): opens Dropbox's authorize page (PKCE, no redirect URI) in a new
 * window and asks for the code it shows; resolves true once the refresh token is stored.
 */
export async function connectDropbox(client: DropboxClient = dropbox): Promise<boolean> {
  const appKey = preferences.dropboxAppKey();
  if (!appKey) {
    messages.warning('Set the Dropbox App Key in Preferences first');
    return false;
  }
  const {verifier, challenge} = await createPkcePair();
  window.open(authorizeUrl(appKey, challenge), '_blank', 'noopener');
  const code = await new Promise<string>(resolve =>
    new InputDialog('Connect Dropbox', 'Allow TouchNC in the Dropbox page, then paste the access code here:', '',
        text => resolve(text.trim())));
  if (!code) return false;
  try {
    await client.connect(code, verifier);
    messages.info('Dropbox connected');
    return true;
  } catch (e) {
    messages.error(`Cannot connect Dropbox: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

type DropboxSelection = ((entry: DropboxEntry) => void) | {onFolder: (path: string | undefined) => void};

/** Picks a STEP file ([R175]) or a Move destination folder ([R267]) from the API root. */
export class DropboxDialog {
  readonly dialog: HTMLElement
  private readonly shell: DialogShell
  private readonly client: DropboxClient
  private readonly moveBtn?: HTMLButtonElement
  private destination?: string
  private readonly root: string
  private current: string
  private readonly listEl: HTMLElement
  private readonly countEl: HTMLElement
  private readonly breadcrumbsEl: HTMLElement
  private readonly upBtn: HTMLButtonElement
  private readonly refreshBtn: HTMLButtonElement
  private loadToken = 0
  private closed = false

  constructor(private readonly selection: DropboxSelection, client: DropboxClient = dropbox) {
    this.client = client;
    this.root = '';  // the API root: the app folder (Dropbox/Apps/<app>) of an App folder app
    this.current = this.root;

    this.countEl = panel('dropbox-count', subtitleClass, '');
    this.upBtn = button('dropbox-up', btnIcon(Icon.folderUp), 'Go to parent folder', () => this.goUp(), '', toolbarIconBtnClass);
    this.breadcrumbsEl = panel('dropbox-path', breadcrumbsClass, '');
    this.listEl = panel('dropbox-files', filesListClass, []);
    this.refreshBtn = dialogButton('dropbox-refresh', 'Refresh', () => this.reload(), 'normal', 'Reload folder');

    if (typeof selection !== 'function') {
      this.moveBtn = dialogButton('dropbox-move-here', 'Move here', () => {
        this.destination = this.current;
        this.close();
      }, 'primary');
    }

    this.shell = new DialogShell({
      title: 'Dropbox',
      subtitle: this.countEl,
      body: [panel('', toolbarRowClass, [this.upBtn, this.breadcrumbsEl]), this.listEl],
      actions: [this.refreshBtn,
        dialogButton('dropbox-close', 'Close', () => this.close()),
        ...(this.moveBtn ? [this.moveBtn] : [])],
      size: 'large',
      id: 'dropbox-modal',
      contentId: 'dropbox-dialog',
      modalCss: fsModalClass,
      contentCss: filesContentClass,
      onDismiss: () => this.close(),
      onClosed: () => {
        this.closed = true;
        if (typeof selection !== 'function') selection.onFolder(this.destination);
      },
    });
    this.dialog = this.shell.element;
    this.reload();
  }

  close() {
    this.shell.close();
  }

  private syncButtons() {
    const connected = this.client.connected();
    this.refreshBtn.style.display = connected ? '' : 'none';
    this.upBtn.disabled = !connected || this.current == this.root;
  }

  private message(text: string) {
    this.listEl.replaceChildren(panel('', emptyStateClass, text));
  }

  private reload() {
    const token = ++this.loadToken;
    if (this.moveBtn) this.moveBtn.disabled = true;
    this.syncButtons();
    this.renderBreadcrumbs();
    if (!this.client.connected()) {
      this.countEl.textContent = '';
      this.message(preferences.dropboxAppKey()
          ? 'Dropbox is not connected. Connect it in Preferences \u2192 Dropbox.'
          : 'Dropbox is not connected. Create a Dropbox app (Scoped access, App folder or Full Dropbox; '
          + 'permissions files.metadata.read, files.content.read, files.content.write), set its App key as '
          + 'Dropbox App Key in Preferences \u2192 Dropbox, then tap Connect Dropbox there.');
      return;
    }
    const path = this.current;
    this.message('Loading files\u2026');
    this.client.listFolder(path).then(entries => {
      if (this.closed || token != this.loadToken) return;
      this.renderList(entries);
      if (this.moveBtn) this.moveBtn.disabled = !this.client.connected();
    }).catch(e => {
      if (this.closed || token != this.loadToken) return;
      const text = e instanceof Error ? e.message : String(e);
      this.countEl.textContent = '';
      if (/not_found/.test(text)) {
        this.message(`Folder ${path || '/'} not found in Dropbox`);
      } else {
        this.message(`Cannot list ${path || '/'}: ${text}`);
      }
      if (e instanceof DropboxAuthError) this.syncButtons();
    });
  }

  private navigate(path: string) {
    this.current = path;
    this.reload();
  }

  private goUp() {
    if (this.current == this.root) return;
    const parent = this.current.slice(0, this.current.lastIndexOf('/'));
    this.navigate(parent.length < this.root.length ? this.root : parent);
  }

  private renderBreadcrumbs() {
    const nodes: HTMLElement[] = [];
    const rootBtn = button('', this.root || '/', 'Go to the top folder', () => {
      if (this.current != this.root) this.navigate(this.root);
    }, '', crumbBtnClass);
    const rest = this.current.slice(this.root.length).split('/').filter(Boolean);
    if (rest.length == 0) rootBtn.classList.add(crumbCurrentClass.name);
    nodes.push(rootBtn);
    let acc = this.root;
    rest.forEach((part, i) => {
      acc += `/${part}`;
      const target = acc;
      const last = i == rest.length - 1;
      nodes.push(panel('', crumbSepClass, '\u203a'));
      const b = button('', part, target, () => {
        if (!last) this.navigate(target);
      }, '', crumbBtnClass);
      if (last) b.classList.add(crumbCurrentClass.name);
      nodes.push(b);
    });
    this.breadcrumbsEl.replaceChildren(...nodes);
  }

  private renderList(entries: DropboxEntry[]) {
    const shown = entries.filter(e => e.isDir || (!this.moveBtn && isStepName(e.name)));
    const byPath = new Map(shown.map(e => [e.path, e]));
    const sorted = sortFiles(shown.map(e => new FSFile(e.name, e.path, e.size, e.isDir)), 'name');
    this.countEl.textContent = `${sorted.length} ${sorted.length == 1 ? 'item' : 'items'}`;
    if (sorted.length == 0) {
      this.message(this.moveBtn ? 'No subfolders' : entries.length > 0 ? 'No matching files in this folder' : 'Folder is empty');
      return;
    }
    this.listEl.replaceChildren(...sorted.map(f => {
      const icon = svgIcon(f.isDir ? Icon.folder : Icon.file, '22px', '22px', 'currentColor',
          f.isDir ? folderIconClass : fileIconClass);
      const nameEl = panel('', fileNameClass, f.name);
      nameEl.title = f.name;
      const main = panel('', rowMainClass.plus(rowClickableClass),
          [icon, nameEl, panel('', fileSizeClass, f.isDir ? 'Folder' : toSizeString(f.size))]);
      main.onclick = () => {
        if (f.isDir) {
          this.navigate(normalizeDropboxFolder(`${this.current}/${f.name}`));
        } else if (typeof this.selection === 'function') {
          this.close();
          this.selection(byPath.get(f.path)!);
        }
      };
      return panel('', fileRowClass, [main]);
    }));
    this.listEl.scrollTop = 0;
  }

}
