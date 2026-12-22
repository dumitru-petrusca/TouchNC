import './ui';
import './icons';
import './button';

import {numpadButton, Numpad, NumpadType, openCalculator} from './numpad';
import {closeModal, getActiveModal} from '../dialog/modaldlg';
import * as feedback from './feedback';

function wrap(): HTMLElement {
  const w = document.getElementById('numWrap');
  if (!w) throw new Error('numpad not open');
  return w;
}

function buttons(): HTMLButtonElement[] {
  return Array.from(wrap().querySelectorAll('button')) as HTMLButtonElement[];
}

function labels(): string[] {
  return buttons().map(b => b.textContent ?? '');
}

function btn(text: string): HTMLButtonElement {
  const b = buttons().find(e => e.textContent == text);
  if (!b) throw new Error(`button '${text}' not found in [${labels().join(', ')}]`);
  return b;
}

function click(...texts: string[]) {
  texts.forEach(t => btn(t).click());
}

function display(): string {
  return document.getElementById('numDisplay')!.textContent ?? '';
}

function expr(): string {
  // the expression element is the first child of the display panel (absent for IP)
  const disp = document.getElementById('numDisplay')!.parentElement!;
  return disp.children.length > 1 ? (disp.children[0].textContent ?? '') : '';
}

function key(k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', {key: k, cancelable: true, bubbles: true, ...init});
  window.dispatchEvent(e);
  return e;
}

function isOpen(): boolean {
  return document.getElementById('numWrap') != null;
}

afterEach(() => {
  let guard = 0;
  while (getActiveModal() != null && guard++ < 20) {
    closeModal();
  }
  document.body.innerHTML = '';
});

