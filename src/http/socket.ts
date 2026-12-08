import { initUI } from '../main';
import { markCriticalAlarm, onControllerReset, processMachineState, processSettingRead, setMachineProperties } from '../machine/machine';
import { processTool, processTools } from '../machine/tools';
import { ConnectDialog, disableUI, enableUI, firmware } from '../dialog/connectdlg';
import { CancelCurrentUpload, dropPendingCommands, getPageId, processCommandCompletion, processCommandError, serverUrl, setPageId, setServerUrl } from './http';
import { probe } from '../machine/probe';
import { registerClasses } from '../ui/commonStyles';
import { processModal } from '../machine/modal';
import { messages } from '../messages/messages';
import { applyTheme, savedTheme } from '../ui/theme';
import { restartChannel, startupChannel } from '../events/eventbus';
import { ConnectionMonitoring, preferences } from '../config/preferences';
import { reporting } from './reporting';
import { InputDialog } from '../dialog/inputdlg';

enum ConnectionStatus {
  CONNECTED,
  DISCONNECTED,
  CONNECTING
}

const convertDHT2Fahrenheit = false;
const WATCHDOG_INTERVAL_MS = 100;

let socket: WebSocket | null = null;
let connectionStatus = ConnectionStatus.DISCONNECTED;
let lastReportTime: number;

let event_source: EventSource;
let interval_ping: NodeJS.Timeout | undefined;
let last_ping = 0;
let enable_ping = true;

window.onload = function () {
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
};

function connect() {
  new ConnectDialog(firmware => {
    setMachineProperties(firmware)
    preferences.load().then(_ => {
      applyTheme(preferences.theme());
      setupSocketWatchdog();
    })
  });
}

export function setupSocketWatchdog() {
  connectionStatus = ConnectionStatus.DISCONNECTED;
  setInterval(watchdog, WATCHDOG_INTERVAL_MS);
}

let lastDisconnectTime = 0;
let connectStartTime = 0;

function watchdog() {
  switch (connectionStatus) {
    case ConnectionStatus.CONNECTED:
      if (preferences.connectionMonitoring() == ConnectionMonitoring.Report &&
        new Date().getTime() - lastReportTime > preferences.recoveryPeriod()) {
        disconnect()
      }
      break;
    case ConnectionStatus.DISCONNECTED:
      if (Date.now() - lastDisconnectTime > 2000) {
        startSocket();
      }
      break;
    case ConnectionStatus.CONNECTING:
      if (Date.now() - connectStartTime > 5000) {
        socket?.close();
        connectionStatus = ConnectionStatus.DISCONNECTED;
        lastDisconnectTime = Date.now();
      }
      break;
  }
}

function startSocket() {
  connectionStatus = ConnectionStatus.CONNECTING;
  connectStartTime = Date.now();
  try {
    if (firmware.async) {
      if (!!window.EventSource) {
        event_source = new EventSource('/events');
        event_source.addEventListener('InitID', Init_events, false);
        event_source.addEventListener('ActiveID', ActiveID_events, false);
        event_source.addEventListener('DHT', DHT_events, false);
      }
      socket = new WebSocket('ws://' + document.location.host + '/ws', ['arduino']);
    } else {
      let parts = serverUrl().split(":");
      let url = `ws:${parts[1]}:${firmware.port}`
      console.log(`Connecting to WebSocket ${url}`);
      socket = new WebSocket(url, ['arduino']);
    }
  } catch (exception) {
    console.error(exception);
    connectionStatus = ConnectionStatus.DISCONNECTED;
    lastDisconnectTime = Date.now();
    return
  }
  socket.binaryType = "arraybuffer";
  socket.onopen = function (_) {
    console.log(`WebSocket connected`);
    initUI();
    connectionStatus = ConnectionStatus.CONNECTED;
    reporting.start();
    lastReportTime = new Date().getTime();
    enableUI();
    startupChannel.sendEvent()
  };
  socket.onclose = function (e) {
    if (e.target == socket) {
      console.log(`WebSocket closed.`);
      if (connectionStatus == ConnectionStatus.CONNECTED) {
        disconnect();
      } else {
        connectionStatus = ConnectionStatus.DISCONNECTED;
        lastDisconnectTime = Date.now();
      }
    }
  };
  socket.onerror = function (e) {
    console.log(`WebSocket error`, e);
    if (e.target == socket) {
      if (connectionStatus == ConnectionStatus.CONNECTED) {
        disconnect();
      } else {
        connectionStatus = ConnectionStatus.DISCONNECTED;
        lastDisconnectTime = Date.now();
      }
    }
  };
  socket.onmessage = function (e) {
    // console.log("Report");
    lastReportTime = (new Date()).getTime();
    if (e.data instanceof ArrayBuffer) {
      parseControllerFrame(e.data).forEach(processControllerMessage);
    } else {
      processProtocolMessage(e.data as string);
    }
  }
}

export function disconnect() {
  connectionStatus = ConnectionStatus.DISCONNECTED;
  lastDisconnectTime = Date.now();
  probe.cancel();
  dropPendingCommands("Disconnected");
  disableUI();
  socket?.close();
}

/** Decodes a binary WebSocket frame from FluidNC into trimmed non-empty lines without throwing. */
export function parseControllerFrame(data: ArrayBuffer | Uint8Array): string[] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return text.replace(/\r\n/g, '\n').split('\n').map(s => s.trim()).filter(s => s.length > 0);
}

