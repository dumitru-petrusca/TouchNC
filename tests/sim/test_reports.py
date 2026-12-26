"""Status reports, [GC:] auto-reports, MPG locks, $ settings and [ESP] commands."""

import copy
import json
import os
import unittest

from tests.sim.helpers import BASE_CONFIG, SimTestCase


class ReportIntervalTest(SimTestCase):
    def setUp(self):
        super().setUp()
        self.sim.client_connected(1)
        self.sim.client_connected(2)

    def status_clients(self):
        """The clients that got a status report since the last call."""
        clients = [cid for cid, lines in self.output if lines and lines[0].startswith('<')]
        self.output.clear()
        return clients

    def test_every_client_starts_at_200ms(self):
        self.assertEqual(self.cmd('$Report/Interval', client=1), ['$Report/Interval=200', 'ok'])
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [1, 2])
        self.clock.now = 0.1
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [])
        self.clock.now = 0.2
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [1, 2])

    def test_interval_is_per_client(self):
        self.ok_for(1, '$Report/Interval=0')
        self.ok_for(2, '$Report/Interval=1000')
        self.assertEqual(self.cmd('$Report/Interval', client=1), ['$Report/Interval=0', 'ok'])
        self.assertEqual(self.cmd('$Report/Interval', client=2), ['$Report/Interval=1000', 'ok'])
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [2])
        self.clock.now = 0.5
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [])
        self.clock.now = 1.0
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [2])

    def test_without_a_client_the_interval_applies_to_all(self):
        self.ok('$Report/Interval=0')
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [])

    def test_invalid_interval(self):
        self.assertEqual(self.cmd('$Report/Interval=abc', client=1)[0], 'error:81')

    def test_disconnected_clients_get_nothing(self):
        self.sim.client_disconnected(1)
        self.sim.tick(0.0)
        self.assertEqual(self.status_clients(), [2])

    def ok_for(self, client, line):
        self.assertEqual(self.cmd(line, client=client), ['ok'], line)


class GCodeAutoReportTest(SimTestCase):
    def setUp(self):
        super().setUp()
        self.sim.client_connected(1)
        self.sim.client_connected(2)
        self.assertEqual(self.cmd('$Report/Interval=0', client=2), ['ok'])  # 2 doesn't auto-report

    def gc_clients(self):
        clients = [cid for cid, lines in self.output if lines and lines[0].startswith('[GC:')]
        self.output.clear()
        return clients

    def test_first_report_then_only_on_change(self):
        self.sim.tick(0.0)
        self.assertEqual(self.gc_clients(), [1])
        self.sim.tick(0.0)
        self.assertEqual(self.gc_clients(), [])
        self.ok('G91')
        self.sim.tick(0.0)
        self.assertEqual(self.gc_clients(), [1])
        self.ok('T3')  # the tool counts as well
        self.sim.tick(0.0)
        self.assertEqual(self.gc_clients(), [1])

    def test_reported_text(self):
        self.ok('G55 G91 M3 S1000 F200')
        self.sim.tick(0.0)
        self.assertIn((1, ['[GC:G0 G55 G17 G21 G91 G94 M3 M9 T0 F200 S1000]']), self.output)

    def test_motion_feed_and_speed_changes_while_moving_dont_count(self):
        self.sim.tick(0.0)
        self.ok('G1 X100 F100')
        self.sim.tick(0.1)  # reports the G1/F change made while idle
        self.gc_clients()
        self.ok('F150 S500')
        self.sim.tick(0.1)
        self.assertEqual(self.sim.state, 'Run')
        self.assertEqual(self.gc_clients(), [])
        self.ok('M8')
        self.sim.tick(0.1)
        self.assertEqual(self.gc_clients(), [1])


class MpgTest(SimTestCase):
    def config(self):
        cfg = copy.deepcopy(BASE_CONFIG)
        cfg['axes']['x']['mpg'] = {'pin': 'gpio.1'}
        cfg['axes']['z']['mpg'] = {'pin': 'gpio.2'}
        return cfg

    def test_mpgs_start_unlocked(self):
        self.assertEqual(self.sim.mpg_unlocked, 0b101)
        self.assertIn('|MPG:5', self.sim.status_report())

    def test_toggle_lock(self):
        self.ok('$TLX')
        self.assertEqual(self.sim.mpg_unlocked, 0b100)
        self.assertIn('|MPG:4', self.sim.status_report())
        self.ok('$TLX')
        self.assertEqual(self.sim.mpg_unlocked, 0b101)

    def test_axis_without_mpg(self):
        self.assertEqual(self.cmd('$TLY'), ['error:182', '[MSG:ERR: No MPG for axis]'])

    def test_power_on_resets_the_locks(self):
        self.ok('$TLZ')
        self.sim.power_on()
        self.assertEqual(self.sim.mpg_unlocked, 0b101)


