'use strict';
// Electron main process: the simulator control panel window ([R330], [C3], [C4]). TouchNC opens
// `<serverUrl>/__sim/` with window.open(url, 'touchnc-sim-panel'); only that exact URL shape opens
// here, in a separate app window without preload bridges or node integration. Anything else keeps
// the main window's usual window.open behaviour.

const SIM_PANEL_FRAME = 'touchnc-sim-panel';
const SIM_PANEL_SIZE = {width: 420, height: 800};

/** The normalised panel URL when `url` is exactly `http(s)://<host>[:port]/__sim/`, else null. */
function simPanelUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.pathname !== '/__sim/' || u.search || u.hash || u.username || u.password) return null;
  return u.href;
}

/** Pages the panel window may navigate to: the same simulator's `/__sim/` pages only. */
function panelNavigationAllowed(panelHref, target) {
  try {
    const t = new URL(target);
    return t.origin === new URL(panelHref).origin && t.pathname.startsWith('/__sim/');
  } catch {
    return false;
  }
}

function createSimPanelOpener({BrowserWindow, icon}) {
  let win = null;

  function open(url) {
    const href = simPanelUrl(url);
    if (!href) return false;
    if (win && !win.isDestroyed()) {
      if (win.webContents.getURL() !== href) void win.loadURL(href);
      win.show();
      win.focus();
      return true;
    }
    win = new BrowserWindow({
      ...SIM_PANEL_SIZE,
      title: 'Simulator panel',
      icon,
      autoHideMenuBar: true,
      webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true},
    });
    const opened = win;
    opened.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    opened.webContents.on('will-navigate', (event, target) => {
      if (!panelNavigationAllowed(href, target)) event.preventDefault();
    });
    opened.on('closed', () => {
      if (win === opened) win = null;
    });
    void opened.loadURL(href);
    return true;
  }

  /** The main window's window.open decision for the panel, or null when it is not the panel. */
  function handleWindowOpen({url, frameName}) {
    if (frameName !== SIM_PANEL_FRAME || !simPanelUrl(url)) return null;
    open(url);
    return {action: 'deny'};
  }

  return {open, handleWindowOpen, window: () => win};
}

module.exports = {SIM_PANEL_FRAME, SIM_PANEL_SIZE, simPanelUrl, panelNavigationAllowed, createSimPanelOpener};
