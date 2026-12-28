import {sendHttpRequest, writeFile} from '../http/http';
import {firmware} from '../http/firmware';
import {cloneSetting, SaveContext, Setting, SettingAttr, SettingGroup, Settings} from './settings';
import {YAML} from './yaml';
import {messages} from '../messages/messages';
import {machineTemplate} from './machinetemplate';
import {Pin} from './esp32';
import {Set2} from '../common/set';
import {machineSettingsChannel} from '../events/eventbus';

let configFileName = "config.yaml"

export class MachineSettings extends Settings {
  private strict: boolean;
  // config.yaml as loaded. Saving edits a copy of it, so that everything the template doesn't know is kept.
  private document?: YAML;
  // the template with its default values, built on first use; see getOrTemplateDefault
  private defaults?: SettingGroup;

  constructor(strict: boolean = false) {
    super();
    this.strict = strict;
  }

  override load(): Promise<SettingGroup> {
    const alreadyLoaded = this.settings != undefined;
    return super.load().then(settings => {
      if (!alreadyLoaded) {
        machineSettingsChannel.sendEvent();
      }
      return settings;
    });
  }

  loadSettings(): Promise<SettingGroup> {
    return sendHttpRequest(configFileName)
        .then(yml => this.parseSettings(yml))
        .catch(reason => {
          // No empty settings in place of the real ones: they could be saved over config.yaml. The settings
          // stay unloaded, so they can't be saved, and the next load tries again.
          console.log("Cannot load the machine settings: " + reason)
          messages.warning("Cannot load the machine settings (config.yaml).")
          throw reason
        })
  }

  /**
   * A setting's value that is safe to read at any time: the loaded value, or the template default while
   * config.yaml isn't loaded (not yet, or the load failed). `fallback` if the template has no such setting.
   */
  getOrTemplateDefault<T>(path: string, fallback: T): T {
    let setting = this.get<T>(path) ?? (this.defaults ??= templateGroup()).getSetting<T>(path.toLowerCase())
    return setting?.getValue() ?? fallback
  }

  parseSettings(yamlStr: string): SettingGroup {
    let group = templateGroup()
    let yml = new YAML().parse(yamlStr);
    yml.traverse((path, value) => {
          let s = group.getSetting(path.toLowerCase());
          if (s != undefined) {
            s.load(value)
          } else if (group.getGroup(path) == undefined) {  // `key:` with nothing below it can be an empty group
            this.notInTemplate("setting", path)
          }
        },
        path => {
          if (group.getGroup(path) != undefined) {
            return true
          }
          this.notInTemplate("group", path)
          return false  // nothing to read below it; saving keeps it as it is
        }
    )
    group.finalize(yml)
    this.document = yml
    return group
  }

  private notInTemplate(kind: string, path: string) {
    if (this.strict) {
      throw new Error(`Cannot find ${kind} ${path.toLowerCase()}`)
    }
    console.error(`Cannot find ${kind} ${path.toLowerCase()}`)
  }


  saveSetting(setting: Setting<any, any>): Promise<any> {
    // command?plain=[ESP401]P=/axes/x/max_rate_mm_per_min T=R V=1500.001 & PAGEID=0
    // return sendHttpRequest(`/command?plain=[ESP401]P=${setting.name} V=${setting.getValue()}`)
    return Promise.resolve()
  }

  /** The loaded config.yaml with the current settings applied to it. */
  serializeSettings(): string {
    if (this.settings == undefined) {
      throw new Error("The machine settings are not loaded")
    }
    let yml = (this.document ?? new YAML()).clone()
    let ctx = new SaveContext()
    this.settings.save(yml, ctx)
    this.settings.removeDeselected(yml, ctx)
    return yml.serialize();
  }

  saveSettings(): Promise<any> {
    // serialize inside the promise, so that an error reaches the caller's catch
    return Promise.resolve()
        .then(() => this.serializeSettings())
        .then(yml => {
          console.log(yml)
          return writeFile(configFileName, yml)
        })
        .then(r => {
          machineSettingsChannel.sendEvent();
          return r;
        });
  }

