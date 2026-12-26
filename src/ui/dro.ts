import { isProgramRunning, label, panel, unsafeWhileRunning } from './ui';
import {btnIcon, button, getButtonValueAsString} from './button';
import {beep} from './feedback';
import {axisNames, currentState, getAxisPosition, gotoAxisPosition, lockAxis, motionBlockReason, runningOrHeld, setAxisPosition} from '../machine/machine';
import {Numpad, NumpadType} from './numpad';
import {mmToCurrent, mmToDisplay} from '../machine/modal';
import {css, cssClass, droMposClass, setToggled, wposClass} from './commonStyles';
import {Icon} from './icons';
import {JogPanel} from '../machine/jogPanel';
import {machineSettings} from '../config/machinesettings';
import {machineSettingsChannel, toolTableChannel} from '../events/eventbus';
import {toolsLive} from './toolAccess';
import {followMachine, LastShown, setControlsEnabled, setText} from './stateView';

export function axesDRO(): HTMLElement {
  return axesDROPanel().element
}

/** The DRO: the stacked 2-row Manual DRO + jog container (`#axis-position`). */
export interface AxesDRO {
  element: HTMLElement
  /** The Manual DRO + jog container; the Messages drawer starts below it (see TabPage.anchor). */
  positions: HTMLElement
}

export function axesDROPanel(): AxesDRO {
  const axesRow = panel('', manualDroRowClass, axisNames.map((axis, index) => new AxisRow(axis, index).element));
  axesRow.style.gridTemplateColumns = `repeat(${axisNames.length}, minmax(0, 1fr))`;
  const element = panel('axis-position', manualDroContainerClass, [
    axesRow,
    new JogPanel().create(),
  ]);
  return {element, positions: element};
}

/**
 * One axis card of the Manual DRO: its axis letter, work position button (opens the axis dialog
 * with Zero / 1/2 / Go to 0 + numpad), muted machine position, and optional handwheel (MPG) lock
 * (hidden when not configured). It follows the machine state itself: see stateView.ts.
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
    const axisLabel = label('', axisU, manualDroAxisClass)
    this.wpos = unsafeWhileRunning(button(`wpos-${axis}`, '0.00', `Modify ${axis} position`, showAxisNumpad, axis, wposClass.plus(manualDroWposClass)))
    this.mpos = label(`mpos-${axis}`, '0.00', droMposClass.plus(manualDroMposClass))
    this.lock = unsafeWhileRunning(button(`lock-${axis}`, btnIcon(Icon.lockClosed), `Lock or unlock the ${axisU} handwheel (MPG)`, lockAxis, axisU, manualDroMpgBtnClass))
    this.lock.hidden = true
    this.lock.dataset.noTapFeedback = ''  // its icon turns red/green at once: no amber tap flash ([P6])
    this.lock.style.display = 'none'

    this.element = panel(`${axis}-dro`, manualDroCardClass, [
      axisLabel,
      this.wpos,
      this.mpos,
      this.lock,
    ])
    this.element.onclick = e => {
      const t = e.target as Node | null
      if (t && (this.wpos.contains(t) || this.lock.contains(t))) return
      if (!this.wpos.disabled && !runningOrHeld(currentState) && !isProgramRunning()) {
        this.wpos.click()
      }
    }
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
   * Hidden when no handwheel is configured on this axis; otherwise shows live (green, open lock)
   * or locked (closed lock), and disables while a program runs or is held.
   */
  private renderLock(running: boolean) {
    const mpgEnabled = !!machineSettings.isConfigured(`/axes/${this.axis}/mpg/a_pin`)
    const mpgUnlocked = !!(currentState.mpgs & (1 << this.index))
    if (!this.lockLook.changed(`${mpgEnabled} ${mpgUnlocked} ${running}`)) {
      return
    }
    const b = this.lock
    b.hidden = !mpgEnabled
    b.style.display = mpgEnabled ? '' : 'none'
    if (mpgEnabled) {
      const axisU = this.axis.toUpperCase()
      if (mpgUnlocked) {
        b.replaceChildren(btnIcon(Icon.lockOpen))
        b.setAttribute('aria-label', `${axisU} MPG unlocked`)
        b.title = `${axisU} MPG unlocked (tap to lock)`
        setToggled(b, true)
      } else {
        b.replaceChildren(btnIcon(Icon.lockClosed))
        b.setAttribute('aria-label', `${axisU} MPG locked`)
        b.title = `${axisU} MPG locked (tap to unlock)`
        setToggled(b, false)
      }
    } else {
      setToggled(b, false)
    }
    b.disabled = !mpgEnabled || running
  }
}

