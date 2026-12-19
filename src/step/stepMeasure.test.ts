import {
  analyzeCylinder, buildMeasureItems, closestOnTriangle, closestSegmentSegment, cylinderKind, describeMeasurement,
  edgeItem, faceItem, fitCircle2D, MeasureItem, minDistance, planeInfo, polylineArcDeg, relatePair, setupFrame,
  summarizeSelection, Tri, Vec3,
} from './stepMeasure';
import {StepEdge, StepFace, StepModel, StepPart} from './stepModel';

// ---- Synthetic geometry builders

interface FaceDef {
  tris: Tri[]
  props: Partial<StepFace>
}

function rect(axis: 'x' | 'y' | 'z', level: number, a: [number, number], b: [number, number], outward: 1 | -1): Tri[] {
  // Corners in the (u, v) plane ⟂ axis; winding gives normal = outward * +axis.
  const P = (u: number, v: number): Vec3 =>
    axis == 'z' ? [u, v, level] : axis == 'x' ? [level, u, v] : [v, level, u];
  const p00 = P(a[0], b[0]), p10 = P(a[1], b[0]), p11 = P(a[1], b[1]), p01 = P(a[0], b[1]);
  return outward > 0 ? [[p00, p10, p11], [p00, p11, p01]] : [[p00, p11, p10], [p00, p01, p11]];
}

/** Z-axis cylinder strip; `convex` winds normals away from the axis. */
function cylinderTris(cx: number, cy: number, r: number, z0: number, z1: number,
                      a0: number, a1: number, convex: boolean, n = 36): Tri[] {
  const tris: Tri[] = [];
  for (let k = 0; k < n; k++) {
    const t0 = (a0 + (a1 - a0) * k / n) * Math.PI / 180;
    const t1 = (a0 + (a1 - a0) * (k + 1) / n) * Math.PI / 180;
    const p = (t: number, z: number): Vec3 => [cx + r * Math.cos(t), cy + r * Math.sin(t), z];
    const A = p(t0, z0), B = p(t1, z0), C = p(t1, z1), D = p(t0, z1);
    if (convex) {
      tris.push([A, B, C], [A, C, D]);
    } else {
      tris.push([A, C, B], [A, D, C]);
    }
  }
  return tris;
}

function triStats(tris: Tri[]) {
  let area = 0;
  const c: Vec3 = [0, 0, 0];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const [a, b, d] of tris) {
    const e1: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2: Vec3 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const ar = 0.5 * Math.hypot(cr[0], cr[1], cr[2]);
    area += ar;
    for (let i = 0; i < 3; i++) {
      c[i] += ar * (a[i] + b[i] + d[i]) / 3;
      for (const p of [a, b, d]) {
        min[i] = Math.min(min[i], p[i]);
        max[i] = Math.max(max[i], p[i]);
      }
    }
  }
  return {area, centroid: c.map(v => v / area) as Vec3, bounds: {min, max}};
}

function makeModel(defs: FaceDef[], edges: StepEdge[] = []): StepModel {
  const positions: number[] = [];
  const index: number[] = [];
  const faces: StepFace[] = [];
  let tri = 0;
  defs.forEach((d, i) => {
    const first = tri;
    for (const t of d.tris) {
      for (const p of t) {
        index.push(positions.length / 3);
        positions.push(...p);
      }
      tri++;
    }
    const st = triStats(d.tris);
    faces.push({
      id: i + 1, meshIndex: 0, meshName: 'Body', firstTriangle: first, lastTriangle: tri - 1,
      triangleCount: d.tris.length, bounds: st.bounds, centroid: st.centroid, area: st.area,
      surfaceType: 'planar', planar: true, edgeIds: [], adjacentFaceIds: [],
      ...d.props,
    } as StepFace);
  });
  const part: StepPart = {
    index: 0, name: 'Body', positions: new Float32Array(positions), indexBuffer: new Uint32Array(index),
    faces, edges, triangleCount: tri, bounds: {min: [0, 0, 0], max: [0, 0, 0]},
  };
  return {
    fileName: 'synthetic.step', source: 'local', parts: [part], faces, edges,
    bounds: part.bounds, size: [100, 100, 100], triangleCount: tri,
  };
}

