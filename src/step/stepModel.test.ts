import * as fs from 'fs';
import * as path from 'path';
import {
  buildStepModel, describeNormal, extractBrepEdgePositions, findFaceForTriangle, formatStepArea, formatStepLength,
  isStepFileName, OcctResult, StepEdge, StepFace, StepModel, traceEdgeContour,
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
});
