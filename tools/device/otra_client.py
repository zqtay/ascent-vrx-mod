"""Client for the ar_fpv_upgrade serial protocol on the Caddx Ascent VRX USB serial port (/dev/ttyGS0).

Reverse engineered from usr/bin/ar_fpv_upgrade (firmware 18.21.10, handler at 0x438908).

Frame = 0x24-byte header + payload, all little endian:
  +0x00 u32  'OTRA' magic (not validated by the device)
  +0x04 u16  0x0cdc
  +0x06 u16  2
  +0x08 u16  id (echoed back in replies)
  +0x0c u32  command
  +0x10 u16  format (must be 2)
  +0x12 u16  0
  +0x14 u32  payload length
  +0x18 u32  seq (echoed; 0x74 skips a chunk whose seq equals the previous one)
  +0x1c u32  0
  +0x20 u32  crc32 (zlib) of header-with-crc-zeroed + payload

Commands used here:
  0x3c  device info (len 0)                       -> JSON-ish info reply
  0x72  start upload session (len 0)              -> resets byte counter; starts the updater's chirp (docs/stock/pwm.md)
  0x73  open file: payload 0x148 bytes             -> fopen(path, "wb+") with NO path restriction
        +0x00 [0x32] unused here, +0x40 u32 size, +0x44 u32 0, +0x48 char path[256]
  0x74  file data chunk (payload = bytes)          -> fwrite + fflush

Usage:
  python tools/device/otra_client.py COM7 info
  python tools/device/otra_client.py COM7 put <local_file> <absolute_remote_path>
"""
import struct
import sys
import time
import zlib

import serial  # pyserial

HDR = 0x24


def build(cmd, payload=b"", seq=0, ident=0):
    hdr = bytearray(struct.pack("<4sHHHHIHHIIII", b"OTRA", 0x0CDC, 2, ident, 0,
                                cmd, 2, 0, len(payload), seq, 0, 0))
    assert len(hdr) == HDR
    struct.pack_into("<I", hdr, 0x20, zlib.crc32(bytes(hdr) + payload))
    return bytes(hdr) + payload


def send(port, frame):
    # The device reads the 0x24-byte header with ONE non-blocking read() and no retry,
    # so make sure the header arrives on its own and complete before the payload.
    port.write(frame[:HDR])
    port.flush()
    time.sleep(0.03)
    if len(frame) > HDR:
        port.write(frame[HDR:])
        port.flush()


def read_frame(port, timeout=5.0):
    port.timeout = timeout
    hdr = port.read(HDR)
    if len(hdr) < HDR:
        raise TimeoutError("no reply (got %d bytes: %r)" % (len(hdr), hdr))
    cmd, fmt, _, length, seq, _, crc = struct.unpack_from("<IHHIIII", hdr, 0x0C)
    payload = port.read(length)
    z = bytearray(hdr)
    z[0x20:0x24] = b"\0" * 4
    ok = zlib.crc32(bytes(z) + payload) == crc
    return {"cmd": cmd, "fmt": fmt, "len": length, "seq": seq, "crc_ok": ok, "payload": payload}


def show(r):
    p = r["payload"]
    print("  reply cmd=%#x len=%d seq=%d crc_ok=%s" % (r["cmd"], r["len"], r["seq"], r["crc_ok"]))
    print("  hex :", p[:48].hex(" "))
    words = [s.decode("ascii") for s in p.split(b"\0") if len(s) >= 2 and all(32 <= c < 127 for c in s)]
    print("  text:", " | ".join(words))
    return b"OK" in p


def cmd_info(port):
    send(port, build(0x3C))
    show(read_frame(port))


def cmd_put(port, local, remote, chunk=512):
    data = open(local, "rb").read()
    rp = remote.encode()
    if len(rp) >= 256:
        sys.exit("remote path too long")
    payload = bytearray(0x148)
    struct.pack_into("<II", payload, 0x40, len(data), 0)
    payload[0x48:0x48 + len(rp)] = rp
    print("open %s (%d bytes)" % (remote, len(data)))
    # unique seq numbers: a 0x74 chunk whose seq equals the previous one is acked but NOT written
    seq = 0x10000 + (int(time.time()) & 0xFFFF) * 0x100
    # 0x72 = start session: resets the byte counter (cursize). Without it the counter carries over
    # from the previous upload and chunks past the declared size are silently not written.
    send(port, build(0x72, b"", seq=seq))
    r = read_frame(port)
    if r["cmd"] != 0x72 or b"OK" not in r["payload"]:
        show(r)
        sys.exit("session start (0x72) failed")
    seq += 1
    time.sleep(0.05)
    send(port, build(0x73, bytes(payload), seq=seq))
    if not show(read_frame(port)):
        sys.exit("open failed")
    n = 0
    for off in range(0, len(data), chunk):
        seq += 1
        part = data[off:off + chunk]
        time.sleep(0.02)
        send(port, build(0x74, part, seq=seq))
        r = read_frame(port)
        p = r["payload"]
        # 0x74 reply: +4 cursize, +8 imgsize, +0xc status, +0x10 "OK"
        cur = struct.unpack_from("<I", p, 4)[0] if len(p) >= 16 else -1
        if not r["crc_ok"] or r["cmd"] != 0x74 or b"OK" not in p or cur != off + len(part):
            show(r)
            sys.exit("chunk at %#x failed (device cursize=%s, expected %#x)" % (off, cur, off + len(part)))
        n += 1
    show(r)
    print("done: %d bytes in %d chunk(s), device confirmed size. Wait ~60 s before power-cycling so it reaches flash." % (len(data), n))


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    with serial.Serial(sys.argv[1], 115200, timeout=5) as port:
        port.reset_input_buffer()
        if sys.argv[2] == "info":
            cmd_info(port)
        elif sys.argv[2] == "put" and len(sys.argv) == 5:
            cmd_put(port, sys.argv[3], sys.argv[4])
        else:
            sys.exit(__doc__)
