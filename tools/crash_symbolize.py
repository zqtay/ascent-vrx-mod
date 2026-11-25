"""Turns the addresses in a crash report of the mod into function names and source lines.

The mod's crash collector crashd (mods/crashd) writes each code address in a crash report as
<file>+0x<offset>: the offset in that file, as mapped in memory. This script finds the file on
the PC, converts the offset to an address with the file's program headers, and looks it up in its
symbol table and, for the mod's own builds, its debug information (function, source file, line).

Usage:
  python tools/crash_symbolize.py <report file>     e.g. a saved vo_tap_fault.txt or uvc_fault.txt
  python tools/crash_symbolize.py -                  read the report from stdin (paste, then Ctrl-Z/Ctrl-D)
  ... --bin <name>=<path>                             use this file for <name> (e.g. a build from another
                                                      commit); may be given several times

Where files are looked for:
  - the mod's builds with debug information in mods/ (vo_tap.so -> mods/vo_tap/mods_vo_tap.so.debug,
    uvc_stream, agent, dhcpd, crashd: the .debug file next to each installed build);
    they must be the builds that were installed on the VRX (same commit), or the lines are wrong;
  - the stock firmware unpacked in extracted/fs/ (ar_ldy_gnd, libc-2.25.so, Artosyn's libraries...),
    see docs/stock/firmware-image-format.md.

For a return address (everything except pc) the line shown is that of the call, i.e. the
instruction before the address. Needs pyelftools (pip install pyelftools).
"""
import bisect
import os
import re
import sys

from elftools.elf.elffile import ELFFile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MOD_BUILDS = {
    "vo_tap.so": "mods/vo_tap/mods_vo_tap.so.debug",
    "uvc_stream": "mods/uvc/mods_uvc_stream.debug",
    "agent": "mods/agent/mods_agent.debug",
    "dhcpd": "mods/dhcpd/mods_dhcpd.debug",
    "crashd": "mods/crashd/mods_crashd.debug",
}
TOKEN = re.compile(r"([A-Za-z0-9_.\-]+)\+0x([0-9a-f]+)")


def find_file(name, given):
    if name in given:
        return given[name]
    if name in MOD_BUILDS:
        p = os.path.join(ROOT, MOD_BUILDS[name])
        return p if os.path.exists(p) else None
    fs = os.path.join(ROOT, "extracted", "fs")
    for dp, _, files in os.walk(fs):
        if name in files:
            p = os.path.join(dp, name)
            if not os.path.islink(p):
                return p
    return None


class Elf:
    def __init__(self, path):
        self.path = path
        self.f = ELFFile(open(path, "rb"))
        self.loads = [s for s in self.f.iter_segments() if s["p_type"] == "PT_LOAD"]
        syms = []
        for name in (".symtab", ".dynsym"):
            sec = self.f.get_section_by_name(name)
            if not sec:
                continue
            for s in sec.iter_symbols():
                if s["st_info"]["type"] == "STT_FUNC" and s["st_value"] and s.name:
                    syms.append((s["st_value"] & ~1, s["st_size"], s.name))
            if syms:
                break
        syms.sort()
        self.syms = syms
        self.sym_addrs = [s[0] for s in syms]
        self.lines = None  # (addresses, (file, line)) from DWARF, built on first use

    def vaddr(self, off):
        for s in self.loads:
            if s["p_offset"] <= off < s["p_offset"] + s["p_filesz"]:
                return off - s["p_offset"] + s["p_vaddr"]
        return None

    def symbol(self, a):
        i = bisect.bisect_right(self.sym_addrs, a) - 1
        if i < 0:
            return None
        start, size, name = self.syms[i]
        if size and a >= start + size:
            return None
        return "%s+0x%x" % (name, a - start)

    def line(self, a):
        if self.lines is None:
            self.lines = ([], [])
            if self.f.has_dwarf_info():
                rows = []
                dw = self.f.get_dwarf_info()
                for cu in dw.iter_CUs():
                    lp = dw.line_program_for_CU(cu)
                    if not lp:
                        continue
                    names = [e.name.decode(errors="replace") for e in lp["file_entry"]]
                    for e in lp.get_entries():
                        st = e.state
                        if st and not st.end_sequence and 0 < st.file <= len(names):
                            rows.append((st.address, "%s:%d" % (names[st.file - 1], st.line)))
                rows.sort()
                self.lines = ([r[0] for r in rows], [r[1] for r in rows])
        addrs, where = self.lines
        i = bisect.bisect_right(addrs, a) - 1
        return where[i] if i >= 0 else None


def main(argv):
    given = {}
    while len(argv) >= 2 and argv[0] == "--bin":
        name, _, path = argv[1].partition("=")
        given[name] = path
        argv = argv[2:]
    if not argv:
        sys.exit(__doc__)
    text = sys.stdin.read() if argv[0] == "-" else open(argv[0], encoding="utf-8", errors="replace").read()
    elves, missing = {}, set()
    out = []
    for raw in text.splitlines():
        line = raw.rstrip()
        notes = []
        for m in TOKEN.finditer(line):
            name, off = m.group(1), int(m.group(2), 16)
            if name not in elves and name not in missing:
                p = find_file(name, given)
                if p:
                    elves[name] = Elf(p)
                else:
                    missing.add(name)
            e = elves.get(name)
            if not e:
                continue
            a = e.vaddr(off)
            if a is None:
                notes.append("%s: offset outside the file's loaded parts" % m.group(0))
                continue
            is_pc = line.startswith("pc") or line.startswith("pc=")
            look = a if is_pc else a - 4  # return address: the call is the instruction before
            sym = e.symbol(look)
            src = e.line(look)
            notes.append("%s = 0x%x %s%s" % (m.group(0), a, sym or "(no symbol)", "  " + src if src else ""))
        out.append(line)
        for n in notes:
            out.append("      -> " + n)
    print("\n".join(out))
    if missing:
        print("\nnot found on this PC (no names for these): " + ", ".join(sorted(missing)), file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1:])
