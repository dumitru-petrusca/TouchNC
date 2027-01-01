"""The simulated FluidNC controller. Pure machine model: it never touches the network. Output that
isn't the reply to a command (status reports, [PRB:], job messages...) goes through the `send`
callback given to Simulator, and time only advances when tick(dt) is called."""

import json
import math
import os
import re
import threading
import time
from collections import deque

import yaml

from .common import ROOT, log
from .gcode import ERRORS, GCodeError, err, fmt3, gcode_name, parse_words
from .inputs import PhysicalInputs

FW_VERSION = 'v3.9.6'
MAX_TOOLS = 16  # tool 0 is reserved, the UI shows tools 1..15
MAX_LINE_LENGTH = 255  # FluidNC Channel::maxLine (256-byte LINE_BUFFER_SIZE, Error::LineLengthExceeded = 14)
AXES = 'XYZ'

REALTIME_CMDS = {'?', '!', '~', '\x18'}


def fmt_setting(v):
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, float):
        return f'{v:.3f}'
    if v is None:
        return ''
    return str(v)


def parse_setting_value(s):
    low = s.strip().lower()
    if low in ('true', 'false'):
        return low == 'true'
    try:
        return int(s)
    except ValueError:
        pass
    try:
        return float(s)
    except ValueError:
        return s


class Move:
    """A queued motion (or dwell/pause/msg) segment. Targets are machine positions in mm."""
    __slots__ = ('kind', 'target', 'rate', 'line', 'time_left', 'probe', 'offset_axis', 'offset', 'text',
                 'home_axes', 'started', 'limit_trip')

    def __init__(self, kind, target=None, rate=0.0, line=0, time_left=0.0, probe=None,
                 offset_axis=None, offset=None, text=None, home_axes=None):
        self.kind = kind  # rapid | feed | jog | home | probe | dwell | pause | msg
        self.target = target
        self.rate = rate  # mm/min
        self.line = line
        self.time_left = time_left
        self.probe = probe  # G38.2-G38.5 for probe moves (G38.6-9 are mapped onto these)
        self.offset_axis = offset_axis  # probe P word: on contact set this WCS axis to contact - offset
        self.offset = offset
        self.text = text
        self.home_axes = home_axes  # homing: {axis index: mpos_mm} still looking for their switch
        self.started = False
        self.limit_trip = None  # panel "Jog into limit": (switch, axis index, MPos where it trips)


class Job:
    def __init__(self, path, data):
        self.path = path
        self.size = max(len(data), 1)
        self.lines = []  # (byte offset after the line, text, raw byte length excluding CR)
        pos = 0
        for raw in data.split(b'\n'):
            pos += len(raw) + 1
            raw_len = len(raw.replace(b'\r', b''))
            self.lines.append((min(pos, len(data)), raw.decode('utf-8', 'replace').strip(), raw_len))
        self.index = 0
        self.pos = 0
        self.done = False

    def percent(self):
        return 100.0 * self.pos / self.size


def _discard(lines, client_id=None):
    pass


