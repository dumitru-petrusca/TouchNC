jest.mock('./dropbox', () => ({
  ...jest.requireActual('./dropbox'),
  createPkcePair: jest.fn(async () => ({verifier: 'VERIFIER', challenge: 'CHALLENGE'})),
}));

import {connectDropbox, dropbox, DropboxDialog} from './dropboxdialog';
import {pickDropboxFolder} from './dropboxJob';
import {dropboxAccountRow} from './dropboxAccount';
import {DropboxClient, DropboxEntry} from './dropbox';
import {preferences} from '../config/preferences';
import {messages} from '../messages/messages';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function fakeClient(folders: Record<string, DropboxEntry[] | Error>, connected = true) {
  let isConnected = connected;
  const client = {
    connected: jest.fn(() => isConnected),
    listFolder: jest.fn(async (p: string) => {
      const r = folders[p];
      if (r instanceof Error) throw r;
      if (!r) throw new Error('path/not_found/');
      return r;
    }),
    connect: jest.fn(async () => {
      isConnected = true;
    }),
    disconnect: jest.fn(async () => {
      isConnected = false;
    }),
  };
  return client as typeof client & DropboxClient;
}

const file = (name: string, dir = '', size = 10): DropboxEntry => ({name, path: `${dir}/${name}`, isDir: false, size, rev: `rev-${name}`});
const folder = (name: string, dir = ''): DropboxEntry => ({name, path: `${dir}/${name}`, isDir: true, size: 0});
const rows = () => [...document.querySelectorAll('#dropbox-files > div')].map(r => r.textContent);
const shown = (id: string) => (document.getElementById(id) as HTMLElement).style.display != 'none';

beforeEach(() => {
  document.body.innerHTML = '';
  jest.spyOn(preferences, 'dropboxAppKey').mockReturnValue('appkey123');
  messages.clear();
});

afterEach(() => jest.restoreAllMocks());

