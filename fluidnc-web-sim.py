#!/usr/bin/env python3
"""
FluidNC web simulator for TouchNC development.

Simulator mode (default) - no hardware needed:
    python fluidnc-web-sim.py [--machine MILL|LATHE]

  Emulates the parts of a FluidNC controller that TouchNC talks to:
    - HTTP:      /command (ESP800/400/401/410/420/444, $ settings, G-code),
                 /files (local FS), /upload (SD card), config.yaml, touchnc.json
    - WebSocket: one binary frame per output line (status reports, ok/error,
                 [GC:], [TOOLS:], [PRB:], [MSG:]), like FluidNC's WSChannel
    - Machine:   position, work offsets, Idle/Run/Jog/Home/Hold/Alarm states,
                 jogging ($J=, jog cancel), MDI G-code (G0/G1/G2/G3/G4/G10/G38.x/
                 G43.1/G53/G92...), homing ($H), unlock ($X), feed hold/resume,
                 reset, feed/rapid/spindle overrides, tool table ($TT/$Tn),
                 MPG lock toggling ($TLx), running SD files ($SD/Run=) with
                 progress reporting, auto ($Report/Interval) and polled (?)
                 status reports, lathe spindle RPM (when config has 'synchro').

  Files are served from test_files/<machine>/localfs (config.yaml, touchnc.json)
  and test_files/sd (G-code programs). Uploads and settings saves write there.

Proxy mode - forward to a real controller:
    python fluidnc-web-sim.py <FluidNC IP or hostname> [MILL|LATHE]

  Serves dist/index.html locally and forwards HTTP and WebSocket traffic to
  the controller, so you can test UI builds without uploading index.html.gz.

Then open http://localhost:8080 in a browser, or run the Electron app with:
    gulp run --url http://localhost:8080

Install dependencies with:  pip install -r requirements.txt
"""

import argparse
import asyncio
import json
import logging
import math
import os
import re
import shutil
import socket
import sys
import threading
import time
from collections import deque

import websockets
import yaml
from flask import Flask, Response, request, send_from_directory

HERE = os.path.dirname(os.path.abspath(__file__))
FW_VERSION = 'v3.9.6'
MAX_TOOLS = 16  # tool 0 is reserved, the UI shows tools 1..15
AXES = 'XYZ'
TICK_S = 0.02

ERRORS = {
    1: 'Expected command letter',
    2: 'Bad number format',
    3: 'Invalid statement',
    5: 'Setting disabled',
    8: 'Not idle',
    9: 'G-code lock',
    16: 'Invalid jog command',
    20: 'Unsupported command',
    22: 'Undefined feed rate',
    33: 'Invalid gcode target',
    36: 'Unused words',
    66: 'Failed to open file',
    81: 'Invalid value',
    182: 'No MPG for axis',
}

REALTIME_CMDS = {'?', '!', '~', '\x18'}

app = Flask(__name__)
opts = None  # parsed command line
sim = None  # Simulator (simulator mode only)
hub = None  # WebSocketHub
COMMANDS = []  # recent commands, for the end-to-end test API


def log(msg):
    try:
        print(time.strftime('%H:%M:%S'), msg, flush=True)
    except (OSError, ValueError):
        pass  # stdout went away (e.g. the launching terminal closed); keep serving


def err(code, extra=None):
    """FluidNC acks a failed command with error:N followed by a verbose message."""
    lines = [] if extra is None else [extra]
    return lines + [f'error:{code}', f'[MSG:ERR: {ERRORS.get(code, "Error")}]']


def fmt3(values):
    return ','.join(f'{v:.3f}' for v in values)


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


class GCodeError(Exception):
    def __init__(self, code):
        super().__init__(ERRORS.get(code, 'Error'))
        self.code = code


# --------------------------------------------------------------------------
# WebSocket fan-out
# --------------------------------------------------------------------------

