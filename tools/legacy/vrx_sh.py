"""Run shell commands on the VRX through the telnet root shell (port 23).

Usage: python tools/legacy/vrx_sh.py "command; another"     (or pipe a script on stdin)

Legacy: needs the telnet shell of the manual install (tools/legacy/enable_telnet.py on). With the
web-app install, use tools/device/vrx_http.py instead.
"""
import socket
import sys
import time

HOST, PORT = "192.168.3.102", 23
MARK = "__VRX_DONE__"


def run(cmd, timeout=30):
    s = socket.create_connection((HOST, PORT), timeout=5)
    s.settimeout(0.5)
    time.sleep(0.3)
    try:
        s.recv(4096)  # telnet negotiation + prompt
    except socket.timeout:
        pass
    s.sendall(b"stty -echo 2>/dev/null; PS1=''\n")
    time.sleep(0.3)
    try:
        s.recv(65536)  # discard echo of the stty line
    except socket.timeout:
        pass
    # marker built at runtime ("__VRX""_DONE__") so the echoed command text never matches it
    s.sendall((cmd + "\necho __VRX\"\"_DONE__\n").encode())
    out, end = b"", time.time() + timeout
    while time.time() < end:
        try:
            d = s.recv(65536)
            if not d:
                break
            out += d
            if (MARK + "\r\n").encode() in out or (MARK + "\n").encode() in out:
                break
        except socket.timeout:
            pass
    s.close()
    text = out.replace(b"\r\n", b"\n").decode("utf-8", "replace")
    text = text.split(MARK)[0]
    return "\n".join(l for l in text.split("\n") if l.strip() not in ("/ #", "#")).rstrip()


def push(local, remote, mode="644"):
    """Copy a local file to the VRX over the telnet shell (base64 + busybox uudecode)."""
    import base64
    import hashlib
    data = open(local, "rb").read()
    b64 = base64.encodebytes(data).decode()  # 76-char lines
    script = "uudecode -o %s <<'__B64__'\nbegin-base64 %s x\n%s====\n__B64__\nchmod %s %s; md5sum %s" % (
        remote, mode, b64, mode, remote, remote)
    out = run(script, timeout=120)
    want = hashlib.md5(data).hexdigest()
    ok = want in out
    print("push %s -> %s (%d bytes): %s" % (local, remote, len(data), "md5 OK" if ok else "MD5 MISMATCH\n" + out[-500:]))
    return ok


def pull(remote, local):
    """Copy a file from the VRX to the PC over the telnet shell (busybox uuencode -m)."""
    import base64
    import hashlib
    out = run("uuencode -m %s x; echo; md5sum %s" % (remote, remote), timeout=300)
    lines = out.split("\n")
    try:
        start = next(i for i, l in enumerate(lines) if l.startswith("begin-base64"))
        end = next(i for i in range(start, len(lines)) if lines[i].strip() == "====")
    except StopIteration:
        print("pull failed:", out[-300:])
        return False
    data = base64.b64decode("".join(l.strip() for l in lines[start + 1:end]))
    open(local, "wb").write(data)
    ok = hashlib.md5(data).hexdigest() in out
    print("pull %s -> %s (%d bytes): %s" % (remote, local, len(data), "md5 OK" if ok else "MD5 MISMATCH"))
    return ok


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "pull":
        sys.exit(0 if pull(sys.argv[2], sys.argv[3]) else 1)
    if len(sys.argv) >= 4 and sys.argv[1] == "push":
        sys.exit(0 if push(sys.argv[2], sys.argv[3], *(sys.argv[4:5])) else 1)
    cmd = sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read()
    sys.stdout.buffer.write((run(cmd) + "\n").encode("utf-8", "replace"))
