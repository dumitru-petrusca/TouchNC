import {css, cssClass, setToggled} from '../ui/commonStyles';
import {panel, unsafeWhileRunning} from '../ui/ui';
import {Numpad, NumpadType} from '../ui/numpad';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {button} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {GCodeModel} from './gcodeModel';
import {StockBox} from './stockBox';
import {simulateGrid} from './heightGrid';
import {MAX_GRID_CELL, MAX_GRID_CELLS} from './simMethod';
import {DEFAULT_RAPID, formatDuration, RapidRates} from './jobTime';
import {SimPlayer, SimPlayerState, SimViewer} from './simPlayer';
import {formatMrr, formatWatts, hotSpots, loadCss, Material, materialKc, MoveLoads} from './cutLoad';
import {chartData, LoadChart, loadLimit, saveLimit} from './loadChart';

/**
 * The simulation panel ([U71], [R156], [R165]–[R169]; on the CAM tab [U80], [R170], [R171]): the load chart
 * on top and the playback controls below (Prev/Play/Next, speed, Hot spots, Limit, Done, any extra
 * buttons of the host, the scrubber fallback, op/time readout and load status). It owns the
 * {@link SimPlayer}, computes the cutting loads of the program it plays (or takes them from the
 * host's simulation), and opens the Hot spots dialog.
 */

/** A viewer the panel can play on and keep clear of: the panel overlays the bottom of the view. */
export interface SimPanelViewer extends SimViewer {
  /** Height (px) at the bottom of the view covered by the panel. */
  reservedBottom: number
}

export interface SimPanelOptions {
  /** Goes before every element id: `''` gives `#sim-bar`, `#load-chart`…; `step-` gives `#step-sim-bar`, `#step-load-chart`… */
  idPrefix?: string
  getViewer: () => SimPanelViewer | undefined
  /** Called after playback ends (see {@link SimPlayerHooks.onExit}). */
  onExit?: () => void
  /** Host buttons placed right after Done; with any, the bar stays shown (with only them) while playback is unavailable. */
  extraButtons?: HTMLElement[]
  /** The loads the panel computed for a program, e.g. for the host to cache them. */
  onLoads?: (model: GCodeModel, loads: MoveLoads) => void
}

export interface SimPanelProgram {
  /** Workpiece material, for the cutting power ([R161]). */
  material: Material
  /** Machine rapid rates (mm/min) for the playback timeline. */
  rapid: RapidRates
  /** Loads already known (e.g. from the 3D simulation of the same program). */
  loads?: MoveLoads
  /** The host's 3D simulation is running and brings the loads: wait for {@link SimPanel.supplyLoads}. */
  pending?: boolean
}

/** Height (px) of the controls row of the panel, with its margins. */
export const SIM_BAR_HEIGHT = 54;
/** Height (px) the load chart adds to the panel ([R166]). */
export const CHART_HEIGHT = 84;

/** The limit is shared by every panel ([R168]): a change in one shows in the others. */
const limitEvents = typeof EventTarget != 'undefined' ? new EventTarget() : undefined;

export class SimPanel {
  /** The panel (`#<prefix>sim-bar`). */
  readonly element: HTMLElement
  readonly player: SimPlayer
  private readonly chart: LoadChart
  private readonly hotSpotsBtn: HTMLButtonElement
  private readonly prevBtn: HTMLButtonElement
  private readonly playBtn: HTMLButtonElement
  private readonly nextBtn: HTMLButtonElement
  private readonly speedBtn: HTMLButtonElement
  private readonly scrub: HTMLInputElement
  private readonly info: HTMLElement
  private readonly resetBtn: HTMLButtonElement
  private readonly controls: HTMLElement
  /** The controls shown only while playback is available. */
  private readonly playbackEls: HTMLElement[]
  private readonly extras: HTMLElement[]
  /** The host shows the panel (always, unless it hides it with {@link setShown}). */
  private shown = true
  private hoverOp?: string
  private lastPlaying?: boolean
  private material: Material = materialKc()
  private rapid: RapidRates = {x: DEFAULT_RAPID, y: DEFAULT_RAPID, z: DEFAULT_RAPID}
  private stock?: StockBox
  /** Cutting loads of the current program ([R160]): none yet, being computed, ready or failed. */
  private loadState: 'none' | 'computing' | 'ready' | 'failed' = 'none'
  private loadToken = 0
  /** True while the host's 3D (grid) stock simulation, which brings the loads with it, is running. */
  private pending = false
  /** The user's spindle power limit (W) ([R168]). */
  private limit: number | undefined = loadLimit()

