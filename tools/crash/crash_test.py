"""Crash tests of the Ascent VRX USB Mod on a connected VRX (docs/mods/crash-reports.md).

Each test crashes something on purpose with kill -SEGV, checks what the mod's crash handling did,
and saves a record in tools/crash/records/ (header with every check, the report symbolized with
crash_symbolize.py, and the files the VRX wrote: report, safeguard flag or core dump).

Usage:
  python tools/crash/crash_test.py check     read-only: crashd set up, programs running, no flags, no core files
  python tools/crash/crash_test.py dhcpd     kill -SEGV dhcpd: report in mods/crash/, no core file
                                       (dhcpd stays off until the next power-on; the PC keeps its address)
  python tools/crash/crash_test.py stock     a stock program (busybox sleep) in /tmp: core file as the kernel writes it
  python tools/crash/crash_test.py vo_tap    kill -SEGV ar_ldy_gnd with the frame tap loaded: report + frame-tap flag;
                                       power-cycle -> runs as stock; re-enable, power-cycle -> frame tap back.
                                       STOPS THE GOGGLE VIDEO until the power-cycle.
  python tools/crash/crash_test.py uvc       kill -SEGV uvc_stream: report + webcam flag; USB goes down until a
                                       power-cycle -> webcam skipped; re-enable, power-cycle -> webcam back
  python tools/crash/crash_test.py all       all of the above, in this order
Options:
  --yes        don't ask before each crash (the power-cycles are still asked for: they are done by hand)
  --app        re-enable with the web app's button instead of letting this script upload the setting
  --out DIR    where to save the records (default: tools/crash/records/)

Needs: the USB network link (RNDIS) and COM7 free at the start and after each power-cycle (the access
key is read over serial: disconnect the web app). pyelftools and pyserial. Exit code 0 if every check passed.
Never run it on a VRX that is flying.
"""
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "device"))  # vrx_http
import crash_symbolize as cs  # noqa: E402
import vrx_http as vh  # noqa: E402

MODS = "/usrdata/fpv/mods"
RAM = "/tmp/mods"
CORE_PLACES = ["/usrdata/core", "/usrdata/fpv/core", MODS + "/core", "/core"]
OPTS = {"yes": False, "app": False, "out": os.path.join(HERE, "records")}


# ---- talking to the VRX ----

def sh(cmd, timeout=60):
    """Runs a shell command on the VRX through remoted; returns its output."""
    _, data = vh.request("POST", "/api/exec", {"timeout": timeout}, cmd.encode(), timeout=timeout + 15)
    return data.decode("utf-8", "replace")


def pull(path):
    try:
        return vh.request("GET", "/api/file", {"path": path}, timeout=120)[1]
    except vh.Refused:
        return None


def push(path, data):
    vh.request("PUT", "/api/file", {"path": path}, data, timeout=60)


def status():
    return vh.kv(vh.parse_payload(vh.request("GET", "/api/status")[1])["status"])


def connect():
    """New access key over serial (remoted makes a new one at every boot); returns the status."""
    try:
        vh.token(fresh=True)
        return status()
    except SystemExit as e:
        sys.exit("cannot reach remoted: %s" % e)


def wait_for_boot(old_boot, limit=300):
    """After a power-cycle by hand: waits until remoted of a new boot answers."""
    print("  waiting for the VRX (remoted of a new boot, up to %d s)..." % limit)
    t0 = time.time()
    while time.time() - t0 < limit:
        try:
            vh.token(fresh=True)
            st = status()
            if st.get("boot") != old_boot:
                print("  VRX is back: boot %s, up %s s" % (st.get("boot"), st.get("uptime")))
                return st
        except (SystemExit, Exception):
            pass
        time.sleep(5)
    sys.exit("the VRX didn't come back within %d s (COM7 busy? disconnect the web app)" % limit)


def pid_of(name):
    return sh("pidof %s" % name).split()[:1]


def last_lines(path, n):
    return sh("tail -n %d %s 2>/dev/null" % (n, path)).splitlines()


def mapped(pid, lib):
    return int(sh("grep -c %s /proc/%s/maps 2>/dev/null || true" % (lib, pid)).strip() or 0)


def cores():
    return [p for p in CORE_PLACES if sh("[ -e %s ] && echo yes" % p).strip() == "yes"]


def wait_gone(pid, limit=30):
    t0 = time.time()
    while time.time() - t0 < limit:
        if sh("[ -d /proc/%s ] && echo alive" % pid).strip() != "alive":
            return round(time.time() - t0, 1)
        time.sleep(0.5)
    return None


