import {element, panel} from './ui';
import {Consumer, countCharInstances, EventHandler, Producer} from '../common/common';
import {btnClass, css, CssClass, cssClass} from './commonStyles';
import {closeModal, pushModal} from '../dialog/modaldlg';
import {modalClass} from '../dialog/dialogStyles';
import {button, iconText} from './button';
import {Icon} from './icons';
import {Calculator, Op, OP_SYMBOL} from './calculator';

export interface NumpadAxisActions {
  axis: string;
  onZero: () => void;
  onHalf: () => void;
  onGoto0: () => void;
}

export enum NumpadType {
  INTEGER,
  FLOAT,
  IP
}

export class Numpad {
  maxDigits: number;
  type: NumpadType;
  get?: Producer<string>;
  set?: Consumer<string>;
  goto?: Consumer<string>;
  dialog: HTMLElement;
  private readonly exprEl: HTMLElement;
  private readonly valueEl: HTMLElement;
  private readonly calc?: Calculator;
  private ipValue = '0';
  private readonly onKeyDown: (e: KeyboardEvent) => void;

  constructor(
    type: NumpadType,
    get?: Producer<string>,
    set?: Consumer<string>,
    goto?: Consumer<string>,
    max: number = 255,
    axisActions?: NumpadAxisActions,
  ) {
    this.type = type;
    this.set = set;
    this.get = get;
    this.goto = goto;
    this.maxDigits = max;

    this.exprEl = element('div', '', calcExprClass, '');
    this.valueEl = element('div', 'numDisplay', calcValueClass, '0');

    const isIp = type == NumpadType.IP;
    if (!isIp) {
      this.calc = new Calculator(Math.min(max, 16));
    }

    const topRows: HTMLElement[] = !isIp && axisActions ? [this.buildAxisActions(axisActions)] : [];
    const display = panel('', calcDisplayClass, isIp ? [this.valueEl] : [this.exprEl, this.valueEl]);
    const wrapClass = isIp ? ipNumpadClass : numpadClass;
    const keys = isIp ? this.buildIpKeys() : this.buildCalcKeys();

    this.dialog = panel('', modalClass, panel('numWrap', wrapClass, [...topRows, display, ...keys]));

    this.onKeyDown = (e: KeyboardEvent) => this.keyPress(e);
    window.addEventListener('keydown', this.onKeyDown, true);

    document.body.appendChild(this.dialog);
    pushModal(this.dialog, () => {
      window.removeEventListener('keydown', this.onKeyDown, true);
      document.body.removeChild(this.dialog);
    });
    this.refresh();
  }

  private buildAxisActions(actions: NumpadAxisActions): HTMLElement {
    const axis = actions.axis.toLowerCase();
    const axisU = axis.toUpperCase();
    const badge = element('div', '', axisBadgeClass, axisU);
    const zeroBtn = button(`zero-${axis}`, iconText(Icon.delete, 'Zero'), `Set ${axisU} to 0`, () => {
      actions.onZero();
      closeModal();
    }, axisU, utilClass.plus(axisActionBtnClass));
    const halfBtn = button(`half-${axis}`, '1/2', `Divide ${axisU} by 2`, () => {
      actions.onHalf();
      closeModal();
    }, axisU, utilClass.plus(axisActionBtnClass));
    const goto0Btn = button(`goto0-${axis}`, iconText(Icon.gotoZero, 'Go to 0'), `Goto 0 in ${axisU}`, () => {
      actions.onGoto0();
      closeModal();
    }, axisU, gotoClass.plus(axisActionBtnClass));
    return panel('', axisActionBarClass, [badge, zeroBtn, halfBtn, goto0Btn]);
  }