class Simulator(PhysicalInputs):
    """A FluidNC controller.

    machine     'MILL' or 'LATHE': selects <files_dir>/<machine>/localfs (config.yaml, touchnc.json)
    files_dir   root of the simulated file systems (<files_dir>/sd holds the G-code programs)
    probe_z     machine Z of the simulated probe surface
    rpm         simulated lathe spindle RPM (configs with 'synchro')
    http_port   reported in the startup log ($SS)
    ws_port     reported by [ESP800]
    send        send(lines, client_id=None): asynchronous output, to one WebSocket client or to all
    on_restart  called after a simulated restart ([ESP444]RESTART), e.g. to drop the WebSocket clients
    clock       time source for the automatic report intervals (seconds); tests pass a fake clock
    """

    def __init__(self, machine, files_dir, probe_z=-30.0, rpm=300.0, http_port=8080, ws_port=8081,
                 send=None, on_restart=None, clock=time.monotonic):
        self.machine = machine
        self.http_port = http_port
        self.ws_port = ws_port
        self.send = send or _discard
        self.on_restart = on_restart
        self.clock = clock
        self.localfs = os.path.join(files_dir, machine.lower(), 'localfs')
        self.sd = os.path.join(files_dir, 'sd')
        self.lock = threading.RLock()
        self.cfg = self.load_config()
        self.tools = self.load_tools()
        # Per-WebSocket-client automatic reports: client id -> [interval ms, next report time,
        # modal state last reported with [GC:] (None until the first report)].
        # FluidNC's WSChannel starts every client at 200 ms (WSChannel.cpp).
        self.reports = {}
        self.client = None  # WebSocket client whose command is being executed
        self.mpg_unlocked = 0
        self.probe_z = probe_z
        self.rpm = rpm
        self.pitch = 0.0
        self.wifi = self.default_wifi()
        self.init_inputs()  # the physical switches survive power cycles (sim/inputs.py)
        self.power_on()

    # ---- configuration -------------------------------------------------

    def load_config(self):
        path = os.path.join(self.localfs, 'config.yaml')
        try:
            with open(path) as f:
                cfg = yaml.safe_load(f) or {}
            log(f'Loaded {os.path.relpath(path, ROOT)}')
            return cfg
        except (OSError, yaml.YAMLError) as e:
            log(f'Cannot read {path}: {e}; using an empty configuration')
            return {}

    def load_tools(self):
        """Loads simulated NVS tool table ($TT): prefers .sim-tools.json (persisted names + offsets),
        else seeds names from localfs/tools.json when present, else uses the 3 built-in fixture defaults."""
        table = [['--', 0.0] for _ in range(MAX_TOOLS)]
        nvs_path = os.path.join(self.localfs, '.sim-tools.json')
        try:
            with open(nvs_path) as f:
                saved = json.load(f)
            if isinstance(saved, dict):
                for k, v in saved.items():
                    n = int(k) if str(k).isdigit() else 0
                    if 0 < n < MAX_TOOLS and isinstance(v, list) and len(v) >= 2:
                        name = str(v[0]).strip()[:32] or '--'
                        table[n] = [name, float(v[1])]
                return table
        except (OSError, ValueError, TypeError):
            pass

        tools_json_path = os.path.join(self.localfs, 'tools.json')
        try:
            with open(tools_json_path) as f:
                data = json.load(f)
            raw_tools = data.get('tools') if isinstance(data, dict) else None
            if isinstance(raw_tools, dict):
                for k, entry in raw_tools.items():
                    n = int(k) if str(k).isdigit() else 0
                    if 0 < n < MAX_TOOLS and isinstance(entry, dict) and entry.get('name'):
                        name = str(entry['name']).strip()[:32] or '--'
                        table[n] = [name, 0.0]
                return table
        except (OSError, ValueError, TypeError):
            pass

        for n, name, offset in [(1, 'Reference endmill', 0.0), (2, '3mm drill', -12.5), (3, '90deg chamfer', 4.2)]:
            table[n] = [name, offset]
        return table

    def save_tools(self):
        """Persists simulated NVS tool table ($TT names + offsets) next to localfs."""
        nvs_path = os.path.join(self.localfs, '.sim-tools.json')
        payload = {str(n): self.tools[n] for n in range(1, MAX_TOOLS) if self.tools[n] != ['--', 0.0]}
        try:
            with open(nvs_path, 'w') as f:
                json.dump(payload, f, indent=2)
        except OSError:
            pass

    def axis_cfg(self, axis):
        return ((self.cfg.get('axes') or {}).get(axis.lower()) or {})

    def max_rate(self, i):
        return float(self.axis_cfg(AXES[i]).get('max_rate_mm_per_min', 1000.0))

    def has_mpg(self, i):
        return 'mpg' in self.axis_cfg(AXES[i])

    def has_synchro(self):
        return 'synchro' in self.cfg

    # ---- state ---------------------------------------------------------

    def power_on(self):
        with self.lock:
            self.mpos = [0.0, 0.0, 0.0]
            self.wcs = {f'G5{n}': [0.0, 0.0, 0.0] for n in range(4, 10)}
            self.prb = [0.0, 0.0, 0.0]
            self.prb_ok = 0
            self.tool = 0
            # FluidNC MPGs start unlocked (MPG.h: _locked = false).
            self.mpg_unlocked = sum(1 << i for i in range(3) if self.has_mpg(i))
            self.mpg_moves = []  # (clock, mm) of recent handwheel clicks, for the FS: feed
            self.soft_reset()
            self.critical = False
            # Protocol.cpp protocol_do_start: unhomed axes (must_home) mean ALARM:14 on power-up.
            self.unhomed = 0
            self.set_all_axes_unhomed()
            self.state = 'Alarm' if self.unhomed else 'Idle'
            if self.unhomed:
                self.last_alarm = 14

    def soft_reset(self):
        self.modal = dict(motion='G0', wcs='G54', plane='G17', units='G21', distance='G90',
                          feed_mode='G94', spindle='M5', mist=False, flood=False, F=0.0, S=0.0)
        self.g92 = [0.0, 0.0, 0.0]
        self.tlo = 0.0
        self.queue = deque()
        self.current = None
        self.job = None
        self.hold = False
        self.feed_ovr = self.rapid_ovr = self.spindle_ovr = 100
        self.feed_now = 0.0
        self.line_now = 0

    def wco(self):
        off = self.wcs[self.modal['wcs']]
        w = [off[i] + self.g92[i] for i in range(3)]
        w[2] += self.tlo
        return w

    def planned_pos(self):
        for m in reversed(self.queue):
            if m.target is not None:
                return list(m.target)
        if self.current is not None and self.current.target is not None:
            return list(self.current.target)
        return list(self.mpos)

    def busy(self):
        return self.current is not None or bool(self.queue) or self.job is not None

    # ---- reports -------------------------------------------------------

    def state_name(self):
        """Report.cpp state_name(): Hold:0, Door:1 (ajar) / Door:0 (closed, ready to resume)."""
        if self.state == 'Hold':
            return 'Hold:0'
        if self.state == 'Door':
            return 'Door:1' if self.pins['D'] else 'Door:0'
        return self.state

    def status_report(self):
        parts = [self.state_name(), 'MPos:' + fmt3(self.mpos)]
        if self.state in ('Run', 'Hold') and self.line_now:
            parts.append(f'Ln:{self.line_now}')
        spindle_on = self.modal['spindle'] != 'M5'
        speed = self.modal['S'] * self.spindle_ovr / 100 if spindle_on else 0
        mpg_feed = self.mpg_feed() if not self.feed_now else 0.0
        if mpg_feed > 0:
            # the fork reports the measured handwheel feed, 2 decimals, in MPG mode ([C2], [R337])
            parts.append(f'FS:{mpg_feed:.2f},{speed:.0f}')
        else:
            parts.append(f'FS:{self.feed_now:.0f},{speed:.0f}')
        if self.has_synchro():
            parts.append(f'RPM:{self.rpm:.1f}')
            parts.append(f'P:{self.pitch:.3f}')
        pins = self.pin_string()
        if pins:
            parts.append('Pn:' + pins)
        parts.append('WCO:' + fmt3(self.wco()))
        parts.append(f'Ov:{self.feed_ovr},{self.rapid_ovr},{self.spindle_ovr}')
        accessories = ({'M3': 'S', 'M4': 'C'}.get(self.modal['spindle'], '') +
                       ('F' if self.modal['flood'] else '') + ('M' if self.modal['mist'] else ''))
        if accessories:
            parts.append('A:' + accessories)
        if self.job is not None:
            parts.append(f'SD:{self.job.percent():.2f},/sd{self.job.path}')
        mpg = sum(1 << i for i in range(3) if self.has_mpg(i) and self.mpg_unlocked & (1 << i))
        parts.append(f'MPG:{mpg}')
        return '<' + '|'.join(parts) + '>'

    def gc_report(self):
        m = self.modal
        coolant = ('M7 ' if m['mist'] else '') + ('M8 ' if m['flood'] else '')
        feed = m['F'] / 25.4 if m['units'] == 'G20' else m['F']
        return (f"[GC:{m['motion']} {m['wcs']} {m['plane']} {m['units']} {m['distance']} {m['feed_mode']} "
                f"{m['spindle']} {coolant.strip() or 'M9'} T{self.tool} F{feed:g} S{m['S']:g}]")

    def tool_string(self, n):
        return f'{n},{self.tools[n][0]},{self.tools[n][1]:.3f}'

    @staticmethod
    def fw_version():
        return FW_VERSION

    @staticmethod
    def banner():
        return f"Grbl 3.9 [FluidNC {FW_VERSION} (simulator) '$' for help]"

    def startup_log(self):
        lines = [f'[MSG:INFO: FluidNC {FW_VERSION} (simulator) https://github.com/bdring/FluidNC]',
                 '[MSG:INFO: Local filesystem type is littlefs]',
                 '[MSG:INFO: Configuration file:config.yaml]',
                 f"[MSG:INFO: Machine {self.cfg.get('name', self.machine)}]",
                 f"[MSG:INFO: Board {self.cfg.get('board', 'simulator')}]"]
        for i, a in enumerate(AXES):
            travel = float(self.axis_cfg(a).get('max_travel_mm', 1000.0))
            lines.append(f'[MSG:INFO: Axis {a} ({-travel:.5f},0.00000)]')
        lines += ['[MSG:INFO: Kinematic system: Cartesian]',
                  f'[MSG:INFO: HTTP started on port {self.http_port}]']
        return lines

    # ---- command entry points ------------------------------------------

    def websocket_command(self, cmd, client=None):
        """Commands whose output goes to the WebSocket (G-code, most $ commands)."""
        with self.lock:
            if cmd in REALTIME_CMDS or (len(cmd) == 1 and ord(cmd) >= 0x80):
                return self.realtime(cmd)
            raw_line = cmd.replace('\r', '').rstrip('\n')
            if len(raw_line.encode('utf-8')) >= MAX_LINE_LENGTH:
                return err(14)
            line = raw_line.strip()
            if not line:
                return ['ok']
            if line.startswith('$'):
                self.client = client
                try:
                    return self.dollar(line)
                finally:
                    self.client = None
            return self.mdi(line)

    def client_connected(self, cid):
        with self.lock:
            self.reports[cid] = [200, 0.0, None]

    def client_disconnected(self, cid):
        with self.lock:
            self.reports.pop(cid, None)

    def sync_command(self, cmd):
        """Commands answered in the HTTP response ([ESPxxx], $/settings). No 'ok'."""
        with self.lock:
            m = re.match(r'\[ESP(\d+)\](.*)', cmd.strip(), re.I | re.S)
            if m:
                return self.esp(int(m.group(1)), m.group(2).strip())
            lines = self.websocket_command(cmd)
            if lines and lines[-1] == 'ok':
                lines = lines[:-1]
            return '\n'.join(lines) + ('\n' if lines else '')

    # ---- realtime characters --------------------------------------------

    def realtime(self, c):
        if c == '?':
            return [self.status_report()]
        if c == '!':
            if self.state == 'Jog':
                self.cancel_jog()
            elif self.state in ('Run', 'Home') and not self.hold:
                self.hold = True
                self.state = 'Hold'
        elif c == '~':
            if self.state == 'Door':
                # Door:1 blocks resuming; once closed (Door:0) cycle start resumes (Protocol.cpp).
                if not self.pins['D']:
                    self.hold = False
                    self.state = 'Run' if self.busy() else 'Idle'
            elif self.hold:
                self.hold = False
                self.state = 'Run' if self.busy() else 'Idle'
        elif c == '\x18':
            moving = self.state in ('Run', 'Jog', 'Home')
            homing = self.state == 'Home'
            alarm = self.state == 'Alarm'
            critical = alarm and self.critical
            self.soft_reset()
            out = []
            self.critical = False
            if critical:
                # protocol_do_rt_reset: a critical alarm clears on reset, unless axes must be homed.
                if self.unhomed:
                    out += self.alarm_lines(14)
                    self.state = 'Alarm'
                else:
                    self.state = 'Idle'
            elif moving or alarm:
                self.state = 'Alarm'
                if moving:
                    # protocol_do_rt_reset: Homing::fail(HomingFailReset) while homing, else AbortCycle.
                    out.append('ALARM:6' if homing else 'ALARM:3')
            else:
                self.state = 'Idle'
            return out + [self.banner()]
        elif c == '\x85':
            if self.state == 'Jog':
                self.cancel_jog()
        else:
            self.override(ord(c))
        return []

    def cancel_jog(self):
        self.queue = deque(m for m in self.queue if m.kind != 'jog')
        if self.current is not None and self.current.kind == 'jog':
            self.current = None
        self.feed_now = 0.0
        if not self.busy():
            self.state = 'Idle'

    def override(self, code):
        clamp = lambda v: max(10, min(200, v))
        if code == 0x90:
            self.feed_ovr = 100
        elif code in (0x91, 0x92, 0x93, 0x94):
            self.feed_ovr = clamp(self.feed_ovr + {0x91: 10, 0x92: -10, 0x93: 1, 0x94: -1}[code])
        elif code in (0x95, 0x96, 0x97):
            self.rapid_ovr = {0x95: 100, 0x96: 50, 0x97: 25}[code]
        elif code == 0x99:
            self.spindle_ovr = 100
        elif code in (0x9A, 0x9B, 0x9C, 0x9D):
            self.spindle_ovr = clamp(self.spindle_ovr + {0x9A: 10, 0x9B: -10, 0x9C: 1, 0x9D: -1}[code])
        elif code == 0xA0:
            self.modal['flood'] = not self.modal['flood']
        elif code == 0xA1:
            self.modal['mist'] = not self.modal['mist']

    # ---- $ commands -----------------------------------------------------

    def dollar(self, line):
        body = line[1:]
        name, has_value, value = body.partition('=')
        key = name.strip().upper()
        value = value.strip() if has_value else None

        if body.startswith('/'):
            return self.setting(name.strip(), value)
        if key in ('G', 'GCODE/MODES'):
            return [self.gc_report(), 'ok']
        if key in ('X', 'ALARM/DISABLE'):
            # ProcessSettings.cpp disable_alarm_lock: only the Alarm state unlocks (a critical alarm
            # needs a reset first); an open door raises ALARM:11 and error:13.
            if self.state == 'Alarm' and not self.critical:
                if self.pins['D']:
                    return self.alarm_lines(11) + err(13)
                self.state = 'Idle'
                self.unhomed = 0
                return ['[MSG:INFO: Caution: Unlocked]', 'ok']
            return ['ok']
        if key == 'H' or re.fullmatch(r'H[XYZ]', key):
            if self.pins['E'] or self.pins['F']:
                return err(40)  # Control::pins_block_unlock: E-Stop and Fault block homing
            if self.pins['D']:
                return err(13)
            return self.home(key[1:] or None)
        if key == 'J':
            return self.jog(value or '')
        if key == 'TT':
            return ['[TOOLS:' + ';'.join(self.tool_string(n) for n in range(1, MAX_TOOLS)) + ']', 'ok']
        m = re.fullmatch(r'T(\d+)', key)
        if m:
            return self.set_tool(int(m.group(1)), value)
        m = re.fullmatch(r'TL([XYZ])', key)
        if m:
            i = AXES.index(m.group(1))
            if not self.has_mpg(i):
                return err(182)
            self.mpg_unlocked ^= 1 << i
            return ['ok']
        if key == 'REPORT/INTERVAL':
            # Per channel in FluidNC. A command without a PAGEID applies to every client.
            targets = [self.client] if self.client in self.reports else list(self.reports)
            if value is None:
                current = self.reports[targets[0]][0] if targets else 0
                return [f'$Report/Interval={current}', 'ok']
            try:
                interval = max(0, int(float(value)))
            except ValueError:
                return err(81)
            for cid in targets:
                self.reports[cid] = [interval, 0.0, self.reports[cid][2]]
            return ['ok']
        if key in ('SS', 'STARTUP/SHOW'):
            return self.startup_log() + ['ok']
        if key in ('SD/RUN', 'LOCALFS/RUN'):
            return self.run_file(value or '', self.sd if key == 'SD/RUN' else self.localfs)
        if key in ('I', 'BUILD/INFO'):
            return [f'[VER:3.9 FluidNC {FW_VERSION} (simulator):]', '[OPT:PHSW]', 'ok']
        if key == '#':
            out = [f'[{w}:{fmt3(o)}]' for w, o in self.wcs.items()]
            out += [f'[G28:{fmt3([0, 0, 0])}]', f'[G30:{fmt3([0, 0, 0])}]', f'[G92:{fmt3(self.g92)}]',
                    f'[TLO:{self.tlo:.3f}]', f'[PRB:{fmt3(self.prb)}:{self.prb_ok}]', 'ok']
            return out
        if key in ('', '$', 'C', 'S', 'SLP', 'N', 'CMD', '+', 'E', 'CD', 'RST'):
            return ['ok']
        return err(3)

    def setting(self, path, value):
        parts = [p for p in path.strip('/').split('/') if p]
        if not parts:
            return err(3)
        if value is not None:
            node = self.cfg
            for p in parts[:-1]:
                child = node.get(p)
                if child is None:
                    child = node[p] = {}
                elif not isinstance(child, dict):
                    return err(81)
                node = child
            node[parts[-1]] = parse_setting_value(value)
            return ['ok']
        node = self.cfg
        for p in parts:
            if not isinstance(node, dict):
                return err(3)
            match = next((k for k in node if str(k).lower() == p.lower()), None)
            if match is None:
                return err(3)
            node = node[match]
        if isinstance(node, dict):
            out = []

            def walk(prefix, n):
                for k, v in n.items():
                    if isinstance(v, dict):
                        walk(f'{prefix}/{k}', v)
                    else:
                        out.append(f'${prefix}/{k}={fmt_setting(v)}')

            walk('/' + '/'.join(parts), node)
            return out + ['ok']
        return [f'$/{"/".join(parts)}={fmt_setting(node)}', 'ok']

    def set_tool(self, n, value):
        if not 0 < n < MAX_TOOLS:
            return err(81)
        if value is not None:
            name, _, offset = value.partition(',')
            try:
                offset = float(offset or 0)
            except ValueError:
                return err(81)
            if self.modal['units'] == 'G20':
                offset *= 25.4
            self.tools[n] = [name.strip()[:32] or '--', offset]
            self.save_tools()
        return [f'[TOOL:{self.tool_string(n)}]', 'ok']

    def home(self, only_axis):
        """Mirrors Machine/Homing.cpp: cycle defaults to 0 (not homed by $H), cycle -1 sets
        MPos without moving, $H<axis> homes that axis whatever its cycle."""
        if self.state not in ('Idle', 'Alarm'):
            return err(8)
        cycles = {}
        for i, a in enumerate(AXES):
            homing = self.axis_cfg(a).get('homing')
            if homing is None or (only_axis and a != only_axis):
                continue
            cycle = int(homing.get('cycle', 0))
            mpos = float(homing.get('mpos_mm', 0.0))
            if cycle == -1:
                self.mpos[i] = mpos
                self.unhomed &= ~(1 << i)
                if only_axis:
                    return ['ok']
            elif only_axis or cycle > 0:
                cycles.setdefault(max(cycle, 1), []).append((i, mpos))
        if not cycles:
            self.state = 'Alarm'
            return ['[MSG:ERR: No homing cycles defined]', 'ok']
        # Each cycle's axes seek their switch, which normally trips at the axis's homing mpos_mm
        # (start_home_move in sim/inputs.py may change the target when it starts).
        pos = list(self.mpos)
        for cycle in sorted(cycles):
            axes = cycles[cycle]
            for i, mpos in axes:
                pos[i] = mpos
            rate = min(self.max_rate(i) for i, _ in axes)
            self.queue.append(Move('home', list(pos), rate, home_axes=dict(axes)))
        self.critical = False
        self.state = 'Home'
        return ['ok']

    def jog(self, text):
        if self.state == 'Alarm':
            return err(9)
        if self.state not in ('Idle', 'Jog'):
            return err(8)
        try:
            words = parse_words(text)
        except GCodeError:
            return err(16)
        units, distance, g53, feed, axes = self.modal['units'], self.modal['distance'], False, None, {}
        for letter, num in words:
            if letter == 'G':
                g = gcode_name(num)
                if g in ('G20', 'G21'):
                    units = g
                elif g in ('G90', 'G91'):
                    distance = g
                elif g == 'G53':
                    g53 = True
                else:
                    return err(16)
            elif letter == 'F':
                feed = float(num)
            elif letter in AXES:
                axes[AXES.index(letter)] = float(num)
            else:
                return err(16)
        if feed is None or feed <= 0:
            return err(22)
        if not axes:
            return err(16)
        conv = 25.4 if units == 'G20' else 1.0
        base = self.planned_pos()
        wco = self.wco()
        target = list(base)
        for i, v in axes.items():
            v *= conv
            target[i] = v if g53 else (v + wco[i] if distance == 'G90' else base[i] + v)
        rate = min([feed * conv] + [self.max_rate(i) for i in axes])
        self.queue.append(Move('jog', target, rate))
        self.state = 'Jog'
        return ['ok']

    def run_file(self, path, root):
        if self.state == 'Alarm':
            return err(9)
        if self.state != 'Idle':
            return err(8)
        path = '/' + path.lstrip('/')
        local = os.path.realpath(os.path.join(root, path.lstrip('/')))
        if not local.startswith(os.path.realpath(root)) or not os.path.isfile(local):
            return err(66)
        with open(local, 'rb') as f:
            self.job = Job(path, f.read())
        self.state = 'Run'
        log(f'Running {path}')
        return ['ok']

    # ---- G-code ---------------------------------------------------------

    def mdi(self, line):
        if self.state in ('Alarm', 'Jog'):
            return err(9)
        try:
            self.execute_gcode(line, 0)
        except GCodeError as e:
            return err(e.code, f'[MSG:ERR: Bad GCode: {line}]')
        if self.state == 'Idle' and self.busy():
            self.state = 'Run'
        return ['ok']

    def execute_gcode(self, raw, line_no):
        """Executes one block. Returns True on program end (M2/M30)."""
        for m_msg in re.finditer(r'\(\s*MSG[\s,]+([^)]*)\)', raw, re.I):
            msg_text = m_msg.group(1).strip()
            if msg_text:
                self.queue.append(Move('msg', line=line_no, text=msg_text))
        text = re.sub(r'\([^)]*\)', '', raw).split(';')[0].replace('%', '').upper()
        if not text.strip():
            return False
        words = parse_words(text)
        gcodes, mcodes, vals = [], [], {}
        for letter, num in words:
            if letter == 'G':
                gcodes.append(gcode_name(num))
            elif letter == 'M':
                mcodes.append(int(float(num)))
            elif letter != 'N':
                vals[letter] = float(num)

        m = self.modal
        motion, nonmodal, g53, g38_nonmodal = None, None, False, False
        for g in gcodes:
            if g in ('G38.6', 'G38.7', 'G38.8', 'G38.9'):
                # FluidNC non-modal probes: G38.6-9 behave like G38.2-5 but always take mm
                # and incremental distances (GCode.cpp, nonmodalG38).
                motion, g38_nonmodal = f'G38.{int(g[4]) - 4}', True
            elif g in ('G0', 'G1', 'G2', 'G3', 'G32', 'G80', 'G38.2', 'G38.3', 'G38.4', 'G38.5'):
                motion = g
            elif g in ('G4', 'G10', 'G28', 'G30', 'G92', 'G92.1', 'G43.1', 'G49'):
                nonmodal = g
            elif g == 'G53':
                g53 = True
            elif g in ('G17', 'G18', 'G19'):
                m['plane'] = g
            elif g in ('G20', 'G21'):
                m['units'] = g
            elif g in ('G90', 'G91'):
                m['distance'] = g
            elif g in ('G93', 'G94'):
                m['feed_mode'] = g
            elif g in ('G54', 'G55', 'G56', 'G57', 'G58', 'G59'):
                m['wcs'] = g
            elif g in ('G40', 'G61', 'G64', 'G90.1', 'G91.1'):
                pass
            else:
                raise GCodeError(20)
        if motion == 'G32' and not self.has_synchro():
            raise GCodeError(20)

        conv = 25.4 if m['units'] == 'G20' and not g38_nonmodal else 1.0
        if 'F' in vals:
            m['F'] = vals['F'] * conv
            if self.has_synchro():
                self.pitch = vals['F'] * conv
        if 'S' in vals:
            m['S'] = vals['S']
        if 'T' in vals:
            self.tool = int(vals['T'])

        program_end = False
        for code in mcodes:
            if code in (0, 1):
                self.queue.append(Move('pause', line=line_no))
            elif code in (2, 30):
                program_end = True
            elif code in (3, 4, 5):
                m['spindle'] = f'M{code}'
            elif code == 7:
                m['mist'] = True
            elif code == 8:
                m['flood'] = True
            elif code == 9:
                m['mist'] = m['flood'] = False
            elif code == 6:
                # Emulate FluidNC atc_tool_table (ToolTable_ATC::tool_change):
                # T0 clears TLO; T1..15 applies the tool-table Z offset and, during a job,
                # stops the spindle, prompts the operator, and pauses at M0.
                if self.tool == 0:
                    self.tlo = 0.0
                    if self.job is not None:
                        self.queue.append(Move('msg', line=line_no, text='TLO Z reset to 0'))
                elif 1 <= self.tool < MAX_TOOLS:
                    self.tlo = self.tools[self.tool][1]
                    if self.job is not None:
                        m['spindle'] = 'M5'
                        self.queue.append(Move('msg', line=line_no,
                                               text=f'Install tool #{self.tool} then resume to continue'))
                        self.queue.append(Move('pause', line=line_no))
            elif code != 56:
                raise GCodeError(20)

        axis_vals = {AXES.index(a): vals[a] * conv for a in AXES if a in vals}
        planned = self.planned_pos()

        if nonmodal == 'G4':
            self.queue.append(Move('dwell', line=line_no, time_left=vals.get('P', 0.0)))
        elif nonmodal == 'G10':
            p = int(vals.get('P', 0))
            wcs = m['wcs'] if p == 0 else f'G5{3 + p}'
            if wcs not in self.wcs:
                raise GCodeError(20)
            l_word = int(vals.get('L', 0))
            for i, v in axis_vals.items():
                if l_word == 2:
                    self.wcs[wcs][i] = v
                elif l_word == 20:
                    self.wcs[wcs][i] = planned[i] - self.g92[i] - (self.tlo if i == 2 else 0.0) - v
                else:
                    raise GCodeError(20)
            axis_vals = {}
        elif nonmodal == 'G92':
            off = self.wcs[m['wcs']]
            for i, v in axis_vals.items():
                self.g92[i] = planned[i] - off[i] - (self.tlo if i == 2 else 0.0) - v
            axis_vals = {}
        elif nonmodal == 'G92.1':
            self.g92 = [0.0, 0.0, 0.0]
        elif nonmodal == 'G43.1':
            self.tlo = axis_vals.get(2, 0.0)
            axis_vals = {}
        elif nonmodal == 'G49':
            self.tlo = 0.0
        elif nonmodal in ('G28', 'G30'):
            target = list(planned)
            for i in (axis_vals or {0: 0, 1: 0, 2: 0}):
                target[i] = 0.0
            self.queue.append(Move('rapid', target, self.rapid_rate(planned, target), line_no))
            axis_vals = {}

        if motion is not None and not motion.startswith('G38.'):
            m['motion'] = motion
        motion = motion or m['motion']

        if axis_vals and motion != 'G80':
            wco = self.wco()
            target = list(planned)
            incremental = m['distance'] == 'G91' or g38_nonmodal
            for i, v in axis_vals.items():
                target[i] = v if g53 else (planned[i] + v if incremental else v + wco[i])
            if motion == 'G0':
                self.queue.append(Move('rapid', target, self.rapid_rate(planned, target), line_no))
            elif motion == 'G32':
                if self.pitch * self.rpm <= 0:
                    raise GCodeError(22)
                self.queue.append(Move('feed', target, self.pitch * self.rpm, line_no))
            else:
                if m['F'] <= 0:
                    raise GCodeError(22)
                if motion == 'G1':
                    self.queue.append(Move('feed', target, m['F'], line_no))
                elif motion in ('G2', 'G3'):
                    self.queue_arc(planned, target, vals, motion == 'G2', conv, line_no)
                else:
                    offset_axis = offset = None
                    if 'P' in vals:
                        if len(axis_vals) > 1:
                            raise GCodeError(36)  # GcodeUnusedWords: P allows a single axis word
                        offset_axis, offset = next(iter(axis_vals)), vals['P']
                    self.queue.append(Move('probe', target, m['F'], line_no, probe=motion,
                                           offset_axis=offset_axis, offset=offset))

        if program_end:
            m.update(motion='G1', wcs='G54', plane='G17', distance='G90', feed_mode='G94',
                     spindle='M5', mist=False, flood=False)
        return program_end

    def rapid_rate(self, start, end):
        moving = [i for i in range(3) if abs(end[i] - start[i]) > 1e-9] or [0, 1, 2]
        return min(self.max_rate(i) for i in moving)

    def queue_arc(self, start, end, vals, clockwise, conv, line_no):
        a0, a1, lin = {'G17': (0, 1, 2), 'G18': (2, 0, 1), 'G19': (1, 2, 0)}[self.modal['plane']]
        offsets = [vals.get('I', 0.0) * conv, vals.get('J', 0.0) * conv, vals.get('K', 0.0) * conv]
        if 'R' in vals:
            r = vals['R'] * conv
            x, y = end[a0] - start[a0], end[a1] - start[a1]
            h_x2 = 4 * r * r - x * x - y * y
            if h_x2 < 0 or (x == 0 and y == 0):
                raise GCodeError(33)
            h = -math.sqrt(h_x2) / math.hypot(x, y)
            if not clockwise:
                h = -h
            if r < 0:
                h, r = -h, -r
            c0, c1 = start[a0] + 0.5 * (x - y * h), start[a1] + 0.5 * (y + x * h)
        else:
            c0, c1 = start[a0] + offsets[a0], start[a1] + offsets[a1]
        radius = math.hypot(start[a0] - c0, start[a1] - c1)
        ang0 = math.atan2(start[a1] - c1, start[a0] - c0)
        sweep = math.atan2(end[a1] - c1, end[a0] - c0) - ang0
        if clockwise and sweep >= -1e-9:
            sweep -= 2 * math.pi
        elif not clockwise and sweep <= 1e-9:
            sweep += 2 * math.pi
        n = max(1, min(720, int(math.ceil(abs(sweep) * radius / 0.5))))
        for k in range(1, n + 1):
            if k == n:
                p = list(end)
            else:
                ang = ang0 + sweep * k / n
                p = list(start)
                p[a0] = c0 + radius * math.cos(ang)
                p[a1] = c1 + radius * math.sin(ang)
                p[lin] = start[lin] + (end[lin] - start[lin]) * k / n
            self.queue.append(Move('feed', p, self.modal['F'], line_no))

    # ---- simulation loop -------------------------------------------------

    def tick(self, dt):
        out = []
        with self.lock:
            self.tick_inputs(dt)
            self.feed_job(out)
            self.advance(dt, out)
            now = self.clock()
            due = []
            modes = []
            current = dict(self.modal, tool=self.tool)
            moving = self.state in ('Run', 'Jog', 'Home', 'Hold')
            for cid, rep in self.reports.items():
                if rep[0] > 0 and now >= rep[1]:
                    rep[1] = now + rep[0] / 1000.0
                    due.append(cid)
                # Channel::autoReportGCodeState: auto-reporting channels also get [GC:...] when the modal
                # state or tool changes. While moving, motion mode, F and S changes alone don't count.
                if rep[0] > 0:
                    last = rep[2]
                    if last is not None and moving:
                        last = dict(last, motion=current['motion'], F=current['F'], S=current['S'])
                    if last != current:
                        rep[2] = current
                        modes.append(cid)
            status = self.status_report() if due else None
            gc = self.gc_report() if modes else None
        # Sent outside the lock, like the original server did.
        if out:
            self.send(out)
        for cid in due:
            self.send([status], cid)
        for cid in modes:
            self.send([gc], cid)

    def wait_for_tool_change_sync(self, text):
        """GCode.cpp: an M6 block calls protocol_buffer_synchronize() before the tool change runs,
        so earlier buffered motion finishes with the old tool's TLO. The parser has already set
        selected_tool (reported by $G) from the block's T word. Returns True while it must wait."""
        if self.current is None and not self.queue:
            return False
        code = re.sub(r'\([^)]*\)', '', text).split(';')[0].upper()
        if not re.search(r'M\s*0*6(?![0-9.])', code):
            return False
        t = re.search(r'T\s*([0-9]+)', code)
        if t:
            self.tool = int(t.group(1))
        return True

    def feed_job(self, out):
        job = self.job
        if job is None or self.hold or self.state == 'Alarm':
            return
        if any(m.kind == 'pause' for m in self.queue):
            return
        while not job.done and len(self.queue) < 4:
            if job.index >= len(job.lines):
                job.done = True
                break
            pos, text, raw_len = job.lines[job.index]
            if raw_len < MAX_LINE_LENGTH and self.wait_for_tool_change_sync(text):
                break
            job.pos = pos
            job.index += 1
            try:
                if raw_len >= MAX_LINE_LENGTH:
                    raise GCodeError(14)
                if self.execute_gcode(text, job.index):
                    job.done = True
            except GCodeError as e:
                # InputFile::ack: a file line error is logged (no error:N). Unsupported
                # commands are skipped; any other error stops the job.
                out.append(f'[MSG:ERR: Error {e.code} ({ERRORS.get(e.code, "Error")}) in {job.path} '
                           f'at line {job.index}: {text}]')
                if e.code == 20:
                    continue
                out.append(f'[MSG:INFO: File job error: Error:{e.code} in {job.path} at line: {job.index}]')
                self.queue.clear()
                self.current = None
                self.job = None
                self.state = 'Idle'
                return
            if any(m.kind == 'pause' for m in self.queue):
                break
        if job.done and self.current is None and not self.queue:
            job.pos = job.size
            out.append(f'[MSG:INFO: /sd{job.path} job succeeded]')
            log(f'Finished {job.path}')
            self.job = None
            self.state = 'Idle'
            self.line_now = 0

    def advance(self, dt, out):
        remaining = dt
        while remaining > 1e-9:
            if self.hold or self.state == 'Alarm':
                self.feed_now = 0.0
                return
            if self.current is None:
                if not self.queue:
                    self.feed_now = 0.0
                    if self.state in ('Run', 'Jog', 'Home') and self.job is None:
                        self.state = 'Idle'
                    return
                self.current = self.queue.popleft()
                self.line_now = self.current.line or self.line_now
                if self.current.kind in ('jog', 'home'):
                    self.state = 'Jog' if self.current.kind == 'jog' else 'Home'
                elif self.state != 'Hold':
                    self.state = 'Run'
            mv = self.current
            if not mv.started:
                mv.started = True
                # Homing and probing check their switches before moving (sim/inputs.py).
                if mv.kind == 'home' and not self.start_home_move(mv, out):
                    return
                if mv.kind == 'probe' and not self.start_probe_move(mv, out):
                    return
            if mv.kind == 'dwell':
                used = min(remaining, mv.time_left)
                mv.time_left -= used
                remaining -= used
                self.feed_now = 0.0
                if mv.time_left <= 1e-9:
                    self.current = None
                continue
            if mv.kind == 'msg':
                self.current = None
                out.append(f'[MSG:MSG,{mv.text}]')
                continue
            if mv.kind == 'pause':
                self.current = None
                self.hold = True
                self.state = 'Hold'
                return
            rate = self.effective_rate(mv)
            dist = math.dist(self.mpos, mv.target)
            step = rate / 60.0 * remaining
            start_z = self.mpos[2]
            if rate <= 0 or step >= dist:
                remaining -= dist / (rate / 60.0) if rate > 0 else remaining
                new_pos = list(mv.target)
                arrived = True
            else:
                f = step / dist
                new_pos = [self.mpos[i] + (mv.target[i] - self.mpos[i]) * f for i in range(3)]
                remaining = 0.0
                arrived = False
            self.feed_now = rate
            if mv.kind == 'probe' and self.probe_pin_contact(mv, out):
                continue
            if mv.kind == 'probe' and self.probe_contact(mv, start_z, new_pos, out):
                continue
            if mv.limit_trip is not None and self.limit_switch_reached(mv, new_pos, out):
                continue
            self.mpos = new_pos
            if arrived:
                self.current = None
                if mv.kind == 'probe':
                    self.probe_missed(mv, out)
                elif mv.kind == 'home':
                    self.home_move_arrived(mv, out)

    def effective_rate(self, mv):
        if mv.kind == 'rapid':
            return mv.rate * self.rapid_ovr / 100.0
        if mv.kind == 'feed':
            return min(mv.rate * self.feed_ovr / 100.0, min(self.max_rate(i) for i in range(3)))
        return mv.rate

    def probe_contact(self, mv, start_z, new_pos, out):
        """Simulated probe surface: a horizontal plane at machine Z = --probe-z."""
        if not start_z >= self.probe_z >= new_pos[2]:
            return False
        if start_z != new_pos[2]:
            f = (start_z - self.probe_z) / (start_z - new_pos[2])
            new_pos = [self.mpos[i] + (new_pos[i] - self.mpos[i]) * f for i in range(3)]
        self.probe_hit(mv, new_pos, out)
        return True

    def probe_missed(self, mv, out):
        self.prb, self.prb_ok = list(self.mpos), 0
        out.append(f'[PRB:{fmt3(self.prb)}:0]')
        if mv.probe in ('G38.2', 'G38.4'):  # G38.6/G38.8 are mapped onto these
            self.queue.clear()
            self.job = None
            self.state = 'Alarm'
            out.append('ALARM:5')

    # ---- [ESP] commands ---------------------------------------------------

    @staticmethod
    def default_wifi():
        def setting(p, t, v, **kw):
            return dict(F='network', P=p, H=p, T=t, V=v, **kw)

        def select(p, v, names):
            return setting(p, 'B', str(v), O=[{n: str(i)} for i, n in enumerate(names)])

        return [
            setting('Hostname', 'S', 'fluidnc', S='32', M='1'),
            select('WiFi/Mode', 1, ['Off', 'STA', 'AP', 'STA>AP']),
            select('MDNS/Enable', 1, ['OFF', 'ON']),
            setting('Sta/SSID', 'S', 'simulated-wifi', S='32', M='0'),
            setting('Sta/Password', 'S', '********', S='64', M='8'),
            select('Sta/IPMode', 0, ['DHCP', 'Static']),
            setting('Sta/IP', 'A', '127.0.0.1'),
            setting('Sta/Gateway', 'A', '127.0.0.1'),
            setting('Sta/Netmask', 'A', '255.255.255.0'),
            setting('AP/SSID', 'S', 'FluidNC', S='32', M='0'),
            setting('AP/Password', 'S', '********', S='64', M='8'),
            setting('AP/IP', 'A', '192.168.0.1'),
            select('AP/Channel', 0, [str(c) for c in range(1, 15)]),
            select('AP/Country', 0, ['01', 'AT', 'AU', 'BE', 'BG', 'BR', 'CA', 'CH', 'CN', 'DE', 'US']),
        ]

    def esp(self, code, arg):
        if code == 800:
            return (f'FW version: FluidNC {FW_VERSION} (simulator) # FW target:grbl-embedded  # FW HW:Direct SD  '
                    f'# primary sd:/sd # secondary sd:none  # authentication:no '
                    f'# webcommunication: Sync: {self.ws_port}:localhost # hostname:fluidnc '
                    f'# chip:esp32 # meta:machine={self.machine} # axis:3 # simulator:yes')  # [C4]: only the simulator sends it
        if code == 400:
            return json.dumps({'EEPROM': self.wifi})
        if code == 401:
            m = re.match(r'P=(.*?)\s+(?:T=\S+\s+)?V=(.*)$', arg, re.S)
            if not m:
                return 'error: invalid parameters\n'
            entry = next((s for s in self.wifi if s['P'] == m.group(1)), None)
            if entry is None:
                return 'error: unknown setting\n'
            value = m.group(2).strip()
            if entry['T'] == 'B':
                ids = {k: v for o in entry['O'] for k, v in o.items()}
                value = ids.get(value, value)
            entry['V'] = value
            log(f'Set {entry["P"]} = {value}')
            return 'ok\n'
        if code == 410:
            return json.dumps({'AP_LIST': [{'SSID': 'simulated-wifi', 'SIGNAL': '90', 'IS_PROTECTED': '1'},
                                           {'SSID': 'neighbor', 'SIGNAL': '35', 'IS_PROTECTED': '1'}]})
        if code == 420:
            return '\n'.join([
                'Chip ID: 42', 'CPU Cores: 2', 'CPU Frequency: 240Mhz', 'CPU Temperature: 45.0C',
                'Free memory: 150.00 KB', 'SDK: v4.4.7 (simulator)', 'Flash Size: 4.00 MB',
                'Available Size for update: 1.88 MB', 'Available Size for LocalFS: 192.00 KB',
                'Baud rate: 115200', 'Sleep mode: None', 'Current WiFi Mode: STA',
                'Connected to: simulated-wifi', 'Signal: 100%', 'IP Mode: DHCP', 'IP: 127.0.0.1',
                'Gateway: 127.0.0.1', 'Mask: 255.255.255.0', 'DNS: 127.0.0.1', 'MAC: 00-00-5E-00-53-00',
                'Notifications: Disabled', f'FW version: FluidNC {FW_VERSION} (simulator)']) + '\n'
        if code == 444:
            if arg.upper().startswith('RESTART'):
                threading.Timer(0.3, self.restart).start()
                return 'Restart ongoing\n'
            return 'ok\n'
        return 'ok\n'

    def restart(self):
        log('Simulated restart')
        self.cfg = self.load_config()
        self.power_on()
        if self.on_restart is not None:
            self.on_restart()

