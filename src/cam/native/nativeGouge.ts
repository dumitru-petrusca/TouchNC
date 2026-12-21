import type {CrossSection, Manifold, ManifoldToplevel, Mesh, SimplePolygon, Vec3} from 'manifold-3d';
import type {StepModel} from '../../step/stepModel';
import type {CamGenerateSetupPayload, CamGougeLocation, CamGougeReport} from '../camGenerator';
import {
  getWorkEdges, getWorkFaces, isHorizontalPlane, isVerticalHoleAxis, loadManifold, polyArea, Pt3, sliceCrossSectionAtZ, toWorkDir,
  toWorkPoint, WorkEdgeInfo, WorkFaceInfo,
} from './nativeCamCommon';
import {
  GOUGE_TOL, makeSweepContext, makeYielder, opTolerance, PartBounds, partWorkBounds, sweepOpBands, SweepSlice,
} from './nativeSweep';
import type {
  NativeGougeCheck, NativeGougeOutcome, NativeOpGougeReport, NativeVerifyOp, SweptBand,
} from './nativeVerifyTypes';

/**
 * Native CAD gouge check ([R124], [R126], [R131]): per-op gouge detection, penetration depth,
 * chamfer design shapes and the merged report, using manifold-3d.
 *
 * The finished part is a `Manifold` built from the STEP triangle mesh in work coordinates. The
 * occt-import-js tessellation is coarse (chords up to ~0.05 mm off cylinders), far above the
 * 0.02 mm tolerance, so before the check every edge on a cylindrical or conical face (fitted from
 * the face's vertices) is split onto the true surface until chords are within 0.004 mm; planar faces
 * next to refined edges are re-triangulated. Planned sharp-edge chamfers ([R131]) are cut from the
 * part as wedges (the widest per edge). Every swept slice of every operation (`nativeSweep.ts`) is
 * extruded over its Z range and intersected exactly with the part (a BVH prefilter skips slices that
 * provably miss it); pieces larger than 1e-3 mm³ are fused into gouge locations.
 */

export const GOUGE_MAX_LOCATIONS = 8;
/** Seconds; the check reports `checked: false` beyond this. */
export const GOUGE_TIME_BUDGET = 90.0;
/** Gouge regions (largest first) whose penetration depth is measured. */
export const GOUGE_DEPTH_SOLIDS = 6;
/** Boundary samples per gouge region (vertices, then triangle centroids). */
export const GOUGE_DEPTH_POINTS = 240;
const GOUGE_MIN_VOLUME = 1e-3;
/** Chord error (mm) up to which edges on curved faces are split onto the fitted surface. */
const REFINE_TOL = 0.004;
const REFINE_MAX_PASSES = 5;
/** Max vertex deviation (mm) from a fitted cylinder/cone for its face to be refined. */
const FIT_TOL = 2e-3;
/** Chamfer-design wedges reach this far (mm) into the air above the top face and beside the wall. */
const DESIGN_EXT = 0.02;
/** Chord error (mm) of revolved chamfer-design rings. */
const DESIGN_SAGITTA = 0.001;
/** Prefilter padding (mm) around a slice's bounding box. */
const PREFILTER_PAD = 0.01;

class GougeBudgetExceeded extends Error {}

type V3 = [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
  const l = norm(a);
  return l > 1e-300 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
const round = (v: number, d: number) => {
  const f = Math.pow(10, d);
  const r = Math.round(v * f) / f;
  return r == 0 ? 0 : r;
};

// ------------------------------------------------------------------ Indexed work mesh

interface IndexedMesh {
  /** Vertex positions [x, y, z, ...] in work coordinates. */
  pos: number[]
  /** Triangle vertex indices, CCW from outside. */
  tri: number[]
  /** 0-based model face index per triangle (-1 if unknown). */
  triFace: number[]
}

/** The part mesh in work coordinates with coincident vertices merged (watertight for valid STEP). */
function buildMergedWorkMesh(model: StepModel, setup: CamGenerateSetupPayload): IndexedMesh {
  const pos: number[] = [];
  const tri: number[] = [];
  const triFace: number[] = [];
  const byKey = new Map<string, number>();
  for (const part of model.parts) {
    const p = part.positions;
    const idx = part.indexBuffer;
    const nTri = idx.length / 3;
    const faceOf = new Int32Array(nTri).fill(-1);
    for (const f of part.faces) {
      for (let t = f.firstTriangle; t <= f.lastTriangle && t < nTri; t++) faceOf[t] = f.id - 1;
    }
    const remap = new Int32Array(p.length / 3).fill(-1);
    const vid = (v: number): number => {
      if (remap[v] >= 0) return remap[v];
      const key = `${p[3 * v]},${p[3 * v + 1]},${p[3 * v + 2]}`;
      let id = byKey.get(key);
      if (id == undefined) {
        const w = toWorkPoint([p[3 * v], p[3 * v + 1], p[3 * v + 2]], setup);
        id = pos.length / 3;
        pos.push(w[0], w[1], w[2]);
        byKey.set(key, id);
      }
      remap[v] = id;
      return id;
    };
    for (let t = 0; t < nTri; t++) {
      const a = vid(idx[3 * t]), b = vid(idx[3 * t + 1]), c = vid(idx[3 * t + 2]);
      if (a == b || b == c || c == a) continue;
      tri.push(a, b, c);
      triFace.push(faceOf[t]);
    }
  }
  mergeOpenEdgeVertices(pos, tri, triFace);
  return {pos, tri, triFace};
}

/** Merges vertices of open edges that lie within 2e-5 mm of each other (float noise across faces). */
function mergeOpenEdgeVertices(pos: number[], tri: number[], triFace: number[]): void {
  const edgeCount = new Map<number, number>();
  const nV = pos.length / 3;
  const key = (a: number, b: number) => (a < b ? a * nV + b : b * nV + a);
  for (let t = 0; t < tri.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const e = key(tri[t + k], tri[t + (k + 1) % 3]);
      edgeCount.set(e, (edgeCount.get(e) ?? 0) + 1);
    }
  }
  const open = new Set<number>();
  for (const [e, n] of edgeCount) {
    if (n != 2) {
      open.add(Math.floor(e / nV));
      open.add(e % nV);
    }
  }
  if (open.size == 0) return;
  const cell = 1e-4, tol2 = 4e-10;
  const grid = new Map<string, number[]>();
  const target = new Int32Array(nV).map((_, i) => i);
  for (const v of open) {
    const x = pos[3 * v], y = pos[3 * v + 1], z = pos[3 * v + 2];
    const ix = Math.floor(x / cell), iy = Math.floor(y / cell), iz = Math.floor(z / cell);
    let found = -1;
    for (let dx = -1; dx <= 1 && found < 0; dx++) {
      for (let dy = -1; dy <= 1 && found < 0; dy++) {
        for (let dz = -1; dz <= 1 && found < 0; dz++) {
          for (const u of grid.get(`${ix + dx},${iy + dy},${iz + dz}`) ?? []) {
            const d2 = (pos[3 * u] - x) ** 2 + (pos[3 * u + 1] - y) ** 2 + (pos[3 * u + 2] - z) ** 2;
            if (d2 <= tol2) {
              found = u;
              break;
            }
          }
        }
      }
    }
    if (found >= 0) {
      target[v] = found;
    } else {
      const k = `${ix},${iy},${iz}`;
      const list = grid.get(k);
      if (list) list.push(v); else grid.set(k, [v]);
    }
  }
  let w = 0, wf = 0;
  for (let t = 0; t < tri.length; t += 3) {
    const a = target[tri[t]], b = target[tri[t + 1]], c = target[tri[t + 2]];
    if (a == b || b == c || c == a) continue;
    tri[w++] = a;
    tri[w++] = b;
    tri[w++] = c;
    triFace[wf++] = triFace[t / 3];
  }
  tri.length = w;
  triFace.length = wf;
}

// ------------------------------------------------------------------ Surfaces of curved faces

