import {label, panel, spacer, toggleFullscreen, unsafeWhileRunning} from './ui';
import {btnIcon, button, labelledButton} from './button';
import {currentState, homeAll, restart} from '../machine/machine';
import {EventHandler} from '../common/common';
import {css, cssClass, navRowClass} from './commonStyles';
import {sendCommandAndGetStatus} from '../http/http';
import {mmToCurrent, toggleCoolantState, toggleCoordinateSystem, toggleDistanceMode, toggleSpindleState, toggleUnits} from '../machine/modal';
import {createMenu, MenuItem} from './menu';
import {FSDialog} from '../fs/fsdialog';
import {FSType} from '../fs/fs';
import {StatusDialog} from '../dialog/statusdlg';
import {PinsDialog} from '../dialog/pinsdlg';
import {axesDRO} from './dro';
import {messagesPanel} from '../messages/messagesui';
import {Icon} from './icons';
import {mdi} from './mdi';
import {FloatSetting} from '../config/settings';
import {coordButton} from './coordinateButton';
import {JogPanel} from '../machine/jogPanel';
import {AlertDialog} from '../dialog/alertdlg';
import {MachineUI} from "./machine";
import {canStopProgram, stopProgram} from './program';
import {openCalculator} from './numpad';

export class LatheUI implements MachineUI {
  manualTab(): HTMLElement | null {
    return panel('tablettab', latheTabClass, [
      latheNavPanel(),
      axesDRO(),
      unsafeWhileRunning(latheControls()),
      unsafeWhileRunning(mdi()),
      messagesPanel(),
    ])
  }

  programTab(): HTMLElement | null {
    return null
  }

  toolsTab(): HTMLElement | null {
    return null;
  }
}

export function latheControls() {
  let minBtn = coordButton(new FloatSetting("min", 0, -1e6, 1e6));
  let maxBtn = coordButton(new FloatSetting("max", 0, -1e6, 1e6));
  let pitchBtn = coordButton(new FloatSetting("pitch", 0, 0, 1e6));

  const fmt = (mm: number) => Number(mmToCurrent(mm).toFixed(4));
  return panel('lathe_rpm', latheRowClass, [
    button('', "\u25C0", 'Cut Left', _ => sendCommandAndGetStatus(`F${fmt(pitchBtn.getValue())} G32 X${fmt(minBtn.getValue())}`)),
    spacer(1),
    button('', "\u25B6", "Cut Right", _ => sendCommandAndGetStatus(`F${fmt(pitchBtn.getValue())} G32 X${fmt(maxBtn.getValue())}`)),
    spacer(1),

    button('', "\u25C0\u25C0", 'Rapid Left', _ => sendCommandAndGetStatus(`G0 X${fmt(minBtn.getValue())}`)),
    spacer(1),
    button('', "\u25B6\u25B6", "Rapid Right", _ => sendCommandAndGetStatus(`G0 X${fmt(maxBtn.getValue())}`)),
    spacer(1),

    minBtn.build(),
    maxBtn.build(),
    pitchBtn.build(),
    label('lathe-rpm', '70 rpm'),
  ]);
}

export function latheNavPanel() {
  return panel('', navRowClass, [
    createMenu('dropdown', "Menu", "left", [
      new MenuItem("Stop program", stopProgram, false, canStopProgram),
      new MenuItem("Calculator", () => openCalculator()),
      new MenuItem("Status", () => new StatusDialog()),
      new MenuItem("Pins", () => new PinsDialog()),
      new MenuItem("Files", () => new FSDialog(FSType.Local), true),
      new MenuItem("Homing", homeAll, true),
      // new MenuItem("Reset", reset),
      new MenuItem("Restart", restart, true),
    ]),
    // label('time-of-day', "4:30"),
    label('tool', "T0"),
    label('plane', "XY"),
    unsafeWhileRunning(button('units', 'mm', 'Switch between mm and Inch modes', toggleUnits)),
    unsafeWhileRunning(button('wpos-label', 'WPos', "Coordinate System", toggleCoordinateSystem)),
    label('active-state', "Idle"),
    unsafeWhileRunning(button('distance', "ABS", "Distance Mode", toggleDistanceMode)),
    unsafeWhileRunning(labelledButton('spindle', Icon.spindleOff, 'Spindle', "Spindle", toggleSpindleState)),
    labelledButton('coolant', Icon.coolantOff, 'Coolant', "Coolant", toggleCoolantState),
    button('btn-start', btnIcon(Icon.play), 'Run, Pause or Resume the Program'),
    // label('line', 'info', "0"),
    // label('runtime', 'info', "12:23"),
    button('fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen),
  ])
}

const latheRowClass = cssClass("latheRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr 1fr 1fr 1fr 1fr 1fr 1fr 2fr 2fr 2fr 2fr;
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

export const latheTabClass = cssClass("latheTab", css`
  display: grid;
  grid-template-rows: auto auto auto auto auto 1fr;
  gap: 10px;
  text-align: center;
  background-color: var(--bg);
  color: var(--text);
  font-family: sans-serif;
  font-size: 3.2rem;
  user-select: none;

  padding-top: 10px;
  padding-bottom: 10px;

  width: 100%;
  max-width: 100%;
  max-height: 100%;
  overflow: auto;
`)
