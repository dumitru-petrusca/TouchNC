import {element, panel} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {numFieldButton, segmentedControl} from '../ui/controls';
import {NumpadType} from '../ui/numpad';
import {DialogShell, dialogButton} from './dialogShell';
import {axisNames, currentState, getAxisMachinePosition, refuseIfMotionBlocked} from '../machine/machine';
import {setKeyboardJogBlocked} from '../machine/jogPanel';
import {connectionChannel, statusReportChannel} from '../events/eventbus';
import {setText} from '../ui/stateView';
import {isOffline} from '../http/connection';
import {
  AxisSettings, Band, bandsConfigLine, bandsOf, bandStats, feedLevels, formatBand, formatFeed, formatStats, LevelPlan, levelPlan,
  readAxisSettings, refineStepPct, ResonanceSetup, ResonanceSweep, startBlockReason, stepRateHz, stoppedMessage,
} from '../machine/resonance';

/** The setup values last for the page session only ([R384], [X10]); `maxFeed` undefined: the axis default. */
const session: Omit<ResonanceSetup, 'maxFeed'> & {maxFeed?: number} = {
  axis: 'x', minFeed: 20, stepPct: 5, stroke: 20, timeS: 2,
};

const DEFAULT_MAX_FEED = 3000;

interface ResultBand {
  lo: number
  hi: number
  /** The feeds of the sweep that found (or last refined) the band, and its step: Refine spans the
   * level below to the level above the band in them, at a fifth of that step ([R395]). */
  levels: number[]
  stepPct: number
  /** The rating of each of `levels` (0 = unrated): the band's figures come from them ([R397]). */
  ratings: number[]
  /** Index range of the band in `levels`. */
  first: number
  last: number
  notConfirmed?: boolean
}

type View = 'setup' | 'sweep' | 'results';

/**
 * The resonance test dialog ([U113]–[U115], [R383]–[R396], [P12]): setup, the sweep with its big
 * feed / Hz display and 1–10 rating buttons, and the results (chart and bands, on screen only).
 */
export class ResonanceDialog {
  private readonly shell: DialogShell
  private readonly body: HTMLElement
  private readonly settings: Record<string, AxisSettings | 'reading' | 'failed'> = {}
  private view: View = 'setup'
  private sweep?: ResonanceSweep
  /** The main sweep's setup, levels and marks, kept for the results and Refine. */
  private mainSetup?: ResonanceSetup
  private mainLevels: LevelPlan[] = []
  private mainRatings: number[] = []
  /** How many of the main sweep's levels were swept (all, unless it was stopped early). */
  private mainSwept = 0
  private bands: ResultBand[] = []
  private refining?: ResultBand
  private refineStep = 1
  private stopReason?: string
  private hwFeedEl?: HTMLElement
  private hwHzEl?: HTMLElement
  private reasonEl?: HTMLElement
  private startEl?: HTMLButtonElement
  /** The sweep view's elements, built once per sweep and updated in place ([R388]). */
  private sweepView?: SweepView
  // Status reports, the connection and the sweep only update the shown elements in place: rebuilding
  // the view would replace a button between the press and the release of a tap, which then does nothing.
  private readonly onStatus = () => {
    if (this.view == 'setup') this.refreshSetup();
  }
  private readonly onConnection = () => {
    if (this.view == 'setup') this.refreshSetup();
  }
  /** Digits 1–9 rate 1–9 and 0 rates 10; Backspace/Delete clear, during the sweep only ([R389]). */
  private readonly onKey = (e: KeyboardEvent) => {
    if (this.view != 'sweep' || !this.sweep || this.sweep.phase == 'done' || !this.shell.isActive()) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    let rating: number | undefined;
    if (/^[0-9]$/.test(e.key)) rating = e.key == '0' ? 10 : Number(e.key);
    else if (e.key == 'Backspace' || e.key == 'Delete') rating = 0;
    if (rating == undefined) return;
    e.preventDefault();
    this.sweep.rate(rating);
  }

