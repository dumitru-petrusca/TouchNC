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

  describe('edge cases', () => {
    const type = (c: Calculator, s: string) => s.split('').forEach(ch => ch == '.' ? c.dot() : c.digit(ch));

    test('evaluateTokens of nothing is 0', () => {
      expect(evaluateTokens([])).toBe(0);
      expect(evaluateTokens([7])).toBe(7);
      expect(evaluateTokens([1, '/', 0])).toBeNaN();
    });

    test('formatNumber rejects very large magnitudes and flushes tiny ones', () => {
      expect(formatNumber(1e12)).toBe('Error');
      expect(formatNumber(-1e12)).toBe('Error');
      expect(formatNumber(999999999999)).toBe('999999999999');
      expect(formatNumber(1e-10)).toBe('0');
      expect(formatNumber(0.0000004)).toBe('0');
      expect(formatNumber(0.0000006)).toBe('0.000001');
      expect(formatNumber(-2.5)).toBe('-2.5');
    });

    test('non-digit input is ignored', () => {
      const c = new Calculator();
      c.digit('a');
      c.digit('12');
      expect(c.display).toBe('0');
    });

    test('max digits caps digit and dot entry', () => {
      const c = new Calculator(3);
      type(c, '12345');
      expect(c.display).toBe('123');
      c.dot();
      expect(c.display).toBe('123');
      c.clear();
      type(c, '12.34');
      expect(c.display).toBe('12.');
    });

    test('second dot is ignored', () => {
      const c = new Calculator();
      type(c, '1.2.3');
      expect(c.display).toBe('1.23');
    });

    test('leading zero replaced, negative zero keeps its sign', () => {
      const c = new Calculator();
      c.digit('0');
      c.digit('5');
      expect(c.display).toBe('5');
      c.clear();
      c.toggleSign();
      expect(c.display).toBe('-0');
      c.digit('7');
      expect(c.display).toBe('-7');
      c.toggleSign();
      expect(c.display).toBe('7');
    });

    test('digit after a loaded value (setFrom) starts fresh and clears the conversion label', () => {
      const c = new Calculator();
      c.digit('1');
      c.inToMm();
      expect(c.expression).toBe('1 in \u2192 mm');
      c.digit('3');
      expect(c.display).toBe('3');
      expect(c.expression).toBe('');
    });

    test('dot after equals starts a fresh number', () => {
      const c = new Calculator();
      c.digit('2'); c.operator('+'); c.digit('2'); c.equals();
      c.dot();
      expect(c.display).toBe('0.');
      expect(c.expression).toBe('');
      c.digit('5');
      c.operator('+');
      c.digit('1');
      c.equals();
      expect(c.display).toBe('1.5');
    });

    test('dot right after an operator starts the next operand at 0.', () => {
      const c = new Calculator();
      c.digit('3'); c.operator('*');
      c.dot(); c.digit('5');
      expect(c.display).toBe('0.5');
      expect(c.expression).toBe('3 \u00d7');
      c.equals();
      expect(c.display).toBe('1.5');
    });

    test('dot after a loaded value with no expression clears it', () => {
      const c = new Calculator();
      c.setFrom('9');
      c.dot();
      expect(c.display).toBe('0.');
    });

    test('dot after an error clears the error', () => {
      const c = new Calculator();
      c.digit('1'); c.operator('/'); c.digit('0'); c.equals();
      c.dot();
      expect(c.isError).toBe(false);
      expect(c.display).toBe('0.');
    });

    test('operations are ignored while in error, except clearing ones', () => {
      const c = new Calculator();
      c.digit('1'); c.operator('/'); c.digit('0'); c.equals();
      expect(c.expression).toBe('1 \u00f7 0 =');
      c.toggleSign();
      c.operator('+');
      c.equals();
      c.inToMm();
      c.mmToIn();
      expect(c.isError).toBe(true);
      expect(c.display).toBe('Error');
      c.backspace();
      expect(c.isError).toBe(false);
      expect(c.display).toBe('0');
      expect(c.expression).toBe('');
    });

    test('toggling sign after equals keeps the result and drops the expression', () => {
      const c = new Calculator();
      c.digit('4'); c.operator('+'); c.digit('1'); c.equals();
      c.toggleSign();
      expect(c.display).toBe('-5');
      expect(c.expression).toBe('');
      c.operator('+');
      c.digit('2');
      c.equals();
      expect(c.display).toBe('-3');
    });

    test('backspace edits, empties to 0, and clears a negative single digit', () => {
      const c = new Calculator();
      type(c, '12');
      c.backspace();
      expect(c.display).toBe('1');
      c.backspace();
      expect(c.display).toBe('0');
      c.backspace();
      expect(c.display).toBe('0');
      c.digit('5'); c.toggleSign();
      c.backspace();
      expect(c.display).toBe('0');
    });

    test('backspace after equals edits the result and drops the expression', () => {
      const c = new Calculator();
      c.digit('1'); c.digit('2'); c.operator('+'); c.digit('3'); c.equals();
      expect(c.display).toBe('15');
      c.backspace();
      expect(c.display).toBe('1');
      expect(c.expression).toBe('');
    });

    test('backspace in the second operand keeps the expression', () => {
      const c = new Calculator();
      c.digit('1'); c.operator('+'); c.digit('2'); c.digit('3');
      c.backspace();
      expect(c.display).toBe('2');
      expect(c.expression).toBe('1 +');
    });

    test('chained operators evaluate left to right with precedence previews', () => {
      const c = new Calculator();
      c.digit('2'); c.operator('+');
      c.digit('3'); c.operator('*');
      expect(c.display).toBe('3');
      c.digit('4'); c.operator('-');
      expect(c.display).toBe('14');
      c.digit('1'); c.operator('/');
      expect(c.display).toBe('1');
      c.digit('2');
      c.equals();
      expect(c.display).toBe('13.5');
    });

    test('operator replacement whose preview overflows keeps the previous display', () => {
      const c = new Calculator();
      type(c, '999999999999'); c.operator('+');
      type(c, '999999999999'); c.operator('*');
      expect(c.display).toBe('999999999999');
      c.operator('+'); // preview would be 2e12 -> Error, so display stays
      expect(c.display).toBe('999999999999');
      expect(c.isError).toBe(false);
      expect(c.expression).toBe('999999999999 + 999999999999 +');
    });

    test('operator whose preview overflows fails with the expression', () => {
      const c = new Calculator();
      type(c, '9999999'); c.operator('*');
      type(c, '9999999'); c.operator('*');
      expect(c.isError).toBe(true);
      expect(c.display).toBe('Error');
      expect(c.expression).toBe('9999999 \u00d7 9999999');
    });

    test('operator division by zero preview fails', () => {
      const c = new Calculator();
      c.digit('8'); c.operator('/'); c.digit('0'); c.operator('+');
      expect(c.isError).toBe(true);
    });

    test('repeated equals is stable', () => {
      const c = new Calculator();
      c.digit('2'); c.operator('*'); c.digit('3');
      c.equals();
      expect(c.display).toBe('6');
      c.equals();
      c.equals();
      expect(c.display).toBe('6');
      expect(c.isError).toBe(false);
    });

    test('equals with only a number normalizes it', () => {
      const c = new Calculator();
      type(c, '1.50');
      c.equals();
      expect(c.display).toBe('1.5');
      c.clear();
      c.toggleSign();
      c.equals();
      expect(c.display).toBe('0');
    });

    test('equals with only an overflowing number fails', () => {
      const c = new Calculator();
      type(c, '9999999999999');
      c.equals();
      expect(c.isError).toBe(true);
      expect(c.expression).toBe('');
    });

    test('equals overflow in an expression fails with the expression text', () => {
      const c = new Calculator();
      type(c, '999999999999'); c.operator('+'); c.digit('1');
      c.equals();
      expect(c.isError).toBe(true);
      expect(c.expression).toBe('999999999999 + 1 =');
    });

    test('conversion overflow fails', () => {
      const c = new Calculator();
      type(c, '999999999999');
      c.inToMm();
      expect(c.isError).toBe(true);
      expect(c.display).toBe('Error');
    });

    test('conversion of a negative operand in an expression keeps the expression', () => {
      const c = new Calculator();
      type(c, '100'); c.operator('-');
      c.digit('1'); c.toggleSign();
      c.inToMm();
      expect(c.display).toBe('-25.4');
      expect(c.expression).toBe('100 \u2212');
      c.equals();
      expect(c.display).toBe('125.4');
    });

    test('setFrom ignores blank, non-numeric and out of range input', () => {
      const c = new Calculator();
      c.digit('4');
      c.setFrom('   ');
      c.setFrom('abc');
      c.setFrom('Infinity');
      c.setFrom('1e13');
      expect(c.display).toBe('4');
      c.setFrom(' -3.250 ');
      expect(c.display).toBe('-3.25');
    });

    test('setFrom clears an error or a finished result', () => {
      const c = new Calculator();
      c.digit('1'); c.operator('/'); c.digit('0'); c.equals();
      c.setFrom('5');
      expect(c.isError).toBe(false);
      expect(c.display).toBe('5');
      expect(c.expression).toBe('');

      c.operator('+'); c.digit('1'); c.equals();
      c.setFrom('2');
      expect(c.expression).toBe('');
      c.operator('*'); c.digit('3'); c.equals();
      expect(c.display).toBe('6');
    });

    test('commit rejects overflowing numbers (float and integer)', () => {
      const c = new Calculator();
      type(c, '9999999999999');
      expect(c.commit()).toBeNull();
      expect(c.commit(true)).toBeNull();
    });

    test('commit rounds to integer, including negatives and halves', () => {
      const c = new Calculator();
      type(c, '2.5');
      expect(c.commit(true)).toBe('3');
      c.clear();
      type(c, '7.4'); c.toggleSign();
      expect(c.commit(true)).toBe('-7');
      expect(c.commit()).toBe('-7.4');
    });
  });
});
