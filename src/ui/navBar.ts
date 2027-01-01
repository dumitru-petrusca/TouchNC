import {isProgramRunning, label, panel, unsafeWhileRunning} from './ui';
import {button, fullscreenButton, labelledButton, setButtonIcon} from './button';
import {
  css, cssClass, manualNavRowClass, navRowClass, programNavRowClass, toolsNavRowActionsClass, toolsNavRowClass,
} from './commonStyles';
import {LOCKED_WHILE_RUNNING, MenuItem} from './menu';
import {getSelectedTab} from './tabs';
import {TAB_TOOLS} from '../config/preferences';
import {StatusDialog} from '../dialog/statusdlg';
import {PinsDialog} from '../dialog/pinsdlg';
import {FlightLogDialog} from '../dialog/flightLogDlg';
import {ToolPickerDialog} from '../dialog/toolPickerDlg';
import {FSDialog} from '../fs/fsdialog';
import {FSType} from '../fs/fs';
import {currentState, homeAll, machine as machineType, MILL, motionBlockReason, refuseIfMotionBlocked, restart, runningOrHeld, unlock} from '../machine/machine';
import {openResonanceTest} from '../dialog/resonanceDlg';
import {IDLE_REASON} from '../machine/resonance';
import {
  currentModal,
  isMmMode,
  ModalType,
  spindleStartBlockReason,
  toggleCoolantState,
  toggleDisplayUnits,
  toggleDistanceMode,
  toggleSpindleState,
  toggleUnits
} from '../machine/modal';
import {canStopProgram, runButton, stopProgram} from './program';
import {openCalculator} from './numpad';
import {Icon} from './icons';
import {CONNECTING_STATE, paintState} from './stateColors';
import {isOffline} from '../http/connection';
import {State, toolTableChannel} from '../events/eventbus';
import {toolsLive} from './toolAccess';
import {followMachine, LastShown, setText} from './stateView';
import {openSimPanel, simPanelAvailable} from './simPanel';
import {computerSleepAvailable, computerSleepBlockReason, sleepComputer} from './computerSleep';

const PROGRAM_LOCKED_STATES = ['Run', 'Hold', 'Door0', 'Door1'];

function handleUnitsClick() {
  if (PROGRAM_LOCKED_STATES.includes(currentState.name) || document.body.classList.contains('programRunning')) {
    toggleDisplayUnits();
  } else {
    toggleUnits();
  }
}

/**
 * The shared sidebar menu follows the selected tab, including Tools' live-data gate. Rows are
 * grouped Machine / Files & tools / Diagnostics / System; `Home all` and `Restart FluidNC` keep the element
 * IDs `Homing` and `Restart` ([R370]).
 */
export function navMenuItems(): MenuItem[] {
  const available = () => getSelectedTab() === TAB_TOOLS ? toolsLive() : !isOffline();
  // why a row is greyed out, where we know it ([R371])
  const why = () => isOffline() ? 'Not connected to FluidNC' : !available() ? 'Waiting for live machine data' : undefined;
  const machine = 'Machine', files = 'Files & tools', diagnostics = 'Diagnostics', system = 'System';
  return [
    new MenuItem("Home all", homeAll, true, available, undefined,
        {id: 'Homing', icon: Icon.home, group: machine, whyDisabled: why}),
    new MenuItem("Stop program", stopProgram, false, () => available() && canStopProgram(), undefined,
        {icon: Icon.stop, group: machine, danger: true, whyDisabled: () => why() ?? 'No program running'}),
    new MenuItem("Files", () => new FSDialog(FSType.Local), true, available, undefined,
        {icon: Icon.folder, group: files, whyDisabled: why}),
    new MenuItem("Calculator", () => openCalculator(), false, undefined, undefined,
        {icon: Icon.calculator, group: files}),
    new MenuItem("Status", () => new StatusDialog(), false, available, undefined,
        {icon: Icon.info, group: diagnostics, whyDisabled: why}),
    new MenuItem("Pins", () => new PinsDialog(), false, available, undefined,
        {icon: Icon.pins, group: diagnostics, whyDisabled: why}),
    new MenuItem("Flight Log", () => new FlightLogDialog(), false, undefined, undefined,
        {icon: Icon.log, group: diagnostics}),
    // Mill only: the ear-based resonance test, enabled while Idle with motion allowed ([R383])
    new MenuItem("Resonance test", openResonanceTest, true,
        () => available() && currentState.name == 'Idle' && !motionBlockReason(),
        () => machineType == MILL,
        {icon: Icon.arrowRange, group: diagnostics,
          whyDisabled: () => why() ?? (isProgramRunning() ? LOCKED_WHILE_RUNNING : motionBlockReason() ?? IDLE_REASON)}),
    // only on the local simulator: its virtual machine panel ([R330], [C4])
    new MenuItem("Sim panel", openSimPanel, false, undefined, simPanelAvailable,
        {icon: Icon.prefs, group: diagnostics}),
    // Electron app only: suspends the computer, not while the machine moves ([R401])
    new MenuItem("Sleep computer", sleepComputer, false, () => !computerSleepBlockReason(), computerSleepAvailable,
        {icon: Icon.moon, group: system, whyDisabled: computerSleepBlockReason}),
    // always the last row ([R370])
    new MenuItem("Restart FluidNC", restart, true, available, undefined,
        {id: 'Restart', icon: Icon.restart, group: system, danger: true, whyDisabled: why}),
  ];
}