  constructor(private readonly options: SimPanelOptions) {
    const p = options.idPrefix ?? '';
    this.player = new SimPlayer({
      getViewer: options.getViewer,
      onChange: state => this.render(state),
      onExit: options.onExit,
    });
    const limitBtn = button(`${p}load-limit`, '', 'Spindle power limit: tap to change', () => this.editLimit(), '', chartLimitBtnClass);
    this.hotSpotsBtn = button(`${p}load-hot-spots`, 'Hot spots', 'Moves with the highest cutting load', () => this.openHotSpots(), '', simPanelButtonClass);
    this.hotSpotsBtn.style.display = 'none';
    this.chart = new LoadChart({
      seek: move => this.player.jumpToMove(move),
      hover: name => {
        this.hoverOp = name;
        this.render();
      },
    }, limitBtn, {
      panel: chartPanelClass.name, status: chartStatusClass.name,
      plot: chartPlotClass.name, canvas: chartCanvasClass.name, cursor: chartCursorClass.name,
    }, p);
    this.chart.setLimit(this.limit);
    limitEvents?.addEventListener('change', () => {
      this.limit = loadLimit();
      this.chart.setLimit(this.limit);
      this.render();
    });

    const bar = document.createElement('div');
    bar.id = `${p}sim-bar`;
    bar.className = simBarClass.name;
    bar.style.display = 'none';

    this.prevBtn = button(`${p}sim-prev-op`, svgIcon(Icon.skipPrev, '1.15em', '1.15em'), 'Previous operation',
      () => this.player.prevOp(), '', simBtnClass);
    this.playBtn = button(`${p}sim-play`, svgIcon(Icon.play, '1.15em', '1.15em'), 'Play simulation',
      () => this.player.togglePlay(), '', simBtnClass);
    this.nextBtn = button(`${p}sim-next-op`, svgIcon(Icon.skipNext, '1.15em', '1.15em'), 'Next operation',
      () => this.player.nextOp(), '', simBtnClass);
    this.speedBtn = button(`${p}sim-speed`, '10\u00d7', 'Playback speed',
      () => this.player.cycleSpeed(), '', simSpeedBtnClass);

    const scrub = document.createElement('input');
    scrub.id = `${p}sim-scrub`;
    scrub.type = 'range';
    scrub.min = '0';
    scrub.max = '1000';
    scrub.step = '1';
    scrub.value = '0';
    scrub.title = 'Scrub simulation timeline';
    scrub.className = simScrubClass.name;
    scrub.oninput = () => this.player.scrubFraction(Number(scrub.value) / 1000);
    this.scrub = scrub;

    this.info = document.createElement('span');
    this.info.id = `${p}sim-info`;
    this.info.className = simInfoClass.name;

    this.resetBtn = button(`${p}sim-reset`, 'Done', 'Return to finished stock',
      () => this.player.stop(), '', simResetBtnClass);

    this.extras = options.extraButtons ?? [];
    // one panel: the load chart above the controls ([R166]); controls are locked/hidden while running ([R157])
    const controls = unsafeWhileRunning(document.createElement('div'));
    controls.id = `${p}sim-controls`;
    controls.className = simControlsClass.name;
    controls.append(this.prevBtn, this.playBtn, this.nextBtn, this.speedBtn, this.hotSpotsBtn, limitBtn, this.resetBtn,
      ...this.extras, this.scrub, this.info, this.chart.status);
    this.controls = controls;
    bar.append(this.chart.element, controls);
    this.playbackEls = [this.prevBtn, this.playBtn, this.nextBtn, this.speedBtn, this.hotSpotsBtn, limitBtn, this.resetBtn,
      this.scrub, this.info, this.chart.status];
    this.element = bar;
  }

