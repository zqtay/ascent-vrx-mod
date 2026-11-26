"""Turns the addresses in a crash report of the mod into function names and source lines.

The mod's crash collector crashd (mods/crashd) writes each code address in a crash report as
<file>+0x<offset>: the offset in that file, as mapped in memory. This script finds the file on
the PC, converts the offset to an address with the file's program headers, and looks it up in its
symbol table and, for the mod's own builds, its debug information (function, source file, line).

Usage:
  python tools/crash/crash_symbolize.py <report file>     e.g. a saved vo_tap_fault.txt or uvc_fault.txt
  python tools/crash/crash_symbolize.py -                  read the report from stdin (paste, then Ctrl-Z/Ctrl-D)
  python tools/crash/crash_symbolize.py --core <core>      a core dump (AArch64 Linux, e.g. the stock "core" files
                                                      crashd writes for Caddx's programs): first turned into
                                                      a report like crashd's (signal, every thread's pc, the
                                                      crashed thread's registers, backtrace and stack), then
                                                      symbolized
  ... --bin <name>=<path>                             use this file for <name> (e.g. a build from another
                                                      commit); may be given several times

Where files are looked for:
  - the mod's builds with debug information in mods/ (vo_tap.so -> mods/vo_tap/vo_tap.so.debug,
    uvc_stream, statusd, rtspd, remoted, dhcpd, crashd: the .debug file next to each installed build);
    they must be the builds that were installed on the VRX (same commit), or the lines are wrong;
  - the stock firmware unpacked in extracted/fs/ (ar_ldy_gnd, libc-2.25.so, Artosyn's libraries...),
    see docs/stock/firmware-image-format.md.

For a return address (everything except pc) the line shown is that of the call, i.e. the
instruction before the address. Needs pyelftools (pip install pyelftools).
"""
import bisect
import os
import re
import struct
import sys

