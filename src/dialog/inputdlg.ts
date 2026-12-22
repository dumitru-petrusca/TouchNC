import {panel, trackInputFocus} from '../ui/ui';
import {Consumer} from '../common/common';
import {DialogShell, dialogButton} from './dialogShell';
import {dialogInputClass, dialogInputLabelClass, textRowClass} from './dialogStyles';

/** Asks for a line of text. Enter or Ok submit; Cancel, Escape and a tap outside cancel. */
export class InputDialog {
  action?: Consumer<string>;
  dialog: HTMLElement
  private readonly input: HTMLInputElement
  private readonly shell: DialogShell

  constructor(title: string, text: string, value: string, action?: Consumer<string>) {
    this.action = action;
    this.input = trackInputFocus(document.createElement('input'));
    this.input.id = 'input-text';
    this.input.type = 'text';
    this.input.value = value ?? '';
    this.input.placeholder = text || 'Enter value';
    this.input.className = dialogInputClass.name;

    const bodyItems: HTMLElement[] = [];
    if (text && text.trim()) {
      bodyItems.push(panel('', dialogInputLabelClass, text));
    }
    bodyItems.push(this.input);

    this.shell = new DialogShell({
      title,
      body: panel('', textRowClass, bodyItems),
      actions: [
        dialogButton('', 'Cancel', () => this.close('cancel')),
        dialogButton('', 'Ok', () => this.close('ok'), 'primary'),
      ],
      onDismiss: () => this.close('cancel'),
      onEnter: () => this.close('ok'),
    });
    this.dialog = this.shell.element;

    // Focus and select existing text so typing replaces or edits immediately.
    requestAnimationFrame(() => {
      this.input.focus();
      this.input.select();
    });
  }

  close(answer: string) {
    const text = this.input.value;
    this.input.blur();
    this.shell.close();
    if (answer == 'ok') {
      this.action?.(text);
    }
  }
}
