import {
  bool_,
  float_,
  int_,
  secretString_,
  select_,
  SelectOption,
  SelectSetting,
  Setting,
  SettingAttr,
  SettingGroup,
  Settings,
  string_
} from './settings';
import { sendHttpRequest, writeFile } from '../http/http';
import { preferencesChannel } from '../events/eventbus';
import { messages } from '../messages/messages';
import { KEYBOARD_JOGGING_ONLY } from "./jogConfig";
import { applyTheme, savedTheme, THEMES } from "../ui/theme";
import { isOffline } from "../http/connection";

const preferencesFileName = "touchnc.json";
const CACHE_KEY = "touchnc.preferences";

/**
 * The preferences cached in localStorage ([R222]): `json` the serialized preferences, `base` the
 * controller's touchnc.json text they derive from (null: the file was missing or unreadable), and
 * `pending` when they were changed offline and still have to be written to the controller.
 */
interface PreferencesCache {
  json: string
  base: string | null
  pending: boolean
}

function readCache(): PreferencesCache | undefined {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null');
    if (c && typeof c.json == 'string' && (typeof c.base == 'string' || c.base === null)) {
      return {json: c.json, base: c.base, pending: c.pending === true};
    }
  } catch (e) {
    // no localStorage or a broken entry: no cache
  }
  return undefined;
}

function writeCache(c: PreferencesCache) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch (e) {
    console.log("Cannot cache preferences: " + e);
  }
}

function parseJson(text: string): any {
  try {
    const js = JSON.parse(text);
    return js && typeof js == 'object' ? js : undefined;
  } catch (e) {
    return undefined;
  }
}

export const DEFAULT_TAB = "Default Tab";
export const FEEDBACK = "Feedback";
export const THEME = "Theme";
export const SHOW_JOG_BAR = "Show Jog Bar";

export const REPORT_TYPE = "Report Type";
export const REPORT_INTERVAL = "Report Interval (ms)";

export const CONNECTION_MONITORING = "Connection Monitoring";
export const RECOVER_AFTER = "Recover After";

export const TAB_MANUAL = "Manual"
export const TAB_PROGRAM = "Program"
export const TAB_CAM = "CAM"
export const TAB_TOOLS = "Tools"
export const TAB_WIFI = "WiFi"
export const TAB_SETTINGS = "Settings"
export const TAB_PREFERENCES = "Preferences"

export const PROBE_TYPE = "type"
export const PROBE_OFFSET = "Offset"
export const PROBE_FEED = "Feed"
export const PROBE_MAX_TRAVEL = "Travel"
export const PROBE_RETRACT = "Retract"

export const JOG_RATE_1 = "Rate 1 (%)"
export const JOG_RATE_2 = "Rate 2 (%)"
export const JOG_RATE_3 = "Rate 3 (%)"
export const JOG_RATE_4 = "Rate 4 (%)"
export const JOG_RATE_5 = "Rate 5 (%)"

export const GEMINI_API_KEY = "Gemini API Key"
export const GEMINI_MODEL = "Gemini Model"
export const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen"
export const GEMINI_MODEL_OPTIONS = [
  {value: "gemini-4-hydrogen", label: "4 Hydrogen"},
  {value: "gemini-4-neon", label: "4 Neon"},
  {value: "gemini-4-carbon", label: "4 Carbon"},
  {value: "gemini-3.5-flash-lite", label: "3.5 Flash-Lite"},
]
export const GEMINI_MODELS = GEMINI_MODEL_OPTIONS.map(o => o.value)

export const GEMINI_THINKING = "Gemini Thinking"
export const DEFAULT_GEMINI_THINKING = "medium"
/** Interactions API `generation_config.thinking_level` values. */
export const GEMINI_THINKING_OPTIONS = [
  {value: "minimal", label: "Minimal"},
  {value: "low", label: "Low"},
  {value: "medium", label: "Medium"},
  {value: "high", label: "High"},
]
export const GEMINI_THINKING_LEVELS = GEMINI_THINKING_OPTIONS.map(o => o.value)

