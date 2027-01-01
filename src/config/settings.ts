import { capitalize, charAt, dropLast, last } from '../common/common';
import { YAML } from './yaml';
import { NO_PIN_CONFIG, parsePinConfig, Pin, PinCap, PinConfig } from './esp32';
import { Set2 } from '../common/set';
import { isDigit } from 'json5/lib/util';
import { Icon } from '../ui/icons';

export enum SettingAttr {
  DEFAULT = 0,
  VIRTUAL = 1 << 0,
  ONE_OF = 1 << 1,
  HIDDEN = 1 << 2,
}

/**
 * Double dispatch on the kind of setting, for code outside this module that needs a different behaviour per
 * kind (e.g. the settings UI creating a widget). `other` is called for setting classes that don't override
 * `accept`.
 */
export interface SettingVisitor<R> {
  integer(s: IntegerSetting): R
  float(s: FloatSetting): R
  boolean(s: BooleanSetting): R
  string(s: StringSetting): R
  alphanumeric(s: AlphanumericSetting): R
  pin(s: PinSetting): R
  select(s: SelectSetting): R
  group(s: GroupSetting): R
  other(s: Setting<any, any>): R
}

/** What happened while saving the settings into a config.yaml document (see SettingGroup.save). */
export class SaveContext {
  readonly saved = new Set<SettingGroup>()     // groups written to the document
  readonly created = new Set<SettingGroup>()   // groups that weren't in the document before
}

export abstract class Setting<T, B extends Setting<T, B>> {
  parent?: SettingGroup
  path: string = ""
  name: string = ""
  readonly defaultValue: T
  protected oldValue: T
  protected value: T
  private configured = false;
  /**
   * Written only when configured, never just because its group is new: for keys whose real FluidNC default
   * depends on the board, the spindle or VFD type, or means "not set" (see `sparse`, [R378]).
   */
  sparse = false;

  protected constructor(name: string, defaultValue: T) {
    this.setName(name)
    this.value = defaultValue
    this.oldValue = defaultValue
    this.defaultValue = defaultValue
  }

  setValue(value: T): B {
    this.oldValue = this.value
    this.value = value;
    return this as any
  }

  setDisplayName(name: string) {
    this.name = name
    return this;
  }

  setParent(parent: SettingGroup): B {
    this.parent = parent
    return this as any
  }

  setName(name: string): B {
    this.path = name;
    this.name = settingName(name)
    return this as any
  }

  setConfigured() {
    this.configured = true
  }

  /** Converts a value as written in config.yaml. */
  parse(text: string): T {
    return text as any
  }

  /** Sets the value read from config.yaml. */
  load(text: string) {
    this.setConfigured()
    this.setValue(this.parse(text))
  }

  /**
   * The text to write to config.yaml. When the file already has a text that means the same value (e.g. `1500.0`
   * for 1500, or `gpio.5:low:pu`), that text is kept so that lines the user didn't edit don't change.
   */
  yamlValue(previous?: string): string {
    if (previous != undefined && this.valuesEqual(this.parse(previous), this.value)) {
      return previous
    }
    return this.stringValue()
  }

  /**
   * Writes this setting into the document: always when `writeAll` (its group is new in the file), otherwise
   * only when it is in the file already or was changed.
   */
  save(yml: YAML, writeAll: boolean, _: SaveContext) {
    if (this.isReal() && ((writeAll && !this.sparse) || this.isConfigured())) {
      const previous = yml.get(this.path)
      yml.setValue(this.path, this.yamlValue(typeof previous == "string" ? previous : undefined))
    }
  }

  /** Removes this setting from the document, so that FluidNC uses its default. */
  remove(yml: YAML) {
    if (this.isReal()) {
      yml.delete(this.path)
    }
  }

  /** A copy with the same name, limits and value. */
  clone(): B {
    throw `Cannot clone setting: ${this.path}`;
  }

  accept<R>(visitor: SettingVisitor<R>): R {
    return visitor.other(this)
  }

  /** Settings that are shown together with this one (the settings of the group a GroupSetting selects). */
  linkedSettings(): Setting<any, any>[] {
    return []
  }

  /** The pin this setting uses, if any. */
  usedPin(): Pin | undefined {
    return undefined
  }