  constructor() {
    this.body = panel('res-body', bodyClass);
    this.shell = new DialogShell({
      title: 'Resonance test',
      body: this.body,
      size: 'large',
      id: 'resonance-modal',
      contentId: 'resonance-dialog',
      contentCss: dialogClass,
      // Escape or a backdrop tap during the sweep is Stop ([R390])
      onDismiss: () => this.sweep && this.sweep.phase != 'done' ? this.sweep.stop() : this.shell.close(),
      onClosed: () => this.closed(),
    });
    setKeyboardJogBlocked(true);
    window.addEventListener('keydown', this.onKey);
    statusReportChannel.register(this.onStatus, 'resonance-dialog');
    connectionChannel.register(this.onConnection, 'resonance-dialog');
    for (const axis of axisNames) {
      this.settings[axis] = 'reading';
      readAxisSettings(axis).then(s => this.settings[axis] = s, () => this.settings[axis] = 'failed')
          .finally(() => {
            // the shown axis's max rate sets the Max feed field: rebuild; another axis changes nothing shown
            if (this.view == 'setup' && axis == session.axis) this.render();
          });
    }
    this.render();
  }

  private closed() {
    if (this.sweep && this.sweep.phase != 'done') this.sweep.stop();
    setKeyboardJogBlocked(false);
    window.removeEventListener('keydown', this.onKey);
    statusReportChannel.unregister(this.onStatus);
    connectionChannel.unregister(this.onConnection);
  }

  private axisSettings(axis = session.axis): AxisSettings | undefined {
    const s = this.settings[axis];
    return typeof s == 'object' ? s : undefined;
  }

  private maxRate(axis = session.axis): number {
    return this.axisSettings(axis)?.maxRate ?? Infinity;
  }

  private maxFeed(): number {
    return session.maxFeed ?? Math.min(DEFAULT_MAX_FEED, this.maxRate());
  }

  private setup(): ResonanceSetup {
    return {...session, maxFeed: Math.min(this.maxFeed(), this.maxRate())};
  }

  private reason(): string | undefined {
    return startBlockReason(session.axis, this.settings[session.axis]);
  }

  private render() {
    if (this.view == 'setup') this.renderSetup();
    else if (this.view == 'sweep') this.renderSweep();
    else this.renderResults();
  }

  // ---- setup ([U113])

  /** A numpad field; `decimals` rounds what is entered (feeds and step: 0.1, [R384]). */
  private field(id: string, label: string, value: number, unit: string, min: number, max: number,
                set: (v: number) => void, decimals?: number): HTMLElement {
    return numFieldButton({
      id, label, type: NumpadType.FLOAT,
      title: `${label} (${min}\u2013${isFinite(max) ? formatFeed(max) : '\u2026'} ${unit})`,
      valueText: `${formatFeed(value)} ${unit}`,
      getNumpadValue: () => formatFeed(value),
      onCommit: raw => {
        let v = parseFloat(raw);
        if (decimals != undefined) v = Math.round(v * 10 ** decimals) / 10 ** decimals;
        // out-of-range values are refused: the field keeps its value ([R384], [R393])
        if (isFinite(v) && v >= min && v <= max) set(v);
        this.render();
      },
      css: fieldClass,
    });
  }