  private buildCalcKeys(): HTMLElement[] {
    const d = (n: string) => btn(n, numberClass, () => { this.calc!.digit(n); this.refresh(); });
    const op = (o: Op) => btn(OP_SYMBOL[o], opClass, () => { this.calc!.operator(o); this.refresh(); });
    const util = (txt: string, title: string, fn: EventHandler, extra?: CssClass) =>
      button('', txt, title, fn, '', extra ? utilClass.plus(extra) : utilClass);

    const rows: HTMLElement[] = [
      d('7'), d('8'), d('9'), op('/'), util('\u232b', 'Backspace', () => { this.calc!.backspace(); this.refresh(); }),
      d('4'), d('5'), d('6'), op('*'), util('C', 'Clear', () => { this.calc!.clear(); this.refresh(); }),
      d('1'), d('2'), d('3'), op('-'), util('in\u2192mm', 'Convert inches to millimetres', () => { this.calc!.inToMm(); this.refresh(); }, unitBtnClass),
      btn('+/-', numberClass, () => { this.calc!.toggleSign(); this.refresh(); }),
      d('0'),
      btn('.', numberClass, () => { this.calc!.dot(); this.refresh(); }),
      op('+'),
      util('mm\u2192in', 'Convert millimetres to inches', () => { this.calc!.mmToIn(); this.refresh(); }, unitBtnClass),
    ];

    const eq = (cssCls: CssClass) => button('', '=', 'Evaluate', () => { this.calc!.equals(); this.refresh(); }, '', cssCls);
    if (this.set == null) {
      // Standalone calculator (opened from the Menu)
      rows.push(
        button('', 'Close', 'Close', () => closeModal(), '', cancelClass.plus(span3Class)),
        eq(equalsClass.plus(span2Class)),
      );
    } else if (this.goto != null) {
      // DRO axis entry: Cancel | Get | Go | Set | =
      rows.push(
        button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass),
        util('Get', 'Load current position', () => this.getValue()),
        button('', 'Go', 'Move axis to this value', () => this.gotoValue(), '', gotoClass),
        button('', 'Set', 'Set position to this value', () => this.setValue(), '', setClass),
        eq(equalsClass),
      );
    } else {
      // Setting / parameter entry: Cancel | Get | Set (span 2) | =
      rows.push(
        button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass),
        util('Get', 'Load current value', () => this.getValue()),
        button('', 'Set', 'Set value', () => this.setValue(), '', setClass.plus(span2Class)),
        eq(equalsClass),
      );
    }
    return rows;
  }

  private buildIpKeys(): HTMLElement[] {
    const d = (n: string) => btn(n, numberClass, () => this.ipDigit(n));
    return [
      d('7'), d('8'), d('9'), btn('\u232b', utilClass, () => this.ipDelete()),
      d('4'), d('5'), d('6'), btn('C', utilClass, () => this.ipReset()),
      d('1'), d('2'), d('3'), btn('Get', utilClass, () => this.getValue()),
      d('0'), btn('.', numberClass, () => this.ipDot()),
      button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass),
      button('', 'Set', 'Set value', () => this.setValue(), '', setClass),
    ];
  }

  private refresh() {
    if (this.calc) {
      this.exprEl.textContent = this.calc.expression;
      this.valueEl.textContent = this.calc.display;
      this.valueEl.classList.toggle(calcErrorClass.name, this.calc.isError);
    } else {
      this.valueEl.textContent = this.ipValue;
      this.valueEl.classList.remove(calcErrorClass.name);
    }
  }

  private ipDigit(n: string) {
    if (this.ipValue.length < this.maxDigits) {
      this.ipValue = this.ipValue == '0' ? n : this.ipValue + n;
      this.refresh();
    }
  }

  private ipDot() {
    if (countCharInstances(this.ipValue, '.') < 3 && this.ipValue.length < this.maxDigits) {
      this.ipValue += '.';
      this.refresh();
    }
  }

  private ipDelete() {
    this.ipValue = this.ipValue.length <= 1 ? '0' : this.ipValue.slice(0, -1);
    this.refresh();
  }

  private ipReset() {
    this.ipValue = '0';
    this.refresh();
  }

  getValue() {
    if (!this.get) {
      return;
    }
    const raw = '' + this.get();
    if (this.calc) {
      this.calc.setFrom(raw);
    } else {
      this.ipValue = raw || '0';
    }
    this.refresh();
  }

  setValue() {
    if (!this.set) {
      return;
    }
    if (this.calc) {
      const value = this.calc.commit(this.type == NumpadType.INTEGER);
      this.refresh();
      if (value == null) {
        return;
      }
      this.set(value);
    } else {
      this.set(this.ipValue);
    }
    closeModal();
  }

  gotoValue() {
    if (!this.goto || !this.calc) {
      return;
    }
    const value = this.calc.commit(this.type == NumpadType.INTEGER);
    this.refresh();
    if (value == null) {
      return;
    }
    this.goto(value);
    closeModal();
  }

  keyPress(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    // Capture keyboard input while the dialog is open so arrows/keys can never jog the machine.
    event.preventDefault();
    event.stopImmediatePropagation();

    if (event.key == 'Escape' || event.key == 'q') {
      closeModal();
      return;
    }

    if (!this.calc) {
      if (/^[0-9]$/.test(event.key)) this.ipDigit(event.key);
      else if (event.key == '.') this.ipDot();
      else if (event.key == 'Backspace' || event.key == 'Delete') this.ipDelete();
      else if (event.key == 'c' || event.key == 'C') this.ipReset();
      else if (event.key == 'g' || event.key == 'G') this.getValue();
      else if (event.key == 'Enter') this.setValue();
      return;
    }

    switch (event.key) {
      case '0':
      case '1':
      case '2':
      case '3':
      case '4':
      case '5':
      case '6':
      case '7':
      case '8':
      case '9':
        this.calc.digit(event.key);
        this.refresh();
        break;
      case '.':
        this.calc.dot();
        this.refresh();
        break;
      case '+':
      case '-':
      case '*':
      case '/':
        this.calc.operator(event.key);
        this.refresh();
        break;
      case '=':
        this.calc.equals();
        this.refresh();
        break;
      case 'Enter':
        if (this.set) {
          this.setValue();
        } else {
          this.calc.equals();
          this.refresh();
        }
        break;
      case 'Backspace':
      case 'Delete':
        this.calc.backspace();
        this.refresh();
        break;
      case 'c':
      case 'C':
        this.calc.clear();
        this.refresh();
        break;
      case 'g':
      case 'G':
        this.getValue();
        break;
    }
  }
}

