import {setProgramRunning, unsafeWhileRunning} from './ui';

describe('program lock', () => {
  afterEach(() => {
    setProgramRunning(false);
    document.body.innerHTML = '';
  });

  test('controls marked unsafe ignore clicks and keys only while a program runs', () => {
    const container = unsafeWhileRunning(document.createElement('div'));
    const unsafeButton = document.createElement('button');
    const unsafeInput = document.createElement('input');
    container.append(unsafeButton, unsafeInput);
    const safeButton = document.createElement('button');
    document.body.append(container, safeButton);

    let unsafeClicks = 0, safeClicks = 0, keys = 0;
    unsafeButton.onclick = () => unsafeClicks++;
    safeButton.onclick = () => safeClicks++;
    unsafeInput.addEventListener('keydown', () => keys++);

    unsafeButton.click();
    unsafeInput.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    expect(unsafeClicks).toBe(1);
    expect(keys).toBe(1);

    setProgramRunning(true);
    unsafeButton.click();
    unsafeInput.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    safeButton.click();
    expect(unsafeClicks).toBe(1);
    expect(keys).toBe(1);
    expect(safeClicks).toBe(1);
    expect(document.body.classList.contains('programRunning')).toBe(true);

    setProgramRunning(false);
    unsafeButton.click();
    expect(unsafeClicks).toBe(2);
  });

  test('a focused unsafe field loses focus when the program starts', () => {
    const input = document.createElement('input');
    document.body.append(unsafeWhileRunning(input));
    input.focus();
    expect(document.activeElement).toBe(input);
    setProgramRunning(true);
    expect(document.activeElement).not.toBe(input);
  });
});
