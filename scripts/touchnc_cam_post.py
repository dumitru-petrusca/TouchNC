"""FreeCAD-free half of the TouchNC CAM generator ([R116], [R124], [R133]).

`scripts/touchnc_cam.py` (run by `freecadcmd`) imports this module for everything that does not need
FreeCAD: the FluidNC program assembly (tool-change blocks, header, `fluidnc_fixups`), the merge of
per-operation gouge results into the request's gouge report, the per-operation toolpath cache
files, and the response. Electron runs this file directly with a plain Python 3 (no FreeCAD) when
every operation and check of a request is already cached, so there is a single implementation of
the program assembly for fresh, partly cached and fully cached requests:

  TOUCHNC_CAM_IN=plan.json TOUCHNC_CAM_OUT=result.json python3 scripts/touchnc_cam_post.py

Cache layout (keys are computed by Electron's `camCache.cjs`, never here):
  <dir>/ops/<op key>.json         one generated operation (toolpath, check fields, post blocks)
  <dir>/gouge/<gouge key>.json    its gouge result (+ .npz swept bands for the leftover check)
  <dir>/leftover/<setup key>.json leftover verdicts of one setup's ordered operations
"""
import json
import os
import re
import sys
import time

CACHE_VERSION = 1
GOUGE_TOL = 0.02
GOUGE_MAX_LOCATIONS = 8
CHAMFER_DEFAULT_ANGLE = {"CHAMFER": 90.0, "SPOT_DRILL": 90.0, "COUNTER": 90.0}  # V-bits must give one
DEFAULT_TIP_ANGLE = {**CHAMFER_DEFAULT_ANGLE, "CENTER": 90.0, "DRILL": 118.0}
SUPPORTED_TYPES = ("face", "adaptive", "contour", "pocket", "slot", "chamfer", "drill", "spot_drill", "bore")


def log(*a):
    print("[touchnc-cam]", *a, file=sys.stderr)


# ---- Tools ----------------------------------------------------------------------------------
def tool_specs_from(tools):
    """Tool number -> structured tool of the request (tools without a valid diameter are left out)."""
    specs = {}
    for t in tools or []:
        dia = t.get("diameterMm")
        if dia is None or float(dia) <= 0:
            continue
        num = int(t["number"])
        t_type = str(t.get("type") or "FLAT").upper()
        tip_angle = float(t["tipAngleDeg"]) if t.get("tipAngleDeg") is not None else DEFAULT_TIP_ANGLE.get(t_type)
        specs[num] = {
            "number": num,
            "name": str(t.get("name") or f"T{num}"),
            "type": t_type,
            "diameterMm": float(dia),
            "fluteLengthMm": float(t["fluteLengthMm"]) if t.get("fluteLengthMm") is not None else None,
            "shankDiameterMm": float(t["shankDiameterMm"]) if t.get("shankDiameterMm") is not None else None,
            "cornerRadiusMm": float(t["cornerRadiusMm"]) if t.get("cornerRadiusMm") is not None else None,
            "tipAngleDeg": tip_angle,
        }
    return specs


def tool_comment(t):
    s = f"(TOOL T{t['number']} TYPE={t['type']} D={t['diameterMm']:.3f}"
    if t.get("cornerRadiusMm") is not None and float(t["cornerRadiusMm"]) > 0:
        s += f" CR={float(t['cornerRadiusMm']):.3f}"
    if t.get("fluteLengthMm") is not None:
        s += f" FL={float(t['fluteLengthMm']):.3f}"
    if t.get("shankDiameterMm") is not None:
        s += f" SD={float(t['shankDiameterMm']):.3f}"
    if t.get("tipAngleDeg") is not None:
        s += f" ANGLE={float(t['tipAngleDeg']):.2f}"
    if t.get("taperAngleDeg") is not None:
        s += f" TAPER={float(t['taperAngleDeg']):.2f}"
    return s + ")"


