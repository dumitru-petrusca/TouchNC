"""The simulator's servers: Flask HTTP routes, the WebSocket hub, the /__sim/* test API used by the
end-to-end tests, and the loop that advances the simulated machine.

Everything the routes need lives in one Context object passed to create_app(), instead of module globals."""

import asyncio
import json
import os
import re
import shutil
import time

import websockets
from flask import Flask, Response, request, send_from_directory

from . import proxy
from .common import ROOT, log

TICK_S = 0.02  # simulation step (seconds of real time)


class Context:
    """State shared by the HTTP routes and the WebSocket server.

    opts      parsed command line (see main.parse_args); the test API may change opts.speed
    sim       the Simulator, or None in proxy mode
    hub       the WebSocketHub
    commands  recent commands the UI sent (status polls excluded), for the test API
    """

    def __init__(self, opts, sim=None, hub=None):
        self.opts = opts
        self.sim = sim
        self.hub = hub if hub is not None else WebSocketHub(sim)
        self.commands = []

    def log_command(self, cmd):
        if cmd != '?':
            self.commands.append(cmd)
            del self.commands[:-500]
            log('CMD ' + (cmd if cmd.isprintable() else repr(cmd)))


# --------------------------------------------------------------------------
# WebSocket fan-out
# --------------------------------------------------------------------------

class WebSocketHub:
    """Owns the WebSocket clients. send_lines() may be called from any thread;
    output to each client keeps its order because it goes through one queue."""

    def __init__(self, sim=None):
        self.sim = sim  # told about clients connecting and leaving (None in proxy mode)
        self.loop = None
        self.clients = {}  # id -> (websocket, asyncio.Queue)
        self.next_id = 1

    async def handler(self, ws):
        cid = self.next_id
        self.next_id += 1
        queue = asyncio.Queue()
        self.clients[cid] = (ws, queue)
        if self.sim is not None:
            self.sim.client_connected(cid)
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
            if self.sim is not None:
                self.sim.client_disconnected(cid)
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
# HTTP
# --------------------------------------------------------------------------