export interface NavBarOptions {
  /**
   * The machine state is a button: tapping it unlocks an alarm (the mill). Otherwise (the lathe)
   * it is a plain label.
   */
  stateUnlocksAlarm: boolean
  /**
   * Simplified Program-tab bar ([P1]): omits manual/MDI mode toggles (plane, distance, spindle) so
   * only active tool, units, state/feed/RPM, Coolant, Run and Fullscreen remain.
   */
  program?: boolean
  /**
   * Simplified Tools-tab bar ([P1]): active tool, units, optional inline DRO/jog strip
   * (`toolsContent`), and Fullscreen in a single row.
   */
  tools?: boolean
  /** Inline DRO/jog strip embedded in the Tools top bar between units and Fullscreen. */
  toolsContent?: HTMLElement
  /** Tools top-bar action buttons placed just left of Fullscreen (e.g. `Holders`, [R288]). */
  toolsActions?: HTMLElement[]
  /**
   * Omit the Run (`#btn-start`) button from the non-compact bar (Mill `Manual`, [P1]).
   * Mill `Manual` unlocks alarms via `#active-state` and runs conversational ops via `#conv-run`.
   */
  hideRun?: boolean
}

/**
 * The bar at the top of the Manual, Program and Tools tabs: the modal state (tool, units, distance
 * mode, spindle, coolant — or the simplified Program/Tools subset), the machine state, the run
 * button and full screen. There is no work offset selector: TouchNC uses only `G54` ([D18]). Each
 * tab has its own copy; each copy follows the machine itself (see stateView.ts).
 */
