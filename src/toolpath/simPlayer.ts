import {GCodeModel, Tool} from './gcodeModel';
import {StockBox} from './stockBox';
import {CutterPose, DexelSimulator, DexelTileMesh} from './dexelSim';
import {DEFAULT_RAPID, estimateJobTime, JobTime, RapidRates} from './jobTime';

/**
 * Playback controller for live animated stock-removal simulation on the Program tab ([R156], [R157]).
 *
 * Drives `DexelSimulator` incrementally on animation frames, pushes dirty tile meshes, cutter
 * position/profile swaps, and executed-path progress to the 3D viewer, and handles speed cycling,
 * timeline scrubbing, Prev/Next Operation skipping, Reset/Done, and `{ProgramLocked}` auto-stop.
 */

export const SIM_SPEEDS = [1, 2, 5, 10, 25, 50] as const;
export const DEFAULT_SIM_SPEED = 10;
/** Rapids (`G0`) animate at half the machine rapid rate so positioning moves stay clearly visible. */
export const SIM_RAPID_SCALE = 0.5;
/** Elapsed seconds into the current op above which Prev Op restarts the current op instead of jumping back ([E90]). */
export const PREV_OP_RESTART_SEC = 0.5;
/** Max wall-clock delta per animation frame (s) so background-tab pauses do not skip large cuts. */
const MAX_FRAME_DT_SEC = 0.1;

export interface SimViewer {
  setLiveStockActive(active: boolean, tileCount?: number): void
  updateLiveStockTile(data: DexelTileMesh): void
  setToolPosition(x: number, y: number, z: number, tool: Tool): void
  setProgress(offset: number): void
}

export interface SimPlayerState {
  /** True when a cuttable program + supported stock are loaded and the controller is not ProgramLocked. */
  available: boolean
  /** True when live Dexel stock playback mode is currently replacing the static stock mesh. */
  active: boolean
  /** True when the animation loop is actively advancing time. */
  playing: boolean
  /** True when {ProgramLocked} (`Run`, `Hold`, `Door0`, `Door1`) blocks dry-run simulation. */
  locked: boolean
  /** Speed multiplier (1..50). */
  speed: number
  /** Current simulated time (s). */
  currentTimeSec: number
  /** Total estimated program time (s). */
  totalTimeSec: number
  /** Current 0-based operation index. */
  opIndex: number
  /** Total operation count. */
  opCount: number
  /** Name of the current operation. */
  opName: string
}

export interface SimPlayerHooks {
  getViewer: () => SimViewer | undefined
  onChange?: (state: SimPlayerState) => void
  /** Called after exiting live mode so the display can restore live machine tool pose and SD progress. */
  onExit?: () => void
  now?: () => number
  requestFrame?: (cb: (ts: number) => void) => number
  cancelFrame?: (id: number) => void
  /** Optional cell size override for tests. */
  cellSize?: number
}

export class SimPlayer {
  private model?: GCodeModel
  private stock?: StockBox
  private rapidRates: RapidRates = {
    x: DEFAULT_RAPID * SIM_RAPID_SCALE,
    y: DEFAULT_RAPID * SIM_RAPID_SCALE,
    z: DEFAULT_RAPID * SIM_RAPID_SCALE,
  }
  private jobTime?: JobTime
  private sim?: DexelSimulator

  private active = false
  private playing = false
  private locked = false
  private speed: number = DEFAULT_SIM_SPEED
  private currentTimeSec = 0
  private currentOpIndex = 0
  private rafId?: number
  private lastFrameMs = 0

  private readonly now: () => number
  private readonly requestFrame: (cb: (ts: number) => void) => number
  private readonly cancelFrame: (id: number) => void

  constructor(private readonly hooks: SimPlayerHooks) {
    this.now = hooks.now ?? (() => performance.now());
    this.requestFrame = hooks.requestFrame ?? (cb => requestAnimationFrame(cb));
    this.cancelFrame = hooks.cancelFrame ?? (id => cancelAnimationFrame(id));
  }