def create_app(ctx):
    """The Flask app serving the UI, /command, the file systems and (with --test-api) /__sim/*."""
    app = Flask(__name__)
    opts = ctx.opts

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
        path = os.path.join(ROOT, 'dist', 'index.html')
        if not os.path.isfile(path):
            return 'dist/index.html not found. Build the UI first, e.g. "gulp package".', 404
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
                return proxy.forward_esp800(opts)
            return proxy.forward(opts)
        sim = ctx.sim
        if plain is not None:
            ctx.log_command(plain)
            return Response(sim.sync_command(plain), mimetype='text/plain')
        if cmd is None:
            return 'Invalid command', 500
        ctx.log_command(cmd)
        upper = cmd.upper()
        if upper.startswith('[ESP') or upper.startswith('$/'):
            return Response(sim.sync_command(cmd), mimetype='text/plain')
        page_id = request.args.get('PAGEID', '')
        client = int(page_id) if page_id.isdigit() else None
        lines = sim.websocket_command(cmd, client)
        ctx.hub.send_lines(lines, client)
        return ''

    # ---- test API (--test-api): lets end-to-end tests read and drive the simulated machine ----

    def test_api(f):
        def wrapper(*args, **kwargs):
            if not opts.test_api or opts.proxy:
                return 'Not found', 404
            with ctx.sim.lock:
                return f(ctx.sim, *args, **kwargs)

        wrapper.__name__ = f.__name__
        return wrapper

    @app.route('/__sim/state', methods=['GET'])
    @test_api
    def sim_state(sim):
        wco = sim.wco()
        return json.dumps({
            'state': sim.state, 'mpos': sim.mpos, 'wpos': [sim.mpos[i] - wco[i] for i in range(3)],
            'wco': wco, 'wcs': sim.wcs, 'g92': sim.g92, 'tlo': sim.tlo, 'modal': sim.modal,
            'tool': sim.tool, 'mpg_unlocked': sim.mpg_unlocked, 'prb': sim.prb, 'prb_ok': sim.prb_ok,
            'overrides': [sim.feed_ovr, sim.rapid_ovr, sim.spindle_ovr], 'hold': sim.hold,
            'job': None if sim.job is None else {'path': sim.job.path, 'percent': sim.job.percent()},
            'busy': sim.busy(), 'clients': len(ctx.hub.clients),
        })

    @app.route('/__sim/commands', methods=['GET', 'DELETE'])
    @test_api
    def sim_commands(sim):
        """The commands the UI sent (status polls excluded). DELETE clears the list."""
        if request.method == 'DELETE':
            ctx.commands.clear()
            return 'ok'
        return json.dumps(ctx.commands)

    @app.route('/__sim/alarm', methods=['POST'])
    @test_api
    def sim_alarm(sim):
        """Raise an alarm as if a limit switch or E-stop tripped (default ALARM:1 hard limit)."""
        code = int(request.args.get('code', 1))
        sim.queue.clear()
        sim.current = None
        sim.job = None
        sim.feed_now = 0.0
        sim.state = 'Alarm'
        ctx.hub.send_lines([f'ALARM:{code}'])
        return 'ok'

    @app.route('/__sim/set', methods=['POST'])
    @test_api
    def sim_set(sim):
        """Change simulation parameters: speed, probe_z, mpos=x,y,z."""
        if 'speed' in request.args:
            opts.speed = float(request.args['speed'])
        if 'probe_z' in request.args:
            sim.probe_z = float(request.args['probe_z'])
        if 'mpos' in request.args:
            sim.mpos = [float(v) for v in request.args['mpos'].split(',')]
        return 'ok'

    # ---- file systems ----

    @app.route('/files', methods=['GET', 'POST'])
    def do_files():
        return proxy.forward(opts) if opts.proxy else handle_files(ctx.sim.localfs)

    @app.route('/upload', methods=['GET', 'POST'])
    def do_upload():
        return proxy.forward(opts) if opts.proxy else handle_files(ctx.sim.sd)

    @app.route('/login', methods=['GET', 'POST'])
    def do_login():
        if opts.proxy:
            return proxy.forward(opts)
        return json.dumps({'status': 'ok', 'authentication_lvl': 'admin'})

    @app.route('/occt/<path:filename>', methods=['GET'])
    def do_get_occt(filename):
        """Serves local OpenCascade WASM assets for both simulator and proxy modes ([C4], [D9])."""
        occt_dir = os.path.join(ROOT, 'dist', 'occt')
        if not os.path.isdir(occt_dir):
            return 'dist/occt not found. Build the UI first, e.g. "gulp package".', 404
        mimetype = 'application/wasm' if filename.endswith('.wasm') else (
            'application/javascript' if filename.endswith('.js') else None)
        return send_from_directory(occt_dir, filename, mimetype=mimetype)

    @app.route('/<path:filename>', methods=['GET'])
    def do_get_file(filename):
        if opts.proxy:
            return proxy.forward(opts)
        if filename == 'favicon.ico':
            return send_from_directory(ROOT, 'favicon.ico')
        if filename.upper().startswith('SD/'):
            return send_from_directory(ctx.sim.sd, filename[3:])
        return send_from_directory(ctx.sim.localfs, filename)

    return app


def safe_join(root, *parts):
    path = os.path.realpath(os.path.join(root, *[p.strip('/') for p in parts if p]))
    if path != os.path.realpath(root) and not path.startswith(os.path.realpath(root) + os.sep):
        raise ValueError('path outside of the file system root')
    return path


def handle_files(root):
    """ESP3D-style file manager requests (/files and /upload): list, upload, delete, mkdir, rename."""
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
# WebSocket server and simulation loop
# --------------------------------------------------------------------------

async def serve_websockets(ctx):
    """Runs the WebSocket server; in simulator mode also advances the machine every TICK_S."""
    opts = ctx.opts
    ctx.hub.loop = asyncio.get_running_loop()
    handler = proxy.relay_websocket(opts) if opts.proxy else ctx.hub.handler
    async with websockets.serve(handler, opts.host, opts.ws_port, subprotocols=['arduino']):
        log(f'WebSocket server on ws://{opts.host}:{opts.ws_port}')
        if opts.proxy:
            await asyncio.Future()
        last = time.monotonic()
        while True:
            await asyncio.sleep(TICK_S)
            now = time.monotonic()
            ctx.sim.tick((now - last) * opts.speed)
            last = now
