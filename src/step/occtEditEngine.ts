import type {OcctMesh, OcctResult} from './stepModel';

/**
 * Model edits applied with full OpenCascade ([R251], [D17]): `replicad-opencascadejs` (the
 * OpenCascade 8 WASM build of replicad), given as the initialised module `oc`. Pure apart from `oc`,
 * so it runs in the edit worker, on the main thread and in the Jest tests alike.
 *
 * Each edit sweeps the volume between a face and its edited position and adds it to (fuse) or
 * removes it from (cut) the face's solid: a planar face moves along its outward normal; a full
 * cylinder gets a new radius over its axial extent. OpenCascade's boolean history keeps track of
 * every original face, so the edited model is tessellated face by face in the original order and
 * every face keeps its 1-based ID (pieces of one face are merged into its triangle range). An edit
 * whose result would add or remove a face, change the volume by more than the swept volume or not be
 * one valid solid is refused.
 */

type Vec3 = [number, number, number];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Oc = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Shape = any;

/** One edit as the engine applies it (normal and hole/boss come from the loaded mesh, [R251]). */
export type EngineEdit =
    | { kind: 'move', faceId: number, offsetMm: number, /** Outward unit normal of the face. */ normal: Vec3 }
    | { kind: 'diameter', faceId: number, /** All 1-based face IDs forming this cylinder (single or split). */ faceIds?: number[], diameterMm: number, /** Concave cylinder (hole), else boss. */ hole: boolean };

/** What the base mesh looked like, so the edited one keeps its parts, names, colours and IDs. */
export interface EngineMeshLayout {
  name?: string
  color?: number[] | null
  faces: Array<{ color?: number[] | null, area: number }>
}

export interface EngineResult {
  result: OcctResult
  /** Edits that could not be applied (index into the edit list) with the reason. */
  failures: Array<{ index: number, reason: string }>
  /** The volume of every edited solid after the edits (mm³), for checks. */
  volumeMm3: number
}

/**
 * The engine as one self-contained function (no outer references), so the edit worker can be built
 * from its source text ([R251]).
 */