  private renderSetup() {
    const maxFeed = this.maxFeed();
    const axes = segmentedControl({
      id: 'res-axis',
      variant: 'track',
      ariaLabel: 'Axis',
      options: axisNames.map(a => ({value: a, label: a.toUpperCase(), id: `res-axis-${a}`})),
      value: session.axis,
      onSelect: a => {
        if (a == session.axis) return;
        session.axis = a;
        session.maxFeed = undefined;  // back to the axis default ([R384])
        this.render();
      },
    });
    const fields = panel('', fieldsClass, [
      this.field('res-feed-min', 'Min feed', session.minFeed, 'mm/min', 1, maxFeed, v => session.minFeed = v, 1),
      this.field('res-feed-max', 'Max feed', maxFeed, 'mm/min', session.minFeed, this.maxRate(),
          v => session.maxFeed = v, 1),
      this.field('res-step', 'Step', session.stepPct, '%', 0.1, 25, v => session.stepPct = v, 1),
      this.field('res-stroke', 'Stroke', session.stroke, 'mm', 1, 100, v => session.stroke = v),
      this.field('res-time', 'Time per feed', session.timeS, 's', 1, 10, v => session.timeS = v),
    ]);
    this.hwFeedEl = element('div', 'res-hw-feed', hwFeedClass, '\u2014');
    this.hwHzEl = element('div', 'res-hw-hz', hwHzClass, '\u2014');
    const handwheel = panel('res-handwheel', hwClass, [
      element('div', '', hwLabelClass, 'Handwheel feed'),
      this.hwFeedEl,
      this.hwHzEl,
      element('div', '', hwLabelClass, `Hz exact when only ${session.axis.toUpperCase()} moves`),
    ]);
    this.startEl = dialogButton('res-start', 'Start', () => this.start(), 'primary');
    this.reasonEl = element('div', 'res-reason', reasonClass, '');
    const close = dialogButton('res-close', 'Close', () => this.shell.close());
    this.body.replaceChildren(
        axes,
        fields,
        handwheel,
        this.reasonEl,
        panel('', actionsClass, [close, this.startEl]),
    );
    this.refreshSetup();
  }

  /** What the machine state and connection change in the setup view: the reason, `Start` and the handwheel feed. */
  private refreshSetup() {
    const reason = this.reason();
    if (this.reasonEl && this.reasonEl.textContent != (reason ?? '')) this.reasonEl.textContent = reason ?? '';
    if (this.startEl) this.startEl.disabled = !!reason;
    this.updateHandwheel();
  }

  /**
   * The momentary handwheel feed ([R398]): in `Idle` the fork reports the measured MPG feed in `FS:`
   * ([C2]); `—` when it is 0, when not `Idle`, or (for the Hz) before the axis's steps/mm are read.
   */
  private updateHandwheel() {
    if (!this.hwFeedEl || !this.hwHzEl) return;
    const feed = !isOffline() && currentState.name == 'Idle' ? currentState.feedRate : 0;
    const spm = this.axisSettings()?.stepsPerMm;
    this.hwFeedEl.textContent = feed > 0 ? `${formatFeed(feed)} mm/min` : '\u2014';
    this.hwHzEl.textContent = feed > 0 && spm ? `${stepRateHz(feed, spm)} Hz` : '\u2014';
  }

  private start() {
    if (refuseIfMotionBlocked() || this.reason()) {
      this.render();
      return;
    }
    const setup = this.setup();
    const accel = this.axisSettings()!.accel;
    this.mainSetup = setup;
    this.mainLevels = feedLevels(setup.minFeed, setup.maxFeed, setup.stepPct)
        .map(f => levelPlan(f, setup.stroke, setup.timeS, accel));
    this.mainRatings = [];
    this.bands = [];
    this.refining = undefined;
    this.runSweep(this.mainLevels);
  }

  private runSweep(levels: LevelPlan[]) {
    this.stopReason = undefined;
    this.view = 'sweep';
    const axis = this.mainSetup!.axis;
    this.sweep = new ResonanceSweep({
      axis,
      start: getAxisMachinePosition(axis),
      levels,
      onUpdate: () => {
        if (this.view == 'sweep') this.updateSweep();
      },
      onDone: reason => this.sweepDone(reason),
    });
    this.render();
  }

  // ---- sweep ([U114])

