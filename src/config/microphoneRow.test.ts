import {microphoneRow} from './microphoneRow';
import {createBrowserAudioCapture, selectMicrophone} from '../cam/microphone';

jest.mock('../cam/microphone', () => ({
  ...jest.requireActual('../cam/microphone'), createBrowserAudioCapture: jest.fn(),
}));
const capture = jest.mocked(createBrowserAudioCapture);
const devices = Object.assign(new EventTarget(), {enumerateDevices: jest.fn()});
const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

beforeEach(() => {
  jest.useFakeTimers();
  Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: devices});
  Object.assign(devices, {getUserMedia: jest.fn()});
  devices.enumerateDevices.mockResolvedValue([{deviceId: 'usb', kind: 'audioinput', label: 'USB microphone'}]);
  capture.mockReset().mockResolvedValue({stop: jest.fn(), label: 'USB microphone'});
});

afterEach(() => {
  document.body.replaceChildren();
  selectMicrophone('');
  if (original) Object.defineProperty(navigator, 'mediaDevices', original);
  else Reflect.deleteProperty(navigator, 'mediaDevices');
  jest.useRealTimers();
});

test('[E220] [R265] a missing selected device stays selected until explicitly changed', async () => {
  selectMicrophone('usb');
  const row = microphoneRow();
  document.body.append(row);
  await Promise.resolve();
  const select = row.querySelector('select')!;
  expect(select.classList.contains('selectField')).toBe(true);
  expect(select.classList.contains('settingsSelect')).toBe(true);
  expect(select.classList.contains('settingsInput')).toBe(false);
  expect(select.value).toBe('usb');
  expect(select.selectedOptions[0].text).toBe('USB microphone');
  devices.enumerateDevices.mockResolvedValue([]);
  devices.dispatchEvent(new Event('devicechange'));
  await Promise.resolve();
  expect(select.value).toBe('usb');
  expect(select.selectedOptions[0].text).toContain('unavailable');
  expect(capture).not.toHaveBeenCalled();
});

test('[R265] automatic cutoff and pane replacement cancel microphone access', async () => {
  const row = microphoneRow();
  document.body.append(row);
  const test = row.querySelector('button')!;
  test.click();
  await Promise.resolve();
  const opts = capture.mock.calls[0][1];
  opts.onLevel!(0.6);
  expect(row.querySelector('meter')!.value).toBe(0.6);
  jest.advanceTimersByTime(15000);
  expect(opts.signal!.aborted).toBe(true);
  expect(test.textContent).toBe('Test');
  expect(row.querySelector('meter')!.value).toBe(0);
  test.click();
  row.remove();
  expect(capture.mock.calls[1][1].signal!.aborted).toBe(true);
});

test('[R265] denied access explains the problem and permits retry', async () => {
  capture.mockRejectedValueOnce(new Error('Microphone permission denied.'));
  const row = microphoneRow();
  document.body.append(row);
  row.querySelector('button')!.click();
  await Promise.resolve();
  expect(row.querySelector('#mic-status')!.textContent).toContain('permission denied');
  expect(row.querySelector('button')!.textContent).toBe('Test');
});
