import type {Firmware} from '../dialog/connectdlg';
import {FEED_HOLD_CMD, FEED_RESUME_CMD, GET_PARSER_STATE_CMD, HOME_CMD, RESET_CMD, sendCommand, sendCommandAndGetStatus, sendHttpRequest, UNLOCK_CMD} from '../http/http';
import {Coordinate, pinsChannel, positionChannel, progressChannel, resetChannel, restartChannel, State, stateChannel, statusReportChannel} from '../events/eventbus';
import {getButtonValueAsString} from '../ui/button';
import {arraysEqual} from '../common/common';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {messages} from '../messages/messages';

export const LATHE = "LATHE"
export const MILL = "MILL"

export let axisNames = ['x', 'y', 'z', 'a', 'b', 'c'];
export let axisCount = 3;
export let machine = MILL;
export let machineBboxAsked = false;

/**
 * One axis's travel limits, from the controller's config ($/axes/<axis>/...). Unknown values are
 * Infinity until askMachineBbox()'s replies arrive.
 */
export class AxisLimits {
  maxTravel = Infinity
  homePos = Infinity
  /** 1: homes towards +, -1: towards - */
  homeDir = Infinity

  /** The machine-coordinate range the axis can reach, or undefined while not all values are known. */
  range(): { min: number, max: number } | undefined {
    if (![this.maxTravel, this.homePos, this.homeDir].every(isFinite)) {
      return undefined;
    }
    // homing to + puts the home position at the top of the travel
    const min = this.homeDir == 1 ? this.homePos - this.maxTravel : this.homePos;
    return {min, max: min + this.maxTravel};
  }
}

/** The machine's per-axis limits, by lower-case axis name. */
export const machineLimits: Record<string, AxisLimits> =
    Object.fromEntries(['x', 'y', 'z', 'a', 'b', 'c'].map(a => [a, new AxisLimits()]));
export let currentState: State = new State();

export function setMachineProperties(firmware: Firmware) {
  machine = firmware.machine
  axisCount = firmware.axes
  axisNames = axisNames.slice(0, axisCount)
}

export function getAxisPosition(axis: string): number {
  axis = axis.toLowerCase()
  for (let i = 0; i < axisNames.length; i++) {
    if (axisNames[i] == axis) {
      return currentState.wpos[i];
    }
  }
  throw "No such axis " + axis
}

export function getAxisMachinePosition(axis: string): number {
  axis = axis.toLowerCase()
  for (let i = 0; i < axisNames.length; i++) {
    if (axisNames[i] == axis) {
      return currentState.mpos[i];
    }
  }
  throw "No such axis " + axis
}

export const setAxisPosition = (axis: string, position: number) => {
  sendCommandAndGetStatus('G10 L20 P0 ' + axis + position);
}

export const gotoAxisPosition = (axis: string, position: number) => {
  // Always force G90 mode because synchronization of modal reports is unreliable
  // For controllers that permit it, specifying mode and move in one block is safer
  sendCommandAndGetStatus('G90 G0 ' + axis + position);
}

export function lockAxis(e: Event) {
  sendCommandAndGetStatus('$TL' + getButtonValueAsString(e));
}

export function restart() {
  new ConfirmDialog("Restart FluidNC", () => {
    restartChannel.sendEvent()
    sendHttpRequest("/command?plain=" + encodeURIComponent("[ESP444]RESTART"));
  });
}

let criticalAlarm = false;
let resetWaiters: (() => void)[] = [];
let unlockInFlight = false;

/** FluidNC entered State::Critical (E-Stop, hard/soft limit) and requires Ctrl-X before $X. */
export function markCriticalAlarm() {
  criticalAlarm = true;
}

/** FluidNC finished a soft reset (sent its Grbl banner after allChannels.flushRx()). */
export function onControllerReset() {
  criticalAlarm = false;
  const waiters = resetWaiters.splice(0);
  waiters.forEach(fn => fn());
}

function waitForReset(timeoutMs = 350): Promise<void> {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      const i = resetWaiters.indexOf(finish);
      if (i >= 0) {
        resetWaiters.splice(i, 1);
      }
      resolve();
    };
    resetWaiters.push(finish);
    const timer = setTimeout(finish, timeoutMs);
  });
}

