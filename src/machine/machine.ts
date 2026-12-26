import {isOffline} from '../http/connection';
import type {MachineIdentity} from '../http/firmware';
import {FEED_HOLD_CMD, FEED_RESUME_CMD, GET_PARSER_STATE_CMD, HOME_CMD, RESET_CMD, sendCommand, sendCommandAndGetStatus, sendHttpRequest, UNLOCK_CMD} from '../http/http';
import {Coordinate, resetChannel, restartChannel, State, StatusReportEvent, statusReportChannel} from '../events/eventbus';
import {getButtonValueAsString} from '../ui/button';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {AlertDialog} from '../dialog/alertdlg';
import {messages} from '../messages/messages';
import {currentModal} from './modal';
import {WORK_OFFSET} from './workOffset';
import {zZeroToolCheck} from './tools';

import {LATHE, MILL} from './machineType';
export {LATHE, MILL};

const ALL_AXES = ['x', 'y', 'z', 'a', 'b', 'c'];
export let axisNames = [...ALL_AXES];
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

/** The machine type and axis count: the cached ones at startup, then the controller's ([R2]). */
export function setMachineProperties(identity: MachineIdentity) {
  machine = identity.machine
  axisCount = identity.axes
  axisNames = ALL_AXES.slice(0, axisCount)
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

export interface WorkZZeroOptions {
  /** Allow setting Z with a non-reference tool (used by tool-length measurement on the Tools page, [R63]/[R64]). */
  allowNonReference?: boolean;
}

export interface WorkZZeroCheck {
  block?: string;
  tloCommand?: string;
}

export type WorkZZeroHook = (opts?: WorkZZeroOptions) => WorkZZeroCheck | undefined;

let workZZeroHook: WorkZZeroHook | undefined;

/**
 * Registers a custom Mill Z-zeroing hook (defaults to `zZeroToolCheck` from `tools.ts`, [R272],
 * [R300]). Passing `undefined` restores the default check.
 */
export function setWorkZZeroHook(hook: WorkZZeroHook | undefined) {
  workZZeroHook = hook;
}

/**
 * Sets the work coordinates of the current position in `G54`, the only work offset TouchNC uses
 * ([R272], [D18]): `G10 L20 P1 <words>` (e.g. `X0 Y-10.01`), preceded by `G54` when the controller's
 * active offset (from `$G`) is another one, so the DRO, the zero and CAM programs all use `G54`.
 * On a Mill, when `<words>` sets Z, enforces reference-tool-only work-Z zeroing ([M75], [R300])
 * and syncs `G43.1` first.
 */
export function setWorkPosition(words: string, opts?: WorkZZeroOptions): Promise<void> {
  let tloCommand: string | undefined;
  if (machine == MILL && /(?:^|\s)Z/i.test(words)) {
    const check = workZZeroHook
        ? workZZeroHook(opts)
        : (typeof zZeroToolCheck == 'function' ? zZeroToolCheck(currentModal.tool, opts) : undefined);
    if (check?.block) {
      const reason = check.block;
      messages.error(reason);
      // Defer past any synchronous closeModal() in the caller (e.g. DRO Numpad Zero/1/2/Set) so it does not close this alert.
      Promise.resolve().then(() => new AlertDialog('Cannot zero Z', reason));
      return Promise.reject(reason);
    }
    tloCommand = check?.tloCommand;
  }
  if (currentModal.wcs != WORK_OFFSET) {
    sendCommandAndGetStatus(WORK_OFFSET).catch(() => {});  // an error is logged by the socket
  }
  if (tloCommand) {
    sendCommandAndGetStatus(tloCommand).catch(() => {});
  }
  return sendCommandAndGetStatus(`G10 L20 P1 ${words}`);
}

export const setAxisPosition = (axis: string, position: number, opts?: WorkZZeroOptions) => {
  setWorkPosition(axis + position, opts).catch(() => {});
}

/** [M91] Why motion is refused while a safety input is active or the machine is in alarm ([R360]). */
export const ESTOP_BLOCK_REASON = 'E-Stop is active. Release E-Stop, then reset and unlock.';
export const FAULT_BLOCK_REASON = 'Fault input is active. Clear the fault, then reset and unlock.';
export const ALARM_BLOCK_REASON = 'Machine is in alarm. Unlock first.';

export interface MotionBlockOptions {
  /** Homing is how an alarm is cleared: allow it in `Alarm`, block only on the E-Stop/Fault inputs. */
  allowAlarm?: boolean;
}

/**
 * The reason a command that moves the machine or spins the spindle must be refused ([R360]):
 * the E-Stop (`Pn:E`) or Fault (`Pn:F`) input is active, or the machine is in `Alarm`. FluidNC's
 * E-Stop is edge-triggered, so a reset with the E-Stop still latched leaves the controller `Idle`
 * without its alarm lock: only the pin shows it. Undefined when motion is allowed.
 */
export function motionBlockReason(opts: MotionBlockOptions = {}, state: State = currentState): string | undefined {
  const pins = state.pins ?? '';
  if (pins.includes('E')) return ESTOP_BLOCK_REASON;
  if (pins.includes('F')) return FAULT_BLOCK_REASON;
  if (state.name == 'Alarm' && !opts.allowAlarm) return ALARM_BLOCK_REASON;
  return undefined;
}

/**
 * Refuses a motion or spindle command while [motionBlockReason] gives a reason: logs it as an error
 * and shows it in an alert ([M91], [R360]). Returns true when refused (send nothing).
 */
export function refuseIfMotionBlocked(opts: MotionBlockOptions = {}): boolean {
  const reason = motionBlockReason(opts);
  if (!reason) return false;
  messages.error(reason);
  // Defer past any synchronous closeModal() in the caller (e.g. DRO Numpad Go) so it does not close this alert.
  Promise.resolve().then(() => new AlertDialog('Machine not ready', reason));
  return true;
}

/**
 * Whether an MDI line moves the machine or starts the spindle ([R35], [R360]): a motion command
 * (`G0`–`G3`, `G28`/`G30`, probing, canned cycles…) or axis words outside the non-motion `G10`,
 * `G92` and `G43.1`, or `M3`/`M4`. `$` commands and `[ESP…]` lines never do.
 */
export function gcodeMovesOrSpins(line: string): boolean {
  const code = line.replace(/\(.*?\)/g, ' ').replace(/;.*$/, '').toUpperCase().trim();
  if (!code || code.startsWith('$') || code.startsWith('[')) return false;
  if (/(?<![A-Z])M0*[34](?![\d.])/.test(code)) return true;
  if (/(?<![A-Z])G0*(?:28|30)(?![\d.])/.test(code)) return true;
  if (/(?<![A-Z])G38\.\d/.test(code)) return true;
  const hasAxisWord = /(?<![A-Z])[XYZABC]\s*[-+]?[\d.]/.test(code);
  return hasAxisWord && !/(?<![A-Z])G(?:10|92|43\.1)(?![\d])/.test(code);
}

export const gotoAxisPosition = (axis: string, position: number) => {
  if (refuseIfMotionBlocked()) return;
  // Always force G90 mode because synchronization of modal reports is unreliable
  // For controllers that permit it, specifying mode and move in one block is safer
  sendCommandAndGetStatus('G90 G0 ' + axis + position);
}

export function lockAxis(e: Event) {
  sendCommandAndGetStatus('$TL' + getButtonValueAsString(e));
}

export function restart() {
  if (isOffline()) return;
  new ConfirmDialog("Restart FluidNC", () => {
    if (isOffline()) return;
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

/** Homes all axes; refused while E-Stop/Fault is active, allowed in `Alarm` ([R28], [R360]). */
export const homeAll = (): Promise<void> => {
  if (refuseIfMotionBlocked({allowAlarm: true})) return Promise.resolve();
  return sendCommandAndGetStatus(HOME_CMD);
};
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
  state.sdName = "";  // FluidNC omits |SD: when no SD job is running
  state.sdPercent = 0;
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
 * Makes `state` the current state and publishes it on statusReportChannel, with every report (the
 * state widgets render from it). The event carries the previous state, so listeners that care only
 * about a change (position, state name, progress, pins) check it.
 */
function updateState(state: State) {
  if (state.name != 'Alarm') {
    criticalAlarm = false;
  }

  const previous = currentState;
  currentState = state;

  statusReportChannel.sendEvent(new StatusReportEvent(state, previous));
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
