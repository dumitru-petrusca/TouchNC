import {alpha, AlphanumericSetting, bool, BooleanSetting, cloneSetting, float, float_, FloatSetting, group, GroupSetting, groupName, int, int_, IntegerSetting, pin, select, SelectSetting, SettingAttr, SettingGroup, settingName, Settings, string, StringSetting} from './settings';
import {PinCap} from './esp32';

test('pin validation', () => {
  let p = pin(PinCap.Input);
  expect(p.validate("gpio.32")).toBe(true)
  expect(p.validate("gpio.32:low")).toBe(true)
  expect(p.validate("gpio.32:high")).toBe(true)
  expect(p.validate("gpio.32:pu:high")).toBe(true)
  expect(p.validate("gpio.32:pd:low")).toBe(true)
  expect(p.validate("gpio.32:pd")).toBe(true)
  expect(p.validate("gpio.32:pd:")).toBe(false)
  expect(p.validate("gpio.132")).toBe(false)
});

test('[R377] settingName', () => {
  expect(settingName("atc_manual/probe_seek_rate_mm_per_min")).toBe("Probe Seek Rate (mm/min)")
  expect(settingName("atc_manual/change_mpos_mm")).toBe("Change Mpos (mm)")
  expect(settingName("coolant/delay_ms")).toBe("Delay (ms)")
  // [R82] bus and pin acronyms are capitalized
  expect(settingName("vspi/miso_pin")).toBe("MISO Pin")
  expect(settingName("spi/mosi_pin")).toBe("MOSI Pin")
  expect(settingName("spi/sck_pin")).toBe("SCK Pin")
  expect(settingName("sdcard/cs_pin")).toBe("CS Pin")
  expect(settingName("uart1/rxd_pin")).toBe("RXD Pin")
  expect(settingName("i2so/ws_pin")).toBe("WS Pin")
  expect(settingName("sdcard/frequency_hz")).toBe("Frequency (Hz)")
  expect(settingName("w5500/wol_mac")).toBe("Wake-on-LAN MAC")  // [R377]
});

test('[R380] FluidNC driver, spindle and bus names read well', () => {
  expect(["tmc_2209", "tmc_5160Pro", "rc_servo", "null_motor", "dynamixel2", "PlasmaSpindle", "ModbusVFD", "MollomG70", "/ethernet"]
    .map(groupName))
    .toEqual(["TMC 2209", "TMC 5160 Pro", "RC Servo", "Null Motor", "Dynamixel 2", "Plasma", "Modbus VFD", "Mollom G70", "Ethernet"])
  expect(["ethernet/phy_type", "ethernet/int_pin", "uart1/cts_pin", "i2so/oe_pin", "H100/min_RPM", "H100/get_rpm_cmd",
    "H100/modbus_id", "tmc_2209/run_amps", "tmc_2209/r_sense_ohms", "tmc_2209/toff_stealthchop", "solenoid/hold_percent",
    "parallel_delta/up_degrees", "PlasmaSpindle/arc_ok_pin"].map(settingName))
    .toEqual(["PHY Type", "Interrupt Pin", "CTS Pin", "OE Pin", "Min RPM", "Get RPM Command", "Modbus ID", "Run (A)",
      "R Sense (\u03A9)", "TOFF StealthChop", "Hold (%)", "Up Angle (\u00B0)", "Arc OK Pin"])
});

test('groupName', () => {
  expect(groupName("/axes/x/motor0/driver")).toBe("X Motor 0 Driver")
  expect(groupName("/vspi")).toBe("VSPI")
  expect(groupName("/sdcard")).toBe("SD Card")
  expect(groupName("/axes/x/mpg")).toBe("X MPG")
});

test('pin validation accepts options in any order (bug 20)', () => {
  let p = pin(PinCap.Input);
  expect(p.validate("gpio.32:low:pu")).toBe(true)
  expect(p.validate("gpio.32:pu:pd")).toBe(false)
  expect(p.validate("gpio.32:low:high")).toBe(false)
  expect(p.validate("gpio.32:foo")).toBe(false)
});

test('each setting reads its own config.yaml values', () => {
  expect(int(0, 0, 10).parse("7")).toBe(7)
  expect(float(0, 0, 10).parse("1500.0")).toBe(1500)
  expect(bool(false).parse("true")).toBe(true)
  expect(bool(true).parse("false")).toBe(false)
  expect(string("", 0, 10).parse("a b")).toBe("a b")
  expect(alpha("").parse("1.2.3.4")).toBe("1.2.3.4")
  expect(select("a", ["a", "b"]).parse("b")).toBe("b")
  expect(pin(PinCap.Input).parse("gpio.32:low").active).toBe("low")
});

test('load marks the setting as configured', () => {
  const s = int(5, 0, 10)
  expect(s.isConfigured()).toBe(false)
  s.load("5")
  expect(s.getValue()).toBe(5)
  expect(s.isConfigured()).toBe(true)
});