# ---- FluidNC program ([R116], [R149]) ---------------------------------------------------------
_CANNED_G = re.compile(r"\bG0?(8[0123]|9[89])\b", re.IGNORECASE)
_MOTION_G = re.compile(r"\bG0?([0123])\b", re.IGNORECASE)
_WORD_RE = re.compile(r"([A-Za-z])(-?\d+(?:\.\d+)?)")


def _expand_canned_drills(lines):
    """Defensive expansion of any canned drill cycles (`G81`/`G82`/`G83`, `G98`/`G99`, `G80`) into
    pure `G0`/`G1` (and `G4` for `G82`) moves for FluidNC, which rejects canned drill cycles ([R149]).
    FreeCAD's `grbl` post with `translate_drill_cycles = True` already expands these, so this is a
    safety net guaranteeing zero canned cycle words ever reach FluidNC."""
    out = []
    pos = {"X": 0.0, "Y": 0.0, "Z": None}
    feed = None
    return_mode = "G98"
    initial_z = None
    active = None
    params = {}
    for raw in lines:
        s = raw.strip()
        if not s or s.startswith("("):
            out.append(raw)
            continue
        code_part = re.sub(r"\(.*?\)", "", s)
        g_matches = [int(m.group(1)) for m in _CANNED_G.finditer(code_part)]
        mot_matches = [int(m.group(1)) for m in _MOTION_G.finditer(code_part)]
        words = {m.group(1).upper(): float(m.group(2)) for m in _WORD_RE.finditer(code_part)}
        if "F" in words:
            feed = words["F"]
        if 98 in g_matches:
            return_mode = "G98"
        if 99 in g_matches:
            return_mode = "G99"
        if 80 in g_matches:
            active = None
            params = {}
            initial_z = None
        if mot_matches:
            active = None
            params = {}
            initial_z = None

        cycle = next((g for g in g_matches if g in (81, 82, 83)), None)
        if cycle is not None:
            if active is None:
                initial_z = pos["Z"]
            active = cycle
            for k in ("Z", "R", "Q", "P", "F"):
                if k in words:
                    params[k] = words[k]
        elif active is not None and not mot_matches and ("X" in words or "Y" in words or "Z" in words):
            for k in ("Z", "R", "Q", "P", "F"):
                if k in words:
                    params[k] = words[k]
        else:
            cleaned = _CANNED_G.sub("", s).strip()
            cleaned = re.sub(r"\s{2,}", " ", cleaned)
            if cleaned:
                for k in "XYZ":
                    if k in words:
                        pos[k] = words[k]
                out.append(cleaned)
            continue

        x = words.get("X", pos["X"])
        y = words.get("Y", pos["Y"])
        r_z = params.get("R", pos["Z"] if pos["Z"] is not None else 5.0)
        z_bot = params.get("Z", r_z)
        f_val = params.get("F", feed)
        f_str = f" F{f_val:.3f}" if f_val is not None and f_val > 0 else ""
        retract_z = initial_z if (return_mode == "G98" and initial_z is not None and initial_z > r_z + 1e-6) else r_z

        if pos["Z"] is None or pos["Z"] < r_z - 1e-6:
            out.append(f"G0 Z{r_z:.3f}")
        out.append(f"G0 X{x:.3f} Y{y:.3f}")
        out.append(f"G0 Z{r_z:.3f}")
        if active == 83 and params.get("Q", 0.0) > 1e-6 and z_bot < r_z - 1e-6:
            q = params["Q"]
            cur = r_z
            prev = r_z
            while cur > z_bot + 1e-6:
                if prev < r_z - 1e-6:
                    out.append(f"G0 X{x:.3f} Y{y:.3f} Z{min(r_z, prev + 0.15):.3f}")
                cur = max(z_bot, cur - q)
                out.append(f"G1 X{x:.3f} Y{y:.3f} Z{cur:.3f}{f_str}")
                out.append(f"G0 X{x:.3f} Y{y:.3f} Z{r_z:.3f}")
                prev = cur
            if retract_z > r_z + 1e-6:
                out.append(f"G0 Z{retract_z:.3f}")
        else:
            out.append(f"G1 X{x:.3f} Y{y:.3f} Z{z_bot:.3f}{f_str}")
            if active == 82 and params.get("P", 0.0) > 0:
                out.append(f"G4 P{params['P']:.3f}")
            out.append(f"G0 X{x:.3f} Y{y:.3f} Z{retract_z:.3f}")
        pos["X"], pos["Y"], pos["Z"] = x, y, retract_z
    return out


