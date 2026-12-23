import {NO_PIN_CONFIG, NO_PIN_TEXT, parsePinConfig, PinCap} from './esp32';
import {pinButton, PinDialog} from './pindialog';
import {PinSetting} from './settings';
import {closeModal, getActiveModal} from '../dialog/modaldlg';
import * as feedback from '../ui/feedback';

afterEach(() => {
  while (getActiveModal()) {
    closeModal('');
  }
});

test('NO_PIN', () => {
  let setting = new PinSetting("foo", NO_PIN_CONFIG, PinCap.DAC)
  let dialog = new PinDialog("", setting, value => {
  });
});

test('gpio.26', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.26"), PinCap.DAC)
  let dialog = new PinDialog("", setting, value => {
  });
  expect(optionValues(dialog.pinElement)).toEqual([NO_PIN_TEXT, "gpio.25", "gpio.26"])
  expect(optionValues(dialog.biasElement)).toEqual(["od", "pu", "pd"])
  expect(optionValues(dialog.activeElement)).toEqual(["high", "low"])
  expect(dialog.value()).toEqual(parsePinConfig("gpio.26"))
});

test('gpio.34:low', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.34:low"), PinCap.Input)
  let dialog = new PinDialog("", setting, value => {
  });
  expect(optionValues(dialog.biasElement)).toEqual(["od"])
  expect(optionValues(dialog.activeElement)).toEqual(["high", "low"])
  expect(dialog.value()).toEqual(parsePinConfig("gpio.34:low"))
});

function optionValues(e: HTMLSelectElement): string[] {
  let texts: string[] = []
  for (const option of e.options) {
    texts.push(option.value)
  }
  return texts;
}

test('gpio.33:low:pu gives back the same pin, never undefined (bug 20)', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.33:low:pu"), PinCap.Input)
  let dialog = new PinDialog("", setting, value => {
  });
  expect(dialog.biasElement.value).toBe("pu")
  expect(dialog.activeElement.value).toBe("low")
  expect(dialog.value().toString()).toBe("gpio.33:pu:low")
});

test('other attributes of the pin are kept, unless the pin changes', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.26:ds2"), PinCap.DAC)
  let dialog = new PinDialog("", setting, value => {
  });
  expect(dialog.value().toString()).toBe("gpio.26:ds2")
  dialog.pinElement.value = "gpio.25"
  expect(dialog.value().toString()).toBe("gpio.25")
});

test('a pin this board does not have is offered as written and kept (bug 19)', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.11:low"), PinCap.Output)
  let dialog = new PinDialog("", setting, value => {
  });
  expect(optionValues(dialog.pinElement)[0]).toBe("gpio.11:low")
  expect(dialog.pinElement.value).toBe("gpio.11:low")
  expect(dialog.value().toString()).toBe("gpio.11:low")
});

test('nothing selected: the stored value', () => {
  let setting = new PinSetting("foo", parsePinConfig("gpio.26:pu:low"), PinCap.DAC)
  let dialog = new PinDialog("", setting, value => {
  });
  dialog.biasElement.replaceChildren()
  dialog.activeElement.replaceChildren()
  expect(dialog.value().toString()).toBe("gpio.26:pu:low")
});

describe('the dialog', () => {
  const buttonByText = (text: string) =>
      [...document.querySelectorAll('button')].find(b => b.textContent == text) as HTMLButtonElement;

  test('[R85] shows the title and the three selects with correct IDs; Ok sets the value and closes', () => {
    const set = jest.fn();
    new PinDialog("X limit", new PinSetting("foo", parsePinConfig("gpio.26"), PinCap.DAC), set);
    const modal = getActiveModal()!.element;
    expect(modal.querySelector('.titleText')!.textContent).toBe("X limit");
    const selects = [...modal.querySelectorAll('select')];
    expect(selects.map(e => e.id)).toEqual(["pin_name", "pin_bias", "pin_active"]);
    expect(selects.every(e => e.classList.contains('selectField'))).toBe(true);
    buttonByText("Ok").click();
    expect(set).toHaveBeenCalledWith(parsePinConfig("gpio.26"));
    expect(getActiveModal()).toBeNull();
    expect(document.body.contains(modal)).toBe(false);
  });

  test('[P6] [R85] pinButton renders inline label/value, plays feedback beep, opens PinDialog, and updates value on Ok', () => {
    const beepSpy = jest.spyOn(feedback, 'beep').mockImplementation(() => {});
    const setting = new PinSetting("foo", parsePinConfig("gpio.26"), PinCap.DAC);
    const set = jest.fn();
    const btn = pinButton('x_pin', 'X limit', setting, set);
    expect(btn.id).toBe('x_pin');
    expect(btn.title).toBe('X limit');
    expect(btn.querySelector('#x_pin_label')!.textContent).toBe('X limit');
    expect(btn.querySelector('.numFieldInlineValue')!.textContent).toBe('gpio.26');
    btn.click();
    expect(beepSpy).toHaveBeenCalledTimes(1);
    expect(getActiveModal()).not.toBeNull();
    (document.getElementById('pin_name') as HTMLSelectElement).value = NO_PIN_TEXT;
    buttonByText("Ok").click();
    expect(set).toHaveBeenCalledWith(NO_PIN_CONFIG);
    expect(btn.querySelector('#x_pin_label')!.textContent).toBe('X limit');
    expect(btn.querySelector('.numFieldInlineValue')!.textContent).toBe(NO_PIN_TEXT);
    expect(btn.querySelector('.numFieldInlineValue')!.classList.contains('pinUnset')).toBe(true);
    beepSpy.mockRestore();
  });

  test('Cancel, Escape and a tap outside close it without setting anything', () => {
    const set = jest.fn();
    const setting = new PinSetting("foo", parsePinConfig("gpio.26"), PinCap.DAC);
    new PinDialog("", setting, set);
    buttonByText("Cancel").click();
    expect(getActiveModal()).toBeNull();
    new PinDialog("", setting, set);
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(getActiveModal()).toBeNull();
    new PinDialog("", setting, set);
    getActiveModal()!.element.click();
    expect(getActiveModal()).toBeNull();
    expect(set).not.toHaveBeenCalled();
  });
});
