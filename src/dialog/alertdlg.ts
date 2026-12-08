import {closeModal, getActiveModal, pushModal} from './modaldlg';
import {label, panel} from '../ui/ui';
import {
  contentClass,
  dialogBadge,
  dialogPrimaryBtnClass,
  modalClass,
  oneButtonRowClass,
  textRowClass,
  titleClass,
  titleRowClass
} from './dialogStyles';
import {button} from '../ui/button';

const ERROR_TITLE_RE = /\b(error|fail|failed|cannot|invalid|busy)\b/i;

export class AlertDialog {
  private readonly dialog: HTMLElement
  private readonly onKey = (e: KeyboardEvent) => {
    if (getActiveModal()?.element !== this.dialog) {
      return;
    }
    if (e.key == 'Escape' || e.key == 'Enter') {
      e.preventDefault();
      closeModal('');
    }
  };

  constructor(title: string, content: any) {
    let text = '' + content;
    if (content instanceof Error) {
      text = content.message;
    }
    const isError = ERROR_TITLE_RE.test(title);
    const header = panel('', titleClass, [
      dialogBadge(isError ? 'danger' : 'info'),
      label('', title),
    ]);
    const dialog = this.dialog = panel('', modalClass,
        panel('', contentClass, [
          panel('', titleRowClass, header),
          panel('', textRowClass, label('', text)),
          panel('', oneButtonRowClass, button('', 'Ok', 'Ok', () => closeModal(''), '', dialogPrimaryBtnClass)),
        ])
    );
    dialog.onclick = e => {
      if (e.target === dialog) {
        closeModal('');
      }
    };
    document.body.appendChild(dialog);
    window.addEventListener('keydown', this.onKey);
    pushModal(dialog, () => {
      window.removeEventListener('keydown', this.onKey);
      dialog.remove();
    });
  }
}
