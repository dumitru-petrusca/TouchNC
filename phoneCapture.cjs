'use strict';
// Electron main-process receiver for holder photos taken with a phone ([R285], [C9]).
// A persistent-token HTTP server on the LAN serves one mobile upload page (and its Home Screen
// icon) and accepts image uploads, which are handed to the renderer. Its only file is the small
// state file holding the token, port and auto-start flag; photos never touch the disk.
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const zlib = require('zlib');
const {execFile} = require('child_process');

const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const DEFAULT_PORT = 8765;
const PHOTO_TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
};
const NO_LAN_ERROR = 'No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.';
const NOT_ANSWERING = 'TouchNC did not answer — try again';

function isPrivateIPv4(a) {
  const m = /^(\d+)\.(\d+)\./.exec(a);
  if (!m) return false;
  const [b0, b1] = [Number(m[1]), Number(m[2])];
  return b0 === 10 || (b0 === 192 && b1 === 168) || (b0 === 172 && b1 >= 16 && b1 <= 31);
}

/**
 * LAN IPv4 addresses, best first: private ranges before others, Wi-Fi/Ethernet (`en0`, `Wi-Fi`,
 * `wlan*`, `eth*`) before virtual adapters (VPN, Docker, VM bridges); link-local and internal
 * addresses are skipped.
 */
function lanAddresses(interfaces) {
  const found = [];
  let order = 0;
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const info of list || []) {
      const v4 = info && (info.family === 'IPv4' || info.family === 4);
      if (!v4 || info.internal || typeof info.address !== 'string' || info.address.startsWith('169.254.')) continue;
      let score = isPrivateIPv4(info.address) ? 100 : 0;
      if (/^en0$|wi-?fi|wlan|^wl/i.test(name)) score += 20;
      else if (/^en\d|^eth|ethernet/i.test(name)) score += 10;
      if (/^(utun|tun|tap|ppp|ipsec|docker|br-|veth|vboxnet|vmnet|bridge|awdl|llw|zt|tailscale)/i.test(name)) score -= 50;
      if (info.address.startsWith('192.168.')) score += 2;
      found.push({address: info.address, name, score, order: order++});
    }
  }
  found.sort((a, b) => b.score - a.score || a.order - b.order);
  return found.map(f => f.address);
}

/** `<label>.local` from a host name (`Petrus-Mac`, `petrus-mac.local`, `mac.example.com`), or ''. */
function normalizeLocalName(raw) {
  const label = String(raw || '').trim().replace(/\.$/, '').replace(/\.local$/i, '').split('.')[0]
      .replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return label ? `${label}.local` : '';
}

/**
 * The Mac's Bonjour name (`scutil --get LocalHostName` + `.local`) so the link survives DHCP
 * address changes; elsewhere, or if scutil fails, `os.hostname()` normalized to `.local`.
 * '' when macOS doesn't advertise it (managed Macs with mDNSResponder
 * `NoMulticastAdvertisements = 1`): other devices can't resolve the name, so the LAN IP is used.
 */
