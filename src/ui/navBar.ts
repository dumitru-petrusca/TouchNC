import {label, panel, toggleFullscreen, unsafeWhileRunning} from './ui';
import {btnIcon, button, labelledButton, setButtonIcon} from './button';
import {navRowClass} from './commonStyles';
import {createMenu, MenuItem} from './menu';
import {StatusDialog} from '../dialog/statusdlg';
import {PinsDialog} from '../dialog/pinsdlg';
import {FSDialog} from '../fs/fsdialog';
import {FSType} from '../fs/fs';
import {currentState, homeAll, restart, runningOrHeld, unlock} from '../machine/machine';
import {
  currentModal,
  ModalType,
  toggleCoolantState,
  toggleCoordinateSystem,
  toggleDistanceMode,
  toggleSpindleState,
  toggleUnits
} from '../machine/modal';
import {canStopProgram, runButton, stopProgram} from './program';
import {openCalculator} from './numpad';
import {Icon} from './icons';
import {paintState} from './stateColors';
import {State} from '../events/eventbus';
import {followMachine, LastShown, setText} from './stateView';

export interface NavBarOptions {
  /**
   * The machine state is a button: tapping it unlocks an alarm (the mill). Otherwise (the lathe)
   * it is a plain label.
   */
  stateUnlocksAlarm: boolean
}

/**
 * The bar at the top of the Manual, Program and Tools tabs: the menu, the modal state (tool, plane,
 * units, coordinate system, distance mode, spindle, coolant), the machine state, the run button and
 * full screen. Each tab has its own copy; each copy follows the machine itself (see stateView.ts).
 */
export function navBar(options: NavBarOptions): HTMLElement {
  const tool = label('tool', "T0");
  const plane = label('plane', "XY");
  const units = button('units', 'mm', 'Switch between mm and Inch modes', toggleUnits);
  const wcs = button('wpos-label', 'WPos', "Coordinate System", toggleCoordinateSystem);
  const state = options.stateUnlocksAlarm
      // not locked while running: it shows the state in colour; a tap only unlocks an alarm
      ? button('active-state', "Idle", "Machine state (tap to unlock an alarm)", _ => currentState.name == 'Alarm' && unlock())
      : label('active-state', "Idle");
  const distance = button('distance', "ABS", "Distance Mode", toggleDistanceMode);
  const spindle = labelledButton('spindle', Icon.spindleOff, 'Spindle', "Spindle", toggleSpindleState);
  const coolant = labelledButton('coolant', Icon.coolantOff, 'Coolant', "Coolant", toggleCoolantState);

  const spindleIcon = new LastShown<Icon>();
  const coolantIcon = new LastShown<Icon>();
  const stateLook = new LastShown<string>();
  const running = new LastShown<boolean>();
  followMachine(() => {
    const modal = currentModal;
    setText(tool, 'T' + modal.tool);
    setText(plane, planeNames.get(modal.plane) || '');
    setText(units, modal.units == 'G21' ? 'mm' : 'in');
    setText(wcs, modal.wcs);
    setText(distance, modal.distance == 'G90' ? 'ABS' : 'INC');
    if (spindleIcon.changed(spindleIcons.get(modal.spindle)!)) {
      setButtonIcon(spindle, spindleIcons.get(modal.spindle)!);
    }
    if (coolantIcon.changed(coolantIconOf(modal))) {
      setButtonIcon(coolant, coolantIconOf(modal));
    }

    const text = stateText(currentState, modal.units == 'G21');
    if (stateLook.changed(`${currentState.name}|${text}`)) {
      state.textContent = text;
      paintState(state, currentState.name);
    }

    // the modes can't change while a program runs
    if (running.changed(runningOrHeld(currentState))) {
      for (const b of [units, wcs, distance, spindle]) {
        b.disabled = runningOrHeld(currentState);
      }
    }
  }, 'nav-bar');

  return panel('', navRowClass, [
    createMenu('dropdown', "Menu", "left", [
      new MenuItem("Stop program", stopProgram, false, canStopProgram),
      new MenuItem("Calculator", () => openCalculator()),
      new MenuItem("Status", () => new StatusDialog()),
      new MenuItem("Pins", () => new PinsDialog()),
      new MenuItem("Files", () => new FSDialog(FSType.Local), true),
      new MenuItem("Homing", homeAll, true),
      new MenuItem("Restart", restart, true),
    ]),
    tool,
    plane,
    unsafeWhileRunning(units),
    unsafeWhileRunning(wcs),
    state,
    unsafeWhileRunning(distance),
    unsafeWhileRunning(spindle),
    coolant,
    runButton(),
    button('fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen),
  ]);
}

const spindleIcons = new Map<string, Icon>([
  ['M3', Icon.spindleCw],
  ['M4', Icon.spindleCcw],
  ['M5', Icon.spindleOff],
])

const planeNames = new Map<string, string>([
  ['G17', 'XY'],
  ['G18', 'XZ'],
  ['G19', 'YZ'],
])

function coolantIconOf(modal: ModalType): Icon {
  return modal.mist == 'M7' || modal.flood == 'M8' ? Icon.coolantOn : Icon.coolantOff;
}

/**
 * The machine state as shown in the nav bar: Idle is "Manual"; while running, the feed rate,
 * spindle speed and direction ("1200 mm/min 12000 CW"); otherwise the state's name.
 */
export function stateText(state: State, mm: boolean): string {
  if (state.name == "Idle") {
    return "Manual";
  }
  if (state.name == 'Run') {
    const rateNumber = mm ? Number(state.feedRate).toFixed(0) : Number(state.feedRate / 25.4).toFixed(2);
    const rateText = rateNumber + (mm ? ' mm/min' : ' in/min');
    return rateText + " " + state.spindleSpeed + " " + spindleDirText(state);
  }
  return state.name;
}

function spindleDirText(state: State) {
  switch (state.spindleDirection) {
    case 'M3':
      return 'CW';
    case 'M4':
      return 'CCW';
    case 'M5':
      return 'Off';
  }
}
