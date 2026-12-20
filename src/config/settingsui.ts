import { numpadButton, NumpadType } from '../ui/numpad';
import { AlertDialog } from '../dialog/alertdlg';
import { btnClass, CssClass, setToggled } from '../ui/commonStyles';
import { Consumer } from '../common/common';
import { groupName, SelectSetting, Setting, SettingGroup, Settings } from './settings';
import { element, label, panel, textInput, toggleFullscreen } from '../ui/ui';
import { btnIcon, button } from '../ui/button';
import { Icon } from '../ui/icons';
import { ConfirmDialog } from '../dialog/confirmdlg';
import { restartChannel } from '../events/eventbus';
import { sendHttpRequest } from '../http/http';
import { pinButton } from './pindialog';
import {
  configuredDotClass, configuredPaneClass, defaultPaneClass, disabledLabelClass, filterCountClass, filterGroupClass,
  filterPillClass, resetBtnClass, saveDirtyClass, settingsActionClass, settingsActionsClass, settingsControlClass,
  settingsHeaderBarClass, settingsIconActionClass, settingsInputClass, settingsLabelClass, settingsListClass,
  settingsPageTitleClass, settingsPaneClass, settingsPaneHeaderClass, settingsPaneTitleClass, settingsPanelClass,
  settingsRowClass, settingsSelectClass, settingsToggleClass, settingsValueClass, topPanelClass,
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

type SettingsFilter = 'configured' | 'all' | 'board' | 'axes' | 'io';

const BOARD_GROUPS = new Set([
  '/general', '/stepping', '/various',
  '/i2so', '/i2c0', '/i2c1',
  '/uart1', '/uart2', '/uart3',
  '/spi', '/vspi', '/uart_channel1',
  '/sdcard', '/w5500', '/uart_channel2',
]);

function matchesFilter(group: SettingGroup, filter: SettingsFilter): boolean {
  switch (filter) {
    case 'configured':
      return group.isModified();
    case 'all':
      return true;
    case 'board':
      return BOARD_GROUPS.has(group.path);
    case 'axes':
      return group.path == '/axes' || group.path.startsWith('/axes/') || group.path == '/kinematics' || group.path == '/parking';
    case 'io':
      return !BOARD_GROUPS.has(group.path) && !matchesFilter(group, 'axes');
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
  private allCountEl?: HTMLElement;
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
        if (key == 'all') this.allCountEl = countEl;
        return b;
      };
      items.push(panel('', filterGroupClass, [
        makePill('configured', 'Configured', true),
        makePill('all', 'All', true),
        makePill('board', 'Board & Buses'),
        makePill('axes', 'Axes'),
        makePill('io', 'Spindle & I/O'),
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
    actions.push(button(`${this.id}-fullscreen`, btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen, '', settingsIconActionClass));
    items.push(panel('', settingsActionsClass, actions));

    return panel('', settingsHeaderBarClass, items);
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
        this.activeFilter = configuredCount > 0 ? 'configured' : 'all';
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
    if (this.allCountEl) {
      this.allCountEl.textContent = '' + groups.length;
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
      const settingLabel = label(s.path + "_label", s.name, settingsLabelClass);
      const control = this.createWidget(s, _ => {
        if (this.mode == 'save') {
          this.markDirty(true);
        }
        this.redrawPane(group);
        this.updateFilterCounts();
      });
      widgets.set(s.path, {control, label: settingLabel});
      return panel("", settingsRowClass, [settingLabel, control]);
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

  createWidget(s: Setting<any, any>, redrawCallback: Consumer<string>): HTMLElement {
    const control = <E extends HTMLElement>(e: E): E => {
      e.classList.add(settingsControlClass.name);
      return e;
    };
    const numpad = (s: Setting<any, any>, type: NumpadType, convert: (v: string) => any) =>
      control(numpadButton(s.path, "", "" + s.getValue(), type, v => {
        s.setValue(convert(v))
        this.saveSetting(s);
      }));
    return s.accept<HTMLElement>({
      integer: s => numpad(s, NumpadType.INTEGER, Number),
      float: s => numpad(s, NumpadType.FLOAT, Number),
      alphanumeric: s => numpad(s, NumpadType.IP, v => v),
      boolean: s => {
        const btn = button(s.path, s.getValue() ? "On" : "Off", s.name, () => {
          const next = !s.getValue();
          s.setValue(next);
          this.updateToggle(btn, next);
          this.saveSetting(s);
        }, "", settingsToggleClass);
        this.updateToggle(btn, s.getValue());
        return btn;
      },
      string: s => {
        const input = textInput(s.path, "", s.getValue(), (e) => {
          s.setValue((e.target as HTMLInputElement).value)
          this.saveSetting(s);
        }, settingsInputClass);
        if (s.secret) {
          input.type = 'password';
          input.autocomplete = 'off';
          input.spellcheck = false;
        }
        return input;
      },
      pin: s => control(pinButton("", s.name, s, value => {
        s.setValue(value)
        this.saveSetting(s);
      })),
      // choosing another group shows other settings: the pane is redrawn
      group: s => select(s.path, btnClass.plus(settingsSelectClass), s, value => redrawCallback?.(value)),
      select: s => select(s.path, btnClass.plus(settingsSelectClass), s, _ => this.saveSetting(s)),
      other: s => label(s.path, "N/A", settingsValueClass),
    });
  }

  private updateToggle(btn: HTMLButtonElement, on: boolean) {
    btn.textContent = on ? "On" : "Off";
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
      e.innerText = s.getValue();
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
  let listener = (e: Event) => {
    let index = Number((e.target as HTMLSelectElement).value);
    let value = select.findOption(index)!.value;
    select.setValue(value)
    onChange?.(value)
  }
  const e = element("select", id, css, undefined, listener) as HTMLSelectElement;
  select.options.forEach(o => {
    const option = document.createElement("option") as HTMLOptionElement
    option.value = "" + o.id;
    option.text = o.text;
    option.textContent = o.text;
    e.appendChild(option);
  });
  e.value = "" + select.index()
  return e
}
