"""Builds all of the mod's VRX programs (each as <name> and <name>.debug, see build_common.py).

Usage (any shell, from anywhere):  python mods/build_all.py
Then rebuild the web app (npm run build in webapp/), which bundles the new builds.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
for folder in ("statusd", "rtspd", "remoted", "vo_tap", "uvc", "dhcpd", "crashd"):
    if subprocess.run([sys.executable, os.path.join(HERE, folder, "build.py")]).returncode:
        sys.exit("stopped: %s failed" % folder)
print("all built")