  /** Builds the sweep view once for the current sweep; updateSweep() then keeps it current. */
  private renderSweep() {
    const sweep = this.sweep;
    if (!sweep) return;
    const rateButton = (r: number, label: string) => {
      const b = element('button', `res-rate-${r}`, r == 0 ? rateClearClass : rateClass, label) as HTMLButtonElement;
      b.type = 'button';
      b.title = r == 0 ? 'Clear the rating' : `Rate ${r} of 10`;
      // the level shown when the button went down: the sweep may move on before the tap ends ([R389])
      let pressed: number | undefined;
      b.addEventListener('pointerdown', () => pressed = sweep.level);
      b.onclick = () => {
        sweep.rate(r, pressed ?? sweep.level);
        pressed = undefined;
      };
      return b;
    };
    const rateButtons = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(r => rateButton(r, String(r)));
    const view: SweepView = {
      sweep,
      feed: element('div', 'res-feed', feedClass, ''),
      hz: element('div', 'res-hz', hzClass, ''),
      level: element('div', 'res-level', levelClass, ''),
      rating: element('div', 'res-rating', ratingClass, ''),
      rateButtons,
      pause: dialogButton('res-pause', 'Pause', () => sweep.phase == 'paused' ? sweep.resume() : sweep.pause()),
      back: dialogButton('res-back', 'Back', () => sweep.back()),
    };
    this.sweepView = view;
    const stop = dialogButton('res-stop', 'Stop', () => sweep.stop(), 'danger');
    this.body.replaceChildren(
        view.feed,
        view.hz,
        view.level,
        panel('', ratingRowClass, [view.rating, rateButton(0, '0 / clear')]),
        panel('res-rates', ratesClass, rateButtons),
        panel('', sweepActionsClass, [view.pause, view.back, stop]),
    );
    this.updateSweep();
  }

  /** Shows the sweep's level, rating and pause state in the elements built by renderSweep(). */
  private updateSweep() {
    const view = this.sweepView;
    const sweep = this.sweep;
    if (!sweep || !view || view.sweep !== sweep) {
      this.renderSweep();
      return;
    }
    const plan = sweep.levels[sweep.level];
    const spm = this.axisSettings(this.mainSetup!.axis)?.stepsPerMm ?? 0;
    const paused = sweep.phase == 'paused';
    const rating = sweep.rating;
    const tags = [...(plan.reached ? [] : ['not reached']), ...(paused ? ['Paused'] : [])];
    setText(view.feed, `${formatFeed(plan.feed)} mm/min`);
    setText(view.hz, `${stepRateHz(plan.feed, spm)} Hz`);
    setText(view.level, [`${sweep.level + 1} / ${sweep.levels.length}`, ...tags].join(' \u00b7 '));
    setText(view.rating, rating ? `Rating ${rating}` : 'Not rated');
    view.rating.classList.toggle(ratingSetClass.name, rating > 0);
    view.rateButtons.forEach((b, i) => b.classList.toggle(rateActiveClass.name, i + 1 == rating));
    setText(view.pause, paused ? 'Resume' : 'Pause');
    view.pause.disabled = view.back.disabled = sweep.cancelling;
  }

  private sweepDone(reason?: string) {
    const sweep = this.sweep!;
    this.stopReason = reason;
    const ratings = sweep.ratingList();
    if (this.refining) {
      // the band spans the first to last rated refine level, or stays and is tagged `not confirmed` ([R395])
      const rated = ratings.map((r, k) => r >= 1 ? k : -1).filter(k => k >= 0);
      if (rated.length) {
        // the refine sweep becomes the band's sweep, so Refine can narrow it again
        const band = this.refining;
        band.levels = sweep.levels.map(l => l.feed);
        band.ratings = ratings;
        band.stepPct = this.refineStep;
        band.first = rated[0];
        band.last = rated[rated.length - 1];
        band.lo = band.levels[band.first];
        band.hi = band.levels[band.last];
        band.notConfirmed = false;
      } else {
        this.refining.notConfirmed = true;
      }
      this.refining = undefined;
    } else {
      this.mainRatings = ratings;
      this.mainSwept = sweep.level + 1;
      const feeds = this.mainLevels.map(l => l.feed);
      this.bands = bandsOf(ratings).map((b: Band) => ({
        first: b.first, last: b.last, lo: feeds[b.first], hi: feeds[b.last],
        levels: feeds, ratings, stepPct: this.mainSetup!.stepPct,
      }));
    }
    this.view = 'results';
    this.sweepView = undefined;
    this.render();
  }

  // ---- results ([U115])

