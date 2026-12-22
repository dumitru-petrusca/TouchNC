import {Content, element, panel} from '../ui/ui';
import {button} from '../ui/button';
import {CssClass} from '../ui/commonStyles';
import {closeModal, getActiveModal, pushModal} from './modaldlg';
import {
  BadgeKind,
  contentClass,
  contentLargeClass,
  contentSheetClass,
  dialogBadge,
  dialogBtnClass,
  dialogDangerBtnClass,
  dialogPrimaryBtnClass,
  footerButtonsClass,
  footerClass,
  footerInfoClass,
  headerRightClass,
  messageClass,
  messageTextClass,
  modalCenteredClass,
  modalClass,
  modalLargeClass,
  modalSheetClass,
  sheetHeaderBadgeClass,
  sheetHeaderClass,
  sheetTitleClass,
  sheetTitleGroupClass,
  textRowClass,
  titleClass,
  titleRowClass,
  titleTextClass
} from './dialogStyles';

export type DialogVariant = 'standard' | 'sheet';

export interface DialogShellOptions {
  /** The header text; without a title (and badge, subtitle, right items) there is no header bar. */
  title?: string
  /** An icon before the title. */
  badge?: BadgeKind
  /** Muted text right after the title (keep a reference to update it). */
  subtitle?: HTMLElement
  /** Optional pill badge at the right of the header (string rendered as pill, or custom element). */
  headerBadge?: string | HTMLElement
  /** Items at the right end of the header. */
  headerRight?: Content
  body: Content
  /** Info at the left of the footer (hint, storage bar, last update). */
  footerInfo?: Content
  /** The footer buttons, right-aligned (see dialogButton()); no buttons and no info: no footer. */
  actions?: HTMLElement[]
  /** 'standard' (default framed header/footer) or 'sheet' (centered, borderless header, light scrim). */
  variant?: DialogVariant
  /** Vertically center the dialog in the viewport (always true for 'sheet'). */
  centered?: boolean
  /** 'large' for the full dialogs (Pins, Status, Files): higher up, tighter padding. */
  size?: 'small' | 'large'
  /** Id of the backdrop element. */
  id?: string
  /** Id of the dialog box. */
  contentId?: string
  /** Extra class for the backdrop. */
  modalCss?: CssClass
  /** Extra class for the dialog box (e.g. its width). */
  contentCss?: CssClass
  /** A tap on the backdrop or Escape; closes the dialog by default. */
  onDismiss?: () => void
  /** Enter while this is the top dialog; ignored by default. */
  onEnter?: () => void
  /** Called once the dialog is closed and removed (unsubscribe listeners here). */
  onClosed?: () => void
}

export type DialogOptions = DialogShellOptions;

/**
 * The frame every dialog shares: a dimmed backdrop, a box with a header bar (badge, title,
 * subtitle, items on the right), a body and a footer (info on the left, buttons on the right).
 * It is shown on creation and goes on the modal stack (modaldlg.ts); a tap on the backdrop or
 * Escape dismisses it, and keys only reach the dialog on top of the stack.
 */
export class DialogShell {
  /** The backdrop: the element on the modal stack. */
  readonly element: HTMLElement
  /** The dialog box. */
  readonly content: HTMLElement
  private readonly options: DialogShellOptions
  private readonly onKey = (e: KeyboardEvent) => {
    if (!this.isActive()) {
      return;
    }
    if (e.key == 'Escape') {
      e.preventDefault();
      this.dismiss();
    } else if (e.key == 'Enter' && this.options.onEnter) {
      e.preventDefault();
      this.options.onEnter();
    }
  };

