import {DialogShell, dialogButton, dialogMessage} from './dialogShell';

const ERROR_TITLE_RE = /\b(error|fail|failed|cannot|invalid|busy)\b/i;

/** A message with an Ok button; Enter, Escape or a tap outside also close it. */
export class AlertDialog {
  private readonly shell: DialogShell

  constructor(title: string, content: any) {
    let text = '' + content;
    if (content instanceof Error) {
      text = content.message;
    }
    this.shell = new DialogShell({
      title,
      badge: ERROR_TITLE_RE.test(title) ? 'danger' : 'info',
      body: dialogMessage(text),
      actions: [dialogButton('', 'Ok', () => this.shell.close(), 'primary')],
      onEnter: () => this.shell.close(),
    });
  }
}
