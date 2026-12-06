import {currentState} from '../machine/machine';
import {machineSettings} from '../config/machinesettings';
import {progressChannel, stateChannel} from '../events/eventbus';
import {css, cssClass} from '../ui/commonStyles';
import {GCodeModel} from './gcodeModel';
import {DEFAULT_RAPID, estimateJobTime, formatDuration, JobTime, RapidRates, remainingTime} from './jobTime';

/**
 * The job line under the G-code viewer: before a run the estimated time; while running a progress
 * bar with the elapsed time and the estimated time left; after a run how long it took.
 */

const RUNNING = ['Run', 'Hold', 'Door0', 'Door1'];

function rapidRates(): RapidRates {
  const rate = (axis: string) => {
    try {
      const v = machineSettings.floatSetting(`/axes/${axis}/max_rate_mm_per_min`).getValue();
      return v > 0 ? v : DEFAULT_RAPID;
    } catch (e) {
      return DEFAULT_RAPID;  // settings not loaded (yet)
    }
  };
  return {x: rate('x'), y: rate('y'), z: rate('z')};
}

class JobBar {
  readonly element: HTMLElement
  private readonly fill: HTMLElement
  private readonly text: HTMLElement
  private model?: GCodeModel
  private job?: JobTime
  private runStart = 0
  private lastRun = 0
  private timer?: ReturnType<typeof setInterval>

  constructor() {
    this.fill = document.createElement('div');
    this.fill.className = fillClass.name;
    this.text = document.createElement('div');
    this.text.className = textClass.name;
    this.element = document.createElement('div');
    this.element.className = barClass.name;
    this.element.append(this.fill, this.text);
    progressChannel.register(() => this.update(), 'job-bar');
    stateChannel.register(() => this.stateChanged(), 'job-bar');
    this.update();
  }

  setModel(model: GCodeModel | undefined) {
    this.model = model;
    this.job = model && model.moves.length ? estimateJobTime(model, rapidRates()) : undefined;
    this.lastRun = 0;
    this.update();
  }

  private stateChanged() {
    const running = RUNNING.includes(currentState.name);
    if (running && !this.runStart) {
      this.runStart = Date.now();
      this.timer = setInterval(() => this.update(), 1000);
    } else if (!running && this.runStart) {
      this.lastRun = (Date.now() - this.runStart) / 1000;
      this.runStart = 0;
      clearInterval(this.timer);
    }
    this.update();
  }

  private update() {
    const job = this.job;
    this.element.style.display = job ? '' : 'none';
    if (!job || !this.model) {
      return;
    }
    if (this.runStart) {
      const percent = Math.max(0, Math.min(100, currentState.sdPercent || 0));
      const left = remainingTime(job, percent / 100 * this.model.length);
      const elapsed = (Date.now() - this.runStart) / 1000;
      this.fill.style.width = `${percent}%`;
      this.text.textContent = `${Math.round(percent)}% \u00b7 ${formatDuration(elapsed)} elapsed \u00b7 ~${formatDuration(left)} left`;
    } else {
      this.fill.style.width = '0';
      this.text.textContent = this.lastRun
          ? `Done in ${formatDuration(this.lastRun)} (estimated ~${formatDuration(job.total)})`
          : `Estimated time ~${formatDuration(job.total)}`;
    }
  }
}

let bar: JobBar | undefined;

/** The job bar (one, shared): created on first use. */
export function jobBar(): JobBar {
  bar ??= new JobBar();
  return bar;
}

const barClass = cssClass("jobBar", css`
  position: relative;
  height: 1.6em;
  box-sizing: border-box;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  font-size: var(--text-small);
  overflow: hidden;
`)

const fillClass = cssClass("jobBarFill", css`
  position: absolute;
  inset: 0 auto 0 0;
  width: 0;
  background: var(--btn-on-bg);
  transition: width 0.5s linear;
`)

const textClass = cssClass("jobBarText", css`
  position: relative;
  line-height: 1.6em;
  padding: 0 0.5em;
  text-align: left;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
`)
