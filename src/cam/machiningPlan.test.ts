import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {
  addOperation, emptyPlan, MachiningPlan, moveOperation, PlanEnvironment, planForAgent, removeOperation,
  requiredTools, setPlan, setupOpNumber, updateOperation, updatePlanInfo,
} from './machiningPlan';
import {toolTypeFromName} from './camTools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let model: StepModel;
const table: Record<number, string> = {1: 'Reference endmill', 2: '3mm drill'};
const env = (m: StepModel | undefined = model): PlanEnvironment => ({
  model: m,
  toolName: n => table[n],
  toolType: toolTypeFromName,
});

beforeAll(async () => {
  const occt = await occtImportJs();
  const raw = occt.ReadStepFile(
      new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step'))),
      {linearUnit: 'millimeter'},
  );
  model = buildStepModel(raw, 'rounded-cube.step', 'local');
});

const twoOps = {
  name: 'Rounded cube',
  material: '6061 aluminium',
  stockNote: '12 x 12 x 12 mm block',
  operations: [
    {type: 'face', name: 'Facing', faceIds: [6], toolNumber: 1, depthMm: 1, stepoverPercent: 60, spindleRpm: 10000, feedMmPerMin: 900},
    {type: 'fillet', name: 'Fillet R5', faceIds: [3], edgeIds: [8, 9], toolDescription: '6mm ball 2FL', stepoverPercent: 10, stockToLeaveMm: 0},
  ],
};

function planned(): MachiningPlan {
  const r = setPlan(emptyPlan(), twoOps, env());
  if (!r.ok) throw new Error(r.error);
  return r.plan;
}

