import {Coordinate} from '../events/eventbus';
import {buildModel} from './gcodeModel';
import {StockBox} from './stockBox';
import {DEFAULT_SIM_SPEED, SIM_RAPID_SCALE, SIM_SPEEDS, SimPlayer, SimPlayerState, SimViewer} from './simPlayer';
import {DEFAULT_MATERIAL, MoveLoads} from './cutLoad';

const ORIGIN = new Coordinate(0, 0, 0);

const MULTI_OP = [
  '(STOCK L=60 W=40 H=15)',
  'G21 G90',
  '(TOOL T1 TYPE=FLAT D=6)',
  '(OP Rough)',
  'G0 Z5',
  'G0 X10 Y10',
  'G1 Z-2 F300',
  'G1 X50 Y10 F600',   // 40 mm @ 600 mm/min = 4 s
  'G0 Z5',
  '(TOOL T2 TYPE=BALL D=4)',
  'T2 M6',
  '(OP Finish)',
  'G0 X10 Y25',
  'G1 Z-3 F300',
  'G1 X50 Y25 F600',   // 40 mm @ 600 mm/min = 4 s
  'G0 Z5',
  'M30',
].join('\n');

const STOCK: StockBox = {x0: 0, y0: 0, x1: 60, y1: 40, top: 0, bottom: -15};

function makeHarness() {
  const viewer: SimViewer = {
    setLiveStockActive: jest.fn(),
    updateLiveStockTile: jest.fn(),
    setToolPosition: jest.fn(),
    setProgress: jest.fn(),
  };
  let clockMs = 1000;
  let nextId = 1;
  const frames = new Map<number, (ts: number) => void>();
  const states: SimPlayerState[] = [];
  const onExit = jest.fn();
  const player = new SimPlayer({
    getViewer: () => viewer,
    onChange: s => states.push(s),
    onExit,
    now: () => clockMs,
    requestFrame: cb => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: id => {
      frames.delete(id);
    },
    cellSize: 1.0,
  });
  const tick = (deltaMs: number) => {
    clockMs += deltaMs;
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) {
      cb(clockMs);
    }
  };
  return {viewer, player, states, onExit, tick, frames};
}

