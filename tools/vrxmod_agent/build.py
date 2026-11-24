"""Builds vrxmod_agent for the VRX (AArch64 Linux, glibc 2.25) with Zig's C compiler.

Usage (any shell, from anywhere):  python tools/vrxmod_agent/build.py
Needs the ziglang package in the Python that runs this script (pip install ziglang).
The result, tools/vrxmod_agent/vrxmod_agent, is what the web app bundles (webapp/scripts/gen-payload.mjs).
"""
import glob
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sources = sorted(glob.glob(os.path.join(HERE, "*.c")))
cmd = [sys.executable, "-m", "ziglang", "cc",
       "-target", "aarch64-linux-gnu.2.25",  # the VRX's glibc is 2.25
       "-std=gnu11", "-O2", "-Wall", "-Wextra",
       "-s",  # strip symbols: smaller upload
       "-o", os.path.join(HERE, "vrxmod_agent")] + sources
print("building vrxmod_agent from", ", ".join(os.path.basename(s) for s in sources))
r = subprocess.run(cmd)
if r.returncode == 0:
    print("ok:", os.path.getsize(os.path.join(HERE, "vrxmod_agent")), "bytes")
sys.exit(r.returncode)