function resetThenUnlock(): Promise<void> {
  const ready = waitForReset();
  resetChannel.sendEvent();
  return sendCommand(RESET_CMD)
    .then(() => ready)
    .then(() => sendCommandAndGetStatus(UNLOCK_CMD))
    .then(() => requestModes());
}

/**
 * Unlocks an alarm. Regular alarms (State::Alarm) clear with $X alone; critical alarms like
 * E-Stop, hard limits, and soft limits put FluidNC in State::Critical where $X is silently ignored
 * until a soft reset (Ctrl-X) transitions out of Critical first.
 */
export function unlock(): Promise<void> {
  if (currentState.pins.includes('E')) {
    messages.warning('E-Stop is still active. Release E-Stop before unlocking.');
    return Promise.resolve();
  }
  if (currentState.pins.includes('F')) {
    messages.warning('Fault pin is still active. Clear the fault before unlocking.');
    return Promise.resolve();
  }
  if (currentState.pins.includes('R')) {
    messages.warning('Reset pin is still active. Release Reset before unlocking.');
    return Promise.resolve();
  }
  if (unlockInFlight) {
    return Promise.resolve();
  }
  unlockInFlight = true;
  const done = () => { unlockInFlight = false; };

  const flow = criticalAlarm
    ? resetThenUnlock()
    // Try $X first so regular alarms unlock without resetting modal state; if still in Alarm after
    // status returns (e.g. reconnected while already in State::Critical), fall back to reset + $X.
    : sendCommandAndGetStatus(UNLOCK_CMD)
        .then(() => new Promise<void>(resolve => setTimeout(resolve, 300)))
        .then(() => currentState.name == 'Alarm' ? resetThenUnlock() : undefined);
  return flow.catch(() => {}).finally(done);
}

export const homeAll = () => sendCommandAndGetStatus(HOME_CMD);
export const requestModes = () => sendCommandAndGetStatus(GET_PARSER_STATE_CMD);

export const reset = () => {
  const ready = waitForReset();
  resetChannel.sendEvent();
  // To stop FluidNC you send a reset character, which causes some modes
  // be reset to their default values.  In particular, it sets G21 mode,
  // which affects the coordinate display and the jog distances.
  // Wait for FluidNC's post-reset banner (sent after flushRx) before asking for $G.
  sendCommand(RESET_CMD)
    .then(() => ready)
    .then(() => requestModes())
    .catch(() => {});
};

export const askMachineBbox = () => {
  if (machineBboxAsked) {
    return;
  }
  askAxis("$/axes/x/homing/mpos_mm");
  askAxis("$/axes/x/homing/positive_direction");
  askAxis("$/axes/x/max_travel_mm");

  askAxis("$/axes/y/homing/mpos_mm");
  askAxis("$/axes/y/homing/positive_direction");
  askAxis("$/axes/y/max_travel_mm");

  machineBboxAsked = true;
}

const askAxis = (name: string) => {
  sendHttpRequest("/command?plain=" + encodeURIComponent(name))
      .then(processSettingRead)
      .catch(reason => console.log("Error " + reason))
}

export function processSettingRead(result: string) {
  const [name, value] = result.split('=');
  if (!value) {
    return;
  }
  const m = name.match(/^\$\/axes\/([xyzabc])\/(max_travel_mm|homing\/mpos_mm|homing\/positive_direction)$/);
  const limits = m && machineLimits[m[1]];
  if (!limits) {
    return;
  }
  switch (m[2]) {
    case 'max_travel_mm':
      limits.maxTravel = parseFloat(value);
      return;
    case 'homing/mpos_mm':
      limits.homePos = parseFloat(value);
      return;
    case 'homing/positive_direction':
      limits.homeDir = value == "true" ? 1 : -1;
      return;
  }
}

export const pauseGCode = () => {
  sendCommand(FEED_HOLD_CMD); // '!'
};

export const resumeGCode = () => {
  sendCommand(FEED_RESUME_CMD); // '~'
};

export class Coordinate2 {
  x: number
  y: number

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}

export function wposToXYZ(state: State): Coordinate {
  return new Coordinate(state.wpos[0], state.wpos[1], state.wpos[2])
}

