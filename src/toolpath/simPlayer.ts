import {GCodeModel, Move, Tool} from './gcodeModel';
import {StockBox} from './stockBox';
import {CutterPose, DexelSimulator, DexelTileMesh} from './dexelSim';
import {DEFAULT_RAPID, estimateJobTime, JobTime, RapidRates} from './jobTime';
import {MoveLoads} from './cutLoad';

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
  /** True when passive live Dexel carving is tracking a running SD job ([R157]). */
  liveRunning: boolean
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
  /** True when cutting loads are known for the program ([R160]). */
  hasLoads: boolean
  /** Load of the current move while playback is active ([R166]). */
  load?: { power: number, mrr: number, moveIndex: number }
  /** Top of the load colour scale (W). */
  loadMax: number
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
  private liveRun = false
  private locked = false
  private speed: number = DEFAULT_SIM_SPEED
  private currentTimeSec = 0
  private currentOpIndex = 0
  private rafId?: number
  private lastFrameMs = 0
  private loads?: MoveLoads
  private currentMove = 0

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

  /** True while passive live Dexel carving is tracking a running machine job ([R157]). */
  get isLiveRunning(): boolean {
    return this.liveRun;
  }

  get simulator(): DexelSimulator | undefined {
    return this.sim;
  }

  private hasCuttableModel(): boolean {
    if (!this.model || !this.stock || this.model.moves.length == 0 || this.model.usesRotaryAxes) {
      return false;
    }
    return this.model.hasCuts()
      || (this.stock.top > 0 && this.model.moves.some(m => Math.min(m.z0, m.z1) < this.stock!.top - 1e-6));
  }

  private canSimulate(): boolean {
    return !this.locked && this.hasCuttableModel();
  }

  /** Attaches a loaded program and resolved stock (lazily initializes DexelSimulator on first interaction). */
  load(model: GCodeModel | undefined, stock: StockBox | undefined, rapidRates?: RapidRates) {
    this.stopLiveRun();
    this.exitLive(false);
    this.model = model;
    this.stock = stock;
    this.loads = undefined;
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

  /** Sets the program's per-move cutting loads ([R160]) for the gauge, the chart and the hot spots. */
  setLoads(loads: MoveLoads | undefined) {
    this.loads = loads && this.model && loads.power.length == this.model.moves.length ? loads : undefined;
    this.emit();
  }

  get moveLoads(): MoveLoads | undefined {
    return this.loads;
  }

  /** The loaded program (for the load chart). */
  get program(): GCodeModel | undefined {
    return this.model;
  }

  /** The playback timeline: cumulative time (s) at the end of each move, rapids slowed ([R156]). */
  get timeline(): JobTime | undefined {
    return this.jobTime;
  }

  private newSimulator(): DexelSimulator {
    return new DexelSimulator(this.model!, this.stock!, {
      rapidRates: this.rapidRates,
      cellSize: this.hooks.cellSize,
    });
  }

  /** Enforces [I1] / [R157]: cancels dry-run playback when locked; ends passive live carving on unlock. */
  setProgramLocked(locked: boolean) {
    if (this.locked == locked) {
      return;
    }
    this.locked = locked;
    if (locked && this.active) {
      this.exitLive(true);
    }
    if (!locked && this.liveRun) {
      this.stopLiveRun();
    }
    this.emit();
  }

  /**
   * Starts passive live Dexel carving synced to the running machine ([R157]): resets stock to uncut
   * and activates live tile meshes while keeping `#sim-controls` hidden and leaving tool position /
   * path progress under the controller's live telemetry.
   */
  startLiveRun(): boolean {
    if (!this.locked || !this.hasCuttableModel()) {
      return false;
    }
    if (this.liveRun && this.sim) {
      return true;
    }
    const viewer = this.hooks.getViewer();
    if (!viewer) {
      return false;
    }
    if (this.active) {
      this.exitLive(true);
    }
    this.sim = this.newSimulator();
    this.liveRun = true;
    this.currentTimeSec = 0;
    this.currentOpIndex = 0;
    this.currentMove = 0;
    viewer.setLiveStockActive(true, this.sim.tileCount);
    for (const tile of this.sim.flushDirtyTiles()) {
      viewer.updateLiveStockTile(tile);
    }
    this.emit();
    return true;
  }

  /**
   * Advances passive live carving to match the machine's current work position and SD percent.
   * Bounds matching strictly by `sdPercent` (FluidNC's file read pointer is always at or ahead of
   * physical execution), enforces tight XY/Z tolerances and sequential first-cluster matching so
   * close radial stepovers, shallow Z stepdowns, and shared retract points never jump ahead to
   * later passes or the end of the program.
   */
  syncLiveRun(
    sdPercent: number,
    pos?: {x: number, y: number, z: number},
    opts?: {paused?: boolean, activeToolNumber?: number},
  ) {
    if (!this.liveRun || !this.sim || !this.model) {
      return;
    }
    const viewer = this.hooks.getViewer();
    if (!viewer) {
      return;
    }
    const moves = this.model.moves;
    if (moves.length == 0) {
      return;
    }
    const curIdx = this.sim.moveIndex;
    const curT = this.sim.moveT;
    if (curIdx >= moves.length) {
      return;
    }
    const sdMaxIdx = sdPercent > 0 ? moveIndexForOffset(moves, (sdPercent / 100) * this.model.length) : curIdx;
    const activeTool = opts?.activeToolNumber && opts.activeToolNumber > 0 ? opts.activeToolNumber : undefined;
    let advanced = false;

    const matchRange = (startIdx: number, endIdx: number, xyTol: number): {idx: number, t: number} | undefined => {
      const tol2 = xyTol * xyTol;
      let bestIdx = -1;
      let bestT = 0;
      let bestD2 = tol2;
      let inCluster = false;
      for (let i = startIdx; i <= endIdx; i++) {
        const mv = moves[i];
        if (activeTool != undefined && mv.tool.number != undefined && mv.tool.number != activeTool) {
          if (inCluster) {
            break;
          }
          continue;
        }
        const minT = i == curIdx ? curT : 0;
        const hit = closestPointOnMove(mv, pos!.x, pos!.y, pos!.z, minT);
        const matched = hit.d2 <= tol2 && hit.dz <= LIVE_Z_TOL_MM;
        if (matched) {
          inCluster = true;
          if (hit.d2 < bestD2 - 1e-6) {
            bestD2 = hit.d2;
            bestIdx = i;
            bestT = hit.t;
          }
        } else if (inCluster) {
          // Left the contiguous group of moves touching `pos`: never skip over gaps to a later pass/Z-level.
          break;
        }
      }
      return bestIdx >= 0 ? {idx: bestIdx, t: bestT} : undefined;
    };

    if (pos) {
      // SD file offset is an upper bound (planner buffer reads ahead), never search +64 moves past it.
      const sdLimit = sdPercent > 0
        ? Math.min(moves.length - 1, Math.max(curIdx, sdMaxIdx + 2))
        : Math.min(moves.length - 1, curIdx + LIVE_NO_SD_LOOKAHEAD);
      const nearEnd = Math.min(sdLimit, curIdx + LIVE_LOOKAHEAD_MOVES);
      const match = matchRange(curIdx, nearEnd, LIVE_MATCH_TOL_MM)
        ?? (sdLimit > nearEnd ? matchRange(nearEnd + 1, sdLimit, LIVE_CATCHUP_TOL_MM) : undefined);
      if (match) {
        this.sim.advanceToMoveFraction(match.idx, match.t);
        advanced = true;
      }
    }

    if (!advanced && !opts?.paused && sdPercent > 0 && sdMaxIdx > curIdx + LIVE_BUFFER_LAG_MOVES) {
      // Conservative catch-up behind FluidNC's planner buffer; never cross an active tool boundary
      // or snap to 100% while the planner buffer may still be executing the final moves.
      let target = sdMaxIdx - LIVE_BUFFER_LAG_MOVES;
      if (activeTool != undefined) {
        while (target > curIdx && moves[target].tool.number != undefined && moves[target].tool.number != activeTool) {
          target--;
        }
      }
      if (target > curIdx) {
        this.sim.advanceToMoveFraction(target, 1);
      }
    }

    for (const tile of this.sim.flushDirtyTiles()) {
      viewer.updateLiveStockTile(tile);
    }
    const pose = this.sim.getPose();
    if (pose.timeSec != this.currentTimeSec || pose.moveIndex != this.currentMove || pose.opIndex != this.currentOpIndex) {
      this.currentTimeSec = pose.timeSec;
      this.currentOpIndex = pose.opIndex;
      this.currentMove = pose.moveIndex;
      this.emit();
    }
  }

  /** Ends passive live carving and restores the static finished-stock mesh. */
  stopLiveRun() {
    if (!this.liveRun) {
      return;
    }
    this.liveRun = false;
    this.sim = undefined;
    this.currentTimeSec = 0;
    this.currentOpIndex = 0;
    this.currentMove = 0;
    this.hooks.getViewer()?.setLiveStockActive(false);
  }

  getState(): SimPlayerState {
    const ops = this.model?.operations ?? [];
    const opIdx = ops.length > 0 ? Math.max(0, Math.min(ops.length - 1, this.currentOpIndex)) : 0;
    const loads = this.loads;
    const mi = this.currentMove;
    return {
      available: this.canSimulate(),
      active: this.active,
      liveRunning: this.liveRun,
      playing: this.playing,
      locked: this.locked,
      speed: this.speed,
      currentTimeSec: this.currentTimeSec,
      totalTimeSec: this.jobTime?.total ?? 0,
      opIndex: opIdx,
      opCount: ops.length,
      opName: ops[opIdx]?.name ?? '',
      hasLoads: !!loads,
      loadMax: loads?.scaleMax ?? 1,
      ...(loads && this.active ? {
        load: mi < loads.power.length ? {power: loads.power[mi], mrr: loads.mrr[mi], moveIndex: mi} : {power: 0, mrr: 0, moveIndex: mi},
      } : {}),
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
    this.sim = this.newSimulator();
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
    this.currentMove = pose.moveIndex;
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
    this.currentMove = 0;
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

  /** Pauses and jumps live playback to the start of move `moveIndex` (a hot spot, [R165]). */
  jumpToMove(moveIndex: number) {
    if (!this.ensureActive() || !this.sim) {
      return;
    }
    this.playing = false;
    this.cancelScheduledFrame();
    this.applyPoseAndTiles(this.sim.stepToMove(moveIndex));
    this.emit();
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

/** Max 3D distance (mm) from reported live WPos to a toolpath move to snap live carving to it. */
const LIVE_MATCH_TOL_MM = 0.75;
/** Tighter 3D distance (mm) when catching up beyond the immediate sequential window. */
const LIVE_CATCHUP_TOL_MM = 0.5;
/** Max vertical distance (mm) so shallow Z stepdowns never match the next Z level. */
const LIVE_Z_TOL_MM = 0.35;
/** Immediate forward search window (moves) for sequential live-position matching. */
const LIVE_LOOKAHEAD_MOVES = 32;
/** Max forward lookahead (moves) when SD percent is still 0 at job start. */
const LIVE_NO_SD_LOOKAHEAD = 12;
/** Conservative motion-buffer lag (moves) for the SD-percent fallback when WPos does not match. */
const LIVE_BUFFER_LAG_MOVES = 32;

function moveIndexForOffset(moves: Move[], charOffset: number): number {
  let lo = 0, hi = moves.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((moves[mid].end ?? 0) <= charOffset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function closestPointOnMove(m: Move, px: number, py: number, pz: number, minT: number): {t: number, d2: number, dz: number} {
  if (m.arc) {
    const {cx, cy, r, a0, sweep} = m.arc;
    const ang = Math.atan2(py - cy, px - cx);
    let t: number;
    if (Math.abs(sweep) >= 2 * Math.PI - 1e-6 && Math.abs(m.z1 - m.z0) > 1e-4) {
      // Multi-turn or full-turn helix: use Z to select turn, then refine angle within that turn
      const tz = Math.max(minT, Math.min(1, (pz - m.z0) / (m.z1 - m.z0)));
      const expected = a0 + sweep * tz;
      let diff = ((ang - expected + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
      t = Math.max(minT, Math.min(1, (expected + diff - a0) / sweep));
    } else {
      const fullCircle = Math.abs(sweep) >= 2 * Math.PI - 1e-3;
      let delta = ang - a0;
      if (sweep >= 0) {
        delta = ((delta % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        if (delta > sweep && delta - sweep > 2 * Math.PI - delta) {
          delta = 0;
        }
      } else {
        delta = ((delta % (2 * Math.PI)) - 2 * Math.PI) % (2 * Math.PI);
        if (delta < sweep && sweep - delta > delta + 2 * Math.PI) {
          delta = 0;
        }
      }
      t = Math.abs(sweep) > 1e-9 ? Math.max(minT, Math.min(1, delta / sweep)) : 1;
      // On a full 360° circle, a tiny angle behind a0 wraps to ~1.0; keep it at minT instead of completing the circle.
      if (fullCircle && t - minT > 0.75) {
        t = minT;
      }
    }
    const a = a0 + sweep * t;
    const qx = cx + r * Math.cos(a);
    const qy = cy + r * Math.sin(a);
    const qz = m.z0 + (m.z1 - m.z0) * t;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return {t, d2: dx * dx + dy * dy + dz * dz, dz: Math.abs(dz)};
  }
  const dx = m.x1 - m.x0, dy = m.y1 - m.y0, dz = m.z1 - m.z0;
  const len2 = dx * dx + dy * dy + dz * dz;
  const rawT = len2 > 1e-12 ? ((px - m.x0) * dx + (py - m.y0) * dy + (pz - m.z0) * dz) / len2 : 1;
  const t = Math.max(minT, Math.min(1, rawT));
  const ex = px - (m.x0 + dx * t);
  const ey = py - (m.y0 + dy * t);
  const ez = pz - (m.z0 + dz * t);
  return {t, d2: ex * ex + ey * ey + ez * ez, dz: Math.abs(ez)};
}
