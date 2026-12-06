import {Calculator, evaluateTokens, formatNumber} from './calculator';

describe('calculator', () => {
  test('basic arithmetic and operator precedence', () => {
    const c = new Calculator();
    // 1 + 3 / 8 = 1.375 (fractional inch entry)
    c.digit('1');
    c.operator('+');
    c.digit('3');
    c.operator('/');
    expect(c.display).toBe('3'); // * and / do not eagerly fold the preceding +
    c.digit('8');
    c.equals();
    expect(c.display).toBe('1.375');
    expect(c.expression).toBe('1 + 3 \u00f7 8 =');
  });

  test('edge minus half tool diameter', () => {
    const c = new Calculator();
    // 50 - 6.35 / 2 = 46.825
    '50'.split('').forEach(d => c.digit(d));
    c.operator('-');
    c.digit('6'); c.dot(); c.digit('3'); c.digit('5');
    c.operator('/');
    c.digit('2');
    c.equals();
    expect(c.display).toBe('46.825');
  });

  test('left-to-right associativity for subtraction and division', () => {
    expect(evaluateTokens([10, '-', 3, '-', 2])).toBe(5);
    expect(evaluateTokens([24, '/', 6, '/', 2])).toBe(2);
  });

  test('chaining after equals and fresh entry after equals', () => {
    const c = new Calculator();
    c.digit('5');
    c.operator('+');
    c.digit('3');
    c.equals();
    expect(c.display).toBe('8');

    // Operator continues from the result
    c.operator('*');
    c.digit('2');
    c.equals();
    expect(c.display).toBe('16');

    // Digit starts a fresh calculation
    c.digit('9');
    expect(c.display).toBe('9');
    expect(c.expression).toBe('');
  });

  test('replacing an operator updates preview cleanly', () => {
    const c = new Calculator();
    c.digit('1'); c.digit('0');
    c.operator('+');
    c.digit('5');
    c.operator('*');
    expect(c.display).toBe('5');
    c.operator('-');
    expect(c.expression).toBe('10 + 5 \u2212');
    expect(c.display).toBe('15');
    c.digit('4');
    c.equals();
    expect(c.display).toBe('11');
  });

  test('unit conversion standalone and inside an expression', () => {
    const c = new Calculator();
    // 1 + 3/8 = 1.375 in -> 34.925 mm
    c.digit('1'); c.operator('+'); c.digit('3'); c.operator('/'); c.digit('8');
    c.equals();
    c.inToMm();
    expect(c.display).toBe('34.925');
    expect(c.expression).toBe('1.375 in \u2192 mm');

    c.mmToIn();
    expect(c.display).toBe('1.375');
    expect(c.expression).toBe('34.925 mm \u2192 in');

    // Mixed units: 50 mm + 0.5 in = 62.7 mm
    c.clear();
    c.digit('5'); c.digit('0');
    c.operator('+');
    c.dot(); c.digit('5');
    c.inToMm();
    expect(c.display).toBe('12.7');
    c.equals();
    expect(c.display).toBe('62.7');
  });

  test('sign toggle, backspace, undo operator, and get', () => {
    const c = new Calculator();
    c.digit('1'); c.digit('0');
    c.operator('+');
    // Backspace right after operator undoes the operator
    c.backspace();
    expect(c.expression).toBe('');
    expect(c.display).toBe('10');

    // Negative second operand: 10 + (-4) = 6
    c.operator('+');
    c.toggleSign();
    c.digit('4');
    c.equals();
    expect(c.display).toBe('6');

    // Loading a value via Get inside an expression: 6 + 42.5 = 48.5
    c.operator('+');
    c.setFrom('42.50');
    expect(c.display).toBe('42.5');
    c.equals();
    expect(c.display).toBe('48.5');
  });

  test('division by zero recovers cleanly and blocks commit', () => {
    const c = new Calculator();
    c.digit('5');
    c.operator('/');
    c.digit('0');
    c.equals();
    expect(c.isError).toBe(true);
    expect(c.display).toBe('Error');
    expect(c.commit()).toBeNull();

    // Typing a digit clears the error state
    c.digit('7');
    expect(c.isError).toBe(false);
    expect(c.display).toBe('7');
  });

  test('commit auto-evaluates pending expressions and handles integers', () => {
    const c = new Calculator();
    c.digit('1'); c.digit('0');
    c.operator('+');
    c.digit('2'); c.dot(); c.digit('6');
    expect(c.commit(false)).toBe('12.6');

    c.clear();
    c.digit('1'); c.digit('0');
    c.operator('/');
    c.digit('3');
    expect(c.commit(true)).toBe('3');

    // Dangling operator drops safely without doubling
    c.clear();
    c.digit('2'); c.digit('5');
    c.operator('+');
    expect(c.commit(false)).toBe('25');
  });

  test('float noise stripping and no scientific notation', () => {
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
    expect(formatNumber(-0)).toBe('0');
    expect(formatNumber(0.3 - 0.1 - 0.2)).toBe('0');
    expect(formatNumber(1 / 64 * 25.4)).toBe('0.396875');
    expect(formatNumber(Infinity)).toBe('Error');
    expect(formatNumber(NaN)).toBe('Error');
  });
});