class WebSocketHub:
    """Owns the WebSocket clients. send_lines() may be called from any thread;
    output to each client keeps its order because it goes through one queue."""

    def __init__(self):
        self.loop = None
        self.clients = {}  # id -> (websocket, asyncio.Queue)
        self.next_id = 1

    async def handler(self, ws):
        cid = self.next_id
        self.next_id += 1
        queue = asyncio.Queue()
        self.clients[cid] = (ws, queue)
        if sim is not None:
            sim.client_connected(cid)
        log(f'WebSocket #{cid} connected')
        writer = asyncio.create_task(self._writer(ws, queue))
        queue.put_nowait(f'currentID:{cid}')
        queue.put_nowait(f'CURRENT_ID:{cid}')
        try:
            async for msg in ws:
                if isinstance(msg, str) and msg.startswith('PING:'):
                    queue.put_nowait('PING:60000:60000')
        except websockets.ConnectionClosed:
            pass
        finally:
            writer.cancel()
            self.clients.pop(cid, None)
            if sim is not None:
                sim.client_disconnected(cid)
            log(f'WebSocket #{cid} disconnected')

    @staticmethod
    async def _writer(ws, queue):
        try:
            while True:
                await ws.send(await queue.get())
        except (websockets.ConnectionClosed, asyncio.CancelledError):
            pass

    def send_lines(self, lines, client_id=None):
        if lines and self.loop is not None:
            self.loop.call_soon_threadsafe(self._enqueue, list(lines), client_id)

    def _enqueue(self, lines, client_id):
        targets = [self.clients[client_id]] if client_id in self.clients else list(self.clients.values())
        for _, queue in targets:
            for line in lines:
                queue.put_nowait((line + '\n').encode('utf-8', 'replace'))

    def close_all(self):
        if self.loop is not None:
            self.loop.call_soon_threadsafe(
                lambda: [asyncio.ensure_future(ws.close()) for ws, _ in list(self.clients.values())])


# --------------------------------------------------------------------------
# Machine simulation
# --------------------------------------------------------------------------

class Move:
    """A queued motion (or dwell/pause) segment. Targets are machine positions in mm."""
    __slots__ = ('kind', 'target', 'rate', 'line', 'time_left', 'probe', 'offset_axis', 'offset')

    def __init__(self, kind, target=None, rate=0.0, line=0, time_left=0.0, probe=None,
                 offset_axis=None, offset=None):
        self.kind = kind  # rapid | feed | jog | home | probe | dwell | pause
        self.target = target
        self.rate = rate  # mm/min
        self.line = line
        self.time_left = time_left
        self.probe = probe  # G38.2-G38.5 for probe moves (G38.6-9 are mapped onto these)
        self.offset_axis = offset_axis  # probe P word: on contact set this WCS axis to contact - offset
        self.offset = offset


class Job:
    def __init__(self, path, data):
        self.path = path
        self.size = max(len(data), 1)
        self.lines = []  # (byte offset after the line, text)
        pos = 0
        for raw in data.split(b'\n'):
            pos += len(raw) + 1
            self.lines.append((min(pos, len(data)), raw.decode('utf-8', 'replace').strip()))
        self.index = 0
        self.pos = 0
        self.done = False

    def percent(self):
        return 100.0 * self.pos / self.size


