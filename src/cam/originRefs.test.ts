import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {CamSetup, cloneSetup, defaultSetup, defaultStock, evaluateSetup, Vec3} from './camSetup';
import {addSetupCopy, emptyPlan, MachiningPlan, PlanEnvironment, setOrigin, setSetup, setupForAgent} from './machiningPlan';
import {sanitizeStoredPlan} from './camStorage';
import {describeOriginRefs, OriginRefs, solveOriginRefs} from './originRefs';
import {buildProbePlan, probingStepTexts} from './originProbe';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let rounded: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  rounded = buildStepModel(occt.ReadStepFile(
      new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step'))),
      {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
});

const env = (): PlanEnvironment => ({model: rounded, toolName: () => undefined, toolType: () => 'FLAT'});

/** [E47]'s setup with references. */
function withRefs(refs: OriginRefs, edit?: (s: CamSetup) => void): CamSetup {
  const s = defaultSetup();
  edit?.(s);
  s.originRefs = refs;
  return s;
}

const face6 = () => rounded.faces[5].centroid as Vec3;
const expectVec = (v: Vec3, e: Vec3, digits = 3) => e.forEach((x, k) => expect(v[k]).toBeCloseTo(x, digits));

describe('Setup origin references: solver ([R182])', () => {
  test('[E125] [R182] three planes, offset, hole/arc axis + plane, mixed with the stock', () => {
    const planes = withRefs({refs: [
      {axes: ['X'], kind: 'face', id: 7},
      {axes: ['Y'], kind: 'face', id: 2},
      {axes: ['Z'], kind: 'face', id: 6},
    ]});
    let ev = evaluateSetup(planes, rounded, defaultStock());
    expect(ev.originRefError).toBeUndefined();
    expectVec(ev.originModel, [0, 0, 10]);
    expectVec(ev.modelToWork(face6()), [2.5, 5, 0]);
    expect(ev.zeroAt).toBe('X0: face #7 \u00b7 Y0: face #2 \u00b7 Z0: face #6');

    ev = evaluateSetup({...planes, originRefs: {...planes.originRefs!, offsetMm: [0, 0, -1]}}, rounded, defaultStock());
    expectVec(ev.modelToWork(face6()), [2.5, 5, 1]);
    expect(ev.zeroAt).toContain('offset Z-1.00 mm');

    const arc = withRefs({refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}]});
    ev = evaluateSetup(arc, rounded, defaultStock());
    expectVec(ev.originModel, [5, 0, 5]);
    expectVec(ev.modelToWork(face6()), [-2.5, 5, 5]);
    expect(ev.zeroAt).toBe('X0 Z0: \u00d810.00 arc (face #3) \u00b7 Y0: face #2');

    const mixed = withRefs({refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}]});
    ev = evaluateSetup(mixed, rounded, defaultStock());
    expectVec(ev.modelToWork(face6()), [-2.5, 0, 5]);
    expect(ev.zeroAt).toBe('X0 Z0: \u00d810.00 arc (face #3) \u00b7 Y0: centre');
  });

  test('[E125] [R182] [R179] a tilted setup keeps the origin at the faces\' intersection', () => {
    const s = withRefs({refs: [
      {axes: ['X'], kind: 'face', id: 7},
      {axes: ['Y'], kind: 'face', id: 2},
      {axes: ['Z'], kind: 'face', id: 6},
    ]}, x => { x.tilt = {axis: 'Y', deg: 10}; });
    const ev = evaluateSetup(s, rounded, defaultStock());
    expect(ev.originRefError).toBeUndefined();
    expectVec(ev.originModel, [0, 0, 10]);
    expectVec(ev.modelToWork(face6()), [2.462, 5, -0.434]);
  });

  test('[R182] edges and vertices: a straight edge fixes 2 axes, a vertex 3', () => {
    // edge #15 (faces 6, 7) runs along Y at x=0, z=10; vertex = edge #5 start (0, 0, 10)
    let ev = evaluateSetup(withRefs({refs: [{axes: ['X', 'Z'], kind: 'edge', id: 15}, {axes: ['Y'], kind: 'face', id: 2}]}), rounded, defaultStock());
    expectVec(ev.originModel, [0, 0, 10]);
    ev = evaluateSetup(withRefs({refs: [{axes: ['X', 'Y', 'Z'], kind: 'vertex', id: 5, end: 'start'}]}), rounded, defaultStock());
    expectVec(ev.originModel, [0, 0, 10]);
    expect(ev.zeroAt).toBe('X0 Y0 Z0: vertex (edge #5 start)');
  });

  test('[E126] [R182] rejects references that leave an axis free or are nearly parallel', () => {
    const err = (refs: OriginRefs, edit?: (s: CamSetup) => void) => evaluateSetup(withRefs(refs, edit), rounded, defaultStock()).originRefError;
    expect(err({refs: [{axes: ['Y'], kind: 'face', id: 1}]}))
        .toBe('Y0 is not fixed: face #1 is within 20\u00b0 of parallel to the Y axis.');
    expect(err({refs: [{axes: ['X'], kind: 'face', id: 7}, {axes: ['Z'], kind: 'face', id: 1}]}, s => { s.tilt = {axis: 'Y', deg: 40}; }))
        .toBe('Z0 is not fixed: face #1 is within 20\u00b0 of parallel to face #7 (X0).');
    expect(err({refs: [{axes: ['X', 'Y'], kind: 'face', id: 6}]})).toMatch(/^Y0 is not fixed: face #6 cannot fix X0 Y0/);
    expect(err({refs: [{axes: ['X'], kind: 'face', id: 7}, {axes: ['X'], kind: 'face', id: 1}]})).toMatch(/^X0 is fixed twice/);
    expect(err({refs: [{axes: ['Z'], kind: 'face', id: 99}]})).toMatch(/Face #99 does not exist/);
    // a line cannot fix the axis it runs along
    expect(err({refs: [{axes: ['Y'], kind: 'face', id: 3}]})).toMatch(/^Y0 is not fixed: \u00d810.00 arc \(face #3\) is within 20\u00b0/);
    // a plane 19° off the axis it fixes is refused, 21° is accepted (rotated basis)
    const at = (deg: number): [Vec3, Vec3, Vec3] => {
      const t = deg * Math.PI / 180;
      return [[Math.sin(t), Math.cos(t), 0], [-Math.cos(t), Math.sin(t), 0], [0, 0, 1]];
    };
    expect(solveOriginRefs({refs: [{axes: ['X'], kind: 'face', id: 7}]}, rounded, at(19), [0, 0, 0]).ok).toBe(false);
    expect(solveOriginRefs({refs: [{axes: ['X'], kind: 'face', id: 7}]}, rounded, at(21), [0, 0, 0]).ok).toBe(true);
  });

  test('[R182] the fallback keeps the stock origin and reports the error', () => {
    const ev = evaluateSetup(withRefs({refs: [{axes: ['Y'], kind: 'face', id: 1}]}), rounded, defaultStock());
    expectVec(ev.modelToWork(face6()), [-2.5, 0, 0]);
    expect(ev.zeroAt).toBe('centre, stock top');
  });
});

describe('Setup origin references: persistence and agent ([R183], [R184])', () => {
  const planWith = (s: CamSetup): MachiningPlan => ({...emptyPlan(rounded), setups: [s]});

  test('[R183] references round-trip through the stored plan; old plans and bad references load without them', () => {
    const s = withRefs({refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}], offsetMm: [0, 0, -1], reason: 'arc'});
    const json = JSON.parse(JSON.stringify(planWith(s)));
    const back = sanitizeStoredPlan(json, 'Setup 1', rounded)!;
    expect(back.plan.setups[0].originRefs).toEqual(s.originRefs);

    const old = JSON.parse(JSON.stringify(planWith(defaultSetup())));
    const oldBack = sanitizeStoredPlan(old, 'Setup 1', rounded)!;
    expect(oldBack.plan.setups[0]).toEqual(defaultSetup());
    expect('originRefs' in oldBack.plan.setups[0]).toBe(false);

    for (const bad of [
      {refs: [{axes: 'Y', kind: 'face', id: 1}]},     // does not solve
      {refs: [{axes: 'Z', kind: 'face', id: 99}]},    // unknown face
      {refs: [{axes: 'Q', kind: 'face', id: 6}]},     // malformed
    ]) {
      const raw = JSON.parse(JSON.stringify(planWith(defaultSetup())));
      raw.setups[0].originRefs = bad;
      expect(sanitizeStoredPlan(raw, 'Setup 1', rounded)!.plan.setups[0].originRefs).toBeUndefined();
    }

    // Add setup copies the references (deeply)
    const copy = addSetupCopy(planWith(s), 'Setup 1');
    expect(copy.ok && copy.setup!.originRefs).toEqual(s.originRefs);
    expect(cloneSetup(s, 'x').originRefs!.refs).not.toBe(s.originRefs!.refs);
  });

  test('[E127] [R184] set_origin sets, validates and clears references; get_setups describes them', () => {
    let plan = emptyPlan(rounded);
    const res = setOrigin(plan, {setup: 'Setup 1', refs: [{axes: 'XZ', faceId: 3}, {axes: 'Y', faceId: 2}], reason: 'arc and front face'}, env());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    plan = res.plan;
    expect(plan.setups[0].originRefs).toEqual({
      refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}], reason: 'arc and front face',
    });
    const agent = setupForAgent(plan.setups[0], rounded, plan.stock) as any;
    expect(agent.zeroAt).toBe('X0 Z0: \u00d810.00 arc (face #3) \u00b7 Y0: face #2');
    expect(agent.originRefs.refs).toEqual([
      {axes: 'XZ', faceId: 3, label: '\u00d810.00 arc (face #3)'}, {axes: 'Y', faceId: 2, label: 'face #2'},
    ]);
    expect(agent.originRefs.probing).toEqual(['1. \u00d810.00 arc (face #3): 4 touches (OD)', '2. Face #2: 1 touch']);

    const bad = setOrigin(plan, {setup: 'Setup 1', refs: [{axes: 'Y', faceId: 1}]}, env());
    expect(bad).toEqual({ok: false, error: 'Y0 is not fixed: face #1 is within 20\u00b0 of parallel to the Y axis.'});
    for (const args of [
      {refs: [{axes: 'Z', faceId: 99}]}, {refs: [{axes: 'Z'}]}, {refs: [{axes: 'Z', faceId: 6, edgeId: 2}]},
      {refs: [{axes: 'XY', faceId: 6}]}, {refs: []}, {refs: [{axes: 'Z', faceId: 6}], clearRefs: true},
      {refs: [{axes: 'Z', faceId: 6}], offsetMm: {z: 'deep'}},
    ]) {
      expect(setOrigin(plan, {setup: 'Setup 1', ...args}, env()).ok).toBe(false);
    }

    const cleared = setOrigin(plan, {setup: 'Setup 1', clearRefs: true}, env());
    expect(cleared.ok && cleared.plan.setups[0].originRefs).toBeUndefined();
    expect(cleared.ok && evaluateSetup(cleared.plan.setups[0], rounded, cleared.plan.stock).zeroAt).toBe('centre, stock top');
  });

  test('[R183] set_setup refuses a change that makes the references unsolvable', () => {
    // Z0 on the +X end face works while the part is tilted 30°, not at 10°
    const plan = planWith(withRefs({refs: [{axes: ['Z'], kind: 'face', id: 1}]}, s => { s.tilt = {axis: 'Y', deg: 30}; }));
    expect(evaluateSetup(plan.setups[0], rounded, plan.stock).originRefError).toBeUndefined();
    expect(setSetup(plan, {name: 'Setup 1', tiltDeg: 25}, env()).ok).toBe(true);
    const res = setSetup(plan, {name: 'Setup 1', tiltDeg: 10}, env());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/origin references no longer solve.*Z0 is not fixed/);
  });
});

