"""Builds the webcam streamer mods_uvc_stream (installed on the VRX as uvc_stream) and
mods_uvc_stream.debug (for crash reports) with Zig's C compiler. The two scripts in this folder
(mods_uvc_gadget.sh, mods_uvc_start.sh) need no build.

Usage (any shell, from anywhere):  python mods/uvc/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
mods_uvc_stream is what the web app bundles (webapp/scripts/gen-payload.mjs); see ../build_common.py.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from build_common import build  # noqa: E402

build(HERE, "mods_uvc_stream", ["uvc_stream.c"])
