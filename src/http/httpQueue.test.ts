// Command queue, page id, server URL and file upload behaviour of http.ts.
import {
  dropPendingCommands,
  isRealtimeCommand,
  processCommandCompletion,
  processCommandError,
  replyTimeoutMs,
  sendCommand,
  sendCommandAndGetStatus,
  sendHttpRequest,
  serverUrl,
  setCommandObserver,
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
  // complete anything left in the queue (at most 20 lines), so no command or reply timer leaks into the next test
  for (let i = 0; i <= 20; i++) {
    processCommandCompletion(true);
  }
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

  test('[R266] a tool write that loses Idle while queued is skipped without blocking the queue', async () => {
    const first = sendCommand('$G');
    let idle = true;
    const guarded = sendCommandAndGetStatus('$T2=flat,0', () => idle).catch(e => String(e));
    const last = sendCommand('$TT');
    idle = false;
    await answer();
    await first;
    expect(await guarded).toContain('interrupted');
    expect(sentCommands()).toEqual(['$G', '$TT']);
    await answer();
    await last;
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

  test('dropPendingCommands drops queued commands; a late reply is harmless', async () => {
    sendCommand('A').catch(() => {});
    sendCommand('B').catch(() => {});
    dropPendingCommands('Disconnected');
    await answer();  // reply for A arrives after the queue was cleared
    expect(sentCommands()).toEqual(['A']);
    const c = sendCommand('C');
    expect(sentCommands()).toEqual(['A', 'C']);
    await answer();
    await c;
  });

  test('[R301] setCommandObserver observes outbound commands and observer errors never disrupt sends', async () => {
    const observed: string[] = [];
    setCommandObserver(cmd => {
      observed.push(cmd);
      if (cmd == 'BOOM') throw new Error('observer failure');
    });
    try {
      const a = sendCommand('BOOM');
      const b = sendCommand('!');
      await answer();
      await answer();
      await Promise.all([a, b]);
      expect(observed).toEqual(['BOOM', '!']);
      expect(sentCommands()).toEqual(['BOOM', '!']);
    } finally {
      setCommandObserver(undefined);
    }
  });
});

// Bug 15: with a page id the controller sends each line's ok/error to our WebSocket, and that reply,
// not the HTTP response (sent as soon as the line is queued), completes the command.
describe('replies complete line commands (bug 15)', () => {
  beforeEach(() => setPageId('7'));

  test('a line completes on its ok, not on the HTTP response, and only then is the next one sent', async () => {
    const done: string[] = [];
    const a = sendCommand('G0 X1').then(() => done.push('a'));
    sendCommand('G0 X2').then(() => done.push('b'));
    await answer();  // HTTP 200: queued on the controller, not run yet
    expect(done).toEqual([]);
    expect(sentCommands()).toEqual(['G0 X1']);

    processCommandCompletion(true);
    await a;
    expect(done).toEqual(['a']);
    expect(sentCommands()).toEqual(['G0 X1', 'G0 X2']);
    await answer();
    expect(done).toEqual(['a']);
    processCommandCompletion(true);
    await flush();
    expect(done).toEqual(['a', 'b']);
  });

  test('an error rejects the line that caused it, not the next one', async () => {
    const a = sendCommand('G0 X99999').catch(e => `a: ${e}`);
    let bResult = 'pending';
    const b = sendCommand('G0 X1').then(() => bResult = 'resolved', e => bResult = `rejected: ${e}`);
    await answer();
    processCommandError('error:15');
    expect(await a).toBe('a: error:15');
    await flush();
    expect(sentCommands()).toEqual(['G0 X99999', 'G0 X1']);
    expect(bResult).toBe('pending');  // b waits for its own reply
    await answer();
    processCommandCompletion(true);
    await b;
    expect(bResult).toBe('resolved');
  });

  test('a reply that arrives before the HTTP response completes the line once', async () => {
    const a = sendCommand('G0 X1');
    let bDone = false;
    sendCommand('G0 X2').then(() => bDone = true);
    processCommandCompletion(true);  // ok over the WebSocket first
    await a;
    expect(sentCommands()).toEqual(['G0 X1', 'G0 X2']);
    await answer();                  // the late HTTP 200 for G0 X1
    expect(bDone).toBe(false);       // ...does not complete G0 X2
  });

  test('a failed HTTP request after the reply does not touch the next line', async () => {
    const a = sendCommand('G0 X1');
    let bResult = 'pending';
    sendCommand('G0 X2').then(() => bResult = 'resolved', () => bResult = 'rejected');
    processCommandCompletion(true);
    await a;
    pending.shift()!.reject('network hiccup');  // G0 X1's request fails late
    await flush();
    expect(bResult).toBe('pending');
  });

  test('without a page id the HTTP response completes the line (the reply cannot reach us)', async () => {
    setPageId('');
    const p = sendCommand('$G');
    await answer();
    await expect(p).resolves.toBeUndefined();
  });

  test('realtime commands go out at once, even while a line waits, and complete on HTTP', async () => {
    sendCommand('$H');  // homing: no reply until it finishes
    await answer();
    const hold = sendCommand('!');
    const status = sendCommand('?');
    sendCommand('\x91');  // feed override +10%
    expect(sentCommands()).toEqual(['$H', '!', '?', '\x91']);
    await answer();
    await answer();
    await answer();
    await expect(hold).resolves.toBeUndefined();
    await expect(status).resolves.toBeUndefined();
  });

  test('a reset is sent at once and drops the queued lines, which get no reply', async () => {
    const a = sendCommand('G0 X1').catch(e => `a: ${e}`);
    const b = sendCommand('G0 X2').catch(e => `b: ${e}`);
    await answer();
    const reset = sendCommand('\x18');
    expect(await a).toBe('a: Reset');
    expect(await b).toBe('b: Reset');
    expect(sentCommands()).toEqual(['G0 X1', '\x18']);
    await answer();
    await reset;
    // a late ok is harmless and the queue works again
    processCommandCompletion(true);
    const c = sendCommand('$X');
    expect(sentCommands()).toEqual(['G0 X1', '\x18', '$X']);
    await answer();
    processCommandCompletion(true);
    await c;
  });

  test('dropPendingCommands rejects every queued line; a late error is harmless', async () => {
    const a = sendCommand('G0 X1').catch(e => e);
    const b = sendCommand('G0 X2').catch(e => e);
    dropPendingCommands('Disconnected');
    expect(await a).toBe('Disconnected');
    expect(await b).toBe('Disconnected');
    expect(() => processCommandError('error:9')).not.toThrow();
    expect(sentCommands()).toEqual(['G0 X1']);
  });

  test('a line that never gets a reply is given up after its timeout and the queue moves on', async () => {
    jest.useFakeTimers();
    try {
      const a = sendCommand('G0 X1').catch(e => e);
      sendCommand('G0 X2');
      pending.shift()!.resolve(ok());
      await Promise.resolve();
      jest.advanceTimersByTime(59_000);
      expect(sentCommands()).toEqual(['G0 X1']);
      jest.advanceTimersByTime(1_000);
      expect(await a).toBe('No reply to G0 X1');
      expect(sentCommands()).toEqual(['G0 X1', 'G0 X2']);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a reply clears the timeout', async () => {
    jest.useFakeTimers();
    try {
      const a = sendCommand('G0 X1');
      let bResult = 'pending';
      sendCommand('G0 X2').then(() => bResult = 'resolved', e => bResult = `rejected: ${e}`);
      processCommandCompletion(true);
      await a;
      jest.advanceTimersByTime(59_999);  // G0 X1's timer must not fire for G0 X2
      await Promise.resolve();
      expect(bResult).toBe('pending');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('command classification', () => {
  test('realtime commands are the single-character ones', () => {
    for (const c of ['?', '!', '~', '\x18', '\x85', '\x90', '\x91', '\x99', '\xA0']) {
      expect(isRealtimeCommand(c)).toBe(true);
    }
    for (const c of ['$H', '$X', 'G0 X1', '$J=G91 X1 F100', 'M3', '$', 'X', '']) {
      expect(isRealtimeCommand(c)).toBe(false);
    }
  });

  test('homing, probing and dwells may take minutes to reply; other lines a minute', () => {
    expect(replyTimeoutMs('$H')).toBe(330_000);
    expect(replyTimeoutMs('$HZ')).toBe(330_000);
    expect(replyTimeoutMs('G38.6 Z-50 F100 P0')).toBe(330_000);
    expect(replyTimeoutMs('g4 p30')).toBe(330_000);
    expect(replyTimeoutMs('G04 P30')).toBe(330_000);
    expect(replyTimeoutMs('G0 X1')).toBe(60_000);
    expect(replyTimeoutMs('G40')).toBe(60_000);
    expect(replyTimeoutMs('G43.1 Z2')).toBe(60_000);
    expect(replyTimeoutMs('$J=G91 F100 X1')).toBe(60_000);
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
  test('setPageId sets the PAGEID that /command requests carry', async () => {
    setPageId('abc123');
    const p = sendHttpRequest('/command?plain=' + encodeURIComponent('[ESP800]'));
    expect(fetchMock.mock.calls[0][0]).toBe(`/command?plain=${encodeURIComponent('[ESP800]')}&PAGEID=abc123`);
    await answer();
    await p;
  });

  test('/command URLs carry the PAGEID parameter', async () => {
    setPageId('42');
    const p = sendCommand('$G');
    expect(pending[0].url).toBe(`/command?commandText=${encodeURIComponent('$G')}&PAGEID=42`);
    await answer();
    processCommandCompletion(true);  // the reply arrives on our WebSocket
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

  test('rejects on a non-OK response, so a failed upload is not reported as saved (bug 41)', async () => {
    const p = writeFile('config.yaml', 'name: x');
    pending.shift()!.resolve({ok: false, status: 500, statusText: 'Internal Server Error'});
    await expect(p).rejects.toThrow('Cannot write config.yaml: 500 Internal Server Error');
  });
});
