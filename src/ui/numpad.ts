import {element, panel} from './ui';
import {Consumer, countCharInstances, EventHandler, Producer} from '../common/common';
import {btnClass, css, CssClass, cssClass} from './commonStyles';
import {connectionChannel, statusReportChannel, StatusReportEvent} from '../events/eventbus';
import {closeModal, getActiveModal, pushModal} from '../dialog/modaldlg';
import {modalClass} from '../dialog/dialogStyles';
import {button, iconText} from './button';
import {beep} from './feedback';
import {Icon} from './icons';
import {Calculator, Op, OP_SYMBOL} from './calculator';

export interface NumpadAxisActions {
  axis: string;
  onZero: () => void;
  onHalf: () => void;
  onGoto0: () => void;
  /** Why `Go` / `Go to 0` would be refused (E-Stop/Fault or alarm, [R360]); shown as their tooltip while disabled. */
  gotoBlocked?: () => string | undefined;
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
  private ipOverwrite = false;
  private readonly onKeyDown: (e: KeyboardEvent) => void;
  /** The `Go` and `Go to 0` buttons with their normal tooltips. */
  private readonly gotoButtons: {btn: HTMLButtonElement, title: string}[] = [];
  private axisActions?: NumpadAxisActions;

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
    this.axisActions = axisActions;

    this.exprEl = element('div', '', calcExprClass, '');
    this.valueEl = element('div', 'numDisplay', calcValueClass, '0');

    const isIp = type == NumpadType.IP;
    if (!isIp) {
      this.calc = new Calculator(Math.min(max, 16));
    }

    const readout = panel('', calcReadoutClass, isIp ? [this.valueEl] : [this.exprEl, this.valueEl]);
    const displayChildren: HTMLElement[] = !isIp && axisActions
      ? [element('div', '', axisBadgeClass, axisActions.axis.toUpperCase()), readout]
      : [readout];
    const display = panel('', calcDisplayClass, displayChildren);
    const axisRows: HTMLElement[] = !isIp && axisActions ? [this.buildAxisActions(axisActions)] : [];
    const keys = isIp ? this.buildIpKeys() : this.buildCalcKeys(Boolean(axisActions));

    this.dialog = panel('', modalClass, panel('numWrap', numpadClass, [display, ...axisRows, ...keys]));
    this.dialog.dataset.display = 'flex';

    this.onKeyDown = (e: KeyboardEvent) => this.keyPress(e);
    window.addEventListener('keydown', this.onKeyDown, true);

