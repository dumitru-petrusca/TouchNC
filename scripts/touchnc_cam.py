"""TouchNC <-> FreeCAD CAM toolpath generator ([R115]-[R118], [R121], [R131], [R147], [R149], [R151], [R153]).

Run:
  TOUCHNC_CAM_IN=plan.json TOUCHNC_CAM_OUT=result.json freecadcmd scripts/touchnc_cam.py

Transforms the STEP model rigidly into the active CamSetup's work coordinate system
(X0 Y0 Z0 = work origin, +Z = machine spindle up), generates:
  - `face`: FreeCAD Path.Op.MillFace (explicit top planar faces or whole stock top)
  - `contour`: FreeCAD Path.Op.Profile
  - `pocket`: FreeCAD Path.Op.PocketShape
  - `adaptive`: FreeCAD Path.Op.Adaptive (constant-engagement inside/outside clearing)
  - `slot` (open, non-Woodruff): FreeCAD Path.Op.PocketShape
  - `slot` (Woodruff / undercut): exact B-rep radial-entry undercut generator with 3D solid
    collision checks on the vertical plunge/retract corridor and shank clearance
  - `chamfer`: FreeCAD Path.Op.Deburr with a chamfer / V tool (one op per edge chain)
  - `drill` / `spot_drill`: FreeCAD Path.Op.Drilling (expanded to pure G0/G1 for FluidNC)
  - `bore`: FreeCAD Path.Op.Helix helical boring with a flat / bull / ball endmill
posts each operation alone with `grbl`, and assembles the FluidNC program from the per-operation
blocks with `touchnc_cam_post.py` (shared with Electron's FreeCAD-free run of fully cached requests).
With a `cache` spec in the plan (keys from Electron's `camCache.cjs`, [R133]), cached operations,
gouge results and leftover verdicts are reused and only the missing ones are computed.
"""
import json
import math
import os
import re
import sys
import time
import traceback

T0 = time.time()

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import touchnc_cam_post as tcp  # noqa: E402

import FreeCAD
import Part
import Path
import Path.Main.Job as PathJob
import Path.Tool.Controller as PathToolController
from Path.Tool.toolbit import ToolBit
from Path.Post.Processor import PostProcessorFactory
from Machine.models.machine import Machine, Toolhead, ToolheadType

IN = os.environ.get("TOUCHNC_CAM_IN", "plan.json")
OUT = os.environ.get("TOUCHNC_CAM_OUT", "result.json")

Path.Log.setLevel(Path.Log.Level.ERROR)


def log(*a):
    print("[touchnc-cam]", *a, file=sys.stderr)


def write_result(payload):
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=1)


def is_horizontal_plane(face, sign=0):
    if face.Surface.__class__.__name__ != "Plane":
        return False
    n = face.normalAt(0, 0)
    if sign > 0:
        return n.z > 0.95
    if sign < 0:
        return n.z < -0.95
    return abs(n.z) > 0.95


def is_vertical_wall(face):
    t = face.Surface.__class__.__name__
    if t == "Plane":
        return abs(face.normalAt(0, 0).z) < 0.05
    if t == "Cylinder":
        return abs(face.Surface.Axis.z) > 0.95
    return False


def is_horizontal_edge(edge):
    bb = edge.BoundBox
    return abs(bb.ZMax - bb.ZMin) < 0.05 and edge.Length > 1e-4


def edge_mid_and_tangent(edge):
    p0, p1 = edge.FirstParameter, edge.LastParameter
    pm = 0.5 * (p0 + p1)
    mid = edge.valueAt(pm)
    tan = edge.tangentAt(pm)
    tan = FreeCAD.Vector(tan.x, tan.y, 0.0)
    if tan.Length < 1e-9:
        return mid, FreeCAD.Vector(1.0, 0.0, 0.0)
    tan.normalize()
    return mid, tan


def generate_woodruff_slot_gcode(spec, shape, faces, tool_spec, stock_z_top, edge_objs):
    """Generates collision-checked FluidNC G-code lines for an undercut / Woodruff slot ([R118])."""
    D = float(tool_spec["diameterMm"])
    R = D / 2.0
    fl = tool_spec.get("fluteLengthMm")
    if fl is None or float(fl) <= 0:
        raise ValueError(
            f'Woodruff cutter "{tool_spec["name"]}" needs a flute height/thickness '
            '(name it like "12mm woodruff 4mm" or set toolFluteLengthMm).'
        )
    fl = float(fl)
    sd = float(tool_spec.get("shankDiameterMm") or min(D / 2.0, 8.0))
    leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
    feed = float(spec.get("feedMmPerMin") or 300.0)
    vert_feed = max(min(feed * 0.5, 250.0), 50.0)
    safe_z = stock_z_top + 5.0
    cut_dir = str(spec.get("cutDirection") or "climb").lower()

    face_ids = [int(i) for i in spec.get("faceIds", []) if 1 <= int(i) <= len(faces)]
    target_faces = [faces[i - 1] for i in face_ids]

    # 1. Determine z_floor and z_ceiling from target faces, adjacent walls, and target edges
    floor_zs = [f.BoundBox.ZMin for f in target_faces if is_horizontal_plane(f, +1)]
    ceil_zs = [f.BoundBox.ZMax for f in target_faces if is_horizontal_plane(f, -1)]
    wall_faces = [f for f in target_faces if is_vertical_wall(f)]
    horiz_edges = [e for e in edge_objs if is_horizontal_edge(e)]

    z_candidates = (
        floor_zs
        + ceil_zs
        + [z for f in wall_faces for z in (f.BoundBox.ZMin, f.BoundBox.ZMax)]
        + [e.BoundBox.ZMin for e in horiz_edges]
    )
    if not z_candidates:
        raise ValueError("Undercut slot needs target floor/ceiling/wall faces or undercut wall edges.")

    z_floor = min(floor_zs) if floor_zs else min(z_candidates)
    z_ceiling = max(ceil_zs) if ceil_zs else max(z_candidates)

    # If only floor faces/edges were given, inspect adjacent vertical wall faces in the solid to find ceiling Z
    if z_ceiling <= z_floor + 0.05:
        ref_edges = list(horiz_edges)
        for f in target_faces:
            if is_horizontal_plane(f, +1):
                ref_edges.extend([e for e in f.Edges if is_horizontal_edge(e)])
        for f in faces:
            if not is_vertical_wall(f):
                continue
            if any(any(fe.isSame(re_e) for re_e in ref_edges) for fe in f.Edges):
                if abs(f.BoundBox.ZMin - z_floor) < 0.05 and f.BoundBox.ZMax > z_ceiling:
                    z_ceiling = f.BoundBox.ZMax

    if z_ceiling <= z_floor + 0.05 and spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
        z_ceiling = z_floor + float(spec["depthMm"])

    slot_height = z_ceiling - z_floor
    if slot_height <= 0.01:
        raise ValueError("Could not determine undercut slot height (include floor & ceiling/wall faces or depthMm).")
    if fl > slot_height + 0.02:
        raise ValueError(
            f"Woodruff cutter height ({fl:.2f} mm) exceeds slot height ({slot_height:.2f} mm)."
        )

    # 2. Collect horizontal wall edges to cut (lines & circular arcs), determining solid vs open side
    raw_edges = list(horiz_edges)
    if not raw_edges:
        for f in wall_faces:
            for e in f.Edges:
                if is_horizontal_edge(e) and abs(e.BoundBox.ZMin - z_floor) < 0.05:
                    raw_edges.append(e)
    if not raw_edges:
        for f in target_faces:
            if is_horizontal_plane(f, +1):
                for e in f.Edges:
                    if is_horizontal_edge(e):
                        raw_edges.append(e)

    # Deduplicate and keep only straight/circular edges bordering solid material on one side
    z_mid = 0.5 * (z_floor + z_ceiling)
    cut_edges = []
    for e in raw_edges:
        if any(e.isSame(x["edge"]) for x in cut_edges):
            continue
        cname = e.Curve.__class__.__name__
        if cname not in ("Line", "Circle"):
            continue
        mid, tan = edge_mid_and_tangent(e)
        n_left = FreeCAD.Vector(-tan.y, tan.x, 0.0)
        n_right = FreeCAD.Vector(tan.y, -tan.x, 0.0)
        eps = 0.25
        p_left = FreeCAD.Vector(mid.x + eps * n_left.x, mid.y + eps * n_left.y, z_mid)
        p_right = FreeCAD.Vector(mid.x + eps * n_right.x, mid.y + eps * n_right.y, z_mid)
        in_left = shape.isInside(p_left, 1e-4, False)
        in_right = shape.isInside(p_right, 1e-4, False)
        if in_left == in_right:
            continue
        air_normal = n_right if in_left else n_left
        info = {"edge": e, "kind": cname, "mid": mid, "tan": tan, "air_normal": air_normal}
        if cname == "Circle":
            c = e.Curve.Center
            rad = float(e.Curve.Radius)
            to_center = FreeCAD.Vector(c.x - mid.x, c.y - mid.y, 0.0)
            inward = to_center.dot(air_normal) > 0
            info.update(center=FreeCAD.Vector(c.x, c.y, 0.0), radius=rad, inward=inward)
        cut_edges.append(info)

    if not cut_edges:
        raise ValueError("No straight or circular undercut wall edges found on the selected faces/edges.")

    # 3. 3D collision check helper for vertical cutter entry/retract corridor
    def is_entry_clear(x, y):
        h = (stock_z_top + 5.0) - (z_floor - 0.05)
        cyl = Part.makeCylinder(R + 0.15, max(h, 1.0), FreeCAD.Vector(x, y, z_floor - 0.05), FreeCAD.Vector(0, 0, 1))
        return cyl.common(shape).Volume < 1e-3

    # Resolve entry point: explicit entryPoint, explicit entryFaceId, or auto-search on open side
    entry = None
    if spec.get("entryPoint") is not None:
        ex, ey = float(spec["entryPoint"][0]), float(spec["entryPoint"][1])
        if not is_entry_clear(ex, ey):
            raise ValueError(
                f"Entry point ({ex:.2f}, {ey:.2f}) collides with the part; choose a clear plunge location."
            )
        entry = (ex, ey)
    elif spec.get("entryFaceId") is not None:
        ef_id = int(spec["entryFaceId"])
        if ef_id < 1 or ef_id > len(faces):
            raise ValueError(f"entryFaceId #{ef_id} does not exist.")
        ef = faces[ef_id - 1]
        cands = []
        if ef.Surface.__class__.__name__ == "Cylinder":
            c = ef.Surface.Center
            cands.append((c.x, c.y))
        com = ef.CenterOfMass
        cands.append((com.x, com.y))
        for cx, cy in cands:
            if is_entry_clear(cx, cy):
                entry = (cx, cy)
                break
        if entry is None:
            raise ValueError(
                f"Entry face #{ef_id} does not provide a collision-free vertical corridor for Ø{D:.2f} mm cutter."
            )
    else:
        cands = []
        for ce in cut_edges:
            mid = ce["mid"]
            an = ce["air_normal"]
            for dist in (R + 1.0, R + 2.5, R + 5.0, D + 2.0, D + 6.0, D * 2.0, D * 3.0):
                cands.append((mid.x + an.x * dist, mid.y + an.y * dist))
            if ce["kind"] == "Circle" and ce["inward"]:
                c = ce["center"]
                cands.append((c.x, c.y))
            if ce["kind"] == "Line":
                e = ce["edge"]
                p0 = e.valueAt(e.FirstParameter)
                p1 = e.valueAt(e.LastParameter)
                t = ce["tan"]
                for dist in (R + 1.0, R + 3.0, D + 2.0):
                    cands.append((p0.x - t.x * dist + an.x * (R + 0.5), p0.y - t.y * dist + an.y * (R + 0.5)))
                    cands.append((p1.x + t.x * dist + an.x * (R + 0.5), p1.y + t.y * dist + an.y * (R + 0.5)))
        ref_x = sum(ce["mid"].x for ce in cut_edges) / len(cut_edges)
        ref_y = sum(ce["mid"].y for ce in cut_edges) / len(cut_edges)
        cands.sort(key=lambda pt: (pt[0] - ref_x) ** 2 + (pt[1] - ref_y) ** 2)
        for cx, cy in cands:
            if is_entry_clear(cx, cy):
                entry = (cx, cy)
                break
        if entry is None:
            raise ValueError(
                f"No collision-free vertical entry corridor found for Ø{D:.2f} mm Woodruff cutter; "
                "specify entryPoint or entryFaceId."
            )

    ex, ey = entry

    # 4. Axial Z levels (cutter bottom Z: top-down from z_ceiling - fl to z_floor)
    z_low = z_floor
    z_high = max(z_floor, z_ceiling - fl)
    if z_high - z_low <= 0.01:
        z_levels = [z_low]
    else:
        max_step = min(float(spec.get("stepdownMm") or (fl * 0.75)), fl * 0.95)
        max_step = max(max_step, 0.05)
        n_steps = max(1, int(math.ceil((z_high - z_low) / max_step)))
        z_levels = [z_high - (z_high - z_low) * i / n_steps for i in range(n_steps + 1)]

    # 5. Build exact non-gouging 2D cavity offset chains & check shank clearance against overhang
    _shank_mesh = [None]

    def is_shank_clear_at(x, y):
        z_shank_bot = z_high + fl + 0.05
        h = (stock_z_top + 2.0) - z_shank_bot
        if h <= 0.05:
            return True
        # Fast conservative PartMesh pre-check before exact OpenCascade cylinder boolean
        if _shank_mesh[0] is None:
            _shank_mesh[0] = PartMesh(shape, deflection=0.01)
        m = _shank_mesh[0]
        r_chk = sd / 2.0 + 0.05 + 0.02
        z_top = z_shank_bot + h
        import numpy as np
        sub = np.nonzero(
            (m.hi[:, 2] >= z_shank_bot - 0.02) & (m.lo[:, 2] <= z_top + 0.02)
            & (m.hi[:, 0] >= x - r_chk) & (m.lo[:, 0] <= x + r_chk)
            & (m.hi[:, 1] >= y - r_chk) & (m.lo[:, 1] <= y + r_chk)
        )[0]
        if len(sub) == 0:
            # Verify point isn't completely enclosed inside solid
            if not shape.isInside(FreeCAD.Vector(x, y, z_shank_bot + 0.5 * h), 1e-4, False):
                return True
        else:
            sa, sb = _clip_tri_edges_z(m.A[sub], m.B[sub], m.C[sub], z_shank_bot - 0.02, z_top + 0.02)
            pt_arr = np.array([[x, y]], dtype=float)
            if not _any_seg_within_r(sa, sb, pt_arr, pt_arr, r_chk):
                if not shape.isInside(FreeCAD.Vector(x, y, z_shank_bot + 0.5 * h), 1e-4, False):
                    return True
        cyl = Part.makeCylinder(sd / 2.0 + 0.05, h, FreeCAD.Vector(x, y, z_shank_bot), FreeCAD.Vector(0, 0, 1))
        return cyl.common(shape).Volume < 1e-3

    # Precompute a single 2D horizontal slice at z_ceiling + 0.3 for radial overhang depth
    # (replaces ~1,400 slow shape.isInside() calls with one vectorized _pip() test).
    z_above_ov = z_ceiling + 0.3
    _overhang_edges = None
    if z_above_ov <= shape.BoundBox.ZMax + 1e-6:
        try:
            ov_wires = [w for w in shape.slice(FreeCAD.Vector(0, 0, 1), z_above_ov) if w.isClosed()]
            if ov_wires:
                _overhang_edges = _wires_to_2d_edges(ov_wires)
        except Exception:
            _overhang_edges = None

    def measure_radial_depth(ce):
        mid = ce["mid"]
        an = ce["air_normal"]
        if z_above_ov > shape.BoundBox.ZMax + 1e-6:
            return 0.0
        if _overhang_edges is not None and len(_overhang_edges) > 0:
            import numpy as np
            ds = np.arange(1, 161, dtype=float) * 0.25
            pts_xy = np.column_stack([mid.x + an.x * ds, mid.y + an.y * ds])
            inside = _pip(pts_xy, _overhang_edges)
            max_overhang = 0.0
            for d_val, hit in zip(ds, inside):
                if hit:
                    max_overhang = float(d_val)
                elif max_overhang > 0:
                    break
            return max_overhang
        max_overhang = 0.0
        for step_i in range(1, 161):
            d = step_i * 0.25
            pt = FreeCAD.Vector(mid.x + an.x * d, mid.y + an.y * d, z_above_ov)
            if shape.isInside(pt, 1e-4, False):
                max_overhang = d
            elif max_overhang > 0:
                break
        return max_overhang

    # Extract the 2D horizontal air cavity at z_mid containing (ex, ey).
    # Offsetting this 2D cavity inward by (R + leave) with join=0 (arc) computes the exact
    # non-gouging rolling-cutter path: tight concave corner fillets (rad < R) trim cleanly into
    # sharp corners instead of failing or gouging adjacent walls.
    half_t = min(0.1, max(slot_height * 0.25, 0.005))
    z_slice = z_mid - half_t
    bb = shape.BoundBox
    pad = max(4.0 * D, 40.0)
    slab = Part.makeBox(
        bb.XLength + 2.0 * pad,
        bb.YLength + 2.0 * pad,
        2.0 * half_t,
        FreeCAD.Vector(bb.XMin - pad, bb.YMin - pad, z_slice),
    )
    air_3d = slab.cut(shape)
    air_faces = [
        f for f in air_3d.Faces
        if f.Surface.__class__.__name__ == "Plane"
        and abs(f.BoundBox.ZMin - z_slice) < 1e-3
        and abs(f.BoundBox.ZMax - z_slice) < 1e-3
    ]
    pt_entry = FreeCAD.Vector(ex, ey, z_slice)
    cav = next((f for f in air_faces if f.isInside(pt_entry, 1e-3, True)), None)
    if cav is None:
        raise ValueError(
            f"Entry point ({ex:.2f}, {ey:.2f}) is not inside the open cavity at slot mid-height."
        )
    cav_boundary = Part.Compound(cav.Wires)

    # Project selected target wall edges onto z_slice so 2D distance filtering is exact.
    projected_targets = []
    for ce in cut_edges:
        e_copy = ce["edge"].copy()
        dz = z_slice - e_copy.BoundBox.ZMin
        e_copy.translate(FreeCAD.Vector(0.0, 0.0, dz))
        projected_targets.append(e_copy)
    target_compound = Part.Compound(projected_targets)

    def edge_to_segments(e):
        """Converts one directed FreeCAD edge into 2D Line/Circle segments (splitting >180 deg arcs)."""
        rev = e.Orientation == "Reversed"
        cname = e.Curve.__class__.__name__
        if cname == "Line":
            p0 = e.valueAt(e.LastParameter if rev else e.FirstParameter)
            p1 = e.valueAt(e.FirstParameter if rev else e.LastParameter)
            if math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-4:
                return []
            return [{
                "kind": "Line",
                "p0": FreeCAD.Vector(p0.x, p0.y, 0.0),
                "p1": FreeCAD.Vector(p1.x, p1.y, 0.0),
            }]
        if cname == "Circle":
            c = e.Curve.Center
            rad = float(e.Curve.Radius)
            fpar, lpar = e.FirstParameter, e.LastParameter
            span = lpar - fpar
            if abs(span) < 1e-6 or rad < 1e-4:
                return []
            n_sub = max(1, int(math.ceil(abs(span) / (math.pi * 0.95))))
            segs = []
            for k in range(n_sub):
                if not rev:
                    t0 = fpar + span * k / n_sub
                    t1 = fpar + span * (k + 1) / n_sub
                else:
                    t0 = lpar - span * k / n_sub
                    t1 = lpar - span * (k + 1) / n_sub
                tm = 0.5 * (t0 + t1)
                p0 = e.valueAt(t0)
                pm = e.valueAt(tm)
                p1 = e.valueAt(t1)
                if math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-4 and n_sub == 1 and abs(span) < math.pi:
                    continue
                a0 = math.atan2(p0.y - c.y, p0.x - c.x)
                am = math.atan2(pm.y - c.y, pm.x - c.x)
                a1 = math.atan2(p1.y - c.y, p1.x - c.x)
                ccw = ((am - a0) % (2.0 * math.pi)) < ((a1 - a0) % (2.0 * math.pi))
                segs.append({
                    "kind": "Circle",
                    "p0": FreeCAD.Vector(p0.x, p0.y, 0.0),
                    "p1": FreeCAD.Vector(p1.x, p1.y, 0.0),
                    "center": FreeCAD.Vector(c.x, c.y, 0.0),
                    "radius": rad,
                    "a0": a0,
                    "a1": a1,
                    "ccw": ccw,
                })
            return segs
        pts = e.discretize(Deflection=0.05)
        if rev:
            pts = list(reversed(pts))
        segs = []
        for a, b in zip(pts[:-1], pts[1:]):
            if math.hypot(b.x - a.x, b.y - a.y) < 1e-4:
                continue
            segs.append({
                "kind": "Line",
                "p0": FreeCAD.Vector(a.x, a.y, 0.0),
                "p1": FreeCAD.Vector(b.x, b.y, 0.0),
            })
        return segs

    def reverse_chain(chain):
        out = []
        for seg in reversed(chain):
            if seg["kind"] == "Line":
                out.append({"kind": "Line", "p0": seg["p1"], "p1": seg["p0"]})
            else:
                out.append({
                    "kind": "Circle",
                    "p0": seg["p1"],
                    "p1": seg["p0"],
                    "center": seg["center"],
                    "radius": seg["radius"],
                    "a0": seg["a1"],
                    "a1": seg["a0"],
                    "ccw": not seg["ccw"],
                })
        return out

    def seg_mid_and_tangent(seg):
        if seg["kind"] == "Line":
            p0, p1 = seg["p0"], seg["p1"]
            mid = FreeCAD.Vector(0.5 * (p0.x + p1.x), 0.5 * (p0.y + p1.y), 0.0)
            v = FreeCAD.Vector(p1.x - p0.x, p1.y - p0.y, 0.0)
            if v.Length > 1e-9:
                v.normalize()
            return mid, v
        c, rad, a0, a1, ccw = seg["center"], seg["radius"], seg["a0"], seg["a1"], seg["ccw"]
        sweep = ((a1 - a0) % (2.0 * math.pi)) if ccw else -((a0 - a1) % (2.0 * math.pi))
        am = a0 + 0.5 * sweep
        mid = FreeCAD.Vector(c.x + rad * math.cos(am), c.y + rad * math.sin(am), 0.0)
        tan = FreeCAD.Vector(-math.sin(am), math.cos(am), 0.0) if ccw else FreeCAD.Vector(math.sin(am), -math.cos(am), 0.0)
        return mid, tan

    def orient_chain(chain):
        """Orients chain for climb (open air on left, solid on right) or conventional milling."""
        want_climb = cut_dir == "climb"
        votes_climb = 0
        for seg in chain:
            mid, tan = seg_mid_and_tangent(seg)
            if tan.Length < 1e-6:
                continue
            eps = 0.2
            p_left = FreeCAD.Vector(mid.x - tan.y * eps, mid.y + tan.x * eps, z_slice)
            p_right = FreeCAD.Vector(mid.x + tan.y * eps, mid.y - tan.x * eps, z_slice)
            d_left = Part.Vertex(p_left).distToShape(cav_boundary)[0]
            d_right = Part.Vertex(p_right).distToShape(cav_boundary)[0]
            if abs(d_left - d_right) > 1e-4:
                votes_climb += 1 if d_left > d_right else -1
        if votes_climb != 0 and ((votes_climb > 0) != want_climb):
            return reverse_chain(chain)
        return chain

    def build_offset_chains(offset_dist):
        try:
            off = cav.makeOffset2D(-offset_dist, join=0, fill=False, openResult=False, intersection=True)
        except Exception:
            return []
        if not off or not off.Wires:
            return []

        chains = []
        tol = 0.65
        for w in off.Wires:
            ordered = list(w.OrderedEdges)
            if not ordered:
                continue
            # Filter out the artificial outer slab boundary wire and isolate edges matching selected walls
            flags = []
            for e in ordered:
                pm = e.valueAt(0.5 * (e.FirstParameter + e.LastParameter))
                d = Part.Vertex(FreeCAD.Vector(pm.x, pm.y, z_slice)).distToShape(target_compound)[0]
                flags.append(d <= offset_dist + tol)
            if not any(flags):
                continue

            if all(flags) and w.isClosed():
                chain = []
                for e in ordered:
                    chain.extend(edge_to_segments(e))
                if not chain:
                    continue
                chain = orient_chain(chain)
                # Rotate closed loop to begin at the vertex closest to entry (ex, ey)
                best_i = min(
                    range(len(chain)),
                    key=lambda idx: (chain[idx]["p0"].x - ex) ** 2 + (chain[idx]["p0"].y - ey) ** 2,
                )
                chain = chain[best_i:] + chain[:best_i]
                chains.append(chain)
            else:
                # Group contiguous matching edges (wrapping around closed wires) into connected chains
                n = len(ordered)
                start_offset = 0
                if w.isClosed() and flags[0] and flags[-1]:
                    for idx in range(n):
                        if not flags[idx]:
                            start_offset = idx
                            break
                cur_edges = []
                for step_k in range(n):
                    idx = (start_offset + step_k) % n
                    if flags[idx]:
                        cur_edges.append(ordered[idx])
                    elif cur_edges:
                        ch = []
                        for e in cur_edges:
                            ch.extend(edge_to_segments(e))
                        if ch:
                            chains.append(orient_chain(ch))
                        cur_edges = []
                if cur_edges:
                    ch = []
                    for e in cur_edges:
                        ch.extend(edge_to_segments(e))
                    if ch:
                        chains.append(orient_chain(ch))
        return chains

    # Build final pass chains and verify 3D shank clearance along every segment
    final_offset = R + leave
    final_chains = build_offset_chains(final_offset)
    if not final_chains:
        raise ValueError(
            f"Cutter Ø{D:.2f} mm does not fit inside the selected undercut cavity."
        )

    checked_shank = set()
    for chain in final_chains:
        for seg in chain:
            pts = [seg["p0"], seg["p1"]]
            if seg["kind"] == "Line":
                pts.append(FreeCAD.Vector(0.5 * (seg["p0"].x + seg["p1"].x), 0.5 * (seg["p0"].y + seg["p1"].y), 0.0))
            else:
                c = seg["center"]
                a0, a1, ccw = seg["a0"], seg["a1"], seg["ccw"]
                sweep = ((a1 - a0) % (2.0 * math.pi)) if ccw else -((a0 - a1) % (2.0 * math.pi))
                for frac in (0.25, 0.5, 0.75):
                    ang = a0 + sweep * frac
                    pts.append(FreeCAD.Vector(c.x + seg["radius"] * math.cos(ang), c.y + seg["radius"] * math.sin(ang), 0.0))
            for pt in pts:
                key = (round(pt.x, 4), round(pt.y, 4))
                if key in checked_shank:
                    continue
                checked_shank.add(key)
                if not is_shank_clear_at(pt.x, pt.y):
                    raise ValueError(
                        f"Shank (Ø{sd:.2f} mm) collides with the overhang along the undercut path "
                        f"at ({pt.x:.2f}, {pt.y:.2f}); use a larger cutter diameter or narrower shank."
                    )

    # Radial stepover schedule (roughing passes from open side outward, finishing on final_chains)
    so_pct = float(spec.get("stepoverPercent") or 25.0)
    radial_step = max(0.2, D * (so_pct / 100.0))
    u_depth = max(measure_radial_depth(ce) for ce in cut_edges)
    pass_chain_sets = []
    if u_depth > radial_step + 0.05:
        n_rad = max(1, int(math.ceil(u_depth / radial_step)))
        for k in range(1, n_rad):
            rough_off = final_offset + u_depth * (n_rad - k) / n_rad
            rough_chains = build_offset_chains(rough_off)
            if rough_chains:
                pass_chain_sets.append(rough_chains)
    pass_chain_sets.append(final_chains)

    # 6. Emit safe G-code lines (FreeCAD CustomOp parses F in mm/s; grbl_post converts to mm/min)
    feed_s = feed / 60.0
    vert_feed_s = vert_feed / 60.0
    safe_name = re.sub(r"[()]", "", str(spec.get("name") or "Undercut slot")).strip()
    lines = [
        f"({safe_name})",
        f"G0 Z{safe_z:.3f}",
        f"G0 X{ex:.3f} Y{ey:.3f}",
    ]
    for z in z_levels:
        lines.append(f"G1 Z{z:.3f} F{vert_feed_s:.4f}")
        for chains in pass_chain_sets:
            for chain in chains:
                p_start = chain[0]["p0"]
                lines.append(f"G1 X{p_start.x:.3f} Y{p_start.y:.3f} F{feed_s:.4f}")
                for seg in chain:
                    p0, p1 = seg["p0"], seg["p1"]
                    if seg["kind"] == "Line":
                        lines.append(f"G1 X{p1.x:.3f} Y{p1.y:.3f} F{feed_s:.4f}")
                    else:
                        c = seg["center"]
                        cmd = "G3" if seg["ccw"] else "G2"
                        ci = c.x - p0.x
                        cj = c.y - p0.y
                        lines.append(f"{cmd} X{p1.x:.3f} Y{p1.y:.3f} I{ci:.3f} J{cj:.3f} F{feed_s:.4f}")
                lines.append(f"G1 X{ex:.3f} Y{ey:.3f} F{feed_s:.4f}")
    lines.append(f"G0 Z{safe_z:.3f}")
    return lines


