"""Builds the crash collector mods_crashd (installed on the VRX as crashd) and mods_crashd.debug
(for crash reports) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/crashd/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
mods_crashd is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

build(HERE, "mods_crashd", ["crashd.c"])