  /** Whether this setting selects one of its group's alternatives, and the selection changed since loading. */
  selectionChanged(): boolean {
    return false
  }

  finalize() {
  }

  getValue = (): T => this.value!;
  undo = () => this.value = this.oldValue;
  isConfigured = () => this.configured || this.isModified();
  isModified = () => !this.valuesEqual(this.getValue(), this.defaultValue);

  public valuesEqual(v1: T, v2: T): boolean {
    if (v1 === v2) return true;
    if (v1 == null || v2 == null) return v1 === v2;
    if (typeof v1 === 'number' && typeof v2 === 'number' && isNaN(v1) && isNaN(v2)) return true;
    if (typeof v1 === 'object') {
      return JSON.stringify(v1) === JSON.stringify(v2);
    }
    return v1 == v2;
  }

  isReal = () => true;

  stringValue(): string {
    return "" + this.value
  }

  resetToDefault() {
    this.value = this.defaultValue;
    this.configured = false;
  }

  // Copies the value (and how it is written) into a clone made by a subclass.
  protected withValueOf(s: B): B {
    this.sparse = s.sparse
    return this.setValue(s.getValue())
  }
}

export class BooleanSetting extends Setting<boolean, BooleanSetting> {
  constructor(name: string, defaultValue: boolean) {
    super(name, defaultValue);
  }

  parse = (text: string) => text == "true";
  clone = () => new BooleanSetting(this.path, this.defaultValue).withValueOf(this);
  accept = <R>(v: SettingVisitor<R>): R => v.boolean(this);
}

export class StringSetting extends Setting<string, StringSetting> {
  min: number
  max: number
  secret: boolean
  /** Edited with a dedicated dialog instead of a text field: `bands` for feed bands ([R400]). */
  editor?: 'bands'

  constructor(name: string, defaultValue: string, min: number, max: number, secret = false) {
    super(name, defaultValue)
    this.min = min;
    this.max = max;
    this.secret = secret;
  }

  clone = () => {
    const s = new StringSetting(this.path, this.defaultValue, this.min, this.max, this.secret).withValueOf(this);
    s.editor = this.editor;
    return s;
  }
  accept = <R>(v: SettingVisitor<R>): R => v.string(this);
}

export class AlphanumericSetting extends Setting<string, AlphanumericSetting> {
  constructor(name: string, defaultValue: string) {
    super(name, defaultValue);
  }

  clone = () => new AlphanumericSetting(this.path, this.defaultValue).withValueOf(this);
  accept = <R>(v: SettingVisitor<R>): R => v.alphanumeric(this);
}

export class IntegerSetting extends Setting<number, IntegerSetting> {
  min: number
  max: number

  constructor(name: string, defaultValue: number, min: number, max: number) {
    super(name, defaultValue)
    this.min = min;
    this.max = max;
  }

  parse = (text: string) => parseInt(text);
  clone = () => new IntegerSetting(this.path, this.defaultValue, this.min, this.max).withValueOf(this);
  accept = <R>(v: SettingVisitor<R>): R => v.integer(this);
}

export class FloatSetting extends Setting<number, FloatSetting> {
  min: number
  max: number

  constructor(name: string, defaultValue: number, min: number, max: number) {
    super(name, defaultValue);
    this.min = min;
    this.max = max;
  }

  parse = (text: string) => parseFloat(text);
  clone = () => new FloatSetting(this.path, this.defaultValue, this.min, this.max).withValueOf(this);
  accept = <R>(v: SettingVisitor<R>): R => v.float(this);
}

export class SelectSetting extends Setting<string, SelectSetting> {
  options: SelectOption[] = []
  // a value that starts with an option's value also means that option (FluidNC's step engines, [R379])
  prefix = false

  constructor(name: string, defaultValue: string, options: SelectOption[]) {
    super(name, defaultValue);
    this.setOptions(options);
  }

  setOptions = (options: SelectOption[]) => {
    this.options = options.sort((o1, o2) => o1.id - o2.id);
  }

