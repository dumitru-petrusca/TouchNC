import {FSFile, FSType} from '../fs/fs';
import {GCodeFile, messageChannel, stateChannel} from '../events/eventbus';
import {element, label, panel, setLabel, setProgramRunning, unsafeWhileRunning} from './ui';
import {display} from '../toolpath/display';
import {currentState, pauseGCode, resumeGCode, reset, unlock, wposToXYZ} from '../machine/machine';
import {CANCEL_JOG_CMD, sendCommand, sendCommandAndGetStatus, serverUrl} from '../http/http';
import {button, setButton} from './button';
import {Icon, svgIcon} from './icons';
import {FSDialog} from '../fs/fsdialog';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {css, cssClass, floatingButtonClass} from './commonStyles';
import {setJoggingAllowed} from '../machine/jogPanel';

let gCodeFile: GCodeFile | undefined = undefined;

export const loadGCodeFile = (file: FSFile) => {
  gCodeFile = new GCodeFile(file);
  if (!gCodeFile.canDisplay()) {
    showGCode()
    return
  }
  setLabel('filename', file.path);
  let t1 = new Date().getTime()
  fetch(serverUrl(`/SD${file.path}`))
      .then(response => response.text())
      .then(gcode => {
        console.log("Leaded file in " + (new Date().getTime() - t1) / 1000.0 + "sec")
        gCodeFile!.content = gcode;
        showGCode()
      });
};

const showGCode = () => {
  // setTextArea('gcode', gcode);
  if (gCodeFile!.canDisplay()) {
    display.setGcodeFile(gCodeFile!)
    display.showToolPath(wposToXYZ(currentState));
  } else {
    setLabel('filename', gCodeFile!.path + " (too large to show)");
    display.clear();
  }
  updateRunButtons();
};

/**
 * The single run button: the main action for the state (run, pause, resume, unlock).
 * Stopping a program is in the menu ("Stop program"), away from this button.
 */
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
      let gCodeLoaded = gCodeFile != null && gCodeFile.content != '';
      setButton('btn-start', gCodeLoaded, Icon.play, runGCode);
      break;
    case 'Run':
    case 'Jog':
    case 'Home':
      setButton('btn-start', true, Icon.pause, pauseGCode);
      break;
    case 'Sleep':
      setButton('btn-start', true, Icon.lockClosed, reset);  // a reset wakes the controller up
      break;
    case 'Alarm':
      setButton('btn-start', true, Icon.lockClosed, unlock);
      break;
    case 'Door1':
      setButton('btn-start', false, Icon.play, none);
      break;
    case 'Door0':
    case 'Hold':
      setButton('btn-start', true, Icon.play, resumeGCode);
      break;
    case 'Check':
      setButton('btn-start', false, Icon.play, none);
      break;
  }
  updateProgramProgress();
}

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
  if (gCodeFile == null) {
    return;
  }
  const path = gCodeFile.path;
  const run = () => sendCommandAndGetStatus('$sd/run=' + path);
  // problems FluidNC would reject or that are likely to crash: ask before running
  const errors = display.validationErrors();
  if (errors.length > 0) {
    const escape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const list = errors.slice(0, 4).map(e => `\u2022 ${escape(e.message)}`).join('<br>');
    const more = errors.length > 4 ? `<br>(+${errors.length - 4} more, see the messages)` : '';
    new ConfirmDialog(`This program has ${errors.length} problem${errors.length == 1 ? '' : 's'}:<br>${list}${more}<br>Run it anyway?`, run);
  } else {
    run();
  }
};

export function toolPathPanel() {
  return panel('previewpane', previewPaneClass, [
    display.element('toolpath'),
    label('filename', "", fileNameClass),
    unsafeWhileRunning(button('open-gcode-file', svgIcon(Icon.file, "1.1em", "1.1em"), 'Open GCode File',
        () => new FSDialog(FSType.SDCard, (file) => loadGCodeFile(file)), "", floatingButtonClass))
  ]);
}

function updateProgramProgress() {
  setLabel('line', "" + currentState.sdPercent);
}

const previewPaneClass = cssClass("previewPane", css`
  position: relative;
  overflow: hidden;
  height: 100%;
`)

const fileNameClass = cssClass("fileName", css`
  position: absolute;
  top: 0.01em;
  left: 0.2em;
  z-index: 1;
  user-select: none;
`)

stateChannel.register(updateRunButtons)
messageChannel.register(updateProgramProgress)