describe('Dropbox dialog (dropboxdialog.ts)', () => {
  test('[R175] [U82] lists folders and STEP files from the API root (the app folder), never goes above it, and picks a file', async () => {
    const client = fakeClient({
      '': [file('notes.txt'), file('b.STP'), folder('Jobs'), file('a10.step'), file('a9.step')],
      '/Jobs': [file('job.step', '/Jobs')],
    });
    const picked: DropboxEntry[] = [];
    new DropboxDialog(e => picked.push(e), client);
    await flush();
    expect(client.listFolder).toHaveBeenCalledWith('');
    expect(document.getElementById('dropbox-path')!.textContent).toBe('/');
    expect(rows()).toEqual(['JobsFolder', 'a9.step10', 'a10.step10', 'b.STP10']);
    expect(document.getElementById('dropbox-count')!.textContent).toBe('4 items');
    expect((document.getElementById('dropbox-up') as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById('dropbox-connect')).toBeNull();  // sign-in lives in Preferences ([U83])

    (document.querySelector('#dropbox-files > div > div') as HTMLElement).click();  // Jobs
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('/Jobs');
    expect(document.getElementById('dropbox-path')!.textContent).toBe('/\u203aJobs');
    expect((document.getElementById('dropbox-up') as HTMLButtonElement).disabled).toBe(false);
    (document.getElementById('dropbox-up') as HTMLButtonElement).click();
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('');

    const b = [...document.querySelectorAll('#dropbox-files > div > div')].find(e => e.textContent!.startsWith('b.STP')) as HTMLElement;
    b.click();
    expect(picked).toEqual([file('b.STP')]);
    expect(document.getElementById('dropbox-dialog')).toBeNull();
  });

  test('[E224] [R267] [U82] Move shows only folders and confirms the current folder explicitly, including root', async () => {
    jest.spyOn(dropbox, 'connected').mockReturnValue(true);
    jest.spyOn(dropbox, 'listFolder').mockImplementation(async path => path ? [] : [file('a.step'), folder('CAM')]);
    const move = () => document.querySelector<HTMLButtonElement>('#dropbox-move-here')!;
    const picked = pickDropboxFolder();
    expect(move().disabled).toBe(true);
    await flush();
    expect(rows()).toEqual(['CAMFolder']);
    document.querySelector<HTMLElement>('#dropbox-files > div > div')!.click();
    expect(move().disabled).toBe(true);
    await flush();
    expect(move().textContent).toBe('Move here');
    expect(document.getElementById('dropbox-close')!.textContent).toBe('Cancel');
    move().click();
    expect(await picked).toBe('/CAM');
    expect(document.getElementById('dropbox-dialog')).toBeNull();

    const root = pickDropboxFolder();
    await flush();
    move().click();
    expect(await root).toBe('');
  });

  test('[R267] [U82] failed listings and disconnection disable Move; dismissal is not a root selection', async () => {
    const connected = jest.spyOn(dropbox, 'connected').mockReturnValue(true);
    jest.spyOn(dropbox, 'listFolder').mockRejectedValue(new Error('offline'));
    const failed = pickDropboxFolder();
    await flush();
    expect(document.querySelector<HTMLButtonElement>('#dropbox-move-here')!.disabled).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(await failed).toBeUndefined();
    connected.mockReturnValue(false);
    const offline = pickDropboxFolder();
    expect(document.querySelector<HTMLButtonElement>('#dropbox-move-here')!.disabled).toBe(true);
    document.getElementById('dropbox-close')!.click();
    expect(await offline).toBeUndefined();
  });

  test('[R175] a listing error says so', async () => {
    new DropboxDialog(() => undefined, fakeClient({}));
    await flush();
    expect(document.getElementById('dropbox-files')!.textContent).toBe('Folder / not found in Dropbox');
  });

  test('[R174] [R175] [U83] [M25] not connected: the dialog points to Preferences; the Dropbox pane\'s Account row connects (authorize page + pasted code) and disconnects', async () => {
    const client = fakeClient({'': [file('a.step')]}, false);
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const info = jest.spyOn(messages, 'info');
    new DropboxDialog(() => undefined, client);
    expect(document.getElementById('dropbox-files')!.textContent).toBe('Dropbox is not connected. Connect it in Preferences \u2192 Dropbox.');
    expect(client.listFolder).not.toHaveBeenCalled();
    expect(document.getElementById('dropbox-connect')).toBeNull();  // no sign-in in the open dialog
    expect(document.getElementById('dropbox-disconnect')).toBeNull();
    document.body.innerHTML = '';

    const row = dropboxAccountRow(client);
    document.body.appendChild(row);
    expect(shown('dropbox-connect')).toBe(true);
    expect(shown('dropbox-disconnect')).toBe(false);

    (document.getElementById('dropbox-connect') as HTMLButtonElement).click();
    await flush();
    expect(open).toHaveBeenCalledWith(expect.stringContaining('https://www.dropbox.com/oauth2/authorize?client_id=appkey123&'), '_blank', 'noopener');
    expect(open.mock.calls[0][0]).toContain('code_challenge=CHALLENGE');
    (document.getElementById('input-text') as HTMLInputElement).value = ' CODE ';
    [...document.querySelectorAll('button')].find(b => b.textContent == 'Ok')!.click();
    await flush();
    expect(client.connect).toHaveBeenCalledWith('CODE', 'VERIFIER');
    expect(info).toHaveBeenCalledWith('Dropbox connected');
    await flush();
    expect(shown('dropbox-connect')).toBe(false);

    (document.getElementById('dropbox-disconnect') as HTMLButtonElement).click();
    await flush();
    expect(client.disconnect).toHaveBeenCalled();
    expect(shown('dropbox-connect')).toBe(true);

    // connected: the open dialog lists the app folder
    document.body.innerHTML = '';
    await client.connect('x', 'y');
    new DropboxDialog(() => undefined, client);
    await flush();
    expect(rows()).toEqual(['a.step10']);
  });

  test('[R174] [M25] without an app key Connect asks for it in Preferences; a rejected code is reported', async () => {
    const warn = jest.spyOn(messages, 'warning');
    const error = jest.spyOn(messages, 'error');
    (preferences.dropboxAppKey as jest.Mock).mockReturnValue('');
    const client = fakeClient({}, false);
    expect(await connectDropbox(client)).toBe(false);
    expect(warn).toHaveBeenCalledWith('Set the Dropbox App Key in Preferences first');

    (preferences.dropboxAppKey as jest.Mock).mockReturnValue('appkey123');
    jest.spyOn(window, 'open').mockReturnValue(null);
    client.connect.mockRejectedValueOnce(new Error('Dropbox sign-in failed (invalid_grant)'));
    const p = connectDropbox(client);
    await flush();
    (document.getElementById('input-text') as HTMLInputElement).value = 'bad';
    [...document.querySelectorAll('button')].find(b => b.textContent == 'Ok')!.click();
    expect(await p).toBe(false);
    expect(error).toHaveBeenCalledWith('Cannot connect Dropbox: Dropbox sign-in failed (invalid_grant)');
  });
});