describe('Setup origin probing plan ([R185], [R186])', () => {
  test('[E128] [R186] plans one step per probed feature, with stock steps for unreferenced axes', () => {
    const s = withRefs({refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}]});
    expect(probingStepTexts(s, rounded, defaultStock())).toEqual(['1. \u00d810.00 arc (face #3): 4 touches (OD)', '2. Face #2: 1 touch']);

    // no references: stock centre (both X walls, both Y walls) and the stock top
    expect(probingStepTexts(defaultSetup(), rounded, defaultStock())).toEqual([
      '1. Stock left side: 1 touch', '2. Stock right side: 1 touch', '3. Stock front side: 1 touch',
      '4. Stock back side: 1 touch', '5. Stock top: 1 touch',
    ]);
    const bottom = defaultSetup();
    bottom.originZ = 'stock-bottom';
    expect(buildProbePlan(bottom, rounded, defaultStock()).error).toMatch(/stock bottom cannot be probed/);
    // a straight edge is probed through its two faces; edges are never touched
    const edge = withRefs({refs: [{axes: ['X', 'Z'], kind: 'edge', id: 15}, {axes: ['Y'], kind: 'face', id: 2}]});
    expect(probingStepTexts(edge, rounded, defaultStock())).toEqual(['1. Face #6: 1 touch', '2. Face #7: 1 touch', '3. Face #2: 1 touch']);
  });

  test('[E129] [R186] tilted faces need 3 touches (2 minimum) and suggest points up the slope', () => {
    const s = withRefs({refs: [
      {axes: ['X'], kind: 'face', id: 7}, {axes: ['Y'], kind: 'face', id: 2}, {axes: ['Z'], kind: 'face', id: 6},
    ]}, x => { x.tilt = {axis: 'Y', deg: 10}; });
    const plan = buildProbePlan(s, rounded, defaultStock());
    expect(plan.error).toBeUndefined();
    expect(plan.steps.map(st => st.label)).toEqual(['Face #7', 'Face #2', 'Face #6']);
    const top = plan.steps[2];
    expect(top.kind == 'plane' && [top.aligned, top.minTouches, top.touches]).toEqual([false, 2, 3]);
    if (top.kind == 'plane') {
      expect(top.tiltDeg).toBeCloseTo(10, 6);
      expect(top.slopeDeg).toBeCloseTo(10, 6);
      expect(top.suggested).toHaveLength(3);
      expect(Math.abs(top.suggested[0][0] - top.suggested[1][0])).toBeGreaterThan(1);
    }
    expect(probingStepTexts(s, rounded, defaultStock())[0]).toBe('1. Face #7: 3 touches (tilted 10.00\u00b0)');
  });

  test('[R182] description groups axes in X, Y, Z order', () => {
    expect(describeOriginRefs({refs: [{axes: ['Z'], kind: 'face', id: 14}, {axes: ['X', 'Y'], kind: 'face', id: 3}]}, rounded, 'centre', 'stock top'))
        .toBe('X0 Y0: \u00d810.00 arc (face #3) \u00b7 Z0: face #14');
  });
});
