"""Program assembly from per-operation post blocks and the toolpath cache files ([R116], [R133])."""

import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
import touchnc_cam_post as tcp  # noqa: E402

SETUP = {
    "wcs": "G54", "stockShape": "box",
    "workStockBounds": {"min": [-10, -10, -10], "max": [10, 10, 0]},
    "workModelBounds": {"min": [-10, -10, -10], "max": [10, 10, 0]},
}
TOOLS = [
    {"number": 1, "name": "6mm flat 3FL", "type": "FLAT", "diameterMm": 6, "fluteLengthMm": 15},
    {"number": 2, "name": "12mm 90deg chamfer", "type": "CHAMFER", "diameterMm": 12},
]


def single(tool, label, rpm, moves, op_label):
    """`grbl` output of one operation posted alone, as FreeCAD writes it."""
    return "\n".join([
        "(Machine: TouchNC FluidNC)", "(Document: TouchNC)", "(Output Time: 2026-01-01 00:00:00)",
        f"(T{tool}={label}002)", "(Fixture: G54)", "G21", "G54",
        f"({label}002)", f"M6 T{tool}", f"G43 H{tool}", f"M3 S{rpm}",
        f"({op_label})", *moves,
    ])


OP1 = single(1, "6mm flat 3FL", 12000, ["G0 Z5.000", "G0 X0.000 Y0.000", "G1 X0.000 Y0.000 Z-2.000 F100.000", "G1 X5.000 Y0.000 Z-2.000 F800.000", "G0 Z5.000"], "Pocket")
OP2 = single(1, "6mm flat 3FL", 12000, ["G0 Z5.000", "G0 X8.000 Y0.000", "G1 X8.000 Y0.000 Z-3.000 F100.000", "G1 X8.000 Y5.000 Z-3.000 F600.000", "G0 Z5.000"], "Outline")
OP3 = single(2, "12mm 90deg chamfer", 9000, ["G0 Z5.000", "G0 X1.000 Y1.000", "G1 Z-1.100 F100.000", "G1 X3.000 Y1.000 Z-1.100 F300.000", "G0 Z5.000"], "Chamfer")
OP4 = single(1, "6mm flat 3FL", 15000, ["G0 Z5.000", "G0 X2.000 Y2.000", "G1 X2.000 Y2.000 Z-1.000 F100.000", "G0 Z5.000"], "Finish")


def blocks(raw, tool, rpm):
    return tcp.split_post(raw, tool, rpm)