export function createEditEngine() {
  /** Tessellation as occt-import-js does by default: 0.1 % of the mean bounding-box size, 0.5 rad. */
  const LINEAR_DEFLECTION_RATIO = 0.001;
  const ANGULAR_DEFLECTION = 0.5;
  /** Faces are on the same plane/cylinder within this distance (mm) and angle (cosine). */
  const COINCIDENT_TOL = 1e-4;
  const PARALLEL_COS = 1 - 1e-7;
  /** The volume may differ from the swept volume by this much (relative, plus 1e-3 mm³). */
  const VOLUME_TOL = 0.005;

  class EditError extends Error {
  }

  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
  const cross = (a: Vec3, b: Vec3): Vec3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
  const wrap2Pi = (a: number) => {
    const m = a % (2 * Math.PI);
    return m < 0 ? m + 2 * Math.PI : m;
  };

  function xyz(p: Shape): Vec3 {
    return [p.X(), p.Y(), p.Z()];
  }

  /** Calls `fn` for every sub-shape of `shape` of `type` (explorer order). */
  function explore(oc: Oc, shape: Shape, type: string, fn: (s: Shape) => void) {
    const ex = new oc.TopExp_Explorer(shape, oc.TopAbs_ShapeEnum[type], oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
    for (; ex.More(); ex.Next()) fn(ex.Current());
    ex.delete();
  }

  function listShapes(oc: Oc, shape: Shape, type: string): Shape[] {
    const out: Shape[] = [];
    explore(oc, shape, type, s => out.push(s));
    return out;
  }

  /** The shapes of an NCollection_List_TopoDS_Shape. */
  function listItems(list: Shape): Shape[] {
    const out: Shape[] = [];
    while (!list.IsEmpty()) {
      out.push(list.First());
      list.RemoveFirst();
    }
    list.delete();
    return out;
  }

  function faceArea(oc: Oc, face: Shape): number {
    const props = new oc.GProp_GProps();
    oc.BRepGProp.SurfaceProperties(face, props, false, false);
    const a = props.Mass();
    props.delete();
    return a;
  }

  function volume(oc: Oc, shape: Shape): number {
    const props = new oc.GProp_GProps();
    oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
    const v = props.Mass();
    props.delete();
    return v;
  }

  /** A face's underlying surface, for coincidence tests. */
  type SurfaceInfo =
      | { type: 'plane', point: Vec3, normal: Vec3 }
      | {
        type: 'cylinder', point: Vec3, axis: Vec3, xDir: Vec3, yDir: Vec3, radius: number,
        uMin: number, uMax: number, uSpan: number, vMin: number, vMax: number
      }
      | { type: 'other' };

  function surfaceInfo(oc: Oc, face: Shape): SurfaceInfo {
    const ad = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
    try {
      const t = ad.GetType();
      if (t == oc.GeomAbs_SurfaceType.GeomAbs_Plane) {
        const ax = ad.Plane().Axis();
        return {type: 'plane', point: xyz(ax.Location()), normal: xyz(ax.Direction())};
      }
      if (t == oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) {
        const c = ad.Cylinder();
        const ax = c.Axis();
        const pos = c.Position();
        return {
          type: 'cylinder', point: xyz(ax.Location()), axis: xyz(ax.Direction()),
          xDir: xyz(pos.XDirection()), yDir: xyz(pos.YDirection()), radius: c.Radius(),
          uMin: ad.FirstUParameter(), uMax: ad.LastUParameter(), uSpan: ad.LastUParameter() - ad.FirstUParameter(),
          vMin: ad.FirstVParameter(), vMax: ad.LastVParameter(),
        };
      }
      return {type: 'other'};
    } finally {
      ad.delete();
    }
  }

  function coincident(a: SurfaceInfo, b: SurfaceInfo): boolean {
    if (a.type == 'plane' && b.type == 'plane') {
      return Math.abs(dot(a.normal, b.normal)) > PARALLEL_COS && Math.abs(dot(sub(b.point, a.point), a.normal)) < COINCIDENT_TOL;
    }
    if (a.type == 'cylinder' && b.type == 'cylinder') {
      if (Math.abs(dot(a.axis, b.axis)) < PARALLEL_COS || Math.abs(a.radius - b.radius) > COINCIDENT_TOL) return false;
      const d = sub(b.point, a.point);
      const along = dot(d, a.axis);
      return len([d[0] - a.axis[0] * along, d[1] - a.axis[1] * along, d[2] - a.axis[2] * along]) < COINCIDENT_TOL;
    }
    return false;
  }

  /** Faces with a lookup by shape identity (hash buckets + IsSame). */
  class FaceSet {
    private readonly buckets = new Map<number, Shape[]>();

    constructor(private readonly oc: Oc, faces: Shape[] = []) {
      for (const f of faces) this.add(f);
    }

    private key(f: Shape): number {
      return this.oc.ReplicadShapeHasher.HashCode(f, 0x7fffffff);
    }

    add(f: Shape) {
      const k = this.key(f);
      const b = this.buckets.get(k);
      if (b) b.push(f);
      else this.buckets.set(k, [f]);
    }

    find(f: Shape): Shape | undefined {
      return this.buckets.get(this.key(f))?.find(g => g.IsSame(f));
    }

    has(f: Shape): boolean {
      return this.find(f) != undefined;
    }
  }

  /** The faces of one solid of the model, each tagged with the original 1-based face ID it belongs to. */
  interface SolidState {
    shape: Shape
    pieces: Array<{ face: Shape, id: number }>
    edited: boolean
  }

  function makeVec(oc: Oc, v: Vec3) {
    return new oc.gp_Vec(v[0], v[1], v[2]);
  }

  /** Whether two faces share an edge. */
  function shareEdge(oc: Oc, a: Shape, b: Shape): boolean {
    const ea = listShapes(oc, a, 'TopAbs_EDGE');
    const set = new FaceSet(oc, ea);
    return listShapes(oc, b, 'TopAbs_EDGE').some(e => set.has(e));
  }

  /** Edges shared by two faces. */
  function sharedEdges(oc: Oc, a: Shape, b: Shape): Shape[] {
    const set = new FaceSet(oc, listShapes(oc, a, 'TopAbs_EDGE'));
    return listShapes(oc, b, 'TopAbs_EDGE').filter(e => set.has(e));
  }

  function edgeMidPoint(oc: Oc, edge: Shape): Vec3 {
    const c = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    try {
      const p = c.Value((c.FirstParameter() + c.LastParameter()) / 2);
      const v = xyz(p);
      p.delete();
      return v;
    } finally {
      c.delete();
    }
  }

  function edgeVRange(oc: Oc, edge: Shape, origin: Vec3, axis: Vec3): [number, number] {
    const c = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    try {
      const f = c.FirstParameter(), l = c.LastParameter();
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k <= 8; k++) {
        const p = c.Value(f + (l - f) * k / 8);
        const v = dot(sub(xyz(p), origin), axis);
        p.delete();
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      return [lo, hi];
    } finally {
      c.delete();
    }
  }

  /** Checks whether the union of angular intervals `[a0, a1]` covers the full `[0, 2π]` circle. */
  function coversFullCircle(sectors: Array<{ a0: number, a1: number }>): boolean {
    const segs: Array<[number, number]> = [];
    for (const s of sectors) {
      if (s.a1 - s.a0 >= 2 * Math.PI - 1e-4) return true;
      const a0 = wrap2Pi(s.a0);
      const a1 = a0 + (s.a1 - s.a0);
      if (a1 <= 2 * Math.PI) {
        segs.push([a0, a1]);
      } else {
        segs.push([a0, 2 * Math.PI], [0, a1 - 2 * Math.PI]);
      }
    }
    if (!segs.length) return false;
    segs.sort((x, y) => x[0] - y[0]);
    let covered = 0;
    let curLo = segs[0][0], curHi = segs[0][1];
    for (let i = 1; i < segs.length; i++) {
      if (segs[i][0] <= curHi + 1e-3) {
        curHi = Math.max(curHi, segs[i][1]);
      } else {
        covered += curHi - curLo;
        curLo = segs[i][0];
        curHi = segs[i][1];
      }
    }
    covered += curHi - curLo;
    return covered >= 2 * Math.PI - 1e-2;
  }

  /** Half-space on the `keepPnt` side of `face`'s extended underlying surface. */
  function makeHalfSpaceFromFace(oc: Oc, face: Shape, keepPnt: Vec3, extent: number): Shape {
    const tf = oc.TopoDS.Face(face);
    const ad = new oc.BRepAdaptor_Surface(tf, true);
    let maker: Shape | undefined;
    let hsMaker: Shape | undefined;
    let pnt: Shape | undefined;
    try {
      const t = ad.GetType();
      if (t == oc.GeomAbs_SurfaceType.GeomAbs_Plane) {
        const pln = ad.Plane();
        const loc = xyz(pln.Location());
        const xd = xyz(pln.Position().XDirection());
        const yd = xyz(pln.Position().YDirection());
        const d = sub(keepPnt, loc);
        const u0 = dot(d, xd), v0 = dot(d, yd);
        maker = new oc.BRepBuilderAPI_MakeFace(pln, u0 - extent, u0 + extent, v0 - extent, v0 + extent);
      } else {
        const surf = oc.BRep_Tool.Surface(tf);
        let u1 = ad.FirstUParameter(), u2 = ad.LastUParameter();
        let v1 = ad.FirstVParameter(), v2 = ad.LastVParameter();
        if (t == oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) {
          const uPad = Math.min(Math.PI * 0.45, Math.max(0.5, (u2 - u1) * 0.5));
          const span = Math.min(2 * Math.PI - 1e-4, (u2 - u1) + 2 * uPad);
          const uMid = (u1 + u2) / 2;
          u1 = uMid - span / 2;
          u2 = uMid + span / 2;
          v1 -= extent;
          v2 += extent;
        } else if (t == oc.GeomAbs_SurfaceType.GeomAbs_Sphere) {
          const uMid = (u1 + u2) / 2;
          const span = Math.min(2 * Math.PI - 1e-4, (u2 - u1) + 1.0);
          u1 = uMid - span / 2;
          u2 = uMid + span / 2;
          v1 = Math.max(-Math.PI / 2 + 1e-4, v1 - 0.5);
          v2 = Math.min(Math.PI / 2 - 1e-4, v2 + 0.5);
        } else if (t == oc.GeomAbs_SurfaceType.GeomAbs_Torus) {
          const uMid = (u1 + u2) / 2, vMid = (v1 + v2) / 2;
          const uSpan = Math.min(2 * Math.PI - 1e-4, (u2 - u1) + 1.0);
          const vSpan = Math.min(2 * Math.PI - 1e-4, (v2 - v1) + 1.0);
          u1 = uMid - uSpan / 2; u2 = uMid + uSpan / 2;
          v1 = vMid - vSpan / 2; v2 = vMid + vSpan / 2;
        } else if (t == oc.GeomAbs_SurfaceType.GeomAbs_Cone) {
          const uMid = (u1 + u2) / 2;
          const span = Math.min(2 * Math.PI - 1e-4, (u2 - u1) + 1.0);
          u1 = uMid - span / 2; u2 = uMid + span / 2;
          const cone = ad.Cone();
          const semi = cone.SemiAngle();
          const vApex = Math.abs(Math.sin(semi)) > 1e-6 ? -cone.RefRadius() / Math.sin(semi) : NaN;
          v1 -= extent; v2 += extent;
          if (isFinite(vApex)) {
            if (ad.FirstVParameter() >= vApex) v1 = Math.max(v1, vApex + 1e-3);
            else v2 = Math.min(v2, vApex - 1e-3);
          }
        } else {
          throw new EditError('the cylinder ends on a face that cannot be extended');
        }
        maker = new oc.BRepBuilderAPI_MakeFace(surf, u1, u2, v1, v2, 1e-6);
      }
      if (!maker.IsDone()) throw new EditError('could not extend the neighbouring face');
      pnt = new oc.gp_Pnt(keepPnt[0], keepPnt[1], keepPnt[2]);
      hsMaker = new oc.BRepPrimAPI_MakeHalfSpace(maker.Face(), pnt);
      const hs = hsMaker.Solid();
      if (!hs || hs.IsNull()) throw new EditError('could not trim the cylinder change to the neighbouring face');
      return hs;
    } finally {
      hsMaker?.delete();
      pnt?.delete();
      maker?.delete();
      ad.delete();
    }
  }

  /** Picks the solid of `shape` closest to `pt` (when trimming against a curved surface leaves multiple pieces). */
  function closestSolid(oc: Oc, shape: Shape, pt: Vec3): Shape {
    const solids = listShapes(oc, shape, 'TopAbs_SOLID');
    if (solids.length == 0) throw new EditError('could not trim the cylinder change to the neighbouring face');
    if (solids.length == 1) return solids[0];
    let best = solids[0], bestDist = Infinity;
    for (const s of solids) {
      const box = new oc.Bnd_Box();
      oc.BRepBndLib.Add(s, box, false);
      const cx = (box.GetXMin() + box.GetXMax()) / 2;
      const cy = (box.GetYMin() + box.GetYMax()) / 2;
      const cz = (box.GetZMin() + box.GetZMax()) / 2;
      box.delete();
      const d = Math.hypot(cx - pt[0], cy - pt[1], cz - pt[2]);
      if (d < bestDist) {
        bestDist = d;
        best = s;
      }
    }
    return best;
  }

  interface CylinderSplitSpec {
    origin: Vec3
    axis: Vec3
    xDir: Vec3
    yDir: Vec3
    radius: number
    sectors: Array<{ id: number, a0: number, a1: number }>
    seamAngles: number[]
  }

  /** The swept volume of an edit and whether it is added (fuse) or removed (cut). */
  function editTool(oc: Oc, edit: EngineEdit, solid: SolidState, targetPieces: Array<{ face: Shape, id: number }>): {
    tools: Shape[]
    fuse: boolean
    newSurface: SurfaceInfo
    sweptVolume: number
    split?: CylinderSplitSpec
  } {
    const targets = targetPieces.map(p => p.face);
    const info = surfaceInfo(oc, targets[0]);
    if (edit.kind == 'move') {
      if (info.type != 'plane') throw new EditError('the face is not planar');
      const n: Vec3 = dot(info.normal, edit.normal) >= 0 ? info.normal : [-info.normal[0], -info.normal[1], -info.normal[2]];
      const d = edit.offsetMm;
      const vec: Vec3 = [n[0] * d, n[1] * d, n[2] * d];
      const tools = targets.map(f => {
        const prism = new oc.BRepPrimAPI_MakePrism(f, makeVec(oc, vec), true, true);
        const s = prism.Shape();
        prism.delete();
        return s;
      });
      const swept = targets.reduce((sum, f) => sum + faceArea(oc, f), 0) * Math.abs(d);
      return {
        tools, fuse: d > 0, sweptVolume: swept,
        newSurface: {type: 'plane', normal: n, point: [info.point[0] + vec[0], info.point[1] + vec[1], info.point[2] + vec[2]]},
      };
    }
    if (info.type != 'cylinder') throw new EditError('the face is not cylindrical');
    const O = info.point, Z = info.axis, X = info.xDir, Y = info.yDir;
    let vMin = Infinity, vMax = -Infinity;
    const sectors: Array<{ id: number, a0: number, a1: number }> = [];
    for (const p of targetPieces) {
      const c = p.face == targets[0] ? info : surfaceInfo(oc, p.face);
      if (c.type != 'cylinder' || !coincident(info, c)) throw new EditError('the face is not one cylinder');
      const shift = dot(sub(c.point, O), Z);
      const sign = dot(c.axis, Z) > 0 ? 1 : -1;
      const a = shift + sign * c.vMin, b = shift + sign * c.vMax;
      vMin = Math.min(vMin, a, b);
      vMax = Math.max(vMax, a, b);
      const dirAt = (u: number) => add(scale(c.xDir, Math.cos(u)), scale(c.yDir, Math.sin(u)));
      const angAt = (u: number) => {
        const d = dirAt(u);
        return Math.atan2(dot(d, Y), dot(d, X));
      };
      const uSign = dot(cross(c.xDir, c.yDir), Z) > 0 ? 1 : -1;
      const a0 = wrap2Pi(uSign > 0 ? angAt(c.uMin) : angAt(c.uMax));
      sectors.push({id: p.id, a0, a1: a0 + c.uSpan});
    }
    if (!coversFullCircle(sectors)) throw new EditError('only a full hole or boss can change its diameter');

    const r0 = info.radius;
    const r1 = edit.diameterMm / 2;
    const h = vMax - vMin;
    if (!(h > 0)) throw new EditError('the cylinder has no height');
    const rIn = Math.min(r0, r1), rOut = Math.max(r0, r1);
    const grow = r1 > r0;
    // material is added when a hole shrinks or a boss grows
    const fuse = edit.hole ? !grow : grow;

    const targetIdSet = new Set(targetPieces.map(p => p.id));
    const seamAngles: number[] = [];
    if (targetIdSet.size > 1) {
      for (const s of sectors) {
        for (const a of [wrap2Pi(s.a0), wrap2Pi(s.a1)]) {
          if (!seamAngles.some(x => Math.min(Math.abs(x - a), 2 * Math.PI - Math.abs(x - a)) < 1e-3)) seamAngles.push(a);
        }
      }
      seamAngles.sort((a, b) => a - b);
    }

    // Non-perpendicular neighbouring faces at the low or high axial end (slanted planes or curved walls).
    const lowEndFaces: Array<{ face: Shape, refEdgePt: Vec3 }> = [];
    const highEndFaces: Array<{ face: Shape, refEdgePt: Vec3 }> = [];
    const seenNb = new FaceSet(oc);
    let maxEndCylRadius = Infinity;
    for (const q of solid.pieces) {
      if (targetIdSet.has(q.id) || seenNb.has(q.face)) continue;
      const shared: Shape[] = [];
      for (const tp of targetPieces) shared.push(...sharedEdges(oc, tp.face, q.face));
      if (!shared.length) continue;
      seenNb.add(q.face);
      const qInfo = surfaceInfo(oc, q.face);
      if (qInfo.type == 'plane' && Math.abs(dot(qInfo.normal, Z)) > PARALLEL_COS) continue;
      let eLo = Infinity, eHi = -Infinity;
      for (const e of shared) {
        const [a, b] = edgeVRange(oc, e, O, Z);
        eLo = Math.min(eLo, a);
        eHi = Math.max(eHi, b);
      }
      // A face spanning the full height of the cylinder is a side wall, not an end cap.
      if (eLo <= vMin + 1e-2 && eHi >= vMax - 1e-2) continue;
      if (qInfo.type == 'cylinder') maxEndCylRadius = Math.min(maxEndCylRadius, qInfo.radius);
      const refEdgePt = edgeMidPoint(oc, shared[0]);
      if ((eLo + eHi) / 2 < (vMin + vMax) / 2) lowEndFaces.push({face: q.face, refEdgePt});
      else highEndFaces.push({face: q.face, refEdgePt});
    }

    const basePad = Math.max(Math.abs(r1 - r0) * 4, h * 0.5, 5);
    const pad = isFinite(maxEndCylRadius)
        ? Math.max(Math.abs(r1 - r0) * 4, Math.min(basePad, maxEndCylRadius * 0.85))
        : basePad;
    const extLow = lowEndFaces.length ? pad : 0;
    const extHigh = highEndFaces.length ? pad : 0;
    const vStart = vMin - extLow;
    const vEnd = vMax + extHigh;
    const base = add(O, scale(Z, vStart));
    // Align MakeCylinder's built-in seam edge with an original seam angle when split.
    const seam0 = seamAngles.length ? seamAngles[0] : 0;
    const axX = add(scale(X, Math.cos(seam0)), scale(Y, Math.sin(seam0)));
    const ax2 = new oc.gp_Ax2(
        new oc.gp_Pnt(base[0], base[1], base[2]),
        new oc.gp_Dir(Z[0], Z[1], Z[2]),
        new oc.gp_Dir(axX[0], axX[1], axX[2]),
    );
    const outerMaker = new oc.BRepPrimAPI_MakeCylinder(ax2, rOut, vEnd - vStart);
    const innerMaker = new oc.BRepPrimAPI_MakeCylinder(ax2, rIn, vEnd - vStart);
    const tube = new oc.BRepAlgoAPI_Cut(outerMaker.Shape(), innerMaker.Shape(), new oc.Message_ProgressRange());
    outerMaker.delete();
    innerMaker.delete();
    ax2.delete();
    if (tube.HasErrors()) {
      tube.delete();
      throw new EditError('could not build the cylinder change');
    }
    let tool = tube.Shape();
    tube.delete();

    let sweptVolume: number;
    if (lowEndFaces.length || highEndFaces.length) {
      const extent = Math.max(rOut * 6, (vEnd - vStart) * 3, 50);
      const step = Math.min(0.1, h * 0.2);
      const trimEnd = (end: { face: Shape, refEdgePt: Vec3 }, dirSign: 1 | -1) => {
        const keepPnt = add(end.refEdgePt, scale(Z, dirSign * step));
        const hs = makeHalfSpaceFromFace(oc, end.face, keepPnt, extent);
        const common = new oc.BRepAlgoAPI_Common(tool, hs, new oc.Message_ProgressRange());
        if (common.HasErrors()) {
          common.delete();
          throw new EditError('could not trim the cylinder change to the neighbouring face');
        }
        tool = closestSolid(oc, common.Shape(), keepPnt);
        common.delete();
      };
      for (const end of lowEndFaces) trimEnd(end, 1);
      for (const end of highEndFaces) trimEnd(end, -1);
      sweptVolume = volume(oc, tool);
      if (!(sweptVolume > 1e-9)) throw new EditError('could not trim the cylinder change to the neighbouring face');
    } else {
      sweptVolume = Math.PI * (rOut * rOut - rIn * rIn) * h;
    }

    return {
      tools: [tool],
      fuse,
      sweptVolume,
      newSurface: {...info, radius: r1},
      ...(seamAngles.length ? {split: {origin: O, axis: Z, xDir: X, yDir: Y, radius: r1, sectors, seamAngles}} : {}),
    };
  }

  /** Applies one boolean step of an edit to a solid and re-tags its faces ([R251]). */
  function booleanStep(oc: Oc, solid: SolidState, tool: Shape, fuse: boolean, targetIds: number[],
                       newSurface: SurfaceInfo): { solid: SolidState, newTargetFaces: Shape[] } {
    const canonicalId = targetIds[0];
    const targetIdSet = new Set(targetIds);
    const progress = new oc.Message_ProgressRange();
    const op = fuse ? new oc.BRepAlgoAPI_Fuse(solid.shape, tool, progress) : new oc.BRepAlgoAPI_Cut(solid.shape, tool, progress);
    try {
      if (op.HasErrors()) throw new EditError('OpenCascade could not compute the edit');
      const result = op.Shape();
      const solids = listShapes(oc, result, 'TopAbs_SOLID');
      if (solids.length != 1) throw new EditError(solids.length == 0 ? 'the edit removes the solid' : 'the edit splits the solid');
      const resultFaces = listShapes(oc, result, 'TopAbs_FACE');
      const inResult = new FaceSet(oc, resultFaces);
      const tagged: Array<{ face: Shape, id: number }> = [];
      const taggedSet = new FaceSet(oc);
      const idOf = new Map<Shape, number>();
      const tag = (face: Shape, id: number) => {
        const known = taggedSet.find(face);
        if (known) {
          if (idOf.get(known) != id) throw new EditError('the edit merges two faces');
          return;
        }
        taggedSet.add(face);
        idOf.set(face, id);
        tagged.push({face, id});
      };
      const images = (f: Shape): Shape[] => {
        // the result's own instance of each face (its orientation is the one that counts)
        const mods = listItems(op.Modified(f)).map(m => inResult.find(m)).filter(m => m != undefined);
        if (mods.length) return mods;
        return !op.IsDeleted(f) && inResult.has(f) ? [inResult.find(f)] : [];
      };
      // the solid's faces keep their IDs; the target's old faces must be gone
      for (const p of solid.pieces) {
        const imgs = images(p.face);
        if (targetIdSet.has(p.id) && imgs.length) {
          // a face of the target split off but still in place: the sweep did not replace it
          const stillThere = imgs.some(m => coincident(surfaceInfo(oc, m), surfaceInfo(oc, p.face)) && !coincident(surfaceInfo(oc, m), newSurface));
          if (stillThere) throw new EditError('the face could not be moved as a whole');
        }
        for (const m of imgs) tag(m, p.id);
      }
      // faces of the swept volume: the edited face, or extensions of the faces around it
      const owners = () => tagged.map(t => ({...t, info: surfaceInfo(oc, t.face)}));
      let ownerList: ReturnType<typeof owners> | undefined;
      const newTargetFaces: Shape[] = [];
      for (const tf of listShapes(oc, tool, 'TopAbs_FACE')) {
        for (const m of images(tf)) {
          if (taggedSet.has(m)) continue;
          const info = surfaceInfo(oc, m);
          if (coincident(info, newSurface)) {
            tag(m, canonicalId);
            newTargetFaces.push(m);
            continue;
          }
          ownerList ??= owners();
          const cands = ownerList.filter(o => !targetIdSet.has(o.id) && coincident(o.info, info) && shareEdge(oc, o.face, m));
          const ids = [...new Set(cands.map(c => c.id))];
          if (ids.length != 1) {
            throw new EditError(ids.length == 0
                ? 'the edit would add a face (the faces around it are not perpendicular to it)'
                : 'the edit would merge faces');
          }
          tag(m, ids[0]);
        }
      }
      // every face of the result belongs to exactly one original face, and none is lost
      for (const f of resultFaces) {
        if (!taggedSet.has(f)) throw new EditError('the edit would add a face');
      }
      const before = new Set(solid.pieces.map(p => p.id));
      const after = new Set(tagged.map(t => t.id));
      for (const id of before) {
        if (targetIdSet.has(id) && targetIds.length > 1) continue; // split step below restores all sibling IDs
        if (!after.has(id)) throw new EditError(`the edit would remove face #${id}`);
      }
      if (!after.has(canonicalId)) throw new EditError('the edited face is not in the result');
      return {solid: {shape: result, pieces: tagged, edited: true}, newTargetFaces};
    } finally {
      op.delete();
    }
  }

  /**
   * Splits the new 360° cylindrical face back along the original split cylinder's seam angles so
   * every sibling face ID and axial seam edge is preserved ([R251]).
   */
  function splitCylinderFaces(oc: Oc, solid: SolidState, newTargetFaces: Shape[], canonicalId: number,
                              targetIds: number[], newSurface: SurfaceInfo, spec: CylinderSplitSpec): SolidState {
    const {origin: O, axis: Z, xDir: X, yDir: Y, radius: r1, sectors, seamAngles} = spec;
    let nvMin = Infinity, nvMax = -Infinity;
    for (const cf of newTargetFaces) {
      const c = surfaceInfo(oc, cf);
      if (c.type != 'cylinder') continue;
      const shift = dot(sub(c.point, O), Z);
      const sign = dot(c.axis, Z) > 0 ? 1 : -1;
      nvMin = Math.min(nvMin, shift + sign * c.vMin, shift + sign * c.vMax);
      nvMax = Math.max(nvMax, shift + sign * c.vMin, shift + sign * c.vMax);
    }
    if (!isFinite(nvMin) || !isFinite(nvMax)) throw new EditError('could not split the edited cylinder');
    const splitter = new oc.BRepAlgoAPI_Splitter();
    const sArgs = new oc.NCollection_List_TopoDS_Shape();
    const sTools = new oc.NCollection_List_TopoDS_Shape();
    try {
      sArgs.Append(solid.shape);
      for (const a of seamAngles) {
        const rad = add(scale(X, r1 * Math.cos(a)), scale(Y, r1 * Math.sin(a)));
        const p1 = add(add(O, rad), scale(Z, nvMin - 1e-2));
        const p2 = add(add(O, rad), scale(Z, nvMax + 1e-2));
        const gp1 = new oc.gp_Pnt(p1[0], p1[1], p1[2]);
        const gp2 = new oc.gp_Pnt(p2[0], p2[1], p2[2]);
        const edgeMaker = new oc.BRepBuilderAPI_MakeEdge(gp1, gp2);
        sTools.Append(edgeMaker.Edge());
        edgeMaker.delete();
        gp1.delete();
        gp2.delete();
      }
      splitter.SetArguments(sArgs);
      splitter.SetTools(sTools);
      splitter.Build(new oc.Message_ProgressRange());
      if (splitter.HasErrors()) throw new EditError('could not preserve the split cylinder faces');
      const result = splitter.Shape();
      const sFaces = listShapes(oc, result, 'TopAbs_FACE');
      const inSplit = new FaceSet(oc, sFaces);
      const sImages = (f: Shape): Shape[] => {
        const mods = listItems(splitter.Modified(f)).map(m => inSplit.find(m)).filter(m => m != undefined);
        if (mods.length) return mods;
        return !splitter.IsDeleted(f) && inSplit.has(f) ? [inSplit.find(f)] : [];
      };
      const nextPieces: Array<{ face: Shape, id: number }> = [];
      const seen = new FaceSet(oc);
      for (const p of solid.pieces) {
        for (const m of sImages(p.face)) {
          if (seen.has(m)) continue;
          seen.add(m);
          if (p.id == canonicalId) {
            const c = surfaceInfo(oc, m);
            if (c.type == 'cylinder' && coincident(c, newSurface)) {
              const uMid = (c.uMin + c.uMax) / 2;
              const dMid = add(scale(c.xDir, Math.cos(uMid)), scale(c.yDir, Math.sin(uMid)));
              const ang = wrap2Pi(Math.atan2(dot(dMid, Y), dot(dMid, X)));
              const sec = sectors.find(s =>
                  (ang >= s.a0 - 1e-3 && ang <= s.a1 + 1e-3)
                  || (ang + 2 * Math.PI >= s.a0 - 1e-3 && ang + 2 * Math.PI <= s.a1 + 1e-3));
              if (!sec) throw new EditError('could not match split cylinder sector');
              nextPieces.push({face: m, id: sec.id});
              continue;
            }
          }
          nextPieces.push({face: m, id: p.id});
        }
      }
      for (const f of sFaces) {
        if (!seen.has(f)) throw new EditError('the edit would add a face');
      }
      const after = new Set(nextPieces.map(p => p.id));
      for (const id of targetIds) {
        if (!after.has(id)) throw new EditError(`the edit would remove face #${id}`);
      }
      return {shape: result, pieces: nextPieces, edited: true};
    } finally {
      sTools.delete();
      sArgs.delete();
      splitter.delete();
    }
  }

  function applyOne(oc: Oc, solid: SolidState, edit: EngineEdit): SolidState {
    const targetIds = edit.kind == 'diameter' && edit.faceIds?.length ? edit.faceIds : [edit.faceId];
    const targetIdSet = new Set(targetIds);
    const targetPieces = solid.pieces.filter(p => targetIdSet.has(p.id));
    if (targetPieces.length == 0) throw new EditError(`face #${edit.faceId} is not in the model`);
    for (const id of targetIds) {
      if (!targetPieces.some(p => p.id == id)) throw new EditError(`face #${id} is not in the model`);
    }
    const {tools, fuse, newSurface, sweptVolume, split} = editTool(oc, edit, solid, targetPieces);
    const v0 = volume(oc, solid.shape);
    let cur = solid;
    let newTargetFaces: Shape[] = [];
    for (const tool of tools) {
      const step = booleanStep(oc, cur, tool, fuse, targetIds, newSurface);
      cur = step.solid;
      newTargetFaces = step.newTargetFaces;
    }
    if (split && targetIds.length > 1) {
      cur = splitCylinderFaces(oc, cur, newTargetFaces, targetIds[0], targetIds, newSurface, split);
    }
    const analyzer = new oc.BRepCheck_Analyzer(cur.shape, true, false, false);
    const valid = analyzer.IsValid();
    analyzer.delete();
    if (!valid) throw new EditError('the edited solid is not valid');
    const dv = volume(oc, cur.shape) - v0;
    const expected = fuse ? sweptVolume : -sweptVolume;
    if (Math.abs(dv - expected) > Math.abs(expected) * VOLUME_TOL + 1e-3) {
      throw new EditError('the edit runs into other parts of the model');
    }
    return cur;
  }

  interface FaceMesh {
    positions: number[]
    normals: number[]
    indices: number[]
  }

  /** Nodes of the earlier pieces of one face: indices by position key, and node neighbours. */
  interface FaceWeld {
    byKey: Map<string, number[]>
    neighbors: Map<number, Set<number>>
  }

  /**
   * Appends the triangles of a meshed face piece to `out`. Nodes on the boundary with earlier pieces
   * of the same face are shared, so no edge appears between them; nodes within one piece stay as
   * OpenCascade gives them (a cylinder's seam keeps its edge, as in occt-import-js). Where an earlier
   * piece has two nodes at one point (its seam), the one next to the same neighbours is shared.
   */
  function meshFace(oc: Oc, face: Shape, out: FaceMesh, weld: FaceWeld) {
    const loc = new oc.TopLoc_Location();
    const tri = oc.BRep_Tool.Triangulation(oc.TopoDS.Face(face), loc, 0);
    if (!tri || tri.IsNull?.()) {
      loc.delete();
      return;
    }
    if (!tri.HasNormals()) oc.BRepLib_ToolTriangulatedShape.ComputeNormals(oc.TopoDS.Face(face), tri);
    const trsf = loc.Transformation();
    const reversed = face.Orientation() == oc.TopAbs_Orientation.TopAbs_REVERSED;
    const nNodes = tri.NbNodes();
    const map = new Int32Array(nNodes + 1).fill(-1);
    const ambiguous = new Map<number, number[]>();
    const added: Array<[string, number]> = [];
    for (let i = 1; i <= nNodes; i++) {
      const p = tri.Node(i);
      const t = trsf.Transforms(p.X(), p.Y(), p.Z());
      p.delete();
      const key = `${Math.round(t.theX * 1e5)},${Math.round(t.theY * 1e5)},${Math.round(t.theZ * 1e5)}`;
      const known = weld.byKey.get(key);
      if (known?.length == 1) {
        map[i] = known[0];
        continue;
      }
      if (known && known.length > 1) {
        ambiguous.set(i, known);
        continue;
      }
      const n = tri.Normal(i);
      // normals turn with the location (rotation only) and the face orientation
      const o = trsf.Transforms(n.X(), n.Y(), n.Z());
      const z = trsf.Transforms(0, 0, 0);
      n.delete();
      const s = reversed ? -1 : 1;
      const idx = out.positions.length / 3;
      out.positions.push(t.theX, t.theY, t.theZ);
      out.normals.push(s * (o.theX - z.theX), s * (o.theY - z.theY), s * (o.theZ - z.theZ));
      added.push([key, idx]);
      map[i] = idx;
    }
    const nTris = tri.NbTriangles();
    const tris = new Int32Array(nTris * 3);
    for (let i = 1; i <= nTris; i++) {
      const t = tri.Triangle(i);
      tris[3 * i - 3] = t.Value(1);
      tris[3 * i - 2] = t.Value(2);
      tris[3 * i - 1] = t.Value(3);
      t.delete();
    }
    if (ambiguous.size) {
      // the candidate that already neighbours the nodes this one neighbours in the piece
      const near = new Map<number, Set<number>>();
      for (let k = 0; k < tris.length; k += 3) {
        for (let a = 0; a < 3; a++) {
          const u = tris[k + a];
          if (!ambiguous.has(u)) continue;
          for (let b = 0; b < 3; b++) {
            const v = tris[k + b];
            if (v != u && map[v] >= 0) (near.get(u) ?? near.set(u, new Set()).get(u)!).add(map[v]);
          }
        }
      }
      for (const [i, cands] of ambiguous) {
        const mine = near.get(i) ?? new Set<number>();
        let best = cands[0], bestScore = -1;
        for (const c of cands) {
          let score = 0;
          for (const nb of weld.neighbors.get(c) ?? []) if (mine.has(nb)) score++;
          if (score > bestScore) {
            best = c;
            bestScore = score;
          }
        }
        map[i] = best;
      }
    }
    for (const [key, idx] of added) {
      const list = weld.byKey.get(key);
      if (list) list.push(idx);
      else weld.byKey.set(key, [idx]);
    }
    const link = (u: number, v: number) => (weld.neighbors.get(u) ?? weld.neighbors.set(u, new Set()).get(u)!).add(v);
    for (let k = 0; k < tris.length; k += 3) {
      const a = map[tris[k]], b = map[tris[k + 1]], c = map[tris[k + 2]];
      if (a == b || b == c || a == c) continue;
      if (reversed) out.indices.push(a, c, b);
      else out.indices.push(a, b, c);
      link(a, b); link(b, a); link(b, c); link(c, b); link(a, c); link(c, a);
    }
    trsf.delete?.();
    loc.delete();
  }

  /** Writes `bytes` to the module's file system and reads it as one shape (millimetres). */
  function readStep(oc: Oc, bytes: Uint8Array): Shape {
    const path = '/touchnc-edit-input.step';
    oc.FS.writeFile(path, bytes);
    try {
      const reader = new oc.STEPControl_Reader();
      const status = reader.ReadFile(path);
      if (status != oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new Error('OpenCascade could not read the STEP file');
      reader.TransferRoots(new oc.Message_ProgressRange());
      const shape = reader.OneShape();
      if (!shape || shape.IsNull()) throw new Error('the STEP file has no shape');
      return shape;
    } finally {
      try {
        oc.FS.unlink(path);
      } catch {
        // already gone
      }
    }
  }

  /**
   * Applies `edits` (in order) to the STEP geometry `bytes` (edit block stripped) and tessellates the
   * result in the layout of the base mesh: same parts, names, colours, face order and IDs ([R251]).
   * An edit that cannot be applied is skipped and reported in `failures`. `linearDeflection` (mm,
   * absolute) tessellates finer than the display default, for the fine CAM model ([R352]).
   */
  function applyEditsWithOcct(oc: Oc, bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[],
                              linearDeflection?: number): EngineResult {
    const root = readStep(oc, bytes);
    const faces = listShapes(oc, root, 'TopAbs_FACE');
    const baseFaces = layout.flatMap(m => m.faces);
    if (faces.length != baseFaces.length) {
      throw new Error(`OpenCascade reads ${faces.length} faces, the model has ${baseFaces.length}`);
    }
    faces.forEach((f, i) => {
      const a = faceArea(oc, f), b = baseFaces[i].area;
      if (Math.abs(a - b) > 0.02 * Math.max(a, b) + 0.05) {
        throw new Error(`face #${i + 1} does not match the loaded model`);
      }
    });

    // the solids, each with its faces tagged by original ID; faces outside solids stay as they are
    const faceIndex = new FaceSet(oc, faces);
    const idOfFace = (f: Shape) => {
      const same = faceIndex.find(f);
      return same ? faces.indexOf(same) + 1 : 0;
    };
    const solids: SolidState[] = listShapes(oc, root, 'TopAbs_SOLID').map(s => ({
      shape: s,
      pieces: listShapes(oc, s, 'TopAbs_FACE').map(f => ({face: f, id: idOfFace(f)})).filter(p => p.id > 0),
      edited: false,
    }));

    const failures: EngineResult['failures'] = [];
    edits.forEach((edit, index) => {
      const si = solids.findIndex(s => s.pieces.some(p => p.id == edit.faceId));
      if (si < 0) {
        failures.push({index, reason: edit.faceId >= 1 && edit.faceId <= faces.length
            ? `face #${edit.faceId} is not part of a solid` : `face #${edit.faceId} is not in the model`});
        return;
      }
      try {
        solids[si] = applyOne(oc, solids[si], edit);
      } catch (e) {
        failures.push({index, reason: e instanceof Error ? e.message : String(e)});
      }
    });

    // tessellate: every solid (edited or not) and the faces outside solids, deflection from the model size
    const box = new oc.Bnd_Box();
    oc.BRepBndLib.Add(root, box, false);
    const mean = ((box.GetXMax() - box.GetXMin()) + (box.GetYMax() - box.GetYMin()) + (box.GetZMax() - box.GetZMin())) / 3;
    box.delete();
    const deflection = linearDeflection != undefined && linearDeflection > 0
      ? linearDeflection
      : Math.max(mean * LINEAR_DEFLECTION_RATIO, 1e-4);
    const piecesById = new Map<number, Shape[]>();
    const meshed: Shape[] = [];
    for (const s of solids) {
      meshed.push(s.shape);
      for (const p of s.pieces) {
        const list = piecesById.get(p.id);
        if (list) list.push(p.face);
        else piecesById.set(p.id, [p.face]);
      }
    }
    faces.forEach((f, i) => {
      if (!piecesById.has(i + 1)) {
        piecesById.set(i + 1, [f]);
        meshed.push(f);
      }
    });
    for (const s of meshed) {
      new oc.BRepMesh_IncrementalMesh(s, deflection, false, ANGULAR_DEFLECTION, false).delete();
    }

    const meshes: OcctMesh[] = [];
    let id = 1;
    for (const part of layout) {
      const out: FaceMesh = {positions: [], normals: [], indices: []};
      const brepFaces: Array<{ first: number, last: number, color?: number[] | null }> = [];
      for (const fl of part.faces) {
        const first = out.indices.length / 3;
        const weld: FaceWeld = {byKey: new Map(), neighbors: new Map()};
        for (const piece of piecesById.get(id) ?? []) meshFace(oc, piece, out, weld);
        const last = out.indices.length / 3 - 1;
        if (last >= first) brepFaces.push({first, last, ...(fl.color ? {color: fl.color} : {})});
        id++;
      }
      meshes.push({
        ...(part.name != undefined ? {name: part.name} : {}),
        ...(part.color ? {color: part.color} : {}),
        brep_faces: brepFaces,
        attributes: {position: {array: new Float32Array(out.positions)}, normal: {array: new Float32Array(out.normals)}},
        index: {array: new Uint32Array(out.indices)},
      });
    }
    const volumeMm3 = solids.filter(s => s.edited).reduce((sum, s) => sum + volume(oc, s.shape), 0);
    return {result: {success: true, meshes}, failures, volumeMm3};
  }

  return {applyEditsWithOcct};
}

/**
 * Applies `edits` (in order) to the STEP geometry `bytes` (edit block stripped) and tessellates the
 * result in the layout of the base mesh ([R251]); see {@link createEditEngine}.
 */
export function applyEditsWithOcct(oc: Oc, bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[],
                                   linearDeflection?: number): EngineResult {
  return createEditEngine().applyEditsWithOcct(oc, bytes, edits, layout, linearDeflection);
}

/** Loads the replicad OpenCascade module from its script text and WASM bytes (worker, main thread, tests). */
export async function instantiateOcct(jsText: string, wasmBinary: ArrayBuffer | Uint8Array): Promise<Oc> {
  const factory = new Function(`${prepareOcctScript(jsText)}\nreturn Module;`)() as (arg: object) => Promise<Oc>;
  return factory({
    instantiateWasm: (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) => {
      void WebAssembly.instantiate(wasmBinary, imports).then(r => done(r.instance));
      return {};
    },
    print: () => undefined,
    printErr: () => undefined,
  });
}

/**
 * The ES module script of replicad-opencascadejs as a classic script defining `Module` ([R251]):
 * `import.meta.url` (only used to locate the WASM, which is passed in) becomes a constant, the Node
 * detection is turned off (the WASM bytes are always given) and the `export` is dropped.
 */
export function prepareOcctScript(jsText: string): string {
  return jsText
      .replace(/globalThis\.process\?\.versions\?\.node&&globalThis\.process\?\.type!="renderer"/, 'false')
      .split('import.meta.url').join('"https://touchnc.invalid/occt/replicad_single.js"')
      .replace(/export\s+default\s+Module\s*;?\s*$/, '');
}

/** Whether `text` looks like the replicad OpenCascade module script (not an HTML error page). */
export function isValidEditEngineScript(text: string): boolean {
  const t = text.trimStart();
  return t.length > 0 && !t.startsWith('<') && t.includes('instantiateWasm') && /export\s+default\s+Module/.test(t);
}
