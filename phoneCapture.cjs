'use strict';
// Electron main-process receiver for holder photos taken with a phone ([R285], [C9]).
// A one-time-token HTTP server on the LAN serves one mobile upload page and accepts image uploads,
// which are handed to the renderer. It never reads or writes files and serves nothing else.
const http = require('http');
const crypto = require('crypto');
const os = require('os');

const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const PHOTO_TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
};
const NO_LAN_ERROR = 'No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.';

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

function uploadPage(token) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="color-scheme" content="dark">
<title>TouchNC · Holder photo</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#15191e;color:#e6edf3;font:17px/1.4 -apple-system,system-ui,sans-serif;
display:flex;flex-direction:column;align-items:center;gap:18px;padding:28px 20px calc(28px + env(safe-area-inset-bottom))}
h1{font-size:22px;margin:0}
p{margin:0;color:#9aa7b4;text-align:center;max-width:26em}
label{display:flex;align-items:center;justify-content:center;width:100%;max-width:420px;min-height:72px;border-radius:14px;
background:#2f74d0;color:#fff;font-size:22px;font-weight:600;cursor:pointer}
label.busy{opacity:.55;pointer-events:none}
input{display:none}
img{max-width:100%;max-height:45vh;border-radius:10px;display:none}
#status{min-height:1.4em;font-weight:600}
.ok{color:#22c55e}.err{color:#f87171}
</style></head><body>
<h1>TouchNC · Holder photo</h1>
<p>Shoot the holder from the side, filling the frame, on a plain background.</p>
<label id="take">Take photo<input id="file" type="file" accept="image/*" capture="environment"></label>
<img id="thumb" alt="">
<div id="status"></div>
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
if(r.ok){show('Sent ✓ — check TouchNC','ok');take.firstChild.nodeValue='Take another photo';}
else if(r.status===404){show('This link has expired. Tap Phone in TouchNC again.','err');}
else if(r.status===413){show('Photo too large (max 20 MB)','err');}
else if(r.status===415){show('Unsupported photo format','err');}
else{show('Upload failed ('+r.status+'). Try again.','err');}
}).catch(function(){show('Cannot reach TouchNC. Is this phone on the same Wi-Fi?','err');})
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

/**
 * One phone capture session at a time: `start()` → `{ok, url, addresses}` | `{ok: false, error}`,
 * `stop()`, `isRunning()`. `onPhoto({name, mime, bytes})` receives each accepted upload.
 */
function createPhoneCaptureService({
  onPhoto,
  networkInterfaces = () => os.networkInterfaces(),
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  maxBytes = MAX_PHOTO_BYTES,
  host = '0.0.0.0',
  port = 0,
} = {}) {
  let session = null;  // {server, token, url, addresses, timer, sockets}
  let starting = null;

  function touch() {
    if (!session) return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => void stop(), idleTimeoutMs);
    if (typeof session.timer.unref === 'function') session.timer.unref();
  }

  function tokenMatches(candidate, token) {
    const a = Buffer.from(String(candidate));
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': type, ...extra});
    res.end(body);
  }

  function handle(s, req, res) {
    const pathname = String(req.url || '').split('?')[0];
    const m = /^\/c\/([^/]+)(\/photo)?$/.exec(pathname);
    const valid = m && tokenMatches(m[1], s.token);
    if (!valid || (!m[2] && req.method !== 'GET' && req.method !== 'HEAD') || (m[2] && req.method !== 'POST')) {
      req.resume();
      send(res, 404, 'Not found');
      return;
    }
    touch();
    if (!m[2]) {
      send(res, 200, req.method === 'HEAD' ? '' : uploadPage(s.token), 'text/html; charset=utf-8', {
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
            + "img-src blob:; connect-src 'self'; form-action 'none'; base-uri 'none'",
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
    req.on('end', () => {
      if (failed) return;
      if (size === 0) {
        send(res, 400, 'Empty photo');
        return;
      }
      const buf = Buffer.concat(chunks, size);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      try {
        onPhoto?.({name: `phone-${stamp}.${ext}`, mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)});
      } catch {
        // the renderer may be gone; the upload itself succeeded
      }
      touch();
      send(res, 200, '{"ok":true}', 'application/json');
    });
  }

  async function start() {
    if (session) return {ok: true, url: session.url, addresses: session.addresses};
    if (starting) return starting;
    starting = (async () => {
      const addresses = lanAddresses(networkInterfaces());
      if (addresses.length === 0) return {ok: false, error: NO_LAN_ERROR};
      const token = crypto.randomBytes(16).toString('hex');
      const s = {token, sockets: new Set(), timer: undefined, server: undefined, url: '', addresses: []};
      const server = http.createServer((req, res) => handle(s, req, res));
      server.on('connection', socket => {
        s.sockets.add(socket);
        socket.on('close', () => s.sockets.delete(socket));
      });
      server.headersTimeout = 30_000;
      server.requestTimeout = 120_000;
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve(undefined);
          });
        });
      } catch (err) {
        return {ok: false, error: `Cannot start the phone receiver: ${err && err.message ? err.message : err}`};
      }
      const actualPort = server.address().port;
      s.server = server;
      s.url = `http://${addresses[0]}:${actualPort}/c/${token}`;
      s.addresses = addresses.map(a => `http://${a}:${actualPort}/c/${token}`);
      session = s;
      touch();
      return {ok: true, url: s.url, addresses: s.addresses};
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  async function stop() {
    const s = session;
    session = null;
    if (!s) return true;
    clearTimeout(s.timer);
    await new Promise(resolve => {
      s.server.close(() => resolve(undefined));
      for (const socket of s.sockets) socket.destroy();
    });
    return true;
  }

  return {start, stop, isRunning: () => session !== null};
}

module.exports = {createPhoneCaptureService, lanAddresses, uploadPage, MAX_PHOTO_BYTES, IDLE_TIMEOUT_MS, NO_LAN_ERROR};
