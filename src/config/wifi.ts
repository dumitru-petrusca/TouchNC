import {sendHttpRequest} from '../http/http';
import {SelectSetting, Setting, SettingGroup, Settings} from './settings';
import {EnableRule, SettingsUI} from './settingsui';

class WiFi extends Settings {
  loadSettings(): Promise<SettingGroup> {
    return sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP400]"))
        .then(value => this.parseSettings(value))
  }

  parseSettings(str: string): SettingGroup {
    let settings = JSON.parse(str).EEPROM as [any]
    // a firmware that does not report a setting (e.g. an older FluidNC without MDNS/Enable) simply doesn't show it
    const parse = (...names: string[]) => names
        .map(name => this.parse(name, settings))
        .filter((s): s is Setting<any, any> => s != undefined);
    const mdns = parse("MDNS/Enable");
    mdns.forEach(s => s.setDisplayName("MDNS"));
    return new SettingGroup("", 0, [], [
      new SettingGroup("WiFi", 0, [
        ...parse("WiFi/Mode"),
        ...mdns,
        ...parse("Hostname"),
      ]),
      new SettingGroup("Network", 0, parse("Sta/SSID", "Sta/IPMode", "Sta/IP", "Sta/Gateway", "Sta/Netmask", "Sta/Password")),
      new SettingGroup("Access Point", 0, parse("AP/SSID", "AP/IP", "AP/Channel", "AP/Country", "AP/Password")),
    ])
  }

  private parse(name: string, settings: [any]): Setting<any, any> | undefined {
    const s = settings.find(s => s.P == name);
    return s == undefined ? undefined : this.parseSetting(s);
  }

  saveSetting(s: Setting<any, any>): Promise<any> {
    const value = String(s.getValue()).replace(/([\\ ])/g, '\\$1');
    return sendHttpRequest(`/command?plain=${encodeURIComponent(`[ESP401]P=${s.path} V=${value}`)}`);
  }

  saveSettings(): Promise<void> {
    return Promise.resolve(undefined);
  }
}

function getWiFiMode(): SelectSetting | undefined {
  return wifi.getSelect("WiFi/Mode");
}

function enable(settinPattern: string, enable: () => boolean): EnableRule {
  return new EnableRule(settinPattern, enable);
}

export let wifi = new WiFi()
// a setting the firmware did not report counts as unknown: its dependent fields stay enabled
const wifiMode = () => getWiFiMode()?.getValue() ?? "STA>AP";
export let wifiUI = new SettingsUI(wifi, "wifisettings",
    {title: "WiFi", mode: "restart"},
    enable("^Hostname$", () => wifi.getSelect("MDNS/Enable")?.getValue() != "OFF"),
    enable("^Sta/.*", () => ["STA", "STA>AP"].includes(wifiMode())),
    enable("^Sta/(IP|Gateway|Netmask)$", () => wifi.getSelect("Sta/IPMode")?.getValue() != "DHCP"),
    enable("^AP/.*", () => ["AP", "STA>AP"].includes(wifiMode())),
)
