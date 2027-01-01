import { NumpadType } from '../ui/numpad';
import { AlertDialog } from '../dialog/alertdlg';
import { CssClass, setToggled } from '../ui/commonStyles';
import {
  numFieldButton, numFieldInlineLabelClass, numFieldInlineValueClass, selectField,
} from '../ui/controls';
import { Consumer } from '../common/common';
import { NO_PIN_TEXT } from './esp32';
import { groupName, SelectSetting, Setting, SettingGroup, Settings } from './settings';
import { element, label, panel, textInput } from '../ui/ui';
import { button, fullscreenButton } from '../ui/button';
import { ConfirmDialog } from '../dialog/confirmdlg';
import { restartChannel } from '../events/eventbus';
import { sendHttpRequest } from '../http/http';
import { pinButton, pinUnsetClass } from './pindialog';
import { bandsButton } from './bandsdialog';
import {
  configuredDotClass, configuredPaneClass, defaultPaneClass, disabledLabelClass, filterCountClass, filterGroupClass,
  filterPillClass, resetBtnClass, saveDirtyClass, settingsActionClass, settingsActionsClass, settingsControlClass,
  settingsHeaderBarClass, settingsHeaderMainClass, settingsInputClass, settingsInputRowClass, settingsLabelClass,
  settingsListClass, settingsPageTitleClass, settingsPaneClass, settingsPaneHeaderClass, settingsPaneTitleClass,
  settingsPanelClass, settingsRowClass, settingsSelectClass, settingsSelectRowClass, settingsToggleClass,
  settingsToggleStateClass, settingsValueClass, topPanelClass,
} from './settingsStyles';

export class EnableRule {
  settingPattern: string
  enabled: () => boolean

  constructor(settingName: string, enabled: () => boolean) {
    this.settingPattern = settingName;
    this.enabled = enabled;
  }
}

export type SettingsSaveMode = 'save' | 'restart' | 'auto';

export interface SettingsUIOptions {
  title?: string;
  mode?: SettingsSaveMode;
  filters?: boolean;
  /** Extra rows appended to a group's pane, by group path (e.g. the Dropbox account row, [R174]). */
  paneExtras?: Record<string, () => HTMLElement>;
}

type SettingsCategory = 'board' | 'buses' | 'axes' | 'motors' | 'drivers' | 'homing' | 'mpg' | 'spindle' | 'control' | 'io';
type SettingsFilter = 'configured' | SettingsCategory;

const BOARD_GROUPS = new Set([
  '/general', '/various', '/sdcard', '/w5500', '/ethernet',
]);

const BUSES_GROUPS = new Set([
  '/i2so', '/i2c0', '/i2c1',
  '/spi', '/vspi',
  '/uart1', '/uart2', '/uart_channel1', '/uart_channel2',
]);

const AXES_GROUPS = new Set([
  '/stepping', '/axes', '/kinematics',
]);

const HOMING_GROUPS = new Set([
  '/start', '/parking',
]);

const SPINDLE_GROUPS = new Set([
  '/spindle', '/coolant', '/atc', '/synchro',
]);

const CONTROL_GROUPS = new Set([
  '/probe', '/control', '/macros',
]);

const AXIS_ROOT_RE = /^\/axes\/[^/]+$/;
const AXIS_MOTOR_RE = /^\/axes\/[^/]+\/motor\d+$/;
const AXIS_DRIVER_RE = /^\/axes\/[^/]+\/motor\d+\/driver$/;
const AXIS_HOMING_RE = /^\/axes\/[^/]+\/homing$/;
const AXIS_MPG_RE = /^\/axes\/[^/]+\/mpg$/;