/** A cone (or cylinder, k = 0) around the axis through `o` along `a`: radius r0 + k·z. */
interface ConeSurf {
  kind: 'cone'
  o: V3
  a: V3
  r0: number
  k: number
}

interface PlaneSurf {
  kind: 'plane'
  n: V3
  d: number
}

type FaceSurf = ConeSurf | PlaneSurf | null;

function projectCone(p: V3, s: ConeSurf): V3 {
  const q = sub(p, s.o);
  const z = dot(q, s.a);
  const w = sub(q, scale(s.a, z));
  const rho = norm(w);
  if (rho < 1e-12) return p;
  const t = ((rho - s.r0) * s.k + z) / (1 + s.k * s.k);
  const rho2 = s.r0 + s.k * t;
  return add(add(s.o, scale(s.a, t)), scale(w, rho2 / rho));
}

function projectPlane(p: V3, s: PlaneSurf): V3 {
  return sub(p, scale(s.n, dot(p, s.n) - s.d));
}

/** Point on all `surfs` (alternating projections; exact for one surface). */
function projectOnto(p: V3, surfs: Array<ConeSurf | PlaneSurf>): V3 {
  let q = p;
  const iters = surfs.length > 1 ? 8 : 1;
  for (let i = 0; i < iters; i++) {
    for (const s of surfs) q = s.kind == 'cone' ? projectCone(q, s) : projectPlane(q, s);
  }
  return q;
}

/** Eigenvector of the smallest eigenvalue of a symmetric 3x3 matrix (Jacobi rotations). */
function smallestEigenvector(m: number[][]): V3 {
  const a = m.map(r => [...r]);
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    if (off < 1e-15) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-18) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k][p], vkq = v[k][q];
        v[k][p] = c * vkp - s * vkq;
        v[k][q] = s * vkp + c * vkq;
      }
    }
  }
  let best = 0;
  for (let i = 1; i < 3; i++) if (a[i][i] < a[best][best]) best = i;
  return unit([v[0][best], v[1][best], v[2][best]]);
}

/** Least-squares circle (Kasa) through 2D points; null when degenerate. */
function fitCircle2D(pts: Array<[number, number]>): { cx: number, cy: number, r: number } | null {
  if (pts.length < 3) return null;
  let mx = 0, my = 0;
  for (const [x, y] of pts) {
    mx += x;
    my += y;
  }
  mx /= pts.length;
  my /= pts.length;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-18 * Math.max(1, suu * svv)) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det;
  const vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / pts.length);
  return {cx: uc + mx, cy: vc + my, r};
}

/**
 * Fits a cone/cylinder around axis `a` through the vertices of a face: circles per Z level give the
 * axis position, radius = r0 + k·z by least squares; null when any vertex is off by > FIT_TOL.
 */
function fitConeWithAxis(verts: V3[], a: V3, hint?: { center: V3, radius: number }): ConeSurf | null {
  const ref: V3 = Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = unit(cross(a, ref));
  const v = cross(a, u);
  const o0 = verts.reduce((s, p) => add(s, p), [0, 0, 0] as V3).map(x => x / verts.length) as V3;
  const loc = verts.map(p => {
    const q = sub(p, o0);
    return [dot(q, u), dot(q, v), dot(q, a)] as V3;
  });
  // First try a cylinder (k = 0) using all unique XY projections: works even with sloped/helical
  // boundary edges where vertices do not share Z levels, and avoids per-level short-arc jitter.
  const uniqXY: Array<[number, number]> = [];
  for (const [x, y] of loc) {
    if (!uniqXY.some(([ux, uy]) => (ux - x) * (ux - x) + (uy - y) * (uy - y) < 1e-8)) uniqXY.push([x, y]);
  }
  const cyl = fitCircle2D(uniqXY);
  if (cyl && isFinite(cyl.r) && cyl.r > 0.01) {
    let maxCylErr = 0;
    for (const [x, y] of loc) {
      maxCylErr = Math.max(maxCylErr, Math.abs(Math.hypot(x - cyl.cx, y - cyl.cy) - cyl.r));
    }
    if (maxCylErr <= FIT_TOL) {
      const o = add(add(o0, scale(u, cyl.cx)), scale(v, cyl.cy));
      return {kind: 'cone', o, a, r0: cyl.r, k: 0};
    }
  }
  const levels = new Map<number, Array<[number, number]>>();
  for (const [x, y, z] of loc) {
    const key = Math.round(z * 1e3);
    const l = levels.get(key);
    if (l) l.push([x, y]); else levels.set(key, [[x, y]]);
  }
  let sw = 0, scx = 0, scy = 0;
  const centers: Array<[number, number]> = [];
  for (const pts of levels.values()) {
    const c = fitCircle2D(pts);
    if (!c || !isFinite(c.r)) continue;
    centers.push([c.cx, c.cy]);
    sw += pts.length;
    scx += c.cx * pts.length;
    scy += c.cy * pts.length;
  }
  let cx: number, cy: number;
  if (sw > 0) {
    cx = scx / sw;
    cy = scy / sw;
    for (const [x, y] of centers) if (Math.hypot(x - cx, y - cy) > 5 * FIT_TOL) return null;
  } else if (hint) {
    const q = sub(hint.center, o0);
    cx = dot(q, u);
    cy = dot(q, v);
  } else {
    return null;
  }
  // radius line rho = r0 + k z
  let n = 0, sz = 0, sr = 0, szz = 0, szr = 0;
  const rhos = loc.map(([x, y, z]) => {
    const rho = Math.hypot(x - cx, y - cy);
    n++; sz += z; sr += rho; szz += z * z; szr += z * rho;
    return rho;
  });
  const den = n * szz - sz * sz;
  let k = 0, r0 = sr / n;
  if (den > 1e-12 * Math.max(1, n * szz)) {
    k = (n * szr - sz * sr) / den;
    r0 = (sr - k * sz) / n;
  }
  if (Math.abs(k) < 1e-9) k = 0;
  let maxErr = 0;
  loc.forEach(([, , z], i) => {
    maxErr = Math.max(maxErr, Math.abs(rhos[i] - (r0 + k * z)));
  });
  if (!(maxErr <= FIT_TOL) || !(r0 + k * Math.max(...loc.map(l => l[2])) > 0.01 || r0 > 0.01)) return null;
  const o = add(add(o0, scale(u, cx)), scale(v, cy));
  return {kind: 'cone', o, a, r0, k};
}

/** Surface of every model face: plane, fitted cylinder/cone, or null (left as tessellated). */
function classifyFaces(model: StepModel, setup: CamGenerateSetupPayload, mesh: IndexedMesh): FaceSurf[] {
  const faceTris: number[][] = model.faces.map(() => []);
  mesh.triFace.forEach((f, t) => {
    if (f >= 0 && f < faceTris.length) faceTris[f].push(t);
  });
  const P = (i: number): V3 => [mesh.pos[3 * i], mesh.pos[3 * i + 1], mesh.pos[3 * i + 2]];
  return model.faces.map((face, fi): FaceSurf => {
    const tris = faceTris[fi];
    if (tris.length == 0) return null;
    const vset = new Set<number>();
    const normals: V3[] = [];
    let nSum: V3 = [0, 0, 0];
    for (const t of tris) {
      const a = mesh.tri[3 * t], b = mesh.tri[3 * t + 1], c = mesh.tri[3 * t + 2];
      vset.add(a); vset.add(b); vset.add(c);
      const nn = cross(sub(P(b), P(a)), sub(P(c), P(a)));
      nSum = add(nSum, nn);
      if (norm(nn) > 1e-12) normals.push(unit(nn));
    }
    const verts = [...vset].map(P);
    if (face.planar) {
      const n = unit(nSum);
      if (norm(n) < 0.5) return null;
      const d = verts.reduce((s, p) => s + dot(p, n), 0) / verts.length;
      return {kind: 'plane', n, d};
    }
    const tryAxis = (a: V3, hint?: { center: V3, radius: number }) => fitConeWithAxis(verts, unit(a), hint);
    if (face.surfaceType == 'cylindrical' && face.axis && face.center && face.radius) {
      const a = toWorkDir(face.axis, setup) as V3;
      const fit = tryAxis(a, {center: toWorkPoint(face.center, setup) as V3, radius: face.radius});
      if (fit) return fit;
    }
    // curved: vertical axis first (countersinks, chamfer cones, drill points), then from the normals
    const vertical = tryAxis([0, 0, 1]);
    if (vertical) return vertical;
    if (normals.length >= 3) {
      const m = normals.reduce((s, x) => add(s, x), [0, 0, 0] as V3).map(x => x / normals.length) as V3;
      const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (const x of normals) {
        const d = sub(x, m);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i][j] += d[i] * d[j];
      }
      const ax = smallestEigenvector(cov);
      if (norm(ax) > 0.5) return tryAxis(ax);
    }
    return null;
  });
}

