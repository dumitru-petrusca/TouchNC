// Golden-file round-trip tests for config.yaml: load a realistic file, save it, and compare the output.
// Saving must never lose what the settings template doesn't know (TMC drivers, A/B/C axes, extenders,
// comments), and must not change lines the user didn't edit.
import * as fs from 'fs';
import * as path from 'path';
import {MachineSettings} from './machinesettings';
import {configYaml} from './yaml.test';
import {GroupSetting, PinSetting} from './settings';
import {sendHttpRequest, writeFile} from '../http/http';

jest.mock('../http/http', () => ({
  sendHttpRequest: jest.fn(),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {warning: jest.fn()}}));
const httpMock = sendHttpRequest as jest.Mock;
const writeMock = writeFile as jest.Mock;

const testdata = (name: string) => fs.readFileSync(path.join(process.cwd(), 'src/config/testdata', name), 'utf-8');
const bundled = (machine: string) => fs.readFileSync(path.join(process.cwd(), 'test_files', machine, 'localfs/config.yaml'), 'utf-8');

function load(yaml: string): MachineSettings {
  const ms = new MachineSettings();
  ms.settings = ms.parseSettings(yaml);
  return ms;
}

// unknown keys are reported on the console, and saving logs the file
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('unchanged load and save gives back the same file', () => {
  test.each([
    ['6 Pack with TMC drivers, A/B/C axes, 10V spindle', () => testdata('sixpack_tmc.yaml')],
    ['bundled mill config', () => bundled('mill')],
    ['bundled lathe config', () => bundled('lathe')],
    ['demo config', () => configYaml],
  ])('%s', (_, yaml) => {
    const input = yaml();
    expect(load(input).serializeSettings()).toBe(input);
  });

  test('CRLF line endings are kept', () => {
    const input = bundled('lathe').replace(/\r?\n/g, '\r\n');
    expect(load(input).serializeSettings()).toBe(input);
  });
});

describe('values are read correctly', () => {
  const ms = () => load(testdata('sixpack_tmc.yaml'));

  test("'##' banner comments are comments, not disabled keys (bug 22)", () => {
    const s = ms();
    expect(s.get('/axes/y/max_travel_mm')!.getValue()).toBe(450);
    expect(s.pinSetting('/axes/y/motor0/limit_neg_pin').stringValue()).toBe('gpio.35:low');
    expect(s.get('/axes/x/motor0/pulloff_mm')!.getValue()).toBe(1);
  });

  test('pin options in any order (bug 20)', () => {
    const p = ms().pinSetting('/axes/x/motor0/limit_neg_pin');
    expect(p.bias()).toBe('pu');
    expect(p.active()).toBe('low');
    expect(p.pin().toString()).toBe('gpio.33');
  });

  test('lowercase no_pin, void and empty pins are NO_PIN (bug 5)', () => {
    const s = ms();
    for (const p of ['/axes/x/motor0/limit_pos_pin', '/axes/x/motor0/limit_all_pin', '/probe/toolsetter_pin',
      '/control/reset_pin', '/axes/z/motor0/stepstick/ms2_pin']) {
      expect(s.pinSetting(p).pin().number).toBe(-1);
    }
  });

  test('i2so.16-31 and uart_channel2 pins (bug 19)', () => {
    const s = ms();
    expect(s.pinSetting('/axes/z/motor0/stepstick/step_pin').stringValue()).toBe('i2so.20');
    expect(s.pinSetting('/axes/z/motor0/stepstick/ms1_pin').stringValue()).toBe('i2so.23');
    expect(s.pinSetting('/10V/forward_pin').stringValue()).toBe('i2so.28');
    expect(s.pinSetting('/10V/enable_pin').stringValue()).toBe('uart_channel2.5');
    expect(s.pinSetting('/coolant/flood_pin').stringValue()).toBe('uart_channel2.6');
    expect(s.pinSetting('/coolant/mist_pin').stringValue()).toBe('i2so.30');
  });

  test('the 10V spindle is recognised under its FluidNC name (bug 4)', () => {
    const s = ms();
    expect(s.get('/_type')!.getValue()).toBe('10V');
    expect(s.get('/10V/spinup_ms')!.getValue()).toBe(3000);
  });
});

describe('edits change only what was edited', () => {
  test('editing a 6 Pack config keeps everything the template does not know', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.get('/axes/x/max_travel_mm')!.setValue(310);
    ms.get('/coolant/delay_ms')!.setValue(5);
    ms.get('/axes/y/motor0/limit_pos_pin')!.setValue('uart_channel2.4:low');
    ms.get('/axes/z/motor0/_type')!.setValue('standard_stepper');
    ms.get('/arc_tolerance_mm')!.setValue(0.01);
    ms.get('/probe/hard_stop')!.setValue(true);
    expect(ms.serializeSettings()).toBe(testdata('sixpack_tmc.edited.yaml'));
  });

  test('editing the bundled mill config', () => {
    const ms = load(bundled('mill'));
    ms.get('/name')!.setValue('My Mill');
    ms.get('/axes/x/soft_limits')!.setValue(true);
    ms.get('/axes/z/homing/cycle')!.setValue(1);
    expect(ms.serializeSettings()).toBe(testdata('mill.edited.yaml'));
  });

  test('a pin written as low:pu keeps its spelling unless it changes', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    const pin = ms.pinSetting('/axes/x/motor0/limit_neg_pin') as PinSetting;
    pin.setValue(pin.getValue());
    expect(ms.serializeSettings()).toContain('limit_neg_pin: gpio.33:low:pu\n');
    pin.setValue('gpio.33:pd:low');
    expect(ms.serializeSettings()).toContain('limit_neg_pin: gpio.33:pd:low\n');
  });

  test('choosing a known driver replaces an unknown one in the same motor', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.get('/axes/x/motor0/_type')!.setValue('stepstick');
    const out = ms.serializeSettings();
    const x = out.substring(out.indexOf('\n  x:'), out.indexOf('\n  y:'));
    expect(x).not.toContain('tmc_2209');
    expect(x).toContain('      stepstick:\n');
    // other motors keep their TMC drivers
    expect(out.match(/tmc_2209:/g)!.length).toBe(1);
  });
});

