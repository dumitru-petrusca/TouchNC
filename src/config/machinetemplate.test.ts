// The FluidNC machine template ([B4]): its schema is kept in a golden file, so that every change to the keys,
// defaults, ranges, options or pin capabilities TouchNC offers is a deliberate one.
// Run with UPDATE_TEMPLATE_GOLDEN=1 to rewrite the golden file after an intended change.
import * as fs from 'fs';
import * as path from 'path';
import {MachineSettings} from './machinesettings';
import {
  AlphanumericSetting, BooleanSetting, FloatSetting, IntegerSetting, PinSetting, SelectSetting, Setting, SettingAttr,
  SettingGroup, settingName, StringSetting,
} from './settings';
import {esp32, NO_PIN_TEXT, PinCap} from './esp32';

const GOLDEN = path.join(process.cwd(), 'spec/ref/machine-template.json');

function names(bits: number, e: any): string[] {
  return Object.keys(e).filter(k => isNaN(Number(k)) && (bits & e[k]) != 0);
}

function settingJson(s: Setting<any, any>): any {
  const j: any = {path: s.path, name: s.name};
  if (s instanceof SelectSetting) {
    j.type = 'select';
    j.default = s.defaultValue;
    j.options = s.options.map(o => ({id: o.id, value: o.value, text: o.text}));
  } else if (s instanceof IntegerSetting || s instanceof FloatSetting) {
    Object.assign(j, {type: s instanceof IntegerSetting ? 'int' : 'float', default: s.defaultValue, min: s.min, max: s.max});
  } else if (s instanceof StringSetting) {
    Object.assign(j, {type: 'string', default: s.defaultValue, minLen: s.min, maxLen: s.max});
  } else if (s instanceof BooleanSetting) {
    Object.assign(j, {type: 'bool', default: s.defaultValue});
  } else if (s instanceof PinSetting) {
    Object.assign(j, {type: 'pin', default: NO_PIN_TEXT, caps: names(s.caps, PinCap)});
  } else if (s instanceof AlphanumericSetting) {
    Object.assign(j, {type: 'AlphanumericSetting', default: s.defaultValue});
  }
  if (s.sparse) {
    j.sparse = true;
  }
  return j;
}

function groupJson(g: SettingGroup): any {
  const j: any = {path: g.path || '/', name: g.name};
  if (g.attributes) {
    j.attributes = names(g.attributes, SettingAttr).filter(n => n != 'DEFAULT');
  }
  if (g.settings.length) {
    j.settings = g.settings.map(settingJson);
  }
  if (g.groups.length) {
    j.groups = g.groups.map(groupJson);
  }
  return j;
}

export function templateJson(): string {
  const ms = new MachineSettings(true);
  return JSON.stringify(groupJson(ms.parseSettings('')), null, 2) + '\n';
}

test('[B4] [R81] the machine template matches its golden schema', () => {
  const actual = templateJson();
  if (process.env.UPDATE_TEMPLATE_GOLDEN) {
    fs.writeFileSync(GOLDEN, actual);
  }
  expect(actual).toBe(fs.readFileSync(GOLDEN, 'utf-8'));
});

const template = () => new MachineSettings(true).parseSettings('');
const options = (root: SettingGroup, path: string) =>
  (root.getSetting(path.toLowerCase()) as SelectSetting).options.map(o => o.value);
const bundledMill = () => fs.readFileSync(path.join(process.cwd(), 'test_files/mill/localfs/config.yaml'), 'utf-8');

