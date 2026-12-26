/**
 * Dropbox API v2 client ([R174]–[R177], [C8]) with plain `fetch`: OAuth 2 PKCE without a redirect
 * URI (works from Electron and from `http://<esp32-ip>`), list_folder, get_metadata, download and
 * rev-checked upload and deletion. The refresh token is kept in the preferences; access tokens
 * live only in memory and are refreshed on demand (and once more after a 401).
 */

export const DROPBOX_AUTHORIZE_URL = 'https://www.dropbox.com/oauth2/authorize';
export const DROPBOX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
export const DROPBOX_API_URL = 'https://api.dropboxapi.com/2';
export const DROPBOX_CONTENT_URL = 'https://content.dropboxapi.com/2';

/** Where the client reads the app key and refresh token from and stores a new refresh token. */
export interface DropboxConfig {
  appKey(): string
  refreshToken(): string
  setRefreshToken(token: string): Promise<unknown>
}

export interface DropboxEntry {
  name: string
  /** The path as shown by Dropbox (`path_display`). */
  path: string
  isDir: boolean
  size: number
  rev?: string
}

export interface DropboxDownload {
  bytes: Uint8Array
  path: string
  name: string
  rev: string
}

export interface DropboxUploadResult {
  path: string
  name: string
  rev: string
  /** The rev did not match: Dropbox saved the bytes under another name (`autorename`). */
  conflict: boolean
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export class DropboxError extends Error {
  readonly status: number

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'DropboxError';
    this.status = status;
  }
}

/** Not connected, or the refresh token was revoked: the user has to connect again. */
export class DropboxAuthError extends DropboxError {
  constructor(message: string, status = 401) {
    super(message, status);
    this.name = 'DropboxAuthError';
  }
}

// ---- PKCE ([R174])

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 in plain TS: `crypto.subtle` is missing on plain-HTTP pages (the ESP32). */
export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  h.forEach((v, i) => ov.setUint32(i * 4, v));
  return out;
}

export function base64Url(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The S256 code challenge of a verifier (`crypto.subtle` when the page is a secure context). */
export async function codeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const subtle = typeof crypto != 'undefined' ? crypto.subtle : undefined;
  if (subtle?.digest) {
    try {
      return base64Url(new Uint8Array(await subtle.digest('SHA-256', data)));
    } catch {
      // fall back below
    }
  }
  return base64Url(sha256(data));
}

/** A fresh PKCE pair: a 43–128 character verifier (64 random bytes) and its S256 challenge. */
export async function createPkcePair(): Promise<{ verifier: string, challenge: string }> {
  const random = new Uint8Array(64);
  crypto.getRandomValues(random);
  const verifier = base64Url(random);
  return {verifier, challenge: await codeChallenge(verifier)};
}

/** The page where the user allows TouchNC and gets the code to paste (no redirect URI). */
export function authorizeUrl(appKey: string, challenge: string): string {
  const q = new URLSearchParams({
    client_id: appKey,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    token_access_type: 'offline',
  });
  return `${DROPBOX_AUTHORIZE_URL}?${q.toString()}`;
}

// ---- Paths

/** A Dropbox folder path: leading `/`, no trailing `/`; the root is `""` ([R174]). */
export function normalizeDropboxFolder(p: string): string {
  const parts = (p ?? '').trim().replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? `/${parts.join('/')}` : '';
}

export const dropboxBaseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export const isStepName = (name: string) => /\.(step|stp)$/i.test(name);

/** JSON safe for an HTTP header: every non-ASCII character escaped as `\uXXXX` ([C8]). */
export function headerJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function toEntry(m: any): DropboxEntry {
  const isDir = m['.tag'] == 'folder';
  return {
    name: String(m.name ?? ''),
    path: String(m.path_display ?? m.path_lower ?? ''),
    isDir,
    size: isDir ? 0 : Number(m.size ?? 0),
    ...(m.rev ? {rev: String(m.rev)} : {}),
  };
}

async function errorText(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    // no body
  }
  try {
    const js = JSON.parse(text);
    const s = js?.error_summary ?? js?.error_description ?? js?.error?.['.tag'] ?? js?.error;
    if (typeof s == 'string' && s) return s;
  } catch {
    // not JSON
  }
  return text.trim() || `HTTP ${res.status}`;
}

