import '../ui/ui';
import '../ui/icons';
import '../ui/button';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {AlertDialog} from '../dialog/alertdlg';
import {sendHttpRequest} from '../http/http';
import {restartChannel} from '../events/eventbus';
import {
  AlphanumericSetting,
  BooleanSetting,
  FloatSetting,
  groupName,
  GroupSetting,
  IntegerSetting,
  PinSetting,
  SelectOption,
  SelectSetting,
  Setting,
  SettingAttr,
  SettingGroup,
  Settings,
  StringSetting
} from './settings';
import {NO_PIN_CONFIG, parsePinConfig, PinCap, PinConfig} from './esp32';
import {MachineSettings} from './machinesettings';
import {EnableRule, select, SettingsUI} from './settingsui';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

jest.mock('../dialog/confirmdlg', () => ({ConfirmDialog: jest.fn()}));
jest.mock('../dialog/alertdlg', () => ({AlertDialog: jest.fn()}));
jest.mock('../http/http', () => ({sendHttpRequest: jest.fn(() => Promise.resolve(''))}));

// Capture numpad / pin dialog setters instead of opening the real dialogs
const setters = new Map<string, (v: any) => void>();
const numpadTypes = new Map<string, any>();
jest.mock('../ui/controls', () => {
  const actual = jest.requireActual('../ui/controls');
  return {
    ...actual,
    numFieldButton: jest.fn((opts: any) => {
      const b = actual.numFieldButton(opts);
      if (opts.id) {
        setters.set(opts.id, opts.onCommit);
        numpadTypes.set(opts.id, opts.type);
      }
      return b;
    }),
  };
});
jest.mock('./pindialog', () => {
  const actual = jest.requireActual('./pindialog');
  return {
    ...actual,
    pinButton: jest.fn((id: string, title: string, s: any, set: (v: any) => void) => {
      const b = actual.pinButton(id || s.path, title, s, set);
      setters.set(s.path, set);
      return b;
    }),
  };
});

const confirmMock = ConfirmDialog as unknown as jest.Mock;
const alertMock = AlertDialog as unknown as jest.Mock;
const httpMock = sendHttpRequest as unknown as jest.Mock;

class UnknownSetting extends Setting<string, UnknownSetting> {
  constructor(name: string) {
    super(name, 'x');
  }
}

function buildSettings(modified = true): SettingGroup {
  const count = new IntegerSetting('/general/count', 1, 0, 10);
  if (modified) count.setValue(5);
  const general = new SettingGroup('/general', SettingAttr.DEFAULT, [
    count,
    new FloatSetting('/general/rate', 1.5, 0, 10),
    new BooleanSetting('/general/on', false),
    new StringSetting('/general/name', 'abc', 0, 10),
    new AlphanumericSetting('/general/ip', '1.2.3.4'),
    new SelectSetting('/general/mode', 'b', [new SelectOption(0, 'a', 'A'), new SelectOption(1, 'b', 'B')]),
    new PinSetting('/general/pin', NO_PIN_CONFIG, PinCap.GPIO),
    new UnknownSetting('/general/unknown'),
  ]);
  const axisX = new SettingGroup('/axes/x', SettingAttr.DEFAULT, [
    new IntegerSetting('/axes/x/steps', 80, 0, 1000),
  ]);
  const pwm = new SettingGroup('/spindle/pwm', SettingAttr.DEFAULT, [
    new IntegerSetting('/spindle/pwm/freq', 5000, 0, 100000),
  ]);
  const laser = new SettingGroup('/spindle/laser', SettingAttr.DEFAULT, [
    new IntegerSetting('/spindle/laser/power', 100, 0, 1000),
  ]);
  const type = new GroupSetting('/spindle/_type', 'this', SettingAttr.DEFAULT);
  const spindle = new SettingGroup('/spindle', SettingAttr.ONE_OF, [type], [pwm, laser]);
  const hidden = new SettingGroup('/hidden', SettingAttr.HIDDEN, [new IntegerSetting('/hidden/h', 1, 0, 2)]);
  const root = new SettingGroup('', SettingAttr.DEFAULT, [], [general, axisX, spindle, hidden]);
  [general, axisX, spindle, hidden].forEach(g => g.setParent(root));
  [pwm, laser].forEach(g => g.setParent(spindle));
  type.setParent(spindle);
  type.finalize();
  return root;
}

