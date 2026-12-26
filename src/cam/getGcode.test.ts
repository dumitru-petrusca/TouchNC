// postProgram pulls in the generator; its WASM geometry engine is not needed here
jest.mock('../toolpath/stockSim', () => ({loadManifold: jest.fn(), simulateStock: jest.fn(), simulateStockWith: jest.fn()}));
const mockGenerate = jest.fn();
jest.mock('./camGenerator', () => ({
  ...jest.requireActual('./camGenerator'),
  setupVerifyKey: jest.fn((_p: unknown, _m: unknown, setup: string) => `key:${setup}`),
  generateContourGCode: (...a: unknown[]) => mockGenerate(...a),
}));
jest.mock('../ui/program', () => ({loadGeneratedGCode: jest.fn()}));
jest.mock('../fs/fs', () => ({
  ...jest.requireActual('../fs/fs'),
  uploadSdFile: jest.fn(() => Promise.resolve()),
}));
jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import {loadGeneratedGCode} from '../ui/program';
import * as http from '../http/http';
import {uploadSdFile} from '../fs/fs';
import {findChordRuns, operationLineRanges, summarizeGcode} from './gcodeSummary';
import {CAM_TOOL_DECLARATIONS, CamAgentContext, describeCamToolActivity, describeCamToolUsage, executeCamTool, executeGetGcode} from './camTools';
import {CAM_SYSTEM_PROMPT} from './camAgent';
import {emptyPlan, MachiningPlan, PlanOperation} from './machiningPlan';
import {generatePostProgram, postBlockReason} from './postProgram';
import type {CamGenerateOutcome} from './camGenerator';
import type {StepModel} from '../step/stepModel';

/** A small posted program: two ops, two tools, a G2 arc, a plunge, a probe move. */
const PROGRAM = [
  '(STOCK X0 Y0 Z0 X50 Y50 Z10)',        // 1
  'G0 G54 G17 G21 G40 G90 G94',          // 2
  '(6mm flat)',                          // 3
  'M9',                                  // 4
  'M5',                                  // 5
  'T1 M6',                               // 6
  'G90 G54',                             // 7
  'G90 G0 Z35',                          // 8
  'M3 S12000',                           // 9
  'G4 P3',                               // 10
  '(OP Face)',                           // 11
  'G0 X0 Y0',                            // 12
  'G1 Z-1 F300',                         // 13
  'G1 X40 F1200',                        // 14
  'G2 X50 Y10 I0 J10',                   // 15
  'G0 Z35',                              // 16
  '(3mm drill)',                         // 17
  'G90 G0 Z35',                          // 18
  'M9',                                  // 19
  'M5',                                  // 20
  'T2 M6',                               // 21
  'G90 G54',                             // 22
  'M3 S8000',                            // 23
  'G4 P3',                               // 24
  '(OP Drill)',                          // 25
  'G0 X20 Y20',                          // 26
  'G1 Z-5 F150',                         // 27
  'G38.2 Z-8 F50',                       // 28
  'G0 Z35',                              // 29
  'G90 G0 Z35',                          // 30
  'M9',                                  // 31
  'M5',                                  // 32
  'M30',                                 // 33
];

/** `n` chords of a circle of radius `r` around (cx, cy), `stepDeg` apart, as G1 lines at Z-2. */
function chordLines(cx: number, cy: number, r: number, n: number, stepDeg: number, startDeg = 0): string[] {
  const out: string[] = [];
  for (let k = 0; k <= n; k++) {
    const a = (startDeg + k * stepDeg) * Math.PI / 180;
    out.push(`G1 X${(cx + r * Math.cos(a)).toFixed(4)} Y${(cy + r * Math.sin(a)).toFixed(4)}`);
  }
  return out;
}

