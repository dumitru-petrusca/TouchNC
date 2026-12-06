/**
 * Pure basic calculator state machine (no DOM): four-function arithmetic with standard operator
 * precedence (* and / before + and -), sign toggle, backspace, and inch <-> mm conversion.
 * Used by both the standalone Calculator dialog and the Numpad input dialog.
 */

export type Op = '+' | '-' | '*' | '/';

export const OP_SYMBOL: Record<Op, string> = {
  '+': '+',
  '-': '\u2212',
  '*': '\u00d7',
  '/': '\u00f7',
};

const MM_PER_INCH = 25.4;
const MAX_DIGITS = 16;

/** Formats a number for display and G-code: strips float noise and avoids scientific notation. */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e12) {
    return 'Error';
  }
  const rounded = Math.abs(n) < 1e-9 ? 0 : Number(n.toFixed(6));
  if (!Number.isFinite(rounded) || Math.abs(rounded) >= 1e12) {
    return 'Error';
  }
  return rounded.toFixed(6).replace(/\.?0+$/, '');
}

/** Evaluates a sequence of [num, op, num, ...] with * and / evaluated before + and -. */
export function evaluateTokens(tokens: (number | Op)[]): number {
  if (tokens.length == 0) {
    return 0;
  }
  const addSub: (number | Op)[] = [tokens[0] as number];
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    const op = tokens[i] as Op;
    const rhs = tokens[i + 1] as number;
    if (op == '*' || op == '/') {
      const lhs = addSub[addSub.length - 1] as number;
      if (op == '/' && rhs == 0) {
        return NaN;
      }
      addSub[addSub.length - 1] = op == '*' ? lhs * rhs : lhs / rhs;
    } else {
      addSub.push(op, rhs);
    }
  }
  let acc = addSub[0] as number;
  for (let i = 1; i + 1 < addSub.length; i += 2) {
    const op = addSub[i] as Op;
    const rhs = addSub[i + 1] as number;
    acc = op == '+' ? acc + rhs : acc - rhs;
  }
  return acc;
}

function formatTokens(tokens: (number | Op)[]): string {
  return tokens.map(t => typeof t == 'number' ? formatNumber(t) : OP_SYMBOL[t]).join(' ');
}

function parseEntry(entry: string): number {
  const n = Number(entry);
  return Object.is(n, -0) ? 0 : n;
}

export class Calculator {
  private tokens: (number | Op)[] = [];
  private entry = '0';
  /** True while the user is actively typing digits/dot into `entry`. */
  private entering = true;
  /** True right after an operator, before the user enters the next operand. */
  private awaitingOperand = false;
  /** True right after `=` (or an error). */
  private evaluated = false;
  private lastExpr = '';
  private error = false;
  private readonly maxDigits: number;

  constructor(maxDigits = MAX_DIGITS) {
    this.maxDigits = maxDigits;
  }

  get display(): string {
    return this.entry;
  }

  get expression(): string {
    return this.tokens.length > 0 ? formatTokens(this.tokens) : this.lastExpr;
  }

  get isError(): boolean {
    return this.error;
  }

  digit(d: string) {
    if (!/^[0-9]$/.test(d)) {
      return;
    }
    if (this.error) {
      this.clear();
    }
    if (this.evaluated) {
      this.tokens = [];
      this.lastExpr = '';
      this.evaluated = false;
      this.entry = d;
      this.entering = true;
      this.awaitingOperand = false;
      return;
    }
    if (!this.entering) {
      if (this.tokens.length == 0) {
        this.lastExpr = '';
      }
      this.entry = d;
      this.entering = true;
      this.awaitingOperand = false;
      return;
    }
    if (this.entry.length >= this.maxDigits) {
      return;
    }
    if (this.entry == '0') {
      this.entry = d;
    } else if (this.entry == '-0') {
      this.entry = '-' + d;
    } else {
      this.entry += d;
    }
  }

  dot() {
    if (this.error) {
      this.clear();
    }
    if (this.evaluated || !this.entering) {
      if (this.evaluated || this.tokens.length == 0) {
        this.tokens = [];
        this.lastExpr = '';
        this.evaluated = false;
      }
      this.entry = '0.';
      this.entering = true;
      this.awaitingOperand = false;
      return;
    }
    if (!this.entry.includes('.') && this.entry.length < this.maxDigits) {
      this.entry += '.';
    }
  }

  toggleSign() {
    if (this.error) {
      return;
    }
    if (this.awaitingOperand) {
      this.entry = '-0';
      this.entering = true;
      this.awaitingOperand = false;
      return;
    }
    if (this.evaluated) {
      this.evaluated = false;
      this.lastExpr = '';
    }
    this.entry = this.entry.startsWith('-') ? this.entry.substring(1) : '-' + this.entry;
    this.entering = true;
  }

