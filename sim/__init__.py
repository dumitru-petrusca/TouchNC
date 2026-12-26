"""FluidNC web simulator for TouchNC development (see fluidnc-web-sim.py at the repository root).

Modules:
    common   repository paths and logging
    gcode    G-code words, error codes and error replies
    machine  the simulated controller (Simulator): modal state, motion, probing, homing, jobs,
             $ and [ESP] commands. No network code, so unit tests drive it directly.
    inputs   the machine's physical inputs (pins, limit switches, probe, MPGs) driven by the panel
    server   Flask HTTP routes, the WebSocket hub, the /__sim/* test API and control panel, and the
             simulation loop
    panel/   the control panel page served at /__sim/ (static HTML/CSS/JS)
    proxy    proxy mode: forward HTTP and WebSocket traffic to a real controller
    main     command line parsing and startup
"""
