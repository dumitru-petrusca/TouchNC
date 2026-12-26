"""Command line parsing and startup. fluidnc-web-sim.py at the repository root calls main()."""

import argparse
import asyncio
import logging
import os
import threading
import webbrowser

from . import proxy
from .common import ROOT, log
from .machine import Simulator
from .server import Context, WebSocketHub, create_app, serve_websockets


def parse_args(argv=None):
    p = argparse.ArgumentParser(prog='fluidnc-web-sim.py',
                                description='FluidNC simulator / proxy for TouchNC development.')
    p.add_argument('fluidnc', nargs='?', help='FluidNC IP or hostname: enables proxy mode instead of the simulator')
    p.add_argument('legacy_machine', nargs='?', metavar='MACHINE', help=argparse.SUPPRESS)
    p.add_argument('--machine', type=str.upper, choices=['MILL', 'LATHE'], help='machine type (default MILL)')
    p.add_argument('--host', default='localhost', help='interface to listen on (default localhost)')
    p.add_argument('--http-port', type=int, default=8080)
    p.add_argument('--ws-port', type=int, default=8081)
    p.add_argument('--files', default=os.path.join(ROOT, 'test_files'), help='simulated file systems')
    p.add_argument('--probe-z', type=float, default=-30.0, help='machine Z of the simulated probe surface')
    p.add_argument('--rpm', type=float, default=300.0, help='simulated lathe spindle RPM (configs with synchro)')
    p.add_argument('--speed', type=float, default=1.0, help='simulated time multiplier (e.g. 5 = motion 5x faster)')
    p.add_argument('--test-api', action='store_true',
                   help='enable the /__sim/* endpoints used by the end-to-end tests')
    p.add_argument('--panel', action='store_true',
                   help='open the simulator control panel (/__sim/) in the default browser')
    p.add_argument('--no-panel', dest='panel_enabled', action='store_false',
                   help='do not serve the simulator control panel (/__sim/ and /__sim/api/*)')
    p.add_argument('-v', '--verbose', action='store_true', help='log every HTTP request')
    args = p.parse_args(argv)
    args.machine = (args.machine or args.legacy_machine or 'MILL').upper()
    args.proxy = args.fluidnc is not None
    args.fluidnc_ws_port = 81
    return args


def create_context(opts):
    """Builds the hub and, in simulator mode, the Simulator wired to it."""
    hub = WebSocketHub()
    sim = None
    if not opts.proxy:
        sim = Simulator(opts.machine, opts.files, probe_z=opts.probe_z, rpm=opts.rpm,
                        http_port=opts.http_port, ws_port=opts.ws_port,
                        send=hub.send_lines, on_restart=hub.close_all)
        hub.sim = sim
    return Context(opts, sim, hub)


def main(argv=None):
    opts = parse_args(argv)
    if not opts.verbose:
        logging.getLogger('werkzeug').setLevel(logging.WARNING)
    if opts.proxy:
        opts.fluidnc = proxy.resolve_host(opts.fluidnc)
        log(f'Proxy mode: forwarding to FluidNC at {opts.fluidnc}')
    ctx = create_context(opts)
    if ctx.sim is not None:
        log(f'Simulating a FluidNC {opts.machine} (state {ctx.sim.state})')
    app = create_app(ctx)
    threading.Thread(target=lambda: app.run(host=opts.host, port=opts.http_port, threaded=True,
                                            use_reloader=False), daemon=True).start()
    log(f'Open http://{opts.host}:{opts.http_port} or run: gulp run --url http://{opts.host}:{opts.http_port}')
    if ctx.sim is not None and opts.panel_enabled:
        panel_url = f'http://{opts.host}:{opts.http_port}/__sim/'
        log(f'Control panel: {panel_url}')
        if opts.panel:
            threading.Timer(0.5, lambda: webbrowser.open(panel_url)).start()
    try:
        asyncio.run(serve_websockets(ctx))
    except KeyboardInterrupt:
        pass