export function navBar(options: NavBarOptions): HTMLElement {
  const isTools = !!options.tools;
  const compact = !!options.program || isTools;
  const canSelectTool = options.stateUnlocksAlarm;  // Mill tabs have the 15-slot tool table ([R302])
  const available = () => !isTools || toolsLive();
  const toolSelectable = () => canSelectTool && available() && !isOffline() && currentState.name == 'Idle';
  const tool = canSelectTool
      ? button('tool', 'T0', 'Select active tool', () => {
        if (toolSelectable()) new ToolPickerDialog();
      })
      : label('tool', "T0");
  const units = button('units', 'mm', 'Switch between mm and Inch modes', () => {
    if (available()) handleUnitsClick();
  });
  const state = isTools
      ? null
      : options.stateUnlocksAlarm
          // not locked while running: it shows the state in colour; a tap only unlocks an alarm
          ? button('active-state', "Idle", "Machine state (tap to unlock an alarm)", _ => currentState.name == 'Alarm' && unlock())
          : label('active-state', "Idle");
  const distance = compact ? null : button('distance', "ABS", "Distance Mode", toggleDistanceMode);
  const spindle = compact ? null : labelledButton('spindle', Icon.spindleOff, 'Spindle', "Spindle", () => {
    // Spindle off (M5) is always allowed; never start it with E-Stop/Fault active or in alarm ([R30], [R360])
    if (!['M3', 'M4'].includes(currentModal.spindle) && refuseIfMotionBlocked()) return;
    toggleSpindleState();
  });
  const coolant = isTools ? null : labelledButton('coolant', Icon.coolantOff, 'Coolant', "Coolant", toggleCoolantState);

  const spindleIcon = new LastShown<Icon>();
  const coolantIcon = new LastShown<Icon>();
  const stateLook = new LastShown<string>();
  const running = new LastShown<boolean>();
  const render = () => {
    const modal = currentModal;
    const mm = isMmMode();
    const live = available();
    setText(tool, live ? 'T' + modal.tool : CONNECTING_TEXT);
    if (tool instanceof HTMLButtonElement) {
      const pickable = toolSelectable();
      if (tool.disabled == pickable) tool.disabled = !pickable;
    }
    if (isTools && units.disabled == live) units.disabled = !live;
    setText(units, mm ? 'mm' : 'in');
    if (distance) setText(distance, modal.distance == 'G90' ? 'ABS' : 'INC');
    if (spindle && spindleIcon.changed(spindleIcons.get(modal.spindle)!)) {
      setButtonIcon(spindle, spindleIcons.get(modal.spindle)!);
    }
    if (coolant && coolantIcon.changed(coolantIconOf(modal))) {
      setButtonIcon(coolant, coolantIconOf(modal));
    }

    if (state) {
      // offline: "Connecting…" in the disconnected colour instead of the last known state ([R220])
      const look = isOffline() ? CONNECTING_STATE : currentState.name;
      const text = isOffline() ? CONNECTING_TEXT : stateText(currentState, mm);
      if (stateLook.changed(`${look}|${text}`)) {
        state.textContent = text;
        paintState(state, look);
      }
    }

    // the modes can't change while a program runs (units switches display-only locally)
    const runLocked = runningOrHeld(currentState);
    if (running.changed(runLocked)) {
      if (distance) distance.disabled = runLocked;
    }
    if (spindle) {
      const spindleOn = ['M3', 'M4'].includes(modal.spindle);
      const probeBlock = !spindleOn ? spindleStartBlockReason(modal.tool) : undefined;
      const motionBlock = !spindleOn ? motionBlockReason() : undefined;
      spindle.disabled = runLocked || Boolean(probeBlock) || Boolean(motionBlock);
      spindle.title = motionBlock ?? probeBlock ?? 'Spindle';
      spindle.classList.toggle(spindleBlockedClass.name, Boolean(probeBlock));
    }
  };
  followMachine(render, 'nav-bar');
  if (isTools || !compact || canSelectTool) toolTableChannel.register(render, isTools ? 'tools-nav' : 'nav-bar-tools');

  const fs = fullscreenButton('fullscreen');
  if (isTools) {
    const actions = options.toolsActions ?? [];
    return panel('', actions.length ? toolsNavRowClass.plus(toolsNavRowActionsClass) : toolsNavRowClass, [
      tool,
      units,
      ...(options.toolsContent ? [options.toolsContent] : []),
      ...(actions.length ? [panel('', toolsActionsClass, actions)] : []),
      fs,
    ]);
  }
  if (compact) {
    return panel('', programNavRowClass, [
      tool,
      units,
      state!,
      coolant!,
      runButton(),
      fs,
    ]);
  }
  if (options.hideRun) {
    return panel('', manualNavRowClass, [
      tool,
      units,
      state!,
      unsafeWhileRunning(distance!),
      unsafeWhileRunning(spindle!),
      coolant!,
      fs,
    ]);
  }
  return panel('', navRowClass, [
    tool,
    units,
    state!,
    unsafeWhileRunning(distance!),
    unsafeWhileRunning(spindle!),
    coolant!,
    runButton(),
    fs,
  ]);
}

const toolsActionsClass = cssClass("toolsNavActions", css`
  display: flex;
  gap: 8px;
  align-items: center;
`)

/** The state button's text while the controller is not connected ([R220], [M3]). */
export const CONNECTING_TEXT = "Connecting\u2026";

const spindleBlockedClass = cssClass("spindleProbeBlocked", css`
  border: 1px solid var(--msg-error);
  color: var(--msg-error);
`)

const spindleIcons = new Map<string, Icon>([
  ['M3', Icon.spindleCw],
  ['M4', Icon.spindleCcw],
  ['M5', Icon.spindleOff],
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
