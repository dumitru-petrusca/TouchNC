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

  Control panel: http://localhost:8080/__sim/ (--panel opens it, --no-panel turns it off):
  E-Stop, fault, door, buttons, limit switches, probe/toolsetter, MPG handwheels,
  dropped clients, reply latency, reboot and lost position, plus a live readout.

Proxy mode - forward to a real controller:
    python fluidnc-web-sim.py <FluidNC IP or hostname> [MILL|LATHE]

  Serves dist/index.html locally and forwards HTTP and WebSocket traffic to
  the controller, so you can test UI builds without uploading index.html.gz.

Then open http://localhost:8080 in a browser, or run the Electron app with:
    gulp run --url http://localhost:8080

Install dependencies with:  pip install -r requirements.txt

The code lives in the sim/ package (machine model, servers, proxy); this script is only the entry point.
Unit tests:  .venv/bin/python -m unittest discover -s tests -t .   (or: npm run test:sim)
"""

import os
import sys

# Lets the script run from any working directory.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sim.main import main  # noqa: E402

if __name__ == '__main__':
    main()