# ---- prompts and checks ----

def confirm(what):
    if OPTS["yes"]:
        return
    if input("\n%s\nType y to go ahead: " % what).strip().lower() != "y":
        sys.exit("stopped")


def power_cycle(why):
    input("\n>>> %s\n>>> Power-cycle the VRX now (disconnect the web app from COM7 if it is connected), then press Enter... " % why)


class Checks:
    def __init__(self):
        self.items = []

    def __call__(self, ok, what, detail=""):
        self.items.append((bool(ok), what, detail))
        print("  %s  %s%s" % ("ok  " if ok else "FAIL", what, " (%s)" % detail if detail else ""))
        return ok

    def note(self, text):
        self.items.append((None, text, ""))
        print("        " + text)

    def passed(self):
        return all(ok is not False for ok, _, _ in self.items)

    def text(self):
        out = []
        for ok, what, detail in self.items:
            mark = "        " if ok is None else ("  ok    " if ok else "  FAIL  ")
            out.append(mark + what + (" (%s)" % detail if detail else ""))
        return "\n".join(out)


def save(step, name, title, st, commands, checks, report=None, files=None):
    """Writes <date>_<step>_<name>.txt (+ the given files) to the output folder; never overwrites."""
    os.makedirs(OPTS["out"], exist_ok=True)
    base = os.path.join(OPTS["out"], "%s_%d_%s" % (time.strftime("%Y-%m-%d"), step, name))
    k = 2
    while os.path.exists(base + ".txt"):
        base = os.path.join(OPTS["out"], "%s_%d_%s_%d" % (time.strftime("%Y-%m-%d"), step, name, k))
        k += 1
    for suffix, data in (files or {}).items():
        open(base + suffix, "wb").write(data)
    head = [
        "Crash test %d: %s" % (step, title),
        "Run by tools/crash/crash_test.py on %s; %s" % (time.strftime("%Y-%m-%d %H:%M"), "ALL CHECKS PASSED" if checks.passed() else "SOME CHECKS FAILED"),
        "VRX at the start: boot %s, up %s s, USB mode %s (running as %s), mod version %s" % (
            st.get("boot"), st.get("uptime"), st.get("usb_mode"), st.get("usb_mode_run"), st.get("version")),
        "Commands:",
    ] + ["  " + c for c in commands] + ["Checks:", checks.text()]
    if files:
        head.append("Files saved next to this one: " + ", ".join(os.path.basename(base) + s for s in files))
    body = ""
    if report:
        sym, missing = cs.symbolize(report)
        head.append("Below: the report symbolized with tools/crash/crash_symbolize.py (the builds in mods/*/*.debug and"
                    " extracted/fs/ must be the ones on the VRX)" + ("; not found on this PC: " + ", ".join(sorted(missing)) if missing else ""))
        body = sym + "\n"
    text = "\n".join(head) + "\n" + "=" * 96 + "\n" + body
    open(base + ".txt", "w", encoding="utf-8", newline="\n").write(text)
    print("  record: %s.txt" % os.path.relpath(base, os.getcwd()))


def report_ok(c, report, pid, program):
    c(report is not None, "crash report written", "%d B" % len(report) if report else "missing")
    if report:
        text = report.decode("utf-8", "replace")
        c(("pid=%s\n" % pid) in text, "the report is of this crash", "pid=%s" % pid)
        c("program=%s\n" % program in text and "--- end of crash report ---" in text, "the report is complete")
        return text
    return None


# ---- the tests ----

def test_check():
    st = connect()
    c = Checks()
    print("\ncheck: crash handling set up")
    c(sh("cat /proc/sys/kernel/core_pattern").strip() == "|%s/crashd %%p %%s %%c" % MODS, "core_pattern hands dumps to crashd")
    c(sh("cat /proc/sys/kernel/core_pipe_limit").strip() == "4", "core_pipe_limit 4")
    c(sh("[ -x %s/crashd ] && echo yes" % MODS).strip() == "yes", "crashd installed")
    c("crash dumps go to crashd" in sh("cat %s/boot.log" % RAM), "boot.log: crash dumps go to crashd")
    for p in ["statusd", "rtspd", "remoted", "dhcpd", "ar_ldy_gnd"]:
        c(pid_of(p), "%s running" % p)
    if st.get("usb_mode_run") == "both":
        c(pid_of("uvc_stream"), "uvc_stream running (USB mode both)")
    c(st.get("uvc_fault") == "none" and st.get("tap_fault") == "none", "no safeguard active",
      "uvc_fault=%s tap_fault=%s" % (st.get("uvc_fault"), st.get("tap_fault")))
    found = cores()
    c(not found, "no core files", ", ".join(found) or "none in " + ", ".join(CORE_PLACES))
    return c.passed()