  /** Shows or hides the whole panel (a host with extra buttons shows it only while it has something to play). */
  setShown(shown: boolean) {
    this.shown = shown;
    this.render();
  }

  /**
   * Plays this program and computes its cutting loads ([R167]): the given ones, the host's 3D
   * simulation (`pending`, see {@link supplyLoads}) or a background height grid with progress.
   */
  load(model: GCodeModel, stock: StockBox, program: SimPanelProgram) {
    this.resetLoads();
    this.material = program.material;
    this.rapid = program.rapid;
    this.stock = stock;
    this.player.load(model, stock, program.rapid);
    if (program.loads && program.loads.power.length == model.moves.length) {
      this.setLoads(program.loads);
      return;
    }
    this.pending = !!program.pending;
    this.startLoads();
    this.render();
  }

  /** Nothing to play: forgets the program and its loads. */
  clear() {
    this.resetLoads();
    this.stock = undefined;
    this.player.clear();
  }

  /** The host's 3D simulation finished ([R167]): its loads, if it has them, replace the computation. */
  supplyLoads(loads: MoveLoads | undefined) {
    if (!this.pending) {
      return;
    }
    this.pending = false;
    if (loads) {
      this.setLoads(loads);
    } else if (this.loadState == 'computing') {
      this.loadFailed('Load not available');
    }
  }

  /** Forgets the loads of the previous program and cancels their computation. */
  private resetLoads() {
    this.loadToken++;
    this.loadState = 'none';
    this.pending = false;
    this.chart.setData(undefined);
    this.chart.setStatus('');
  }

  private setLoads(loads: MoveLoads) {
    this.loadState = 'ready';
    this.player.setLoads(loads);
    const model = this.player.program, timeline = this.player.timeline;
    this.chart.setData(model && timeline ? chartData(model, loads, timeline) : undefined);
    this.chart.setStatus('');
    if (model) {
      this.options.onLoads?.(model, loads);
    }
    this.render();
  }

  /** No loads: the chart hides and the scrubber returns; the status says why ([R167]). */
  private loadFailed(text: string) {
    this.loadState = 'failed';
    this.chart.setStatus(text);
    this.render();
  }

  /**
   * Computes the cutting loads in the background ([R167]): a height-grid simulation with progress, or,
   * while the host's 3D stock simulation is still running, its result.
   */
  private startLoads() {
    const model = this.player.program, stock = this.stock;
    if (!model || !stock || !model.hasCuts() || this.loadState == 'computing' || this.loadState == 'ready') {
      return;
    }
    this.loadState = 'computing';
    this.chart.setStatus('Computing load\u2026');
    if (this.pending) {
      return;
    }
    if (!gridFits(stock)) {
      this.loadFailed('Load not available: stock too large');
      return;
    }
    const token = ++this.loadToken;
    simulateGrid(model, stock, {
      material: this.material, rapid: this.rapid,
      onProgress: f => {
        if (token == this.loadToken) {
          this.chart.setStatus(`Computing load\u2026 ${Math.round(f * 100)}%`);
        }
      },
    }).then(mesh => {
      if (token != this.loadToken) {
        return;
      }
      if (mesh.load) {
        this.setLoads(mesh.load);
      } else {
        this.loadFailed('Load not available');
      }
    }, e => {
      if (token == this.loadToken) {
        console.warn('Cutting load simulation failed', e);
        this.loadFailed('Load not available');
      }
    });
  }