function polylineEdge(id: number, pts: Vec3[], props: Partial<StepEdge>): StepEdge {
  let length = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    length += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1], pts[i + 1][2] - pts[i][2]);
  }
  return {
    id, meshIndex: 0, meshName: 'Body', faceIds: [], kind: 'curved', closed: false, length,
    points: new Float32Array(pts.flat()), bounds: {min: [0, 0, 0], max: [0, 0, 0]},
    start: pts[0], end: pts[pts.length - 1], ...props,
  };
}

function lineEdge(id: number, a: Vec3, b: Vec3, faceIds: number[] = []): StepEdge {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  return polylineEdge(id, [a, b], {kind: 'straight', faceIds, direction: [(b[0] - a[0]) / l, (b[1] - a[1]) / l, (b[2] - a[2]) / l]});
}

function arcEdge(id: number, c: Vec3, r: number, a0: number, a1: number, faceIds: number[] = [], n = 24): StepEdge {
  const pts: Vec3[] = [];
  for (let k = 0; k <= n; k++) {
    const t = (a0 + (a1 - a0) * k / n) * Math.PI / 180;
    pts.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t), c[2]]);
  }
  const closed = Math.abs(a1 - a0) >= 360;
  return polylineEdge(id, pts, {kind: 'circular', closed, center: c, radius: r, axis: [0, 0, 1], faceIds});
}

const planeFace = (tris: Tri[], normal: Vec3, props: Partial<StepFace> = {}): FaceDef =>
  ({tris, props: {surfaceType: 'planar', planar: true, normal, ...props}});
const cylFace = (tris: Tri[], center: Vec3, r: number, props: Partial<StepFace> = {}): FaceDef =>
  ({tris, props: {surfaceType: 'cylindrical', planar: false, axis: [0, 0, 1], center, radius: r, ...props}});

function items(model: StepModel): MeasureItem[] {
  return buildMeasureItems(model.faces, model.edges, model);
}

const text = (panel: ReturnType<typeof describeMeasurement>) =>
  [panel.title, ...panel.sections.flatMap(s => [s.title ?? '', ...s.rows.map(r => `${r.label}: ${r.value}`)])].join('\n');

// ---- Tests