def test_dhcpd():
    st = connect()
    pid = pid_of("dhcpd")
    if not pid:
        sys.exit("dhcpd isn't running (crashed earlier in this boot?): power-cycle first")
    pid = pid[0]
    confirm("Test 'dhcpd': kill -SEGV dhcpd (pid %s). The DHCP server stays off until the next power-on; the PC keeps its address." % pid)
    c = Checks()
    print("\ndhcpd: kill -SEGV dhcpd")
    sh("kill -SEGV %s" % pid)
    gone = wait_gone(pid)
    c(gone is not None, "dhcpd ended", "%s s" % gone)
    time.sleep(1)
    report = pull(MODS + "/crash/dhcpd.txt")
    text = report_ok(c, report, pid, "dhcpd")
    c(pull(RAM + "/crash_dhcpd.txt") == report, "RAM copy /tmp/mods/crash_dhcpd.txt")
    ev = [l for l in last_lines(MODS + "/events.log", 5) if "dhcpd crashed" in l]
    c(ev, "events.log line", ev[-1] if ev else "missing")
    log = [l for l in last_lines(RAM + "/crashd.log", 5) if "pid %s (dhcpd)" % pid in l]
    c(log and "report written" in log[-1], "crashd.log line", log[-1] if log else "missing")
    found = cores()
    c(not found, "no core file", ", ".join(found) or "none")
    save(1, "dhcpd_kill_segv", "a program of the mod crashes -> crashd writes a report, no core dump", st,
         ["kill -SEGV %s   (dhcpd)" % pid], c, text, {".report.txt": report} if report else None)
    return c.passed()


def test_stock():
    st = connect()
    confirm("Test 'stock': start busybox sleep in /tmp/crashtest and kill it with SIGSEGV (RAM only, removed afterwards).")
    c = Checks()
    print("\nstock: busybox sleep in /tmp")
    out = sh("rm -rf /tmp/crashtest; mkdir -p /tmp/crashtest; cd /tmp/crashtest; echo limit=$(ulimit -c); sleep 60 & S=$!; sleep 1; "
             "echo pid=$S; kill -SEGV $S; wait $S; echo rc=$?; sleep 1; ls -ln /tmp/crashtest/core")
    vals = dict(re.findall(r"^(limit|pid|rc)=(\S+)", out, re.M))
    c(vals.get("rc") == "139", "sleep killed by SIGSEGV", "exit status %s" % vals.get("rc"))
    m = re.search(r"^(\S+)\s+\d+\s+(\d+)\s+\d+\s+(\d+)\s.*core$", out, re.M)
    c(m and m.group(1) == "-rw-------" and m.group(2) == "0", "core file in the working folder, mode 0600, owner root",
      m.group(0) if m else "missing")
    core = pull("/tmp/crashtest/core")
    c(core is not None and core[:4] == b"\x7fELF" and core[16] == 4, "a valid ELF core", "%d B" % len(core) if core else "missing")
    ev = [l for l in last_lines(MODS + "/events.log", 5) if "written as stock" in l]
    c(ev and "/tmp/crashtest/core" in ev[-1], "events.log line", ev[-1] if ev else "missing")
    c(not sh("ls %s/crash_busybox.txt %s/crash/busybox.txt 2>/dev/null" % (RAM, MODS)).strip(), "no crash report (stock program)")
    sh("rm -rf /tmp/crashtest")
    text = None
    if core:
        tmp = os.path.join(OPTS["out"], ".core.tmp")
        os.makedirs(OPTS["out"], exist_ok=True)
        open(tmp, "wb").write(core)
        text = cs.core_report(tmp)
        os.remove(tmp)
    save(2, "busybox_stock_core", "a stock program crashes -> crashd writes the core file as the kernel would", st,
         ["cd /tmp/crashtest; sleep 60 & kill -SEGV $!   (busybox, core size limit %s)" % vals.get("limit"),
          "below: the core read with crash_symbolize.py --core"], c, text, {".core": core} if core else None)
    return c.passed()