// ---- Client

export class DropboxClient {
  private readonly config: DropboxConfig
  private readonly fetchFn: FetchFn
  private readonly now: () => number
  private accessToken?: string
  private expiresAt = 0
  private refreshing?: Promise<string>

  constructor(config: DropboxConfig, fetchFn?: FetchFn, now: () => number = () => Date.now()) {
    this.config = config;
    this.fetchFn = fetchFn ?? ((input, init) => fetch(input, init));
    this.now = now;
  }

  /** Whether an app key and a refresh token are set. */
  connected(): boolean {
    return !!this.config.appKey().trim() && !!this.config.refreshToken().trim();
  }

  /** Exchanges the pasted code for tokens and stores the refresh token ([R174]). */
  async connect(code: string, verifier: string): Promise<void> {
    const appKey = this.config.appKey().trim();
    if (!appKey) throw new DropboxAuthError('Set the Dropbox App Key in Preferences first', 0);
    const js = await this.tokenRequest({
      code: code.trim(),
      grant_type: 'authorization_code',
      code_verifier: verifier,
      client_id: appKey,
    });
    if (typeof js.refresh_token != 'string' || !js.refresh_token) {
      throw new DropboxAuthError('Dropbox returned no refresh token', 0);
    }
    this.setAccess(js);
    await this.config.setRefreshToken(js.refresh_token);
  }

  /** Forgets the tokens ([R174]). */
  async disconnect(): Promise<void> {
    this.accessToken = undefined;
    this.expiresAt = 0;
    await this.config.setRefreshToken('');
  }

  /** Folders and files of one folder, following `list_folder/continue` ([R175]). */
  async listFolder(path: string): Promise<DropboxEntry[]> {
    let js = await this.rpc('files/list_folder', {path: normalizeDropboxFolder(path), recursive: false, include_deleted: false});
    const entries: DropboxEntry[] = [];
    for (;;) {
      for (const m of js.entries ?? []) {
        if (m['.tag'] == 'file' || m['.tag'] == 'folder') entries.push(toEntry(m));
      }
      if (!js.has_more) break;
      js = await this.rpc('files/list_folder/continue', {cursor: js.cursor});
    }
    return entries;
  }

  /** The metadata of a file or folder; undefined when it does not exist. */
  async getMetadata(path: string, signal?: AbortSignal): Promise<DropboxEntry | undefined> {
    try {
      const js = await this.rpc('files/get_metadata', {path}, signal);
      return js['.tag'] == 'deleted' ? undefined : toEntry(js);
    } catch (e) {
      if (e instanceof DropboxError && e.status == 409 && /not_found/.test(e.message)) return undefined;
      throw e;
    }
  }

  /** Downloads a file with its rev ([R175]). */
  async download(path: string, signal?: AbortSignal): Promise<DropboxDownload> {
    const res = await this.call(`${DROPBOX_CONTENT_URL}/files/download`, () => ({
      method: 'POST',
      headers: {'Dropbox-API-Arg': headerJson({path})},
      signal,
    }));
    const meta = JSON.parse(res.headers.get('Dropbox-API-Result') ?? '{}');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const e = toEntry({...meta, '.tag': 'file'});
    return {bytes, path: e.path || path, name: e.name || dropboxBaseName(path), rev: e.rev ?? ''};
  }

  /**
   * Uploads `bytes` over `path` only when its current rev is `rev` (`mode: update`); otherwise
   * Dropbox keeps both and saves these bytes under a new name (`autorename`), reported as a
   * conflict ([R176]). Without a rev the file is added (never overwritten).
   */
  async upload(path: string, bytes: Uint8Array, rev?: string, signal?: AbortSignal): Promise<DropboxUploadResult> {
    const e = await this.write(path, bytes, {autorename: true, rev, signal});
    const savedPath = e.path || path;
    return {path: savedPath, name: e.name || dropboxBaseName(savedPath), rev: e.rev ?? '', conflict: savedPath.toLowerCase() != path.toLowerCase()};
  }

  /** Move never accepts a renamed copy, even if a competing write wins the race ([R267]). */
  async createFile(path: string, bytes: Uint8Array, allowed: () => boolean): Promise<string> {
    const saved = await this.write(path, bytes, {autorename: false, allowed});
    if (saved.path !== path || !saved.rev) throw new DropboxError(`Cannot verify Dropbox upload: ${path}`);
    return saved.rev;
  }

