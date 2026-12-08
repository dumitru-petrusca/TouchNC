// Command queue, page id, server URL and file upload behaviour of http.ts.
import {
  CancelCurrentUpload,
  getPageId,
  httpCommunicationLocked,
  lockHttpCommunication,
  processCommandCompletion,
  sendCommand,
  sendCommandAndGetStatus,
  sendHttpRequest,
  serverUrl,
  setPageId,
  setServerUrl,
  writeFile,
} from './http';

interface Pending {
  url: string;
  resolve: (r: any) => void;
  reject: (e: any) => void;
}

const originalFetch = globalThis.fetch;
let pending: Pending[];
let fetchMock: jest.Mock;

/** Decoded commandText of every /command request, in the order fetched. */
const sentCommands = () => fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter(u => u.includes('/command'))
    .map(u => decodeURIComponent(/commandText=([^&]*)/.exec(u)![1]));

const ok = (text = 'ok') => ({ok: true, text: async () => text});
const flush = () => new Promise(r => setTimeout(r, 0));

/** Resolves the oldest outstanding fetch and lets the queue move on. */
async function answer(response: any = ok()) {
  pending.shift()!.resolve(response);
  await flush();
}

beforeEach(() => {
  pending = [];
  fetchMock = jest.fn((url: any) => new Promise((resolve, reject) => {
    pending.push({url: String(url), resolve, reject});
  }));
  (globalThis as any).fetch = fetchMock;
  setServerUrl('');
  setPageId('');
});

afterEach(() => {
  lockHttpCommunication();  // drop anything left in the queue
  (globalThis as any).fetch = originalFetch;
});