// ------------------------------------------------------------------ Refinement onto true surfaces

/**
 * Splits every edge on a fitted cylinder/cone face whose chord midpoint is more than REFINE_TOL off
 * the surface (new vertex on the surface; on two faces' intersection for boundary edges), until all
 * are within tolerance; planar faces next to split edges are re-triangulated from their boundary
 * loops. Returns null when the refinement cannot keep the mesh valid (the caller uses the raw mesh).
 */
function refineToSurfaces(wasm: ManifoldToplevel, mesh: IndexedMesh, surfs: FaceSurf[]): IndexedMesh | null {
  if (!surfs.some(s => s?.kind == 'cone')) return mesh;
  const pos = [...mesh.pos];
  let tri = [...mesh.tri];
  let triFace = [...mesh.triFace];
  const isPlanar = (f: number) => f >= 0 && surfs[f]?.kind == 'plane';
  const BIG = 1 << 26;
  const ekey = (a: number, b: number) => (a < b ? a * BIG + b : b * BIG + a);
  const P = (i: number): V3 => [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]];
  const splitMid = new Map<number, number>();
  const extraFaces = new Map<number, number[]>();
  if (pos.length / 3 > BIG / 4) return null;

  for (let pass = 0; pass < REFINE_MAX_PASSES; pass++) {
    const edgeTris = new Map<number, number[]>();
    for (let t = 0; t < triFace.length; t++) {
      for (let k = 0; k < 3; k++) {
        const key = ekey(tri[3 * t + k], tri[3 * t + (k + 1) % 3]);
        const l = edgeTris.get(key);
        if (l) l.push(t); else edgeTris.set(key, [t]);
      }
    }
    const marks = new Map<number, number>();
    for (const [key, ts] of edgeTris) {
      const faces = new Set<number>();
      for (const t of ts) if (triFace[t] >= 0) faces.add(triFace[t]);
      for (const f of extraFaces.get(key) ?? []) faces.add(f);
      const ss: Array<ConeSurf | PlaneSurf> = [];
      let hasCone = false;
      for (const f of faces) {
        const s = surfs[f];
        if (!s) continue;
        if (s.kind == 'cone') hasCone = true;
        ss.push(s);
      }
      if (!hasCone) continue;
      const a = Math.floor(key / BIG), b = key % BIG;
      const pa = P(a), pb = P(b);
      const m0 = scale(add(pa, pb), 0.5);
      const q = projectOnto(m0, ss);
      const dev = norm(sub(q, m0));
      const len = norm(sub(pb, pa));
      if (!(dev > REFINE_TOL) || dev > 0.3 * len || dev > 1.0) continue;
      const id = pos.length / 3;
      pos.push(q[0], q[1], q[2]);
      marks.set(key, id);
    }
    if (marks.size == 0) break;
    for (const [key, m] of marks) {
      const planarHere = new Set<number>(extraFaces.get(key) ?? []);
      for (const t of edgeTris.get(key) ?? []) if (isPlanar(triFace[t])) planarHere.add(triFace[t]);
      splitMid.set(key, m);
      if (planarHere.size) {
        const a = Math.floor(key / BIG), b = key % BIG;
        const list = [...planarHere];
        extraFaces.set(ekey(a, m), list);
        extraFaces.set(ekey(m, b), list);
      }
    }
    const nt: number[] = [];
    const nf: number[] = [];
    let flipped = false;
    const emit = (a: number, b: number, c: number, f: number, n0: V3) => {
      const n = cross(sub(P(b), P(a)), sub(P(c), P(a)));
      if (dot(n, n0) <= 0) flipped = true;
      nt.push(a, b, c);
      nf.push(f);
    };
    for (let t = 0; t < triFace.length; t++) {
      const a = tri[3 * t], b = tri[3 * t + 1], c = tri[3 * t + 2], f = triFace[t];
      const mab = isPlanar(f) ? undefined : marks.get(ekey(a, b));
      const mbc = isPlanar(f) ? undefined : marks.get(ekey(b, c));
      const mca = isPlanar(f) ? undefined : marks.get(ekey(c, a));
      const cnt = (mab != undefined ? 1 : 0) + (mbc != undefined ? 1 : 0) + (mca != undefined ? 1 : 0);
      if (cnt == 0) {
        nt.push(a, b, c);
        nf.push(f);
        continue;
      }
      const n0 = cross(sub(P(b), P(a)), sub(P(c), P(a)));
      if (cnt == 3) {
        emit(a, mab!, mca!, f, n0);
        emit(mab!, b, mbc!, f, n0);
        emit(mca!, mbc!, c, f, n0);
        emit(mab!, mbc!, mca!, f, n0);
        continue;
      }
      // rotate so the split edges come first: (x, y, z) with split on xy (and yz when cnt == 2)
      let x = a, y = b, z = c, mxy = mab, myz = mbc;
      if (cnt == 1) {
        if (mbc != undefined) {
          x = b; y = c; z = a; mxy = mbc;
        } else if (mca != undefined) {
          x = c; y = a; z = b; mxy = mca;
        }
        emit(x, mxy!, z, f, n0);
        emit(mxy!, y, z, f, n0);
        continue;
      }
      if (mab == undefined) {
        x = b; y = c; z = a; mxy = mbc; myz = mca;
      } else if (mbc == undefined) {
        x = c; y = a; z = b; mxy = mca; myz = mab;
      }
      // triangle (mxy, y, myz) and quad (x, mxy, myz, z) split along its shorter diagonal
      emit(mxy!, y, myz!, f, n0);
      const d1 = norm(sub(P(x), P(myz!))), d2 = norm(sub(P(mxy!), P(z)));
      if (d1 <= d2) {
        emit(x, mxy!, myz!, f, n0);
        emit(x, myz!, z, f, n0);
      } else {
        emit(x, mxy!, z, f, n0);
        emit(mxy!, myz!, z, f, n0);
      }
    }
    if (flipped) return null;
    tri = nt;
    triFace = nf;
  }
  if (splitMid.size == 0) return mesh;

  // Re-triangulate planar faces whose boundary edges were split
  const planarTris = new Map<number, number[]>();
  for (let t = 0; t < triFace.length; t++) {
    const f = triFace[t];
    if (!isPlanar(f)) continue;
    const l = planarTris.get(f);
    if (l) l.push(t); else planarTris.set(f, [t]);
  }
  const replace = new Map<number, number[]>();  // face -> new triangle vertex list
  for (const [f, ts] of planarTris) {
    let touched = false;
    for (const t of ts) {
      for (let k = 0; k < 3 && !touched; k++) {
        if (splitMid.has(ekey(tri[3 * t + k], tri[3 * t + (k + 1) % 3]))) touched = true;
      }
      if (touched) break;
    }
    if (!touched) continue;
    const s = surfs[f] as PlaneSurf;
    const directed = new Set<string>();
    for (const t of ts) {
      for (let k = 0; k < 3; k++) directed.add(`${tri[3 * t + k]},${tri[3 * t + (k + 1) % 3]}`);
    }
    const next = new Map<number, number[]>();
    let nEdges = 0;
    for (const t of ts) {
      for (let k = 0; k < 3; k++) {
        const u = tri[3 * t + k], v = tri[3 * t + (k + 1) % 3];
        if (directed.has(`${v},${u}`)) continue;
        const l = next.get(u);
        if (l) l.push(v); else next.set(u, [v]);
        nEdges++;
      }
    }
    const expand = (u: number, v: number, out: number[]) => {
      const m = splitMid.get(ekey(u, v));
      if (m == undefined) {
        out.push(u);
        return;
      }
      expand(u, m, out);
      expand(m, v, out);
    };
    const loops: number[][] = [];
    let used = 0;
    for (const start of [...next.keys()]) {
      while ((next.get(start)?.length ?? 0) > 0) {
        const loop: number[] = [];
        let u = start;
        for (let guard = 0; guard <= nEdges; guard++) {
          const outs = next.get(u);
          if (!outs || outs.length == 0) break;
          const v = outs.pop()!;
          used++;
          expand(u, v, loop);
          u = v;
          if (u == start) break;
        }
        if (u != start) return null;
        loops.push(loop);
      }
    }
    if (used != nEdges) return null;
    const ax: V3 = Math.abs(s.n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const e1 = unit(cross(s.n, ax));
    const e2 = cross(s.n, e1);
    const flat: number[] = [];
    const polys: SimplePolygon[] = loops.map(loop => loop.map(i => {
      flat.push(i);
      const p = P(i);
      return [dot(p, e1), dot(p, e2)] as [number, number];
    }));
    let outer = 0, holes = 0;
    for (const poly of polys) {
      if (polyArea(poly as Array<[number, number]>) > 0) outer++; else holes++;
    }
    let res: Vec3[];
    try {
      res = wasm.triangulate(polys, 1e-7);
    } catch {
      return null;
    }
    if (res.length != flat.length + 2 * holes - 2 * outer) return null;
    const out: number[] = [];
    for (const [i, j, k] of res) out.push(flat[i], flat[j], flat[k]);
    replace.set(f, out);
  }
  const ft: number[] = [];
  const ff: number[] = [];
  for (let t = 0; t < triFace.length; t++) {
    if (replace.has(triFace[t])) continue;
    ft.push(tri[3 * t], tri[3 * t + 1], tri[3 * t + 2]);
    ff.push(triFace[t]);
  }
  for (const [f, list] of replace) {
    for (let i = 0; i < list.length; i += 3) {
      ft.push(list[i], list[i + 1], list[i + 2]);
      ff.push(f);
    }
  }
  return {pos, tri: ft, triFace: ff};
}

