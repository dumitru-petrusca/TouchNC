import {encodePath, FS, FSFile, FSType} from '../fs/fs';
import {GCodeFile, primaryActionChannel, statusReportChannel, tabSelectChannel} from '../events/eventbus';
import {PrimaryAction, selectedPrimaryAction} from './tabs';
import {label, panel, setProgramRunning, unsafeWhileRunning} from './ui';
import {display} from '../toolpath/display';
import type {StockBox} from '../toolpath/stockBox';
import {jobBar} from '../toolpath/jobBar';
import {currentState, motionBlockReason, pauseGCode, refuseIfMotionBlocked, requestModes, resumeGCode, reset, runningOrHeld, unlock, wposToXYZ} from '../machine/machine';
import {CANCEL_JOG_CMD, GET_GCODE_PARAMS_CMD, sendCommand, sendCommandAndGetStatus, serverUrl} from '../http/http';
import {btnIcon, button} from './button';
import {stateColors} from './stateColors';
import {EventHandler} from '../common/common';
import {Icon, svgIcon} from './icons';
import {FSDialog} from '../fs/fsdialog';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {AlertDialog} from '../dialog/alertdlg';
import {
  formatSignedOffset, isProbeTool, mismatchedProgramTools, programProbeSpindleBlockReason, unmeasuredProgramTools,
} from '../machine/tools';
import {clearWorkZeroProbed, missingProbedWorkZeroAxes} from '../machine/workZeroProbe';
import {flightRecorder, setFlightProgramSource} from '../machine/flightRecorder';
import {messages} from '../messages/messages';
import {css, cssClass, floatingButtonClass} from './commonStyles';
import {setJoggingAllowed} from '../machine/jogPanel';
import {followMachine, LastShown} from './stateView';
import {clearDisplayUnitsOverride, currentModal} from '../machine/modal';

const PROGRAM_LOCKED_STATES = ['Run', 'Hold', 'Door0', 'Door1'];

let gCodeFile: GCodeFile | undefined = undefined;
let needsSdUpload = false;
let uploadingToSd = false;
let loadToken = 0;
let fileNameEl: HTMLElement | undefined = undefined;
/** The run buttons: one in each tab's nav bar. */
const runButtons: HTMLButtonElement[] = [];

/**
 * The readable name of a program path ([R40]): no leading `/`, no `.nc` extension, underscores as
 * spaces (`/Body_-_Setup_1.nc` → `Body - Setup 1`).
 */
export function programDisplayName(path: string): string {
  return path.replace(/^\/+/, '').replace(/\.nc$/i, '').replace(/_/g, ' ');
}

/** Shows the loaded program's readable name (plus what went wrong with it) in the tool path panel; the tooltip has the path. */
function setFileName(path: string, note = '') {
  if (fileNameEl) {
    fileNameEl.textContent = programDisplayName(path) + note;
    fileNameEl.title = path;
  }
}

/**
 * Loads a generated G-code program straight into the Program tab without re-fetching it.
 * When `inMemoryOnly` is true (e.g. CAM preview, [R116]), nothing is written to SD until the user
 * presses Run, which uploads it to the SD card before sending `$sd/run=`.
 * When `startStock` is supplied (multi-setup / tilted CAM setup, [R190], [R198]), Program preview
 * and live simulation start from that in-process stock instead of a plain uncut block.
 */
export function loadGeneratedGCode(path: string, content: string, inMemoryOnly = false, startStock?: StockBox) {
  const name = path.split('/').pop() || path;
  const next = new GCodeFile(new FSFile(name, path, content.length, false));
  next.content = content;
  gCodeFile = next;
  needsSdUpload = inMemoryOnly;
  ++loadToken;
  setFileName(path);
  showGCode(startStock);
}

export function runLoadedProgram() {
  runGCode();
}

export const loadGCodeFile = (file: FSFile) => {
  const next = new GCodeFile(file);
  gCodeFile = next;
  needsSdUpload = false;
  const token = ++loadToken;
  setFileName(file.path);
  if (!next.canDisplay()) {
    showGCode();
    return;
  }
  let t1 = new Date().getTime();
  fetch(serverUrl(`/SD${encodePath(file.path)}`))
      .then(response => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        }
        return response.text();
      })
      .then(gcode => {
        if (token != loadToken || gCodeFile !== next) {
          return;  // stale response: a newer file was opened before this download finished
        }
        console.log("Loaded file in " + (new Date().getTime() - t1) / 1000.0 + "sec");
        next.content = gcode;
        showGCode();
      })
      .catch(reason => {
        if (token != loadToken || gCodeFile !== next) {
          return;
        }
        gCodeFile = undefined;
        setFileName(file.path, ' (failed to load)');
        display.clear();
        updateRunButtons();
        new AlertDialog('Failed to load file', `${file.path}: ${reason}`);
      });
};

