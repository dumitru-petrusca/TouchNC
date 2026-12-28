import {cacheMachine, cachedMachine, parseFirmwareData, requestFirmware} from './firmware';
import {LATHE, MILL} from '../machine/machine';

test('parseFirmwareData', () => {
  let fw = parseFirmwareData("FW version: FluidNC v3.9.6 (my-changes-2-a524054c-dirty) # FW target:grbl-embedded  # FW HW:Direct SD  # primary sd:none # secondary sd:none  # authentication:no # webcommunication: Sync: 81 # hostname:demo # meta:machine=MILL # axis:3")
  expect(fw.machine).toEqual(MILL)
  expect(fw.version).toBe('FluidNC v3.9.6 (my-changes-2-a524054c-dirty)')
  expect(fw.target).toBe('grbl-embedded')
  expect(fw.directSd).toBe(true)
  expect(fw.authentication).toBe(false)
  expect(fw.port).toBe(81)  // webcommunication: Sync: <WebSocket port>
  expect(fw.axes).toBe(3)
});

test('parseFirmwareData reads the WebSocket port also when the reply names a host', () => {
  // the simulator's (and older FluidNC's) form
  expect(parseFirmwareData("FW version: FluidNC v3.9.6 # webcommunication: Sync: 8081:localhost # axis:3").port).toBe(8081)
});

test('[E2] [R2] parses port, axis count and machine type from the [ESP800] reply', () => {
  const fw = parseFirmwareData('FW version:3.9#FW target:FluidNC#webcommunication:Sync: 81#axis:3#meta:machine=LATHE');
  expect(fw.port).toBe(81);
  expect(fw.axes).toBe(3);
  expect(fw.machine).toBe(LATHE);
});

describe('requestFirmware', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  const reply = (body: string, ok = true) =>
      (global.fetch = jest.fn(() => Promise.resolve({ok, text: () => Promise.resolve(body)})) as any);

  test('[R2] sends [ESP800] and resolves with the parsed firmware', async () => {
    reply('FW version: FluidNC v3.9.6 # webcommunication: Sync: 81 # axis:4 # meta:machine=MILL');
    const fw = await requestFirmware();
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('/command?plain=%5BESP800%5D');
    expect(fw.axes).toBe(4);
    expect(require('./firmware').firmware).toBe(fw);
  });

  test('[R2] rejects an HTTP error or a reply without a WebSocket port (no alert)', async () => {
    reply('', false);
    await expect(requestFirmware()).rejects.toBeDefined();
    reply('<html>not FluidNC</html>');
    await expect(requestFirmware()).rejects.toThrow('Firmware parsing error');
    expect(document.body.children).toHaveLength(0);
  });
});

describe('machine cache', () => {
  beforeEach(() => localStorage.clear());

  test('[R2] defaults to MILL with 3 axes, then remembers what the controller reported', () => {
    expect(cachedMachine()).toEqual({machine: MILL, axes: 3});
    expect(cacheMachine({machine: LATHE, axes: 2})).toBe(true);
    expect(cachedMachine()).toEqual({machine: LATHE, axes: 2});
    expect(JSON.parse(localStorage.getItem('touchnc.machine')!)).toEqual({machine: LATHE, axes: 2});
  });

  test('[R2] a broken cache entry falls back to the defaults', () => {
    localStorage.setItem('touchnc.machine', '{oops');
    expect(cachedMachine()).toEqual({machine: MILL, axes: 3});
  });
});

describe('simulator marker ([C4])', () => {
  const base = 'FW version: FluidNC v3.9.6 # webcommunication: Sync: 81 # meta:machine=MILL # axis:3';
  test('[E311] [R2] [C4] a top-level "simulator:yes" key marks the simulator', () => {
    expect(parseFirmwareData(base + ' # simulator:yes').simulator).toBe(true);
    expect(parseFirmwareData('FW version:3.9#webcommunication:Sync: 81#axis:3#simulator:yes').simulator).toBe(true);
  });

  test.each([
    ['no marker', base],
    ['version string containing "simulator"', 'FW version: FluidNC v3.9.6 (simulator) # webcommunication: Sync: 81 # axis:3'],
    ['branch name containing "simulator"', 'FW version: FluidNC v3.9.6 (simulator:yes-branch) # webcommunication: Sync: 81'],
    ['meta pair instead of a top-level key', 'FW version: FluidNC v3.9.6 # webcommunication: Sync: 81 # meta:machine=MILL,simulator=yes'],
    ['any other value', base + ' # simulator:no'],
  ])('[E311] [R2] [C4] %s does not count', (_label, reply) => {
    expect(parseFirmwareData(reply).simulator).toBe(false);
  });
});

test('[R382] parseFirmwareData reads the chip variant', () => {
  expect(parseFirmwareData('FW version: FluidNC v4.0 # chip:esp32s3 # webcommunication: Sync: 81').chip).toBe('esp32s3');
  expect(parseFirmwareData('FW version: FluidNC v4.0 # webcommunication: Sync: 81').chip).toBe('');
});
