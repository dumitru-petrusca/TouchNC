/**
 * @jest-environment node
 */
import {
  authorizeUrl, codeChallenge, createPkcePair, DropboxAuthError, DropboxClient, DropboxConfig, headerJson,
  normalizeDropboxFolder, sha256,
} from './dropbox';

type Call = { url: string, init: RequestInit & { headers?: Record<string, string> } };

/** A fake fetch answering from a queue of handlers, recording every call. */
function fakeFetch(...answers: ((c: Call) => Response | Promise<Response>)[]) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: string, init?: RequestInit) => {
    const c = {url, init: (init ?? {}) as Call['init']};
    calls.push(c);
    const a = answers.shift();
    if (!a) throw new Error(`unexpected call ${url}`);
    return a(c);
  });
  return {fn, calls};
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json', ...headers}});
const token = (access = 'AT1', extra: Record<string, unknown> = {}) => () => json({access_token: access, expires_in: 14400, token_type: 'bearer', ...extra});

function config(refresh = 'RT', appKey = 'appkey123'): DropboxConfig & { stored: string[] } {
  const stored: string[] = [];
  let rt = refresh;
  return {
    stored,
    appKey: () => appKey,
    refreshToken: () => rt,
    setRefreshToken: async t => {
      rt = t;
      stored.push(t);
    },
  };
}

const form = (c: Call) => Object.fromEntries(new URLSearchParams(String(c.init.body)));