const showGCode = (startStock?: StockBox) => {
  // setTextArea('gcode', gcode);
  if (gCodeFile!.canDisplay()) {
    if (startStock) {
      display.setGcodeFile(gCodeFile!, startStock);
    } else {
      display.setGcodeFile(gCodeFile!);
    }
    display.showToolPath(wposToXYZ(currentState));
  } else {
    setFileName(gCodeFile!.path, ' (too large to show)');
    display.clear();
  }
  updateRunButtons();
};

const RUN_BUTTON_TITLE = 'Run, Pause or Resume the Program';

/**
 * The run button for a nav bar. There is one in each tab's nav bar; all of them show the main
 * action for the state (run, pause, resume, unlock). Stopping a program is in the menu ("Stop
 * program"), away from this button.
 */
export function runButton(): HTMLButtonElement {
  const btn = button('btn-start', btnIcon(Icon.play), RUN_BUTTON_TITLE);
  runButtons.push(btn);
  updateRunButtons();
  return btn;
}

/** The Run button's action while Idle when the selected tab offers none: run the loaded program. */
function runProgramAction(): PrimaryAction {
  // Non-displayable files (>= 1 MB) don't fetch content but can still be run by path.
  const gCodeLoaded = gCodeFile != null && (!gCodeFile.canDisplay() || gCodeFile.content != '');
  return {enabled: gCodeLoaded, label: 'Run', run: runGCode};
}

/** Sets the run buttons for the machine state, and locks the unsafe controls while a program runs. */
export function updateRunButtons() {
  const none = () => {
  };
  // while a program runs (or is paused / held by the door in the middle of one) lock everything unsafe:
  // jogging (buttons, speeds, keyboard) and the controls marked with unsafeWhileRunning()
  const programRunning = ['Run', 'Hold', 'Door0', 'Door1'].includes(currentState.name);
  setJoggingAllowed(!programRunning);
  setProgramRunning(programRunning);
  switch (currentState.name) {
    case 'Idle':
      // the selected tab's own action (e.g. the Manual page's milling ops), or run the loaded program
      const action = selectedPrimaryAction() ?? runProgramAction();
      // E-Stop/Fault active while Idle (FluidNC's edge-triggered E-Stop after a reset): no Run ([R41], [R360])
      const blocked = motionBlockReason();
      setRunButtons(action.enabled && !blocked, Icon.play, action.label, action.run, blocked);
      break;
    case 'Run':
    case 'Jog':
    case 'Home':
      setRunButtons(true, Icon.pause, 'Pause', pauseGCode);
      break;
    case 'Sleep':
      setRunButtons(true, Icon.lockClosed, 'Wake up', reset);  // a reset wakes the controller up
      break;
    case 'Alarm':
      setRunButtons(true, Icon.lockClosed, 'Unlock', unlock);
      break;
    case 'Door1':
      setRunButtons(false, Icon.play, 'Door open', none);
      break;
    case 'Door0':
    case 'Hold':
      setRunButtons(true, Icon.play, 'Resume', resumeGCode);
      break;
    case 'Check':
      setRunButtons(false, Icon.play, 'Check mode', none);
      break;
  }
}

/** The run buttons: icon and label for their action, in the colours of the machine state; `blockedReason` is the disabled button's tooltip. */
function setRunButtons(enabled: boolean, icon: Icon, text: string, onClick: EventHandler, blockedReason?: string) {
  for (const btn of runButtons) {
    btn.disabled = !enabled;
    btn.title = blockedReason ?? RUN_BUTTON_TITLE;
    const colors = enabled ? stateColors(currentState.name) : {background: '', color: ''};
    btn.style.backgroundColor = colors.background;
    btn.style.color = colors.color;
    btn.replaceChildren(svgIcon(icon, '1.3em', '1.3em', enabled && colors.color ? colors.color : 'currentColor', runIconClass), text);
    btn.onclick = onClick;
  }
}

