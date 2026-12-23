import '../ui';
import '../button';
import {css, cssClass} from '../commonStyles';
import {camFileMenu} from './camFileMenu';

const btnStyle = cssClass('testCamMenuBtn', css`
  padding: 0 8px;
`);

describe('[R267] camFileMenu', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function mountMenu(onOpenClick = jest.fn(), onClearClick = jest.fn()) {
    const menu = camFileMenu('step-open', 'Open', [
      {id: 'step-open-local', label: 'Local', title: 'Open local file', onClick: onOpenClick},
      {id: 'step-clear', label: 'Close', title: 'Close model', dividerBefore: true, onClick: onClearClick},
    ], btnStyle);
    document.body.appendChild(menu.element);
    return {menu, onOpenClick, onClearClick};
  }

  test('renders trigger, caret, menu items, and a divider before #step-clear', () => {
    const {menu} = mountMenu();
    expect(menu.trigger.id).toBe('step-open');
    expect(menu.trigger.title).toBe('Open');
    expect(menu.trigger.firstElementChild?.textContent).toBe('Open');
    expect(menu.trigger.textContent).toBe('Open\u25be');
    expect(menu.menu.id).toBe('step-open-menu');
    expect(menu.menu.hidden).toBe(true);
    expect(menu.trigger.getAttribute('aria-expanded')).toBe('false');

    const clearBtn = menu.item('step-clear');
    expect(clearBtn.classList.contains('popupMenuItemDivider')).toBe(true);
    expect(menu.item('step-open-local').classList.contains('popupMenuItemDivider')).toBe(false);
  });

  test('opens and closes via trigger, close(), Escape, and outside clicks', () => {
    const {menu} = mountMenu();

    menu.trigger.click();
    expect(menu.menu.hidden).toBe(false);
    expect(menu.trigger.getAttribute('aria-expanded')).toBe('true');

    // Second trigger click closes it
    menu.trigger.click();
    expect(menu.menu.hidden).toBe(true);
    expect(menu.trigger.getAttribute('aria-expanded')).toBe('false');

    // Open then close via Escape
    menu.trigger.click();
    expect(menu.menu.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    expect(menu.menu.hidden).toBe(true);

    // Open then close via outside click
    menu.trigger.click();
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    outside.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(menu.menu.hidden).toBe(true);

    // Open then close programmatically
    menu.trigger.click();
    menu.close();
    expect(menu.menu.hidden).toBe(true);
  });

  test('invokes item onClick callback and closes menu; ignores disabled items', () => {
    const {menu, onOpenClick, onClearClick} = mountMenu();

    menu.trigger.click();
    menu.item('step-open-local').click();
    expect(onOpenClick).toHaveBeenCalledTimes(1);
    expect(menu.menu.hidden).toBe(true);

    menu.trigger.click();
    const clearBtn = menu.item('step-clear');
    clearBtn.disabled = true;
    clearBtn.click();
    expect(onClearClick).not.toHaveBeenCalled();
  });

  test('setDisabled disables trigger, closes an open menu, and blocks opening', () => {
    const {menu} = mountMenu();

    menu.trigger.click();
    expect(menu.menu.hidden).toBe(false);

    menu.setDisabled(true);
    expect(menu.trigger.disabled).toBe(true);
    expect(menu.menu.hidden).toBe(true);

    menu.trigger.click();
    expect(menu.menu.hidden).toBe(true);

    menu.setDisabled(false);
    expect(menu.trigger.disabled).toBe(false);
    menu.trigger.click();
    expect(menu.menu.hidden).toBe(false);
  });

  test('setLabel updates the trigger label text without removing the caret', () => {
    const {menu} = mountMenu();
    menu.setLabel('Moving\u2026');
    expect(menu.trigger.firstElementChild?.textContent).toBe('Moving\u2026');
    expect(menu.trigger.textContent).toBe('Moving\u2026\u25be');

    menu.setLabel('Move');
    expect(menu.trigger.textContent).toBe('Move\u25be');
  });

  test('item() throws a clear error for an unknown item id', () => {
    const {menu} = mountMenu();
    expect(() => menu.item('does-not-exist')).toThrow('Missing menu item #does-not-exist');
  });
});
