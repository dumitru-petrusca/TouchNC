"""Proxy mode: serve the local dist/index.html but forward HTTP and WebSocket traffic to a real
FluidNC controller, so UI builds can be tested without uploading index.html.gz.

opts.fluidnc is the controller's host[:port]; opts.fluidnc_ws_port its WebSocket port (learnt from
[ESP800]); opts.ws_port the local WebSocket relay port."""

import asyncio
import json
import re
import socket
import sys

import websockets
from flask import Response, request

from .common import log

HOP_HEADERS = {'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length',
               'access-control-allow-origin'}


def forward(opts):
    """Forwards the current Flask request to the controller and returns its response."""
    import requests  # only needed in proxy mode
    url = f'http://{opts.fluidnc}/{request.full_path.lstrip("/").rstrip("?")}'
    try:
        upstream = requests.request(request.method, url,
                                    headers={k: v for k, v in request.headers if k.lower() != 'host'},
                                    data=request.get_data(), cookies=request.cookies, timeout=30)
    except requests.exceptions.RequestException as e:
        return json.dumps({'error': str(e)}), 502
    headers = [(k, v) for k, v in upstream.headers.items() if k.lower() not in HOP_HEADERS]
    return Response(upstream.content, upstream.status_code, headers)


def forward_esp800(opts):
    """Forward [ESP800] but point the UI's WebSocket at our relay."""
    response = forward(opts)
    if isinstance(response, tuple) or response.status_code != 200:
        return response
    text = response.get_data(as_text=True)
    m = re.search(r'webcommunication:\s*\w+:\s*(\d+)', text)
    if m:
        opts.fluidnc_ws_port = int(m.group(1))
    text = rewrite_esp800(text, opts.ws_port)
    return Response(text, mimetype='text/plain')


def rewrite_esp800(text, ws_port):
    """Replaces the controller's WebSocket address in an [ESP800] reply with localhost:ws_port and drops
    any `simulator` key, so a real controller behind the proxy is never taken for the simulator ([C4])."""
    text = re.sub(r'\s*#\s*simulator\s*:[^#]*', '', text)
    return re.sub(r'webcommunication:\s*\w+:[^#]*', f'webcommunication: Sync: {ws_port}:localhost ', text)


def relay_websocket(opts):
    """A WebSocket handler that relays a UI WebSocket to the controller's WebSocket."""

    async def relay(client):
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

    return relay


def resolve_host(name):
    """Resolves a controller host name (trying <name>.local for bare names) to an IP, keeping any :port."""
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