describe('Dropbox client (dropbox.ts)', () => {
  test('[E113] [R174] [C8] S256 code challenge of the RFC 7636 verifier, with and without crypto.subtle', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    expect(Buffer.from(sha256(new TextEncoder().encode('abc'))).toString('hex'))
        .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(Buffer.from(sha256(new Uint8Array(1000).fill(97))).toString('hex'))
        .toBe(require('crypto').createHash('sha256').update('a'.repeat(1000)).digest('hex'));
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {value: {getRandomValues: (a: Uint8Array) => a.fill(7)}, configurable: true});
    try {
      expect(await codeChallenge(verifier)).toBe(expected);  // plain-HTTP page: no crypto.subtle
      const pair = await createPkcePair();
      expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
      expect(pair.challenge).toBe(await codeChallenge(pair.verifier));
    } finally {
      if (saved) Object.defineProperty(globalThis, 'crypto', saved);
    }
    const subtle = require('crypto').webcrypto.subtle;
    Object.defineProperty(globalThis, 'crypto', {value: {subtle}, configurable: true});
    try {
      expect(await codeChallenge(verifier)).toBe(expected);
    } finally {
      if (saved) Object.defineProperty(globalThis, 'crypto', saved);
    }
  });

  test('[R174] [C8] the authorize URL has no redirect URI and asks for an offline (refresh) token', () => {
    const u = new URL(authorizeUrl('appkey123', 'CHAL'));
    expect(u.origin + u.pathname).toBe('https://www.dropbox.com/oauth2/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'appkey123', response_type: 'code', code_challenge: 'CHAL', code_challenge_method: 'S256',
      token_access_type: 'offline',
    });
  });

  test('[R174] [C8] connect exchanges the code with the verifier and stores the refresh token; disconnect clears it', async () => {
    const cfg = config('');
    const f = fakeFetch(token('AT0', {refresh_token: 'RT-new'}), () => json({entries: [], has_more: false}));
    const c = new DropboxClient(cfg, f.fn);
    expect(c.connected()).toBe(false);
    await c.connect('  the-code ', 'VERIFIER');
    expect(f.calls[0].url).toBe('https://api.dropboxapi.com/oauth2/token');
    expect(f.calls[0].init.method).toBe('POST');
    expect(f.calls[0].init.headers!['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(form(f.calls[0])).toEqual({code: 'the-code', grant_type: 'authorization_code', code_verifier: 'VERIFIER', client_id: 'appkey123'});
    expect(cfg.stored).toEqual(['RT-new']);
    expect(c.connected()).toBe(true);
    await c.listFolder('/CAM');  // the access token from the exchange is used, no refresh
    expect(f.calls[1].init.headers!.Authorization).toBe('Bearer AT0');
    await c.disconnect();
    expect(cfg.stored).toEqual(['RT-new', '']);
    expect(c.connected()).toBe(false);
    await expect(c.listFolder('/CAM')).rejects.toBeInstanceOf(DropboxAuthError);
  });

  test('[R174] [M25] a rejected code or a missing app key does not connect', async () => {
    const cfg = config('');
    const f = fakeFetch(() => json({error: 'invalid_grant', error_description: 'code doesn\'t exist or has expired'}, 400));
    const c = new DropboxClient(cfg, f.fn);
    await expect(c.connect('bad', 'V')).rejects.toThrow('Dropbox sign-in failed (code doesn\'t exist or has expired)');
    expect(cfg.stored).toEqual([]);
    await expect(new DropboxClient(config('', ''), f.fn).connect('x', 'V')).rejects.toThrow('Set the Dropbox App Key in Preferences first');
  });

  test('[R175] [C8] list_folder follows the cursor; access tokens are refreshed from the refresh token, reused until near expiry, and refreshed once after a 401', async () => {
    let now = 0;
    const f = fakeFetch(
        token('AT1', {expires_in: 3600}),
        () => json({entries: [
          {'.tag': 'folder', name: 'Old', path_display: '/CAM/Old', path_lower: '/cam/old'},
          {'.tag': 'file', name: 'Body.STEP', path_display: '/CAM/Body.STEP', rev: '015a', size: 1234},
        ], has_more: true, cursor: 'C1'}),
        () => json({entries: [{'.tag': 'deleted', name: 'gone.step'}, {'.tag': 'file', name: 'notes.txt', path_display: '/CAM/notes.txt', rev: '1', size: 3}], has_more: false}),
        () => json({entries: [], has_more: false}),
        token('AT2'),
        () => new Response('{"error": {".tag": "expired_access_token"}}', {status: 401}),
        token('AT3'),
        () => json({entries: [], has_more: false}),
    );
    const c = new DropboxClient(config(), f.fn, () => now);
    const entries = await c.listFolder('/CAM/');
    expect(form(f.calls[0])).toEqual({grant_type: 'refresh_token', refresh_token: 'RT', client_id: 'appkey123'});
    expect(f.calls[1].url).toBe('https://api.dropboxapi.com/2/files/list_folder');
    expect(f.calls[1].init.headers).toMatchObject({Authorization: 'Bearer AT1', 'Content-Type': 'application/json'});
    expect(JSON.parse(String(f.calls[1].init.body))).toEqual({path: '/CAM', recursive: false, include_deleted: false});
    expect(f.calls[2].url).toBe('https://api.dropboxapi.com/2/files/list_folder/continue');
    expect(JSON.parse(String(f.calls[2].init.body))).toEqual({cursor: 'C1'});
    expect(entries).toEqual([
      {name: 'Old', path: '/CAM/Old', isDir: true, size: 0},
      {name: 'Body.STEP', path: '/CAM/Body.STEP', isDir: false, size: 1234, rev: '015a'},
      {name: 'notes.txt', path: '/CAM/notes.txt', isDir: false, size: 3, rev: '1'},
    ]);

    now = 1000 * 3000;  // 10 min before expiry: reused
    await c.listFolder('');
    expect(f.calls[3].init.headers!.Authorization).toBe('Bearer AT1');
    expect(JSON.parse(String(f.calls[3].init.body)).path).toBe('');  // the root

    now = 1000 * 3550;  // under a minute left: refreshed first
    await c.listFolder('/CAM');
    expect(f.calls[4].url).toBe('https://api.dropboxapi.com/oauth2/token');
    expect(f.calls[5].init.headers!.Authorization).toBe('Bearer AT2');
    // the 401 refreshed once more and retried
    expect(f.calls[6].url).toBe('https://api.dropboxapi.com/oauth2/token');
    expect(f.calls[7].init.headers!.Authorization).toBe('Bearer AT3');
    expect(f.calls).toHaveLength(8);
  });

  test('[R177] [C8] a second 401 or a revoked refresh token is an auth error', async () => {
    const unauthorized = () => new Response('{"error_summary": "invalid_access_token/"}', {status: 401});
    const f = fakeFetch(token('A'), unauthorized, token('B'), unauthorized);
    await expect(new DropboxClient(config(), f.fn).listFolder('/CAM')).rejects.toThrow(DropboxAuthError);
    const g = fakeFetch(() => json({error: 'invalid_grant', error_description: 'refresh token is invalid or revoked'}, 400));
    await expect(new DropboxClient(config(), g.fn).listFolder('/CAM')).rejects.toThrow('Dropbox sign-in failed (refresh token is invalid or revoked)');
  });

  test('[R175] [C8] download sends the path in Dropbox-API-Arg (non-ASCII escaped) and returns the bytes with the rev', async () => {
    const f = fakeFetch(token(), () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: {'Dropbox-API-Result': JSON.stringify({name: 'Tête.step', path_display: '/CAM/Tête.step', rev: '0abc', size: 3})},
    }));
    const d = await new DropboxClient(config(), f.fn).download('/CAM/Tête.step');
    expect(f.calls[1].url).toBe('https://content.dropboxapi.com/2/files/download');
    expect(f.calls[1].init.method).toBe('POST');
    expect(f.calls[1].init.headers!['Dropbox-API-Arg']).toBe('{"path":"/CAM/T\\u00eate.step"}');
    expect(f.calls[1].init.headers!.Authorization).toBe('Bearer AT1');
    expect(f.calls[1].init.body).toBeUndefined();
    expect([...d.bytes]).toEqual([1, 2, 3]);
    expect(d).toMatchObject({path: '/CAM/Tête.step', name: 'Tête.step', rev: '0abc'});
    expect(headerJson({p: '\u007f\u00e9\u4e2d'})).toBe('{"p":"\\u007f\\u00e9\\u4e2d"}');
  });

  test('[R176] [C8] upload is a rev-checked update with autorename; another returned path is a conflict', async () => {
    const f = fakeFetch(
        token(),
        () => json({name: 'Body.STEP', path_display: '/CAM/Body.STEP', rev: '0002'}),
        () => json({name: 'Body (conflicted copy).STEP', path_display: '/CAM/Body (conflicted copy).STEP', rev: '0003'}),
    );
    const c = new DropboxClient(config(), f.fn);
    const bytes = new Uint8Array([9, 8, 7]);
    expect(await c.upload('/CAM/Body.STEP', bytes, '0001')).toEqual({path: '/CAM/Body.STEP', name: 'Body.STEP', rev: '0002', conflict: false});
    expect(f.calls[1].url).toBe('https://content.dropboxapi.com/2/files/upload');
    expect(f.calls[1].init.headers).toMatchObject({'Content-Type': 'application/octet-stream', Authorization: 'Bearer AT1'});
    expect(JSON.parse(f.calls[1].init.headers!['Dropbox-API-Arg'])).toEqual({
      path: '/CAM/Body.STEP', mode: {'.tag': 'update', update: '0001'}, autorename: true, mute: true, strict_conflict: true,
    });
    expect(f.calls[1].init.body).toBe(bytes);
    expect(await c.upload('/CAM/Body.STEP', bytes, '0001'))
        .toEqual({path: '/CAM/Body (conflicted copy).STEP', name: 'Body (conflicted copy).STEP', rev: '0003', conflict: true});
  });

  test('[R294] [C8] overwriteFile uploads in overwrite mode without autorename', async () => {
    const f = fakeFetch(token(), () => json({name: 'holders.json', path_display: '/TouchNC/holders.json', rev: '0009'}));
    const c = new DropboxClient(config(), f.fn);
    const bytes = new Uint8Array([1]);
    expect(await c.overwriteFile('/TouchNC/holders.json', bytes))
        .toMatchObject({path: '/TouchNC/holders.json', rev: '0009'});
    expect(f.calls[1].url).toBe('https://content.dropboxapi.com/2/files/upload');
    expect(JSON.parse(f.calls[1].init.headers!['Dropbox-API-Arg'])).toEqual({
      path: '/TouchNC/holders.json', mode: {'.tag': 'overwrite'}, autorename: false, mute: true, strict_conflict: true,
    });
    expect(f.calls[1].init.body).toBe(bytes);
  });

  test('[E224] [R267] [C8] Move creates without renaming and deletes only by revision', async () => {
    const path = '/CAM/Body.STEP';
    const f = fakeFetch(token(), () => json({path_display: path, rev: '002'}),
        () => json({error_summary: 'path/conflict/file/'}, 409), () => json({metadata: {path_display: path}}));
    const c = new DropboxClient(config(), f.fn);
    const bytes = new Uint8Array([1, 2]);
    const allowed = () => true;
    expect(await c.createFile(path, bytes, allowed)).toBe('002');
    expect(JSON.parse(f.calls[1].init.headers!['Dropbox-API-Arg'])).toEqual({
      path, mode: {'.tag': 'add'}, autorename: false, mute: true, strict_conflict: true,
    });
    await expect(c.createFile(path, bytes, allowed)).rejects.toMatchObject({status: 409});
    await expect(c.deleteFile(path, '', allowed)).rejects.toThrow();
    await c.deleteFile(path, '002', allowed);
    expect(f.calls[3].url).toBe('https://api.dropboxapi.com/2/files/delete_v2');
    expect(JSON.parse(String(f.calls[3].init.body))).toEqual({path, parent_rev: '002'});
  });

  test('[R267] [I1] [C8] Move rechecks the lock after token refresh and before each mutation', async () => {
    let allowed = true;
    const f = fakeFetch(token(), () => json({}, 401), () => {
      allowed = false;
      return json({access_token: 'new'});
    });
    const c = new DropboxClient(config(), f.fn);
    await expect(c.deleteFile('/Body.STEP', '002', () => allowed)).rejects.toThrow('no longer allowed');
    await expect(c.createFile('/Body.STEP', new Uint8Array([1]), () => allowed)).rejects.toThrow('no longer allowed');
    expect(f.calls).toHaveLength(3);
  });

  test('[R177] [C8] get_metadata: not_found is undefined; other HTTP errors are thrown with their summary', async () => {
    const f = fakeFetch(
        token(),
        () => json({name: 'Body.STEP', '.tag': 'file', path_display: '/CAM/Body.STEP', rev: '05', size: 10}),
        () => json({error_summary: 'path/not_found/..', error: {'.tag': 'path'}}, 409),
        () => json({error_summary: 'too_many_requests/'}, 429),
    );
    const c = new DropboxClient(config(), f.fn);
    expect(await c.getMetadata('/CAM/Body.STEP')).toEqual({name: 'Body.STEP', path: '/CAM/Body.STEP', isDir: false, size: 10, rev: '05'});
    expect(await c.getMetadata('/CAM/none.step')).toBeUndefined();
    await expect(c.getMetadata('/CAM/x.step')).rejects.toMatchObject({status: 429, message: 'too_many_requests/'});
  });

  test('[R175] Dropbox folder paths: leading slash, no trailing slash, root is ""', () => {
    expect(normalizeDropboxFolder('/CAM')).toBe('/CAM');
    expect(normalizeDropboxFolder(' CAM/Jobs/ ')).toBe('/CAM/Jobs');
    expect(normalizeDropboxFolder('/')).toBe('');
    expect(normalizeDropboxFolder('')).toBe('');
  });
});
