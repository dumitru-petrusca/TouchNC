import type {FSFile} from '../fs/fs';
import {EventChannel} from './eventchannel';
import {arraysEqual} from '../common/common';
import type {ModalType} from '../machine/modal';

// The application's events: every module publishes and subscribes through these channels (there is
// no other listener mechanism). Channels that carry no value are notifications: read the current
// value from its owner (e.g. currentState in machine.ts).
//
// One channel per fact: the machine's state and its parser state each have a single channel, sent
// with every report. The event carries the previous report too, so a listener that cares only about
// a change of one part (position, state name, units, ...) checks it, e.g. `e.positionChanged()`.

export let startupChannel = new EventChannel<void>()
export let tabSelectChannel = new EventChannel<TabSelectEvent>()
export let restartChannel = new EventChannel<void>()
export let resetChannel = new EventChannel<void>()
export let messageChannel = new EventChannel<void>()
export let machineSettingsChannel = new EventChannel<void>()
/** Client preferences (`touchnc.json`) were loaded or updated (preferences.ts). */
export let preferencesChannel = new EventChannel<void>()
/** Every status report, after machine.ts has updated currentState: the state widgets render from it. */
export let statusReportChannel = new EventChannel<StatusReportEvent>()
/** Every parser state ($G) report, after modal.ts has updated currentModal. */
export let modalChannel = new EventChannel<ModalEvent>()
/** The tool table, the measured tools or the current tool changed (tools.ts). */
export let toolTableChannel = new EventChannel<void>()
/** The machine cutting profile (materials & reference cuts) changed (machineProfile.ts). */
export let machineProfileChannel = new EventChannel<void>()
/** The workholding fixture library changed (cam/fixtureLibrary.ts, [R308]). */
export let fixtureLibraryChannel = new EventChannel<void>()
/** A program was loaded into, or cleared from, the Program tab's viewer (display.ts). */
export let programModelChannel = new EventChannel<void>()
/** The colour theme changed (theme.ts); the event is the theme name, 'Light' or 'Dark'. */
export let themeChannel = new EventChannel<string>()
/** The selected tab's primary (Run button) action changed while it stays selected (tabs.ts). */
export let primaryActionChannel = new EventChannel<void>()
/** The WebSocket to the controller opened (true) or was lost (false) (http/connection.ts). */
export let connectionChannel = new EventChannel<boolean>()

export class AbstractEvent {
  toString(): string {
    const fields = Object.entries(this)
        .map(([key, value]) => `${key}: ${value}`)
        .join(", ");
    return `${(this.constructor.name)} { ${fields} }`;
  }
}

/** A status report: `state` is the new currentState, `previous` the state it replaced. */
export class StatusReportEvent extends AbstractEvent {
  readonly state: State
  readonly previous: State

  constructor(state: State, previous: State) {
    super();
    this.state = state;
    this.previous = previous;
  }

  /** The work position moved (the tool moved, or the work offset changed). */
  positionChanged(): boolean {
    return !arraysEqual(this.state.wpos, this.previous.wpos);
  }

  /** The state name (Idle, Run, Hold, Alarm, ...) changed. */
  nameChanged(): boolean {
    return this.state.name != this.previous.name;
  }

  /** The SD job's progress changed. */
  progressChanged(): boolean {
    return this.state.sdPercent != this.previous.sdPercent;
  }

  /** The triggered input pins changed. */
  pinsChanged(): boolean {
    return this.state.pins != this.previous.pins;
  }
}

/** A parser state ($G) report: `modal` is the new currentModal, `previous` the one it replaced. */
export class ModalEvent extends AbstractEvent {
  readonly modal: ModalType
  readonly previous: ModalType

  constructor(modal: ModalType, previous: ModalType) {
    super();
    this.modal = modal;
    this.previous = previous;
  }

  /** The units (G20/G21) changed: values shown in the current units must be redrawn. */
  unitsChanged(): boolean {
    return this.modal.units != this.previous.units;
  }

  /** The current tool changed. */
  toolChanged(): boolean {
    return this.modal.tool != this.previous.tool;
  }
}

export class TabSelectEvent extends AbstractEvent {
  tabId: string
  content: HTMLElement;

  constructor(tabId: string, content: HTMLElement) {
    super();
    this.tabId = tabId;
    this.content = content;
  }
}

export class Overrides {
  feed = 0
  rapid = 0
  spindle = 0
}

export class State {
  name = ""
  message = ""
  wco: number[] = [0, 0, 0]
  mpos: number[] = [0, 0, 0]
  wpos: number[] = [0, 0, 0]
  feedRate = 0
  spindleSpeed = 0
  spindleDirection = ""
  ovr = new Overrides
  lineNumber = 0
  flood = false
  mist = false
  pins = ""
  mpgs = 0
  lathe_rpm = 0
  sdName = ""
  sdPercent = 0
}

export class Coordinate {
  x: number
  y: number
  z: number

  constructor(x: number, y: number, z: number) {
    this.x = x;
    this.y = y;
    this.z = z;
  }

  copy(): Coordinate {
    return new Coordinate(this.x, this.y, this.z)
  }
}

export class GCodeFile {
  path: string
  size: number
  content: string

  constructor(file: FSFile) {
    this.path = file.path
    this.size = file.size
    this.content = ""
  }

  canDisplay() {
    return this.size < 1000000;
  }
}
