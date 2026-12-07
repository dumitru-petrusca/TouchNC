import { axesDRO } from './dro';
import { createOverridesPanel } from '../machine/override';
import { label, panel, toggleFullscreen, unsafeWhileRunning } from './ui';
import { navRowClass, tabletTabClass } from './commonStyles';
import { createMenu, MenuItem } from './menu';
import { StatusDialog } from '../dialog/statusdlg';
import { FSDialog } from '../fs/fsdialog';
import { FSType } from '../fs/fs';
import { currentState, homeAll, restart } from '../machine/machine';
import { btnIcon, button, labelledButton } from './button';
import {
  toggleCoolantState,
  toggleCoordinateSystem,
  toggleDistanceMode,
  toggleSpindleState,
  toggleUnits
} from '../machine/modal';
import { canStopProgram, stopProgram, toolPathPanel } from './program';
import { display } from '../toolpath/display';
import { toolsPanel } from './toolsPage';
import { Icon } from './icons';
import { sendCommandAndGetStatus, UNLOCK_CMD } from '../http/http';
import { row } from './panel';
import { AlertDialog } from '../dialog/alertdlg';
import { MachineUI } from "./machine";

import {manualPanel} from './conversational';
import {openCalculator} from './numpad';

export class MillUI implements MachineUI {

  manualTab(): HTMLElement | null {
    // MDI and manual operations fill the page; messages live in the global sidebar drawer.
    const tab = panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      unsafeWhileRunning(manualPanel()),
    ])
    tab.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
    return tab
  }

  programTab(): HTMLElement | null {
    // 3D viewer gets the full height on the left; feed/spindle overrides + viewer controls sit vertically on the right.
    const body = row('program-body')
      .overflow("hidden").maxWidth("100%").maxHeight("100%")
      .add("minmax(0, 1fr)", toolPathPanel())
      .add("242px", createOverridesPanel(display.toolbar()))
      .build();
    body.style.minHeight = '0';
    const tab = panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      body,
    ])
    tab.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
    return tab
  }

  toolsTab(): HTMLElement | null {
    // Tool table and selected tool fill the page; messages live in the global sidebar drawer.
    const tab = panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      unsafeWhileRunning(toolsPanel()),
    ])
    tab.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
    return tab
  }
}

export function millNavPanel(): HTMLElement {
  return panel('', navRowClass, [
    createMenu('dropdown', "Menu", "left", [
      new MenuItem("Stop program", stopProgram, false, canStopProgram),
      new MenuItem("Calculator", () => openCalculator()),
      new MenuItem("Status", () => new StatusDialog()),
      new MenuItem("Pins", () => new AlertDialog("Pins", currentState.pins)),
      new MenuItem("Files", () => new FSDialog(FSType.Local), true),
      new MenuItem("Homing", homeAll, true),
      new MenuItem("Restart", restart, true),
    ]),
    // label('time-of-day', "4:30"),
    label('tool', "T0"),
    label('plane', "XY"),
    unsafeWhileRunning(button('units', 'mm', 'Switch between mm and Inch modes', toggleUnits)),
    unsafeWhileRunning(button('wpos-label', 'WPos', "Coordinate System", toggleCoordinateSystem)),
    // not locked while running: it shows the state in colour; a tap only unlocks an alarm
    button('active-state', "Idle", "Machine state (tap to unlock an alarm)",
        _ => currentState.name == 'Alarm' && sendCommandAndGetStatus(UNLOCK_CMD)),
    unsafeWhileRunning(button('distance', "ABS", "Distance Mode", toggleDistanceMode)),
    unsafeWhileRunning(labelledButton('spindle', Icon.spindleOff, 'Spindle', "Spindle", toggleSpindleState)),
    labelledButton('coolant', Icon.coolantOff, 'Coolant', "Coolant", toggleCoolantState),
    button('btn-start', btnIcon(Icon.play), 'Run, Pause or Resume the Program'),
    // label('line', 'info', "0"),
    // label('runtime', 'info', "12:23"),
    button('fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen),
  ])
}