def fluidnc_fixups(text, setup, tool_specs):
    """FreeCAD `grbl` output -> FluidNC program (aligned with FluidPost, [R116]):
    `(STOCK …)` comment, safety reset `G0 <WCS> G17 G21 G40 G90 G94`, no `G43 Hn`, no canned drill
    cycles (`G81`–`G83`/`G98`/`G99`), safe tool-change sequence (`G90 G0 Z<top+25>`, `M9`, `M5`,
    `T<n> M6`, `G90 <WCS>`) once per tool change, `G4 P3` spindle spin-up dwell when starting from
    stopped, sub-surface rapids as `G1`, diagonal retracts split, and safe end (`G90 G0 Z<top+25>`,
    `M9`, `M5`, `M30`)."""
    sb_min = setup["workStockBounds"]["min"]
    sb_max = setup["workStockBounds"]["max"]
    stock_z_top = float(sb_max[2])
    wcs = str(setup.get("wcs") or "G54").strip().upper()
    if not re.match(r"^G5[4-9]$", wcs):
        wcs = "G54"
    stock_shape = str(setup.get("stockShape") or "box").lower()
    stock_comment = (
        f"(STOCK L={float(sb_max[0]) - float(sb_min[0]):.3f} "
        f"W={float(sb_max[1]) - float(sb_min[1]):.3f} "
        f"H={float(sb_max[2]) - float(sb_min[2]):.3f}"
    )
    if stock_shape == "tube" and setup.get("stockInnerDiameterMm"):
        stock_comment += f" SHAPE=TUBE ID={float(setup['stockInnerDiameterMm']):.3f}"
    elif stock_shape == "cylinder":
        stock_comment += " SHAPE=CYLINDER"
    stock_comment += ")"
    out = [stock_comment, f"G0 {wcs} G17 G21 G40 G90 G94"]
    pos = {"X": 0.0, "Y": 0.0, "Z": 1e9}
    feed = None
    tool_change_z = stock_z_top + 25.0
    current_tool = None
    spindle_on = False
    last_spindle_cmd = None
    for line in _expand_canned_drills(text.splitlines()):
        s = line.strip()
        if not s:
            continue
        if re.match(r"^G43\s+H\d+$", s):
            continue
        if s.startswith("(Output Time") or s.startswith("(Document"):
            continue
        # Drop FreeCAD's bare preamble G21 / WCS lines (already in the FluidPost safety reset line)
        if current_tool is None and (s == "G21" or s == wcs):
            continue
        if s.startswith("(T"):
            s = re.sub(r"\d{3}\)$", ")", s)
        tm = re.match(r"^(?:M0?6\s+T(\d+)|T(\d+)\s+M0?6)\b", s)
        if tm:
            t_num = int(tm.group(1) or tm.group(2))
            if t_num in tool_specs:
                t_info = tool_specs[t_num]
                clean_label = re.sub(r"[()]", "", str(t_info["name"])).strip()
                # Drop FreeCAD's redundant pre-M6 tool-label comment if it matches the tool name
                if out and out[-1].startswith("(") and out[-1].endswith(")"):
                    prev_clean = re.sub(r"\d{3}$", "", out[-1][1:-1]).strip()
                    if prev_clean == clean_label or prev_clean == f"T{t_info['number']} {clean_label}":
                        out.pop()
                if t_num == current_tool:
                    continue
                current_tool = t_num
                # Emit FluidNC tool-change sequence for atc_tool_table / M6_macro:
                # tool comments, safe Z retract, coolant/spindle stop, T<n> M6 (applies G43.1 Z<offset>
                # from the tool table and pauses at M0 for manual swap), then re-assert G90 + WCS.
                if clean_label:
                    out.append(f"({clean_label})")
                out.append(tool_comment(t_info))
                out.append(f"G90 G0 Z{tool_change_z:.3f}")
                out.append("M9")
                out.append("M5")
                out.append(f"T{t_num} M6")
                out.append(f"G90 {wcs}")
                pos["Z"] = tool_change_z
                feed = None
                spindle_on = False
                continue

        if re.match(r"^M0?[34]\b", s):
            was_off = not spindle_on
            spindle_on = True
            last_spindle_cmd = s
            out.append(s)
            if was_off:
                out.append("G4 P3")
            continue
        if re.match(r"^M0?5\b", s):
            spindle_on = False

        words = {m.group(1): float(m.group(2)) for m in re.finditer(r"([XYZF])(-?\d+(?:\.\d+)?)", s)}
        if s.startswith(("G1 ", "G01 ", "G2 ", "G02 ", "G3 ", "G03 ")):
            if not spindle_on and last_spindle_cmd:
                out.append(last_spindle_cmd)
                out.append("G4 P3")
                spindle_on = True
            if "F" in words:
                feed = words["F"]
        if s.startswith("G0 ") and feed:
            nxt = {k: words.get(k, pos[k]) for k in "XYZ"}
            same_xy = nxt["X"] == pos["X"] and nxt["Y"] == pos["Y"]
            if same_xy and nxt["Z"] >= pos["Z"]:
                pass  # pure upward retract stays rapid
            elif nxt["Z"] < stock_z_top - 1e-6:
                s = "G1" + s[2:] + f" F{feed:.3f}"
            elif pos["Z"] < stock_z_top - 1e-6 and not same_xy:
                out.append(f"G0 Z{nxt['Z']:.3f}")
                s = f"G0 X{nxt['X']:.3f} Y{nxt['Y']:.3f}"
        if s.startswith(("M6", "M06")):
            feed = None
        for k in "XYZ":
            if k in words:
                pos[k] = words[k]
        out.append(s)
    out += [f"G90 G0 Z{tool_change_z:.3f}", "M9", "M5", "M30"]
    return "\n".join(out) + "\n"