export const processMachineState = (response: string) => {
  const state: State = structuredClone(currentState)
  state.pins = "";  // FluidNC omits |Pn: when no input pins are active
  let mpos: number[] | undefined;
  let wpos: number[] | undefined;
  let sawOverrides = false, sawAccessories = false;
  // The report is already trimmed: strip only the enclosing '<' and '>'.
  response.substring(1, response.length - 1).split('|').forEach(field => {
    const [tag, value] = field.split(':');
    if (tag === "Door") {
      state.name = "Door" + value;
      state.message = field;
    } else if (tag === "Hold") {
      state.name = tag;
      state.message = field;
    } else if (tag === "Run" || tag === "Jog" || tag === "Home") {
      state.name = tag;
    } else if (tag === "Idle" || tag === "Alarm" || tag === "Check" || tag === "Sleep") {
      state.name = tag;
    } else if (tag === "Ln") {
      state.lineNumber = parseInt(value);
    } else if (tag === "MPos") {
      mpos = value.split(',').map((v) => parseFloat(v));
    } else if (tag === "WPos") {
      wpos = value.split(',').map((v) => parseFloat(v));
    } else if (tag === "WCO") {
      state.wco = value.split(',').map((v) => parseFloat(v));
    } else if (tag === "FS") {
      const fsRates = value.split(',');
      state.feedRate = parseFloat(fsRates[0]);
      state.spindleSpeed = parseInt(fsRates[1]);
    } else if (tag === "Ov") {
      sawOverrides = true;
      handleOverrides(value, state);
    } else if (tag === "A") {
      sawAccessories = true;
      handleArray(value, state);
    } else if (tag === "SD") {
      handleSD(value, state);
    } else if (tag === "Pn") {
      state.pins = value;
    } else if (tag === "MPG") {
      state.mpgs = parseInt(value);
    } else if (tag === "RPM") {
      state.lathe_rpm = parseFloat(value);
    }
  });
  // FluidNC reports A: together with Ov:, and leaves A: out when the spindle and all coolant are off.
  if (sawOverrides && !sawAccessories) {
    handleArray('', state);
  }
  // Derive work/machine positions after all fields (including WCO in the same report) are parsed.
  if (mpos) {
    state.mpos = mpos;
    state.wpos = mpos.map((v, index) => v - (state.wco[index] ?? 0));
  } else if (wpos) {
    state.wpos = wpos;
    state.mpos = wpos.map((v, index) => v + (state.wco[index] ?? 0));
  }
  updateState(state);
}

/**
 * Makes `state` the current state and publishes it: statusReportChannel with every report (the
 * state widgets render from it), the other channels only when their part changed.
 */
function updateState(state: State) {
  const positionEvent = !arraysEqual(state.wpos, currentState.wpos);
  const stateEvent = state.name != currentState.name;
  const progressEvent = state.sdPercent != currentState.sdPercent;
  const pinsEvent = state.pins != currentState.pins;

  if (state.name != 'Alarm') {
    criticalAlarm = false;
  }

  currentState = state;

  statusReportChannel.sendEvent(state);
  if (positionEvent) {
    positionChannel.sendEvent()
  }
  if (stateEvent) {
    stateChannel.sendEvent()
  }
  if (progressEvent) {
    progressChannel.sendEvent()
  }
  if (pinsEvent) {
    pinsChannel.sendEvent()
  }
}

function handleArray(array: string, state: State) {
  // A: lists everything that is on: anything not listed is off
  state.spindleDirection = 'M5';
  state.flood = false;
  state.mist = false;
  Array.from(array).forEach(v => {
    switch (v) {
      case 'S':
        state.spindleDirection = 'M3';
        break;
      case 'C':
        state.spindleDirection = 'M4';
        break;
      case 'F':
        state.flood = true;
        break;
      case 'M':
        state.mist = true;
        break;
    }
  });
}

function handleOverrides(overrides: string, state: State) {
  const ovRates = overrides.split(',');
  state.ovr.feed = parseInt(ovRates[0])
  state.ovr.rapid = parseInt(ovRates[1])
  state.ovr.spindle = parseInt(ovRates[2])
}

function handleSD(value: string, state: State) {
  const sdInfo = value.split(',');
  state.sdPercent = parseFloat(sdInfo[0]);
  state.sdName = sdInfo[1];
  if (state.name == "Idle") {
    state.name = "Run";
  }
}

/** A program is running or paused (feed hold): the controls that would interfere are disabled. */
export function runningOrHeld(state: State): boolean {
  return state.name == 'Run' || state.name == 'Hold';
}