test('yamlValue keeps the text from the file when it means the same value', () => {
  const f = float(0, 0, 10000).setValue(1500)
  expect(f.yamlValue("1500.0")).toBe("1500.0")
  expect(f.yamlValue("1500.5")).toBe("1500")
  expect(f.yamlValue(undefined)).toBe("1500")
  const p = pin(PinCap.Input).setValue("gpio.32:pu:low")
  expect(p.yamlValue("gpio.32:low:pu")).toBe("gpio.32:low:pu")
  expect(p.yamlValue("no_pin")).toBe("gpio.32:pu:low")
  expect(pin(PinCap.Input).yamlValue("")).toBe("")
  // a number we can't read stays as written
  const i = int(0, 0, 10)
  i.load("abc")
  expect(i.yamlValue("abc")).toBe("abc")
});

test('clone copies kind, limits and value', () => {
  const i = int_("/a/i", 3, 1, 9).setValue(4)
  const c = i.clone()
  expect(c).toBeInstanceOf(IntegerSetting)
  expect([c.path, c.defaultValue, c.min, c.max, c.getValue()]).toEqual(["/a/i", 3, 1, 9, 4])
  const f = cloneSetting(float_("/a/f", 1, 0.5, 2))
  expect(f).toBeInstanceOf(FloatSetting)
  expect([f.min, f.max]).toEqual([0.5, 2])
  expect(cloneSetting(bool(true))).toBeInstanceOf(BooleanSetting)
  expect(cloneSetting(string("x", 0, 5))).toBeInstanceOf(StringSetting)
  expect(cloneSetting(alpha("1.1.1.1"))).toBeInstanceOf(AlphanumericSetting)
  expect(cloneSetting(select("a", ["a", "b"])).options.length).toBe(2)
  expect(cloneSetting(pin(PinCap.Output)).caps).toBe(PinCap.Output)
  const g = group("/atc", SettingAttr.VIRTUAL).clone()
  expect(g).toBeInstanceOf(GroupSetting)
  expect([g.groupPath, g.attr]).toEqual(["/atc", SettingAttr.VIRTUAL])
});

test('only pin settings report a used pin, only group settings have linked settings', () => {
  expect(int(0, 0, 1).usedPin()).toBeUndefined()
  expect(pin(PinCap.Input).setValue("gpio.32").usedPin()!.toString()).toBe("gpio.32")
  expect(bool(true).linkedSettings()).toEqual([])
});

describe('parseSetting of an [ESP400] choice (T: B)', () => {
  class TestSettings extends Settings {
    protected loadSettings = () => Promise.reject('unused')
    saveSetting = () => Promise.resolve()
    saveSettings = () => Promise.resolve()
  }
  const parse = (s: any) => new TestSettings().parseSetting(s)

  test('False/True options make a boolean', () => {
    let s = parse({P: 'Telnet/Enable', T: 'B', V: '1', O: [{'True': '1'}, {'False': '0'}]})
    expect(s).toBeInstanceOf(BooleanSetting)
    expect(s.getValue()).toBe(true)
    expect(parse({P: 'Telnet/Enable', T: 'B', V: 0, O: [{'False': 0}, {'True': 1}]}).getValue()).toBe(false)
  })

  test('other options make a select, ordered by id, with the chosen one as value', () => {
    let s = parse({P: 'Sta/IPMode', T: 'B', V: '1', O: [{'Static': '1'}, {'DHCP': '0'}]})
    expect(s).toBeInstanceOf(SelectSetting)
    expect(s.getValue()).toBe('Static')
    expect((s as SelectSetting).options.map(o => o.value)).toEqual(['DHCP', 'Static'])
    // ids as numbers, a string V
    expect(parse({P: 'WiFi/Mode', T: 'B', V: '2', O: [{'Off': 0}, {'STA': 1}, {'AP': 2}]}).getValue()).toBe('AP')
  })
})

describe('Settings.get', () => {
  class TestSettings extends Settings {
    protected loadSettings = () => Promise.reject('unused')
    saveSetting = () => Promise.resolve()
    saveSettings = () => Promise.resolve()
  }
  const tree = (value: number) => {
    const root = new SettingGroup('', SettingAttr.VIRTUAL);
    const axes = new SettingGroup('/axes', SettingAttr.VIRTUAL);
    axes.settings.push(int_('/axes/X/Steps', value, 0, 1000));
    root.groups.push(axes);
    return root;
  };

  test('[N2] finds a setting case-insensitively, walking the tree once per setting and tree', () => {
    const s = new TestSettings();
    expect(s.get('/axes/x/steps')).toBeUndefined();  // not loaded
    s.settings = tree(1);
    const walk = jest.spyOn(s.settings, 'getSetting');
    expect(s.get('/axes/x/steps')?.getValue()).toBe(1);
    expect(s.get('/AXES/X/STEPS')?.getValue()).toBe(1);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(s.get('/axes/y/steps')).toBeUndefined();
    s.settings = tree(2);  // reloaded: a new tree
    expect(s.get('/axes/x/steps')?.getValue()).toBe(2);
  });
});