function processProtocolMessage(msg: string) {
  const split = msg.split(":");
  if (split.length < 2) {
    return;
  }
  let name = split[0];
  let value = split[1];
  if (name === 'CURRENT_ID') {
    setPageId(value)
    console.log("CURRENT_ID = " + value);
  } else if (name === 'PING') {
    if (enable_ping) {
      setPageId(value)
      last_ping = Date.now();
      if (interval_ping == undefined) {  // start the heartbeat check once, on the first PING
        interval_ping = setInterval(check_ping, 10 * 1000);
      }
    }
  } else if (name === 'ACTIVE_ID') {
    let pageId = getPageId();
    if (pageId != value) {
      Disable_interface(false);
      console.log("ACTIVE_ID = " + pageId);
    }
  } else if (name === 'DHT') {
    if (getPageId() != value) {
      Handle_DHT(value);
    }
  } else if (name === 'ERROR') {
    console.log("Protocol Err: " + split[2] + " code:" + value);
    CancelCurrentUpload();
  } else if (name === 'MSG') {
    console.log("Protocol Msg: " + split[2] + " code:" + value);
  }
}

function processControllerMessage(msg: string) {
  let displayMsg = msg;
  if (msg.startsWith('<')) {
    processMachineState(msg);
    displayMsg = ""
  } else if (msg.startsWith('[GC:')) {
    processModal(msg);
  } else if (msg.startsWith('[TOOLS:')) {
    processTools(msg);
    displayMsg = ""
  } else if (msg.startsWith('[TOOL:')) {
    processTool(msg);
    displayMsg = ""
  } else if (msg.startsWith('ok')) {
    processCommandCompletion(true);
  } else if (msg.startsWith('[PRB:')) {
    probe.processProbeResult(msg);
  } else if (msg.startsWith('[MSG:')) {
    processMessage(msg);
    return;
  } else if (msg.startsWith('error:')) {
    processCommandError(msg);
    if (probe.isCurrentlyProbing()) {
      probe.cancel(msg);
    }
    messages.error(msg);  // opens the messages drawer
    return;
  } else if (msg.startsWith('ALARM:') || msg.startsWith('Hold:') || msg.startsWith('Door:')) {
    if (probe.isCurrentlyProbing()) {
      probe.cancel(msg);
    }
    if (msg.startsWith('ALARM:')) {
      // HardLimit (1), SoftLimit (2), and HardStop/E-Stop (13) enter State::Critical in FluidNC.
      const code = parseInt(msg.substring(6));
      if (code == 1 || code == 2 || code == 13) {
        markCriticalAlarm();
      }
      messages.error(msg);
      return;
    }
  } else if (msg.startsWith('$')) {
    processSettingRead(msg);
  } else if (msg.startsWith('Grbl ')) {
    dropPendingCommands("Reset");  // the controller flushed its input: queued lines get no reply
    processReset();
    onControllerReset();
  }
  messages.message(displayMsg);
}

function processMessage(msg: string): void {
  if (msg.startsWith("[MSG:")) {
    processMessage(msg.replace("[MSG:", '').replace("]", '').trim());
  } else if (msg.startsWith('INFO:')) {
    processMessage(msg.replace("INFO:", '').trim());
  } else if (msg.startsWith('ERR:')) {
    const errText = msg.replace("ERR:", '').trim();
    if (/reset to continue/i.test(errText)) {
      markCriticalAlarm();
    }
    messages.error(errText);
  } else if (msg.startsWith('MSG,')) {
    messages.info(msg.replace("MSG,", '').trim());
  } else {
    messages.info(msg);
  }
}

function Init_events(e: any) {
  setPageId(e.data)
}

function ActiveID_events(e: any) {
  if (getPageId() != e.data) {
    Disable_interface(false);
    event_source.close();
  }
}

function DHT_events(e: any) {
  Handle_DHT(e.data);
}

function processReset() {
  probe.cancel();
  reporting.start();
}

export function Handle_DHT(data: string) {
  const tdata = data.split(" ");
  if (tdata.length != 2) {
    console.log("DHT data invalid: " + data);
    return;
  }
  const temp = (convertDHT2Fahrenheit) ? (parseFloat(tdata[0]) * 1.8) + 32 : parseFloat(tdata[0]);
  let temps = temp.toFixed(2).toString() + "&deg;";
  temps += convertDHT2Fahrenheit ? "F" : "C";
  // getElement('DHT_humidity').innerHTML = parseFloat(tdata[1]).toFixed(2).toString() + "%";
  // getElement('DHT_temperature').innerHTML = temps;
}

function check_ping() {
  //if ((Date.now() - last_ping) > 20000){
  //Disable_interface(true);
  //console.log("No heart beat for more than 20s");
  //}
}

export function Disable_interface(_: boolean) {
  /*
    //block all communication
    lockHttpCommunication();
    log_off = true;
    if (interval_ping != -1) clearInterval(interval_ping);
    //clear all waiting commands
    clearCommandList();
    //no camera
    id('camera_frame').src = "";
    //No auto check
    on_autocheck_position(false);
    if (async_webcommunication) {
      event_source.removeEventListener('ActiveID', ActiveID_events, false);
      event_source.removeEventListener('InitID', Init_events, false);
      event_source.removeEventListener('DHT', DHT_events, false);
    }
    socket.close();
    document.title += "(" + decode_entitie(translate("Disabled")) + ")";
    UIdisableddlg(lostcon);
  */
}

restartChannel.register(disconnect)