/** A Manifold from an indexed mesh (flipped if inside out); null when it is not a valid 2-manifold. */
function manifoldFromMesh(wasm: ManifoldToplevel, mesh: IndexedMesh, merge = false): Manifold | null {
  const make = (tri: number[]): Manifold | null => {
    let m: Mesh | null = null;
    try {
      m = new wasm.Mesh({numProp: 3, vertProperties: Float32Array.from(mesh.pos), triVerts: Uint32Array.from(tri)});
      if (merge) m.merge();
      const man = new wasm.Manifold(m);
      if (man.status() != 'NoError' || man.isEmpty()) {
        man.delete();
        return null;
      }
      return man;
    } catch {
      return null;
    }
  };
  const man = make(mesh.tri);
  if (!man) return null;
  if (man.volume() >= 0) return man;
  man.delete();
  const flipped: number[] = [];
  for (let t = 0; t < mesh.tri.length; t += 3) flipped.push(mesh.tri[t], mesh.tri[t + 2], mesh.tri[t + 1]);
  return make(flipped);
}

// ------------------------------------------------------------------ Chamfer design ([R131])

/** Signed point-in-triangles test of (x, y) against a horizontal face's triangles. */
function pointInFaceXY(face: WorkFaceInfo, setup: CamGenerateSetupPayload, x: number, y: number): boolean {
  const pos = face.part.positions;
  const idx = face.part.indexBuffer;
  for (let t = face.raw.firstTriangle; t <= face.raw.lastTriangle; t++) {
    const v = [0, 1, 2].map(k => toWorkPoint([pos[3 * idx[3 * t + k]], pos[3 * idx[3 * t + k] + 1], pos[3 * idx[3 * t + k] + 2]], setup));
    const d1 = (x - v[1][0]) * (v[0][1] - v[1][1]) - (v[0][0] - v[1][0]) * (y - v[1][1]);
    const d2 = (x - v[2][0]) * (v[1][1] - v[2][1]) - (v[1][0] - v[2][0]) * (y - v[2][1]);
    const d3 = (x - v[0][0]) * (v[2][1] - v[0][1]) - (v[2][0] - v[0][0]) * (y - v[0][1]);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos3 = d1 > 0 || d2 > 0 || d3 > 0;
    if (!(neg && pos3)) return true;
  }
  return false;
}

/** Wedge cross-section corners (u along n into the top face, v up) extended DESIGN_EXT into the air. */
function wedgeUV(w: number, d: number): Array<[number, number]> {
  const e = DESIGN_EXT;
  return [[-e, e], [w * (1 + e / d), e], [-e, -d * (1 + e / w)]];
}

interface DesignSeg {
  /** Edge vertex, chain-incoming direction, top-face normal (all horizontal), at both ends. */
  p0: V3
  p1: V3
  n: V3
}

/**
 * The planned chamfers of sharp top edges as one solid: a triangular wedge
 * (horizontal width w on the top face, vertical depth d down the wall) along every edge, revolved
 * rings for circular edges, and miter fills at reflex corners. Edges chamfered by several operations
 * keep the widest chamfer.
 */