class Simulator:
    def __init__(self, machine, files_dir):
        self.machine = machine
        self.localfs = os.path.join(files_dir, machine.lower(), 'localfs')
        self.sd = os.path.join(files_dir, 'sd')
        self.lock = threading.RLock()
        self.cfg = self.load_config()
        self.tools = [['--', 0.0] for _ in range(MAX_TOOLS)]
        for n, name, offset in [(1, 'Reference endmill', 0.0), (2, '3mm drill', -12.5), (3, '90deg chamfer', 4.2)]:
            self.tools[n] = [name, offset]
        # Per-WebSocket-client automatic status reports: client id -> [interval ms, next report time].
        # FluidNC's WSChannel starts every client at 200 ms (WSChannel.cpp).
        self.reports = {}
        self.client = None  # WebSocket client whose command is being executed
        self.mpg_unlocked = 0
        self.probe_z = opts.probe_z
        self.rpm = opts.rpm
        self.pitch = 0.0
        self.wifi = self.default_wifi()
        self.power_on()

    # ---- configuration -------------------------------------------------

    def load_config(self):
        path = os.path.join(self.localfs, 'config.yaml')
        try:
            with open(path) as f:
                cfg = yaml.safe_load(f) or {}
            log(f'Loaded {os.path.relpath(path, HERE)}')
            return cfg
        except (OSError, yaml.YAMLError) as e:
            log(f'Cannot read {path}: {e}; using an empty configuration')
            return {}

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
            self.soft_reset()
            must_home = bool((self.cfg.get('start') or {}).get('must_home', False))
            self.state = 'Alarm' if must_home else 'Idle'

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

    def status_report(self):
        name = 'Hold:0' if self.state == 'Hold' else self.state
        parts = [name, 'MPos:' + fmt3(self.mpos)]
        if self.state in ('Run', 'Hold') and self.line_now:
            parts.append(f'Ln:{self.line_now}')
        spindle_on = self.modal['spindle'] != 'M5'
        speed = self.modal['S'] * self.spindle_ovr / 100 if spindle_on else 0
        parts.append(f'FS:{self.feed_now:.0f},{speed:.0f}')
        if self.has_synchro():
            parts.append(f'RPM:{self.rpm:.1f}')
            parts.append(f'P:{self.pitch:.3f}')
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
                  f'[MSG:INFO: HTTP started on port {opts.http_port}]']
        return lines

    # ---- command entry points ------------------------------------------

    def websocket_command(self, cmd, client=None):
        """Commands whose output goes to the WebSocket (G-code, most $ commands)."""
        with self.lock:
            if cmd in REALTIME_CMDS or (len(cmd) == 1 and ord(cmd) >= 0x80):
                return self.realtime(cmd)
            line = cmd.strip()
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
            if self.hold:
                self.hold = False
                self.state = 'Run' if self.busy() else 'Idle'
        elif c == '\x18':
            moving = self.state in ('Run', 'Jog', 'Home')
            alarm = self.state == 'Alarm'
            self.soft_reset()
            out = []
            if moving or alarm:
                self.state = 'Alarm'
                if moving:
                    out.append('ALARM:3')
            else:
                self.state = 'Idle'
            return out + [f"Grbl 3.9 [FluidNC {FW_VERSION} (simulator) '$' for help]"]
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
            if self.state == 'Alarm':
                self.state = 'Idle'
                return ['[MSG:INFO: Caution: Unlocked]', 'ok']
            return ['ok']
        if key == 'H' or re.fullmatch(r'H[XYZ]', key):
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
                if only_axis:
                    return ['ok']
            elif only_axis or cycle > 0:
                cycles.setdefault(max(cycle, 1), []).append((i, mpos))
        if not cycles:
            self.state = 'Alarm'
            return ['[MSG:ERR: No homing cycles defined]', 'ok']
        pos = list(self.mpos)
        for cycle in sorted(cycles):
            axes = cycles[cycle]
            for i, mpos in axes:
                pos[i] = mpos
            rate = min(self.max_rate(i) for i, _ in axes)
            self.queue.append(Move('home', list(pos), rate))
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
            elif code not in (6, 56):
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
            self.feed_job(out)
            self.advance(dt, out)
            now = time.monotonic()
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
        hub.send_lines(out)
        for cid in due:
            hub.send_lines([status], cid)
        for cid in modes:
            hub.send_lines([gc], cid)


    def feed_job(self, out):
        job = self.job
        if job is None or self.hold or self.state == 'Alarm':
            return
        while not job.done and len(self.queue) < 4:
            if job.index >= len(job.lines):
                job.done = True
                break
            job.pos, text = job.lines[job.index]
            job.index += 1
            try:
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
            if mv.kind == 'dwell':
                used = min(remaining, mv.time_left)
                mv.time_left -= used
                remaining -= used
                self.feed_now = 0.0
                if mv.time_left <= 1e-9:
                    self.current = None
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
            if mv.kind == 'probe' and self.probe_contact(mv, start_z, new_pos, out):
                continue
            self.mpos = new_pos
            if arrived:
                self.current = None
                if mv.kind == 'probe':
                    self.probe_missed(mv, out)
                elif mv.kind == 'home' and not any(m.kind == 'home' for m in self.queue):
                    out.append('[MSG:INFO: Homed]')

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
        self.mpos = new_pos
        self.prb, self.prb_ok = list(new_pos), 1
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
            self.wcs[self.modal['wcs']][mv.offset_axis] = new_pos[mv.offset_axis] - mv.offset
            out.append('[MSG:INFO: Probe offset applied:]')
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
                    f'# webcommunication: Sync: {opts.ws_port}:localhost # hostname:fluidnc '
                    f'# meta:machine={self.machine} # axis:3')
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
        hub.close_all()


WORD_RE = re.compile(r'([A-Z])([-+]?(?:\d+\.?\d*|\.\d+))')


