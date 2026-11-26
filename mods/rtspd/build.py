"""Builds rtspd (the RTSP server) as rtspd (installed on the VRX) and rtspd.debug (for crash
reports) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/rtspd/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
rtspd is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
Sources: every .c file in this folder, plus the shared files it uses from ../common.
"""
import glob
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

COMMON = ['config', 'util', 'codec', 'log', 'net', 'ring']
sources = sorted(os.path.basename(p) for p in glob.glob(os.path.join(HERE, "*.c")))
sources += ["../common/%s.c" % c for c in COMMON]
build(HERE, "rtspd", sources, cflags=("-std=gnu11", "-O2", "-Wall", "-Wextra", "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections"))
