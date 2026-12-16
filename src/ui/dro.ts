import { label, panel, unsafeWhileRunning } from './ui';
import {button, getButtonValueAsString, iconText, labelledButton} from './button';
import {beep} from './feedback';
import {axisNames, currentState, getAxisPosition, gotoAxisPosition, lockAxis, runningOrHeld, setAxisPosition} from '../machine/machine';
import {Numpad, NumpadType} from './numpad';
import {mmToCurrent, mmToDisplay} from '../machine/modal';
import {css, cssClass, droMposClass, setToggled, wposClass} from './commonStyles';
import {Icon} from './icons';
import {column, row} from './panel';
import {JogPanel} from '../machine/jogPanel';
import {machineSettings} from '../config/machinesettings';
import {machineSettingsChannel} from '../events/eventbus';
import {followMachine, LastShown, setControlsEnabled, setText} from './stateView';

export function axesDRO(): HTMLElement {
  return axesDROPanel().element
}

/** The DRO: its element (the axis rows next to the jog panel), and the axis rows alone. */
export interface AxesDRO {
  element: HTMLElement
  /** The column of axis rows; the Messages drawer starts below it (see TabPage.anchor). */
  positions: HTMLElement
}

export function axesDROPanel(): AxesDRO {
  let droRows = column('axis-position').maxWidth("100%");
  axisNames.forEach((axis, index) => droRows.add("auto", new AxisRow(axis, index).element))
  const positions = droRows.build()
  const element = row()
      .maxWidth(`100%`)
      .add("1fr", positions)
      .add("auto", new JogPanel().create())
      .build()
  return {element, positions}
}

/**
 * One axis of the DRO: its work and machine positions (in the current units), its buttons, and its
 * handwheel (MPG) lock. It follows the machine state itself: see stateView.ts.
 */
class AxisRow {
  readonly element: HTMLElement
  private readonly wpos: HTMLButtonElement
  private readonly mpos: HTMLElement
  private readonly lock: HTMLButtonElement
  private readonly running = new LastShown<boolean>()
  private readonly lockLook = new LastShown<string>()

  constructor(private readonly axis: string, private readonly index: number) {
    const axisU = axis.toUpperCase()
    this.wpos = button(`wpos-${axis}`, '0.00', `Modify ${axis} position`, showAxisNumpad, axis, wposClass)
    this.mpos = label(`mpos-${axis}`, '0.00', droMposClass)
    this.lock = labelledButton(`lock-${axis}`, Icon.lockClosed, 'Locked', `Lock or unlock the ${axisU} handwheel (MPG)`, lockAxis, axisU)
    this.element = row(`${axis}-dro`)
        .maxWidth("100%")
        .add("0.8fr", label('', axisU))
        .add("4.6fr", unsafeWhileRunning(this.wpos))
        .add("2fr", this.mpos)
        .add("2.8fr", unsafeWhileRunning(labelledButton(`zero-${axis}`, Icon.delete, 'Zero', `Set ${axisU} to 0`, btnZeroAxis, axisU)))
        .add("3.8fr", unsafeWhileRunning(this.lock))
        .add("2.4fr", unsafeWhileRunning(button(`half-${axis}`, '1/2', `Divide ${axisU} by 2`, btnHalfAxis, axisU)))
        .add("3.4fr", unsafeWhileRunning(labelledButton(`goto0-${axis}`, Icon.gotoZero, 'Go to 0', `Goto 0 in ${axisU}`, btnGoto0, axisU)))
        .build()
    followMachine(() => this.render(), `dro-${axis}`)
    // config.yaml loads asynchronously: show the handwheel as soon as it is known to be there
    machineSettingsChannel.register(() => this.render(), `dro-${axis}`)
  }

  private render() {
    const state = currentState
    const wpos = state.wpos[this.index]
    if (wpos != undefined) {
      setText(this.wpos, mmToDisplay(wpos))
    }
    const mpos = state.mpos?.[this.index]
    if (mpos != undefined) {
      setText(this.mpos, mmToDisplay(mpos))
    }
    const running = runningOrHeld(state)
    if (this.running.changed(running)) {
      setControlsEnabled(this.element, !running)
      this.lockLook.reset()  // that also enabled the lock button: set it again
    }
    this.renderLock(running)
  }