  /**
   * The option a config.yaml value means: FluidNC matches enum values ignoring case ([R379]). A value that
   * matches no option is kept as written.
   */
  parse(text: string): string {
    const value = text.trim().toLowerCase()
    const option = this.options.find(o => o.value.toLowerCase() == value) ??
      (this.prefix ? [...this.options]
        .sort((o1, o2) => o2.value.length - o1.value.length)
        .find(o => value.startsWith(o.value.toLowerCase())) : undefined)
    return option?.value ?? text
  }

  clone(): SelectSetting {
    const s = new SelectSetting(this.path, this.defaultValue, this.options).withValueOf(this);
    s.prefix = this.prefix
    return s
  }

  accept<R>(v: SettingVisitor<R>): R {
    return v.select(this);
  }

  index = (): number => this.indexOf(this.getValue());
  indexOf = (value: string) => this.options.find(o => o.value == value)?.id ?? -1;
  findOption = (value: number) => this.options.find(o => o.id == value);
}

export class PinSetting extends Setting<PinConfig, PinSetting> {
  caps: PinCap;

  constructor(name: string, defaultValue: PinConfig, cap: PinCap) {
    super(name, defaultValue);
    this.caps = cap;
  }

  setValue(value: PinConfig | string): PinSetting {
    if (typeof value == "string") {
      value = parsePinConfig(value)
    }
    return super.setValue(value)
  }

  // a pin and at most one pull-up/down and one active-low/high attribute, in any order
  validate(value: string) {
    const [pin, ...attributes] = value.split(":").map(s => s.trim());
    const bias = attributes.filter(this.isUpDown).length
    const active = attributes.filter(this.isLowHigh).length
    return this.pinOk(pin) && bias <= 1 && active <= 1 && bias + active == attributes.length
  }

  parse = (text: string) => parsePinConfig(text);
  clone = () => new PinSetting(this.path, this.defaultValue, this.caps).withValueOf(this);
  accept = <R>(v: SettingVisitor<R>): R => v.pin(this);
  usedPin = () => this.value.pin;

  pinOk = (pin: string) => pin.includes('.') && parsePinConfig(pin).hasCaps(this.caps);
  isUpDown = (s: string) => s == "pu" || s == "pd";
  isLowHigh = (s: string) => s == "low" || s == "high";
  pin = () => this.value.pin
  bias = () => this.value.bias
  active = () => this.value.active
  stringValue = () => this.value.toString()
}

/**
 * Selects one of the alternatives of a group (e.g. the spindle type, a motor's driver, or a spindle's ATC).
 * `groupName` is the path of the ONE_OF group holding the alternatives, or "this" for the group the setting is in.
 */
export class GroupSetting extends SelectSetting {
  groupPath: string;
  group?: SettingGroup;
  attr: SettingAttr;
  private loadedValue = "NONE";

  constructor(name: string, groupName: string, attr: SettingAttr) {
    super(name, "NONE", []);
    this.groupPath = groupName;
    this.attr = attr;
    this.setValue("NONE")
  }

  finalize() {
    this.group = this.groupPath == "this" ?
      this.getParent() :
      this.getParent().getRoot().getGroup(this.groupPath)
    if (this.group == undefined) {
      throw `Cannot find groups with name: ${this.groupPath}`
    }
    this.setOptions([
      new SelectOption(0, "NONE", "None"),
      ...this.group!.groups.map((g, i) => new SelectOption(i + 1, g.name, groupName(g.name)))
    ])
    if (this.isVirtual()) {
      this.setValue(this.group!.groups.find(g => g.isConfigured())?.name ?? "NONE")
    }
    this.loadedValue = this.value
  }

  setValue(value: string): SelectSetting {
    if (value != this.value) {
      let currentGroup = this.getSelectedGroup();
      let newGroup = this.group?.getGroupByName(value!);
      if (currentGroup != undefined && newGroup != undefined) {
        newGroup.copyValuesFrom(currentGroup)
      }
    }
    return super.setValue(value);
  }

  // writes the selection (unless virtual), then the selected group in full
  save(yml: YAML, writeAll: boolean, ctx: SaveContext) {
    super.save(yml, writeAll, ctx);
    const selected = this.getSelectedGroup()
    if (selected != undefined && !yml.has(selected.path)) {
      // a newly selected alternative goes where the one it replaces is
      const replaced = this.group?.groups.find(g => g != selected && yml.has(g.path))
      if (replaced != undefined) {
        yml.insertBefore(replaced.path)
      }
    }
    selected?.save(yml, ctx, true);
  }

