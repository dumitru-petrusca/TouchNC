"""G-code execution: targets, units, distance modes, work offsets, arcs and probing."""

import unittest

from tests.sim.helpers import SimTestCase


class MotionTest(SimTestCase):
    def test_g0_g1_absolute(self):
        self.ok('G0 X10 Y20', 'G1 Z-5 F500')
        self.assertEqual(self.sim.state, 'Run')
        self.settle()
        self.assertPos(self.sim.mpos, [10, 20, -5])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sim.modal['motion'], 'G1')

    def test_g91_incremental(self):
        self.ok('G91', 'G0 X5', 'G0 X5 Y-1')
        self.settle()
        self.assertPos(self.sim.mpos, [10, -1, 0])

    def test_g20_converts_targets_and_feed(self):
        self.ok('G20', 'G1 X1 F10')
        self.assertAlmostEqual(self.sim.modal['F'], 254.0)
        self.settle()
        self.assertPos(self.sim.mpos, [25.4, 0, 0])
        self.assertIn('G20', self.sim.gc_report())
        self.assertIn('F10 ', self.sim.gc_report())  # reported in the current units

    def test_motion_mode_is_modal(self):
        self.ok('G1 F100', 'X3', 'Y4')
        self.settle()
        self.assertPos(self.sim.mpos, [3, 4, 0])

    def test_feed_moves_need_a_feed_rate(self):
        self.assertEqual(self.cmd('G1 X1'),
                         ['[MSG:ERR: Bad GCode: G1 X1]', 'error:22', '[MSG:ERR: Undefined feed rate]'])

    def test_errors(self):
        self.assertEqual(self.cmd('G1 X')[1], 'error:2')
        self.assertEqual(self.cmd('G41')[1], 'error:20')
        self.assertEqual(self.cmd('M98')[1], 'error:20')
        self.assertEqual(self.cmd('G32 Z-1')[1], 'error:20')  # threading needs 'synchro' in the config
        self.assertFalse(self.sim.busy())

    def test_comments_are_ignored(self):
        self.ok('G0 X1 (move) ; more', '(only a comment)')
        self.settle()
        self.assertPos(self.sim.mpos, [1, 0, 0])

    def test_alarm_locks_gcode(self):
        self.sim.state = 'Alarm'
        self.assertEqual(self.cmd('G0 X1')[0], 'error:9')
        self.assertEqual(self.cmd('$X'), ['[MSG:INFO: Caution: Unlocked]', 'ok'])
        self.ok('G0 X1')


class WorkOffsetTest(SimTestCase):
    def test_g10_l2_sets_the_offset(self):
        self.ok('G10 L2 P1 X5 Y-3', 'G0 X0 Y0')
        self.settle()
        self.assertPos(self.sim.wcs['G54'], [5, -3, 0])
        self.assertPos(self.sim.mpos, [5, -3, 0])

    def test_g10_p0_is_the_current_wcs(self):
        self.ok('G56', 'G10 L2 P0 Z7')
        self.assertPos(self.sim.wcs['G56'], [0, 0, 7])
        self.assertPos(self.sim.wcs['G54'], [0, 0, 0])

    def test_g10_l20_makes_the_current_position_the_value(self):
        self.ok('G0 X10', 'G10 L20 P2 X3')
        self.assertPos(self.sim.wcs['G55'], [7, 0, 0])
        self.ok('G55', 'G0 X3')
        self.settle()
        self.assertPos(self.sim.mpos, [10, 0, 0])

    def test_g10_l20_accounts_for_g92_and_tool_length(self):
        self.ok('G0 Z-10', 'G92 Z0', 'G43.1 Z2', 'G10 L20 P1 Z1')
        # -10 (planned) - g92 (-10) - tlo (2) - 1
        self.assertAlmostEqual(self.sim.wcs['G54'][2], -3)

    def test_g10_errors(self):
        self.assertEqual(self.cmd('G10 L3 P1 X1')[1], 'error:20')
        self.assertEqual(self.cmd('G10 L2 P7 X1')[1], 'error:20')

    def test_g53_moves_in_machine_coordinates(self):
        self.ok('G10 L2 P1 X5 Z5', 'G53 G0 X1 Z1')
        self.settle()
        self.assertPos(self.sim.mpos, [1, 0, 1])
        self.ok('G0 X0')  # G53 is non-modal
        self.settle()
        self.assertPos(self.sim.mpos, [5, 0, 1])

    def test_g92_and_g92_1(self):
        self.ok('G0 X10 Y4', 'G92 X0 Y1')
        self.assertPos(self.sim.g92, [10, 3, 0])
        self.assertPos(self.sim.wco(), [10, 3, 0])
        self.ok('G92.1')
        self.assertPos(self.sim.g92, [0, 0, 0])

    def test_g43_1_tool_length_offset(self):
        self.ok('G43.1 Z2.5')
        self.assertAlmostEqual(self.sim.tlo, 2.5)
        self.assertPos(self.sim.wco(), [0, 0, 2.5])
        self.ok('G0 Z0')
        self.settle()
        self.assertPos(self.sim.mpos, [0, 0, 2.5])
        self.ok('G49')
        self.assertEqual(self.sim.tlo, 0.0)
        self.ok('G20', 'G43.1 Z1')
        self.assertAlmostEqual(self.sim.tlo, 25.4)

    def test_status_report_shows_wco(self):
        self.ok('G10 L2 P1 X1 Y2 Z3')
        self.assertIn('|WCO:1.000,2.000,3.000|', self.sim.status_report())


