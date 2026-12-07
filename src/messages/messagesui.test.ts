import {messages} from './messages';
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

  test('tracks unread count, severity badge, and toast persistence for info vs warning', () => {
    const badge = document.getElementById('messages-badge')!;
    const toasts = document.getElementById('messages-toasts')!;

    expect(badge.style.display).toBe('none');
    expect(isMessagesDrawerOpen()).toBe(false);

    // Info message: shows blue badge + auto-fading toast
    messages.info('T2 loaded (-4.21)');
    expect(badge.style.display).toBe('flex');
    expect(badge.textContent).toBe('1');
    expect(badge.className).toContain('msgBadgeInfo');
    expect(toasts.children.length).toBe(1);
    expect(toasts.textContent).toContain('T2 loaded (-4.21)');

    // Warning escalates badge severity to amber and persists past info auto-dismiss
    messages.warning('Soft limits not enabled');
    expect(badge.textContent).toBe('2');
    expect(badge.className).toContain('msgBadgeWarn');
    expect(toasts.children.length).toBe(2);

    jest.advanceTimersByTime(4500);
    expect(toasts.children.length).toBe(1);
    expect(toasts.textContent).toContain('Soft limits not enabled');

    // Tapping the toast opens the drawer and clears unread badge & toasts
    (toasts.firstElementChild as HTMLElement).click();
    expect(isMessagesDrawerOpen()).toBe(true);
    expect(badge.style.display).toBe('none');
    expect(toasts.children.length).toBe(0);
    expect(document.getElementById('messages-drawer-log')!.textContent).toContain('Soft limits not enabled');
  });

  test('auto-opens the drawer on error messages and escapes HTML in message text', () => {
    messages.error('ALARM:1 <hard limit>');
    expect(isMessagesDrawerOpen()).toBe(true);
    expect(document.getElementById('messages-badge')!.style.display).toBe('none');
    expect(document.getElementById('messages-drawer-log')!.textContent).toContain('ALARM:1 <hard limit>');
    expect(messages.messagesText).toContain('&lt;hard limit&gt;');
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