describe('numpad layouts', () => {
  test('standalone calculator (no setter) has C, = and Close on right, no Get/Set/Go/Backspace/conversions', () => {
    const n = openCalculator();
    expect(n).toBeInstanceOf(Numpad);
    expect(n.type).toBe(NumpadType.FLOAT);
    const l = labels();
    expect(l).toEqual(expect.arrayContaining(['C', '=', 'Close', '7', '0', '.', '+/-', '\u00f7', '\u00d7', '\u2212', '+']));
    expect(l.slice(-3)).toEqual(['C', '=', 'Close']);
    expect(l).not.toContain('Set');
    expect(l).not.toContain('Get');
    expect(l).not.toContain('Go');
    expect(l).not.toContain('Cancel');
    expect(l).not.toContain('\u232b');
    expect(l).not.toContain('in\u2192mm');
    expect(l).not.toContain('mm\u2192in');
    expect(display()).toBe('0');
    expect(n.dialog.dataset.display).toBe('flex');
    expect(n.dialog.style.display).toBe('flex');
    expect(document.body.contains(n.dialog)).toBe(true);
  });

  test('Close closes the standalone calculator', () => {
    const n = openCalculator();
    click('Close');
    expect(isOpen()).toBe(false);
    expect(document.body.contains(n.dialog)).toBe(false);
  });

  test('setting entry layout: C | = | Set | Cancel (red on right) and starts with getter value', () => {
    new Numpad(NumpadType.FLOAT, () => '1.50', jest.fn());
    const l = labels();
    expect(l.slice(-4)).toEqual(['C', '=', 'Set', 'Cancel']);
    expect(btn('Cancel').className).toContain('calcCancel');
    expect(display()).toBe('1.5');
    expect(l).not.toContain('Go');
    expect(l).not.toContain('Get');
    expect(l).not.toContain('Close');
    expect(l).not.toContain('\u232b');
  });

  test('DRO axis layout without axis bar: C | Go | Set | Cancel', () => {
    new Numpad(NumpadType.FLOAT, () => '1', jest.fn(), jest.fn());
    expect(labels().slice(-4)).toEqual(['C', 'Go', 'Set', 'Cancel']);
    expect(display()).toBe('1');
    expect(wrap().querySelector('.calcAxisBar')).toBeNull();
  });

  test('[U20] [R22] [R38] DRO axis numpad starts with axis value, shows axis badge in display, Zero/1/2/Go to 0/C row, and =/Go/Set/Cancel bottom row', () => {
    const onZero = jest.fn();
    const onHalf = jest.fn();
    const onGoto0 = jest.fn();
    const open = () => new Numpad(NumpadType.FLOAT, () => '10.25', jest.fn(), jest.fn(), 255, {
      axis: 'x', onZero, onHalf, onGoto0,
    });

    open();
    expect(display()).toBe('10.25');
    const disp = wrap().firstElementChild!;
    expect(disp.className).toContain('calcDisplay');
    expect(disp.querySelector('.calcAxisBadge')!.textContent).toBe('X');
    const bar = wrap().querySelector('.calcAxisBar')!;
    expect(bar).not.toBeNull();
    expect(Array.from(bar.querySelectorAll('button')).map(b => b.textContent)).toEqual(['Zero', '1/2', 'Go to 0', 'C']);
    expect(labels().slice(-4)).toEqual(['=', 'Go', 'Set', 'Cancel']);
    expect(labels()).not.toContain('Get');
    expect(labels()).not.toContain('\u232b');
    expect(labels()).not.toContain('in\u2192mm');
    expect(labels()).not.toContain('mm\u2192in');
    const zeroBtn = document.getElementById('zero-x') as HTMLButtonElement;
    const halfBtn = document.getElementById('half-x') as HTMLButtonElement;
    const goto0Btn = document.getElementById('goto0-x') as HTMLButtonElement;
    expect(zeroBtn.textContent).toBe('Zero');
    expect(halfBtn.textContent).toBe('1/2');
    expect(goto0Btn.textContent).toBe('Go to 0');
    expect(goto0Btn.className).toContain('calcGoto');

    zeroBtn.click();
    expect(onZero).toHaveBeenCalledTimes(1);
    expect(isOpen()).toBe(false);

    open();
    (document.getElementById('half-x') as HTMLButtonElement).click();
    expect(onHalf).toHaveBeenCalledTimes(1);
    expect(isOpen()).toBe(false);

    open();
    (document.getElementById('goto0-x') as HTMLButtonElement).click();
    expect(onGoto0).toHaveBeenCalledTimes(1);
    expect(isOpen()).toBe(false);
  });

  test('IP layout has no operators, Get, or backspace; Set | Cancel on bottom', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn());
    const l = labels();
    expect(l).toEqual(['7', '8', '9', 'C', '4', '5', '6', '.', '1', '2', '3', '0', 'Set', 'Cancel']);
    expect(expr()).toBe('');
    expect(display()).toBe('0');
  });
});

describe('numpad calculator buttons', () => {
  test('digits, operators and = update the display and expression', () => {
    openCalculator();
    click('1', '2');
    expect(display()).toBe('12');
    click('+');
    expect(expr()).toBe('12 +');
    click('3', '\u00d7', '2');
    expect(expr()).toBe('12 + 3 \u00d7');
    click('=');
    expect(display()).toBe('18');
    expect(expr()).toBe('12 + 3 \u00d7 2 =');
    click('\u2212', '8', '\u00f7', '4', '=');
    expect(display()).toBe('16');
  });

  test('clear, sign and dot', () => {
    openCalculator();
    click('4', '5', '.', '5');
    expect(display()).toBe('45.5');
    click('+/-');
    expect(display()).toBe('-45.5');
    click('C');
    expect(display()).toBe('0');
    expect(expr()).toBe('');
  });

  test('error state toggles the error class on the display', () => {
    openCalculator();
    const valueEl = document.getElementById('numDisplay')!;
    const before = valueEl.className;
    click('5', '\u00f7', '0', '=');
    expect(display()).toBe('Error');
    expect(valueEl.className).not.toBe(before);
    expect(valueEl.classList.length).toBeGreaterThan(before.split(' ').filter(s => s).length);
    click('7');
    expect(display()).toBe('7');
    expect(valueEl.className).toBe(before);
  });

  test('max digits limits entry (capped at 16 by calculator)', () => {
    new Numpad(NumpadType.FLOAT, undefined, undefined, undefined, 4);
    click('1', '2', '3', '4', '5', '6');
    expect(display()).toBe('1234');
  });

  test('max digits above 16 is clamped to 16', () => {
    new Numpad(NumpadType.FLOAT, undefined, undefined, undefined, 100);
    for (let i = 0; i < 20; i++) click('9');
    expect(display()).toBe('9'.repeat(16));
  });
});

