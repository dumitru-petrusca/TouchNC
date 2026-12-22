import {setToggled} from './commonStyles';
import {Consumer} from '../common/common';
import {SelectOption, SelectSetting} from '../config/settings';
import {btnIcon, button, iconText} from './button';
import {tabSelectChannel} from "../events/eventbus";

export class SettingButtonGroup {
  private setting: SelectSetting;
  private buttons?: HTMLButtonElement[];
  private consumer?: Consumer<string>;

  constructor(setting: SelectSetting, consumer?: Consumer<string>) {
    this.setting = setting;
    this.consumer = consumer;
    if (localStorage.getItem(setting.path) == null) {
      localStorage.setItem(setting.path, setting.getValue())
    }
    tabSelectChannel.register(_ => this.update(), "toggle", 0)
  }

  private update() {
    if (!this.buttons) {
      return;  // not built yet (e.g. a tab switch before the panel is shown)
    }
    this.buttons.forEach(b => setToggled(b, false))
    const options = this.setting.options;
    let value = localStorage.getItem(this.setting.path)!
    let i = options.findIndex(o => o.value == value);
    if (i < 0) {
      // a stored value that is no longer an option (e.g. after an upgrade): fall back to the setting's value
      i = Math.max(0, options.findIndex(o => o.value == this.setting.getValue()));
      value = options[i]?.value;
      if (value == undefined) {
        return;
      }
      localStorage.setItem(this.setting.path, value);
    }
    this.setting.setValue(value)
    setToggled(this.buttons[i], true)
  }

  build(): HTMLButtonElement[] {
    this.buttons = this.setting.options.map(o => this.makeButton(o));
    this.update()
    return this.buttons
  }

  private makeButton(option: SelectOption) {
    let content = option.icon ? (option.text ? iconText(option.icon, option.text) : btnIcon(option.icon)) : option.text;
    return button(option.value, content, `Feed ${option.text}`, _ => {
      localStorage.setItem(this.setting.path, option.value);
      this.update();
      this.consumer?.(option.value)
    });
  }
}