describe('get_gcode summary (gcodeSummary.ts)', () => {
  test('[E315] [R321] summary counts moves, tool changes, Z, feeds, RPMs and arcs on a hand-written program', () => {
    const s = summarizeGcode(PROGRAM);
    expect(s.lines).toBe(33);
    expect(s.moves).toEqual({G0: 7, G1: 3, G2: 1, G3: 0, G38: 1});
    expect(s.m6).toBe(2);
    expect(s.toolChanges).toEqual([{line: 6, tool: 1}, {line: 21, tool: 2}]);
    expect(s.tools).toEqual([1, 2]);
    expect(s.zMinMm).toBe(-8);  // the G38.2 target
    expect(s.zMaxMm).toBe(35);
    expect(s.feedMmPerMin).toEqual({min: 150, max: 1200});
    expect(s.spindleRpm).toEqual([8000, 12000]);
    expect(s.arcs).toEqual({count: 1, minRadiusMm: 10, maxRadiusMm: 10});
    expect(s.chordRuns).toEqual([]);
    expect(s.estimatedCycleTime).toMatch(/\d/);
  });

  test('[E316] [R321] operation line ranges come from (OP …) markers and stop before the next tool change', () => {
    const ranges = operationLineRanges(PROGRAM, [{id: 7, name: 'Face'}, {id: 9, name: 'Drill'}]);
    expect(ranges).toEqual([
      {id: 7, name: 'Face', fromLine: 11, toLine: 16},
      {id: 9, name: 'Drill', fromLine: 25, toLine: 29},
    ]);
    // a slice keeps modal state from line 1: op 2 only
    const s = summarizeGcode(PROGRAM, 25, 29);
    expect(s.lines).toBe(5);
    expect(s.moves).toEqual({G0: 2, G1: 1, G2: 0, G3: 0, G38: 1});
    expect(s.m6).toBe(0);
    expect(s.feedMmPerMin).toEqual({min: 150, max: 150});
  });

  test('[E315] [R321] chord-run detector finds a 20-chord R39 faceted arc', () => {
    // line 1: Z, line 2: rapid to the first vertex, lines 3-22: 20 chords of 4° (2.72 mm)
    const chords = chordLines(10, 20, 39, 20, 4);
    const s = summarizeGcode(['G0 Z-2', chords[0].replace('G1', 'G0'), ...chords.slice(1)]);
    expect(s.chordRuns).toHaveLength(1);
    const run = s.chordRuns[0];
    expect(run.chords).toBe(20);
    expect(run.fromLine).toBe(3);
    expect(run.toLine).toBe(22);
    expect(run.radiusMm).toBeCloseTo(39, 1);
    expect(run.centerMm[0]).toBeCloseTo(10, 1);
    expect(run.centerMm[1]).toBeCloseTo(20, 1);
    expect(run.zMm).toBe(-2);
    expect(s.arcs.count).toBe(0);
  });

  test('[E315] [R321] chord-run detector ignores a straight zig-zag, long moves and true G2/G3 arcs', () => {
    const zig = ['G0 X0 Y0 Z-1'];
    for (let k = 1; k <= 20; k++) zig.push(`G1 X${k} Y${k % 2}`);
    expect(summarizeGcode(zig).chordRuns).toEqual([]);
    // the same circle with 12° steps: chords of 8 mm are not "short"
    expect(summarizeGcode(['G0 X49 Y20 Z-1', ...chordLines(10, 20, 39, 20, 12)]).chordRuns).toEqual([]);
    const arcs = ['G0 X49 Y20 Z-1', 'G3 X10 Y59 I-39 J0', 'G3 X-29 Y20 I0 J-39', 'G2 X10 Y59 R39'];
    const s = summarizeGcode(arcs);
    expect(s.chordRuns).toEqual([]);
    expect(s.moves.G2 + s.moves.G3).toBe(3);
    expect(s.arcs).toEqual({count: 3, minRadiusMm: 39, maxRadiusMm: 39});
    // fewer than 5 chords is not a run
    expect(findChordRuns([[49, 20], [48.9, 22.7], [48.6, 25.4], [48, 28]], [1, 2, 3], 0)).toEqual([]);
  });
});

function op(id: number, name: string, setup: string, type = 'face', missing = false): PlanOperation {
  return {id, name, type, setup, tool: {description: '6mm flat', number: missing ? undefined : 1, missing}, faceIds: [], edgeIds: []} as unknown as PlanOperation;
}

