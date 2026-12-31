import {element, panel} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {numFieldButton, segmentedControl} from '../ui/controls';
import {NumpadType} from '../ui/numpad';
import {DialogShell, dialogButton} from './dialogShell';
import {axisNames, currentState, getAxisMachinePosition, refuseIfMotionBlocked} from '../machine/machine';
import {setKeyboardJogBlocked} from '../machine/jogPanel';
import {connectionChannel, StatusReportEvent, statusReportChannel} from '../events/eventbus';
import {
  AxisSettings, Band, bandsOf, feedLevels, formatBand, formatFeed, LevelPlan, levelPlan, readAxisSettings,
  refineStepPct, ResonanceSetup, ResonanceSweep, startBlockReason, stepRateHz, stoppedMessage,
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
  /** Index range of the band in `levels`. */
  first: number
  last: number
  notConfirmed?: boolean
}

type View = 'setup' | 'sweep' | 'results';

/**
 * The resonance test dialog ([U113]–[U115], [R383]–[R396], [P12]): setup, the sweep with its big
 * feed / Hz display and `Rough!` button, and the results (chart and bands, on screen only).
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
  private mainMarked = new Set<number>()
  /** How many of the main sweep's levels were swept (all, unless it was stopped early). */
  private mainSwept = 0
  private bands: ResultBand[] = []
  private refining?: ResultBand
  private refineStep = 1
  private stopReason?: string
  private readonly onStatus = (e: StatusReportEvent) => {
    if (this.view == 'setup' && (e.nameChanged() || e.pinsChanged() || e.positionChanged())) this.render();
  }
  private readonly onConnection = () => {
    if (this.view == 'setup') this.render();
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
    statusReportChannel.register(this.onStatus, 'resonance-dialog');
    connectionChannel.register(this.onConnection, 'resonance-dialog');
    for (const axis of axisNames) {
      this.settings[axis] = 'reading';
      readAxisSettings(axis).then(s => this.settings[axis] = s, () => this.settings[axis] = 'failed')
          .finally(() => {
            if (this.view == 'setup') this.render();
          });
    }
    this.render();
  }

  private closed() {
    if (this.sweep && this.sweep.phase != 'done') this.sweep.stop();
    setKeyboardJogBlocked(false);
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
    const reason = this.reason();
    const start = dialogButton('res-start', 'Start', () => this.start(), 'primary');
    start.disabled = !!reason;
    const close = dialogButton('res-close', 'Close', () => this.shell.close());
    this.body.replaceChildren(
        axes,
        fields,
        element('div', 'res-reason', reasonClass, reason ?? ''),
        panel('', actionsClass, [close, start]),
    );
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
    this.mainMarked = new Set();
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
        if (this.view == 'sweep') this.renderSweep();
      },
      onDone: reason => this.sweepDone(reason),
    });
    this.render();
  }

  // ---- sweep ([U114])

  private renderSweep() {
    const sweep = this.sweep;
    if (!sweep) return;
    const plan = sweep.levels[sweep.level];
    const spm = this.axisSettings(this.mainSetup!.axis)?.stepsPerMm ?? 0;
    const tags = [
      ...(plan.reached ? [] : ['not reached']),
      ...(sweep.marked.has(sweep.level) ? ['marked'] : []),
    ];
    const paused = sweep.phase == 'paused';
    const rough = element('button', 'res-rough', roughClass, 'Rough!') as HTMLButtonElement;
    rough.type = 'button';
    rough.dataset.noTapFeedback = '';
    const down = (e: Event) => {
      e.preventDefault();
      rough.classList.add(roughHeldClass.name);
      sweep.roughDown();
    };
    const up = () => {
      rough.classList.remove(roughHeldClass.name);
      sweep.roughUp();
    };
    rough.addEventListener('pointerdown', down);
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) rough.addEventListener(ev, up);
    const pause = dialogButton('res-pause', paused ? 'Resume' : 'Pause',
        () => paused ? sweep.resume() : sweep.pause());
    const back = dialogButton('res-back', 'Back', () => sweep.back());
    pause.disabled = back.disabled = sweep.cancelling;
    const stop = dialogButton('res-stop', 'Stop', () => sweep.stop(), 'danger');
    this.body.replaceChildren(
        element('div', 'res-feed', feedClass, `${formatFeed(plan.feed)} mm/min`),
        element('div', 'res-hz', hzClass, `${stepRateHz(plan.feed, spm)} Hz`),
        element('div', 'res-level', levelClass,
            [`${sweep.level + 1} / ${sweep.levels.length}`, ...tags, ...(paused ? ['Paused'] : [])].join(' \u00b7 ')),
        rough,
        panel('', sweepActionsClass, [pause, back, stop]),
    );
  }

  private sweepDone(reason?: string) {
    const sweep = this.sweep!;
    this.stopReason = reason;
    if (this.refining) {
      // the band spans the refine-marked levels, or stays and is tagged `not confirmed` ([R395])
      const marked = [...sweep.marked].sort((a, b) => a - b);
      if (marked.length) {
        // the refine sweep becomes the band's sweep, so Refine can narrow it again
        const band = this.refining;
        band.levels = sweep.levels.map(l => l.feed);
        band.stepPct = this.refineStep;
        band.first = marked[0];
        band.last = marked[marked.length - 1];
        band.lo = band.levels[band.first];
        band.hi = band.levels[band.last];
        band.notConfirmed = false;
      } else {
        this.refining.notConfirmed = true;
      }
      this.refining = undefined;
    } else {
      this.mainMarked = new Set(sweep.marked);
      this.mainSwept = sweep.level + 1;
      const feeds = this.mainLevels.map(l => l.feed);
      this.bands = bandsOf(feeds.length, this.mainMarked).map((b: Band) => ({
        first: b.first, last: b.last, lo: feeds[b.first], hi: feeds[b.last],
        levels: feeds, stepPct: this.mainSetup!.stepPct,
      }));
    }
    this.view = 'results';
    this.render();
  }

  // ---- results ([U115])

  private renderResults() {
    const spm = this.axisSettings(this.mainSetup!.axis)?.stepsPerMm ?? 0;
    const inBand = (k: number) => this.bands.some(b => this.mainLevels[k].feed >= b.lo && this.mainLevels[k].feed <= b.hi);
    // every swept level along a log feed axis: the levels are geometric, so equal widths ([R394])
    const chart = panel('res-chart', chartClass, this.mainLevels.slice(0, this.mainSwept).map((plan, k) => {
      const bar = panel('', barClass.plus(this.mainMarked.has(k) ? barMarkedClass : undefined)
          .plus(inBand(k) ? barBandClass : undefined).plus(plan.reached ? undefined : barNotReachedClass));
      bar.title = `${formatFeed(plan.feed)} mm/min${plan.reached ? '' : ' (not reached)'}`;
      return bar;
    }));
    const rows = this.bands.length
      ? this.bands.map((b, i) => panel('', bandRowClass, [
        element('span', '', bandTextClass,
            formatBand(b.lo, b.hi, spm) + (b.notConfirmed ? ' \u00b7 not confirmed' : '')),
        dialogButton(`res-refine-${i + 1}`, 'Refine', () => this.refine(b)),
      ]))
      : [element('div', '', bandTextClass, 'No rough feeds marked')];
    const header = this.stopReason ? [element('div', 'res-stopped', reasonClass, stoppedMessage(this.stopReason))] : [];
    this.body.replaceChildren(
        ...header,
        chart,
        panel('res-bands', bandsClass, rows),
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

const roughClass = cssClass("resonanceRough", css`
  width: 100%;
  min-height: 160px;
  border: none;
  border-radius: var(--radius-md);
  background: var(--warning);
  color: black;
  font-size: var(--text-xl);
  font-weight: 700;
  touch-action: none;
  user-select: none;
`);

const roughHeldClass = cssClass("resonanceRoughHeld", css`
  background: var(--danger);
  color: white;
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

const bandTextClass = cssClass("resonanceBandText", css`
  font-size: var(--text-md);
  font-variant-numeric: tabular-nums;
`);
