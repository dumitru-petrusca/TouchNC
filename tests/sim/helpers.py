"""Builds a Simulator on a private temporary file system, with a fake clock and captured output."""

import copy
import os
import tempfile
import unittest
from unittest import mock

import yaml

from sim.machine import Simulator

# Three plain axes, no homing or MPG: tests add what they need.
BASE_CONFIG = {
    'name': 'Test mill',
    'axes': {a: {'max_rate_mm_per_min': 1000.0, 'max_travel_mm': 300.0} for a in 'xyz'},
}


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class SimTestCase(unittest.TestCase):
    """self.sim is created by make_sim(); self.output collects (client id, lines) sent asynchronously."""

    def setUp(self):
        # The simulator logs to stdout; keep the test output readable.
        patcher = mock.patch('sim.machine.log')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.clock = FakeClock()
        self.output = []
        self.sim = self.make_sim()

    def config(self):
        """The config.yaml contents; override to change the machine."""
        return copy.deepcopy(BASE_CONFIG)

    def sd_files(self):
        """name -> text of the files on the simulated SD card."""
        return {}

    def make_sim(self, machine='MILL', **kwargs):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.files = tmp.name
        localfs = os.path.join(tmp.name, machine.lower(), 'localfs')
        sd = os.path.join(tmp.name, 'sd')
        os.makedirs(localfs)
        os.makedirs(sd)
        with open(os.path.join(localfs, 'config.yaml'), 'w') as f:
            yaml.safe_dump(self.config(), f)
        for name, text in self.sd_files().items():
            with open(os.path.join(sd, name), 'w') as f:
                f.write(text)
        return Simulator(machine, tmp.name, send=lambda lines, cid=None: self.output.append((cid, list(lines))),
                         clock=self.clock, **kwargs)

    # ---- driving the machine ----

    def cmd(self, *lines, client=None):
        """Sends commands like the WebSocket path does; returns the reply lines of the last one."""
        reply = None
        for line in lines:
            reply = self.sim.websocket_command(line, client)
        return reply

    def ok(self, *lines):
        for line in lines:
            self.assertEqual(self.cmd(line), ['ok'], line)

    def settle(self, dt=10.0, max_ticks=1000):
        """Ticks until the machine has nothing left to do."""
        for _ in range(max_ticks):
            self.sim.tick(dt)
            if not self.sim.busy():
                return
        self.fail('the simulator never became idle')

    def sent(self):
        """All asynchronous output lines, in order."""
        return [line for _, lines in self.output for line in lines]

    def assertPos(self, actual, expected, places=3):
        self.assertEqual(len(actual), len(expected))
        for a, e in zip(actual, expected):
            self.assertAlmostEqual(a, e, places=places, msg=f'{actual} != {expected}')
