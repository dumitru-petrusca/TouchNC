import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepEdge, StepFace, StepModel} from '../step/stepModel';
import {emptyPlan, MachiningPlan, PlanOperation, updateOperation} from './machiningPlan';
import {
  buildPlanFileDocument, conflictedCopyPath, encodePlanFile, planFileName, planFilePath, readPlanFile, utf8Decode,
  utf8Encode,
} from './camPlanDoc';
import {
  collectPlanRefs, matchRefs, modelSignature, planFingerprints, planReviewItems, positionTolerance, rematchSummary,
  reviewMessage, setupNeedsReview,
} from './planRefs';
import {evaluateSetup} from './camSetup';
import {buildCamContextSummary, CamAgentContext} from './camTools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

type V = [number, number, number];

/** A synthetic B-rep face (only the fields the matcher and plan validation read). */
function face(id: number, f: Partial<StepFace> & { centroid: V, area: number, surfaceType: StepFace['surfaceType'] }): StepFace {
  const half = Math.sqrt(f.area) / 2;
  return {
    id, meshIndex: 0, meshName: 'part', firstTriangle: 0, lastTriangle: 0, triangleCount: 0,
    bounds: {min: [f.centroid[0] - half, f.centroid[1] - half, f.centroid[2] - half], max: [f.centroid[0] + half, f.centroid[1] + half, f.centroid[2] + half]},
    planar: f.surfaceType == 'planar', edgeIds: [], adjacentFaceIds: [], ...f,
  } as StepFace;
}

function edge(id: number, e: Partial<StepEdge> & { kind: StepEdge['kind'], start: V, end: V, length: number }): StepEdge {
  const min = [0, 1, 2].map(i => Math.min(e.start[i], e.end[i], e.center ? e.center[i] - (e.radius ?? 0) : Infinity)) as V;
  const max = [0, 1, 2].map(i => Math.max(e.start[i], e.end[i], e.center ? e.center[i] + (e.radius ?? 0) : -Infinity)) as V;
  if (e.center && e.axis) {
    // a circle lies in the plane normal to its axis (Z here)
    min[2] = max[2] = e.center[2];
  }
  return {
    id, meshIndex: 0, meshName: 'part', faceIds: [], closed: false, points: new Float32Array(0),
    bounds: {min, max}, ...e,
  } as StepEdge;
}

/**
 * A 20 × 20 block `h` high with a vertical hole of radius `r` at (hx, 0) (or no hole), faces and
 * edges listed in `order` (reversed for a re-ordered export).
 */
function block(opts: { h?: number, r?: number, holes?: number[], reverse?: boolean } = {}): StepModel {
  const h = opts.h ?? 10;
  const r = opts.r ?? 3.175;
  const holes = opts.holes ?? [0];
  const holeArea = holes.length * Math.PI * r * r;
  const faces: Array<Omit<StepFace, 'id'>> = [
    face(0, {surfaceType: 'planar', normal: [0, 0, 1], centroid: [0, 0, h], area: 400 - holeArea}),
    face(0, {surfaceType: 'planar', normal: [0, 0, -1], centroid: [0, 0, 0], area: 400 - holeArea}),
    face(0, {surfaceType: 'planar', normal: [1, 0, 0], centroid: [10, 0, h / 2], area: 20 * h}),
    face(0, {surfaceType: 'planar', normal: [-1, 0, 0], centroid: [-10, 0, h / 2], area: 20 * h}),
    face(0, {surfaceType: 'planar', normal: [0, 1, 0], centroid: [0, 10, h / 2], area: 20 * h}),
    face(0, {surfaceType: 'planar', normal: [0, -1, 0], centroid: [0, -10, h / 2], area: 20 * h}),
    ...holes.map(x => face(0, {
      surfaceType: 'cylindrical', axis: [0, 0, 1], center: [x, 0, h / 2], radius: r,
      centroid: [x, 0, h / 2], area: 2 * Math.PI * r * h,
    })),
  ];
  const edges: Array<Omit<StepEdge, 'id'>> = [
    edge(0, {kind: 'straight', direction: [0, 1, 0], start: [10, -10, h], end: [10, 10, h], length: 20}),
    edge(0, {kind: 'straight', direction: [0, 0, 1], start: [10, 10, 0], end: [10, 10, h], length: h}),
    ...holes.flatMap(x => [
      edge(0, {kind: 'circular', closed: true, axis: [0, 0, 1], center: [x, 0, h], radius: r, start: [x + r, 0, h], end: [x + r, 0, h], length: 2 * Math.PI * r}),
      edge(0, {kind: 'circular', closed: true, axis: [0, 0, 1], center: [x, 0, 0], radius: r, start: [x + r, 0, 0], end: [x + r, 0, 0], length: 2 * Math.PI * r}),
    ]),
  ];
  const order = <T>(a: T[]) => (opts.reverse ? [...a].reverse() : a);
  const fs2 = order(faces).map((f, i) => ({...f, id: i + 1}) as StepFace);
  const es2 = order(edges).map((e, i) => ({...e, id: i + 1}) as StepEdge);
  return {
    fileName: 'Body.STEP', source: 'local', parts: [], faces: fs2, edges: es2,
    bounds: {min: [-10, -10, 0], max: [10, 10, h]}, size: [20, 20, h], triangleCount: 0,
  };
}