describe('numpad initial value / Set / Go / Cancel', () => {
  test('opens pre-populated with the getter value; typing replaces it and operators act on it', () => {
    const get = jest.fn(() => '12.50');
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, get, set);
    expect(get).toHaveBeenCalledTimes(1);
    expect(display()).toBe('12.5');
    click('+', '2', '.', '5', 'Set');
    expect(set).toHaveBeenCalledWith('15');

    const set2 = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '12.50', set2);
    expect(display()).toBe('12.5');
    click('4', 'Set');
    expect(set2).toHaveBeenCalledWith('4');
  });

  test('non-numeric getter value starts at 0', () => {
    new Numpad(NumpadType.FLOAT, () => 'abc', jest.fn());
    expect(display()).toBe('0');
    click('3');
    expect(display()).toBe('3');
  });

  test('getValue with no getter does nothing', () => {
    const n = new Numpad(NumpadType.FLOAT, undefined, jest.fn());
    click('3');
    n.getValue();
    expect(display()).toBe('3');
  });

  test('Set calls the setter with the value and closes', () => {
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set);
    click('4', '2', '.', '5', 'Set');
    expect(set).toHaveBeenCalledWith('42.5');
    expect(isOpen()).toBe(false);
  });

  test('Set evaluates a pending expression first', () => {
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set);
    click('1', '0', '+', '5', 'Set');
    expect(set).toHaveBeenCalledWith('15');
    expect(isOpen()).toBe(false);
  });

  test('Set with an error does not call the setter and stays open', () => {
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set);
    click('1', '\u00f7', '0', 'Set');
    expect(set).not.toHaveBeenCalled();
    expect(isOpen()).toBe(true);
    expect(display()).toBe('Error');
  });

  test('INTEGER type rounds the value on Set', () => {
    const set = jest.fn();
    new Numpad(NumpadType.INTEGER, () => '0', set);
    click('1', '0', '\u00f7', '4', 'Set');
    expect(set).toHaveBeenCalledWith('3');
  });

  test('setValue without a setter is a no-op', () => {
    const n = openCalculator();
    n.setValue();
    expect(isOpen()).toBe(true);
  });

  test('Go calls goto (not set) with the evaluated value and closes', () => {
    const set = jest.fn();
    const go = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set, go);
    click('2', '\u00d7', '3', 'Go');
    expect(go).toHaveBeenCalledWith('6');
    expect(set).not.toHaveBeenCalled();
    expect(isOpen()).toBe(false);
  });

  test('Go with an error stays open', () => {
    const go = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', jest.fn(), go);
    click('2', '\u00f7', '0', 'Go');
    expect(go).not.toHaveBeenCalled();
    expect(isOpen()).toBe(true);
  });

  test('gotoValue without goto (or in IP mode) is a no-op', () => {
    const n = new Numpad(NumpadType.FLOAT, () => '0', jest.fn());
    n.gotoValue();
    expect(isOpen()).toBe(true);
    closeModal();
    const ip = new Numpad(NumpadType.IP, () => '', jest.fn(), jest.fn());
    ip.gotoValue();
    expect(isOpen()).toBe(true);
  });

  test('Set in DRO layout calls set', () => {
    const set = jest.fn();
    const go = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set, go);
    expect(display()).toBe('0');
    click('7', 'Set');
    expect(set).toHaveBeenCalledWith('7');
    expect(go).not.toHaveBeenCalled();
  });

  test('Cancel closes without calling set or go', () => {
    const get = jest.fn(() => '1');
    const set = jest.fn();
    const go = jest.fn();
    new Numpad(NumpadType.FLOAT, get, set, go);
    expect(display()).toBe('1');
    click('5', 'Cancel');
    expect(isOpen()).toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });
});

