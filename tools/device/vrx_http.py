"""Client for the network server of the Ascent VRX USB Mod (remoted, port 8080).

Needs the USB network link (RNDIS, VRX at 192.168.3.102) for everything except `token`.
The access token changes at every VRX boot; it's read over the USB serial port (statusd's
status reply, see docs/mods/statusd.md) and cached until the VRX refuses it.

Usage:
  python tools/device/vrx_http.py token                      read the token over serial (and cache it)
  python tools/device/vrx_http.py status | logs              status, or status + all logs
  python tools/device/vrx_http.py run "command" [timeout_s]  run a shell command, print output, exit with its code
  python tools/device/vrx_http.py push <local> <remote> [mode]
  python tools/device/vrx_http.py pull <remote> <local>
  python tools/device/vrx_http.py rm <remote>
  python tools/device/vrx_http.py term                       interactive shell (Ctrl-] quits)
  python tools/device/vrx_http.py video <out.h264> [seconds] save the webcam encoder's H.264 (default 5 s)

Environment: VRX_HOST (default 192.168.3.102:8080), VRX_PORT (serial port, default: autodetect
by USB vendor 0x1d75), VRX_TOKEN (skip the serial read).
Needs pyserial for `token` (and when no cached token works).
"""
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import struct
import sys
import tempfile
import threading
import time
import urllib.parse
import zlib

HOST = os.environ.get("VRX_HOST", "192.168.3.102:8080")
CACHE = os.path.join(tempfile.gettempdir(), "mods_http_token.txt")


REQ_PATH = b"/tmp/mods/req/status"  # statusd's serial request file (RAM; statusd creates the folder)


class Refused(Exception):
    pass


# ---- token over the serial port (statusd's request file, uploaded with the updater) ----

def serial_status():
    """Uploads /tmp/mods/req/status with the updater (0x72/0x73/0x74) and reads statusd's reply."""
    import serial  # pyserial
    import serial.tools.list_ports
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import otra_client as otra

    dev = os.environ.get("VRX_PORT") or next(
        (p.device for p in serial.tools.list_ports.comports() if p.vid == 0x1D75), None)
    if not dev:
        sys.exit("VRX serial port not found (set VRX_PORT)")
    nonce = secrets.token_hex(8)
    req = ("mods-req 1 %s\nstatus\nend\n" % nonce).encode()
    try:
        port = serial.Serial(dev, 115200, timeout=5)
    except serial.SerialException as e:
        sys.exit("cannot open %s to read the access key: %s\n"
                 "Another program has the port: click Disconnect in the web app, close the Caddx PC Tool, then try again." % (dev, e))
    with port:
        port.reset_input_buffer()
        seq = 0x20000 + (int(time.time()) & 0xFFFF) * 0x100
        otra.send(port, otra.build(0x72, b"", seq=seq))
        if b"OK" not in otra.read_frame(port)["payload"]:
            sys.exit("updater refused the upload session")
        open_p = bytearray(0x148)
        struct.pack_into("<II", open_p, 0x40, len(req), 0)
        open_p[0x48:0x48 + len(REQ_PATH)] = REQ_PATH
        time.sleep(0.05)
        otra.send(port, otra.build(0x73, bytes(open_p), seq=seq + 1))
        try:
            opened = otra.read_frame(port, timeout=2.0)
        except TimeoutError:  # the updater doesn't answer when it can't create the file
            sys.exit("no statusd on the VRX: its request folder /tmp/mods/req doesn't exist "
                     "(not installed, still booting, or patched with an older web app: patch again)")
        if b"OK" not in opened["payload"]:
            sys.exit("updater refused to open the request file")
        time.sleep(0.02)
        otra.send(port, otra.build(0x74, req, seq=seq + 2))
        otra.read_frame(port)
        buf, end = b"", time.time() + 6
        port.timeout = 0.2
        while time.time() < end:
            buf += port.read(65536)
            if ("VMEND " + nonce).encode() in buf:
                break
            if b"VMRSP1 " + nonce.encode() in buf:
                end = max(end, time.time() + 15)
    m = re.search(rb"VMRSP1 " + nonce.encode() + rb" (\d+) ([0-9a-f]{8})\r?\n(.*?)\r?\nVMEND " + nonce.encode(), buf, re.S)
    if not m:
        sys.exit("no reply from statusd over serial (not installed, still booting, or patched with an older web app: patch again)")
    payload = base64.b64decode(re.sub(rb"\s", b"", m.group(3)))
    if len(payload) != int(m.group(1)) or zlib.crc32(payload) != int(m.group(2), 16):
        sys.exit("serial reply damaged (length/CRC mismatch)")
    return parse_payload(payload)


