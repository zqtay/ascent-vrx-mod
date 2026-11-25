"""Builds the mod's video encoder library (mods_h264.so) and its debug tool (mods_h264dump) for the VRX
(AArch64 Linux, glibc 2.25) with Zig's C compiler.

Usage (any shell, from anywhere):  python mods/h264/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
mods_h264.so is what the web app installs as /usrdata/fpv/mods/h264.so (webapp/scripts/gen-payload.mjs).
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CC = [sys.executable, "-m", "ziglang", "cc", "-target", "aarch64-linux-gnu.2.25", "-O2", "-Wall"]
TARGETS = [
    # (output, extra flags, sources, libraries)
    ("mods_h264.so", ["-shared", "-fPIC"], ["h264.c"], ["-lpthread", "-ldl"]),
    ("mods_h264dump", [], ["h264dump.c"], []),
]
for out, flags, srcs, libs in TARGETS:
    cmd = CC + flags + ["-o", os.path.join(HERE, out)] + [os.path.join(HERE, s) for s in srcs] + libs
    print("building", out)
    if subprocess.run(cmd).returncode:
        sys.exit("build of %s failed" % out)
    print("  ok:", os.path.getsize(os.path.join(HERE, out)), "bytes")
