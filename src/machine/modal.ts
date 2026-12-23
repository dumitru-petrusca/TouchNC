import {GET_PARSER_STATE_CMD, sendCommand, sendCommandAndGetStatus} from '../http/http';
import {ModalEvent, modalChannel} from '../events/eventbus';
import {messages} from '../messages/messages';

const MM = 'G21';
const INCH = 'G20';

export class ModalType {
  tool = 0
  feedRate = 0
  spindleSpeed = 0

  motion: '' | 'G80' | 'G0' | 'G1' | 'G2' | 'G3' | 'G38.1' | 'G38.2' | 'G38.3' | 'G38.4' = ''
  wcs: 'G54' | 'G55' | 'G56' | 'G57' | 'G58' | 'G59' = 'G54'
  plane: 'G17' | 'G18' | 'G19' = 'G17'
  units: 'G20' | 'G21' = MM
  distance: 'G90' | 'G91' = 'G90'
  feed: '' | 'G93' | 'G94' = ''
  program: '' | 'M0' | 'M1' | 'M2' | 'M30' = ''
  spindle: 'M3' | 'M4' | 'M5' = 'M5'
  mist: 'M7' | 'M9' = 'M9'
  flood: 'M8' | 'M9' = 'M9'
  parking: '' | 'M56' = ''
}

const modalModes = [
  {
    name: 'motion',
    values: ['G80', 'G0', 'G1', 'G2', 'G3', 'G38.1', 'G38.2', 'G38.3', 'G38.4']
  },
  {name: 'wcs', values: ['G54', 'G55', 'G56', 'G57', 'G58', 'G59']},
  {name: 'plane', values: ['G17', 'G18', 'G19']},
  {name: 'units', values: [INCH, MM]},
  {name: 'distance', values: ['G90', 'G91']},
  {name: 'feed', values: ['G93', 'G94']},
  {name: 'program', values: ['M0', 'M1', 'M2', 'M30']},
  {name: 'spindle', values: ['M3', 'M4', 'M5']},
  {name: 'mist', values: ['M7']},  // Also M9, handled separately
  {name: 'flood', values: ['M8']}, // Also M9, handled separately
  {name: 'parking', values: ['M56']}
];

export let currentModal = new ModalType()

/**
 * UI-only display units override toggled while a program is running/held ([R20], [R43]):
 * lets the operator read the DRO and feed rate in mm or inches without ever sending G20/G21
 * to FluidNC mid-program. Cleared automatically when leaving {ProgramLocked}.
 */
let displayUnitsOverride: 'G20' | 'G21' | null = null;

function emitDisplayUnitsChange(prevUnits: 'G20' | 'G21', nextUnits: 'G20' | 'G21') {
  const prev = structuredClone(currentModal);
  prev.units = prevUnits;
  const next = structuredClone(currentModal);
  next.units = nextUnits;
  modalChannel.sendEvent(new ModalEvent(next, prev));
}

export const processModal = (msg: string) => {
  let modal = structuredClone(currentModal)
  modal.parking = '';  // Otherwise there is no way to turn it off
  modal.program = '';  // Otherwise there is no way to turn it off
  msg.replace('[GC:', '').replace(']', '').split(' ').forEach((mode) => {
    if (mode == 'M9') {
      modal.flood = mode;
      modal.mist = mode;
    } else if (mode.charAt(0) === 'T') {
      modal.tool = Number(mode.substring(1));
    } else if (mode.charAt(0) === 'F') {
      modal.feedRate = Number(mode.substring(1));
    } else if (mode.charAt(0) === 'S') {
      modal.spindleSpeed = Number(mode.substring(1));
    } else {
      modalModes.forEach((modalMode) => {
        if (modalMode.values.find(v => v == mode) != undefined) {
          (modal as any)[modalMode.name] = mode;
        }
      });
    }
  });

  const previous = currentModal
  currentModal = modal;
  // the nav bar widgets render from it; listeners that care about a unit or tool change check the event
  modalChannel.sendEvent(new ModalEvent(currentModal, previous));
}

export const displayUnits = (): 'G20' | 'G21' => displayUnitsOverride ?? currentModal.units;
export const isInchMode = () => displayUnits() == INCH;
export const isMmMode = () => displayUnits() == MM;
export const currentToMm = (x: number): number => isInchMode() ? x * 25.4 : x;
export const mmToCurrent = (x: number): number => isInchMode() ? x / 25.4 : x;
export const mmToDisplay = (x: number): string => mmToCurrent(x).toFixed(isInchMode() ? 3 : 2);

/** Toggles display units locally without sending any command to FluidNC (safe during a run). */
export const toggleDisplayUnits = () => {
  const prev = displayUnits();
  const next = prev == MM ? INCH : MM;
  displayUnitsOverride = next == currentModal.units ? null : next;
  emitDisplayUnitsChange(prev, next);
};

/**
 * Clears any UI-only display units override, syncing back to the controller's modal units. Called by
 * `initProgram`'s status listener when the machine leaves {ProgramLocked} ([R20]).
 */
export const clearDisplayUnitsOverride = () => {
  if (displayUnitsOverride == null) {
    return;
  }
  const prev = displayUnitsOverride;
  displayUnitsOverride = null;
  if (prev != currentModal.units) {
    emitDisplayUnitsChange(prev, currentModal.units);
  }
};

export const toggleUnits = () => {
  displayUnitsOverride = null;
  sendCommandAndGetStatus(currentModal.units == MM ? INCH : MM);
  // The button label will be fixed by the response to $G
  sendCommand(GET_PARSER_STATE_CMD);
}

export function toggleDistanceMode() {
  sendCommand(currentModal.distance == "G90" ? 'G91' : 'G90')
}

export type SpindleSafetyCheck = (toolNumber: number) => string | undefined;

let spindleSafetyCheck: SpindleSafetyCheck | undefined;

/** Registers a safety interlock that blocks starting the spindle for the active tool (e.g. touch probe, [I10]). */
export function setSpindleSafetyCheck(check: SpindleSafetyCheck | undefined) {
  spindleSafetyCheck = check;
}

/** Returns an error reason if starting the spindle is blocked for `toolNumber` (default: active modal tool). */
export function spindleStartBlockReason(toolNumber = currentModal.tool): string | undefined {
  return spindleSafetyCheck?.(toolNumber);
}

export function toggleSpindleState() {
  if (['M3', 'M4'].includes(currentModal.spindle)) {
    sendCommand('M5');
    return;
  }
  const blocked = spindleStartBlockReason(currentModal.tool);
  if (blocked) {
    messages.error(blocked);
    return;
  }
  sendCommand('M3');
}

export function toggleCoolantState() {
  sendCommand(currentModal.mist == 'M7' || currentModal.flood == 'M8' ? 'M9' : 'M7')
}