# ---- CAD gouge check ([R124], [C6]) ---------------------------------------------------------------
# Opt-in (request `gougeCheck: true`). For every generated operation, the tool's swept volume is
# built per Z level from its toolpath (2D Minkowski sum of the moves with the cutter radius, unioned
# with Path.Area/Clipper, extruded over each tool-profile slice) and intersected with the finished
# part solid in work coordinates. The cutter is shrunk by GOUGE_TOL radially and raised by GOUGE_TOL
# at the tip, so only penetration deeper than the tolerance counts (touching walls or floors and
# stock-to-leave clearance are not gouges). Curved tool tips are under-approximated (no false alarms).
GOUGE_TOL = tcp.GOUGE_TOL
GOUGE_Z_BIN = 0.25        # ramps/helices are split into pieces of at most this Z drop
GOUGE_SAGITTA = 0.004     # inscribed-polygon chord error for cutter circles and arcs (mm)
GOUGE_MAX_LOCATIONS = tcp.GOUGE_MAX_LOCATIONS
GOUGE_TIME_BUDGET = 90.0  # s; FreeCAD itself is killed by Electron after 300 s


def _circle_steps(r, sweep):
    """Polygon steps for an arc of radius r and sweep (rad) with chord error <= GOUGE_SAGITTA."""
    if r <= GOUGE_SAGITTA * 2:
        return max(2, int(math.ceil(abs(sweep) / (math.pi / 4))))
    da = 2.0 * math.acos(max(-1.0, min(1.0, 1.0 - GOUGE_SAGITTA / r)))
    return max(2, int(math.ceil(abs(sweep) / max(da, 1e-3))))


def _arc_pts(cx, cy, r, a0, sweep):
    n = _circle_steps(r, sweep)
    return [(cx + r * math.cos(a0 + sweep * i / n), cy + r * math.sin(a0 + sweep * i / n)) for i in range(n + 1)]


def _stadium(p0, p1, r):
    """Closed polygon of a disc of radius r swept along the segment p0 -> p1 (2D)."""
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    if math.hypot(dx, dy) <= 1e-9:
        return _arc_pts(p0[0], p0[1], r, 0.0, 2.0 * math.pi)[:-1]
    a = math.atan2(dy, dx)
    pts = _arc_pts(p1[0], p1[1], r, a - math.pi / 2, math.pi)
    pts += _arc_pts(p0[0], p0[1], r, a + math.pi / 2, math.pi)
    return pts


def _arc_band(cx, cy, ra, a0, sweep, r):
    """Closed polygon of a disc of radius r swept along an arc (|sweep| <= pi, ra > r)."""
    a1 = a0 + sweep
    sgn = 1.0 if sweep >= 0 else -1.0
    pts = _arc_pts(cx, cy, ra + r, a0, sweep)
    ex, ey = cx + ra * math.cos(a1), cy + ra * math.sin(a1)
    pts += _arc_pts(ex, ey, r, a1, sgn * math.pi)
    pts += _arc_pts(cx, cy, ra - r, a1, -sweep)
    sx, sy = cx + ra * math.cos(a0), cy + ra * math.sin(a0)
    pts += _arc_pts(sx, sy, r, a0 + math.pi, sgn * math.pi)
    return pts


def _union_polys(polys):
    """Unions closed 2D polygons (lists of (x, y)) at Z=0 with Path.Area, divide and conquer."""
    def to_wire(p):
        vs = [FreeCAD.Vector(x, y, 0) for x, y in p]
        vs.append(vs[0])
        return Part.makePolygon(vs)

    def rec(items):
        if len(items) <= 48:
            area = Path.Area(Fill=1, Coplanar=0, FitArcs=False)
            area.add([to_wire(p) if isinstance(p, list) else p for p in items])
            return area.getShape()
        mid = len(items) // 2
        parts = [s for s in (rec(items[:mid]), rec(items[mid:])) if not s.isNull() and s.Faces]
        if not parts:
            return Part.Shape()
        area = Path.Area(Fill=1, Coplanar=0, FitArcs=False)
        area.add(parts)
        return area.getShape()

    return rec(polys)


CONE_SLICE_MM = 0.1      # gouge-check slice height of pointed tool tips ([R124], [R131])
CONE_MAX_SLICES = 40
CONE_FINE_SLICE_MM = 0.02  # ... within a chamfer's own depth above the tip ([R131])
CONE_FINE_MAX_SLICES = 100


def tool_profile(tool, height, fine_h=None):
    """Cutter profile as (h0, h1, radius) slices above the tip (radius is the smallest in the slice)."""
    r = float(tool["diameterMm"]) / 2.0
    t_type = str(tool.get("type") or "FLAT").upper()
    fl = tool.get("fluteLengthMm")
    sd = tool.get("shankDiameterMm")
    cr = tool.get("cornerRadiusMm")
    shank_r = float(sd) / 2.0 if sd else None
    slices = []
    if t_type == "WOODRUFF":
        thick = float(fl) if fl else 1.0
        slices.append((0.0, thick, r))
        slices.append((thick, height, shank_r if shank_r else min(r, 8.0) / 2.0))
        return [s for s in slices if s[1] > s[0] + 1e-9]
    tip_top = 0.0
    if t_type == "BALL" or (t_type == "BULL" and cr):
        c = r if t_type == "BALL" else min(float(cr), r)
        k = 4
        for i in range(k):
            h0, h1 = c * i / k, c * (i + 1) / k
            rad = (r - c) + math.sqrt(max(0.0, c * c - (c - h0) ** 2))
            slices.append((h0, h1, rad))
        tip_top = c
    elif t_type in ("DRILL", "CENTER", "CHAMFER", "V", "SPOT_DRILL", "COUNTER") and tool.get("tipAngleDeg"):
        half = math.radians(float(tool["tipAngleDeg"]) / 2.0)
        cone_h = r / max(math.tan(half), 1e-6)
        # cone slices of at most CONE_SLICE_MM (at least 4, at most CONE_MAX_SLICES): a chamfer
        # only a little too deep must still intersect the part; up to `fine_h` above the tip (the
        # chamfer's own depth) slices of CONE_FINE_SLICE_MM keep the staircase within the
        # tolerance on a chamfer face ([R131])
        hs = []
        start = 0.0
        if fine_h and fine_h > 0:
            start = min(float(fine_h), cone_h)
            n_f = max(1, min(CONE_FINE_MAX_SLICES, int(math.ceil(start / CONE_FINE_SLICE_MM))))
            hs = [start * i / n_f for i in range(n_f)]
        rest = cone_h - start
        if rest > 1e-9:
            k = max(1 if hs else 4, min(CONE_MAX_SLICES, int(math.ceil(rest / CONE_SLICE_MM))))
            hs += [start + rest * i / k for i in range(k)]
        hs.append(cone_h)
        for h0, h1 in zip(hs, hs[1:]):
            slices.append((h0, h1, h0 * math.tan(half)))
        tip_top = cone_h
    flute_top = max(tip_top, float(fl)) if fl else height
    slices.append((tip_top, min(flute_top, height), r))
    if flute_top < height:
        slices.append((flute_top, height, shank_r if shank_r else r))
    # merge neighbours with the same radius
    merged = []
    for s in slices:
        if s[1] <= s[0] + 1e-9:
            continue
        if merged and abs(merged[-1][2] - s[2]) < 1e-9 and abs(merged[-1][1] - s[0]) < 1e-9:
            merged[-1] = (merged[-1][0], s[1], s[2])
        else:
            merged.append(s)
    return merged


def toolpath_pieces(commands, stock_top, collapse_vertical=False, vertical_corridors=None):
    """Moves of a FreeCAD Path as 2D pieces at their lowest Z: ('line', z, p0, p1) or
    ('arc', z, cx, cy, ra, a0, sweep). Applies TouchNC's rapid fixups (diagonal retracts split).
    With `collapse_vertical` (cutters whose radius never shrinks upwards: all but Woodruff), a pure
    vertical move is one piece at its lowest Z instead of one per GOUGE_Z_BIN. When
    `vertical_corridors` (a list) is given (Woodruff cutters), pure vertical moves are appended as
    (x, y, z_lo, z_hi) corridors instead of being split every GOUGE_Z_BIN."""
    pieces = []
    pos = None
    for c in commands:
        name = c.Name.upper()
        if name in ("G81", "G82", "G83"):
            p = c.Parameters
            x = float(p.get("X", pos[0] if pos else 0.0))
            y = float(p.get("Y", pos[1] if pos else 0.0))
            r_z = float(p.get("R", pos[2] if pos else stock_top + 3.0))
            z_bot = float(p.get("Z", r_z))
            if vertical_corridors is not None:
                if abs(r_z - z_bot) > 1e-9:
                    vertical_corridors.append((x, y, min(r_z, z_bot), max(r_z, z_bot)))
            else:
                # Exact bottom Z of the plunge: pointed/cylindrical drill at its lowest Z holds every higher Z ([R149])
                pieces.append(("line", min(r_z, z_bot), (x, y), (x, y), True))
            pos = [x, y, r_z]
            continue
        if name not in ("G0", "G00", "G1", "G01", "G2", "G02", "G3", "G03"):
            continue
        p = c.Parameters
        if pos is None:
            pos = [float(p.get("X", 0.0)), float(p.get("Y", 0.0)), float(p.get("Z", 1e9))]
            continue
        nxt = [float(p.get("X", pos[0])), float(p.get("Y", pos[1])), float(p.get("Z", pos[2]))]
        if name in ("G0", "G00"):
            same_xy = abs(nxt[0] - pos[0]) < 1e-9 and abs(nxt[1] - pos[1]) < 1e-9
            if not same_xy and nxt[2] >= stock_top - 1e-6 and pos[2] < stock_top - 1e-6:
                if vertical_corridors is not None:
                    vertical_corridors.append((pos[0], pos[1], pos[2], nxt[2]))
                pos = [pos[0], pos[1], nxt[2]]  # retract straight up first (fluidnc_fixups)
        if name in ("G2", "G02", "G3", "G03") and ("I" in p or "J" in p):
            cx, cy = pos[0] + float(p.get("I", 0.0)), pos[1] + float(p.get("J", 0.0))
            ra = math.hypot(pos[0] - cx, pos[1] - cy)
            a0 = math.atan2(pos[1] - cy, pos[0] - cx)
            a1 = math.atan2(nxt[1] - cy, nxt[0] - cx)
            ccw = name in ("G3", "G03")
            sweep = a1 - a0
            if ccw and sweep <= 1e-9:
                sweep += 2 * math.pi
            elif not ccw and sweep >= -1e-9:
                sweep -= 2 * math.pi
            dz = nxt[2] - pos[2]
            n = max(1, int(math.ceil(abs(dz) / GOUGE_Z_BIN)), int(math.ceil(abs(sweep) / math.pi)))
            for i in range(n):
                za = pos[2] + dz * i / n
                zb = pos[2] + dz * (i + 1) / n
                pieces.append(("arc", min(za, zb), cx, cy, ra, a0 + sweep * i / n, sweep / n, abs(dz) < 1e-9))
        else:
            dz = nxt[2] - pos[2]
            same_xy = abs(nxt[0] - pos[0]) < 1e-9 and abs(nxt[1] - pos[1]) < 1e-9
            if same_xy and vertical_corridors is not None:
                if abs(dz) > 1e-9:
                    vertical_corridors.append((pos[0], pos[1], min(pos[2], nxt[2]), max(pos[2], nxt[2])))
                pos = nxt
                continue
            if collapse_vertical and same_xy:
                # a plunge/retract: the tool at its lowest Z holds every higher position ([R131], [R149])
                pieces.append(("line", min(pos[2], nxt[2]), (pos[0], pos[1]), (pos[0], pos[1]), True))
                pos = nxt
                continue
            n = max(1, int(math.ceil(abs(dz) / GOUGE_Z_BIN)))
            for i in range(n):
                fa, fb = i / n, (i + 1) / n
                pa = (pos[0] + (nxt[0] - pos[0]) * fa, pos[1] + (nxt[1] - pos[1]) * fa)
                pb = (pos[0] + (nxt[0] - pos[0]) * fb, pos[1] + (nxt[1] - pos[1]) * fb)
                pieces.append(("line", min(pos[2] + dz * fa, pos[2] + dz * fb), pa, pb, abs(dz) < 1e-9))
        pos = nxt
    return _merge_collinear(pieces)


def _merge_collinear(pieces):
    """Joins consecutive line pieces at the same Z that continue in the same direction."""
    out = []
    for pc in pieces:
        if out and pc[0] == "line" and out[-1][0] == "line" and abs(out[-1][1] - pc[1]) < 1e-9 and pc[4] and out[-1][4]:
            _, z, a, b, _flat = out[-1]
            c = pc[3]
            if abs(b[0] - pc[2][0]) < 1e-9 and abs(b[1] - pc[2][1]) < 1e-9:
                ux, uy = b[0] - a[0], b[1] - a[1]
                vx, vy = c[0] - b[0], c[1] - b[1]
                lu, lv = math.hypot(ux, uy), math.hypot(vx, vy)
                if lu > 1e-9 and lv > 1e-9 and abs(ux * vy - uy * vx) <= 1e-6 * lu * lv and ux * vx + uy * vy > 0:
                    out[-1] = ("line", z, a, c, True)
                    continue
        out.append(pc)
    return out


def cluster_levels(pieces):
    """Groups pieces into Z levels. Horizontal moves keep their exact Z (a bounded cutter slice such
    as a Woodruff disc must keep its exact top); a ramp/plunge piece joins the horizontal level at
    most GOUGE_Z_BIN below it (lowering it is conservative), otherwise ramp pieces cluster among
    themselves at the lowest Z of each GOUGE_Z_BIN window."""
    flat = sorted(set(round(pc[1], 4) for pc in pieces if pc[-1]))
    levels = {}
    loose = []
    import bisect
    for pc in pieces:
        z = round(pc[1], 4)
        if pc[-1]:
            levels.setdefault(z, []).append(pc)
            continue
        i = bisect.bisect_right(flat, z + 1e-9) - 1
        if i >= 0 and z - flat[i] <= GOUGE_Z_BIN + 1e-9:
            levels.setdefault(flat[i], []).append(pc)
        else:
            loose.append(pc)
    start = None
    for pc in sorted(loose, key=lambda q: q[1]):
        z = round(pc[1], 4)
        if start is None or z > start + GOUGE_Z_BIN + 1e-9:
            start = z
        levels.setdefault(start, []).append(pc)
    return levels


def _piece_polys(pc, r):
    if pc[0] == "line":
        return [_stadium(pc[2], pc[3], r)]
    _, _z, cx, cy, ra, a0, sweep, _flat = pc
    if ra > r + 1e-6:
        return [_arc_band(cx, cy, ra, a0, sweep, r)]
    # tight arc: sweep as short chords
    n = max(1, _circle_steps(max(ra, 1e-3), sweep))
    pts = [(cx + ra * math.cos(a0 + sweep * i / n), cy + ra * math.sin(a0 + sweep * i / n)) for i in range(n + 1)]
    return [_stadium(pts[i], pts[i + 1], r) for i in range(n)]


def _area_op(a, b, op):
    """2D boolean of two Z=0 face shapes with Path.Area (op: 0 union, 1 difference)."""
    area = Path.Area(Fill=1, Coplanar=0, FitArcs=False)
    area.add(a)
    area.add(b, op=op)
    return area.getShape()


def _faces_over(shape, min_area):
    return [] if shape.isNull() else [f for f in shape.Faces if f.Area > min_area]


def _pieces_to_segs(lv, chord_err=0.004):
    """2D centerline segments (M, 4) [x0, y0, x1, y1] approximating line and arc pieces within `chord_err`."""
    import numpy as np
    segs = []
    for pc in lv:
        if pc[0] == "line":
            segs.append((pc[2][0], pc[2][1], pc[3][0], pc[3][1]))
        else:
            _, _z, cx, cy, ra, a0, sweep, _flat = pc
            if ra <= chord_err * 2:
                n = max(2, int(math.ceil(abs(sweep) / (math.pi / 4))))
            else:
                da = 2.0 * math.acos(max(-1.0, min(1.0, 1.0 - chord_err / ra)))
                n = max(1, int(math.ceil(abs(sweep) / max(da, 1e-3))))
            pts = [(cx + ra * math.cos(a0 + sweep * i / n), cy + ra * math.sin(a0 + sweep * i / n)) for i in range(n + 1)]
            for a, b in zip(pts, pts[1:]):
                segs.append((a[0], a[1], b[0], b[1]))
    return np.array(segs, dtype=float).reshape(-1, 4)