  get isActive(): boolean {
    return this.active;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get simulator(): DexelSimulator | undefined {
    return this.sim;
  }

  private canSimulate(): boolean {
    return !this.locked && !!this.model && !!this.stock && this.model.moves.length > 0 && this.model.hasCuts() && !this.model.usesRotaryAxes;
  }

  /** Attaches a loaded program and resolved stock (lazily initializes DexelSimulator on first interaction). */
  load(model: GCodeModel | undefined, stock: StockBox | undefined, rapidRates?: RapidRates) {
    this.exitLive(false);
    this.model = model;
    this.stock = stock;
    if (rapidRates) {
      this.rapidRates = {
        x: rapidRates.x * SIM_RAPID_SCALE,
        y: rapidRates.y * SIM_RAPID_SCALE,
        z: rapidRates.z * SIM_RAPID_SCALE,
      };
    }
    this.jobTime = model && model.moves.length > 0 ? estimateJobTime(model, this.rapidRates) : undefined;
    this.currentTimeSec = 0;
    this.currentOpIndex = 0;
    this.emit();
  }

  /** Clears program & stock and exits live simulation if active. */
  clear() {
    this.load(undefined, undefined);
  }

  /** Enforces [I1] / [R157]: immediately cancels dry-run playback when {ProgramLocked} is true. */
  setProgramLocked(locked: boolean) {
    if (this.locked == locked) {
      return;
    }
    this.locked = locked;
    if (locked && this.active) {
      this.exitLive(true);
    }
    this.emit();
  }

  getState(): SimPlayerState {
    const ops = this.model?.operations ?? [];
    const opIdx = ops.length > 0 ? Math.max(0, Math.min(ops.length - 1, this.currentOpIndex)) : 0;
    return {
      available: this.canSimulate(),
      active: this.active,
      playing: this.playing,
      locked: this.locked,
      speed: this.speed,
      currentTimeSec: this.currentTimeSec,
      totalTimeSec: this.jobTime?.total ?? 0,
      opIndex: opIdx,
      opCount: ops.length,
      opName: ops[opIdx]?.name ?? '',
    };
  }

  private ensureActive(): boolean {
    if (!this.canSimulate()) {
      return false;
    }
    if (this.active && this.sim) {
      return true;
    }
    const viewer = this.hooks.getViewer();
    if (!viewer) {
      return false;
    }
    this.sim = new DexelSimulator(this.model!, this.stock!, {
      rapidRates: this.rapidRates,
      cellSize: this.hooks.cellSize,
    });
    this.active = true;
    viewer.setLiveStockActive(true, this.sim.tileCount);
    this.applyPoseAndTiles(this.sim.getPose());
    return true;
  }

  private applyPoseAndTiles(pose: CutterPose) {
    const viewer = this.hooks.getViewer();
    if (!viewer || !this.sim) {
      return;
    }
    const dirty = this.sim.flushDirtyTiles();
    for (const tile of dirty) {
      viewer.updateLiveStockTile(tile);
    }
    viewer.setToolPosition(pose.x, pose.y, pose.z, pose.tool);
    viewer.setProgress(pose.charOffset);
    this.currentTimeSec = pose.timeSec;
    this.currentOpIndex = pose.opIndex;
  }

  play() {
    if (!this.ensureActive() || !this.sim) {
      return;
    }
    if (this.currentTimeSec >= this.sim.totalTimeSec - 1e-6 && this.sim.totalTimeSec > 0) {
      this.sim.reset();
      this.applyPoseAndTiles(this.sim.getPose());
    }
    if (this.playing) {
      return;
    }
    this.playing = true;
    this.lastFrameMs = this.now();
    this.scheduleNextFrame();
    this.emit();
  }

  pause() {
    if (!this.playing) {
      return;
    }
    this.playing = false;
    this.cancelScheduledFrame();
    this.emit();
  }

  togglePlay() {
    if (this.playing) {
      this.pause();
    } else {
      this.play();
    }
  }

  /** Stops playback, disposes live Dexel meshes, and restores the static finished-stock view. */
  stop() {
    if (!this.active && !this.playing) {
      return;
    }
    this.exitLive(true);
    this.emit();
  }

  private exitLive(notifyExit: boolean) {
    this.playing = false;
    this.cancelScheduledFrame();
    const wasActive = this.active;
    this.active = false;
    this.sim = undefined;
    this.currentTimeSec = 0;
    this.currentOpIndex = 0;
    if (wasActive) {
      this.hooks.getViewer()?.setLiveStockActive(false);
      if (notifyExit) {
        this.hooks.onExit?.();
      }
    }
  }

  cycleSpeed() {
    const idx = SIM_SPEEDS.indexOf(this.speed as typeof SIM_SPEEDS[number]);
    this.speed = SIM_SPEEDS[(idx + 1) % SIM_SPEEDS.length];
    this.emit();
  }

  setSpeed(multiplier: number) {
    if (multiplier > 0 && isFinite(multiplier)) {
      this.speed = multiplier;
      this.emit();
    }
  }

  /** Scrubs to an absolute time in seconds (0..totalTimeSec). */
  scrubTo(timeSec: number) {
    if (!this.ensureActive() || !this.sim) {
      return;
    }
    const pose = this.sim.stepToTime(timeSec);
    this.applyPoseAndTiles(pose);
    if (this.playing && pose.timeSec >= this.sim.totalTimeSec - 1e-6) {
      this.playing = false;
      this.cancelScheduledFrame();
    }
    this.emit();
  }

  /** Scrubs to a normalized fraction in [0, 1]. */
  scrubFraction(fraction: number) {
    const total = this.jobTime?.total ?? 0;
    const f = Math.max(0, Math.min(1, fraction));
    this.scrubTo(f * total);
  }

  /**
   * Skips forward to the start of the next operation (carving all moves up to it immediately),
   * or to the end of the program when on the last operation ([E89]).
   */
  nextOp() {
    if (!this.canSimulate()) {
      return;
    }
    const wasActive = this.active;
    if (!this.ensureActive() || !this.sim || !this.model) {
      return;
    }
    const ops = this.model.operations;
    const curIdx = wasActive ? this.sim.currentOpIndex() : 0;
    if (curIdx + 1 < ops.length) {
      const pose = this.sim.stepToMove(ops[curIdx + 1].startMove);
      this.applyPoseAndTiles(pose);
    } else {
      const pose = this.sim.stepToMove(this.model.moves.length);
      this.applyPoseAndTiles(pose);
      if (this.playing) {
        this.playing = false;
        this.cancelScheduledFrame();
      }
    }
    this.emit();
  }

  /**
   * Skips back to the start of the current operation when more than `PREV_OP_RESTART_SEC` into it,
   * otherwise jumps to the start of the previous operation ([E90]).
   */
  prevOp() {
    if (!this.canSimulate()) {
      return;
    }
    const wasActive = this.active;
    if (!this.ensureActive() || !this.sim || !this.model) {
      return;
    }
    const ops = this.model.operations;
    if (ops.length == 0) {
      return;
    }
    if (!wasActive) {
      // Entering live mode from static finished view via Prev Op: jump to start of last op
      const targetIdx = ops.length - 1;
      const pose = this.sim.stepToMove(ops[targetIdx].startMove);
      this.applyPoseAndTiles(pose);
      this.emit();
      return;
    }
    const curPose = this.sim.getPose();
    const curIdx = curPose.opIndex;
    const opStartSec = this.sim.opStartTimeSec(curIdx);
    const atEnd = curPose.moveIndex >= this.model.moves.length;
    if ((atEnd || curPose.timeSec - opStartSec > PREV_OP_RESTART_SEC) && curPose.moveIndex > ops[curIdx].startMove) {
      const pose = this.sim.stepToMove(ops[curIdx].startMove);
      this.applyPoseAndTiles(pose);
    } else if (curIdx > 0) {
      const pose = this.sim.stepToMove(ops[curIdx - 1].startMove);
      this.applyPoseAndTiles(pose);
    } else {
      const pose = this.sim.stepToMove(0);
      this.applyPoseAndTiles(pose);
    }
    this.emit();
  }

  private scheduleNextFrame() {
    this.cancelScheduledFrame();
    this.rafId = this.requestFrame((ts) => this.onFrame(ts));
  }

  private cancelScheduledFrame() {
    if (this.rafId != undefined) {
      this.cancelFrame(this.rafId);
      this.rafId = undefined;
    }
  }

  private onFrame(ts: number) {
    this.rafId = undefined;
    if (!this.playing || !this.sim || !this.active) {
      return;
    }
    const nowMs = isFinite(ts) && ts > 0 ? ts : this.now();
    const dtSec = Math.max(0, Math.min(MAX_FRAME_DT_SEC, (nowMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = nowMs;
    const nextTime = Math.min(this.sim.totalTimeSec, this.currentTimeSec + dtSec * this.speed);
    const pose = this.sim.stepToTime(nextTime);
    this.applyPoseAndTiles(pose);
    if (pose.timeSec >= this.sim.totalTimeSec - 1e-6) {
      this.playing = false;
      this.emit();
      return;
    }
    this.emit();
    this.scheduleNextFrame();
  }

  private emit() {
    this.hooks.onChange?.(this.getState());
  }
}