def parse_payload(p):
    """'@file name sent size\\n<bytes>\\n' sections -> {name: bytes or None}"""
    out, i = {}, 0
    while i < len(p):
        nl = p.index(b"\n", i)
        head = p[i:nl].decode().split(" ")
        if head[0] == "@missing":
            out[head[1]] = None
            i = nl + 1
        else:
            n = int(head[2])
            out[head[1]] = p[nl + 1:nl + 1 + n]
            i = nl + 1 + n + 1
    return out


def kv(text):
    return dict(l.split("=", 1) for l in text.decode("utf-8", "replace").splitlines() if "=" in l)


def token(fresh=False):
    if os.environ.get("VRX_TOKEN"):
        return os.environ["VRX_TOKEN"]
    if not fresh and os.path.exists(CACHE):
        return open(CACHE).read().strip()
    st = kv(serial_status()["status"])
    t = st.get("http_token", "")
    if not t:
        sys.exit("no access token in the status: remoted isn't installed or isn't running (see remoted.log)")
    open(CACHE, "w").write(t)
    return t


# ---- HTTP ----

def request(method, path, params=None, body=None, timeout=60, _retry=True):
    q = dict(params or {}, token=token())
    conn = http.client.HTTPConnection(HOST, timeout=timeout)
    try:
        conn.request(method, path + "?" + urllib.parse.urlencode(q), body=body)
        r = conn.getresponse()
        data = r.read()
    except OSError as e:
        sys.exit("cannot reach %s: %s (USB network link up?)" % (HOST, e))
    finally:
        conn.close()
    if r.status == 403 and _retry and not os.environ.get("VRX_TOKEN"):
        token(fresh=True)  # the VRX rebooted: new token
        return request(method, path, params, body, timeout, False)
    if r.status != 200:
        raise Refused("%d %s" % (r.status, data.decode("utf-8", "replace").strip()))
    return r, data


# ---- WebSocket (just enough for /api/term and /api/video) ----