_M6 = re.compile(r"^(?:M0?6\s+T\d+|T\d+\s+M0?6)\b")
_AFTER_M6 = re.compile(r"^(?:G43\b|M0?[34789]\b|S\d)")
_HEADER_TOOL = re.compile(r"^\(T\d+=")


def split_post(raw, tool, rpm, direction="Forward"):
    """Splits the `grbl` output of ONE operation posted alone into the blocks the program assembly
    reuses ([R133]): `head` (header and preamble without the `(T<n>=…)` tool list line, which is
    `tline` and goes back at `tpos`), `tc` (the tool change: label comment, `M6 T<n>`, `G43`, spindle)
    and `body` (the operation's own moves)."""
    lines = [ln for ln in raw.splitlines() if ln.strip()]
    i = next((k for k, ln in enumerate(lines) if _M6.match(ln.strip())), None)
    if i is None:
        raise ValueError("post-processor output has no tool change")
    start = i - 1 if i > 0 and lines[i - 1].startswith("(") and lines[i - 1].endswith(")") else i
    j = i + 1
    while j < len(lines) and _AFTER_M6.match(lines[j].strip()):
        j += 1
    head = lines[:start]
    tpos = next((k for k, ln in enumerate(head) if _HEADER_TOOL.match(ln)), None)
    tline = head[tpos] if tpos is not None else None
    if tpos is not None:
        head = head[:tpos] + head[tpos + 1:]
    return {"head": head, "tpos": tpos, "tline": tline, "tc": lines[start:j], "body": lines[j:],
            "tool": int(tool), "rpm": float(rpm), "dir": str(direction)}