class ArcTest(SimTestCase):
    def arc_points(self):
        return [m.target for m in self.sim.queue]

    def test_g2_clockwise_with_ijk(self):
        self.ok('G2 X10 Y0 I5 J0 F1000')
        points = self.arc_points()
        self.assertPos(points[-1], [10, 0, 0])
        self.assertAlmostEqual(max(p[1] for p in points), 5, places=1)  # clockwise from (0,0) goes over the top
        self.assertGreaterEqual(min(p[1] for p in points), -1e-9)
        self.settle()
        self.assertPos(self.sim.mpos, [10, 0, 0])

    def test_g3_counterclockwise(self):
        self.ok('G3 X10 Y0 I5 J0 F1000')
        self.assertAlmostEqual(min(p[1] for p in self.arc_points()), -5, places=1)

    def test_radius_format(self):
        self.ok('G2 X10 Y0 R5 F1000')
        points = self.arc_points()
        self.assertPos(points[-1], [10, 0, 0])
        self.assertAlmostEqual(max(p[1] for p in points), 5, places=1)

    def test_radius_too_small_is_an_invalid_target(self):
        self.assertEqual(self.cmd('G2 X20 Y0 R5 F1000')[1], 'error:33')

    def test_arc_needs_a_feed_rate(self):
        self.assertEqual(self.cmd('G2 X10 I5')[1], 'error:22')

    def test_g18_plane(self):
        self.ok('G18 G2 X10 Z0 I5 K0 F1000')
        points = self.arc_points()
        self.assertTrue(all(abs(p[1]) < 1e-9 for p in points))
        self.assertAlmostEqual(max(abs(p[2]) for p in points), 5, places=1)