function categoryOf(path: string): SettingsCategory {
  if (BOARD_GROUPS.has(path)) return 'board';
  if (BUSES_GROUPS.has(path)) return 'buses';
  if (AXES_GROUPS.has(path) || AXIS_ROOT_RE.test(path)) return 'axes';
  if (AXIS_MOTOR_RE.test(path)) return 'motors';
  if (AXIS_DRIVER_RE.test(path)) return 'drivers';
  if (HOMING_GROUPS.has(path) || AXIS_HOMING_RE.test(path)) return 'homing';
  if (AXIS_MPG_RE.test(path)) return 'mpg';
  if (SPINDLE_GROUPS.has(path)) return 'spindle';
  if (CONTROL_GROUPS.has(path)) return 'control';
  return 'io';
}

function matchesFilter(group: SettingGroup, filter: SettingsFilter): boolean {
  switch (filter) {
    case 'configured':
      return group.isModified();
    default:
      return categoryOf(group.path) == filter;
  }
}

/** The control of one setting and its label, as shown in a pane. */
interface SettingWidget {
  control: HTMLElement;
  label: HTMLElement;
}

/** One group's pane: its element, its Reset button (save mode only) and the widgets of its settings by path. */
interface PaneView {
  element: HTMLElement;
  resetBtn?: HTMLElement;
  widgets: Map<string, SettingWidget>;
}

// Callers pass the options for their page (see main.ts and wifi.ts); these are only the fallbacks.
const DEFAULT_OPTIONS: Required<SettingsUIOptions> = { title: 'Settings', mode: 'save', filters: false, paneExtras: {} };

export class SettingsUI {
  readonly settings: Settings;
  private readonly id: string;
  private readonly title: string;
  private readonly mode: SettingsSaveMode;
  private readonly showFilters: boolean;
  private readonly paneExtras: Record<string, () => HTMLElement>;
  private readonly highlightConfigured: boolean;
  private enableRules: EnableRule[];
  private activeFilter: SettingsFilter = 'configured';
  private filterInitialized = false;
  private dirty = false;
  private saveBtn?: HTMLButtonElement;
  private filterButtons = new Map<SettingsFilter, HTMLButtonElement>();
  private configuredCountEl?: HTMLElement;
  // The UI holds its own elements (no lookups by id): the container of the panes (from create()) and
  // the panes currently shown, by group path. A pane is replaced when it is redrawn.
  private panesEl?: HTMLElement;
  private panes = new Map<string, PaneView>();

  constructor(settings: Settings, id: string, optionsOrRule?: SettingsUIOptions | EnableRule, ...enableRules: EnableRule[]) {
    this.settings = settings;
    this.id = id;
    let opts: SettingsUIOptions = {};
    if (optionsOrRule instanceof EnableRule) {
      this.enableRules = [optionsOrRule, ...enableRules];
    } else {
      opts = optionsOrRule ?? {};
      this.enableRules = enableRules;
    }
    this.title = opts.title ?? DEFAULT_OPTIONS.title;
    this.mode = opts.mode ?? DEFAULT_OPTIONS.mode;
    this.showFilters = opts.filters ?? DEFAULT_OPTIONS.filters;
    this.paneExtras = opts.paneExtras ?? DEFAULT_OPTIONS.paneExtras;
    this.highlightConfigured = this.showFilters;
  }

  loadAndDisplay() {
    this.settings.load()
      .then(() => this.display())
      .catch(reason => {
        // nothing was loaded, so there is nothing that could be saved
        this.updateSaveEnabled();
        new AlertDialog("Error", "Cannot load the settings: " + reason);
      })
  }

  private updateSaveEnabled() {
    if (this.saveBtn) {
      this.saveBtn.disabled = this.settings.settings == undefined;
    }
  }

