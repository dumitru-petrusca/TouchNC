import {isOffline} from './connection';

export const GET_SYSTEM_COMMANDS_CMD = '$+'; // Displays all the supported system commands
export const GET_COMMANDS_CMD = '$CMD'; // Get system commands info
export const GET_GCODE_PARAMS_CMD = '$#';  // Displays the values Work Coordinate Offsets, Tool Length Offsets, Probe offset
export const STOP_SPINDLE_CMD = '$S'; // This stops the spindle if running, this is a safety feature
export const LASER_FIRE_CMD = '$L'; // Fires the laser at a low power setting for testing
export const GET_PARSER_STATE_CMD = '$G'; // Displays the current state of the G-code parser
export const GET_BUILD_INFO_CMD = '$I'; // Displays the build info of FluidNC
export const GET_START_BLOCKS_CMD = '$N'; // Displays the startup G-code commands
export const SLEEP_CMD = '$SLP'; // Puts the machine to sleep
export const GCODE_CHECK_CMD = '$C'; // Enables GCode check mode, run again to disable
export const UNLOCK_CMD = '$X'; // Unlocks the machine after an alarm state
export const HOME_CMD = '$H'; // Starts the homing cycle
export const HOMEA_CMD = '$HA'; // Starts the homing cycle for the A axis
export const FORCE_START_CMD = '$F'; // Force the planner to start a new cycle from the current state, used for testing
export const GET_TOOL_TABLE_CMD = '$TT'; // Fetch the tool table
export const GET_STARTUP_LOG = '$SS'; // Get startup log
export const CANCEL_JOG_CMD = '\x85';

export const GET_STATUS_CMD = '?'; // Get status report (<Idle,MPos:10.000,20.000,5.000,WPos:0.000,0.000,0.000,FS:500,...>)
export const FEED_HOLD_CMD = '!'; // Initiates a feed hold, which pauses the machine's motion
export const FEED_RESUME_CMD = '~'; // Resumes program execution after a feed hold
export const RESET_CMD = '\x18'; // Performs a reset of the FluidNC controller (same as Ctrl-X)

/**
 * Realtime commands: single characters FluidNC acts on as soon as they arrive, without an `ok`/`error`
 * reply. They are sent at once, outside the line queue, and complete on the HTTP response.
 */
export function isRealtimeCommand(cmd: string): boolean {
  return cmd.length == 1 && ("?!~\x18\x85".includes(cmd) || cmd.charCodeAt(0) >= 0x80);
}

/**
 * How long a line command may wait for its `ok`/`error` before the queue gives up on it and moves on.
 * Homing, probing and dwells only reply when they have finished.
 */
export function replyTimeoutMs(cmd: string): number {
  const c = cmd.trim().toUpperCase();
  return /^\$H|G38|G0?4\b/.test(c) ? 330_000 : 60_000;
}

const maxCommandCount = 20;

