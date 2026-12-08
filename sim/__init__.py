"""FluidNC web simulator for TouchNC development (see fluidnc-web-sim.py at the repository root).

Modules:
    common   repository paths and logging
    gcode    G-code words, error codes and error replies
    machine  the simulated controller (Simulator): modal state, motion, probing, homing, jobs,
             $ and [ESP] commands. No network code, so unit tests drive it directly.
    server   Flask HTTP routes, the WebSocket hub, the /__sim/* test API and the simulation loop
    proxy    proxy mode: forward HTTP and WebSocket traffic to a real controller
    main     command line parsing and startup
"""