async function resolveLocalHostName({
  platform = process.platform,
  run = (cmd, args) => new Promise((resolve, reject) => {
    execFile(cmd, args, {timeout: 3000}, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  }),
  hostname = () => os.hostname(),
} = {}) {
  if (platform === 'darwin') {
    try {
      const flag = await run('/usr/bin/defaults',
          ['read', '/Library/Preferences/com.apple.mDNSResponder', 'NoMulticastAdvertisements']);
      if (String(flag).trim() === '1') return '';
    } catch {
      // key absent: Bonjour advertisements are on
    }
    try {
      const name = normalizeLocalName(await run('/usr/sbin/scutil', ['--get', 'LocalHostName']));
      if (name) return name;
    } catch {
      // fall back to the host name
    }
  }
  try {
    return normalizeLocalName(hostname());
  } catch {
    return '';
  }
}

// ---- Home Screen icon: a 180×180 PNG drawn in code (holder silhouette on the accent colour)

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makeIconPng(size = 180) {
  const s = v => v * size / 180;
  const inShape = (x, y) => {
    if (y >= s(36) && y < s(58) && x >= s(46) && x < s(134)) return true;           // flange
    if (y >= s(58) && y < s(108)) {                                                 // taper
      const half = s(32) - (y - s(58)) * (s(12) / s(50));
      return Math.abs(x - s(90)) < half;
    }
    if (y >= s(108) && y < s(130) && x >= s(64) && x < s(116)) return true;          // nut
    return y >= s(130) && y < s(158) && x >= s(83) && x < s(97);                     // tool
  };
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = inShape(x + 0.5, y + 0.5) ? [255, 255, 255] : [0x2f, 0x74, 0xd0];
      raw.set([r, g, b], row + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

let iconPng = null;
const ICON_PNG = () => (iconPng ??= makeIconPng());

function uploadPage(token) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="apple-mobile-web-app-title" content="TouchNC Holders">
<meta name="color-scheme" content="dark">
<link rel="apple-touch-icon" href="/c/${token}/icon.png">
<title>TouchNC · Holder photo</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#15191e;color:#e6edf3;font:17px/1.4 -apple-system,system-ui,sans-serif;
display:flex;flex-direction:column;align-items:center;gap:18px;padding:28px 20px calc(28px + env(safe-area-inset-bottom))}
h1{font-size:22px;margin:0}
p{margin:0;color:#9aa7b4;text-align:center;max-width:26em}
.tip{font-size:14px}
label{display:flex;align-items:center;justify-content:center;width:100%;max-width:420px;min-height:72px;border-radius:14px;
background:#2f74d0;color:#fff;font-size:22px;font-weight:600;cursor:pointer}
label.busy{opacity:.55;pointer-events:none}
input{display:none}
img{max-width:100%;max-height:45vh;border-radius:10px;display:none}
#status{min-height:1.4em;font-weight:600;text-align:center}
.ok{color:#22c55e}.err{color:#f87171}
</style></head><body>
<h1>TouchNC · Holder photo</h1>
<p>Shoot the holder from the side, filling the frame, on a plain background.</p>
<label id="take">Take photo<input id="file" type="file" accept="image/*" capture="environment"></label>
<img id="thumb" alt="">
<div id="status"></div>
<p class="tip">Tip: Share → Add to Home Screen</p>
<script>
(function(){
var file=document.getElementById('file'),take=document.getElementById('take'),
thumb=document.getElementById('thumb'),status=document.getElementById('status');
var types={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',heic:'image/heic',heif:'image/heif'};
function show(text,cls){status.textContent=text;status.className=cls||'';}
file.onchange=function(){
var f=file.files&&file.files[0];file.value='';if(!f)return;
if(thumb.src)URL.revokeObjectURL(thumb.src);
thumb.src=URL.createObjectURL(f);thumb.style.display='block';
if(f.size>${MAX_PHOTO_BYTES}){show('Photo too large (max 20 MB)','err');return;}
var ext=(f.name.split('.').pop()||'').toLowerCase();
var type=f.type||types[ext]||'image/jpeg';
take.classList.add('busy');show('Sending…');
fetch(location.pathname.replace(/\\/$/,'')+'/photo',{method:'POST',headers:{'Content-Type':type},body:f})
.then(function(r){
if(r.ok){show('Sent ✓ — check TouchNC','ok');take.firstChild.nodeValue='Take another photo';return;}
if(r.status===404){show('This link is no longer valid. Scan the new QR code in TouchNC.','err');return;}
if(r.status===413){show('Photo too large (max 20 MB)','err');return;}
if(r.status===415){show('Unsupported photo format','err');return;}
return r.text().then(function(t){show(t&&t.length<200?t:'Upload failed ('+r.status+'). Try again.','err');});
}).catch(function(){show('Cannot reach TouchNC. Is it running, and this phone on the same Wi-Fi?','err');})
.then(function(){take.classList.remove('busy');});
};
})();
</script>
</body></html>`;
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

const newToken = () => crypto.randomBytes(16).toString('hex');
const validPort = p => Number.isInteger(p) && p >= 1024 && p <= 65535;

/**
 * The persistent phone receiver ([C9]). State `{token, port, enabled}` lives in `statePath`
 * (written atomically; in memory when omitted).
 * - `start()` → `{ok, url, addresses}` | `{ok: false, error}`: listens (if not yet) and sets the
 *   auto-start flag.
 * - `autoStart()`: listens only if the flag is set (no LAN check: Wi-Fi may come later).
 * - `rotate()`: a new token (the old URL answers 404).
 * - `stop()` (`Off`): closes the server and clears the flag; `shutdown()` only closes it (quit).
 * `onPhoto({name, mime, bytes})` decides on each upload: `{ok: true}` or
 * `{ok: false, status?, reason}` (default status 409).
 */
function createPhoneCaptureService({
  onPhoto,
  statePath,
  networkInterfaces = () => os.networkInterfaces(),
  localHostName = () => resolveLocalHostName(),
  maxBytes = MAX_PHOTO_BYTES,
  host = '0.0.0.0',
  defaultPort = DEFAULT_PORT,
} = {}) {
  let state = null;      // {token, port, enabled}
  let server = null;
  let listening = null;  // pending listen promise
  const sockets = new Set();

  async function loadState() {
    if (state) return state;
    let saved = {};
    if (statePath) {
      try {
        saved = JSON.parse(await fsp.readFile(statePath, 'utf8')) || {};
      } catch {
        saved = {};
      }
    }
    state = {
      token: typeof saved.token === 'string' && /^[0-9a-f]{32}$/.test(saved.token) ? saved.token : newToken(),
      port: validPort(saved.port) ? saved.port : undefined,
      enabled: saved.enabled === true,
    };
    if (state.token !== saved.token) await saveState();
    return state;
  }

  async function saveState() {
    if (!statePath || !state) return;
    const dir = path.dirname(statePath);
    const tmp = `${statePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.mkdir(dir, {recursive: true});
      await fsp.writeFile(tmp, JSON.stringify({token: state.token, port: state.port, enabled: state.enabled}), {mode: 0o600});
      await fsp.rename(tmp, statePath);
    } catch {
      await fsp.rm(tmp, {force: true}).catch(() => {});
    }
  }

  function tokenMatches(candidate) {
    const a = Buffer.from(String(candidate));
    const b = Buffer.from(state.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    if (res.headersSent) return;
    res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': type, ...extra});
    res.end(body);
  }

  function handle(req, res) {
    const pathname = String(req.url || '').split('?')[0];
    const m = /^\/c\/([^/]+)(\/photo|\/icon\.png)?$/.exec(pathname);
    const valid = m && state && tokenMatches(m[1]);
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    if (!valid || (m[2] === '/photo' ? req.method !== 'POST' : !isGet)) {
      req.resume();
      send(res, 404, 'Not found');
      return;
    }
    if (m[2] === '/icon.png') {
      send(res, 200, req.method === 'HEAD' ? '' : ICON_PNG(), 'image/png');
      return;
    }
    if (!m[2]) {
      send(res, 200, req.method === 'HEAD' ? '' : uploadPage(state.token), 'text/html; charset=utf-8', {
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
            + "img-src 'self' blob:; connect-src 'self'; form-action 'none'; base-uri 'none'",
      });
      return;
    }
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = PHOTO_TYPES[mime];
    if (!ext) {
      req.resume();
      send(res, 415, 'Unsupported photo type', undefined, {Connection: 'close'});
      return;
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      send(res, 413, 'Photo too large', undefined, {Connection: 'close'});
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        send(res, 413, 'Photo too large', undefined, {Connection: 'close'});
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      failed = true;
    });
    req.on('end', async () => {
      if (failed) return;
      if (size === 0) {
        send(res, 400, 'Empty photo');
        return;
      }
      const buf = Buffer.concat(chunks, size);
      chunks.length = 0;
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      let verdict;
      try {
        verdict = await onPhoto?.({name: `phone-${stamp}.${ext}`, mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)});
      } catch {
        verdict = {ok: false, status: 503, reason: NOT_ANSWERING};
      }
      if (verdict && verdict.ok) {
        send(res, 200, '{"ok":true}', 'application/json');
      } else {
        const status = verdict && Number.isInteger(verdict.status) ? verdict.status : 409;
        const reason = verdict && typeof verdict.reason === 'string' && verdict.reason ? verdict.reason : NOT_ANSWERING;
        send(res, status, reason);
      }
    });
  }

  function listenOn(srv, port) {
    return new Promise((resolve, reject) => {
      const onError = err => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off('error', onError);
        resolve(undefined);
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, host);
    });
  }

  /** Starts listening on the saved port (default 8765, else any free port, then saved). */
  async function ensureListening() {
    if (server) return {ok: true};
    if (listening) return listening;
    listening = (async () => {
      const srv = http.createServer(handle);
      srv.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      srv.headersTimeout = 30_000;
      srv.requestTimeout = 120_000;
      const wanted = state.port ?? defaultPort;
      try {
        await listenOn(srv, wanted);
      } catch (err) {
        if (!err || (err.code !== 'EADDRINUSE' && err.code !== 'EACCES')) {
          return {ok: false, error: `Cannot start the phone receiver: ${err && err.message ? err.message : err}`};
        }
        try {
          await listenOn(srv, 0);
        } catch (err2) {
          return {ok: false, error: `Cannot start the phone receiver: ${err2 && err2.message ? err2.message : err2}`};
        }
      }
      server = srv;
      const actual = srv.address().port;
      if (state.port !== actual) {
        state.port = actual;
        await saveState();
      }
      return {ok: true};
    })();
    try {
      return await listening;
    } finally {
      listening = null;
    }
  }

  async function links() {
    const addresses = lanAddresses(networkInterfaces());
    const port = state.port;
    const suffix = `:${port}/c/${state.token}`;
    let name = '';
    try {
      name = await localHostName();
    } catch {
      name = '';
    }
    const ipUrls = addresses.map(a => `http://${a}${suffix}`);
    return {ok: true, url: name ? `http://${name}${suffix}` : (ipUrls[0] ?? ''), addresses: ipUrls};
  }

  async function start() {
    await loadState();
    if (lanAddresses(networkInterfaces()).length === 0) return {ok: false, error: NO_LAN_ERROR};
    const res = await ensureListening();
    if (!res.ok) return res;
    if (!state.enabled) {
      state.enabled = true;
      await saveState();
    }
    return links();
  }

  async function autoStart() {
    await loadState();
    if (!state.enabled) return false;
    return (await ensureListening()).ok;
  }

  async function rotate() {
    await loadState();
    state.token = newToken();
    await saveState();
    return server ? links() : {ok: false, error: 'Cannot start the phone receiver: not running'};
  }

  async function close() {
    if (listening) await listening;
    const srv = server;
    server = null;
    if (!srv) return;
    await new Promise(resolve => {
      srv.close(() => resolve(undefined));
      for (const socket of sockets) socket.destroy();
    });
  }

  async function stop() {
    await loadState();
    await close();
    if (state.enabled) {
      state.enabled = false;
      await saveState();
    }
    return true;
  }

  async function shutdown() {
    await close();
    return true;
  }

  return {
    start, autoStart, rotate, stop, shutdown,
    isRunning: () => server !== null,
    isEnabled: () => state?.enabled === true,
  };
}

module.exports = {
  createPhoneCaptureService, lanAddresses, uploadPage, normalizeLocalName, resolveLocalHostName, makeIconPng,
  MAX_PHOTO_BYTES, DEFAULT_PORT, NO_LAN_ERROR,
};
