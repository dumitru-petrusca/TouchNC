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

    def test_manual_tool_change_pauses_at_m0_with_msg_and_tool_selected(self):
        with open(f'{self.files}/sd/toolchange.nc', 'w') as f:
            f.write(
                'G21 G90\n'
                'T1\n'
                'M3 S12000\n'
                'G1 X5 F600\n'
                'G0 Z25\n'
                'M5\n'
                'T3\n'
                '(MSG Change to T3 - woodruff)\n'
                'M0\n'
                'M3 S6000\n'
                'G1 X10 F400\n'
                'M5\nM30\n'
            )
        self.ok('$SD/Run=/toolchange.nc')
        for _ in range(200):
            self.sim.tick(0.1)
            if self.sim.state == 'Hold':
                break
        # Paused cleanly at M0 before M3 S6000 / Op 2: spindle off, T3 active, MSG emitted
        self.assertEqual(self.sim.state, 'Hold')
        self.assertEqual(self.sim.tool, 3)
        self.assertEqual(self.sim.modal['spindle'], 'M5')
        self.assertPos(self.sim.mpos, [5, 0, 25])
        self.assertIn('[MSG:MSG,Change to T3 - woodruff]', self.sent())

        # Resuming runs Op 2 to completion
        self.sim.websocket_command('~')
        self.settle()
        self.assertEqual(self.sim.state, 'Idle')
        self.assertPos(self.sim.mpos, [10, 0, 25])
        self.assertEqual(self.sim.tool, 3)

    def test_m6_waits_for_buffered_motion_before_tool_change(self):
        # [C4] GCode.cpp protocol_buffer_synchronize(): the M6 TLO applies only after earlier moves
        # finish; $G's T (selected_tool) already shows the new tool while they drain.
        self.assertEqual(self.cmd('$T3=drill,90.0')[-1], 'ok')
        with open(f'{self.files}/sd/sync.nc', 'w') as f:
            f.write('G21 G90\nG1 X5 F600\nG0 Z25\nM5\nT3 M6\nG1 X10 F400\nM30\n')
        self.ok('$SD/Run=/sync.nc')
        self.sim.tick(0.01)
        self.assertEqual(self.sim.tool, 3)
        self.assertTrue(self.sim.current is not None or self.sim.queue)
        self.assertAlmostEqual(self.sim.tlo, 0.0)
        for _ in range(400):
            self.sim.tick(0.05)
            if self.sim.state == 'Hold':
                break
            self.assertAlmostEqual(self.sim.tlo, 0.0)
        self.assertEqual(self.sim.state, 'Hold')
        self.assertPos(self.sim.mpos, [5, 0, 25])
        self.assertAlmostEqual(self.sim.tlo, 90.0)

    def test_m6_emulates_atc_tool_table_in_job_and_mdi(self):
        # [C4] atc_tool_table emulation: M6 applies tool-table Z offset and, during a job,
        # stops spindle, emits install prompt, and pauses in Hold; MDI M6 stays Idle.
        self.assertEqual(self.cmd('$T1=1/4in flat,0.0')[-1], 'ok')
        self.assertEqual(self.cmd('$T3=20mm woodruff,4.5')[-1], 'ok')
        self.ok('T1 M6')
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sim.tool, 1)
        self.assertAlmostEqual(self.sim.tlo, 0.0)

        with open(f'{self.files}/sd/atc.nc', 'w') as f:
            f.write(
                'G21 G90\n'
                'M3 S12000\n'
                'G1 X5 F600\n'
                'G90 G0 Z25\n'
                'M5\n'
                'T3 M6\n'
                'M3 S6000\n'
                'G1 X10 F400\n'
                'M5\nM30\n'
            )
        self.ok('$SD/Run=/atc.nc')
        for _ in range(200):
            self.sim.tick(0.1)
            if self.sim.state == 'Hold':
                break
        self.assertEqual(self.sim.state, 'Hold')
        self.assertEqual(self.sim.tool, 3)
        self.assertAlmostEqual(self.sim.tlo, 4.5)
        self.assertEqual(self.sim.modal['spindle'], 'M5')
        self.assertIn('[MSG:MSG,Install tool #3 then resume to continue]', self.sent())
        # $G works while paused in Hold and reports T3
        gc_lines = self.cmd('$G')
        self.assertTrue(any('T3' in ln for ln in gc_lines))

        self.sim.websocket_command('~')
        self.settle()
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sim.tool, 3)
        self.assertAlmostEqual(self.sim.tlo, 4.5)
        self.assertAlmostEqual(self.sim.mpos[0], 10.0)

    def test_line_length_limit_enforced_in_job_and_mdi(self):
        # [C4] FluidNC 256-byte line buffer (Channel::maxLine = 255): 254-char lines run,
        # while 255+ char lines (even comments) fail with Error 14 (Startup line too long).
        ok_comment = '(' + 'a' * 252 + ')'
        self.assertEqual(len(ok_comment), 254)
        with open(f'{self.files}/sd/line_ok.nc', 'w') as f:
            f.write(f'{ok_comment}\nG0 X4\n')
        self.ok('$SD/Run=/line_ok.nc')
        self.settle()
        self.assertPos(self.sim.mpos, [4, 0, 0])
        self.assertIn('[MSG:INFO: /sd/line_ok.nc job succeeded]', self.sent())

        before = len(self.sent())
        too_long = '(' + 'b' * 254 + ')'
        self.assertEqual(len(too_long), 256)
        with open(f'{self.files}/sd/line_long.nc', 'w') as f:
            f.write(f'G0 X1\n{too_long}\nG0 X9\n')
        self.ok('$SD/Run=/line_long.nc')
        self.settle()
        sent = self.sent()[before:]
        self.assertTrue(any('Error 14 (Startup line too long)' in s and 'at line 2' in s for s in sent))
        self.assertIn('[MSG:INFO: File job error: Error:14 in /line_long.nc at line: 2]', sent)
        self.assertFalse(any('job succeeded' in s for s in sent))
        self.assertEqual(self.sim.state, 'Idle')
        self.assertIsNone(self.sim.job)
        self.assertAlmostEqual(self.sim.mpos[0], 4.0)  # cleared queue / line 3 never ran

        # Interactive commands also enforce the same line buffer limit
        self.assertEqual(self.cmd(too_long)[0], 'error:14')
        self.assertEqual(self.cmd(ok_comment), ['ok'])


if __name__ == '__main__':
    unittest.main()
