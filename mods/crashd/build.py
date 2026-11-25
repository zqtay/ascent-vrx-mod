"""Builds the crash collector crashd (installed on the VRX under that name) and crashd.debug
(for crash reports) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/crashd/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
crashd is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

build(HERE, "crashd", ["crashd.c"])
