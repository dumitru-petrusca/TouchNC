import { axesDRO } from './dro';
import { mdi } from './mdi';
import { messagesPanel } from '../messages/messagesui';
import { createOverridesPanel } from '../machine/override';
import { label, panel, toggleFullscreen, unsafeWhileRunning } from './ui';
import { navRowClass, tabletTabClass } from './commonStyles';
import { createMenu, MenuItem } from './menu';
import { StatusDialog } from '../dialog/statusdlg';
import { FSDialog } from '../fs/fsdialog';
import { FSType } from '../fs/fs';
import { currentState, homeAll, restart } from '../machine/machine';
import { btnIcon, button } from './button';
import {
  toggleCoolantState,
  toggleCoordinateSystem,
  toggleDistanceMode,
  toggleSpindleState,
  toggleUnits
} from '../machine/modal';
import { canStopProgram, stopProgram, toolPathPanel } from './program';
import { display } from '../toolpath/display';
import { createToolTable } from '../machine/tools';
import { Icon } from './icons';
import { sendCommandAndGetStatus, UNLOCK_CMD } from '../http/http';
import { probe } from '../machine/probe';
import { column, row } from './panel';
import { AlertDialog } from '../dialog/alertdlg';
import { MachineUI } from "./machine";

import { conversationalPanel } from './conversational';

export class MillUI implements MachineUI {

  manualTab(): HTMLElement | null {
    return panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      panel('mdi-conv-row', undefined, ""), // Spacer for the 3rd 'auto' row
      row()
        .add("2fr", unsafeWhileRunning(conversationalPanel()))
        .add("1fr", column().add("auto", unsafeWhileRunning(mdi())).add("1fr", messagesPanel()))
        .build(),
    ])
  }

  programTab(): HTMLElement | null {
    return panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      createOverridesPanel(display.toolbar()),
      statusPanel(),
    ])
  }

  toolsTab(): HTMLElement | null {
    return panel('tablettab', tabletTabClass, [
      millNavPanel(),
      axesDRO(),
      unsafeWhileRunning(mdi()),
      row()
        .overflow("auto")
        .maxWidth("100%")
        .add("2fr", unsafeWhileRunning(createToolTable()))
        .add("3fr", column()
          .add("auto", unsafeWhileRunning(probe.probeRow()))
          .add("1fr", messagesPanel())
        )
        .build()
    ])
  }
}

function millNavPanel(): HTMLElement {
  return panel('', navRowClass, [
    createMenu('dropdown', "Menu", "left", [
      new MenuItem("Stop program", stopProgram, false, canStopProgram),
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
    unsafeWhileRunning(button('active-state', "Idle", "Machine State", _ => sendCommandAndGetStatus(UNLOCK_CMD))),
    unsafeWhileRunning(button('distance', "ABS", "Distance Mode", toggleDistanceMode)),
    unsafeWhileRunning(button('spindle', btnIcon(Icon.spindleOff), "Spindle", toggleSpindleState)),
    button('coolant', btnIcon(Icon.coolantOff), "Coolant", toggleCoolantState),
    button('btn-start', btnIcon(Icon.play), 'Run, Pause or Resume the Program'),
    // label('line', 'info', "0"),
    // label('runtime', 'info', "12:23"),
    button('fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen),
  ])
}

function statusPanel(): HTMLElement {
  return row('status')
    .overflow("auto").maxWidth("100%").maxHeight("100%")
    .add("1fr", messagesPanel())
    .add("2fr", toolPathPanel())
    .build()
}
