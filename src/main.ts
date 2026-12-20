import {dropboxAccountRow} from './fs/dropboxAccount';
import {ConnectDialog, firmware} from './dialog/connectdlg';
import {askMachineBbox, currentState, machine, MILL, requestModes, setMachineProperties} from './machine/machine';
import {initTools, loadToolParams, requestTools} from './machine/tools';
import {closeModal} from './dialog/modaldlg';
import {tabSelectChannel} from './events/eventbus';
import {addTab, createMainMenu, selectTab, Tab, TabPage} from './ui/tabs';
import {machineSettings} from './config/machinesettings';
import {preferences, TAB_CAM, TAB_MANUAL, TAB_PREFERENCES, TAB_PROGRAM, TAB_SETTINGS, TAB_TOOLS, TAB_WIFI} from './config/preferences';
import {MillUI} from './ui/mill';
import {LatheUI} from './ui/lathe';
import {Icon} from './ui/icons';
import {wifiUI} from './config/wifi';
import {SettingsUI} from './config/settingsui';
import {unsafeWhileRunning} from './ui/ui';
import {messagesSidebarButton, mountMessagesOverlay} from './messages/messagesui';
import {initMessages} from './messages/messages';
import {initProgram} from './ui/program';
import {initProbe} from './machine/probe';
import {initSocket, setupSocketWatchdog} from './http/socket';
import {serverUrl, setServerUrl} from './http/http';
import {registerClasses} from './ui/commonStyles';
import {applyTheme, savedTheme} from './ui/theme';
import {initTouchFeedback} from './ui/feedback';
import {InputDialog} from './dialog/inputdlg';

// The application entry point (the bundle is built from this file). Startup order:
//   window.onload -> start(): register event listeners, apply styles and theme, ask for the server URL
//   if needed -> connect(): firmware handshake (connect dialog), load preferences, open the socket
//   -> each time the socket opens: initUI() builds the UI (once) and queries the controller.

let app: HTMLElement

export function initUI() {
  // a controller that still needs setup ("???") keeps the connect dialog up
  if (firmware.target !== "???") {
    closeModal();
  }
  // A failed load has already warned in the messages (MachineSettings.loadSettings) and the settings stay
  // unloaded (their readers fall back to defaults); the Settings tab tries again. Catch it, so it isn't
  // an unhandled rejection.
  machineSettings.load().catch(reason => console.log("Machine settings not loaded: " + reason));
  buildUI(document.body);
  requestModes();
  askMachineBbox();
  void loadToolParams();
}

const buildUI = (container: HTMLElement) => {
  if (app == null) {
    app = container

    let ui = machine == MILL ? new MillUI() : new LatheUI()
    // each tab's overlay anchor (its DRO), for the Messages drawer
    const anchors = new Map<string, HTMLElement>()
    const remember = (tabId: string, page: TabPage) => {
      if (page.anchor) {
        anchors.set(tabId, page.anchor)
      }
    }

    let manualTab = ui.manualTab();
    if (manualTab != null) {
      remember(TAB_MANUAL, manualTab)
      addTab(new Tab(TAB_MANUAL, Icon.person, 'Manual Operation', manualTab.content, undefined, manualTab.primaryAction));
    }

    let programTab = ui.programTab();
    if (programTab != null) {
      remember(TAB_PROGRAM, programTab)
      addTab(new Tab(TAB_PROGRAM, Icon.playCircle, 'CNC Program', programTab.content, undefined, programTab.primaryAction));
    }

    let camTab = ui.camTab();
    if (camTab != null) {
      remember(TAB_CAM, camTab)
      addTab(new Tab(TAB_CAM, Icon.cam, 'CAM', camTab.content, camTab.onSelect, camTab.primaryAction));
    }

    let toolsTab = ui.toolsTab();
    if (toolsTab != null) {
      remember(TAB_TOOLS, toolsTab)
      addTab(new Tab(TAB_TOOLS, Icon.tools, 'Tool Table', toolsTab.content, requestTools, toolsTab.primaryAction));
    }

    let preferencesUI = new SettingsUI(preferences, "preferences", {title: "Preferences", mode: "auto",
      paneExtras: {'/dropbox': () => dropboxAccountRow()}});
    let machineSettingsUI = new SettingsUI(machineSettings, "machineSettings", {title: "Machine Settings", mode: "save", filters: true});

    // settings, WiFi and preferences (reporting, saved to the controller) are locked while a program runs
    addTab(new Tab(TAB_SETTINGS, Icon.cog, 'Settings', unsafeWhileRunning(machineSettingsUI.create()), () => machineSettingsUI.loadAndDisplay()));
    addTab(new Tab(TAB_WIFI, Icon.wifi, 'WiFi', unsafeWhileRunning(wifiUI.create()), () => wifiUI.loadAndDisplay()));
    addTab(new Tab(TAB_PREFERENCES, Icon.prefs, 'Preferences', unsafeWhileRunning(preferencesUI.create()), () => preferencesUI.loadAndDisplay()));

    app.appendChild(createMainMenu(machine == MILL ? messagesSidebarButton() : undefined))
    if (machine == MILL) {
      mountMessagesOverlay(app, tabId => anchors.get(tabId))
    }
    selectTab(preferences.defaultTab())
  }
}

/**
 * Registers every module's event listeners, in a fixed order (listeners of equal weight run in
 * registration order). Before this was explicit, they registered on import, in import order.
 */
function initModules() {
  initTouchFeedback();
  initMessages();
  initTools();
  initProgram();
  initProbe();
  tabSelectChannel.register(e => app.appendChild(e.content), "main", -10)
  initSocket();
}

/** Page guards: no browser context menu; ask before leaving the page while the machine moves. */
function installPageGuards() {
  window.onbeforeunload = (event) => {
    if (["Hold", "Run", "Jog"
      , "Home"].includes(currentState.name)) {
      event.preventDefault();
    }
  }

  document.addEventListener("contextmenu", function (event) {
    event.preventDefault();
  });
}

/** Starts the application; runs on window.onload. */
export function start() {
  initModules();
  installPageGuards();
  registerClasses();
  applyTheme(savedTheme());
  if (serverUrl() == "") {
    new InputDialog("Please enter the server URL", "", "http://fluidnc.local", value => {
      setServerUrl(value);
      connect();
    });
  } else {
    console.log(`Connecting to ${serverUrl()}`);
    connect();
  }
}

/** Firmware handshake, then preferences, then the socket (which builds the UI when it opens). */
function connect() {
  new ConnectDialog(firmware => {
    setMachineProperties(firmware)
    preferences.load().then(_ => {
      applyTheme(preferences.theme());
      setupSocketWatchdog(initUI);
    })
  });
}

window.onload = start;

// document.addEventListener("touchstart", function (event) {
//   if (event.touches.length > 1) {
//     event.preventDefault(); // Prevent multi-touch gestures
//   }
// }, {passive: false});
//
// document.addEventListener("gesturestart", function (event) {
//   event.preventDefault(); // Disable pinch-to-zoom
// });
//
// document.addEventListener("selectstart", function(event) {
//   event.preventDefault(); // Prevent text selection
// });