function planWith(ops: PlanOperation[]): MachiningPlan {
  const p = emptyPlan();
  const base = p.setups[0];
  return {...p, setups: [base, {...base, name: 'Setup 2'}], operations: ops};
}

function makeCtx(plan: MachiningPlan, generate?: (setup: string) => Promise<CamGenerateOutcome | { ok: false, error: string }>) {
  const calls: string[] = [];
  const commitPlan = jest.fn();
  const selectSetup = jest.fn();
  const ctx = {
    model: {fileName: 'part.step'} as unknown as StepModel,
    selectedFaceIds: [], selectedEdgeIds: [], partVisible: [], showEdges: true, showAxes: true,
    selectFaces: () => [], selectEdges: () => [], clearSelection: jest.fn(), setView: jest.fn(), captureViewport: () => undefined,
    plan, commitPlan, activeSetupName: 'Setup 1', selectSetup,
    ...(generate ? {generateProgram: (s: string) => {
      calls.push(s);
      return generate(s);
    }} : {}),
  } as CamAgentContext;
  return {ctx, calls, commitPlan, selectSetup};
}

const okOutcome = (gcode: string[]): CamGenerateOutcome => ({
  ok: true, gcode: gcode.join('\n') + '\n', fileName: '/part.nc', tools: [],
  operations: [
    {id: 1, name: 'Face', type: 'face', status: 'ok'},
    {id: 3, name: 'Drill', type: 'drill', status: 'ok'},
  ],
});