describe('spindles', () => {
  test('spindle types use the FluidNC names 10V and NoSpindle (bug 4)', () => {
    const ms = load(configYaml);
    const type = ms.get('/_type') as GroupSetting;
    expect(type.options.map(o => o.value)).toEqual(expect.arrayContaining(['10V', 'NoSpindle']));
    expect(type.options.map(o => o.value)).not.toEqual(expect.arrayContaining(['_10v', 'Null']));
    type.setValue('NoSpindle');
    const out = ms.serializeSettings();
    expect(out).toContain('\nNoSpindle: { }\n');
    expect(out).not.toContain('PWM:');
  });

  test('switching from 10V to PWM writes PWM in place of 10V', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.get('/_type')!.setValue('PWM');
    const out = ms.serializeSettings();
    expect(out).not.toContain('10V:');
    expect(out).toContain('\nPWM:\n  pwm_hz: 5000\n  direction_pin: NO_PIN\n  output_pin: gpio.26\n');
    expect(out).toContain('  spinup_ms: 3000\n');
    // nothing before it changed
    const original = testdata('sixpack_tmc.yaml');
    const i = original.indexOf('10V:');
    expect(out.substring(0, i)).toBe(original.substring(0, i));
    expect(out.substring(i)).toMatch(/^PWM:\n(  .*\n)+\nprobe:\n/);
  });

  test('several spindle sections are kept when the spindle type is not changed', () => {
    const input = 'PWM:\n  output_pin: gpio.4\n\nLaser:\n  output_pin: gpio.5\n';
    expect(load(input).serializeSettings()).toBe(input);
  });
});

describe('nested groups (bug 6)', () => {
  test('a driver for a motor that is not in the file', () => {
    const ms = load(configYaml);
    ms.get('/axes/x/motor1/_type')!.setValue('stepstick');
    ms.get('/axes/x/motor1/stepstick/step_pin')!.setValue('i2so.5');
    const out = ms.serializeSettings();
    expect(out).toContain(`        reset_pin: NO_PIN

    motor1:

      stepstick:
        step_pin: i2so.5
        direction_pin: NO_PIN
`);
    expect(load(out).pinSetting('/axes/x/motor1/stepstick/step_pin').stringValue()).toBe('i2so.5');
  });

  test('resetting an axis removes its own keys and keeps its homing, motors and unknown keys', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.settings!.getGroup('/axes/x')!.resetToDefault();
    const out = ms.serializeSettings();
    const x = out.substring(out.indexOf('\n  x:'), out.indexOf('\n  y:'));
    expect(x).not.toContain('steps_per_mm');
    expect(x).not.toContain('max_travel_mm');
    expect(x).toContain('    homing:\n      cycle: 2\n');
    expect(x).toContain('      tmc_2209:\n');
  });

  test('resetting a whole group removes it', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.settings!.getGroup('/coolant')!.resetToDefault();
    expect(ms.serializeSettings()).not.toContain('coolant:');
  });

  test('resetting the spindle removes the spindle section', () => {
    const ms = load(testdata('sixpack_tmc.yaml'));
    ms.settings!.getGroup('/spindle')!.resetToDefault();
    expect(ms.serializeSettings()).not.toContain('10V:');
  });
});

describe('loading and saving through the controller', () => {
  beforeEach(() => {
    httpMock.mockReset();
    writeMock.mockClear();
  });

  test('a failed load leaves the settings unloaded and they cannot be saved (bug 5)', async () => {
    httpMock.mockReturnValue(Promise.reject('timeout'));
    const ms = new MachineSettings();
    await expect(ms.load()).rejects.toBe('timeout');
    expect(ms.settings).toBeUndefined();
    await expect(ms.saveSettings()).rejects.toThrow('The machine settings are not loaded');
    expect(writeMock).not.toHaveBeenCalled();

    // the next load tries again
    httpMock.mockReturnValue(Promise.resolve(configYaml));
    await ms.load();
    expect(ms.get('/name')!.getValue()).toBe('Demo');
  });

  test('a config that cannot be read is not replaced by an empty one (bug 5)', async () => {
    httpMock.mockReturnValue(Promise.resolve('name: x\nfoo: 1\n'));
    const ms = new MachineSettings(true);
    await expect(ms.load()).rejects.toThrow('Cannot find setting /foo');
    expect(ms.settings).toBeUndefined();
  });

  test('save uploads the edited file', async () => {
    httpMock.mockReturnValue(Promise.resolve(bundled('lathe')));
    const ms = new MachineSettings();
    await ms.load();
    ms.get('/axes/x/max_travel_mm')!.setValue(500);
    await ms.saveSettings();
    expect(writeMock).toHaveBeenCalledWith('config.yaml', bundled('lathe').replace('max_travel_mm: 1000', 'max_travel_mm: 500'));
  });

  test('errors while saving reach the caller (bugs 6 and 41)', async () => {
    httpMock.mockReturnValue(Promise.resolve(configYaml));
    const ms = new MachineSettings();
    await ms.load();
    writeMock.mockReturnValueOnce(Promise.reject(new Error('Cannot write config.yaml: 500')));
    await expect(ms.saveSettings()).rejects.toThrow('500');
    jest.spyOn(ms, 'serializeSettings').mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(ms.saveSettings()).rejects.toThrow('boom');
  });
});