function buildChamferDesign(
  wasm: ManifoldToplevel,
  ops: readonly NativeVerifyOp[],
  model: StepModel,
  setup: CamGenerateSetupPayload,
): Manifold | null {
  const widest = new Map<number, { w: number, d: number }>();
  for (const vop of ops) {
    for (const item of vop.verify?.chamferDesign ?? []) {
      if (!(item.widthMm > 0) || !(item.depthMm > 0)) continue;
      for (const id of item.edgeIds) {
        const prev = widest.get(id);
        if (!prev || item.widthMm > prev.w) widest.set(id, {w: item.widthMm, d: item.depthMm});
      }
    }
  }
  if (widest.size == 0) return null;
  const {Manifold: M, CrossSection: CS} = wasm;
  const workEdges = getWorkEdges(model, setup);
  const workFaces = getWorkFaces(model, setup);
  const solids: Manifold[] = [];
  /** Chain ends for junction miters: vertex, tangent pointing away from it along the edge, n, w, d. */
  const ends: Array<{ p: V3, t: V3, n: V3, w: number, d: number }> = [];
  const point3 = (p: V3, n: V3, u: number, v: number): Vec3 => [p[0] + n[0] * u, p[1] + n[1] * u, p[2] + v];
  const prism = (p0: V3, p1: V3, n: V3, w: number, d: number) => {
    const pts: Vec3[] = [];
    for (const [u, v] of wedgeUV(w, d)) {
      pts.push(point3(p0, n, u, v), point3(p1, n, u, v));
    }
    solids.push(M.hull(pts));
  };
  const miter = (p: V3, n1: V3, n2: V3, w: number, d: number) => {
    const c = dot(n1, n2);
    if (c < -0.9 || c > 0.999) return;  // hairpin (no finite miter) or tangent (no corner gap)
    const m = scale(add(n1, n2), 1 / (1 + c));
    const e = DESIGN_EXT;
    const pts: Vec3[] = [];
    for (const n of [n1, n2]) for (const [u, v] of wedgeUV(w, d)) pts.push(point3(p, n, u, v));
    pts.push(point3(p, m, w * (1 + e / d), e), point3(p, m, -e, -d * (1 + e / w)));
    const h = M.hull(pts);
    if (h.isEmpty() || h.volume() <= 1e-9) {
      h.delete();
      return;
    }
    solids.push(h);
  };

  try {
    for (const [id, {w, d}] of widest) {
      const e: WorkEdgeInfo | undefined = workEdges[id - 1];
      if (!e || e.points.length < 2) continue;
      const top = e.faceIds.map(f => workFaces[f - 1]).find(f => f && isHorizontalPlane(f, +1));
      if (!top) continue;
      const zE = e.points.reduce((s, p) => s + p[2], 0) / e.points.length;
      const probe = Math.max(1e-3, Math.min(0.05, w / 2));
      if (e.kind == 'circular' && e.center && e.radius && e.axis && isVerticalHoleAxis(e.axis)) {
        const [cx, cy] = e.center;
        const r = e.radius;
        const mid = e.points[Math.floor(e.points.length / 2)];
        let dx = mid[0] - cx, dy = mid[1] - cy;
        const dl = Math.hypot(dx, dy) || 1;
        dx /= dl; dy /= dl;
        const outside = pointInFaceXY(top, setup, cx + dx * (r + probe), cy + dy * (r + probe));
        const inside = !outside && pointInFaceXY(top, setup, cx + dx * (r - probe), cy + dy * (r - probe));
        if (!outside && !inside) continue;
        const sgn = outside ? 1 : -1;  // top face beyond the rim (hole) or within it (boss)
        const poly = wedgeUV(w, d).map(([u, v]) => [r + sgn * u, zE + v] as [number, number]);
        if (poly.some(p => p[0] <= 0)) continue;
        const ring = polyArea(poly) < 0 ? poly.reverse() : poly;
        const rMax = Math.max(...ring.map(p => p[0]));
        const da = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - DESIGN_SAGITTA / rMax)));
        // angular range of the edge (full circle or arc)
        const angs = e.points.map(p => Math.atan2(p[1] - cy, p[0] - cx));
        let sweep = 0;
        for (let i = 1; i < angs.length; i++) {
          let s = angs[i] - angs[i - 1];
          while (s > Math.PI) s -= 2 * Math.PI;
          while (s < -Math.PI) s += 2 * Math.PI;
          sweep += s;
        }
        const full = e.closed || Math.abs(Math.abs(sweep) - 2 * Math.PI) < 1e-3;
        const cs = new CS([ring] as SimplePolygon[], 'Positive');
        try {
          if (full) {
            const segs = Math.max(16, Math.ceil(2 * Math.PI / da));
            const rev = M.revolve(cs, segs);
            try {
              solids.push(rev.translate([cx, cy, 0]));
            } finally {
              rev.delete();
            }
          } else {
            const start = sweep >= 0 ? angs[0] : angs[angs.length - 1];
            const deg = Math.abs(sweep) * 180 / Math.PI;
            const segs = Math.max(8, Math.ceil(Math.abs(sweep) / da));
            const rev = M.revolve(cs, segs, deg);
            let rot: Manifold | null = null;
            try {
              rot = rev.rotate([0, 0, start * 180 / Math.PI]);
              solids.push(rot.translate([cx, cy, 0]));
            } finally {
              rot?.delete();
              rev.delete();
            }
          }
        } finally {
          cs.delete();
        }
        if (!full) {
          for (const [p, sgnT] of [[e.points[0], sweep >= 0 ? 1 : -1], [e.points[e.points.length - 1], sweep >= 0 ? -1 : 1]] as Array<[Pt3, number]>) {
            const rx = p[0] - cx, ry = p[1] - cy;
            const rl = Math.hypot(rx, ry) || 1;
            const t: V3 = [-ry / rl * sgnT, rx / rl * sgnT, 0];  // tangent pointing away from the end along the arc
            ends.push({p: [p[0], p[1], zE], t, n: [sgn * rx / rl, sgn * ry / rl, 0], w, d});
          }
        }
        continue;
      }
      // straight or curved polyline edge: wedge per segment, miters at reflex vertices
      const pts = e.points.map(p => [p[0], p[1], zE] as V3);
      const segs: DesignSeg[] = [];
      for (let i = 0; i + 1 < pts.length; i++) {
        const p0 = pts[i], p1 = pts[i + 1];
        const dir = sub(p1, p0);
        const len = Math.hypot(dir[0], dir[1]);
        if (len < 1e-6) continue;
        const nl: V3 = [-dir[1] / len, dir[0] / len, 0];
        const mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
        const pr = Math.min(probe, len / 4);
        let n: V3 | null = null;
        if (pointInFaceXY(top, setup, mx + nl[0] * pr, my + nl[1] * pr)) n = nl;
        else if (pointInFaceXY(top, setup, mx - nl[0] * pr, my - nl[1] * pr)) n = scale(nl, -1);
        if (!n) continue;
        segs.push({p0, p1, n});
        prism(p0, p1, n, w, d);
      }
      for (let i = 0; i + 1 < segs.length; i++) {
        const a = segs[i], b = segs[i + 1];
        const e2 = unit(sub(b.p1, b.p0));
        if (dot(a.n, e2) < -1e-9) miter(a.p1, a.n, b.n, w, d);
      }
      if (segs.length && !e.closed) {
        const f = segs[0], l = segs[segs.length - 1];
        ends.push({p: f.p0, t: unit(sub(f.p1, f.p0)), n: f.n, w, d});
        ends.push({p: l.p1, t: unit(sub(l.p0, l.p1)), n: l.n, w, d});
      } else if (segs.length > 1) {
        const a = segs[segs.length - 1], b = segs[0];
        if (dot(a.n, unit(sub(b.p1, b.p0))) < -1e-9) miter(a.p1, a.n, b.n, w, d);
      }
    }
    // junction miters between design edges meeting at a vertex (reflex for the top face)
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        const a = ends[i], b = ends[j];
        if (norm(sub(a.p, b.p)) > 1e-3 || Math.abs(a.w - b.w) > 1e-6) continue;
        // chain: in along a (towards the vertex: -a.t), out along b (b.t)
        if (dot(a.n, b.t) < -1e-3) miter(a.p, a.n, b.n, a.w, a.d);
      }
    }
    if (solids.length == 0) return null;
    return M.union(solids);
  } finally {
    for (const s of solids) s.delete();
  }
}

// ------------------------------------------------------------------ Triangle BVH

/** Bounding-volume hierarchy over triangles for box queries, point distance and inside tests. */
class TriangleBVH {
  private readonly tri: Float64Array;
  private readonly order: Int32Array;
  private readonly box: number[] = [];
  private readonly left: number[] = [];
  private readonly right: number[] = [];
  private readonly start: number[] = [];
  private readonly count: number[] = [];

