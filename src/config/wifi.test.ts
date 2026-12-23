import '../ui/ui';
import '../ui/icons';
import '../ui/button';
import {setProgramRunning} from '../ui/ui';
import {SettingGroup, StringSetting} from './settings';
import {wifi, wifiUI} from './wifi';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

/** A typical FluidNC `[ESP400]` response: STA mode, mDNS on, DHCP. */
function esp400(overrides: Record<string, string> = {}, omit: string[] = []) {
  const entries: any[] = [
    {F: 'network', P: 'Hostname', H: 'Hostname', T: 'S', V: 'fluidnc', S: '32', M: '1'},
    {F: 'network', P: 'WiFi/Mode', H: 'WiFi/Mode', T: 'B', V: '1', O: [{'Off': 0}, {'STA': 1}, {'AP': 2}, {'STA>AP': 3}]},
    {F: 'network', P: 'MDNS/Enable', H: 'MDNS/Enable', T: 'B', V: '1', O: [{'OFF': 0}, {'ON': 1}]},
    {F: 'network', P: 'Sta/SSID', H: 'Sta/SSID', T: 'S', V: 'HomeNet', S: '32', M: '0'},
    {F: 'network', P: 'Sta/Password', H: 'Sta/Password', T: 'S', V: '********', S: '64', M: '8'},
    {F: 'network', P: 'Sta/IPMode', H: 'Sta/IPMode', T: 'B', V: '0', O: [{'DHCP': 0}, {'Static': 1}]},
    {F: 'network', P: 'Sta/IP', H: 'Sta/IP', T: 'A', V: '192.168.0.10'},
    {F: 'network', P: 'Sta/Gateway', H: 'Sta/Gateway', T: 'A', V: '192.168.0.1'},
    {F: 'network', P: 'Sta/Netmask', H: 'Sta/Netmask', T: 'A', V: '255.255.255.0'},
    {F: 'network', P: 'AP/SSID', H: 'AP/SSID', T: 'S', V: 'FluidNC', S: '32', M: '0'},
    {F: 'network', P: 'AP/Password', H: 'AP/Password', T: 'S', V: '12345678', S: '64', M: '8'},
    {F: 'network', P: 'AP/IP', H: 'AP/IP', T: 'A', V: '192.168.0.1'},
    {F: 'network', P: 'AP/Channel', H: 'AP/Channel', T: 'I', V: '6', S: '14', M: '1'},
    {F: 'network', P: 'AP/Country', H: 'AP/Country', T: 'B', V: '1', O: [{'01': 0}, {'US': 1}, {'DE': 2}]},
  ];
  return JSON.stringify({
    EEPROM: entries
        .filter(e => !omit.includes(e.P))
        .map(e => (e.P in overrides ? {...e, V: overrides[e.P]} : e)),
  });
}

const fetchMock = jest.fn();
const ok = (body: string) => Promise.resolve({ok: true, text: () => Promise.resolve(body)});

/** The decoded `plain=` command of the n-th fetch call. */
function command(n: number): string {
  const url = new URL(fetchMock.mock.calls[n][0], 'http://host');
  return url.searchParams.get('plain')!;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise(r => setTimeout(r, 0));
  }
};

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isDisabled = (id: string) => (el(id) as any).disabled as boolean;
const labelDisabled = (id: string) => el(id + '_label').classList.contains('settingsLabelDisabled');

function changeSelect(id: string, optionText: string) {
  const select = el<HTMLSelectElement>(id);
  const option = Array.from(select.options).find(o => o.text == optionText)!;
  select.value = option.value;
  select.dispatchEvent(new Event('change'));
}

