"""Checks every function of the mod's running daemons on the VRX (statusd, remoted, rtspd), from the PC.

Usage:  python mods/test_on_device.py [--dir /tmp/mods_test/t]

Needs the USB serial port (for the token) and the USB network link. Uses tools/device/vrx_http.py.
Writes only inside --dir (RAM by default) and deletes it at the end. The video check is
skipped when the encoder isn't running or the goggles show the no-signal logo.
"""
import os
import socket
import struct
import sys
import time
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools", "device"))
import vrx_http as v  # noqa: E402

DIR = sys.argv[sys.argv.index("--dir") + 1] if "--dir" in sys.argv else "/tmp/mods_test/t"
results = []


def check(name, ok, detail=""):
    results.append(ok)
    print("  %s  %s%s" % ("ok  " if ok else "FAIL", name, ("  (" + detail + ")") if detail else ""))


def raw(method, path, query="", body=None):
    """HTTP request without the client's token handling: -> (status, headers, body)"""
    import http.client
    c = http.client.HTTPConnection(v.HOST, timeout=30)
    c.request(method, path + query, body=body)
    r = c.getresponse()
    data = r.read()
    c.close()
    return r.status, dict(r.getheaders()), data


def exec_(cmd, timeout=30):
    r, data = v.request("POST", "/api/exec", {"timeout": timeout}, cmd.encode(), timeout=timeout + 15)
    return int(r.getheader("X-Exit-Code")), r.getheader("X-Timed-Out") == "1", data.decode("utf-8", "replace")


def test_access():
    print("access")
    st, _, body = raw("GET", "/api/hello")
    check("hello without token", st == 200 and b"mods_remoted" in body, body.decode().strip())
    st, _, _ = raw("GET", "/api/status")
    check("no token -> 403", st == 403)
    st, _, _ = raw("GET", "/api/status", "?token=" + "0" * 32)
    check("wrong token -> 403", st == 403)
    st, h, _ = raw("OPTIONS", "/api/file")
    check("preflight", st == 204 and h.get("Access-Control-Allow-Private-Network") == "true")


def test_status():
    print("status")
    t0 = time.time()
    tok = v.token(fresh=True)
    check("token over serial", len(tok) == 32, "%.1f s" % (time.time() - t0))
    p = v.parse_payload(v.request("GET", "/api/status")[1])
    st = v.kv(p["status"])
    check("status payload", st.get("version") == "5" and st.get("http_token") == tok, "version=%s" % st.get("version"))
    p = v.parse_payload(v.request("GET", "/api/dump")[1])
    check("dump has the daemons' logs", all(p.get(n) for n in ("statusd.log", "remoted.log")))


def test_exec():
    print("exec")
    rc, _, out = exec_("echo out; echo err >&2; exit 3")
    check("output, stderr, exit code", rc == 3 and "out" in out and "err" in out)
    t0 = time.time()
    rc, to, out = exec_("echo start; sleep 10", timeout=2)
    check("timeout kills", to and "start" in out and time.time() - t0 < 5, "%.1f s" % (time.time() - t0))
    t0 = time.time()
    rc, _, out = exec_("sleep 20 >/dev/null 2>&1 & echo bg")
    check("background job doesn't hold the reply", rc == 0 and time.time() - t0 < 2, "%.2f s" % (time.time() - t0))
    exec_("pkill -f 'sleep 20' || kill $(pidof sleep) 2>/dev/null; true")


def test_files():
    print("files")
    exec_("mkdir -p %s" % DIR)
    data = os.urandom(2 * 1024 * 1024)
    path = DIR + "/rnd.bin"
    _, reply = v.request("PUT", "/api/file", {"path": path, "mode": "640"}, data, timeout=60)
    check("put 2 MB, CRC", b'"size":%d' % len(data) in reply and ("%08x" % zlib.crc32(data)).encode() in reply)
    _, back = v.request("GET", "/api/file", {"path": path}, timeout=60)
    check("get returns identical bytes", back == data)
    v.request("PUT", "/api/file", {"path": path}, b"small")
    _, _, out = exec_("ls -l " + path + "; ls " + DIR)  # busybox on the VRX has no stat
    check("overwrite keeps mode, no leftover part file", out.startswith("-rw-r-----") and "part" not in out, out.split()[0])
    _, la = v.request("GET", "/api/file", {"path": "/proc/loadavg"})
    check("/proc file (size 0)", len(la.split()) == 5)
    for q, want in ((DIR + "/missing", 404), (DIR, 400), ("/dev/null", 400), ("relative", 400)):
        try:
            v.request("GET", "/api/file", {"path": q})
            check("error for %s" % q, False)
        except v.Refused as e:
            check("error for %s -> %d" % (q, want), str(e).startswith(str(want)))
    v.request("DELETE", "/api/file", {"path": path})
    try:
        v.request("DELETE", "/api/file", {"path": path})
        check("delete", False)
    except v.Refused as e:
        check("delete, then 404", str(e).startswith("404"))


