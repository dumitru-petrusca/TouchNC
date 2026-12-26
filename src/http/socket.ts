import { markCriticalAlarm, onControllerReset, processMachineState, processSettingRead } from '../machine/machine';
import { processTool, processTools } from '../machine/tools';
import { firmware } from './firmware';
import { ConnectionStatus, connectionStatus, setConnectionStatus, trackConnection } from './connection';
import { dropPendingCommands, processCommandCompletion, processCommandError, serverUrl, setPageId } from './http';
import { probe } from '../machine/probe';
import { processModal } from '../machine/modal';
import { messages } from '../messages/messages';
import { restartChannel, startupChannel } from '../events/eventbus';
import { ConnectionMonitoring, preferences } from '../config/preferences';
import { reporting } from './reporting';
import { flightRecorder } from '../machine/flightRecorder';
import { resetLogMessage } from './banner';

// The WebSocket to the controller: connects (and reconnects, from a watchdog), and dispatches the
// messages it receives. It drives {connectionStatus} (connection.ts): while the socket is not open the
// app is offline ([R220]) and sends no command ([R221]). Startup (building the UI, asking for the
// server, the firmware handshake) is done by main.ts.

const WATCHDOG_INTERVAL_MS = 100;

let socket: WebSocket | null = null;
let lastReportTime: number;

/** Called each time the socket opens, once connected and before reporting starts; main.ts queries the controller. */
let onSocketOpen: () => void = () => {};

/** Registers the socket's event listeners and starts following the connection. Called once, by main.ts at startup. */
export function initSocket() {
  trackConnection();
  restartChannel.register(disconnect)
}

/**
 * Starts connecting: a watchdog opens the socket and reopens it whenever it closes or (with report
 * monitoring) goes quiet. `onOpen` runs on every (re)connect, before reporting starts.
 */
export function setupSocketWatchdog(onOpen: () => void) {
  onSocketOpen = onOpen;
  setConnectionStatus(ConnectionStatus.DISCONNECTED);
  setInterval(watchdog, WATCHDOG_INTERVAL_MS);
}

let lastDisconnectTime = 0;
let connectStartTime = 0;

function watchdog() {
  switch (connectionStatus()) {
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
        setConnectionStatus(ConnectionStatus.DISCONNECTED);
        lastDisconnectTime = Date.now();
      }
      break;
  }
}

function startSocket() {
  setConnectionStatus(ConnectionStatus.CONNECTING);
  connectStartTime = Date.now();
  try {
    // the server's host, on the WebSocket port from the [ESP800] reply
    let parts = serverUrl().split(":");
    let url = `ws:${parts[1]}:${firmware.port}`
    console.log(`Connecting to WebSocket ${url}`);
    socket = new WebSocket(url, ['arduino']);
  } catch (exception) {
    console.error(exception);
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    lastDisconnectTime = Date.now();
    return
  }
  socket.binaryType = "arraybuffer";
  socket.onopen = function (e) {
    if (e.target !== socket || connectionStatus() != ConnectionStatus.CONNECTING) return;
    console.log(`WebSocket connected`);
    // connected first: the commands below may only be sent while connected ([R3], [R221])
    lastReportTime = new Date().getTime();
    setConnectionStatus(ConnectionStatus.CONNECTED);
    onSocketOpen();
    reporting.start();
    startupChannel.sendEvent()
  };
  socket.onclose = function (e) {
    if (e.target == socket) {
      console.log(`WebSocket closed.`);
      if (connectionStatus() == ConnectionStatus.CONNECTED) {
        disconnect();
      } else {
        setConnectionStatus(ConnectionStatus.DISCONNECTED);
        lastDisconnectTime = Date.now();
      }
    }
  };
  socket.onerror = function (e) {
    console.log(`WebSocket error`, e);
    if (e.target == socket) {
      if (connectionStatus() == ConnectionStatus.CONNECTED) {
        disconnect();
      } else {
        setConnectionStatus(ConnectionStatus.DISCONNECTED);
        lastDisconnectTime = Date.now();
      }
    }
  };
  socket.onmessage = function (e) {
    // A late Idle/table report from a replaced socket cannot authorize draft writes ([R266]).
    if (e.target !== socket || connectionStatus() != ConnectionStatus.CONNECTED) return;
    lastReportTime = (new Date()).getTime();
    if (e.data instanceof ArrayBuffer) {
      parseControllerFrame(e.data).forEach(processControllerMessage);
    } else {
      processProtocolMessage(e.data as string);
    }
  }
}

/** The connection is lost ([R4]): cancels probing, drops the queued commands and goes offline ([R220]). */
export function disconnect() {
  console.log(`WebSocket unresponsive, reconnecting...`);
  lastDisconnectTime = Date.now();
  probe.cancel();
  dropPendingCommands("Disconnected");
  setPageId("");
  setConnectionStatus(ConnectionStatus.DISCONNECTED);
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
  if (name === 'CURRENT_ID' || name === 'currentID') {
    setPageId(value)
    console.log("CURRENT_ID = " + value);
  } else if (name === 'PING') {
    // FluidNC's keep-alive. Liveness is checked by the watchdog (any message counts as a report), so
    // the PING only refreshes the page id. ACTIVE_ID and DHT (ESP3D features) are ignored.
    setPageId(value)
  } else if (name === 'ERROR') {
    console.log("Protocol Err: " + split[2] + " code:" + value);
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
  } else if (msg.startsWith('[G54:') || msg.startsWith('[G92:') || msg.startsWith('[TLO:')) {
    flightRecorder.processParamLine(msg);
  } else if (msg.startsWith('[PRB:')) {
    probe.processProbeResult(msg);
    flightRecorder.recordProbe(msg);
  } else if (msg.startsWith('[MSG:')) {
    if (/file job error|reset to continue/i.test(msg)) {
      flightRecorder.recordControllerMessage(msg);
    }
    processMessage(msg);
    return;
  } else if (msg.startsWith('error:')) {
    flightRecorder.recordError(msg);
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
      flightRecorder.recordAlarm(msg);
      // HardLimit (1), SoftLimit (2), and HardStop/E-Stop (13) enter State::Critical in FluidNC.
      const code = parseInt(msg.substring(6));
      if (code == 1 || code == 2 || code == 13) {
        markCriticalAlarm();
      }
      messages.error(msg);
      return;
    }
    flightRecorder.recordControllerMessage(msg);
  } else if (msg.startsWith('$')) {
    processSettingRead(msg);
  } else if (msg.startsWith('Grbl ')) {
    flightRecorder.recordReset(msg);
    dropPendingCommands("Reset");  // the controller flushed its input: queued lines get no reply
    processReset();
    onControllerReset();
    displayMsg = resetLogMessage(msg);  // never show the protocol's "Grbl" word ([R7], [M93])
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

function processReset() {
  probe.cancel();
  reporting.start();
}