describe('selection measurement (stepMeasure.ts)', () => {
  describe('geometry primitives', () => {
    test('[R178] closest point on triangle covers interior, edge and vertex regions', () => {
      const a: Vec3 = [0, 0, 0], b: Vec3 = [10, 0, 0], c: Vec3 = [0, 10, 0];
      expect(closestOnTriangle([2, 2, 5], a, b, c)).toEqual([2, 2, 0]);
      expect(closestOnTriangle([5, -3, 0], a, b, c)).toEqual([5, 0, 0]);
      expect(closestOnTriangle([-4, -4, 1], a, b, c)).toEqual([0, 0, 0]);
      const p = closestOnTriangle([10, 10, 0], a, b, c);
      expect(p[0]).toBeCloseTo(5);
      expect(p[1]).toBeCloseTo(5);
    });

    test('[R178] closest points between skew segments', () => {
      const [p, q] = closestSegmentSegment([-5, 0, 0], [5, 0, 0], [0, -5, 3], [0, 5, 3]);
      expect(p).toEqual([0, 0, 0]);
      expect(q).toEqual([0, 0, 3]);
    });

    test('[R178] circle fit and polyline arc angle', () => {
      const pts: [number, number][] = [0, 90, 180, 270].map(a => [3 + 20 * Math.cos(a * Math.PI / 180), -2 + 20 * Math.sin(a * Math.PI / 180)]);
      const fit = fitCircle2D(pts)!;
      expect(fit.x).toBeCloseTo(3);
      expect(fit.y).toBeCloseTo(-2);
      expect(fit.r).toBeCloseTo(20);
      expect(fitCircle2D([[0, 0], [1, 1], [2, 2]])).toBeUndefined();
      const arc = arcEdge(1, [0, 0, 0], 5, 0, 90);
      const pl: Vec3[] = [];
      for (let i = 0; i < arc.points.length; i += 3) pl.push([arc.points[i], arc.points[i + 1], arc.points[i + 2]]);
      expect(polylineArcDeg(pl, [0, 0, 0], [0, 0, 1])).toBeCloseTo(90, 5);
    });
  });

  describe('single face', () => {
    test('[R178] planar face: normal, in-plane size, level, perimeter, holes from split circular edges', () => {
      const plate = rect('z', 0, [0, 40], [0, 20], 1);
      const hole1 = cylinderTris(10, 10, 3, -5, 0, 0, 360, false);
      const hole2 = cylinderTris(30, 10, 3, -5, 0, 0, 360, false);
      const boss = cylinderTris(20, 15, 2, 0, 4, 0, 360, true);
      const edges = [
        lineEdge(1, [0, 0, 0], [40, 0, 0], [1]), lineEdge(2, [40, 0, 0], [40, 20, 0], [1]),
        lineEdge(3, [40, 20, 0], [0, 20, 0], [1]), lineEdge(4, [0, 20, 0], [0, 0, 0], [1]),
        arcEdge(5, [10, 10, 0], 3, 0, 180, [1, 2]), arcEdge(6, [10, 10, 0], 3, 180, 360, [1, 2]),
        arcEdge(7, [30, 10, 0], 3, 0, 360, [1, 3]),
        arcEdge(8, [20, 15, 0], 2, 0, 360, [1, 4]),
      ];
      const model = makeModel([
        planeFace(plate, [0, 0, 1], {edgeIds: [1, 2, 3, 4, 5, 6, 7, 8]}),
        cylFace(hole1, [10, 10, -2.5], 3), cylFace(hole2, [30, 10, -2.5], 3), cylFace(boss, [20, 15, 2], 2),
      ], edges);
      const it = faceItem(model.faces[0], model);
      const p = planeInfo(it)!;
      expect(p.axisIndex).toBe(2);
      expect(p.offset).toBeCloseTo(0);
      expect(p.size[0]).toBeCloseTo(40);
      expect(p.size[1]).toBeCloseTo(20);
      expect(p.sizeAxes).toEqual(['X', 'Y']);
      expect(it.perimeter).toBeCloseTo(120 + 2 * 2 * Math.PI * 3 + 2 * Math.PI * 2, 0);
      expect(it.circles!.map(c => [c.type, c.full, c.radius])).toEqual([['hole', true, 3], ['hole', true, 3], ['boss', true, 2]]);
      expect(it.circles![0].edgeIds).toEqual([5, 6]);

      const out = text(describeMeasurement([it], false));
      expect(out).toContain('Face #1');
      expect(out).toContain('Surface: Planar \u00b7 normal +Z');
      expect(out).toContain('Area: 800.00 mm\u00b2');
      expect(out).toContain('Size: 40.00 \u00d7 20.00 mm (X \u00d7 Y)');
      expect(out).toContain('Level: Z = 0.000 mm');
      expect(out).toContain('Centroid: X20.000 Y10.000 Z0.000');
      expect(out).toContain('Holes: 2: \u00d86.00 \u00d72');
      expect(out).toContain('Bosses: 1: \u00d84.00');
      expect(out).not.toContain('Edges:');
      expect(out.indexOf('Size:')).toBeLessThan(out.indexOf('Surface:'));
      expect(out.indexOf('Surface:')).toBeLessThan(out.indexOf('Part:'));
    });

    test('[R178] tilted planar face reports offset along its normal', () => {
      const s = Math.SQRT1_2;
      // Plane x + z = 10 (normal (s, 0, s)), square 2 × 2 in-plane.
      const tris: Tri[] = [[[5, -1, 5], [5, 1, 5], [6, 1, 4]], [[5, -1, 5], [6, 1, 4], [6, -1, 4]]];
      const model = makeModel([planeFace(tris, [s, 0, s])]);
      const it = faceItem(model.faces[0], model);
      const p = planeInfo(it)!;
      expect(p.axisIndex).toBeUndefined();
      expect(p.offset).toBeCloseTo(10 * s, 4);
      expect(text(describeMeasurement([it], false))).toContain('Offset: 7.07 mm along (0.71, 0.00, 0.71)');
    });

    test('[R178] cylindrical hole: diameter, axis location, height, Z range, full arc, concave', () => {
      const model = makeModel([cylFace(cylinderTris(12, -4, 3, -8, 0, 0, 360, false), [12, -4, -4], 3)]);
      const it = faceItem(model.faces[0], model);
      expect(it.cylinder!.arcDeg).toBe(360);
      expect(it.cylinder!.convex).toBe(false);
      expect(it.cylinder!.axialMax - it.cylinder!.axialMin).toBeCloseTo(8);
      expect(cylinderKind(it)).toBe('Hole');
      const out = text(describeMeasurement([it], false));
      expect(out).toContain('Surface: Cylindrical \u00b7 Hole');
      expect(out).toContain('Diameter: \u00d86.00 mm (R3.00)');
      expect(out).toContain('Axis: +Z at X12.000 Y-4.000');
      expect(out).toContain('Height: 8.00 mm');
      expect(out).toContain('Z range: -8.000 .. 0.000 mm');
      expect(out).toContain('Arc: 360\u00b0 (full)');
    });

    test('[R178] convex partial cylinder (fillet) reports its arc angle; boss when full', () => {
      const fillet = makeModel([cylFace(cylinderTris(0, 0, 5, 0, 10, 0, 90, true), [0, 0, 5], 5)]);
      const f = faceItem(fillet.faces[0], fillet);
      expect(f.cylinder!.arcDeg).toBeCloseTo(90, 0);
      expect(cylinderKind(f)).toBe('Convex arc');
      expect(text(describeMeasurement([f], false))).toContain('Arc: 90.00\u00b0');
      const concave = makeModel([cylFace(cylinderTris(0, 0, 5, 0, 10, 0, 120, false), [0, 0, 5], 5)]);
      expect(cylinderKind(faceItem(concave.faces[0], concave))).toBe('Concave arc');
      const boss = makeModel([cylFace(cylinderTris(0, 0, 5, 0, 10, 0, 360, true), [0, 0, 5], 5)]);
      expect(cylinderKind(faceItem(boss.faces[0], boss))).toBe('Boss');
    });

    test('[R178] analyzeCylinder without triangles only reports the axial range', () => {
      const s = analyzeCylinder([], [[0, 0, -1], [1, 0, 3]], [0, 0, 0], [0, 0, 1]);
      expect(s).toEqual({axialMin: -1, axialMax: 3});
    });

    test('[R178] curved face: area, bounds size, centroid; no model falls back to bounds', () => {
      const face = {
        id: 3, meshIndex: 0, meshName: 'Body', firstTriangle: 0, lastTriangle: -1, triangleCount: 0,
        bounds: {min: [0, 0, 0], max: [4, 5, 6]}, centroid: [2, 2.5, 3], area: 12.5,
        surfaceType: 'curved', planar: false, edgeIds: [], adjacentFaceIds: [],
      } as StepFace;
      const out = text(describeMeasurement([faceItem(face, undefined)], false));
      expect(out).toContain('Surface: Curved');
      expect(out).toContain('Size: 4.00 \u00d7 5.00 \u00d7 6.00 mm');
      expect(out).toContain('Centroid: X2.000 Y2.500 Z3.000');
    });
  });

  describe('single edge', () => {
    test('[R178] straight edge: length first, direction, part last; no start/end/delta/faces (mm and in)', () => {
      const it = edgeItem(lineEdge(4, [0, 0, 0], [25.4, 0, 0], [1, 2]));
      const mm = text(describeMeasurement([it], false));
      expect(mm).toContain('Edge #4');
      expect(mm).toContain('Geometry: Straight \u00b7 +X');
      expect(mm).toContain('Length: 25.40 mm');
      expect(mm).not.toContain('Start:');
      expect(mm).not.toContain('End:');
      expect(mm).not.toContain('Delta:');
      expect(mm).not.toContain('Faces:');
      expect(mm.indexOf('Length:')).toBeLessThan(mm.indexOf('Geometry:'));
      expect(mm.indexOf('Geometry:')).toBeLessThan(mm.indexOf('Part:'));
      const inch = text(describeMeasurement([it], true));
      expect(inch).toContain('Length: 1.000 in');
    });

    test('[R178] circular edge: diameter, centre, axis, arc angle and arc length; full circle', () => {
      const arc = edgeItem(arcEdge(2, [1, 2, 3], 5, 0, 90));
      expect(arc.arcDeg).toBeCloseTo(90, 5);
      const out = text(describeMeasurement([arc], false));
      expect(out).toContain('Geometry: Arc \u00b7 90.00\u00b0');
      expect(out).toContain('Diameter: \u00d810.00 mm (R5.00)');
      expect(out).toContain('Center: X1.000 Y2.000 Z3.000');
      expect(out).toContain('Axis: +Z');
      expect(out).toContain('Arc length: 7.85 mm');
      const circle = text(describeMeasurement([edgeItem(arcEdge(3, [0, 0, 0], 5, 0, 360))], false));
      expect(circle).toContain('Geometry: Circle');
      expect(circle).toContain('Circumf.: 31.3');
    });

    test('[R178] other edge: length, start/end and chord', () => {
      const e = polylineEdge(9, [[0, 0, 0], [1, 2, 0], [3, 4, 0]], {kind: 'curved'});
      const out = text(describeMeasurement([edgeItem(e)], false));
      expect(out).toContain('Geometry: Curved');
      expect(out).toContain('Chord: 5.00 mm');
    });
  });

  describe('pair relations', () => {
    test('[R178] plane–plane parallel: signed/absolute distance, opposed vs same facing', () => {
      const model = makeModel([
        planeFace(rect('x', -5, [0, 10], [-5, 5], -1), [-1, 0, 0]),
        planeFace(rect('x', 5, [0, 10], [-5, 5], 1), [1, 0, 0]),
        planeFace(rect('x', 2, [20, 30], [-5, 5], 1), [1, 0, 0]),
      ]);
      const [a, b, c] = items(model);
      const r = relatePair(a, b);
      expect(r.kind).toBe('plane-plane');
      expect(r.parallel).toBe(true);
      expect(r.opposed).toBe(true);
      expect(r.signedDistance).toBeCloseTo(-10);
      expect(r.distance).toBeCloseTo(10);
      expect(r.minDistance).toBeCloseTo(10);
      const same = relatePair(b, c);
      expect(same.opposed).toBe(false);
      expect(same.distance).toBeCloseTo(3);
      const out = text(describeMeasurement([a, b], false));
      expect(out).toContain('Face #1 \u00b7 Planar -X');
      expect(out).toContain('Relationship');
      expect(out.indexOf('Relationship')).toBeLessThan(out.indexOf('Face #1 \u00b7 Planar -X'));
      expect(out).toContain('Relation: Parallel, opposed');
      expect(out).toContain('Distance: 10.00 mm along X');
      expect(out).toContain('Center dist: 10.00 mm');
    });

    test('[R178] plane–plane angle with supplement; perpendicular flagged', () => {
      const s = Math.SQRT1_2;
      const model = makeModel([
        planeFace(rect('z', 0, [0, 10], [0, 10], 1), [0, 0, 1]),
        planeFace(rect('x', 10, [0, 10], [0, 10], 1), [1, 0, 0]),
        planeFace([[[10, 0, 0], [10, 10, 0], [11, 10, 1]]], [s, 0, -s]),
      ]);
      const [top, side, chamfer] = items(model);
      const r = relatePair(top, side);
      expect(r.parallel).toBe(false);
      expect(r.angleDeg).toBeCloseTo(90);
      expect(r.perpendicular).toBe(true);
      expect(r.minDistance).toBeCloseTo(0);
      const c = relatePair(top, chamfer);
      expect(c.angleDeg).toBeCloseTo(135);
      expect(text(describeMeasurement([top, chamfer], false))).toContain('Angle: 135.00\u00b0 / 45.00\u00b0');
      expect(text(describeMeasurement([top, side], false))).toContain('Angle: 90.00\u00b0 / 90.00\u00b0 (perpendicular)');
    });

    test('[R178] plane–cylinder: axis ∥ plane → distance to axis, near and far surface', () => {
      const model = makeModel([
        cylFace(cylinderTris(5, 5, 3, -10, 0, 0, 360, false), [5, 5, -5], 3),
        planeFace(rect('x', 0, [0, 10], [-10, 0], -1), [-1, 0, 0]),
      ]);
      const [hole, wall] = items(model);
      const r = relatePair(hole, wall);
      expect(r.swapped).toBe(true);
      expect(r.first).toBe(wall);
      expect(r.kind).toBe('plane-axis');
      expect(r.parallel).toBe(true);
      expect(r.distance).toBeCloseTo(5);
      expect(r.near).toBeCloseTo(2);
      expect(r.far).toBeCloseTo(8);
      expect(r.minDistance).toBeCloseTo(2, 1);
      const out = text(describeMeasurement([hole, wall], false));
      expect(out).toContain('Face #1 \u00b7 Hole \u00d86.00');
      expect(out).toContain('To axis: 5.00 mm along X');
      expect(out).toContain('Near side: 2.00 mm');
      expect(out).toContain('Far side: 8.00 mm');
    });

    test('[R178] plane–cylinder: axis ⟂ plane → ends from plane; oblique → angle', () => {
      const model = makeModel([
        planeFace(rect('z', 5, [-10, 10], [-10, 10], 1), [0, 0, 1]),
        cylFace(cylinderTris(0, 0, 3, -8, 0, 0, 360, false), [0, 0, -4], 3),
      ]);
      const [top, hole] = items(model);
      const r = relatePair(top, hole);
      expect(r.perpendicular).toBe(true);
      expect(r.distance).toBeCloseTo(9);
      expect(r.near).toBeCloseTo(5);
      expect(r.far).toBeCloseTo(13);
      expect(text(describeMeasurement([top, hole], false))).toContain('Ends: 5.00 mm .. 13.00 mm');
      const s = Math.SQRT1_2;
      const tilted = {...hole, axis: [s, 0, s] as Vec3, cylinder: undefined};
      const o = relatePair(top, tilted);
      expect(o.angleDeg).toBeCloseTo(45);
      expect(o.centerToPlane).toBeCloseTo(-9);
    });

    test('[R178] cylinder–cylinder parallel: axis distance, ΔX/ΔY, wall gap, outer span', () => {
      const model = makeModel([
        cylFace(cylinderTris(0, 0, 3, -5, 0, 0, 360, false), [0, 0, -2.5], 3),
        cylFace(cylinderTris(30, 40, 2, -5, 0, 0, 360, false), [30, 40, -2.5], 2),
      ]);
      const [a, b] = items(model);
      const r = relatePair(a, b);
      expect(r.kind).toBe('axis-axis');
      expect(r.parallel).toBe(true);
      expect(r.distance).toBeCloseTo(50);
      expect(r.gap).toBeCloseTo(45);
      expect(r.span).toBeCloseTo(55);
      const out = text(describeMeasurement([a, b], false));
      expect(out).toContain('Axis dist: 50.00 mm');
      expect(out).toContain('Axis delta: \u0394X 30.00 \u0394Y 40.00 mm');
      expect(out).toContain('Wall gap: 45.00 mm');
      expect(out).toContain('Outer span: 55.00 mm');
    });

    test('[R178] coaxial cylinders → radial difference (wall); skew axes → angle and min distance', () => {
      const model = makeModel([
        cylFace(cylinderTris(0, 0, 10, 0, 5, 0, 360, true), [0, 0, 2.5], 10),
        cylFace(cylinderTris(0, 0, 6, 0, 5, 0, 360, false), [0, 0, 2.5], 6),
      ]);
      const [outer, inner] = items(model);
      const r = relatePair(outer, inner);
      expect(r.coaxial).toBe(true);
      expect(r.radialDiff).toBeCloseTo(4);
      expect(text(describeMeasurement([outer, inner], false))).toContain('Radial diff: 4.00 mm');
      const skew = {...inner, axis: [1, 0, 0] as Vec3, center: [0, 7, 3] as Vec3};
      const s = relatePair(outer, skew);
      expect(s.parallel).toBeUndefined();
      expect(s.angleDeg).toBeCloseTo(90);
      expect(s.skewDistance).toBeCloseTo(7);
    });

    test('[R178] edge–edge: parallel lines distance, skew angle/distance, circle centres', () => {
      const a = edgeItem(lineEdge(1, [0, 0, 0], [10, 0, 0]));
      const b = edgeItem(lineEdge(2, [0, 4, 3], [10, 4, 3]));
      const r = relatePair(a, b);
      expect(r.kind).toBe('line-line');
      expect(r.distance).toBeCloseTo(5);
      expect(r.minDistance).toBeCloseTo(5);
      const c = edgeItem(lineEdge(3, [5, -5, 2], [5, 5, 2]));
      const s = relatePair(a, c);
      expect(s.angleDeg).toBeCloseTo(90);
      expect(s.skewDistance).toBeCloseTo(2);
      expect(s.minDistance).toBeCloseTo(2);  // segment–segment, not just vertices
      const c1 = edgeItem(arcEdge(4, [0, 0, 0], 3, 0, 360));
      const c2 = edgeItem(arcEdge(5, [6, 8, 1], 3, 0, 360));
      const cc = relatePair(c1, c2);
      expect(cc.kind).toBe('axis-axis');
      expect(cc.refDistance).toBeCloseTo(Math.hypot(6, 8, 1));
      expect(text(describeMeasurement([c1, c2], false))).toContain('Delta: \u0394X 6.00 \u0394Y 8.00 \u0394Z 1.00 mm');
    });

    test('[R178] edge–plane: parallel distance and angle; circle centre to plane', () => {
      const model = makeModel([planeFace(rect('z', 0, [0, 10], [0, 10], 1), [0, 0, 1])]);
      const [top] = items(model);
      const par = relatePair(edgeItem(lineEdge(1, [0, 0, 7], [10, 0, 7])), top);
      expect(par.kind).toBe('plane-line');
      expect(par.swapped).toBe(true);
      expect(par.distance).toBeCloseTo(7);
      const tilt = relatePair(top, edgeItem(lineEdge(2, [0, 0, 1], [3, 0, 4])));
      expect(tilt.angleDeg).toBeCloseTo(45);
      expect(tilt.near).toBeCloseTo(1);
      expect(tilt.far).toBeCloseTo(4);
      const circ = relatePair(top, edgeItem(arcEdge(3, [5, 5, -2], 2, 0, 360)));
      expect(circ.kind).toBe('plane-axis');
      expect(circ.perpendicular).toBe(true);
      expect(circ.distance).toBeCloseTo(2);
      expect(text(describeMeasurement([top, edgeItem(arcEdge(3, [5, 5, -2], 2, 0, 360))], false))).toContain('To center: 2.00 mm');
    });

    test('[R178] edge ∥ cylinder axis: distance to axis and surface', () => {
      const model = makeModel([cylFace(cylinderTris(0, 0, 3, 0, 10, 0, 360, true), [0, 0, 5], 3)]);
      const [boss] = items(model);
      const r = relatePair(boss, edgeItem(lineEdge(1, [8, 0, 0], [8, 0, 10])));
      expect(r.kind).toBe('axis-line');
      expect(r.distance).toBeCloseTo(8);
      expect(r.toSurface).toBeCloseTo(5);
    });

    test('[R178] generic pair falls back to min and centroid distances', () => {
      const e = edgeItem(polylineEdge(1, [[0, 0, 0], [1, 1, 0], [2, 0, 0]], {kind: 'curved'}));
      const f = edgeItem(polylineEdge(2, [[0, 0, 5], [1, 1, 5], [2, 0, 5]], {kind: 'curved'}));
      const r = relatePair(e, f);
      expect(r.kind).toBe('generic');
      expect(r.minDistance).toBeCloseTo(5);
      expect(r.refDistance).toBeCloseTo(5);
      expect(minDistance(e, f).distance).toBeCloseTo(5);
    });
  });

  describe('3+ items', () => {
    test('[R178] bolt circle, diameters with counts (face + rim merged), pitch', () => {
      const defs: FaceDef[] = [];
      const edges: StepEdge[] = [];
      [0, 90, 180, 270].forEach((a, k) => {
        const cx = 20 * Math.cos(a * Math.PI / 180), cy = 20 * Math.sin(a * Math.PI / 180);
        defs.push(cylFace(cylinderTris(cx, cy, 3, -5, 0, 0, 360, false), [cx, cy, -2.5], 3));
        if (k == 0) edges.push(arcEdge(1, [cx, cy, 0], 3, 0, 360));
      });
      const model = makeModel(defs, edges);
      const it = items(model);
      const s = summarizeSelection(it);
      expect(s.diameters).toEqual([{diameter: 6, count: 4}]);
      expect(s.centerCount).toBe(4);
      expect(s.pitchMin).toBeCloseTo(20 * Math.SQRT2);
      expect(s.pitchMax).toBeCloseTo(40);
      expect(s.boltCircle!.diameter).toBeCloseTo(40);
      expect(s.boltCircle!.count).toBe(4);
      const out = text(describeMeasurement(it, false));
      expect(out).toContain('4 Faces & 1 Edge');
      expect(out).toContain('Round features');
      expect(out).toContain('Diameters: \u00d86.00 \u00d74');
      expect(out).toContain('Bolt circle: \u00d840.00 mm \u00b7 4 holes');
      expect(out).toContain('BC center: X0.000 Y0.000');
      expect(out).toContain('Pitch: 28.28 .. 40.00 mm');
    });

    test('[R178] collinear centres give no bolt circle; mixed diameters listed', () => {
      const model = makeModel([0, 10, 20].map((x, i) =>
        cylFace(cylinderTris(x, 0, i == 2 ? 4 : 3, -5, 0, 0, 360, false), [x, 0, -2.5], i == 2 ? 4 : 3)));
      const s = summarizeSelection(items(model));
      expect(s.boltCircle).toBeUndefined();
      expect(s.diameters).toEqual([{diameter: 6, count: 2}, {diameter: 8, count: 1}]);
    });

    test('[R178] parallel planes span, totals, counts and selection extent', () => {
      const model = makeModel([
        planeFace(rect('z', 0, [0, 10], [0, 10], 1), [0, 0, 1]),
        planeFace(rect('z', -3, [0, 10], [0, 10], 1), [0, 0, 1]),
        planeFace(rect('z', -8, [0, 10], [0, 10], -1), [0, 0, -1]),
      ]);
      const s = summarizeSelection(items(model));
      expect(s.planeSpan).toBeCloseTo(8);
      expect(s.totalArea).toBeCloseTo(300);
      expect(s.planar).toBe(3);
      const out = text(describeMeasurement(items(model), false));
      expect(out).toContain('3 Faces');
      expect(out).toContain('Types: 3 planar');
      expect(out).toContain('Total area: 300.00 mm\u00b2');
      expect(out).toContain('Extent: 10.00 \u00d7 10.00 \u00d7 8.00 mm');
      expect(out).toContain('Plane span: 8.00 mm');
    });

    test('[R178] many items: totals and types, no id lists', () => {
      const edges = Array.from({length: 12}, (_, i) => lineEdge(i + 1, [i, 0, 0], [i, 1, 0]));
      const out = text(describeMeasurement(edges.map(e => edgeItem(e)), false));
      expect(out).not.toContain('Edges: #1');
      expect(out).toContain('Total len: 12.00 mm');
      expect(out).toContain('Types: 12 straight');
    });
  });

  test('[R178] measurements are expressed in the work frame of a rotated setup', () => {
    // Setup basis: work X = model Y, work Y = -model X, work Z = model Z, origin at model (0, 0, 10).
    const basis: [Vec3, Vec3, Vec3] = [[0, 1, 0], [-1, 0, 0], [0, 0, 1]];
    const frame = setupFrame(basis, p => [p[1], -p[0], p[2] - 10]);
    const it = edgeItem(lineEdge(1, [0, 0, 10], [5, 0, 10]), frame);
    expect(it.direction).toEqual([0, -1, 0]);
    const out = text(describeMeasurement([it], false));
    expect(out).toContain('Straight \u00b7 -Y');
    const arc = edgeItem({
      id: 2, meshIndex: 0, meshName: 'Body', faceIds: [], kind: 'circular', closed: true, length: 2 * Math.PI * 2,
      points: new Float32Array([7, 0, 10, 3, 0, 10]), bounds: {min: [3, -2, 10], max: [7, 2, 10]},
      start: [7, 0, 10], end: [7, 0, 10], center: [5, 0, 10], radius: 2, axis: [0, 0, 1],
    } as StepEdge, frame);
    expect(text(describeMeasurement([arc], false))).toContain('Center: X0.000 Y-5.000 Z0.000');
  });
});
