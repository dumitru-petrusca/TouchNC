import {btnIcon, button} from './button';
import {Icon} from './icons';
import {css, cssClass, globalCss} from './commonStyles';
import {toolEditingLocked} from './toolAccess';
import {connectionChannel, statusReportChannel, tabSelectChannel, toolTableChannel} from '../events/eventbus';
import {dropbox} from '../fs/dropboxdialog';
import {DropboxError} from '../fs/dropbox';
import {
  exportedHolderCount, exportedToolCount, exportToolsToDropbox, fetchToolTableFromDropbox, importTargetIsSimulator, markToolTableExported,
  toolTableExportPending, ToolTableImport,
} from '../fs/toolDropbox';
import {replaceTools} from '../machine/tools';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {messages} from '../messages/messages';

export const EXPORT_TOOLS_TITLE = 'Export tool table to Dropbox';
export const IMPORT_TOOLS_TITLE = 'Import tool table from Dropbox';
export const CONNECT_DROPBOX_TITLE = 'Connect Dropbox in Preferences';
export const EXPORTING_TITLE = 'Exporting\u2026';
export const IMPORTING_TITLE = 'Importing\u2026';
/** Tooltip suffix of [U95] while the table has changes not exported yet ([R316]). */
export const EXPORT_PENDING_SUFFIX = ' \u2014 changes not exported yet';

type Transfer = 'export' | 'import';

/** The running tool table transfer, shared by both buttons ([R304], [R307]). */
let busy: Transfer | null = null;
const buttons = new Map<HTMLButtonElement, Transfer>();

/** `<n> tools and <m> holders` ([M76], [M77]); singular when a count is 1. */
const contents = (tools: number, holders: number) =>
  `${tools} ${tools == 1 ? 'tool' : 'tools'} and ${holders} ${holders == 1 ? 'holder' : 'holders'}`;
const reason = (err: unknown) => err instanceof Error ? err.message : String(err);

/** Whether `Export`/`Import` may start now: Dropbox connected, editing not locked, no transfer running. */
export function toolsTransferAllowed(): boolean {
  return dropbox.connected() && !toolEditingLocked() && !busy;
}

function updateButton(btn: HTMLButtonElement, kind: Transfer) {
  const connected = dropbox.connected();
  btn.disabled = !connected || toolEditingLocked() || !!busy;
  btn.classList.toggle(busyClass.name, busy == kind);
  const pending = kind == 'export' && connected && !busy && toolTableExportPending();
  btn.classList.toggle(pendingClass.name, pending);
  btn.title = busy == kind ? (kind == 'export' ? EXPORTING_TITLE : IMPORTING_TITLE)
      : !connected ? CONNECT_DROPBOX_TITLE : kind == 'export' ? EXPORT_TOOLS_TITLE + (pending ? EXPORT_PENDING_SUFFIX : '')
      : IMPORT_TOOLS_TITLE;
}

function updateAll() {
  buttons.forEach((kind, btn) => updateButton(btn, kind));
}

function setBusy(kind: Transfer | null) {
  busy = kind;
  updateAll();
}

/** `Export` ([R304]): asks to confirm ([E295]); nothing is uploaded until `Export` is tapped. */
export function exportToolTable(): void {
  if (!toolsTransferAllowed()) return;
  new ConfirmDialog(`Export ${contents(exportedToolCount(), exportedHolderCount())} to Dropbox? `
      + 'This replaces /TouchNC/tools.json.',
      () => void uploadToolTable(),
      {title: 'Export tool table', confirmLabel: 'Export', cancelLabel: 'Cancel', danger: false});
}

/**
 * Uploads the current tool table (live, or the cached/offline draft) with the whole holder library
 * to `/TouchNC/tools.json` and reports [M76]. Only Dropbox is written; the controller is not touched ([R304]).
 */
export async function uploadToolTable(): Promise<void> {
  if (!toolsTransferAllowed()) return;
  setBusy('export');
  try {
    const n = await exportToolsToDropbox(dropbox);
    messages.info(`Exported ${contents(n.tools, n.holders)} to Dropbox`);
  } catch (err) {
    messages.error(`Cannot export tools to Dropbox: ${reason(err)}`);
  } finally {
    setBusy(null);
  }
}

/**
 * `Import` ([R307]): downloads and validates `/TouchNC/tools.json`, then asks to confirm ([E296]).
 * Nothing changes until `Import` is tapped.
 */
