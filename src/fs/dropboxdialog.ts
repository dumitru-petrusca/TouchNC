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

/**
 * Picks a STEP file in Dropbox ([R175]): folders and `.step`/`.stp` files of the `Dropbox Folder`
 * and its subfolders (never above it). Not connected: a message with `Connect Dropbox`.
 */
export class DropboxDialog {
  readonly dialog: HTMLElement
  private readonly shell: DialogShell
  private readonly client: DropboxClient
  private readonly onSelect: (entry: DropboxEntry) => void
  private readonly root: string
  private current: string
  private readonly listEl: HTMLElement
  private readonly countEl: HTMLElement
  private readonly breadcrumbsEl: HTMLElement
  private readonly upBtn: HTMLButtonElement
  private readonly connectBtn: HTMLButtonElement
  private readonly disconnectBtn: HTMLButtonElement
  private readonly refreshBtn: HTMLButtonElement
  private loadToken = 0
  private closed = false

  constructor(onSelect: (entry: DropboxEntry) => void, client: DropboxClient = dropbox) {
    this.onSelect = onSelect;
    this.client = client;
    this.root = preferences.dropboxFolder();
    this.current = this.root;

    this.countEl = panel('dropbox-count', subtitleClass, '');
    this.upBtn = button('dropbox-up', btnIcon(Icon.folderUp), 'Go to parent folder', () => this.goUp(), '', toolbarIconBtnClass);
    this.breadcrumbsEl = panel('dropbox-path', breadcrumbsClass, '');
    this.listEl = panel('dropbox-files', filesListClass, []);
    this.connectBtn = dialogButton('dropbox-connect', 'Connect Dropbox', () => void this.connect(), 'primary');
    this.disconnectBtn = dialogButton('dropbox-disconnect', 'Disconnect', () => void this.disconnect(), 'normal',
        'Forget the Dropbox sign-in');
    this.refreshBtn = dialogButton('dropbox-refresh', 'Refresh', () => this.reload(), 'normal', 'Reload folder');

    this.shell = new DialogShell({
      title: 'Dropbox',
      subtitle: this.countEl,
      body: [panel('', toolbarRowClass, [this.upBtn, this.breadcrumbsEl]), this.listEl],
      actions: [this.disconnectBtn, this.connectBtn, this.refreshBtn,
        dialogButton('dropbox-close', 'Close', () => this.close())],
      size: 'large',
      id: 'dropbox-modal',
      contentId: 'dropbox-dialog',
      modalCss: fsModalClass,
      contentCss: filesContentClass,
      onDismiss: () => this.close(),
      onClosed: () => this.closed = true,
    });
    this.dialog = this.shell.element;
    this.reload();
  }

  close() {
    this.shell.close();
  }

  private syncButtons() {
    const connected = this.client.connected();
    this.connectBtn.style.display = connected ? 'none' : '';
    this.disconnectBtn.style.display = connected ? '' : 'none';
    this.refreshBtn.style.display = connected ? '' : 'none';
    this.upBtn.disabled = !connected || this.current == this.root;
  }

  private message(text: string) {
    this.listEl.replaceChildren(panel('', emptyStateClass, text));
  }

  private reload() {
    this.syncButtons();
    this.renderBreadcrumbs();
    if (!this.client.connected()) {
      this.countEl.textContent = '';
      this.message(preferences.dropboxAppKey()
          ? 'Dropbox is not connected. Tap Connect Dropbox to sign in.'
          : 'Dropbox is not connected. Create a Dropbox app (Scoped access, App folder or Full Dropbox; '
          + 'permissions files.metadata.read, files.content.read, files.content.write), set its App key as '
          + 'Dropbox App Key in Preferences, then tap Connect Dropbox.');
      return;
    }
    const token = ++this.loadToken;
    const path = this.current;
    this.message('Loading files\u2026');
    this.client.listFolder(path).then(entries => {
      if (this.closed || token != this.loadToken) return;
      this.renderList(entries);
    }).catch(e => {
      if (this.closed || token != this.loadToken) return;
      const text = e instanceof Error ? e.message : String(e);
      this.countEl.textContent = '';
      if (/not_found/.test(text)) {
        this.message(/^\/apps\//i.test(path)
            ? `Folder ${path} not found in Dropbox. With App folder access, / is already your app's folder (Dropbox${path}): set Dropbox Folder in Preferences to /.`
            : `Folder ${path || '/'} not found in Dropbox`);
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
    const rootBtn = button('', this.root || '/', 'Go to the Dropbox Folder', () => {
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
    const shown = entries.filter(e => e.isDir || isStepName(e.name));
    const byPath = new Map(shown.map(e => [e.path, e]));
    const sorted = sortFiles(shown.map(e => new FSFile(e.name, e.path, e.size, e.isDir)), 'name');
    this.countEl.textContent = `${sorted.length} ${sorted.length == 1 ? 'item' : 'items'}`;
    if (sorted.length == 0) {
      this.message(entries.length > 0 ? 'No matching files in this folder' : 'Folder is empty');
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
        } else {
          this.close();
          this.onSelect(byPath.get(f.path)!);
        }
      };
      return panel('', fileRowClass, [main]);
    }));
    this.listEl.scrollTop = 0;
  }

  private async connect() {
    if (await connectDropbox(this.client)) {
      if (!this.closed) this.reload();
    }
  }

  private async disconnect() {
    try {
      await this.client.disconnect();
    } catch (e) {
      messages.error(`Cannot disconnect Dropbox: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!this.closed) this.reload();
  }
}