function showAxisNumpad(e: Event) {
  openAxisDialog(getButtonValueAsString(e));
}

/** Opens the axis dialog ([U20]: Zero, 1/2, Go to 0 + numpad preloaded with the work position) for `axis`. */
function openAxisDialog(axis: string) {
  axis = axis.toLowerCase();
  const axisU = axis.toUpperCase();
  new Numpad(
    NumpadType.FLOAT,
    () => mmToDisplay(getAxisPosition(axis)),
    v => setAxisPosition(axis, Number(v)),
    v => gotoAxisPosition(axis, Number(v)),
    255,
    {
      axis,
      onZero: () => setAxisPosition(axisU, 0),
      onHalf: () => setAxisPosition(axisU, mmToCurrent(getAxisPosition(axis)) / 2),
      onGoto0: () => gotoAxisPosition(axisU, 0),
      gotoBlocked: () => motionBlockReason(),
    },
  );
}

const manualDroContainerClass = cssClass("manualDroContainer", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
`)

const manualDroRowClass = cssClass("manualDroRow", css`
  display: grid;
  gap: 10px;
  width: 100%;
  box-sizing: border-box;
`)

const manualDroCardClass = cssClass("manualDroCard", css`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  box-sizing: border-box;
  min-width: 0;
  cursor: pointer;
`)

const manualDroAxisClass = cssClass("manualDroAxis", css`
  flex: 0 0 auto;
  font-size: 2.6rem;
  font-weight: 700;
  color: var(--muted);
  line-height: 1;
`)

const manualDroWposClass = cssClass("manualDroWpos", css`
  flex: 1 1 auto;
  height: 52px;
  width: auto;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: 4.4rem;
  font-weight: 700;
  justify-content: center;
`)

cssClass("manualDroWpos:hover:not(:disabled)", css`
  background: var(--row-sep);
`)

cssClass("manualDroWpos:disabled, .programRunning .btn.wpos.manualDroWpos", css`
  opacity: 1;
  font-size: 4.4rem;
  background: transparent;
  color: var(--text);
  box-shadow: none;
  cursor: default;
`)

const manualDroMposClass = cssClass("manualDroMpos", css`
  flex: 0 0 auto;
  font-size: 1.85rem;
  text-align: right;
  white-space: nowrap;
`)

const manualDroMpgBtnClass = cssClass("manualDroMpgBtn", css`
  flex: 0 0 auto;
  width: 46px;
  height: 46px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  box-shadow: none;
  color: var(--msg-error);
  font-size: 2.9rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

cssClass("btn.manualDroMpgBtn.btnOn", css`
  background: transparent;
  box-shadow: none;
  color: var(--btn-on-ring);
`)

cssClass("btn.manualDroMpgBtn:disabled", css`
  background: transparent;
  box-shadow: none;
  color: var(--btn-disabled-text);
`)

cssClass("btn.manualDroMpgBtn:hover:not(:disabled)", css`
  background: var(--row-sep);
`)

cssClass("manualDroMpgBtn[hidden]", css`
  display: none;
`)

/**
 * Compact DRO card for the Program tab's right sidebar ([P1], [R21], [R22]): shows one stacked row
 * per axis (`#wpos-<axis>` and `#mpos-<axis>`). Tapping an axis row opens the same axis dialog as the
 * Manual tab when idle; locked/disabled while running or held while staying full opacity.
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
    rowBtn.title = `Modify ${axisU} position`;
    rowBtn.value = axisU;
    rowBtn.append(axisEl, wposEl, mposEl);
    rowBtn.onclick = () => {
      if (rowBtn.disabled || runningOrHeld(currentState)) return;
      beep();
      openAxisDialog(axis);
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
  gap: 6px;
  padding: 8px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  box-sizing: border-box;
  width: 100%;
`)

const compactDroRowClass = cssClass("compactDroRow", css`
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: baseline;
  line-height: 1.15;
  width: 100%;
  padding: 6px 4px;
  margin: 0;
  border: 0;
  border-radius: var(--radius-sm);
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
  font-size: 3.6rem;
  font-weight: 700;
  color: var(--text);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  letter-spacing: -0.02em;
`)

const compactDroMposClass = cssClass("compactDroMpos", css`
  font-size: 1.6rem;
  color: var(--muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
  min-width: 52px;
  white-space: nowrap;
`)

/**
 * Single-row compact DRO + jog-speed strip for the Tools tab ([P1], [R21], [R22]): shows live
 * X/Y/Z work coordinates (with Z emphasized and muted machine Z in parentheses), an optional Z MPG
 * lock toggle (shown only when a Z MPG is configured), and the inline jog-speed buttons. Tapping an
 * axis opens the same axis dialog as Manual/Program when live and idle.
 */
export function toolsDROStrip(): HTMLElement {
  const wposEls: HTMLElement[] = [];
  let mposZEl: HTMLElement | null = null;
  const coordBtns: HTMLButtonElement[] = [];

  axisNames.forEach((axis, index) => {
    const isZ = axis == 'z';
    const axisU = axis.toUpperCase();
    const axisEl = panel('', isZ ? toolsDroAxisClass.plus(toolsDroAxisZClass) : toolsDroAxisClass, axisU);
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
    const itemBtn = document.createElement('button');
    itemBtn.type = 'button';
    itemBtn.id = `${axis}-dro`;
    itemBtn.className = toolsDroItemClass.name;
    itemBtn.title = `Modify ${axisU} position`;
    itemBtn.value = axisU;
    itemBtn.append(...children);
    itemBtn.onclick = () => {
      if (itemBtn.disabled || !toolsLive() || runningOrHeld(currentState)) return;
      beep();
      openAxisDialog(axis);
    };
    unsafeWhileRunning(itemBtn);
    coordBtns.push(itemBtn);
  });

  const zIndex = axisNames.indexOf('z');
  const zLock = unsafeWhileRunning(button('lock-z', btnIcon(Icon.lockClosed),
      'Lock or unlock the Z handwheel (MPG)', e => { if (toolsLive()) lockAxis(e); }, 'Z',
      manualDroMpgBtnClass.plus(toolsDroMpgBtnClass)));
  zLock.hidden = true;
  zLock.dataset.noTapFeedback = '';  // same red/green lock icon with no amber tap flash as Manual ([R23], [P6])
  zLock.style.display = 'none';

  const lockLook = new LastShown<string>();
  const coordsDisabled = new LastShown<boolean>();
  const render = () => {
    const state = currentState;
    const live = toolsLive();
    axisNames.forEach((_, index) => {
      const wpos = state.wpos[index];
      setText(wposEls[index], live && wpos != undefined ? mmToDisplay(wpos) : '—');
    });
    if (mposZEl && zIndex >= 0) {
      const mposZ = state.mpos?.[zIndex];
      setText(mposZEl, live && mposZ != undefined ? mmToDisplay(mposZ) : '—');
    }
    const running = runningOrHeld(state);
    if (coordsDisabled.changed(!live || running)) {
      for (const b of coordBtns) b.disabled = !live || running;
    }
    const mpgEnabled = live && zIndex >= 0 && !!machineSettings.isConfigured('/axes/z/mpg/a_pin');
    const mpgUnlocked = zIndex >= 0 && !!(state.mpgs & (1 << zIndex));
    if (lockLook.changed(`${mpgEnabled} ${mpgUnlocked} ${running}`)) {
      zLock.hidden = !mpgEnabled;
      zLock.style.display = mpgEnabled ? '' : 'none';
      if (mpgEnabled) {
        if (mpgUnlocked) {
          zLock.replaceChildren(btnIcon(Icon.lockOpen));
          zLock.setAttribute('aria-label', 'Z MPG unlocked');
          zLock.title = 'Z MPG unlocked (tap to lock)';
          setToggled(zLock, true);
        } else {
          zLock.replaceChildren(btnIcon(Icon.lockClosed));
          zLock.setAttribute('aria-label', 'Z MPG locked');
          zLock.title = 'Z MPG locked (tap to unlock)';
          setToggled(zLock, false);
        }
      } else {
        setToggled(zLock, false);
      }
      zLock.disabled = !mpgEnabled || running;
    }
  };
  followMachine(render, 'tools-dro');
  machineSettingsChannel.register(render, 'tools-dro');
  toolTableChannel.register(render, 'tools-dro');

  const coords = panel('', toolsDroCoordsClass, coordBtns);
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
  border-radius: var(--radius-md);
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
  padding: 5px 6px;
  margin: 0 -6px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  font: inherit;
  color: inherit;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
`)

cssClass("toolsDroItem:hover:not(:disabled)", css`
  background: var(--btn-bg);
`)

cssClass("toolsDroItem:active:not(:disabled)", css`
  filter: brightness(0.92);
`)

cssClass("toolsDroItem:disabled, .programRunning .toolsDroItem", css`
  opacity: 1;
  cursor: default;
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
  width: 42px;
  height: 42px;
  font-size: 2.7rem;
`)

cssClass("toolsDroMpgBtn[hidden]", css`
  display: none;
`)