    document.body.appendChild(this.dialog);
    // Never leave a live position or a Zero / Go to command open across a disconnect.
    const onConnection = (connected: boolean) => {
      if (!connected && getActiveModal()?.element === this.dialog) closeModal();
    };
    const onStatus = (e: StatusReportEvent) => {
      if (e.pinsChanged() || e.nameChanged()) this.updateGotoButtons();
    };
    if (axisActions) {
      connectionChannel.register(onConnection, 'axis-numpad');
      statusReportChannel.register(onStatus, 'axis-numpad');
    }
    this.updateGotoButtons();
    pushModal(this.dialog, () => {
      if (axisActions) {
        connectionChannel.unregister(onConnection);
        statusReportChannel.unregister(onStatus);
      }
      window.removeEventListener('keydown', this.onKeyDown, true);
      document.body.removeChild(this.dialog);
    });
    if (this.get) {
      this.getValue();
    } else {
      this.refresh();
    }
  }

  /** Disables `Go` / `Go to 0` while motion is refused, with the reason as their tooltip ([R360]). */
  private updateGotoButtons() {
    const reason = this.axisActions?.gotoBlocked?.();
    for (const {btn, title} of this.gotoButtons) {
      btn.disabled = Boolean(reason);
      btn.title = reason ?? title;
    }
  }

  private buildAxisActions(actions: NumpadAxisActions): HTMLElement {
    const axis = actions.axis.toLowerCase();
    const axisU = axis.toUpperCase();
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
    this.gotoButtons.push({btn: goto0Btn, title: goto0Btn.title});
    const clearBtn = button('', 'C', 'Clear', () => {
      this.calc!.clear();
      this.refresh();
    }, '', utilClass);
    return panel('', axisActionBarClass, [zeroBtn, halfBtn, goto0Btn, clearBtn]);
  }

  private buildCalcKeys(hasAxisBar: boolean): HTMLElement[] {
    const d = (n: string) => btn(n, numberClass, () => { this.calc!.digit(n); this.refresh(); });
    const op = (o: Op) => btn(OP_SYMBOL[o], opClass, () => { this.calc!.operator(o); this.refresh(); });
    const clearBtn = () => button('', 'C', 'Clear', () => { this.calc!.clear(); this.refresh(); }, '', utilClass);

    const rows: HTMLElement[] = [
      d('7'), d('8'), d('9'), op('/'),
      d('4'), d('5'), d('6'), op('*'),
      d('1'), d('2'), d('3'), op('-'),
      btn('+/-', numberClass, () => { this.calc!.toggleSign(); this.refresh(); }),
      d('0'),
      btn('.', numberClass, () => { this.calc!.dot(); this.refresh(); }),
      op('+'),
    ];

    const eq = (cssCls: CssClass) => button('', '=', 'Evaluate', () => { this.calc!.equals(); this.refresh(); }, '', cssCls);
    if (this.set == null) {
      // Standalone calculator (opened from the Menu): C | = (span 2) | Close
      rows.push(
        clearBtn(),
        eq(equalsClass.plus(span2Class)),
        button('', 'Close', 'Close', () => closeModal(), '', cancelClass),
      );
    } else if (this.goto != null) {
      // DRO axis entry: (= or C) | Go | Set | Cancel
      rows.push(
        hasAxisBar ? eq(equalsClass) : clearBtn(),
        this.trackGoto(button('', 'Go', 'Move axis to this value', () => this.gotoValue(), '', gotoClass)),
        button('', 'Set', 'Set position to this value', () => this.setValue(), '', setClass),
        button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass),
      );
    } else {
      // Setting / parameter entry: C | = | Set | Cancel
      rows.push(
        clearBtn(),
        eq(equalsClass),
        button('', 'Set', 'Set value', () => this.setValue(), '', setClass),
        button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass),
      );
    }
    return rows;
  }

  private trackGoto(btn: HTMLButtonElement): HTMLButtonElement {
    this.gotoButtons.push({btn, title: btn.title});
    return btn;
  }

  private buildIpKeys(): HTMLElement[] {
    const d = (n: string) => btn(n, numberClass, () => this.ipDigit(n));
    return [
      d('7'), d('8'), d('9'), button('', 'C', 'Clear', () => this.ipReset(), '', utilClass),
      d('4'), d('5'), d('6'), btn('.', numberClass, () => this.ipDot()),
      d('1'), d('2'), d('3'), d('0'),
      button('', 'Set', 'Set value', () => this.setValue(), '', setClass.plus(span2Class)),
      button('', 'Cancel', 'Cancel', () => closeModal(), '', cancelClass.plus(span2Class)),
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
    if (this.ipOverwrite) {
      this.ipValue = n;
      this.ipOverwrite = false;
      this.refresh();
      return;
    }
    if (this.ipValue.length < this.maxDigits) {
      this.ipValue = this.ipValue == '0' ? n : this.ipValue + n;
      this.refresh();
    }
  }

  private ipDot() {
    if (this.ipOverwrite) {
      this.ipValue = '0.';
      this.ipOverwrite = false;
      this.refresh();
      return;
    }
    if (countCharInstances(this.ipValue, '.') < 3 && this.ipValue.length < this.maxDigits) {
      this.ipValue += '.';
      this.refresh();
    }
  }

  private ipDelete() {
    this.ipOverwrite = false;
    this.ipValue = this.ipValue.length <= 1 ? '0' : this.ipValue.slice(0, -1);
    this.refresh();
  }

  private ipReset() {
    this.ipOverwrite = false;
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
      this.ipOverwrite = raw != '';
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

export function numpadButton(
  id: string,
  title: string,
  value: string,
  type: NumpadType,
  set: Consumer<string>,
  get?: Producer<string>,
): HTMLButtonElement {
  const b = element('button', id, btnClass, value) as HTMLButtonElement;
  b.title = title;
  b.onclick = function (_: Event) {
    beep();
    new Numpad(type, get ?? (() => b.innerText || b.textContent || ''), v => {
      if (!get) {
        b.innerText = v;
      }
      set(v);
    });
  };
  return b;
}

const numpadClass = cssClass("numpad", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  width: min(520px, 92vw);
  border: 2px solid var(--border);
  border-radius: var(--radius-lg);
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
  border-radius: var(--radius-sm);
  padding: 4px 12px;
  height: 64px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  overflow: hidden;
  user-select: text;
`)

const calcReadoutClass = cssClass("calcReadout", css`
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: center;
  overflow: hidden;
`)

const calcExprClass = cssClass("calcExpr", css`
  font-size: 1.5rem;
  line-height: 1.1;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
`)

cssClass("calcExpr:empty", css`
  display: none;
`)

const calcValueClass = cssClass("calcValue", css`
  font-size: 3.6rem;
  font-weight: 600;
  color: var(--text);
  line-height: 1.05;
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
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 64px;
  box-sizing: border-box;
`)

const opClass = cssClass("calcOp", css`
  text-align: center;
  border-radius: var(--radius-sm);
  background: var(--btn-bg);
  color: var(--btn-text);
  font-size: 3.2rem;
  height: 64px;
  box-sizing: border-box;
`)

const utilClass = cssClass("calcUtil", css`
  text-align: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--calc-util-bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 64px;
  padding: 0 4px;
  white-space: nowrap;
  box-sizing: border-box;
`)

const equalsClass = cssClass("calcEquals", css`
  text-align: center;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: #ffffff;
  font-size: 3.2rem;
  height: 64px;
  box-sizing: border-box;
`)

const gotoClass = cssClass("calcGoto", css`
  text-align: center;
  border-radius: var(--radius-sm);
  background: #c86a14;
  color: #ffffff;
  font-size: var(--text-normal);
  height: 64px;
  box-sizing: border-box;
`)

const setClass = cssClass("calcSet", css`
  text-align: center;
  border-radius: var(--radius-sm);
  background: var(--btn-on-bg);
  color: var(--text);
  font-size: var(--text-normal);
  height: 64px;
  box-sizing: border-box;
`)

const cancelClass = cssClass("calcCancel", css`
  text-align: center;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--danger);
  color: #ffffff;
  font-size: var(--text-small);
  height: 64px;
  padding: 0 4px;
  white-space: nowrap;
  box-sizing: border-box;
`)

const span2Class = cssClass("calcSpan2", css`
  grid-column: span 2;
`)

const axisActionBarClass = cssClass("calcAxisBar", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  align-items: center;
`)

const axisBadgeClass = cssClass("calcAxisBadge", css`
  flex: 0 0 auto;
  font-size: 3.0rem;
  font-weight: 700;
  color: var(--muted);
  line-height: 1;
  padding-right: 4px;
`)

const axisActionBtnClass = cssClass("calcAxisBtn", css`
  font-size: 1.95rem;
  padding: 0 4px;
  white-space: nowrap;
`)

cssClass("numpad .btn:active", css`
  filter: brightness(0.9);
`)
