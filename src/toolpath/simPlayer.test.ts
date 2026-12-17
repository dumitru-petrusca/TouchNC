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