const runIconClass = cssClass('runIcon', css`
  vertical-align: text-top;
  margin-right: 0.3em;
`)

/** "Stop program" is available while a program runs or is paused, during homing, and in check mode. */
export const canStopProgram = () => ['Run', 'Hold', 'Door0', 'Door1', 'Home', 'Check'].includes(currentState.name);

/**
 * Stops a running program without losing the machine position: a reset while the machine moves
 * aborts the motion abruptly (FluidNC raises an alarm and the position is no longer trusted), so
 * first decelerate to a stop with a feed hold, then reset. Jogs are simply cancelled.
 */
export const stopProgram = () => {
  if (currentState.name == 'Jog') {
    sendCommand(CANCEL_JOG_CMD);
    return;
  }
  if (currentState.name == 'Home') {
    reset();  // homing can only be aborted by a reset
    return;
  }
  pauseGCode();
  const started = Date.now();
  const timer = setInterval(() => {
    // Hold:1 = still decelerating, Hold:0 = stopped
    const stopped = currentState.name != 'Run' && !(currentState.name == 'Hold' && currentState.message == 'Hold:1');
    if (stopped || Date.now() - started > 10000) {
      clearInterval(timer);
      reset();
    }
  }, 100);
};

const runGCode = () => {
  // Before any other run check: never start a program with E-Stop/Fault active or in alarm ([R42], [R360]).
  if (refuseIfMotionBlocked()) {
    return;
  }
  if (gCodeFile == null) {
    return;
  }
  const path = gCodeFile.path;
  const startSdRun = (sdPath: string) => {
    flightRecorder.recordRunStart(sdPath);
    // Capture live G54 and TLO ($#) right before starting the SD job ([R41], [R301]).
    sendCommand(GET_GCODE_PARAMS_CMD).catch(() => {});
    sendCommandAndGetStatus('$sd/run=' + sdPath).then(() => clearWorkZeroProbed(), () => {});
  };
  const run = () => {
    if (!needsSdUpload) {
      startSdRun(path);
      return;
    }
    if (uploadingToSd || !gCodeFile) {
      return;
    }
    const targetFile = gCodeFile;
    const uploadName = targetFile.path.split('/').pop() || 'cam-plan.nc';
    uploadingToSd = true;
    new FS(FSType.SDCard).uploadTextFile(uploadName, targetFile.content, '/')
        .then(uploadedPath => {
          uploadingToSd = false;
          if (gCodeFile !== targetFile) {
            return;
          }
          needsSdUpload = false;
          setFileName(uploadedPath);
          startSdRun(uploadedPath);
        })
        .catch(reason => {
          uploadingToSd = false;
          new AlertDialog('Failed to upload program', `Could not write /${uploadName} to SD card: ${reason}`);
        });
  };
  // Never start the spindle (M3/M4) while a touch probe is active ([R42], [I10]).
  if (gCodeFile.content) {
    const probeBlock = programProbeSpindleBlockReason(gCodeFile.content, currentModal.tool, isProbeTool);
    if (probeBlock) {
      messages.error(probeBlock);
      new AlertDialog('Cannot run', probeBlock);
      return;
    }
  }
  const programToolNumbers = display.programTools().map(t => t.number!);
  // When a probe is configured, every program tool (or the active tool if none is declared) and the probe need measured lengths; otherwise multi-tool programs do ([R42], [I5]).
  const unmeasured = unmeasuredProgramTools(programToolNumbers, currentModal.tool);
  if (unmeasured.length > 0) {
    const list = unmeasured.map(n => `T${n}`).join(', ');
    new AlertDialog('Cannot run', `${list} ${unmeasured.length == 1 ? 'has' : 'have'} no measured length. Measure ${unmeasured.length == 1 ? 'it' : 'them'} on the Tools page first.`);
    return;
  }
  // Never run when any program tool (or active tool for a tool-less program) has a measured offset mismatching its geometry ([R42], [R297]).
  const mismatched = mismatchedProgramTools(programToolNumbers, currentModal.tool);
  if (mismatched.length > 0) {
    const detail = mismatched.length == 1
        ? `T${mismatched[0].tool} offset (${formatSignedOffset(mismatched[0].check.measuredMm)}) doesn't match geometry (expected ${formatSignedOffset(mismatched[0].check.expectedMm)}). Check tool, holder, stickout, or re-measure on the Tools page first.`
        : `Tool offsets don't match geometry:\n${mismatched.map(m => `\u2022 T${m.tool}: ${formatSignedOffset(m.check.measuredMm)} (expected ${formatSignedOffset(m.check.expectedMm)})`).join('\n')}\nCheck tool, holder, stickout, or re-measure on the Tools page first.`;
    messages.error(detail);
    new AlertDialog('Cannot run', detail);
    return;
  }
  const checkValidationAndRun = () => {
    // problems FluidNC would reject or that are likely to crash: ask before running
    const errors = display.validationErrors();
    if (errors.length > 0) {
      // plain text: the dialog shows it as text and keeps the line breaks
      const list = errors.slice(0, 4).map(e => `\u2022 ${e.message}`).join('\n');
      const more = errors.length > 4 ? `\n(+${errors.length - 4} more, see the messages)` : '';
      new ConfirmDialog(`This program has ${errors.length} problem${errors.length == 1 ? '' : 's'}:\n${list}${more}\nRun it anyway?`, run);
    } else {
      run();
    }
  };
  // Require Measure work-zero probing evidence for X, Y, and Z unless overridden ([R42], [R299], [M74]).
  const missing = missingProbedWorkZeroAxes();
  if (missing.length > 0) {
    new ConfirmDialog(
        `Work zero (${missing.join(', ')}) has not been probed with Measure since the last run.\nForce run anyway?`,
        checkValidationAndRun,
        {title: 'Work zero not probed', confirmLabel: 'Force run', cancelLabel: 'Cancel', danger: true},
    );
  } else {
    checkValidationAndRun();
  }
};

