import { numpadButton, NumpadType } from '../ui/numpad';
import { AlertDialog } from '../dialog/alertdlg';
import { translate } from '../translate';
import { btnClass, css, cssClass, CssClass, setToggled } from '../ui/commonStyles';
import { Consumer } from '../common/common';
import { AlphanumericSetting, BooleanSetting, FloatSetting, groupName, GroupSetting, IntegerSetting, PinSetting, SelectSetting, Setting, SettingGroup, Settings, StringSetting } from './settings';
import { element, getElement, ifPresent, label, panel, setEnabled, textInput, toggleFullscreen } from '../ui/ui';
import { btnIcon, button } from '../ui/button';
import { Icon } from '../ui/icons';
import { ConfirmDialog } from '../dialog/confirmdlg';
import { restartChannel } from '../events/eventbus';
import { sendHttpRequest } from '../http/http';
import { pinButton } from './pindialog';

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

function defaultOptionsFor(id: string): Required<SettingsUIOptions> {
  if (id == 'machineSettings') {
    return { title: 'Machine Settings', mode: 'save', filters: true };
  }
  if (id == 'wifisettings') {
    return { title: 'WiFi', mode: 'restart', filters: false };
  }
  if (id == 'preferences') {
    return { title: 'Preferences', mode: 'auto', filters: false };
  }
  return { title: 'Settings', mode: 'save', filters: false };
}

export class SettingsUI {
  readonly settings: Settings;
  private readonly id: string;
  private readonly title: string;
  private readonly mode: SettingsSaveMode;
  private readonly showFilters: boolean;
  private readonly highlightConfigured: boolean;
  private enableRules: EnableRule[];
  private activeFilter: SettingsFilter = 'configured';
  private filterInitialized = false;
  private dirty = false;
  private saveBtn?: HTMLButtonElement;
  private filterButtons = new Map<SettingsFilter, HTMLButtonElement>();
  private configuredCountEl?: HTMLElement;
  private allCountEl?: HTMLElement;

  constructor(settings: Settings, id: string, optionsOrRule?: SettingsUIOptions | EnableRule, ...enableRules: EnableRule[]) {
    this.settings = settings;
    this.id = id;
    const defaults = defaultOptionsFor(id);
    let opts: SettingsUIOptions = {};
    if (optionsOrRule instanceof EnableRule) {
      this.enableRules = [optionsOrRule, ...enableRules];
    } else {
      opts = optionsOrRule ?? {};
      this.enableRules = enableRules;
    }
    this.title = opts.title ?? defaults.title;
    this.mode = opts.mode ?? defaults.mode;
    this.showFilters = opts.filters ?? defaults.filters;
    this.highlightConfigured = this.showFilters;
  }

  loadAndDisplay() {
    this.settings.load()
      .then(() => this.display())
  }

