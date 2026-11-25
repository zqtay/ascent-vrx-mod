"""Builds mods_agent (installed on the VRX) and mods_agent.debug (for crash reports) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/agent/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
mods_agent is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
"""
import glob
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

sources = sorted(os.path.basename(p) for p in glob.glob(os.path.join(HERE, "*.c")))
build(HERE, "mods_agent", sources, cflags=("-std=gnu11", "-O2", "-Wall", "-Wextra"))