  private renderResults() {
    const spm = this.axisSettings(this.mainSetup!.axis)?.stepsPerMm ?? 0;
    const inBand = (k: number) => this.bands.some(b => this.mainLevels[k].feed >= b.lo && this.mainLevels[k].feed <= b.hi);
    // every swept level along a log feed axis: the levels are geometric, so equal widths ([R394])
    const chart = panel('res-chart', chartClass, this.mainLevels.slice(0, this.mainSwept).map((plan, k) => {
      const rating = this.mainRatings[k] ?? 0;
      const bar = panel('', barClass.plus(rating ? barMarkedClass : undefined)
          .plus(inBand(k) ? barBandClass : undefined).plus(plan.reached ? undefined : barNotReachedClass));
      if (rating) bar.style.height = `${rating * 10}%`;  // rating vs feed ([R394])
      bar.title = `${formatFeed(plan.feed)} mm/min${rating ? `: ${rating}/10` : ''}${plan.reached ? '' : ' (not reached)'}`;
      return bar;
    }));
    const rows = this.bands.length
      ? this.bands.map((b, i) => panel('', bandRowClass, [
        panel('', bandInfoClass, [
          element('span', '', bandTextClass,
              formatBand(b.lo, b.hi, spm) + (b.notConfirmed ? ' \u00b7 not confirmed' : '')),
          element('div', `res-band-stats-${i + 1}`, bandStatsClass,
              formatStats(bandStats(b.levels, b.ratings, b.first, b.last), spm)),
        ]),
        dialogButton(`res-refine-${i + 1}`, 'Refine', () => this.refine(b)),
      ]))
      : [element('div', '', bandTextClass, 'No feeds rated')];
    // ready to paste into the axis's resonance_bands_mm_per_min; display only ([R399])
    const config = this.bands.length
      ? [element('div', 'res-bands-config', bandsConfigClass, bandsConfigLine(this.bands))]
      : [];
    const header = this.stopReason ? [element('div', 'res-stopped', reasonClass, stoppedMessage(this.stopReason))] : [];
    this.body.replaceChildren(
        ...header,
        chart,
        panel('res-bands', bandsClass, rows),
        ...config,
        panel('', actionsClass, [
          dialogButton('res-close', 'Close', () => this.shell.close()),
          dialogButton('res-new', 'New test', () => {
            this.view = 'setup';
            this.render();
          }, 'primary'),
        ]),
    );
  }

  /** Sweeps a band from the level below it to the level above it at a fifth of its step ([R395]). */
  private refine(band: ResultBand) {
    const setup = this.mainSetup!;
    if (refuseIfMotionBlocked()) return;
    if (startBlockReason(setup.axis, this.settings[setup.axis])) return;
    const lo = band.levels[Math.max(0, band.first - 1)];
    const hi = band.levels[Math.min(band.levels.length - 1, band.last + 1)];
    const accel = this.axisSettings(setup.axis)!.accel;
    this.refining = band;
    this.refineStep = refineStepPct(band.stepPct);
    this.runSweep(feedLevels(lo, hi, this.refineStep).map(f => levelPlan(f, setup.stroke, setup.timeS, accel)));
  }
}

interface SweepView {
  sweep: ResonanceSweep
  feed: HTMLElement
  hz: HTMLElement
  level: HTMLElement
  rating: HTMLElement
  rateButtons: HTMLButtonElement[]
  pause: HTMLButtonElement
  back: HTMLButtonElement
}

/** Opens the resonance test from the menu ([R383]). */
export function openResonanceTest() {
  if (refuseIfMotionBlocked()) return;
  if (currentState.name != 'Idle') return;
  new ResonanceDialog();
}

const dialogClass = cssClass("resonanceDialog", css`
  width: min(900px, 96vw);
`);

const bodyClass = cssClass("resonanceBody", css`
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 8px 4px;
`);

const fieldsClass = cssClass("resonanceFields", css`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
`);

const fieldClass = cssClass("resonanceField", css`
  min-height: var(--ctrl-lg);
`);

const reasonClass = cssClass("resonanceReason", css`
  min-height: 1.4em;
  font-size: var(--text-sm);
  color: var(--warning);
`);