describe('SimPlayer [R156] [R157]', () => {
  test('[R156] play/pause, speed cycling, tool profile swap, and progress greying', () => {
    const {viewer, player, tick} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    expect(model.operations).toHaveLength(2);
    player.load(model, STOCK);

    expect(player.getState().available).toBe(true);
    expect(player.getState().active).toBe(false);
    expect(player.getState().speed).toBe(DEFAULT_SIM_SPEED);

    // Cycle through all speed presets
    const seen = [player.getState().speed];
    for (let i = 1; i < SIM_SPEEDS.length; i++) {
      player.cycleSpeed();
      seen.push(player.getState().speed);
    }
    expect(new Set(seen)).toEqual(new Set(SIM_SPEEDS));
    player.setSpeed(10);

    // Play activates live stock and advances time at 10x speed
    player.play();
    expect(player.isActive).toBe(true);
    expect(player.isPlaying).toBe(true);
    expect(viewer.setLiveStockActive).toHaveBeenCalledWith(true, expect.any(Number));

    tick(100);  // 0.1s * 10x = 1.0s simulated
    expect(player.getState().currentTimeSec).toBeCloseTo(1.0, 2);
    expect(viewer.updateLiveStockTile).toHaveBeenCalled();

    // Pause stops advancing without leaving live mode
    player.pause();
    expect(player.isPlaying).toBe(false);
    expect(player.isActive).toBe(true);
    const pausedTime = player.getState().currentTimeSec;
    tick(100);
    expect(player.getState().currentTimeSec).toBe(pausedTime);

    // Resume and play to completion -> swaps to T2 ball tool and reaches end
    player.setSpeed(50);
    player.play();
    for (let i = 0; i < 10 && player.isPlaying; i++) {
      tick(50);
    }
    expect(player.isPlaying).toBe(false);
    expect(player.getState().currentTimeSec).toBeCloseTo(player.getState().totalTimeSec, 3);
    const toolCalls = (viewer.setToolPosition as jest.Mock).mock.calls;
    expect(toolCalls.some(c => c[3].number == 1 && c[3].shape == 'flat')).toBe(true);
    expect(toolCalls.some(c => c[3].number == 2 && c[3].shape == 'ball')).toBe(true);
    expect(viewer.setProgress).toHaveBeenLastCalledWith(model.length);
  });

  test('[E89] [R156] nextOp carves Op 1 completely and positions cutter at Op 2 with Op 2 tool', () => {
    const {viewer, player} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    player.nextOp();
    const st = player.getState();
    expect(st.active).toBe(true);
    expect(st.opIndex).toBe(1);
    expect(st.opName).toBe('Finish');

    // Op 1 slot (Y=10) is carved, Op 2 slot (Y=25) is still uncut
    expect(player.simulator!.columnIntervalsAt(30, 10)[0][1]).toBeCloseTo(-2, 1);
    expect(player.simulator!.columnIntervalsAt(30, 25)[0][1]).toBeCloseTo(0, 1);
    // Cutter swapped to T2 ball tool
    const lastToolCall = (viewer.setToolPosition as jest.Mock).mock.calls.slice(-1)[0];
    expect(lastToolCall[3].number).toBe(2);
    expect(lastToolCall[3].shape).toBe('ball');

    // Next op on the last op finishes carving the program (ball R=2 at Y=25, cell center Y=25.5 -> Z = -3 + (2 - sqrt(4-0.25)) ≈ -2.936)
    player.nextOp();
    expect(player.simulator!.columnIntervalsAt(30, 25)[0][1]).toBeCloseTo(-3 + (2 - Math.sqrt(4 - 0.25)), 2);
    expect(player.getState().currentTimeSec).toBeCloseTo(player.getState().totalTimeSec, 3);
  });

  test('[E90] [R156] prevOp restarts current op past 0.5 s and jumps to previous op within 0.5 s', () => {
    const {player} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    // Jump to Op 2 start, then scrub 2 seconds into Op 2
    player.nextOp();
    const op2Start = player.getState().currentTimeSec;
    player.scrubTo(op2Start + 2.0);
    expect(player.getState().opIndex).toBe(1);
    expect(player.getState().currentTimeSec).toBeCloseTo(op2Start + 2.0, 2);

    // First prevOp (> 0.5s into Op 2) restarts Op 2
    player.prevOp();
    expect(player.getState().opIndex).toBe(1);
    expect(player.getState().currentTimeSec).toBeCloseTo(op2Start, 2);

    // Second prevOp (at Op 2 start, <= 0.5s) jumps back to Op 1 start
    player.prevOp();
    expect(player.getState().opIndex).toBe(0);
    expect(player.getState().currentTimeSec).toBeCloseTo(0, 2);
  });

  test('[R156] stop() disposes live stock and calls onExit to restore static view', () => {
    const {viewer, player, onExit} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    player.play();
    expect(player.isActive).toBe(true);
    player.stop();

    expect(player.isActive).toBe(false);
    expect(player.isPlaying).toBe(false);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  test('[E91] [R157] [I1] setProgramLocked(true) immediately stops playback and blocks interactions', () => {
    const {viewer, player, onExit, tick} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    player.play();
    tick(50);
    expect(player.isActive).toBe(true);
    expect(player.isPlaying).toBe(true);

    // Controller enters Run -> {ProgramLocked} becomes true
    player.setProgramLocked(true);
    expect(player.isActive).toBe(false);
    expect(player.isPlaying).toBe(false);
    expect(player.getState().available).toBe(false);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
    expect(onExit).toHaveBeenCalledTimes(1);

    // Playback commands are blocked while locked
    player.play();
    player.nextOp();
    player.prevOp();
    player.scrubFraction(0.5);
    expect(player.isActive).toBe(false);

    // Unlocking makes playback bar available again
    player.setProgramLocked(false);
    expect(player.getState().available).toBe(true);
  });

  test('[R156] G0 rapids animate at half the machine rapid rate (SIM_RAPID_SCALE = 0.5)', () => {
    expect(SIM_RAPID_SCALE).toBe(0.5);
    const {player} = makeHarness();
    const gcode = [
      '(STOCK L=120 W=40 H=10)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      'G0 X100 Y0 Z5',   // 100 mm rapid @ 2500 mm/min (half of 5000) = 2.4 s
      'G1 Z-1 F600',     // 6 mm @ 600 = 0.6 s
      'M30',
    ].join('\n');
    const model = buildModel(gcode, new Coordinate(0, 0, 5));
    player.load(model, {x0: 0, x1: 120, y0: -20, y1: 20, top: 0, bottom: -10}, {x: 5000, y: 5000, z: 5000});
    expect(player.getState().totalTimeSec).toBeCloseTo(2.4 + 0.6, 2);
  });

  test('[E91] [R157] passive live-run carving tracks live work position and SD progress, then restores static stock on unlock', () => {
    const {viewer, player} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    player.setProgramLocked(true);
    expect(player.startLiveRun()).toBe(true);
    expect(player.isLiveRunning).toBe(true);
    expect(player.isActive).toBe(false);  // live tool/progress still owned by controller telemetry
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(true, expect.any(Number));
    const topZ = (x: number, y: number) => {
      const ivs = player.simulator!.columnIntervalsAt(x, y);
      return ivs.length ? ivs[ivs.length - 1][1] : STOCK.bottom;
    };
    expect(topZ(25, 10)).toBeCloseTo(0, 3);  // uncut stock at start

    // Machine cuts halfway along Op 1 (G1 X40 Y10 at Z-2) -> carves up to X=25, leaves X=35 uncut
    (viewer.updateLiveStockTile as jest.Mock).mockClear();
    player.syncLiveRun(45, {x: 25, y: 10, z: -2});
    expect(viewer.updateLiveStockTile).toHaveBeenCalled();
    expect(player.getState().liveRunning).toBe(true);
    const midTime = player.getState().currentTimeSec;
    expect(midTime).toBeGreaterThan(0);
    expect(topZ(20, 10)).toBeCloseTo(-2, 1);
    expect(topZ(35, 10)).toBeCloseTo(0, 3);

    // Machine finishes Op 1 at X=40 -> X=35 is now carved and live time advances
    player.syncLiveRun(60, {x: 40, y: 10, z: -2});
    expect(player.getState().currentTimeSec).toBeGreaterThan(midTime);
    expect(topZ(35, 10)).toBeCloseTo(-2, 1);

    // Returning to Idle exits live run and restores static finished stock
    player.setProgramLocked(false);
    expect(player.isLiveRunning).toBe(false);
    expect(player.getState().liveRunning).toBe(false);
    expect(player.getState().currentTimeSec).toBe(0);
    expect(viewer.setLiveStockActive).toHaveBeenLastCalledWith(false);
    expect(player.getState().available).toBe(true);
  });

  test('[R157] live carving never jumps ahead across close stepovers, shallow Z stepdowns, tool changes, or 100% SD buffer lead', () => {
    // Op 1 (T1) followed by Op 2 (T2) with 1.0 mm radial stepover and 1.4 mm Z stepdowns + shared (0,0,5) retracts
    const gcode = [
      '(STOCK L=60 W=40 H=15)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      'T1 M6',
      'M3 S10000',
      '(OP Op 1)',
      'G0 Z25',
      'G0 X0 Y0',
      'G0 Z5',
      'G1 Z-2 F300',
      'G1 X20 Y0 F600',
      'G0 Z5',
      'G0 Z25',
      '(TOOL T2 TYPE=FLAT D=6)',
      'T2 M6',
      'M3 S6000',
      '(OP Op 2)',
      'G0 X0 Y0',
      'G0 Z5',
      'G0 X10 Y10',
      // Z level 1: Z = -4.0, two passes 1.0 mm apart
      'G1 Z-4 F300',
      'G1 X30 Y10 F400',
      'G1 X30 Y11 F400',
      'G1 X10 Y11 F400',
      // Z level 2: Z = -5.4 (ΔZ = 1.4 mm), same XY
      'G1 X10 Y10 F400',
      'G1 Z-5.4 F300',
      'G1 X30 Y10 F400',
      'G1 X30 Y11 F400',
      'G1 X10 Y11 F400',
      // Z level 3: Z = -6.8 (ΔZ = 1.4 mm), same XY + shared retract
      'G1 X10 Y10 F400',
      'G1 Z-6.8 F300',
      'G1 X30 Y10 F400',
      'G1 X10 Y11 F400',
      'G0 Z5',
      'G0 X0 Y0',
      'G0 Z25',
      'M5',
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: -5, x1: 55, y0: -10, y1: 30, top: 0, bottom: -15};
    const {player} = makeHarness();
    const model = buildModel(gcode, new Coordinate(0, 0, 25));
    player.load(model, stock);
    player.setProgramLocked(true);
    player.startLiveRun();

    const op2Start = model.operations[1].startMove;

    // During Op 1 at Z=25 retract with T1 loaded (even if SD buffer read ahead), never jump into Op 2 or program end
    player.syncLiveRun(55, {x: 20, y: 0, z: 25}, {activeToolNumber: 1});
    expect(player.simulator!.moveIndex).toBeLessThan(op2Start);

    // Paused in Hold during T2 M6 at tool-change height: never advance via SD fallback
    const beforeHold = player.simulator!.moveIndex;
    player.syncLiveRun(84, {x: 0, y: 0, z: 40}, {paused: true, activeToolNumber: 1});
    expect(player.simulator!.moveIndex).toBe(beforeHold);

    // Op 2 starts with T2 at Z=5 (shared with end retract!) while SD buffer is already at 84%:
    // must NOT jump to Op 2's final G0 Z5 or carve Z levels 1/2/3 prematurely!
    player.syncLiveRun(84, {x: 0, y: 0, z: 5}, {activeToolNumber: 2});
    expect(player.getState().currentTimeSec).toBeLessThan(player.getState().totalTimeSec * 0.5);

    // Cutting Z level 1 pass 1 at X=15 Y=10 Z=-4.0 while SD buffer already hit 100%:
    // must stay on Z level 1 (must NOT jump to Z=-5.4 / -6.8 or snap to 100% end of graph!)
    player.syncLiveRun(100, {x: 15, y: 10, z: -4}, {activeToolNumber: 2});
    const topZ = (x: number, y: number) => {
      const ivs = player.simulator!.columnIntervalsAt(x, y);
      return ivs.length ? ivs[ivs.length - 1][1] : stock.bottom;
    };
    expect(topZ(15, 10)).toBeCloseTo(-4, 0);
    expect(topZ(28, 10)).toBeCloseTo(0, 2);  // ahead of cutter on pass 1 is still uncut!
    expect(player.getState().currentTimeSec).toBeLessThan(player.getState().totalTimeSec * 0.65);

    // Even if a single report misses the path while sdPercent is 100%, must NOT snap to moves.length
    const beforeMiss = player.simulator!.moveIndex;
    player.syncLiveRun(100, {x: 0, y: 25, z: -4}, {activeToolNumber: 2});
    expect(player.simulator!.moveIndex).toBe(beforeMiss);
  });

  test('[R157] full 360-degree arc at start angle does not wrap to t=1 and pre-carve the whole circle', () => {
    const gcode = [
      '(STOCK L=40 W=40 H=10)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      'G0 Z5',
      'G0 X10 Y0',
      'G1 Z-2 F300',
      'G3 X10 Y0 I-10 J0 F600',
      'G0 Z5',
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: -20, x1: 20, y0: -20, y1: 20, top: 0, bottom: -10};
    const {player} = makeHarness();
    const model = buildModel(gcode, new Coordinate(0, 0, 5));
    player.load(model, stock);
    player.setProgramLocked(true);
    player.startLiveRun();

    // Slightly behind start angle (10, -0.02) on CCW 360° circle: must stay near t=0, not carve opposite side (-10, 0)
    player.syncLiveRun(95, {x: 10, y: -0.02, z: -2});
    const topZ = (x: number, y: number) => {
      const ivs = player.simulator!.columnIntervalsAt(x, y);
      return ivs.length ? ivs[ivs.length - 1][1] : stock.bottom;
    };
    expect(topZ(-10, 0)).toBeCloseTo(0, 2);
    expect(player.getState().currentTimeSec).toBeLessThan(player.getState().totalTimeSec * 0.4);

    // Advancing around CCW to (0, 10) carves the first quarter and advances the cursor cleanly
    player.syncLiveRun(95, {x: 0, y: 10, z: -2});
    expect(topZ(7, 7)).toBeCloseTo(-2, 1);
    expect(topZ(-10, 0)).toBeCloseTo(0, 2);
  });
});

describe('SimPlayer cutting load [R165] [R166]', () => {
  /** Distinct per-move loads: power i + 1 W, MRR 10 × that. */
  function fakeLoads(n: number): MoveLoads {
    const power = Float32Array.from({length: n}, (_, i) => i + 1);
    return {
      material: DEFAULT_MATERIAL, volume: Float64Array.from(power), seconds: new Float64Array(n).fill(1),
      mrr: power.map(p => p * 10), power, engagement: new Float32Array(n), scaleMax: n,
    };
  }

  test('[R166] the current move\'s load follows playback', () => {
    const {player, states, tick} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);
    expect(player.getState().hasLoads).toBe(false);
    // loads of another program are ignored
    player.setLoads(fakeLoads(model.moves.length + 1));
    expect(player.getState().hasLoads).toBe(false);
    const loads = fakeLoads(model.moves.length);
    player.setLoads(loads);
    expect(player.getState()).toMatchObject({hasLoads: true, loadMax: model.moves.length});
    expect(player.getState().load).toBeUndefined();  // not playing: `— W`

    player.play();
    states.length = 0;
    for (let k = 0; k < 40 && player.isPlaying; k++) {
      tick(100);
    }
    const seen = states.filter(s => s.load).map(s => s.load!);
    expect(seen.length).toBeGreaterThan(5);
    for (const l of seen) {
      if (l.moveIndex < model.moves.length) {
        expect(l.power).toBe(loads.power[l.moveIndex]);
        expect(l.mrr).toBe(loads.mrr[l.moveIndex]);
      }
    }
    expect(new Set(seen.map(l => l.power)).size).toBeGreaterThan(2);
    player.stop();
    expect(player.getState().load).toBeUndefined();
  });

  test('[E100] [R165] jumpToMove pauses and puts the cutter at the start of that move', () => {
    const {viewer, player} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);
    player.setLoads(fakeLoads(model.moves.length));
    player.play();
    const target = model.moves.findIndex(m => m.line == 15);  // the Finish pass
    player.jumpToMove(target);
    expect(player.isPlaying).toBe(false);
    expect(player.isActive).toBe(true);
    const s = player.getState();
    expect(s.opName).toBe('Finish');
    expect(s.load!.moveIndex).toBe(target);
    const m = model.moves[target];
    expect((viewer.setToolPosition as jest.Mock).mock.calls.slice(-1)[0].slice(0, 3)).toEqual([m.x0, m.y0, m.z0]);
    // jumping back to an earlier move works too
    player.jumpToMove(target - 4);
    expect(player.getState().load!.moveIndex).toBe(target - 4);
  });

  test('[R166] the chart reads the program and the playback timeline from the player', () => {
    const {player} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);
    expect(player.program).toBe(model);
    const timeline = player.timeline!;
    expect(timeline.cumulative).toHaveLength(model.moves.length);
    expect(timeline.total).toBeCloseTo(player.getState().totalTimeSec, 9);
    // a new program drops the loads of the previous one
    player.setLoads(fakeLoads(model.moves.length));
    player.load(model, STOCK);
    expect(player.getState().hasLoads).toBe(false);
  });
});

