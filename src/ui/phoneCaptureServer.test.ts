/**
 * @jest-environment node
 */
import * as http from 'http';

const {createPhoneCaptureService, lanAddresses, IDLE_TIMEOUT_MS, NO_LAN_ERROR, MAX_PHOTO_BYTES} =
    require('../../phoneCapture.cjs');

const WIFI = {
  lo0: [{address: '127.0.0.1', family: 'IPv4', internal: true}],
  utun3: [{address: '10.8.0.2', family: 'IPv4', internal: false}],
  en0: [
    {address: 'fe80::1', family: 'IPv6', internal: false},
    {address: '192.168.1.23', family: 'IPv4', internal: false},
  ],
};

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, method: string, path: string, body?: Buffer | null,
                 headers: Record<string, string | number> = {}, chunked = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString()}));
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

function setup(opts: Record<string, unknown> = {}) {
  const onPhoto = jest.fn();
  const service = createPhoneCaptureService({
    onPhoto, networkInterfaces: () => WIFI, host: '127.0.0.1', ...opts,
  });
  return {service, onPhoto};
}

async function started(service: any) {
  const res = await service.start();
  expect(res.ok).toBe(true);
  const url = new URL(res.url);
  return {res, port: Number(url.port), path: url.pathname, token: url.pathname.slice(3)};
}

let running: any[] = [];
afterEach(async () => {
  jest.useRealTimers();
  await Promise.all(running.map(s => s.stop()));
  running = [];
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

  test('[C9] [E252] start returns a one-time token URL on the LAN address, reuses the running session and serves the mobile page', async () => {
    const {service} = setup();
    running.push(service);
    const {res, port, path, token} = await started(service);
    expect(res.url).toMatch(/^http:\/\/192\.168\.1\.23:\d+\/c\/[0-9a-f]{32}$/);
    expect(res.addresses).toEqual([res.url, `http://10.8.0.2:${port}${path}`]);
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
    expect(page.body).toContain('Sent ✓ — check TouchNC');
    expect(page.body).toContain("location.pathname.replace(/\\/$/,'')+'/photo'");
  });

  test('[E254] [C9] wrong token, other paths and wrong methods answer 404', async () => {
    const {service, onPhoto} = setup();
    running.push(service);
    const {port, token} = await started(service);
    const other = token.replace(/^./, c => (c == 'a' ? 'b' : 'a'));
    for (const [method, path] of [['GET', `/c/${other}`], ['GET', '/'], ['GET', '/c/'], ['GET', `/c/${token}/photo`],
      ['POST', `/c/${token}`], ['GET', `/c/${token}/../etc/passwd`], ['GET', `/c/${token.slice(0, 31)}`]]) {
      expect((await request(port, method, path)).status).toBe(404);
    }
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
    expect((await request(port, 'POST', `/c/${other}/photo`, jpeg, {'Content-Type': 'image/jpeg'})).status).toBe(404);
    expect(onPhoto).not.toHaveBeenCalled();
  });

  test('[E254] [C9] unsupported types answer 415 and oversized photos 413 without reaching TouchNC', async () => {
    const {service, onPhoto} = setup({maxBytes: 1024});
    running.push(service);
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

  test('[R285] [C9] a valid upload forwards name, mime and bytes to the renderer', async () => {
    const {service, onPhoto} = setup();
    running.push(service);
    const {port, token} = await started(service);
    const bytes = Buffer.from(Array.from({length: 3000}, (_v, i) => i % 251));
    const res = await request(port, 'POST', `/c/${token}/photo`, bytes, {'Content-Type': 'image/HEIC; charset=binary'});
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ok: true});
    expect(onPhoto).toHaveBeenCalledTimes(1);
    const photo = onPhoto.mock.calls[0][0];
    expect(photo.mime).toBe('image/heic');
    expect(photo.name).toMatch(/^phone-\d{8}-\d{6}\.heic$/);
    expect(photo.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(photo.bytes).equals(bytes)).toBe(true);
    // another photo may follow in the same session
    expect((await request(port, 'POST', `/c/${token}/photo`, bytes.subarray(0, 10), {'Content-Type': 'image/jpeg'})).status).toBe(200);
    expect(onPhoto.mock.calls[1][0].name).toMatch(/\.jpg$/);
  });

  test('[C9] stop closes the server; the next start issues a new token', async () => {
    const {service} = setup();
    running.push(service);
    const first = await started(service);
    expect(await service.stop()).toBe(true);
    expect(service.isRunning()).toBe(false);
    await expect(request(first.port, 'GET', first.path)).rejects.toThrow();
    const second = await started(service);
    expect(second.token).not.toBe(first.token);
    expect(await service.stop()).toBe(true);
    expect(await service.stop()).toBe(true);  // idempotent
  });

  test('[E254] [C9] stops after 10 minutes without valid requests', async () => {
    jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
    const {service} = setup();
    running.push(service);
    await started(service);
    expect(IDLE_TIMEOUT_MS).toBe(10 * 60 * 1000);
    jest.advanceTimersByTime(IDLE_TIMEOUT_MS - 1);
    expect(service.isRunning()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(service.isRunning()).toBe(false);
  });

  test('[C9] [M66] no LAN IPv4 address: start fails with the Wi-Fi error and opens no port', async () => {
    const {service} = setup({networkInterfaces: () => ({lo0: [{address: '127.0.0.1', family: 'IPv4', internal: true}]})});
    expect(await service.start()).toEqual({ok: false, error: NO_LAN_ERROR});
    expect(NO_LAN_ERROR).toBe('No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.');
    expect(service.isRunning()).toBe(false);
  });
});