  private restartFluidNC() {
    new ConfirmDialog("Restart FluidNC", () => {
      restartChannel.sendEvent();
      sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP444]RESTART"));
    });
  }

  private markDirty(dirty: boolean) {
    this.dirty = dirty;
    if (this.saveBtn) {
      this.saveBtn.classList.toggle(saveDirtyClass.name, dirty);
    }
  }

  private doReload() {
    this.settings.reload()
      .then(() => {
        this.markDirty(false);
        this.panesEl?.replaceChildren();
        this.panes.clear();
        this.display();
      })
      .catch(reason => new AlertDialog("Error", "" + reason));
  }

  settingsNavPanel() {
    const items: HTMLElement[] = [
      element('div', '', settingsPageTitleClass, this.title),
    ];

    if (this.showFilters) {
      this.filterButtons.clear();
      const makePill = (key: SettingsFilter, text: string, withCount = false) => {
        const countEl = withCount ? element('span', '', filterCountClass, '') : undefined;
        const content = countEl
          ? [element('span', '', undefined, text), countEl]
          : text;
        const b = button(`${this.id}-filter-${key}`, content, text, () => {
          this.activeFilter = key;
          this.applyFilter();
        }, '', filterPillClass);
        this.filterButtons.set(key, b);
        if (key == 'configured') this.configuredCountEl = countEl;
        return b;
      };
      items.push(panel('', filterGroupClass, [
        makePill('configured', 'Configured', true),
        makePill('board', 'Board'),
        makePill('buses', 'Buses'),
        makePill('axes', 'Axes'),
        makePill('motors', 'Motors'),
        makePill('drivers', 'Drivers'),
        makePill('homing', 'Homing'),
        makePill('mpg', 'MPG'),
        makePill('spindle', 'Spindle'),
        makePill('control', 'Control'),
        makePill('io', 'I/O'),
      ]));
    }

    const actions: HTMLElement[] = [];
    if (this.mode == 'save') {
      this.saveBtn = button(`${this.id}-save`, 'Save', 'Save Settings', () =>
        // inside the promise, so that an error thrown while saving reaches the catch
        Promise.resolve()
          .then(() => this.settings.saveSettings())
          .then(() => {
            // only after the upload succeeded
            this.markDirty(false);
            new ConfirmDialog("Settings saved. Restart FluidNC?", () => {
              restartChannel.sendEvent();
              sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP444]RESTART"));
            });
          })
          .catch(reason => new AlertDialog("Save Failed", "Error " + reason)),
        '', settingsActionClass);
      this.updateSaveEnabled();
      const reloadBtn = button(`${this.id}-reload`, 'Reload', 'Reload settings from controller', () => {
        if (this.dirty) {
          new ConfirmDialog('Discard unsaved changes and reload settings?', () => this.doReload());
        } else {
          this.doReload();
        }
      }, '', settingsActionClass);
      actions.push(this.saveBtn, reloadBtn);
    } else if (this.mode == 'restart') {
      actions.push(button(`${this.id}-restart`, 'Restart FluidNC', 'Restart FluidNC to apply WiFi changes',
        () => this.restartFluidNC(), '', settingsActionClass));
    }
    if (actions.length > 0) {
      items.push(panel('', settingsActionsClass, actions));
    }

    return panel('', settingsHeaderBarClass, [
      panel('', settingsHeaderMainClass, items),
      fullscreenButton(`${this.id}-fullscreen`),
    ]);
  }

  create(): HTMLElement {
    // the id stays for the page's CSS and tests
    this.panesEl = panel(this.id, settingsPanelClass, []);
    return panel("", topPanelClass, [
      this.settingsNavPanel(),
      this.panesEl
    ])
  }

  /** Shows the loaded settings: creates the panes the first time, then updates their widgets. Needs create() first. */
  display() {
    this.updateSaveEnabled()
    const e = this.panesEl;
    if (e == undefined) {
      return;
    }
    if (e.children.length == 0) {
      e.replaceChildren(...this.createPanes())
    } else {
      this.update()
    }
    this.updateVisibility()
    if (this.showFilters) {
      if (!this.filterInitialized) {
        const configuredCount = this.visibleGroups().filter(g => g.isModified()).length;
        this.activeFilter = configuredCount > 0 ? 'configured' : 'board';
        this.filterInitialized = true;
      }
      this.applyFilter();
    }
  }

  private visibleGroups(): SettingGroup[] {
    return this.settings.getDisplayGroups()?.filter(g => !g.isHidden()) ?? [];
  }

  private updateFilterCounts() {
    if (!this.showFilters) {
      return;
    }
    const groups = this.visibleGroups();
    const configured = groups.filter(g => g.isModified()).length;
    if (this.configuredCountEl) {
      this.configuredCountEl.textContent = '' + configured;
    }
  }

  private applyFilter() {
    if (!this.showFilters) {
      return;
    }
    this.updateFilterCounts();
    this.filterButtons.forEach((btn, key) => setToggled(btn, key == this.activeFilter));
    for (const g of this.visibleGroups()) {
      const pane = this.panes.get(g.path);
      if (pane) {
        pane.element.style.display = matchesFilter(g, this.activeFilter) ? '' : 'none';
      }
    }
  }

  createPanes() {
    this.panes.clear();
    return this.visibleGroups().map(g => this.createPane(g));
  }

  /** Creates the pane of a group and makes it the group's current pane (see redrawPane). */
  createPane(group: SettingGroup): HTMLElement {
    // the ids are not used by the UI itself; tests and the end-to-end tests find elements by them
    let paneId = `${group.path}-pane`, listId = `${group.path}-list`;
    let title = panel("", settingsPaneTitleClass, [
      element("span", "", configuredDotClass),
      element("span", "", undefined, groupName(group.path)),
    ]);
    let headerItems: HTMLElement[] = [title];
    let resetBtn: HTMLElement | undefined;
    if (this.mode == 'save') {
      resetBtn = button(`${group.path}-reset`, "Reset", "Reset to defaults",
        () => new ConfirmDialog(`Reset ${groupName(group.path)} settings?`, () => this.resetGroup(group)),
        "", resetBtnClass);
      headerItems.push(resetBtn);
    }
    let header = panel("", settingsPaneHeaderClass, headerItems);

    const widgets = new Map<string, SettingWidget>();
    let rows: HTMLElement[] = group.expandSettings().map(s => {
      const built = this.createRow(s, _ => {
        if (this.mode == 'save') {
          this.markDirty(true);
        }
        this.redrawPane(group);
        this.updateFilterCounts();
      });
      widgets.set(s.path, {control: built.control, label: built.label});
      return built.row;
    });
    const extra = this.paneExtras[group.path];
    if (extra) rows.push(extra());
    let list = panel(listId, settingsListClass, rows);
    const pane: PaneView = {element: panel(paneId, settingsPaneClass, [header, list]), resetBtn, widgets};
    this.panes.set(group.path, pane);
    this.updatePaneStyle(pane, group);
    return pane.element;
  }

  /** Replaces the group's pane (if shown) with a new one, e.g. to show the settings of another chosen group. */
  private redrawPane(group: SettingGroup) {
    const old = this.panes.get(group.path)?.element;
    const fresh = this.createPane(group);
    old?.replaceWith(fresh);
  }

  /** The widgets showing a setting (normally one). */
  private widgetsOf(path: string): SettingWidget[] {
    const result: SettingWidget[] = [];
    this.panes.forEach(p => {
      const w = p.widgets.get(path);
      if (w) {
        result.push(w);
      }
    });
    return result;
  }

  private resetGroup(group: SettingGroup) {
    group.resetToDefault();
    if (this.mode == 'save') {
      this.markDirty(true);
    }
    this.update();
    this.updateVisibility();
    this.updateGroupStyles();
    this.updateFilterCounts();
    // Re-create the pane to ensure widgets (especially dropdowns) are refreshed
    if (this.panes.has(group.path)) {
      this.redrawPane(group);
    }
  }

  private createRow(s: Setting<any, any>, redrawCallback: Consumer<string>): {row: HTMLElement; control: HTMLElement; label: HTMLElement} {
    const fieldLabel = (htmlFor?: string) => {
      const lbl = document.createElement('label');
      lbl.id = `${s.path}_label`;
      if (htmlFor) lbl.htmlFor = htmlFor;
      lbl.className = settingsLabelClass.name;
      lbl.textContent = s.name;
      return lbl;
    };
    const numpad = (setting: Setting<any, any>, type: NumpadType, convert: (v: string) => any) => {
      const btn = numFieldButton({
        id: setting.path,
        label: setting.name,
        title: setting.name,
        valueText: '' + setting.getValue(),
        getNumpadValue: () => '' + setting.getValue(),
        type,
        variant: 'inline',
        css: settingsControlClass,
        onCommit: v => {
          setting.setValue(convert(v));
          this.updateWidget(btn, setting);
          this.saveSetting(setting);
        },
      });
      const lbl = btn.querySelector(`.${numFieldInlineLabelClass.name}`) as HTMLElement | null;
      if (lbl) lbl.id = `${setting.path}_label`;
      return {row: btn, control: btn, label: lbl ?? btn};
    };
    return s.accept<{row: HTMLElement; control: HTMLElement; label: HTMLElement}>({
      integer: setting => numpad(setting, NumpadType.INTEGER, Number),
      float: setting => numpad(setting, NumpadType.FLOAT, Number),
      alphanumeric: setting => numpad(setting, NumpadType.IP, v => v),
      boolean: setting => {
        const lbl = element('span', `${setting.path}_label`, settingsLabelClass, setting.name);
        const state = element('span', '', settingsToggleStateClass, setting.getValue() ? 'On' : 'Off');
        const btn = button(setting.path, [lbl, state], setting.name, () => {
          const next = !setting.getValue();
          setting.setValue(next);
          this.updateToggle(btn, next);
          this.saveSetting(setting);
        }, '', settingsToggleClass);
        this.updateToggle(btn, setting.getValue());
        return {row: btn, control: btn, label: lbl};
      },
      string: setting => {
        if (setting.editor == 'bands') {
          const btn = bandsButton(setting.name, setting, value => {
            setting.setValue(value);
            this.saveSetting(setting);
          });
          btn.classList.add(settingsControlClass.name);
          const lbl = btn.querySelector(`.${numFieldInlineLabelClass.name}`) as HTMLElement;
          return {row: btn, control: btn, label: lbl};
        }
        const lbl = fieldLabel(setting.path);
        const input = textInput(setting.path, '', setting.getValue(), (e) => {
          setting.setValue((e.target as HTMLInputElement).value);
          this.saveSetting(setting);
        }, settingsInputClass);
        if (setting.secret) {
          input.type = 'password';
          input.autocomplete = 'off';
          input.spellcheck = false;
        }
        return {row: panel('', settingsInputRowClass, [lbl, input]), control: input, label: lbl};
      },
      pin: setting => {
        const btn = pinButton(setting.path, setting.name, setting, value => {
          setting.setValue(value);
          this.saveSetting(setting);
        });
        btn.classList.add(settingsControlClass.name);
        const lbl = btn.querySelector(`.${numFieldInlineLabelClass.name}`) as HTMLElement | null;
        if (lbl) lbl.id = `${setting.path}_label`;
        return {row: btn, control: btn, label: lbl ?? btn};
      },
      // choosing another group shows other settings: the pane is redrawn
      group: setting => {
        const lbl = fieldLabel(setting.path);
        const sel = select(setting.path, settingsSelectClass, setting, value => redrawCallback?.(value));
        return {row: panel('', settingsSelectRowClass, [lbl, sel]), control: sel, label: lbl};
      },
      select: setting => {
        const lbl = fieldLabel(setting.path);
        const sel = select(setting.path, settingsSelectClass, setting, _ => this.saveSetting(setting));
        return {row: panel('', settingsSelectRowClass, [lbl, sel]), control: sel, label: lbl};
      },
      other: setting => {
        const lbl = label(`${setting.path}_label`, setting.name, settingsLabelClass);
        const val = label(setting.path, 'N/A', settingsValueClass);
        return {row: panel('', settingsRowClass, [lbl, val]), control: val, label: lbl};
      },
    });
  }

  private updateToggle(btn: HTMLButtonElement, on: boolean) {
    const state = btn.querySelector(`.${settingsToggleStateClass.name}`);
    if (state) {
      state.textContent = on ? 'On' : 'Off';
    } else {
      btn.textContent = on ? 'On' : 'Off';
    }
    btn.setAttribute('aria-pressed', String(on));
    setToggled(btn, on);
  }

  update(group: SettingGroup = this.settings.settings!) {
    group.settings.forEach(s => this.widgetsOf(s.path).forEach(w => this.updateWidget(w.control, s)))
    group.groups.forEach(g => this.update(g))
  }

  updateWidget(e: HTMLElement, s: Setting<any, any>) {
    if (e instanceof HTMLButtonElement && typeof s.getValue() == "boolean") {
      this.updateToggle(e, s.getValue());
    } else if (e instanceof HTMLInputElement) {
      if (e.type == "checkbox") {
        e.checked = s.getValue();
      } else {
        e.value = s.getValue();
      }
    } else if (e instanceof HTMLSelectElement) {
      e.value = "" + (s as SelectSetting).index();
    } else {
      const valueEl = e.querySelector(`.${numFieldInlineValueClass.name}`);
      const text = s.stringValue();
      if (valueEl) {
        valueEl.textContent = text;
        if (pinUnsetClass && (valueEl.classList.contains(pinUnsetClass.name) || text == NO_PIN_TEXT)) {
          valueEl.classList.toggle(pinUnsetClass.name, text == NO_PIN_TEXT);
        }
      } else {
        e.innerText = text;
      }
    }
  }

  private saveSetting(setting: Setting<any, any>) {
    this.settings
      .saveSetting(setting)
      .then(() => {
        if (this.mode == 'save') {
          this.markDirty(true);
        }
        this.updateVisibility()
        this.updateGroupStyles()
        this.updateFilterCounts()
      })
      .catch(reason => {
        setting.undo()
        this.widgetsOf(setting.path).forEach(w => this.updateWidget(w.control, setting))
        new AlertDialog("Set failed", "Error " + reason)
      })
  }

  updateVisibility(group: SettingGroup = this.settings.settings!) {
    for (const setting of group.settings) {
      let enabled = this.enableRules.find(rule => setting.path.match(rule.settingPattern) && !rule.enabled()) == undefined;
      for (const w of this.widgetsOf(setting.path)) {
        (w.control as any).disabled = !enabled;  // buttons, inputs and selects
        w.label.classList.toggle(disabledLabelClass.name, !enabled);
      }
    }
    for (const g of group.groups) {
      this.updateVisibility(g)
    }
  }

  updateGroupStyles() {
    this.settings.getDisplayGroups()?.forEach(g => {
      const pane = this.panes.get(g.path);
      if (pane) {
        this.updatePaneStyle(pane, g);
      }
    });
  }

  private updatePaneStyle(pane: PaneView, group: SettingGroup) {
    const e = pane.element;
    const isModified = group.isModified();
    if (this.highlightConfigured) {
      e.classList.toggle(configuredPaneClass.name, isModified);
      e.classList.toggle(defaultPaneClass.name, !isModified);
    } else {
      e.classList.remove(configuredPaneClass.name, defaultPaneClass.name);
    }
    if (pane.resetBtn) {
      pane.resetBtn.style.visibility = isModified ? "visible" : "hidden";
    }
  }
}

export function select(id: string, css: CssClass, select: SelectSetting, onChange?: Consumer<string>) {
  return selectField({
    id,
    css,
    options: select.options.map(o => ({value: '' + o.id, label: o.text})),
    value: '' + select.index(),
    onChange: raw => {
      const value = select.findOption(Number(raw))!.value;
      select.setValue(value);
      onChange?.(value);
    },
  });
}