const hwClass = cssClass("resonanceHandwheel", css`
  display: grid;
  grid-template-columns: auto 1fr auto;
  grid-template-rows: auto auto;
  align-items: baseline;
  column-gap: 16px;
  padding: 8px 4px;
  border-top: 1px solid var(--card-border);
  & > :nth-child(1) { grid-column: 1; grid-row: 1; }
  & > :nth-child(2) { grid-column: 2; grid-row: 1 / span 2; }
  & > :nth-child(3) { grid-column: 3; grid-row: 1; }
  & > :nth-child(4) { grid-column: 3; grid-row: 2; }
`);

const hwLabelClass = cssClass("resonanceHandwheelLabel", css`
  font-size: var(--text-xs);
  opacity: 0.7;
`);

const hwFeedClass = cssClass("resonanceHandwheelFeed", css`
  font-size: 3.6rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: center;
`);

const hwHzClass = cssClass("resonanceHandwheelHz", css`
  font-size: var(--text-lg);
  font-variant-numeric: tabular-nums;
  text-align: right;
`);

const actionsClass = cssClass("resonanceActions", css`
  display: flex;
  justify-content: flex-end;
  gap: 10px;
`);

const feedClass = cssClass("resonanceFeed", css`
  font-size: 6rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: center;
  line-height: 1.1;
`);

const hzClass = cssClass("resonanceHz", css`
  font-size: var(--text-xl);
  font-variant-numeric: tabular-nums;
  text-align: center;
`);

const levelClass = cssClass("resonanceLevel", css`
  font-size: var(--text-sm);
  text-align: center;
  opacity: 0.8;
`);

const ratingRowClass = cssClass("resonanceRatingRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
`);

const ratingClass = cssClass("resonanceRating", css`
  font-size: var(--text-xl);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  opacity: 0.6;
`);

const ratingSetClass = cssClass("resonanceRatingSet", css`
  opacity: 1;
  color: var(--warning);
`);

const ratesClass = cssClass("resonanceRates", css`
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 8px;
`);

const rateClass = cssClass("resonanceRate", css`
  min-height: 64px;
  border: none;
  border-radius: var(--radius-md);
  background: var(--warning-soft);
  color: var(--text-color, inherit);
  font-size: var(--text-xl);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  touch-action: manipulation;
  user-select: none;
`);

const rateActiveClass = cssClass("resonanceRateActive", css`
  background: var(--warning);
  color: black;
`);

const rateClearClass = cssClass("resonanceRateClear", css`
  min-height: var(--ctrl-md);
  padding: 0 14px;
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: inherit;
  font-size: var(--text-sm);
`);

const sweepActionsClass = cssClass("resonanceSweepActions", css`
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  & > button {
    min-height: var(--ctrl-lg);
  }
`);

const chartClass = cssClass("resonanceChart", css`
  display: flex;
  align-items: flex-end;
  gap: 1px;
  height: 140px;
  padding: 4px;
  border-bottom: 1px solid var(--card-border);
`);

const barClass = cssClass("resonanceBar", css`
  flex: 1 1 0;
  min-width: 1px;
  height: 8%;
  background: var(--card-border);
`);

const barMarkedClass = cssClass("resonanceBarMarked", css`
  height: 100%;
  background: var(--warning);
`);

const barBandClass = cssClass("resonanceBarBand", css`
  box-shadow: 0 0 0 2px var(--danger-soft);
`);

const barNotReachedClass = cssClass("resonanceBarNotReached", css`
  opacity: 0.4;
`);

const bandsClass = cssClass("resonanceBands", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
`);

const bandRowClass = cssClass("resonanceBandRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
`);

const bandsConfigClass = cssClass("resonanceBandsConfig", css`
  font-family: monospace;
  font-size: var(--text-sm);
  user-select: all;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  overflow-x: auto;
  white-space: nowrap;
`);

const bandInfoClass = cssClass("resonanceBandInfo", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`);

const bandStatsClass = cssClass("resonanceBandStats", css`
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
`);

const bandTextClass = cssClass("resonanceBandText", css`
  font-size: var(--text-md);
  font-variant-numeric: tabular-nums;
`);