  clone(): GroupSetting {
    return new GroupSetting(this.path, this.groupPath, this.attr).withValueOf(this) as GroupSetting;
  }

  accept<R>(v: SettingVisitor<R>): R {
    return v.group(this);
  }

  linkedSettings(): Setting<any, any>[] {
    return this.group?.groups.find(g => g.name == this.value)?.settings ?? [];
  }

  selectionChanged(): boolean {
    return this.groupPath == "this" && this.value != this.loadedValue;
  }

  private getParent(): SettingGroup {
    if (this.parent != undefined) {
      return this.parent
    }
    throw new Error(`Setting ${this.path} does not have a parent`)
  }

  getSelectedGroup = () => this.group?.getGroupByName(this.value!);
  getLinkedSettings = () => this.linkedSettings();
  isReal = () => (this.attr & SettingAttr.VIRTUAL) == 0;
  isVirtual = () => !this.isReal();
}

export class SelectOption {
  id: number = -1
  value: string = ""
  text: string = ""
  icon?: Icon

  constructor(id: number, value: string, text: string, icon?: Icon) {
    this.id = id;
    this.value = value;
    this.text = text
    this.icon = icon
  }
}

export const string = (value: string, min: number, max: number) => string_("", value, min, max)
export const string_ = (name: string, value: string, min: number, max: number) => new StringSetting(name, value, min, max).setValue(value);
export const secretString_ = (name: string, value: string, min: number, max: number) => new StringSetting(name, value, min, max, true).setValue(value);
export const alpha = (value: string) => new AlphanumericSetting("", value).setValue(value);
export const alpha_ = (name: string, value: string) => new AlphanumericSetting(name, value).setValue(value);
export const int_ = (name: string, value: number, min: number, max: number) => new IntegerSetting(name, value, min, max).setValue(value);
export const int = (value: number, min: number, max: number) => new IntegerSetting("", value, min, max).setValue(value);
export const bool = (value: boolean) => new BooleanSetting("", value).setValue(value);
export const bool_ = (name: string, value: boolean) => new BooleanSetting(name, value).setValue(value);
export const float = (value: number, min: number, max: number) => new FloatSetting("", value, min, max).setValue(value);
export const float_ = (name: string, value: number, min: number, max: number) => new FloatSetting(name, value, min, max).setValue(value);
export const position = (min: number, max: number) => new StringSetting("", "0, 0, 0", min, max).setValue("0, 0, 0");  // TODO-dp - needs work
export const select = (value: string, values: string[]) => new SelectSetting("", value, values.map((v, i) => new SelectOption(i, v, v))).setValue(value);
export const select_ = (name: string, value: string, values: string[]) => new SelectSetting(name, value, values.map((v, i) => new SelectOption(i, v, v))).setValue(value);
export const group = (group: string, attr: SettingAttr = 0) => new GroupSetting("", group, attr);
/** A select whose config.yaml value may be any text starting with one of the options, ignoring case. */
export const selectPrefix = (value: string, values: string[]) => {
  const s = select(value, values);
  s.prefix = true;
  return s;
}
/** Marks a setting as written only when configured ([R378]). */
export function sparse<S extends Setting<any, any>>(s: S): S {
  s.sparse = true;
  return s;
}
/** A text setting holding feed bands, edited with the bands dialog ([R400]). */
export function bandsText(s: StringSetting): StringSetting {
  s.editor = 'bands';
  return s;
}
export const pin = (cap: PinCap) => new PinSetting("", NO_PIN_CONFIG, cap).setValue(NO_PIN_CONFIG);

export function cloneSetting<T extends Setting<any, T>>(s: T): T {
  return s.clone()
}

export abstract class Settings {
  public settings?: SettingGroup

  protected abstract loadSettings(): Promise<SettingGroup>

  abstract saveSetting(s: Setting<any, any>): Promise<any>

  abstract saveSettings(): Promise<void>

  load(): Promise<SettingGroup> {
    if (this.settings != undefined) {
      return Promise.resolve(this.settings)
    }
    return this.loadSettings()
      .then(settings => this.settings = settings)
  }

