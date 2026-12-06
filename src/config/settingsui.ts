import { numpadButton, NumpadType } from '../ui/numpad';
import { AlertDialog } from '../dialog/alertdlg';
import { translate } from '../translate';
import { btnClass, css, cssClass, CssClass, navRowClass } from '../ui/commonStyles';
import { Consumer } from '../common/common';
import { AlphanumericSetting, BooleanSetting, FloatSetting, groupName, GroupSetting, IntegerSetting, PinSetting, SelectSetting, Setting, SettingGroup, Settings, StringSetting } from './settings';
import { checkbox, element, getElement, ifPresent, label, panel, setEnabled, textInput, toggleFullscreen } from '../ui/ui';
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

export class SettingsUI {
  readonly settings: Settings;
  private readonly id: string;
  private enableRules: EnableRule[];

  constructor(settings: Settings, id: string, ...enableRules: EnableRule[]) {
    this.settings = settings;
    this.id = id;
    this.enableRules = enableRules;
  }

  loadAndDisplay() {
    this.settings.load()
      .then(() => this.display())
  }

  settingsNavPanel() {
    return panel('', navRowClass, [
      button('save', btnIcon(Icon.file), 'Save Settings',
        _ => this.settings.saveSettings()
          .then(_ => new ConfirmDialog(translate("Settings saved. Restart FluidNC?"), () => {
            restartChannel.sendEvent()
            sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP444]RESTART"));
          })
          )
          .catch(reason => new AlertDialog(translate("Save Failed"), "Error " + reason))
      ),
      button('fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen),
    ])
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
    })
  }

  createPanes() {
    return this.settings.getDisplayGroups()
      ?.filter(g => !g.isHidden())
      ?.map(g => this.createPane(g)) ?? [];
  }

  createPane(group: SettingGroup): HTMLElement {
    let paneId = `${group.path}-pane`, listId = `${group.path}-list`;
    let header = panel("", settingsPaneHeaderClass, [
      label("", groupName(group.path), settingsPaneTitleClass),
      button(`${group.path}-reset`, btnIcon(Icon.x), "Reset to defaults", () => new ConfirmDialog(translate("Reset {{name}} settings?").replace("{{name}}", groupName(group.path)), () => this.resetGroup(group)))
    ])
    header.style.gridColumn = "1 / 3";

    let children: HTMLElement[] = [header]
    group.expandSettings().forEach(s => {
      children.push(label(s.path + "_label", s.name, settingsLabelClass))
      children.push(this.createWidget(s, _ => getElement(paneId).replaceWith(this.createPane(group))))
    });
    let list = panel(listId, settingsListClass, children);
    const e = panel(paneId, settingsPaneClass, list);
    this.updatePaneStyle(e, group);
    return e;
  }

  private resetGroup(group: SettingGroup) {
    group.resetToDefault();
    this.update();
    this.updateVisibility();
    this.updateGroupStyles();
    // Re-create the pane to ensure widgets (especially dropdowns) are refreshed
    ifPresent(`${group.path}-pane`, e => e.replaceWith(this.createPane(group)));
  }

  createWidget(s: Setting<any, any>, redrawCallback: Consumer<string>): HTMLElement {
    if (s instanceof IntegerSetting) {
      return numpadButton(s.path, "", "" + s.getValue(), NumpadType.INTEGER, v => {
        s.setValue(Number(v))
        this.saveSetting(s);
      })
    } else if (s instanceof FloatSetting) {
      return numpadButton(s.path, "", "" + s.getValue(), NumpadType.FLOAT, v => {
        s.setValue(Number(v))
        this.saveSetting(s);
      })
    } else if (s instanceof BooleanSetting) {
      return checkbox(s.path, s.getValue(), checkboxClass, (e) => {
        s.setValue((e.target as HTMLInputElement).checked)
        this.saveSetting(s);
      })
    } else if (s instanceof StringSetting) {
      return textInput(s.path, "", s.getValue(), (e) => {
        s.setValue((e.target as HTMLInputElement).value)
        this.saveSetting(s);
      })
    } else if (s instanceof PinSetting) {
      return pinButton("", s.name, s, value => {
        s.setValue(value)
        this.saveSetting(s);
      })
    } else if (s instanceof AlphanumericSetting) {
      return numpadButton(s.path, "", "" + s.getValue(), NumpadType.IP, v => {
        s.setValue(v)
        this.saveSetting(s);
      })
    } else if (s instanceof GroupSetting) {
      return select(s.path, btnClass, s, (value) => {
        redrawCallback?.(value)
        //TODO-dp do I need to save anything?
      })
    } else if (s instanceof SelectSetting) {
      return select(s.path, btnClass, s, _ => this.saveSetting(s))
    } else {
      return label(s.path, "N/A", settingsValueClass);
    }
  }

  update(group: SettingGroup = this.settings.settings!) {
    group.settings.forEach(s => ifPresent(s.path, e => this.updateWidget(e, s)))
    group.groups.forEach(g => this.update(g))
  }

  updateWidget(e: HTMLElement, s: Setting<any, any>) {
    if (e instanceof HTMLInputElement) {
      if (e.type == "checkbox") {
        e.checked = s.getValue()
      } else {
        e.innerText = s.getValue();
      }
    } else if (e instanceof HTMLSelectElement) {
      e.value = "" + (s as SelectSetting).index()
    } else {
      e.innerText = s.getValue();
    }
  }

  private saveSetting(setting: Setting<any, any>) {
    this.settings
      .saveSetting(setting)
      .then(() => {
        this.updateVisibility()
        this.updateGroupStyles()
      })
      .catch(reason => {
        setting.undo()
        new AlertDialog(translate("Set failed"), "Error " + reason)
      })
  }

  updateVisibility(group: SettingGroup = this.settings.settings!) {
    for (const setting of group.settings) {
      let enabled = this.enableRules.find(rule => setting.path.match(rule.settingPattern) && !rule.enabled()) == undefined;
      setEnabled(setting.path, enabled)
      setEnabled(setting.path + "_label", enabled)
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
    if (isModified) {
      e.classList.add(configuredPaneClass.name);
      e.classList.remove(defaultPaneClass.name);
    } else {
      e.classList.add(defaultPaneClass.name);
      e.classList.remove(configuredPaneClass.name);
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

const settingsPanelClass = cssClass("settingsPanel", css`
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 2px;
  height: 100%;
  font-size: 25px;
  overflow: auto;
`)

export const settingsPaneClass = cssClass("settingsPane", css`
  text-align: center;
  padding-left: 5px;
  padding-right: 5px;
`)

export const settingsPaneTitleClass = cssClass("settingsPaneTitle", css`
  text-align: Left;
`)

export const settingsPaneHeaderClass = cssClass("settingsPaneHeader", css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  background: turquoise;
  color: #000;
  padding-right: 5px;

  & .btn {
    width: 30px;
    height: 30px;
    background: transparent;
  }
`)

export const settingsListClass = cssClass("settingsList", css`
  display: grid;
  grid-template-columns: 2fr 1fr;
  gap: 1px;
`)

export const settingsLabelClass = cssClass("settingsLabel", css`
  text-align: left;
  height: 40px;
`)

const settingsValueClass = cssClass("settingsValue", css`
  text-align: right;
`)

const checkboxClass = cssClass("checkboxClass", css`
  display: inline-block;
  text-align: left;
  font-size: 0.85em;
  user-select: auto;
  outline: none;
  cursor: pointer;
  border: 0.05rem solid #5755d9;
  padding: 0;
  width: 100%;
  height: 30px;
`)

const configuredPaneClass = cssClass("configuredPane", css`
  background-color: #e8f5e9;
  color: #000;
`)

const defaultPaneClass = cssClass("defaultPane", css`
  background-color: #f5f5f5;
  color: #000;
`)