  backspace() {
    if (this.error) {
      this.clear();
      return;
    }
    if (this.awaitingOperand && this.tokens.length >= 2) {
      // Undo the trailing operator so the user can keep editing the previous number.
      this.tokens.pop();
      const prev = this.tokens.pop() as number;
      this.entry = formatNumber(prev);
      this.entering = true;
      this.awaitingOperand = false;
      return;
    }
    if (this.evaluated || this.tokens.length == 0) {
      this.evaluated = false;
      this.lastExpr = '';
    }
    const next = this.entry.slice(0, -1);
    this.entry = next == '' || next == '-' ? '0' : next;
    this.entering = true;
    this.awaitingOperand = false;
  }

  clear() {
    this.tokens = [];
    this.entry = '0';
    this.entering = true;
    this.awaitingOperand = false;
    this.evaluated = false;
    this.lastExpr = '';
    this.error = false;
  }

  operator(op: Op) {
    if (this.error) {
      return;
    }
    if (this.evaluated) {
      this.tokens = [parseEntry(this.entry), op];
      this.evaluated = false;
      this.lastExpr = '';
      this.entering = false;
      this.awaitingOperand = true;
      return;
    }
    if (this.awaitingOperand && this.tokens.length >= 2) {
      this.tokens[this.tokens.length - 1] = op;
      const preview = formatNumber(this.previewValue(this.tokens.slice(0, -1), op));
      if (preview != 'Error') {
        this.entry = preview;
      }
      return;
    }
    const value = parseEntry(this.entry);
    const expr = [...this.tokens, value];
    const preview = this.previewValue(expr, op);
    const formatted = formatNumber(preview);
    if (formatted == 'Error') {
      this.fail(formatTokens(expr));
      return;
    }
    this.tokens = [...expr, op];
    this.entry = formatted;
    this.entering = false;
    this.awaitingOperand = true;
  }

  equals() {
    if (this.error) {
      return;
    }
    if (this.tokens.length == 0) {
      const formatted = formatNumber(parseEntry(this.entry));
      if (formatted == 'Error') {
        this.fail('');
        return;
      }
      this.entry = formatted;
      this.entering = false;
      this.evaluated = true;
      return;
    }
    const expr = this.awaitingOperand ? this.tokens.slice(0, -1) : [...this.tokens, parseEntry(this.entry)];
    const exprText = formatTokens(expr) + ' =';
    const result = evaluateTokens(expr);
    const formatted = formatNumber(result);
    if (formatted == 'Error') {
      this.fail(exprText);
      return;
    }
    this.tokens = [];
    this.entry = formatted;
    this.lastExpr = exprText;
    this.entering = false;
    this.awaitingOperand = false;
    this.evaluated = true;
  }

  inToMm() {
    this.convert(true);
  }

  mmToIn() {
    this.convert(false);
  }

  /** Loads an external value (e.g. from "Get" on a DRO axis or setting). */
  setFrom(raw: string) {
    const trimmed = raw.trim();
    if (trimmed == '') {
      return;
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      return;
    }
    const formatted = formatNumber(n);
    if (formatted == 'Error') {
      return;
    }
    if (this.error || this.evaluated) {
      this.tokens = [];
      this.lastExpr = '';
      this.evaluated = false;
      this.error = false;
    }
    this.entry = formatted;
    this.entering = false;
    this.awaitingOperand = false;
  }

  /** Evaluates any pending expression and returns the final string, or null on error. */
  commit(integerOnly = false): string | null {
    if (this.tokens.length > 0) {
      this.equals();
    }
    if (this.error) {
      return null;
    }
    const n = parseEntry(this.entry);
    if (!Number.isFinite(n)) {
      return null;
    }
    if (integerOnly) {
      const rounded = Math.round(n);
      const formatted = formatNumber(rounded);
      return formatted == 'Error' ? null : formatted;
    }
    const formatted = formatNumber(n);
    return formatted == 'Error' ? null : formatted;
  }

  private convert(toMm: boolean) {
    if (this.error) {
      return;
    }
    const n = parseEntry(this.entry);
    const converted = toMm ? n * MM_PER_INCH : n / MM_PER_INCH;
    const formatted = formatNumber(converted);
    if (formatted == 'Error') {
      this.fail('');
      return;
    }
    if (this.tokens.length == 0) {
      this.lastExpr = `${formatNumber(n)} ${toMm ? 'in \u2192 mm' : 'mm \u2192 in'}`;
    }
    this.entry = formatted;
    this.entering = false;
    this.awaitingOperand = false;
    this.evaluated = false;
  }

  private previewValue(expr: (number | Op)[], nextOp: Op): number {
    if (nextOp == '+' || nextOp == '-') {
      return evaluateTokens(expr);
    }
    // * and / bind tighter than + and -: only preview the trailing multiplicative run.
    let start = 0;
    for (let i = expr.length - 2; i >= 1; i -= 2) {
      if (expr[i] == '+' || expr[i] == '-') {
        start = i + 1;
        break;
      }
    }
    return evaluateTokens(expr.slice(start));
  }

  private fail(exprText: string) {
    this.tokens = [];
    this.entry = 'Error';
    this.lastExpr = exprText;
    this.entering = false;
    this.awaitingOperand = false;
    this.evaluated = true;
    this.error = true;
  }
}
