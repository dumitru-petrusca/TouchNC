import {parseEsp420, StatusDialog} from './statusdlg';
import {closeModal} from './modaldlg';
import {machineSettings} from '../config/machinesettings';
import {setMachineProperties} from '../machine/machine';

describe('StatusDialog', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    document.body.innerHTML = '';
    machineSettings.settings = undefined;
    setMachineProperties({axes: 3, machine: 'MILL'} as any);
  });

  afterEach(() => {
    while (document.getElementById('status-modal')) {
      closeModal('');
    }
    globalThis.fetch = origFetch;
    machineSettings.settings = undefined;
    document.body.innerHTML = '';
  });

  test('parseEsp420 handles standard keys, [MSG:...] WiFi fields without truncating MAC, and No Wifi', () => {
    const sample = [
      'Chip ID: 42',
      'CPU Cores: 2',
      'CPU Frequency: 240Mhz',
      'CPU Temperature: 45.0C',
      'Free memory: 150.00 KB',
      'SDK: v4.4.7',
      'Flash Size: 4.00 MB',
      '[MSG:Mode=STA:SSID=ShopWiFi:Status=Connected:IP=192.168.1.42:MAC=AA-BB-CC-DD-EE-FF]',
      'FW version: FluidNC v3.9.6',
    ].join('\n');

    const map = parseEsp420(sample);
    expect(map.get('Chip ID')).toBe('42');
    expect(map.get('FW version')).toBe('FluidNC v3.9.6');
    expect(map.get('Mode')).toBe('STA');
    expect(map.get('SSID')).toBe('ShopWiFi');
    expect(map.get('Status')).toBe('Connected');
    expect(map.get('IP')).toBe('192.168.1.42');
    expect(map.get('MAC')).toBe('AA-BB-CC-DD-EE-FF');

    const noWifi = parseEsp420('[MSG:No Wifi]\nFW version: FluidNC v3.9.6\n');
    expect(noWifi.get('WiFi')).toBe('No Wifi');
    expect(noWifi.get('FW version')).toBe('FluidNC v3.9.6');
  });

  test('renders cleanly with no undefined values and handles unavailable SD card gracefully', async () => {
    machineSettings.settings = machineSettings.parseSettings('name: "Demo"\nboard: "ESP32v4"\n');
    globalThis.fetch = jest.fn(async (url: any) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('ESP420')) {
        return {
          ok: true,
          text: async () => [
            'Chip ID: 42',
            'CPU Cores: 2',
            'CPU Frequency: 240Mhz',
            'CPU Temperature: 45.0C',
            'Free memory: 150.00 KB',
            'SDK: v4.4.7 (simulator)',
            'Flash Size: 4.00 MB',
            '[MSG:Mode=STA:SSID=MillNet:Status=Connected:IP=127.0.0.1:MAC=00-00-5E-00-53-00]',
            'FW version: FluidNC v3.9.6 (simulator)',
          ].join('\n'),
        } as any;
      }
      if (u.includes('/files')) {
        return {ok: true, text: async () => JSON.stringify({files: [], path: '/', total: '4.0 MB', used: '0.5 MB'})} as any;
      }
      return {ok: false, status: 500, text: async () => 'No SD card'} as any;
    }) as any;

    new StatusDialog();
    await new Promise(r => setTimeout(r, 20));

    const dlg = document.getElementById('status-dialog')!;
    expect(dlg).not.toBeNull();
    expect(dlg.textContent).not.toContain('undefined');
    expect(dlg.textContent).toContain('Demo');
    expect(dlg.textContent).toContain('Mill (3-axis)');
    expect(dlg.textContent).toContain('ESP32v4');
    expect(dlg.textContent).toContain('240 MHz');
    expect(dlg.textContent).toContain('45.0 °C');
    expect(dlg.textContent).toContain('00-00-5E-00-53-00');
    expect(dlg.textContent).toContain('MillNet');
    expect(dlg.textContent).toContain('13% used');

    document.getElementById('status-close')!.click();
    expect(document.getElementById('status-modal')).toBeNull();
  });
});
