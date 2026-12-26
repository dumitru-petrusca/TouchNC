jest.mock('../http/http', () => ({
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.reject('404')),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../fs/dropboxdialog', () => ({
  dropbox: {connected: jest.fn(() => false), overwriteFile: jest.fn(), download: jest.fn()},
}));
jest.mock('./toolAccess', () => ({toolEditingLocked: jest.fn(() => false), toolsLive: jest.fn(() => true)}));
jest.mock('../messages/messages', () => ({messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()}}));
jest.mock('../fs/toolDropbox', () => ({
  exportToolsToDropbox: jest.fn(),
  exportedToolCount: jest.fn(() => 2),
  exportedHolderCount: jest.fn(() => 13),
  fetchToolTableFromDropbox: jest.fn(),
  importTargetIsSimulator: jest.fn(() => false),
  markToolTableExported: jest.fn(),
  toolTableExportPending: jest.fn(() => false),
}));
jest.mock('../machine/tools', () => ({replaceTools: jest.fn(() => Promise.resolve(true))}));

import {dropbox} from '../fs/dropboxdialog';
import {DropboxError} from '../fs/dropbox';
import {
  exportedHolderCount, exportedToolCount, exportToolsToDropbox, fetchToolTableFromDropbox, importTargetIsSimulator, markToolTableExported,
  toolTableExportPending,
} from '../fs/toolDropbox';
import {replaceTools} from '../machine/tools';
import {messages} from '../messages/messages';
import {sendCommandAndGetStatus, sendHttpRequest, writeFile} from '../http/http';
import {toolEditingLocked} from './toolAccess';
import {exportToolTable, importToolTable, toolsExportButton, toolsImportButton} from './toolsExport';
import {toolTableChannel} from '../events/eventbus';

const connected = dropbox.connected as jest.Mock;
const locked = toolEditingLocked as jest.Mock;
const upload = exportToolsToDropbox as jest.Mock;
const fetchDoc = fetchToolTableFromDropbox as jest.Mock;
const replace = replaceTools as jest.Mock;
const simulator = importTargetIsSimulator as jest.Mock;
const pending = toolTableExportPending as jest.Mock;
const flush = () => new Promise(r => setTimeout(r, 0));

const findButton = (label: string) => [...document.querySelectorAll('button')].find(x => x.textContent?.trim() == label);
const dialogOpen = () => !!findButton('Cancel');
const dialogText = () => document.body.textContent ?? '';
function tap(label: string) {
  const b = findButton(label);
  if (!b) throw new Error(`no ${label} button`);
  b.click();
}

const importDoc = {
  tools: [{number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6}, {number: 2, name: '3mm ball'}],
  holders: [{id: 'my-shrink', name: 'My shrink', segments: [{heightMm: 30, bottomDiameterMm: 20, topDiameterMm: 24}]}],
  count: 2,
  lengths: [{number: 1, offsetMm: 0, measured: true}, {number: 2, offsetMm: -2.5, measured: true}],
  referenceZ: -50,
};

