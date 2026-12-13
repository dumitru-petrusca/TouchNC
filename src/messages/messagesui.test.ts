import {messages} from './messages';
import {tabSelectChannel, TabSelectEvent} from '../events/eventbus';
import {
  isMessagesDrawerOpen,
  messagesSidebarButton,
  mountMessagesOverlay,
  resetMessagesOverlayForTest,
  setMessagesDrawerOpen,
} from './messagesui';

describe('messages overlay (sidebar toggle, drawer, and toasts)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    messages.clear();
    resetMessagesOverlayForTest();
    document.body.innerHTML = '';
    document.body.appendChild(messagesSidebarButton());
    mountMessagesOverlay(document.body);
  });

  afterEach(() => {
    resetMessagesOverlayForTest();
    messages.clear();
    jest.useRealTimers();
  });

  test('[R90] tracks unread count, severity badge, and slower auto-dismiss for info vs warning', () => {
    const badge = document.getElementById('messages-badge')!;
    const toasts = document.getElementById('messages-toasts')!;

    expect(badge.style.display).toBe('none');
    expect(isMessagesDrawerOpen()).toBe(false);

    // Info message: shows blue badge + 4.2s auto-fading toast
    messages.info('T2 loaded (-4.21)');
    expect(badge.style.display).toBe('flex');
    expect(badge.textContent).toBe('1');
    expect(badge.className).toContain('msgBadgeInfo');
    expect(toasts.children.length).toBe(1);
    expect(toasts.textContent).toContain('T2 loaded (-4.21)');

    // Warning escalates badge severity to amber and persists past info auto-dismiss, then fades at 8s
    messages.warning('Soft limits not enabled');
    expect(badge.textContent).toBe('2');
    expect(badge.className).toContain('msgBadgeWarn');
    expect(toasts.children.length).toBe(2);

    jest.advanceTimersByTime(4500);
    expect(toasts.children.length).toBe(1);
    expect(toasts.textContent).toContain('Soft limits not enabled');

    jest.advanceTimersByTime(4000);
    expect(toasts.children.length).toBe(0);
    expect(badge.textContent).toBe('2');  // unread badge stays until the log is opened

    // Another warning: tapping its toast opens the drawer and clears unread badge & toasts
    messages.warning('Soft limits still off');
    expect(toasts.children.length).toBe(1);
    (toasts.firstElementChild as HTMLElement).click();
    expect(isMessagesDrawerOpen()).toBe(true);
    expect(badge.style.display).toBe('none');
    expect(toasts.children.length).toBe(0);
    expect(document.getElementById('messages-drawer-log')!.textContent).toContain('Soft limits not enabled');
  });

  test('[E29] [R90] shows error toast (12s auto-dismiss) with red badge, logs escaped HTML, and opens drawer on tap', () => {
    const badge = document.getElementById('messages-badge')!;
    const toasts = document.getElementById('messages-toasts')!;

    messages.error('ALARM:1 <hard limit>');
    expect(isMessagesDrawerOpen()).toBe(false);
    expect(badge.style.display).toBe('flex');
    expect(badge.className).toContain('msgBadgeErr');
    expect(toasts.children.length).toBe(1);
    expect(toasts.textContent).toContain('ALARM:1 <hard limit>');
    expect(document.getElementById('messages-drawer-log')!.textContent).toContain('ALARM:1 <hard limit>');
    expect(messages.messagesText).toContain('&lt;hard limit&gt;');

    // Persists past 8s warning window, then auto-dismisses by 12s
    jest.advanceTimersByTime(9000);
    expect(toasts.children.length).toBe(1);
    jest.advanceTimersByTime(3500);
    expect(toasts.children.length).toBe(0);

    // Tapping an error toast opens the drawer and clears the badge & pending toasts
    messages.error('error:9');
    expect(toasts.children.length).toBe(1);
    (toasts.firstElementChild as HTMLElement).click();
    expect(isMessagesDrawerOpen()).toBe(true);
    expect(badge.style.display).toBe('none');
    expect(toasts.children.length).toBe(0);
  });

  test('toggle button, scrim, close button, and clear button work cleanly', () => {
    const toggle = document.getElementById('messages-toggle')!;
    const scrim = document.getElementById('messages-scrim')!;
    const clearBtn = document.getElementById('messages-drawer-clear')!;

    messages.warning('Outside travel');
    toggle.click();
    expect(isMessagesDrawerOpen()).toBe(true);

    clearBtn.click();
    expect(messages.entries.length).toBe(0);
    expect(document.getElementById('messages-drawer-log')!.textContent).toContain('No messages');

    scrim.click();
    expect(isMessagesDrawerOpen()).toBe(false);

    setMessagesDrawerOpen(true);
    document.getElementById('messages-drawer-close')!.click();
    expect(isMessagesDrawerOpen()).toBe(false);
  });
});

describe('messages drawer position (below the shown tab\'s anchor)', () => {
  /** An element laid out from y=0 to `bottom` (jsdom does no layout). */
  const laidOut = (bottom: number, id = '') => {
    const e = document.createElement('div');
    e.id = id;
    e.getBoundingClientRect = () => ({top: 0, bottom, height: bottom, left: 0, right: 100, width: 100} as DOMRect);
    return e;
  };
  const top = (id: string) => document.getElementById(id)!.style.top;
  const selectTab = (tabId: string) => tabSelectChannel.sendEvent(new TabSelectEvent(tabId, document.createElement('div')));

  beforeEach(() => {
    resetMessagesOverlayForTest();
    document.body.innerHTML = '';
  });

  afterEach(() => resetMessagesOverlayForTest());

  test('the drawer and scrim start below the anchor the caller gives for the selected tab', () => {
    const manualDro = laidOut(120);
    const programDro = laidOut(200);
    const anchors: Record<string, HTMLElement> = {manual: manualDro, program: programDro};
    document.body.append(manualDro, programDro, messagesSidebarButton());
    mountMessagesOverlay(document.body, tabId => anchors[tabId]);

    selectTab('manual');
    expect(top('messages-drawer')).toBe('130px');
    expect(top('messages-scrim')).toBe('130px');

    selectTab('program');
    expect(top('messages-drawer')).toBe('210px');

    // a tab without an anchor (e.g. Settings): the drawer fills the height
    selectTab('settings');
    expect(top('messages-drawer')).toBe('0px');
  });

  test('another component\'s element is not looked up by id, and a detached anchor is ignored', () => {
    // the DRO's id is in the page, but the overlay only follows the anchor it was given
    document.body.append(laidOut(150, 'axis-position'), messagesSidebarButton());
    const detached = laidOut(300);
    mountMessagesOverlay(document.body, () => detached);
    selectTab('manual');
    expect(top('messages-drawer')).toBe('0px');
  });

  test('without an anchor provider the drawer starts at the top', () => {
    document.body.append(laidOut(150, 'axis-position'), messagesSidebarButton());
    mountMessagesOverlay(document.body);
    selectTab('manual');
    expect(top('messages-drawer')).toBe('0px');
  });
});
