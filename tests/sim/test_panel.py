"""The simulator control panel ([R331]-[R339]): the machine's physical inputs and the /__sim/ routes."""

import copy
import os
import time
import unittest
from types import SimpleNamespace
from unittest import mock

import yaml

from sim import server
from sim.common import ROOT
from tests.sim.helpers import BASE_CONFIG, SimTestCase


def config(**changes):
    cfg = copy.deepcopy(BASE_CONFIG)
    for key, value in changes.items():
        cfg[key] = value
    return cfg


def with_axes(cfg, **axes):
    for axis, block in axes.items():
        cfg['axes'][axis].update(block)
    return cfg


def motor(neg=True, pos=True, hard_limits=False):
    """A motor0 block wiring the axis's limit switches ([R365])."""
    block = {'hard_limits': hard_limits}
    if neg:
        block['limit_neg_pin'] = 'gpio.12'
    if pos:
        block['limit_pos_pin'] = 'uart_channel1.4:pu:low'
    return {'motor0': block}


def mill_config():
    """The bundled mill config.yaml the simulator runs by default."""
    with open(os.path.join(ROOT, 'test_files', 'mill', 'localfs', 'config.yaml')) as f:
        return yaml.safe_load(f)


class EStopTest(SimTestCase):
    sd = {'job.nc': 'G1 X100 F100\nG1 X0\n'}

    def sd_files(self):
        return self.sd

    def test_estop_during_a_job_is_a_critical_hard_stop_cleared_by_reset(self):
        """[E335] [R332] E-Stop while running: ALARM:13, job aborted, critical until reset"""
        self.ok('$SD/Run=/job.nc')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.state, 'Run')
        out = self.sim.set_pin('E', True)
        self.assertEqual(out, ['[MSG:INFO: ALARM: Hard Stop]', 'ALARM:13', '[MSG:ERR: Reset to continue]',
                               '[MSG:INFO: Stopped by estop_pin]'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertTrue(self.sim.critical)
        self.assertIsNone(self.sim.job)
        self.assertFalse(self.sim.busy())
        self.assertIn('Pn:E', self.sim.status_report())
        self.assertEqual(self.cmd('G0 X1')[0], 'error:9')
        self.assertEqual(self.cmd('$X'), ['ok'])  # a critical alarm needs a reset first
        self.assertTrue(self.sim.critical)
        reply = self.cmd('\x18')
        self.assertTrue(reply[-1].startswith('Grbl 3.9'))
        self.assertEqual(self.sim.state, 'Idle')  # no must_home: the reset clears it
        self.assertFalse(self.sim.critical)

    def test_estop_at_rest_and_in_alarm(self):
        """[R332] E-Stop in Idle is a hard stop; in Alarm it only logs"""
        self.assertIn('ALARM:13', self.sim.set_pin('E', True))
        self.sim.set_pin('E', False)
        self.cmd('\x18')
        self.sim.state = 'Alarm'
        self.assertEqual(self.sim.set_pin('F', True), ['[MSG:INFO: Stopped by fault_pin]'])
        self.assertFalse(self.sim.critical)
        self.assertIn('Pn:F', self.sim.status_report())

    def test_estop_blocks_homing(self):
        """[E336] [R332] $H fails with error:40 while E-Stop or Fault is active"""
        self.sim.set_pin('E', True)
        self.assertEqual(self.cmd('$H')[0], 'error:40')
        self.sim.set_pin('E', False)
        self.sim.set_pin('F', True)
        self.assertEqual(self.cmd('$H')[0], 'error:40')


class EStopMustHomeTest(SimTestCase):
    def config(self):
        cfg = config(start={'must_home': True})
        return with_axes(cfg, z={'homing': {'cycle': 1, 'mpos_mm': 0.0}})

    def test_reset_then_unlock(self):
        """[E335] [R332] with must_home, reset after E-Stop gives ALARM:14 and $X unlocks"""
        self.assertEqual(self.sim.state, 'Alarm')  # power-on: unhomed
        self.cmd('$X')
        self.assertEqual(self.sim.state, 'Idle')
        self.sim.set_pin('E', True)
        self.sim.set_pin('E', False)
        reply = self.cmd('\x18')
        self.assertEqual(reply[:2], ['[MSG:INFO: ALARM: Unhomed]', 'ALARM:14'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertFalse(self.sim.critical)
        self.assertEqual(self.cmd('$X'), ['[MSG:INFO: Caution: Unlocked]', 'ok'])
        self.assertEqual(self.sim.state, 'Idle')


class DoorTest(SimTestCase):
    def test_door_holds_a_move_and_resumes_after_closing(self):
        """[E337] [R333] Door open: Door:1 hold; closed: Door:0; cycle start resumes"""
        self.ok('G1 X50 F600')
        self.sim.tick(1.0)
        x = self.sim.mpos[0]
        self.assertEqual(self.sim.set_pin('D', True), ['[MSG:INFO: Check door]'])
        self.assertTrue(self.sim.status_report().startswith('<Door:1|'))
        self.assertIn('Pn:D', self.sim.status_report())
        self.sim.tick(1.0)
        self.assertEqual(self.sim.mpos[0], x)
        self.sim.realtime('~')  # blocked while the door is open
        self.assertEqual(self.sim.state, 'Door')
        self.sim.set_pin('D', False)
        self.assertTrue(self.sim.status_report().startswith('<Door:0|'))
        self.sim.press_button('start')
        self.assertEqual(self.sim.state, 'Run')
        self.settle()
        self.assertPos(self.sim.mpos, [50, 0, 0])

    def test_door_blocks_unlock_and_homing(self):
        """[E338] [R333] $X with the door open: ALARM:11 and error:13; $H: error:13"""
        self.sim.state = 'Alarm'
        self.sim.set_pin('D', True)
        reply = self.cmd('$X')
        self.assertEqual(reply[:3], ['[MSG:INFO: ALARM: Input Pin Initially On]', 'ALARM:11', 'error:13'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertEqual(self.cmd('$H')[0], 'error:13')

    def test_buttons_act_like_realtime_commands(self):
        """[R333] the feed hold, cycle start and reset buttons are !, ~ and Ctrl-X"""
        self.ok('G1 X50 F600')
        self.sim.tick(0.5)
        self.sim.press_button('hold')
        self.assertEqual(self.sim.state, 'Hold')
        self.sim.press_button('start')
        self.assertEqual(self.sim.state, 'Run')
        self.assertEqual(self.sim.press_button('reset')[0], 'ALARM:3')


class LimitTest(SimTestCase):
    def config(self):
        return with_axes(config(), x=motor(hard_limits=True), y=motor())

    def test_hard_limit_while_moving(self):
        """[E339] [R334] a switch on an axis with hard_limits while jogging: critical ALARM:1"""
        self.ok('$J=G91 X50 F600')
        self.sim.tick(0.5)
        out = self.sim.set_limit('X', '+', True)
        self.assertEqual(out, ['[MSG:INFO: ALARM: Hard Limit]', 'ALARM:1', '[MSG:ERR: Reset to continue]'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertTrue(self.sim.critical)
        self.assertFalse(self.sim.busy())
        self.assertIn('Pn:X', self.sim.status_report())

    def test_moving_axis_without_hard_limits_only_reports(self):
        """[R334] no hard_limits on Y: the switch shows in Pn: only"""
        self.ok('G1 X50 F600')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.set_limit('Y', '-', True), [])
        self.assertEqual(self.sim.state, 'Run')
        self.assertIn('Pn:Y', self.sim.status_report())

    def test_idle_without_mpgs_is_a_hard_limit(self):
        """[E340] [R334] protocol_do_limit: Idle outside MPG mode alarms whatever hard_limits says"""
        self.assertIn('ALARM:1', self.sim.set_limit('Y', '+', True))


class LimitWithMpgTest(SimTestCase):
    def config(self):
        return with_axes(config(), x={'mpg': {}, **motor(hard_limits=True)})

    def test_at_rest_in_mpg_mode_only_pn(self):
        """[E340] [R334] at rest in MPG mode a switch only shows in Pn:"""
        self.assertEqual(self.sim.set_limit('X', '-', True), [])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertIn('Pn:X', self.sim.status_report())
        self.sim.set_limit('X', '-', False)
        self.assertNotIn('Pn:', self.sim.status_report())


class HomingSwitchTest(SimTestCase):
    def config(self):
        return with_axes(config(), z={'homing': {'cycle': 1, 'mpos_mm': 5.0}, 'max_travel_mm': 100.0, **motor()})

    def test_switch_tripped_during_the_approach_homes_there(self):
        """[E341] [R335] a switch of the approaching axis ends its approach at mpos_mm"""
        self.sim.mpos = [0.0, 0.0, -50.0]
        self.ok('$H')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.state, 'Home')
        self.assertLess(self.sim.mpos[2], 5.0)
        out = self.sim.set_limit('Z', '+', True)
        self.assertEqual(out, ['[MSG:INFO: Homed]'])
        self.assertEqual(self.sim.mpos[2], 5.0)
        self.assertEqual(self.sim.state, 'Idle')

    def test_switch_never_trips(self):
        """[E342] [R335] homing switches that never trip: max_travel x 1.1 then ALARM:9"""
        self.sim.homing_switches_fail = True
        self.ok('$H')
        self.settle()
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertFalse(self.sim.critical)
        self.assertPos(self.sim.mpos, [0, 0, 110])
        self.assertIn('ALARM:9', self.sent())

    def test_switch_already_on(self):
        """[E342] [R335] a switch already on when the cycle starts fails the pull-off: ALARM:8"""
        self.sim.limits['Z+'] = True
        self.ok('$H')
        self.sim.tick(0.1)
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertIn('ALARM:8', self.sent())


class ProbeTest(SimTestCase):
    def test_contact_now_during_a_probe(self):
        """[E343] [R336] "contact now" trips the probe where it is: [PRB:...:1]"""
        self.sim.probe_z = -100.0
        self.ok('G38.2 Z-50 F600')
        self.sim.tick(1.0)  # 10 mm down
        self.sim.press_button('probe')
        self.assertIn('Pn:P', self.sim.status_report())
        self.sim.tick(0.02)
        self.assertIn('[PRB:0.000,0.000,-10.000:1]', self.sent())
        self.assertEqual(self.sim.prb_ok, 1)
        self.sim.tick(1.0)
        self.assertNotIn('Pn:', self.sim.status_report())  # the pulse ends

    def test_stuck_probe_fails_initially(self):
        """[E344] [R336] a probe stuck on: the probe cycle fails with ALARM:4 and no [PRB:]"""
        self.sim.set_pin('P', True)
        self.ok('G38.2 Z-10 F100')
        self.sim.tick(0.1)
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertIn('ALARM:4', self.sent())
        self.assertFalse(any(line.startswith('[PRB:') for line in self.sent()))
        self.assertPos(self.sim.mpos, [0, 0, 0])

    def test_toolsetter_pin(self):
        """[R336] the toolsetter pin shows as T and also trips probing"""
        self.sim.set_pin('T', True)
        self.assertIn('Pn:T', self.sim.status_report())
        self.ok('G38.2 Z-10 F100')
        self.sim.tick(0.1)
        self.assertIn('ALARM:4', self.sent())

    def test_surface_z(self):
        """[E343] [R336] the probe surface is the panel's surface Z"""
        self.sim.probe_z = -7.5
        self.ok('G38.2 Z-20 F600')
        self.settle()
        self.assertIn('[PRB:0.000,0.000,-7.500:1]', self.sent())


class MpgTest(SimTestCase):
    def config(self):
        return with_axes(config(), x={'mpg': {}, **motor()}, z={'mpg': {'reverse': True}})

    def test_moves_only_when_unlocked_and_idle(self):
        """[E345] [R337] a handwheel moves its axis only while unlocked, in MPG mode"""
        self.assertEqual(self.sim.mpg_click('X', 3, 10), (True, ''))
        self.assertAlmostEqual(self.sim.mpos[0], 0.03)
        self.assertEqual(self.sim.mpg_click('Y', 1)[0], False)  # no MPG on Y
        self.ok('$TLX')  # lock
        moved, reason = self.sim.mpg_click('X', 1, 100)
        self.assertFalse(moved)
        self.assertIn('locked', reason)
        self.ok('$TLX')
        self.ok('G1 Y50 F100')
        self.sim.tick(0.1)
        self.assertFalse(self.sim.mpg_click('X', 1)[0])  # moving: no MPG mode
        self.settle()
        self.assertEqual(self.sim.mpg_click('X', -1, 100), (True, ''))
        self.assertAlmostEqual(self.sim.mpos[0], -0.07)

    def test_handwheel_feed_in_fs(self):
        """[E420] [R337] [C2] FS reports the handwheel feed over the last 500 ms with 2 decimals"""
        self.assertIn('|FS:0,0|', self.sim.status_report())
        for t in (0.0, 0.1, 0.2, 0.3):
            self.clock.now = t
            self.assertEqual(self.sim.mpg_click('X', 1, 100), (True, ''))
        self.assertIn('|FS:48.00,0|', self.sim.status_report())
        self.clock.now = 0.65  # the clicks at 0 and 0.1 s left the window
        self.assertIn('|FS:24.00,0|', self.sim.status_report())
        self.clock.now = 0.8
        self.assertIn('|FS:0,0|', self.sim.status_report())

    def test_reverse_and_limits(self):
        """[E345] [R337] reverse flips the direction; no motion into a tripped limit"""
        self.sim.mpg_click('Z', 1, 100)
        self.assertAlmostEqual(self.sim.mpos[2], -0.1)
        self.sim.set_limit('X', '+', True)
        self.assertFalse(self.sim.mpg_click('X', 1)[0])
        self.assertTrue(self.sim.mpg_click('X', -1)[0])


class LosePositionTest(SimTestCase):
    def config(self):
        cfg = config(start={'must_home': True})
        return with_axes(cfg, x={'homing': {'cycle': 1, 'mpos_mm': 0.0}})

    def test_lose_position(self):
        """[E348] [R338] losing position zeroes MPos and, with must_home, raises ALARM:14"""
        self.cmd('$X')
        self.ok('G0 X10')
        self.settle()
        out = self.sim.lose_position()
        self.assertEqual(out, ['[MSG:INFO: ALARM: Unhomed]', 'ALARM:14'])
        self.assertPos(self.sim.mpos, [0, 0, 0])
        self.assertEqual(self.sim.state, 'Alarm')


class PanelClient(SimTestCase):
    """The /__sim/ routes on a real Simulator, without network servers."""

    def setUp(self):
        super().setUp()
        patcher = mock.patch('sim.server.log')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.restarted = mock.Mock()
        self.sim.on_restart = self.restarted
        self.opts = SimpleNamespace(proxy=False, test_api=False, speed=1.0, panel_enabled=True)
        self.ctx = server.Context(self.opts, self.sim)
        self.sim.send = self.ctx.hub.send_lines
        self.client = server.create_app(self.ctx).test_client()

    def post(self, action, body):
        return self.client.post(f'/__sim/api/{action}', json=body)

    def state(self):
        return self.client.get('/__sim/api/state').json


class PanelServerTest(PanelClient):
    def config(self):
        return with_axes(config(), y=motor(), z=motor())

    def test_serves_the_panel(self):
        """[E333] [R331] GET /__sim/ serves the panel page and its assets"""
        for path, text in (('/__sim/', b'Virtual machine'), ('/__sim/panel.js', b'api/state'),
                           ('/__sim/panel.css', b'.estop')):
            with self.client.get(path) as res:
                self.assertEqual(res.status_code, 200, path)
                self.assertIn(text, res.data)

    def test_panel_actions_and_readout(self):
        """[E349] [R339] [R332] the readout follows the panel's actions and the controller output"""
        self.assertEqual(self.post('pin', {'pin': 'E', 'on': True}).json, {'ok': True})
        state = self.client.get('/__sim/api/state').json
        self.assertEqual(state['state'], 'Alarm')
        self.assertTrue(state['critical'])
        self.assertEqual(state['last_alarm'], 13)
        self.assertEqual(state['pins'], 'E')
        self.assertIn('ALARM:13', state['lines'])
        self.assertEqual([a['axis'] for a in state['axes']], ['X', 'Y', 'Z'])
        self.assertEqual(self.post('limit', {'axis': 'Y', 'dir': '-', 'on': True}).json, {'ok': True})
        self.assertEqual(self.client.get('/__sim/api/state').json['pins'], 'YE')
        self.assertEqual(self.post('pin', {'pin': 'Q', 'on': True}).status_code, 400)
        self.assertEqual(self.post('nope', {}).status_code, 404)

    def test_drop_clients(self):
        """[E346] [R338] "Drop clients" closes every WebSocket"""
        with mock.patch.object(self.ctx.hub, 'close_all') as close_all:
            self.assertEqual(self.post('connection', {'action': 'drop'}).json, {'ok': True})
        close_all.assert_called_once()

    def test_latency(self):
        """[E346] [R338] replies wait for the latency, clamped to 0-2000 ms"""
        self.post('set', {'latency_ms': 5000})
        self.assertEqual(self.ctx.latency_ms, 2000)
        self.post('set', {'latency_ms': 300})
        start = time.monotonic()
        self.client.get('/command?commandText=%3F')
        self.client.get('/command?plain=%5BESP800%5D')
        self.assertGreaterEqual(time.monotonic() - start, 0.6)
        self.post('set', {'latency_ms': 0})
        start = time.monotonic()
        self.client.get('/command?commandText=%3F')
        self.assertLess(time.monotonic() - start, 0.25)

    def test_reboot(self):
        """[E347] [R338] reboot: banner and startup log, power-on state, clients dropped"""
        self.ok('G0 X5')
        self.settle()
        self.post('limit', {'axis': 'Z', 'dir': '+', 'on': True})
        self.assertEqual(self.post('connection', {'action': 'reboot'}).json, {'ok': True})
        self.restarted.assert_called_once()
        self.assertPos(self.sim.mpos, [0, 0, 0])
        lines = list(self.ctx.hub.recent)
        self.assertTrue(any(line.startswith('Grbl 3.9') for line in lines))
        self.assertIn('[MSG:WARN: Input pin(s) active on startup:Z]', lines)
        self.assertTrue(self.sim.limits['Z+'])  # physical switches survive

    def test_mpg_refusal_is_reported(self):
        """[R337] a refused handwheel click answers ok: false with the reason"""
        res = self.post('mpg', {'axis': 'X', 'clicks': 1, 'multiplier': 10}).json
        self.assertEqual(res, {'ok': False, 'error': 'X has no MPG'})
        self.assertEqual(self.post('mpg', {'axis': 'X', 'clicks': 1, 'multiplier': 7}).status_code, 400)

    def test_disabled_and_test_api_unchanged(self):
        """[R331] [C4] --no-panel hides the panel; the --test-api endpoints keep their gate"""
        self.assertEqual(self.client.get('/__sim/state').status_code, 404)
        self.opts.test_api = True
        self.assertEqual(self.client.get('/__sim/state').status_code, 200)
        self.opts.panel_enabled = False
        self.assertEqual(self.client.get('/__sim/').status_code, 404)
        self.assertEqual(self.client.get('/__sim/api/state').status_code, 404)


class UnwiredLimitTest(PanelClient):
    """BASE_CONFIG wires no limit switches; Y gets only its - switch."""

    def config(self):
        return with_axes(config(), y=motor(pos=False, hard_limits=True))

    def test_unwired_switch_cannot_be_turned_on(self):
        """[E380] [R365] an unwired switch is refused by the API and never shows in Pn:"""
        with self.assertRaisesRegex(ValueError, 'X\\+ limit is not wired in config.yaml'):
            self.sim.set_limit('X', '+', True)
        res = self.post('limit', {'axis': 'Y', 'dir': '+', 'on': True})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json, {'ok': False, 'error': 'Y+ limit is not wired in config.yaml'})
        self.assertFalse(self.sim.limits['Y+'])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertNotIn('Pn:', self.sim.status_report())
        # A switch left on while unwired (e.g. config.yaml changed and rebooted) is ignored and can be cleared.
        self.sim.limits['X-'] = True
        self.assertNotIn('Pn:', self.sim.status_report())
        self.assertEqual(self.post('limit', {'axis': 'X', 'dir': '-', 'on': False}).json, {'ok': True})
        self.assertFalse(self.sim.limits['X-'])

    def test_state_reports_wiring(self):
        """[E381] [R365] [R366] the panel state says which switches are wired"""
        state = self.state()
        self.assertEqual(state['limits_wired'],
                         {'X-': False, 'X+': False, 'Y-': True, 'Y+': False, 'Z-': False, 'Z+': False})
        self.assertEqual([a['hard_limits'] for a in state['axes']], [False, True, False])

    def test_wired_switch_still_alarms(self):
        """[E340] [R334] [R365] a wired switch at rest without MPGs is a hard limit"""
        self.assertEqual(self.post('limit', {'axis': 'Y', 'dir': '-', 'on': True}).json, {'ok': True})
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertEqual(self.sim.last_alarm, 1)

    def test_limit_all_pin_and_no_pin(self):
        """[R365] limit_all_pin wires both directions; NO_PIN wires nothing"""
        self.sim.cfg['axes']['x']['motor1'] = {'limit_all_pin': 'gpio.4'}
        self.sim.cfg['axes']['z']['motor0'] = {'limit_neg_pin': 'NO_PIN'}
        self.assertTrue(self.sim.limit_wired('X-'))
        self.assertTrue(self.sim.limit_wired('X+'))
        self.assertFalse(self.sim.limit_wired('Z-'))


class MillConfigLimitTest(PanelClient):
    """The bundled mill config.yaml: six wired switches with hard limits, and an MPG on every axis."""

    def config(self):
        return mill_config()

    def test_every_switch_is_wired_with_hard_limits(self):
        """[E387] [R365] [R334] the mill config wires X, Y and Z both ways, hard limits on"""
        state = self.state()
        self.assertTrue(all(state['limits_wired'].values()))
        self.assertEqual([a['hard_limits'] for a in state['axes']], [True, True, True])
        self.assertEqual([a['mpg'] for a in state['axes']], [True, True, True])

    def test_y_limit_while_jogging_alarms(self):
        """[E387] [E339] [R334] jogging Y, -Y on: critical ALARM:1"""
        self.ok('$J=G91 Y-50 F600')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.state, 'Jog')
        out = self.sim.set_limit('Y', '-', True)
        self.assertEqual(out, ['[MSG:INFO: ALARM: Hard Limit]', 'ALARM:1', '[MSG:ERR: Reset to continue]'])
        self.assertTrue(self.sim.critical)
        self.assertIn('Pn:Y', self.sim.status_report())

    def test_z_limit_while_running_alarms(self):
        """[E387] [R334] a G1 move on Z, +Z on: critical ALARM:1"""
        self.ok('G1 Z50 F600')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.state, 'Run')
        self.assertIn('ALARM:1', self.sim.set_limit('Z', '+', True))
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertFalse(self.sim.busy())

    def test_trip_at_rest_in_mpg_mode_only_notes(self):
        """[E383] [R367] [E340] at rest in MPG mode: Pn: and a panel note, no alarm"""
        seq = self.state()['limit_note_seq']
        self.assertEqual(self.post('limit', {'axis': 'X', 'dir': '-', 'on': True}).json, {'ok': True})
        self.assertEqual(self.sim.state, 'Idle')
        self.assertEqual(self.sim.last_alarm, 0)
        state = self.state()
        self.assertEqual(state['pins'], 'X')
        self.assertTrue(state['mpg_mode'])
        self.assertEqual(state['limit_note'], 'Limit X- active (MPG mode: no alarm)')
        self.assertEqual(state['limit_note_seq'], seq + 1)
        self.assertNotIn('ALARM:1', state['lines'])

    def test_note_when_hard_limits_are_off_or_in_alarm(self):
        """[E384] [R367] moving without hard limits, or already in alarm: the note says why"""
        self.sim.cfg['axes']['y']['motor0']['hard_limits'] = False
        self.ok('G1 X50 F600')
        self.sim.tick(0.5)
        self.assertEqual(self.sim.set_limit('Y', '+', True), [])
        self.assertEqual(self.sim.state, 'Run')
        self.assertEqual(self.sim.limit_note, 'Limit Y+ active (hard limits off on Y: no alarm)')
        self.sim.set_pin('E', True)  # ALARM:13
        self.sim.set_limit('Z', '-', True)
        self.assertEqual(self.sim.limit_note, 'Limit Z- active (already in alarm)')

    def test_jog_into_limit_raises_a_hard_limit(self):
        """[E385] [R368] one tap: a slow jog toward Y-, which trips 2 mm away: ALARM:1"""
        self.assertEqual(self.post('jog_limit', {'axis': 'Y', 'dir': '-'}).json, {'ok': True})
        self.assertEqual(self.sim.state, 'Jog')
        self.sim.tick(0.2)  # 1 mm at 300 mm/min
        self.assertFalse(self.sim.limits['Y-'])
        self.sim.tick(0.5)
        self.assertTrue(self.sim.limits['Y-'])
        self.assertEqual(self.sim.state, 'Alarm')
        self.assertTrue(self.sim.critical)
        self.assertAlmostEqual(self.sim.mpos[1], -2.0)
        self.assertIn('ALARM:1', list(self.ctx.hub.recent))

    def test_jog_into_limit_without_hard_limits_overruns(self):
        """[E386] [R368] [R367] hard limits off: the switch trips, the note shows, the jog ends 5 mm away"""
        self.sim.cfg['axes']['z']['motor0']['hard_limits'] = False
        self.assertEqual(self.sim.jog_into_limit('Z', '+'), (True, ''))
        self.settle(0.1)
        self.sim.tick(0.1)  # the jog has ended: Idle on the next tick
        self.assertTrue(self.sim.limits['Z+'])
        self.assertEqual(self.sim.state, 'Idle')
        self.assertAlmostEqual(self.sim.mpos[2], 5.0)
        self.assertEqual(self.sim.limit_note, 'Limit Z+ active (hard limits off on Z: no alarm)')

    def test_jog_into_limit_refusals(self):
        """[E386] [R368] refused when the switch is on or the machine is not Idle"""
        self.sim.set_limit('X', '+', True)
        self.assertEqual(self.post('jog_limit', {'axis': 'X', 'dir': '+'}).json,
                         {'ok': False, 'error': 'X+ limit is already on'})
        self.ok('G1 X-50 F100')
        self.assertEqual(self.sim.jog_into_limit('Y', '+'),
                         (False, 'Jog into limit needs Idle with nothing running'))
        self.assertEqual(self.post('jog_limit', {'axis': 'Q', 'dir': '+'}).status_code, 400)


class UnwiredJogIntoLimitTest(SimTestCase):
    def test_unwired(self):
        """[E386] [R368] [R365] an unwired switch cannot be jogged into"""
        self.assertEqual(self.sim.jog_into_limit('X', '-'), (False, 'X- limit is not wired in config.yaml'))
        self.assertEqual(self.sim.state, 'Idle')


class ProxyTest(unittest.TestCase):
    def test_proxy_mode_returns_404_for_every_sim_path(self):
        """[E334] [R331] [C4] proxy mode: /__sim/* is 404 and never forwarded"""
        opts = SimpleNamespace(proxy=True, test_api=True, speed=1.0, panel_enabled=True, fluidnc='10.0.0.1')
        client = server.create_app(server.Context(opts, sim=None)).test_client()
        with mock.patch.object(server.proxy, 'forward') as forward:
            for path in ('/__sim/', '/__sim/panel.js', '/__sim/api/state', '/__sim/state', '/__sim/other'):
                self.assertEqual(client.get(path).status_code, 404, path)
            self.assertEqual(client.post('/__sim/api/pin', json={'pin': 'E', 'on': True}).status_code, 404)
        forward.assert_not_called()


if __name__ == '__main__':
    unittest.main()
