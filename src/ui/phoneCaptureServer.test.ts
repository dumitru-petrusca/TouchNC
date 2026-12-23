/**
 * @jest-environment node
 */
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

const {
  createPhoneCaptureService, lanAddresses, normalizeLocalName, resolveLocalHostName, NO_LAN_ERROR, MAX_PHOTO_BYTES,
  DEFAULT_PORT,
} = require('../../phoneCapture.cjs');

const WIFI = {
  lo0: [{address: '127.0.0.1', family: 'IPv4', internal: true}],
  utun3: [{address: '10.8.0.2', family: 'IPv4', internal: false}],
  en0: [
    {address: 'fe80::1', family: 'IPv6', internal: false},
    {address: '192.168.1.23', family: 'IPv4', internal: false},
  ],
};

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string; raw: Buffer }

function request(port: number, method: string, path: string, body?: Buffer | null,
                 headers: Record<string, string | number> = {}, chunked = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, headers, agent: false}, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        resolve({status: res.statusCode!, headers: res.headers, body: raw.toString(), raw});
      });
    });
    req.on('error', reject);
    if (body && chunked) {
      // stream in pieces without Content-Length
      for (let i = 0; i < body.length; i += 512) req.write(body.subarray(i, i + 512));
      req.end();
    } else {
      req.end(body ?? undefined);
    }
  });
}

