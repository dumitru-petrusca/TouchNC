"""Homing ($H, $Hx), mirroring FluidNC's Machine/Homing.cpp rules."""

import copy
import unittest

from tests.sim.helpers import BASE_CONFIG, SimTestCase


def config_with_homing(**homing):
    """homing: axis letter -> homing block (dict), e.g. z={'cycle': 1, 'mpos_mm': 5}."""
    cfg = copy.deepcopy(BASE_CONFIG)
    for axis, block in homing.items():
        cfg['axes'][axis]['homing'] = block
    return cfg


class HomingTest(SimTestCase):
    homing = dict(x={'mpos_mm': 10.0},  # cycle defaults to 0: not homed by $H
                  y={'cycle': 2, 'mpos_mm': 20.0},
                  z={'cycle': 1, 'mpos_mm': 5.0})

    def config(self):
        return config_with_homing(**self.homing)

    def test_h_homes_the_axes_with_a_positive_cycle_in_cycle_order(self):
        self.sim.mpos = [1.0, 2.0, 3.0]
        self.ok('$H')
        self.assertEqual(self.sim.state, 'Home')
        self.assertEqual([m.kind for m in self.sim.queue], ['home', 'home'])
        self.assertPos(self.sim.queue[0].target, [1, 2, 5])  # cycle 1: Z
        self.assertPos(self.sim.queue[1].target, [1, 20, 5])  # cycle 2: Y
        self.settle()
        self.assertPos(self.sim.mpos, [1, 20, 5])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sent().count('[MSG:INFO: Homed]'), 1)

    def test_h_axis_homes_that_axis_whatever_its_cycle(self):
        self.ok('$HX')
        self.assertEqual(len(self.sim.queue), 1)
        self.assertPos(self.sim.queue[0].target, [10, 0, 0])
        self.settle()
        self.assertPos(self.sim.mpos, [10, 0, 0])

    def test_homing_unlocks_an_alarm(self):
        self.sim.state = 'Alarm'
        self.ok('$H')
        self.settle()
        self.assertEqual(self.sim.state, 'Idle')

    def test_not_idle(self):
        self.ok('G1 X50 F100')
        self.sim.tick(0.1)
        self.assertEqual(self.cmd('$H')[0], 'error:8')

    def test_reset_during_homing_raises_alarm_6(self):
        """[E342] [R335] reset mid-cycle fails homing with HomingFailReset"""
        self.ok('$H')
        self.sim.tick(0.01)
        self.assertEqual(self.sim.state, 'Home')
        self.assertEqual(self.cmd('\x18')[0], 'ALARM:6')
        self.assertEqual(self.sim.state, 'Alarm')


class HomingCycleMinusOneTest(SimTestCase):
    def config(self):
        return config_with_homing(x={'cycle': -1, 'mpos_mm': 12.0}, z={'cycle': 1, 'mpos_mm': 0.0})

    def test_cycle_minus_one_sets_mpos_without_moving(self):
        self.sim.mpos = [3.0, 0.0, -4.0]
        self.ok('$H')
        self.assertAlmostEqual(self.sim.mpos[0], 12)  # at once
        self.assertEqual(len(self.sim.queue), 1)
        self.settle()
        self.assertPos(self.sim.mpos, [12, 0, 0])

    def test_h_axis_with_cycle_minus_one(self):
        self.ok('$HX')
        self.assertAlmostEqual(self.sim.mpos[0], 12)
        self.assertFalse(self.sim.busy())
        self.assertEqual(self.sim.state, 'Idle')


class NoHomingCyclesTest(SimTestCase):
    def config(self):
        return config_with_homing(x={'mpos_mm': 0.0}, z={'cycle': 0})

    def test_no_cycles_defined_is_an_alarm(self):
        self.assertEqual(self.cmd('$H'), ['[MSG:ERR: No homing cycles defined]', 'ok'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertFalse(self.sim.busy())

    def test_axis_without_homing_block(self):
        self.assertEqual(self.cmd('$HY'), ['[MSG:ERR: No homing cycles defined]', 'ok'])
        self.assertEqual(self.sim.state, 'Alarm')


class MustHomeTest(SimTestCase):
    def config(self):
        cfg = config_with_homing(z={'cycle': 1})
        cfg['start'] = {'must_home': True}
        return cfg

    def test_power_on_in_alarm(self):
        self.assertEqual(self.sim.state, 'Alarm')


if __name__ == '__main__':
    unittest.main()