export function toolPathPanel() {
  fileNameEl = label('filename', gCodeFile ? programDisplayName(gCodeFile.path) : "", fileNameClass);
  if (gCodeFile) fileNameEl.title = gCodeFile.path;
  const open = button('open-gcode-file', svgIcon(Icon.file, "1.1em", "1.1em"), 'Open GCode File',
      () => new FSDialog(FSType.SDCard, (file) => loadGCodeFile(file)), "", floatingButtonClass);
  const running = new LastShown<boolean>();
  followMachine(() => {
    if (running.changed(runningOrHeld(currentState))) {
      open.disabled = runningOrHeld(currentState);
    }
  }, 'open-gcode-file');
  return panel('previewpane', previewPaneClass, [
    display.element('toolpath'),
    panel('', previewInfoClass, [
      fileNameEl,
      jobBar().element,
    ]),
    unsafeWhileRunning(open)
  ]);
}

const previewPaneClass = cssClass("previewPane", css`
  position: relative;
  overflow: hidden;
  height: 100%;
`)

const previewInfoClass = cssClass("previewInfo", css`
  position: absolute;
  top: 0.3em;
  left: 0.5em;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.15em;
  pointer-events: none;
  user-select: none;
`)

const fileNameClass = cssClass("fileName", css`
  font-size: var(--text-small);
  line-height: 1.25;
`)

/** Registers the run buttons' event listeners. Called once, by main.ts at startup. */
export function initProgram() {
  setFlightProgramSource(() => gCodeFile?.content ? {path: gCodeFile.path, content: gCodeFile.content} : undefined);
  statusReportChannel.register(e => {
    if (!e.nameChanged() && e.pinsChanged()) {
      updateRunButtons();  // E-Stop/Fault input changed: enable or block Run ([R360])
    }
    if (e.nameChanged()) {
      updateRunButtons();
      // A UI-only mm/in display switch made while running ends with the run ([R20])
      if (!PROGRAM_LOCKED_STATES.includes(e.state.name)) {
        clearDisplayUnitsOverride();
      }
      // Refresh parser state ($G) when a job pauses (e.g. M6/M0 tool change) or finishes,
      // keeping the nav bar T<n> and 3D tool model in sync even if [GC:] wasn't auto-reported.
      if ((e.previous.name == 'Run' && e.state.name == 'Hold')
          || ((e.previous.name == 'Run' || e.previous.name == 'Hold') && e.state.name == 'Idle')) {
        requestModes().catch(() => {});
      }
    }
  })
  tabSelectChannel.register(updateRunButtons, 'program-run', 1)
  primaryActionChannel.register(updateRunButtons, 'program-run')
}