  /**
   * Three clearly different looks: handwheel live (green, open lock), locked (closed lock), and no
   * handwheel on this axis (disabled, no icon). Locked while a program runs.
   */
  private renderLock(running: boolean) {
    const mpgEnabled = !!machineSettings.isConfigured(`/axes/${this.axis}/mpg/a_pin`)
    const mpgUnlocked = !!(currentState.mpgs & (1 << this.index))
    if (!this.lockLook.changed(`${mpgEnabled} ${mpgUnlocked} ${running}`)) {
      return
    }
    const b = this.lock
    if (!mpgEnabled) {
      b.replaceChildren('No MPG')
      setToggled(b, false)
    } else if (mpgUnlocked) {
      b.replaceChildren(...iconText(Icon.lockOpen, 'Unlocked'))
      setToggled(b, true)
    } else {
      b.replaceChildren(...iconText(Icon.lockClosed, 'Locked'))
      setToggled(b, false)
    }
    b.disabled = !mpgEnabled || running
  }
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

/**
 * Compact DRO card for the Program tab's right sidebar ([P1], [R21], [R22]): shows one stacked row
 * per axis (`#wpos-<axis>` and `#mpos-<axis>`). Tapping an axis row zeroes that axis
 * (`G10 L20 P0 <AXIS>0`) when idle; locked/disabled while running or held while staying full opacity.
 */
export function compactAxesDRO(): HTMLElement {
  const rows: HTMLElement[] = [];
  const rowBtns: HTMLButtonElement[] = [];
  const wposEls: HTMLElement[] = [];
  const mposEls: HTMLElement[] = [];

  axisNames.forEach((axis, index) => {
    const axisU = axis.toUpperCase();
    const axisEl = panel('', compactDroAxisClass, axisU);
    const wposEl = panel(`wpos-${axis}`, compactDroWposClass, '0.00');
    const mposEl = panel(`mpos-${axis}`, compactDroMposClass, '0.00');
    wposEls[index] = wposEl;
    mposEls[index] = mposEl;

    const rowBtn = document.createElement('button');
    rowBtn.type = 'button';
    rowBtn.id = `${axis}-dro`;
    rowBtn.className = compactDroRowClass.name;
    rowBtn.title = `Zero ${axisU}`;
    rowBtn.value = axisU;
    rowBtn.append(axisEl, wposEl, mposEl);
    rowBtn.onclick = () => {
      if (rowBtn.disabled || runningOrHeld(currentState)) return;
      beep();
      setAxisPosition(axisU, 0);
    };
    unsafeWhileRunning(rowBtn);
    rowBtns[index] = rowBtn;
    rows.push(rowBtn);
  });

  const running = new LastShown<boolean>();
  const card = panel('compact-dro', compactDroCardClass, rows);
  followMachine(() => {
    axisNames.forEach((_, index) => {
      const wpos = currentState.wpos[index];
      if (wpos != undefined) setText(wposEls[index], mmToDisplay(wpos));
      const mpos = currentState.mpos?.[index];
      if (mpos != undefined) setText(mposEls[index], mmToDisplay(mpos));
    });
    const busy = runningOrHeld(currentState);
    if (running.changed(busy)) {
      for (const b of rowBtns) b.disabled = busy;
    }
  }, 'compact-dro');
  return card;
}

const compactDroCardClass = cssClass("compactDroCard", css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  box-sizing: border-box;
  width: 100%;
`)

const compactDroRowClass = cssClass("compactDroRow", css`
  display: grid;
  grid-template-columns: 22px 1fr auto;
  gap: 6px;
  align-items: baseline;
  line-height: 1.15;
  width: 100%;
  padding: 2px 4px;
  margin: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  font: inherit;
  color: inherit;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("compactDroRow:hover:not(:disabled)", css`
  background: var(--btn-bg);
`)

cssClass("compactDroRow:active:not(:disabled)", css`
  filter: brightness(0.92);
`)

cssClass("compactDroRow:disabled, .programRunning .compactDroRow", css`
  opacity: 1;
  cursor: default;
`)

const compactDroAxisClass = cssClass("compactDroAxis", css`
  font-size: 2.3rem;
  font-weight: 700;
  color: var(--muted);
  text-align: left;
`)

const compactDroWposClass = cssClass("compactDroWpos", css`
  font-size: 3.0rem;
  font-weight: 700;
  color: var(--text);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const compactDroMposClass = cssClass("compactDroMpos", css`
  font-size: 1.6rem;
  color: var(--muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
  min-width: 58px;
  white-space: nowrap;
`)

/**
 * Single-row compact DRO + jog-speed strip for the Tools tab ([P1], [R21]): shows live read-only
 * X/Y/Z work coordinates (with Z emphasized and muted machine Z in parentheses), an optional Z MPG
 * lock toggle (shown only when a Z MPG is configured), and the inline jog-speed buttons.
 */
export function toolsDROStrip(): HTMLElement {
  const wposEls: HTMLElement[] = [];
  let mposZEl: HTMLElement | null = null;
  const coordItems: HTMLElement[] = [];

  axisNames.forEach((axis, index) => {
    const isZ = axis == 'z';
    const axisEl = panel('', isZ ? toolsDroAxisClass.plus(toolsDroAxisZClass) : toolsDroAxisClass, axis.toUpperCase());
    const wposEl = panel(`wpos-${axis}`, isZ ? toolsDroWposClass.plus(toolsDroWposZClass) : toolsDroWposClass, '0.00');
    wposEls[index] = wposEl;
    const children: HTMLElement[] = [axisEl, wposEl];
    if (isZ) {
      mposZEl = panel(`mpos-${axis}`, toolsDroMposClass, '0.00');
      const wrap = document.createElement('span');
      wrap.className = toolsDroMposWrapClass.name;
      wrap.append('(', mposZEl, ')');
      children.push(wrap);
    }
    coordItems.push(panel(`${axis}-dro`, toolsDroItemClass, children));
  });

  const zIndex = axisNames.indexOf('z');
  const zLock = unsafeWhileRunning(labelledButton('lock-z', Icon.lockClosed, 'Z MPG',
      'Lock or unlock the Z handwheel (MPG)', lockAxis, 'Z'));
  zLock.classList.add(toolsDroMpgBtnClass.name);
  zLock.hidden = true;
  zLock.style.display = 'none';

  const lockLook = new LastShown<string>();
  const render = () => {
    const state = currentState;
    axisNames.forEach((_, index) => {
      const wpos = state.wpos[index];
      if (wpos != undefined) setText(wposEls[index], mmToDisplay(wpos));
    });
    if (mposZEl && zIndex >= 0) {
      const mposZ = state.mpos?.[zIndex];
      if (mposZ != undefined) setText(mposZEl, mmToDisplay(mposZ));
    }
    const running = runningOrHeld(state);
    const mpgEnabled = zIndex >= 0 && !!machineSettings.isConfigured('/axes/z/mpg/a_pin');
    const mpgUnlocked = zIndex >= 0 && !!(state.mpgs & (1 << zIndex));
    if (lockLook.changed(`${mpgEnabled} ${mpgUnlocked} ${running}`)) {
      zLock.hidden = !mpgEnabled;
      zLock.style.display = mpgEnabled ? '' : 'none';
      if (mpgEnabled) {
        zLock.replaceChildren(...iconText(mpgUnlocked ? Icon.lockOpen : Icon.lockClosed, mpgUnlocked ? 'Z Unlocked' : 'Z Locked'));
        setToggled(zLock, mpgUnlocked);
      }
      zLock.disabled = !mpgEnabled || running;
    }
  };
  followMachine(render, 'tools-dro');
  machineSettingsChannel.register(render, 'tools-dro');

  const coords = panel('', toolsDroCoordsClass, coordItems);
  const actions = panel('', toolsDroActionsClass, [zLock, new JogPanel().create(true)]);
  return panel('tools-dro', toolsDroStripClass, [coords, actions]);
}

const toolsDroStripClass = cssClass("toolsDroStrip", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 50px;
  padding: 0 12px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  overflow: hidden;
`)

const toolsDroCoordsClass = cssClass("toolsDroCoords", css`
  display: flex;
  align-items: baseline;
  gap: 22px;
  min-width: 0;
  overflow: hidden;
`)

const toolsDroItemClass = cssClass("toolsDroItem", css`
  display: inline-flex;
  align-items: baseline;
  gap: 7px;
  white-space: nowrap;
`)

const toolsDroAxisClass = cssClass("toolsDroAxis", css`
  font-size: 2.2rem;
  font-weight: 700;
  color: var(--muted);
  line-height: 1;
`)

const toolsDroAxisZClass = cssClass("toolsDroAxisZ", css`
  color: var(--text);
`)

const toolsDroWposClass = cssClass("toolsDroWpos", css`
  font-size: 3.0rem;
  font-weight: 700;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  line-height: 1;
`)

const toolsDroWposZClass = cssClass("toolsDroWposZ", css`
  font-weight: 700;
`)

const toolsDroMposWrapClass = cssClass("toolsDroMposWrap", css`
  font-size: 1.9rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  line-height: 1;
`)

const toolsDroMposClass = cssClass("toolsDroMpos", css`
  display: inline;
`)

const toolsDroActionsClass = cssClass("toolsDroActions", css`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
`)

const toolsDroMpgBtnClass = cssClass("toolsDroMpgBtn", css`
  height: 38px;
  width: auto;
  padding: 0 0.6em;
  font-size: 1.85rem;
  white-space: nowrap;
`)

cssClass("toolsDroMpgBtn[hidden]", css`
  display: none;
`)