/** Dropbox for the CAM tab ([R174]): the user's own Dropbox app and the OAuth refresh token. */
export const DROPBOX_APP_KEY = "Dropbox App Key"
export const DROPBOX_REFRESH_TOKEN = "Dropbox Refresh Token"

export enum FeedbackMode {
  None,
  Audio,
  Tactile,
  Visual,
}

export enum ReportType {
  NONE,
  AUTO,
  POLLING
}

export enum ConnectionMonitoring {
  None,
  Report,
  // Ping,
}

function serialize(group: SettingGroup, js: any) {
  group.settings.forEach(s => js[s.path] = s.getValue())
  group.groups.forEach(g => serialize(g, js))
}

class Preferences extends Settings {

  /** Fills the preferences from the local cache (built-in defaults without one), at startup ([R78]). */
  loadCached() {
    const cache = readCache();
    this.publish(createSettings((cache && parseJson(cache.json)) ?? {}));
  }

  /** Reads touchnc.json from the controller, keeping the current preferences until it has arrived. */
  reload(): Promise<SettingGroup> {
    return this.loadSettings();
  }

  /**
   * The controller's touchnc.json ([R78]), reconciled with the cache ([R222]): preferences changed
   * offline are written back when the controller's file is still the one they derive from;
   * otherwise the controller wins.
   */
  async loadSettings(): Promise<SettingGroup> {
    const cache = readCache();
    let text: string | null = null;
    try {
      text = await sendHttpRequest(preferencesFileName);
    } catch (reason) {
      console.log("Cannot load preferences: " + reason);
    }
    const js = text == null ? undefined : parseJson(text);
    if (cache?.pending && text === cache.base) {
      // changed offline, and nobody changed the controller's copy since: write them to the controller
      try {
        await writeFile(preferencesFileName, cache.json);
        writeCache({json: cache.json, base: cache.json, pending: false});
      } catch (reason) {
        console.log("Cannot save preferences changed offline: " + reason);  // still pending: next time
      }
      return this.publish(createSettings(parseJson(cache.json) ?? {}));
    }
    if (js == undefined) {
      if (cache) {
        messages.warning("Cannot load preferences from FluidNC; using the cached copy.");
        return this.publish(createSettings(parseJson(cache.json) ?? {}));
      }
      messages.warning("Cannot load preferences; using defaults instead.");
      return this.publish(createSettings({}));
    }
    if (cache?.pending) {
      messages.warning("Preferences changed offline were not saved: touchnc.json changed on FluidNC");
    }
    writeCache({json: text!, base: text, pending: false});
    return this.publish(createSettings(js));
  }

  private publish(group: SettingGroup): SettingGroup {
    this.settings = group;
    preferencesChannel.sendEvent();
    return group;
  }

  /** Saves to the controller and the cache; offline to the cache only, to be written later ([R79], [R222]). */
  saveSetting(s: Setting<any, any>): Promise<any> {
    if (s.path == THEME) {
      applyTheme(s.getValue());
    }
    const json = this.serializeSettings();
    if (isOffline()) {
      writeCache({json, base: readCache()?.base ?? null, pending: true});
      preferencesChannel.sendEvent();
      return Promise.resolve();
    }
    return writeFile(preferencesFileName, json).then(res => {
      writeCache({json, base: json, pending: false});
      preferencesChannel.sendEvent();
      return res;
    });
  }

  saveSettings(): Promise<void> {
    return Promise.resolve(undefined);
  }

  private serializeSettings() {
    let js: any = {}
    serialize(this.settings!, js)
    return JSON.stringify(js, null, 2);
  }

  defaultTab = () => this.getOrDefault(DEFAULT_TAB, TAB_MANUAL);
  theme = () => this.getOrDefault(THEME, savedTheme());
  feedbackMode = () => this.getSelect(FEEDBACK)?.index() ?? FeedbackMode.None;
  showJogBar = () => Boolean(this.getOrDefault(SHOW_JOG_BAR, false));

