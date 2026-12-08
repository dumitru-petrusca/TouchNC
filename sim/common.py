"""Paths and logging shared by the simulator modules."""

import os
import time

# The repository root: dist/index.html, favicon.ico and test_files/ live there.
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def log(msg):
    try:
        print(time.strftime('%H:%M:%S'), msg, flush=True)
    except (OSError, ValueError):
        pass  # stdout went away (e.g. the launching terminal closed); keep serving
