import {labelledButton} from './button';
import {Icon} from './icons';
import {css, cssClass, globalCss} from './commonStyles';
import {toolEditingLocked} from './toolAccess';
import {connectionChannel, statusReportChannel, tabSelectChannel, toolTableChannel} from '../events/eventbus';
import {dropbox} from '../fs/dropboxdialog';
import {exportToolsToDropbox} from '../fs/toolDropbox';
import {messages} from '../messages/messages';

export const EXPORT_TOOLS_TITLE = 'Export tool table to Dropbox';
export const CONNECT_DROPBOX_TITLE = 'Connect Dropbox in Preferences';
export const EXPORTING_TITLE = 'Exporting\u2026';

/** A tool table export upload is running ([R303]). */
let exporting = false;
const buttons = new Set<HTMLButtonElement>();

/** Whether `Export` may start now ([R303]): Dropbox connected, editing not locked, no upload running. */
export function toolsExportAllowed(): boolean {
  return dropbox.connected() && !toolEditingLocked() && !exporting;
}

function updateButton(btn: HTMLButtonElement) {
  const connected = dropbox.connected();
  btn.disabled = !connected || toolEditingLocked() || exporting;
  btn.classList.toggle(busyClass.name, exporting);
  btn.title = exporting ? EXPORTING_TITLE : connected ? EXPORT_TOOLS_TITLE : CONNECT_DROPBOX_TITLE;
}

function updateAll() {
  buttons.forEach(updateButton);
}

/**
 * `Export` ([R303]): uploads the current tool table (live, or the cached/offline draft) to
 * `/TouchNC/tools.json` and reports [M76]. Only Dropbox is written; the controller is not touched.
 */
export async function exportToolTable(): Promise<void> {
  if (!toolsExportAllowed()) return;
  exporting = true;
  updateAll();
  try {
    const n = await exportToolsToDropbox(dropbox);
    messages.info(`Exported ${n} ${n == 1 ? 'tool' : 'tools'} to Dropbox`);
  } catch (err) {
    messages.error(`Cannot export tools to Dropbox: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    exporting = false;
    updateAll();
  }
}

/** The Tools top-bar `Export` button (`#tools-export-btn`, [U95], [R303]). */
export function toolsExportButton(): HTMLButtonElement {
  const btn = labelledButton('tools-export-btn', Icon.upload, 'Export', EXPORT_TOOLS_TITLE,
      () => void exportToolTable());
  buttons.add(btn);
  const update = () => updateButton(btn);
  connectionChannel.register(update, 'tools-export-btn');
  toolTableChannel.register(update, 'tools-export-btn');
  tabSelectChannel.register(update, 'tools-export-btn');  // Dropbox may have been connected in Preferences
  statusReportChannel.register(e => {
    if (e.nameChanged()) update();
  }, 'tools-export-btn');
  btn.addEventListener('pointerenter', update);
  update();
  return btn;
}

globalCss('@keyframes toolsExportPulse', css`
  from { opacity: 1; }
  to { opacity: 0.45; }
`);

const busyClass = cssClass("toolsExportBusy", css`
  animation: toolsExportPulse 1s ease-in-out infinite alternate;
`)