  constructor(tri: Float64Array) {
    this.tri = tri;
    const n = tri.length / 9;
    this.order = new Int32Array(n).map((_, i) => i);
    const cen = new Float64Array(3 * n);
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 3; k++) cen[3 * t + k] = (tri[9 * t + k] + tri[9 * t + 3 + k] + tri[9 * t + 6 + k]) / 3;
    }
    if (n > 0) this.build(0, n, cen);
  }

  private build(s: number, e: number, cen: Float64Array): number {
    const node = this.left.length;
    this.left.push(-1);
    this.right.push(-1);
    this.start.push(s);
    this.count.push(e - s);
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const cb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = s; i < e; i++) {
      const t = this.order[i];
      for (let v = 0; v < 3; v++) {
        for (let k = 0; k < 3; k++) {
          const x = this.tri[9 * t + 3 * v + k];
          if (x < b[k]) b[k] = x;
          if (x > b[3 + k]) b[3 + k] = x;
        }
      }
      for (let k = 0; k < 3; k++) {
        const c = cen[3 * t + k];
        if (c < cb[k]) cb[k] = c;
        if (c > cb[3 + k]) cb[3 + k] = c;
      }
    }
    this.box.push(...b);
    if (e - s <= 8) return node;
    let axis = 0;
    for (let k = 1; k < 3; k++) if (cb[3 + k] - cb[k] > cb[3 + axis] - cb[axis]) axis = k;
    if (cb[3 + axis] - cb[axis] <= 1e-12) return node;
    const sub = Array.from(this.order.subarray(s, e)).sort((p, q) => cen[3 * p + axis] - cen[3 * q + axis]);
    this.order.set(sub, s);
    const mid = (s + e) >> 1;
    this.left[node] = this.build(s, mid, cen);
    this.right[node] = this.build(mid, e, cen);
    return node;
  }

  get size(): number {
    return this.tri.length / 9;
  }

  /** True when any triangle's bounding box overlaps the box [lo, hi]. */
  anyInBox(lo: V3, hi: V3): boolean {
    if (this.left.length == 0) return false;
    const stack = [0];
    while (stack.length) {
      const nd = stack.pop()!;
      const b = this.box;
      const o = 6 * nd;
      if (b[o] > hi[0] || b[o + 1] > hi[1] || b[o + 2] > hi[2] || b[o + 3] < lo[0] || b[o + 4] < lo[1] || b[o + 5] < lo[2]) continue;
      if (this.left[nd] < 0) {
        for (let i = this.start[nd]; i < this.start[nd] + this.count[nd]; i++) {
          const t = this.order[i], q = 9 * t, T = this.tri;
          const x0 = Math.min(T[q], T[q + 3], T[q + 6]), x1 = Math.max(T[q], T[q + 3], T[q + 6]);
          const y0 = Math.min(T[q + 1], T[q + 4], T[q + 7]), y1 = Math.max(T[q + 1], T[q + 4], T[q + 7]);
          const z0 = Math.min(T[q + 2], T[q + 5], T[q + 8]), z1 = Math.max(T[q + 2], T[q + 5], T[q + 8]);
          if (x0 <= hi[0] && x1 >= lo[0] && y0 <= hi[1] && y1 >= lo[1] && z0 <= hi[2] && z1 >= lo[2]) return true;
        }
        continue;
      }
      stack.push(this.left[nd], this.right[nd]);
    }
    return false;
  }

  /** Parity of triangles hit by the ray from (x, y, z) towards +Z: true = inside a closed mesh. */
  insideZ(x: number, y: number, z: number): boolean {
    if (this.left.length == 0) return false;
    x += 1.2345e-6;
    y += 2.3456e-6;
    let hits = 0;
    const stack = [0];
    while (stack.length) {
      const nd = stack.pop()!;
      const b = this.box;
      const o = 6 * nd;
      if (b[o] > x || b[o + 3] < x || b[o + 1] > y || b[o + 4] < y || b[o + 5] < z) continue;
      if (this.left[nd] >= 0) {
        stack.push(this.left[nd], this.right[nd]);
        continue;
      }
      for (let i = this.start[nd]; i < this.start[nd] + this.count[nd]; i++) {
        const q = 9 * this.order[i], T = this.tri;
        const ax = T[q], ay = T[q + 1], bx = T[q + 3], by = T[q + 4], cx = T[q + 6], cy = T[q + 7];
        const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(den) < 1e-18) continue;
        const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
        const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
        const l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        const zz = l1 * T[q + 2] + l2 * T[q + 5] + l3 * T[q + 8];
        if (zz > z) hits++;
      }
    }
    return (hits & 1) == 1;
  }

  /** Distance from p to the nearest triangle. */
  distance(p: V3): number {
    if (this.left.length == 0) return Infinity;
    let best = Infinity;
    const stack = [0];
    while (stack.length) {
      const nd = stack.pop()!;
      const o = 6 * nd, b = this.box;
      const dx = Math.max(b[o] - p[0], 0, p[0] - b[o + 3]);
      const dy = Math.max(b[o + 1] - p[1], 0, p[1] - b[o + 4]);
      const dz = Math.max(b[o + 2] - p[2], 0, p[2] - b[o + 5]);
      if (dx * dx + dy * dy + dz * dz >= best) continue;
      if (this.left[nd] >= 0) {
        stack.push(this.left[nd], this.right[nd]);
        continue;
      }
      for (let i = this.start[nd]; i < this.start[nd] + this.count[nd]; i++) {
        const d2 = pointTriangleDist2(p, this.tri, 9 * this.order[i]);
        if (d2 < best) best = d2;
      }
    }
    return Math.sqrt(best);
  }
}

/** Squared distance from p to the triangle at T[q..q+8] (Ericson, closest point on triangle). */
function pointTriangleDist2(p: V3, T: Float64Array, q: number): number {
  const a: V3 = [T[q], T[q + 1], T[q + 2]], b: V3 = [T[q + 3], T[q + 4], T[q + 5]], c: V3 = [T[q + 6], T[q + 7], T[q + 8]];
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  let r: V3;
  if (d1 <= 0 && d2 <= 0) {
    r = a;
  } else {
    const bp = sub(p, b);
    const d3 = dot(ab, bp), d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) {
      r = b;
    } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        r = add(a, scale(ab, d1 / (d1 - d3)));
      } else {
        const cp = sub(p, c);
        const d5 = dot(ab, cp), d6 = dot(ac, cp);
        if (d6 >= 0 && d5 <= d6) {
          r = c;
        } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            r = add(a, scale(ac, d2 / (d2 - d6)));
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              r = add(b, scale(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
            } else {
              const den = 1 / (va + vb + vc);
              r = add(a, add(scale(ab, vb * den), scale(ac, vc * den)));
            }
          }
        }
      }
    }
  }
  const d = sub(p, r);
  return dot(d, d);
}

function trianglesOfMesh(mesh: Mesh): Float64Array {
  const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const out = new Float64Array(tv.length * 3);
  for (let i = 0; i < tv.length; i++) {
    out[3 * i] = vp[np * tv[i]];
    out[3 * i + 1] = vp[np * tv[i] + 1];
    out[3 * i + 2] = vp[np * tv[i] + 2];
  }
  return out;
}

function trianglesOfIndexed(mesh: IndexedMesh): Float64Array {
  const out = new Float64Array(mesh.tri.length * 3);
  for (let i = 0; i < mesh.tri.length; i++) {
    out[3 * i] = mesh.pos[3 * mesh.tri[i]];
    out[3 * i + 1] = mesh.pos[3 * mesh.tri[i] + 1];
    out[3 * i + 2] = mesh.pos[3 * mesh.tri[i] + 2];
  }
  return out;
}

// ------------------------------------------------------------------ Gouge part

/** The finished part for the check (`GougeState`): exact solid, surface BVH and slice tests. */
class GougePart {
  constructor(
    private readonly wasm: ManifoldToplevel,
    /** Exact design part; null when the mesh is not a valid manifold (slab fallback). */
    readonly solid: Manifold | null,
    readonly bvh: TriangleBVH,
    readonly bb: PartBounds,
    private readonly model: StepModel,
    private readonly setup: CamGenerateSetupPayload,
    private readonly slabZs: number[],
  ) {}

  private sliceCache = new Map<number, CrossSection>();

  /** Conservative test: false only when the slice prism provably misses the part. */
  mayHit(region: CrossSection, z0: number, z1: number): boolean {
    const r = region.bounds();
    const lo: V3 = [r.min[0] - PREFILTER_PAD, r.min[1] - PREFILTER_PAD, z0 - PREFILTER_PAD];
    const hi: V3 = [r.max[0] + PREFILTER_PAD, r.max[1] + PREFILTER_PAD, z1 + PREFILTER_PAD];
    const bb = this.bb;
    if (lo[0] > bb.xMax || hi[0] < bb.xMin || lo[1] > bb.yMax || hi[1] < bb.yMin || lo[2] > bb.zMax || hi[2] < bb.zMin) {
      return false;
    }
    if (this.bvh.anyInBox(lo, hi)) return true;
    // no triangle near: the prism is entirely inside or entirely outside the part
    const polys = region.toPolygons();
    const p0 = polys[0]?.[0];
    return p0 ? this.bvh.insideZ(p0[0], p0[1], 0.5 * (z0 + z1)) : false;
  }