class FakeSettings extends Settings {
  modified: boolean;
  loadMock = jest.fn(() => Promise.resolve(buildSettings(this.modified)));
  saveSetting = jest.fn((_: Setting<any, any>) => Promise.resolve());
  saveSettings = jest.fn(() => Promise.resolve());

  constructor(modified = true) {
    super();
    this.modified = modified;
  }

  protected loadSettings(): Promise<SettingGroup> {
    return this.loadMock();
  }
}

const flush = () => new Promise(r => setTimeout(r, 0));
const el = (id: string) => document.getElementById(id) as HTMLElement;
const btn = (id: string) => document.getElementById(id) as HTMLButtonElement;
const pillValue = (id: string) => btn(id).querySelector('.numFieldInlineValue')!.textContent;
const toggleState = (id: string) => btn(id).querySelector('.settingsToggleState')!.textContent;
const pane = (path: string) => el(`${path}-pane`);
const lastConfirm = () => confirmMock.mock.calls[confirmMock.mock.calls.length - 1];
const lastAlert = () => alertMock.mock.calls[alertMock.mock.calls.length - 1];

// The options each page passes (main.ts, wifi.ts); other ids get the defaults
const PAGE_OPTIONS: Record<string, any> = {
  machineSettings: {title: 'Settings', mode: 'save', filters: true},
  wifisettings: {title: 'WiFi', mode: 'restart'},
  preferences: {title: 'Preferences', mode: 'auto'},
};

async function setup(id = 'machineSettings', modified = true, ...rest: any[]) {
  const s = new FakeSettings(modified);
  const ui = rest.length == 0 && PAGE_OPTIONS[id]
    ? new SettingsUI(s, id, PAGE_OPTIONS[id])
    : new SettingsUI(s, id, ...rest);
  document.body.replaceChildren(ui.create());
  await s.load();
  ui.display();
  return {s, ui};
}

beforeEach(() => {
  document.body.replaceChildren();
  confirmMock.mockClear();
  alertMock.mockClear();
  httpMock.mockClear();
  setters.clear();
  numpadTypes.clear();
});

describe('constructor options', () => {
  test('machine settings page options: title, save mode, filters', async () => {
    await setup('machineSettings');
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('Settings');
    expect(btn('machineSettings-save')).not.toBeNull();
    expect(btn('machineSettings-reload')).not.toBeNull();
    expect(btn('machineSettings-restart')).toBeNull();
    expect(btn('machineSettings-filter-all')).toBeNull();
    expect(btn('machineSettings-filter-configured')).not.toBeNull();
    expect(btn('machineSettings-filter-mpg')).not.toBeNull();
    expect(btn('machineSettings-fullscreen')).not.toBeNull();
    expect(btn('/general-reset')).not.toBeNull();
  });

  test('WiFi page options: restart mode, no filters', async () => {
    await setup('wifisettings');
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('WiFi');
    expect(btn('wifisettings-restart')).not.toBeNull();
    expect(btn('wifisettings-save')).toBeNull();
    expect(btn('wifisettings-filter-configured')).toBeNull();
    expect(btn('/general-reset')).toBeNull();
  });

  test('preferences page options: auto mode, no save/restart buttons', async () => {
    await setup('preferences');
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('Preferences');
    expect(btn('preferences-save')).toBeNull();
    expect(btn('preferences-restart')).toBeNull();
    expect(btn('preferences-fullscreen')).not.toBeNull();
    // no configured highlighting without filters
    expect(pane('/general').classList.contains('configuredPane')).toBe(false);
    expect(pane('/general').classList.contains('defaultPane')).toBe(false);
  });

  test('unknown id defaults: Settings title, save mode, no filters', async () => {
    await setup('other');
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('Settings');
    expect(btn('other-save')).not.toBeNull();
    expect(btn('other-filter-configured')).toBeNull();
    // all panes visible without filters
    expect(pane('/axes/x').style.display).toBe('');
  });

  test('explicit options override defaults', async () => {
    await setup('foo', true, {title: 'Custom', mode: 'restart', filters: true});
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('Custom');
    expect(btn('foo-restart')).not.toBeNull();
    expect(btn('foo-save')).toBeNull();
    expect(btn('foo-filter-configured')).not.toBeNull();
    expect(pane('/general').classList.contains('configuredPane')).toBe(true);
    expect(pane('/axes/x').classList.contains('defaultPane')).toBe(true);
  });

  test('EnableRule as third argument disables matching controls', async () => {
    let enabled = false;
    const {ui} = await setup('other', true,
      new EnableRule('/general/name', () => enabled),
      new EnableRule('/axes/x/.*', () => true));
    expect((el('/general/name') as HTMLInputElement).disabled).toBe(true);
    expect(el('/general/name_label').classList.contains('settingsLabelDisabled')).toBe(true);
    expect(btn('/axes/x/steps').disabled).toBe(false);
    expect(el('/axes/x/steps_label').classList.contains('settingsLabelDisabled')).toBe(false);
    // still default options
    expect(document.querySelector('.settingsPageTitle')!.textContent).toBe('Settings');

    enabled = true;
    ui.updateVisibility();
    expect((el('/general/name') as HTMLInputElement).disabled).toBe(false);
    expect(el('/general/name_label').classList.contains('settingsLabelDisabled')).toBe(false);
  });
});

