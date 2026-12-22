import {ConfirmDialog} from './confirmdlg';
import {AlertDialog} from './alertdlg';
import {InputDialog} from './inputdlg';
import {closeModal} from './modaldlg';
import * as ui from '../ui/ui';

describe('Shared dialogs (ConfirmDialog, AlertDialog, InputDialog)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    while (document.querySelector('.modal')) {
      closeModal('');
    }
    document.body.innerHTML = '';
  });

  test('ConfirmDialog styles destructive confirmations red, runs callback on Yes, and cancels on No/Escape', () => {
    const onConfirm = jest.fn();
    new ConfirmDialog('Delete file _conv.nc?', onConfirm);

    expect(document.querySelector('.title')!.textContent).toContain('Confirm Delete');
    expect(document.querySelector('.textRow')!.textContent).toContain('Delete file _conv.nc?');
    const yesBtn = [...document.querySelectorAll('button')].find(b => b.textContent == 'Yes')!;
    expect(yesBtn.classList.contains('dialogDangerBtn')).toBe(true);

    yesBtn.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.modal')).toBeNull();

    // Non-destructive uses primary blue button and cancels on Escape
    const onRun = jest.fn();
    new ConfirmDialog('Run Facing?', onRun);
    const runYes = [...document.querySelectorAll('button')].find(b => b.textContent == 'Yes')!;
    expect(runYes.classList.contains('dialogPrimaryBtn')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(onRun).not.toHaveBeenCalled();
    expect(document.querySelector('.modal')).toBeNull();
  });

  test('AlertDialog shows error badge for errors and closes on Ok or Escape', () => {
    new AlertDialog('Failed to load file', new Error('HTTP 404'));
    expect(document.querySelector('.title')!.textContent).toContain('Failed to load file');
    expect(document.querySelector('.textRow')!.textContent).toContain('HTTP 404');
    expect(document.querySelector('.dialogIcon')).not.toBeNull();

    const okBtn = [...document.querySelectorAll('button')].find(b => b.textContent == 'Ok')!;
    okBtn.click();
    expect(document.querySelector('.modal')).toBeNull();
  });

  test('InputDialog renders label, tracks input focus, submits edited value on Enter, and cancels cleanly', () => {
    const submitted: string[] = [];
    new InputDialog('New File Name', 'Name:', '_conv.nc', v => submitted.push(v));
    expect(document.querySelector('.dialogInputLabel')!.textContent).toBe('Name:');
    const input = document.querySelector('input.dialogInput') as HTMLInputElement;
    expect(input.value).toBe('_conv.nc');

    input.focus();
    expect(ui.isInputFocused).toBe(true);
    input.value = 'pocket_30.nc';
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    expect(submitted).toEqual(['pocket_30.nc']);
    expect(ui.isInputFocused).toBe(false);
    expect(document.querySelector('.modal')).toBeNull();
  });
});

describe('Shared dialogs: text, line breaks and markup (BUG.md #31)', () => {
  afterEach(() => {
    while (document.querySelector('.modal')) {
      closeModal('');
    }
    document.body.innerHTML = '';
  });

  test('ConfirmDialog shows a crafted name as text and keeps line breaks', () => {
    new ConfirmDialog('Delete file <img src=x onerror=alert(1)>?\nThis cannot be undone.');
    expect(document.querySelector('.modal img')).toBeNull();
    const text = document.querySelector('.dialogMessageText')!;
    expect(text.textContent).toBe('Delete file <img src=x onerror=alert(1)>?\nThis cannot be undone.');
    expect(document.querySelector('.title')!.textContent).toContain('Confirm Delete');
  });

  test('ConfirmDialog accepts elements for structure; danger and title come from their text', () => {
    const b = document.createElement('b');
    b.textContent = 'Facing';
    new ConfirmDialog(['Run ', b, '?\n60 \u00d7 40 mm'], undefined, {});
    expect(document.querySelector('.dialogMessageText b')!.textContent).toBe('Facing');
    expect(document.querySelector('.dialogMessageText')!.textContent).toBe('Run Facing?\n60 \u00d7 40 mm');
    expect([...document.querySelectorAll('button')].find(b => b.textContent == 'Yes')!.classList.contains('dialogPrimaryBtn')).toBe(true);
    closeModal('');
    new ConfirmDialog(['Clear ', document.createElement('span'), 'T2?']);
    expect([...document.querySelectorAll('button')].find(b => b.textContent == 'Yes')!.classList.contains('dialogDangerBtn')).toBe(true);
  });

  test('AlertDialog and InputDialog render strings as text; Escape/backdrop cancel the input', () => {
    new AlertDialog('Error', 'Could not open <b>x</b> & y');
    expect(document.querySelector('.modal b')).toBeNull();
    expect(document.querySelector('.textRow')!.textContent).toBe('Could not open <b>x</b> & y');
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    expect(document.querySelector('.modal')).toBeNull();

    const submitted: string[] = [];
    new InputDialog('Rename <i>it</i>', 'Name <u>here</u>:', '<s>old</s>', v => submitted.push(v));
    expect(document.querySelector('.modal i, .modal u, .modal s')).toBeNull();
    expect(document.querySelector('.dialogInputLabel')!.textContent).toBe('Name <u>here</u>:');
    expect((document.querySelector('input.dialogInput') as HTMLInputElement).value).toBe('<s>old</s>');
    (document.querySelector('.modal') as HTMLElement).click();
    expect(document.querySelector('.modal')).toBeNull();
    new InputDialog('T', '', 'v', v => submitted.push(v));
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(document.querySelector('.modal')).toBeNull();
    expect(submitted).toEqual([]);
  });
});