/** Face/edge IDs of the block's features in a given model (by geometry, for assertions). */
const ids = (m: StepModel) => ({
  top: m.faces.find(f => f.normal?.[2] == 1)!.id,
  side: m.faces.find(f => f.normal?.[0] == 1)!.id,
  hole: m.faces.find(f => f.surfaceType == 'cylindrical')?.id,
  topCircle: m.edges.find(e => e.kind == 'circular' && e.center![2] > 0)?.id,
  bottomCircle: m.edges.find(e => e.kind == 'circular' && e.center![2] == 0)?.id,
  topEdge: m.edges.find(e => e.kind == 'straight' && e.direction![1] == 1)!.id,
});

const tool = {number: 1, description: '6mm flat', diameterMm: 6, type: 'FLAT', missing: false};

function op(id: number, name: string, o: Partial<PlanOperation>): PlanOperation {
  return {id, name, type: 'pocket', setup: 'Setup 1', tool, faceIds: [], edgeIds: [], ...o};
}

/** A plan on `m`: Op 1 faces the top, Op 2 bores the hole (face + both circles), origin on the side and top. */
function planOn(m: StepModel): MachiningPlan {
  const i = ids(m);
  const base = emptyPlan();
  return {
    ...base,
    name: 'Body',
    setups: [{...base.setups[0], originRefs: {refs: [{axes: ['X'], kind: 'face', id: i.side}, {axes: ['Z'], kind: 'face', id: i.top}]}}],
    operations: [
      op(1, 'Face top', {type: 'face', faceIds: [i.top], edgeIds: [i.topEdge]}),
      op(2, 'Bore 6.35', {type: 'bore', faceIds: [i.hole!], edgeIds: [i.topCircle!, i.bottomCircle!]}),
    ],
    nextId: 3,
  };
}

const save = (p: MachiningPlan, m: StepModel) => encodePlanFile(buildPlanFileDocument(p, 'Setup 1', 'Body.STEP', [], m));

