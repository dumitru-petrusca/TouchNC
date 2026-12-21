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
    | { kind: 'diameter', faceId: number, diameterMm: number, /** Concave cylinder (hole), else boss. */ hole: boolean };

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
  const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);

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
      | { type: 'cylinder', point: Vec3, axis: Vec3, radius: number, vMin: number, vMax: number, uSpan: number }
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
        return {
          type: 'cylinder', point: xyz(ax.Location()), axis: xyz(ax.Direction()), radius: c.Radius(),
          vMin: ad.FirstVParameter(), vMax: ad.LastVParameter(), uSpan: ad.LastUParameter() - ad.FirstUParameter(),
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

  /** The swept volume of an edit and whether it is added (fuse) or removed (cut). */
  function editTool(oc: Oc, edit: EngineEdit, targets: Shape[]): { tools: Shape[], fuse: boolean, newSurface: SurfaceInfo, sweptVolume: number } {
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
    // a cylinder an earlier edit extended has several pieces along its axis: their axial range
    let vMin = Infinity, vMax = -Infinity;
    for (const f of targets) {
      const c = f == targets[0] ? info : surfaceInfo(oc, f);
      if (c.type != 'cylinder' || !coincident(info, c)) throw new EditError('the face is not one cylinder');
      if (Math.abs(c.uSpan - 2 * Math.PI) > 1e-6) throw new EditError('only a full hole or boss can change its diameter');
      const shift = dot(sub(c.point, info.point), info.axis);
      const sign = dot(c.axis, info.axis) > 0 ? 1 : -1;
      const a = shift + sign * c.vMin, b = shift + sign * c.vMax;
      vMin = Math.min(vMin, a, b);
      vMax = Math.max(vMax, a, b);
    }
    const r0 = info.radius;
    const r1 = edit.diameterMm / 2;
    const h = vMax - vMin;
    if (!(h > 0)) throw new EditError('the cylinder has no height');
    const base: Vec3 = [info.point[0] + info.axis[0] * vMin, info.point[1] + info.axis[1] * vMin, info.point[2] + info.axis[2] * vMin];
    const ax2 = new oc.gp_Ax2(new oc.gp_Pnt(base[0], base[1], base[2]), new oc.gp_Dir(info.axis[0], info.axis[1], info.axis[2]));
    const rIn = Math.min(r0, r1), rOut = Math.max(r0, r1);
    const outer = new oc.BRepPrimAPI_MakeCylinder(ax2, rOut, h).Shape();
    const inner = new oc.BRepPrimAPI_MakeCylinder(ax2, rIn, h).Shape();
    const tube = new oc.BRepAlgoAPI_Cut(outer, inner, new oc.Message_ProgressRange());
    if (tube.HasErrors()) throw new EditError('could not build the cylinder change');
    const tool = tube.Shape();
    const grow = r1 > r0;
    return {
      tools: [tool],
      // material is added when a hole shrinks or a boss grows
      fuse: edit.hole ? !grow : grow,
      sweptVolume: Math.PI * (rOut * rOut - rIn * rIn) * h,
      newSurface: {...info, radius: r1},
    };
  }

  /** Whether two faces share an edge. */
  function shareEdge(oc: Oc, a: Shape, b: Shape): boolean {
    const ea = listShapes(oc, a, 'TopAbs_EDGE');
    const set = new FaceSet(oc, ea);
    return listShapes(oc, b, 'TopAbs_EDGE').some(e => set.has(e));
  }

  /** Applies one boolean step of an edit to a solid and re-tags its faces ([R251]). */
  function booleanStep(oc: Oc, solid: SolidState, tool: Shape, fuse: boolean, targetId: number,
                       newSurface: SurfaceInfo): SolidState {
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
        if (p.id == targetId && imgs.length) {
          // a face of the target split off but still in place: the sweep did not replace it
          const stillThere = imgs.some(m => coincident(surfaceInfo(oc, m), surfaceInfo(oc, p.face)) && !coincident(surfaceInfo(oc, m), newSurface));
          if (stillThere) throw new EditError('the face could not be moved as a whole');
        }
        for (const m of imgs) tag(m, p.id);
      }
      // faces of the swept volume: the edited face, or extensions of the faces around it
      const owners = () => tagged.map(t => ({...t, info: surfaceInfo(oc, t.face)}));
      let ownerList: ReturnType<typeof owners> | undefined;
      for (const tf of listShapes(oc, tool, 'TopAbs_FACE')) {
        for (const m of images(tf)) {
          if (taggedSet.has(m)) continue;
          const info = surfaceInfo(oc, m);
          if (coincident(info, newSurface)) {
            tag(m, targetId);
            continue;
          }
          ownerList ??= owners();
          const cands = ownerList.filter(o => o.id != targetId && coincident(o.info, info) && shareEdge(oc, o.face, m));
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
        if (!after.has(id)) throw new EditError(`the edit would remove face #${id}`);
      }
      if (!after.has(targetId)) throw new EditError('the edited face is not in the result');
      return {shape: result, pieces: tagged, edited: true};
    } finally {
      op.delete();
    }
  }

  function applyOne(oc: Oc, solid: SolidState, edit: EngineEdit): SolidState {
    const targets = solid.pieces.filter(p => p.id == edit.faceId).map(p => p.face);
    if (targets.length == 0) throw new EditError(`face #${edit.faceId} is not in the model`);
    const {tools, fuse, newSurface, sweptVolume} = editTool(oc, edit, targets);
    const v0 = volume(oc, solid.shape);
    let cur = solid;
    for (const tool of tools) cur = booleanStep(oc, cur, tool, fuse, edit.faceId, newSurface);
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
   * An edit that cannot be applied is skipped and reported in `failures`.
   */
  function applyEditsWithOcct(oc: Oc, bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[]): EngineResult {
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
    const deflection = Math.max(mean * LINEAR_DEFLECTION_RATIO, 1e-4);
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
export function applyEditsWithOcct(oc: Oc, bytes: Uint8Array, edits: EngineEdit[], layout: EngineMeshLayout[]): EngineResult {
  return createEditEngine().applyEditsWithOcct(oc, bytes, edits, layout);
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
