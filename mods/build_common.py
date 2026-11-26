"""Shared build step of the mod's VRX programs (AArch64 Linux, glibc 2.25), with Zig's C compiler.

Each program is built twice from the same sources and flags:
  <name>         without debug information (-s): what the web app installs on the VRX, under the
                 same name (/usrdata/fpv/mods/<name>)
  <name>.debug   with debug information: kept on the PC, where tools/crash/crash_symbolize.py uses it
                 to turn the addresses in a crash report into function names and source lines.
The two must hold the same code and data at the same places, or a report from the installed copy
would be read wrongly; build() checks that (every loaded segment; only the ELF header differs, as it
records where the section table is) and fails otherwise.

Used by the build.py in each folder. Needs the ziglang package (pip install ziglang).
"""
import os
import struct
import subprocess
import sys

CC = [sys.executable, "-m", "ziglang", "cc", "-target", "aarch64-linux-gnu.2.25"]  # the VRX's glibc is 2.25


def loaded_segments(path):
    """(offset, address, file size, memory size, flags, bytes) of each PT_LOAD segment, ELF header blanked."""
    d = open(path, "rb").read()
    if d[:4] != b"\x7fELF" or d[4] != 2:
        raise ValueError("%s is not a 64-bit ELF file" % path)
    phoff = struct.unpack_from("<Q", d, 0x20)[0]
    phentsize, phnum = struct.unpack_from("<HH", d, 0x36)
    segs = []
    for i in range(phnum):
        p_type, p_flags, p_offset, p_vaddr, _, p_filesz, p_memsz, _ = struct.unpack_from("<IIQQQQQQ", d, phoff + i * phentsize)
        if p_type != 1:  # PT_LOAD
            continue
        data = bytearray(d[p_offset:p_offset + p_filesz])
        if p_offset == 0:
            data[:64] = bytes(64)  # the ELF header: section table offset and count differ
        segs.append((p_offset, p_vaddr, p_filesz, p_memsz, p_flags, bytes(data)))
    return segs


def build(folder, out, sources, flags=(), libs=(), cflags=("-O2", "-Wall")):
    """Builds <folder>/<out> (stripped) and <folder>/<out>.debug from sources (relative to folder)."""
    srcs = [os.path.join(folder, s) for s in sources]
    stripped = os.path.join(folder, out)
    full = stripped + ".debug"
    print("building %s from %s" % (out, ", ".join(sources)))
    for path, strip in ((full, False), (stripped, True)):
        cmd = CC + list(cflags) + list(flags) + (["-s"] if strip else []) + ["-o", path] + srcs + list(libs)
        if subprocess.run(cmd).returncode:
            sys.exit("build of %s failed" % os.path.basename(path))
    if loaded_segments(stripped) != loaded_segments(full):
        sys.exit("%s and %s differ in code or data: a crash report could not be read with the .debug file" % (out, out + ".debug"))
    print("  ok: %s %d bytes (installed), %s %d bytes (for crash reports)" % (
        out, os.path.getsize(stripped), out + ".debug", os.path.getsize(full)))
