"""The simulated machine's physical inputs, driven by the control panel (/__sim/, [R331]-[R339]):
E-Stop, fault and door pins, the feed hold / cycle start / reset buttons, a limit switch per axis
and direction, the probe and toolsetter pins and the MPG handwheels.

Behaviour follows FluidNC (the my-changes-2 fork): Control.cpp (pin letters), Protocol.cpp
(protocol_do_fault_pin, protocol_do_limit, protocol_do_safety_door, protocol_do_rt_reset,
protocol_do_alarm), Machine/Homing.cpp, MotionControl.cpp (mc_probe_cycle), Probe.cpp,
Report.cpp (Pn: order) and Machine/MPG.cpp. Mixed into sim.machine.Simulator."""

from .gcode import fmt3

AXES = 'XYZ'

# Alarm.h / Protocol.cpp alarmNames
ALARM_NAMES = {
    1: 'Hard Limit', 2: 'Soft Limit', 3: 'Abort Cycle', 4: 'Probe Fail Initial', 5: 'Probe Fail Contact',
    6: 'Homing Fail Reset', 7: 'Homing Fail Door', 8: 'Homing Fail Pulloff', 9: 'Homing Fail Approach',
    11: 'Input Pin Initially On', 13: 'Hard Stop', 14: 'Unhomed', 18: 'Probe Hard Limit',
}
CRITICAL_ALARMS = (1, 2, 13, 18)  # mc_critical / protocol_do_alarm: State::Critical, "Reset to continue"
CONTROL_PINS = {'D': 'safety_door_pin', 'F': 'fault_pin', 'E': 'estop_pin'}  # Control.cpp legends
PULSE_S = 0.5  # how long a momentary probe/toolsetter "contact now" holds the pin (simulated seconds)
SEEK_SCALER = 1.1  # Homing.h _seek_scaler: the first approach travels max_travel x 1.1
MPG_STEP_MM = 0.001  # one handwheel click at x1
MPG_MULTIPLIERS = (1, 10, 100)
MPG_FEED_WINDOW_S = 0.5  # the fork averages the handwheel feed over about 500 ms ([C2])
# Motor.cpp limit pins per switch direction; limit_all_pin serves both.
LIMIT_PINS = {'-': ('limit_neg_pin', 'limit_all_pin'), '+': ('limit_pos_pin', 'limit_all_pin')}
JOG_INTO_LIMIT_MM = 2.0  # panel "Jog into limit": the switch trips this far from the start ([R368])
JOG_INTO_LIMIT_TRAVEL_MM = 5.0  # the jog's length, so it overruns the switch if nothing stops it
JOG_INTO_LIMIT_FEED = 300.0  # mm/min