def parse_words(text):
    s = re.sub(r'\s+', '', text.upper())
    words, pos = [], 0
    for m in WORD_RE.finditer(s):
        if m.start() != pos:
            raise GCodeError(2 if s[pos].isalpha() else 1)
        words.append((m.group(1), m.group(2)))
        pos = m.end()
    if pos != len(s):
        raise GCodeError(2 if s[pos].isalpha() else 1)
    return words


def gcode_name(num):
    f = float(num)
    return f'G{int(f)}' if f == int(f) else f'G{f:g}'


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

@app.after_request
def add_headers(response):
    # The Electron app loads from file://, so every request is cross-origin.
    response.headers['Access-Control-Allow-Origin'] = '*'
    response.headers['Access-Control-Allow-Headers'] = '*'
    response.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    response.headers['Cache-Control'] = 'no-cache'
    return response


@app.route('/', methods=['GET'])
def index():
    path = os.path.join(HERE, 'dist', 'index.html')
    if not os.path.isfile(path):
        return 'dist/index.html not found. Build the UI first, e.g. "gulp package --lang en".', 404
    with open(path, encoding='utf-8') as f:
        html = f.read()
    # Lets the UI connect back to this server without asking for the server URL.
    inject = '<script>window.serverUrl = window.serverUrl || location.origin;</script>'
    html = re.sub(r'(<head[^>]*>)', r'\1' + inject.replace('\\', '\\\\'), html, count=1, flags=re.I)
    return Response(html, mimetype='text/html')


@app.route('/command', methods=['GET', 'POST'])
def do_command():
    plain = request.args.get('plain')
    cmd = request.args.get('commandText', request.args.get('cmd'))
    if opts.proxy:
        if plain == '[ESP800]':
            return proxy_esp800()
        return do_proxy()
    if plain is not None:
        log_command(plain)
        return Response(sim.sync_command(plain), mimetype='text/plain')
    if cmd is None:
        return 'Invalid command', 500
    log_command(cmd)
    upper = cmd.upper()
    if upper.startswith('[ESP') or upper.startswith('$/'):
        return Response(sim.sync_command(cmd), mimetype='text/plain')
    page_id = request.args.get('PAGEID', '')
    client = int(page_id) if page_id.isdigit() else None
    lines = sim.websocket_command(cmd, client)
    hub.send_lines(lines, client)
    return ''


# ---- test API (--test-api): lets end-to-end tests read and drive the simulated machine ----

def test_api(f):
    def wrapper(*args, **kwargs):
        if not opts.test_api or opts.proxy:
            return 'Not found', 404
        with sim.lock:
            return f(*args, **kwargs)
    wrapper.__name__ = f.__name__
    return wrapper


@app.route('/__sim/state', methods=['GET'])
@test_api
def sim_state():
    wco = sim.wco()
    return json.dumps({
        'state': sim.state, 'mpos': sim.mpos, 'wpos': [sim.mpos[i] - wco[i] for i in range(3)],
        'wco': wco, 'wcs': sim.wcs, 'g92': sim.g92, 'tlo': sim.tlo, 'modal': sim.modal,
        'tool': sim.tool, 'mpg_unlocked': sim.mpg_unlocked, 'prb': sim.prb, 'prb_ok': sim.prb_ok,
        'overrides': [sim.feed_ovr, sim.rapid_ovr, sim.spindle_ovr], 'hold': sim.hold,
        'job': None if sim.job is None else {'path': sim.job.path, 'percent': sim.job.percent()},
        'busy': sim.busy(), 'clients': len(hub.clients),
    })


@app.route('/__sim/commands', methods=['GET', 'DELETE'])
@test_api
def sim_commands():
    """The commands the UI sent (status polls excluded). DELETE clears the list."""
    if request.method == 'DELETE':
        COMMANDS.clear()
        return 'ok'
    return json.dumps(COMMANDS)


@app.route('/__sim/alarm', methods=['POST'])
@test_api
def sim_alarm():
    """Raise an alarm as if a limit switch or E-stop tripped (default ALARM:1 hard limit)."""
    code = int(request.args.get('code', 1))
    sim.queue.clear()
    sim.current = None
    sim.job = None
    sim.feed_now = 0.0
    sim.state = 'Alarm'
    hub.send_lines([f'ALARM:{code}'])
    return 'ok'