  /** Part ∩ (region × [z0, z1]) when larger than GOUGE_MIN_VOLUME, else null. */
  intersect(region: CrossSection, z0: number, z1: number): Manifold | null {
    const {Manifold: M} = this.wasm;
    if (this.solid) {
      const ext = M.extrude(region, z1 - z0);
      let prism: Manifold | null = null;
      try {
        prism = ext.translate([0, 0, z0]);
        const common = this.solid.intersect(prism);
        if (common.isEmpty() || common.volume() <= GOUGE_MIN_VOLUME) {
          common.delete();
          return null;
        }
        return common;
      } finally {
        prism?.delete();
        ext.delete();
      }
    }
    // slab fallback: part cross-sections between consecutive vertex Z levels
    const zs = [z0, ...this.slabZs.filter(z => z > z0 + 1e-6 && z < z1 - 1e-6), z1];
    const parts: Manifold[] = [];
    try {
      for (let i = 0; i + 1 < zs.length; i++) {
        const za = zs[i], zb = zs[i + 1];
        if (zb - za <= 1e-6) continue;
        const zm = Math.round(0.5 * (za + zb) * 1e6) / 1e6;
        let cs = this.sliceCache.get(zm);
        if (!cs) {
          cs = sliceCrossSectionAtZ(this.wasm, this.model, this.setup, zm);
          this.sliceCache.set(zm, cs);
        }
        const inter = region.intersect(cs);
        try {
          if (!inter.isEmpty() && inter.area() > 1e-9) {
            const ext = M.extrude(inter, zb - za);
            try {
              parts.push(ext.translate([0, 0, za]));
            } finally {
              ext.delete();
            }
          }
        } finally {
          inter.delete();
        }
      }
      if (parts.length == 0) return null;
      const u = M.union(parts);
      if (u.volume() <= GOUGE_MIN_VOLUME) {
        u.delete();
        return null;
      }
      return u;
    } finally {
      for (const p of parts) p.delete();
    }
  }

  delete(): void {
    this.solid?.delete();
    for (const cs of this.sliceCache.values()) cs.delete();
    this.sliceCache.clear();
  }
}

const partCache = new WeakMap<StepModel, Map<string, { mesh: IndexedMesh, refined: boolean, raw: IndexedMesh }>>();

/** The part mesh refined onto its cylinders and cones (cached per model and setup transform). */
function refinedPartMesh(wasm: ManifoldToplevel, model: StepModel, setup: CamGenerateSetupPayload): { mesh: IndexedMesh, refined: boolean, raw: IndexedMesh } {
  const key = JSON.stringify([setup.basis, setup.originOriented]);
  let perModel = partCache.get(model);
  const hit = perModel?.get(key);
  if (hit) return hit;
  const raw = buildMergedWorkMesh(model, setup);
  const surfs = classifyFaces(model, setup, raw);
  let refined: IndexedMesh | null = null;
  try {
    refined = refineToSurfaces(wasm, raw, surfs);
  } catch {
    refined = null;
  }
  const entry = {mesh: refined ?? raw, refined: refined != null && refined !== raw, raw};
  if (!perModel) {
    perModel = new Map();
    partCache.set(model, perModel);
  }
  perModel.set(key, entry);
  return entry;
}

/** Builds the finished part with the planned chamfers cut ([R131]) for one gouge-check run. */
function buildGougePart(
  wasm: ManifoldToplevel,
  ops: readonly NativeVerifyOp[],
  model: StepModel,
  setup: CamGenerateSetupPayload,
  bb: PartBounds,
): GougePart {
  const {mesh, raw} = refinedPartMesh(wasm, model, setup);
  let solid = manifoldFromMesh(wasm, mesh);
  if (!solid && mesh !== raw) solid = manifoldFromMesh(wasm, raw);
  if (!solid) solid = manifoldFromMesh(wasm, raw, true);
  if (solid) {
    let design: Manifold | null = null;
    try {
      design = buildChamferDesign(wasm, ops, model, setup);
      if (design && !design.isEmpty()) {
        const cut = solid.subtract(design);
        if (cut.status() == 'NoError' && !cut.isEmpty()) {
          solid.delete();
          solid = cut;
        } else {
          cut.delete();
        }
      }
    } catch {
      // measure against the part without the planned chamfers
    } finally {
      design?.delete();
    }
    const m = solid.getMesh();
    return new GougePart(wasm, solid, new TriangleBVH(trianglesOfMesh(m)), bb, model, setup, []);
  }
  const zs = new Set<number>();
  for (let i = 2; i < raw.pos.length; i += 3) zs.add(Math.round(raw.pos[i] * 1e5) / 1e5);
  return new GougePart(wasm, null, new TriangleBVH(trianglesOfIndexed(raw)), bb, model, setup, [...zs].sort((a, b) => a - b));
}

// ------------------------------------------------------------------ Gouge regions → report

/** Volume, centre of mass and Z range of a closed mesh. */
function meshMassProps(mesh: Mesh): { volume: number, c: V3, zMin: number, zMax: number } {
  const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const ox = vp[0] ?? 0, oy = vp[1] ?? 0, oz = vp[2] ?? 0;
  let vol = 0, cx = 0, cy = 0, cz = 0, zMin = Infinity, zMax = -Infinity;
  for (let i = 0; i < vp.length; i += np) {
    if (vp[i + 2] < zMin) zMin = vp[i + 2];
    if (vp[i + 2] > zMax) zMax = vp[i + 2];
  }
  for (let t = 0; t < tv.length; t += 3) {
    const a: V3 = [vp[np * tv[t]] - ox, vp[np * tv[t] + 1] - oy, vp[np * tv[t] + 2] - oz];
    const b: V3 = [vp[np * tv[t + 1]] - ox, vp[np * tv[t + 1] + 1] - oy, vp[np * tv[t + 1] + 2] - oz];
    const c: V3 = [vp[np * tv[t + 2]] - ox, vp[np * tv[t + 2] + 1] - oy, vp[np * tv[t + 2] + 2] - oz];
    const v = dot(a, cross(b, c)) / 6;
    vol += v;
    cx += v * (a[0] + b[0] + c[0]) / 4;
    cy += v * (a[1] + b[1] + c[1]) / 4;
    cz += v * (a[2] + b[2] + c[2]) / 4;
  }
  const c: V3 = Math.abs(vol) > 1e-15 ? [ox + cx / vol, oy + cy / vol, oz + cz / vol] : [ox, oy, oz];
  return {volume: vol, c, zMin, zMax};
}

/**
 * Max penetration of a gouge region: the largest distance from samples on its
 * boundary (vertices, then triangle centroids) to the part surface, plus the cutter shrink `tol`.
 */
function gougeDepth(mesh: Mesh, bvh: TriangleBVH, tol: number): number {
  const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const pts: V3[] = [];
  for (let i = 0; i < vp.length; i += np) pts.push([vp[i], vp[i + 1], vp[i + 2]]);
  for (let t = 0; t < tv.length; t += 3) {
    const a = np * tv[t], b = np * tv[t + 1], c = np * tv[t + 2];
    pts.push(
      [(vp[a] + vp[b] + vp[c]) / 3, (vp[a + 1] + vp[b + 1] + vp[c + 1]) / 3, (vp[a + 2] + vp[b + 2] + vp[c + 2]) / 3],
      [(vp[a] + vp[b]) / 2, (vp[a + 1] + vp[b + 1]) / 2, (vp[a + 2] + vp[b + 2]) / 2],
      [(vp[b] + vp[c]) / 2, (vp[b + 1] + vp[c + 1]) / 2, (vp[b + 2] + vp[c + 2]) / 2],
      [(vp[c] + vp[a]) / 2, (vp[c + 1] + vp[a + 1]) / 2, (vp[c + 2] + vp[a + 2]) / 2],
    );
  }
  let sample = pts;
  if (pts.length > GOUGE_DEPTH_POINTS) {
    const step = pts.length / GOUGE_DEPTH_POINTS;
    sample = Array.from({length: GOUGE_DEPTH_POINTS}, (_, i) => pts[Math.floor(i * step)]);
  }
  let best = 0;
  for (const p of sample) {
    const d = bvh.distance(p);
    if (isFinite(d) && d > best) best = d;
  }
  return best + tol;
}