from elftools.elf.elffile import ELFFile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # tools/crash/ -> repo
MOD_BUILDS = {
    "vo_tap.so": "mods/vo_tap/vo_tap.so.debug",
    "uvc_stream": "mods/uvc/uvc_stream.debug",
    "statusd": "mods/statusd/statusd.debug",
    "rtspd": "mods/rtspd/rtspd.debug",
    "remoted": "mods/remoted/remoted.debug",
    "dhcpd": "mods/dhcpd/dhcpd.debug",
    "crashd": "mods/crashd/crashd.debug",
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


SIGNALS = {4: "SIGILL", 5: "SIGTRAP", 6: "SIGABRT", 7: "SIGBUS", 8: "SIGFPE", 11: "SIGSEGV", 3: "SIGQUIT", 31: "SIGSYS"}
NT_PRSTATUS, NT_PRPSINFO, NT_SIGINFO, NT_FILE = 1, 3, 0x53494749, 0x46494C45


def core_report(path):
    """A core dump as a report in crashd's format (<file>+0x<offset> from the dump's list of mapped files)."""
    data = open(path, "rb").read()
    f = ELFFile(open(path, "rb"))
    if f["e_type"] != "ET_CORE" or f["e_machine"] != "EM_AARCH64":
        sys.exit("%s is not an AArch64 core dump (%s, %s)" % (path, f["e_type"], f["e_machine"]))
    mem, threads, files, si, ps = [], [], [], None, None
    for seg in f.iter_segments():
        if seg["p_type"] == "PT_LOAD" and seg["p_filesz"]:
            mem.append((seg["p_vaddr"], seg["p_filesz"], seg["p_offset"]))
        if seg["p_type"] != "PT_NOTE":
            continue
        # notes: namesz, descsz, type, name and desc each padded to 4 bytes
        i, end = seg["p_offset"], seg["p_offset"] + seg["p_filesz"]
        while i + 12 <= end:
            namesz, descsz, typ = struct.unpack_from("<III", data, i)
            d = i + 12 + ((namesz + 3) & ~3)
            desc = data[d:d + descsz]
            i = d + ((descsz + 3) & ~3)
            if typ == NT_PRSTATUS and descsz >= 112 + 34 * 8:  # the first thread is the one that crashed
                threads.append((struct.unpack_from("<i", desc, 32)[0], struct.unpack_from("<34Q", desc, 112)))
            elif typ == NT_PRPSINFO and descsz >= 136:
                ps = (struct.unpack_from("<i", desc, 24)[0], desc[40:56].split(b"\0")[0].decode(errors="replace"),
                      desc[56:136].split(b"\0")[0].decode(errors="replace").strip())
            elif typ == NT_SIGINFO and si is None and descsz >= 24:
                si = struct.unpack_from("<iiiiQ", desc, 0)  # signo, errno, code, (pad), addr / pid
            elif typ == NT_FILE:
                cnt, page = struct.unpack_from("<QQ", desc, 0)
                ents = [struct.unpack_from("<QQQ", desc, 16 + 24 * k) for k in range(cnt)]
                names = desc[16 + 24 * cnt:].split(b"\0")[:cnt]
                files = [(s, e, o * page, nm.decode(errors="replace")) for (s, e, o), nm in zip(ents, names)]
    if not threads:
        sys.exit("%s: no thread registers in the dump" % path)

    def where(a):
        for s, e, off, name in files:
            if s <= a < e:
                return "%s+0x%x" % (name.rsplit("/", 1)[-1], a - s + off)
        return "?"

    def is_code(a):
        return any(s <= a < e for s, e, _, _ in files) and where(a) != "?"

    def word(a):
        for v, n, o in mem:
            if v <= a and a + 8 <= v + n:
                return struct.unpack_from("<Q", data, o + a - v)[0]
        return None

    tid, regs = threads[0]
    pc, lr, sp = regs[32], regs[30], regs[31]
    out = ["--- crash report from a core dump (tools/crash/crash_symbolize.py --core). <file>+0x<offset> = offset in that file ---"]
    if ps:
        out.append("process %s (pid %d), command line: %s" % (ps[1], ps[0], ps[2]))
    if si:
        signo, _, code, _, val = si
        name = SIGNALS.get(signo, "signal")
        if code <= 0:
            out.append("signal %d (%s), code %d (sent by process %d)" % (signo, name, code, val & 0xFFFFFFFF))
        else:
            out.append("signal %d (%s), code %d, address 0x%x" % (signo, name, code, val))
    out.append("%d thread(s); the first is the one that crashed:" % len(threads))
    for t, r in threads:
        out.append("thread %d pc  0x%016x  %s" % (t, r[32], where(r[32])))
    out.append("pc  0x%016x  %s" % (pc, where(pc)))
    out.append("lr  0x%016x  %s" % (lr, where(lr)))
    out.append("sp  0x%016x" % sp)
    for k in range(0, 31, 4):
        out.append("  ".join("x%02d 0x%016x" % (j, regs[j]) for j in range(k, min(k + 4, 31))))
    out.append("pstate 0x%08x" % regs[33])
    out.append("backtrace (frame pointers; stops at code built without them):")
    fp, n = regs[29], 0
    while n < 16 and fp and not fp & 7:
        nxt, ret = word(fp), word(fp + 8)
        if nxt is None or ret is None:
            break
        out.append("  #%d 0x%x  %s" % (n, ret, where(ret)))
        n += 1
        if nxt <= fp:
            break
        fp = nxt
    if not n:
        out.append("  (none)")
    words = [word(sp + 8 * k) for k in range(48)]
    words = words[:words.index(None)] if None in words else words
    out.append("code addresses on the stack (likely callers, nearest first):")
    found = ["  sp+0x%03x 0x%x  %s" % (8 * k, w, where(w)) for k, w in enumerate(words) if is_code(w)]
    out.extend(found or ["  (none)"])
    out.append("stack from sp%s:" % ("" if words else ": not in the dump"))
    for k in range(0, len(words), 4):
        out.append("  sp+0x%03x %s" % (8 * k, " ".join("0x%016x" % w for w in words[k:k + 4])))
    out.append("--- end of crash report ---")
    return "\n".join(out) + "\n"


def main(argv):
    given, core = {}, None
    while len(argv) >= 2 and argv[0] in ("--bin", "--core"):
        if argv[0] == "--bin":
            name, _, path = argv[1].partition("=")
            given[name] = path
        else:
            core = argv[1]
        argv = argv[2:]
    if core:
        text = core_report(core)
    elif argv:
        text = sys.stdin.read() if argv[0] == "-" else open(argv[0], encoding="utf-8", errors="replace").read()
    else:
        sys.exit(__doc__)
    out, missing = symbolize(text, given)
    print(out)
    if missing:
        print("\nnot found on this PC (no names for these): " + ", ".join(sorted(missing)), file=sys.stderr)


def symbolize(text, given=None):
    """The report text with a '->' line after each line that has <file>+0x<offset> addresses.
    Returns (text, names of files not found on this PC)."""
    given = given or {}
    elves, missing = {}, set()
    out = []
    for raw in text.splitlines():
        line = raw.rstrip()
        notes = []
        for m in TOKEN.finditer(line):
            name, off = m.group(1), int(m.group(2), 16)
            if name == "sp":  # "sp+0x018": a stack offset in the report, not a file
                continue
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
            is_pc = line.startswith("pc") or line.startswith("thread ")  # an instruction, not a return address
            look = a if is_pc else a - 4  # return address: the call is the instruction before
            sym = e.symbol(look)
            src = e.line(look)
            notes.append("%s = 0x%x %s%s" % (m.group(0), a, sym or "(no symbol)", "  " + src if src else ""))
        out.append(line)
        for n in notes:
            out.append("      -> " + n)
    return "\n".join(out), missing


if __name__ == "__main__":
    main(sys.argv[1:])