@app.route('/__sim/set', methods=['POST'])
@test_api
def sim_set():
    """Change simulation parameters: speed, probe_z, mpos=x,y,z."""
    if 'speed' in request.args:
        opts.speed = float(request.args['speed'])
    if 'probe_z' in request.args:
        sim.probe_z = float(request.args['probe_z'])
    if 'mpos' in request.args:
        sim.mpos = [float(v) for v in request.args['mpos'].split(',')]
    return 'ok'


def log_command(cmd):
    if cmd != '?':
        COMMANDS.append(cmd)
        del COMMANDS[:-500]
        log('CMD ' + (cmd if cmd.isprintable() else repr(cmd)))


@app.route('/files', methods=['GET', 'POST'])
def do_files():
    return do_proxy() if opts.proxy else handle_files(sim.localfs)


@app.route('/upload', methods=['GET', 'POST'])
def do_upload():
    return do_proxy() if opts.proxy else handle_files(sim.sd)


@app.route('/login', methods=['GET', 'POST'])
def do_login():
    if opts.proxy:
        return do_proxy()
    return json.dumps({'status': 'ok', 'authentication_lvl': 'admin'})


@app.route('/<path:filename>', methods=['GET'])
def do_get_file(filename):
    if opts.proxy:
        return do_proxy()
    if filename == 'favicon.ico':
        return send_from_directory(HERE, 'favicon.ico')
    if filename.upper().startswith('SD/'):
        return send_from_directory(sim.sd, filename[3:])
    return send_from_directory(sim.localfs, filename)


def safe_join(root, *parts):
    path = os.path.realpath(os.path.join(root, *[p.strip('/') for p in parts if p]))
    if path != os.path.realpath(root) and not path.startswith(os.path.realpath(root) + os.sep):
        raise ValueError('path outside of the file system root')
    return path


def handle_files(root):
    action = request.args.get('action', 'list')
    filename = request.args.get('filename', '')
    path = request.values.get('path', '/') or '/'
    status = 'Ok'
    try:
        if request.method == 'POST':
            for f in request.files.getlist('myfile[]'):
                name = os.path.basename(f.filename or '')
                if name:
                    f.save(safe_join(root, path, name))
                    log(f'Uploaded {path.rstrip("/")}/{name}')
        elif action in ('delete', 'deletedir', 'createdir', 'rename') and filename:
            target = safe_join(root, path, filename)
            if action == 'delete':
                os.remove(target)
            elif action == 'deletedir':
                shutil.rmtree(target)
            elif action == 'createdir':
                os.makedirs(target, exist_ok=True)
            else:
                os.rename(target, safe_join(root, path, request.args.get('newname', '')))
    except (OSError, ValueError) as e:
        status = f'Cannot {action} {filename}: {e}'
    if request.args.get('dontlist') is not None:
        return ''
    return files_list(root, path, status)


def files_list(root, path, status):
    directory = safe_join(root, path)
    files = []
    used = 0
    if os.path.isdir(directory):
        for name in sorted(os.listdir(directory)):
            full = os.path.join(directory, name)
            size = os.path.getsize(full) if os.path.isfile(full) else -1
            used += max(size, 0)
            files.append({'name': name, 'shortname': name, 'size': size, 'datetime': ''})
    total = 4 * 1024 * 1024
    return json.dumps({'files': files, 'path': path.rstrip('/'), 'total': format_bytes(total),
                       'used': format_bytes(used), 'occupation': int(100 * used / total), 'status': status})


def format_bytes(n):
    for unit in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or unit == 'GB':
            return f'{n} B' if unit == 'B' else f'{round(n, 2)} {unit}'
        n /= 1024


# --------------------------------------------------------------------------
# Proxy mode
# --------------------------------------------------------------------------

HOP_HEADERS = {'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length',
               'access-control-allow-origin'}


def do_proxy():
    import requests
    url = f'http://{opts.fluidnc}/{request.full_path.lstrip("/").rstrip("?")}'
    try:
        upstream = requests.request(request.method, url,
                                    headers={k: v for k, v in request.headers if k.lower() != 'host'},
                                    data=request.get_data(), cookies=request.cookies, timeout=30)
    except requests.exceptions.RequestException as e:
        return json.dumps({'error': str(e)}), 502
    headers = [(k, v) for k, v in upstream.headers.items() if k.lower() not in HOP_HEADERS]
    return Response(upstream.content, upstream.status_code, headers)