/** A port that was free a moment ago. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

let dir = '';
let running: any[] = [];
const statePath = () => path.join(dir, 'phone-capture.json');
const savedState = () => JSON.parse(fs.readFileSync(statePath(), 'utf8'));

function setup(opts: Record<string, unknown> = {}) {
  const onPhoto = jest.fn(async (_p: unknown): Promise<any> => ({ok: true}));
  const service = createPhoneCaptureService({
    onPhoto, networkInterfaces: () => WIFI, host: '127.0.0.1', statePath: statePath(), defaultPort: 0,
    localHostName: async () => '', ...opts,
  });
  running.push(service);
  return {service, onPhoto};
}

async function started(service: any) {
  const res = await service.start();
  expect(res.ok).toBe(true);
  const url = new URL(res.addresses[0]);
  return {res, port: Number(url.port), path: url.pathname, token: url.pathname.slice(3)};
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-phone-'));
});

afterEach(async () => {
  await Promise.all(running.map(s => s.shutdown()));
  running = [];
  fs.rmSync(dir, {recursive: true, force: true});
});

describe('[C9] [R285] phone capture receiver (phoneCapture.cjs)', () => {
  test('[C9] LAN IPv4 selection prefers private Wi-Fi/Ethernet over VPN and skips internal, link-local and IPv6', () => {
    expect(lanAddresses(WIFI)).toEqual(['192.168.1.23', '10.8.0.2']);
    expect(lanAddresses({
      'Wi-Fi': [{address: '172.20.4.100', family: 4, internal: false}],
      docker0: [{address: '172.17.0.1', family: 'IPv4', internal: false}],
      en5: [{address: '169.254.3.3', family: 'IPv4', internal: false}],
    })).toEqual(['172.20.4.100', '172.17.0.1']);
    expect(lanAddresses({eth0: [{address: '10.0.0.7', family: 'IPv4'}], en1: [{address: '203.0.113.9', family: 'IPv4'}]}))
        .toEqual(['10.0.0.7', '203.0.113.9']);
    expect(lanAddresses({lo0: [{address: '127.0.0.1', family: 'IPv4', internal: true}]})).toEqual([]);
  });

  test('[E262] [R289] [C9] the Bonjour name comes from scutil LocalHostName, else os.hostname() normalized to .local', async () => {
    const run = jest.fn(async (cmd: string) => {
      if (cmd == '/usr/bin/defaults') throw new Error('key absent');
      return 'Petrus-Mac\n';
    });
    expect(await resolveLocalHostName({platform: 'darwin', run, hostname: () => 'ignored'})).toBe('Petrus-Mac.local');
    expect(run).toHaveBeenCalledWith('/usr/sbin/scutil', ['--get', 'LocalHostName']);
    const failing = jest.fn(async () => {
      throw new Error('no scutil');
    });
    expect(await resolveLocalHostName({platform: 'darwin', run: failing, hostname: () => 'petrus-mac.lan'})).toBe('petrus-mac.local');
    expect(await resolveLocalHostName({platform: 'linux', run, hostname: () => 'box.example.com'})).toBe('box.local');
    expect(run).toHaveBeenCalledTimes(2);
    expect(normalizeLocalName('My Mac.local.')).toBe('My-Mac.local');
    expect(normalizeLocalName('  ')).toBe('');
  });

  test('[R289] [C9] no Bonjour name when macOS NoMulticastAdvertisements is set, so the QR uses the LAN IP', async () => {
    const run = jest.fn(async (cmd: string) => (cmd == '/usr/bin/defaults' ? '1\n' : 'Petrus-Mac\n'));
    expect(await resolveLocalHostName({platform: 'darwin', run, hostname: () => 'petrus-mac'})).toBe('');
    expect(run).not.toHaveBeenCalledWith('/usr/sbin/scutil', expect.anything());
    const {service} = setup({localHostName: async () => ''});
    const {res, port, path} = await started(service);
    expect(res.url).toBe(`http://192.168.1.23:${port}${path}`);
    await service.shutdown?.();
  });

  test('[E252] [E262] [R289] [C9] start serves the mobile page at http://<name>.local:<port>/c/<token> with the LAN IP URLs as fallback', async () => {
    const {service} = setup({localHostName: async () => 'Petrus-Mac.local'});
    const {res, port, path, token} = await started(service);
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(res.url).toBe(`http://Petrus-Mac.local:${port}/c/${token}`);
    expect(res.addresses).toEqual([`http://192.168.1.23:${port}${path}`, `http://10.8.0.2:${port}${path}`]);
    expect(await service.start()).toEqual(res);
    expect(service.isRunning()).toBe(true);

    const page = await request(port, 'GET', `/c/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.body).toContain('<title>TouchNC · Holder photo</title>');
    expect(page.body).toContain('Shoot the holder from the side, filling the frame, on a plain background');
    expect(page.body).toContain('<input id="file" type="file" accept="image/*" capture="environment">');
    expect(page.body).toContain('name="viewport"');
    expect(page.body).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(page.body).toContain('<meta name="apple-mobile-web-app-title" content="TouchNC Holders">');
    expect(page.body).toContain(`<link rel="apple-touch-icon" href="/c/${token}/icon.png">`);
    expect(page.body).toContain('Tip: Share → Add to Home Screen');
    expect(page.body).toContain('Sent ✓ — check TouchNC');
    expect(page.body).toContain("location.pathname.replace(/\\/$/,'')+'/photo'");
    expect(page.body).toContain('r.text()');  // rejection reasons are shown as sent

    const icon = await request(port, 'GET', `/c/${token}/icon.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers['content-type']).toBe('image/png');
    expect(icon.raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))).toBe(true);
    expect(icon.raw.readUInt32BE(16)).toBe(180);
  });

  test('[E262] [R289] [C9] token and port persist in the state file and are reused after a restart', async () => {
    const wanted = await freePort();
    const first = setup({defaultPort: wanted});
    const a = await started(first.service);
    expect(a.port).toBe(wanted);
    expect(savedState()).toEqual({token: a.token, port: wanted, enabled: true});
    expect(fs.readdirSync(dir)).toEqual(['phone-capture.json']);  // written atomically, no temp left
    await first.service.shutdown();
    await expect(request(a.port, 'GET', a.path)).rejects.toThrow();

    const second = setup({defaultPort: 1});
    const b = await started(second.service);
    expect(b.token).toBe(a.token);
    expect(b.port).toBe(wanted);
    expect((await request(b.port, 'GET', b.path)).status).toBe(200);
  });

  test('[C9] the default port is 8765; a busy port falls back to a free one, which is saved', async () => {
    expect(DEFAULT_PORT).toBe(8765);
    const blocker = net.createServer();
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()));
    const busy = (blocker.address() as net.AddressInfo).port;
    try {
      const {service} = setup({defaultPort: busy});
      const {port} = await started(service);
      expect(port).not.toBe(busy);
      expect(savedState().port).toBe(port);
    } finally {
      await new Promise(r => blocker.close(r));
    }
  });

  test('[E262] [R289] [C9] auto-start listens only after the first use; Off stops it and clears the flag', async () => {
    const fresh = setup();
    expect(await fresh.service.autoStart()).toBe(false);
    expect(fresh.service.isRunning()).toBe(false);

    const used = setup();
    const a = await started(used.service);
    await used.service.shutdown();  // quit keeps the flag
    expect(savedState().enabled).toBe(true);

    const relaunched = setup({networkInterfaces: () => ({})});  // Wi-Fi not up yet: listens anyway
    expect(await relaunched.service.autoStart()).toBe(true);
    expect(relaunched.service.isRunning()).toBe(true);
    expect((await request(a.port, 'GET', a.path)).status).toBe(200);

    expect(await relaunched.service.stop()).toBe(true);  // Off
    expect(relaunched.service.isRunning()).toBe(false);
    expect(savedState()).toEqual({token: a.token, port: a.port, enabled: false});
    await expect(request(a.port, 'GET', a.path)).rejects.toThrow();
    expect(await relaunched.service.stop()).toBe(true);  // idempotent

    const afterOff = setup();
    expect(await afterOff.service.autoStart()).toBe(false);
    expect(afterOff.service.isRunning()).toBe(false);
  });

  test('[E264] [R289] [C9] New link rotates the token: the old URL answers 404 and the new one is saved', async () => {
    const {service} = setup();
    const a = await started(service);
    const rotated = await service.rotate();
    expect(rotated.ok).toBe(true);
    const newPath = new URL(rotated.addresses[0]).pathname;
    expect(newPath).not.toBe(a.path);
    expect((await request(a.port, 'GET', a.path)).status).toBe(404);
    expect((await request(a.port, 'GET', `${a.path}/icon.png`)).status).toBe(404);
    expect((await request(a.port, 'GET', newPath)).status).toBe(200);
    expect(savedState().token).toBe(newPath.slice(3));
  });

  test('[E254] [C9] wrong token, other paths and wrong methods answer 404', async () => {
    const {service, onPhoto} = setup();
    const {port, token} = await started(service);
    const other = token.replace(/^./, c => (c == 'a' ? 'b' : 'a'));
    for (const [method, path] of [['GET', `/c/${other}`], ['GET', '/'], ['GET', '/c/'], ['GET', `/c/${token}/photo`],
      ['POST', `/c/${token}`], ['GET', `/c/${token}/../etc/passwd`], ['GET', `/c/${token.slice(0, 31)}`],
      ['GET', `/c/${other}/icon.png`], ['POST', `/c/${token}/icon.png`], ['GET', '/apple-touch-icon.png']]) {
      expect((await request(port, method, path)).status).toBe(404);
    }
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
    expect((await request(port, 'POST', `/c/${other}/photo`, jpeg, {'Content-Type': 'image/jpeg'})).status).toBe(404);
    expect(onPhoto).not.toHaveBeenCalled();
  });

  test('[E254] [C9] unsupported types answer 415 and oversized photos 413 without reaching TouchNC', async () => {
    const {service, onPhoto} = setup({maxBytes: 1024});
    const {port, token} = await started(service);
    const url = `/c/${token}/photo`;
    expect((await request(port, 'POST', url, Buffer.from('hi'), {'Content-Type': 'text/plain'})).status).toBe(415);
    expect((await request(port, 'POST', url, Buffer.from('hi'))).status).toBe(415);
    const big = Buffer.alloc(4096, 7);
    expect((await request(port, 'POST', url, big, {'Content-Type': 'image/jpeg'})).status).toBe(413);
    expect((await request(port, 'POST', url, big, {'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked'}, true)).status)
        .toBe(413);
    expect((await request(port, 'POST', url, Buffer.alloc(0), {'Content-Type': 'image/png'})).status).toBe(400);
    expect(onPhoto).not.toHaveBeenCalled();
    expect(MAX_PHOTO_BYTES).toBe(20 * 1024 * 1024);
  });

  test('[R285] [C9] a valid upload forwards name, mime and bytes to the renderer and writes no photo to disk', async () => {
    const {service, onPhoto} = setup();
    const {port, token} = await started(service);
    const bytes = Buffer.from(Array.from({length: 3000}, (_v, i) => i % 251));
    const res = await request(port, 'POST', `/c/${token}/photo`, bytes, {'Content-Type': 'image/HEIC; charset=binary'});
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ok: true});
    expect(onPhoto).toHaveBeenCalledTimes(1);
    const photo = onPhoto.mock.calls[0][0] as any;
    expect(photo.mime).toBe('image/heic');
    expect(photo.name).toMatch(/^phone-\d{8}-\d{6}\.heic$/);
    expect(photo.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(photo.bytes).equals(bytes)).toBe(true);
    // another photo may follow
    expect((await request(port, 'POST', `/c/${token}/photo`, bytes.subarray(0, 10), {'Content-Type': 'image/jpeg'})).status).toBe(200);
    expect((onPhoto.mock.calls[1][0] as any).name).toMatch(/\.jpg$/);
    expect(fs.readdirSync(dir)).toEqual(['phone-capture.json']);
  });

  test('[E263] [M68] [R289] [C9] photos TouchNC rejects answer 409 with its reason; no answer is 503', async () => {
    const {service, onPhoto} = setup();
    const {port, token} = await started(service);
    const url = `/c/${token}/photo`;
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
    onPhoto.mockResolvedValueOnce({ok: false, reason: 'Still recognizing the previous photo'});
    const busy = await request(port, 'POST', url, jpeg, {'Content-Type': 'image/jpeg'});
    expect(busy.status).toBe(409);
    expect(busy.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(busy.body).toBe('Still recognizing the previous photo');
    onPhoto.mockResolvedValueOnce({ok: false, status: 503, reason: 'TouchNC did not answer — try again'});
    const silent = await request(port, 'POST', url, jpeg, {'Content-Type': 'image/jpeg'});
    expect(silent.status).toBe(503);
    expect(silent.body).toBe('TouchNC did not answer — try again');
    onPhoto.mockRejectedValueOnce(new Error('renderer gone'));
    expect((await request(port, 'POST', url, jpeg, {'Content-Type': 'image/jpeg'})).status).toBe(503);
  });

  test('[C9] [M66] no LAN IPv4 address: start fails with the Wi-Fi error and opens no port', async () => {
    const {service} = setup({networkInterfaces: () => ({lo0: [{address: '127.0.0.1', family: 'IPv4', internal: true}]})});
    expect(await service.start()).toEqual({ok: false, error: NO_LAN_ERROR});
    expect(NO_LAN_ERROR).toBe('No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.');
    expect(service.isRunning()).toBe(false);
    expect(service.isEnabled()).toBe(false);
  });
});