  /** Edits the spindle power limit with the numpad; blank or 0 clears it ([R168]). */
  private editLimit() {
    new Numpad(NumpadType.FLOAT, () => this.limit ? '' + this.limit : '', s => {
      const v = Number(s);
      this.limit = s.trim() != '' && isFinite(v) && v > 0 ? v : undefined;
      saveLimit(this.limit);
      this.chart.setLimit(this.limit);
      this.render();
      limitEvents?.dispatchEvent(new Event('change'));
    });
  }

  /** The worst moves by load ([R165]); tapping one jumps live playback to it. */
  private openHotSpots() {
    const loads = this.player.moveLoads, model = this.player.program;
    if (!loads || !model) {
      return;
    }
    const spots = hotSpots(model, loads, 5);
    const body = panel('', hotSpotsClass);
    const shell: DialogShell = new DialogShell({
      title: 'Hot spots',
      body,
      actions: [dialogButton('', 'Close', () => shell.close())],
    });
    if (spots.length == 0) {
      body.append(panel('', hotSpotsEmptyClass, 'No cutting load'));
      return;
    }
    for (const s of spots) {
      const parts = [`Line ${s.line}`, formatWatts(s.power), formatMrr(s.mrr)];
      if (s.engagement > 0) {
        parts.push(`ae ${Math.round(s.engagement * 100)}%`);
      }
      if (s.opName) {
        parts.push(s.opName);
      }
      const text = parts.join(' \u00b7 ');
      const row = button('', text, `Jump to line ${s.line}`, () => {
        shell.close();
        this.player.jumpToMove(s.moveIndex);
      }, '', hotSpotRowClass);
      row.style.borderLeft = `0.5em solid ${loadCss(s.power, this.limit ?? loads.scaleMax)}`;
      body.append(row);
    }
  }

  /** Brings the panel up to date with the playback state. */
  render(state: SimPlayerState = this.player.getState()) {
    if (!this.element) {
      return;  // still being built
    }
    const liveChart = state.locked && this.loadState == 'ready';
    const controlsShown = state.available || this.extras.length > 0;
    const visible = this.shown && (controlsShown || liveChart);
    this.element.style.display = visible ? '' : 'none';
    // only the host's buttons: as narrow as they are
    this.element.classList.toggle(simBarCompactClass.name, !state.available && !liveChart);
    const chartShown = visible && ((state.available && this.loadState != 'failed') || liveChart);
    this.chart.element.style.display = chartShown ? '' : 'none';
    this.chart.setInteractive(!state.locked);
    this.controls.style.display = controlsShown ? '' : 'none';
    const viewer = this.options.getViewer();
    if (viewer) {
      const targetReserved = visible
        ? (controlsShown ? (chartShown ? SIM_BAR_HEIGHT + CHART_HEIGHT : SIM_BAR_HEIGHT) : CHART_HEIGHT + 12)
        : 0;
      if (viewer.reservedBottom != targetReserved) {
        viewer.reservedBottom = targetReserved;
      }
    }
    for (const e of this.playbackEls) {
      e.style.display = state.available ? '' : 'none';
    }
    if (!state.available) {
      this.chart.setCursor(liveChart && state.liveRunning ? state.currentTimeSec : undefined);
      return;
    }
    if (this.lastPlaying !== state.playing) {
      this.lastPlaying = state.playing;
      const icon = state.playing ? Icon.pause : Icon.play;
      this.playBtn.replaceChildren(svgIcon(icon, '1.15em', '1.15em'));
      this.playBtn.title = state.playing ? 'Pause simulation' : 'Play simulation';
      setToggled(this.playBtn, state.playing);
    }
    this.speedBtn.textContent = `${state.speed}\u00d7`;
    const frac = state.totalTimeSec > 0 ? Math.max(0, Math.min(1, state.currentTimeSec / state.totalTimeSec)) : 0;
    this.scrub.value = String(Math.round(frac * 1000));
    // the load chart seeks once it has data; the scrubber is the fallback ([R169])
    this.scrub.style.display = chartShown && this.loadState == 'ready' ? 'none' : '';
    const timeText = `${formatDuration(state.currentTimeSec)} / ${formatDuration(state.totalTimeSec)}`;
    const opText = state.opCount > 1
      ? `${state.opIndex + 1}/${state.opCount} ${state.opName}`
      : (state.opName && state.opName != 'Program' ? state.opName : '');
    this.info.textContent = chartShown && this.hoverOp
      ? this.hoverOp
      : (opText ? `${opText} \u00b7 ${timeText}` : timeText);
    this.info.title = this.info.textContent;
    this.resetBtn.disabled = !state.active;
    this.prevBtn.disabled = state.opCount == 0;
    this.nextBtn.disabled = state.opCount == 0;
    this.chart.setCursor(state.active ? state.currentTimeSec : undefined);
    this.hotSpotsBtn.style.display = state.hasLoads ? '' : 'none';
  }
}