describe('CAM plan file and reference re-matching (camPlanDoc.ts, planRefs.ts)', () => {
  test('[E190] [R240] [R241] [C7] the plan file carries the format, STEP name, model hash and a fingerprint per referenced face and edge', () => {
    const m = block();
    const p = planOn(m);
    const doc = JSON.parse(utf8Decode(save(p, m)));
    expect(doc).toMatchObject({format: 'touchnc-plan', version: 1, stepFile: 'Body.STEP', activeSetupName: 'Setup 1'});
    expect(doc.model).toEqual({...modelSignature(m), bounds: [[-10, -10, 0], [10, 10, 10]]});
    expect(doc.model.hash).toMatch(/^m1:7:4:/);
    const i = ids(m);
    expect(Object.keys(doc.refs.faces).map(Number).sort()).toEqual([i.top, i.side, i.hole].sort());
    expect(Object.keys(doc.refs.edges).map(Number).sort()).toEqual([i.topEdge, i.topCircle, i.bottomCircle].sort());
    expect(doc.refs.faces[String(i.hole)]).toMatchObject({type: 'cylindrical', axis: [0, 0, 1], radius: 3.175, centroid: [0, 0, 5]});
    expect(doc.refs.edges[String(i.topCircle)]).toMatchObject({kind: 'circular', closed: true, radius: 3.175, mid: [0, 0, 10]});
    expect(collectPlanRefs(p)).toEqual({faces: [i.top, i.side, i.hole].sort((a, b) => a! - b!), edges: [i.topEdge, i.topCircle, i.bottomCircle].sort((a, b) => a! - b!)});
    // 2-space indented UTF-8 JSON ending with a line break
    expect(utf8Decode(save(p, m))).toMatch(/^\{\n {2}"format": "touchnc-plan",[\s\S]*\}\n$/);
  });

  test('[R240] [R242] plan file names and paths sit next to the STEP file; the conflicted copy keeps the stem', () => {
    expect(planFilePath('/CAM/Body.STEP')).toBe('/CAM/Body.touchnc');
    expect(planFilePath('C:\\cad\\part.stp')).toBe('C:\\cad\\part.touchnc');
    expect(planFilePath('/x.y/noext')).toBe('/x.y/noext.touchnc');
    expect(planFileName('Body.STEP')).toBe('Body.touchnc');
    expect(conflictedCopyPath('/CAM/Body.touchnc')).toBe('/CAM/Body (conflicted copy).touchnc');
  });

  test('[E191] [R245] an unchanged model loads the plan as saved, without re-matching', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
    const a = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
    const b = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'sd');
    expect(modelSignature(a).hash).toBe(modelSignature(b).hash);
    const p = {...emptyPlan(a), operations: [op(1, 'Pocket', {faceIds: [6, 5], edgeIds: [2]})], nextId: 2};
    const r = readPlanFile(encodePlanFile(buildPlanFileDocument(p, 'Setup 1', 'rounded-cube.step', [], a)), b);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    expect(r.rematch).toBeUndefined();
    expect(r.plan.operations[0]).toMatchObject({faceIds: [6, 5], edgeIds: [2]});
  });

  test('[E194] [R245] a re-ordered export (faces and edges numbered in reverse) re-matches every reference to its new ID', async () => {
    const occt = await occtImportJs();
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
    const a = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
    // the same geometry, every face and edge renumbered in reverse order
    const nf = a.faces.length, ne = a.edges.length;
    const b: StepModel = {
      ...a,
      faces: [...a.faces].reverse().map((f, i) => ({...f, id: i + 1})),
      edges: [...a.edges].reverse().map((e, i) => ({...e, id: i + 1})),
    };
    const allFaces = a.faces.map(f => f.id);
    const allEdges = a.edges.map(e => e.id);
    const p = {...emptyPlan(a), operations: [op(1, 'Everything', {faceIds: allFaces, edgeIds: allEdges})], nextId: 2};
    // the hash ignores the order of faces: force a re-match by changing the stored hash
    const doc = buildPlanFileDocument(p, 'Setup 1', 'rounded-cube.step', [], a);
    doc.model.hash = 'm1:other';
    const r = readPlanFile(encodePlanFile(doc), b);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    expect(r.rematch!.review).toEqual([]);
    expect(r.rematch!.remapped).toBe(nf + ne);
    expect(r.plan.operations[0].faceIds).toEqual(allFaces.map(id => nf + 1 - id));
    expect(r.plan.operations[0].edgeIds).toEqual(allEdges.map(id => ne + 1 - id));
    expect(r.plan.operations[0].unresolvedRefs).toBeUndefined();
  });

  test('[E192] [R245] [M48] a face moved up 0.5 mm keeps its references; IDs follow a re-ordered export too', () => {
    const before = block();
    const after = block({h: 10.5, reverse: true});
    const p = {...planOn(before), operations: [planOn(before).operations[0]]};  // Op 1: top face + top edge
    p.setups = [{...p.setups[0], originRefs: undefined}];
    const r = readPlanFile(save(p, before), after);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    const i = ids(after);
    expect(r.plan.operations[0]).toMatchObject({faceIds: [i.top], edgeIds: [i.topEdge]});
    expect(r.rematch).toEqual({remapped: 2, review: []});
    expect(rematchSummary(3, 0)).toBe('Model changed: 3 references re-matched, 0 need review');
    expect(rematchSummary(1, 1)).toBe('Model changed: 1 reference re-matched, 1 needs review');
  });

  test('[E193] [R245] a Ø6.35 hole widened to Ø6.6 keeps the bore on its face and both circles; origin references follow', () => {
    const before = block();
    const after = block({r: 3.3, reverse: true});
    const r = readPlanFile(save(planOn(before), before), after);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    const i = ids(after);
    expect(r.plan.operations[1]).toMatchObject({faceIds: [i.hole], edgeIds: [i.topCircle, i.bottomCircle]});
    expect(r.plan.setups[0].originRefs!.refs.map(x => x.id)).toEqual([i.side, i.top]);
    expect(r.rematch!.review).toEqual([]);
    expect(planReviewItems(r.plan)).toEqual([]);
  });

  test('[E195] [R246] [M47] a removed hole is listed for review: the bore keeps its other data, loses the targets and blocks Generate', () => {
    const before = block();
    const after = block({holes: []});
    const r = readPlanFile(save(planOn(before), before), after);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    const bi = ids(before);
    expect(r.rematch!.review.map(reviewMessage)).toEqual([
      `Op 2 "Bore 6.35": face #${bi.hole} not found in the updated model`,
      `Op 2 "Bore 6.35": edge #${bi.topCircle} not found in the updated model`,
      `Op 2 "Bore 6.35": edge #${bi.bottomCircle} not found in the updated model`,
    ]);
    expect(r.rematch!.remapped).toBe(4);  // top face + top edge of Op 1, side + top origin references
    expect(rematchSummary(r.rematch!.remapped, r.rematch!.review.length)).toBe('Model changed: 4 references re-matched, 3 need review');
    const bore = r.plan.operations[1];
    expect(bore).toMatchObject({name: 'Bore 6.35', type: 'bore', faceIds: [], edgeIds: []});
    expect(bore.unresolvedRefs).toEqual([`face #${bi.hole}`, `edge #${bi.topCircle}`, `edge #${bi.bottomCircle}`]);
    expect(setupNeedsReview(r.plan, 'Setup 1')).toBe(true);
    // the plan file saved after the re-match keeps the review entries ([R247])
    const again = readPlanFile(save(r.plan, after), after);
    expect(again.status == 'ok' && again.plan.operations[1].unresolvedRefs).toEqual(bore.unresolvedRefs);
    // setting the targets again clears the review ([R246])
    const env = {model: after, toolName: () => '6mm flat', toolType: () => 'FLAT'};
    const fixed = updateOperation(r.plan, {id: 2, faceIds: [ids(after).top]}, env);
    expect(fixed.ok && fixed.plan.operations[1].unresolvedRefs).toBeUndefined();
    expect(fixed.ok && setupNeedsReview(fixed.plan, 'Setup 1')).toBe(false);
  });

  test('[E291] [M47] [R246] [R108] review owners use the per-setup op number and name the setup when there are several', () => {
    const before = block();
    const after = block({holes: []});
    const base = planOn(before);
    const two: MachiningPlan = {
      ...base,
      setups: [...base.setups, {...base.setups[0], name: 'Setup 2', originRefs: undefined}],
      operations: [base.operations[0], {...base.operations[1], setup: 'Setup 2'}],
    };
    const r = readPlanFile(save(two, before), after);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    const bi = ids(before);
    expect(r.rematch!.review.map(reviewMessage)[0]).toBe(`Setup 2 \u00b7 Op 1 "Bore 6.35": face #${bi.hole} not found in the updated model`);
    expect(planReviewItems(r.plan)[0]).toEqual({owner: 'Setup 2 \u00b7 Op 1 "Bore 6.35"', label: `face #${bi.hole}`});
  });

  test('[R246] [R245] an ambiguous reference (a hole split into two equally close holes) is reviewed, never guessed', () => {
    const before = block();
    const after = block({holes: [-0.5, 0.5]});
    const fps = planFingerprints(planOn(before), before);
    const match = matchRefs(fps, after);
    expect(match.faces.has(ids(before).hole!)).toBe(false);
    expect(match.faces.get(ids(before).top)).toBe(ids(after).top);
    expect(positionTolerance(after)).toBe(1.5);
  });

  test('[R246] lost setup references: origin refs report the origin error, a lost clamp face drops the vise, a lost up face becomes the nearest axis', () => {
    const before = block();
    const bi = ids(before);
    const base = emptyPlan();
    const p: MachiningPlan = {
      ...base,
      setups: [
        {...base.setups[0], originRefs: {refs: [{axes: ['X', 'Y'], kind: 'face', id: bi.hole!}, {axes: ['Z'], kind: 'face', id: bi.top}]}},
        {...base.setups[0], name: 'Setup 2', up: {kind: 'face', faceId: bi.top}},
      ],
      operations: [],
    };
    const doc = buildPlanFileDocument(p, 'Setup 1', 'Body.STEP', [], before);
    // a vise on Setup 1 clamping the hole face (not a valid clamp, but it holds a face ID) and the side
    (doc.plan.setups[0] as any).holding = {kind: 'vise', clampFaces: [bi.hole, bi.side], jawHeightMm: 5};
    const extra = planFingerprints({...p, operations: [op(1, 'x', {faceIds: [bi.hole!, bi.side]})]}, before).faces;
    doc.refs.faces[String(bi.side)] = extra[String(bi.side)];
    doc.model.hash = 'm1:other';
    // Setup 2's up face is lost too: make the after-model's top face unmatchable by moving it far
    const far = block({holes: [], h: 30});
    const r = readPlanFile(encodePlanFile(doc), far);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    const [s1, s2] = r.plan.setups;
    // the far-moved block loses the side too: both clamp faces are listed, the vise is dropped
    expect(s1.unresolvedRefs).toEqual([`origin face #${bi.hole}`, `origin face #${bi.top}`, `clamp face #${bi.hole}`, `clamp face #${bi.side}`]);
    expect(s1.originRefs).toBeUndefined();
    expect(s1.holding).toBeUndefined();
    expect(evaluateSetup(s1, far, r.plan.stock).originRefError)
        .toBe(`Origin face #${bi.hole}, origin face #${bi.top} not found in the updated model; set the origin references again.`);
    expect(s2.up).toEqual({kind: 'axis', axis: '+Z'});
    expect(s2.unresolvedRefs).toEqual([`up face #${bi.top}`]);
    expect(r.rematch!.review.map(reviewMessage)).toContain(`Setup 2: up face #${bi.top} not found in the updated model`);
  });

  test('[E199] [R248] the assistant context summary lists references to review; get_plan shows unresolvedRefs', () => {
    const before = block();
    const after = block({holes: []});
    const r = readPlanFile(save(planOn(before), before), after);
    if (r.status != 'ok') throw new Error('not ok');
    const ctx = {model: after, plan: r.plan, selectedFaceIds: [], selectedEdgeIds: [], activeSetupName: 'Setup 1'} as unknown as CamAgentContext;
    const bi = ids(before);
    expect(buildCamContextSummary(ctx)).toContain(
        `References to review (not found in the updated model): Op 2 "Bore 6.35": face #${bi.hole}; Op 2 "Bore 6.35": edge #${bi.topCircle}`);
  });

  test('[M46] [R242] an unreadable plan file is reported invalid', () => {
    const m = block();
    const bad = (t: string) => readPlanFile(utf8Encode(t), m);
    expect(bad('{"format":"touchnc-plan","version":1,"plan":{"na').status).toBe('invalid');
    expect(bad('{"format":"touchnc-cam","version":1}')).toEqual({status: 'invalid', reason: 'wrong format or version'});
    expect(bad('{"format":"touchnc-plan","version":1,"plan":{"setups":[],"operations":[]}}')).toEqual({status: 'invalid', reason: 'no valid setup'});
  });
});