  getDisplayGroups() {
    let groups = (this.settings?.groups ?? []).filter(g => g.path != '/ethernet' || showEthernetGroup(g.isConfigured()));
    return [...groups].sort((a, b) => groupLayout.indexOf(a.path) - groupLayout.indexOf(b.path))
  }

  getUsedPins(): Set2<Pin> {
    let set = new Set2<Pin>();
    this.settings?.getUsedPins(set)
    return set
  }
}

/** A settings tree built from the machine template, holding the template defaults. */
function templateGroup(): SettingGroup {
  let group = new SettingGroup("", SettingAttr.VIRTUAL);
  group.groups.push(...(instantiate(machineTemplate, "", group)))
  return group
}

function instantiate(obj: any, path: string, parent: SettingGroup): SettingGroup[] {
  let groups = []
  for (const key of Object.keys(obj)) {
    let childObj = obj[key]
    if (childObj instanceof Setting) {
      let name = path + "/" + key;
      let setting = cloneSetting(childObj).setName(name).setParent(parent);
      parent.settings.push(setting)
    } else if (typeof childObj == "object") {
      let group = new SettingGroup(path + "/" + key, childObj._attributes).setParent(parent);
      groups.push(group);
      let holder = group.isOneOf() ? group.groups : groups
      let path2 = group.isVirtual() ? path : path + "/" + key;
      holder.push(...instantiate(childObj, path2, group))
    }
  }
  return groups
}

/**
 * The upstream `ethernet` section only exists in ESP32-S3 firmware (FluidNC `MAX_N_ETH`); on a classic
 * ESP32 the key is unknown and FluidNC enters ConfigAlarm. Shown when `[ESP800]` reports an `esp32s3`
 * chip or the loaded config.yaml already has the section ([R382]).
 */
export function showEthernetGroup(inConfig: boolean): boolean {
  return inConfig || firmware.chip.startsWith('esp32s3') || firmware.chip.startsWith('esp32-s3');
}

let groupLayout = [
  '/general',

  '/i2so', '/i2c0', '/i2c1',
  '/uart1', '/uart2',
  '/spi', '/vspi', '/uart_channel1',
  '/sdcard', "/w5500", '/ethernet', '/uart_channel2',

  '/axes/x', '/axes/y', '/axes/z',
  '/axes/x/motor0', '/axes/y/motor0', '/axes/z/motor0',
  '/axes/x/motor0/driver', '/axes/y/motor0/driver', '/axes/z/motor0/driver',
  '/axes/x/motor1', '/axes/y/motor1', '/axes/z/motor1',
  '/axes/x/motor1/driver', '/axes/y/motor1/driver', '/axes/z/motor1/driver',
  '/axes/x/homing', '/axes/y/homing', '/axes/z/homing',
  '/axes/x/mpg', '/axes/y/mpg', '/axes/z/mpg',
  '/axes/a', '/axes/b', '/axes/c',
  '/axes/a/motor0', '/axes/b/motor0', '/axes/c/motor0',
  '/axes/a/motor0/driver', '/axes/b/motor0/driver', '/axes/c/motor0/driver',
  '/axes/a/motor1', '/axes/b/motor1', '/axes/c/motor1',
  '/axes/a/motor1/driver', '/axes/b/motor1/driver', '/axes/c/motor1/driver',
  '/axes/a/homing', '/axes/b/homing', '/axes/c/homing',
  '/axes/a/mpg', '/axes/b/mpg', '/axes/c/mpg',

  '/stepping', '/axes', '/kinematics', '/parking',
  '/spindle', '/atc', '/coolant', '/synchro',
  '/start', '/probe', '/control', '/macros',
  '/status_outputs', '/user_inputs', '/user_outputs',
  '/various',
]

export let machineSettings = new MachineSettings()