class WS:
    def __init__(self, path, params=None, _retry=True):
        try:
            self._connect(path, params)
        except Refused as e:
            if not (_retry and str(e).startswith("HTTP/1.1 403") and not os.environ.get("VRX_TOKEN")):
                raise
            token(fresh=True)  # remoted restarted (e.g. the VRX rebooted): new token
            self._connect(path, params)

    def _connect(self, path, params):
        q = dict(params or {}, token=token())
        host, port = HOST.split(":")
        self.s = socket.create_connection((host, int(port)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(("GET %s?%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n"
                        % (path, urllib.parse.urlencode(q), HOST, key)).encode())
        head = b""
        while b"\r\n\r\n" not in head:
            d = self.s.recv(4096)
            if not d:
                raise Refused("connection closed during the handshake")
            head += d
        head, self.buf = head.split(b"\r\n\r\n", 1)
        if not head.startswith(b"HTTP/1.1 101"):
            raise Refused(head.decode("utf-8", "replace").split("\r\n")[0] + " " + self.buf.decode("utf-8", "replace").strip())
        want = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if b"Sec-WebSocket-Accept: " + want not in head:
            raise Refused("bad Sec-WebSocket-Accept")
        self.s.settimeout(None)

    def send(self, data, op=2):
        mask = os.urandom(4)
        n = len(data)
        h = bytes([0x80 | op]) + (bytes([0x80 | n]) if n < 126 else
                                   bytes([0xFE]) + struct.pack(">H", n) if n < 65536 else
                                   bytes([0xFF]) + struct.pack(">Q", n))
        self.s.sendall(h + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))

    def _need(self, n):
        while len(self.buf) < n:
            d = self.s.recv(65536)
            if not d:
                raise EOFError
            self.buf += d

    def recv(self):
        """-> (opcode, payload); raises EOFError when closed"""
        while True:
            self._need(2)
            op, n, hl = self.buf[0] & 15, self.buf[1] & 127, 2
            if n == 126:
                self._need(4)
                n, hl = struct.unpack(">H", self.buf[2:4])[0], 4
            elif n == 127:
                self._need(10)
                n, hl = struct.unpack(">Q", self.buf[2:10])[0], 10
            self._need(hl + n)
            data, self.buf = self.buf[hl:hl + n], self.buf[hl + n:]
            if op == 8:
                raise EOFError
            if op == 9:
                self.send(data, 10)
                continue
            return op, data


# ---- commands ----

def show_payload(p):
    for name, data in p.items():
        print("=== %s %s" % (name, "(missing)" if data is None else "(%d bytes)" % len(data)))
        if data:
            sys.stdout.write(data.decode("utf-8", "replace").rstrip("\n") + "\n")


def cmd_run(command, timeout=30):
    r, data = request("POST", "/api/exec", {"timeout": timeout}, command.encode(), timeout=timeout + 15)
    sys.stdout.buffer.write(data)
    sys.stdout.flush()
    rc, sig = int(r.getheader("X-Exit-Code", "-1")), int(r.getheader("X-Signal", "0"))
    if rc < 0:
        rc = 128 + sig if sig else 1
    if r.getheader("X-Timed-Out") == "1":
        print("[timed out after %d s]" % timeout, file=sys.stderr)
        rc = 124  # like timeout(1)
    if r.getheader("X-Truncated") == "1":
        print("[output truncated at 1 MB]", file=sys.stderr)
    return rc


def cmd_push(local, remote, mode=None):
    data = open(local, "rb").read()
    params = {"path": remote}
    if mode:
        params["mode"] = mode
    _, reply = request("PUT", "/api/file", params, data, timeout=120)
    j = json.loads(reply)
    ok = j["size"] == len(data) and int(j["crc32"], 16) == zlib.crc32(data)
    print("push %s -> %s (%d bytes): %s" % (local, remote, len(data), "CRC OK" if ok else "MISMATCH %r" % j))
    return ok


def cmd_pull(remote, local):
    _, data = request("GET", "/api/file", {"path": remote}, timeout=120)
    open(local, "wb").write(data)
    print("pull %s -> %s (%d bytes)" % (remote, local, len(data)))
    return True


def cmd_term():
    cols, rows = os.get_terminal_size() if sys.stdout.isatty() else (80, 24)
    ws = WS("/api/term", {"cols": cols, "rows": rows})
    out = sys.stdout.buffer

    def reader():
        try:
            while True:
                op, d = ws.recv()
                if op == 2:
                    out.write(d)
                    out.flush()
        except (EOFError, OSError):
            pass
        os._exit(0)

    threading.Thread(target=reader, daemon=True).start()
    if os.name == "nt":
        import msvcrt
        os.system("")  # enables VT escape processing in the Windows console
        arrows = {"H": "\x1b[A", "P": "\x1b[B", "M": "\x1b[C", "K": "\x1b[D", "G": "\x1b[H", "O": "\x1b[F", "S": "\x1b[3~"}
        while True:
            c = msvcrt.getwch()
            if c in ("\x00", "\xe0"):
                c = arrows.get(msvcrt.getwch(), "")
            if c == "\x1d":  # Ctrl-]
                break
            if c:
                ws.send(c.encode())
    else:
        import termios
        import tty
        fd = sys.stdin.fileno()
        old = termios.tcgetattr(fd)
        tty.setraw(fd)
        try:
            while True:
                c = os.read(fd, 1024)
                if not c or b"\x1d" in c:
                    break
                ws.send(c)
        finally:
            termios.tcsetattr(fd, termios.TCSADRAIN, old)
    ws.send(b"\x03\xe8", 8)
    print()


def cmd_video(path, seconds=5.0):
    ws = WS("/api/video")
    ws.s.settimeout(5)
    n, keys, size, t0, last = 0, 0, 0, time.time(), None
    with open(path, "wb") as f:
        while time.time() - t0 < seconds:
            try:
                op, d = ws.recv()
            except socket.timeout:
                print("no frames for 5 s (goggles showing the no-signal logo?)")
                break
            if op != 2:
                continue
            seq, w, h, key = struct.unpack_from("<IHHB", d)
            if last is not None and seq != last + 1:
                print("  gap: frame %d after %d" % (seq, last))
            last = seq
            f.write(d[12:])
            n += 1
            keys += key
            size += len(d) - 12
    dt = time.time() - t0
    print("%s: %d frames (%d keyframes) in %.1f s = %.1f fps, %.0f kbit/s, %dx%d" %
          (path, n, keys, dt, n / dt, size * 8 / dt / 1000, w if n else 0, h if n else 0))
    return n > 0


def main(a):
    if not a or a[0] in ("-h", "--help"):
        sys.exit(__doc__)
    c = a[0]
    try:
        if c == "token":
            print(token(fresh=True))
        elif c in ("status", "logs"):
            show_payload(parse_payload(request("GET", "/api/" + ("dump" if c == "logs" else "status"))[1]))
        elif c == "run" and len(a) >= 2:
            sys.exit(cmd_run(a[1], int(a[2]) if len(a) > 2 else 30))
        elif c == "push" and len(a) >= 3:
            sys.exit(0 if cmd_push(a[1], a[2], *(a[3:4])) else 1)
        elif c == "pull" and len(a) == 3:
            cmd_pull(a[1], a[2])
        elif c == "rm" and len(a) == 2:
            request("DELETE", "/api/file", {"path": a[1]})
        elif c == "term":
            cmd_term()
        elif c == "video" and len(a) >= 2:
            sys.exit(0 if cmd_video(a[1], float(a[2]) if len(a) > 2 else 5.0) else 1)
        else:
            sys.exit(__doc__)
    except Refused as e:
        sys.exit("VRX refused: %s" % e)


if __name__ == "__main__":
    main(sys.argv[1:])