  /**
   * Writes `bytes` to `path`, replacing any file there (`mode: overwrite`, no autorename). Only for
   * files TouchNC owns outright, such as the tool table and holder library export ([R304]).
   */
  async overwriteFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<DropboxEntry> {
    return this.write(path, bytes, {autorename: false, overwrite: true, signal});
  }

  /** Never send an unconditional delete, including when a revision was unavailable ([R267]). */
  async deleteFile(path: string, rev: string, allowed: () => boolean): Promise<void> {
    if (!rev) throw new DropboxError(`Unknown Dropbox revision: ${path}`);
    await this.rpc('files/delete_v2', {path, parent_rev: rev}, undefined, allowed);
  }

  private async write(path: string, bytes: Uint8Array, options: {
    autorename: boolean, rev?: string, overwrite?: boolean, signal?: AbortSignal, allowed?: () => boolean
  }): Promise<DropboxEntry> {
    const {rev, autorename, overwrite, signal, allowed} = options;
    const arg = {
      path,
      mode: overwrite ? {'.tag': 'overwrite'} : rev ? {'.tag': 'update', update: rev} : {'.tag': 'add'},
      autorename,
      mute: true,
      strict_conflict: true,
    };
    const res = await this.call(`${DROPBOX_CONTENT_URL}/files/upload`, () => ({
      method: 'POST',
      headers: {'Dropbox-API-Arg': headerJson(arg), 'Content-Type': 'application/octet-stream'},
      body: bytes as BodyInit,
      signal,
    }), allowed);
    return toEntry({...(await res.json()), '.tag': 'file'});
  }

  private rpc(endpoint: string, body: unknown, signal?: AbortSignal, allowed?: () => boolean): Promise<any> {
    return this.call(`${DROPBOX_API_URL}/${endpoint}`, () => ({
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
      signal,
    }), allowed).then(res => res.json());
  }

  /** One authorized request; on a 401 the access token is refreshed and the request sent once more. */
  private async call(url: string, init: () => RequestInit, allowed?: () => boolean): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(attempt > 0);
      // A lock may have engaged during token refresh, including on retry.
      if (allowed && !allowed()) throw new DropboxError('Move no longer allowed');
      const req = init();
      const res = await this.fetchFn(url, {...req, headers: {...(req.headers as Record<string, string>), Authorization: `Bearer ${token}`}});
      if (res.ok) return res;
      if (res.status == 401 && attempt == 0) {
        this.accessToken = undefined;
        continue;
      }
      const text = await errorText(res);
      if (res.status == 401) throw new DropboxAuthError(`Dropbox refused access (${text}); connect again`);
      throw new DropboxError(text, res.status);
    }
  }

  /** A valid access token, refreshed when missing, expiring within a minute, or `force`d. */
  private async token(force: boolean): Promise<string> {
    if (!force && this.accessToken && this.now() < this.expiresAt - 60_000) return this.accessToken;
    if (!this.connected()) throw new DropboxAuthError('Dropbox is not connected', 0);
    this.refreshing ??= this.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: this.config.refreshToken().trim(),
      client_id: this.config.appKey().trim(),
    }).then(js => this.setAccess(js)).finally(() => this.refreshing = undefined);
    return this.refreshing;
  }

  private setAccess(js: any): string {
    if (typeof js.access_token != 'string' || !js.access_token) throw new DropboxAuthError('Dropbox returned no access token', 0);
    this.accessToken = js.access_token;
    this.expiresAt = this.now() + 1000 * Number(js.expires_in ?? 14400);
    return js.access_token;
  }

  private async tokenRequest(params: Record<string, string>): Promise<any> {
    const res = await this.fetchFn(DROPBOX_TOKEN_URL, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams(params).toString(),
    });
    if (!res.ok) {
      const text = await errorText(res);
      // a revoked or wrong refresh token / code: connecting again is the only fix
      if (res.status == 400 || res.status == 401) throw new DropboxAuthError(`Dropbox sign-in failed (${text})`, res.status);
      throw new DropboxError(text, res.status);
    }
    return res.json();
  }
}