class AssembleTest(unittest.TestCase):
    def setUp(self):
        self.specs = tcp.tool_specs_from(TOOLS)
        self.p1, self.p2, self.p3, self.p4 = (blocks(OP1, 1, 12000), blocks(OP2, 1, 12000),
                                              blocks(OP3, 2, 9000), blocks(OP4, 1, 15000))

    def test_split_post_blocks(self):
        """[R133] one op posted alone splits into header (tool list line apart), tool change and body"""
        self.assertEqual(self.p1["tline"], "(T1=6mm flat 3FL002)")
        self.assertEqual(self.p1["head"][-2:], ["G21", "G54"])
        self.assertEqual(self.p1["tc"], ["(6mm flat 3FL002)", "M6 T1", "G43 H1", "M3 S12000"])
        self.assertEqual(self.p1["body"][0], "(Pocket)")
        self.assertEqual((self.p1["tool"], self.p1["rpm"]), (1, 12000.0))

    def test_same_tool_and_speed_has_no_second_tool_change(self):
        """[R134] [R133] [R116] consecutive ops of the same tool and spindle speed emit one T1 M6 (FreeCAD's needsTcOp)"""
        raw = tcp.assemble_raw([self.p1, self.p2, self.p3, self.p4])
        lines = raw.splitlines()
        self.assertEqual([ln for ln in lines if ln.startswith("(T") and "=" in ln], ["(T1=6mm flat 3FL002)", "(T2=12mm 90deg chamfer002)"])
        self.assertEqual([ln for ln in lines if ln.startswith("M6")], ["M6 T1", "M6 T2", "M6 T1"])  # op 4: other speed
        prog = tcp.assemble_program(SETUP, self.specs, [self.p1, self.p2, self.p3, self.p4])
        out = prog.splitlines()
        self.assertEqual([ln for ln in out if ln.endswith(" M6")], ["T1 M6", "T2 M6", "T1 M6"])
        self.assertEqual(out[0:2], ["(STOCK L=20.000 W=20.000 H=10.000)", "G0 G54 G17 G21 G40 G90 G94"])
        self.assertEqual(out[2:4], ["(Machine: TouchNC FluidNC)", "(T1=6mm flat 3FL)"])
        self.assertEqual(out[-4:], ["G90 G0 Z25.000", "M9", "M5", "M30"])
        self.assertIn("(TOOL T2 TYPE=CHAMFER D=12.000 ANGLE=90.00)", out)
        # tool change: safe retract, coolant/spindle off, T<n> M6, G90 WCS, spindle start + 3 s spin-up dwell
        tc1 = out.index("T1 M6")
        self.assertEqual(out[tc1 - 3:tc1 + 4], ["G90 G0 Z25.000", "M9", "M5", "T1 M6", "G90 G54", "M3 S12000", "G4 P3"])
        # op 2 follows op 1 directly (no spindle stop, dwell or tool change between them)
        i = out.index("(Outline)")
        self.assertEqual(out[i - 1], "G0 Z5.000")
        self.assertIn("M3 S15000", out)
        # 3 tool starts from stopped -> 3 spin-up dwells
        self.assertEqual(out.count("G4 P3"), 3)

    def test_emits_op_comment_when_body_has_none(self):
        """[R154] [R133] assemble_raw emits (OP <name>) for operations whose body lacks a leading comment"""
        no_comment_1 = {**self.p1, "body": self.p1["body"][1:], "name": "Rough Pocket"}
        no_comment_2 = {**self.p2, "body": self.p2["body"][1:], "name": "Finish Profile"}
        prog = tcp.assemble_program(SETUP, self.specs, [no_comment_1, no_comment_2])
        out = prog.splitlines()
        self.assertIn("(OP Rough Pocket)", out)
        self.assertIn("(OP Finish Profile)", out)
        self.assertLess(out.index("(OP Rough Pocket)"), out.index("(OP Finish Profile)"))

    def test_single_op_program_is_a_complete_program(self):
        """[R134] [R133] the op's own blocks give the program a request with only that op produces"""
        prog = tcp.assemble_program(SETUP, self.specs, [self.p2]).splitlines()
        self.assertEqual(prog[:5], [
            "(STOCK L=20.000 W=20.000 H=10.000)", "G0 G54 G17 G21 G40 G90 G94",
            "(Machine: TouchNC FluidNC)", "(T1=6mm flat 3FL)", "(Fixture: G54)",
        ])
        # no redundant bare G21 / G54 lines in the preamble
        self.assertNotIn("G21", prog[:prog.index("T1 M6")])
        self.assertNotIn("G54", prog[:prog.index("T1 M6")])
        self.assertIn("T1 M6", prog)
        # custom WCS (G55) is reflected in both safety reset line and post-M6 re-assert
        prog55 = tcp.assemble_program({**SETUP, "wcs": "G55"}, self.specs, [self.p2]).splitlines()
        self.assertEqual(prog55[1], "G0 G55 G17 G21 G40 G90 G94")
        self.assertEqual(prog55[prog55.index("T1 M6") + 1], "G90 G55")
        self.assertEqual(tcp.assemble_program(SETUP, self.specs, []), "")

    def test_merge_gouge(self):
        """[R124] [R133] per-op gouge results merge into the request report (largest locations first)"""
        loc = lambda op, v: {"opId": op, "opName": f"Op {op}", "xMm": 0, "yMm": 0, "zMm": 0, "zMinMm": 0, "zMaxMm": 0, "volumeMm3": v}
        rep = tcp.merge_gouge([
            {"id": 1, "name": "Op 1", "volume": 0.5, "maxDepthMm": 0.1, "toleranceMm": 0.02, "locations": [loc(1, 0.5)]},
            {"id": 2, "name": "Op 2", "volume": 2.0, "maxDepthMm": 0.4, "toleranceMm": 0.05, "locations": [loc(2, 2.0)], "context": True},
        ], 1.234)
        self.assertEqual(rep["volumeMm3"], 2.5)
        self.assertFalse(rep["ok"])
        self.assertEqual(rep["maxDepthMm"], 0.4)
        self.assertEqual([l["opId"] for l in rep["locations"]], [2, 1])
        self.assertEqual(rep["operations"][1], {"id": 2, "name": "Op 2", "volumeMm3": 2.0, "maxDepthMm": 0.4, "toleranceMm": 0.05, "context": True})
        self.assertEqual(rep["seconds"], 1.23)

    def test_fluidnc_expands_canned_drill_cycles(self):
        """[R149] fluidnc_fixups defensively expands G81/G82/G83 and strips G80/G98/G99 into pure G0/G1 (+ G4)"""
        drill_tools = tcp.tool_specs_from([
            {"number": 1, "name": "6mm drill", "type": "DRILL", "diameterMm": 6},
            {"number": 2, "name": "10mm spot drill", "type": "SPOT_DRILL", "diameterMm": 10},
        ])
        self.assertEqual(drill_tools[1]["tipAngleDeg"], 118.0)
        self.assertEqual(drill_tools[2]["tipAngleDeg"], 90.0)
        raw = "\n".join([
            "(Machine: TouchNC FluidNC)", "(T1=6mm drill)", "G21", "G54",
            "(6mm drill)", "M6 T1", "G43 H1", "M3 S4000",
            "(Drill holes)",
            "G0 Z5.000",
            "G98 G83 X-5.000 Y0.000 Z-8.000 R2.000 Q3.000 F120.000",
            "X5.000 Y0.000",
            "G80",
            "G99 G82 X0.000 Y4.000 Z-2.000 R2.000 P0.500 F100.000",
            "G80",
            "G81 X0.000 Y-4.000 Z-5.000 R2.000 F120.000",
            "G80",
        ])
        out = tcp.fluidnc_fixups(raw, SETUP, drill_tools)
        for bad in ("G80", "G81", "G82", "G83", "G98", "G99"):
            self.assertNotRegex(out, rf"\b{bad}\b")
        self.assertIn("(TOOL T1 TYPE=DRILL D=6.000 ANGLE=118.00)", out)
        # Peck drill reached Z-8.000 at both X-5 and X5 with intermediate pecks
        self.assertIn("G1 X-5.000 Y0.000 Z-8.000 F120.000", out)
        self.assertIn("G1 X5.000 Y0.000 Z-8.000 F120.000", out)
        # G82 dwell preserved as G4 P0.500
        self.assertIn("G1 X0.000 Y4.000 Z-2.000 F100.000", out)
        self.assertIn("G4 P0.500", out)
        # G81 expanded to G1
        self.assertIn("G1 X0.000 Y-4.000 Z-5.000 F120.000", out)
        # No downward G0 below stock top (Z=0)
        for ln in out.splitlines():
            if ln.startswith("G0 ") and "Z-" in ln:
                self.fail(f"Sub-surface rapid leaked: {ln}")

    def test_helical_bore_gcode_preserved(self):
        """[R151] [R116] fluidnc_fixups preserves helical G2/G3 X Y Z I J F moves and splits diagonal retracts"""
        raw = single(1, "6mm flat 3FL", 12000, [
            "G0 Z5.000", "G0 X3.000 Y0.000", "G1 Z0.000 F266.670",
            "G3 X-3.000 Y0.000 Z-1.000 F400.562 I-3.000 J0.000",
            "G3 X3.000 Y0.000 Z-2.000 F400.562 I3.000 J0.000",
            "G2 X-3.000 Y0.000 Z-3.000 F400.562 I-3.000 J0.000",
            "G0 X1.500 Y0.000 Z3.000",
            "G0 Z5.000",
        ], "Bore 12mm")
        prog = tcp.assemble_program(SETUP, self.specs, [blocks(raw, 1, 12000)])
        out = prog.splitlines()
        self.assertIn("G3 X-3.000 Y0.000 Z-1.000 F400.562 I-3.000 J0.000", out)
        self.assertIn("G3 X3.000 Y0.000 Z-2.000 F400.562 I3.000 J0.000", out)
        self.assertIn("G2 X-3.000 Y0.000 Z-3.000 F400.562 I-3.000 J0.000", out)
        # Diagonal retract out of the bore splits into vertical Z retract first, then XY rapid
        i = out.index("G2 X-3.000 Y0.000 Z-3.000 F400.562 I-3.000 J0.000")
        self.assertEqual(out[i + 1:i + 3], ["G0 Z3.000", "G0 X1.500 Y0.000"])
        self.assertIn("bore", tcp.SUPPORTED_TYPES)


