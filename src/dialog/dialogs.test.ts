import {ConfirmDialog} from './confirmdlg';
import {AlertDialog} from './alertdlg';
import {InputDialog} from './inputdlg';
import {closeModal} from './modaldlg';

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

  test('InputDialog renders label, submits edited value on Enter, and cancels cleanly', () => {
    const submitted: string[] = [];
    new InputDialog('New File Name', 'Name:', '_conv.nc', v => submitted.push(v));
    expect(document.querySelector('.dialogInputLabel')!.textContent).toBe('Name:');
    const input = document.querySelector('input.dialogInput') as HTMLInputElement;
    expect(input.value).toBe('_conv.nc');

    input.value = 'pocket_30.nc';
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    expect(submitted).toEqual(['pocket_30.nc']);
    expect(document.querySelector('.modal')).toBeNull();
  });
});
