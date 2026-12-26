import './ui';
import './icons';
import {setProgramRunning} from './ui';
import {createMenu, menuItem, MenuItem} from './menu';
import * as feedback from './feedback';

// rows sit inside role="group" boxes ([R370])
const rows = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLElement>('[role=menuitem]'));

function pointerDown(target: Element) {
  target.dispatchEvent(new Event('pointerdown', {bubbles: true}));
}

describe('createMenu (dropdown menu)', () => {
  afterEach(() => {
    setProgramRunning(false);
    document.body.innerHTML = '';
  });

  function setup(items: MenuItem[]) {
    const button = document.createElement('button');
    button.appendChild(document.createElement('span'));
    const menu = createMenu(button, items);
    button.onclick = menu.toggle;
    document.body.append(button, menu.content);
    return {button, content: menu.content};
  }

  test('[R32] uses the supplied trigger and builds a hidden list of keyboard-accessible actions', () => {
    const {content} = setup([
      new MenuItem('Upload', () => {}),
      new MenuItem('Refresh', () => {}),
    ]);
    expect(document.querySelectorAll('button').length).toBe(3);
    expect(content.querySelectorAll('button').length).toBe(2);
    expect(content.style.display).toBe('');
    expect(rows(content).map(c => c.textContent)).toEqual(['Upload', 'Refresh']);
    expect(rows(content).map(c => c.className)).toEqual(['menuItem', 'menuItem']);
  });

  test('[R32] clicking the button opens the menu; clicking an item runs its action and closes it', () => {
    const upload = jest.fn();
    const refresh = jest.fn();
    const {button, content} = setup([new MenuItem('Upload', upload), new MenuItem('Refresh', refresh)]);

    button.click();
    expect(content.style.display).toBe('block');

    rows(content)[1].click();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0][0]).toBeInstanceOf(Event);
    expect(upload).not.toHaveBeenCalled();
    expect(content.style.display).toBe('none');
  });

  test('[R32] pointerdown outside the menu closes it; inside the menu or on the button it stays open', () => {
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const {button, content} = setup([new MenuItem('Upload', () => {})]);

    // closed menu: an outside pointerdown leaves it alone
    pointerDown(outside);
    expect(content.style.display).toBe('');

    button.click();
    pointerDown(rows(content)[0]);
    expect(content.style.display).toBe('block');
    pointerDown(button);
    expect(content.style.display).toBe('block');
    const icon = button.querySelector('span')!;
    pointerDown(icon);
    expect(content.style.display).toBe('block');

    pointerDown(outside);
    expect(content.style.display).toBe('none');
  });

  test('[R32] Escape dismisses the dropdown and returns focus to the trigger', () => {
    const {button, content} = setup([new MenuItem('Upload', () => {})]);
    button.click();
    const item = content.querySelector('button')!;
    item.focus();
    item.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    expect(content.style.display).toBe('none');
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  test('[R32] items whose predicate returns false are greyed out on open and do nothing when clicked', () => {
    let canDelete = false;
    const del = jest.fn();
    const always = jest.fn();
    const {button, content} = setup([
      new MenuItem('Delete', del, false, () => canDelete),
      new MenuItem('Always', always, false, () => true),
      new MenuItem('NoPredicate', () => {}),
    ]);
    const [delItem, alwaysItem, plainItem] = rows(content);

    button.click();
    expect(delItem.classList.contains('menuItemDisabled')).toBe(true);
    expect(alwaysItem.classList.contains('menuItemDisabled')).toBe(false);
    expect(plainItem.classList.contains('menuItemDisabled')).toBe(false);

    delItem.click();
    expect(del).not.toHaveBeenCalled();
    expect(content.style.display).toBe('block');  // a disabled item does not close the menu

    // the predicate is re-evaluated each time the menu opens
    canDelete = true;
    pointerDown(document.body);
    button.click();
    expect(delItem.classList.contains('menuItemDisabled')).toBe(false);
    delItem.click();
    expect(del).toHaveBeenCalledTimes(1);
    expect(content.style.display).toBe('none');

    alwaysItem.click();
    expect(always).not.toHaveBeenCalled();
    button.click();
    alwaysItem.click();
    expect(always).toHaveBeenCalledTimes(1);
  });

  test('[I1] [R32] unsafe items are marked and blocked while a program runs; safe items still work', () => {
    const format = jest.fn();
    const show = jest.fn();
    const {button, content} = setup([
      new MenuItem('Format', format, true),
      new MenuItem('Show', show),
    ]);
    const [unsafeItem, safeItem] = rows(content);
    expect(unsafeItem.hasAttribute('data-unsafe-while-running')).toBe(true);
    expect(safeItem.hasAttribute('data-unsafe-while-running')).toBe(false);

    setProgramRunning(true);
    button.click();
    unsafeItem.click();
    expect(format).not.toHaveBeenCalled();
    expect(content.style.display).toBe('block');
    safeItem.click();
    expect(show).toHaveBeenCalledTimes(1);

    setProgramRunning(false);
    button.click();
    unsafeItem.click();
    expect(format).toHaveBeenCalledTimes(1);
  });

  test('[R32] an item without an action still closes the menu', () => {
    const item = new MenuItem('Nothing', undefined as any);
    const {button, content} = setup([item]);
    button.click();
    rows(content)[0].click();
    expect(content.style.display).toBe('none');
  });

  test('[R32] [P11] exposes popupMenu ARIA roles and dismisses on focusout to outside element', () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const {button, content} = setup([new MenuItem('Upload', () => {})]);
    expect(content.getAttribute('role')).toBe('menu');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(content.querySelector('button')!.getAttribute('role')).toBe('menuitem');
    button.click();
    expect(content.style.display).toBe('block');
    content.dispatchEvent(new FocusEvent('focusout', {relatedTarget: outside}));
    expect(content.style.display).toBe('none');
  });

  test('MenuItem defaults', () => {
    const fn = () => {};
    const item = new MenuItem('Name', fn);
    expect(item.text).toBe('Name');
    expect(item.onClick).toBe(fn);
    expect(item.unsafe).toBe(false);
    expect(item.isEnabled).toBeUndefined();
    expect(item.id).toBe('Name');
    expect(item.look).toEqual({});
    expect(new MenuItem('Home all', fn, true, undefined, undefined, {id: 'Homing'}).id).toBe('Homing');
  });
});

