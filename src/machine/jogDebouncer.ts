enum JogState {
  NONE,
  JOGGING,
  STOPPING
}

export class JogDebouncer {
  readonly debounceDelayMs: number
  readonly startAction: () => void;
  readonly endAction: () => void;
  state: JogState = JogState.NONE
  stoppingTimeout?: NodeJS.Timeout

  constructor(debounceDelayMs: number, startAction: () => void, endAction: () => void) {
    this.debounceDelayMs = debounceDelayMs
    this.startAction = startAction;
    this.endAction = endAction;
  }

  handleStart() {
    switch (this.state) {
      case JogState.NONE: // start the jog
        this.state = JogState.JOGGING
        this.startAction()
        break
      case JogState.JOGGING: // already jogging, ignore duplicate press
        break
      case JogState.STOPPING: // cancel the pending stop and resume jogging
        if (this.stoppingTimeout != undefined) {
          clearTimeout(this.stoppingTimeout);
          this.stoppingTimeout = undefined;
        }
        this.state = JogState.JOGGING
        break
    }
  }

  handleEnd() {
    switch (this.state) {
      case JogState.NONE: // not jogging, ignore
        break
      case JogState.JOGGING: // schedule jog cancel
        this.state = JogState.STOPPING;
        this.stoppingTimeout = setTimeout(() => {
          this.stoppingTimeout = undefined;
          this.endAction()
          this.state = JogState.NONE
        }, this.debounceDelayMs);
        break
      case JogState.STOPPING: // already stopping, ignore
        break
    }
  }

  /** A jog is running or about to be cancelled (JOGGING or STOPPING). */
  isActive(): boolean {
    return this.state != JogState.NONE;
  }

  isStopping(): boolean {
    return this.state == JogState.STOPPING;
  }

  /** Cancels any pending stop timer and returns to NONE (e.g. on window blur or switching keys). */
  reset() {
    if (this.stoppingTimeout != undefined) {
      clearTimeout(this.stoppingTimeout);
      this.stoppingTimeout = undefined;
    }
    this.state = JogState.NONE;
  }

  registerListener(button: HTMLButtonElement) {
    button.addEventListener("pointerdown", () => this.handleStart());
    window.addEventListener("pointerup", () => this.handleEnd(), {capture: true});
  }
}