describe('get_gcode tool (camTools.ts)', () => {
  const plan = planWith([op(1, 'Face', 'Setup 1'), op(2, 'Tap', 'Setup 1', 'tap'), op(3, 'Drill', 'Setup 1', 'drill'), op(4, 'Other side', 'Setup 2')]);
  const program = PROGRAM;

  test('[R320] [R101] is declared, described and prompted', () => {
    expect(CAM_TOOL_DECLARATIONS.map(d => d.name)).toContain('get_gcode');
    expect(describeCamToolUsage('get_gcode', {})).toBe('Read the G-code');
    expect(describeCamToolUsage('get_gcode', {operation: 2, setup: 'Setup 2'})).toBe('Read the G-code of op 2 (Setup 2)');
    expect(describeCamToolActivity('get_gcode', {})).toBe('Generating G-code');
    expect(CAM_SYSTEM_PROMPT).toContain('get_gcode');
    expect(executeCamTool('get_gcode', {}, makeCtx(plan).ctx).isError).toBe(true);
  });

  test('[E316] [R321] [R320] whole setup: summary, numbered slice with truncation note and per-op line ranges', async () => {
    const {ctx, calls} = makeCtx(plan, async () => okOutcome(program));
    const out = await executeGetGcode({maxLines: 10}, ctx);
    expect(out.isError).toBeFalsy();
    expect(calls).toEqual(['Setup 1']);
    const d = out.data as Record<string, any>;
    expect(d.setup).toBe('Setup 1');
    expect(d.totalLines).toBe(33);
    expect(d.summary.m6).toBe(2);
    expect(d.lines).toHaveLength(10);
    expect(d.lines[0]).toBe('1: (STOCK X0 Y0 Z0 X50 Y50 Z10)');
    expect(d.note).toContain('fromLine 11');
    // per-setup op numbers ([R303]): the tap stub is op 2, so the drill is op 3
    expect(d.operationLines).toEqual([
      {number: 1, id: 1, name: 'Face', fromLine: 11, toLine: 16},
      {number: 3, id: 3, name: 'Drill', fromLine: 25, toLine: 29},
    ]);
    const page = (await executeGetGcode({fromLine: 30}, ctx)).data as Record<string, any>;
    expect(page.lines).toEqual(['30: G90 G0 Z35', '31: M9', '32: M5', '33: M30']);
    expect(page.note).toBeUndefined();
    expect((await executeGetGcode({fromLine: 99}, ctx)).isError).toBe(true);
    expect((await executeGetGcode({maxLines: 401}, ctx)).isError).toBe(true);
  });

  test('[E316] [R321] [R320] one operation: its line range, summary and lines only', async () => {
    const {ctx} = makeCtx(plan, async () => okOutcome(program));
    const d = (await executeGetGcode({operation: 3}, ctx)).data as Record<string, any>;
    expect(d.operation).toEqual({number: 3, id: 3, name: 'Drill', type: 'drill', fromLine: 25, toLine: 29});
    expect(d.lines[0]).toBe('25: (OP Drill)');
    expect(d.lines).toHaveLength(5);
    expect(d.summary.moves.G38).toBe(1);
    expect(d.summary.m6).toBe(0);
    expect(d.operationLines).toBeUndefined();
    const stub = await executeGetGcode({operation: 2}, ctx);
    expect(stub.isError).toBe(true);
    expect(stub.data.error).toContain('generates no G-code');
    expect((await executeGetGcode({operation: 9}, ctx)).isError).toBe(true);
    expect((await executeGetGcode({setup: 'Nope'}, ctx)).data.error).toContain('Unknown setup');
  });

  test('[E316] [R320] [M63] generation failure returns { error } with the generator message', async () => {
    const missing = planWith([op(1, 'Face', 'Setup 1', 'face', true)]);
    const reason = postBlockReason(missing, 'Setup 1');
    expect(reason).toBe('Create missing tools in the tool table before posting: 6mm flat');
    expect(postBlockReason(missing, 'Setup 2')).toBe('Setup 2 has no supported operations to generate');
    const {ctx} = makeCtx(missing, async () => ({ok: false, error: reason!}));
    const out = await executeGetGcode({}, ctx);
    expect(out).toEqual({data: {error: reason}, isError: true});
    expect((await executeGetGcode({}, makeCtx(missing).ctx)).data.error).toContain('loaded STEP file');
  });

  test('[E317] [R320] has no side effects: nothing loaded into Program, saved or sent; plan and view untouched', async () => {
    const {ctx, commitPlan, selectSetup, calls} = makeCtx(plan, async () => okOutcome(program));
    const before = JSON.stringify(plan);
    await executeGetGcode({setup: 'setup 1'}, ctx);
    await executeGetGcode({operation: 1}, ctx);
    expect(calls).toEqual(['Setup 1', 'Setup 1']);
    expect(loadGeneratedGCode).not.toHaveBeenCalled();
    expect(http.sendCommandAndGetStatus).not.toHaveBeenCalled();
    expect(uploadSdFile).not.toHaveBeenCalled();
    expect(commitPlan).not.toHaveBeenCalled();
    expect(selectSetup).not.toHaveBeenCalled();
    expect(ctx.clearSelection).not.toHaveBeenCalled();
    expect(ctx.setView).not.toHaveBeenCalled();
    expect(JSON.stringify(ctx.plan)).toBe(before);
  });

  test('[E317] [R320] [R116] get_gcode reuses the cached program; Post always regenerates and refreshes it', async () => {
    const model = {fileName: 'cache.step'} as unknown as StepModel;
    mockGenerate.mockReset();
    mockGenerate.mockImplementation(async () => okOutcome(program));
    const start = jest.fn(async () => undefined);
    const post = await generatePostProgram(plan, model, new Uint8Array(0), 'Setup 1', start, {reuse: false});
    expect(post.cached).toBe(false);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    // generated from the setup-only plan, like Post ([R116])
    expect((mockGenerate.mock.calls[0][0] as MachiningPlan).operations.every(o => o.setup == 'Setup 1')).toBe(true);
    const agent = await generatePostProgram(plan, model, new Uint8Array(0), 'Setup 1', start);
    expect(agent.cached).toBe(true);
    expect(agent.outcome).toBe(post.outcome);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    await generatePostProgram(plan, model, new Uint8Array(0), 'Setup 1', start, {reuse: false});
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    // failures are not cached
    mockGenerate.mockImplementation(async () => ({ok: false, error: 'boom', gcode: '', operations: [], tools: [], fileName: '/x.nc'}));
    const other = {fileName: 'other.step'} as unknown as StepModel;
    expect((await generatePostProgram(plan, other, new Uint8Array(0), 'Setup 1', start)).outcome.error).toBe('boom');
    expect((await generatePostProgram(plan, other, new Uint8Array(0), 'Setup 1', start)).cached).toBe(false);
  });
});
