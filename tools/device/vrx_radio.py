"""Reads the VRX radio's status from Artosyn's radio daemon (daemon_sdio, TCP port 50000), read-only.

The daemon listens on all interfaces, so this runs on the PC over the USB network; no mod needed.
Protocol and fields: docs/stock/radio.md. Only read requests are sent (test, list, select, system
info, status, MCS/throughput, transmit power, channel table): nothing that sets or configures the radio.

Usage:
  python tools/device/vrx_radio.py [status]          link, video channel, MCS, throughput, uplink, power (default)
  python tools/device/vrx_radio.py watch [seconds]   repeat the status every few seconds (default 2), Ctrl-C stops
  python tools/device/vrx_radio.py channels          the radio's channel table, with the current channel marked
  python tools/device/vrx_radio.py info              the radio's system info (software, firmware, hardware, uptime)
  python tools/device/vrx_radio.py raw               the status reply as hex, for working out more fields
Environment: VRX_RADIO (default 192.168.3.102:50000).
"""
import os
import socket
import struct
import sys
import time

HOST, PORT = (os.environ.get("VRX_RADIO", "192.168.3.102:50000").split(":") + ["50000"])[:2]

BB_GET_STATUS = 0x01000000
BB_GET_MCS = 0x01000006  # in u16 1; out: MCS+2 @0, throughput kbps u32 @4
BB_GET_POWER = 0x01000008  # in u8 direction (0 = transmit); out: direction, dBm
BB_GET_SCAN_RESULT = 0x0100000A  # out: count @0, current index @3, count x u32 kHz from @4
BB_GET_QUALITY = 0x0100006B  # in 4 bytes (ignored); status -1 while the link is down. @0x52: signal level, probably -dBm
BB_GET_SYS_INFO = 0x01000069
BB_RPC_GET_LIST = 0x0A000000
BB_RPC_SEL_ID = 0x0A000001
BB_RPC_TEST = 0x0A000005

BW = {0: "1.25 MHz", 1: "2.5 MHz", 2: "5 MHz", 3: "10 MHz", 4: "20 MHz", 5: "40 MHz"}
ROLE = {0: "AP (sky)", 1: "DEV (ground)"}
LINK = {0: "not connected", 2: "connected"}


# ---- protocol: 0xAA | len u32 LE | request u32 BE | message u32 BE | status i32 BE | ~xor | payload | 0xBB ----

def frame(req, msg, payload=b""):
    head = b"\xaa" + struct.pack("<I", len(payload)) + struct.pack(">IIi", req, msg, 0)
    x = 0xFF
    for c in head:
        x ^= c
    return head + bytes([x]) + payload + b"\xbb"


def recv_frame(s):
    buf = b""
    while len(buf) < 18 or len(buf) < 19 + struct.unpack_from("<I", buf, 1)[0]:
        d = s.recv(4096)
        if not d:
            raise ConnectionError("the radio daemon closed the connection")
        buf += d
        if buf[0] != 0xAA:
            raise ValueError("not a reply frame: %r" % buf[:18])
    n = struct.unpack_from("<I", buf, 1)[0]
    req, msg, sta = struct.unpack_from(">IIi", buf, 5)
    if buf[18 + n] != 0xBB:
        raise ValueError("reply frame without its end byte")
    return req, sta, buf[18:18 + n]


class Radio:
    def __init__(self, work_id=None):
        try:
            self.s = socket.create_connection((HOST, int(PORT)), timeout=5)
        except OSError as e:
            sys.exit("cannot reach the radio daemon at %s:%s: %s (USB network link up?)" % (HOST, PORT, e))
        if work_id is not None:
            self.id = work_id
            sta = self.call(BB_RPC_SEL_ID)[0]
            if sta < 0:
                sys.exit("the daemon refused radio %d (status %d)" % (work_id, sta))
        else:
            self.id = 0

    def call(self, req, payload=b""):
        self.s.sendall(frame(req, self.id, payload))
        r, sta, p = recv_frame(self.s)
        if r != req:
            raise ValueError("reply to request 0x%08x has id 0x%08x" % (req, r))
        return sta, p

    def close(self):
        self.s.close()