  connectionMonitoring = () => this.getSelect(CONNECTION_MONITORING)?.index() ?? ConnectionMonitoring.None;
  recoveryPeriod = () => this.getOrDefault(RECOVER_AFTER, 5000);
  reportInterval = () => this.getOrDefault(REPORT_INTERVAL, 50);
  reportType = () => this.getSelect(REPORT_TYPE)?.index() ?? ReportType.NONE;

  jogRate = (i: number) => this.intSetting(`Rate ${i} (%)`).getValue();

  geminiApiKey = () => (this.getOrDefault(GEMINI_API_KEY, "") as string).trim();
  geminiModel = () => {
    const m = (this.getOrDefault(GEMINI_MODEL, DEFAULT_GEMINI_MODEL) as string).trim();
    return GEMINI_MODELS.includes(m) ? m : DEFAULT_GEMINI_MODEL;
  };
  geminiThinkingLevel = () => {
    const t = (this.getOrDefault(GEMINI_THINKING, DEFAULT_GEMINI_THINKING) as string).trim();
    return GEMINI_THINKING_LEVELS.includes(t) ? t : DEFAULT_GEMINI_THINKING;
  };

  dropboxAppKey = () => (this.getOrDefault(DROPBOX_APP_KEY, "") as string).trim();
  dropboxRefreshToken = () => (this.getOrDefault(DROPBOX_REFRESH_TOKEN, "") as string).trim();

  /** Stores (or clears, with `""`) the Dropbox refresh token in touchnc.json. */
  setDropboxRefreshToken = (token: string): Promise<unknown> => {
    const s = this.get<string>(DROPBOX_REFRESH_TOKEN);
    if (!s) return Promise.reject(new Error('Preferences are not loaded'));
    s.setValue(token);
    return this.saveSetting(s);
  };
}

function createJoggingSettings(js: any): SettingGroup {
  if (KEYBOARD_JOGGING_ONLY) {
    return new SettingGroup("/jog_rates", SettingAttr.VIRTUAL, [
      float_(JOG_RATE_1, js[JOG_RATE_1], 0, 100),
      float_(JOG_RATE_2, js[JOG_RATE_2], 0, 100),
      float_(JOG_RATE_3, js[JOG_RATE_3], 0, 100),
      float_(JOG_RATE_4, js[JOG_RATE_4], 0, 100),
      float_(JOG_RATE_5, js[JOG_RATE_5], 0, 100),
    ])
  } else {
    return new SettingGroup("/jog_rates", SettingAttr.VIRTUAL, [
      float_(JOG_RATE_1, js[JOG_RATE_1], 0, 100),
      float_(JOG_RATE_2, js[JOG_RATE_2], 0, 100),
      float_(JOG_RATE_3, js[JOG_RATE_3], 0, 100),
    ])
  }
}