def _any_seg_within_r(S0, S1, P0, P1, r):
    """True if the minimum 2D Euclidean distance between any segment in (S0, S1) and (P0, P1) is <= r."""
    import numpy as np
    if len(S0) == 0 or len(P0) == 0:
        return False
    r2 = r * r
    p_xmin = np.minimum(P0[:, 0], P1[:, 0]) - r
    p_xmax = np.maximum(P0[:, 0], P1[:, 0]) + r
    p_ymin = np.minimum(P0[:, 1], P1[:, 1]) - r
    p_ymax = np.maximum(P0[:, 1], P1[:, 1]) + r
    s_xmin = np.minimum(S0[:, 0], S1[:, 0])
    s_xmax = np.maximum(S0[:, 0], S1[:, 0])
    s_ymin = np.minimum(S0[:, 1], S1[:, 1])
    s_ymax = np.maximum(S0[:, 1], S1[:, 1])
    keep = (s_xmax >= p_xmin.min()) & (s_xmin <= p_xmax.max()) & (s_ymax >= p_ymin.min()) & (s_ymin <= p_ymax.max())
    if not keep.any():
        return False
    S0, S1 = S0[keep], S1[keep]
    s_xmin, s_xmax, s_ymin, s_ymax = s_xmin[keep], s_xmax[keep], s_ymin[keep], s_ymax[keep]

    step = max(1, int(2_000_000 // max(1, len(P0))))
    for s in range(0, len(S0), step):
        e = min(len(S0), s + step)
        ov = ((s_xmax[s:e, None] >= p_xmin[None, :]) & (s_xmin[s:e, None] <= p_xmax[None, :])
              & (s_ymax[s:e, None] >= p_ymin[None, :]) & (s_ymin[s:e, None] <= p_ymax[None, :]))
        ii, jj = np.nonzero(ov)
        if len(ii) == 0:
            continue
        ii = ii + s
        a0x, a0y = S0[ii, 0], S0[ii, 1]
        a1x, a1y = S1[ii, 0], S1[ii, 1]
        b0x, b0y = P0[jj, 0], P0[jj, 1]
        b1x, b1y = P1[jj, 0], P1[jj, 1]
        ux, uy = a1x - a0x, a1y - a0y
        vx, vy = b1x - b0x, b1y - b0y
        denom = ux * vy - uy * vx
        wx, wy = b0x - a0x, b0y - a0y
        with np.errstate(divide="ignore", invalid="ignore"):
            t_a = (wx * vy - wy * vx) / denom
            t_b = (wx * uy - wy * ux) / denom
        if ((np.abs(denom) > 1e-12) & (t_a >= 0) & (t_a <= 1) & (t_b >= 0) & (t_b <= 1)).any():
            return True
        u2 = ux * ux + uy * uy
        v2 = vx * vx + vy * vy
        for (px, py, q0x, q0y, dx, dy, d2) in (
            (a0x, a0y, b0x, b0y, vx, vy, v2),
            (a1x, a1y, b0x, b0y, vx, vy, v2),
            (b0x, b0y, a0x, a0y, ux, uy, u2),
            (b1x, b1y, a0x, a0y, ux, uy, u2),
        ):
            with np.errstate(divide="ignore", invalid="ignore"):
                t = np.where(d2 > 1e-18, np.clip(((px - q0x) * dx + (py - q0y) * dy) / d2, 0.0, 1.0), 0.0)
            rx = px - (q0x + t * dx)
            ry = py - (q0y + t * dy)
            if (rx * rx + ry * ry <= r2).any():
                return True
    return False


def _clip_tri_edges_z(A, B, C, z0, z1):
    """2D XY segments of triangles (A, B, C) clipped to the Z slab [z0, z1], including cut edges."""
    import numpy as np
    sa, sb = [], []
    for P, Q in ((A, B), (B, C), (C, A)):
        zp, zq = P[:, 2], Q[:, 2]
        lo = np.minimum(zp, zq)
        hi = np.maximum(zp, zq)
        ok = (hi >= z0) & (lo <= z1)
        if not ok.any():
            continue
        p, q = P[ok], Q[ok]
        dz = q[:, 2] - p[:, 2]
        nz = np.abs(dz) > 1e-12
        with np.errstate(divide="ignore", invalid="ignore"):
            ta = np.where(nz, (z0 - p[:, 2]) / dz, 0.0)
            tb = np.where(nz, (z1 - p[:, 2]) / dz, 1.0)
        t0 = np.where(nz, np.maximum(0.0, np.minimum(ta, tb)), 0.0)
        t1 = np.where(nz, np.minimum(1.0, np.maximum(ta, tb)), 1.0)
        good = t0 <= t1 + 1e-12
        p, q, t0, t1 = p[good], q[good], t0[good], t1[good]
        sa.append(p[:, :2] + t0[:, None] * (q[:, :2] - p[:, :2]))
        sb.append(p[:, :2] + t1[:, None] * (q[:, :2] - p[:, :2]))
    for zpl in (z0, z1):
        za, zb, zc = A[:, 2], B[:, 2], C[:, 2]
        cab = (za < zpl) != (zb < zpl)
        cbc = (zb < zpl) != (zc < zpl)
        cca = (zc < zpl) != (za < zpl)
        m = (cab.astype(int) + cbc.astype(int) + cca.astype(int)) == 2
        if not m.any():
            continue
        Am, Bm, Cm = A[m], B[m], C[m]
        cab_m, cca_m = cab[m], cca[m]
        with np.errstate(divide="ignore", invalid="ignore"):
            pab = Am[:, :2] + ((zpl - Am[:, 2]) / (Bm[:, 2] - Am[:, 2]))[:, None] * (Bm[:, :2] - Am[:, :2])
            pbc = Bm[:, :2] + ((zpl - Bm[:, 2]) / (Cm[:, 2] - Bm[:, 2]))[:, None] * (Cm[:, :2] - Bm[:, :2])
            pca = Cm[:, :2] + ((zpl - Cm[:, 2]) / (Am[:, 2] - Cm[:, 2]))[:, None] * (Am[:, :2] - Cm[:, :2])
        e0 = np.where(cab_m[:, None], pab, pbc)
        e1 = np.where(cca_m[:, None], pca, pbc)
        sa.append(e0)
        sb.append(e1)
    if not sa:
        return np.zeros((0, 2)), np.zeros((0, 2))
    return np.vstack(sa), np.vstack(sb)


def _level_mesh_prefilter(mesh, lv, slices_zr, pad=0.006):
    """Conservative mesh pre-filter for gouge_check_op ([R124]): returns a bool list (one per
    (z0, z1, r_eff) slice) that is False only when the swept slice is provably disjoint from the
    tessellated part solid (within `pad`). True slices always run exact OpenCascade shape.common()."""
    import numpy as np
    segs = _pieces_to_segs(lv, chord_err=0.004)
    if len(segs) == 0 or not slices_zr:
        return [False] * len(slices_zr)
    P0, P1 = segs[:, :2], segs[:, 2:]
    r_max = max(r for _, _, r in slices_zr) + pad + 0.004
    z_lo = min(z0 for z0, _, _ in slices_zr) - pad
    z_hi = max(z1 for _, z1, _ in slices_zr) + pad
    p_xmin = np.minimum(P0[:, 0], P1[:, 0]) - r_max
    p_xmax = np.maximum(P0[:, 0], P1[:, 0]) + r_max
    p_ymin = np.minimum(P0[:, 1], P1[:, 1]) - r_max
    p_ymax = np.maximum(P0[:, 1], P1[:, 1]) + r_max
    gx0, gx1 = float(p_xmin.min()), float(p_xmax.max())
    gy0, gy1 = float(p_ymin.min()), float(p_ymax.max())

    cand = np.nonzero(
        (mesh.hi[:, 2] >= z_lo) & (mesh.lo[:, 2] <= z_hi)
        & (mesh.hi[:, 0] >= gx0) & (mesh.lo[:, 0] <= gx1)
        & (mesh.hi[:, 1] >= gy0) & (mesh.lo[:, 1] <= gy1)
    )[0]
    # Per-segment XY AABB culling shrinks candidate triangles dramatically on ring/pocket parts
    if len(cand) > 200 and len(P0) <= 600:
        c_lo, c_hi = mesh.lo[cand], mesh.hi[cand]
        keep = np.zeros(len(cand), dtype=bool)
        step = max(1, int(2_000_000 // max(1, len(P0))))
        for s in range(0, len(cand), step):
            e = min(len(cand), s + step)
            ov = ((c_hi[s:e, 0:1] >= p_xmin[None, :]) & (c_lo[s:e, 0:1] <= p_xmax[None, :])
                  & (c_hi[s:e, 1:2] >= p_ymin[None, :]) & (c_lo[s:e, 1:2] <= p_ymax[None, :]))
            keep[s:e] = ov.any(axis=1)
        cand = cand[keep]
    A_lv, B_lv, C_lv = mesh.A[cand], mesh.B[cand], mesh.C[cand]
    lo_lv, hi_lv = mesh.lo[cand], mesh.hi[cand]

    # Precompute vertical ray Z-hits at unique piece endpoints & midpoints once per level
    raw_pts = np.vstack([P0, P1, 0.5 * (P0 + P1)])
    _, uniq_i = np.unique(np.round(raw_pts, 3), axis=0, return_index=True)
    pts_check = raw_pts[uniq_i]
    m_up = np.nonzero(
        (mesh.hi[:, 2] >= z_lo)
        & (mesh.hi[:, 0] >= float(pts_check[:, 0].min())) & (mesh.lo[:, 0] <= float(pts_check[:, 0].max()))
        & (mesh.hi[:, 1] >= float(pts_check[:, 1].min())) & (mesh.lo[:, 1] <= float(pts_check[:, 1].max()))
    )[0]
    ray_pi = np.zeros(0, dtype=int)
    ray_zhit = np.zeros(0, dtype=float)
    if len(m_up):
        Am, Bm, Cm = mesh.A[m_up], mesh.B[m_up], mesh.C[m_up]
        tx0, tx1 = mesh.lo[m_up, 0], mesh.hi[m_up, 0]
        ty0, ty1 = mesh.lo[m_up, 1], mesh.hi[m_up, 1]
        step = max(1, int(2_000_000 // max(1, len(m_up))))
        pi_parts, zh_parts = [], []
        for s in range(0, len(pts_check), step):
            e = min(len(pts_check), s + step)
            ov = ((pts_check[s:e, 0:1] >= tx0[None, :]) & (pts_check[s:e, 0:1] <= tx1[None, :])
                  & (pts_check[s:e, 1:2] >= ty0[None, :]) & (pts_check[s:e, 1:2] <= ty1[None, :]))
            ii, jj = np.nonzero(ov)
            if len(ii) == 0:
                continue
            ii = ii + s
            ax, ay, az = Am[jj, 0], Am[jj, 1], Am[jj, 2]
            v0x, v0y, v0z = Cm[jj, 0] - ax, Cm[jj, 1] - ay, Cm[jj, 2] - az
            v1x, v1y, v1z = Bm[jj, 0] - ax, Bm[jj, 1] - ay, Bm[jj, 2] - az
            v2x, v2y = pts_check[ii, 0] - ax, pts_check[ii, 1] - ay
            denom = v0x * v1y - v0y * v1x
            with np.errstate(divide="ignore", invalid="ignore"):
                u = (v2x * v1y - v2y * v1x) / denom
                v = (v0x * v2y - v0y * v2x) / denom
            ok = (np.abs(denom) > 1e-12) & (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1.0 + 1e-6)
            if ok.any():
                pi_parts.append(ii[ok])
                zh_parts.append(az[ok] + u[ok] * v0z[ok] + v[ok] * v1z[ok])
        if pi_parts:
            ray_pi = np.concatenate(pi_parts)
            ray_zhit = np.concatenate(zh_parts)

    out = []
    for z0, z1, r_eff in slices_zr:
        hit = False
        if len(ray_zhit):
            if ((ray_zhit >= z0 - pad) & (ray_zhit <= z1 + pad)).any():
                hit = True
            else:
                z_mid = 0.5 * (z0 + z1)
                ab = ray_zhit > z_mid
                if ab.any():
                    # Deduplicate hits at the same (point, Z) so rays on a shared triangle edge don't double-count
                    pairs = np.column_stack([ray_pi[ab], np.round(ray_zhit[ab], 4)])
                    uniq_p = np.unique(pairs, axis=0)
                    counts = np.bincount(uniq_p[:, 0].astype(int))
                    if (counts % 2 == 1).any():
                        hit = True
        if not hit and len(cand):
            r_test = r_eff + pad + 0.004
            sub = np.nonzero((hi_lv[:, 2] >= z0 - pad) & (lo_lv[:, 2] <= z1 + pad))[0]
            if len(sub):
                sa, sb = _clip_tri_edges_z(A_lv[sub], B_lv[sub], C_lv[sub], z0 - pad, z1 + pad)
                if _any_seg_within_r(sa, sb, P0, P1, r_test):
                    hit = True
        out.append(hit)
    return out


def _piece_xy_key(pc):
    """Hashable rounded XY signature of a 2D toolpath piece (ignoring Z)."""
    if pc[0] == "line":
        return ("L", round(pc[2][0], 4), round(pc[2][1], 4), round(pc[3][0], 4), round(pc[3][1], 4))
    return ("A", round(pc[2], 4), round(pc[3], 4), round(pc[4], 4), round(pc[5], 4), round(pc[6], 4))


class GougeBudgetExceeded(Exception):
    pass


class GougeState:
    """Shared state of one run's gouge checks: the (design) part, its bounds and the time budget."""

    def __init__(self, shape, stock_top, budget_s=GOUGE_TIME_BUDGET):
        self.shape = shape
        self.bb = shape.BoundBox
        self.stock_top = stock_top
        self.z_cap = max(stock_top, self.bb.ZMax) + 1.0
        self.t0 = time.time()
        self.budget_s = budget_s
        self.boundary = None
        self._mesh = None

    def get_mesh(self):
        if self._mesh is None:
            self._mesh = PartMesh(self.shape, deflection=0.005)
        return self._mesh

    def check_budget(self):
        if time.time() - self.t0 > self.budget_s:
            raise GougeBudgetExceeded()


def _merge_z_intervals(intervals):
    """Merges overlapping or touching [z0, z1] intervals."""
    if not intervals:
        return []
    out = []
    for a, b in sorted(intervals):
        if out and a <= out[-1][1] + 1e-6:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def gouge_check_op(spec, op, tool, st):
    """Gouge result of one generated op (see GOUGE_TOL) and its swept bands for the leftover check.

    The top (cap-reaching) slice of the cutter at level z occupies region(z) x [z, cap]; a higher
    level's slab over XY already swept by lower levels is a subset of theirs, so each level only
    intersects the part with its *new* XY area (exact, and volumes of levels never overlap).
    A conservative tessellated-mesh pre-filter skips 3D OpenCascade booleans for slices provably
    disjoint from the part solid; any slice that may touch the part runs exact `shape.common()`.
    The op's cutter is shrunk by its own tolerance (`toleranceMm`, default GOUGE_TOL).
    Returns (report, bands): report = {id, name, volume (unrounded), volumeMm3, maxDepthMm,
    toleranceMm, locations (largest first), seconds}; bands = [{E, zlo, zhi, shrink, bbox}] (the swept
    prisms as 2D edge arrays, [R126]). Depends only on the op, its tool and `st` ([R133]).
    """
    t_op = time.time()
    shape, bb, z_cap = st.shape, st.bb, st.z_cap
    tol = op_tolerance(spec)
    t_type = str(tool.get("type") or "FLAT").upper()
    is_woodruff = t_type == "WOODRUFF"
    is_face = spec.get("type") == "face"
    vert_corridors = [] if is_woodruff else None
    z_piece_max = max(st.stock_top, bb.ZMax) + 1e-4 if is_face else bb.ZMax - tol
    pieces = [pc for pc in toolpath_pieces(op.Path.Commands, st.stock_top, not is_woodruff, vert_corridors)
              if pc[1] < z_piece_max]
    op_gouges = []
    op_bands = []
    mesh = st.get_mesh()

    # Check collapsed Woodruff vertical plunge/retract corridors as single cylinders ([R124])
    if is_woodruff and vert_corridors:
        r_disc = float(tool["diameterMm"]) / 2.0
        fl = float(tool.get("fluteLengthMm") or 1.0)
        sd = tool.get("shankDiameterMm")
        r_shank = float(sd) / 2.0 if sd else min(r_disc, 8.0) / 2.0
        by_xy = {}
        for x, y, zlo, zhi in vert_corridors:
            if zlo >= bb.ZMax - tol:
                continue
            by_xy.setdefault((round(x, 4), round(y, 4)), []).append((x, y, zlo, min(zhi, z_cap)))
        for _, items in by_xy.items():
            st.check_budget()
            x, y = items[0][0], items[0][1]
            disc_ivs = _merge_z_intervals([(zlo + tol, min(zhi + fl, z_cap)) for _, _, zlo, zhi in items])
            r_eff = r_disc - tol
            if r_eff > 0.01:
                pts_d = _arc_pts(x, y, r_eff, 0.0, 2.0 * math.pi)
                for z0, z1 in disc_ivs:
                    if z1 <= z0 + 1e-6 or z0 >= bb.ZMax or z1 <= bb.ZMin:
                        continue
                    may_hit = _level_mesh_prefilter(mesh, [("line", z0, (x, y), (x, y), True)], [(z0, z1, r_eff)])[0]
                    E_c = _poly_to_2d_edges(pts_d)
                    if len(E_c):
                        op_bands.append(_band(E_c, z0, z1, tol))
                    if may_hit:
                        cyl = Part.makeCylinder(r_eff, z1 - z0, FreeCAD.Vector(x, y, z0), FreeCAD.Vector(0, 0, 1))
                        common = shape.common(cyl)
                        if not common.isNull() and common.Volume > 1e-3:
                            op_gouges.extend(s for s in (common.Solids or [common]) if s.Volume > 1e-3)
            # Shank above the highest disc top of this plunge location up to z_cap
            r_s_eff = r_shank - tol
            z_shank_lo = max(z1 for _, z1 in disc_ivs) if disc_ivs else z_cap
            if r_s_eff > 0.01 and z_cap > z_shank_lo + 1e-6 and z_shank_lo < bb.ZMax:
                pts_s = _arc_pts(x, y, r_s_eff, 0.0, 2.0 * math.pi)
                may_hit = _level_mesh_prefilter(mesh, [("line", z_shank_lo, (x, y), (x, y), True)], [(z_shank_lo, z_cap, r_s_eff)])[0]
                E_s = _poly_to_2d_edges(pts_s)
                if len(E_s):
                    op_bands.append(_band(E_s, z_shank_lo, z_cap, tol))
                if may_hit:
                    cyl = Part.makeCylinder(r_s_eff, z_cap - z_shank_lo, FreeCAD.Vector(x, y, z_shank_lo), FreeCAD.Vector(0, 0, 1))
                    common = shape.common(cyl)
                    if not common.isNull() and common.Volume > 1e-3:
                        op_gouges.extend(s for s in (common.Solids or [common]) if s.Volume > 1e-3)

    if pieces:
        levels = cluster_levels(pieces)
        r_max = float(tool["diameterMm"]) / 2.0
        swept_union = {}  # (h0, radius) of the cap-reaching slice -> 2D union of lower levels
        seen_xy = {}      # (h0, radius) -> set of rounded XY piece keys already unioned at lower Z
        for z, lv in sorted(levels.items()):
            # Filter level pieces to part XY bbox padded by LEFTOVER_RAY_MAX so outside cuts
            # (with stockToLeaveMm > 0 or outside adaptive roughing) are kept in op_bands for
            # leftover_check; _level_mesh_prefilter still skips 3D booleans for non-touching slices.
            xy_pad = LEFTOVER_RAY_MAX
            lv_in = []
            for pc in lv:
                if pc[0] == "line":
                    xs = (pc[2][0], pc[3][0]); ys = (pc[2][1], pc[3][1])
                else:
                    xs = (pc[2] - pc[4], pc[2] + pc[4]); ys = (pc[3] - pc[4], pc[3] + pc[4])
                if (min(xs) - r_max > bb.XMax + xy_pad or max(xs) + r_max < bb.XMin - xy_pad
                        or min(ys) - r_max > bb.YMax + xy_pad or max(ys) + r_max < bb.YMin - xy_pad):
                    continue
                lv_in.append(pc)
            if not lv_in:
                continue

            prof = tool_profile(tool, z_cap - z, spec.get("_coneFineMm"))
            z_slice_max = z_cap - 1e-6 if is_face else bb.ZMax
            active_slices = []
            for si, (h0, h1, rad) in enumerate(prof):
                r_eff = rad - tol
                z0 = z + h0 + (tol if h0 <= 1e-9 else 0.0)
                z1 = min(z + h1, z_cap)
                if r_eff <= 0.01 or z1 <= z0 + 1e-6 or z0 >= z_slice_max or z1 <= bb.ZMin:
                    continue
                active_slices.append((si, h0, h1, rad, r_eff, z0, z1))
            if not active_slices:
                continue

            # Skip cap-reaching single-slice levels whose XY pieces were already swept at a lower Z
            if len(active_slices) == 1:
                si0, h0, _h1, rad, _reff, _z0, z1 = active_slices[0]
                if si0 == len(prof) - 1 and z1 >= z_cap - 1e-6:
                    key = (round(h0, 6), round(rad, 6))
                    prev_xy = seen_xy.get(key)
                    if prev_xy is not None and all(_piece_xy_key(pc) in prev_xy for pc in lv_in):
                        continue

            # Single-slice levels (flat endmills) compute the 2D region first so levels completely
            # covered by lower levels skip the mesh pre-filter; multi-slice tools (chamfer, ball,
            # bull, Woodruff) run the mesh pre-filter once for all slices of the level.
            hit_flags = None
            if len(active_slices) > 1:
                hit_flags = _level_mesh_prefilter(
                    mesh, lv_in, [(z0, z1, r_eff) for _, _, _, _, r_eff, z0, z1 in active_slices],
                )
            for idx_s, (si, h0, h1, rad, r_eff, z0, z1) in enumerate(active_slices):
                st.check_budget()
                is_cap = si == len(prof) - 1 and z1 >= z_cap - 1e-6
                lv_eff = lv_in
                if is_cap:
                    key = (round(h0, 6), round(rad, 6))
                    prev_xy = seen_xy.get(key)
                    if prev_xy is not None:
                        lv_eff = [pc for pc in lv_in if _piece_xy_key(pc) not in prev_xy]
                        if not lv_eff:
                            continue
                polys = []
                for pc in lv_eff:
                    polys.extend(_piece_polys(pc, r_eff))
                if not polys:
                    continue
                region = _union_polys(polys)
                if region.isNull() or not region.Faces:
                    continue
                if is_cap:
                    key = (round(h0, 6), round(rad, 6))
                    seen_xy.setdefault(key, set()).update(_piece_xy_key(pc) for pc in lv_eff)
                    prev = swept_union.get(key)
                    if prev is not None:
                        swept_union[key] = _area_op(prev, region, 0)
                        region = _area_op(region, prev, 1)
                    else:
                        swept_union[key] = region
                faces_new = _faces_over(region, 1e-3)
                if not faces_new:
                    continue
                E = _band_edges(faces_new, 2.0 * tol + 1e-3)
                if len(E):
                    op_bands.append(_band(E, z0, z1, tol))
                if z0 >= bb.ZMax:
                    continue
                may_hit = hit_flags[idx_s] if hit_flags is not None else _level_mesh_prefilter(mesh, lv_eff, [(z0, z1, r_eff)])[0]
                if not may_hit:
                    continue
                solids = []
                for f in faces_new:
                    s = f.extrude(FreeCAD.Vector(0, 0, z1 - z0))
                    s.translate(FreeCAD.Vector(0, 0, z0))
                    solids.append(s)
                swept = solids[0] if len(solids) == 1 else Part.makeCompound(solids)
                common = shape.common(swept)
                if common.isNull() or common.Volume <= 1e-3:
                    continue
                op_gouges.extend(s for s in (common.Solids or [common]) if s.Volume > 1e-3)
    # group touching pieces into gouge locations (volumes of different levels never overlap
    # for the cap slice; lower tip/flute slices may overlap, so the fused volume is used)
    gouge_solids = op_gouges
    if 1 < len(op_gouges) <= 30 and time.time() - st.t0 < st.budget_s - 5.0:
        try:
            fused = op_gouges[0].fuse(op_gouges[1:]).removeSplitter()
            gouge_solids = [s for s in (fused.Solids or [fused]) if s.Volume > 1e-3]
        except Exception:
            log(traceback.format_exc())
    op_vol = 0.0
    op_depth = 0.0
    locations = []
    gouge_solids.sort(key=lambda g: -g.Volume)
    for i, sol in enumerate(gouge_solids):
        com = sol.CenterOfMass
        op_vol += sol.Volume
        depth = None
        if i < GOUGE_DEPTH_SOLIDS:
            if st.boundary is None:
                st.boundary = Part.makeCompound(shape.Faces)
            depth = gouge_depth(sol, st.boundary, tol)
            op_depth = max(op_depth, depth)
        locations.append({
            "opId": spec["id"],
            "opName": str(spec.get("name") or f"Op {spec['id']}"),
            "xMm": round(com.x, 3), "yMm": round(com.y, 3), "zMm": round(com.z, 3),
            "zMinMm": round(sol.BoundBox.ZMin, 3),
            "zMaxMm": round(sol.BoundBox.ZMax, 3),
            "volumeMm3": round(sol.Volume, 4),
            **({"depthMm": round(depth, 3)} if depth is not None else {}),
        })
    log(f"gouge check {spec.get('name')}: {len(pieces)} pieces, {time.time() - st.t0:.2f}s, {op_vol:.3f} mm3, depth {op_depth:.3f}")
    report = {
        "id": spec["id"], "name": str(spec.get("name") or f"Op {spec['id']}"),
        "volume": op_vol, "volumeMm3": round(op_vol, 4), "maxDepthMm": round(op_depth, 3), "toleranceMm": tol,
        "locations": locations, "seconds": round(time.time() - t_op, 2),
    }
    return report, op_bands


def _band(E, z0, z1, shrink):
    return {"E": E, "zlo": z0, "zhi": z1, "shrink": shrink,
            "bbox": (E[:, [0, 2]].min(), E[:, [0, 2]].max(), E[:, [1, 3]].min(), E[:, [1, 3]].max())}


def save_bands(path, bands):
    """Swept bands of one op as .npz (E0..En-1 and an (n, 3) array of zlo, zhi, shrink, [R133])."""
    import numpy as np
    arrays = {f"E{i}": b["E"] for i, b in enumerate(bands)}
    arrays["meta"] = np.array([[b["zlo"], b["zhi"], b["shrink"]] for b in bands], dtype=float).reshape(-1, 3)
    tmp = f"{path}.{os.getpid()}.tmp.npz"
    np.savez(tmp, **arrays)
    os.replace(tmp, path)


def load_bands(path):
    import numpy as np
    with np.load(path) as data:
        meta = data["meta"]
        bands = [_band(np.array(data[f"E{i}"]), float(m[0]), float(m[1]), float(m[2])) for i, m in enumerate(meta)]
    os.utime(path, None)  # least-recently-used eviction ([R133])
    return bands


GOUGE_DEPTH_SOLIDS = 6    # gouge regions (largest first) whose penetration depth is measured
GOUGE_DEPTH_POINTS = 60   # boundary sample points per gouge region


def op_tolerance(spec):
    """The op's verification tolerance in mm ([R126]); default GOUGE_TOL."""
    try:
        t = float(spec.get("toleranceMm"))
        return t if 0.0 < t <= 5.0 else GOUGE_TOL
    except (TypeError, ValueError):
        return GOUGE_TOL


def gouge_depth(sol, boundary, tol):
    """Max penetration of a gouge region into the part: the largest distance from sample points on
    its boundary (vertices and a 3x3 UV grid per face) to the original part surface, plus the
    cutter shrink `tol` (the region was computed with a cutter shrunk by `tol`)."""
    pts = [v.Point for v in sol.Vertexes]
    for f in sol.Faces:
        try:
            u0, u1, v0, v1 = f.ParameterRange
            for i in range(3):
                for j in range(3):
                    u = u0 + (i + 0.5) / 3.0 * (u1 - u0)
                    v = v0 + (j + 0.5) / 3.0 * (v1 - v0)
                    if f.isPartOfDomain(u, v):
                        pts.append(f.valueAt(u, v))
        except Exception:
            pass
    if len(pts) > GOUGE_DEPTH_POINTS:
        step = len(pts) / float(GOUGE_DEPTH_POINTS)
        pts = [pts[int(i * step)] for i in range(GOUGE_DEPTH_POINTS)]
    best = 0.0
    for p in pts:
        try:
            best = max(best, boundary.distToShape(Part.Vertex(p))[0])
        except Exception:
            pass
    return best + tol


# ---- Leftover check ([R126]) -----------------------------------------------------------------
# Remaining material on an op's target faces after the ops simulated together up to it (plus
# context-only earlier ops of the setup), in plan order. Sample points on each target face (UV grid,
# inset from the face boundary) shoot a ray along the outward normal; material ends where the ray
# enters any earlier/current swept band (prism of a cutter region), leaves the stock, or re-enters
# the part. leftover = that distance minus the band's cutter shrink. Expected leftover: the op's
# stockToLeave on non-horizontal faces, 0 on horizontal ones (the generators leave stock radially).
KEEP_TOOL_DOWN_FACTOR = 2.0  # link at depth only when shorter than this many tool diameters (longer links retract)
LEFTOVER_MAX_POINTS_FACE = 400
LEFTOVER_MAX_POINTS_OP = 3000
LEFTOVER_MIN_RES = 0.5
LEFTOVER_RAY_MAX = 20.0
LEFTOVER_LABEL_POINTS = 120  # labelled samples per request (shared by its operations)
LEFTOVER_TIME_BUDGET = 60.0
LEFTOVER_MAX_FACES = 8


class LeftoverBudgetExceeded(Exception):
    pass


def _poly_to_2d_edges(pts):
    import numpy as np
    segs = []
    for a, b in zip(pts, pts[1:]):
        segs.append((a[0], a[1], b[0], b[1]))
    if len(pts) > 1 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 1e-9:
        segs.append((pts[-1][0], pts[-1][1], pts[0][0], pts[0][1]))
    return np.array(segs, dtype=float).reshape(-1, 4)


def _wires_to_2d_edges(wires):
    import numpy as np
    segs = []
    for w in wires:
        pts = []
        for e in w.OrderedEdges:
            if type(e.Curve).__name__ == "Line":
                vs = e.Vertexes
                if len(vs) >= 2:
                    a, b = (vs[-1].Point, vs[0].Point) if e.Orientation == "Reversed" else (vs[0].Point, vs[-1].Point)
                    if not pts:
                        pts.append((a.x, a.y))
                    pts.append((b.x, b.y))
                    continue
            dpts = e.discretize(Deflection=0.002)
            if e.Orientation == "Reversed":
                dpts = list(reversed(dpts))
            for p in dpts:
                if not pts or abs(p.x - pts[-1][0]) + abs(p.y - pts[-1][1]) > 1e-9:
                    pts.append((p.x, p.y))
        for a, b in zip(pts, pts[1:]):
            segs.append((a[0], a[1], b[0], b[1]))
        if len(pts) > 1 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 1e-9:
            segs.append((pts[-1][0], pts[-1][1], pts[0][0], pts[0][1]))
    return np.array(segs, dtype=float).reshape(-1, 4)


def _band_edges(faces_list, min_hole_span=0.0):
    import numpy as np
    segs = []
    for f in faces_list:
        outer = f.OuterWire if min_hole_span > 0.0 else None
        for w in f.Wires:
            if outer is not None and not w.isSame(outer):
                wbb = w.BoundBox
                if wbb.XLength <= min_hole_span and wbb.YLength <= min_hole_span:
                    continue  # shrink-artifact pinhole (<= 2*tol) covered by the unshrunk cutter
            pts = w.discretize(Deflection=0.002)
            if not pts:
                for e in w.Edges:
                    vs = e.Vertexes
                    if len(vs) >= 2:
                        segs.append((vs[0].Point.x, vs[0].Point.y, vs[-1].Point.x, vs[-1].Point.y))
                continue
            for a, b in zip(pts, pts[1:]):
                segs.append((a.x, a.y, b.x, b.y))
            if len(pts) > 1 and (pts[0] - pts[-1]).Length > 1e-9:
                segs.append((pts[-1].x, pts[-1].y, pts[0].x, pts[0].y))
    return np.array(segs, dtype=float).reshape(-1, 4)


def _pip(P, E):
    """Even-odd point-in-polygon of 2D points P (n,2) against edges E (m,4)."""
    import numpy as np
    out = np.zeros(len(P), dtype=bool)
    if len(P) == 0 or len(E) == 0:
        return out
    x1, y1, x2, y2 = E[:, 0], E[:, 1], E[:, 2], E[:, 3]
    step = max(1, int(3e6 // len(E)))
    for s in range(0, len(P), step):
        px = P[s:s + step, 0:1]
        py = P[s:s + step, 1:2]
        cond = (y1 > py) != (y2 > py)
        with np.errstate(divide="ignore", invalid="ignore"):
            xi = x1 + (py - y1) * (x2 - x1) / (y2 - y1)
        out[s:s + step] = (np.count_nonzero(cond & (px < xi), axis=1) % 2) == 1
    return out


def _first_hit(A, B, E):
    """Smallest s in [0, 1] where segment A + s (B - A) crosses an edge of E; inf when none."""
    import numpy as np
    res = np.full(len(A), np.inf)
    if len(A) == 0 or len(E) == 0:
        return res
    x1, y1 = E[:, 0], E[:, 1]
    ex, ey = E[:, 2] - x1, E[:, 3] - y1
    step = max(1, int(3e6 // len(E)))
    for s0 in range(0, len(A), step):
        ax = A[s0:s0 + step, 0:1]
        ay = A[s0:s0 + step, 1:2]
        dx = B[s0:s0 + step, 0:1] - ax
        dy = B[s0:s0 + step, 1:2] - ay
        denom = dx * ey - dy * ex
        wx = x1 - ax
        wy = y1 - ay
        with np.errstate(divide="ignore", invalid="ignore"):
            s = (wx * ey - wy * ex) / denom
            u = (wx * dy - wy * dx) / denom
        ok = (np.abs(denom) > 1e-15) & (s >= 0) & (s <= 1) & (u >= 0) & (u <= 1)
        res[s0:s0 + step] = np.where(ok, s, np.inf).min(axis=1)
    return res


def _band_entry(P, N, band):
    """Ray parameter where rays P + t N (t in [0, RAY_MAX]) first enter a band; inf when never."""
    import numpy as np
    E, zlo, zhi, bbox = band["E"], band["zlo"], band["zhi"], band["bbox"]
    n = len(P)
    t = np.full(n, np.inf)
    nz = N[:, 2]
    flat = np.abs(nz) < 1e-9
    inz = (P[:, 2] >= zlo) & (P[:, 2] <= zhi)
    with np.errstate(divide="ignore", invalid="ignore"):
        ta = (zlo - P[:, 2]) / nz
        tb = (zhi - P[:, 2]) / nz
    lo = np.where(flat, np.where(inz, 0.0, np.inf), np.minimum(ta, tb))
    hi = np.where(flat, np.where(inz, LEFTOVER_RAY_MAX, -np.inf), np.maximum(ta, tb))
    lo = np.maximum(lo, 0.0)
    hi = np.minimum(hi, LEFTOVER_RAY_MAX)
    valid = lo <= hi
    if not valid.any():
        return t
    A = P[:, :2] + np.where(np.isfinite(lo), lo, 0.0)[:, None] * N[:, :2]
    B = P[:, :2] + np.where(np.isfinite(hi), hi, 0.0)[:, None] * N[:, :2]
    x0, x1, y0, y1 = bbox
    near = valid & ~((np.maximum(A[:, 0], B[:, 0]) < x0) | (np.minimum(A[:, 0], B[:, 0]) > x1)
                     | (np.maximum(A[:, 1], B[:, 1]) < y0) | (np.minimum(A[:, 1], B[:, 1]) > y1))
    idx = np.nonzero(near)[0]
    if len(idx) == 0:
        return t
    Ai, Bi = A[idx], B[idx]
    inside = _pip(Ai, E)
    s = _first_hit(Ai, Bi, E)
    ti = np.where(inside, lo[idx], lo[idx] + s * (hi[idx] - lo[idx]))
    t[idx] = ti
    return t


def _stock_exit(P, N, stock):
    """Ray parameter where rays leave the raw stock (box, cylinder or tube) in work coordinates."""
    import numpy as np
    t = np.full(len(P), np.inf)
    mn, mx = stock["min"], stock["max"]
    axes = (2,) if stock["round"] else (0, 1, 2)
    for k in axes:
        nk = N[:, k]
        with np.errstate(divide="ignore", invalid="ignore"):
            tk = np.where(nk > 1e-12, (mx[k] - P[:, k]) / nk, np.where(nk < -1e-12, (mn[k] - P[:, k]) / nk, np.inf))
        t = np.minimum(t, tk)
    if stock["round"]:
        cx, cy = stock["center"]
        qx, qy = P[:, 0] - cx, P[:, 1] - cy
        dx, dy = N[:, 0], N[:, 1]
        a = dx * dx + dy * dy
        b = 2 * (qx * dx + qy * dy)
        for radius, outer in ((stock["r"], True), (stock.get("ri"), False)):
            if not radius:
                continue
            c = qx * qx + qy * qy - radius * radius
            disc = b * b - 4 * a * c
            with np.errstate(divide="ignore", invalid="ignore"):
                root = np.sqrt(np.maximum(disc, 0.0))
                tr = (-b + root) / (2 * a) if outer else (-b - root) / (2 * a)
            ok = (a > 1e-12) & (disc >= 0) & (tr >= 0)
            t = np.minimum(t, np.where(ok, tr, np.inf))
    return np.maximum(t, 0.0)


def _face_uv_edges(face):
    """Watertight 2D pcurve segments (m, 4) of `face.Wires` in (u, v) space, or None if unavailable."""
    import numpy as np
    segs = []
    for w in face.Wires:
        ordered = list(w.OrderedEdges)
        if not ordered:
            continue
        loop = []
        for e in ordered:
            res = face.curveOnSurface(e)
            if not res:
                return None
            c2d, f0, f1 = res
            cname = type(c2d).__name__
            n = 1 if "Line" in cname else max(12, min(64, int(math.ceil(e.Length / 0.25))))
            rev = e.Orientation == "Reversed"
            ks = range(n, -1, -1) if rev else range(n + 1)
            pts = [(c2d.value(f0 + (f1 - f0) * k / n)) for k in ks]
            for j, p in enumerate(pts):
                if j == 0 and loop:
                    continue  # snap seamlessly to previous edge's end vertex (avoids 1e-16 ray gaps)
                loop.append((float(p.x), float(p.y)))
        if len(loop) >= 2:
            # Close loop exactly onto loop[0]
            if math.hypot(loop[-1][0] - loop[0][0], loop[-1][1] - loop[0][1]) < 1e-3:
                loop[-1] = loop[0]
            else:
                loop.append(loop[0])
            for a, b in zip(loop, loop[1:]):
                if abs(a[0] - b[0]) + abs(a[1] - b[1]) > 1e-12:
                    segs.append((a[0], a[1], b[0], b[1]))
    return np.array(segs, dtype=float).reshape(-1, 4) if segs else None


def sample_face(face, inset, max_pts):
    """UV grid samples (point, outward normal) inside `face`, at least `inset` mm from its boundary.
    Uses vectorized 2D UV pcurve point-in-polygon when available (falling back to isPartOfDomain).
    Returns (samples, resolution mm)."""
    import numpy as np
    u0, u1, v0, v1 = face.ParameterRange

    def length(fixed_u, a, b):
        tot = 0.0
        prev = None
        for i in range(17):
            w = a + (b - a) * i / 16.0
            p = face.valueAt(fixed_u, w) if fixed_u is not None else face.valueAt(w, vm)
            if prev is not None:
                tot += (p - prev).Length
            prev = p
        return tot

    um, vm = (u0 + u1) / 2.0, (v0 + v1) / 2.0
    lu = max(length(None, u0, u1), 1e-6)
    lv = max(length(um, v0, v1), 1e-6)
    res = max(LEFTOVER_MIN_RES, math.sqrt(max(face.Area, 1e-6) / max_pts))
    nu = max(1, int(math.ceil(lu / res)))
    nv = max(1, int(math.ceil(lv / res)))
    while nu * nv > 4 * max_pts:
        res *= 1.25
        nu = max(1, int(math.ceil(lu / res)))
        nv = max(1, int(math.ceil(lv / res)))
    du = inset * (u1 - u0) / lu
    dv = inset * (v1 - v0) / lv

    # Fast vectorized UV-pcurve domain test (avoids thousands of slow OCC isPartOfDomain calls)
    E_uv = None
    try:
        surf = face.Surface
        u_per = surf.uPeriod() if hasattr(surf, "isUPeriodic") and surf.isUPeriodic() else 0.0
        v_per = surf.vPeriod() if hasattr(surf, "isVPeriodic") and surf.isVPeriodic() else 0.0
        E_uv = _face_uv_edges(face)
    except Exception:
        E_uv = None
        u_per = v_per = 0.0

    if E_uv is not None and len(E_uv) >= 3:
        us = u0 + (np.arange(nu) + 0.5) * (u1 - u0) / nu
        vs = v0 + (np.arange(nv) + 0.5) * (v1 - v0) / nv
        uu, vv = np.meshgrid(us, vs, indexing="ij")
        uv = np.column_stack([uu.ravel(), vv.ravel()])
        idx = np.nonzero(_pip(uv, E_uv))[0]
        if len(idx):
            sub = uv[idx]
            e_u0, e_u1 = float(E_uv[:, [0, 2]].min()), float(E_uv[:, [0, 2]].max())
            e_v0, e_v1 = float(E_uv[:, [1, 3]].min()), float(E_uv[:, [1, 3]].max())
            u_full_wrap = u_per > 0 and abs((e_u1 - e_u0) - u_per) < 1e-3
            v_full_wrap = v_per > 0 and abs((e_v1 - e_v0) - v_per) < 1e-3
            for off_u, off_v in ((-du, 0.0), (du, 0.0), (0.0, -dv), (0.0, dv)):
                if len(idx) == 0:
                    break
                sh = sub + np.array([off_u, off_v])
                if u_full_wrap and off_u != 0.0:
                    sh[:, 0] = e_u0 + np.mod(sh[:, 0] - e_u0, u_per)
                if v_full_wrap and off_v != 0.0:
                    sh[:, 1] = e_v0 + np.mod(sh[:, 1] - e_v0, v_per)
                keep = _pip(sh, E_uv)
                idx = idx[keep]
                sub = sub[keep]
        if len(idx) > max_pts:
            step = len(idx) / float(max_pts)
            idx = idx[[int(k * step) for k in range(max_pts)]]
        out = []
        for k in idx:
            u, v = float(uv[k, 0]), float(uv[k, 1])
            try:
                out.append((face.valueAt(u, v), face.normalAt(u, v)))
            except Exception:
                pass
        return out, res

    out = []
    for i in range(nu):
        u = u0 + (i + 0.5) * (u1 - u0) / nu
        for j in range(nv):
            v = v0 + (j + 0.5) * (v1 - v0) / nv
            if not (face.isPartOfDomain(u, v) and face.isPartOfDomain(u - du, v) and face.isPartOfDomain(u + du, v)
                    and face.isPartOfDomain(u, v - dv) and face.isPartOfDomain(u, v + dv)):
                continue
            try:
                out.append((face.valueAt(u, v), face.normalAt(u, v)))
            except Exception:
                pass
    if len(out) > max_pts:
        step = len(out) / float(max_pts)
        out = [out[int(k * step)] for k in range(max_pts)]
    return out, res


class _ShapeIndex:
    """O(1) edge-index and face-edge adjacency index built once per loaded shape."""

    def __init__(self, shape, faces):
        self.edges = list(shape.Edges)
        self.buckets = {}
        for i, e in enumerate(self.edges, 1):
            self.buckets.setdefault(self._key(e), []).append((i, e))
        self.face_edges = {}
        self.edge_faces = {}
        for fi, f in enumerate(faces, 1):
            eids = set()
            for fe in f.Edges:
                eid = self.edge_index(fe)
                if eid is not None:
                    eids.add(eid)
                    self.edge_faces.setdefault(eid, []).append(fi)
            self.face_edges[fi] = eids

    @staticmethod
    def _key(e):
        c = e.CenterOfMass
        return (round(e.Length, 3), round(c.x, 2), round(c.y, 2), round(c.z, 2))

    def edge_index(self, edge):
        c = edge.CenterOfMass
        k0 = (round(edge.Length, 3), round(c.x, 2), round(c.y, 2), round(c.z, 2))
        for i, e in self.buckets.get(k0, ()):
            if e.isSame(edge):
                return i
        # Check neighbouring buckets in case of rounding boundary
        l0 = round(edge.Length, 3)
        cx, cy, cz = round(c.x, 2), round(c.y, 2), round(c.z, 2)
        for dl in (0.0, -0.001, 0.001):
            for dx in (0.0, -0.01, 0.01):
                for dy in (0.0, -0.01, 0.01):
                    for dz in (0.0, -0.01, 0.01):
                        if dl == dx == dy == dz == 0.0:
                            continue
                        for i, e in self.buckets.get((round(l0 + dl, 3), round(cx + dx, 2), round(cy + dy, 2), round(cz + dz, 2)), ()):
                            if e.isSame(edge):
                                return i
        for i, e in enumerate(self.edges, 1):
            if e.isSame(edge):
                return i
        return None

    def find_by_geom(self, edge, allowed_ids):
        """Matches a sortEdges copy back to an original 1-based edge index in `allowed_ids`."""
        c = edge.CenterOfMass
        l0 = round(edge.Length, 3)
        cx, cy, cz = round(c.x, 2), round(c.y, 2), round(c.z, 2)
        for dl in (0.0, -0.001, 0.001):
            for dx in (0.0, -0.01, 0.01):
                for dy in (0.0, -0.01, 0.01):
                    for dz in (0.0, -0.01, 0.01):
                        for i, e in self.buckets.get((round(l0 + dl, 3), round(cx + dx, 2), round(cy + dy, 2), round(cz + dz, 2)), ()):
                            if i in allowed_ids and abs(e.Length - edge.Length) < 1e-6 and e.CenterOfMass.distanceToPoint(c) < 1e-6:
                                return e
        return next(self.edges[i - 1] for i in allowed_ids
                    if abs(self.edges[i - 1].Length - edge.Length) < 1e-6
                    and self.edges[i - 1].CenterOfMass.distanceToPoint(c) < 1e-6)


_ACTIVE_SHAPE_INDEX = None


def _faces_sharing(shape, faces, edge, exclude=None):
    idx = _ACTIVE_SHAPE_INDEX
    if idx is not None:
        eid = idx.edge_index(edge)
        if eid is not None:
            fids = idx.edge_faces.get(eid, ())
            return [fi for fi in fids if exclude is None or fi != exclude]
    out = []
    for i, f in enumerate(faces, 1):
        if exclude is not None and i == exclude:
            continue
        if any(edge.isSame(e) for e in f.Edges):
            out.append(i)
    return out


def target_faces(spec, faces, shape, edge_objs):
    """1-based ids of the faces an operation finishes ([R126]): its faceIds (a contour's or outside
    adaptive's horizontal outline face is replaced by the walls hanging from that outline on the cut
    side; a pocket, slot, or inside adaptive floor adds the walls rising from it) plus the walls
    hanging from its edges (and, for pockets/slots/inside adaptive, the floors at their foot)."""
    t_type = spec["type"]
    ids = set()
    face_ids = [int(i) for i in spec.get("faceIds", []) if 1 <= int(i) <= len(faces)]
    if t_type == "face":
        if face_ids:
            return sorted(set(face_ids))
        z_top = shape.BoundBox.ZMax
        return sorted(
            i for i, f in enumerate(faces, 1)
            if is_horizontal_plane(f, +1) and abs(f.BoundBox.ZMax - z_top) < 0.05
        )
    default_side = "inside" if t_type == "adaptive" else "outside"
    side = str(spec.get("side") or default_side).lower()
    is_inside_clear = t_type in ("pocket", "slot") or (t_type == "adaptive" and side == "inside")
    is_outside_outline = t_type == "contour" or (t_type == "adaptive" and side == "outside")
    for fid in face_ids:
        f = faces[fid - 1]
        fz = f.BoundBox.ZMax
        if is_outside_outline and is_horizontal_plane(f):
            # Inside contour on a pocket floor face (walls rising from OuterWire): target those
            # rising walls rather than any downward through-bore opening.
            if t_type == "contour" and side == "inside" and is_horizontal_plane(f, 1):
                rising_outer = set()
                for e in f.OuterWire.Edges:
                    for g in _faces_sharing(shape, faces, e, exclude=fid):
                        gf = faces[g - 1]
                        if not is_horizontal_plane(gf) and gf.BoundBox.ZMax > fz + 0.05:
                            rising_outer.add(g)
                if rising_outer:
                    ids.update(rising_outer)
                    for e in f.Edges:
                        for g in _faces_sharing(shape, faces, e, exclude=fid):
                            gf = faces[g - 1]
                            if not is_horizontal_plane(gf) and gf.BoundBox.ZMax > fz + 0.05:
                                ids.add(g)
                    continue
            inner = [w for w in f.Wires if not w.isSame(f.OuterWire)]
            wires = inner if (t_type == "contour" and side == "inside" and inner) else [f.OuterWire]
            found_hanging = False
            for w in wires:
                for e in w.Edges:
                    for g in _faces_sharing(shape, faces, e, exclude=fid):
                        gf = faces[g - 1]
                        if not is_horizontal_plane(gf) and gf.BoundBox.ZMin < fz - 0.05:
                            ids.add(g)
                            found_hanging = True
            if not found_hanging and t_type == "adaptive":
                for e in f.OuterWire.Edges:
                    for g in _faces_sharing(shape, faces, e, exclude=fid):
                        gf = faces[g - 1]
                        if not is_horizontal_plane(gf) and gf.BoundBox.ZMax > fz + 0.05:
                            ids.add(g)
            continue
        ids.add(fid)
        if is_inside_clear and is_horizontal_plane(f, 1):
            for e in f.Edges:
                for g in _faces_sharing(shape, faces, e, exclude=fid):
                    gf = faces[g - 1]
                    if not is_horizontal_plane(gf) and gf.BoundBox.ZMax > fz + 0.05:
                        ids.add(g)
    for e in edge_objs or []:
        ez = e.BoundBox.ZMax
        for g in _faces_sharing(shape, faces, e):
            gf = faces[g - 1]
            if is_horizontal_plane(gf) or gf.BoundBox.ZMin >= ez - 0.05 or gf.BoundBox.ZMax > ez + 0.05:
                continue
            ids.add(g)
            if is_inside_clear:
                for e2 in gf.Edges:
                    if abs(e2.BoundBox.ZMax - gf.BoundBox.ZMin) > 0.05:
                        continue
                    for h in _faces_sharing(shape, faces, e2, exclude=g):
                        if is_horizontal_plane(faces[h - 1], 1):
                            ids.add(h)
    return sorted(ids)


class PartMesh:
    """Triangle mesh of the finished part (work coordinates) for exact ray/part intersections:
    vectorized Moller-Trumbore with per-chunk bounding-box culling ([R126])."""

    def __init__(self, shape, deflection=0.01):
        import numpy as np
        pts, tris = shape.tessellate(deflection)
        V = np.array([[p.x, p.y, p.z] for p in pts], dtype=float)
        T = np.array(tris, dtype=int).reshape(-1, 3)
        self.A = V[T[:, 0]]
        self.B = V[T[:, 1]]
        self.C = V[T[:, 2]]
        self.lo = np.minimum(np.minimum(self.A, self.B), self.C)
        self.hi = np.maximum(np.maximum(self.A, self.B), self.C)
        self.E1 = self.B - self.A
        self.E2 = self.C - self.A

    def first_hit(self, P, D, t_min, t_max, chunk=48):
        """Smallest t in (t_min, t_max] where rays P + t D hit the part; inf when none."""
        import numpy as np
        n = len(P)
        out = np.full(n, np.inf)
        if n == 0:
            return out
        order = np.lexsort((P[:, 1], P[:, 0]))
        for s in range(0, n, chunk):
            idx = order[s:s + chunk]
            p, d, tmax = P[idx], D[idx], np.broadcast_to(t_max, (n,))[idx] if np.ndim(t_max) else np.full(len(idx), t_max)
            a = p + t_min * d
            b = p + tmax[:, None] * d
            lo = np.minimum(a, b).min(axis=0) - 1e-6
            hi = np.maximum(a, b).max(axis=0) + 1e-6
            m = np.nonzero(np.all(self.hi >= lo, axis=1) & np.all(self.lo <= hi, axis=1))[0]
            if len(m) == 0:
                continue
            A, E1, E2 = self.A[m], self.E1[m], self.E2[m]
            dd = d[:, None, :]
            pvec = np.cross(dd, E2[None, :, :])
            det = np.einsum('ijk,jk->ij', pvec, E1)
            with np.errstate(divide='ignore', invalid='ignore'):
                inv = 1.0 / det
                tvec = p[:, None, :] - A[None, :, :]
                u = np.einsum('ijk,ijk->ij', tvec, pvec) * inv
                qvec = np.cross(tvec, E1[None, :, :])
                v = np.einsum('ijk,ik->ij', qvec, d) * inv
                t = np.einsum('ijk,jk->ij', qvec, E2) * inv
                ok = (np.abs(det) > 1e-12) & (u >= -1e-9) & (v >= -1e-9) & (u + v <= 1 + 1e-9) & (t > t_min) & (t <= tmax[:, None])
            out[idx] = np.where(ok, t, np.inf).min(axis=1)
        return out


def _wpercentile(values, weights, q):
    """Weighted percentile (q in 0..100) of `values`."""
    import numpy as np
    if len(values) == 0:
        return 0.0
    o = np.argsort(values)
    v, w = values[o], weights[o]
    c = np.cumsum(w)
    c = c / c[-1]
    return float(v[min(len(v) - 1, int(np.searchsorted(c, q / 100.0)))])


LEFTOVER_ROBUST_Q = 99.0   # robust max: area-weighted 99th percentile of the samples
LEFTOVER_REENTRY_MIN = 0.05  # part hits closer than this are the sample's own (tessellated) face


def _sample_targets(faces, targets, leave, z_min, max_points, expected_for=None, sample_cache=None, axial_leave=False):
    """Samples target faces -> dict of numpy arrays (P, N, face id, expected, weight, kind index) and
    per-face metadata."""
    import numpy as np
    total_area = sum(faces[fid - 1].Area for fid in targets) or 1.0
    Ps, Ns, F, X, W, K = [], [], [], [], [], []
    meta = {}
    kinds = ("floor", "ceiling", "wall", "slope")
    for fid in targets:
        f = faces[fid - 1]
        try:
            n_mid = f.normalAt(*[(a + b) / 2.0 for a, b in (f.ParameterRange[0:2], f.ParameterRange[2:4])])
        except Exception:
            n_mid = FreeCAD.Vector(0, 0, 0)
        kind = "floor" if n_mid.z > 0.95 else "ceiling" if n_mid.z < -0.95 else "wall" if abs(n_mid.z) < 0.05 else "slope"
        horizontal = kind in ("floor", "ceiling")
        if expected_for:
            expected, inset_leave = expected_for(fid, kind)
        else:
            expected = (leave if kind == "floor" else 0.0) if axial_leave else (0.0 if horizontal else leave)
            inset_leave = 0.0 if axial_leave else (leave if horizontal else 0.0)
        inset = 0.1 + inset_leave
        budget = int(max(30, min(LEFTOVER_MAX_POINTS_FACE, max_points * f.Area / total_area)))
        ckey = (fid, round(inset, 4), budget)
        if sample_cache is not None and ckey in sample_cache:
            samples, res = sample_cache[ckey]
        else:
            samples, res = sample_face(f, inset, budget)
            if sample_cache is not None:
                sample_cache[ckey] = (samples, res)
        if z_min is not None:
            z_lo = z_min - 1e-6 if horizontal else z_min + inset
            samples = [s for s in samples if s[0].z >= z_lo]
        if not samples:
            continue
        meta[fid] = {"kind": kind, "expected": expected, "res": res}
        for p, n in samples:
            Ps.append((p.x, p.y, p.z))
            Ns.append((n.x, n.y, n.z))
            F.append(fid)
            X.append(expected)
            W.append(res * res)
            K.append(kinds.index(kind))
    if not Ps:
        return None, meta
    N = np.array(Ns, dtype=float)
    nl = np.linalg.norm(N, axis=1)
    N = N / np.where(nl > 0, nl, 1.0)[:, None]
    return {"P": np.array(Ps, dtype=float), "N": N, "F": np.array(F), "X": np.array(X), "W": np.array(W),
            "K": np.array(K)}, meta


def _thickness(S, bands, stock, mesh):
    """Material thickness along each sample's outward normal: until the ray enters a swept band
    (minus that band's cutter shrink), leaves the raw stock, or re-enters the finished part."""
    import numpy as np
    P, N = S["P"], S["N"]
    t = np.minimum(_stock_exit(P, N, stock), LEFTOVER_RAY_MAX)
    shrink = np.zeros(len(P))
    for band in bands:
        tb = _band_entry(P, N, band)
        better = tb < t
        t = np.where(better, tb, t)
        shrink = np.where(better, band["shrink"], shrink)
    hit = mesh.first_hit(P, N, LEFTOVER_REENTRY_MIN, t)
    reentry = hit < t
    t = np.where(reentry, hit, t)
    shrink = np.where(reentry, 0.0, shrink)
    return t, shrink


def _face_rows(S, left, own, over, under, labels, meta, tol, resolved=None):
    import numpy as np
    rows = []
    for fid, m in meta.items():
        sel = S["F"] == fid
        if not sel.any():
            continue
        own_f = sel & own
        lf = left[sel]
        lo = left[own_f] if own_f.any() else np.zeros(1)
        wo = S["W"][own_f] if own_f.any() else np.ones(1)
        n_own = max(1, int(own_f.sum()))
        res_over = sel & over & own
        lab = labels.get(fid, {"rest": 0, "undercut": 0, "n": 0})
        share = (lambda c: round(100.0 * c / lab["n"], 1)) if lab["n"] else (lambda c: 0.0)
        worst = int(np.nonzero(sel)[0][int(np.argmax(lf))])
        rows.append({
            "faceId": fid,
            "kind": m["kind"],
            "expectedMm": round(m["expected"], 3),
            "samples": int(sel.sum()),
            "resolutionMm": round(m["res"], 2),
            "maxMm": round(float(lf.max()), 3),
            "robustMaxMm": round(_wpercentile(lo, wo, LEFTOVER_ROBUST_Q), 3),
            "meanMm": round(float(np.average(lo, weights=wo)), 3),
            "minMm": round(float(lf.min()), 3),
            "inTolPercent": round(100.0 * np.count_nonzero(own_f & ~over & ~under) / n_own, 1),
            "overPercent": round(100.0 * np.count_nonzero(res_over) / n_own, 1),
            "underPercent": round(100.0 * np.count_nonzero(own_f & under) / n_own, 1),
            "leftForLaterPercent": round(100.0 * np.count_nonzero(sel & ~own) / int(sel.sum()), 1),
            "restPercent": share(lab["rest"]),
            "undercutPercent": share(lab["undercut"]),
            "worst": {"xMm": round(float(S["P"][worst, 0]), 3), "yMm": round(float(S["P"][worst, 1]), 3),
                      "zMm": round(float(S["P"][worst, 2]), 3), "leftoverMm": round(float(left[worst]), 3)},
            "_w": float(S["W"][own_f].sum()),
        })
    return rows


def _label(shape, mesh, S, idx, left, tool_of, tol, stock_top, labels, budget_end):
    """Labels residual over-tolerance samples. `tool_of(face id)` -> (radius, type) of the cutter
    that finishes the face. Vertical cutters: undercut (the part lies straight above the sample) or
    rest (a tangent cutter column of the tool radius would cut the part, or a flat cutter on a
    slope). A Woodruff/undercut disc already reaches under overhangs and its generator stays
    collision-free, so whatever it leaves is rest material it cannot reach (e.g. concave fillets
    smaller than the disc radius)."""
    import numpy as np
    if len(idx) == 0:
        return
    P, N, F, K = S["P"], S["N"], S["F"], S["K"]
    # undercut: vertical ray just off the surface hits the part below the stock top (vectorized)
    up = np.tile(np.array([0.0, 0.0, 1.0]), (len(idx), 1))
    start = P[idx] + N[idx] * 0.05 + up * 0.05
    tmax = np.maximum(stock_top + 1.0 - start[:, 2], 0.0)
    hit = mesh.first_hit(start, up, 1e-6, tmax)
    for j, k in enumerate(idx):
        fid = int(F[k])
        tool_r, tool_type = tool_of(fid)
        lab = labels.setdefault(fid, {"rest": 0, "undercut": 0, "n": 0})
        lab["n"] += 1
        if tool_type == "WOODRUFF":
            lab["rest"] += 1
        elif np.isfinite(hit[j]):
            lab["undercut"] += 1
        elif K[k] == 3 and tool_type == "FLAT":
            lab["rest"] += 1
        elif time.time() < budget_end and _is_rest(shape, P[k], N[k], tool_r, tol, stock_top):
            lab["rest"] += 1


def _is_rest(shape, p, n, tool_r, tol, stock_top):
    """True when a cutter of radius `tool_r` placed tangent to the point (its column from one radius
    above the point upward) would cut into the part; floor-like points also try the column shifted
    away from the nearest part point (a flat cutter covers them from up to one radius away)."""
    if tool_r <= 0:
        return False
    V = FreeCAD.Vector
    p0 = V(float(p[0]), float(p[1]), float(p[2]))
    nv = V(float(n[0]), float(n[1]), float(n[2]))
    top = max(stock_top, p0.z) + 1.0
    hz = math.hypot(nv.x, nv.y)
    wall_like = abs(nv.z) < 0.7 and hz > 1e-9
    cx, cy = (p0.x + nv.x / hz * tool_r, p0.y + nv.y / hz * tool_r) if wall_like else (p0.x, p0.y)
    lo_z = min(p0.z + tool_r, top - 1e-3)
    try:
        dist = shape.distToShape(Part.makeLine(V(cx, cy, lo_z), V(cx, cy, top)))
        d = dist[0]
        if d < tool_r - 2 * tol and not wall_like:
            q = dist[1][0][0]  # (point on the part, point on the column)
            ax, ay = cx - q.x, cy - q.y
            al = math.hypot(ax, ay)
            if al > 1e-9:
                shift = min(tool_r - 2 * tol, tool_r - d + 2 * tol)
                cx2, cy2 = cx + ax / al * shift, cy + ay / al * shift
                d = max(d, shape.distToShape(Part.makeLine(V(cx2, cy2, lo_z), V(cx2, cy2, top)))[0])
    except Exception:
        return False
    return d < tool_r - 2 * tol


def _summary(base, S, left, own, over, under, rows, excess):
    import numpy as np
    W = S["W"]
    w_own = W[own]
    n_w = float(w_own.sum()) or 1.0
    res_over = over & own
    over_w = float(W[res_over].sum())
    worst = int(np.argmax(left))
    by_kind = lambda kind: float(W[res_over & (S["K"] == kind)].sum())
    rest_w = sum(r["restPercent"] * r["overPercent"] * r["_w"] for r in rows)
    undercut_w = sum(r["undercutPercent"] * r["overPercent"] * r["_w"] for r in rows)
    over_rows_w = sum(r["overPercent"] * r["_w"] for r in rows)
    return {
        **base,
        "checked": True,
        "faceCount": len(rows),
        "samples": int(len(left)),
        "resolutionMm": round(max(r["resolutionMm"] for r in rows), 2),
        "maxMm": round(float(left.max()), 3),
        "worst": {"faceId": int(S["F"][worst]), "xMm": round(float(S["P"][worst, 0]), 3), "yMm": round(float(S["P"][worst, 1]), 3),
                  "zMm": round(float(S["P"][worst, 2]), 3), "leftoverMm": round(float(left[worst]), 3)},
        "robustMaxMm": round(_wpercentile(left[own], w_own, LEFTOVER_ROBUST_Q), 3) if own.any() else 0.0,
        "robustExcessMm": round(_wpercentile(excess[own], w_own, LEFTOVER_ROBUST_Q), 3) if own.any() else 0.0,
        "robustUnderMm": round(_wpercentile(excess[own], w_own, 100.0 - LEFTOVER_ROBUST_Q), 3) if own.any() else 0.0,
        "meanMm": round(float(np.average(left[own], weights=w_own)), 3) if own.any() else 0.0,
        "inTolPercent": round(100.0 * float(W[own & ~over & ~under].sum()) / n_w, 1),
        "overPercent": round(100.0 * over_w / n_w, 1),
        "underPercent": round(100.0 * float(W[own & under].sum()) / n_w, 1),
        "restPercent": round(rest_w / over_rows_w, 1) if over_rows_w > 0 else 0.0,
        "undercutPercent": round(undercut_w / over_rows_w, 1) if over_rows_w > 0 else 0.0,
        "overOnFloorsPercent": round(100.0 * by_kind(0) / over_w, 1) if over_w > 0 else 0.0,
    }


def leftover_check(op_records, op_bands, shape, faces, tool_specs, stock, stock_top, plan_check=False,
                   budget_s=LEFTOVER_TIME_BUDGET):
    """Leftover statistics on every op's target faces ([R126]) and, with `plan_check`, the plan-level
    result after all operations. `op_records` are (spec, op, context_only, target face ids, target z
    min) in plan order and `op_bands` their swept bands ({E, zlo, zhi, shrink, bbox}, from
    gouge_check_op or the cache). Each op is measured after its own and all earlier bands;
    over-tolerance material that a LATER op removes is attributed to that op ("left for op N") and
    does not count against this op. Returns (op results, plan result, seconds, budget hit)."""
    import numpy as np
    t0 = time.time()
    budget_end = t0 + budget_s
    mesh = PartMesh(shape)
    sample_cache = {}
    names = [str(sp.get("name") or f"Op {sp['id']}") for sp, *_ in op_records]
    results = []
    label_quota = max(30, LEFTOVER_LABEL_POINTS // max(1, len(op_records)))
    for k, (spec, _op, context_only, targets, z_min) in enumerate(op_records):
        name = names[k]
        tol = op_tolerance(spec)
        leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
        base = {"id": spec["id"], "name": name, "toleranceMm": tol, "stockToLeaveMm": leave,
                **({"context": True} if context_only else {})}
        if time.time() > budget_end:
            results.append({**base, "checked": False, "error": f"Leftover check stopped after {budget_s:.0f} s."})
            continue
        if not targets:
            results.append({**base, "checked": False, "error": "No target faces to measure."})
            continue
        S, meta = _sample_targets(
            faces, targets, leave, z_min, LEFTOVER_MAX_POINTS_OP,
            sample_cache=sample_cache, axial_leave=(spec["type"] == "face"),
        )
        if S is None:
            results.append({**base, "checked": False, "error": "No sample points on the target faces."})
            continue
        cum = [b for lst in op_bands[:k + 1] for b in lst]
        t, shrink = _thickness(S, cum, stock, mesh)
        left = np.maximum(0.0, t - shrink)
        excess = left - S["X"]
        over = excess > tol
        under = excess < -tol
        # attribution to later ops ([R129]): add their bands one by one; a sample goes to the first
        # later op that brings it within tolerance, else to the last later op that cuts into it
        resolved_by = np.full(len(left), -1)
        cut_by = np.full(len(left), -1)
        t2, s2 = t.copy(), shrink.copy()
        for j in range(k + 1, len(op_records)):
            if not (over & (resolved_by < 0)).any():
                break
            before = np.maximum(0.0, t2 - s2)
            for band in op_bands[j]:
                tb = _band_entry(S["P"], S["N"], band)
                better = tb < t2
                t2 = np.where(better, tb, t2)
                s2 = np.where(better, band["shrink"], s2)
            left2 = np.maximum(0.0, t2 - s2)
            pending = over & (resolved_by < 0)
            cut_by[pending & (before - left2 > tol)] = j
            newly = pending & (left2 - S["X"] <= tol)
            resolved_by[newly] = j
        owner = np.where(resolved_by >= 0, resolved_by, cut_by)
        own = owner < 0
        residual = np.where((resolved_by < 0) & (cut_by >= 0), np.maximum(0.0, np.maximum(0.0, t2 - s2) - S["X"]), 0.0)
        tool = tool_specs.get(int(spec["toolNumber"])) or {}
        tool_info = (float(tool.get("diameterMm") or 0.0) / 2.0, str(tool.get("type") or "FLAT").upper())
        labels = {}
        res_idx = np.nonzero(over & own)[0]
        if len(res_idx) > label_quota:
            res_idx = res_idx[np.linspace(0, len(res_idx) - 1, label_quota).astype(int)]
        _label(shape, mesh, S, res_idx, left, lambda _fid: tool_info, tol, stock_top, labels, budget_end)
        rows = _face_rows(S, left, own, over, under, labels, meta, tol)
        summary = _summary(base, S, left, own, over, under, rows, excess)
        later = []
        for j in sorted(set(int(v) for v in owner if v >= 0)):
            sel = owner == j
            entry = {
                "id": op_records[j][0]["id"], "name": names[j],
                "percent": round(100.0 * float(S["W"][sel].sum()) / float(S["W"].sum()), 1),
                "robustMaxMm": round(_wpercentile(left[sel], S["W"][sel], LEFTOVER_ROBUST_Q), 3),
                "maxMm": round(float(left[sel].max()), 3),
            }
            res_sel = sel & (residual > tol)
            if res_sel.any():
                entry["residualPercent"] = round(100.0 * float(S["W"][res_sel].sum()) / float(S["W"].sum()), 1)
                entry["residualMaxMm"] = round(_wpercentile(residual[sel], S["W"][sel], LEFTOVER_ROBUST_Q), 3)
            later.append(entry)
        summary["leftForLater"] = later
        for r in rows:
            r.pop("_w")
        rows.sort(key=lambda r: (r["inTolPercent"], -r["robustMaxMm"]))
        summary["faces"] = rows[:LEFTOVER_MAX_FACES]
        log(f"leftover check {name}: {summary['samples']} samples on {len(rows)} faces, {time.time() - t0:.2f}s, "
            f"robust {summary['robustMaxMm']} raw {summary['maxMm']}, later {[(l['id'], l['robustMaxMm']) for l in later]}")
        results.append(summary)

    plan = None
    if plan_check and time.time() <= budget_end:
        # final in-process stock (all ops of the request) vs the union of all target faces; expected
        # leftover on a face = stock to leave of the LAST op that targets it
        last_leave = {}
        last_tool = {}
        for spec, _op, _ctx, targets, z_min in op_records:
            tool = tool_specs.get(int(spec["toolNumber"])) or {}
            is_axial = spec["type"] == "face"
            lv = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
            for fid in targets or []:
                last_leave[fid] = (lv, is_axial)
                last_tool[fid] = (float(tool.get("diameterMm") or 0.0) / 2.0, str(tool.get("type") or "FLAT").upper())
        union = sorted(last_leave)
        tol = min([op_tolerance(sp) for sp, *_ in op_records] or [GOUGE_TOL])
        if union:
            def _plan_expected(fid, kind):
                lv, is_axial = last_leave[fid]
                if is_axial:
                    return (lv if kind == "floor" else 0.0), 0.0
                horiz = kind in ("floor", "ceiling")
                return (0.0 if horiz else lv), (lv if horiz else 0.0)

            S, meta = _sample_targets(faces, union, 0.0, None, LEFTOVER_MAX_POINTS_OP,
                                      expected_for=_plan_expected, sample_cache=sample_cache)
            if S is not None:
                t, shrink = _thickness(S, [b for lst in op_bands for b in lst], stock, mesh)
                left = np.maximum(0.0, t - shrink)
                excess = left - S["X"]
                over = excess > tol
                under = excess < -tol
                own = np.ones(len(left), dtype=bool)
                labels = {}
                res_idx = np.nonzero(over)[0]
                if len(res_idx) > 40:
                    res_idx = res_idx[np.linspace(0, len(res_idx) - 1, 40).astype(int)]
                _label(shape, mesh, S, res_idx, left, lambda fid: last_tool.get(fid, (0.0, "FLAT")), tol, stock_top, labels, budget_end)
                rows = _face_rows(S, left, own, over, under, labels, meta, tol)
                plan = _summary({"opIds": [sp["id"] for sp, *_ in op_records], "toleranceMm": tol}, S, left, own, over, under, rows, excess)
                for r in rows:
                    r.pop("_w")
                rows.sort(key=lambda r: (r["inTolPercent"], -r["robustMaxMm"]))
                plan["faces"] = rows[:LEFTOVER_MAX_FACES]
                log(f"plan leftover: {plan['samples']} samples on {len(rows)} faces, robust {plan['robustMaxMm']}, in tol {plan['inTolPercent']}%")
    return results, plan, round(time.time() - t0, 2), time.time() > budget_end


# ---- Face ([R147]) ----------------------------------------------------------------------------
FACE_TOOL_TYPES = ("FLAT", "BULL", "FACE")
FACE_DEFAULT_STEPOVER = 60.0


# ---- Drill & spot drill ([R149]) --------------------------------------------------------------
DRILL_TOOL_TYPES = ("DRILL", "CENTER", "SPOT_DRILL", "FLAT")
SPOT_DRILL_TOOL_TYPES = ("SPOT_DRILL", "CENTER", "CHAMFER", "V", "COUNTER", "DRILL")
SPOT_DRILL_DEFAULT_DEPTH = 1.5  # mm max default depth when depthMm is omitted


def _vertical_cylinder_info(face):
    """For a vertical cylindrical face: (cx, cy, radius, z_top, z_bot, is_hole); else None."""
    if face.Surface.__class__.__name__ != "Cylinder":
        return None
    if abs(face.Surface.Axis.z) < 0.95:
        return None
    u0, u1, v0, v1 = face.ParameterRange
    um, vm = (u0 + u1) / 2.0, (v0 + v1) / 2.0
    p = face.valueAt(um, vm)
    n = face.normalAt(um, vm)
    c = face.Surface.Center
    is_hole = (n.x * (c.x - p.x) + n.y * (c.y - p.y)) > 0.0
    bb = face.BoundBox
    return (float(c.x), float(c.y), float(face.Surface.Radius), float(bb.ZMax), float(bb.ZMin), is_hole)


def _vertical_cone_info(face):
    """For a vertical conical hole face (inward normal): (cx, cy, max_r, z_top, z_bot, is_bottom); else None."""
    if face.Surface.__class__.__name__ != "Cone":
        return None
    if abs(face.Surface.Axis.z) < 0.95:
        return None
    u0, u1, v0, v1 = face.ParameterRange
    um, vm = (u0 + u1) / 2.0, (v0 + v1) / 2.0
    p = face.valueAt(um, vm)
    n = face.normalAt(um, vm)
    c = face.Surface.Center
    if (n.x * (c.x - p.x) + n.y * (c.y - p.y)) <= 0.0:
        return None
    bb = face.BoundBox
    radii = [float(e.Curve.Radius) for e in face.Edges if e.Curve.__class__.__name__ == "Circle"]
    max_r = max(radii) if radii else max(bb.XLength, bb.YLength) / 2.0
    return (float(c.x), float(c.y), max_r, float(bb.ZMax), float(bb.ZMin), n.z > 0.05)


# ---- Bore ([R151]) ----------------------------------------------------------------------------
BORE_TOOL_TYPES = ("FLAT", "BULL", "BALL")


def is_internal_cylinder(face):
    """True for a vertical cylindrical internal bore wall (normal points toward cylinder axis)."""
    if face.Surface.__class__.__name__ != "Cylinder":
        return False
    if abs(face.Surface.Axis.z) <= 0.95:
        return False
    u0, u1, v0, v1 = face.ParameterRange
    um, vm = 0.5 * (u0 + u1), 0.5 * (v0 + v1)
    p = face.valueAt(um, vm)
    n = face.normalAt(um, vm)
    c = face.Surface.Center
    return (c.x - p.x) * n.x + (c.y - p.y) * n.y > 0.0


# ---- Adaptive clearing ([R153]) ---------------------------------------------------------------
ADAPTIVE_TOOL_TYPES = ("FLAT", "BULL")
ADAPTIVE_DEFAULT_STEPOVER = 20.0
ADAPTIVE_TOLERANCE = 0.12        # dimensionless Adaptive2d speed-vs-accuracy slider (FreeCAD default 0.1)
ADAPTIVE_KEEP_DOWN_RATIO = 3.0   # keep tool down on cleared-area links up to 3x direct distance
ADAPTIVE_HELIX_RAMP_ANGLE = 5.0  # deg: helical ramp entry angle
ADAPTIVE_LIFT_DISTANCE = 0.25    # mm: small Z lift on cleared rapid links so tool doesn't drag on floor


# ---- Chamfer ([R131]) -------------------------------------------------------------------------
CHAMFER_TOOL_TYPES = ("CHAMFER", "V", "SPOT_DRILL", "COUNTER")
CHAMFER_DEFAULT_ANGLE = tcp.CHAMFER_DEFAULT_ANGLE  # V-bits must give one
CHAMFER_DEFAULT_EXTRA = 0.1   # mm the V tip goes below the chamfer so it does not rub with its point
CHAMFER_ANGLE_TOL = 1.0       # deg: a targeted chamfer face's slope vs the tool's half angle
CHAMFER_WIDTH_TOL = 0.05      # mm: chamferWidthMm differing more from a chamfer face is reported


def chamfer_top_edge(shape, faces, edge):
    """True for a convex top edge a V tool can chamfer from above: horizontal, between an up-facing
    horizontal face at its Z and a non-horizontal face hanging down from it (wall or slope)."""
    if not is_horizontal_edge(edge):
        return False
    ez = edge.BoundBox.ZMax
    ids = _faces_sharing(shape, faces, edge)
    if len(ids) != 2:
        return False
    a, b = faces[ids[0] - 1], faces[ids[1] - 1]
    for top, side in ((a, b), (b, a)):
        if (is_horizontal_plane(top, +1) and abs(top.BoundBox.ZMax - ez) < 1e-3
                and not is_horizontal_plane(side) and side.BoundBox.ZMax <= ez + 1e-3
                and side.BoundBox.ZMin < ez - 1e-3):
            return True
    return False


def chamfer_face_info(face):
    """For a planar or conical chamfer face (outward normal pointing up and sideways): its
    horizontal width, height, the included tool angle matching its slope, and its horizontal
    bottom edges; else None."""
    if type(face.Surface).__name__ not in ("Plane", "Cone"):
        return None
    u0, u1, v0, v1 = face.ParameterRange
    n = face.normalAt((u0 + u1) / 2.0, (v0 + v1) / 2.0)
    nxy = math.hypot(n.x, n.y)
    if n.z < 0.02 or nxy < 0.02:
        return None
    bb = face.BoundBox
    h = bb.ZMax - bb.ZMin
    if h < 1e-3:
        return None
    slope = math.atan2(n.z, nxy)  # angle of the face from vertical
    bottom = [e for e in face.Edges if is_horizontal_edge(e) and abs(e.BoundBox.ZMax - bb.ZMin) < 1e-3]
    top = [e for e in face.Edges if is_horizontal_edge(e) and abs(e.BoundBox.ZMax - bb.ZMax) < 1e-3]
    return {"w": h * math.tan(slope), "h": h, "angle": 2.0 * math.degrees(slope), "bottom": bottom, "top": top, "zTop": bb.ZMax}


def _edges_on(cur, orig_edges):
    """Edges of `cur` lying on any of `orig_edges` (the same edges after neighbours were chamfered)."""
    out = []
    for e in orig_edges:
        bb = FreeCAD.BoundBox(e.BoundBox)
        bb.enlarge(1e-4)
        for ce in cur.Edges:
            if ce.Length > 1e-6 and bb.isInside(ce.BoundBox) and all(e.distToShape(v)[0] < 1e-5 for v in ce.Vertexes):
                if not any(ce.isSame(x) for x in out):
                    out.append(ce)
    return out


class _OpGroup:
    """Several FreeCAD ops generated for one plan operation (e.g. one Deburr op per chamfer edge
    chain, [R131]): `Path` holds their commands in order, `parts` the ops for the post-processor."""

    def __init__(self, ops):
        self.parts = list(ops)
        self.Label = ops[0].Label
        self.Path = Path.Path([c for o in ops for c in o.Path.Commands])
        secs = 0
        for o in ops:
            m = re.match(r"^(\d+):(\d+):(\d+)$", str(getattr(o, "CycleTime", "") or ""))
            secs += int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3)) if m else 0
        self.CycleTime = f"{secs // 3600:02d}:{secs // 60 % 60:02d}:{secs % 60:02d}"
        self.Active = True


def chamfer_design_shape(shape, items):
    """The part with the planned chamfers of sharp top edges cut, so the gouge check ([R124]) does
    not count the intended chamfers ([R131]). `items` are (original edges, horizontal width,
    vertical depth); OCC's two-distance chamfer measures the first distance on the edge's first
    face, so edges are split by whether that face is the horizontal top face. An edge chamfered
    by several operations keeps the widest chamfer."""
    widest = []  # [edge, w, d]
    for edges, w, d in items:
        for e in edges:
            hit = next((it for it in widest if it[0].isSame(e)), None)
            if hit is None:
                widest.append([e, w, d])
            elif w > hit[1]:
                hit[1], hit[2] = w, d
    merged = {}
    for e, w, d in widest:
        merged.setdefault((round(w, 6), round(d, 6)), []).append(e)
    out = shape
    for (w, d), orig in merged.items():
        pending = [orig]
        while pending:
            cur = _edges_on(out, pending.pop(0))
            if not cur:
                continue
            if abs(w - d) < 1e-6:
                out = out.makeChamfer(w, cur)
                continue
            top_first, side_first = [], []
            for ce in cur:
                ref = next((f for f in out.Faces if any(ce.isSame(x) for x in f.Edges)), None)
                (top_first if ref is not None and is_horizontal_plane(ref) else side_first).append(ce)
            if top_first:
                out = out.makeChamfer(w, d, top_first)
                if side_first:
                    pending.append(side_first)
            else:
                out = out.makeChamfer(d, w, side_first)
    return out


def main():
    plan = json.load(open(IN, encoding="utf-8"))
    base_dir = os.path.dirname(os.path.abspath(IN))
    step_path = plan["step"] if os.path.isabs(plan["step"]) else os.path.join(base_dir, plan["step"])

    setup = plan["setup"]
    uX, uY, uZ = setup["basis"]
    ox, oy, oz = setup["originOriented"]
    wcs = setup.get("wcs", "G54")
    sb_min = setup["workStockBounds"]["min"]
    sb_max = setup["workStockBounds"]["max"]
    mb_min = setup["workModelBounds"]["min"]
    mb_max = setup["workModelBounds"]["max"]
    stock_z_top = float(sb_max[2])

    doc = FreeCAD.newDocument("TouchNC")

    # ---- Load STEP and transform rigidly into work coordinates (preserves Face1..FaceN) ----
    raw_shape = Part.read(step_path)
    mat = FreeCAD.Matrix(
        float(uX[0]), float(uX[1]), float(uX[2]), -float(ox),
        float(uY[0]), float(uY[1]), float(uY[2]), -float(oy),
        float(uZ[0]), float(uZ[1]), float(uZ[2]), -float(oz),
        0.0, 0.0, 0.0, 1.0,
    )
    shape = raw_shape.transformed(mat)
    faces = shape.Faces
    global _ACTIVE_SHAPE_INDEX
    shape_idx = _ShapeIndex(shape, faces)
    _ACTIVE_SHAPE_INDEX = shape_idx

    base = doc.addObject("Part::Feature", "Part")
    base.Shape = shape
    job = PathJob.Create("Job", [base], None)
    job.Fixtures = [wcs]
    model = job.Model.Group[0]

    # Match stock extents around the transformed model in work coordinates
    st = job.Stock
    st.ExtXneg = max(0.0, float(mb_min[0]) - float(sb_min[0]))
    st.ExtXpos = max(0.0, float(sb_max[0]) - float(mb_max[0]))
    st.ExtYneg = max(0.0, float(mb_min[1]) - float(sb_min[1]))
    st.ExtYpos = max(0.0, float(sb_max[1]) - float(mb_max[1]))
    st.ExtZneg = max(0.0, float(mb_min[2]) - float(sb_min[2]))
    st.ExtZpos = max(0.0, float(sb_max[2]) - float(mb_max[2]))
    doc.recompute()

    # ---- Tools ----------------------------------------------------------------------------
    TYPE_TO_SHAPE = {
        "FLAT": "endmill.fcstd",
        "FACE": "endmill.fcstd",
        "BALL": "ballend.fcstd",
        "BULL": "bullnose.fcstd",
        "CHAMFER": "chamfer.fcstd",
        "V": "v-bit.fcstd",
        "DRILL": "drill.fcstd",
        "CENTER": "chamfer.fcstd",
        "WOODRUFF": "slittingsaw.fcstd",
        "SPOT_DRILL": "chamfer.fcstd",
        "COUNTER": "chamfer.fcstd",
    }
    tool_specs = tcp.tool_specs_from(plan.get("tools", []))
    controllers = {}
    for num, tspec in tool_specs.items():
        t_type = tspec["type"]
        shape_id = TYPE_TO_SHAPE.get(t_type, "endmill.fcstd")
        try:
            bit = ToolBit.from_shape_id(shape_id).attach_to_doc(doc=doc)
        except Exception:
            bit = ToolBit.from_shape_id("endmill.fcstd").attach_to_doc(doc=doc)
        bit.Label = tspec["name"]
        bit.Diameter = tspec["diameterMm"]
        tip_angle = tspec["tipAngleDeg"]
        if shape_id in ("chamfer.fcstd", "v-bit.fcstd") and tip_angle and 1.0 <= tip_angle < 180.0:
            # pointed cutter for Path.Op.Deburr / Drilling ([R131], [R149]): sharp tip
            try:
                bit.CuttingEdgeAngle = tip_angle
                bit.TipDiameter = 0.0
                bit.CuttingEdgeHeight = tspec["diameterMm"] / 2.0 / math.tan(math.radians(tip_angle / 2.0))
            except Exception:
                log(traceback.format_exc())
        elif shape_id == "drill.fcstd" and tip_angle and 1.0 <= tip_angle < 180.0:
            try:
                bit.TipAngle = tip_angle
            except Exception:
                log(traceback.format_exc())
        tc = PathToolController.Create(f"TC{num}", bit, num)
        tc.Label = bit.Label
        controllers[num] = tc
    job.Tools.Group = list(controllers.values())

    def tc_for(op_spec):
        n = int(op_spec["toolNumber"])
        if n not in controllers:
            raise ValueError(f"Tool T{n} has no valid diameter.")
        src = controllers[n]
        tc = PathToolController.Create(f"TC{n}_op{op_spec['id']}", src.Tool, n)
        tc.Label = src.Label
        rpm = float(op_spec.get("spindleRpm") or 12000)
        is_drill = op_spec.get("type") in ("drill", "spot_drill")
        feed = float(op_spec.get("feedMmPerMin") or (150 if is_drill else 800))
        tc.SpindleSpeed = rpm
        tc.HorizFeed = f"{feed} mm/min"
        tc.VertFeed = f"{feed if is_drill else max(feed / 3.0, 50.0)} mm/min"
        job.Tools.Group = job.Tools.Group + [tc]
        return tc

    def resolve_edges(pairs):
        names = []
        objs = []
        seen = set()
        for pair in pairs:
            if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                continue
            a, b = int(pair[0]), int(pair[1])
            if a < 1 or a > len(faces) or b < 1 or b > len(faces):
                continue
            shared = shape_idx.face_edges.get(a, set()) & shape_idx.face_edges.get(b, set())
            for i in sorted(shared):
                if i in seen:
                    continue
                names.append(f"Edge{i}")
                objs.append(shape_idx.edges[i - 1])
                seen.add(i)
        return names, objs

    def clear_expr(op, prop, value):
        op.setExpression(prop, None)
        setattr(op, prop, value)

    def apply_keep_tool_down(op, spec):
        """Keep the tool down between passes and Z levels ([R132]): FreeCAD links moves at depth when the
        link is shorter than KEEP_TOOL_DOWN_FACTOR tool diameters (and FreeCAD finds it collision-free)
        instead of retracting to SafeHeight. Longer links still retract: FreeCAD's own collision check
        let unlimited links clip an overhang's corner. `keepToolDown: false` retracts after every pass."""
        if hasattr(op, "RetractThreshold") and spec.get("keepToolDown", True) is not False:
            t = tool_specs.get(int(spec["toolNumber"])) or {}
            dia = float(t.get("diameterMm") or 0.0)
            op.RetractThreshold = KEEP_TOOL_DOWN_FACTOR * dia

    def make_tube_skip_disk(z, tool_dia, stock_leave):
        """Disk of air inside a `tube` stock's bore, at height `z`, shrunk so the cutter keeps a
        (tool diameter + 2 mm) plunge/clearance band in the bore ([R121]). None for other stock."""
        if str(setup.get("stockShape") or "").lower() != "tube" or not setup.get("stockInnerDiameterMm"):
            return None
        inner_r = float(setup["stockInnerDiameterMm"]) / 2.0
        skip_r = inner_r - tool_dia - 2.0 * stock_leave - 2.0
        if skip_r <= 2.0:
            return None
        cx = (float(sb_min[0]) + float(sb_max[0])) / 2.0
        cy = (float(sb_min[1]) + float(sb_max[1])) / 2.0
        return Part.Face(Part.Wire(Part.makeCircle(skip_r, FreeCAD.Vector(cx, cy, z))))

    def build_edge_loop_air_skip_faces(edge_objs, tool_dia, stock_leave):
        """For an edge-loop pocket on `tube` stock: the loop's region minus the air inside the
        tube bore, so the pocket doesn't clear the empty centre ([R121]). None when not applicable."""
        import Path

        if not edge_objs:
            return None
        try:
            wires = [Part.Wire(es) for es in Part.sortEdges(list(edge_objs))]
        except Exception:
            return None
        closed = [w for w in wires if w.isClosed()]
        if len(closed) != 1 or closed[0].BoundBox.ZLength > 0.05:
            return None
        z = closed[0].BoundBox.ZMax
        disk = make_tube_skip_disk(z, tool_dia, stock_leave)
        if disk is None:
            return None
        try:
            region = Part.Face(closed[0])
        except Exception:
            return None
        if disk.common(region).Area < disk.Area * 0.98:
            return None  # the bore isn't inside this loop
        area = Path.Area(Fill=2, Coplanar=0, FitArcs=True)
        area.add(region, op=0)
        area.add(disk, op=1)
        big = [f for f in area.getShape().Faces if f.Area > 0.5]
        return big or None

    def build_open_sky_pocket_faces(floor_ids, floor_z, start_z, tool_dia, stock_leave, use_tube_skip=True):
        """
        Builds clean 2D pocket face(s) at `floor_z` for horizontal floor face(s):
        - Keeps solid islands (inner wires with walls rising above `floor_z`)
        - Opens inner bores/holes whose walls only go DOWN (air, not obstacles)
        - Clips out the 2D XY shadow of any solid overhanging between `floor_z` and `start_z`
          (e.g. bayonet lugs above an undercut floor), preventing vertical endmill collisions
        - Optionally skips redundant center air-cutting inside an open tube stock bore.
        Returns (faces_list, used_helper, used_tube_skip).
        """
        import Path

        has_open_inner = False
        has_overhang = False
        island_faces = []
        overhang_slices = []
        outer_faces = []

        for fid in floor_ids:
            ff = faces[fid - 1]
            outer_face = Part.Face(ff.OuterWire)
            outer_faces.append(outer_face)
            for w in ff.Wires:
                if w.isSame(ff.OuterWire):
                    continue
                is_island = False
                for e in w.Edges:
                    for af_id in _faces_sharing(shape, faces, e, exclude=fid):
                        if faces[af_id - 1].BoundBox.ZMax > floor_z + 0.05:
                            is_island = True
                            break
                    if is_island:
                        break
                if is_island:
                    island_faces.append(Part.Face(w))
                else:
                    has_open_inner = True

            h = max(0.2, start_z - floor_z)
            prism = outer_face.extrude(FreeCAD.Vector(0, 0, h))
            prism.translate(FreeCAD.Vector(0, 0, 0.05))
            overhang = prism.common(shape)
            if overhang.Volume > 1e-3:
                has_overhang = True
                zs = sorted(set(round(v.Z, 3) for v in overhang.Vertexes))
                sample_zs = [(a + b) / 2.0 for a, b in zip(zs, zs[1:]) if b - a > 0.05]
                if not sample_zs:
                    sample_zs = [(overhang.BoundBox.ZMin + overhang.BoundBox.ZMax) / 2.0]
                for sz in sample_zs:
                    for sw in overhang.slice(FreeCAD.Vector(0, 0, 1), sz):
                        if sw.isClosed():
                            sf = Part.Face(sw)
                            sf.translate(FreeCAD.Vector(0, 0, floor_z - sz))
                            overhang_slices.append(sf)

        tube_skip_disk = make_tube_skip_disk(floor_z, tool_dia, stock_leave) if use_tube_skip else None

        if not has_open_inner and not has_overhang and tube_skip_disk is None:
            return None, False, False

        area = Path.Area(Fill=2, Coplanar=0, FitArcs=True)
        for of in outer_faces:
            area.add(of, op=0)
        for isf in island_faces:
            area.add(isf, op=1)
        for ovf in overhang_slices:
            area.add(ovf, op=1)

        applied_skip = False
        if tube_skip_disk is not None:
            base_shape = area.getShape()
            if base_shape.Faces and tube_skip_disk.common(base_shape).Area >= tube_skip_disk.Area * 0.98:
                area.add(tube_skip_disk, op=1)
                applied_skip = True

        raw = area.getShape()
        big_faces = [f for f in raw.Faces if f.Area > 0.5]
        if not big_faces:
            return None, False, False
        return big_faces, True, applied_skip

    def build_face_op(spec, face_ids):
        """Faces explicit horizontal top planar face(s) or the whole stock top with FreeCAD
        Path.Op.MillFace ([R147])."""
        import Path.Op.MillFace as MillFaceOp

        t_num = int(spec["toolNumber"])
        if t_num not in tool_specs:
            raise ValueError(f"Tool T{t_num} has no valid diameter.")
        tool = tool_specs[t_num]
        if tool["type"] not in FACE_TOOL_TYPES:
            raise ValueError(
                f"Face needs a flat, bullnose or face mill tool; T{t_num} ({tool['name']}) is {tool['type']}."
            )
        tool_dia = float(tool["diameterMm"])
        R = tool_dia / 2.0
        leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
        depth = float(spec["depthMm"]) if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0 else None
        stock_shape = str(setup.get("stockShape") or "box").lower()

        if face_ids:
            for fid in face_ids:
                if not is_horizontal_plane(faces[fid - 1], +1):
                    raise ValueError(f"Face #{fid} is not a horizontal upward-facing planar face.")
            selected_faces = [faces[i - 1] for i in face_ids]
            face_z = min(f.BoundBox.ZMin for f in selected_faces)
            start_z = stock_z_top
            if depth is not None:
                if (
                    face_z < float(mb_max[2]) - 0.05
                    and stock_z_top > float(mb_max[2]) + 0.05
                    and abs((float(mb_max[2]) - depth) - face_z) < 0.05
                ):
                    start_z = float(mb_max[2])
                    base_final_z = face_z
                else:
                    base_final_z = stock_z_top - depth
            else:
                base_final_z = face_z
            final_z = base_final_z + leave
            spec["_targets"] = sorted(set(face_ids))
        else:
            start_z = stock_z_top
            base_final_z = (stock_z_top - depth) if depth is not None else float(mb_max[2])
            final_z = base_final_z + leave
            spec["_targets"] = sorted(
                i for i, f in enumerate(faces, 1)
                if is_horizontal_plane(f, +1) and abs(f.BoundBox.ZMax - base_final_z) < 0.05
            )

        if final_z > start_z + 1e-4:
            raise ValueError(
                f"Face final depth (Z{final_z:.3f}) is above stock top (Z{start_z:.3f}); "
                "reduce stockToLeaveMm or increase top stock margin."
            )

        # Build the 2D region to clear: open edges expand outward by R + 0.2 so corners and outer
        # edges clear completely, while any raised part solid above final_z is subtracted so the
        # cutter stays collision-free around taller bosses/walls.
        if face_ids:
            base_region_faces = []
            for f in selected_faces:
                outer = Part.Face(f.OuterWire)
                outer.translate(FreeCAD.Vector(0.0, 0.0, final_z - outer.BoundBox.ZMin))
                base_region_faces.append(outer)
        elif stock_shape in ("cylinder", "tube"):
            cx = 0.5 * (float(sb_min[0]) + float(sb_max[0]))
            cy = 0.5 * (float(sb_min[1]) + float(sb_max[1]))
            stock_r = 0.5 * max(float(sb_max[0]) - float(sb_min[0]), float(sb_max[1]) - float(sb_min[1]))
            base_region_faces = [Part.Face(Part.Wire(Part.makeCircle(stock_r, FreeCAD.Vector(cx, cy, final_z))))]
        else:
            p0 = FreeCAD.Vector(float(sb_min[0]), float(sb_min[1]), final_z)
            p1 = FreeCAD.Vector(float(sb_max[0]), float(sb_min[1]), final_z)
            p2 = FreeCAD.Vector(float(sb_max[0]), float(sb_max[1]), final_z)
            p3 = FreeCAD.Vector(float(sb_min[0]), float(sb_max[1]), final_z)
            base_region_faces = [Part.Face(Part.Wire(Part.makePolygon([p0, p1, p2, p3, p0])))]

        base_area = Path.Area(Fill=2, Coplanar=0, FitArcs=True)
        for rf in base_region_faces:
            base_area.add(rf, op=0)
        off_area = Path.Area(Fill=2, Coplanar=0, FitArcs=True)
        off_area.add(base_area.getShape())
        off_area.setParams(Offset=R + 0.2)
        expanded = off_area.getShape()

        raised_slices = []
        if face_ids and float(mb_max[2]) > final_z + 0.05:
            bb = shape.BoundBox
            pad = max(tool_dia * 2.0, 20.0)
            z0 = final_z + 0.05
            z1 = max(start_z, float(mb_max[2])) + 1.0
            if z1 > z0 + 1e-4:
                slab = Part.makeBox(
                    bb.XLength + 2.0 * pad,
                    bb.YLength + 2.0 * pad,
                    z1 - z0,
                    FreeCAD.Vector(bb.XMin - pad, bb.YMin - pad, z0),
                )
                raised = shape.common(slab)
                if raised.Volume > 1e-3:
                    zs = sorted(set(round(v.Z, 3) for v in raised.Vertexes))
                    sample_zs = [(a + b) / 2.0 for a, b in zip(zs, zs[1:]) if b - a > 0.05]
                    if z0 + 0.02 < raised.BoundBox.ZMax - 0.01:
                        sample_zs.append(z0 + 0.02)
                    if not sample_zs:
                        sample_zs = [(raised.BoundBox.ZMin + raised.BoundBox.ZMax) / 2.0]
                    for sz in sample_zs:
                        for sw in raised.slice(FreeCAD.Vector(0, 0, 1), sz):
                            if sw.isClosed():
                                sf = Part.Face(sw)
                                sf.translate(FreeCAD.Vector(0.0, 0.0, final_z - sz))
                                raised_slices.append(sf)

        def build_helper_faces(use_tube_skip):
            skip_disk = make_tube_skip_disk(final_z, tool_dia, 0.0) if (use_tube_skip and not face_ids) else None
            if not raised_slices and skip_disk is None:
                return [f for f in expanded.Faces if f.Area > 0.1], False
            res_area = Path.Area(Fill=2, Coplanar=0, FitArcs=True)
            res_area.add(expanded, op=0)
            for rs in raised_slices:
                res_area.add(rs, op=1)
            applied_skip = False
            if skip_disk is not None:
                cur = res_area.getShape()
                if cur.Faces and skip_disk.common(cur).Area >= skip_disk.Area * 0.98:
                    res_area.add(skip_disk, op=1)
                    applied_skip = True
            return [f for f in res_area.getShape().Faces if f.Area > 0.1], applied_skip

        def configure_face(h_faces, has_islands, suffix=""):
            helper = doc.addObject("Part::Feature", f"FaceGeo_{spec['id']}{suffix}")
            helper.Shape = Part.makeCompound(h_faces) if len(h_faces) > 1 else h_faces[0]
            job.Model.addObject(helper)

            op = MillFaceOp.Create(f"Op{spec['id']}{suffix}", parentJob=job)
            op.Label = str(spec.get("name") or f"Face {spec['id']}")
            op.ToolController = tc_for(spec)
            op.Base = [(helper, [f"Face{i}" for i in range(1, len(h_faces) + 1)])]
            op.BoundaryShape = "Perimeter"
            op.ClearEdges = False
            op.ExcludeRaisedAreas = True
            op.ClearingPattern = "Offset" if has_islands else "ZigZag"
            op.Angle = 0
            cut_dir = str(spec.get("cutDirection") or "climb").lower()
            if hasattr(op, "CutMode"):
                op.CutMode = "Conventional" if cut_dir == "conventional" else "Climb"
            so = float(spec["stepoverPercent"]) if spec.get("stepoverPercent") is not None else FACE_DEFAULT_STEPOVER
            op.StepOver = max(1, min(100, int(round(so))))
            if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0:
                clear_expr(op, "StepDown", float(spec["stepdownMm"]))
            apply_keep_tool_down(op, spec)
            clear_expr(op, "StartDepth", start_z)
            clear_expr(op, "FinalDepth", final_z)
            doc.recompute()
            return op

        helper_faces, applied_skip = build_helper_faces(use_tube_skip=True)
        if not helper_faces:
            raise ValueError("Face operation has no clearable area above the target depth.")
        op = configure_face(helper_faces, bool(raised_slices) or applied_skip)
        cut_cnt = sum(1 for c in op.Path.Commands if c.Name in ("G1", "G01", "G2", "G02", "G3", "G03"))
        if cut_cnt == 0 and applied_skip:
            op.Active = False
            helper_faces2, _ = build_helper_faces(use_tube_skip=False)
            if helper_faces2:
                op = configure_face(helper_faces2, bool(raised_slices), "_full")
        return op

    def find_rising_outer_wall_top(floor_ids, floor_z):
        """Max Z of non-horizontal walls rising above `floor_z` within 2 topological hops of
        `floor_ids`' outer wires (handles floor fillets -> vertical wall). Returns None when no
        walls rise from the outer perimeter (e.g. a part's top face)."""
        seen_ids = set(floor_ids)
        rising_tops = []
        f_edges = [e for i in floor_ids for e in faces[i - 1].OuterWire.Edges]
        for _ in range(2):
            nxt = []
            for idx, f in enumerate(faces, 1):
                if idx in seen_ids:
                    continue
                if f.BoundBox.ZMax > floor_z + 0.05 and not is_horizontal_plane(f, +1) and not is_horizontal_plane(f, -1):
                    if any(any(fe.isSame(we) for fe in f_edges) for we in f.Edges):
                        seen_ids.add(idx)
                        rising_tops.append(f.BoundBox.ZMax)
                        nxt.append(f)
            if not nxt:
                break
            f_edges = [e for f in nxt for e in f.Edges]
        return max(rising_tops) if rising_tops else None

    def build_pocket_op(spec, label_default, face_ids, edge_names_list, edge_objs):
        """Builds a FreeCAD Path.Op.PocketShape operation for `pocket` and open `slot` ([R118], [R121])."""
        import Path.Op.PocketShape as PocketOp

        if not face_ids and not edge_names_list:
            raise ValueError(f'{spec["type"].capitalize()} operation requires target face(s) or edge loop(s).')

        floor_ids = [i for i in face_ids if is_horizontal_plane(faces[i - 1], +1)]
        wall_ids = [i for i in face_ids if is_vertical_wall(faces[i - 1])]
        extra_non_floor_ids = []
        if floor_ids:
            floor_edges = [e for i in floor_ids for e in faces[i - 1].Edges]
            kept_face_ids = []
            for i in face_ids:
                if i in floor_ids:
                    kept_face_ids.append(i)
                elif is_vertical_wall(faces[i - 1]) and any(
                    any(fe.isSame(we) for fe in floor_edges) for we in faces[i - 1].Edges
                ):
                    continue  # redundant sidewall of an already-selected floor face
                else:
                    kept_face_ids.append(i)
                    extra_non_floor_ids.append(i)
            pocket_sub = [f"Face{i}" for i in kept_face_ids]
        elif face_ids:
            pocket_sub = [f"Face{i}" for i in face_ids]
        else:
            pocket_sub = edge_names_list

        # Determine pocket_top, start_z, and target_final
        coplanar_floors = (
            bool(floor_ids)
            and not extra_non_floor_ids
            and (max(faces[i - 1].BoundBox.ZMax for i in floor_ids) - min(faces[i - 1].BoundBox.ZMin for i in floor_ids)) < 0.05
        )
        if wall_ids:
            pocket_top = max(faces[i - 1].BoundBox.ZMax for i in wall_ids)
        elif floor_ids:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            # Walk up to 2 hops from floor edges (handling floor fillets like R1mm -> vertical wall)
            frontier = [faces[i - 1] for i in floor_ids]
            seen_ids = set(floor_ids)
            rising_tops = []
            for _ in range(2):
                f_edges = [e for f in frontier for e in f.Edges]
                nxt = []
                for idx, f in enumerate(faces, 1):
                    if idx in seen_ids:
                        continue
                    if f.BoundBox.ZMax > floor_z + 0.05 and not is_horizontal_plane(f, +1) and not is_horizontal_plane(f, -1):
                        if any(any(fe.isSame(we) for fe in f_edges) for we in f.Edges):
                            seen_ids.add(idx)
                            rising_tops.append(f.BoundBox.ZMax)
                            nxt.append(f)
                frontier = nxt
                if not frontier:
                    break
            pocket_top = max(rising_tops) if rising_tops else stock_z_top
        elif edge_objs:
            pocket_top = max(e.BoundBox.ZMax for e in edge_objs)
        else:
            pocket_top = float(mb_max[2])

        target_final = None
        explicit_start = None
        if coplanar_floors:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            target_final = floor_z
            if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
                depth = float(spec["depthMm"])
                cand_start = min(stock_z_top, floor_z + depth)
                explicit_start = cand_start if cand_start > floor_z + 0.01 else max(pocket_top, stock_z_top)
            else:
                explicit_start = max(pocket_top, floor_z + 0.1)
        elif spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
            depth = float(spec["depthMm"])
            target_final = pocket_top - depth
            if floor_ids and stock_z_top > pocket_top + 0.05:
                floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
                if abs((stock_z_top - depth) - floor_z) < 0.05:
                    target_final = floor_z

        t_num = int(spec["toolNumber"])
        tool_dia = float(tool_specs[t_num]["diameterMm"]) if t_num in tool_specs else 6.0
        stock_leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))

        def configure_and_recompute(base_pair, op_name_suffix=""):
            op = PocketOp.Create(f"Op{spec['id']}{op_name_suffix}", parentJob=job)
            op.Label = str(spec.get("name") or label_default)
            op.ToolController = tc_for(spec)
            op.Base = [base_pair]

            if hasattr(op, "ClearingPattern"):
                op.ClearingPattern = "Offset"
            elif hasattr(op, "OffsetPattern"):
                op.OffsetPattern = "Offset"

            cut_dir = str(spec.get("cutDirection") or "climb").lower()
            if hasattr(op, "CutMode"):
                op.CutMode = "Conventional" if cut_dir == "conventional" else "Climb"

            if spec.get("stepoverPercent") is not None:
                op.StepOver = max(1, min(100, int(round(float(spec["stepoverPercent"])))))
            if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0:
                clear_expr(op, "StepDown", float(spec["stepdownMm"]))
            if spec.get("stockToLeaveMm") is not None and float(spec["stockToLeaveMm"]) >= 0:
                # Positive ExtraOffset shrinks the pocket boundary inward to leave stock on the walls.
                op.ExtraOffset = float(spec["stockToLeaveMm"])
            apply_keep_tool_down(op, spec)

            # Set known depths before the first recompute so FreeCAD generates the toolpath once
            if explicit_start is not None:
                clear_expr(op, "StartDepth", explicit_start)
            if target_final is not None:
                clear_expr(op, "FinalDepth", target_final)

            doc.recompute()

            final_z = target_final
            if final_z is None and not face_ids and edge_objs and op.FinalDepth.Value >= pocket_top - 0.01:
                adj_wall_bots = [
                    f.BoundBox.ZMin for f in faces
                    if is_vertical_wall(f)
                    and f.BoundBox.ZMin < pocket_top - 0.05
                    and any(any(ee.isSame(we) for ee in edge_objs) for we in f.Edges)
                ]
                if adj_wall_bots:
                    final_z = min(adj_wall_bots)

            need_recompute = False
            if explicit_start is None and op.StartDepth.Value < pocket_top - 1e-4:
                clear_expr(op, "StartDepth", pocket_top)
                need_recompute = True
            if final_z is not None and target_final is None:
                clear_expr(op, "FinalDepth", final_z)
                need_recompute = True
            if need_recompute:
                doc.recompute()
            return op

        if coplanar_floors:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            helper_faces, used_helper, used_skip = build_open_sky_pocket_faces(
                floor_ids, floor_z, explicit_start, tool_dia, stock_leave, use_tube_skip=True
            )
            if used_helper and helper_faces:
                helper = doc.addObject("Part::Feature", f"PocketGeo_{spec['id']}")
                helper.Shape = Part.makeCompound(helper_faces) if len(helper_faces) > 1 else helper_faces[0]
                job.Model.addObject(helper)
                op = configure_and_recompute((helper, [f"Face{i}" for i in range(1, len(helper_faces) + 1)]))
                cut_cnt = sum(1 for c in op.Path.Commands if c.Name in ("G1", "G01", "G2", "G02", "G3", "G03"))
                if cut_cnt == 0 and used_skip:
                    # Retry without tube-bore skip in case narrow wall + ExtraOffset left no ring room
                    op.Active = False
                    helper_faces2, used2, _ = build_open_sky_pocket_faces(
                        floor_ids, floor_z, explicit_start, tool_dia, stock_leave, use_tube_skip=False
                    )
                    if used2 and helper_faces2:
                        helper2 = doc.addObject("Part::Feature", f"PocketGeo_{spec['id']}_full")
                        helper2.Shape = Part.makeCompound(helper_faces2) if len(helper_faces2) > 1 else helper_faces2[0]
                        job.Model.addObject(helper2)
                        return configure_and_recompute((helper2, [f"Face{i}" for i in range(1, len(helper_faces2) + 1)]), "_full")
                return op

        if not face_ids and edge_objs:
            # Edge-loop pocket on tube stock: skip the empty centre of the bore
            loop_faces = build_edge_loop_air_skip_faces(edge_objs, tool_dia, stock_leave)
            if loop_faces:
                helper = doc.addObject("Part::Feature", f"PocketGeo_{spec['id']}")
                helper.Shape = Part.makeCompound(loop_faces) if len(loop_faces) > 1 else loop_faces[0]
                job.Model.addObject(helper)
                op = configure_and_recompute((helper, [f"Face{i}" for i in range(1, len(loop_faces) + 1)]))
                cut_cnt = sum(1 for c in op.Path.Commands if c.Name in ("G1", "G01", "G2", "G02", "G3", "G03"))
                if cut_cnt > 0:
                    return op
                op.Active = False  # ring too narrow for the cutter: fall back to the full loop
                return configure_and_recompute((model, pocket_sub), "_full")

        return configure_and_recompute((model, pocket_sub))

    def build_adaptive_op(spec, face_ids, edge_names_list, edge_objs):
        """Builds a FreeCAD Path.Op.Adaptive constant-engagement roughing operation ([R153]).
        Supports `side = 'inside'` (pocket clearing of floors, vertical walls, or closed edge loops,
        including open-sky/overhang/tube-bore helpers) and `side = 'outside'` (roughing around a
        boss or part perimeter from the stock boundary, using `UseOutline = True`)."""
        import Path.Op.Adaptive as AdaptiveOp

        t_num = int(spec["toolNumber"])
        if t_num not in tool_specs:
            raise ValueError(f"Tool T{t_num} has no valid diameter.")
        tool = tool_specs[t_num]
        if tool["type"] not in ADAPTIVE_TOOL_TYPES:
            raise ValueError(
                f"Adaptive clearing needs a flat or bullnose endmill; T{t_num} ({tool['name']}) is {tool['type']}."
            )
        tool_dia = float(tool["diameterMm"])
        stock_leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
        side = "Outside" if str(spec.get("side") or "inside").lower() == "outside" else "Inside"
        stepover = (
            float(spec["stepoverPercent"])
            if spec.get("stepoverPercent") is not None
            else ADAPTIVE_DEFAULT_STEPOVER
        )
        stepover = max(1.0, min(100.0, stepover))
        keep_down = ADAPTIVE_KEEP_DOWN_RATIO if spec.get("keepToolDown", True) is not False else 0.0
        cut_dir = str(spec.get("cutDirection") or "climb").lower()
        if cut_dir == "conventional":
            spec["_message"] = "Adaptive clearing always uses climb milling."
        elif cut_dir == "both":
            spec["_message"] = "FreeCAD adaptive clearing uses climb milling only."

        def make_tube_cleared_2d(z, clip_faces=None):
            """2D pre-cleared polygon(s) for a `tube` stock's open center bore ([R153]).
            FreeCAD's Path.Op.Adaptive ignores holes in the middle of stock; passing the open
            bore as `clearedArea` lets Adaptive2d plunge in air and spiral smoothly outward
            instead of trapping it behind a fake inner island."""
            if str(setup.get("stockShape") or "").lower() != "tube" or not setup.get("stockInnerDiameterMm"):
                return []
            inner_r = float(setup["stockInnerDiameterMm"]) / 2.0
            if inner_r <= 0.5:
                return []
            cx = (float(sb_min[0]) + float(sb_max[0])) / 2.0
            cy = (float(sb_min[1]) + float(sb_max[1])) / 2.0
            bore_face = Part.Face(Part.Wire(Part.makeCircle(inner_r, FreeCAD.Vector(cx, cy, z))))
            if clip_faces:
                try:
                    clip_shape = Part.makeCompound(clip_faces) if len(clip_faces) > 1 else clip_faces[0]
                    common = bore_face.common(clip_shape)
                    if common.isNull() or not common.Faces or common.Area < 0.5:
                        return []
                    region_faces = [f for f in common.Faces if f.Area >= 0.5]
                except Exception:
                    region_faces = [bore_face]
            else:
                region_faces = [bore_face]
            out_wires = []
            for rf in region_faces:
                pts = []
                for e in rf.OuterWire.Edges:
                    for p in e.discretize(Deflection=0.05)[:-1]:
                        pts.append([float(p.x), float(p.y)])
                if len(pts) >= 3:
                    out_wires.append(pts)
            return out_wires

        def configure_and_recompute(base_pair, explicit_start, target_final, op_name_suffix="", extra_cleared_2d=None):
            op = AdaptiveOp.Create(f"Op{spec['id']}{op_name_suffix}", parentJob=job)
            op.Label = str(spec.get("name") or f"Adaptive {spec['id']}")
            op.ToolController = tc_for(spec)
            op.Base = [base_pair]
            op.Side = side
            op.OperationType = "Clearing"
            op.UseOutline = side == "Outside"
            op.FinishingProfile = spec.get("finishPass") is not False
            op.Tolerance = ADAPTIVE_TOLERANCE
            op.StepOverPercent = stepover
            op.StockToLeave = stock_leave
            op.KeepToolDownRatio = keep_down
            op.LiftDistance = ADAPTIVE_LIFT_DISTANCE
            op.HelixMaxRampAngle = ADAPTIVE_HELIX_RAMP_ANGLE
            op.HelixMaxDiameterPercent = 100
            op.HelixMinDiameterPercent = 10
            if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0:
                clear_expr(op, "StepDown", float(spec["stepdownMm"]))
            if explicit_start is not None:
                clear_expr(op, "StartDepth", explicit_start)
            if target_final is not None:
                clear_expr(op, "FinalDepth", target_final)
            if extra_cleared_2d:
                orig_get_cleared = AdaptiveOp.get_cleared_area
                def _get_cleared_with_extra(op_proxy, op_obj, path_arr, z_ovr=None):
                    return orig_get_cleared(op_proxy, op_obj, path_arr, z_ovr) + extra_cleared_2d
                AdaptiveOp.get_cleared_area = _get_cleared_with_extra
                try:
                    doc.recompute()
                finally:
                    AdaptiveOp.get_cleared_area = orig_get_cleared
            else:
                doc.recompute()
            return op

        if side == "Outside":
            if edge_names_list:
                base_pair = (model, edge_names_list)
                ref_top = max(e.BoundBox.ZMax for e in edge_objs)
            elif face_ids:
                base_pair = (model, [f"Face{i}" for i in face_ids])
                ref_top = max(faces[i - 1].BoundBox.ZMax for i in face_ids)
            else:
                import TechDraw
                outline_wire = TechDraw.findShapeOutline(shape, 1, FreeCAD.Vector(0, 0, 1))
                outline_face = Part.Face(outline_wire)
                helper = doc.addObject("Part::Feature", f"AdaptiveOutline_{spec['id']}")
                helper.Shape = outline_face
                job.Model.addObject(helper)
                base_pair = (helper, ["Face1"])
                ref_top = float(mb_max[2])

            explicit_start = stock_z_top if abs(ref_top - float(mb_max[2])) < 0.05 else ref_top
            target_final = None
            if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
                target_final = ref_top - float(spec["depthMm"])
                spec["_targetZMin"] = target_final
            elif edge_objs and face_ids:
                floor_z = min(faces[i - 1].BoundBox.ZMin for i in face_ids)
                if floor_z < ref_top - 0.05:
                    target_final = floor_z
            elif face_ids:
                # Infer bottom Z from hanging walls of a selected top face or selected vertical walls
                wall_mins = []
                for fid in face_ids:
                    f = faces[fid - 1]
                    if is_horizontal_plane(f):
                        fz = f.BoundBox.ZMax
                        for e in f.OuterWire.Edges:
                            for g in _faces_sharing(shape, faces, e, exclude=fid):
                                gf = faces[g - 1]
                                if not is_horizontal_plane(gf) and gf.BoundBox.ZMin < fz - 0.05:
                                    wall_mins.append(gf.BoundBox.ZMin)
                    elif is_vertical_wall(f):
                        wall_mins.append(f.BoundBox.ZMin)
                target_final = min(wall_mins) if wall_mins else float(mb_min[2])
            else:
                target_final = float(mb_min[2])
            if target_final is not None and target_final >= explicit_start - 1e-4:
                target_final = float(mb_min[2])
            return configure_and_recompute(base_pair, explicit_start, target_final)

        # Inside clearing: floor faces, vertical walls, or closed edge loops
        if not face_ids and not edge_names_list:
            raise ValueError("Adaptive clearing requires target face(s) or edge loop(s).")

        floor_ids = [i for i in face_ids if is_horizontal_plane(faces[i - 1], +1)]
        wall_ids = [i for i in face_ids if is_vertical_wall(faces[i - 1])]
        extra_non_floor_ids = []
        if floor_ids:
            floor_edges = [e for i in floor_ids for e in faces[i - 1].Edges]
            kept_face_ids = []
            for i in face_ids:
                if i in floor_ids:
                    kept_face_ids.append(i)
                elif is_vertical_wall(faces[i - 1]) and any(
                    any(fe.isSame(we) for fe in floor_edges) for we in faces[i - 1].Edges
                ):
                    continue  # redundant sidewall of an already-selected floor face
                else:
                    kept_face_ids.append(i)
                    extra_non_floor_ids.append(i)
            adap_sub = [f"Face{i}" for i in kept_face_ids]
        elif face_ids:
            adap_sub = [f"Face{i}" for i in face_ids]
        else:
            adap_sub = edge_names_list

        coplanar_floors = (
            bool(floor_ids)
            and not extra_non_floor_ids
            and (max(faces[i - 1].BoundBox.ZMax for i in floor_ids) - min(faces[i - 1].BoundBox.ZMin for i in floor_ids)) < 0.05
        )
        if wall_ids:
            pocket_top = max(faces[i - 1].BoundBox.ZMax for i in wall_ids)
        elif floor_ids:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            frontier = [faces[i - 1] for i in floor_ids]
            seen_ids = set(floor_ids)
            rising_tops = []
            for _ in range(2):
                f_edges = [e for f in frontier for e in f.Edges]
                nxt = []
                for idx, f in enumerate(faces, 1):
                    if idx in seen_ids:
                        continue
                    if f.BoundBox.ZMax > floor_z + 0.05 and not is_horizontal_plane(f, +1) and not is_horizontal_plane(f, -1):
                        if any(any(fe.isSame(we) for fe in f_edges) for we in f.Edges):
                            seen_ids.add(idx)
                            rising_tops.append(f.BoundBox.ZMax)
                            nxt.append(f)
                frontier = nxt
                if not frontier:
                    break
            pocket_top = max(rising_tops) if rising_tops else stock_z_top
        elif edge_objs:
            pocket_top = max(e.BoundBox.ZMax for e in edge_objs)
        else:
            pocket_top = float(mb_max[2])

        target_final = None
        explicit_start = pocket_top
        if coplanar_floors:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            target_final = floor_z
            if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
                depth = float(spec["depthMm"])
                cand_start = min(stock_z_top, floor_z + depth)
                explicit_start = cand_start if cand_start > floor_z + 0.01 else max(pocket_top, stock_z_top)
            else:
                explicit_start = max(pocket_top, floor_z + 0.1)
        elif spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
            depth = float(spec["depthMm"])
            target_final = pocket_top - depth
            if floor_ids and stock_z_top > pocket_top + 0.05:
                floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
                if abs((stock_z_top - depth) - floor_z) < 0.05:
                    target_final = floor_z
            if not floor_ids:
                spec["_targetZMin"] = target_final
        elif wall_ids:
            target_final = min(faces[i - 1].BoundBox.ZMin for i in wall_ids)
        elif not face_ids and edge_objs:
            adj_wall_bots = [
                f.BoundBox.ZMin for f in faces
                if is_vertical_wall(f)
                and f.BoundBox.ZMin < pocket_top - 0.05
                and any(any(ee.isSame(we) for ee in edge_objs) for we in f.Edges)
            ]
            if adj_wall_bots:
                target_final = min(adj_wall_bots)

        if coplanar_floors:
            floor_z = min(faces[i - 1].BoundBox.ZMin for i in floor_ids)
            # Do NOT punch a fake inner island for tube stock: pass the open bore via clearedArea
            # so Adaptive2d plunges in air and spirals smoothly outward instead of trochoidal loops.
            helper_faces, used_helper, _ = build_open_sky_pocket_faces(
                floor_ids, floor_z, explicit_start, tool_dia, stock_leave, use_tube_skip=False
            )
            if used_helper and helper_faces:
                helper = doc.addObject("Part::Feature", f"AdaptiveGeo_{spec['id']}")
                helper.Shape = Part.makeCompound(helper_faces) if len(helper_faces) > 1 else helper_faces[0]
                job.Model.addObject(helper)
                tube_cleared = make_tube_cleared_2d(floor_z, helper_faces)
                return configure_and_recompute(
                    (helper, [f"Face{i}" for i in range(1, len(helper_faces) + 1)]),
                    explicit_start,
                    target_final,
                    extra_cleared_2d=tube_cleared,
                )
            tube_cleared = make_tube_cleared_2d(floor_z, [faces[i - 1] for i in floor_ids])
            return configure_and_recompute((model, adap_sub), explicit_start, target_final, extra_cleared_2d=tube_cleared)

        if not face_ids and edge_objs:
            tube_cleared = []
            try:
                wires = [Part.Wire(es) for es in Part.sortEdges(list(edge_objs))]
                closed = [w for w in wires if w.isClosed()]
                if len(closed) == 1 and closed[0].BoundBox.ZLength <= 0.05:
                    tube_cleared = make_tube_cleared_2d(closed[0].BoundBox.ZMax, [Part.Face(closed[0])])
            except Exception:
                pass
            return configure_and_recompute((model, adap_sub), explicit_start, target_final, extra_cleared_2d=tube_cleared)

        return configure_and_recompute((model, adap_sub), explicit_start, target_final)

    def edge_index(e):
        idx = shape_idx.edge_index(e)
        if idx is not None:
            return idx
        raise ValueError("Chamfer edge not found in the model.")

    def chamfer_material_side(op, z_edge, off, above=False):
        """'right' / 'left': the side of the longest cutting move (tested at its middle, just below
        the chamfered edge, or just above it for the bottom edge of a chamfer face) the part lies
        on; None when both or neither side is material."""
        pos = None
        best = None  # (length, x, y, tx, ty)
        for c in op.Path.Commands:
            name = c.Name.upper()
            p = c.Parameters
            if name not in ("G0", "G00", "G1", "G01", "G2", "G02", "G3", "G03"):
                continue
            nxt = [float(p.get("X", pos[0] if pos else 0.0)), float(p.get("Y", pos[1] if pos else 0.0)),
                   float(p.get("Z", pos[2] if pos else 1e9))]
            if pos is not None and name not in ("G0", "G00") and nxt[2] <= z_edge + 1e-6:
                if name in ("G1", "G01"):
                    dx, dy = nxt[0] - pos[0], nxt[1] - pos[1]
                    cand = (math.hypot(dx, dy), (pos[0] + nxt[0]) / 2.0, (pos[1] + nxt[1]) / 2.0, dx, dy)
                else:
                    cx, cy = pos[0] + float(p.get("I", 0.0)), pos[1] + float(p.get("J", 0.0))
                    ra = math.hypot(pos[0] - cx, pos[1] - cy)
                    a0 = math.atan2(pos[1] - cy, pos[0] - cx)
                    a1 = math.atan2(nxt[1] - cy, nxt[0] - cx)
                    cw = name in ("G2", "G02")
                    sweep = a1 - a0
                    if cw and sweep >= -1e-9:
                        sweep -= 2 * math.pi
                    elif not cw and sweep <= 1e-9:
                        sweep += 2 * math.pi
                    am = a0 + sweep / 2.0
                    rx, ry = math.cos(am), math.sin(am)
                    cand = (ra * abs(sweep), cx + ra * rx, cy + ra * ry, ry if cw else -ry, -rx if cw else rx)
                if cand[0] > 1e-6 and (best is None or cand[0] > best[0]):
                    best = cand
            pos = nxt
        if best is None:
            return None
        _, x, y, tx, ty = best
        ln = math.hypot(tx, ty)
        right = (ty / ln, -tx / ln)
        d = off + 0.05
        inside = [shape.isInside(FreeCAD.Vector(x + s * right[0] * d, y + s * right[1] * d, z_edge + (0.02 if above else -0.02)), 1e-4, False)
                  for s in (1.0, -1.0)]
        if inside[0] == inside[1]:
            return None
        return "right" if inside[0] else "left"

    def build_chamfer_ops(spec, face_ids, edge_objs):
        """Chamfers convex top edges and/or chamfer faces with FreeCAD Path.Op.Deburr ([R131]).
        Sharp top edges (selected, or the convex top edges of a selected horizontal face or wall)
        are chamfered `chamferWidthMm` wide; a selected planar/conical chamfer face of the model is
        cut through its bottom edge with Deburr width 0 (its own width; a larger chamferWidthMm
        widens it). Deburr puts the tip `ExtraDepth * tan(angle/2)` (+ tip radius, 0 here) to the
        open side of the edge, `Width / tan(angle/2) + ExtraDepth` below it. One Deburr op per
        edge chain, each oriented for the cut direction (climb: part on the right of the cutter)."""
        import Path.Op.Deburr as DeburrOp

        t_num = int(spec["toolNumber"])
        if t_num not in tool_specs:
            raise ValueError(f"Tool T{t_num} has no valid diameter.")
        tool = tool_specs[t_num]
        if tool["type"] not in CHAMFER_TOOL_TYPES:
            raise ValueError(f"Chamfer needs a chamfer, V-bit, spot drill or countersink tool; T{t_num} ({tool['name']}) is {tool['type']}.")
        angle = tool.get("tipAngleDeg")
        if not angle or not 1.0 <= float(angle) < 180.0:
            raise ValueError(f"T{t_num} ({tool['name']}) has no tip angle: set tipAngleDeg in the tool table.")
        angle = float(angle)
        tan_h = math.tan(math.radians(angle / 2.0))
        r_tool = tool["diameterMm"] / 2.0
        extra = CHAMFER_DEFAULT_EXTRA if spec.get("extraDepthMm") is None else max(0.0, float(spec["extraDepthMm"]))
        width = float(spec["chamferWidthMm"]) if spec.get("chamferWidthMm") is not None and float(spec["chamferWidthMm"]) > 0 else None

        sharp = []      # shape edge indexes of sharp convex top edges
        bottoms = []    # (face id, face info, bottom edge indexes) of targeted chamfer faces
        for e in edge_objs:
            if not chamfer_top_edge(shape, faces, e):
                raise ValueError(f"The edge at Z{e.BoundBox.ZMax:.3f} is not a convex top edge a chamfer tool can reach from above (pick the top edge of a wall, pocket or hole).")
            sharp.append(edge_index(e))
        for fid in face_ids:
            f = faces[fid - 1]
            info = chamfer_face_info(f)
            if info:
                if abs(info["angle"] - angle) > CHAMFER_ANGLE_TOL:
                    raise ValueError(f"Chamfer face #{fid} needs a {info['angle']:.1f}° tool; T{t_num} ({tool['name']}) is {angle:.1f}°.")
                if not info["bottom"]:
                    raise ValueError(f"Chamfer face #{fid} has no horizontal bottom edge.")
                for e in info["top"]:
                    for g in _faces_sharing(shape, faces, e, exclude=fid):
                        if faces[g - 1].BoundBox.ZMax > info["zTop"] + 1e-3:
                            raise ValueError(f"Chamfer face #{fid} is a concave bevel under a wall (face #{g} rises above it): a chamfer tool cannot cut it from above.")
                # a slope ending on a floor is cut with the tip on the floor (no extra depth)
                info["onFloor"] = any(is_horizontal_plane(faces[g - 1], +1) for e in info["bottom"]
                                      for g in _faces_sharing(shape, faces, e, exclude=fid))
                bottoms.append((fid, info, [edge_index(e) for e in info["bottom"]]))
                continue
            if is_horizontal_plane(f, +1):
                tops = [e for e in f.Edges if chamfer_top_edge(shape, faces, e)]
            elif is_vertical_wall(f):
                tops = [e for e in f.Edges if abs(e.BoundBox.ZMin - f.BoundBox.ZMax) < 1e-3 and chamfer_top_edge(shape, faces, e)]
            else:
                raise ValueError(f"Face #{fid} cannot be chamfered: target top edges, a horizontal face, a wall, or a planar or conical chamfer face.")
            if not tops:
                raise ValueError(f"Face #{fid} has no convex top edges to chamfer.")
            sharp.extend(edge_index(e) for e in tops)
        sharp = list(dict.fromkeys(sharp))
        if not sharp and not bottoms:
            raise ValueError("Chamfer operation requires target edge(s) or face(s).")
        if sharp and width is None:
            raise ValueError("Chamfering edges needs chamferWidthMm (or target a chamfer face of the model to use its width).")
        # a chamfer face is cut to its own width unless chamferWidthMm (measured, like for sharp
        # edges, from the virtual sharp corner) overrides it; the checks then flag the difference
        face_w = lambda info: width if width is not None else info["w"]
        face_extra = lambda info: 0.0 if info.get("onFloor") else extra
        for w_top, x in ([(width, extra)] if sharp else []) + [(face_w(b[1]), face_extra(b[1])) for b in bottoms]:
            need = w_top + x * tan_h
            if need > r_tool + 1e-6:
                raise ValueError(f"Chamfer width {w_top:.3f} mm with {x:.3f} mm extra depth needs a cutting radius of {need:.3f} mm; T{t_num} ({tool['name']}) reaches {r_tool:.3f} mm.")

        groups = []  # (Deburr width, extra depth, edge indexes)
        if sharp:
            groups.append((width, extra, sharp))
            spec["_chamferDesign"] = [([shape.Edges[i - 1] for i in sharp], width, width / tan_h)]
            spec["_chamferDesignIdx"] = [(list(sharp), width, width / tan_h)]  # cacheable form ([R133])
        by_w = {}
        for b in bottoms:  # Deburr on the face's bottom edge: width beyond the face's own
            by_w.setdefault((round(face_w(b[1]) - b[1]["w"], 4), face_extra(b[1])), []).extend(b[2])
        groups.extend((w, x, idxs) for (w, x), idxs in by_w.items())
        spec["_targets"] = [b[0] for b in bottoms]  # leftover is measured on modelled chamfer faces
        # height of the chamfer above the tool tip: the gouge/leftover check slices it finely
        depths = ([width / tan_h + extra] if sharp else []) + [
            b[1]["h"] + (face_w(b[1]) - b[1]["w"]) / tan_h + face_extra(b[1]) for b in bottoms]
        spec["_coneFineMm"] = min(2.0, max(depths) + 0.05)

        tc = tc_for(spec)
        want = "right" if str(spec.get("cutDirection") or "climb").lower() == "climb" else "left"
        stepdown = float(spec["stepdownMm"]) if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0 else None
        ops = []
        chains = []  # (deburr_w, x_depth, idxs, edges, is_closed_loop, open_group_id)
        next_open_group = 1
        for deburr_w, x_depth, idxs in groups:
            idxs_set = set(idxs)
            for chain in Part.sortEdges([shape_idx.edges[i - 1] for i in idxs]):
                # sortEdges returns (re-oriented) copies: map them back to the model's edges
                chain = [shape_idx.find_by_geom(ce, idxs_set) for ce in chain]
                # Deburr only follows the first edge of an OPEN multi-edge chain: compute each edge
                # individually, then stitch connected edges back into one continuous pass ([R131]).
                try:
                    closed = len(chain) > 1 and Part.Wire(chain).isClosed()
                except Exception:
                    closed = False
                if closed or len(chain) == 1:
                    chains.append((deburr_w, x_depth, idxs, chain, closed, 0))
                else:
                    gid = next_open_group
                    next_open_group += 1
                    chains.extend((deburr_w, x_depth, idxs, [e], False, gid) for e in chain)
        # Create all Deburr ops with analytically predicted Direction (offsetWireCompat returns
        # closed multi-edge loops climb-oriented for CW, while open wires and single-edge full
        # circles have material on the left for CW -> CCW for climb) and recompute once!
        op_meta = []
        for deburr_w, x_depth, idxs, chain, is_closed_loop, open_gid in chains:
            n = len(ops) + 1
            op = DeburrOp.Create(f"Op{spec['id']}_{n}", parentJob=job)
            op.Label = str(spec.get("name") or f"Chamfer {spec['id']}") + (f" {n}" if n > 1 else "")
            op.ToolController = tc
            op.Base = [(model, [f"Edge{edge_index(e)}" for e in chain])]
            op.Width = deburr_w
            op.ExtraDepth = x_depth
            if stepdown:
                clear_expr(op, "StepDown", stepdown)
            if is_closed_loop:
                op.Direction = "CW" if want == "right" else "CCW"
            else:
                op.Direction = "CCW" if want == "right" else "CW"
            ops.append(op)
            z_edge = max(e.BoundBox.ZMax for e in chain)
            on_face = idxs is not sharp  # bottom edges of chamfer faces: the part lies under the slope
            op_meta.append((op, z_edge, x_depth * tan_h, on_face, open_gid))
        if ops:
            doc.recompute()
        flipped = []
        for op, z_edge, off, on_face, _gid in op_meta:
            side = chamfer_material_side(op, z_edge, off, on_face)
            if side is not None and side != want:
                op.Direction = "CCW" if op.Direction == "CW" else "CW"
                flipped.append((op, z_edge, off, on_face))
            elif side != want:
                raise ValueError(f"Could not find the open side of the chamfer edges at Z{z_edge:.3f} (is the edge between a top face and a wall?).")
        if flipped:
            doc.recompute()
            for op, z_edge, off, on_face in flipped:
                side = chamfer_material_side(op, z_edge, off, on_face)
                if side != want:
                    raise ValueError(f"Could not find the open side of the chamfer edges at Z{z_edge:.3f} (is the edge between a top face and a wall?).")

        def stitch_open_chain_ops(chain_items, chain_num):
            """Stitches per-edge Deburr ops from one open chain into a single continuous CustomOp
            so connected edges cut without retracting and re-plunging at every vertex ([R131])."""
            import Path.Op.Custom as CustomOp

            segs = []
            clearance_z = stock_z_top + 5.0
            safe_z = None
            v_feed = float(tc.VertFeed.Value) if getattr(tc, "VertFeed", None) else 2.5
            h_feed = float(tc.HorizFeed.Value) if getattr(tc, "HorizFeed", None) else 5.0
            z_edge_ref = max(it[1] for it in chain_items)
            off_ref = max(it[2] for it in chain_items)

            for sub_op, _ze, _of, _onf, _g in chain_items:
                cx = cy = cz = None
                cur_seg = None
                for c in sub_op.Path.Commands:
                    nm = c.Name
                    p = c.Parameters
                    nx = float(p["X"]) if "X" in p else cx
                    ny = float(p["Y"]) if "Y" in p else cy
                    nz = float(p["Z"]) if "Z" in p else cz
                    if nm in ("G0", "G00"):
                        if cur_seg is not None:
                            if cur_seg["cmds"]:
                                segs.append(cur_seg)
                            cur_seg = None
                        if "Z" in p:
                            if nz > clearance_z:
                                clearance_z = nz
                            if nz > z_edge_ref + 0.1 and (safe_z is None or nz < safe_z):
                                safe_z = nz
                    elif nm in ("G1", "G01", "G2", "G02", "G3", "G03"):
                        has_xy = ("X" in p or "Y" in p)
                        has_z = ("Z" in p)
                        if nm in ("G1", "G01") and has_z and not has_xy and (cz is None or nz < cz - 1e-5):
                            if cur_seg is not None and cur_seg["cmds"]:
                                segs.append(cur_seg)
                            if "F" in p and float(p["F"]) > 0:
                                v_feed = float(p["F"])
                            cur_seg = {"z": nz, "start": (cx, cy), "end": (cx, cy), "cmds": []}
                        elif has_xy and cur_seg is not None:
                            if "F" in p and float(p["F"]) > 0:
                                h_feed = float(p["F"])
                            if cur_seg["start"][0] is None:
                                cur_seg["start"] = (nx, ny)
                            cur_seg["cmds"].append((nm, dict(p)))
                            cur_seg["end"] = (nx, ny)
                    cx, cy, cz = nx, ny, nz
                if cur_seg is not None and cur_seg["cmds"]:
                    segs.append(cur_seg)

            if not segs:
                return None

            if safe_z is None:
                safe_z = min(clearance_z, z_edge_ref + 3.0)
            bridge_tol = max(0.25, 2.5 * off_ref + 0.05)

            def gap_dist(a, b):
                return math.hypot(a["end"][0] - b["start"][0], a["end"][1] - b["start"][1])

            def can_join(a, b):
                d = gap_dist(a, b)
                if d <= 0.05:
                    return True
                if d <= bridge_tol:
                    mx = 0.5 * (a["end"][0] + b["start"][0])
                    my = 0.5 * (a["end"][1] + b["start"][1])
                    try:
                        return not shape.isInside(FreeCAD.Vector(mx, my, z_edge_ref - 0.05), 0.01, True)
                    except Exception:
                        return False
                return False

            def fmt_cmd(nm, params):
                parts = [nm]
                for k in ("X", "Y", "Z", "I", "J", "K", "F"):
                    if k in params:
                        parts.append(f"{k}{float(params[k]):.4f}")
                return " ".join(parts)

            by_z = {}
            for s in segs:
                by_z.setdefault(round(s["z"], 3), []).append(s)

            lines = [f"G0 Z{clearance_z:.4f}"]
            for z_key in sorted(by_z.keys(), reverse=True):
                rem = list(by_z[z_key])
                while rem:
                    # Prefer a segment with no predecessor in rem (the open chain's true start)
                    start_idx = next(
                        (i for i, s in enumerate(rem) if not any(can_join(o, s) for j, o in enumerate(rem) if j != i)),
                        0,
                    )
                    run = [rem.pop(start_idx)]
                    while rem:
                        cur = run[-1]
                        cands = [(gap_dist(cur, s), i) for i, s in enumerate(rem) if can_join(cur, s)]
                        if not cands:
                            break
                        cands.sort(key=lambda t: t[0])
                        run.append(rem.pop(cands[0][1]))
                    s0 = run[0]
                    cut_z = s0["z"]
                    lines.append(f"G0 X{s0['start'][0]:.4f} Y{s0['start'][1]:.4f}")
                    lines.append(f"G0 Z{safe_z:.4f}")
                    lines.append(f"G1 Z{cut_z:.4f} F{v_feed:.4f}")
                    for idx_s, seg in enumerate(run):
                        if idx_s > 0:
                            prev_end = run[idx_s - 1]["end"]
                            if math.hypot(prev_end[0] - seg["start"][0], prev_end[1] - seg["start"][1]) > 1e-4:
                                lines.append(f"G1 X{seg['start'][0]:.4f} Y{seg['start'][1]:.4f} F{h_feed:.4f}")
                        for nm, params in seg["cmds"]:
                            p = dict(params)
                            if "F" not in p:
                                p["F"] = h_feed
                            lines.append(fmt_cmd(nm, p))
                    lines.append(f"G0 Z{clearance_z:.4f}")

            stitched = CustomOp.Create(f"Op{spec['id']}_C{chain_num}", parentJob=job)
            stitched.Label = str(spec.get("name") or f"Chamfer {spec['id']}") + (f" {chain_num}" if chain_num > 1 else "")
            stitched.ToolController = tc
            stitched.Gcode = lines
            return stitched

        # Stitch each multi-edge open chain into one continuous CustomOp and remove per-edge Deburr ops
        final_ops = []
        open_groups = {}
        for item in op_meta:
            gid = item[4]
            if gid == 0:
                final_ops.append(item[0])
            else:
                if gid not in open_groups:
                    open_groups[gid] = []
                    final_ops.append(("open", gid))
                open_groups[gid].append(item)

        if open_groups:
            stitched_any = False
            resolved = []
            chain_counter = 0
            for entry in final_ops:
                if isinstance(entry, tuple) and entry[0] == "open":
                    chain_counter += 1
                    items = open_groups[entry[1]]
                    stitched = stitch_open_chain_ops(items, chain_counter)
                    if stitched is not None:
                        stitched_any = True
                        resolved.append(stitched)
                        for sub_op, *_ in items:
                            try:
                                job.Operations.Group = [o for o in job.Operations.Group if o != sub_op]
                                doc.removeObject(sub_op.Name)
                            except Exception:
                                sub_op.Active = False
                    else:
                        resolved.extend(it[0] for it in items)
                else:
                    resolved.append(entry)
            if stitched_any:
                doc.recompute()
            ops = resolved

        cut_z = [float(c.Parameters["Z"]) for o in ops for c in o.Path.Commands
                 if c.Name in ("G1", "G2", "G3") and "Z" in c.Parameters]
        widths = ([f"{width:.3f} mm"] if sharp else []) + [
            f"{face_w(b[1]):.3f} mm (face #{b[0]}" + (f" is {b[1]['w']:.3f} mm)" if abs(face_w(b[1]) - b[1]['w']) > CHAMFER_WIDTH_TOL else ")")
            for b in bottoms]
        spec["_message"] = (f"Chamfer {', '.join(widths)} with a {angle:g}° tool, {len(ops)} edge chain(s)"
                            + (f", deepest Z{min(cut_z):.3f}" if cut_z else ""))
        return ops[0] if len(ops) == 1 else _OpGroup(ops)

    def build_drill_ops(spec, face_ids, edge_objs):
        """Drills or spot-drills vertical holes via FreeCAD Path.Op.Drilling ([R149]).
        Targets cylindrical hole faces and/or circular hole-rim edges; supports multiple holes in one
        operation (grouped by (StartDepth, FinalDepth) when holes have different tops or depths).
        `drill` supports optional `peckDepthMm` (PeckEnabled/PeckDepth). When `depthMm` is omitted
        on `drill`, through holes (reaching the part bottom) extend by the drill tip cone height so
        the full diameter breaks cleanly through; blind holes drill to the hole bottom (or coaxial
        conical bottom apex). Explicit `depthMm` drills to exact tip depth `holeTop - depthMm`.
        `spot_drill` makes a shallow cut of `depthMm` (default min(1.5, toolRadius*0.6, holeRadius*0.8/tan(angle/2)))."""
        import Path.Op.Drilling as DrillingOp

        is_spot = spec["type"] == "spot_drill"
        t_num = int(spec["toolNumber"])
        if t_num not in tool_specs:
            raise ValueError(f"Tool T{t_num} has no valid diameter.")
        tool = tool_specs[t_num]
        t_type = tool["type"]
        if is_spot:
            if t_type not in SPOT_DRILL_TOOL_TYPES:
                raise ValueError(
                    f"Spot drill needs a spot drill, center drill, chamfer, V-bit, countersink or drill tool; "
                    f"T{t_num} ({tool['name']}) is {t_type}."
                )
            if t_type == "V" and not (tool.get("tipAngleDeg") and 1.0 <= float(tool["tipAngleDeg"]) < 180.0):
                raise ValueError(f"T{t_num} ({tool['name']}) has no tip angle: set tipAngleDeg in the tool table.")
        else:
            if t_type not in DRILL_TOOL_TYPES:
                raise ValueError(
                    f"Drill needs a drill, center drill, spot drill or flat tool; "
                    f"T{t_num} ({tool['name']}) is {t_type}."
                )

        tool_r = float(tool["diameterMm"]) / 2.0
        tip_angle = tool.get("tipAngleDeg")
        tan_h = None
        tip_h = 0.0
        if t_type in ("DRILL", "CENTER", "SPOT_DRILL", "CHAMFER", "V", "COUNTER") and tip_angle and 1.0 <= float(tip_angle) < 180.0:
            tan_h = math.tan(math.radians(float(tip_angle) / 2.0))
            tip_h = tool_r / max(tan_h, 1e-6)

        def find_coaxial_cone_bottom(cyl_fid, cx, cy, z_bot):
            """Finds a coaxial upward-facing conical drill-point bottom sharing a bottom edge of cyl_fid."""
            f = faces[cyl_fid - 1]
            for e in f.Edges:
                if abs(e.BoundBox.ZMax - z_bot) > 0.05:
                    continue
                for g in _faces_sharing(shape, faces, e, exclude=cyl_fid):
                    ci = _vertical_cone_info(faces[g - 1])
                    if ci and ci[5] and math.hypot(ci[0] - cx, ci[1] - cy) < 0.05 and ci[4] < z_bot - 1e-3:
                        return g, ci
            return None, None

        holes = {}  # (round(cx, 3), round(cy, 3)) -> dict
        hole_order = []

        def add_hole(cx, cy, radius, z_top, z_bot, base_sub, target_fids, has_cone_bottom=False):
            key = (round(cx, 3), round(cy, 3))
            if key not in holes:
                holes[key] = {
                    "cx": cx, "cy": cy, "radius": radius,
                    "z_top": z_top, "z_bot": z_bot,
                    "base_sub": base_sub,
                    "target_fids": set(target_fids),
                    "has_cone_bottom": has_cone_bottom,
                }
                hole_order.append(key)
            else:
                h = holes[key]
                h["z_top"] = max(h["z_top"], z_top)
                h["z_bot"] = min(h["z_bot"], z_bot)
                h["radius"] = max(h["radius"], radius)
                h["target_fids"].update(target_fids)
                if has_cone_bottom:
                    h["has_cone_bottom"] = True
                if base_sub.startswith("Face") and not h["base_sub"].startswith("Face"):
                    h["base_sub"] = base_sub

        for fid in face_ids:
            f = faces[fid - 1]
            cyl = _vertical_cylinder_info(f)
            if cyl:
                cx, cy, rad, z_top, z_bot, is_hole = cyl
                if not is_hole:
                    raise ValueError(f"Face #{fid} is an outer cylindrical boss, not a hole.")
                t_fids = {fid}
                has_cone = False
                cone_fid, ci = find_coaxial_cone_bottom(fid, cx, cy, z_bot)
                if cone_fid is not None and ci is not None:
                    z_bot = min(z_bot, ci[4])
                    t_fids.add(cone_fid)
                    has_cone = True
                add_hole(cx, cy, rad, z_top, z_bot, f"Face{fid}", t_fids, has_cone)
                continue
            cone = _vertical_cone_info(f)
            if cone:
                cx, cy, rad, z_top, z_bot, is_bot = cone
                add_hole(cx, cy, rad, z_top, z_bot, f"Face{fid}", {fid}, is_bot)
                continue
            raise ValueError(
                f"Face #{fid} is not a vertical cylindrical hole face (select hole wall faces or circular hole-rim edges)."
            )

        for e in edge_objs:
            if e.Curve.__class__.__name__ != "Circle" or abs(e.Curve.Axis.z) < 0.95 or not is_horizontal_edge(e):
                raise ValueError(
                    f"Edge at Z{e.BoundBox.ZMax:.3f} is not a horizontal circular hole rim edge."
                )
            c = e.Curve.Center
            rad = float(e.Curve.Radius)
            ez = float(e.BoundBox.ZMax)
            adj = _faces_sharing(shape, faces, e)
            found_cyl = None
            is_boss_edge = False
            for g in adj:
                gf = faces[g - 1]
                cyl = _vertical_cylinder_info(gf)
                if cyl and math.hypot(cyl[0] - c.x, cyl[1] - c.y) < 0.05:
                    if not cyl[5]:
                        is_boss_edge = True
                    elif gf.BoundBox.ZMin < ez - 0.05:
                        found_cyl = (g, cyl)
                        break
            if is_boss_edge and found_cyl is None:
                raise ValueError(f"Circular edge at ({c.x:.2f}, {c.y:.2f}) belongs to an outer boss, not a hole.")
            if found_cyl is not None:
                g, cyl = found_cyl
                t_fids = {g}
                z_bot = cyl[4]
                has_cone = False
                cone_fid, ci = find_coaxial_cone_bottom(g, cyl[0], cyl[1], z_bot)
                if cone_fid is not None and ci is not None:
                    z_bot = min(z_bot, ci[4])
                    t_fids.add(cone_fid)
                    has_cone = True
                add_hole(cyl[0], cyl[1], cyl[2], max(ez, cyl[3]), z_bot, f"Face{g}", t_fids, has_cone)
            else:
                add_hole(float(c.x), float(c.y), rad, ez, ez, f"Edge{edge_index(e)}", set(), False)

        if not hole_order:
            raise ValueError(
                f"{'Spot drill' if is_spot else 'Drill'} operation requires cylindrical hole face(s) or circular hole-rim edge(s)."
            )

        part_z_min = float(shape.BoundBox.ZMin)
        explicit_depth = float(spec["depthMm"]) if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0 else None
        peck = (
            float(spec["peckDepthMm"])
            if (not is_spot and spec.get("peckDepthMm") is not None and float(spec["peckDepthMm"]) > 0)
            else None
        )

        # Group holes by (start_z, final_z) so holes with different tops or depths each get their exact depth
        groups = {}
        group_order = []
        all_targets = set()
        for key in hole_order:
            h = holes[key]
            start_z = h["z_top"]
            if is_spot:
                if explicit_depth is not None:
                    d = explicit_depth
                else:
                    cands = [SPOT_DRILL_DEFAULT_DEPTH, tool_r * 0.6]
                    if tan_h is not None and h["radius"] > 0:
                        cands.append(h["radius"] * 0.8 / max(tan_h, 1e-6))
                    hole_depth = h["z_top"] - h["z_bot"]
                    if hole_depth > 0.1:
                        cands.append(hole_depth)
                    d = max(0.2, min(cands))
                final_z = start_z - d
            else:
                if explicit_depth is not None:
                    final_z = start_z - explicit_depth
                else:
                    hole_bot = h["z_bot"]
                    if hole_bot >= start_z - 0.01:
                        raise ValueError(
                            "Could not determine hole depth from the selected edge(s); specify depthMm or select the cylindrical hole face(s)."
                        )
                    is_through = (not h["has_cone_bottom"]) and (hole_bot <= part_z_min + 0.05)
                    final_z = hole_bot - tip_h if (is_through and tip_h > 0.0) else hole_bot
            all_targets.update(h["target_fids"])
            gkey = (round(start_z, 3), round(final_z, 3))
            if gkey not in groups:
                groups[gkey] = (start_z, final_z, [])
                group_order.append(gkey)
            groups[gkey][2].append(h)

        tc = tc_for(spec)
        ops = []
        label_base = str(spec.get("name") or (f"Spot drill {spec['id']}" if is_spot else f"Drill {spec['id']}"))
        for idx, gkey in enumerate(group_order, 1):
            start_z, final_z, grp_holes = groups[gkey]
            op_name = f"Op{spec['id']}" if len(group_order) == 1 else f"Op{spec['id']}_{idx}"
            op = DrillingOp.Create(op_name, parentJob=job)
            op.Label = label_base if idx == 1 else f"{label_base} {idx}"
            op.ToolController = tc
            op.Base = [(model, [h["base_sub"] for h in grp_holes])]
            op.ExtraOffset = "None"
            clear_expr(op, "StartDepth", start_z)
            clear_expr(op, "FinalDepth", final_z)
            clear_expr(op, "SafeHeight", max(stock_z_top + 3.0, start_z + 2.0))
            clear_expr(op, "ClearanceHeight", max(stock_z_top + 5.0, start_z + 5.0))
            if peck is not None:
                op.PeckEnabled = True
                clear_expr(op, "PeckDepth", peck)
            else:
                op.PeckEnabled = False
            ops.append(op)
        doc.recompute()

        min_final = min(groups[g][1] for g in group_order)
        if tip_h > 0.0:
            spec["_coneFineMm"] = min(tip_h, 2.5)
        if is_spot:
            spec["_targets"] = []  # spot drill leaves hole depth for the following drill op ([R149])
            spec["_message"] = f"Spot drill {len(hole_order)} hole(s), deepest Z{min_final:.3f}"
        else:
            spec["_targets"] = sorted(all_targets)
            if explicit_depth is not None:
                spec["_targetZMin"] = min_final
            peck_msg = f", peck {peck:.2f} mm" if peck is not None else ""
            spec["_message"] = f"Drill {len(hole_order)} hole(s){peck_msg}, deepest Z{min_final:.3f}"
        return ops[0] if len(ops) == 1 else _OpGroup(ops)


    def build_bore_ops(spec, face_ids, edge_objs):
        """Helical boring of circular holes/bores with FreeCAD Path.Op.Helix ([R151]).
        Accepts vertical cylindrical internal bore faces (and/or blind bore floor faces) and
        horizontal circular hole-rim edges. Validates tool type (FLAT/BULL/BALL) and tool diameter
        strictly smaller than every targeted bore (including stockToLeaveMm). Groups holes by
        (StartDepth, FinalDepth) top-down when a single operation spans bores of different depths."""
        import Path.Op.Helix as HelixOp

        t_num = int(spec["toolNumber"])
        if t_num not in tool_specs:
            raise ValueError(f"Tool T{t_num} has no valid diameter.")
        tool = tool_specs[t_num]
        if tool["type"] not in BORE_TOOL_TYPES:
            raise ValueError(
                f"Bore needs a flat, bull-nose or ball endmill; T{t_num} ({tool['name']}) is {tool['type']}."
            )
        tool_d = float(tool["diameterMm"])
        stock_leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
        depth_override = float(spec["depthMm"]) if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0 else None

        if not face_ids and not edge_objs:
            raise ValueError("Bore operation requires target cylindrical bore face(s) or circular hole edge(s).")

        def sibling_cyl_walls(cx, cy, rad, z_bot, z_top):
            """All 1-based internal vertical cylinder faces of the same bore (handles split STEP cylinders)."""
            out = []
            for fi, f in enumerate(faces, 1):
                if not is_internal_cylinder(f):
                    continue
                fc = f.Surface.Center
                if (abs(f.Surface.Radius - rad) < 0.05
                        and math.hypot(fc.x - cx, fc.y - cy) < 0.05
                        and f.BoundBox.ZMax >= z_bot - 0.05
                        and f.BoundBox.ZMin <= z_top + 0.05):
                    out.append(fi)
            return out

        holes = []  # list of dicts: {cx, cy, diam, z_top, z_bot, base_sub, wall_fids, floor_fids}

        def add_hole(cx, cy, diam, z_top, z_bot, base_sub, wall_fids, floor_fid=None):
            rad = diam / 2.0
            for h in holes:
                if (math.hypot(h["cx"] - cx, h["cy"] - cy) < 0.05
                        and abs(h["diam"] - diam) < 0.05
                        and h["z_top"] >= z_bot - 0.05 and z_top >= h["z_bot"] - 0.05):
                    h["z_top"] = max(h["z_top"], z_top)
                    h["z_bot"] = min(h["z_bot"], z_bot)
                    h["wall_fids"].update(wall_fids)
                    if floor_fid is not None:
                        h["floor_fids"].add(floor_fid)
                    if h["base_sub"].startswith("Edge") and base_sub.startswith("Face"):
                        h["base_sub"] = base_sub
                    return
            sibs = set(wall_fids)
            if wall_fids:
                sibs.update(sibling_cyl_walls(cx, cy, rad, z_bot, z_top))
                z_top = max([z_top] + [faces[i - 1].BoundBox.ZMax for i in sibs])
                z_bot = min([z_bot] + [faces[i - 1].BoundBox.ZMin for i in sibs])
            holes.append({
                "cx": cx, "cy": cy, "diam": diam, "z_top": z_top, "z_bot": z_bot,
                "base_sub": base_sub, "wall_fids": sibs,
                "floor_fids": {floor_fid} if floor_fid is not None else set(),
            })

        # 1. Cylindrical wall faces first, then optional horizontal circular bore floor faces
        deferred_floors = []
        for fid in face_ids:
            f = faces[fid - 1]
            if f.Surface.__class__.__name__ == "Cylinder" and abs(f.Surface.Axis.z) > 0.95:
                if not is_internal_cylinder(f):
                    raise ValueError(f"Face #{fid} is an external cylinder (boss), not an internal bore.")
                c = f.Surface.Center
                add_hole(c.x, c.y, 2.0 * float(f.Surface.Radius), f.BoundBox.ZMax, f.BoundBox.ZMin, f"Face{fid}", [fid])
            elif is_horizontal_plane(f, +1):
                deferred_floors.append(fid)
            else:
                raise ValueError(f"Face #{fid} is not a vertical cylindrical bore face.")

        for fid in deferred_floors:
            f = faces[fid - 1]
            fz = f.BoundBox.ZMax
            rising = []
            for e in f.OuterWire.Edges:
                for g in _faces_sharing(shape, faces, e, exclude=fid):
                    gf = faces[g - 1]
                    if is_internal_cylinder(gf) and abs(gf.BoundBox.ZMin - fz) < 0.05 and gf.BoundBox.ZMax > fz + 0.05:
                        rising.append(g)
            if not rising:
                raise ValueError(f"Face #{fid} is not a circular bore floor (no vertical cylindrical bore wall rises from it).")
            wf = faces[rising[0] - 1]
            c = wf.Surface.Center
            rad = float(wf.Surface.Radius)
            if any(math.hypot(faces[g - 1].Surface.Center.x - c.x, faces[g - 1].Surface.Center.y - c.y) > 0.05
                   or abs(faces[g - 1].Surface.Radius - rad) > 0.05 for g in rising):
                raise ValueError(f"Face #{fid} borders multiple distinct cylinders; select the bore wall face(s) directly.")
            add_hole(c.x, c.y, 2.0 * rad, max(faces[g - 1].BoundBox.ZMax for g in rising), fz, f"Face{rising[0]}", rising, floor_fid=fid)

        # 2. Horizontal circular hole-rim edges
        for e in edge_objs:
            if not is_horizontal_edge(e) or e.Curve.__class__.__name__ != "Circle" or abs(e.Curve.Axis.z) <= 0.95:
                raise ValueError(f"Edge at Z{e.BoundBox.ZMax:.3f} is not a horizontal circular hole rim.")
            c = e.Curve.Center
            rad = float(e.Curve.Radius)
            diam = 2.0 * rad
            ez = e.BoundBox.ZMax
            shared = _faces_sharing(shape, faces, e)
            walls = [
                g for g in shared
                if is_internal_cylinder(faces[g - 1])
                and abs(faces[g - 1].Surface.Radius - rad) < 0.05
                and math.hypot(faces[g - 1].Surface.Center.x - c.x, faces[g - 1].Surface.Center.y - c.y) < 0.05
            ]
            if walls:
                z_top = max(faces[g - 1].BoundBox.ZMax for g in walls)
                z_bot = min(faces[g - 1].BoundBox.ZMin for g in walls)
                add_hole(c.x, c.y, diam, z_top, z_bot, f"Face{walls[0]}", walls)
            else:
                bosses = [
                    g for g in shared
                    if faces[g - 1].Surface.__class__.__name__ == "Cylinder"
                    and abs(faces[g - 1].Surface.Axis.z) > 0.95
                    and not is_internal_cylinder(faces[g - 1])
                ]
                if bosses:
                    raise ValueError(f"Circular edge at ({c.x:.2f}, {c.y:.2f}) belongs to an external boss, not an internal bore.")
                if depth_override is None:
                    raise ValueError(f"Circular edge at ({c.x:.2f}, {c.y:.2f}) has no cylindrical wall; specify depthMm.")
                eid = shape_idx.edge_index(e)
                if eid is None:
                    raise ValueError("Circular hole edge not found in the model.")
                add_hole(c.x, c.y, diam, ez, ez - depth_override, f"Edge{eid}", [])

        if not holes:
            raise ValueError("No circular bore holes found on the selected faces/edges.")

        # 3. Validate tool diameter & stock-to-leave clearance, compute depths and target faces
        targets = set()
        for h in holes:
            diam = h["diam"]
            if tool_d >= diam - 1e-4:
                raise ValueError(f"Tool Ø{tool_d:g} mm is too large for Ø{diam:.1f} mm bore.")
            if stock_leave > 0.0 and (diam / 2.0 - tool_d / 2.0 - stock_leave) <= 1e-4:
                raise ValueError(
                    f"Tool Ø{tool_d:g} mm with {stock_leave:g} mm stock to leave does not fit inside Ø{diam:.1f} mm bore."
                )
            h_top = h["z_top"]
            start_z = stock_z_top if (h_top >= float(mb_max[2]) - 0.05 and stock_z_top > h_top + 1e-4) else h_top
            final_z = (h_top - depth_override) if depth_override is not None else h["z_bot"]
            if start_z <= final_z + 1e-4:
                raise ValueError(f"Bore at ({h['cx']:.2f}, {h['cy']:.2f}) has non-positive depth (start Z{start_z:.3f}, final Z{final_z:.3f}).")
            h["start_z"] = start_z
            h["final_z"] = final_z

            targets.update(h["wall_fids"])
            if final_z <= h["z_bot"] + 0.05:
                targets.update(h["floor_fids"])
                # Also detect blind bore floor / counterbore seat attached to the bottom of the bore walls
                rad = diam / 2.0
                cx, cy = h["cx"], h["cy"]
                for wfid in h["wall_fids"]:
                    wf = faces[wfid - 1]
                    for we in wf.Edges:
                        if not is_horizontal_edge(we) or abs(we.BoundBox.ZMax - h["z_bot"]) > 0.05:
                            continue
                        for adj in _faces_sharing(shape, faces, we, exclude=wfid):
                            af = faces[adj - 1]
                            if not is_horizontal_plane(af, +1) or abs(af.BoundBox.ZMax - h["z_bot"]) > 0.05:
                                continue
                            abb = af.BoundBox
                            if (abb.XMin >= cx - rad - 0.1 and abb.XMax <= cx + rad + 0.1
                                    and abb.YMin >= cy - rad - 0.1 and abb.YMax <= cy + rad + 0.1):
                                targets.add(adj)

        spec["_targets"] = sorted(targets)
        if depth_override is not None:
            spec["_targetZMin"] = min(h["final_z"] for h in holes)

        # 4. Group holes by (start_z, final_z) sorted top-down so each Helix op gets exact depths
        by_depth = {}
        for h in holes:
            key = (round(h["start_z"], 3), round(h["final_z"], 3))
            by_depth.setdefault(key, []).append(h)

        tc = tc_for(spec)
        cut_dir = str(spec.get("cutDirection") or "climb").lower()
        stepdown = float(spec["stepdownMm"]) if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0 else None
        stepover = max(1, min(100, int(round(float(spec["stepoverPercent"]))))) if spec.get("stepoverPercent") is not None else 50
        ops = []
        for idx_g, ((start_z, final_z), grp) in enumerate(sorted(by_depth.items(), key=lambda kv: (-kv[0][0], -kv[0][1])), 1):
            op = HelixOp.Create(f"Op{spec['id']}" + (f"_{idx_g}" if len(by_depth) > 1 else ""), parentJob=job)
            op.Label = str(spec.get("name") or f"Bore {spec['id']}") + (f" {idx_g}" if idx_g > 1 else "")
            op.ToolController = tc
            op.Base = [(model, [h["base_sub"] for h in grp])]
            op.Side = "Inside"
            op.StartAt = "Inside"
            op.CutMode = "Conventional" if cut_dir == "conventional" else "Climb"
            op.FinishHelixCircle = True
            op.RetractFromWall = False
            op.StepOver = stepover
            op.RadialStockToLeaveOuter = stock_leave
            op.RadialStockToLeaveInner = 0.0
            if stepdown is not None:
                clear_expr(op, "HelixMaxPitch", stepdown)
            clear_expr(op, "StartDepth", start_z)
            clear_expr(op, "FinalDepth", final_z)
            clear_expr(op, "StepDown", start_z - final_z)
            ops.append(op)
        if ops:
            doc.recompute()

        diams = sorted(set(round(h["diam"], 2) for h in holes))
        d_str = f"Ø{diams[0]:g} mm" if len(diams) == 1 else f"Ø{diams[0]:g}–Ø{diams[-1]:g} mm"
        deepest = min(h["final_z"] for h in holes)
        spec["_message"] = (
            f"Helical bore {len(holes)} hole(s) ({d_str}), deepest Z{deepest:.3f}"
            + (f", {stock_leave:g} mm wall stock" if stock_leave > 0 else "")
        )
        return ops[0] if len(ops) == 1 else _OpGroup(ops)

    # ---- Per-op post-processing ([R116], [R133]) ------------------------------------------------
    def post_alone(parts):
        """`grbl` output of one plan operation's FreeCAD op(s) posted alone (the rest inactive)."""
        keep = set(id(p) for p in parts)
        for o in list(job.Operations.Group):
            o.Active = id(o) in keep
        post = PostProcessorFactory.get_post_processor(job, "grbl")
        post._machine = Machine.create_3axis_config()
        post._machine.name = "TouchNC FluidNC"
        post._machine.processing.translate_drill_cycles = True
        post.apply_configuration_bundle()
        post._machine.toolheads = [Toolhead(
            name="Spindle",
            toolhead_type=ToolheadType.ROTARY,
            min_rpm=0,
            max_rpm=24000,
            max_power_kw=1.0,
        )]
        sections = post.export2() or []
        for o in list(job.Operations.Group):
            o.Active = False
        return "\n".join(s[1] for s in sections if s and s[1])

    def path_commands(op):
        return [[c.Name, dict(c.Parameters)] for c in op.Path.Commands]

    class CachedOp:
        """A cached operation's toolpath for the gouge and leftover checks ([R133])."""

        def __init__(self, entry):
            self.Path = Path.Path([Path.Command(n, {k: float(v) for k, v in p.items()}) for n, p in entry["path"]])
            self.Label = entry.get("label") or ""
            self.CycleTime = entry["result"].get("cycleTime", "")

    class _PathSnapshot:
        """A generated op's toolpath copied before posting (posting deactivates the op)."""

        def __init__(self, op):
            self.Path = Path.Path(list(op.Path.Commands))
            self.Label = op.Label
            self.CycleTime = getattr(op, "CycleTime", "")

    def restore_side_fields(spec, entry):
        side = entry.get("side") or {}
        for k in ("_targets", "_targetZMin", "_coneFineMm", "_message"):
            if side.get(k) is not None:
                spec[k] = side[k]
        if side.get("_chamferDesignIdx"):
            spec["_chamferDesign"] = [([shape.Edges[i - 1] for i in idxs], w, d) for idxs, w, d in side["_chamferDesignIdx"]]

    # ---- Operations (`face`, `adaptive`, `contour`, `pocket`, `slot`, `chamfer`, `drill`, `spot_drill`, `bore`) --
    cache = tcp.Cache(plan.get("cache"))
    results = []
    posts = []        # post blocks of the G-code ops, in plan order
    ok_records = []
    for spec in plan.get("operations", []):
        r = {"id": spec["id"], "name": spec.get("name") or f"Op {spec['id']}", "type": spec["type"]}
        context_only = bool(spec.get("contextOnly"))
        if context_only:
            r["context"] = True  # earlier op generated only for the cumulative leftover check ([R126])
        t1 = time.time()
        if spec["type"] not in tcp.SUPPORTED_TYPES:
            r.update(status="skipped", message="Skipped (only face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill and bore supported)")
            r["seconds"] = 0.0
            results.append(r)
            continue

        entry = cache.op_entry(spec["id"])
        if entry is not None:
            try:
                op = CachedOp(entry)
                restore_side_fields(spec, entry)
                results.append(tcp.op_result(spec, entry, context_only))
                if not context_only:
                    posts.append(entry["post"])
                ok_records.append((spec, op, context_only))
                continue
            except Exception:
                log(traceback.format_exc())  # unreadable entry: generate it again

        try:
            face_ids = [int(i) for i in spec.get("faceIds", []) if 1 <= int(i) <= len(faces)]
            edge_names_list, edge_objs = resolve_edges(spec.get("edgeFaces", []))

            if spec["type"] == "face":
                op = build_face_op(spec, face_ids)

            elif spec["type"] == "contour":
                import Path.Op.Profile as ProfileOp
                op = ProfileOp.Create(f"Op{spec['id']}", parentJob=job)
                op.Label = str(spec.get("name") or f"Contour {spec['id']}")
                op.ToolController = tc_for(spec)

                side = "Inside" if str(spec.get("side") or "outside").lower() == "inside" else "Outside"
                cut_dir = str(spec.get("cutDirection") or "climb").lower()
                op.Side = side
                op.UseComp = True
                apply_keep_tool_down(op, spec)

                # Inside contour targeted at coplanar pocket floor face(s) (walls rising from
                # OuterWire): finish only the open-sky perimeter wall down to floor_z, clipping
                # overhangs and ignoring downward through-bores (never gouging below floor_z).
                pocket_floor_ids = []
                pocket_floor_top = None
                if side == "Inside" and not edge_names_list and face_ids:
                    fl_ids = [i for i in face_ids if is_horizontal_plane(faces[i - 1], +1)]
                    if fl_ids:
                        fl_edges = [e for i in fl_ids for e in faces[i - 1].Edges]
                        extra_non_floor = [
                            i for i in face_ids
                            if i not in fl_ids and not (
                                is_vertical_wall(faces[i - 1])
                                and any(any(fe.isSame(we) for fe in fl_edges) for we in faces[i - 1].Edges)
                            )
                        ]
                        z_span = max(faces[i - 1].BoundBox.ZMax for i in fl_ids) - min(faces[i - 1].BoundBox.ZMin for i in fl_ids)
                        if not extra_non_floor and z_span < 0.05:
                            fl_z = min(faces[i - 1].BoundBox.ZMin for i in fl_ids)
                            r_top = find_rising_outer_wall_top(fl_ids, fl_z)
                            if r_top is not None:
                                pocket_floor_ids = fl_ids
                                pocket_floor_top = r_top

                if pocket_floor_ids:
                    floor_z = min(faces[i - 1].BoundBox.ZMin for i in pocket_floor_ids)
                    target_final = floor_z
                    if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
                        cand_start = min(stock_z_top, floor_z + float(spec["depthMm"]))
                        ref_top = cand_start if cand_start > floor_z + 0.01 else max(pocket_floor_top, stock_z_top)
                    else:
                        ref_top = max(pocket_floor_top, floor_z + 0.1)
                    t_num = int(spec["toolNumber"])
                    tool_dia = float(tool_specs[t_num]["diameterMm"]) if t_num in tool_specs else 6.0
                    stock_leave = max(0.0, float(spec.get("stockToLeaveMm") or 0.0))
                    helper_faces, used_helper, _ = build_open_sky_pocket_faces(
                        pocket_floor_ids, floor_z, ref_top, tool_dia, stock_leave, use_tube_skip=False
                    )
                    if used_helper and helper_faces:
                        helper = doc.addObject("Part::Feature", f"ContourGeo_{spec['id']}")
                        helper.Shape = Part.makeCompound(helper_faces) if len(helper_faces) > 1 else helper_faces[0]
                        job.Model.addObject(helper)
                        contour_sub = [f"Face{i}" for i in range(1, len(helper_faces) + 1)]
                        op.Base = [(helper, contour_sub)]
                    else:
                        contour_sub = [f"Face{i}" for i in pocket_floor_ids]
                        op.Base = [(model, contour_sub)]
                else:
                    # FreeCAD Path.Op.Profile ignores edges whenever any Face is also in Base.
                    # When explicit contour edges are given, pass ONLY those edges to Base (any lower
                    # faceIds, e.g. a pocket floor, act as a depth reference rather than the XY outline).
                    contour_sub = edge_names_list if edge_names_list else [f"Face{i}" for i in face_ids]
                    if contour_sub:
                        op.Base = [(model, contour_sub)]

                if side == "Outside":
                    op.Direction = "CW" if cut_dir == "climb" else "CCW"
                else:
                    op.Direction = "CCW" if cut_dir == "climb" else "CW"
                    if not contour_sub:
                        op.processPerimeter = False
                        op.processHoles = True

                if spec.get("stepdownMm") is not None and float(spec["stepdownMm"]) > 0:
                    clear_expr(op, "StepDown", float(spec["stepdownMm"]))
                if spec.get("stockToLeaveMm") is not None and float(spec["stockToLeaveMm"]) >= 0:
                    op.OffsetExtra = float(spec["stockToLeaveMm"])

                # Compute target depths before the first recompute so Profile runs once
                if not pocket_floor_ids:
                    if edge_objs:
                        ref_top = max(e.BoundBox.ZMax for e in edge_objs)
                    elif face_ids:
                        ref_top = max(faces[i - 1].BoundBox.ZMax for i in face_ids)
                    else:
                        ref_top = float(mb_max[2])

                    target_final = None
                    if spec.get("depthMm") is not None and float(spec["depthMm"]) > 0:
                        target_final = ref_top - float(spec["depthMm"])
                    elif edge_objs and face_ids:
                        floor_z = min(faces[i - 1].BoundBox.ZMin for i in face_ids)
                        if floor_z < ref_top - 0.05:
                            target_final = floor_z

                if spec.get("depthMm") is not None and target_final is not None:
                    spec["_targetZMin"] = target_final  # leftover is only expected down to depthMm
                if pocket_floor_ids:
                    clear_expr(op, "StartDepth", ref_top)
                if target_final is not None:
                    clear_expr(op, "FinalDepth", target_final)

                doc.recompute()

                if target_final is not None and op.StartDepth.Value < ref_top:
                    clear_expr(op, "StartDepth", ref_top)
                    doc.recompute()

            elif spec["type"] == "pocket":
                op = build_pocket_op(spec, f"Pocket {spec['id']}", face_ids, edge_names_list, edge_objs)

            elif spec["type"] == "adaptive":
                op = build_adaptive_op(spec, face_ids, edge_names_list, edge_objs)

            elif spec["type"] == "chamfer":
                op = build_chamfer_ops(spec, face_ids, edge_objs)

            elif spec["type"] in ("drill", "spot_drill"):
                op = build_drill_ops(spec, face_ids, edge_objs)

            elif spec["type"] == "bore":
                op = build_bore_ops(spec, face_ids, edge_objs)

            else:  # spec["type"] == "slot"
                t_num = int(spec["toolNumber"])
                if t_num not in tool_specs:
                    raise ValueError(f"Tool T{t_num} has no valid diameter.")
                tspec = tool_specs[t_num]
                has_ceiling = any(is_horizontal_plane(faces[i - 1], -1) for i in face_ids)
                is_undercut = (
                    tspec["type"] == "WOODRUFF"
                    or spec.get("entryPoint") is not None
                    or spec.get("entryFaceId") is not None
                    or has_ceiling
                )
                if is_undercut:
                    import Path.Op.Custom as CustomOp
                    gcode_lines = generate_woodruff_slot_gcode(spec, shape, faces, tspec, stock_z_top, edge_objs)
                    op = CustomOp.Create(f"Op{spec['id']}", parentJob=job)
                    op.Label = str(spec.get("name") or f"Slot {spec['id']}")
                    op.ToolController = tc_for(spec)
                    op.Gcode = gcode_lines
                    doc.recompute()
                else:
                    op = build_pocket_op(spec, f"Slot {spec['id']}", face_ids, edge_names_list, edge_objs)

            moves = sum(
                1 for c in op.Path.Commands
                if c.Name in ("G0", "G00", "G1", "G01", "G2", "G02", "G3", "G03", "G81", "G82", "G83")
            )
            cut_moves = sum(
                1 for c in op.Path.Commands
                if c.Name in ("G1", "G01", "G2", "G02", "G3", "G03", "G81", "G82", "G83")
            )
            if moves == 0 or cut_moves == 0:
                op.Active = False
                r.update(status="empty", message="FreeCAD produced no cutting moves (check targets, tool diameter, and depths)")
            else:
                r.update(status="ok", moves=moves, cycleTime=str(getattr(op, "CycleTime", "")))
                if spec.get("_message"):
                    r["message"] = spec["_message"]
                if "_targets" not in spec:  # chamfer, face, drill, spot_drill and bore set their own targets
                    try:
                        spec["_targets"] = target_faces(spec, faces, shape, edge_objs)
                    except Exception:
                        log(traceback.format_exc())
                        spec["_targets"] = []
                parts = getattr(op, "parts", [op])
                # an independent copy of the toolpath for the checks: posting deactivates the op,
                # which empties its FreeCAD Path
                op = _PathSnapshot(op)
                # the op posted alone: its tool change and moves, reused by every program ([R133])
                tc = parts[0].ToolController
                post_blocks = tcp.split_post(post_alone(parts), tc.ToolNumber, float(tc.SpindleSpeed),
                                             str(getattr(tc, "SpindleDir", "Forward")))
                # FreeCAD makes labels unique within a document: keep the operation's own name in
                # its comments so its blocks do not depend on the other operations of the run
                base = str(spec.get("name") or "")
                if base:
                    post_blocks["name"] = base
                for p in parts:
                    want = p.Label
                    if base and want != base and re.fullmatch(re.escape(base) + r"\d{3}", want):
                        post_blocks["body"] = [f"({base})" if ln == f"({want})" else ln for ln in post_blocks["body"]]
                r["cached"] = False
                if not context_only:
                    posts.append(post_blocks)
                ok_records.append((spec, op, context_only))
                cache.save_op(spec["id"], {
                    "result": {k: r[k] for k in ("status", "moves", "cycleTime", "message") if k in r},
                    "seconds": round(time.time() - t1, 2),
                    "label": parts[0].Label,
                    "path": path_commands(op),
                    "side": {k: spec[k] for k in ("_targets", "_targetZMin", "_coneFineMm", "_message", "_chamferDesignIdx")
                             if spec.get(k) is not None},
                    "post": post_blocks,
                })
        except Exception as e:
            r.update(status="error", message=str(e) or e.__class__.__name__)
            log(traceback.format_exc())
        r["seconds"] = round(time.time() - t1, 2)
        results.append(r)

    # ---- Program: the G-code ops' blocks assembled by touchnc_cam_post ([R116], [R133]) ---------
    gcode = ""
    try:
        gcode = tcp.assemble_program(setup, tool_specs, posts)
    except Exception as e:
        log(traceback.format_exc())
        results.append({"id": None, "name": "post", "status": "error", "message": str(e)})

    extra = {}
    context_ids = set(sp["id"] for sp, _o, c in ok_records if c)
    deviation = bool(plan.get("deviationCheck"))
    any_main = any(not c for _, _, c in ok_records)
    op_bands = {}     # op id -> swept bands, for the leftover check
    gouge_ok = True
    if (plan.get("gougeCheck") or deviation) and any_main:
        st = None
        try:
            reports = []
            computed = 0.0
            for sp, o, c in ok_records:
                g = cache.gouge_entry(sp["id"])
                bands_path = cache.path("gouge", cache.gouge.get(str(sp["id"])), ".npz")
                if g is not None and deviation:
                    try:
                        op_bands[sp["id"]] = load_bands(bands_path)
                    except Exception:
                        log(traceback.format_exc())
                        g = None
                if g is None:
                    tool = tool_specs.get(int(sp["toolNumber"]))
                    if not tool:
                        continue
                    if st is None:
                        # the finished part includes the planned chamfers of sharp edges ([R131])
                        gouge_shape = shape
                        design = [it for s2, _o2, _c2 in ok_records for it in s2.get("_chamferDesign") or []]
                        if design:
                            try:
                                gouge_shape = chamfer_design_shape(shape, design)
                            except Exception:
                                log(traceback.format_exc())
                        st = GougeState(gouge_shape, stock_z_top)
                    report, bands = gouge_check_op(sp, o, tool, st)
                    computed += report["seconds"]
                    op_bands[sp["id"]] = bands
                    if bands_path:
                        try:
                            os.makedirs(os.path.dirname(bands_path), exist_ok=True)
                            save_bands(bands_path, bands)
                            cache.save("gouge", cache.gouge.get(str(sp["id"])), {"report": report})
                        except Exception:
                            log(traceback.format_exc())
                    g = {"report": report}
                reports.append({**g["report"], **({"context": True} if c else {})})
            extra["gouge"] = tcp.merge_gouge(reports, time.time() - st.t0 if st else 0.0)
            if st is None:
                extra["gouge"]["cached"] = True
        except GougeBudgetExceeded:
            extra["gouge"] = {"checked": False, "error": f"Gouge check stopped after {GOUGE_TIME_BUDGET:.0f} s (toolpath too complex)."}
            gouge_ok = False
        except Exception as e:
            log(traceback.format_exc())
            extra["gouge"] = {"checked": False, "error": str(e) or e.__class__.__name__}
            gouge_ok = False
    if deviation and any_main:
        lo = cache.leftover_entry()
        if lo is not None:
            extra["leftover"] = {**tcp.with_context(lo["report"], context_ids), "cached": True}
        elif not gouge_ok:
            extra["leftover"] = {"checked": False, "error": "The gouge check did not finish, so leftover was not measured."}
        else:
            try:
                stock = {
                    "round": str(setup.get("stockShape") or "box").lower() in ("cylinder", "tube"),
                    "min": [float(v) for v in sb_min], "max": [float(v) for v in sb_max],
                    "center": ((float(sb_min[0]) + float(sb_max[0])) / 2.0, (float(sb_min[1]) + float(sb_max[1])) / 2.0),
                    "r": (float(sb_max[0]) - float(sb_min[0])) / 2.0,
                    "ri": float(setup["stockInnerDiameterMm"]) / 2.0 if setup.get("stockInnerDiameterMm") else None,
                }
                recs = [(sp, o, c, sp.get("_targets") or [], sp.get("_targetZMin")) for sp, o, c in ok_records]
                ops_left, plan_left, secs, budget_hit = leftover_check(
                    recs, [op_bands.get(sp["id"], []) for sp, _o, _c in ok_records], shape, faces, tool_specs, stock,
                    stock_z_top, plan_check=bool(plan.get("planCheck")))
                extra["leftover"] = {"checked": True, "operations": ops_left, "seconds": secs,
                                     **({"plan": plan_left} if plan_left else {})}
                if not budget_hit:
                    cache.save("leftover", cache.leftover_key, {"report": extra["leftover"]})
            except Exception as e:
                log(traceback.format_exc())
                extra["leftover"] = {"checked": False, "error": str(e) or e.__class__.__name__}
    write_result(tcp.finish_response(results, gcode, extra, T0))


try:
    main()
except Exception as exc:
    log(traceback.format_exc())
    write_result({
        "ok": False,
        "gcode": "",
        "error": str(exc) or exc.__class__.__name__,
        "operations": [],
        "seconds": round(time.time() - T0, 2),
    })