class CachedRunTest(unittest.TestCase):
    """The FreeCAD-free run Electron starts when every op and check of a request is cached."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="camcache-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.cache = tcp.Cache({"dir": self.dir, "ops": {"1": "k1", "2": "k2"}, "gouge": {"1": "g1", "2": "g2"}, "leftover": "L"})
        for op_id, raw, rpm in (("1", OP1, 12000), ("2", OP2, 12000)):
            self.cache.save_op(op_id, {"result": {"status": "ok", "moves": 5, "cycleTime": "00:00:10"}, "post": blocks(raw, 1, rpm)})
            self.cache.save("gouge", f"g{op_id}", {"report": {"id": int(op_id), "name": f"Op {op_id}", "volume": 0.0, "maxDepthMm": 0.0, "toleranceMm": 0.02, "locations": []}})
        self.cache.save("leftover", "L", {"report": {"checked": True, "operations": [{"id": 1, "name": "Op 1", "checked": True, "context": True}, {"id": 2, "name": "Op 2", "checked": True}]}})
        self.plan = {"setup": SETUP, "tools": TOOLS, "cache": {"dir": self.dir, "ops": {"1": "k1", "2": "k2"}, "gouge": {"1": "g1", "2": "g2"}, "leftover": "L"},
                     "operations": [{"id": 1, "name": "Pocket", "type": "pocket", "toolNumber": 1}, {"id": 2, "name": "Outline", "type": "contour", "toolNumber": 1}]}

    def test_assembles_cached_ops_and_checks(self):
        """[R134] [R133] cached ops, gouge results and leftover verdicts answer a request without FreeCAD"""
        plan = {**self.plan, "gougeCheck": True, "deviationCheck": True}
        plan["operations"] = [{**plan["operations"][0], "contextOnly": True}, plan["operations"][1]]
        res = tcp.assemble_cached(plan, 0.0)
        self.assertTrue(res["ok"])
        self.assertEqual([(o["id"], o["cached"], o.get("context")) for o in res["operations"]], [(1, True, True), (2, True, None)])
        self.assertIn("(Outline)", res["gcode"])
        self.assertNotIn("(Pocket)", res["gcode"])  # context-only ops are not in the program
        self.assertTrue(res["gouge"]["cached"])
        self.assertEqual(res["gouge"]["operations"][0].get("context"), True)
        # context flags follow the current request, not the request that computed the verdicts
        self.assertEqual([o.get("context") for o in res["leftover"]["operations"]], [True, None])

    def test_cache_miss(self):
        """[R134] [R133] a missing entry is reported as a cache miss (Electron then runs FreeCAD)"""
        os.remove(os.path.join(self.dir, "leftover", "L.json"))
        with self.assertRaises(tcp.CacheMiss):
            tcp.assemble_cached({**self.plan, "deviationCheck": True}, 0.0)
        self.assertTrue(tcp.assemble_cached(self.plan, 0.0)["ok"])  # without checks the ops suffice
        with open(os.path.join(self.dir, "ops", "k2.json"), "w") as f:
            json.dump({"v": tcp.CACHE_VERSION + 1}, f)  # another cache format
        with self.assertRaises(tcp.CacheMiss):
            tcp.assemble_cached(self.plan, 0.0)


if __name__ == "__main__":
    unittest.main()