interface Cmd {
  cmd: string,
  allowed?: () => boolean;
  resolve: (value: void) => void;
  reject: (reason?: any) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Line commands: the head has been sent and waits for its reply, the rest wait their turn. */
let commandList: Cmd[] = [];
let pageId = ""
let commandObserver: ((cmd: string) => void) | undefined;

export function setCommandObserver(fn: ((cmd: string) => void) | undefined) {
  commandObserver = fn;
}

export function setPageId(id: string) {
  pageId = id
}

/**
 * Gives up on every queued line command: after a controller reset (FluidNC flushes its input and never
 * replies to them) or a disconnect. Their promises reject with `reason`.
 */
export function dropPendingCommands(reason: string) {
  const dropped = commandList;
  commandList = [];
  dropped.forEach(c => {
    clearTimeout(c.timer);
    c.reject(reason);
  });
}

function log(s: string) {
  // console.log(s)
}

export function sendCommandAndGetStatus(cmd: string, allowed?: () => boolean): Promise<void> {
  log("sendCommandAndGetStatus: " + cmd)
  return sendCommand(cmd, allowed)
      .then(_ => {
        if (cmd != GET_STATUS_CMD) {
          sendCommand(GET_STATUS_CMD).catch(() => {})  // a missed poll is harmless; the next report updates
        }
      });
}

export function sendCommand(cmd: string, allowed?: () => boolean): Promise<void> {
  console.log("CMD: " + cmd)
  log("sendCommand: " + cmd)
  if (isOffline()) {
    return Promise.reject("Disconnected");  // nothing is sent while the WebSocket is down ([R221])
  }
  if (commandObserver) {
    try {
      commandObserver(cmd);
    } catch {
      // Observer failures must never disrupt machine commands.
    }
  }
  if (cmd.startsWith("[ESP")) {
    throw new Error("Pass commands starting with [ESP to SendGetHttp().")
  }
  if (isRealtimeCommand(cmd)) {
    if (cmd == RESET_CMD) {
      dropPendingCommands("Reset");  // a reset flushes the controller's input: no replies will come
    }
    return sendHttpRequest("/command?commandText=" + encodeURIComponent(cmd)).then(() => undefined);
  }
  if (commandList.length >= maxCommandCount) {
    throw new Error(`Too many http requests, maximum ${maxCommandCount} allowed.`)
  }
  let promise = new Promise<void>((resolve, reject) => {
    log("In Promose")
    commandList.push({
      cmd: cmd, allowed,
      resolve: resolve,
      reject: reject
    });
  });
  log("After Promise")
  if (commandList.length == 1) {
    // this is the only command in the queue, run immediately
    log("Running immediately")
    processNextCommand();
  }
  return promise;
}

/**
 * Sends the head of the queue. A line command completes on its `ok`/`error` from the controller
 * (processCommandCompletion / processCommandError, called by socket.ts), not on the HTTP response:
 * FluidNC answers the HTTP request as soon as the line is queued, before running it.
 */
function processNextCommand() {
  log("processNextCommand: " + commandList.length)
  if (commandList.length == 0) {
    return; // nothing to do
  }
  let command = commandList[0];
  // Offline tool sync must still be safe when the command reaches the head of the queue ([R266]).
  if (command.allowed && !command.allowed()) {
    processCommandError('Tool synchronization interrupted.');
    return;
  }
  log("Sending Command: " + command.cmd)
  log("http: " + command.cmd)
  // without a page id the controller can't route the reply to our WebSocket, so the HTTP response has to do
  const replyOnHttp = pageId == "";
  command.timer = setTimeout(() => {
    if (commandList[0] === command) {
      processCommandError(`No reply to ${command.cmd}`);
    }
  }, replyTimeoutMs(command.cmd));
  sendHttpRequest("/command?commandText=" + encodeURIComponent(command.cmd))
      .then(_ => {
        if (replyOnHttp && commandList[0] === command) {
          processCommandCompletion(false)
        }
      })
      .catch(reason => {
        if (commandList[0] === command) {  // not already completed by its reply
          processCommandError(reason)
        }
      })
}

export const processCommandCompletion = (okReceived: boolean) => {
  let command = commandList.shift();
  if (command != undefined) {
    log("Command Success: " + command?.cmd + ", " + commandList.length)
    clearTimeout(command.timer);
    command?.resolve?.()
    processNextCommand();
  } else {
    // throw new Error(`Command succeeded (ok=${okReceived}), but there is no current command.`)
  }
}

export const processCommandError = (msg: string) => {
  let command = commandList.shift();
  if (command == undefined) {
    return;  // an error nobody is waiting for (e.g. after the queue was dropped)
  }
  log("Command Error: " + command.cmd + ", " + msg + ", " + commandList.length)
  clearTimeout(command.timer);
  command.reject(msg)
  processNextCommand();
}

export function sendHttpRequest(url: string): Promise<string> {
  return fetch(serverUrl(url))
      .then(response => {
        if (!response.ok) {
          throw Object.assign(new Error(`Response: ${JSON.stringify(response)}`), {status: response.status});
        }
        return response.text();
      })
}


let customServerUrl: string | undefined;

export function setServerUrl(url: string) {
  customServerUrl = url;
}

export function serverUrl(url: string = "") {
  if (url.startsWith("/command")) {
    url = url.indexOf("?") == -1 ? `${url}?` : `${url}&PAGEID=${pageId}`;
  }
  let server = (customServerUrl ?? (window as any).serverUrl ?? "").trim()
  server = server.endsWith("/") ? server.substring(0, server.length - 1) : server
  url = url.startsWith("/") ? url.substring(1) : url
  let separator = url != "" ? "/" : ""
  return server + separator + url;
}

export function writeFile(name: string, js: string): Promise<Response> {
  const blob = new Blob([js], {type: 'application/json'});
  const file = new File([blob], name);
  let form = new FormData();
  form.append('path', '/');
  form.append('myfile[]', file, name);
  return fetch(serverUrl("/files"), {method: 'POST', body: form})
      .then(response => {
        // FluidNC answers a failed upload with an error status (bug 41)
        if (!response.ok) {
          throw new Error(`Cannot write ${name}: ${response.status} ${response.statusText ?? ""}`.trim());
        }
        return response;
      })
}