/** Opens the standalone basic calculator dialog. */
export function openCalculator(): Numpad {
  return new Numpad(NumpadType.FLOAT);
}

const btn = (txt: string, cssCls: CssClass, fn?: EventHandler) => {
  return button('', txt, '', fn, '', cssCls);
};

export function numpadButton(id: string, title: string, value: string, type: NumpadType, set: Consumer<string>): HTMLButtonElement {
  const b = element('button', id, btnClass, value) as HTMLButtonElement;
  b.title = title;
  b.onclick = function (_: Event) {
    new Numpad(type, () => b.innerText, v => {
      b.innerText = v;
      set(v);
    });
  };
  return b;
}

const numpadClass = cssClass("numpad", css`
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
  width: min(600px, 92vw);
  border: 2px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  margin: auto;
  padding: 12px;
  background-color: var(--panel-bg);
  color: var(--text);
  font-family: sans-serif;
`)

const ipNumpadClass = cssClass("ipNumpad", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  width: min(480px, 92vw);
  border: 2px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  margin: auto;
  padding: 12px;
  background-color: var(--panel-bg);
  color: var(--text);
  font-family: sans-serif;
`)

const calcDisplayClass = cssClass("calcDisplay", css`
  grid-column: 1 / -1;
  background: var(--input-bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 8px 14px;
  text-align: right;
  min-height: 92px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  overflow: hidden;
  user-select: text;
`)

const calcExprClass = cssClass("calcExpr", css`
  font-size: var(--text-small);
  color: var(--muted);
  min-height: 1.3em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
`)

const calcValueClass = cssClass("calcValue", css`
  font-size: 4.4rem;
  font-weight: 600;
  color: var(--text);
  line-height: 1.15;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
`)

const calcErrorClass = cssClass("calcError", css`
  color: var(--msg-error);
`)

const numberClass = cssClass("calcNumber", css`
  text-align: center;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 70px;
`)

const opClass = cssClass("calcOp", css`
  text-align: center;
  border-radius: 4px;
  background: var(--btn-bg);
  color: var(--btn-text);
  font-size: 3.4rem;
  height: 70px;
`)

const utilClass = cssClass("calcUtil", css`
  text-align: center;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--calc-util-bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 70px;
  padding: 0 4px;
  white-space: nowrap;
`)

const unitBtnClass = cssClass("calcUnitBtn", css`
  font-size: var(--text-small);
`)

const equalsClass = cssClass("calcEquals", css`
  text-align: center;
  border-radius: 4px;
  background: #2f74d0;
  color: #ffffff;
  font-size: 3.4rem;
  height: 70px;
`)

const gotoClass = cssClass("calcGoto", css`
  text-align: center;
  border-radius: 4px;
  background: #d94a4a;
  color: #ffffff;
  font-size: var(--text-normal);
  height: 70px;
`)

const setClass = cssClass("calcSet", css`
  text-align: center;
  border-radius: 4px;
  background: var(--btn-on-bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 70px;
`)

const cancelClass = cssClass("calcCancel", css`
  text-align: center;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--menu-hover);
  color: var(--text);
  font-size: var(--text-small);
  height: 70px;
  padding: 0 4px;
  white-space: nowrap;
`)

const span2Class = cssClass("calcSpan2", css`
  grid-column: span 2;
`)

const span3Class = cssClass("calcSpan3", css`
  grid-column: span 3;
`)

const axisActionBarClass = cssClass("calcAxisBar", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: 52px 1fr 1fr 1.35fr;
  gap: 6px;
  align-items: center;
`)

const axisBadgeClass = cssClass("calcAxisBadge", css`
  display: flex;
  align-items: center;
  justify-content: center;
  height: 54px;
  font-size: 3.2rem;
  font-weight: 700;
  color: var(--text);
  background: var(--card-header);
  border: 1px solid var(--border);
  border-radius: 4px;
  box-sizing: border-box;
`)

const axisActionBtnClass = cssClass("calcAxisBtn", css`
  height: 54px;
  font-size: var(--text-small);
  padding: 0 8px;
  white-space: nowrap;
`)

cssClass("numpad .btn:active, .ipNumpad .btn:active", css`
  filter: brightness(0.9);
`)