describe('machining plan (machiningPlan.ts)', () => {
  test('[E290] [R303] [R107] [R108] positions are per setup: get_plan groups by setup, add/move work within the op\'s setup', () => {
    const base = planned();
    const two = {...base, setups: [...base.setups, {...base.setups[0], name: 'Setup 2'}]};
    const r = setPlan(two, {name: 'Two sides', operations: [
      {type: 'face', name: 'Face', setup: 'Setup 1', faceIds: [6], toolNumber: 1},
      {type: 'pocket', name: 'Pocket', setup: 'Setup 1', faceIds: [6], toolNumber: 1},
      {type: 'drill', name: 'Drill', setup: 'Setup 2', toolNumber: 2},
      {type: 'chamfer', name: 'Chamfer', setup: 'Setup 2', edgeIds: [5], toolNumber: 2},
    ]}, env());
    if (!r.ok) throw new Error(r.error);
    let plan = r.plan;
    const order = () => plan.operations.map(o => o.name);
    expect(plan.operations.map(o => setupOpNumber(plan.operations, o.id))).toEqual([1, 2, 1, 2]);
    const forAgent = planForAgent(plan, model, 'Setup 2');
    expect(forAgent.activeSetup).toBe('Setup 2');
    expect(forAgent.operations.map(o => [o.setup, o.position, o.name])).toEqual([
      ['Setup 1', 1, 'Face'], ['Setup 1', 2, 'Pocket'], ['Setup 2', 1, 'Drill'], ['Setup 2', 2, 'Chamfer'],
    ]);
    expect(planForAgent(plan, model).activeSetup).toBe('Setup 1');

    // move within Setup 2 only; the global order keeps Setup 1's ops where they were
    const mv = moveOperation(plan, {id: 4, position: 1});
    if (!mv.ok) throw new Error(mv.error);
    plan = mv.plan;
    expect(order()).toEqual(['Face', 'Pocket', 'Chamfer', 'Drill']);
    expect(moveOperation(plan, {id: 4, position: 3})).toMatchObject({ok: false, error: expect.stringContaining('position')});
    expect(moveOperation(plan, {id: 4, position: 1, setup: 'Setup 1'})).toMatchObject({ok: false, error: expect.stringContaining('within its setup')});
    expect(moveOperation(plan, {id: 1, position: 2, setup: 'Setup 1'}).ok).toBe(true);

    // add at a per-setup position, or at the end of its setup
    const add = addOperation(plan, {type: 'drill', name: 'Spot', setup: 'Setup 2', toolNumber: 2, position: 2}, env());
    if (!add.ok) throw new Error(add.error);
    expect(add.plan.operations.map(o => o.name)).toEqual(['Face', 'Pocket', 'Chamfer', 'Spot', 'Drill']);
    const end = addOperation(plan, {type: 'face', name: 'Last', setup: 'Setup 1', faceIds: [6], toolNumber: 1, position: 3}, env());
    expect(end.ok && end.plan.operations.map(o => o.name)).toEqual(['Face', 'Pocket', 'Last', 'Chamfer', 'Drill']);
    const tail = addOperation(plan, {type: 'face', name: 'Last', setup: 'Setup 1', faceIds: [6], toolNumber: 1}, env());
    expect(tail.ok && tail.plan.operations.map(o => o.name)).toEqual(['Face', 'Pocket', 'Chamfer', 'Drill', 'Last']);
    expect(addOperation(plan, {type: 'drill', setup: 'Setup 2', toolNumber: 2, position: 4}, env()))
        .toMatchObject({ok: false, error: expect.stringContaining('position')});
  });

  test('[E44] [R106] [R107] set_plan stores operations with tools from the table or flagged missing', () => {
    const plan = planned();
    expect(plan.name).toBe('Rounded cube');
    expect(plan.material).toBe('6061 aluminium');
    expect(plan.operations.map(o => [o.id, o.type, o.name, o.setup])).toEqual([
      [1, 'face', 'Facing', 'Setup 1'],
      [2, 'fillet', 'Fillet R5', 'Setup 1'],
    ]);
    expect(plan.operations[0].tool).toEqual({number: 1, description: 'Reference endmill', diameterMm: undefined, type: 'FLAT', missing: false});
    expect(plan.operations[1].tool).toEqual({description: '6mm ball 2FL', diameterMm: 6, type: 'BALL', missing: true});
    expect(plan.operations[1].edgeIds).toEqual([8, 9]);
    expect(requiredTools(plan).map(t => t.description)).toEqual(['Reference endmill', '6mm ball 2FL']);
    const forAgent = planForAgent(plan);
    expect(forAgent.operations[1]).toMatchObject({position: 2, id: 2});
    expect(forAgent.toolsRequired[1]).toMatchObject({toolNumber: null, missing: true});
  });

  test('[E44] [R107] invalid operations are rejected and leave the plan unchanged (all or nothing)', () => {
    const plan = planned();
    const bad = (ops: any[]) => setPlan(plan, {operations: ops}, env());
    expect(bad([{type: 'face', toolNumber: 9}])).toMatchObject({ok: false, error: expect.stringContaining('T9 is not in the tool table')});
    expect(bad([{type: 'face', toolNumber: 1}, {type: 'pocket', toolNumber: 1, faceIds: [99]}]))
        .toMatchObject({ok: false, error: expect.stringContaining('Operation 2: Face #99 does not exist')});
    expect(bad([{type: 'face'}])).toMatchObject({ok: false, error: expect.stringContaining('needs a tool')});
    expect(bad([{type: 'laser', toolNumber: 1}])).toMatchObject({ok: false, error: expect.stringContaining('type must be one of')});
    expect(bad([{type: 'face', toolNumber: 1, stepoverPercent: 150}])).toMatchObject({ok: false, error: expect.stringContaining('stepoverPercent')});
    expect(setPlan(emptyPlan(), twoOps, {...env(), model: undefined})).toMatchObject({ok: false, error: expect.stringContaining('No STEP model')});
    expect(plan.operations).toHaveLength(2);  // the original was not touched
  });

  test('[R107] add, update, move and remove operations by id; info updates', () => {
    let plan = planned();
    const add = addOperation(plan, {type: 'chamfer', name: 'Chamfer top edges', edgeIds: [5, 14], toolNumber: 2, position: 2}, env());
    expect(add.ok).toBe(true);
    plan = (add as any).plan;
    expect(plan.operations.map(o => o.id)).toEqual([1, 3, 2]);

    const upd = updateOperation(plan, {id: 3, toolDescription: '90deg chamfer 6mm', depthMm: 0.5}, env());
    plan = (upd as any).plan;
    expect(plan.operations[1]).toMatchObject({id: 3, name: 'Chamfer top edges', depthMm: 0.5, edgeIds: [5, 14]});
    expect(plan.operations[1].tool).toMatchObject({description: '90deg chamfer 6mm', type: 'CHAMFER', missing: true});

    plan = (moveOperation(plan, {id: 3, position: 3}) as any).plan;
    expect(plan.operations.map(o => o.id)).toEqual([1, 2, 3]);
    plan = (removeOperation(plan, {id: 1}) as any).plan;
    expect(plan.operations.map(o => o.id)).toEqual([2, 3]);
    expect(removeOperation(plan, {id: 1})).toMatchObject({ok: false, error: expect.stringContaining('not in the plan')});

    plan = (updatePlanInfo(plan, {name: 'Op 2', notes: 'Hold in soft jaws'}, env()) as any).plan;
    expect(plan).toMatchObject({name: 'Op 2', notes: 'Hold in soft jaws', material: '6061 aluminium'});

    // ids keep increasing after removals
    plan = (addOperation(plan, {type: 'drill', toolNumber: 2}, env()) as any).plan;
    expect(plan.operations.at(-1)).toMatchObject({id: 4, name: 'Drill'});
  });

  test('[R106] [R126] operations accept an optional verification tolerance (0.001-5 mm)', () => {
    const res = addOperation(emptyPlan(model), {type: 'pocket', name: 'P', toolNumber: 1, faceIds: [6], toleranceMm: 0.05}, env());
    expect(res.ok && res.operation!.toleranceMm).toBe(0.05);
    expect(addOperation(emptyPlan(model), {type: 'pocket', toolNumber: 1, toleranceMm: 0}, env())).toMatchObject({ok: false, error: expect.stringContaining('toleranceMm')});
    expect(addOperation(emptyPlan(model), {type: 'pocket', toolNumber: 1, toleranceMm: 6}, env()).ok).toBe(false);
    if (!res.ok) return;
    const upd = updateOperation(res.plan, {id: res.operation!.id, toleranceMm: 0.01}, env());
    expect(upd.ok && upd.plan.operations[0].toleranceMm).toBe(0.01);
    expect(JSON.stringify(planForAgent(upd.ok ? upd.plan : res.plan))).toContain('"toleranceMm":0.01');
  });

  test('[R149] drill operations accept peckDepthMm (0.05-1000 mm) and parse drill tip angle from description', () => {
    const res = addOperation(emptyPlan(model), {
      type: 'drill', name: 'Peck holes', toolDescription: '6mm 135deg drill', faceIds: [6], peckDepthMm: 3,
    }, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.operation!.peckDepthMm).toBe(3);
    expect(res.operation!.tool).toMatchObject({type: 'DRILL', diameterMm: 6, tipAngleDeg: 135});
    expect(addOperation(emptyPlan(model), {type: 'drill', toolNumber: 2, peckDepthMm: 0}, env()).ok).toBe(false);
    expect(addOperation(emptyPlan(model), {type: 'drill', toolNumber: 2, peckDepthMm: -2}, env()).ok).toBe(false);
    expect(addOperation(emptyPlan(model), {type: 'drill', toolNumber: 2, peckDepthMm: 1001}, env()).ok).toBe(false);
    const upd = updateOperation(res.plan, {id: res.operation!.id, peckDepthMm: 2.5}, env());
    expect(upd.ok && upd.plan.operations[0].peckDepthMm).toBe(2.5);
  });

  test('[R106] switching an operation type strips inapplicable fields such as stepoverPercent on contour', () => {
    const p = addOperation(emptyPlan(model), {
      type: 'pocket', name: 'Finish', toolNumber: 1, faceIds: [6], stepoverPercent: 50, stepdownMm: 5,
    }, env());
    expect(p.ok && p.operation!.stepoverPercent).toBe(50);
    if (!p.ok) return;
    const upd = updateOperation(p.plan, {id: p.operation!.id, type: 'contour', side: 'inside'}, env());
    expect(upd.ok).toBe(true);
    if (!upd.ok) return;
    expect(upd.plan.operations[0].type).toBe('contour');
    expect(upd.plan.operations[0].side).toBe('inside');
    expect(upd.plan.operations[0].stepoverPercent).toBeUndefined();
  });

  test('[R153] [R107] cutDirection "both" is accepted on adaptive and rejected on other operation types', () => {
    const okAdaptive = addOperation(emptyPlan(model), {
      type: 'adaptive', name: 'Adaptive mixed', toolNumber: 1, faceIds: [6], cutDirection: 'both',
    }, env());
    expect(okAdaptive.ok).toBe(true);
    if (!okAdaptive.ok) return;
    expect(okAdaptive.operation!.cutDirection).toBe('both');

    for (const opType of ['pocket', 'contour', 'face', 'slot', 'bore', 'chamfer'] as const) {
      const bad = addOperation(emptyPlan(model), {
        type: opType, name: `Bad ${opType}`, toolNumber: 1, faceIds: [6], cutDirection: 'both',
      }, env());
      expect(bad).toMatchObject({ok: false, error: expect.stringContaining('only supported for adaptive')});
    }

    // Switching an adaptive op with cutDirection "both" to another type strips "both" instead of leaking it
    const switched = updateOperation(okAdaptive.plan, {id: okAdaptive.operation!.id, type: 'pocket'}, env());
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.plan.operations[0].cutDirection).toBeUndefined();
    }
  });

  test('[R159] [R107] restMachining accepts boolean opt-out (false/true), defaults to undefined, and rejects non-boolean', () => {
    const def = addOperation(emptyPlan(model), {
      type: 'adaptive', name: 'Default rest', toolNumber: 1, faceIds: [6],
    }, env());
    expect(def.ok).toBe(true);
    if (!def.ok) return;
    expect(def.operation!.restMachining).toBeUndefined();

    const optOut = updateOperation(def.plan, {id: def.operation!.id, restMachining: false}, env());
    expect(optOut.ok).toBe(true);
    if (!optOut.ok) return;
    expect(optOut.plan.operations[0].restMachining).toBe(false);

    const optIn = updateOperation(optOut.plan, {id: def.operation!.id, restMachining: true}, env());
    expect(optIn.ok && optIn.plan.operations[0].restMachining).toBe(true);

    const bad = addOperation(emptyPlan(model), {
      type: 'pocket', name: 'Bad rest', toolNumber: 1, faceIds: [6], restMachining: 'nope',
    }, env());
    expect(bad).toMatchObject({ok: false, error: expect.stringContaining('restMachining')});
  });

  test('[R172] feed optimization settings: off by default, parsed and range-checked, rejected when invalid', () => {
    const def = addOperation(emptyPlan(model), {type: 'adaptive', name: 'Rough', toolNumber: 1, faceIds: [6]}, env());
    expect(def.ok).toBe(true);
    if (!def.ok) return;
    expect(def.operation!.feedOptimize).toBeUndefined();
    const on = updateOperation(def.plan, {
      id: def.operation!.id, feedOptimize: true, feedOptTarget: 'median', feedOptMinPercent: 40, feedOptMaxPercent: 150,
    }, env());
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.plan.operations[0]).toMatchObject({feedOptimize: true, feedOptTarget: 'median', feedOptMinPercent: 40, feedOptMaxPercent: 150});
    expect(updateOperation(on.plan, {id: def.operation!.id, feedOptTarget: 'max'}, env()))
      .toMatchObject({ok: false, error: expect.stringContaining('feedOptTarget')});
    expect(updateOperation(on.plan, {id: def.operation!.id, feedOptMaxPercent: 50}, env())).toMatchObject({ok: false});
  });

  test('[R118] slot cornerPeel option: off by default, parsed for slot, ignored on non-slot ops', () => {
    const slotRes = addOperation(emptyPlan(model), {type: 'slot', name: 'Undercut', toolNumber: 1, faceIds: [6]}, env());
    expect(slotRes.ok).toBe(true);
    if (!slotRes.ok) return;
    expect(slotRes.operation!.cornerPeel).toBeUndefined();
    const peeled = updateOperation(slotRes.plan, {id: slotRes.operation!.id, cornerPeel: true}, env());
    expect(peeled.ok).toBe(true);
    if (!peeled.ok) return;
    expect(peeled.plan.operations[0].cornerPeel).toBe(true);
    const adaptiveRes = addOperation(emptyPlan(model), {type: 'adaptive', name: 'Rough', toolNumber: 1, faceIds: [6], cornerPeel: true}, env());
    expect(adaptiveRes.ok).toBe(true);
    if (!adaptiveRes.ok) return;
    expect(adaptiveRes.operation!.cornerPeel).toBeUndefined();
  });

  test('[E117] [R153] adaptive finishPass option: default on, parsed for adaptive, ignored on other ops', () => {
    const res = addOperation(emptyPlan(model), {type: 'adaptive', name: 'Rough', toolNumber: 1, faceIds: [6]}, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.operation!.finishPass).toBeUndefined();
    const off = updateOperation(res.plan, {id: res.operation!.id, finishPass: false}, env());
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.plan.operations[0].finishPass).toBe(false);
    const slotRes = addOperation(emptyPlan(model), {type: 'slot', name: 'Undercut', toolNumber: 1, faceIds: [6], finishPass: false}, env());
    expect(slotRes.ok).toBe(true);
    if (!slotRes.ok) return;
    expect(slotRes.operation!.finishPass).toBeUndefined();
  });

  test('[E250] [R107] [R283] machiningPlan refuses assigning a touch probe tool by slot, type, or description', () => {
    const probeEnv = {
      ...env(),
      isProbe: (n: number) => n == 15,
    };
    expect(addOperation(emptyPlan(model), {type: 'face', toolNumber: 15, faceIds: [6]}, probeEnv))
        .toMatchObject({ok: false, error: expect.stringContaining('touch probe')});
    expect(addOperation(emptyPlan(model), {type: 'face', toolDescription: '2mm ball', toolType: 'PROBE', faceIds: [6]}, probeEnv))
        .toMatchObject({ok: false, error: expect.stringContaining('touch probe')});
  });
});