  reload(): Promise<SettingGroup> {
    this.settings = undefined;
    return this.load();
  }

  parseSetting(s: any): Setting<any, any> {
    switch (s.T) {
      case "I":
        return int_(s.P, parseInt(s.V), parseInt(s.M), parseInt(s.S))
      case "R":
        return float_(s.P, parseFloat(s.V), -1e6, 1e6)
      case "S":
        return string_(s.P, s.V, parseInt(s.M), parseInt(s.S))
      case "A":
        return alpha_(s.P, s.V)
      case "B": {
        // a choice: [ESP400] lists the options as [{name: id}, ...] (ids as numbers or strings) and V is
        // the chosen id. The options False/True make a boolean.
        let options = (s.O as Record<string, number | string>[])
          .map(o => Object.entries(o)[0])
          .map(([name, id]) => ({name, id: Number(id)}))
          .sort((o1, o2) => o1.id - o2.id);
        let names = options.map(o => o.name);
        if (names.join() == "False,True") {
          return bool_(s.P, Number(s.V) == 1)
        }
        return select_(s.P, options.find(o => o.id == Number(s.V))!.name, names)
      }
      default:
        throw `Unknown setting type ${s.T}`
    }
  }

  getDisplayGroups(): SettingGroup[] {
    return this.settings?.groups ?? [];
  }

  get = <T>(path: string): Setting<T, any> | undefined => {
    const root = this.settings;
    if (root == undefined) {
      return undefined;
    }
    // Status reports look settings up several times a second (e.g. the DRO's handwheel lock, [N2]): remember
    // the ones found, for this settings tree, instead of walking the whole tree each time.
    if (this.lookupRoot !== root) {
      this.lookupRoot = root;
      this.lookup.clear();
    }
    const key = path.toLowerCase();
    const cached = this.lookup.get(key);
    if (cached != undefined && cached.path.toLowerCase() == key) {
      return cached as Setting<T, any>;
    }
    const s = root.getSetting<T>(key);
    if (s != undefined) {
      this.lookup.set(key, s);
    }
    return s;
  }
  private lookupRoot?: SettingGroup
  private readonly lookup = new Map<string, Setting<any, any>>()
  intSetting = (path: string) => this.get(path) as IntegerSetting;
  floatSetting = (path: string) => this.get(path) as FloatSetting;
  pinSetting = (path: string) => this.get(path) as PinSetting;
  getOrDefault = <T>(name: string, def: T): T => this.get<T>(name)?.getValue() ?? def;
  getSelect = (name: string) => this.get(name) as SelectSetting | undefined;
  isConfigured = (name: string) => this.get(name)?.isConfigured();
}

export class SettingGroup {
  path: string;
  name: string
  attributes: SettingAttr
  settings: Setting<any, any>[]
  groups: SettingGroup[]
  parent?: SettingGroup;
  // the group is in the loaded config.yaml (see finalize)
  configured: boolean = false;

  constructor(path: string, attributes: SettingAttr,
    settings: Setting<any, any>[] = [], groups: SettingGroup[] = []) {
    this.path = path
    this.name = path.substring(path.lastIndexOf("/") + 1)
    this.attributes = attributes;
    this.settings = settings
    this.groups = groups
  }

  getSetting<T>(path: string): Setting<T, any> | undefined {
    for (const s of this.settings) {
      if (s.path.toLowerCase() == path) {
        return s
      }
    }
    for (const g of this.groups) {
      let s = g.getSetting(path);
      if (s != undefined) {
        return s as Setting<T, any>
      }
    }
    return undefined
  }

  getGroup(path: string): SettingGroup | undefined {
    if (this.path.toLowerCase() == path.toLowerCase()) {
      return this
    }
    for (const child of this.groups) {
      let g = child.getGroup(path);
      if (g != undefined) {
        return g
      }
    }
    return undefined
  }

  getGroupByName(name: string): SettingGroup | undefined {
    if (this.name == name) {
      return this
    }
    for (const child of this.groups) {
      let g = child.getGroupByName(name);
      if (g != undefined) {
        return g
      }
    }
    return undefined
  }

