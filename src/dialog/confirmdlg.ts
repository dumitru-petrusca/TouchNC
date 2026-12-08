import {Content} from '../ui/ui';
import {Consumer} from '../common/common';
import {DialogShell, dialogButton, dialogMessage} from './dialogShell';

export interface ConfirmOptions {
  title?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

const DESTRUCTIVE_RE = /\b(delete|clear|discard|reset|replace|remove|erase|problem|problems|anyway)\b/i;

/**
 * Asks a yes/no question. `text` is shown as plain text (line breaks kept), or as the given
 * elements; the action runs on Yes. No, Escape and a tap outside cancel.
 */
export class ConfirmDialog {
  action?: Consumer<void>;
  dialog: HTMLElement
  private readonly shell: DialogShell

  constructor(text: Content, action?: Consumer<void>, opts: ConfirmOptions = {}) {
    this.action = action;
    const body = dialogMessage(text);
    const plainText = body.textContent ?? '';
    const isDanger = opts.danger ?? DESTRUCTIVE_RE.test(plainText);
    const title = opts.title ?? (/\bdelete\b/i.test(plainText) ? 'Confirm Delete' : 'Confirm');
    const confirmLabel = opts.confirmLabel ?? 'Yes';
    const cancelLabel = opts.cancelLabel ?? 'No';

    this.shell = new DialogShell({
      title,
      badge: isDanger ? 'warning' : 'question',
      body,
      actions: [
        dialogButton('', cancelLabel, () => this.close('no')),
        dialogButton('', confirmLabel, () => this.close('yes'), isDanger ? 'danger' : 'primary'),
      ],
      onDismiss: () => this.close('no'),
    });
    this.dialog = this.shell.element;
  }

  close(answer: string) {
    this.shell.close();
    if (answer == 'yes') {
      this.action?.();
    }
  }
}
