import {
  buildDeviations, CamLeftoverOp, CamLeftoverReport, deviationForAgent, deviationVerdict, mergeLeftoverReports, planDeviation,
  planDeviationForAgent,
} from './camDeviation';
import type {CamGougeReport} from './camGenerator';
import type {PlanOperation} from './machiningPlan';

const op = (over: Partial<PlanOperation> = {}): PlanOperation => ({
  id: 1, name: 'Pocket', type: 'pocket', setup: 'Setup 1',
  tool: {description: '6mm flat 3FL', missing: true, diameterMm: 6} as any,
  faceIds: [13], edgeIds: [], ...over,
});

const gouge = (volume = 0, depth = 0, opId = 1): CamGougeReport => ({
  checked: true, toleranceMm: 0.02, ok: volume == 0, volumeMm3: volume, maxDepthMm: depth,
  locationCount: volume > 0 ? 1 : 0,
  locations: volume > 0 ? [{opId, opName: 'Pocket', xMm: 5, yMm: 0, zMm: -7.5, zMinMm: -9, zMaxMm: -6, volumeMm3: volume, depthMm: depth}] : [],
  operations: [{id: opId, name: 'Pocket', volumeMm3: volume, maxDepthMm: depth, toleranceMm: 0.02}],
});

const leftOp = (over: Partial<CamLeftoverOp> = {}): CamLeftoverOp => ({
  id: 1, name: 'Pocket', toleranceMm: 0.02, stockToLeaveMm: 0, checked: true, faceCount: 2, samples: 600,
  resolutionMm: 0.9, maxMm: 0.004, meanMm: 0.002, inTolPercent: 100, overPercent: 0, underPercent: 0,
  restPercent: 0, undercutPercent: 0, overOnFloorsPercent: 0,
  faces: [{faceId: 13, kind: 'floor', expectedMm: 0, samples: 300, resolutionMm: 0.8, maxMm: 0.004, meanMm: 0.002, minMm: 0, inTolPercent: 100, overPercent: 0, underPercent: 0, restPercent: 0, undercutPercent: 0}],
  ...over,
});

const left = (o: Partial<CamLeftoverOp> = {}): CamLeftoverReport => ({checked: true, seconds: 0.1, operations: [leftOp(o)]});
const ok = {id: 1, name: 'Pocket', status: 'ok' as const, moves: 10};

