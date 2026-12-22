import {DialogShell, dialogButton, dialogMessage} from './dialogShell';
import {closeModal, getActiveModal} from './modaldlg';
import {setStorageBar, storageBar, storageUsage} from './storageBar';
import {css, cssClass} from '../ui/commonStyles';

const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', {key: k}));

describe('DialogShell', () => {
  afterEach(() => {
    while (getActiveModal()) {
      closeModal('');
    }
    document.body.innerHTML = '';
  });

  test('builds header (badge, title, subtitle, right items), body and footer (info, buttons)', () => {
    const subtitle = document.createElement('span');
    subtitle.textContent = '3 items';
    const ok = dialogButton('ok-btn', 'Ok', () => {}, 'primary');
    const shell = new DialogShell({
      title: 'Files',
      badge: 'info',
      subtitle,
      headerRight: 'right',
      body: dialogMessage('hello'),
      footerInfo: 'hint',
      actions: [dialogButton('', 'Cancel', () => {}), ok],
      id: 'my-modal',
      contentId: 'my-dialog',
      contentCss: cssClass('shellTestWidth', css`width: 10px;`),
    });

    expect(shell.element.id).toBe('my-modal');
    expect(shell.element.classList.contains('modal')).toBe(true);
    expect(shell.content.id).toBe('my-dialog');
    expect(shell.content.className).toBe('content shellTestWidth');
    expect(document.body.contains(shell.element)).toBe(true);
    expect(shell.element.dataset.display).toBe('flex');
    expect(shell.element.style.display).toBe('flex');
    expect(shell.isActive()).toBe(true);

    const title = shell.content.querySelector('.title')!;
    expect(title.querySelector('.dialogIcon')).not.toBeNull();
    expect(title.querySelector('.titleText')!.textContent).toBe('Files');
    expect(title.contains(subtitle)).toBe(true);
    expect(title.querySelector('.headerRight')!.textContent).toBe('right');
    expect(shell.content.querySelector('.textRow')!.textContent).toBe('hello');
    expect(shell.content.querySelector('.dialogFooterInfo')!.textContent).toBe('hint');
    const buttons = [...shell.content.querySelectorAll('.dialogFooterBtns button')];
    expect(buttons.map(b => b.textContent)).toEqual(['Cancel', 'Ok']);
    expect(ok.classList.contains('dialogPrimaryBtn')).toBe(true);
    expect(ok.title).toBe('Ok');
  });

  test('a small dialog has no optional parts; a large one gets the large classes', () => {
    const small = new DialogShell({title: 'T', body: [], actions: []});
    expect(small.content.querySelector('.dialogIcon, .subtitle, .headerRight, .dialogFooterInfo')).toBeNull();
    expect(small.content.classList.contains('contentLarge')).toBe(false);
    small.close();
    const large = new DialogShell({title: 'T', body: [], actions: [], size: 'large'});
    expect(large.element.classList.contains('modalLarge')).toBe(true);
    expect(large.content.classList.contains('contentLarge')).toBe(true);
  });

  test('without title or actions there is no header bar and no footer', () => {
    const body = document.createElement('span');
    const bare = new DialogShell({body});
    expect(bare.content.querySelector('.titleRow, .title, .dialogFooter')).toBeNull();
    expect([...bare.content.children]).toEqual([body]);
    bare.close();
    // footer info alone still makes a footer, without a button row
    const info = new DialogShell({body: [], footerInfo: 'hint'});
    expect(info.content.querySelector('.dialogFooterInfo')!.textContent).toBe('hint');
    expect(info.content.querySelector('.dialogFooterBtns')).toBeNull();
  });

  test('backdrop tap and Escape close and remove it, then onClosed runs once', () => {
    const onClosed = jest.fn();
    const shell = new DialogShell({title: 'T', body: [], actions: [], onClosed});
    shell.content.click();  // inside the box: stays open
    expect(getActiveModal()?.element).toBe(shell.element);
    shell.element.click();
    expect(getActiveModal()).toBeNull();
    expect(document.body.contains(shell.element)).toBe(false);
    expect(onClosed).toHaveBeenCalledTimes(1);

    const second = new DialogShell({title: 'T', body: [], actions: []});
    key('Escape');
    expect(document.body.contains(second.element)).toBe(false);
    key('Escape');  // the listener is gone with the dialog
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  test('onDismiss replaces the default close; Enter only acts when onEnter is given', () => {
    const onDismiss = jest.fn();
    const shell = new DialogShell({title: 'T', body: [], actions: [], onDismiss});
    shell.element.click();
    key('Escape');
    expect(onDismiss).toHaveBeenCalledTimes(2);
    key('Enter');
    expect(shell.isActive()).toBe(true);
    shell.close();

    const onEnter = jest.fn();
    new DialogShell({title: 'T', body: [], actions: [], onEnter});
    key('Enter');
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  test('keys only reach the dialog on top of the stack', () => {
    const lower = new DialogShell({title: 'Lower', body: [], actions: []});
    const upper = new DialogShell({title: 'Upper', body: [], actions: []});
    expect(lower.isActive()).toBe(false);
    key('Escape');
    expect(document.body.contains(upper.element)).toBe(false);
    expect(document.body.contains(lower.element)).toBe(true);
    expect(lower.isActive()).toBe(true);
  });

  test('title and message strings are text, not markup (BUG.md #31)', () => {
    const shell = new DialogShell({title: '<img src=x>', body: dialogMessage('a<b>c</b>\nd'), actions: []});
    expect(shell.content.querySelector('img, b')).toBeNull();
    expect(shell.content.querySelector('.titleText')!.textContent).toBe('<img src=x>');
    expect(shell.content.querySelector('.dialogMessageText')!.textContent).toBe('a<b>c</b>\nd');
  });

  test('dialogButton kinds and title', () => {
    const click = jest.fn();
    const b = dialogButton('x', 'Delete', click, 'danger', 'Delete it');
    expect(b.id).toBe('x');
    expect(b.className).toBe('btn dialogDangerBtn');
    expect(b.title).toBe('Delete it');
    b.click();
    expect(click).toHaveBeenCalledTimes(1);
    expect(dialogButton('', 'No', () => {}).className).toBe('btn dialogBtn');
  });

  test('[P11] sheet variant centers via dataset.display=flex with borderless header and pill headerBadge', () => {
    const customCss = cssClass('customSheetWidth', css`width: 520px;`);
    const shell = new DialogShell({
      variant: 'sheet',
      title: 'Stock',
      headerBadge: '100 × 60 × 25 mm',
      body: dialogMessage('body'),
      actions: [dialogButton('sheet-done', 'Done', () => {}, 'primary')],
      contentCss: customCss,
    });

    expect(shell.element.classList.contains('modalCentered')).toBe(true);
    expect(shell.element.classList.contains('modalSheet')).toBe(true);
    expect(shell.element.dataset.display).toBe('flex');
    expect(shell.element.style.display).toBe('flex');
    expect(shell.content.classList.contains('contentSheet')).toBe(true);
    expect(shell.content.classList.contains('customSheetWidth')).toBe(true);

    // Borderless sheet header: no boxed .title bar
    expect(shell.content.querySelector('.title')).toBeNull();
    const header = shell.content.querySelector('.sheetHeader')!;
    expect(header.querySelector('.sheetTitle')!.textContent).toBe('Stock');
    expect(header.querySelector('.sheetHeaderBadge')!.textContent).toBe('100 × 60 × 25 mm');
    shell.close();

    // headerBadge also accepts a custom HTMLElement, and string badges escape markup
    const customBadge = document.createElement('span');
    customBadge.id = 'custom-badge';
    customBadge.textContent = 'Custom';
    const withEl = new DialogShell({
      variant: 'sheet',
      title: 'Setup',
      headerBadge: customBadge,
      body: [],
    });
    expect(withEl.content.querySelector('#custom-badge')).toBe(customBadge);
    withEl.close();

    const escaped = new DialogShell({
      variant: 'sheet',
      title: '<b>T</b>',
      headerBadge: '<img src=x>',
      body: [],
    });
    expect(escaped.content.querySelector('b, img')).toBeNull();
    expect(escaped.content.querySelector('.sheetTitle')!.textContent).toBe('<b>T</b>');
    expect(escaped.content.querySelector('.sheetHeaderBadge')!.textContent).toBe('<img src=x>');
  });

  test('[P11] all DialogShell dialogs center vertically via dataset.display=flex by default', () => {
    const standard = new DialogShell({title: 'Standard', body: []});
    expect(standard.element.classList.contains('modalCentered')).toBe(true);
    expect(standard.element.classList.contains('modalSheet')).toBe(false);
    expect(standard.element.dataset.display).toBe('flex');
    expect(standard.element.style.display).toBe('flex');
    expect(standard.content.querySelector('.title')).not.toBeNull();
    standard.close();

    const large = new DialogShell({title: 'Large', size: 'large', body: []});
    expect(large.element.classList.contains('modalCentered')).toBe(true);
    expect(large.element.classList.contains('modalLarge')).toBe(true);
    expect(large.element.dataset.display).toBe('flex');
    expect(large.element.style.display).toBe('flex');
  });
});

describe('storageBar', () => {
  test('storageUsage clamps and rounds', () => {
    expect(storageUsage(50, 100)).toEqual({used: 50, total: 100, free: 50, percent: 50});
    expect(storageUsage(150, 100)).toEqual({used: 100, total: 100, free: 0, percent: 100});
    expect(storageUsage(-5, 100)).toEqual({used: 0, total: 100, free: 100, percent: 0});
    expect(storageUsage(5, 0)).toEqual({used: 0, total: 0, free: 0, percent: 0});
    expect(storageUsage(1, 3).percent).toBe(33);
  });

  test('fill width and colour follow the usage: amber from 75 %, red from 90 %', () => {
    const bar = storageBar(10, 100);
    const fill = bar.querySelector('.storageFill') as HTMLElement;
    expect(bar.className).toBe('storageTrack');
    expect(fill.style.width).toBe('10%');
    expect(fill.className).toBe('storageFill');
    expect(setStorageBar(bar, 75, 100).percent).toBe(75);
    expect(fill.classList.contains('storageWarn')).toBe(true);
    setStorageBar(bar, 95, 100);
    expect(fill.style.width).toBe('95%');
    expect(fill.classList.contains('storageWarn')).toBe(false);
    expect(fill.classList.contains('storageDanger')).toBe(true);
    setStorageBar(bar, 0, 0);
    expect(fill.style.width).toBe('0%');
    expect(fill.className).toBe('storageFill');
    expect(storageBar().querySelector('.storageFill')!.getAttribute('style')).toContain('width: 0%');
  });
});