def test_term():
    print("terminal")
    ws = v.WS("/api/term", {"cols": 100, "rows": 30})
    ws.s.settimeout(0.2)

    def read_until(marker, limit=5.0):
        out, end = b"", time.time() + limit
        while marker not in out and time.time() < end:
            try:
                out += ws.recv()[1]
            except socket.timeout:
                pass
        return out

    check("prompt", b"# " in read_until(b"# "))
    ws.send(b"stty size; echo $TERM\n")
    out = read_until(b"xterm-256color\r\n")
    check("pty size and TERM", b"30 100" in out and b"xterm-256color" in out)
    ws.send(b"resize 120 40", op=1)
    ws.send(b"stty size\n")
    check("resize", b"40 120" in read_until(b"40 120"))
    ws.send(b"sleep 100\n")
    time.sleep(0.5)
    t0 = time.time()
    ws.send(b"\x03")
    check("Ctrl-C interrupts", b"# " in read_until(b"# ", 3), "%.2f s" % (time.time() - t0))
    ws.send(b"exit\n")
    ws.s.settimeout(5)
    try:
        while True:
            ws.recv()
    except EOFError:
        check("exit closes the session", True)
    except socket.timeout:
        check("exit closes the session", False)


def test_video():
    print("video")
    try:
        ws = v.WS("/api/video")
    except v.Refused as e:
        print("  skip  encoder not running (%s)" % e)
        return
    ws.s.settimeout(5)
    n, keys, gaps, last, first_key = 0, 0, 0, None, None
    t0 = time.time()
    try:
        while time.time() - t0 < 4:
            op, d = ws.recv()
            seq, w, h, key = struct.unpack_from("<IHHB", d)
            if first_key is None:
                first_key = key
            gaps += last is not None and seq != last + 1
            last, n, keys = seq, n + 1, keys + key
    except socket.timeout:
        print("  skip  no frames for 5 s (goggles showing the no-signal logo?)")
        return
    fps = n / (time.time() - t0)
    check("frames", fps > 20 and gaps == 0, "%.1f fps, %dx%d, %d keyframes, %d gaps" % (fps, w, h, keys, gaps))
    check("starts with a keyframe", first_key == 1)


def find_ffmpeg():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        import shutil
        return shutil.which("ffmpeg")


def test_rtsp():
    """Receives 5 s over each RTSP transport with ffmpeg and checks rate and timestamps."""
    import subprocess
    print("rtsp")
    st = v.kv(v.parse_payload(v.request("GET", "/api/status")[1])["status"])
    if st.get("rtsp_server") != "rtspd":
        print("  skip  rtspd isn't serving RTSP (rtsp_server=%s: not installed, its port is taken, or MODS_RTSP_PORT=0)" % st.get("rtsp_server"))
        return
    ff = find_ffmpeg()
    if not ff:
        print("  skip  no ffmpeg (pip install imageio-ffmpeg)")
        return
    url = "rtsp://%s:%s/live.ch01" % (v.HOST.split(":")[0], st.get("rtsp_port", "554"))
    for transport in ("tcp", "udp"):
        p = subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-timeout", "10000000", "-rtsp_transport", transport,
                            "-i", url, "-t", "5", "-c", "copy", "-f", "framecrc", "-"], capture_output=True, text=True, timeout=40)
        pts = [int(l.split(",")[2]) for l in p.stdout.splitlines() if l and not l.startswith("#")]
        if not pts:
            print("  skip  %s: no frames (goggles showing the no-signal logo?) %s" % (transport, p.stderr.strip()[:100]))
            continue
        steps = [b - a for a, b in zip(pts[1:], pts[2:])]  # ffmpeg itself gives the first two the same time
        check("%s: frames" % transport, len(pts) / 5 > 20, "%.1f fps" % (len(pts) / 5))
        check("%s: timestamps one frame apart or more" % transport, steps and min(steps) >= 3000,
              "min %.1f ms" % (min(steps) / 90 if steps else 0))


if __name__ == "__main__":
    for t in (test_access, test_status, test_exec, test_files, test_term, test_video, test_rtsp):
        t()
    exec_("rm -rf %s" % DIR)
    print("\n%d checks, %d failed" % (len(results), results.count(False)))
    sys.exit(0 if all(results) else 1)
