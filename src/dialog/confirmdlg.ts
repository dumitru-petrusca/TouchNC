import {closeModal, getActiveModal, pushModal} from './modaldlg';
import {label, panel} from '../ui/ui';
import {
  contentClass,
  dialogBadge,
  dialogBtnClass,
  dialogDangerBtnClass,
  dialogPrimaryBtnClass,
  modalClass,
  textRowClass,
  titleClass,
  titleRowClass,
  twoButtonRowStyle
} from './dialogStyles';
import {Consumer} from '../common/common';
import {button} from '../ui/button';

export interface ConfirmOptions {
  title?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

const DESTRUCTIVE_RE = /\b(delete|clear|discard|reset|replace|remove|erase|problem|problems|anyway)\b/i;

export class ConfirmDialog {
  action?: Consumer<void>;
  dialog: HTMLElement
  private readonly onKey = (e: KeyboardEvent) => {
    if (getActiveModal()?.element !== this.dialog) {
      return;
    }
    if (e.key == 'Escape') {
      e.preventDefault();
      this.close('no');
    }
  };

  constructor(text: string, action?: Consumer<void>, opts: ConfirmOptions = {}) {
    this.action = action;
    const isDanger = opts.danger ?? DESTRUCTIVE_RE.test(text);
    const title = opts.title ?? (/\bdelete\b/i.test(text) ? 'Confirm Delete' : 'Confirm');
    const confirmLabel = opts.confirmLabel ?? 'Yes';
    const cancelLabel = opts.cancelLabel ?? 'No';

    this.dialog = this.createDialog(title, text, confirmLabel, cancelLabel, isDanger);
    document.body.appendChild(this.dialog);
    window.addEventListener('keydown', this.onKey);
    pushModal(this.dialog, () => {
      window.removeEventListener('keydown', this.onKey);
      this.dialog.remove();
    });
  }

  createDialog(title: string, text: string, confirmLabel: string, cancelLabel: string, isDanger: boolean): HTMLElement {
    const header = panel('', titleClass, [
      dialogBadge(isDanger ? 'warning' : 'question'),
      label('', title),
    ]);
    const body = panel('', textRowClass, label('', text));
    const dialog = panel('', modalClass,
        panel('', contentClass, [
          panel('', titleRowClass, header),
          body,
          panel('', twoButtonRowStyle, [
            button('', cancelLabel, cancelLabel, () => this.close('no'), '', dialogBtnClass),
            button('', confirmLabel, confirmLabel, () => this.close('yes'), '', isDanger ? dialogDangerBtnClass : dialogPrimaryBtnClass),
          ]),
        ])
    );
    dialog.onclick = e => {
      if (e.target === dialog) {
        this.close('no');
      }
    };
    return dialog;
  }

  close(answer: string) {
    closeModal('');
    if (answer == 'yes') {
      this.action?.();
    }
  }
}
