import {microphoneRow} from './config/microphoneRow';
import {dropboxAccountRow} from './fs/dropboxAccount';
import {cacheMachine, cachedMachine, MachineIdentity, requestFirmware} from './http/firmware';
import {askMachineBbox, currentState, machine, MILL, requestModes, setMachineProperties} from './machine/machine';
import {initTools, loadToolParams, requestTools} from './machine/tools';
import {loadMachineProfile} from './cam/machineProfile';
import {loadFixtureLibrary} from './cam/fixtureLibrary';
import {connectionChannel, tabSelectChannel} from './events/eventbus';
import {addTab, createMainMenu, setTabsOffline, showFirstTab, Tab, TabPage} from './ui/tabs';
import {machineSettings} from './config/machinesettings';
import {preferences, TAB_CAM, TAB_FEEDS, TAB_MANUAL, TAB_PREFERENCES, TAB_PROGRAM, TAB_SETTINGS, TAB_TOOLS, TAB_WIFI} from './config/preferences';
import {MillUI} from './ui/mill';
import {navMenuItems} from './ui/navBar';
import {LatheUI} from './ui/lathe';
import {Icon} from './ui/icons';
import {wifiUI} from './config/wifi';
import {SettingsUI} from './config/settingsui';
import {unsafeWhileRunning} from './ui/ui';
import {messagesSidebarButton, mountMessagesOverlay} from './messages/messagesui';
import {initMessages, messages} from './messages/messages';
import {initProgram} from './ui/program';
import {initProbe} from './machine/probe';
import {initWorkZeroProbe} from './machine/workZeroProbe';
import {initFlightRecorder} from './machine/flightRecorder';
import {initPhoneCapture} from './ui/toolHolderDialog';
import {initSocket, setupSocketWatchdog} from './http/socket';
import {serverUrl, setServerUrl} from './http/http';
import {registerClasses} from './ui/commonStyles';
import {applyTheme, savedTheme} from './ui/theme';
import {initTouchFeedback} from './ui/feedback';
import {InputDialog} from './dialog/inputdlg';
import {isOffline} from './http/connection';

// The application entry point (the bundle is built from this file). Startup order ([R1], [R2]):
//   window.onload -> start(): register event listeners, apply styles and theme, build the UI from the
//   cached machine type and preferences (offline: machine tabs locked, [R220]), ask for the server URL
//   if needed -> connect(): firmware handshake (retried every 2 s), reload preferences, open the socket
//   -> each time the socket opens: onConnected() queries the controller.

let app: HTMLElement

/** How often the firmware handshake is retried while the controller does not answer ([R2]). */
export const HANDSHAKE_RETRY_MS = 2000;

/** Reloads the page: replaced in tests (jsdom can't reload). */
export const page = {reload: () => window.location.reload()};

/** Runs each time the WebSocket opens ([R3]): queries the controller. */
export function onConnected() {
  // A failed load has already warned in the messages (MachineSettings.loadSettings) and the settings stay
  // unloaded (their readers fall back to defaults); the Settings tab tries again. Catch it, so it isn't
  // an unhandled rejection.
  machineSettings.load().catch(reason => console.log("Machine settings not loaded: " + reason));
  Promise.resolve(requestModes()).catch(reason => console.log("Parser modes not loaded: " + reason));
  askMachineBbox();
  if (machine == MILL) {
    requestTools();  // fresh slot names and offsets before offline edits sync
    void loadMachineProfile();
    void loadFixtureLibrary();
  } else {
    void loadToolParams();
  }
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
      addTab(new Tab(TAB_MANUAL, Icon.manual, 'Manual Operation', manualTab.content, undefined, manualTab.primaryAction));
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

    let feedsTab = ui.feedsTab();
    if (feedsTab != null) {
      remember(TAB_FEEDS, feedsTab)
      addTab(new Tab(TAB_FEEDS, Icon.feeds, 'Feeds & Speeds', feedsTab.content, () => void loadMachineProfile(), feedsTab.primaryAction));
    }

    let preferencesUI = new SettingsUI(preferences, "preferences", {title: "Preferences", mode: "auto",
      paneExtras: {'/ai': microphoneRow, '/dropbox': () => dropboxAccountRow()}});
    let machineSettingsUI = new SettingsUI(machineSettings, "machineSettings", {title: "Settings", mode: "save", filters: true});

    // settings, WiFi and preferences (reporting, saved to the controller) are locked while a program runs
    addTab(new Tab(TAB_SETTINGS, Icon.cog, 'Settings', unsafeWhileRunning(machineSettingsUI.create()), () => machineSettingsUI.loadAndDisplay()));
    addTab(new Tab(TAB_WIFI, Icon.wifi, 'WiFi', unsafeWhileRunning(wifiUI.create()), () => wifiUI.loadAndDisplay()));
    addTab(new Tab(TAB_PREFERENCES, Icon.prefs, 'Preferences', unsafeWhileRunning(preferencesUI.create()), () => preferencesUI.loadAndDisplay()));

    app.appendChild(createMainMenu(navMenuItems(), machine == MILL ? messagesSidebarButton() : undefined))
    if (machine == MILL) {
      mountMessagesOverlay(app, tabId => anchors.get(tabId))
    }
    showFirstTab(() => preferences.defaultTab(), isOffline())
    connectionChannel.register(connected => setTabsOffline(!connected), 'tabs')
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
  initWorkZeroProbe();
  initFlightRecorder();
  initPhoneCapture();  // phone holder photos may arrive at any time ([R285])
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
  // the UI is there at once, without the controller ([R2], [D14])
  const builtWith = cachedMachine();
  setMachineProperties(builtWith);
  preferences.loadCached();
  applyTheme(preferences.theme());
  buildUI(document.body);
  const connect = () => handshake(builtWith);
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

let unreachableLogged = false;

/**
 * The firmware handshake ([R2]), retried every 2 s until the controller answers; then the controller's
 * preferences and the socket. A machine type or axis count other than the UI was built with reloads the
 * page, which then builds the right UI from the cache.
 */
function handshake(builtWith: MachineIdentity) {
  requestFirmware().then(fw => {
    const reported = {machine: fw.machine, axes: fw.axes};
    const cached = cacheMachine(reported);
    if (reported.machine != builtWith.machine || reported.axes != builtWith.axes) {
      if (cached) {
        console.log(`Controller is a ${reported.machine} with ${reported.axes} axes: reloading`);
        page.reload();
        return;
      }
      console.log(`Controller is a ${reported.machine} with ${reported.axes} axes, but it cannot be cached: keeping the UI`);
    }
    preferences.reload().then(_ => {
      applyTheme(preferences.theme());
      setupSocketWatchdog(onConnected);
    });
  }).catch(reason => {
    console.log("Firmware handshake failed: " + reason);
    if (!unreachableLogged) {
      unreachableLogged = true;
      messages.warning(`Cannot reach FluidNC at ${serverUrl()}; retrying every 2 s`);
    }
    setTimeout(() => handshake(builtWith), HANDSHAKE_RETRY_MS);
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