describe('Tools top-bar Import and Export buttons (toolsExport.ts)', () => {
  let exportBtn: HTMLButtonElement;
  let importBtn: HTMLButtonElement;
  beforeEach(() => {
    jest.clearAllMocks();
    connected.mockReturnValue(true);
    locked.mockReturnValue(false);
    (exportedToolCount as jest.Mock).mockReturnValue(2);
    replace.mockResolvedValue(true);
    simulator.mockReturnValue(false);
    pending.mockReturnValue(false);
    importBtn = toolsImportButton();
    exportBtn = toolsExportButton();
    document.body.replaceChildren(importBtn, exportBtn);
  });

  test('[U95] [U96] [R304] [R307] icon-only buttons: Import (download) then Export (upload) with tooltips', () => {
    expect(importBtn.id).toBe('tools-import-btn');
    expect(exportBtn.id).toBe('tools-export-btn');
    for (const b of [importBtn, exportBtn]) {
      expect(b.textContent?.trim()).toBe('');
      expect(b.querySelectorAll('svg')).toHaveLength(1);
      expect(b.disabled).toBe(false);
    }
    expect(importBtn.title).toBe('Import tool table from Dropbox');
    expect(exportBtn.title).toBe('Export tool table to Dropbox');
  });

  test('[E292] [R304] [R307] both disabled with "Connect Dropbox in Preferences" while Dropbox is not connected', async () => {
    connected.mockReturnValue(false);
    toolTableChannel.sendEvent();
    for (const b of [importBtn, exportBtn]) {
      expect(b.disabled).toBe(true);
      expect(b.title).toBe('Connect Dropbox in Preferences');
    }
    exportToolTable();
    await importToolTable();
    expect(dialogOpen()).toBe(false);
    expect(fetchDoc).not.toHaveBeenCalled();
  });

  test('[E292] [R304] [R307] [R61.1] both disabled while tool editing is locked (ProgramLocked)', async () => {
    locked.mockReturnValue(true);
    toolTableChannel.sendEvent();
    expect(importBtn.disabled).toBe(true);
    expect(exportBtn.disabled).toBe(true);
    exportToolTable();
    await importToolTable();
    expect(upload).not.toHaveBeenCalled();
    expect(fetchDoc).not.toHaveBeenCalled();
  });

  test('[E295] [E396] [R304] [M76] Export asks to confirm with tool and holder counts; Cancel uploads nothing', () => {
    exportBtn.click();
    expect(dialogText()).toContain('Export 2 tools and 13 holders to Dropbox? This replaces /TouchNC/tools.json.');
    tap('Cancel');
    expect(upload).not.toHaveBeenCalled();
    (exportedToolCount as jest.Mock).mockReturnValue(1);
    (exportedHolderCount as jest.Mock).mockReturnValueOnce(1);
    exportBtn.click();
    expect(document.body.textContent).toContain('Export 1 tool and 1 holder to Dropbox?');
    tap('Cancel');
    expect(upload).not.toHaveBeenCalled();
  });

  test('[E295] [E292] [M76] [R304] confirming Export uploads, logs "Exported <n> tools and <m> holders to Dropbox" and writes nothing to the controller', async () => {
    upload.mockResolvedValue({tools: 2, holders: 13});
    exportBtn.click();
    tap('Export');
    await flush();
    expect(upload).toHaveBeenCalledWith(dropbox);
    expect(messages.info).toHaveBeenCalledWith('Exported 2 tools and 13 holders to Dropbox');
    expect(sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(sendHttpRequest).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  test('[M76] [R304] export failure logs "Cannot export tools to Dropbox: <reason>"', async () => {
    upload.mockRejectedValue(new Error('insufficient_space'));
    exportBtn.click();
    tap('Export');
    await flush();
    expect(messages.error).toHaveBeenCalledWith('Cannot export tools to Dropbox: insufficient_space');
    expect(exportBtn.disabled).toBe(false);
  });

  test('[R304] [R307] shared busy state: both disabled during an export, only Export pulses', async () => {
    let finish!: (n: {tools: number; holders: number}) => void;
    upload.mockReturnValue(new Promise<{tools: number; holders: number}>(r => finish = r));
    exportBtn.click();
    tap('Export');
    expect(exportBtn.disabled).toBe(true);
    expect(importBtn.disabled).toBe(true);
    expect(exportBtn.title).toBe('Exporting\u2026');
    expect(exportBtn.className).toMatch(/toolsExportBusy/);
    expect(importBtn.className).not.toMatch(/toolsExportBusy/);
    await importToolTable();
    expect(fetchDoc).not.toHaveBeenCalled();
    finish({tools: 2, holders: 13});
    await flush();
    expect(exportBtn.disabled).toBe(false);
    expect(importBtn.disabled).toBe(false);
    expect(exportBtn.className).not.toMatch(/toolsExportBusy/);
  });

  test('[R307] shared busy state: both disabled during the import download, only Import pulses', async () => {
    let finish!: (d: unknown) => void;
    fetchDoc.mockReturnValue(new Promise(r => finish = r));
    importBtn.click();
    expect(importBtn.disabled).toBe(true);
    expect(exportBtn.disabled).toBe(true);
    expect(importBtn.title).toBe('Importing\u2026');
    expect(importBtn.className).toMatch(/toolsExportBusy/);
    expect(exportBtn.className).not.toMatch(/toolsExportBusy/);
    finish(importDoc);
    await flush();
    expect(importBtn.disabled).toBe(false);
    tap('Cancel');
  });

  test('[E296] [R307] Import downloads first, then asks (danger); Cancel changes nothing', async () => {
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    expect(fetchDoc).toHaveBeenCalledWith(dropbox);
    expect(document.body.textContent).toContain('Import 2 tools and 1 holder from Dropbox? This replaces T1\u2013T15, merges the holders into '
        + 'the library and marks every tool length unmeasured \u2014 measure the reference tool, then each tool, before running.');
    expect(findButton('Import')!.className).toMatch(/danger/i);
    tap('Cancel');
    expect(dialogOpen()).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  test('[E296] [R307] [M77] confirming Import replaces the table with remeasure and merges holders', async () => {
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    tap('Import');
    await flush();
    expect(replace).toHaveBeenCalledWith(importDoc.tools, {holders: importDoc.holders, remeasure: true});
    expect(messages.info).toHaveBeenCalledWith('Imported 2 tools and 1 holder from Dropbox \u2014 measure all tools before running');
    expect(markToolTableExported).toHaveBeenCalled();  // [R316] a successful import clears the reminder
  });

  test('[E308] [R315] [M77] on the simulator the dialog names the simulator and Import restores lengths', async () => {
    simulator.mockReturnValue(true);
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    expect(dialogText()).toContain('Import 2 tools and 1 holder from Dropbox into the simulator? This replaces T1\u2013T15 '
        + 'including their Z offsets and merges the holders into the library.');
    expect(dialogText()).not.toContain('marks every tool length unmeasured');
    tap('Import');
    await flush();
    expect(replace).toHaveBeenCalledWith(importDoc.tools, {holders: importDoc.holders, remeasure: true,
      lengths: {slots: importDoc.lengths, referenceZ: -50}});
    expect(messages.info).toHaveBeenCalledWith('Imported 2 tools and 1 holder from Dropbox into the simulator, including Z offsets');
    expect(markToolTableExported).toHaveBeenCalled();
  });

  test('[E309] [R315] [R307] on a real controller the danger dialog is unchanged and no lengths are passed', async () => {
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    expect(dialogText()).toContain('marks every tool length unmeasured');
    expect(dialogText()).not.toContain('into the simulator');
    tap('Import');
    await flush();
    expect(replace.mock.calls[0][1]).not.toHaveProperty('lengths');
  });

  test('[R315] [M77] losing the simulator before Import is tapped changes nothing', async () => {
    simulator.mockReturnValue(true);
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    simulator.mockReturnValue(false);
    tap('Import');
    await flush();
    expect(replace).not.toHaveBeenCalled();
    expect(messages.error).toHaveBeenCalledWith('Cannot import tools from Dropbox: Not connected to the simulator.');
  });

  test('[E310] [R316] [U95] dot badge and tooltip suffix while changes are not exported; cleared after export', async () => {
    expect(exportBtn.className).not.toMatch(/toolsExportPending/);
    pending.mockReturnValue(true);
    toolTableChannel.sendEvent();  // e.g. a tool was measured or its geometry edited
    expect(exportBtn.className).toMatch(/toolsExportPending/);
    expect(exportBtn.title).toBe('Export tool table to Dropbox \u2014 changes not exported yet');
    expect(importBtn.className).not.toMatch(/toolsExportPending/);
    upload.mockImplementation(async () => {
      pending.mockReturnValue(false);  // exportToolsToDropbox records the uploaded document
      return {tools: 2, holders: 13};
    });
    exportBtn.click();
    tap('Export');
    await flush();
    expect(exportBtn.className).not.toMatch(/toolsExportPending/);
    expect(exportBtn.title).toBe('Export tool table to Dropbox');
  });

  test('[R316] no badge while Dropbox is not connected', () => {
    pending.mockReturnValue(true);
    connected.mockReturnValue(false);
    toolTableChannel.sendEvent();
    expect(exportBtn.className).not.toMatch(/toolsExportPending/);
  });

  test('[R307] [M77] locking before Import is tapped drops the import', async () => {
    fetchDoc.mockResolvedValue(importDoc);
    await importToolTable();
    locked.mockReturnValue(true);
    tap('Import');
    await flush();
    expect(replace).not.toHaveBeenCalled();
  });

  test('[E296] [R307] [M77] invalid or missing file logs the reason and asks nothing', async () => {
    fetchDoc.mockRejectedValueOnce(new Error('Invalid tools.json: not JSON'));
    await importToolTable();
    expect(messages.error).toHaveBeenCalledWith('Invalid tools.json: not JSON');
    fetchDoc.mockRejectedValueOnce(new Error('No tools.json in Dropbox \u2014 export first'));
    await importToolTable();
    expect(messages.error).toHaveBeenCalledWith('No tools.json in Dropbox \u2014 export first');
    fetchDoc.mockRejectedValueOnce(new DropboxError('too_many_requests', 429));
    await importToolTable();
    expect(messages.error).toHaveBeenCalledWith('Cannot import tools from Dropbox: too_many_requests');
    expect(dialogOpen()).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  test('[R307] [M77] a table that is not ready logs "Cannot import tools from Dropbox: …"', async () => {
    fetchDoc.mockResolvedValue(importDoc);
    replace.mockResolvedValue(false);
    await importToolTable();
    tap('Import');
    await flush();
    expect(messages.error).toHaveBeenCalledWith('Cannot import tools from Dropbox: Tool table is not ready.');
    expect(messages.info).not.toHaveBeenCalled();
  });
});
