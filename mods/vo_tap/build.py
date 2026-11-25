"""Builds the frame tap mods_vo_tap.so (installed on the VRX as vo_tap.so) and mods_vo_tap.so.debug
(for crash reports) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/vo_tap/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
mods_vo_tap.so is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

build(HERE, "mods_vo_tap.so", ["vo_tap.c"], flags=("-shared", "-fPIC"), libs=("-lpthread", "-ldl"))