  /**
   * Writes this group and the groups below it into the loaded config.yaml document, in place.
   *
   * A configured group that isn't in the file yet is written in full. A group that is in the file keeps its
   * keys; only the keys the user changed are added. A group that isn't configured (e.g. reset to defaults)
   * loses the keys this template knows; keys it doesn't know are never removed. The alternatives of a ONE_OF
   * group are written only when selected (see GroupSetting.save); call `removeDeselected` afterwards.
   */
  save(yml: YAML, ctx: SaveContext, force = false) {
    if (force || this.isConfigured()) {
      ctx.saved.add(this)
      let writeAll: boolean
      if (this.isVirtual()) {
        // a virtual group has no key of its own: it is new when none of its keys is in the file
        writeAll = !this.settings.some(s => s.isReal() && yml.has(s.path))
      } else {
        writeAll = yml.ensureGroup(this.path)
        if (writeAll) {
          ctx.created.add(this)
        }
      }
      this.settings.forEach(s => s.save(yml, writeAll, ctx))
    } else {
      this.settings.forEach(s => s.remove(yml))
      if (!this.isVirtual()) {
        yml.deleteIfEmpty(this.path)
      }
    }
    if (!this.isOneOf()) {
      this.groups.forEach(g => g.save(yml, ctx))
    }
  }

  /**
   * After `save`: when the user switched a ONE_OF group to another alternative (or to none), removes the
   * alternatives that weren't written. Inside a group other than the top level (e.g. a motor), an alternative
   * the template doesn't know (e.g. a TMC driver) is removed too, so that the motor doesn't end up with two
   * drivers. At the top level, unknown sections are kept (FluidNC allows several spindles).
   */
  removeDeselected(yml: YAML, ctx: SaveContext) {
    if (this.isOneOf() && this.groups.length > 0) {
      const switched = this.settings.some(s => s.selectionChanged()) || this.groups.some(g => ctx.created.has(g))
      if (switched) {
        this.groups.filter(g => !ctx.saved.has(g)).forEach(g => yml.delete(g.path))
        const container = this.groups[0].path.substring(0, this.groups[0].path.lastIndexOf("/"))
        if (container != "") {
          const root = this.getRoot()
          yml.groupKeys(container)
            .filter(key => root.getGroup(container + "/" + key) == undefined)
            .forEach(key => yml.delete(container + "/" + key))
        }
      }
    }
    this.groups.forEach(g => g.removeDeselected(yml, ctx))
  }

  setParent(parent: SettingGroup): SettingGroup {
    this.parent = parent;
    return this
  }

  finalize(yml: YAML) {
    this.configured = yml.has(this.path)
    this.groups.forEach(g => g.finalize(yml))
    this.settings.forEach(s => s.finalize())
  }

  expandSettings(): Setting<any, any>[] {
    let expansion: Setting<any, any>[] = []
    let q = [...this.settings]
    while (q.length != 0) {
      let s = q.shift()!
      q.push(...s.linkedSettings())
      expansion.push(s)
    }
    return expansion
  }

  copyValuesFrom(g: SettingGroup) {
    this.settings.forEach(s1 => {
      let name1 = s1.path.substring(s1.path.lastIndexOf("/"));
      let s2 = g.settings.find(s => s.path.endsWith(name1))
      if (s2 != undefined) {
        s1.setValue(s2.getValue())
      }
    })
  }

  getUsedPins(set: Set2<Pin>) {
    for (const setting of this.settings) {
      let pin = setting.usedPin();
      if (pin) {
        set.add(pin)
      }
    }
    this.groups.forEach(g => g.getUsedPins(set))
  }

  getRoot = (r: SettingGroup = this): SettingGroup => r.parent == undefined ? r : this.getRoot(r.parent);
  isConfigured = (): boolean =>
    this.configured ||
    this.settings.some(s => s.isConfigured()) ||
    this.groups.some(g => g.isConfigured());

  isModified = (): boolean =>
    this.settings.some(s => s.isModified()) ||
    this.groups.some(g => g.isModified());

  isOneOf = () => (this.attributes & SettingAttr.ONE_OF) != 0
  isVirtual = () => (this.attributes & SettingAttr.VIRTUAL) != 0
  isHidden = () => (this.attributes & SettingAttr.HIDDEN) != 0