/** The request's gouge report from per-operation results in plan order. */
export function mergeGougeReports(reports: readonly NativeOpGougeReport[], seconds: number): CamGougeReport {
  const locations: CamGougeLocation[] = [];
  let total = 0;
  let anyHolderCollision = false;
  const byOp = reports.map(r => {
    locations.push(...r.locations);
    total += r.volume || 0;
    if (r.holderCollision) anyHolderCollision = true;
    const entry = {
      id: r.id, name: r.name, volumeMm3: round(r.volume || 0, 4), maxDepthMm: r.maxDepthMm ?? 0,
      toleranceMm: r.toleranceMm ?? GOUGE_TOL,
      ...(r.holderCollision ? {
        holderCollision: true,
        ...(r.holderVolumeMm3 != undefined ? {holderVolumeMm3: r.holderVolumeMm3} : {}),
        ...(r.holderMaxDepthMm != undefined ? {holderMaxDepthMm: r.holderMaxDepthMm} : {}),
      } : {}),
    };
    return r.context ? {...entry, context: true} : entry;
  });
  locations.sort((a, b) => b.volumeMm3 - a.volumeMm3);
  return {
    checked: true,
    toleranceMm: GOUGE_TOL,
    ok: total <= 1e-3,
    volumeMm3: round(total, 4),
    maxDepthMm: round(Math.max(0, ...byOp.map(o => o.maxDepthMm)), 3),
    ...(anyHolderCollision ? {holderCollision: true} : {}),
    locationCount: locations.length,
    locations: locations.slice(0, GOUGE_MAX_LOCATIONS),
    operations: byOp,
    seconds: round(seconds, 2),
  };
}

/** Fuses gouge pieces of one source (cutter or holder) into regions, largest volume first. */
function fuseRegions(
  wasm: ManifoldToplevel,
  pieces: Manifold[],
  vop: NativeVerifyOp,
  name: string,
  part: GougePart,
  tol: number,
  holder: boolean,
): { volume: number, maxDepth: number, locations: CamGougeLocation[] } {
  const regions: Array<{ volume: number, c: V3, zMin: number, zMax: number, mesh: Mesh }> = [];
  if (pieces.length) {
    const fused = pieces.length == 1 ? pieces[0] : wasm.Manifold.union(pieces);
    let comps: Manifold[] = [];
    try {
      comps = fused.decompose();
      for (const comp of comps) {
        const mesh = comp.getMesh();
        const props = meshMassProps(mesh);
        if (props.volume > GOUGE_MIN_VOLUME) regions.push({...props, mesh});
      }
    } finally {
      for (const c of comps) c.delete();
      if (fused !== pieces[0]) fused.delete();
    }
  }
  regions.sort((a, b) => b.volume - a.volume);
  let volume = 0, maxDepth = 0;
  const locations: CamGougeLocation[] = regions.map((g, i) => {
    volume += g.volume;
    let depth: number | undefined;
    if (i < GOUGE_DEPTH_SOLIDS) {
      depth = gougeDepth(g.mesh, part.bvh, tol);
      maxDepth = Math.max(maxDepth, depth);
    }
    return {
      opId: vop.op.id,
      opName: name,
      xMm: round(g.c[0], 3), yMm: round(g.c[1], 3), zMm: round(g.c[2], 3),
      zMinMm: round(g.zMin, 3),
      zMaxMm: round(g.zMax, 3),
      volumeMm3: round(g.volume, 4),
      ...(depth != undefined ? {depthMm: round(depth, 3)} : {}),
      ...(holder ? {holder: true} : {}),
    };
  });
  return {volume, maxDepth, locations};
}

/** Fuses an op's cutter and tool-holder gouge pieces into regions and builds its report (largest region first). */
function opReport(
  wasm: ManifoldToplevel,
  vop: NativeVerifyOp,
  toolPieces: Manifold[],
  holderPieces: Manifold[],
  part: GougePart,
  tol: number,
  t0: number,
): NativeOpGougeReport {
  const name = String(vop.op.name || `Op ${vop.op.id}`);
  const toolRes = fuseRegions(wasm, toolPieces, vop, name, part, tol, false);
  const holderRes = fuseRegions(wasm, holderPieces, vop, name, part, tol, true);
  const volume = toolRes.volume + holderRes.volume;
  const maxDepth = Math.max(toolRes.maxDepth, holderRes.maxDepth);
  const locations = [...toolRes.locations, ...holderRes.locations].sort((a, b) => b.volumeMm3 - a.volumeMm3);
  const hasHolderHit = holderRes.volume > GOUGE_MIN_VOLUME;
  return {
    id: vop.op.id,
    name,
    volume,
    volumeMm3: round(volume, 4),
    maxDepthMm: round(maxDepth, 3),
    toleranceMm: tol,
    locations,
    ...(hasHolderHit ? {
      holderCollision: true,
      holderVolumeMm3: round(holderRes.volume, 4),
      holderMaxDepthMm: round(holderRes.maxDepth, 3),
    } : {}),
    seconds: round((Date.now() - t0) / 1000, 2),
    ...(vop.contextOnly ? {context: true} : {}),
  };
}

// ------------------------------------------------------------------ Entry point

/**
 * Native gouge check of the given operations in plan order ([R124], [R262]): per-op gouge volume,
 * depth and locations (including tool holder collisions), the merged report and every op's swept
 * bands for the leftover check. Stops after `budgetSeconds` (default 90 s) with `checked: false`;
 * other failures also return `{checked: false, error}`.
 */
export const gougeCheckNativeOps: NativeGougeCheck = async (ops, setup, model, options) => {
  const t0 = Date.now();
  const budget = options?.budgetSeconds ?? GOUGE_TIME_BUDGET;
  const bands = new Map<number, SweptBand[]>();
  const operations: NativeOpGougeReport[] = [];
  let part: GougePart | null = null;
  const live: Manifold[] = [];
  try {
    const wasm = await loadManifold();
    const bb = partWorkBounds(model, setup);
    part = buildGougePart(wasm, ops, model, setup, bb);
    const gp = part;
    const deadline = t0 + budget * 1000;
    const ctx = {
      ...makeSweepContext(wasm, model, setup, bb),
      checkBudget: () => {
        if (Date.now() > deadline) throw new GougeBudgetExceeded();
      },
      yieldNow: makeYielder(),
    };
    for (const vop of ops) {
      const tOp = Date.now();
      const tol = opTolerance(vop.op);
      const toolPieces: Manifold[] = [];
      const holderPieces: Manifold[] = [];
      try {
        const opBands = await sweepOpBands(vop, ctx, (slice: SweepSlice) => {
          if (slice.z0 >= bb.zMax) return;
          if (!gp.mayHit(slice.region, slice.z0, slice.z1)) return;
          const common = gp.intersect(slice.region, slice.z0, slice.z1);
          if (common) {
            if (slice.kind == 'holder') holderPieces.push(common);
            else toolPieces.push(common);
            live.push(common);
          }
        });
        bands.set(vop.op.id, opBands);
        operations.push(opReport(wasm, vop, toolPieces, holderPieces, gp, tol, tOp));
      } finally {
        for (const p of [...toolPieces, ...holderPieces]) {
          p.delete();
          live.splice(live.indexOf(p), 1);
        }
      }
    }
    const outcome: NativeGougeOutcome = {
      report: mergeGougeReports(operations, (Date.now() - t0) / 1000),
      operations,
      bands,
    };
    return outcome;
  } catch (e) {
    const error = e instanceof GougeBudgetExceeded
      ? `Gouge check stopped after ${budget.toFixed(0)} s (toolpath too complex).`
      : (e instanceof Error && e.message) || String(e) || 'Gouge check failed.';
    return {report: {checked: false, error}, operations, bands};
  } finally {
    for (const m of live) m.delete();
    part?.delete();
  }
};
