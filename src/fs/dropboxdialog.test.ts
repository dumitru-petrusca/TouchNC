jest.mock('./dropbox', () => ({
  ...jest.requireActual('./dropbox'),
  createPkcePair: jest.fn(async () => ({verifier: 'VERIFIER', challenge: 'CHALLENGE'})),
}));

import {connectDropbox, DropboxDialog} from './dropboxdialog';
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

const file = (name: string, dir = '/CAM', size = 10): DropboxEntry => ({name, path: `${dir}/${name}`, isDir: false, size, rev: `rev-${name}`});
const folder = (name: string, dir = '/CAM'): DropboxEntry => ({name, path: `${dir}/${name}`, isDir: true, size: 0});
const rows = () => [...document.querySelectorAll('#dropbox-files > div')].map(r => r.textContent);
const shown = (id: string) => (document.getElementById(id) as HTMLElement).style.display != 'none';

beforeEach(() => {
  document.body.innerHTML = '';
  jest.spyOn(preferences, 'dropboxFolder').mockReturnValue('/CAM');
  jest.spyOn(preferences, 'dropboxAppKey').mockReturnValue('appkey123');
  messages.clear();
});

afterEach(() => jest.restoreAllMocks());

describe('Dropbox dialog (dropboxdialog.ts)', () => {
  test('[R175] [U82] lists folders and STEP files of the Dropbox Folder, never goes above it, and picks a file', async () => {
    const client = fakeClient({
      '/CAM': [file('notes.txt'), file('b.STP'), folder('Jobs'), file('a10.step'), file('a9.step')],
      '/CAM/Jobs': [file('job.step', '/CAM/Jobs')],
    });
    const picked: DropboxEntry[] = [];
    new DropboxDialog(e => picked.push(e), client);
    await flush();
    expect(client.listFolder).toHaveBeenCalledWith('/CAM');
    expect(rows()).toEqual(['JobsFolder', 'a9.step10', 'a10.step10', 'b.STP10']);
    expect(document.getElementById('dropbox-count')!.textContent).toBe('4 items');
    expect((document.getElementById('dropbox-up') as HTMLButtonElement).disabled).toBe(true);
    expect(shown('dropbox-connect')).toBe(false);
    expect(shown('dropbox-disconnect')).toBe(true);

    (document.querySelector('#dropbox-files > div > div') as HTMLElement).click();  // Jobs
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('/CAM/Jobs');
    expect(document.getElementById('dropbox-path')!.textContent).toBe('/CAM\u203aJobs');
    expect((document.getElementById('dropbox-up') as HTMLButtonElement).disabled).toBe(false);
    (document.getElementById('dropbox-up') as HTMLButtonElement).click();
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('/CAM');

    const b = [...document.querySelectorAll('#dropbox-files > div > div')].find(e => e.textContent!.startsWith('b.STP')) as HTMLElement;
    b.click();
    expect(picked).toEqual([file('b.STP')]);
    expect(document.getElementById('dropbox-dialog')).toBeNull();
  });

  test('[R175] the default folder `/` is the API root (the app folder): listed as "", subfolders as /sub', async () => {
    (preferences.dropboxFolder as jest.Mock).mockReturnValue('');
    const client = fakeClient({'': [folder('Jobs', ''), file('a.step', '')], '/Jobs': [file('b.step', '/Jobs')]});
    const picked: DropboxEntry[] = [];
    new DropboxDialog(e => picked.push(e), client);
    await flush();
    expect(client.listFolder).toHaveBeenCalledWith('');
    expect(document.getElementById('dropbox-path')!.textContent).toBe('/');
    expect(rows()).toEqual(['JobsFolder', 'a.step10']);
    (document.querySelector('#dropbox-files > div > div') as HTMLElement).click();
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('/Jobs');
    expect(document.getElementById('dropbox-path')!.textContent).toBe('/\u203aJobs');
    (document.getElementById('dropbox-up') as HTMLButtonElement).click();
    await flush();
    expect(client.listFolder).toHaveBeenLastCalledWith('');
    expect((document.getElementById('dropbox-up') as HTMLButtonElement).disabled).toBe(true);
    (document.querySelectorAll('#dropbox-files > div > div')[1] as HTMLElement).click();
    expect(picked).toEqual([file('a.step', '')]);
  });

  test('[R175] a missing Dropbox Folder says so', async () => {
    new DropboxDialog(() => undefined, fakeClient({}));
    await flush();
    expect(document.getElementById('dropbox-files')!.textContent).toBe('Folder /CAM not found in Dropbox');
  });

  test('[R175] a missing folder under /Apps/ explains that / is already the app folder', async () => {
    jest.spyOn(preferences, 'dropboxFolder').mockReturnValue('/Apps/TouchNC');
    new DropboxDialog(() => undefined, fakeClient({}));
    await flush();
    expect(document.getElementById('dropbox-files')!.textContent).toContain('set Dropbox Folder in Preferences to /');
  });

  test('[R174] [R175] [M25] not connected: a message and Connect Dropbox, which opens the authorize page and exchanges the pasted code', async () => {
    const client = fakeClient({'/CAM': [file('a.step')]}, false);
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const info = jest.spyOn(messages, 'info');
    new DropboxDialog(() => undefined, client);
    expect(document.getElementById('dropbox-files')!.textContent).toBe('Dropbox is not connected. Tap Connect Dropbox to sign in.');
    expect(client.listFolder).not.toHaveBeenCalled();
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
    expect(rows()).toEqual(['a.step10']);

    (document.getElementById('dropbox-disconnect') as HTMLButtonElement).click();
    await flush();
    expect(client.disconnect).toHaveBeenCalled();
    expect(shown('dropbox-connect')).toBe(true);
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