class PhysicalInputs:

    def init_inputs(self):
        """Switch states. They are physical, so they survive soft resets, reboots and power cycles."""
        self.pins = {'D': False, 'F': False, 'E': False}
        self.limits = {f'{a}{d}': False for a in AXES for d in '-+'}
        self.probe_stuck = self.toolsetter_stuck = False
        self.probe_pulse = self.toolsetter_pulse = 0.0
        self.homing_switches_fail = False  # panel: the homing switches never trip
        self.limit_note = ''  # the last switch trip that only changed Pn: ([R367])
        self.limit_note_seq = 0
        self.last_alarm = 0
        self.critical = False
        self.unhomed = 0

    # ---- configuration --------------------------------------------------

    def homing_mask(self):
        """Axes::homingMask: axes with a homing block whose cycle is >= 0 (Axis.cpp)."""
        mask = 0
        for i, a in enumerate(AXES):
            homing = self.axis_cfg(a).get('homing')
            if isinstance(homing, dict) and int(homing.get('cycle', 0)) >= 0:
                mask |= 1 << i
        return mask

    def must_home(self):
        return bool((self.cfg.get('start') or {}).get('must_home', False))

    def set_all_axes_unhomed(self):
        """Homing::set_all_axes_unhomed: only when start/must_home is set."""
        if self.must_home():
            self.unhomed = self.homing_mask()

    def hard_limits(self, i):
        """Motor.cpp hard_limits (default false), on motor0 or motor1 of the axis."""
        cfg = self.axis_cfg(AXES[i])
        return any(bool((cfg.get(m) or {}).get('hard_limits', False)) for m in ('motor0', 'motor1'))

    def homing_direction(self, i):
        homing = self.axis_cfg(AXES[i]).get('homing') or {}
        return 1 if homing.get('positive_direction', True) else -1

    def mpg_reverse(self, i):
        return bool((self.axis_cfg(AXES[i]).get('mpg') or {}).get('reverse', False))

    def probe_hard_limit(self):
        return bool((self.cfg.get('probe') or {}).get('probe_hard_limit', False))

    # ---- pins -------------------------------------------------------------

    def probe_pin(self):
        return self.probe_stuck or self.probe_pulse > 0

    def toolsetter_pin(self):
        return self.toolsetter_stuck or self.toolsetter_pulse > 0

    def probe_active(self):
        """Probe::get_state: the probe and toolsetter pins are ORed."""
        return self.probe_pin() or self.toolsetter_pin()

    def limit_wired(self, key):
        """A switch exists only if motor0/motor1 of its axis has a limit pin for its direction ([R365])."""
        cfg = self.axis_cfg(key[0])
        for m in ('motor0', 'motor1'):
            motor = cfg.get(m)
            if not isinstance(motor, dict):
                continue
            for name in LIMIT_PINS[key[1]]:
                pin = motor.get(name)
                if pin is not None and str(pin).strip() and str(pin).strip().upper() != 'NO_PIN':
                    return True
        return False

    def limit_active(self, key):
        """An unwired switch never reaches the controller, even if it was left on before a reboot."""
        return self.limits[key] and self.limit_wired(key)

    def axis_limited(self, i):
        return self.limit_active(AXES[i] + '-') or self.limit_active(AXES[i] + '+')

    def pin_string(self):
        """Report.cpp report_recompute_pin_string: P, T, limit axes, then control pins in Control.cpp order."""
        s = ('P' if self.probe_pin() else '') + ('T' if self.toolsetter_pin() else '')
        s += ''.join(a for i, a in enumerate(AXES) if self.axis_limited(i))
        s += ''.join(p for p in 'DFE' if self.pins[p])
        return s

    def tick_inputs(self, dt):
        self.probe_pulse = max(0.0, self.probe_pulse - dt)
        self.toolsetter_pulse = max(0.0, self.toolsetter_pulse - dt)

    # ---- alarms -------------------------------------------------------------

    def alarm_lines(self, code):
        """Protocol.cpp alarm_msg (+ "Reset to continue" for critical alarms)."""
        self.last_alarm = code
        lines = [f'[MSG:INFO: ALARM: {ALARM_NAMES.get(code, "Alarm")}]', f'ALARM:{code}']
        if code in CRITICAL_ALARMS:
            lines.append('[MSG:ERR: Reset to continue]')
        return lines

    def stop_motion(self):
        """Steppers stop at once and the job is abandoned (Protocol.cpp unwinds jobs in alarm)."""
        self.queue.clear()
        self.current = None
        self.job = None
        self.hold = False
        self.feed_now = 0.0
        self.line_now = 0

    def raise_alarm(self, code):
        """protocol_do_alarm: hard limit and hard stop also mark the axes unhomed (must_home)."""
        self.stop_motion()
        if code in (1, 13):
            self.set_all_axes_unhomed()
        self.state = 'Alarm'
        self.critical = code in CRITICAL_ALARMS
        return self.alarm_lines(code)

    def mpg_mode(self):
        """enter_mpg_mode: MPGs configured, state_allows_mpgs (Idle, Hold, Critical) and no planned motion."""
        if not any(self.has_mpg(i) for i in range(3)):
            return False
        if not (self.state in ('Idle', 'Hold') or (self.state == 'Alarm' and self.critical)):
            return False
        return self.current is None and not any(m.target is not None or m.kind == 'home' for m in self.queue)

    # ---- control panel actions (each returns the lines to send to every client) ----

    def set_pin(self, pin, on):
        """Latching inputs: E (E-Stop), F (fault), D (safety door), P / T (probe / toolsetter stuck on)."""
        with self.lock:
            on = bool(on)
            if pin == 'P':
                self.probe_stuck = on
                return self.probe_changed()
            if pin == 'T':
                self.toolsetter_stuck = on
                return self.probe_changed()
            if pin not in self.pins:
                raise ValueError(f'unknown pin {pin}')
            if self.pins[pin] == on:
                return []
            self.pins[pin] = on
            if not on:
                return []
            if pin == 'D':
                return self.door_opened()
            return self.fault_pin(pin)

    def fault_pin(self, pin):
        """protocol_do_fault_pin: moving, Idle, Hold or Door -> mc_critical(HardStop), ALARM:13."""
        out = []
        if self.state in ('Run', 'Jog', 'Home', 'Idle', 'Hold', 'Door'):
            out += self.raise_alarm(13)
        return out + [f'[MSG:INFO: Stopped by {CONTROL_PINS[pin]}]']

    def door_opened(self):
        """protocol_do_safety_door: feed hold (jogs cancel), Door state; homing fails with ALARM:7."""
        out = ['[MSG:INFO: Check door]']
        if self.state == 'Alarm':
            return out
        if self.state == 'Home':
            return out + self.raise_alarm(7)
        if self.state == 'Jog':
            self.cancel_jog()
        self.hold = True
        self.feed_now = 0.0
        self.state = 'Door'
        return out

    def press_button(self, name):
        """Momentary inputs: the feed hold / cycle start / reset pins act like !, ~ and Ctrl-X;
        probe / toolsetter "contact now" hold their pin for PULSE_S."""
        with self.lock:
            if name == 'hold':
                return self.realtime('!')
            if name == 'start':
                return self.realtime('~')
            if name == 'reset':
                return self.realtime('\x18')
            if name == 'probe':
                self.probe_pulse = PULSE_S
                return self.probe_changed()
            if name == 'toolsetter':
                self.toolsetter_pulse = PULSE_S
                return self.probe_changed()
            raise ValueError(f'unknown button {name}')

    def probe_changed(self):
        """protocol_do_probe outside a probe cycle: probe_hard_limit makes a probe hit while moving
        critical (ALARM:18). Contact during a probe cycle is handled by advance()."""
        mv = self.current
        probing = mv is not None and mv.kind == 'probe'
        if (self.probe_active() and not probing and self.probe_hard_limit()
                and self.state in ('Run', 'Jog', 'Home')):
            return self.raise_alarm(18)
        return []

    def limit_key(self, axis, direction):
        key = f'{str(axis).upper()}{direction}'
        if key not in self.limits:
            raise ValueError(f'unknown limit {key}')
        return key

    def set_limit(self, axis, direction, on):
        """A limit switch. Only wired switches can be turned on ([R365]); turning one off always works."""
        with self.lock:
            key = self.limit_key(axis, direction)
            on = bool(on)
            if on and not self.limit_wired(key):
                raise ValueError(f'{key} limit is not wired in config.yaml')
            if self.limits[key] == on:
                return []
            self.limits[key] = on
            if not on:
                return []
            return self.limit_tripped(key)

    def limit_tripped(self, key):
        """protocol_do_limit: during homing it ends the axis's approach; Idle without MPG mode, or moving
        with hard_limits on that axis, is a critical ALARM:1; otherwise only Pn: changes, and the panel
        notes why ([R367])."""
        i = AXES.index(key[0])
        if self.state == 'Home':
            return self.homing_limit_reached(i)
        if self.state == 'Idle' and not self.mpg_mode():
            return self.raise_alarm(1)
        if self.state in ('Run', 'Jog', 'Hold', 'Door') and self.hard_limits(i):
            return self.raise_alarm(1)
        if self.state == 'Idle':
            why = 'MPG mode: no alarm'
        elif self.state in ('Run', 'Jog', 'Hold', 'Door'):
            why = f'hard limits off on {key[0]}: no alarm'
        elif self.state == 'Alarm':
            why = 'already in alarm'
        else:
            why = f'{self.state}: no alarm'
        self.limit_note = f'Limit {key} active ({why})'
        self.limit_note_seq += 1
        return []

    def jog_into_limit(self, axis, direction):
        """Panel "Jog into limit" ([R368]): a slow jog toward a wired switch, which trips after
        JOG_INTO_LIMIT_MM. Returns (started, reason)."""
        with self.lock:
            key = self.limit_key(axis, direction)
            if not self.limit_wired(key):
                return False, f'{key} limit is not wired in config.yaml'
            if self.limits[key]:
                return False, f'{key} limit is already on'
            if self.state != 'Idle' or self.busy():
                return False, 'Jog into limit needs Idle with nothing running'
            i = AXES.index(key[0])
            sign = 1 if key[1] == '+' else -1
            reply = self.jog(f'G21 G91 {key[0]}{sign * JOG_INTO_LIMIT_TRAVEL_MM:.3f} F{JOG_INTO_LIMIT_FEED:g}')
            if reply != ['ok']:
                return False, f'jog refused: {reply[0]}'
            self.queue[-1].limit_trip = (key, i, self.mpos[i] + sign * JOG_INTO_LIMIT_MM)
            return True, ''

    def limit_switch_reached(self, mv, new_pos, out):
        """advance(): a "Jog into limit" move crosses its switch, which turns on where it is."""
        key, i, at = mv.limit_trip
        sign = 1 if key[1] == '+' else -1
        if sign * (new_pos[i] - at) < -1e-9:
            return False
        mv.limit_trip = None
        span = new_pos[i] - self.mpos[i]
        f = (at - self.mpos[i]) / span if abs(span) > 1e-12 else 1.0
        self.mpos = [self.mpos[k] + (new_pos[k] - self.mpos[k]) * f for k in range(3)]
        if self.limit_wired(key) and not self.limits[key]:
            self.limits[key] = True
            out += self.limit_tripped(key)
        return True

    def mpg_click(self, axis, clicks, multiplier=1):
        """Turns an axis handwheel. Returns (moved, reason). MPG.cpp: only an unlocked MPG moves, only
        in MPG mode, never into a tripped limit; `reverse` flips the direction."""
        with self.lock:
            i = AXES.index(axis.upper())
            if multiplier not in MPG_MULTIPLIERS:
                raise ValueError(f'multiplier must be one of {MPG_MULTIPLIERS}')
            if not self.has_mpg(i):
                return False, f'{AXES[i]} has no MPG'
            if not self.mpg_unlocked & (1 << i):
                return False, f'{AXES[i]} MPG is locked'
            if not self.mpg_mode():
                return False, 'MPGs move only in Idle, Hold or a critical alarm, with no motion planned'
            delta = int(clicks) * multiplier * MPG_STEP_MM * (-1 if self.mpg_reverse(i) else 1)
            if (delta > 0 and self.limit_active(AXES[i] + '+')) or (delta < 0 and self.limit_active(AXES[i] + '-')):
                return False, f'{AXES[i]} is on its {"+" if delta > 0 else "-"} limit'
            self.mpos[i] += delta
            self.mpg_moves.append((self.clock(), abs(delta)))
            return True, ''

    def mpg_feed(self):
        """The handwheel feed in mm/min: the distance the clicks moved in the last 500 ms, per minute."""
        since = self.clock() - MPG_FEED_WINDOW_S
        self.mpg_moves = [m for m in getattr(self, 'mpg_moves', []) if m[0] > since]
        return sum(mm for _, mm in self.mpg_moves) / MPG_FEED_WINDOW_S * 60

    def lose_position(self):
        """The motion system loses its position (as on power-up): MPos becomes 0, motion stops and,
        with start/must_home, the axes are unhomed and ALARM:14 follows."""
        with self.lock:
            self.stop_motion()
            self.mpos = [0.0, 0.0, 0.0]
            self.set_all_axes_unhomed()
            if self.unhomed:
                self.state = 'Alarm'
                self.critical = False
                return self.alarm_lines(14)
            if self.state in ('Run', 'Jog', 'Home', 'Hold'):
                self.state = 'Idle'
            return []

    def reboot_lines(self):
        """What a rebooting controller prints, then its warning about inputs active on startup."""
        lines = [self.banner()] + self.startup_log()
        pins = self.pin_string()
        if pins:
            lines.append(f'[MSG:WARN: Input pin(s) active on startup:{pins}]')
        return lines

    # ---- homing (Machine/Homing.cpp) --------------------------------------------

    def start_home_move(self, mv, out):
        """A homing cycle starts: a switch already on fails the pull-off (ALARM:8). Otherwise the axes
        seek their switch: it trips at the homing mpos_mm, or never (panel option), in which case the
        approach covers max_travel x seek_scaler and fails with ALARM:9."""
        if any(self.axis_limited(i) for i in mv.home_axes):
            out += self.raise_alarm(8)
            return False
        if self.homing_switches_fail:
            target = list(self.mpos)
            for i in mv.home_axes:
                travel = float(self.axis_cfg(AXES[i]).get('max_travel_mm', 1000.0)) * SEEK_SCALER
                target[i] = self.mpos[i] + self.homing_direction(i) * travel
            mv.target = target
        return True

    def homing_limit_reached(self, i):
        """Homing::limitReached: a switch of an approaching axis stops it; its position becomes mpos_mm."""
        mv = self.current
        if mv is None or mv.kind != 'home' or not mv.started or i not in mv.home_axes:
            return []
        self.mpos[i] = mv.target[i] = mv.home_axes.pop(i)
        self.unhomed &= ~(1 << i)
        out = []
        if not mv.home_axes:
            self.current = None
            self.homing_cycle_done(out)
        return out

    def home_move_arrived(self, mv, out):
        if self.homing_switches_fail and mv.home_axes:
            out += self.raise_alarm(9)  # Homing::cycleStop during the approach
            return
        for i in mv.home_axes:
            self.unhomed &= ~(1 << i)
        mv.home_axes = {}
        self.homing_cycle_done(out)

    def homing_cycle_done(self, out):
        if any(m.kind == 'home' for m in self.queue):
            return
        out.append('[MSG:INFO: Homed]')
        self.feed_now = 0.0
        self.state = 'Alarm' if self.unhomed else 'Idle'  # Homing.cpp: unhomed_axes() ? Alarm : Idle

    # ---- probing (MotionControl.cpp mc_probe_cycle, Probe.cpp) ---------------------

    def start_probe_move(self, mv, out):
        """A probe toward the work with the probe or toolsetter already tripped: ALARM:4, no [PRB:]."""
        if mv.probe in ('G38.2', 'G38.3') and self.probe_active():
            out += self.raise_alarm(4)
            return False
        return True

    def probe_pin_contact(self, mv, out):
        """The probe or toolsetter pin trips during a probe toward the work: contact where it is."""
        if mv.probe not in ('G38.2', 'G38.3') or not self.probe_active():
            return False
        self.probe_hit(mv, list(self.mpos), out)
        return True

    def probe_hit(self, mv, pos, out):
        self.mpos = pos
        self.prb, self.prb_ok = list(pos), 1
        self.current = None
        self.queue.clear()
        self.feed_now = 0.0
        if self.job is None and self.state == 'Run':
            # FluidNC finishes the probe line before reading the next command, so a command sent
            # in reply to [PRB:] (e.g. a retract jog) finds the machine idle.
            self.state = 'Idle'
        out.append(f'[PRB:{fmt3(self.prb)}:1]')
        if mv.offset_axis is not None:
            # MotionControl.cpp: the current WCS axis becomes contact - P.
            self.wcs[self.modal['wcs']][mv.offset_axis] = pos[mv.offset_axis] - mv.offset
            out.append('[MSG:INFO: Probe offset applied:]')