def reenable(setting, what):
    if OPTS["app"]:
        input("\n>>> Connect the web app, click %s in the Status tab, disconnect it, then press Enter... " % what)
        return "the web app's %s" % what
    push("/usrdata/fpv/mods_set_%s" % setting, b"cleared\n# Written by tools/crash/crash_test.py (%s).\n" % what.encode())
    return "uploaded /usrdata/fpv/mods_set_%s (cleared), as the web app's %s does" % (setting, what)


def test_vo_tap():
    st = connect()
    pid = pid_of("ar_ldy_gnd")
    if not pid or st.get("usb_mode_run") not in ("both", "rtsp") or not mapped(pid[0], "vo_tap.so"):
        sys.exit("the frame tap isn't loaded (USB mode off, or a safeguard active): nothing to test")
    pid = pid[0]
    confirm("Test 'vo_tap': kill -SEGV ar_ldy_gnd (pid %s). THE GOGGLE VIDEO STOPS until you power-cycle; then two power-cycles follow." % pid)
    c = Checks()
    cmds = ["kill -SEGV %s   (ar_ldy_gnd, frame tap loaded)" % pid]
    print("\nvo_tap: kill -SEGV ar_ldy_gnd")
    sh("kill -SEGV %s" % pid)
    gone = wait_gone(pid)
    c(gone is not None, "ar_ldy_gnd ended", "%s s after the signal" % gone)
    time.sleep(1)
    report = pull(MODS + "/crash/ar_ldy_gnd.txt")
    text = report_ok(c, report, pid, "ar_ldy_gnd")
    flag = pull(MODS + "/vo_tap_fault.txt")
    ftext = flag.decode("utf-8", "replace") if flag else ""
    c(ftext.startswith("disabled\n") and "\npc=" in ftext and "--- crash report" in ftext, "vo_tap_fault.txt: disabled, pc=, report")
    ev = [l for l in last_lines(MODS + "/events.log", 5) if "ar_ldy_gnd crashed" in l]
    c(ev and "frame tap disabled by the safeguard" in ev[-1], "events.log line", ev[-1] if ev else "missing")
    found = cores()
    c(not found, "no core file", ", ".join(found) or "none")
    for p in ["statusd", "remoted", "GlassesUI"]:
        c(pid_of(p), "%s still running" % p)

    power_cycle("The frame tap's safeguard should now start the video app without it.")
    st2 = wait_for_boot(st.get("boot"))
    cmds.append("power-cycle (by hand)")
    c(st2.get("usb_mode_run") == "off" and st2.get("tap_fault") == "disabled" and not st2.get("preload"),
      "next boot runs as off, without the frame tap", "usb_mode_run=%s tap_fault=%s" % (st2.get("usb_mode_run"), st2.get("tap_fault")))
    p2 = pid_of("ar_ldy_gnd")
    c(p2 and not mapped(p2[0], "vo_tap.so"), "ar_ldy_gnd running as stock (vo_tap.so not mapped)")
    c("video skipped: frame tap disabled" in sh("cat %s/boot.log" % RAM), "boot.log: video skipped")

    how = reenable("vo_tap_fault.txt", "Re-enable video output")
    cmds.append("re-enable: " + how)
    power_cycle("Re-enabled: the next boot should load the frame tap again.")
    st3 = wait_for_boot(st2.get("boot"))
    cmds.append("power-cycle (by hand)")
    c(st3.get("tap_fault") == "none" and st3.get("preload", "").endswith("vo_tap.so"), "frame tap loaded again",
      "tap_fault=%s preload=%s" % (st3.get("tap_fault"), st3.get("preload")))
    p3 = pid_of("ar_ldy_gnd")
    c(p3 and mapped(p3[0], "vo_tap.so"), "vo_tap.so mapped in ar_ldy_gnd")
    c("frame tap re-enabled by the app" in sh("cat %s/boot.log" % RAM), "boot.log: frame tap re-enabled")
    c(pull(MODS + "/vo_tap_fault.txt") is None, "flag removed")
    save(3, "ar_ldy_gnd_frame_tap", "ar_ldy_gnd crashes with the frame tap loaded -> report + frame-tap flag; next boot as stock; re-enable",
         st, cmds, c, text, dict(x for x in [(".report.txt", report), (".vo_tap_fault.txt", flag)] if x[1]))
    return c.passed()