/** True when the height grid can simulate this stock (for the cutting loads of 2.5D programs). */
function gridFits(stock: StockBox): boolean {
  return Math.sqrt((stock.x1 - stock.x0) * (stock.y1 - stock.y0) / MAX_GRID_CELLS) <= MAX_GRID_CELL;
}

const simBarClass = cssClass("simBar", css`
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
`)

/** Nothing to play: only the host's buttons, as narrow as they are. */
const simBarCompactClass = cssClass("simBarCompact", css`
  right: auto;
  max-width: calc(100% - 16px);
`)

const simBtnClass = cssClass("simBtn", css`
  width: auto;
  min-width: 38px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

const simSpeedBtnClass = cssClass("simSpeedBtn", css`
  width: auto;
  min-width: 52px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.5rem;
  font-variant-numeric: tabular-nums;
`)

const simResetBtnClass = cssClass("simResetBtn", css`
  width: auto;
  min-width: 56px;
  height: 36px;
  padding: 0 10px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.5rem;
`)

const simScrubClass = cssClass("simScrub", css`
  flex: 1 1 80px;
  min-width: 60px;
  height: 28px;
  margin: 0 4px;
  cursor: pointer;
  accent-color: #2f74d0;
`)

const simInfoClass = cssClass("simInfo", css`
  font-size: 1.45rem;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1 1 auto;
  min-width: 0;
`)

/** The row of playback controls under the load chart ([R156], [R166]). */
const simControlsClass = cssClass("simControls", css`
  display: flex;
  align-items: center;
  gap: 6px;
`)

/** A text button of the panel: Hot spots ([R165]) and the host's extra buttons. */
export const simPanelButtonClass = cssClass("loadChartHot", css`
  width: auto;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.3rem;
  white-space: nowrap;
`)

const chartPanelClass = cssClass("loadChart", css`
  position: relative;
  height: 80px;  /* CHART_HEIGHT - gap */
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
`)

const chartStatusClass = cssClass("loadChartStatus", css`
  white-space: nowrap;
  color: var(--muted);
  font-size: 1.3rem;
  font-variant-numeric: tabular-nums;
`)

const chartLimitBtnClass = cssClass("loadChartLimit", css`
  width: auto;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.3rem;
  white-space: nowrap;
  color: #d93636;
  font-variant-numeric: tabular-nums;
`)

const chartPlotClass = cssClass("loadChartPlot", css`
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
`)

const chartCanvasClass = cssClass("loadChartCanvas", css`
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: pointer;
`)

const chartCursorClass = cssClass("loadChartCursor", css`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: #d400d4;
  pointer-events: none;
`)

const hotSpotsClass = cssClass("hotSpots", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: min(80vw, 40rem);
`)

const hotSpotsEmptyClass = cssClass("hotSpotsEmpty", css`
  text-align: left;
  font-size: var(--text-normal);
`)

const hotSpotRowClass = cssClass("hotSpotRow", css`
  text-align: left;
  font-variant-numeric: tabular-nums;
`)
