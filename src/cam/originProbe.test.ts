import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {CamSetup, CamStock, defaultSetup, defaultStock, Vec3} from './camSetup';
import {
  ALIGNED_TOL_DEG, buildProbePlan, circleBasis, describeProbeStep, ProbeCircleStep, ProbePlaneStep,
  probingStepTexts, tiltFromSquare,
} from './originProbe';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const TESTDATA = path.join(__dirname, '../step/testdata');
let cubeModel: StepModel;
let roundedModel: StepModel;
let plateModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const load = (file: string) => buildStepModel(
      occt.ReadStepFile(new Uint8Array(fs.readFileSync(path.join(TESTDATA, file))), {linearUnit: 'millimeter'}),
      file,
      'local',
  );
  cubeModel = load('cube-10x10.stp');
  roundedModel = load('rounded-cube.step');
  plateModel = load('plate-hole-boss.step');
});

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);

describe('originProbe geometry helpers and probing plans ([R185], [R186])', () => {
  test('[R186] tiltFromSquare and circleBasis compute angles and orthonormal bases', () => {
    expect(tiltFromSquare([0, 0, 1])).toBeCloseTo(0, 6);
    expect(tiltFromSquare([-1, 0, 0])).toBeCloseTo(0, 6);
    expect(tiltFromSquare([0, -1, 0])).toBeCloseTo(0, 6);
    const rad = 10 * Math.PI / 180;
    expect(tiltFromSquare([Math.sin(rad), 0, Math.cos(rad)])).toBeCloseTo(10, 4);
    expect(ALIGNED_TOL_DEG).toBe(0.05);

    expect(circleBasis([0, 0, 1])).toEqual([[1, 0, 0], [0, 1, 0]]);
    expect(circleBasis([0, 0, -1])).toEqual([[1, 0, 0], [0, -1, 0]]);

    const tiltedAxis: Vec3 = [0, 0.6, 0.8];
    const [u, v] = circleBasis(tiltedAxis);
    expect(len(u)).toBeCloseTo(1, 6);
    expect(len(v)).toBeCloseTo(1, 6);
    expect(dot(u, tiltedAxis)).toBeCloseTo(0, 6);
    expect(dot(v, tiltedAxis)).toBeCloseTo(0, 6);
    expect(dot(u, v)).toBeCloseTo(0, 6);
  });

  test('[R186] box stock origins: centre (mid walls), corners, edge centres, model-top, stock-bottom, and face-up', () => {
    const stock = defaultStock();

    // Default centre + stock-top: 2 X walls (mid), 2 Y walls (mid), 1 stock top
    const centrePlan = buildProbePlan(defaultSetup(), cubeModel, stock);
    expect(centrePlan.error).toBeUndefined();
    expect(centrePlan.steps.map(s => s.key)).toEqual(['stock:-x', 'stock:+x', 'stock:-y', 'stock:+y', 'stock:top']);
    expect(centrePlan.groups.map(g => [g.axes, g.combine])).toEqual([
      [['X'], 'mid'],
      [['Y'], 'mid'],
      [['Z'], 'plane'],
    ]);
    expect(centrePlan.rows.map(r => r.axis)).toEqual(['X', 'Y', 'Z']);
    expect(probingStepTexts(defaultSetup(), cubeModel, stock)).toEqual([
      '1. Stock left side: 1 touch',
      '2. Stock right side: 1 touch',
      '3. Stock front side: 1 touch',
      '4. Stock back side: 1 touch',
      '5. Stock top: 1 touch',
    ]);

    // Front-left corner + model-top: single left & front walls + planar top face
    const flSetup: CamSetup = {...defaultSetup(), originXY: 'front-left', originZ: 'model-top'};
    const flPlan = buildProbePlan(flSetup, cubeModel, stock);
    expect(flPlan.error).toBeUndefined();
    expect(flPlan.steps.map(s => s.key)).toEqual(['stock:-x', 'stock:-y', expect.stringMatching(/^face:\d+$/)]);
    expect(flPlan.steps[2].label).toMatch(/^Model top \(face #\d+\)$/);
    expect(flPlan.groups.map(g => g.combine)).toEqual(['plane', 'plane', 'plane']);

    // Back-right corner + right/back edge centres
    const brPlan = buildProbePlan({...defaultSetup(), originXY: 'back-right'}, cubeModel, stock);
    expect(brPlan.steps.map(s => s.key)).toEqual(['stock:+x', 'stock:+y', 'stock:top']);

    const leftPlan = buildProbePlan({...defaultSetup(), originXY: 'left'}, cubeModel, stock);
    expect(leftPlan.steps.map(s => s.key)).toEqual(['stock:-x', 'stock:-y', 'stock:+y', 'stock:top']);

    // stock-bottom cannot be probed
    const botPlan = buildProbePlan({...defaultSetup(), originZ: 'stock-bottom'}, cubeModel, stock);
    expect(botPlan.error).toMatch(/stock bottom cannot be probed/i);
    expect(botPlan.steps).toEqual([]);
    expect(probingStepTexts({...defaultSetup(), originZ: 'stock-bottom'}, cubeModel, stock)).toEqual([botPlan.error]);

    // model-top fails when setup is tilted so no horizontal flat face lies at model top
    const tiltedModelTop: CamSetup = {...defaultSetup(), tilt: {axis: 'Y', deg: 15}, originZ: 'model-top'};
    const tiltedErr = buildProbePlan(tiltedModelTop, cubeModel, stock);
    expect(tiltedErr.error).toMatch(/no flat face lies at the model top/i);

    // up: planar face probes that face for Z
    const topFace = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[2] > 0.9)!;
    const faceUpPlan = buildProbePlan({...defaultSetup(), up: {kind: 'face', faceId: topFace.id}}, cubeModel, stock);
    expect(faceUpPlan.error).toBeUndefined();
    expect(faceUpPlan.steps.at(-1)?.key).toBe(`face:${topFace.id}`);
  });

  test('[R186] round stock (cylinder/tube) generates an OD circle probe step for XY', () => {
    const cylStock: CamStock = {...defaultStock(), shape: 'cylinder', mode: 'fixed', diameterMm: 25, heightMm: 12};
    const plan = buildProbePlan(defaultSetup(), cubeModel, cylStock);
    expect(plan.error).toBeUndefined();
    expect(plan.steps).toHaveLength(2);
    const od = plan.steps[0] as ProbeCircleStep;
    expect(od).toMatchObject({kind: 'circle', key: 'stock:od', mode: 'od', diameter: 25, minTouches: 3, touches: 4});
    expect(od.suggested).toHaveLength(4);
    expect(od.outline[0]).toHaveLength(48);
    expect(describeProbeStep(od)).toContain('4 touches (OD)');

    // Round stock tipped sideways (axis +X, setup up +Z) falls back to box-style centre walls
    const sidewaysStock: CamStock = {...cylStock, axis: '+X'};
    const sidePlan = buildProbePlan({...defaultSetup(), originXY: 'front-left'}, cubeModel, sidewaysStock);
    expect(sidePlan.error).toBeUndefined();
    expect(sidePlan.steps.map(s => s.key)).toEqual(['stock:-x', 'stock:+x', 'stock:-y', 'stock:+y', 'stock:top']);
  });

  test('[R185] [R186] probes holes (ID), bosses (OD), partial arcs, and faces with holes (centroid fallback)', () => {
    const stock = defaultStock();
    // plate-hole-boss.step: top face has a hole + boss; face #8 is a full Ø6 hole; also has a boss
    const cylFaces = plateModel.faces.filter(f => f.surfaceType == 'cylindrical');
    expect(cylFaces.length).toBeGreaterThanOrEqual(2);
    const topFace = plateModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[2] > 0.9 && f.area > 500)!;

    // Hole (ID) + top face (centroid might be inside or outside triangles)
    const holeSetup: CamSetup = {
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y'], kind: 'face', id: 8}, {axes: ['Z'], kind: 'face', id: topFace.id}]},
    };
    const holePlan = buildProbePlan(holeSetup, plateModel, stock);
    expect(holePlan.error).toBeUndefined();
    expect(holePlan.steps).toHaveLength(2);
    const holeStep = holePlan.steps[0] as ProbeCircleStep;
    expect(holeStep).toMatchObject({kind: 'circle', faceId: 8, mode: 'id', minTouches: 3, touches: 4});
    expect(describeProbeStep(holeStep)).toContain('4 touches (ID)');
    expect(holePlan.steps[1]).toMatchObject({kind: 'plane', faceId: topFace.id, aligned: true, touches: 1});

    // Boss (OD): pick the convex cylinder face
    const otherCyl = cylFaces.find(f => f.id != 8)!;
    const bossSetup: CamSetup = {
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y'], kind: 'face', id: otherCyl.id}]},
    };
    const bossPlan = buildProbePlan(bossSetup, plateModel, stock);
    expect(bossPlan.error).toBeUndefined();
    expect((bossPlan.steps[0] as ProbeCircleStep).mode).toBe('od');

    // Partial arc cylindrical face on rounded-cube.step (face #3, 90° fillet)
    const arcSetup: CamSetup = {
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}]},
    };
    const arcPlan = buildProbePlan(arcSetup, roundedModel, stock);
    expect(arcPlan.error).toBeUndefined();
    const arcStep = arcPlan.steps[0] as ProbeCircleStep;
    expect(arcStep.kind).toBe('circle');
    expect(arcStep.suggested).toHaveLength(4);
    // All 4 suggested points lie on the 90° arc (not spread around 360°)
    const dists = arcStep.suggested.map(p => Math.hypot(p[0] - arcStep.center[0], p[2] - arcStep.center[2]));
    dists.forEach(d => expect(d).toBeCloseTo(arcStep.diameter / 2, 2));
    // First and last points span ~67.5° (< 90°)
    const first = arcStep.suggested[0], last = arcStep.suggested[3];
    expect(Math.hypot(last[0] - first[0], last[2] - first[2])).toBeLessThan(arcStep.diameter * 0.8);
  });

  test('[R186] probes tilted planar faces with 3 spread touch points and describes tilt angle', () => {
    const stock = defaultStock();
    const topFace = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[2] > 0.9)!;
    const rightFace = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[0] > 0.9)!;
    const frontFace = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[1] < -0.9)!;

    // Tilt setup 15° about Y: top and right faces become tilted by 15°, front face stays aligned
    const tiltedSetup: CamSetup = {
      ...defaultSetup(),
      tilt: {axis: 'Y', deg: 15},
      originRefs: {
        refs: [
          {axes: ['Z'], kind: 'face', id: topFace.id},
          {axes: ['X'], kind: 'face', id: rightFace.id},
          {axes: ['Y'], kind: 'face', id: frontFace.id},
        ],
      },
    };
    const plan = buildProbePlan(tiltedSetup, cubeModel, stock);
    expect(plan.error).toBeUndefined();
    const zStep = plan.steps[0] as ProbePlaneStep;
    const xStep = plan.steps[1] as ProbePlaneStep;
    const yStep = plan.steps[2] as ProbePlaneStep;

    expect(zStep.aligned).toBe(false);
    expect(zStep.tiltDeg).toBeCloseTo(15, 2);
    expect(zStep.minTouches).toBe(2);
    expect(zStep.touches).toBe(3);
    expect(zStep.suggested).toHaveLength(3);
    // The 3 suggested points are distinct and spread across the face
    expect(len([
      zStep.suggested[1][0] - zStep.suggested[0][0],
      zStep.suggested[1][1] - zStep.suggested[0][1],
      zStep.suggested[1][2] - zStep.suggested[0][2],
    ])).toBeGreaterThan(2);
    expect(describeProbeStep(zStep)).toBe(`Face #${topFace.id}: 3 touches (tilted 15.00\u00b0)`);

    expect(xStep.aligned).toBe(false);
    expect(xStep.tiltDeg).toBeCloseTo(15, 2);
    expect(yStep.aligned).toBe(true);
    expect(yStep.touches).toBe(1);
    expect(describeProbeStep(yStep)).toBe(`Face #${frontFace.id}: 1 touch`);
  });

  test('[R185] [R186] probes circular edges, straight edges (2-plane intersect), vertices (3-plane intersect), and deduplicates shared steps', () => {
    const stock = defaultStock();

    // Circular edge on plate-hole-boss.step (hole rim) reuses the adjacent cylindrical face #8
    const holeRim = plateModel.edges.find(e => e.kind == 'circular' && e.faceIds.includes(8))!;
    const circEdgePlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y'], kind: 'edge', id: holeRim.id}]},
    }, plateModel, stock);
    expect(circEdgePlan.error).toBeUndefined();
    expect(circEdgePlan.steps[0]).toMatchObject({kind: 'circle', key: 'face:8', faceId: 8});

    // Straight edge along Y on cube-10x10.stp -> fixes XZ via 2 intersecting planar faces + lineDir
    const yEdge = cubeModel.edges.find(e => e.kind == 'straight' && e.direction && Math.abs(e.direction[1]) > 0.9)!;
    const edgePlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Z'], kind: 'edge', id: yEdge.id}]},
    }, cubeModel, stock);
    expect(edgePlan.error).toBeUndefined();
    expect(edgePlan.groups[0].combine).toBe('intersect');
    expect(edgePlan.groups[0].steps).toHaveLength(2);
    expect(edgePlan.groups[0].lineDir).toBeDefined();

    // Shared planar face between a straight edge and an explicit face ref is deduplicated
    const sharedFaceId = yEdge.faceIds[0];
    const zEdge = cubeModel.edges.find(e => e.kind == 'straight' && e.direction && Math.abs(e.direction[2]) > 0.9 && e.faceIds.includes(sharedFaceId))!;
    const otherFaceId = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && Math.abs(f.normal[2]) > 0.9)!.id;
    const dedupPlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y'], kind: 'edge', id: zEdge.id}, {axes: ['Z'], kind: 'face', id: otherFaceId}]},
    }, cubeModel, stock);
    expect(dedupPlan.error).toBeUndefined();
    expect(dedupPlan.steps).toHaveLength(3);

    // Vertex ref (both 'start' and 'end') -> probes 3 mutually independent planar faces
    for (const end of ['start', 'end'] as const) {
      const vPlan = buildProbePlan({
        ...defaultSetup(),
        originRefs: {refs: [{axes: ['X', 'Y', 'Z'], kind: 'vertex', id: yEdge.id, end}]},
      }, cubeModel, stock);
      expect(vPlan.error).toBeUndefined();
      expect(vPlan.groups).toHaveLength(1);
      expect(vPlan.groups[0].combine).toBe('intersect');
      expect(vPlan.groups[0].steps).toHaveLength(3);
      expect(vPlan.steps).toHaveLength(3);
    }
  });

  test('[R186] reports clear errors for unsolvable refs, straight edge bordering curved face, and synthetic edge cases', () => {
    const stock = defaultStock();

    // Parallel origin ref error from evaluateSetup
    const topFace = cubeModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[2] > 0.9)!;
    const badAlign = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X'], kind: 'face', id: topFace.id}]},
    }, cubeModel, stock);
    expect(badAlign.error).toMatch(/within 20/);
    expect(badAlign.key).toMatch(/^error:/);

    // Straight edge bordering cylindrical fillet face #3 on rounded-cube.step cannot be probed as 2 planar faces
    const filletEdge = roundedModel.edges.find(e => e.kind == 'straight' && e.faceIds.includes(3))!;
    const filletPlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Z'], kind: 'edge', id: filletEdge.id}]},
    }, roundedModel, stock);
    expect(filletPlan.error).toMatch(/cannot be probed.*not planar/i);

    // Synthetic model covering:
    // 1) circular edge with NO adjacent cylindrical face -> edge:<id> circle step
    // 2) face whose centroid lies OUTSIDE its triangles (L-shape / hollow ring) -> nearest triangle candidate fallback
    // 3) vertex with < 3 independent planar faces -> clear error
    // 4) straight edge with only 1 planar face -> clear error
    const synthetic: StepModel = {
      fileName: 'synth.step',
      source: 'local',
      bounds: {min: [0, 0, 0], max: [20, 20, 10]},
      size: [20, 20, 10],
      triangleCount: 4,
      parts: [{
        index: 0,
        name: 'Part',
        bounds: {min: [0, 0, 0], max: [20, 20, 10]},
        positions: new Float32Array([
          // Face 1: two disjoint corner triangles at Z=10 so centroid [10,10,10] is outside both triangles
          0, 0, 10, 4, 0, 10, 0, 4, 10,
          16, 16, 10, 20, 16, 10, 20, 20, 10,
          // Face 2: single vertical triangle at X=0
          0, 0, 0, 0, 20, 0, 0, 0, 10,
          // Face 3: duplicate plane at Z=0 (parallel to Face 1)
          0, 0, 0, 20, 0, 0, 0, 20, 0,
        ]),
        indexBuffer: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
        faces: [],
        edges: [],
        triangleCount: 4,
      }],
      faces: [
        {
          id: 1, meshIndex: 0, meshName: 'Part', surfaceType: 'planar', planar: true,
          normal: [0, 0, 1], area: 16, centroid: [10, 10, 10],
          bounds: {min: [0, 0, 10], max: [20, 20, 10]}, firstTriangle: 0, lastTriangle: 1, triangleCount: 2,
          edgeIds: [1, 2], adjacentFaceIds: [2],
        },
        {
          id: 2, meshIndex: 0, meshName: 'Part', surfaceType: 'planar', planar: true,
          normal: [-1, 0, 0], area: 100, centroid: [0, 6.67, 3.33],
          bounds: {min: [0, 0, 0], max: [0, 20, 10]}, firstTriangle: 2, lastTriangle: 2, triangleCount: 1,
          edgeIds: [2], adjacentFaceIds: [1],
        },
        {
          id: 3, meshIndex: 0, meshName: 'Part', surfaceType: 'planar', planar: true,
          normal: [0, 0, -1], area: 200, centroid: [6.67, 6.67, 0],
          bounds: {min: [0, 0, 0], max: [20, 20, 0]}, firstTriangle: 3, lastTriangle: 3, triangleCount: 1,
          edgeIds: [3], adjacentFaceIds: [],
        },
      ],
      edges: [
        {
          id: 1, meshIndex: 0, meshName: 'Part', kind: 'circular', closed: true, length: 31.416,
          start: [15, 10, 10], end: [15, 10, 10], center: [10, 10, 10], radius: 5, axis: [0, 0, 1],
          bounds: {min: [5, 5, 10], max: [15, 15, 10]}, faceIds: [1],
          points: new Float32Array([15, 10, 10, 10, 15, 10, 5, 10, 10, 10, 5, 10]),
        },
        {
          id: 2, meshIndex: 0, meshName: 'Part', kind: 'straight', closed: false, length: 20,
          start: [0, 0, 10], end: [0, 20, 10], direction: [0, 1, 0],
          bounds: {min: [0, 0, 10], max: [0, 20, 10]}, faceIds: [1],
          points: new Float32Array([0, 0, 10, 0, 20, 10]),
        },
        {
          id: 3, meshIndex: 0, meshName: 'Part', kind: 'straight', closed: false, length: 20,
          start: [0, 0, 0], end: [20, 0, 0], direction: [1, 0, 0],
          bounds: {min: [0, 0, 0], max: [20, 0, 0]}, faceIds: [2, 3],
          points: new Float32Array([0, 0, 0, 20, 0, 0]),
        },
      ],
    };
    synthetic.parts[0].faces = synthetic.faces;
    synthetic.parts[0].edges = synthetic.edges;

    // 1 + 2: Circular edge without cylinder face + face #1 whose centroid is outside its triangles
    const circOnlyPlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y'], kind: 'edge', id: 1}, {axes: ['Z'], kind: 'face', id: 1}]},
    }, synthetic, stock);
    expect(circOnlyPlan.error).toBeUndefined();
    expect(circOnlyPlan.steps[0]).toMatchObject({kind: 'circle', key: 'edge:1', edgeId: 1, mode: 'id', diameter: 10});
    const f1Step = circOnlyPlan.steps[1] as ProbePlaneStep;
    expect(f1Step.suggested).toHaveLength(1);
    // Suggested point is pulled onto one of the two corner triangles rather than the empty centroid [10,10,10]
    expect(f1Step.suggested[0]).not.toEqual([10, 10, 10]);

    // 3: Vertex at edge #3 start only meets 2 planar faces (#2 and #3) -> needs 3 planar faces
    const badVertexPlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Y', 'Z'], kind: 'vertex', id: 3, end: 'start'}]},
    }, synthetic, stock);
    expect(badVertexPlan.error).toMatch(/needs 3 planar faces/i);

    // 4: Straight edge #2 only has 1 incident planar face -> needs 2 planar faces
    const badEdgePlan = buildProbePlan({
      ...defaultSetup(),
      originRefs: {refs: [{axes: ['X', 'Z'], kind: 'edge', id: 2}]},
    }, synthetic, stock);
    expect(badEdgePlan.error).toMatch(/needs 2 planar faces/i);
  });
});
