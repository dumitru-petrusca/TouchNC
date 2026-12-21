jest.mock('../http/http', () => ({
  sendHttpRequest: jest.fn(),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {warning: jest.fn(), info: jest.fn(), error: jest.fn()}}));

import {sendHttpRequest, writeFile} from '../http/http';
import {messages} from '../messages/messages';
import {themeChannel} from '../events/eventbus';
import {groupName} from './settings';
import {
  CONNECTION_MONITORING, ConnectionMonitoring, DEFAULT_GEMINI_MODEL, DROPBOX_APP_KEY,
  DROPBOX_REFRESH_TOKEN, DEFAULT_TAB, FEEDBACK, FeedbackMode,
  GEMINI_API_KEY, GEMINI_MODEL, GEMINI_THINKING, DEFAULT_GEMINI_THINKING, JOG_RATE_1, JOG_RATE_4,
  preferences, PROBE_FEED, PROBE_TYPE, RECOVER_AFTER, REPORT_INTERVAL, REPORT_TYPE, ReportType, SHOW_JOG_BAR, TAB_MANUAL, TAB_PROGRAM,
  THEME
} from './preferences';

const send = sendHttpRequest as jest.Mock;
const write = writeFile as jest.Mock;

beforeEach(() => {
  send.mockReset();
  write.mockClear();
  (messages.warning as jest.Mock).mockClear();
  localStorage.clear();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('preferences before loading', () => {
  test('getters fall back to built-in defaults', () => {
    preferences.settings = undefined;
    expect(preferences.defaultTab()).toBe(TAB_MANUAL);
    expect(preferences.theme()).toBe('Light');
    localStorage.setItem('touchnc.theme', 'Dark');
    expect(preferences.theme()).toBe('Dark');
    expect(preferences.feedbackMode()).toBe(FeedbackMode.None);
    expect(preferences.showJogBar()).toBe(false);
    expect(preferences.connectionMonitoring()).toBe(ConnectionMonitoring.None);
    expect(preferences.recoveryPeriod()).toBe(5000);
    expect(preferences.reportInterval()).toBe(50);
    expect(preferences.reportType()).toBe(ReportType.NONE);
    expect(preferences.getDisplayGroups()).toEqual([]);
  });
});

describe('loading preferences', () => {
  test('[R78] when touchnc.json cannot be read: a warning and the defaults', async () => {
    send.mockReturnValue(Promise.reject('404'));
    await preferences.reload();
    expect(send).toHaveBeenCalledWith('touchnc.json');
    expect(messages.warning).toHaveBeenCalledWith(expect.stringContaining('Cannot load preferences'));
    expect(preferences.defaultTab()).toBe(TAB_MANUAL);
    expect(preferences.feedbackMode()).toBe(FeedbackMode.None);
    expect(preferences.theme()).toBe('Light');
    expect(preferences.showJogBar()).toBe(false);
    expect(preferences.connectionMonitoring()).toBe(ConnectionMonitoring.Report);
    expect(preferences.recoveryPeriod()).toBe(2000);
    expect(preferences.reportInterval()).toBe(50);
    expect(preferences.reportType()).toBe(ReportType.AUTO);
    expect([1, 2, 3, 4, 5].map(i => preferences.jogRate(i))).toEqual([10, 25, 50, 75, 100]);
    expect(preferences.getOrDefault(PROBE_TYPE, '')).toBe('probe');
    expect(preferences.getOrDefault(PROBE_FEED, 0)).toBe(100);
    expect(preferences.geminiApiKey()).toBe('');
    expect(preferences.geminiModel()).toBe(DEFAULT_GEMINI_MODEL);
    expect(preferences.geminiThinkingLevel()).toBe('medium');
    expect(preferences.getDisplayGroups().map(g => g.path))
        .toEqual(['/basic', '/reporting', '/connection/recovery', '/tool_length_offset', '/jogging', '/ai', '/dropbox',
          '/dropbox_auth']);
    expect(preferences.dropboxAppKey()).toBe('');
    expect(preferences.dropboxRefreshToken()).toBe('');
  });

  test('[R79] Jogging contains Show Jog Bar followed by all five rates, with no duplicate in Basic', async () => {
    send.mockResolvedValue('{}');
    await preferences.reload();
    const groups = preferences.getDisplayGroups();
    const jogging = groups.find(g => groupName(g.path).trim() == 'Jogging')!;
    expect(jogging.expandSettings().map(s => s.name)).toEqual([
      SHOW_JOG_BAR, 'Rate 1 (%)', 'Rate 2 (%)', 'Rate 3 (%)', 'Rate 4 (%)', 'Rate 5 (%)',
    ]);
    expect(groups.find(g => g.path == '/basic')!.expandSettings().map(s => s.name)).not.toContain(SHOW_JOG_BAR);
  });

  test('invalid JSON also falls back to the defaults', async () => {
    send.mockReturnValue(Promise.resolve('{not json'));
    await preferences.reload();
    expect(messages.warning).toHaveBeenCalled();
    expect(preferences.reportType()).toBe(ReportType.AUTO);
  });

  test('the saved theme is the default theme', async () => {
    localStorage.setItem('touchnc.theme', 'Dark');
    send.mockReturnValue(Promise.reject('404'));
    await preferences.reload();
    expect(preferences.theme()).toBe('Dark');
  });

  test('values from touchnc.json override the defaults', async () => {
    send.mockReturnValue(Promise.resolve(JSON.stringify({
      [DEFAULT_TAB]: TAB_PROGRAM, [FEEDBACK]: 'Tactile', [THEME]: 'Dark', [SHOW_JOG_BAR]: true, [REPORT_TYPE]: 'Polling',
      [REPORT_INTERVAL]: 200, [CONNECTION_MONITORING]: 'None', [RECOVER_AFTER]: 9000, [JOG_RATE_1]: 5,
      [GEMINI_API_KEY]: '  AIzaTestKey123  ', [GEMINI_MODEL]: 'gemini-4-neon', [GEMINI_THINKING]: 'high',
    })));
    await preferences.reload();
    expect(messages.warning).not.toHaveBeenCalled();
    expect(preferences.defaultTab()).toBe(TAB_PROGRAM);
    expect(preferences.feedbackMode()).toBe(FeedbackMode.Tactile);
    expect(preferences.theme()).toBe('Dark');
    expect(preferences.showJogBar()).toBe(true);
    expect(preferences.reportType()).toBe(ReportType.POLLING);
    expect(preferences.reportInterval()).toBe(200);
    expect(preferences.connectionMonitoring()).toBe(ConnectionMonitoring.None);
    expect(preferences.recoveryPeriod()).toBe(9000);
    expect(preferences.jogRate(1)).toBe(5);
    expect(preferences.jogRate(2)).toBe(25);
    expect(preferences.geminiApiKey()).toBe('AIzaTestKey123');
    expect(preferences.geminiModel()).toBe('gemini-4-neon');
    expect(preferences.geminiThinkingLevel()).toBe('high');
  });

  test('load() reuses loaded settings; reload() reads again', async () => {
    send.mockReturnValue(Promise.resolve(JSON.stringify({[FEEDBACK]: 'Audio'})));
    const first = await preferences.reload();
    expect(await preferences.load()).toBe(first);
    expect(send).toHaveBeenCalledTimes(1);
    expect(preferences.feedbackMode()).toBe(FeedbackMode.Audio);
    send.mockReturnValue(Promise.resolve(JSON.stringify({[FEEDBACK]: 'None'})));
    expect(await preferences.reload()).not.toBe(first);
    expect(preferences.feedbackMode()).toBe(FeedbackMode.None);
    expect(preferences.showJogBar()).toBe(false);
  });

  test('[R78] [P6] Feedback preference supports Visual mode', async () => {
    send.mockReturnValue(Promise.resolve(JSON.stringify({[FEEDBACK]: 'Visual'})));
    await preferences.reload();
    expect(preferences.feedbackMode()).toBe(FeedbackMode.Visual);
    expect(preferences.getSelect(FEEDBACK)!.options.map(o => o.value))
        .toEqual(['None', 'Audio', 'Tactile', 'Visual']);
  });
});

describe('Dropbox preferences', () => {
  test('[R174] [U83] the app key is shown in /dropbox; the refresh token is a hidden secret saved in touchnc.json', async () => {
    send.mockReturnValue(Promise.resolve(JSON.stringify({
      [DROPBOX_APP_KEY]: ' abc123 ', [DROPBOX_REFRESH_TOKEN]: 'RT-1',
    })));
    await preferences.reload();
    expect(preferences.dropboxAppKey()).toBe('abc123');
    expect(preferences.dropboxRefreshToken()).toBe('RT-1');
    const groups = preferences.getDisplayGroups();
    const pane = groups.find(g => g.path == '/dropbox')!;
    expect(pane.isHidden()).toBe(false);
    expect(pane.settings.map(s => s.path)).toEqual([DROPBOX_APP_KEY]);
    const auth = groups.find(g => g.path == '/dropbox_auth')!;
    expect(auth.isHidden()).toBe(true);
    expect((auth.settings[0] as any).secret).toBe(true);

    await preferences.setDropboxRefreshToken('RT-2');
    expect(JSON.parse(write.mock.calls.at(-1)[1])[DROPBOX_REFRESH_TOKEN]).toBe('RT-2');
    expect(preferences.dropboxRefreshToken()).toBe('RT-2');
    await preferences.setDropboxRefreshToken('');
    expect(JSON.parse(write.mock.calls.at(-1)[1])[DROPBOX_REFRESH_TOKEN]).toBe('');
  });
});

describe('saving preferences', () => {
  test('saving a setting writes all preferences as JSON to touchnc.json', async () => {
    send.mockReturnValue(Promise.resolve(JSON.stringify({[REPORT_INTERVAL]: 75})));
    await preferences.reload();
    preferences.getSelect(FEEDBACK)!.setValue('Audio');
    const s = preferences.get(FEEDBACK)!;
    await preferences.saveSetting(s);
    expect(write).toHaveBeenCalledTimes(1);
    const [name, json] = write.mock.calls[0];
    expect(name).toBe('touchnc.json');
    const js = JSON.parse(json);
    expect(js[FEEDBACK]).toBe('Audio');
    expect(js[REPORT_INTERVAL]).toBe(75);
    expect(js[JOG_RATE_4]).toBe(75);
    expect(js[PROBE_TYPE]).toBe('probe');
    expect(js[GEMINI_API_KEY]).toBe('');
    expect(js[GEMINI_MODEL]).toBe(DEFAULT_GEMINI_MODEL);
    expect(js[GEMINI_THINKING]).toBe(DEFAULT_GEMINI_THINKING);
    expect(js[SHOW_JOG_BAR]).toBe(false);
    expect(js[DROPBOX_REFRESH_TOKEN]).toBe('');
    expect(Object.keys(js)).toHaveLength(23);
    expect(json).toContain('\n  "');  // pretty-printed
  });

  test('saving the theme applies it', async () => {
    send.mockReturnValue(Promise.reject('404'));
    await preferences.reload();
    const listener = jest.fn();
    themeChannel.register(listener);
    const theme = preferences.get(THEME)!;
    theme.setValue('Dark');
    await preferences.saveSetting(theme);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(listener).toHaveBeenCalledTimes(1);

    // other settings leave the theme alone
    await preferences.saveSetting(preferences.get(FEEDBACK)!);
    expect(listener).toHaveBeenCalledTimes(1);
    themeChannel.unregister(listener);
    expect(write).toHaveBeenCalledTimes(2);
  });

  test('saveSettings is a no-op', async () => {
    await expect(preferences.saveSettings()).resolves.toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });
});

describe('with on-screen jogging', () => {
  test('three jog rates with their own defaults', async () => {
    let fresh: typeof import('./preferences') | undefined;
    jest.isolateModules(() => {
      jest.doMock('./jogConfig', () => ({KEYBOARD_JOGGING_ONLY: false}));
      fresh = require('./preferences');
    });
    const http = require('../http/http');
    (http.sendHttpRequest as jest.Mock).mockReturnValue(Promise.reject('404'));
    await fresh!.preferences.reload();
    expect([1, 2, 3].map(i => fresh!.preferences.jogRate(i))).toEqual([10, 50, 75]);
    expect(fresh!.preferences.get(JOG_RATE_4)).toBeUndefined();
    jest.dontMock('./jogConfig');
  });
});

describe('preferences cache ([R222])', () => {
  const {ConnectionStatus, setConnectionStatus} = require('../http/connection') as typeof import('../http/connection');
  const cache = () => JSON.parse(localStorage.getItem('touchnc.preferences')!);
  const textA = JSON.stringify({[GEMINI_MODEL]: 'gemini-4-carbon', [DEFAULT_TAB]: TAB_PROGRAM}, null, 2);

  afterEach(() => setConnectionStatus(ConnectionStatus.CONNECTED));

  test('[R78] [R222] a controller load fills the cache; loadCached() uses it before the controller answers', async () => {
    send.mockResolvedValue(textA);
    await preferences.reload();
    expect(cache()).toEqual({json: textA, base: textA, pending: false});

    preferences.settings = undefined;
    preferences.loadCached();
    expect(preferences.geminiModel()).toBe('gemini-4-carbon');
    expect(preferences.defaultTab()).toBe(TAB_PROGRAM);
  });

  test('[R78] without a cache, loadCached() applies the built-in defaults', () => {
    preferences.loadCached();
    expect(preferences.geminiModel()).toBe(DEFAULT_GEMINI_MODEL);
    expect(preferences.defaultTab()).toBe(TAB_MANUAL);
  });

  test('[R78] an unreadable touchnc.json keeps the cached copy and says so', async () => {
    localStorage.setItem('touchnc.preferences', JSON.stringify({json: textA, base: textA, pending: false}));
    send.mockReturnValue(Promise.reject('network'));
    await preferences.reload();
    expect(messages.warning).toHaveBeenCalledWith('Cannot load preferences from FluidNC; using the cached copy.');
    expect(preferences.geminiModel()).toBe('gemini-4-carbon');
  });

  test('[R79] [R222] a save while offline goes to the cache only, marked pending; online saves refresh it', async () => {
    send.mockResolvedValue(textA);
    await preferences.reload();
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    const model = preferences.get<string>(GEMINI_MODEL)!;
    model.setValue('gemini-4-neon');
    await preferences.saveSetting(model);
    expect(write).not.toHaveBeenCalled();
    expect(cache().pending).toBe(true);
    expect(cache().base).toBe(textA);
    expect(JSON.parse(cache().json)[GEMINI_MODEL]).toBe('gemini-4-neon');

    setConnectionStatus(ConnectionStatus.CONNECTED);
    await preferences.saveSetting(model);
    const written = write.mock.calls[0][1];
    expect(cache()).toEqual({json: written, base: written, pending: false});
  });

  test('[E171] [R222] offline edits are written to the controller when its touchnc.json is unchanged', async () => {
    const edited = JSON.stringify({[GEMINI_MODEL]: 'gemini-4-neon'}, null, 2);
    localStorage.setItem('touchnc.preferences', JSON.stringify({json: edited, base: textA, pending: true}));
    send.mockResolvedValue(textA);

    await preferences.reload();

    expect(write).toHaveBeenCalledWith('touchnc.json', edited);
    expect(cache()).toEqual({json: edited, base: edited, pending: false});
    expect(preferences.geminiModel()).toBe('gemini-4-neon');
    expect(messages.warning).not.toHaveBeenCalled();
  });

  test('[E172] [R222] the controller wins when its touchnc.json changed since the cache was taken', async () => {
    const edited = JSON.stringify({[GEMINI_MODEL]: 'gemini-4-neon'}, null, 2);
    const textB = JSON.stringify({[GEMINI_MODEL]: 'gemini-3.5-flash-lite'}, null, 2);
    localStorage.setItem('touchnc.preferences', JSON.stringify({json: edited, base: textA, pending: true}));
    send.mockResolvedValue(textB);

    await preferences.reload();

    expect(write).not.toHaveBeenCalled();
    expect(messages.warning).toHaveBeenCalledWith('Preferences changed offline were not saved: touchnc.json changed on FluidNC');
    expect(preferences.geminiModel()).toBe('gemini-3.5-flash-lite');
    expect(cache()).toEqual({json: textB, base: textB, pending: false});
  });

  test('[R222] a failed sync write keeps the offline edits pending for the next load', async () => {
    const edited = JSON.stringify({[GEMINI_MODEL]: 'gemini-4-neon'}, null, 2);
    localStorage.setItem('touchnc.preferences', JSON.stringify({json: edited, base: textA, pending: true}));
    send.mockResolvedValue(textA);
    write.mockReturnValueOnce(Promise.reject(new Error('Cannot write touchnc.json: 500')));

    await preferences.reload();

    expect(cache().pending).toBe(true);
    expect(preferences.geminiModel()).toBe('gemini-4-neon');
  });
});