class NoMpgTest(SimTestCase):
    def test_no_mpg(self):
        self.assertEqual(self.sim.mpg_unlocked, 0)
        self.assertIn('|MPG:0', self.sim.status_report())


class SettingsTest(SimTestCase):
    def test_read_and_write(self):
        self.assertEqual(self.sim.sync_command('$/axes/x/max_rate_mm_per_min'),
                         '$/axes/x/max_rate_mm_per_min=1000.000\n')
        self.assertEqual(self.sim.sync_command('$/axes/x/max_rate_mm_per_min=1500'), '')
        self.assertEqual(self.sim.max_rate(0), 1500)
        self.assertEqual(self.sim.sync_command('$/name'), '$/name=Test mill\n')

    def test_unknown_setting(self):
        self.assertIn('error:3', self.sim.sync_command('$/nope'))

    def test_tool_table(self):
        reply = self.cmd('$TT')
        self.assertTrue(reply[0].startswith('[TOOLS:1,Reference endmill,0.000;2,3mm drill,-12.500;'))
        self.assertEqual(self.cmd('$T4=probe,1.5'), ['[TOOL:4,probe,1.500]', 'ok'])
        self.assertEqual(self.cmd('$T16=x,1')[0], 'error:81')

    def test_tool_table_seeds_from_tools_json_and_persists_nvs(self):
        from sim.machine import Simulator
        localfs = os.path.join(self.files, 'mill', 'localfs')
        with open(os.path.join(localfs, 'tools.json'), 'w') as f:
            json.dump({
                'version': 1,
                'tools': {
                    '1': {'name': '6.35mm flat 2FL'},
                    '4': {'name': '6.7mm v 90deg 6FL'},
                },
            }, f)
        sim1 = Simulator('MILL', self.files, clock=self.clock)
        self.assertEqual(sim1.tools[1], ['6.35mm flat 2FL', 0.0])
        self.assertEqual(sim1.tools[2], ['--', 0.0])
        self.assertEqual(sim1.tools[4], ['6.7mm v 90deg 6FL', 0.0])
        # Writing an offset persists to .sim-tools.json and survives simulator restart
        sim1.websocket_command('$T4=6.7mm v 90deg 6FL,-8.25', None)
        sim2 = Simulator('MILL', self.files, clock=self.clock)
        self.assertEqual(sim2.tools[1], ['6.35mm flat 2FL', 0.0])
        self.assertEqual(sim2.tools[4], ['6.7mm v 90deg 6FL', -8.25])

    def test_work_offsets_report(self):
        self.ok('G10 L2 P2 X1')
        reply = self.cmd('$#')
        self.assertIn('[G55:1.000,0.000,0.000]', reply)
        self.assertEqual(reply[-1], 'ok')


class EspTest(SimTestCase):
    def test_esp800_reports_the_websocket_port(self):
        self.sim = self.make_sim(ws_port=9999)
        reply = self.sim.sync_command('[ESP800]')
        self.assertIn('webcommunication: Sync: 9999:localhost', reply)
        self.assertIn('meta:machine=MILL', reply)

    def test_esp800_marks_the_simulator(self):
        """[C4] [E311] the simulator's [ESP800] reply ends with a top-level simulator:yes key"""
        reply = self.sim.sync_command('[ESP800]')
        self.assertTrue(reply.rstrip().endswith('# simulator:yes'), reply)

    def test_proxy_drops_a_simulator_key_from_forwarded_esp800(self):
        """[C4] proxy mode never reports a forwarded controller as the simulator"""
        from sim.proxy import rewrite_esp800
        text = rewrite_esp800('FW version: FluidNC v3.9.6 # webcommunication: Sync: 81 # axis:3 # simulator:yes', 9999)
        self.assertNotIn('simulator', text)
        self.assertIn('webcommunication: Sync: 9999:localhost', text)
        self.assertIn('axis:3', text)

    def test_startup_log_reports_the_http_port(self):
        self.sim = self.make_sim(http_port=1234)
        self.assertIn('[MSG:INFO: HTTP started on port 1234]', self.cmd('$SS'))

    def test_wifi_settings(self):
        settings = json.loads(self.sim.sync_command('[ESP400]'))['EEPROM']
        self.assertEqual(next(s for s in settings if s['P'] == 'Hostname')['V'], 'fluidnc')
        self.assertEqual(self.sim.sync_command('[ESP401]P=WiFi/Mode V=AP'), 'ok\n')
        self.assertEqual(next(s for s in self.sim.wifi if s['P'] == 'WiFi/Mode')['V'], '2')

    def test_restart_reloads_and_notifies(self):
        restarted = []
        self.sim = self.make_sim(on_restart=lambda: restarted.append(True))
        self.ok('G10 L2 P1 X5')
        self.sim.restart()
        self.assertEqual(restarted, [True])
        self.assertPos(self.sim.wcs['G54'], [0, 0, 0])


if __name__ == '__main__':
    unittest.main()