def assemble_raw(posts):
    """`grbl` text of several operations in order, as FreeCAD posts one job: the header of the first
    with every tool's `(T<n>=…)` line (first use order), then each operation's body, preceded by its
    tool change when the tool number, spindle speed or direction differs from the previous one
    (FreeCAD's `needsTcOp`)."""
    if not posts:
        return ""
    first = posts[0]
    tlines, seen = [], set()
    for p in posts:
        if p.get("tline") and p["tool"] not in seen:
            seen.add(p["tool"])
            tlines.append(p["tline"])
    head = list(first["head"])
    at = first["tpos"] if first.get("tpos") is not None else len(head)
    out = head[:at] + tlines + head[at:]
    prev = None
    for p in posts:
        if prev is None or prev["tool"] != p["tool"] or prev["rpm"] != p["rpm"] or prev["dir"] != p["dir"]:
            out.extend(p["tc"])
        body = list(p["body"])
        op_name = re.sub(r"[()]", "", str(p.get("name") or "")).strip()
        if op_name and (not body or not body[0].strip().startswith("(")):
            body.insert(0, f"(OP {op_name})")
        out.extend(body)
        prev = p
    return "\n".join(out)


def assemble_program(setup, tool_specs, posts):
    """The FluidNC program of the given operations' post blocks (in order); '' without any."""
    raw = assemble_raw(posts)
    return fluidnc_fixups(raw, setup, tool_specs) if raw.strip() else ""


# ---- Gouge report ([R124]) --------------------------------------------------------------------
def merge_gouge(op_reports, seconds):
    """The request's gouge report from per-operation results (plan order). Each op report holds
    `id`, `name`, `volume` (unrounded), `maxDepthMm`, `toleranceMm`, every `locations` entry (largest
    first) and optionally `context`."""
    locations = []
    by_op = []
    total = 0.0
    for r in op_reports:
        locations.extend(r.get("locations") or [])
        total += float(r.get("volume") or 0.0)
        by_op.append({
            "id": r["id"], "name": r["name"],
            "volumeMm3": round(float(r.get("volume") or 0.0), 4), "maxDepthMm": r.get("maxDepthMm", 0.0),
            "toleranceMm": r.get("toleranceMm", GOUGE_TOL),
            **({"context": True} if r.get("context") else {}),
        })
    locations.sort(key=lambda g: -g["volumeMm3"])
    return {
        "checked": True,
        "toleranceMm": GOUGE_TOL,
        "ok": total <= 1e-3,
        "volumeMm3": round(total, 4),
        "maxDepthMm": round(max([o["maxDepthMm"] for o in by_op] or [0.0]), 3),
        "locationCount": len(locations),
        "locations": locations[:GOUGE_MAX_LOCATIONS],
        "operations": by_op,
        "seconds": round(seconds, 2),
    }


def with_context(leftover, context_ids):
    """A cached leftover report with the `context` flags of the current request ([R126])."""
    out = dict(leftover)
    ops = []
    for o in leftover.get("operations") or []:
        o = {k: v for k, v in o.items() if k != "context"}
        if o.get("id") in context_ids:
            o["context"] = True
        ops.append(o)
    out["operations"] = ops
    return out


