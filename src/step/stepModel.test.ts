import * as fs from 'fs';
import * as path from 'path';
import {
  buildStepModel, describeNormal, extractBrepEdgePositions, findFaceForTriangle, formatStepArea, formatStepLength,
  isStepFileName, measureEntities, OcctResult, StepEdge, StepFace, StepModel, traceEdgeContour,
} from './stepModel';

// Load real occt-import-js in Node so tests verify genuine OpenCascade STEP triangulation & B-rep faces.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const TESTDATA = path.join(__dirname, 'testdata');
let occtPromise: ReturnType<typeof occtImportJs> | undefined;
const getOcct = () => (occtPromise ??= occtImportJs());

describe('STEP model & geometry (stepModel.ts)', () => {
  test('[E35] [R96] parses Cube 10x10.stp in millimetres with 1 part and 6 planar B-rep faces', async () => {
    const occt = await getOcct();
    const bytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'cube-10x10.stp')));
    const raw = occt.ReadStepFile(bytes, {linearUnit: 'millimeter'});
    const model = buildStepModel(raw, 'Cube 10x10.stp', 'local');

    expect(model.fileName).toBe('Cube 10x10.stp');
    expect(model.source).toBe('local');
    expect(model.parts).toHaveLength(1);
    expect(model.faces).toHaveLength(6);
    expect(model.size[0]).toBeCloseTo(10, 2);
    expect(model.size[1]).toBeCloseTo(10, 2);
    expect(model.size[2]).toBeCloseTo(10, 2);

    const normals = new Set<string>();
    model.faces.forEach((face, idx) => {
      expect(face.id).toBe(idx + 1);
      expect(face.planar).toBe(true);
      expect(face.normal).toBeDefined();
      expect(face.area).toBeCloseTo(100, 1);
      normals.add(describeNormal(face.normal!));
    });
    expect(normals).toEqual(new Set(['+X', '-X', '+Y', '-Y', '+Z', '-Z']));

    // Deduplicated B-rep boundary edges of a cube = 12 exact edges (72 floats), no diagonal splits.
    const edges = extractBrepEdgePositions(model.parts[0]);
    expect(edges.length / 6).toBe(12);
  });

  test('[E35] [R96] parses rounded-cube.step distinguishing planar and curved B-rep faces', async () => {
    const occt = await getOcct();
    const bytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'rounded-cube.step')));
    const raw = occt.ReadStepFile(bytes, {linearUnit: 'millimeter'});
    const model = buildStepModel(raw, 'rounded-cube.step', 'sd', '/rounded-cube.step');

    expect(model.source).toBe('sd');
    expect(model.sourcePath).toBe('/rounded-cube.step');
    expect(model.parts).toHaveLength(1);
    expect(model.faces).toHaveLength(7);
    expect(model.faces.filter(f => f.planar)).toHaveLength(6);
    expect(model.faces.filter(f => !f.planar)).toHaveLength(1);

    // Every triangle in the part maps back to a B-rep face via findFaceForTriangle.
    const part = model.parts[0];
    for (let t = 0; t < part.triangleCount; t++) {
      const f = findFaceForTriangle(part, t);
      expect(f).toBeDefined();
      expect(t).toBeGreaterThanOrEqual(f!.firstTriangle);
      expect(t).toBeLessThanOrEqual(f!.lastTriangle);
    }
    expect(findFaceForTriangle(part, -1)).toBeUndefined();
    expect(findFaceForTriangle(part, part.triangleCount)).toBeUndefined();
  });

  test('[E36] [R96] rejects unsupported extensions, corrupt STEP bytes, and empty meshes', async () => {
    expect(isStepFileName('bracket.step')).toBe(true);
    expect(isStepFileName('PART.STP')).toBe(true);
    expect(isStepFileName('notes.txt')).toBe(false);
    expect(isStepFileName('job.nc')).toBe(false);
    expect(isStepFileName('mesh.stl')).toBe(false);

    expect(() => buildStepModel({success: false, meshes: []}, 'bad.stp', 'local')).toThrow(/parse/i);
    expect(() => buildStepModel({success: true, meshes: []}, 'empty.stp', 'local')).toThrow(/no 3D geometry/i);

    const occt = await getOcct();
    const garbage = Uint8Array.from(Buffer.from('not a valid STEP file at all'));
    const raw = occt.ReadStepFile(garbage, {linearUnit: 'millimeter'});
    expect(() => buildStepModel(raw, 'corrupt.step', 'local')).toThrow();
  });

  test('[E37] [R98] formats face normals, lengths and areas in mm (G21) and inches (G20)', () => {
    expect(describeNormal([0, 0, 1])).toBe('+Z');
    expect(describeNormal([-1, 0, 0])).toBe('-X');
    expect(describeNormal([0.6, 0.8, 0])).toBe('(0.60, 0.80, 0.00)');

    expect(formatStepLength(10, false)).toBe('10.00');
    expect(formatStepLength(25.4, true)).toBe('1.000');
    expect(formatStepArea(100, false)).toBe('100.00 mm\u00b2');
    expect(formatStepArea(100, true)).toBe('0.155 in\u00b2');
  });

  test('[R96] synthesizes a fallback face when a mesh has no brep_faces array', () => {
    const raw: OcctResult = {
      success: true,
      root: {name: '', meshes: [], children: [{name: 'Plate', meshes: [0], children: []}]},
      meshes: [{
        attributes: {position: {array: [0, 0, 0, 10, 0, 0, 10, 20, 0]}},
        index: {array: [0, 1, 2]},
      }],
    };
    const model = buildStepModel(raw, 'plate.stp', 'local');
    expect(model.parts[0].name).toBe('Plate');
    expect(model.faces).toHaveLength(1);
    expect(model.faces[0].area).toBeCloseTo(100, 4);
    expect(model.faces[0].planar).toBe(true);
    expect(describeNormal(model.faces[0].normal!)).toBe('+Z');
  });

  test('[E57] [R103] traceEdgeContour prefers the machining-plane loop and isolates loops on the same face', async () => {
    const occt = await getOcct();
    const bytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'cube-10x10.stp')));
    const cube = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');

    const topFace = cube.faces.find(f => f.planar && f.normal && f.normal[2] > 0.99)!;
    const rightFace = cube.faces.find(f => f.planar && f.normal && f.normal[0] > 0.99)!;
    const sharedEdgeId = topFace.edgeIds.find(id => rightFace.edgeIds.includes(id))!;
    expect(sharedEdgeId).toBeDefined();

    // With +Z up (default), tracing the shared edge picks the 4 top-face edges
    const zLoop = traceEdgeContour(cube, sharedEdgeId, [0, 0, 1]);
    expect([...zLoop].sort((a, b) => a - b)).toEqual([...topFace.edgeIds].sort((a, b) => a - b));

    // With +X up, tracing the exact same edge picks the 4 right-face edges
    const xLoop = traceEdgeContour(cube, sharedEdgeId, [1, 0, 0]);
    expect([...xLoop].sort((a, b) => a - b)).toEqual([...rightFace.edgeIds].sort((a, b) => a - b));

    // Planar face with TWO disconnected loops (outer square + inner hole): tracing an inner edge stays on the hole
    const mkEdge = (id: number, a: [number, number, number], b: [number, number, number]): StepEdge => ({
      id, meshIndex: 0, meshName: 'Part', faceIds: [1], kind: 'straight', closed: false,
      length: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
      points: new Float32Array([...a, ...b]),
      bounds: {min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), 0], max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), 0]},
      start: a, end: b,
    });
    const edges: StepEdge[] = [
      // Outer 20x20 loop (IDs 1..4)
      mkEdge(1, [0, 0, 0], [20, 0, 0]),
      mkEdge(2, [20, 0, 0], [20, 20, 0]),
      mkEdge(3, [20, 20, 0], [0, 20, 0]),
      mkEdge(4, [0, 20, 0], [0, 0, 0]),
      // Inner 6x6 hole loop (IDs 5..8)
      mkEdge(5, [7, 7, 0], [13, 7, 0]),
      mkEdge(6, [13, 7, 0], [13, 13, 0]),
      mkEdge(7, [13, 13, 0], [7, 13, 0]),
      mkEdge(8, [7, 13, 0], [7, 7, 0]),
    ];
    const face: StepFace = {
      id: 1, meshIndex: 0, meshName: 'Part', firstTriangle: 0, lastTriangle: 1, triangleCount: 2,
      bounds: {min: [0, 0, 0], max: [20, 20, 0]}, centroid: [10, 10, 0], area: 364,
      surfaceType: 'planar', planar: true, normal: [0, 0, 1],
      edgeIds: [1, 2, 3, 4, 5, 6, 7, 8], adjacentFaceIds: [],
    };
    const synth: StepModel = {
      fileName: 'plate.step', source: 'local', faces: [face], edges,
      parts: [{index: 0, name: 'Part', positions: new Float32Array(0), indexBuffer: new Uint32Array(0), faces: [face], edges, triangleCount: 2, bounds: face.bounds}],
      bounds: face.bounds, size: [20, 20, 0], triangleCount: 2,
    };
    expect(traceEdgeContour(synth, 5, [0, 0, 1]).sort((a, b) => a - b)).toEqual([5, 6, 7, 8]);
    expect(traceEdgeContour(synth, 1, [0, 0, 1]).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  test('[R96] [R98] detects cylindrical faces, circular edges, and measures faces, edges, and points on real STEP parts', async () => {
    const occt = await getOcct();
    const phbBytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'plate-hole-boss.step')));
    const phb = buildStepModel(occt.ReadStepFile(phbBytes, {linearUnit: 'millimeter'}), 'plate-hole-boss.step', 'local');

    const cylFaces = phb.faces.filter(f => f.surfaceType == 'cylindrical');
    expect(cylFaces.length).toBeGreaterThanOrEqual(2);
    for (const f of cylFaces) {
      expect(f.radius).toBeGreaterThan(0);
      expect(f.axis).toBeDefined();
      expect(f.center).toBeDefined();
    }
    const circEdges = phb.edges.filter(e => e.kind == 'circular');
    expect(circEdges.length).toBeGreaterThanOrEqual(2);
    expect(circEdges.some(e => e.closed)).toBe(true);

    // Closed edge contour trace returns itself; invalid edge ID returns []
    const closedEdge = circEdges.find(e => e.closed)!;
    expect(traceEdgeContour(phb, closedEdge.id)).toEqual([closedEdge.id]);
    expect(traceEdgeContour(phb, 9999)).toEqual([]);

    // split-cylinders.step exercises multi-part/staggered-triangulation cylinder refinement
    const scBytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'split-cylinders.step')));
    const sc = buildStepModel(occt.ReadStepFile(scBytes, {linearUnit: 'millimeter'}), 'split-cylinders.step', 'local');
    expect(sc.faces.filter(f => f.surfaceType == 'cylindrical').length).toBeGreaterThan(0);

    // measureEntities: parallel planar faces, perpendicular planar faces, circular edge, point target, and errors
    const cubeBytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, 'cube-10x10.stp')));
    const cube = buildStepModel(occt.ReadStepFile(cubeBytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
    const topF = cube.faces.find(f => f.normal && f.normal[2] > 0.99)!;
    const botF = cube.faces.find(f => f.normal && f.normal[2] < -0.99)!;
    const rightF = cube.faces.find(f => f.normal && f.normal[0] > 0.99)!;

    const parallelRes = measureEntities(cube, {kind: 'face', id: topF.id}, {kind: 'face', id: botF.id});
    expect(parallelRes.minDistanceMm).toBeCloseTo(10, 2);
    expect(parallelRes.angleDeg).toBeCloseTo(180, 1);

    const perpRes = measureEntities(cube, {kind: 'face', id: topF.id}, {kind: 'face', id: rightF.id});
    expect(perpRes.minDistanceMm).toBeCloseTo(0, 2);
    expect(perpRes.angleDeg).toBeCloseTo(90, 1);

    const edgeRes = measureEntities(phb, {kind: 'edge', id: closedEdge.id}, {kind: 'point', point: [0, 0, 0]});
    expect(edgeRes.minDistanceMm).toBeGreaterThanOrEqual(0);
    expect(edgeRes.angleDeg).toBeUndefined();

    const edgeEdgeRes = measureEntities(cube, {kind: 'edge', id: 1}, {kind: 'edge', id: 2});
    expect(edgeEdgeRes.angleDeg).toBeDefined();

    expect(() => measureEntities(cube, {kind: 'face', id: 999}, {kind: 'point', point: [0, 0, 0]})).toThrow(/Face #999/);
    expect(() => measureEntities(cube, {kind: 'edge', id: 999}, {kind: 'point', point: [0, 0, 0]})).toThrow(/Edge #999/);
  });

  test('[R96] handles X/Y-axis cylinders, conical curved rejection, noisy cylinder LM refinement, brep_faces gaps, colors, and dense face measurement', () => {
    // Build a synthetic Y-axis cylinder (with small radial perturbation to trigger LM refinement) + conical face + brep_faces gaps
    const positions: number[] = [];
    const indices: number[] = [];
    const segs = 24;
    const R = 5;
    // Cylinder along -Y (tests Y-axis canonicalization and LM refinement)
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 1.5;
      const dr = (i % 2 === 0 ? 0.005 : -0.005);
      positions.push((R + dr) * Math.cos(a), 0, (R + dr) * Math.sin(a));
      positions.push((R - dr) * Math.cos(a), 20, (R - dr) * Math.sin(a));
    }
    for (let i = 0; i < segs; i++) {
      const a = 2 * i, b = 2 * i + 1, c = 2 * i + 2, d = 2 * i + 3;
      indices.push(a, c, b, b, c, d);
    }
    const cylTriCount = segs * 2;

    // Cone along Z (normals tilt away from Z axis -> rejected by detectCylinder, classified as 'curved')
    const coneBaseVert = positions.length / 3;
    const coneSegs = 12;
    for (let i = 0; i <= coneSegs; i++) {
      const a = (i / coneSegs) * Math.PI * 2;
      positions.push(6 * Math.cos(a), 6 * Math.sin(a), 0);
      positions.push(2 * Math.cos(a), 2 * Math.sin(a), 10);
    }
    const coneTriStart = indices.length / 3;
    for (let i = 0; i < coneSegs; i++) {
      const a = coneBaseVert + 2 * i;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
    const coneTriEnd = indices.length / 3 - 1;

    // Add 2 extra triangles at the end outside brep_faces (gap filling) and a gap before brep_faces
    const extraVert = positions.length / 3;
    positions.push(30, 0, 0, 40, 0, 0, 35, 10, 0);
    const extraTri = indices.length / 3;
    indices.push(extraVert, extraVert + 1, extraVert + 2);

    const raw: OcctResult = {
      success: true,
      meshes: [
        // Empty mesh is skipped cleanly
        {attributes: {position: {array: []}}, index: {array: []}},
        {
          name: '',
          color: [1.5, -0.2, 0.5], // clamped to [1, 0, 0.5]
          brep_faces: [
            {first: 2, last: cylTriCount - 1, color: [0.2, 0.4, 0.6]}, // leaves leading gap [0..1]
            {first: coneTriStart, last: coneTriEnd, color: [NaN, 0, 0]}, // invalid color ignored
          ],
          attributes: {position: {array: positions}},
          index: {array: indices},
        },
      ],
    };
    const model = buildStepModel(raw, 'synth.step', 'dropbox', '/synth.step');
    expect(model.parts[0].name).toBe('Part 1');
    expect(model.parts[0].color).toEqual([1, 0, 0.5]);
    // Leading gap [0..1], cylinder [2..cylTriCount-1], cone, trailing gap [extraTri]
    expect(model.faces.length).toBe(4);
    const cylFace = model.faces[1];
    expect(cylFace.surfaceType).toBe('cylindrical');
    expect(cylFace.radius).toBeCloseTo(R, 1);
    expect(Math.abs(cylFace.axis![1])).toBeCloseTo(1, 2);
    const coneFace = model.faces[2];
    expect(coneFace.surfaceType).toBe('curved');

    // Dense mesh (> 250 vertices) triggers cap() subsampling inside measureEntities
    const densePos: number[] = [];
    const denseIdx: number[] = [];
    for (let i = 0; i < 300; i++) {
      densePos.push(i * 0.1, 0, 0, i * 0.1, 1, 0, (i + 1) * 0.1, 0.5, 0);
      denseIdx.push(3 * i, 3 * i + 1, 3 * i + 2);
    }
    const denseModel = buildStepModel({
      success: true,
      meshes: [{attributes: {position: {array: densePos}}, index: {array: denseIdx}}],
    }, 'dense.step', 'local');
    const denseMeasure = measureEntities(denseModel, {kind: 'face', id: 1}, {kind: 'point', point: [5, 0, 10]});
    expect(denseMeasure.minDistanceMm).toBeCloseTo(10, 1);
  });

  test('[R103] traceEdgeContour fallback order: horizontal contour (2), tangent-continuous chain (3), vertical planar loop (4), isolated edge, and zero upAxis', () => {
    const mkEdge = (
      id: number,
      pts: [number, number, number][],
      faceIds: number[],
      kind: 'straight' | 'circular' | 'curved' = 'straight',
    ): StepEdge => {
      const flat = new Float32Array(pts.length * 3);
      let len = 0;
      const min: [number, number, number] = [Infinity, Infinity, Infinity];
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      pts.forEach((p, i) => {
        flat[3 * i] = p[0]; flat[3 * i + 1] = p[1]; flat[3 * i + 2] = p[2];
        for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
        if (i > 0) len += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1], p[2] - pts[i - 1][2]);
      });
      return {
        id, meshIndex: 0, meshName: 'Part', faceIds, kind, closed: false, length: len,
        points: flat, bounds: {min, max}, start: pts[0], end: pts[pts.length - 1],
      };
    };

    // Fallback 2: Horizontal contour at Z=5 with only curved (non-planar) faces
    const horizEdges: StepEdge[] = [
      mkEdge(1, [[0, 0, 5], [10, 0, 5]], [1]),
      mkEdge(2, [[10, 10, 5], [10, 0, 5]], [1]), // reversed orientation tests reverse-endpoint matching
      mkEdge(3, [[10, 10, 5], [0, 10, 5]], [1]),
      mkEdge(4, [[0, 10, 5], [0, 0, 5]], [1]),
    ];
    const curvedFace: StepFace = {
      id: 1, meshIndex: 0, meshName: 'Part', firstTriangle: 0, lastTriangle: 0, triangleCount: 1,
      bounds: {min: [0, 0, 0], max: [10, 10, 10]}, centroid: [5, 5, 5], area: 100,
      surfaceType: 'curved', planar: false, edgeIds: [1, 2, 3, 4], adjacentFaceIds: [],
    };
    const model2: StepModel = {
      fileName: 'h.step', source: 'local', faces: [curvedFace], edges: horizEdges,
      parts: [{index: 0, name: 'Part', positions: new Float32Array(0), indexBuffer: new Uint32Array(0), faces: [curvedFace], edges: horizEdges, triangleCount: 1, bounds: curvedFace.bounds}],
      bounds: curvedFace.bounds, size: [10, 10, 10], triangleCount: 1,
    };
    expect(traceEdgeContour(model2, 1, [0, 0, 0]).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]); // zero upAxis falls back to +Z

    // Fallback 3: Tangent-continuous sloped chain (non-horizontal, no planar face)
    const tangentEdges: StepEdge[] = [
      mkEdge(1, [[0, 0, 0], [5, 0, 5]], [1]),
      mkEdge(2, [[5, 0, 5], [10, 0, 10]], [1]),
      mkEdge(3, [[10, 0, 10], [15, 0, 15]], [1]),
    ];
    const model3: StepModel = {
      fileName: 't.step', source: 'local', faces: [curvedFace], edges: tangentEdges,
      parts: [{index: 0, name: 'Part', positions: new Float32Array(0), indexBuffer: new Uint32Array(0), faces: [curvedFace], edges: tangentEdges, triangleCount: 1, bounds: curvedFace.bounds}],
      bounds: curvedFace.bounds, size: [15, 1, 15], triangleCount: 1,
    };
    expect(traceEdgeContour(model3, 2, [0, 0, 1])).toEqual([1, 2, 3]);

    // Fallback 4: Vertical planar face loop (seed is a vertical edge so neither horiz face nor horiz height nor tangent chain applies)
    const vertEdges: StepEdge[] = [
      mkEdge(1, [[0, 0, 0], [0, 0, 10]], [1]),
      mkEdge(2, [[0, 0, 10], [10, 0, 10]], [1]),
      mkEdge(3, [[10, 0, 10], [10, 0, 0]], [1]),
      mkEdge(4, [[10, 0, 0], [0, 0, 0]], [1]),
      mkEdge(5, [[50, 50, 0], [50, 50, 10]], []), // isolated edge -> returns [5]
    ];
    const vertFace: StepFace = {
      id: 1, meshIndex: 0, meshName: 'Part', firstTriangle: 0, lastTriangle: 0, triangleCount: 1,
      bounds: {min: [0, 0, 0], max: [10, 0, 10]}, centroid: [5, 0, 5], area: 100,
      surfaceType: 'planar', planar: true, normal: [0, -1, 0], edgeIds: [1, 2, 3, 4], adjacentFaceIds: [],
    };
    const model4: StepModel = {
      fileName: 'v.step', source: 'local', faces: [vertFace], edges: vertEdges,
      parts: [{index: 0, name: 'Part', positions: new Float32Array(0), indexBuffer: new Uint32Array(0), faces: [vertFace], edges: vertEdges, triangleCount: 1, bounds: vertFace.bounds}],
      bounds: vertFace.bounds, size: [50, 50, 10], triangleCount: 1,
    };
    expect(traceEdgeContour(model4, 1, [0, 0, 1]).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(traceEdgeContour(model4, 5, [0, 0, 1])).toEqual([5]);
  });
});