describe('numpad IP entry', () => {
  test('digits, dots, keyboard backspace, C', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn());
    click('1', '9', '2', '.', '1', '6', '8', '.', '0', '.', '1');
    expect(display()).toBe('192.168.0.1');
    key('Backspace');
    expect(display()).toBe('192.168.0.');
    click('C');
    expect(display()).toBe('0');
  });

  test('a leading 0 is replaced by the first digit', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn());
    click('0');
    expect(display()).toBe('0');
    click('5');
    expect(display()).toBe('5');
  });

  test('at most three dots', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn());
    click('1', '.', '2', '.', '3', '.', '4', '.', '.');
    expect(display()).toBe('1.2.3.4');
  });

  test('keyboard backspace on a single char resets to 0', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn());
    click('7');
    key('Backspace');
    expect(display()).toBe('0');
    key('Backspace');
    expect(display()).toBe('0');
  });

  test('max digits limits digits and dots', () => {
    new Numpad(NumpadType.IP, () => '', jest.fn(), undefined, 3);
    click('1', '2', '3', '4', '.');
    expect(display()).toBe('123');
  });

  test('opens with the getter IP value and typing replaces it; empty getter shows 0', () => {
    new Numpad(NumpadType.IP, () => '10.0.0.7', jest.fn());
    expect(display()).toBe('10.0.0.7');
    click('1', '.', '2');
    expect(display()).toBe('1.2');
    closeModal();
    new Numpad(NumpadType.IP, () => '', jest.fn());
    expect(display()).toBe('0');
  });

  test('Set passes the raw IP string and closes', () => {
    const set = jest.fn();
    new Numpad(NumpadType.IP, () => '', set);
    click('1', '0', '.', '1', 'Set');
    expect(set).toHaveBeenCalledWith('10.1');
    expect(isOpen()).toBe(false);
  });

  test('Cancel closes without calling set', () => {
    const set = jest.fn();
    new Numpad(NumpadType.IP, () => '', set);
    click('1', 'Cancel');
    expect(set).not.toHaveBeenCalled();
    expect(isOpen()).toBe(false);
  });

  test('keyboard input', () => {
    const set = jest.fn();
    new Numpad(NumpadType.IP, () => '8.8.8.8', set);
    ['1', '.', '2', 'x'].forEach(k => key(k));
    expect(display()).toBe('1.2');
    key('Backspace');
    expect(display()).toBe('1.');
    key('Delete');
    expect(display()).toBe('1');
    key('c');
    expect(display()).toBe('0');
    key('3');
    key('C');
    expect(display()).toBe('0');
    key('g');
    expect(display()).toBe('8.8.8.8');
    key('c');
    key('G');
    expect(display()).toBe('8.8.8.8');
    key('Enter');
    expect(set).toHaveBeenCalledWith('8.8.8.8');
    expect(isOpen()).toBe(false);
  });
});