describe('SimPlayer edge cases [R156] [R157]', () => {
  test('[R156] handles play/pause/togglePlay/stop/scrub/op-navigation edge cases and replay from end', () => {
    const {player, tick, frames} = makeHarness();
    const model = buildModel(MULTI_OP, ORIGIN);
    player.load(model, STOCK);

    // No-ops before active
    player.pause();
    player.stop();
    player.setProgramLocked(false); // already false
    player.setSpeed(0);
    player.setSpeed(NaN);
    expect(player.getState().speed).toBe(DEFAULT_SIM_SPEED);

    // prevOp from static view jumps to start of last op
    player.prevOp();
    expect(player.isActive).toBe(true);
    expect(player.getState().opIndex).toBe(1);
    // prevOp at Op 0 stays at move 0
    player.prevOp();
    expect(player.getState().opIndex).toBe(0);
    player.prevOp();
    expect(player.getState().currentTimeSec).toBe(0);

    // togglePlay plays and pauses; play() while already playing is a no-op
    player.togglePlay();
    expect(player.isPlaying).toBe(true);
    player.play();
    expect(player.isPlaying).toBe(true);
    player.togglePlay();
    expect(player.isPlaying).toBe(false);

    // nextOp while playing on last op stops playback at end
    player.nextOp(); // Op 2
    player.play();
    player.nextOp(); // end of program
    expect(player.isPlaying).toBe(false);
    expect(player.getState().currentTimeSec).toBeCloseTo(player.getState().totalTimeSec, 3);

    // play() from end resets to t=0 and replays
    player.play();
    expect(player.isPlaying).toBe(true);
    expect(player.getState().currentTimeSec).toBe(0);

    // scrubTo end while playing stops playback
    player.scrubFraction(1.5); // clamped to 1
    expect(player.isPlaying).toBe(false);
    expect(player.getState().currentTimeSec).toBeCloseTo(player.getState().totalTimeSec, 3);

    // onFrame with ts <= 0 falls back to now()
    player.scrubFraction(0);
    player.play();
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) cb(0);
    expect(player.isPlaying).toBe(true);
    tick(50);

    // clear() exits and marks unavailable
    player.clear();
    expect(player.getState().available).toBe(false);
    expect(player.moveLoads).toBeUndefined();
    player.jumpToMove(0); // no-op when unavailable
  });

  test('[R156] [R157] handles rotary programs, elevated stock top > 0, missing viewer, and default rAF hooks', () => {
    // Missing viewer -> ensureActive / startLiveRun return false
    const noViewer = new SimPlayer({getViewer: () => undefined});
    const model = buildModel(MULTI_OP, ORIGIN);
    noViewer.load(model, STOCK);
    noViewer.play();
    expect(noViewer.isActive).toBe(false);
    noViewer.setProgramLocked(true);
    expect(noViewer.startLiveRun()).toBe(false);

    // Rotary axes -> unavailable
    const {player} = makeHarness();
    const rotary = buildModel('G21 G90\nG0 Z5\nG1 Z-1 A90 F300\nM30\n', ORIGIN);
    player.load(rotary, STOCK);
    expect(player.getState().available).toBe(false);

    // Stock with top > 0 and cut at Z+5 (no cuts below Z0, but below stock.top) -> available ([R54])
    const highStock: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 10, bottom: 0};
    const highCut = buildModel('G21 G90\n(TOOL T1 TYPE=FLAT D=6)\nG0 Z15\nG0 X5 Y5\nG1 Z5 F300\nG1 X25 Y5 F600\nM30\n', ORIGIN);
    player.load(highCut, highStock);
    expect(player.getState().available).toBe(true);
  });

  test('[R157] syncLiveRun covers CW arcs, helical arcs, long-buffer SD catch-up, tool boundary guard, and idempotent startLiveRun', () => {
    const {player} = makeHarness();

    // Start live run fails when not locked
    const cwHelixGcode = [
      '(STOCK L=40 W=40 H=15)',
      'G21 G90',
      '(TOOL T1 TYPE=FLAT D=6)',
      'G0 Z5',
      'G0 X10 Y0',
      'G1 Z-1 F300',
      'G2 X10 Y0 Z-5 I-10 J0 F600', // full-turn CW helix
      'G2 X0 Y-10 I-10 J0 F600',    // 90 deg CW arc
      'G1 X0 Y-10 F600',            // zero-length linear move
      'G0 Z5',
      'M30',
    ].join('\n');
    const stock: StockBox = {x0: -20, x1: 20, y0: -20, y1: 20, top: 0, bottom: -15};
    const model = buildModel(cwHelixGcode, new Coordinate(0, 0, 5));
    player.load(model, stock);
    expect(player.startLiveRun()).toBe(false);
    player.syncLiveRun(50, {x: 10, y: 0, z: -1}); // no-op before startLiveRun

    player.setProgramLocked(true);
    expect(player.startLiveRun()).toBe(true);
    expect(player.startLiveRun()).toBe(true); // idempotent

    // Match partway down the CW helix (Z = -3 -> halfway, at (-10, 0))
    player.syncLiveRun(80, {x: -10, y: 0, z: -3});
    expect(player.getState().currentTimeSec).toBeGreaterThan(0);

    // Match CW 90° arc (slightly before start angle, then midpoint)
    player.syncLiveRun(95, {x: 10, y: 0.05, z: -5});
    player.syncLiveRun(95, {x: 7.07, y: -7.07, z: -5});
    player.syncLiveRun(100, {x: 0, y: -10, z: -5});

    // Long program (> 40 moves) to exercise catch-up window (> LIVE_LOOKAHEAD_MOVES) and SD buffer lag fallback
    const lines = ['(STOCK L=120 W=40 H=10)', 'G21 G90', '(TOOL T1 TYPE=FLAT D=4)', 'T1 M6', 'G0 Z5', 'G0 X0 Y5', 'G1 Z-2 F300'];
    for (let i = 1; i <= 45; i++) {
      lines.push(`G1 X${i * 2} Y5 F600`);
    }
    lines.push('(TOOL T2 TYPE=FLAT D=4)', 'T2 M6');
    for (let i = 1; i <= 40; i++) {
      lines.push(`G1 X${i * 2} Y15 F600`);
    }
    lines.push('G0 Z5', 'M30');
    const longModel = buildModel(lines.join('\n'), ORIGIN);
    const longStock: StockBox = {x0: -5, x1: 115, y0: -5, y1: 35, top: 0, bottom: -10};
    player.setProgramLocked(false);
    player.load(longModel, longStock);
    player.setProgramLocked(true);
    player.startLiveRun();

    // Match 38 moves ahead via catch-up tolerance window
    player.syncLiveRun(60, {x: 76, y: 5, z: -2}, {activeToolNumber: 1});
    expect(player.simulator!.moveIndex).toBeGreaterThanOrEqual(35);

    // Now simulate SD buffer far ahead with unmatched pos and T1 active -> conservative catch-up stops before T2 moves!
    const t2Start = longModel.moves.findIndex(m => m.tool.number == 2);
    player.setProgramLocked(false);
    player.load(longModel, longStock);
    player.setProgramLocked(true);
    player.startLiveRun();
    player.syncLiveRun(95, {x: -50, y: -50, z: 20}, {activeToolNumber: 1});
    expect(player.simulator!.moveIndex).toBeGreaterThan(0);
    expect(player.simulator!.moveIndex).toBeLessThan(t2Start);
  });
});
