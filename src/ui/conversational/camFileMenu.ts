import {CssClass} from '../commonStyles';
import {popupMenu, PopupMenuItem} from '../controls';

export type CamFileMenuItem = PopupMenuItem;

export interface CamFileMenu {
  element: HTMLElement
  trigger: HTMLButtonElement
  menu: HTMLElement
  close: () => void
  setDisabled: (disabled: boolean) => void
  setLabel: (label: string) => void
  item: (id: string) => HTMLButtonElement
}

/** Compact CAM file actions, built on the unified popupMenu() primitive. [R267] */
export function camFileMenu(
  id: string,
  label: string,
  items: CamFileMenuItem[],
  style: CssClass,
): CamFileMenu {
  const labelEl = document.createElement('span');
  labelEl.textContent = label;
  const handle = popupMenu({
    triggerId: id,
    triggerLabel: labelEl,
    triggerTitle: label,
    triggerCss: style,
    caret: true,
    menuId: `${id}-menu`,
    items,
  });
  return {
    element: handle.element,
    trigger: handle.trigger,
    menu: handle.menu,
    close: handle.close,
    setDisabled: handle.setDisabled,
    setLabel: (next: string) => { labelEl.textContent = next; },
    item: (itemId: string) => {
      const btn = handle.menu.querySelector<HTMLButtonElement>(`#${itemId}`);
      if (!btn) throw new Error(`Missing menu item #${itemId}`);
      return btn;
    },
  };
}