# ---- Cache files ([R133]) ---------------------------------------------------------------------
class Cache:
    """Per-operation cache files under `plan["cache"]["dir"]`; a no-op without a cache spec."""

    def __init__(self, spec):
        spec = spec or {}
        self.dir = spec.get("dir")
        self.ops = {str(k): v for k, v in (spec.get("ops") or {}).items()}
        self.gouge = {str(k): v for k, v in (spec.get("gouge") or {}).items()}
        self.leftover_key = spec.get("leftover")

    def path(self, kind, key, ext=".json"):
        return os.path.join(self.dir, kind, f"{key}{ext}") if self.dir and key else None

    def load(self, kind, key):
        p = self.path(kind, key)
        if not p or not os.path.exists(p):
            return None
        try:
            with open(p, encoding="utf-8") as f:
                data = json.load(f)
            if data.get("v") != CACHE_VERSION:
                return None
            os.utime(p, None)  # least-recently-used eviction ([R133])
            return data
        except Exception as e:
            log(f"cache read failed {p}: {e}")
            return None

    def save(self, kind, key, data):
        p = self.path(kind, key)
        if not p:
            return
        try:
            os.makedirs(os.path.dirname(p), exist_ok=True)
            tmp = f"{p}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"v": CACHE_VERSION, **data}, f)
            os.replace(tmp, p)
        except Exception as e:
            log(f"cache write failed {p}: {e}")

    def op_entry(self, op_id):
        return self.load("ops", self.ops.get(str(op_id)))

    def save_op(self, op_id, entry):
        self.save("ops", self.ops.get(str(op_id)), entry)

    def gouge_entry(self, op_id):
        return self.load("gouge", self.gouge.get(str(op_id)))

    def leftover_entry(self):
        return self.load("leftover", self.leftover_key)


def op_result(spec, entry, context_only):
    """The response record of a cached operation."""
    r = {"id": spec["id"], "name": spec.get("name") or f"Op {spec['id']}", "type": spec["type"]}
    if context_only:
        r["context"] = True
    r.update(entry["result"])
    r["cached"] = True
    r["seconds"] = 0.0
    return r


def finish_response(results, gcode, extra, t0):
    has_error = any(r["status"] in ("error", "empty") for r in results if not r.get("context"))
    payload = {"ok": (not has_error) and bool(gcode), "gcode": gcode, "operations": results}
    payload.update(extra)
    payload["seconds"] = round(time.time() - t0, 2)
    return payload


# ---- Assembler-only run (every operation and check cached, no FreeCAD) -------------------------
class CacheMiss(Exception):
    pass


def assemble_cached(plan, t0):
    cache = Cache(plan.get("cache"))
    setup = plan["setup"]
    tool_specs = tool_specs_from(plan.get("tools"))
    results, posts, gouge_reports = [], [], []
    context_ids = set()
    need_gouge = bool(plan.get("gougeCheck") or plan.get("deviationCheck"))
    for spec in plan.get("operations", []):
        context_only = bool(spec.get("contextOnly"))
        if context_only:
            context_ids.add(spec["id"])
        entry = cache.op_entry(spec["id"])
        if entry is None or spec["type"] not in SUPPORTED_TYPES:
            raise CacheMiss(f"op {spec['id']}")
        results.append(op_result(spec, entry, context_only))
        if not context_only:
            post = dict(entry["post"])
            if spec.get("name") and not post.get("name"):
                post["name"] = spec["name"]
            posts.append(post)
        if need_gouge:
            g = cache.gouge_entry(spec["id"])
            if g is None:
                raise CacheMiss(f"gouge {spec['id']}")
            gouge_reports.append({**g["report"], **({"context": True} if context_only else {})})
    extra = {}
    any_main = any(not r.get("context") for r in results)
    if need_gouge and any_main:
        extra["gouge"] = {**merge_gouge(gouge_reports, 0.0), "cached": True}
    if plan.get("deviationCheck") and any_main:
        lo = cache.leftover_entry()
        if lo is None:
            raise CacheMiss("leftover")
        extra["leftover"] = {**with_context(lo["report"], context_ids), "cached": True}
    gcode = assemble_program(setup, tool_specs, posts)
    return finish_response(results, gcode, extra, t0)


def main():
    t0 = time.time()
    in_path = os.environ.get("TOUCHNC_CAM_IN", "plan.json")
    out_path = os.environ.get("TOUCHNC_CAM_OUT", "result.json")
    with open(in_path, encoding="utf-8") as f:
        plan = json.load(f)
    try:
        payload = assemble_cached(plan, t0)
    except CacheMiss as e:
        payload = {"ok": False, "cacheMiss": True, "gcode": "", "operations": [], "error": f"cache miss: {e}"}
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=1)


if __name__ == "__main__":
    main()