describe('menuItem (sidebar menu button)', () => {
  test('creates a button with id, title, value, content and click handler', () => {
    const click = jest.fn();
    const icon = document.createElement('span');
    const btn = menuItem('tab1', icon, 'Tab One', click, 'v1');
    expect(btn).toBeInstanceOf(HTMLButtonElement);
    expect(btn.id).toBe('tab1');
    expect(btn.title).toBe('Tab One');
    expect(btn.value).toBe('v1');
    expect(btn.className).toBe('btnMenu');
    expect(btn.firstChild).toBe(icon);
    btn.click();
    expect(click).toHaveBeenCalledTimes(1);
  });

  test('without a click handler there is no onclick, and the value defaults to empty', () => {
    const btn = menuItem('', 'Text', 'T');
    expect(btn.hasAttribute('id')).toBe(false);
    expect(btn.onclick).toBeNull();
    expect(btn.value).toBe('');
    expect(btn.innerHTML).toBe('Text');
  });

  test('[P6] menuItem and createMenu items play feedback beep on click', () => {
    const beepSpy = jest.spyOn(feedback, 'beep').mockImplementation(() => {});
    const click = jest.fn();
    const btn = menuItem('tab1', 'Tab', 'Tab', click);
    btn.click();
    expect(beepSpy).toHaveBeenCalledTimes(1);

    const trigger = document.createElement('button');
    const action = jest.fn();
    const menu = createMenu(trigger, [new MenuItem('Action', action)]);
    trigger.onclick = menu.toggle;
    document.body.append(trigger, menu.content);
    trigger.click();
    rows(menu.content)[0].click();
    expect(action).toHaveBeenCalledTimes(1);
    expect(beepSpy).toHaveBeenCalledTimes(3); // menuItem + toggle + menu action
    beepSpy.mockRestore();
  });
});
