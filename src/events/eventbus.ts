import {FSFile} from '../fs/fs';
import {EventChannel} from './eventchannel';
import type {ModalType} from '../machine/modal';

// The application's events: every module publishes and subscribes through these channels (there is
// no other listener mechanism). Channels that carry no value are notifications: read the current
// value from its owner (e.g. currentState in machine.ts).

export let startupChannel = new EventChannel<void>()
export let tabSelectChannel = new EventChannel<TabSelectEvent>()
export let restartChannel = new EventChannel<void>()
export let resetChannel = new EventChannel<void>()
export let unitChannel = new EventChannel<UnitEvent>()
export let toolChannel = new EventChannel<void>()
export let positionChannel = new EventChannel<void>()
export let stateChannel = new EventChannel<void>()
export let progressChannel = new EventChannel<void>()
export let messageChannel = new EventChannel<void>()
export let machineSettingsChannel = new EventChannel<void>()
export let pinsChannel = new EventChannel<void>()
/** Every status report, after machine.ts has updated currentState: the state widgets render from it. */
export let statusReportChannel = new EventChannel<State>()
/** Every parser state ($G) report, after modal.ts has updated currentModal. */
export let modalChannel = new EventChannel<ModalType>()
/** The tool table, the measured tools or the current tool changed (tools.ts). */
export let toolTableChannel = new EventChannel<void>()
/** A program was loaded into, or cleared from, the Program tab's viewer (display.ts). */
export let programModelChannel = new EventChannel<void>()
/** The colour theme changed (theme.ts); the event is the theme name, 'Light' or 'Dark'. */
export let themeChannel = new EventChannel<string>()
/** The selected tab's primary (Run button) action changed while it stays selected (tabs.ts). */
export let primaryActionChannel = new EventChannel<void>()

export class AbstractEvent {
  toString(): string {
    const fields = Object.entries(this)
        .map(([key, value]) => `${key}: ${value}`)
        .join(", ");
    return `${(this.constructor.name)} { ${fields} }`;
  }
}

export class UnitEvent extends AbstractEvent {
  unit: string

  constructor(unit: string) {
    super();
    this.unit = unit;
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