describe('command queue', () => {
  test('commands are sent one at a time, in order', async () => {
    const done: string[] = [];
    const a = sendCommand('G0 X1').then(() => done.push('a'));
    const b = sendCommand('G0 X2').then(() => done.push('b'));
    const c = sendCommand('G0 X3').then(() => done.push('c'));
    expect(sentCommands()).toEqual(['G0 X1']);

    await answer();
    expect(done).toEqual(['a']);
    expect(sentCommands()).toEqual(['G0 X1', 'G0 X2']);

    await answer();
    expect(sentCommands()).toEqual(['G0 X1', 'G0 X2', 'G0 X3']);
    await answer();
    await Promise.all([a, b, c]);
    expect(done).toEqual(['a', 'b', 'c']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('the 21st queued command throws and is not sent', async () => {
    const promises = [];
    for (let i = 0; i < 20; i++) {
      promises.push(sendCommand(`G0 X${i}`));
    }
    expect(() => sendCommand('G0 X20')).toThrow('Too many http requests, maximum 20 allowed.');
    expect(sentCommands()).toEqual(['G0 X0']);
    for (let i = 0; i < 20; i++) {
      await answer();
    }
    await Promise.all(promises);
    expect(sentCommands()).toHaveLength(20);
    expect(sentCommands()).not.toContain('G0 X20');
    // the queue is usable again
    const p = sendCommand('G0 X21');
    await answer();
    await p;
    expect(sentCommands()[20]).toBe('G0 X21');
  });

  test('[ESP commands are rejected synchronously', () => {
    expect(() => sendCommand('[ESP800]')).toThrow('Pass commands starting with [ESP to SendGetHttp().');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a failing command rejects and the queue continues with the next one', async () => {
    const a = sendCommand('BAD');
    const b = sendCommand('GOOD');
    const aResult = a.catch(e => `rejected: ${e}`);
    pending.shift()!.reject('network down');
    await flush();
    expect(await aResult).toBe('rejected: network down');
    expect(sentCommands()).toEqual(['BAD', 'GOOD']);
    await answer();
    await expect(b).resolves.toBeUndefined();
  });

  test('a non-OK HTTP response rejects the command and the queue continues', async () => {
    const a = sendCommand('$Bad');
    const b = sendCommand('$Good');
    const aErr = a.catch(e => e);
    await answer({ok: false, status: 500});
    const err = await aErr;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/^Response: /);
    expect(sentCommands()).toEqual(['$Bad', '$Good']);
    await answer();
    await b;
  });

  test('processCommandCompletion with an empty queue is harmless', async () => {
    expect(() => processCommandCompletion(true)).not.toThrow();
    expect(() => processCommandCompletion(false)).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    const p = sendCommand('$I');
    await answer();
    await p;
    expect(sentCommands()).toEqual(['$I']);
  });

  test('lockHttpCommunication drops queued commands; a late reply is harmless', async () => {
    sendCommand('A');
    sendCommand('B');
    lockHttpCommunication();
    await answer();  // reply for A arrives after the queue was cleared
    expect(sentCommands()).toEqual(['A']);
    const c = sendCommand('C');
    expect(sentCommands()).toEqual(['A', 'C']);
    await answer();
    await c;
  });

  test('stub helpers', () => {
    expect(httpCommunicationLocked()).toBe(false);
    expect(CancelCurrentUpload()).toBeUndefined();
  });
});

describe('sendCommandAndGetStatus', () => {
  test('requests a status report after the command completes', async () => {
    const p = sendCommandAndGetStatus('$H');
    expect(sentCommands()).toEqual(['$H']);
    await answer();
    await p;
    expect(sentCommands()).toEqual(['$H', '?']);
    await answer();
  });

  test('does not send a second ? after ? itself', async () => {
    const p = sendCommandAndGetStatus('?');
    await answer();
    await p;
    await flush();
    expect(sentCommands()).toEqual(['?']);
  });

  test('a failed command does not request status', async () => {
    const p = sendCommandAndGetStatus('$X').catch(e => e);
    pending.shift()!.reject('boom');
    expect(await p).toBe('boom');
    await flush();
    expect(sentCommands()).toEqual(['$X']);
  });
});

describe('page id', () => {
  test('setPageId/getPageId round trip', () => {
    setPageId('abc123');
    expect(getPageId()).toBe('abc123');
  });

  test('/command URLs carry the PAGEID parameter', async () => {
    setPageId('42');
    const p = sendCommand('$G');
    expect(pending[0].url).toBe(`/command?commandText=${encodeURIComponent('$G')}&PAGEID=42`);
    await answer();
    await p;
  });

  test('a bare /command gets a ? but no PAGEID', () => {
    setPageId('42');
    expect(serverUrl('/command')).toBe("/command?");
  });

  test('non-command URLs are left alone', () => {
    setPageId('42');
    expect(serverUrl('/files?path=/')).toBe("/files?path=/");
  });
});

describe('serverUrl', () => {
  afterEach(() => {
    delete (window as any).serverUrl;
  });

  test('joins a custom server URL with a single slash', () => {
    setServerUrl('http://10.0.0.1');
    expect(serverUrl('/files')).toBe('http://10.0.0.1/files');
    expect(serverUrl('files')).toBe('http://10.0.0.1/files');
    setServerUrl('http://10.0.0.1/');
    expect(serverUrl('/files')).toBe('http://10.0.0.1/files');
  });

  test('trims whitespace and returns the bare server for an empty path', () => {
    setServerUrl('  http://cnc.local/  ');
    expect(serverUrl()).toBe('http://cnc.local');
    expect(serverUrl('')).toBe('http://cnc.local');
  });

  test('falls back to window.serverUrl when no custom URL is set', () => {
    setServerUrl(undefined as any);
    (window as any).serverUrl = 'http://192.168.1.5/';
    expect(serverUrl('/upload')).toBe('http://192.168.1.5/upload');
  });

  test('a custom URL wins over window.serverUrl', () => {
    (window as any).serverUrl = 'http://window/';
    setServerUrl('http://custom');
    expect(serverUrl('/x')).toBe('http://custom/x');
  });

  test('root-relative URLs when nothing is configured', () => {
    setServerUrl(undefined as any);
    expect(serverUrl("/files")).toBe("/files");
    expect(serverUrl()).toBe('');
  });
});

describe('sendHttpRequest', () => {
  test('resolves with the response text', async () => {
    setServerUrl('http://cnc');
    const p = sendHttpRequest('/sdfiles');
    expect(pending[0].url).toBe('http://cnc/sdfiles');
    pending.shift()!.resolve(ok('[files]'));
    await expect(p).resolves.toBe('[files]');
  });

  test('rejects on a non-OK response', async () => {
    const p = sendHttpRequest('/missing');
    pending.shift()!.resolve({ok: false, status: 404});
    await expect(p).rejects.toThrow(/^Response: /);
  });
});

describe('writeFile', () => {
  test('POSTs a multipart form to /files', async () => {
    setServerUrl('http://cnc/');
    const response = ok();
    const p = writeFile('prefs.json', '{"a":1}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://cnc/files');
    expect(init.method).toBe('POST');
    const form = init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('path')).toBe('/');
    const file = form.get('myfile[]') as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('prefs.json');
    expect(file.size).toBe('{"a":1}'.length);
    pending.shift()!.resolve(response);
    await expect(p).resolves.toBe(response);
  });
});
