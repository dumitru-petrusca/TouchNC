import {closeModal, getActiveModal, pushModal} from './modaldlg';
import {label, panel} from '../ui/ui';
import {
  contentClass,
  dialogBtnClass,
  dialogInputClass,
  dialogInputLabelClass,
  dialogPrimaryBtnClass,
  modalClass,
  textRowClass,
  titleClass,
  titleRowClass,
  twoButtonRowStyle
} from './dialogStyles';
import {Consumer} from '../common/common';
import {button} from '../ui/button';

export class InputDialog {
  action?: Consumer<string>;
  dialog: HTMLElement
  private readonly input: HTMLInputElement
  private readonly onKey = (e: KeyboardEvent) => {
    if (getActiveModal()?.element !== this.dialog) {
      return;
    }
    if (e.key == 'Escape') {
      e.preventDefault();
      this.close('cancel');
    } else if (e.key == 'Enter') {
      e.preventDefault();
      this.close('ok');
    }
  };

  constructor(title: string, text: string, value: string, action?: Consumer<string>) {
    this.action = action;
    this.input = document.createElement('input');
    this.input.id = 'input-text';
    this.input.type = 'text';
    this.input.value = value ?? '';
    this.input.placeholder = text || 'Enter value';
    this.input.className = dialogInputClass.name;

    this.dialog = this.createDialog(title, text);
    document.body.appendChild(this.dialog);
    window.addEventListener('keydown', this.onKey);
    pushModal(this.dialog, () => {
      window.removeEventListener('keydown', this.onKey);
      this.dialog.remove();
    });

    // Focus and select existing text so typing replaces or edits immediately.
    requestAnimationFrame(() => {
      this.input.focus();
      this.input.select();
    });
  }

  createDialog(title: string, text: string): HTMLElement {
    const bodyItems: HTMLElement[] = [];
    if (text && text.trim()) {
      bodyItems.push(panel('', dialogInputLabelClass, text));
    }
    bodyItems.push(this.input);

    const dialog = panel('', modalClass,
        panel('', contentClass, [
          panel('', titleRowClass, label('', title, titleClass)),
          panel('', textRowClass, bodyItems),
          panel('', twoButtonRowStyle, [
            button('', 'Cancel', 'Cancel', () => this.close('cancel'), '', dialogBtnClass),
            button('', 'Ok', 'Ok', () => this.close('ok'), '', dialogPrimaryBtnClass),
          ]),
        ])
    );
    dialog.onclick = e => {
      if (e.target === dialog) {
        this.close('cancel');
      }
    };
    return dialog;
  }

  close(answer: string) {
    const text = this.input.value;
    closeModal('');
    if (answer == 'ok') {
      this.action?.(text);
    }
  }
}
