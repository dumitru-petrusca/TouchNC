"""SD file jobs ($SD/Run=), matching FluidNC's InputFile error handling."""

import unittest

from tests.sim.helpers import SimTestCase


class JobTest(SimTestCase):
    def sd_files(self):
        return {
            'ok.nc': 'G21 G90\nG0 X1\nG1 X2 F600\nG0 Y3\n',
            'unsupported.nc': 'G0 X1\nG41\nG0 X2\n',
            'bad.nc': 'G21\nG1 X5\nG0 X9\n',
            'end.nc': 'G0 X1\nM30\nG0 X9\n',
        }

    def test_job_runs_to_the_end(self):
        self.ok('$SD/Run=/ok.nc')
        self.assertEqual(self.sim.state, 'Run')
        self.sim.tick(0.01)
        self.assertRegex(self.sim.status_report(), r'\|SD:\d+\.\d\d,/sd/ok\.nc\|')
        self.settle()
        self.assertPos(self.sim.mpos, [2, 3, 0])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertIsNone(self.sim.job)
        self.assertIn('[MSG:INFO: /sd/ok.nc job succeeded]', self.sent())

    def test_unsupported_commands_are_skipped(self):
        self.ok('$SD/Run=unsupported.nc')
        self.settle()
        self.assertPos(self.sim.mpos, [2, 0, 0])
        sent = self.sent()
        self.assertIn('[MSG:ERR: Error 20 (Unsupported command) in /unsupported.nc at line 2: G41]', sent)
        self.assertIn('[MSG:INFO: /sd/unsupported.nc job succeeded]', sent)
        self.assertFalse(any(line.startswith('error:') for line in sent))

    def test_other_errors_stop_the_job(self):
        self.ok('$SD/Run=/bad.nc')
        self.settle()
        sent = self.sent()
        self.assertIn('[MSG:ERR: Error 22 (Undefined feed rate) in /bad.nc at line 2: G1 X5]', sent)
        self.assertIn('[MSG:INFO: File job error: Error:22 in /bad.nc at line: 2]', sent)
        self.assertFalse(any(line.startswith('error:') for line in sent))  # no error:N for file lines
        self.assertFalse(any('job succeeded' in line for line in sent))
        self.assertPos(self.sim.mpos, [0, 0, 0])  # line 3 never ran
        self.assertEqual(self.sim.state, 'Idle')
        self.assertIsNone(self.sim.job)

    def test_program_end_stops_reading(self):
        self.ok('$SD/Run=/end.nc')
        self.settle()
        self.assertPos(self.sim.mpos, [1, 0, 0])
        self.assertIn('[MSG:INFO: /sd/end.nc job succeeded]', self.sent())

    def test_missing_file(self):
        self.assertEqual(self.cmd('$SD/Run=/nope.nc')[0], 'error:66')
        self.assertEqual(self.cmd('$SD/Run=/../sd/../../etc/passwd')[0], 'error:66')

    def test_not_idle_or_alarm(self):
        self.sim.state = 'Alarm'
        self.assertEqual(self.cmd('$SD/Run=/ok.nc')[0], 'error:9')
        self.sim.state = 'Idle'
        self.ok('$SD/Run=/ok.nc')
        self.assertEqual(self.cmd('$SD/Run=/ok.nc')[0], 'error:8')

    def test_alarm_during_a_job(self):
        self.sim.probe_z = -1000.0
        with open(f'{self.files}/sd/probe.nc', 'w') as f:
            f.write('G38.2 Z-5 F1000\nG0 X5\n')
        self.ok('$SD/Run=/probe.nc')
        self.settle()
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertIn('ALARM:5', self.sent())
        self.assertIsNone(self.sim.job)
        self.assertAlmostEqual(self.sim.mpos[0], 0)


if __name__ == '__main__':
    unittest.main()