export async function importToolTable(): Promise<void> {
  if (!toolsTransferAllowed()) return;
  setBusy('import');
  let doc: ToolTableImport;
  try {
    doc = await fetchToolTableFromDropbox(dropbox);
  } catch (err) {
    messages.error(err instanceof DropboxError ? `Cannot import tools from Dropbox: ${reason(err)}` : reason(err));
    return;
  } finally {
    setBusy(null);
  }
  if (!toolsTransferAllowed()) return;
  const simulator = importTargetIsSimulator();
  const what = contents(doc.count, doc.holders.length);
  new ConfirmDialog(simulator
      ? `Import ${what} from Dropbox into the simulator? This replaces T1\u2013T15 including their Z offsets `
        + 'and merges the holders into the library.'
      : `Import ${what} from Dropbox? This replaces T1\u2013T15, merges the holders into the library and `
        + 'marks every tool length unmeasured \u2014 measure the reference tool, then each tool, before running.',
  () => void applyToolTableImport(doc, simulator),
  {title: 'Import tool table', confirmLabel: 'Import', cancelLabel: 'Cancel', danger: true});
}

/**
 * Installs a confirmed import ([R307]): names, geometry and holders, with every offset `0` and every
 * defined slot unmeasured; offline as a draft ([R266]). Confirmed for the simulator ([R315]), the
 * file's offsets, measured flags and reference Z are restored too; if the target is no longer the
 * simulator, nothing changes.
 */
export async function applyToolTableImport(doc: ToolTableImport, simulator = false): Promise<void> {
  if (!toolsTransferAllowed()) return;  // locked or another transfer started since the confirmation opened
  if (simulator && !importTargetIsSimulator()) {
    messages.error('Cannot import tools from Dropbox: Not connected to the simulator.');
    return;
  }
  setBusy('import');
  try {
    const ok = await replaceTools(doc.tools, {holders: doc.holders, remeasure: true,
      ...(simulator ? {lengths: {slots: doc.lengths, referenceZ: doc.referenceZ}} : {})});
    if (!ok) throw new Error('Tool table is not ready.');
    markToolTableExported();
    const what = contents(doc.count, doc.holders.length);
    messages.info(simulator ? `Imported ${what} from Dropbox into the simulator, including Z offsets`
        : `Imported ${what} from Dropbox \u2014 measure all tools before running`);
  } catch (err) {
    messages.error(`Cannot import tools from Dropbox: ${reason(err)}`);
  } finally {
    setBusy(null);
  }
}

function transferButton(id: string, icon: Icon, title: string, kind: Transfer, click: () => void): HTMLButtonElement {
  const btn = button(id, btnIcon(icon), title, click, '', iconBtnClass);
  btn.setAttribute('aria-label', title);
  buttons.set(btn, kind);
  const update = () => updateButton(btn, kind);
  connectionChannel.register(update, id);
  toolTableChannel.register(update, id);
  tabSelectChannel.register(update, id);  // Dropbox may have been connected in Preferences
  statusReportChannel.register(e => {
    if (e.nameChanged()) update();
  }, id);
  btn.addEventListener('pointerenter', update);
  update();
  return btn;
}

/** The icon-only Tools top-bar `Export` button (`#tools-export-btn`, [U95], [R304]). */
export function toolsExportButton(): HTMLButtonElement {
  return transferButton('tools-export-btn', Icon.upload, EXPORT_TOOLS_TITLE, 'export', exportToolTable);
}

/** The icon-only Tools top-bar `Import` button (`#tools-import-btn`, [U96], [R307]). */
export function toolsImportButton(): HTMLButtonElement {
  return transferButton('tools-import-btn', Icon.download, IMPORT_TOOLS_TITLE, 'import', () => void importToolTable());
}

const iconBtnClass = cssClass("toolsTransferBtn", css`
  position: relative;
  width: var(--ctrl-lg);
  min-width: var(--ctrl-lg);
  height: var(--ctrl-lg);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
`)

cssClass("toolsTransferBtn svg", css`
  width: 24px;
  height: 24px;
  vertical-align: middle;
`)

globalCss('@keyframes toolsExportPulse', css`
  from { opacity: 1; }
  to { opacity: 0.45; }
`);

const busyClass = cssClass("toolsExportBusy", css`
  animation: toolsExportPulse 1s ease-in-out infinite alternate;
`)


/** [R316] Dot badge on [U95] while the table has changes not exported yet (messages-badge look). */
const pendingClass = cssClass("toolsExportPending", css``)

cssClass("toolsExportPending::after", css`
  content: '';
  position: absolute;
  top: 4px;
  right: 4px;
  width: 10px;
  height: 10px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
  pointer-events: none;
`)