describe('numpad keyboard input (calculator)', () => {
  test('digits, dot, operators, = and backspace', () => {
    openCalculator();
    ['1', '2', '.', '5', '+', '3', '-', '1', '*', '4', '/', '2', '='].forEach(k => key(k));
    // 12.5 + 3 - 1*4/2 = 13.5
    expect(display()).toBe('13.5');
    for (const d of '0123456789') key(d);
    expect(display()).toBe('123456789');
    key('Backspace');
    expect(display()).toBe('12345678');
    key('Delete');
    expect(display()).toBe('1234567');
    key('c');
    expect(display()).toBe('0');
    key('5');
    key('C');
    expect(display()).toBe('0');
  });

  test('keys are captured: default prevented and propagation stopped', () => {
    openCalculator();
    const later = jest.fn();
    window.addEventListener('keydown', later);
    const e = key('ArrowLeft');
    expect(e.defaultPrevented).toBe(true);
    expect(later).not.toHaveBeenCalled();
    window.removeEventListener('keydown', later);
  });

  test('modifier combos are ignored and not captured', () => {
    openCalculator();
    for (const mod of [{metaKey: true}, {ctrlKey: true}, {altKey: true}]) {
      const e = key('5', mod);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(display()).toBe('0');
  });

  test('Enter with a setter sets and closes', () => {
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set);
    key('9');
    key('+');
    key('1');
    key('Enter');
    expect(set).toHaveBeenCalledWith('10');
    expect(isOpen()).toBe(false);
  });

  test('Enter without a setter evaluates', () => {
    openCalculator();
    ['6', '*', '7', 'Enter'].forEach(k => key(k));
    expect(display()).toBe('42');
    expect(isOpen()).toBe(true);
  });

  test('g loads the getter value', () => {
    new Numpad(NumpadType.FLOAT, () => '3.25', jest.fn());
    key('g');
    expect(display()).toBe('3.25');
    key('c');
    key('G');
    expect(display()).toBe('3.25');
  });

  test('Escape cancels without calling set', () => {
    const set = jest.fn();
    new Numpad(NumpadType.FLOAT, () => '0', set);
    key('5');
    key('Escape');
    expect(isOpen()).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  test('q also closes', () => {
    openCalculator();
    key('q');
    expect(isOpen()).toBe(false);
  });

  test('the keydown listener is removed on close', () => {
    const set = jest.fn();
    const removeSpy = jest.spyOn(window, 'removeEventListener');
    new Numpad(NumpadType.FLOAT, () => '0', set);
    click('5', 'Cancel');
    expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function), true);
    removeSpy.mockRestore();

    // further keys are no longer captured and cannot trigger set
    const e = key('Enter');
    expect(e.defaultPrevented).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('numpadButton', () => {
  test('creates a button that opens a numpad and writes back the value', () => {
    const set = jest.fn();
    const b = numpadButton('feed', 'Feed rate', '100', NumpadType.INTEGER, set);
    document.body.appendChild(b);
    expect(b.id).toBe('feed');
    expect(b.title).toBe('Feed rate');
    expect(b.textContent).toBe('100');
    expect(isOpen()).toBe(false);

    b.click();
    expect(isOpen()).toBe(true);
    expect(display()).toBe('100');
    expect(labels().slice(-4)).toEqual(['C', '=', 'Set', 'Cancel']);
    click('2', '5', '0', 'Set');
    expect(set).toHaveBeenCalledWith('250');
    expect(b.innerText).toBe('250');
    expect(isOpen()).toBe(false);
  });

  test('opens with the current button text', () => {
    const b = numpadButton('x', 'X', '7', NumpadType.FLOAT, jest.fn());
    b.innerText = '7.5'; // jsdom has no layout-aware innerText; make sure the getter reads it
    b.click();
    expect(display()).toBe('7.5');
  });

  test('[P6] plays feedback beep on click and supports explicit value getter', () => {
    const beepSpy = jest.spyOn(feedback, 'beep').mockImplementation(() => {});
    const set = jest.fn();
    const b = numpadButton('min', 'Min', 'Min 4.25', NumpadType.FLOAT, set, () => '4.25');
    b.click();
    expect(beepSpy).toHaveBeenCalledTimes(1);
    expect(display()).toBe('4.25');
    click('9', 'Set');
    expect(set).toHaveBeenCalledWith('9');
    expect(b.textContent).toBe('Min 4.25');
    beepSpy.mockRestore();
  });
});
