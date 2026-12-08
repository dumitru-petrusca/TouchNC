import {currentState} from '../machine/machine';
import {machineSettings} from '../config/machinesettings';
import {statusReportChannel} from '../events/eventbus';
import {css, cssClass} from '../ui/commonStyles';
import {GCodeModel} from './gcodeModel';
import {DEFAULT_RAPID, estimateJobTime, formatDuration, JobTime, RapidRates, remainingTime} from './jobTime';

/**
 * Job time / progress text shown on the G-code viewer canvas under the file name:
 * before a run the estimated time; while running the percentage and time left; after a run how long it took.
 */

const RUNNING = ['Run', 'Hold', 'Door0', 'Door1'];

function rapidRates(): RapidRates {
  const rate = (axis: string) => {
    // DEFAULT_RAPID while the settings aren't loaded (yet)
    const v = machineSettings.getOrDefault(`/axes/${axis}/max_rate_mm_per_min`, DEFAULT_RAPID);
    return v > 0 ? v : DEFAULT_RAPID;
  };
  return {x: rate('x'), y: rate('y'), z: rate('z')};
}

class JobBar {
  readonly element: HTMLElement
  private model?: GCodeModel
  private job?: JobTime
  private runStart = 0
  private lastRun = 0

  constructor() {
    this.element = document.createElement('div');
    this.element.className = statusClass.name;
    statusReportChannel.register(e => {
      if (e.nameChanged()) {
        this.stateChanged();  // updates the text too
      } else if (e.progressChanged()) {
        this.update();
      }
    }, 'job-bar');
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
    } else if (!running && this.runStart) {
      this.lastRun = (Date.now() - this.runStart) / 1000;
      this.runStart = 0;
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
      this.element.textContent = `${Math.round(percent)}% \u00b7 ~${formatDuration(left)} left`;
      this.element.classList.add(runningClass.name);
    } else {
      this.element.classList.remove(runningClass.name);
      this.element.textContent = this.lastRun
        ? `Done in ${formatDuration(this.lastRun)}`
        : `Estimated time ~${formatDuration(job.total)}`;
    }
  }
}

let bar: JobBar | undefined;

/** The job status overlay (one, shared): created on first use. */
export function jobBar(): JobBar {
  bar ??= new JobBar();
  return bar;
}

const statusClass = cssClass("jobStatus", css`
  font-size: var(--text-small);
  line-height: 1.25;
  color: var(--muted);
  text-align: left;
  font-variant-numeric: tabular-nums;
`)

const runningClass = cssClass("jobStatusRunning", css`
  color: var(--text);
  font-weight: 600;
`)
