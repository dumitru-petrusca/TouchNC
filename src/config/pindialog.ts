import {element, panel} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {
  numFieldInlineClass, numFieldInlineLabelClass, numFieldInlineLabelledClass, numFieldInlineValueClass, selectField,
} from '../ui/controls';
import {beep} from '../ui/feedback';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {PinSetting, SelectOption} from './settings';
import {Consumer} from '../common/common';
import {machineSettings} from './machinesettings';
import {esp32, NO_PIN, NO_PIN_CONFIG, NO_PIN_TEXT, parsePinConfig, Pin, PinActive, PinBias, PinCap, pinComparator, PinConfig} from './esp32';
import {List} from '../common/list';

export class PinDialog {
  pin: Pin;
  pinElement = selectField({
    id: 'pin_name',
    options: [],
    css: pinSelectClass,
    onChange: () => {
      this.pin = this.value().pin;
      this.updateBiasOptions();
    },
  });
  biasElement = selectField({
    id: 'pin_bias',
    options: [],
    css: pinSelectClass,
    onChange: () => {},
  });
  activeElement = selectField({
    id: 'pin_active',
    options: [],
    css: pinSelectClass,
    onChange: () => {},
  });
  private caps: PinCap;
  private active: PinActive;
  private bias: PinBias;
  private readonly original: PinConfig;

  constructor(title: string, pinSetting: PinSetting, set: Consumer<PinConfig>) {
    this.original = pinSetting.getValue();
    this.pin = pinSetting.pin();
    this.caps = pinSetting.caps;
    this.bias = pinSetting.bias();
    this.active = pinSetting.active();
    this.addPinOptions();
    this.updateBiasOptions();
    this.addActiveOptions();
    // Cancel, Escape and a tap outside close it without a change
    const shell: DialogShell = new DialogShell({
      title,
      body: panel("", controlRowClass, [this.pinElement, this.biasElement, this.activeElement]),
      actions: [
        dialogButton("", "Cancel", () => shell.close()),
        dialogButton("", "Ok", () => {
          set(this.value())
          shell.close()
        }, "primary"),
      ],
    })
  }

  addPinOptions() {
    let pins = esp32.getPins(this.caps)
        .remove(machineSettings.getUsedPins())
        .addAll(NO_PIN, this.pin)
        .sortedList(pinComparator)
        .map(p => optionElement(p.toString(), p.toString()))
    if (this.original.raw != undefined) {
      // a pin we don't know (e.g. another board's), offered as it was written so that OK keeps it
      pins.pushFirst(optionElement(this.original.raw, this.original.raw))
    }
    this.pinElement.replaceChildren(...pins)
    this.pinElement.value = this.original.raw ?? this.pin.toString()
  }

  updateBiasOptions() {
    let biasList = new List<SelectOption>()
        .push(new SelectOption(0, "od", "Open Drain"))
        .pushIf(this.pin.hasCaps(PinCap.PullUp), () => new SelectOption(1, "pu", "Pull Up"))
        .pushIf(this.pin.hasCaps(PinCap.PullDown), () => new SelectOption(2, "pd", "Pull Down"))
        .map(o => optionElement(o.value, o.text))
    this.biasElement.replaceChildren(...biasList)
    if (biasList.find(b => b.value == this.bias) == undefined) {
      this.bias = "od"
    }
    this.biasElement.value = this.bias
  }

  addActiveOptions() {
    let ACTIVE = [new SelectOption(0, "high", "Active High"), new SelectOption(1, "low", "Active Low")]
    this.activeElement.replaceChildren(...ACTIVE.map(o => optionElement(o.value, o.text)))
    this.activeElement.value = this.active
  }

  value(): PinConfig {
    // nothing selected: the stored value
    let v = this.pinElement.selectedOptions.item(0)?.value ?? this.original.raw ?? this.pin.toString()
    let bias = this.biasElement.selectedOptions.item(0)?.value ?? this.bias
    let active = this.activeElement.selectedOptions.item(0)?.value ?? this.active
    if (v == this.original.raw) {
      return this.original
    }
    if (v == NO_PIN_TEXT) {
      return NO_PIN_CONFIG
    }
    const samePin = v == this.original.pin.toString()
    if (bias != "od") {
      v += ":" + bias
    }
    if (active != "high") {
      v += ":" + active
    }
    if (samePin) {
      // other attributes of the same pin (e.g. the drive strength `ds2`) are kept
      this.original.options.forEach(o => v += ":" + o)
    }
    return parsePinConfig(v);
  }
}

function optionElement(value: string, text: string) {
  const option = document.createElement("option") as HTMLOptionElement
  option.value = value;
  option.text = text;
  return option
}

export function pinButton(id: string, title: string, pinSetting: PinSetting, set: Consumer<PinConfig>): HTMLButtonElement {
  const valueText = pinSetting.stringValue();
  const lbl = element('span', id ? `${id}_label` : '', numFieldInlineLabelClass, title);
  const val = element('span', '', numFieldInlineValueClass.plus(valueText == NO_PIN_TEXT ? pinUnsetClass : undefined), valueText);
  const btn = element('button', id, numFieldInlineClass.plus(numFieldInlineLabelledClass), [lbl, val]) as HTMLButtonElement;
  btn.type = 'button';
  if (title) btn.title = title;
  btn.onclick = function (_: Event) {
    beep();
    new PinDialog(title, pinSetting, value => {
      const next = value.toString();
      val.textContent = next;
      val.classList.toggle(pinUnsetClass.name, next == NO_PIN_TEXT);
      set(value);
    });
  };
  return btn;
}

export const pinUnsetClass = cssClass("pinUnset", css`
  color: var(--muted);
  font-weight: 600;
`)

export const controlRowClass = cssClass("controlRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

const pinSelectClass = cssClass("pinSelect", css`
  width: 100%;
  min-width: 0;
`)