class ProbeTest(SimTestCase):
    """The simulated probe surface is the plane at machine Z = probe_z (-30 by default)."""

    def test_contact(self):
        self.ok('G38.2 Z-50 F100')
        self.settle()
        self.assertPos(self.sim.mpos, [0, 0, -30])
        self.assertPos(self.sim.prb, [0, 0, -30])
        self.assertEqual(self.sim.prb_ok, 1)
        self.assertIn('[PRB:0.000,0.000,-30.000:1]', self.sent())
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sim.modal['motion'], 'G0')  # probing doesn't change the motion mode

    def test_probe_contact_leaves_the_machine_idle_at_once(self):
        # FluidNC finishes the probe line before reading the next command, so a jog sent in reply to
        # [PRB:] finds the machine idle.
        self.ok('G38.2 Z-50 F6000')
        self.sim.tick(0.25)  # 25 mm: not there yet
        self.assertEqual(self.sim.state, 'Run')
        self.sim.tick(0.1)  # reaches the surface with time to spare
        self.assertEqual(self.sim.state, 'Idle')
        self.assertFalse(self.sim.busy())
        self.assertEqual(self.cmd('$J=G91 Z5 F1000'), ['ok'])

    def test_contact_drops_the_queued_moves(self):
        self.ok('G38.2 Z-50 F100', 'G0 Z0')
        self.settle()
        self.assertPos(self.sim.mpos, [0, 0, -30])

    def test_p_sets_the_wcs_axis_on_contact(self):
        self.ok('G55', 'G38.2 Z-50 P5 F100')
        self.settle()
        self.assertAlmostEqual(self.sim.wcs['G55'][2], -35)
        self.assertPos(self.sim.wcs['G54'], [0, 0, 0])
        self.assertIn('[MSG:INFO: Probe offset applied:]', self.sent())

    def test_p_allows_one_axis_only(self):
        self.assertEqual(self.cmd('G38.2 X1 Z-50 P5 F100')[1], 'error:36')

    def test_g38_6_is_metric_and_incremental(self):
        self.ok('G0 Z-10', 'G20', 'G90')
        self.settle()
        self.ok('G38.7 Z-5 F100')  # G38.3 behaviour: no alarm on a miss
        self.assertAlmostEqual(self.sim.modal['F'], 100)  # F is in mm/min too
        self.settle()
        self.assertPos(self.sim.mpos, [0, 0, -15])
        self.assertEqual(self.sim.modal['units'], 'G20')
        self.assertEqual(self.sim.modal['distance'], 'G90')

    def test_g38_6_contact_with_p(self):
        self.ok('G20', 'G38.6 Z-50 P2 F100')
        self.settle()
        self.assertPos(self.sim.mpos, [0, 0, -30])
        self.assertAlmostEqual(self.sim.wcs['G54'][2], -32)  # P in mm as well

    def test_misses(self):
        for probe, alarm in [('G38.2', True), ('G38.3', False), ('G38.4', True), ('G38.5', False),
                             ('G38.6', True), ('G38.7', False), ('G38.8', True), ('G38.9', False)]:
            with self.subTest(probe=probe):
                self.output.clear()
                self.sim.state = 'Idle'
                self.sim.mpos = [0.0, 0.0, 0.0]
                self.ok(f'{probe} Z-10 F1000')
                self.settle()
                self.assertPos(self.sim.mpos, [0, 0, -10])
                self.assertEqual(self.sim.prb_ok, 0)
                self.assertIn('[PRB:0.000,0.000,-10.000:0]', self.sent())
                self.assertEqual(self.sim.state, 'Alarm' if alarm else 'Idle')
                self.assertEqual('ALARM:5' in self.sent(), alarm)


class SimulatedTimeTest(SimTestCase):
    def test_feed_rate_and_overrides(self):
        self.ok('G1 X10 F600')  # 10 mm/s
        self.sim.tick(0.5)
        self.assertPos(self.sim.mpos, [5, 0, 0])
        self.assertIn('|FS:600,0|', self.sim.status_report())
        self.cmd('\x92')  # feed override -10%
        self.assertEqual(self.sim.feed_ovr, 90)

    def test_feed_hold_and_resume(self):
        self.ok('G1 X10 F600')
        self.sim.tick(0.5)
        self.cmd('!')
        self.assertEqual(self.sim.state, 'Hold')
        self.sim.tick(1.0)
        self.assertPos(self.sim.mpos, [5, 0, 0])
        self.cmd('~')
        self.settle()
        self.assertPos(self.sim.mpos, [10, 0, 0])

    def test_reset_while_moving_raises_alarm_3(self):
        self.ok('G1 X10 F600')
        self.sim.tick(0.1)
        reply = self.cmd('\x18')
        self.assertEqual(reply[0], 'ALARM:3')
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertFalse(self.sim.busy())


if __name__ == '__main__':
    unittest.main()