  resetToDefault() {
    this.configured = false;
    this.settings.forEach(s => s.resetToDefault());
    this.groups.forEach(g => g.resetToDefault());
  }
}

let acronyms = new Map([
  ["mm/min", "(mm/min)"],
  ["mm/sec2", "(mm/s\u00B2)"],
  ["mm", "(mm)"],
  ["ms", "(ms)"],
  ["us", "(us)"],
  ["Hz", "(Hz)"],
  ["hz", "(Hz)"],
  ["rpm", "RPM"],
  ["i2c", "I2C"],
  ["i2so", "I2SO"],
  ["pwm", "PWM"],
  ["atc", "ATC"],
  ["uart", "UART"],
  ["adcard", "SD Card"],
  ["sdcard", "SD Card"],
  ["spi", "SPI"],
  ["vspi", "VSPI"],
  ["miso", "MISO"],
  ["mosi", "MOSI"],
  ["sck", "SCK"],
  ["cs", "CS"],
  ["sda", "SDA"],
  ["scl", "SCL"],
  ["rxd", "RXD"],
  ["txd", "TXD"],
  ["rts", "RTS"],
  ["bck", "BCK"],
  ["ws", "WS"],
  ["ip", "IP"],
  ["wol", "Wake-on-LAN"],
  ["mac", "MAC"],
  ["mpg", "MPG"],
  ["ai", "AI"],
  ["api", "API"],
  // FluidNC drivers, spindles and buses ([R380])
  ["tmc", "TMC"],
  ["rc", "RC"],
  ["vfd", "VFD"],
  ["dac", "DAC"],
  ["phy", "PHY"],
  ["cts", "CTS"],
  ["oe", "OE"],
  ["rst", "Reset"],
  ["int", "Interrupt"],
  ["addr", "Address"],
  ["id", "ID"],
  ["ok", "OK"],
  ["cw", "CW"],
  ["ccw", "CCW"],
  ["cmd", "Command"],
  ["amps", "(A)"],
  ["ohms", "(\u03A9)"],
  ["percent", "(%)"],
  ["degrees", "(\u00B0)"],
  ["toff", "TOFF"],
  ["tpfd", "TPFD"],
  ["stallguard", "StallGuard"],
  ["stealthchop", "StealthChop"],
  ["coolstep", "CoolStep"],
  ["diag0", "DIAG0"],
  ["otpw", "OTPW"],
  ["pushpull", "Push-Pull"],
]);

export function groupName(path: string) {
  let name = path
    .replace("/axes/", "")
    .replaceAll('/', ' ')
    .replaceAll('_', ' ')
    .trim()
    .split(" ")
    .flatMap(splitNumber)
    .map(name => acronyms.get(name) ?? name)
    .map(capitalize)
    .join(" ");
  return renames.get(name) ?? name
}

export function settingName(name: string) {
  name = name
    .substring(name.lastIndexOf("/") + 1)
    .replaceAll('_', ' ')
    .replaceAll(' per ', '/')
    .split(" ")
    .map(name => acronyms.get(name) ?? name)
    .map(capitalize)
    .join(" ");
  return renames.get(name) ?? name
}

function splitNumber(name: string): string[] {
  if (name.length >= 2 && isDigit(charAt(name, -1)) && !isDigit(charAt(name, -2))) {
    return [dropLast(name), last(name)];
  } else {
    return [name];
  }
}

let renames = new Map([
  ["Enable Parking Override Control", "Parking Override Control"],
  ["Shared Stepper Disable Pin", "Shared Disable Pin"],
  ["Shared Stepper Reset Pin", "Shared Reset Pin"],
  ["Parking Override Control", "Parking Override"],
  ["Up (\u00B0)", "Up Angle (\u00B0)"],
  ["TMC 2160Pro", "TMC 2160 Pro"],
  ["TMC 5160Pro", "TMC 5160 Pro"],
  ["PlasmaSpindle", "Plasma"],
  ["ModbusVFD", "Modbus VFD"],
  ["DeltaMS300", "Delta MS300"],
  ["FolinnBD600", "Folinn BD600"],
  ["MollomG70", "Mollom G70"],
]);