def test_uvc():
    st = connect()
    pid = pid_of("uvc_stream")
    if not pid or st.get("usb_mode_run") != "both":
        sys.exit("the webcam isn't running (USB mode not both, or its safeguard active): nothing to test")
    pid = pid[0]
    confirm("Test 'uvc': kill -SEGV uvc_stream (pid %s). ALL OF USB GOES DOWN until you power-cycle; then two power-cycles follow." % pid)
    c = Checks()
    cmds = ['setsid sh -c "sleep 2; kill -SEGV %s" &   (uvc_stream; delayed so the reply gets out before USB goes down)' % pid]
    print("\nuvc: kill -SEGV uvc_stream")
    sh('setsid sh -c "sleep 2; kill -SEGV %s" </dev/null >/dev/null 2>&1 &' % pid)
    time.sleep(6)
    try:
        status()
        c(False, "USB went down (the VRX still answers)")
    except (SystemExit, Exception):
        c(True, "USB went down, as expected")

    power_cycle("USB is down. The webcam's safeguard should skip the webcam at the next boot.")
    st2 = wait_for_boot(st.get("boot"))
    cmds.append("power-cycle (by hand)")
    report = pull(MODS + "/crash/uvc_stream.txt")
    text = report_ok(c, report, pid, "uvc_stream")
    flag = pull(MODS + "/uvc_fault.txt")
    ftext = flag.decode("utf-8", "replace") if flag else ""
    c(ftext.startswith("disabled\n") and "\nrc=139\n" in ftext and "\npc=" in ftext and "--- crash report" in ftext,
      "uvc_fault.txt: disabled, rc=139, pc=, crashd's report")
    ev = last_lines(MODS + "/events.log", 6)
    c(any("uvc_stream crashed" in l for l in ev), "events.log: crashd's line")
    c(any("webcam streamer exited (rc=139" in l for l in ev), "events.log: uvc_start.sh's line")
    found = cores()
    c(not found, "no core file", ", ".join(found) or "none")
    c(st2.get("usb_mode_run") == "rtsp" and st2.get("uvc_fault") == "disabled", "next boot skips the webcam",
      "usb_mode_run=%s uvc_fault=%s" % (st2.get("usb_mode_run"), st2.get("uvc_fault")))
    c(not pid_of("uvc_stream") and st2.get("webcam_in_usb") == "0", "no webcam in USB, streamer not started")

    how = reenable("uvc_fault.txt", "Re-enable webcam")
    cmds.append("re-enable: " + how)
    power_cycle("Re-enabled: the next boot should start the webcam again.")
    st3 = wait_for_boot(st2.get("boot"))
    cmds.append("power-cycle (by hand)")
    c(st3.get("usb_mode_run") == "both" and st3.get("uvc_fault") == "none", "webcam back",
      "usb_mode_run=%s uvc_fault=%s" % (st3.get("usb_mode_run"), st3.get("uvc_fault")))
    time.sleep(20)  # uvc_start.sh waits for the frame tap's ring before it adds the webcam
    c(pid_of("uvc_stream") and status().get("webcam_in_usb") == "1", "uvc_stream running, webcam in USB")
    c("webcam re-enabled by the app" in sh("cat %s/boot.log" % RAM), "boot.log: webcam re-enabled")
    save(4, "uvc_stream_webcam", "the webcam streamer crashes -> report + webcam flag; USB down; next boot without the webcam; re-enable",
         st, cmds, c, text, dict(x for x in [(".report.txt", report), (".uvc_fault.txt", flag)] if x[1]))
    return c.passed()


TESTS = {"check": test_check, "dhcpd": test_dhcpd, "stock": test_stock, "vo_tap": test_vo_tap, "uvc": test_uvc}


def main(argv):
    names = []
    while argv:
        a = argv.pop(0)
        if a == "--yes":
            OPTS["yes"] = True
        elif a == "--app":
            OPTS["app"] = True
        elif a == "--out" and argv:
            OPTS["out"] = os.path.abspath(argv.pop(0))
        elif a == "all":
            names += ["check", "dhcpd", "stock", "vo_tap", "uvc"]
        elif a in TESTS:
            names.append(a)
        else:
            sys.exit(__doc__)
    if not names:
        sys.exit(__doc__)
    results = []
    for n in names:
        results.append((n, TESTS[n]()))
    print("\n" + "  ".join("%s: %s" % (n, "passed" if ok else "FAILED") for n, ok in results))
    sys.exit(0 if all(ok for _, ok in results) else 1)


if __name__ == "__main__":
    main(sys.argv[1:])
