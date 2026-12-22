import {label, panel, spacer, unsafeWhileRunning} from './ui';
import {button} from './button';
import {currentState} from '../machine/machine';
import {css, cssClass} from './commonStyles';
import {sendCommandAndGetStatus} from '../http/http';
import {mmToCurrent} from '../machine/modal';
import {axesDRO} from './dro';
import {messagesPanel} from '../messages/messagesui';
import {mdi} from './mdi';
import {FloatSetting} from '../config/settings';
import {coordButton} from './coordinateButton';
import {MachineUI} from "./machine";
import {TabPage} from './tabs';
import {navBar} from './navBar';
import {followMachine, setText} from './stateView';

export class LatheUI implements MachineUI {
  manualTab(): TabPage | null {
    return {
      content: panel('tablettab', latheTabClass, [
        // the lathe's machine state is a plain label
        navBar({stateUnlocksAlarm: false}),
        axesDRO(),
        unsafeWhileRunning(latheControls()),
        unsafeWhileRunning(mdi()),
        messagesPanel(),
      ])
    }
  }

  programTab(): TabPage | null {
    return null
  }

  camTab(): TabPage | null {
    return null
  }

  toolsTab(): TabPage | null {
    return null;
  }

  feedsTab(): TabPage | null {
    return null;
  }
}

export function latheControls() {
  let minBtn = coordButton(new FloatSetting("min", 0, -1e6, 1e6));
  let maxBtn = coordButton(new FloatSetting("max", 0, -1e6, 1e6));
  let pitchBtn = coordButton(new FloatSetting("pitch", 0, 0, 1e6));

  const fmt = (mm: number) => Number(mmToCurrent(mm).toFixed(4));
  const rpm = label('lathe-rpm', '70 rpm');
  followMachine(() => setText(rpm, currentState.lathe_rpm.toFixed(0) + " rpm"), 'lathe-rpm');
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
    rpm,
  ]);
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