def proxy_esp800():
    """Forward [ESP800] but point the UI's WebSocket at our relay."""
    response = do_proxy()
    if response.status_code != 200:
        return response
    text = response.get_data(as_text=True)
    m = re.search(r'webcommunication:\s*\w+:\s*(\d+)', text)
    if m:
        opts.fluidnc_ws_port = int(m.group(1))
    text = re.sub(r'webcommunication:\s*\w+:[^#]*', f'webcommunication: Sync: {opts.ws_port}:localhost ', text)
    return Response(text, mimetype='text/plain')


async def relay_websocket(client):
    """Relays a UI WebSocket to the controller's WebSocket."""
    host = opts.fluidnc.split(':')[0]
    url = f'ws://{host}:{opts.fluidnc_ws_port}'
    try:
        async with websockets.connect(url, subprotocols=['arduino']) as upstream:
            async def pump(src, dst):
                async for msg in src:
                    await dst.send(msg)

            await asyncio.gather(pump(client, upstream), pump(upstream, client))
    except (OSError, websockets.WebSocketException) as e:
        log(f'WebSocket relay to {url} ended: {e}')


def resolve_host(name):
    host, _, port = name.partition(':')
    if not re.fullmatch(r'[\d.]+', host):
        candidates = [host] if '.' in host else [host + '.local', host]
        for candidate in candidates:
            try:
                host = socket.gethostbyname(candidate)
                break
            except OSError:
                continue
        else:
            sys.exit(f'Error: cannot resolve "{name}". Specify the FluidNC IP address instead.')
    return host + (':' + port if port else '')


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def parse_args():
    p = argparse.ArgumentParser(description='FluidNC simulator / proxy for TouchNC development.')
    p.add_argument('fluidnc', nargs='?', help='FluidNC IP or hostname: enables proxy mode instead of the simulator')
    p.add_argument('legacy_machine', nargs='?', metavar='MACHINE', help=argparse.SUPPRESS)
    p.add_argument('--machine', type=str.upper, choices=['MILL', 'LATHE'], help='machine type (default MILL)')
    p.add_argument('--host', default='localhost', help='interface to listen on (default localhost)')
    p.add_argument('--http-port', type=int, default=8080)
    p.add_argument('--ws-port', type=int, default=8081)
    p.add_argument('--files', default=os.path.join(HERE, 'test_files'), help='simulated file systems')
    p.add_argument('--probe-z', type=float, default=-30.0, help='machine Z of the simulated probe surface')
    p.add_argument('--rpm', type=float, default=300.0, help='simulated lathe spindle RPM (configs with synchro)')
    p.add_argument('--speed', type=float, default=1.0, help='simulated time multiplier (e.g. 5 = motion 5x faster)')
    p.add_argument('--test-api', action='store_true',
                   help='enable the /__sim/* endpoints used by the end-to-end tests')
    p.add_argument('-v', '--verbose', action='store_true', help='log every HTTP request')
    args = p.parse_args()
    args.machine = (args.machine or args.legacy_machine or 'MILL').upper()
    args.proxy = args.fluidnc is not None
    args.fluidnc_ws_port = 81
    return args


async def serve_websockets():
    hub.loop = asyncio.get_running_loop()
    handler = relay_websocket if opts.proxy else hub.handler
    async with websockets.serve(handler, opts.host, opts.ws_port, subprotocols=['arduino']):
        log(f'WebSocket server on ws://{opts.host}:{opts.ws_port}')
        if opts.proxy:
            await asyncio.Future()
        last = time.monotonic()
        while True:
            await asyncio.sleep(TICK_S)
            now = time.monotonic()
            sim.tick((now - last) * opts.speed)
            last = now


def main():
    global opts, sim, hub
    opts = parse_args()
    if not opts.verbose:
        logging.getLogger('werkzeug').setLevel(logging.WARNING)
    hub = WebSocketHub()
    if opts.proxy:
        opts.fluidnc = resolve_host(opts.fluidnc)
        log(f'Proxy mode: forwarding to FluidNC at {opts.fluidnc}')
    else:
        sim = Simulator(opts.machine, opts.files)
        log(f'Simulating a FluidNC {opts.machine} (state {sim.state})')
    threading.Thread(target=lambda: app.run(host=opts.host, port=opts.http_port, threaded=True,
                                            use_reloader=False), daemon=True).start()
    log(f'Open http://{opts.host}:{opts.http_port} or run: gulp run --url http://{opts.host}:{opts.http_port}')
    try:
        asyncio.run(serve_websockets())
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