describe('loading and display', () => {
  test('loadAndDisplay loads settings and creates visible panes only', async () => {
    const s = new FakeSettings();
    const ui = new SettingsUI(s, 'machineSettings', PAGE_OPTIONS.machineSettings);
    document.body.replaceChildren(ui.create());
    ui.loadAndDisplay();
    await flush();
    expect(s.loadMock).toHaveBeenCalledTimes(1);
    expect(pane('/general')).not.toBeNull();
    expect(pane('/axes/x')).not.toBeNull();
    expect(pane('/spindle')).not.toBeNull();
    expect(pane('/hidden')).toBeNull();
    expect(el('/general/count_label').textContent).toBe('Count');
  });

  test('display without the container element does nothing', () => {
    const s = new FakeSettings();
    const ui = new SettingsUI(s, 'machineSettings', PAGE_OPTIONS.machineSettings);
    expect(() => ui.display()).not.toThrow();
  });

  test('second display updates existing widgets', async () => {
    const {s, ui} = await setup();
    s.get('/general/on')!.setValue(true);
    s.get('/general/name')!.setValue('xyz');
    s.get('/general/mode')!.setValue('a');
    s.get('/general/rate')!.setValue(2.5);
    ui.display();
    expect(toggleState('/general/on')).toBe('On');
    expect(btn('/general/on').classList.contains('btnOn')).toBe(true);
    expect((el('/general/name') as HTMLInputElement).value).toBe('xyz');
    expect((el('/general/mode') as HTMLSelectElement).value).toBe('0');
    expect(pillValue('/general/rate')).toBe('2.5');
  });

  test('updateWidget sets checked for checkbox inputs', async () => {
    const {ui} = await setup();
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    ui.updateWidget(cb, new BooleanSetting('/x', true));
    expect(cb.checked).toBe(true);
  });

  test('unknown setting type renders N/A label', async () => {
    await setup();
    expect(el('/general/unknown').textContent).toBe('N/A');
  });

  test('widget types created per setting type', async () => {
    const actual = jest.requireActual('../ui/numpad');
    await setup();
    expect(numpadTypes.get('/general/count')).toBe(actual.NumpadType.INTEGER);
    expect(numpadTypes.get('/general/rate')).toBe(actual.NumpadType.FLOAT);
    expect(numpadTypes.get('/general/ip')).toBe(actual.NumpadType.IP);
    expect(btn('/general/count').classList.contains('settingsControl')).toBe(true);
    expect(btn('/general/pin').classList.contains('settingsControl')).toBe(true);
    expect(toggleState('/general/on')).toBe('Off');
    expect(el('/general/name')).toBeInstanceOf(HTMLInputElement);
    expect(el('/general/mode')).toBeInstanceOf(HTMLSelectElement);
    expect(el('/spindle/_type')).toBeInstanceOf(HTMLSelectElement);
  });
});

