import { label, unsafeWhileRunning } from './ui';
import {button, getButtonValueAsString, labelledButton} from './button';
import {axisNames, getAxisPosition, gotoAxisPosition, lockAxis, setAxisPosition} from '../machine/machine';
import {Numpad, NumpadType} from './numpad';
import {mmToCurrent, mmToDisplay} from '../machine/modal';
import {droMposClass, wposClass} from './commonStyles';
import {Icon} from './icons';
import {column, row} from './panel';
import {JogPanel} from '../machine/jogPanel';

export function axesDRO() {
  let droRows = column('axis-position').maxWidth("100%");
  axisNames.forEach(axis => droRows.add("auto", makeDRO(axis)))
  return row()
      .maxWidth(`100%`)
      .add("1fr", droRows)
      .add("auto", new JogPanel().create())
      .build()
}

function makeDRO(axis: string): HTMLElement {
  let axisU = axis.toUpperCase()
  return row(`${axis}-dro`)
      .maxWidth("100%")
      .add("0.8fr", label('', axisU))
      .add("4.6fr", unsafeWhileRunning(button(`wpos-${axis}`, '0.00', `Modify ${axis} position`, showAxisNumpad, axis, wposClass)))
      .add("2fr", label(`mpos-${axis}`, '0.00', droMposClass))
      .add("2.8fr", unsafeWhileRunning(labelledButton(`zero-${axis}`, Icon.delete, 'Zero', `Set ${axisU} to 0`, btnZeroAxis, axisU)))
      .add("3.8fr", unsafeWhileRunning(labelledButton(`lock-${axis}`, Icon.lockClosed, 'Locked', `Lock or unlock the ${axisU} handwheel (MPG)`, lockAxis, axisU)))
      .add("2.4fr", unsafeWhileRunning(button(`half-${axis}`, 'Half', `Divide ${axisU} by 2`, btnHalfAxis, axisU)))
      .add("3.4fr", unsafeWhileRunning(labelledButton(`goto0-${axis}`, Icon.gotoZero, 'Go to 0', `Goto 0 in ${axisU}`, btnGoto0, axisU)))
      .build()
}

function showAxisNumpad(e: Event) {
  let axis = getButtonValueAsString(e);
  new Numpad(NumpadType.FLOAT, () => mmToDisplay(getAxisPosition(axis)), v => setAxisPosition(axis, Number(v)), v => gotoAxisPosition(axis, Number(v)));
}

const btnHalfAxis = (e: Event) => {
  let axis = getButtonValueAsString(e)
  setAxisPosition(axis, mmToCurrent(getAxisPosition(axis)) / 2);
}

const btnZeroAxis = (e: Event) => setAxisPosition(getButtonValueAsString(e), 0);

const btnGoto0 = (e: Event) => gotoAxisPosition(getButtonValueAsString(e), 0)