function load(yaml: string): MachineSettings {
  const ms = new MachineSettings();
  ms.settings = ms.parseSettings(yaml);
  return ms;
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

test('[E403] [R380] the template has the keys FluidNC reads and none of those it rejects', () => {
  const root = template();
  const has = (p: string) => root.getSetting(p.toLowerCase()) != undefined;
  const added = [
    '/probe/probe_hard_limit', '/axes/x/idle_disable', '/axes/c/idle_disable', '/control/single_block_pin',
    '/status_outputs/door_pin', '/i2so/min_pulse_us', '/i2so/oe_pin', '/uart1/cts_pin', '/uart2/passthrough_baud',
    '/uart2/passthrough_mode', '/ethernet/cs_pin', '/ethernet/int_pin', '/ethernet/rst_pin', '/ethernet/phy_type',
    '/ethernet/phy_addr', '/ethernet/frequency_hz', '/kinematics/CoreXY/x_scaler', '/kinematics/parallel_delta/up_degrees',
    '/OnOff/direction_pin', '/Relay/direction_pin', '/HBridge/s0_with_disable', '/DAC/output_pin',
    '/Huanyang/debug', '/Huanyang/poll_ms', '/Huanyang/retries', '/Huanyang/disable_with_s0', '/DanfossVLT2800/poll_ms',
    '/ModbusVFD/safety_polling', '/ModbusVFD/model', '/MollomG70/min_RPM', '/FolinnBD600/max_RPM', '/H2A/cw_cmd',
    '/H100/ccw_cmd', '/YL620/off_cmd', '/SiemensV20/set_rpm_cmd', '/NowForever/get_min_rpm_cmd',
    '/DeltaMS300/get_max_rpm_cmd', '/DeltaMS300/get_rpm_cmd', '/PlasmaSpindle/enable_pin', '/PlasmaSpindle/arc_ok_pin',
    '/PlasmaSpindle/arc_wait_ms', '/axes/x/motor0/tmc_2209/shared_address_write_only', '/axes/x/motor0/tmc_2209/addr',
    '/axes/x/motor0/tmc_2130/homing_amps', '/axes/x/motor0/tmc_5160/stallguard_seek', '/axes/x/motor0/tmc_2160/tpfd',
    '/axes/y/motor1/tmc_5160Pro/CHOPCONF', '/axes/y/motor1/tmc_2160Pro/IHOLD_IRUN', '/axes/z/motor0/tmc_2208/toff_coolstep',
    '/axes/z/motor0/unipolar/phase3_pin', '/axes/z/motor0/unipolar/half_step', '/axes/a/motor0/rc_servo/timer_ms',
    '/axes/b/motor0/solenoid/pull_ms', '/axes/c/motor1/dynamixel2/count_max',
    '/w5500/wol_mac',  // being ported to the branch ([R377])
  ];
  const removed = [
    '/oled/width', '/uart3/baud', '/Laser/spinup_ms', '/Laser/spindown_ms', '/PlasmaSpindle/spinup_ms',
    '/kinematics/parallel_delta/homing_mpos_radians', '/kinematics/parallel_delta/soft_limits',
    '/kinematics/parallel_delta/max_z_mm', '/DanfossVLT2800/cw_cmd', '/DanfossVLT2800/safety_polling',
    '/extenders/pinextender0/pca9539/busId', '/rgbled/pin',
  ];
  expect(added.filter(p => !has(p))).toEqual([]);
  expect(removed.filter(has)).toEqual([]);
  expect(root.getGroup('/oled')).toBeUndefined();
  expect(root.getGroup('/uart3')).toBeUndefined();

  expect(options(root, '/axes/x/motor0/_type')).toEqual(['NONE', 'standard_stepper', 'stepstick', 'tmc_2130', 'tmc_2160',
    'tmc_2160Pro', 'tmc_5160', 'tmc_5160Pro', 'tmc_2208', 'tmc_2209', 'rc_servo', 'solenoid', 'dynamixel2', 'unipolar',
    'null_motor']);
  expect(options(root, '/_type')).toEqual(['NONE', 'NoSpindle', 'DAC', 'H100', 'Huanyang', 'YL620', 'SiemensV20',
    'NowForever', 'H2A', 'DanfossVLT2800', 'ModbusVFD', 'DeltaMS300', 'FolinnBD600', 'MollomG70', 'PWM', 'BESC', 'Laser',
    '10V', 'HBridge', 'OnOff', 'Relay', 'PlasmaSpindle']);
  expect(options(root, '/kinematics/_type')).toEqual(['NONE', 'Cartesian', 'midtbot', 'CoreXY', 'WallPlotter', 'parallel_delta']);
});

test('[E404] [R381] defaults, ranges and pin capabilities are those of FluidNC', () => {
  const root = template();
  const get = (p: string) => root.getSetting<any>(p.toLowerCase())!;
  for (const spindle of ['PWM', 'Laser', 'Huanyang', 'OnOff', 'PlasmaSpindle']) {
    expect([spindle, get(`/${spindle}/tool_num`).defaultValue, get(`/${spindle}/s0_with_disable`).defaultValue,
      get(`/${spindle}/speed_map`).defaultValue]).toEqual([spindle, 0, false, '']);
  }
  expect(get('/kinematics/parallel_delta/use_servos').defaultValue).toBe(false);
  const ppr = get('/axes/x/mpg/pulses_per_rev');
  expect([ppr instanceof FloatSetting, ppr.defaultValue]).toEqual([true, 500]);
  const uartNum = get('/H100/uart_num') as IntegerSetting;
  expect([uartNum.defaultValue, uartNum.min, uartNum.max]).toEqual([-1, -1, 2]);
  expect(options(root, '/parking/axis')).toEqual(['X', 'Y', 'Z', 'A', 'B', 'C']);
  expect(options(root, '/uart1/mode')).toHaveLength(36);
  expect(options(root, '/uart1/mode')).toEqual(expect.arrayContaining(['8N1', '8E1', '7O2', '5N1.5']));
  expect(get('/uart1/passthrough_mode').defaultValue).toBe('8E1');
  expect(options(root, '/i2so/min_pulse_us')).toEqual(['1', '2', '4']);
  expect(options(root, '/stepping/engine')).toEqual(['Timed', 'RMT', 'I2S_STATIC', 'I2S_STREAM']);
  expect(options(root, '/ethernet/phy_type')).toEqual(['w5500', 'ksz8851', 'dm9051']);

  // outputs offer only pins that can drive an output
  const outputs = ['/axes/x/motor0/standard_stepper/disable_pin', '/axes/x/motor0/stepstick/reset_pin',
    '/axes/shared_stepper_disable_pin', '/axes/shared_stepper_reset_pin', '/BESC/enable_pin', '/BESC/direction_pin',
    '/10V/forward_pin', '/10V/reverse_pin', '/10V/direction_pin', '/10V/enable_pin', '/Laser/enable_pin',
    '/HBridge/enable_pin', '/OnOff/enable_pin', '/PWM/enable_pin'];
  expect(outputs.filter(p => ((get(p) as PinSetting).caps & PinCap.Output) == 0 || ((get(p) as PinSetting).caps & PinCap.Input) != 0)).toEqual([]);
  // MISO is an input (gpio.34-39 allowed), MOSI an output
  const offered = (p: string) => [...esp32.getPins((get(p) as PinSetting).caps)].filter(pin => pin.hasCaps(PinCap.GPIO)).map(pin => pin.number);
  for (const bus of ['spi', 'vspi']) {
    expect(offered(`/${bus}/miso_pin`)).toEqual(expect.arrayContaining([19, 34, 39]));
    expect(offered(`/${bus}/mosi_pin`)).toEqual(expect.arrayContaining([23]));
    expect(offered(`/${bus}/mosi_pin`)).not.toEqual(expect.arrayContaining([34]));
  }
  // the DAC spindle needs a DAC pin
  expect(offered('/DAC/output_pin')).toEqual([25, 26]);
});

test('[E402] [R379] enum values are matched like FluidNC does and saved as written', () => {
  const yaml = 'stepping:\n  engine: RMT_ENGINE\n\nuart1:\n  mode: 8n1\n\nparking:\n  axis: a\n';
  const ms = load(yaml);
  expect(ms.get('/stepping/engine')!.getValue()).toBe('RMT');
  expect(ms.get('/uart1/mode')!.getValue()).toBe('8N1');
  expect(ms.get('/parking/axis')!.getValue()).toBe('A');
  expect(ms.serializeSettings()).toBe(yaml);

  const engine = (text: string) => load(`stepping:\n  engine: ${text}\n`).get('/stepping/engine')!.getValue();
  expect(['TIMED', 'timed', 'RMT', 'I2S_STATIC', 'i2s_stream', 'Foo'].map(engine))
    .toEqual(['Timed', 'Timed', 'RMT', 'I2S_STATIC', 'I2S_STREAM', 'Foo']);
  expect(load(bundledMill()).get('/stepping/engine')!.getValue()).toBe('I2S_STATIC');
  // only the engine matches by prefix
  expect(load('uart1:\n  mode: 8N1X\n').get('/uart1/mode')!.getValue()).toBe('8N1X');
});

test('[E401] [R378] a newly chosen group leaves out keys whose FluidNC default depends on the type', () => {
  const ms = load('PWM:\n  output_pin: gpio.4\n');
  ms.get('/_type')!.setValue('Huanyang');
  let out = ms.serializeSettings();
  expect(out).toContain('Huanyang:\n');
  expect(out).toContain('  poll_ms: 250\n');
  for (const key of ['speed_map', 'safety_polling', 'model', 'min_RPM', 'max_RPM', 'cw_cmd', 'get_rpm_cmd']) {
    expect([key, out.includes(`  ${key}:`)]).toEqual([key, false]);
  }
  ms.get('/Huanyang/cw_cmd')!.setValue('06 2000 0001');
  ms.get('/Huanyang/max_RPM')!.setValue(24000);
  out = ms.serializeSettings();
  expect(out).toContain('  cw_cmd: 06 2000 0001\n');
  expect(out).toContain('  max_RPM: 24000\n');
  expect(out).not.toContain('min_RPM');

  // a TMC SPI driver: stallguard_seek follows stallguard unless set
  ms.get('/axes/x/motor0/_type')!.setValue('tmc_5160');
  out = ms.serializeSettings();
  expect(out).toContain('      tmc_5160:\n');
  expect(out).toContain('        stallguard: 0\n');
  expect(out).not.toContain('stallguard_seek');

  // the step engine's default depends on the board
  const stepping = load('name: x\n');
  stepping.get('/stepping/idle_ms')!.setValue(100);
  out = stepping.serializeSettings();
  expect(out).toContain('  idle_ms: 100\n');
  expect(out).not.toContain('engine');
});

test('[E422] [R378] [R380] each axis has resonance_bands_mm_per_min: text, empty by default, written only once set', () => {
  const root = template();
  const keys = root.getGroup('/axes/x')!.settings.map(s => s.path);
  expect(keys.indexOf('/axes/x/resonance_bands_mm_per_min')).toBe(keys.indexOf('/axes/x/idle_disable') + 1);
  const bands = root.getSetting('/axes/x/resonance_bands_mm_per_min')!;
  expect(bands).toBeInstanceOf(StringSetting);
  expect(bands.getValue()).toBe('');
  expect(bands.name).toBe('Resonance Bands (mm/min)');
  expect(settingName('/axes/x/resonance_bands_mm_per_min')).toBe('Resonance Bands (mm/min)');
  const ms = load('name: x\n');
  ms.get('/axes/x/steps_per_mm')!.setValue(800);
  let out = ms.serializeSettings();
  expect(out).toContain('steps_per_mm: 800');
  expect(out).not.toContain('resonance_bands');
  ms.get('/axes/x/resonance_bands_mm_per_min')!.setValue('15.85-17.85 180-200');
  out = ms.serializeSettings();
  expect(out).toContain('    resonance_bands_mm_per_min: 15.85-17.85 180-200\n');
});


test('[R377] the Wake-on-LAN MAC is text (not the IP keypad) and is written as typed, with - or :', () => {
  const mac = template().getSetting('/w5500/wol_mac')!;
  expect(mac).toBeInstanceOf(StringSetting);
  expect(mac.getValue()).toBe('');
  const ms = load('name: x\nw5500:\n  ip: 192.168.2.2\n');
  ms.get('/w5500/wol_mac')!.setValue('00-1B-21-AA-BB-CC');
  expect(ms.serializeSettings()).toContain('  wol_mac: 00-1B-21-AA-BB-CC\n');
});