describe('filters', () => {
  const pillText = (id: string) => btn(id).textContent;

  test('[R82] starts on configured filter with counts when something is modified', async () => {
    await setup();
    expect(btn('machineSettings-filter-all')).toBeNull();
    expect(pillText('machineSettings-filter-configured')).toBe('Configured1');
    expect(btn('machineSettings-filter-configured').classList.contains('btnOn')).toBe(true);
    expect(btn('machineSettings-filter-board').classList.contains('btnOn')).toBe(false);
    expect(pane('/general').style.display).toBe('');
    expect(pane('/axes/x').style.display).toBe('none');
    expect(pane('/spindle').style.display).toBe('none');
  });

  test('[R82] starts on board filter when nothing is configured', async () => {
    await setup('machineSettings', false);
    expect(btn('machineSettings-filter-all')).toBeNull();
    expect(pillText('machineSettings-filter-configured')).toBe('Configured0');
    expect(btn('machineSettings-filter-board').classList.contains('btnOn')).toBe(true);
    expect(btn('machineSettings-filter-configured').classList.contains('btnOn')).toBe(false);
    expect(pane('/general').style.display).toBe('');
    expect(pane('/axes/x').style.display).toBe('none');
    expect(pane('/spindle').style.display).toBe('none');
  });

  test('[R82] renders the exact 11 filter pills in order', async () => {
    await setup();
    const pills = Array.from(document.querySelectorAll('.settingsFilterPill'));
    expect(pills.map(p => p.id)).toEqual([
      'machineSettings-filter-configured',
      'machineSettings-filter-board',
      'machineSettings-filter-buses',
      'machineSettings-filter-axes',
      'machineSettings-filter-motors',
      'machineSettings-filter-drivers',
      'machineSettings-filter-homing',
      'machineSettings-filter-mpg',
      'machineSettings-filter-spindle',
      'machineSettings-filter-control',
      'machineSettings-filter-io',
    ]);
  });

  test.each([
    ['board', ['', 'none', 'none']],
    ['buses', ['none', 'none', 'none']],
    ['axes', ['none', '', 'none']],
    ['motors', ['none', 'none', 'none']],
    ['drivers', ['none', 'none', 'none']],
    ['homing', ['none', 'none', 'none']],
    ['mpg', ['none', 'none', 'none']],
    ['spindle', ['none', 'none', '']],
    ['control', ['none', 'none', 'none']],
    ['io', ['none', 'none', 'none']],
    ['configured', ['', 'none', 'none']],
  ])('[R82] filter %s', async (key, expected) => {
    await setup();
    btn(key === 'board' ? 'machineSettings-filter-axes' : 'machineSettings-filter-board').click();
    btn(`machineSettings-filter-${key}`).click();
    expect(btn(`machineSettings-filter-${key}`).classList.contains('btnOn')).toBe(true);
    expect([pane('/general'), pane('/axes/x'), pane('/spindle')].map(p => p.style.display)).toEqual(expected);
  });

  test('[R82] category pills match expected groups and fallback unmatched groups to I/O', async () => {
    const categories: Record<string, string[]> = {
      board: ['/general', '/various', '/oled', '/sdcard', '/w5500'],
      buses: [
        '/i2so', '/i2c0', '/i2c1', '/spi', '/vspi',
        '/uart1', '/uart2', '/uart3', '/uart_channel1', '/uart_channel2',
      ],
      axes: ['/stepping', '/axes', '/kinematics', '/axes/x', '/axes/y', '/axes/z', '/axes/a', '/axes/b', '/axes/c'],
      motors: ['/axes/x/motor0', '/axes/y/motor0', '/axes/z/motor1', '/axes/a/motor0'],
      drivers: ['/axes/x/motor0/driver', '/axes/y/motor0/driver', '/axes/z/motor1/driver', '/axes/b/motor0/driver'],
      homing: ['/start', '/parking', '/axes/x/homing', '/axes/y/homing'],
      mpg: ['/axes/z/mpg', '/axes/c/mpg'],
      spindle: ['/spindle', '/coolant', '/atc', '/synchro'],
      control: ['/probe', '/control', '/macros'],
      io: ['/status_outputs', '/user_outputs', '/user_inputs', '/custom_unmatched'],
    };
    const allPaths = Object.values(categories).flat();
    const s = new FakeSettings();
    s.loadMock.mockImplementation(() => {
      const root = new SettingGroup('', SettingAttr.DEFAULT, [], []);
      for (const p of allPaths) {
        root.groups.push(new SettingGroup(p, SettingAttr.DEFAULT, [new IntegerSetting(p + '/v', 1, 0, 2)]).setParent(root));
      }
      return Promise.resolve(root);
    });
    const ui = new SettingsUI(s, 'machineSettings', PAGE_OPTIONS.machineSettings);
    document.body.replaceChildren(ui.create());
    await s.load();
    ui.display();

    expect(btn('machineSettings-filter-all')).toBeNull();

    for (const [key, expected] of Object.entries(categories)) {
      btn(`machineSettings-filter-${key}`).click();
      const visible = allPaths.filter(p => pane(p).style.display === '');
      expect(visible).toEqual(expected);
    }
  });

  test('[R82] category pills form an exact non-overlapping partition of all visible machineTemplate groups', async () => {
    const ms = new MachineSettings();
    ms.settings = ms.parseSettings('');
    const ui = new SettingsUI(ms, 'machineSettings', PAGE_OPTIONS.machineSettings);
    document.body.replaceChildren(ui.create());
    ui.display();

    const visiblePaths = ms.getDisplayGroups().filter(g => !g.isHidden()).map(g => g.path);
    expect(visiblePaths.length).toBeGreaterThan(0);

    const categoryKeys = ['board', 'buses', 'axes', 'motors', 'drivers', 'homing', 'mpg', 'spindle', 'control', 'io'];
    const hits = new Map<string, string[]>();
    for (const p of visiblePaths) hits.set(p, []);

    for (const key of categoryKeys) {
      btn(`machineSettings-filter-${key}`).click();
      for (const p of visiblePaths) {
        if (pane(p).style.display === '') {
          hits.get(p)!.push(key);
        }
      }
    }

    for (const [path, matched] of hits.entries()) {
      expect({path, matched}).toEqual({path, matched: [matched[0]]});
    }
  });

  test('filter is only initialized on first display', async () => {
    const {ui} = await setup();
    btn('machineSettings-filter-axes').click();
    ui.display();
    expect(btn('machineSettings-filter-axes').classList.contains('btnOn')).toBe(true);
    expect(pane('/general').style.display).toBe('none');
  });

  test('configured count updates after changing a setting', async () => {
    const {s} = await setup();
    setters.get('/axes/x/steps')!('100');
    await flush();
    expect(s.get('/axes/x/steps')!.getValue()).toBe(100);
    expect(btn('machineSettings-filter-configured').textContent).toBe('Configured2');
    expect(pane('/axes/x').classList.contains('configuredPane')).toBe(true);
    expect(btn('/axes/x-reset').style.visibility).toBe('visible');
  });
});

