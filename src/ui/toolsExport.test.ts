jest.mock('../http/http', () => ({
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.reject('404')),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../fs/dropboxdialog', () => ({
  dropbox: {connected: jest.fn(() => false), overwriteFile: jest.fn()},
}));
jest.mock('./toolAccess', () => ({toolEditingLocked: jest.fn(() => false), toolsLive: jest.fn(() => true)}));
jest.mock('../messages/messages', () => ({messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()}}));
jest.mock('../fs/toolDropbox', () => ({exportToolsToDropbox: jest.fn()}));

import {dropbox} from '../fs/dropboxdialog';
import {exportToolsToDropbox} from '../fs/toolDropbox';
import {messages} from '../messages/messages';
import {sendCommandAndGetStatus, sendHttpRequest, writeFile} from '../http/http';
import {toolEditingLocked} from './toolAccess';
import {exportToolTable, toolsExportButton} from './toolsExport';
import {toolTableChannel} from '../events/eventbus';

const connected = dropbox.connected as jest.Mock;
const locked = toolEditingLocked as jest.Mock;
const upload = exportToolsToDropbox as jest.Mock;

describe('Tools top-bar Export button (toolsExport.ts)', () => {
  let btn: HTMLButtonElement;
  beforeEach(() => {
    jest.clearAllMocks();
    connected.mockReturnValue(true);
    locked.mockReturnValue(false);
    btn = toolsExportButton();
    document.body.replaceChildren(btn);
  });

  test('[U95] [R303] labelled Export button with upload icon', () => {
    expect(btn.id).toBe('tools-export-btn');
    expect(btn.textContent).toContain('Export');
    expect(btn.querySelector('svg')).not.toBeNull();
    expect(btn.disabled).toBe(false);
    expect(btn.title).toBe('Export tool table to Dropbox');
  });

  test('[E289] [R303] disabled with "Connect Dropbox in Preferences" while Dropbox is not connected', async () => {
    connected.mockReturnValue(false);
    toolTableChannel.sendEvent();
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('Connect Dropbox in Preferences');
    await exportToolTable();
    expect(upload).not.toHaveBeenCalled();
  });

  test('[E289] [R303] [R61.1] disabled while tool editing is locked (ProgramLocked)', async () => {
    locked.mockReturnValue(true);
    toolTableChannel.sendEvent();
    expect(btn.disabled).toBe(true);
    await exportToolTable();
    expect(upload).not.toHaveBeenCalled();
  });

  test('[R303] disabled and pulsing while the upload runs; a second tap is ignored', async () => {
    let finish!: (n: number) => void;
    upload.mockReturnValue(new Promise<number>(r => finish = r));
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('Exporting\u2026');
    expect(btn.className).toMatch(/toolsExportBusy/);
    await exportToolTable();
    expect(upload).toHaveBeenCalledTimes(1);
    finish(2);
    await new Promise(r => setTimeout(r, 0));
    expect(btn.disabled).toBe(false);
    expect(btn.className).not.toMatch(/toolsExportBusy/);
  });

  test('[E289] [M76] [R303] success logs "Exported <n> tools to Dropbox" and writes nothing to the controller', async () => {
    upload.mockResolvedValue(2);
    await exportToolTable();
    expect(upload).toHaveBeenCalledWith(dropbox);
    expect(messages.info).toHaveBeenCalledWith('Exported 2 tools to Dropbox');
    upload.mockResolvedValue(1);
    await exportToolTable();
    expect(messages.info).toHaveBeenCalledWith('Exported 1 tool to Dropbox');
    expect(sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(sendHttpRequest).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  test('[M76] [R303] failure logs "Cannot export tools to Dropbox: <reason>" as an error', async () => {
    upload.mockRejectedValue(new Error('insufficient_space'));
    await exportToolTable();
    expect(messages.error).toHaveBeenCalledWith('Cannot export tools to Dropbox: insufficient_space');
    expect(messages.info).not.toHaveBeenCalled();
    expect(btn.disabled).toBe(false);
  });
});