def work_ids():
    r = Radio()
    if r.call(BB_RPC_TEST)[0] != 0:
        sys.exit("the radio daemon didn't pass the test request")
    _, p = r.call(BB_RPC_GET_LIST)
    r.close()
    ids = [struct.unpack_from("<I", p, i)[0] for i in range(0, len(p) // 4 * 4, 4)]
    if not ids:
        sys.exit("the radio daemon lists no radio")
    return ids


def read_status(wid):
    r = Radio(wid)
    sta, p = r.call(BB_GET_STATUS, struct.pack("<H", 0x3FFF))
    r.close()
    if sta < 0 or len(p) < 258:
        sys.exit("status request failed (status %d, %d bytes)" % (sta, len(p)))
    return p


def read_extra(wid):
    """throughput, transmit power and the channel table (None where a request fails)"""
    r = Radio(wid)
    out = {"kbps": None, "tx_dbm": None, "channels": None, "chan_index": None, "level": None, "errs": None}
    sta, p = r.call(BB_GET_QUALITY, b"\0\0\0\0")
    if sta >= 0 and len(p) >= 0x54:
        out["level"] = p[0x52]  # rose from ~25 to 60-70 with the air unit's antenna covered
        out["errs"] = struct.unpack_from("<I", p, 0x4C)[0]  # rose too while covered: errors per interval?
    sta, p = r.call(BB_GET_MCS, struct.pack("<H", 1))
    if sta >= 0 and len(p) >= 8:
        out["kbps"] = struct.unpack_from("<I", p, 4)[0]
    sta, p = r.call(BB_GET_POWER, b"\x00")
    if sta >= 0 and len(p) >= 2:
        out["tx_dbm"] = p[1]
    sta, p = r.call(BB_GET_SCAN_RESULT)
    if sta >= 0 and len(p) >= 4 and 4 + 4 * p[0] <= len(p):
        out["channels"] = [struct.unpack_from("<I", p, 4 + 4 * i)[0] / 1000 for i in range(p[0])]
        out["chan_index"] = p[3]
    r.close()
    return out


def phy(p, off):
    """12 bytes of user transmit or receive parameters"""
    return {"mcs": p[off], "bw": BW.get(p[off + 5], "code %d" % p[off + 5]), "unknown6": p[off + 6],
            "mhz": struct.unpack_from("<I", p, off + 8)[0] / 1000}


def decode(p):
    link, code = p[252], p[253]
    return {
        "role": ROLE.get(p[0], p[0]),
        "link": LINK.get(link, "state %d" % link),
        "video_mcs": "MCS %d" % (code - 2) if link == 2 and code >= 2 else "none (code %d)" % code,
        "video": phy(p, 216),  # user 8 receive: the video downlink
        "uplink": phy(p, 12),  # user 0 transmit: the uplink to the drone
        "mac": ":".join("%02x" % c for c in p[6:10]),
    }


def show(st, ex, compact=False):
    v, u = st["video"], st["uplink"]
    rate = "%.1f Mbit/s" % (ex["kbps"] / 1000) if ex["kbps"] is not None else "?"
    dbm = "%d dBm" % ex["tx_dbm"] if ex["tx_dbm"] is not None else "?"
    level = "-%d dBm?" % ex["level"] if ex["level"] is not None else "-"
    if compact:
        print("%s  %-13s  video %8.3f MHz %-8s %-15s %11s  signal %-9s  uplink %8.3f MHz %s" % (
            time.strftime("%H:%M:%S"), st["link"], v["mhz"], v["bw"], st["video_mcs"], rate, level, u["mhz"], dbm), flush=True)
        return
    print("radio:     %s, MAC %s" % (st["role"], st["mac"]))
    print("link:      %s" % st["link"])
    print("video:     %.3f MHz, %s, %s, %s%s" % (v["mhz"], v["bw"], st["video_mcs"], rate,
                                                "" if st["link"] == "connected" else "  (searching: the frequency changes)"))
    if ex["level"] is not None:
        print("signal:    level %d, probably -%d dBm (higher = weaker); error-like count %d" % (ex["level"], ex["level"], ex["errs"]))
    else:
        print("signal:    - (the quality request only answers while the link is up)")
    print("uplink:    %.3f MHz, %s, MCS %d, transmit power %s" % (u["mhz"], u["bw"], u["mcs"], dbm))
    if ex["channels"]:
        print("channels:  %d, %.0f-%.0f MHz; current index %s" % (len(ex["channels"]), min(ex["channels"]), max(ex["channels"]), ex["chan_index"]))



def main(argv):
    cmd = argv[0] if argv else "status"
    if cmd not in ("status", "watch", "info", "raw", "channels"):
        sys.exit(__doc__)
    wid = work_ids()[0]
    if cmd == "info":
        r = Radio(wid)
        sta, p = r.call(BB_GET_SYS_INFO)
        r.close()
        if sta < 0 or len(p) < 136:
            sys.exit("system info request failed (status %d)" % sta)
        up = struct.unpack_from("<Q", p, 0)[0] / 1000
        name = ("compiled", "software", "hardware", "firmware")
        print("uptime:    %.1f s" % up)
        for k, o in zip(name, (8, 40, 72, 104)):
            print("%-10s %s" % (k + ":", p[o:o + 32].split(b"\0")[0].decode(errors="replace")))
    elif cmd == "raw":
        p = read_status(wid)
        for o in range(0, len(p), 16):
            print("%03x  %s" % (o, p[o:o + 16].hex(" ")))
    elif cmd == "status":
        show(decode(read_status(wid)), read_extra(wid))
    elif cmd == "channels":
        ex = read_extra(wid)
        if not ex["channels"]:
            sys.exit("the channel table request failed")
        for i, mhz in enumerate(ex["channels"]):
            print("%2d  %8.3f MHz%s" % (i, mhz, "  <- current" if i == ex["chan_index"] else ""))
    else:
        every = float(argv[1]) if len(argv) > 1 else 2.0
        try:
            while True:
                show(decode(read_status(wid)), read_extra(wid), compact=True)
                time.sleep(every)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main(sys.argv[1:])
