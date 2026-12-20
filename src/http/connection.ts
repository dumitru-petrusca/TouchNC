import {connectionChannel} from '../events/eventbus';

// The state of the WebSocket to the controller ({connectionStatus}). socket.ts drives it; the rest of
// the app asks isOffline() and listens on connectionChannel ([R220], [R221]).

export enum ConnectionStatus {
  CONNECTED,
  DISCONNECTED,
  CONNECTING
}

/** Title of what is unavailable while offline: the machine tabs and Open SD ([M3]). */
export const NOT_CONNECTED = "Not connected to FluidNC";

let status = ConnectionStatus.DISCONNECTED;
/** Set by socket.ts at startup: from then on the app follows the connection (see isOffline). */
let tracking = false;

export function connectionStatus(): ConnectionStatus {
  return status;
}

/** Starts following the connection; called once at startup, before anything is sent ([R1]). */
export function trackConnection() {
  tracking = true;
}

/**
 * Whether the app is offline: it follows the connection and the WebSocket is not open. While offline
 * no command is sent ([R221]) and the machine tabs are locked ([R220]). Code that runs without the
 * application started (unit tests of single modules) is never offline.
 */
export function isOffline(): boolean {
  return tracking && status != ConnectionStatus.CONNECTED;
}

/** Changes {connectionStatus}; tells connectionChannel when the connection opened or was lost. */
export function setConnectionStatus(next: ConnectionStatus) {
  tracking = true;
  const wasConnected = status == ConnectionStatus.CONNECTED;
  status = next;
  const connected = status == ConnectionStatus.CONNECTED;
  if (wasConnected != connected) {
    connectionChannel.sendEvent(connected);
  }
}