function createSettings(js: any) {
  js = applyDefaults(js)
  return new SettingGroup("/", SettingAttr.DEFAULT, [], [
    new SettingGroup("/basic", SettingAttr.VIRTUAL, [
      select_(DEFAULT_TAB, js[DEFAULT_TAB], [TAB_MANUAL, TAB_PROGRAM]),
      select_(FEEDBACK, js[FEEDBACK], ["None", "Audio", "Tactile", "Visual"]),
      select_(THEME, js[THEME], THEMES),
      bool_(SHOW_JOG_BAR, Boolean(js[SHOW_JOG_BAR])),
    ]),
    new SettingGroup("/reporting", SettingAttr.VIRTUAL, [
      select_(REPORT_TYPE, js[REPORT_TYPE], ["None", "Auto", "Polling"]),
      int_(REPORT_INTERVAL, js[REPORT_INTERVAL], 1, 60000),
    ]),
    new SettingGroup("/connection/recovery", SettingAttr.VIRTUAL, [
      select_(CONNECTION_MONITORING, js[CONNECTION_MONITORING], ["None", "Report"]),
      int_(RECOVER_AFTER, js[RECOVER_AFTER], 1, 60000),
    ]),
    // Edited on the Tools page; kept here (hidden) so it is still loaded and saved in touchnc.json.
    new SettingGroup("/tool_length_offset", SettingAttr.VIRTUAL | SettingAttr.HIDDEN, [
      new SelectSetting(PROBE_TYPE, js[PROBE_TYPE], [new SelectOption(0, "manual", "Manual"), new SelectOption(1, "probe", "Probe")]),
      float_(PROBE_OFFSET, js[PROBE_OFFSET], 0, 10000),
      float_(PROBE_FEED, js[PROBE_FEED], 0, 10000),
      float_(PROBE_MAX_TRAVEL, js[PROBE_MAX_TRAVEL], 0, 10000),
      float_(PROBE_RETRACT, js[PROBE_RETRACT], 0, 10000),
    ]),
    createJoggingSettings(js),
    new SettingGroup("/ai", SettingAttr.VIRTUAL, [
      secretString_(GEMINI_API_KEY, js[GEMINI_API_KEY], 0, 256),
      new SelectSetting(GEMINI_MODEL, js[GEMINI_MODEL],
          GEMINI_MODEL_OPTIONS.map((o, i) => new SelectOption(i, o.value, o.label))),
      new SelectSetting(GEMINI_THINKING, js[GEMINI_THINKING],
          GEMINI_THINKING_OPTIONS.map((o, i) => new SelectOption(i, o.value, o.label))),
    ]),
    new SettingGroup("/dropbox", SettingAttr.VIRTUAL, [
      string_(DROPBOX_APP_KEY, js[DROPBOX_APP_KEY], 0, 64),
    ]),
    // Written by Connect / Disconnect in the Dropbox dialog; kept here (hidden) so it is saved in touchnc.json.
    new SettingGroup("/dropbox_auth", SettingAttr.VIRTUAL | SettingAttr.HIDDEN, [
      secretString_(DROPBOX_REFRESH_TOKEN, js[DROPBOX_REFRESH_TOKEN], 0, 1024),
    ]),
  ]);
}

function applyDefaults(js: any) {
  applyDefault(FEEDBACK, "None", js)
  applyDefault(THEME, savedTheme(), js)
  applyDefault(SHOW_JOG_BAR, false, js)
  applyDefault(CONNECTION_MONITORING, "Report", js)
  applyDefault(DEFAULT_TAB, TAB_MANUAL, js)
  applyDefault(REPORT_INTERVAL, 50, js)
  applyDefault(RECOVER_AFTER, 2000, js)
  applyDefault(REPORT_TYPE, "Auto", js)
  applyDefault(PROBE_TYPE, "probe", js)
  applyDefault(PROBE_OFFSET, 0, js)
  applyDefault(PROBE_FEED, 100, js)
  applyDefault(PROBE_MAX_TRAVEL, 1000, js)
  applyDefault(PROBE_RETRACT, 10, js)
  applyDefault(GEMINI_API_KEY, "", js)
  applyDefault(GEMINI_MODEL, DEFAULT_GEMINI_MODEL, js)
  if (!GEMINI_MODELS.includes(js[GEMINI_MODEL])) {
    js[GEMINI_MODEL] = DEFAULT_GEMINI_MODEL
  }
  applyDefault(GEMINI_THINKING, DEFAULT_GEMINI_THINKING, js)
  applyDefault(DROPBOX_APP_KEY, "", js)
  applyDefault(DROPBOX_REFRESH_TOKEN, "", js)
  if (!GEMINI_THINKING_LEVELS.includes(js[GEMINI_THINKING])) {
    js[GEMINI_THINKING] = DEFAULT_GEMINI_THINKING
  }
  if (KEYBOARD_JOGGING_ONLY) {
    applyDefault(JOG_RATE_1, 10, js)
    applyDefault(JOG_RATE_2, 25, js)
    applyDefault(JOG_RATE_3, 50, js)
    applyDefault(JOG_RATE_4, 75, js)
    applyDefault(JOG_RATE_5, 100, js)
  } else {
    applyDefault(JOG_RATE_1, 10, js)
    applyDefault(JOG_RATE_2, 50, js)
    applyDefault(JOG_RATE_3, 75, js)
  }
  return js
}

function applyDefault(pref: string, value: any, js: any) {
  if (js[pref] == undefined) {
    js[pref] = value
  }
}

export let preferences = new Preferences();