describe('save mode (machine settings)', () => {
  test('changing a value marks dirty; save writes config and offers restart', async () => {
    const {s} = await setup();
    const save = btn('machineSettings-save');
    expect(save.classList.contains('settingsSaveDirty')).toBe(false);

    setters.get('/general/count')!('7');
    expect(s.get('/general/count')!.getValue()).toBe(7);
    expect(s.saveSetting).toHaveBeenCalledWith(s.get('/general/count'));
    await flush();
    expect(save.classList.contains('settingsSaveDirty')).toBe(true);

    save.click();
    await flush();
    expect(s.saveSettings).toHaveBeenCalledTimes(1);
    expect(save.classList.contains('settingsSaveDirty')).toBe(false);
    expect(lastConfirm()[0]).toBe('Settings saved. Restart FluidNC?');
    expect(httpMock).not.toHaveBeenCalled();

    const restartSpy = jest.spyOn(restartChannel, 'sendEvent');
    lastConfirm()[1]();
    expect(restartSpy).toHaveBeenCalled();
    expect(httpMock).toHaveBeenCalledWith('/command?plain=' + encodeURIComponent('[ESP444]RESTART'));
    restartSpy.mockRestore();
  });

  test('save failure shows Save Failed alert and stays dirty', async () => {
    const {s} = await setup();
    setters.get('/general/count')!('7');
    await flush();
    s.saveSettings.mockImplementationOnce(() => Promise.reject('disk full'));
    btn('machineSettings-save').click();
    await flush();
    expect(lastAlert()).toEqual(['Save Failed', 'Error disk full']);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(btn('machineSettings-save').classList.contains('settingsSaveDirty')).toBe(true);
  });

  test('an error thrown while saving is shown, not lost (bug 6)', async () => {
    const {s} = await setup();
    s.saveSettings.mockImplementationOnce(() => {
      throw new Error('__enabled field missing');
    });
    btn('machineSettings-save').click();
    await flush();
    expect(lastAlert()).toEqual(['Save Failed', 'Error Error: __enabled field missing']);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  test('Save is disabled while the settings are not loaded (bug 5)', async () => {
    const s = new FakeSettings();
    s.loadMock.mockImplementationOnce(() => Promise.reject('timeout'));
    const ui = new SettingsUI(s, 'machineSettings', PAGE_OPTIONS.machineSettings);
    document.body.replaceChildren(ui.create());
    ui.loadAndDisplay();
    await flush();
    expect(btn('machineSettings-save').disabled).toBe(true);
    expect(lastAlert()).toEqual(['Error', 'Cannot load the settings: timeout']);
    expect(pane('/general')).toBeNull();

    // the next visit loads them
    ui.loadAndDisplay();
    await flush();
    expect(btn('machineSettings-save').disabled).toBe(false);
    expect(pane('/general')).not.toBeNull();
  });

  test('reload without changes reloads immediately and rebuilds panes', async () => {
    const {s} = await setup();
    const oldPane = pane('/general');
    btn('machineSettings-reload').click();
    await flush();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(s.loadMock).toHaveBeenCalledTimes(2);
    expect(pane('/general')).not.toBe(oldPane);
    expect(pane('/general')).not.toBeNull();
  });

  test('reload with unsaved changes asks for confirmation', async () => {
    const {s} = await setup();
    setters.get('/general/count')!('7');
    await flush();
    btn('machineSettings-reload').click();
    expect(lastConfirm()[0]).toBe('Discard unsaved changes and reload settings?');
    expect(s.loadMock).toHaveBeenCalledTimes(1);
    lastConfirm()[1]();
    await flush();
    expect(s.loadMock).toHaveBeenCalledTimes(2);
    expect(s.get('/general/count')!.getValue()).toBe(5);
    expect(btn('machineSettings-save').classList.contains('settingsSaveDirty')).toBe(false);
  });

  test('reload failure shows Error alert', async () => {
    const {s} = await setup();
    s.loadMock.mockImplementationOnce(() => Promise.reject('timeout'));
    btn('machineSettings-reload').click();
    await flush();
    expect(lastAlert()).toEqual(['Error', 'timeout']);
  });

  test('reset group asks for confirmation and restores defaults', async () => {
    const {s} = await setup();
    expect(btn('/general-reset').style.visibility).toBe('visible');
    expect(btn('/axes/x-reset').style.visibility).toBe('hidden');
    s.get('/general/name')!.setValue('changed');
    const oldPane = pane('/general');

    btn('/general-reset').click();
    // groupName('/general') yields ' General' (leading space, collapsed when rendered)
    expect(lastConfirm()[0]).toBe(`Reset ${groupName('/general')} settings?`);
    expect(lastConfirm()[0].replace(/\s+/g, ' ')).toBe('Reset General settings?');
    expect(s.get('/general/count')!.getValue()).toBe(5);
    lastConfirm()[1]();

    expect(s.get('/general/count')!.getValue()).toBe(1);
    expect(s.get('/general/name')!.getValue()).toBe('abc');
    expect(pane('/general')).not.toBe(oldPane);
    expect(pillValue('/general/count')).toBe('1');
    expect((el('/general/name') as HTMLInputElement).value).toBe('abc');
    expect(btn('machineSettings-save').classList.contains('settingsSaveDirty')).toBe(true);
    expect(btn('machineSettings-filter-configured').textContent).toBe('Configured0');
  });

  test('group select change rebuilds pane with linked settings and marks dirty', async () => {
    const {s} = await setup();
    expect(el('/spindle/pwm/freq')).toBeNull();
    const sel = el('/spindle/_type') as HTMLSelectElement;
    const pwmIndex = (s.get('/spindle/_type') as SelectSetting).indexOf('pwm');
    sel.value = '' + pwmIndex;
    sel.dispatchEvent(new Event('change'));
    expect(s.get('/spindle/_type')!.getValue()).toBe('pwm');
    expect(s.saveSetting).not.toHaveBeenCalled();
    expect(el('/spindle/pwm/freq')).not.toBeNull();
    expect(btn('machineSettings-save').classList.contains('settingsSaveDirty')).toBe(true);
    expect(btn('machineSettings-filter-configured').textContent).toBe('Configured2');
  });
});

describe('value change handlers', () => {
  test('float, alphanumeric and pin setters update and save', async () => {
    const {s} = await setup();
    setters.get('/general/rate')!('3.25');
    expect(s.get('/general/rate')!.getValue()).toBe(3.25);
    setters.get('/general/ip')!('10.0.0.1');
    expect(s.get('/general/ip')!.getValue()).toBe('10.0.0.1');
    const pc: PinConfig = parsePinConfig('gpio.12:pu');
    setters.get('/general/pin')!(pc);
    expect(s.pinSetting('/general/pin').getValue().toString()).toBe(pc.toString());
    expect(s.saveSetting).toHaveBeenCalledTimes(3);
  });

  test('boolean toggle button flips value and label', async () => {
    const {s} = await setup();
    const b = btn('/general/on');
    b.click();
    expect(s.get('/general/on')!.getValue()).toBe(true);
    expect(toggleState('/general/on')).toBe('On');
    expect(b.classList.contains('btnOn')).toBe(true);
    b.click();
    expect(s.get('/general/on')!.getValue()).toBe(false);
    expect(toggleState('/general/on')).toBe('Off');
    expect(b.classList.contains('btnOn')).toBe(false);
    expect(s.saveSetting).toHaveBeenCalledTimes(2);
  });

  test('string input change updates and saves', async () => {
    const {s} = await setup();
    const input = el('/general/name') as HTMLInputElement;
    input.value = 'hello';
    input.dispatchEvent(new Event('change'));
    expect(s.get('/general/name')!.getValue()).toBe('hello');
    expect(s.saveSetting).toHaveBeenCalledWith(s.get('/general/name'));
  });

  test('select change updates and saves', async () => {
    const {s} = await setup();
    const sel = el('/general/mode') as HTMLSelectElement;
    sel.value = '0';
    sel.dispatchEvent(new Event('change'));
    expect(s.get('/general/mode')!.getValue()).toBe('a');
    expect(s.saveSetting).toHaveBeenCalledWith(s.get('/general/mode'));
  });

  test('auto mode saves immediately without dirty tracking', async () => {
    const {s} = await setup('preferences');
    setters.get('/general/count')!('9');
    await flush();
    expect(s.saveSetting).toHaveBeenCalledWith(s.get('/general/count'));
    expect(s.saveSettings).not.toHaveBeenCalled();
    expect(alertMock).not.toHaveBeenCalled();
  });

  test('validation failure undoes value, refreshes widget and alerts', async () => {
    const {s} = await setup();
    s.saveSetting.mockImplementationOnce(() => Promise.reject('out of range'));
    const input = el('/general/name') as HTMLInputElement;
    input.value = 'bad';
    input.dispatchEvent(new Event('change'));
    expect(s.get('/general/name')!.getValue()).toBe('bad');
    await flush();
    expect(s.get('/general/name')!.getValue()).toBe('abc');
    expect(input.value).toBe('abc');
    expect(lastAlert()).toEqual(['Set failed', 'Error out of range']);
    expect(btn('machineSettings-save').classList.contains('settingsSaveDirty')).toBe(false);
  });

  test('boolean validation failure reverts the toggle', async () => {
    const {s} = await setup('preferences');
    s.saveSetting.mockImplementationOnce(() => Promise.reject('nope'));
    btn('/general/on').click();
    await flush();
    expect(s.get('/general/on')!.getValue()).toBe(false);
    expect(toggleState('/general/on')).toBe('Off');
    expect(lastAlert()[0]).toBe('Set failed');
  });
});

describe('element references (no lookups by id)', () => {
  test('two pages with the same setting paths each update their own widgets', async () => {
    const a = new FakeSettings();
    const b = new FakeSettings();
    const uiA = new SettingsUI(a, 'pageA', {mode: 'auto'}, new EnableRule('/general/name', () => false));
    const uiB = new SettingsUI(b, 'pageB', {mode: 'auto'});
    // both in the page: the ids collide, so a lookup by id would find page A's widgets
    document.body.replaceChildren(uiA.create(), uiB.create());
    await a.load();
    await b.load();
    uiA.display();
    uiB.display();
    const inPage = (page: string, path: string) =>
      document.querySelector(`[id="${page}"] [id="${path}"]`) as HTMLInputElement;
    const labelIn = (page: string, path: string) =>
      document.querySelector(`[id="${page}"] [id="${path}_label"]`) as HTMLElement;

    // the enable rule of page A disables only page A's control and label
    expect(inPage('pageA', '/general/name').disabled).toBe(true);
    expect(labelIn('pageA', '/general/name').classList.contains('settingsLabelDisabled')).toBe(true);
    expect(inPage('pageB', '/general/name').disabled).toBe(false);
    expect(labelIn('pageB', '/general/name').classList.contains('settingsLabelDisabled')).toBe(false);

    b.get('/general/name')!.setValue('only b');
    uiB.display();
    expect(inPage('pageB', '/general/name').value).toBe('only b');
    expect(inPage('pageA', '/general/name').value).toBe('abc');
  });

  test('a page that is not in the document (another tab) is still created and updated', async () => {
    const s = new FakeSettings();
    const ui = new SettingsUI(s, 'machineSettings', PAGE_OPTIONS.machineSettings);
    const page = ui.create();  // never attached
    await s.load();
    ui.display();
    const name = page.querySelector('[id="/general/name"]') as HTMLInputElement;
    expect(name).not.toBeNull();
    s.get('/general/name')!.setValue('detached');
    ui.display();
    expect(name.value).toBe('detached');
  });

  test('a redrawn pane is the one that is updated, filtered and styled afterwards', async () => {
    const {s, ui} = await setup();
    const oldPane = pane('/spindle');
    const sel = el('/spindle/_type') as HTMLSelectElement;
    sel.value = '' + (s.get('/spindle/_type') as SelectSetting).indexOf('pwm');
    sel.dispatchEvent(new Event('change'));
    const newPane = pane('/spindle');
    expect(newPane).not.toBe(oldPane);
    expect(oldPane.isConnected).toBe(false);

    // the new pane's widgets follow the settings
    s.get('/spindle/pwm/freq')!.setValue(1234);
    ui.display();
    expect(pillValue('/spindle/pwm/freq')).toBe('1234');

    // and the filter hides the new pane, not the old one
    btn('machineSettings-filter-board').click();
    expect(newPane.style.display).toBe('none');
    btn('machineSettings-filter-spindle').click();
    expect(newPane.style.display).toBe('');

    // its Reset button shows, since the group is now modified
    expect(btn('/spindle-reset').style.visibility).toBe('visible');
  });
});

describe('restart mode (wifi)', () => {
  test('restart button confirms then restarts FluidNC', async () => {
    await setup('wifisettings');
    btn('wifisettings-restart').click();
    expect(lastConfirm()[0]).toBe('Restart FluidNC');
    expect(httpMock).not.toHaveBeenCalled();
    const restartSpy = jest.spyOn(restartChannel, 'sendEvent');
    lastConfirm()[1]();
    expect(restartSpy).toHaveBeenCalled();
    expect(httpMock).toHaveBeenCalledWith('/command?plain=%5BESP444%5DRESTART');
    restartSpy.mockRestore();
  });

  test('changes in restart mode do not mark anything dirty', async () => {
    const {s} = await setup('wifisettings');
    btn('/general/on').click();
    await flush();
    expect(s.saveSetting).toHaveBeenCalled();
    // pane is not re-created for non-group settings, value applied in place
    expect(toggleState('/general/on')).toBe('On');
  });
});

describe('select()', () => {
  test('creates options and reports changes', () => {
    const s = new SelectSetting('/s', 'b', [new SelectOption(0, 'a', 'Alpha'), new SelectOption(1, 'b', 'Beta')]);
    const onChange = jest.fn();
    const e = select('/s', {name: 'c'} as any, s, onChange);
    expect(Array.from(e.options).map(o => o.text)).toEqual(['Alpha', 'Beta']);
    expect(e.value).toBe('1');
    e.value = '0';
    e.dispatchEvent(new Event('change'));
    expect(s.getValue()).toBe('a');
    expect(onChange).toHaveBeenCalledWith('a');
  });

  test('works without onChange', () => {
    const s = new SelectSetting('/s', 'a', [new SelectOption(0, 'a', 'A'), new SelectOption(1, 'b', 'B')]);
    const e = select('/s', {name: 'c'} as any, s);
    e.value = '1';
    e.dispatchEvent(new Event('change'));
    expect(s.getValue()).toBe('b');
  });
});