describe('Deviation verdicts (camDeviation.ts)', () => {
  test('[R126] pass, stock to leave, tolerance and gouge-over-leftover precedence', () => {
    expect(deviationVerdict(op(), ok, gouge(), left()).verdict).toBe('pass');
    // roughing with stock to leave: walls hold 0.5 mm and the floor 0 -> pass
    expect(deviationVerdict(op({stockToLeaveMm: 0.5}), ok, gouge(), left({stockToLeaveMm: 0.5, maxMm: 0.504})))
        .toMatchObject({verdict: 'pass', stockToLeaveMm: 0.5});
    // a gouge shallower than the tolerance is not a gouge
    expect(deviationVerdict(op({toleranceMm: 0.05}), ok, gouge(0.01, 0.03), left()).verdict).toBe('pass');
    expect(deviationVerdict(op(), ok, gouge(0.01, 0.03), left()).verdict).toBe('gouge');
    // gouge wins over leftover
    const g = deviationVerdict(op(), ok, gouge(557.7, 3.0), left({overPercent: 40, inTolPercent: 60}));
    expect(g).toMatchObject({verdict: 'gouge', gouge: {maxDepthMm: 3, volumeMm3: 557.7}});
    expect(g.reason).toContain('3.000 mm deep');
    expect(g.gouge!.locations).toHaveLength(1);
  });

  test('[R126] leftover reasons: rest material, undercut, too shallow, walls, under-left', () => {
    const v = (o: Partial<CamLeftoverOp>) => deviationVerdict(op(), ok, gouge(), left(o));
    expect(v({overPercent: 12, restPercent: 100})).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('cutter cannot reach')});
    expect(v({overPercent: 30, restPercent: 0, undercutPercent: 100})).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('overhang')});
    expect(v({overPercent: 60, overOnFloorsPercent: 70})).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('too shallow')});
    expect(v({overPercent: 20, overOnFloorsPercent: 0})).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('walls')});
    expect(v({underPercent: 5})).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('less material')});
  });

  test('[R126] unchecked: stub type, failed op, missing or failed checks', () => {
    // [R131] a gouge-free chamfer of sharp edges (no target faces) passes; with a gouge it is a gouge
    const noFaces = left({checked: false, error: 'No target faces to measure.'});
    expect(deviationVerdict(op({type: 'chamfer', faceIds: []}), ok, gouge(), noFaces))
        .toMatchObject({verdict: 'pass', reason: expect.stringContaining('no modelled chamfer face')});
    expect(deviationVerdict(op({type: 'chamfer', faceIds: []}), ok, gouge(0.5, 0.2), noFaces).verdict).toBe('gouge');
    expect(deviationVerdict(op(), ok, gouge(), noFaces).verdict).toBe('unchecked');
    expect(deviationVerdict(op({type: 'tap'}), undefined, gouge(), left())).toMatchObject({verdict: 'unchecked', reason: expect.stringContaining('stub')});
    expect(deviationVerdict(op(), {...ok, status: 'empty', message: 'no cutting moves'}, gouge(), left()).reason).toContain('no toolpath (empty');
    expect(deviationVerdict(op(), ok, undefined, undefined).verdict).toBe('unchecked');
    expect(deviationVerdict(op(), ok, {checked: false, error: 'stopped'}, undefined).reason).toContain('stopped');
    expect(deviationVerdict(op(), ok, gouge(), undefined).reason).toContain('leftover not measured');
    expect(deviationVerdict(op(), ok, gouge(), left({checked: false, error: 'No target faces to measure.'})).reason).toContain('No target faces');
    expect(deviationVerdict(op(), ok, gouge(), {checked: false, error: 'boom'}).reason).toContain('boom');
  });

  test('[R126] [R123] builds per-op deviations, merges reports and compacts them for the agent', () => {
    const ops = [op(), op({id: 2, name: 'Tap', type: 'tap'})];
    const devs = buildDeviations(ops, [ok], gouge(), left());
    expect(devs.map(d => d.verdict)).toEqual(['pass', 'unchecked']);
    expect(mergeLeftoverReports([left(), {checked: true, operations: [leftOp({id: 2})]}])!.operations).toHaveLength(2);
    expect(mergeLeftoverReports([left(), {checked: false, error: 'x'}])).toMatchObject({checked: false, error: 'x'});
    const compact = deviationForAgent(deviationVerdict(op(), ok, gouge(), left({overPercent: 12, inTolPercent: 88, restPercent: 100,
      faces: [{...leftOp().faces![0], inTolPercent: 88, restPercent: 100, worst: {xMm: 1, yMm: 2, zMm: -6, leftoverMm: 1.6}}]})));
    expect(compact).toMatchObject({
      verdict: 'leftover', toleranceMm: 0.02,
      gouge: {maxDepthMm: 0, volumeMm3: 0},
      leftover: {maxMm: 0.004, inTolPercent: 88, faces: [{faceId: 13, kind: 'floor', restPercent: 100, worst: {leftoverMm: 1.6}}]},
    });
    expect(JSON.stringify(compact).length).toBeLessThan(900);
  });

  test('[R128] robust rule: isolated outliers (<= 1% or 99th-percentile excess within tolerance) do not fail an op', () => {
    const v = (o: Partial<CamLeftoverOp>) => deviationVerdict(op(), ok, gouge(), left(o));
    // one sample in 200 at 5.2 mm: 0.5% over -> pass, even though the raw max is large
    expect(v({maxMm: 5.2, robustMaxMm: 0.01, robustExcessMm: 0.01, overPercent: 0.5, inTolPercent: 99.5}).verdict).toBe('pass');
    // many samples over, but their 99th percentile excess is within tolerance -> pass
    expect(v({robustExcessMm: 0.015, overPercent: 3}).verdict).toBe('pass');
    // more than 1% over AND robust excess beyond tolerance -> leftover
    expect(v({robustExcessMm: 0.151, overPercent: 7.7, restPercent: 98.7}).verdict).toBe('leftover');
    // less than stock to leave: 1st-percentile deficit below -tol with > 1% of samples
    expect(v({robustUnderMm: -0.2, underPercent: 5}).reason).toContain('less material');
    expect(v({robustUnderMm: -0.01, underPercent: 5}).verdict).toBe('pass');
  });

  test('[R129] material left for a later op is noted with its plan position and keeps the op passing', () => {
    const ops = [op(), op({id: 5, name: 'Woodruff slots', type: 'slot'})];
    const report: CamLeftoverReport = {checked: true, operations: [
      leftOp({robustMaxMm: 0.204, maxMm: 10.2, robustExcessMm: 0.004, leftForLater: [{id: 5, name: 'Woodruff slots', percent: 22.3, robustMaxMm: 5.2, maxMm: 5.2}]}),
      leftOp({id: 5, name: 'Woodruff slots'}),
    ]};
    const [d1] = buildDeviations(ops, [ok, {...ok, id: 5}], gouge(), report, [op({id: 9, name: 'Facing', type: 'face'}), ...ops]);
    expect(d1).toMatchObject({verdict: 'pass', note: '5.20 mm left for op 3 (Woodruff slots)'});
    expect(deviationForAgent(d1)).toMatchObject({
      verdict: 'pass', note: '5.20 mm left for op 3 (Woodruff slots)',
      leftover: {robustMaxMm: 0.204, maxMm: 10.2, leftForLater: [{id: 5, robustMaxMm: 5.2}]},
    });
    // numbered within the setup: an op of another setup before them does not count ([R108])
    const [d2] = buildDeviations(ops, [ok, {...ok, id: 5}], gouge(), report, [op({id: 9, name: 'Facing', type: 'face', setup: 'Setup 2'}), ...ops]);
    expect(d2.note).toBe('5.20 mm left for op 2 (Woodruff slots)');
  });

  test('[E111] [R129] residual a later op leaves after cutting into an earlier op\'s faces keeps the earlier op passing and counts against the later op', () => {
    const ops = [op(), op({id: 3, name: 'Bayonet 1 undercut slot', type: 'slot'})];
    const small = {id: 3, name: 'Bayonet 1 undercut slot', percent: 7, robustMaxMm: 5.2, maxMm: 5.2, residualPercent: 0.1, residualMaxMm: 0.086};
    const reportSmall: CamLeftoverReport = {checked: true, operations: [
      leftOp({robustMaxMm: 0.009, maxMm: 5.2, robustExcessMm: 0.009, leftForLater: [small]}),
      leftOp({id: 3, name: 'Bayonet 1 undercut slot'}),
    ]};
    const [a1, a2] = buildDeviations(ops, [ok, {...ok, id: 3}], gouge(), reportSmall);
    expect(a1).toMatchObject({verdict: 'pass', note: '5.20 mm left for op 2 (Bayonet 1 undercut slot), 0.09 mm still left after it'});
    // 0.1% of op 1's samples is within the 1% outlier allowance: the slot is not blamed either
    expect(a2.verdict).toBe('pass');
    expect(a2.inherited).toBeUndefined();

    const big = {...small, residualPercent: 5, residualMaxMm: 0.65};
    const reportBig: CamLeftoverReport = {checked: true, operations: [
      leftOp({robustMaxMm: 0.009, maxMm: 5.2, robustExcessMm: 0.009, leftForLater: [big]}),
      leftOp({id: 3, name: 'Bayonet 1 undercut slot'}),
    ]};
    const [b1, b2] = buildDeviations(ops, [ok, {...ok, id: 3}], gouge(), reportBig);
    expect(b1.verdict).toBe('pass');
    expect(b2).toMatchObject({
      verdict: 'leftover',
      reason: expect.stringContaining('leaves 0.65 mm on faces of op 1'),
      inherited: [{opId: 1, percent: 5, residualMaxMm: 0.65}],
    });
    expect(deviationForAgent(b2)).toMatchObject({leftOnEarlierOpsFaces: [{opId: 1, residualMaxMm: 0.65}]});
  });

  test('[R130] plan-level verdict: gouge from any op, robust leftover after all operations, or unchecked', () => {
    const plan = (o: Record<string, unknown> = {}) => ({
      opIds: [1, 5], toleranceMm: 0.02, checked: true, samples: 2673, resolutionMm: 1, maxMm: 0.153, robustMaxMm: 0.145,
      robustExcessMm: 0.145, robustUnderMm: 0, meanMm: 0.005, inTolPercent: 96.3, overPercent: 3.7, underPercent: 0,
      restPercent: 100, undercutPercent: 0, overOnFloorsPercent: 0, faces: [], ...o,
    });
    expect(planDeviation('Setup 1', gouge(), {checked: true, plan: plan()})).toMatchObject({
      setup: 'Setup 1', verdict: 'leftover', reason: expect.stringContaining('rest material'), leftover: {robustMaxMm: 0.145},
    });
    expect(planDeviation('Setup 1', gouge(), {checked: true, plan: plan({overPercent: 0.3, robustExcessMm: 0.01, inTolPercent: 99.7})}).verdict).toBe('pass');
    expect(planDeviation('Setup 1', gouge(4.5, 0.8), {checked: true, plan: plan()})).toMatchObject({verdict: 'gouge', gouge: {maxDepthMm: 0.8}});
    expect(planDeviation('Setup 1', gouge(), {checked: true})).toMatchObject({verdict: 'unchecked'});
    expect(planDeviation('Setup 1', undefined, undefined).verdict).toBe('unchecked');
    expect(planDeviationForAgent(planDeviation('Setup 1', gouge(), {checked: true, plan: plan()}))).toMatchObject({
      verdict: 'leftover', gouge: {maxDepthMm: 0}, leftover: {robustMaxMm: 0.145, inTolPercent: 96.3},
    });
  });
});