  constructor(options: DialogShellOptions) {
    this.options = options;
    const isSheet = options.variant == 'sheet';
    const centered = isSheet || Boolean(options.centered);
    const large = options.size == 'large';

    const headerBadgeEl = options.headerBadge == undefined
      ? undefined
      : typeof options.headerBadge == 'string'
        ? element('span', '', sheetHeaderBadgeClass, options.headerBadge)
        : options.headerBadge;

    const headerRightNodes = [
      ...(headerBadgeEl ? [headerBadgeEl] : []),
      ...(options.headerRight != undefined ? [options.headerRight].flat() : []),
    ];

    let header: HTMLElement | undefined;
    if (isSheet) {
      const leftItems = [
        ...(options.badge ? [dialogBadge(options.badge)] : []),
        ...(options.title != undefined ? [element('span', '', sheetTitleClass, options.title)] : []),
        ...(options.subtitle ? [options.subtitle] : []),
      ];
      if (leftItems.length > 0 || headerRightNodes.length > 0) {
        header = panel('', sheetHeaderClass, [
          ...(leftItems.length > 0 ? [panel('', sheetTitleGroupClass, leftItems)] : []),
          ...(headerRightNodes.length > 0 ? [panel('', headerRightClass, headerRightNodes)] : []),
        ]);
      }
    } else {
      const headerItems = [
        ...(options.badge ? [dialogBadge(options.badge)] : []),
        ...(options.title != undefined ? [element('span', '', titleTextClass, options.title)] : []),
        ...(options.subtitle ? [options.subtitle] : []),
        ...(headerRightNodes.length > 0 ? [panel('', headerRightClass, headerRightNodes)] : []),
      ];
      if (headerItems.length > 0) {
        header = panel('', titleRowClass, panel('', titleClass, headerItems));
      }
    }

    const actions = options.actions ?? [];
    const footerItems = [
      ...(options.footerInfo != undefined ? [panel('', footerInfoClass, options.footerInfo)] : []),
      ...(actions.length > 0 ? [panel('', footerButtonsClass, actions)] : []),
    ];

    let contentCss = large ? contentClass.plus(contentLargeClass) : contentClass;
    let modalCss = large ? modalClass.plus(modalLargeClass) : modalClass;
    if (centered) {
      modalCss = modalCss.plus(modalCenteredClass);
    }
    if (isSheet) {
      modalCss = modalCss.plus(modalSheetClass);
      contentCss = contentCss.plus(contentSheetClass);
    }
    this.content = panel(options.contentId ?? '', contentCss.plus(options.contentCss), [
      ...(header ? [header] : []),
      ...[options.body].flat(),
      ...(footerItems.length > 0 ? [panel('', footerClass, footerItems)] : []),
    ]);
    this.element = panel(options.id ?? '', modalCss.plus(options.modalCss), this.content);
    if (centered) {
      this.element.dataset.display = 'flex';
    }
    this.element.onclick = e => {
      if (e.target === this.element) {
        this.dismiss();
      }
    };

    document.body.appendChild(this.element);
    window.addEventListener('keydown', this.onKey);
    pushModal(this.element, () => {
      window.removeEventListener('keydown', this.onKey);
      this.element.remove();
      options.onClosed?.();
    });
  }

  /** Whether this dialog is the one on top of the modal stack. */
  isActive(): boolean {
    return getActiveModal()?.element === this.element;
  }

  /** What a backdrop tap or Escape does (closes, unless onDismiss says otherwise). */
  dismiss() {
    if (this.options.onDismiss) {
      this.options.onDismiss();
    } else {
      this.close();
    }
  }

  /** Closes the dialog on top of the stack (this one, when it is active). */
  close() {
    closeModal('');
  }
}

export type DialogButtonKind = 'normal' | 'primary' | 'danger';

/** A footer button: the label is also its tooltip unless a title is given. */
export function dialogButton(id: string, label: string, onClick: () => void, kind: DialogButtonKind = 'normal',
                             title: string = label): HTMLButtonElement {
  const css = kind == 'primary' ? dialogPrimaryBtnClass : kind == 'danger' ? dialogDangerBtnClass : dialogBtnClass;
  return button(id, label, title, () => onClick(), '', css);
}

/** The body of a message dialog: text (line breaks kept) or elements, shown as given. */
export function dialogMessage(content: Content): HTMLElement {
  return panel('', textRowClass, panel('', messageClass, element('span', '', messageTextClass, content)));
}