  private restartFluidNC() {
    new ConfirmDialog(translate("Restart FluidNC"), () => {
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
        ifPresent(this.id, e => e.replaceChildren());
        this.display();
      })
      .catch(reason => new AlertDialog(translate("Error"), "" + reason));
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
        this.settings.saveSettings()
          .then(() => {
            this.markDirty(false);
            new ConfirmDialog(translate("Settings saved. Restart FluidNC?"), () => {
              restartChannel.sendEvent();
              sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP444]RESTART"));
            });
          })
          .catch(reason => new AlertDialog(translate("Save Failed"), "Error " + reason)),
        '', settingsActionClass);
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
    return panel("", topPanelClass, [
      this.settingsNavPanel(),
      panel(this.id, settingsPanelClass, [])
    ])
  }

  display() {
    ifPresent(this.id, e => {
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
    })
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
      ifPresent(`${g.path}-pane`, e => {
        e.style.display = matchesFilter(g, this.activeFilter) ? '' : 'none';
      });
    }
  }

  createPanes() {
    return this.visibleGroups().map(g => this.createPane(g));
  }

  createPane(group: SettingGroup): HTMLElement {
    let paneId = `${group.path}-pane`, listId = `${group.path}-list`;
    let title = panel("", settingsPaneTitleClass, [
      element("span", "", configuredDotClass),
      element("span", "", undefined, groupName(group.path)),
    ]);
    let headerItems: HTMLElement[] = [title];
    if (this.mode == 'save') {
      headerItems.push(button(`${group.path}-reset`, "Reset", "Reset to defaults",
        () => new ConfirmDialog(translate("Reset {{name}} settings?").replace("{{name}}", groupName(group.path)), () => this.resetGroup(group)),
        "", resetBtnClass));
    }
    let header = panel("", settingsPaneHeaderClass, headerItems);

    let rows: HTMLElement[] = group.expandSettings().map(s =>
      panel("", settingsRowClass, [
        label(s.path + "_label", s.name, settingsLabelClass),
        this.createWidget(s, _ => {
          if (this.mode == 'save') {
            this.markDirty(true);
          }
          getElement(paneId).replaceWith(this.createPane(group));
          this.updateFilterCounts();
        })
      ])
    );
    let list = panel(listId, settingsListClass, rows);
    const e = panel(paneId, settingsPaneClass, [header, list]);
    this.updatePaneStyle(e, group);
    return e;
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
    ifPresent(`${group.path}-pane`, e => e.replaceWith(this.createPane(group)));
  }

  createWidget(s: Setting<any, any>, redrawCallback: Consumer<string>): HTMLElement {
    if (s instanceof IntegerSetting) {
      const b = numpadButton(s.path, "", "" + s.getValue(), NumpadType.INTEGER, v => {
        s.setValue(Number(v))
        this.saveSetting(s);
      });
      b.classList.add(settingsControlClass.name);
      return b;
    } else if (s instanceof FloatSetting) {
      const b = numpadButton(s.path, "", "" + s.getValue(), NumpadType.FLOAT, v => {
        s.setValue(Number(v))
        this.saveSetting(s);
      });
      b.classList.add(settingsControlClass.name);
      return b;
    } else if (s instanceof BooleanSetting) {
      const btn = button(s.path, s.getValue() ? "On" : "Off", s.name, () => {
        const next = !s.getValue();
        s.setValue(next);
        this.updateToggle(btn, next);
        this.saveSetting(s);
      }, "", settingsToggleClass);
      this.updateToggle(btn, s.getValue());
      return btn;
    } else if (s instanceof StringSetting) {
      return textInput(s.path, "", s.getValue(), (e) => {
        s.setValue((e.target as HTMLInputElement).value)
        this.saveSetting(s);
      }, settingsInputClass)
    } else if (s instanceof PinSetting) {
      const b = pinButton("", s.name, s, value => {
        s.setValue(value)
        this.saveSetting(s);
      });
      b.classList.add(settingsControlClass.name);
      return b;
    } else if (s instanceof AlphanumericSetting) {
      const b = numpadButton(s.path, "", "" + s.getValue(), NumpadType.IP, v => {
        s.setValue(v)
        this.saveSetting(s);
      });
      b.classList.add(settingsControlClass.name);
      return b;
    } else if (s instanceof GroupSetting) {
      return select(s.path, btnClass.plus(settingsSelectClass), s, (value) => {
        redrawCallback?.(value)
      })
    } else if (s instanceof SelectSetting) {
      return select(s.path, btnClass.plus(settingsSelectClass), s, _ => this.saveSetting(s))
    } else {
      return label(s.path, "N/A", settingsValueClass);
    }
  }

  private updateToggle(btn: HTMLButtonElement, on: boolean) {
    btn.textContent = on ? "On" : "Off";
    setToggled(btn, on);
  }

  update(group: SettingGroup = this.settings.settings!) {
    group.settings.forEach(s => ifPresent(s.path, e => this.updateWidget(e, s)))
    group.groups.forEach(g => this.update(g))
  }

  updateWidget(e: HTMLElement, s: Setting<any, any>) {
    if (s instanceof BooleanSetting && e instanceof HTMLButtonElement) {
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
        ifPresent(setting.path, e => this.updateWidget(e, setting))
        new AlertDialog(translate("Set failed"), "Error " + reason)
      })
  }

  updateVisibility(group: SettingGroup = this.settings.settings!) {
    for (const setting of group.settings) {
      let enabled = this.enableRules.find(rule => setting.path.match(rule.settingPattern) && !rule.enabled()) == undefined;
      setEnabled(setting.path, enabled)
      ifPresent(setting.path + "_label", e => e.classList.toggle(disabledLabelClass.name, !enabled))
    }
    for (const g of group.groups) {
      this.updateVisibility(g)
    }
  }

  updateGroupStyles() {
    this.settings.getDisplayGroups()?.forEach(g => {
      ifPresent(`${g.path}-pane`, e => this.updatePaneStyle(e, g));
    });
  }

  updatePaneStyle(e: HTMLElement, group: SettingGroup) {
    const isModified = group.isModified();
    if (this.highlightConfigured) {
      e.classList.toggle(configuredPaneClass.name, isModified);
      e.classList.toggle(defaultPaneClass.name, !isModified);
    } else {
      e.classList.remove(configuredPaneClass.name, defaultPaneClass.name);
    }
    const resetBtn = e.querySelector(`[id="${group.path}-reset"]`) as HTMLElement;
    if (resetBtn) {
      resetBtn.style.visibility = isModified ? "visible" : "hidden";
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


const topPanelClass = cssClass("topPanel", css`
  display: grid;
  grid-template-rows: auto 1fr;
  gap: 10px;
  height: 100%;
  overflow: hidden;
  padding: 10px 10px 0 10px;
  box-sizing: border-box;

  text-align: center;
  background-color: var(--bg);
  color: var(--text);
  font-family: sans-serif;
  font-size: 3.2rem;
  user-select: none;

  width: 100%;
  max-width: 100%;
  max-height: 100%;
`)

const settingsHeaderBarClass = cssClass("settingsHeaderBar", css`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  width: 100%;
`)

const settingsPageTitleClass = cssClass("settingsPageTitle", css`
  font-size: 2.4rem;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  margin-right: 4px;
`)

const filterGroupClass = cssClass("settingsFilterGroup", css`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
`)

const filterPillClass = cssClass("settingsFilterPill", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: auto;
  height: 44px;
  padding: 0 14px;
  border-radius: 6px;
  font-size: 1.8rem;
  white-space: nowrap;
  background-color: var(--calc-util-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
`)

cssClass("settingsFilterPill.btnOn", css`
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-color: transparent;
`)

const filterCountClass = cssClass("settingsFilterCount", css`
  font-size: 1.45rem;
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
`)

const settingsActionsClass = cssClass("settingsActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
`)

const settingsActionClass = cssClass("settingsAction", css`
  width: auto;
  height: 44px;
  padding: 0 16px;
  border-radius: 6px;
  font-size: 1.9rem;
  white-space: nowrap;
`)

const saveDirtyClass = cssClass("settingsSaveDirty", css`
  background-color: #2f74d0;
  color: #ffffff;
`)

const settingsIconActionClass = cssClass("settingsIconAction", css`
  width: 48px;
  height: 44px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

const settingsPanelClass = cssClass("settingsPanel", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-rows: max-content;
  gap: 12px;
  align-content: start;
  padding-bottom: 12px;
  box-sizing: border-box;
  height: 100%;
  font-size: var(--text-small);
  overflow: auto;
`)

export const settingsPaneClass = cssClass("settingsPane", css`
  display: flex;
  flex-direction: column;
  background-color: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 8px;
  text-align: left;
`)

export const settingsPaneHeaderClass = cssClass("settingsPaneHeader", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  background: var(--card-header);
  color: var(--text);
  padding: 8px 12px;
  border-bottom: 1px solid var(--card-border);
  border-radius: 7px 7px 0 0;
  min-height: 44px;
  box-sizing: border-box;
`)

export const settingsPaneTitleClass = cssClass("settingsPaneTitle", css`
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 2.1rem;
  font-weight: 600;
  text-align: left;
  min-width: 0;
`)

const configuredDotClass = cssClass("configuredDot", css`
  display: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--card-configured-accent);
`)

const resetBtnClass = cssClass("settingsResetBtn", css`
  width: auto;
  height: 32px;
  padding: 0 12px;
  font-size: 1.6rem;
  border-radius: 4px;
  background-color: var(--calc-util-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  flex-shrink: 0;
`)

export const settingsListClass = cssClass("settingsList", css`
  display: flex;
  flex-direction: column;
  padding: 4px 12px 8px 12px;
`)

const settingsRowClass = cssClass("settingsRow", css`
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  padding: 5px 0;
  border-bottom: 1px solid var(--row-sep);
`)

cssClass("settingsRow:last-child", css`
  border-bottom: none;
`)

export const settingsLabelClass = cssClass("settingsLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
  min-height: 40px;
  font-size: 1.95rem;
  line-height: 1.15;
  color: var(--text);
`)

const disabledLabelClass = cssClass("settingsLabelDisabled", css`
  color: var(--muted);
  opacity: 0.55;
`)

const settingsValueClass = cssClass("settingsValue", css`
  text-align: right;
  font-size: 1.95rem;
`)

const settingsControlClass = cssClass("settingsControl", css`
  height: 42px;
  border-radius: 4px;
  font-size: 1.9rem;
  padding: 0 6px;
  box-sizing: border-box;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const settingsSelectClass = cssClass("settingsSelect", css`
  height: 42px;
  border-radius: 4px;
  font-size: 1.9rem;
  padding: 0 6px;
  box-sizing: border-box;
  text-align: center;
  text-align-last: center;
`)

const settingsInputClass = cssClass("settingsInput", css`
  height: 42px;
  border-radius: 4px;
  font-size: 1.9rem;
  padding: 0 8px;
  border: 1px solid var(--card-border);
  background: var(--input-bg);
  color: var(--text);
  box-sizing: border-box;
`)

const settingsToggleClass = cssClass("settingsToggle", css`
  height: 42px;
  border-radius: 4px;
  font-size: 1.9rem;
  background-color: var(--calc-util-bg);
  color: var(--muted);
  border: 1px solid var(--card-border);
`)

cssClass("settingsToggle.btnOn", css`
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-color: transparent;
`)

cssClass("settingsToggle:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  box-shadow: none;
`)

const configuredPaneClass = cssClass("configuredPane", css`
  border-left: 4px solid var(--card-configured-accent);
`)

cssClass("configuredPane .settingsPaneHeader", css`
  background: var(--card-configured-header);
`)

cssClass("configuredPane .configuredDot", css`
  display: inline-block;
`)

const defaultPaneClass = cssClass("defaultPane", css`
  opacity: 0.78;
`)

cssClass("defaultPane .settingsPaneTitle", css`
  color: var(--muted);
`)