describe('WiFi settings', () => {
  beforeEach(() => {
    (globalThis as any).fetch = fetchMock;
    fetchMock.mockReset();
    wifi.settings = undefined;
    document.body.innerHTML = '';
  });

  afterEach(() => {
    setProgramRunning(false);
    wifi.settings = undefined;
    document.body.innerHTML = '';
  });

  describe('WiFi (settings source)', () => {
    test('loads settings with [ESP400] and groups them into WiFi, Network and Access Point', async () => {
      fetchMock.mockReturnValueOnce(ok(esp400()));
      const root = await wifi.load();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(command(0)).toBe('[ESP400]');
      expect(root.groups.map(g => g.path)).toEqual(['WiFi', 'Network', 'Access Point']);
      expect(root.groups.map(g => g.settings.map(s => s.path))).toEqual([
        ['WiFi/Mode', 'MDNS/Enable', 'Hostname'],
        ['Sta/SSID', 'Sta/IPMode', 'Sta/IP', 'Sta/Gateway', 'Sta/Netmask', 'Sta/Password'],
        ['AP/SSID', 'AP/IP', 'AP/Channel', 'AP/Country', 'AP/Password'],
      ]);
      expect(wifi.getSelect('WiFi/Mode')!.getValue()).toBe('STA');
      expect(wifi.getSelect('MDNS/Enable')!.getValue()).toBe('ON');
      expect(wifi.get('MDNS/Enable')!.name).toBe('MDNS');
      expect(wifi.getSelect('Sta/IPMode')!.getValue()).toBe('DHCP');
      expect(wifi.get('Hostname')!.getValue()).toBe('fluidnc');
      expect(wifi.get('Sta/IP')!.getValue()).toBe('192.168.0.10');
      expect(wifi.get('AP/Channel')!.getValue()).toBe(6);
      expect(wifi.getSelect('AP/Country')!.getValue()).toBe('US');

      // cached: a second load does not hit the controller again
      await wifi.load();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('a failed [ESP400] request rejects the load', async () => {
      fetchMock.mockReturnValueOnce(Promise.resolve({ok: false, text: () => Promise.resolve('')}));
      await expect(wifi.load()).rejects.toThrow();
      expect(wifi.settings).toBeUndefined();
    });

    test('saves a single setting with [ESP401], escaping spaces and backslashes', async () => {
      fetchMock.mockReturnValue(ok('ok'));
      const s = new StringSetting('Sta/SSID', '', 0, 32).setValue('My Net\\5');
      await wifi.saveSetting(s);
      expect(command(0)).toBe('[ESP401]P=Sta/SSID V=My\\ Net\\\\5');
    });

    test('saveSettings() is a no-op (each setting is saved as it changes)', async () => {
      await expect(wifi.saveSettings()).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    // A controller that does not report one of the expected keys (e.g. older FluidNC without MDNS/Enable or
    // AP/Country) still loads: the missing setting is simply not shown, and the fields it controls stay enabled.
    test('a missing setting in the [ESP400] response does not break loading', () => {
      let group!: SettingGroup;
      expect(() => group = wifi.parseSettings(esp400({}, ['AP/Country', 'MDNS/Enable']))).not.toThrow();
      const paths = group.groups.flatMap(g => g.settings.map(s => s.path));
      expect(paths).not.toContain('AP/Country');
      expect(paths).not.toContain('MDNS/Enable');
      expect(paths).toContain('AP/SSID');
      expect(paths).toContain('Hostname');
    });
  });

  describe('wifiUI (WiFi tab)', () => {
    async function display(overrides: Record<string, string> = {}) {
      fetchMock.mockReturnValueOnce(ok(esp400(overrides)));
      document.body.appendChild(wifiUI.create());
      wifiUI.loadAndDisplay();
      await flush();
    }

    test('the page header has the WiFi title and a Restart FluidNC button (no Save in restart mode)', () => {
      document.body.appendChild(wifiUI.create());
      expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('WiFi');
      expect(el('wifisettings-restart')).not.toBeNull();
      expect(el('wifisettings-save')).toBeNull();
      expect(el('wifisettings-fullscreen')).not.toBeNull();
      expect(el('wifisettings').children.length).toBe(0);
    });

    test('loads and displays one pane per group with a widget per setting', async () => {
      await display();
      expect(Array.from(el('wifisettings').children).map(c => c.id))
          .toEqual(['WiFi-pane', 'Network-pane', 'Access Point-pane']);
      expect(el<HTMLSelectElement>('WiFi/Mode').tagName).toBe('SELECT');
      expect(Array.from(el<HTMLSelectElement>('WiFi/Mode').options).map(o => o.text))
          .toEqual(['Off', 'STA', 'AP', 'STA>AP']);
      expect(el<HTMLSelectElement>('WiFi/Mode').selectedOptions[0].text).toBe('STA');
      expect(el<HTMLInputElement>('Hostname').value).toBe('fluidnc');
      expect(el<HTMLInputElement>('Sta/SSID').value).toBe('HomeNet');
      expect(el('Sta/IP_label').textContent).toBe('IP');
      expect(el('Sta/IP').querySelector('.numFieldInlineValue')!.textContent).toBe('192.168.0.10');
      expect(el('AP/Channel_label').textContent).toBe('Channel');
      expect(el('AP/Channel').querySelector('.numFieldInlineValue')!.textContent).toBe('6');
      expect(el('MDNS/Enable_label').textContent).toBe('MDNS');
    });

    test('in STA mode with DHCP and mDNS on: station fields enabled, static IP fields and AP disabled', async () => {
      await display();
      expect(isDisabled('Hostname')).toBe(false);
      for (const id of ['Sta/SSID', 'Sta/Password', 'Sta/IPMode']) {
        expect(isDisabled(id)).toBe(false);
        expect(labelDisabled(id)).toBe(false);
      }
      for (const id of ['Sta/IP', 'Sta/Gateway', 'Sta/Netmask']) {
        expect(isDisabled(id)).toBe(true);
        expect(labelDisabled(id)).toBe(true);
      }
      for (const id of ['AP/SSID', 'AP/IP', 'AP/Channel', 'AP/Country', 'AP/Password']) {
        expect(isDisabled(id)).toBe(true);
      }
      expect(isDisabled('WiFi/Mode')).toBe(false);
    });

    test('in AP mode with mDNS off: station fields and hostname disabled, AP enabled', async () => {
      await display({'WiFi/Mode': '2', 'MDNS/Enable': '0', 'Sta/IPMode': '1'});
      expect(isDisabled('Hostname')).toBe(true);
      for (const id of ['Sta/SSID', 'Sta/IPMode', 'Sta/IP', 'Sta/Gateway', 'Sta/Netmask', 'Sta/Password']) {
        expect(isDisabled(id)).toBe(true);
      }
      for (const id of ['AP/SSID', 'AP/IP', 'AP/Channel', 'AP/Country', 'AP/Password']) {
        expect(isDisabled(id)).toBe(false);
      }
    });

    test('in STA>AP mode with a static IP everything is enabled', async () => {
      await display({'WiFi/Mode': '3', 'Sta/IPMode': '1'});
      const all = wifi.settings!.groups.flatMap(g => g.settings.map(s => s.path));
      expect(all.filter(isDisabled)).toEqual([]);
    });

    test('changing the mode saves it with [ESP401] and re-evaluates which fields are enabled', async () => {
      await display();
      fetchMock.mockReturnValue(ok('ok'));

      changeSelect('WiFi/Mode', 'AP');
      await flush();
      expect(command(1)).toBe('[ESP401]P=WiFi/Mode V=AP');
      expect(wifi.getSelect('WiFi/Mode')!.getValue()).toBe('AP');
      expect(isDisabled('Sta/SSID')).toBe(true);
      expect(isDisabled('AP/SSID')).toBe(false);

      changeSelect('Sta/IPMode', 'Static');
      await flush();
      expect(command(2)).toBe('[ESP401]P=Sta/IPMode V=Static');
      expect(isDisabled('Sta/IP')).toBe(true);  // still off: station is disabled in AP mode

      changeSelect('WiFi/Mode', 'STA>AP');
      await flush();
      expect(command(3)).toBe('[ESP401]P=WiFi/Mode V=STA>AP');
      expect(isDisabled('Sta/IP')).toBe(false);
      expect(isDisabled('AP/SSID')).toBe(false);

      changeSelect('MDNS/Enable', 'OFF');
      await flush();
      expect(command(4)).toBe('[ESP401]P=MDNS/Enable V=OFF');
      expect(isDisabled('Hostname')).toBe(true);
    });

    test('editing a text field saves the new value (spaces escaped)', async () => {
      await display();
      fetchMock.mockReturnValue(ok('ok'));
      const ssid = el<HTMLInputElement>('Sta/SSID');
      ssid.value = 'Guest Net';
      ssid.dispatchEvent(new Event('change'));
      await flush();
      expect(command(1)).toBe('[ESP401]P=Sta/SSID V=Guest\\ Net');
      expect(wifi.get('Sta/SSID')!.getValue()).toBe('Guest Net');
    });

    test('displaying again with the panes present updates the widgets in place', async () => {
      await display();
      const pane = el('WiFi-pane');
      wifi.get('Hostname')!.setValue('cnc');
      wifiUI.display();
      expect(el('WiFi-pane')).toBe(pane);
      expect(el<HTMLInputElement>('Hostname').value).toBe('cnc');
    });

    test('the WiFi page is locked while a program runs when wrapped by unsafeWhileRunning (as main.ts does)', async () => {
      const {unsafeWhileRunning} = require('../ui/ui');
      fetchMock.mockReturnValueOnce(ok(esp400()));
      document.body.appendChild(unsafeWhileRunning(wifiUI.create()));
      wifiUI.loadAndDisplay();
      await flush();
      fetchMock.mockReturnValue(ok('ok'));

      setProgramRunning(true);
      changeSelect('WiFi/Mode', 'AP');
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);  // only the initial [ESP400]
      expect(wifi.getSelect('WiFi/Mode')!.getValue()).toBe('STA');
    });
  });
});
