# The agent (`vrxmod/agent`): serial status, network server, RTSP

The mod's helper program, [`tools/vrxmod_agent/`](../../tools/vrxmod_agent/README.md) (source files, process model, build). The boot hook starts it at every boot as `/usrdata/fpv/vrxmod/agent`. It has three ways in:

| Channel | Address | For |
|---|---|---|
| [Serial status](#serial-status) | The USB serial port, through files uploaded with the Caddx updater | The web app's Connect and Status tab: status, logs, the network access key. Needs no driver on the PC |
| [HTTP and WebSocket](#http-api) | `http://192.168.3.102:8080` | The web app's Live tab and `tools/vrx_http.py`: status, logs, files, commands, a terminal, H.264 video. Behind a key |
| [RTSP](#rtsp) | `rtsp://192.168.3.102/live.ch01` | VLC, ffmpeg and other players |

The network channels need the USB network link (RNDIS driver on Windows, see [tooling.md](../tooling.md#host-network-setup-for-the-vrx)). Serial stays the path that needs no driver. The plan and its reasons are in [next-steps.md](next-steps.md#1-network-server-in-the-mod-decided-2026-11-24).

Status: installed by the web app's Patch and working on the VRX ([measurements](#measured-on-the-vrx)).

## Serial status

None of the Caddx updater's commands returns file contents ([upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md)). The agent answers anyway, over the same serial port; the updater itself is not modified or restarted.

1. The host uploads `/tmp/vrxmod_req` (RAM) with the normal `0x72`/`0x73`/`0x74` sequence. The content is `vrxmod-req 1 <hex nonce>\n<status|dump>\nend\n`.
2. The agent notices the file through inotify. Without inotify it checks every 200 ms, and it also looks once a second as a safety net. Once the file is complete, it waits 300 ms (so the updater's `0x74` reply goes out first) and deletes the request.
3. It writes the answer straight to `/dev/ttyGS0`. The format is ASCII only, so tty output processing can't change it: `\r\nVMRSP1 <nonce> <length> <crc32 hex>\r\n`, then the payload in base64 with a CRLF every 76 characters, then `\r\nVMEND <nonce>\r\n`. The host sends nothing until the reply has arrived, so the updater stays idle meanwhile.
4. Payload: `@file <name> <bytes sent> <file size>\n<bytes>\n` per file (at most the newest 64 KB of each), or `@missing <name>\n`. The first file is `status`, with `key=value` lines:
   - from the boot hook's `/tmp/vrxmod/state`: boot number, USB mode setting and the mode running this boot, safeguard state, `LD_PRELOAD`;
   - process IDs of `ar_ldy_gnd`, `uvc_stream`, `dhcpd`, `telnetd` and `ar_fpv_upgrade`;
   - RTSP: `rtsp_server` (`agent`, `caddx` or `none`), `rtsp_port`, listening and client count (from `/proc/net/tcp`);
   - whether the webcam is in the USB gadget;
   - free memory (`mem_available_kb`) and CPU use over the last 10 s (`cpu_busy`, percent of all cores together, with `cpu_window` and `cpu_cores`). The load average (`loadavg`) is reported too, but it misleads on the VRX ([why](../stock/system-architecture.md#cpu-load-and-the-load-average));
   - the network server: `http_port`, `http_listening` and `http_token` (the access key).

   `status` adds `uvc_fault.txt` and `usb_mode.txt` (from `/usrdata/fpv/vrxmod`). `dump` also adds `events.log` and every log in `/tmp/vrxmod`.

A VRX without the agent never answers; the web app gives up after 4 s and reports that the mod isn't installed. Each request is one upload, so it leaves one file handle open in the updater until power-off (pitfall 9 in [upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md#pitfalls-all-handled-by-otra_clientpy)). The app reads only on Connect and Refresh.

The agent also cuts the RAM logs back to their newest 48 KB once they pass 96 KB, and logs process starts and exits to `agent.log` (quick check every second, full `/proc` scan every 10 s).

## Access

- **Key (HTTP only):** every request except `OPTIONS` and `/api/hello` needs `?token=<32 hex digits>`.
  - The agent makes a new random key (`/dev/urandom`) every time it starts, so at every boot.
  - It can only be read as `http_token=` in the serial status reply, or as root on the VRX (`/tmp/vrxmod/token`, mode 600).
  - So only someone with the USB cable and the serial port gets in.
- **Clients:** only `192.168.3.0/24` (the USB link) and `127.0.0.0/8`, for both servers. Others are refused at connect.
- **Why the key is needed:** WebSockets aren't covered by CORS, and a `file://` page has the origin `null`, which any site's sandboxed frame can also have. So any web page in the same browser could try to reach `192.168.3.102`. The key is what keeps those pages out.
- **RTSP has no key**, as Caddx's server had none: players such as VLC can't send one. It only gives out the video, and only on the USB cable.
- **CORS:** HTTP replies carry `Access-Control-Allow-Origin: *`, and the `OPTIONS` preflight answers Chrome's private-network check (`Access-Control-Allow-Private-Network: true`).

## HTTP API

| Request | What it does |
|---|---|
| `GET /api/hello` | `{"name":"vrxmod_agent","version":"3"}`, no key: shows that the server is there |
| `GET /api/status`, `GET /api/dump` | The same payload as the serial reply (`@file …` sections): status, or status plus all logs |
| `GET /api/file?path=/abs` | File contents. Regular files only (`/proc` files work) |
| `PUT /api/file?path=/abs[&mode=755]` | Writes the body to `<path>.vrxmod_part`, `fsync`, renames it over `<path>`. Atomic: a running program or library can be replaced safely. Keeps the old file's mode unless `mode=` is given. Reply `{"size":N,"crc32":"…"}`. Max 64 MB |
| `DELETE /api/file?path=/abs` | Deletes a file |
| `POST /api/exec[?timeout=30]` | Body = command for `/bin/sh -c`, run as root. Reply body: stdout+stderr (max 1 MB). Headers: `X-Exit-Code`, `X-Signal`, `X-Timed-Out`, `X-Truncated`. At the timeout (max 600 s), the command and its children are killed. Background jobs (`cmd &`) should redirect their output (`>/dev/null 2>&1`); the reply doesn't wait for them |
| `GET /api/term[?cols=&rows=]` | WebSocket: login shell on a pseudo-terminal. Binary frames carry terminal data both ways. A text frame `resize <cols> <rows>` resizes |
| `GET /api/video` | WebSocket: H.264 (Annex B) from the video encoder ([details](#video-source)). `503` if the encoder isn't running |

Each connection (HTTP or RTSP) runs in its own forked process (up to 10 at a time), so a slow or crashing request can't affect the serial status path or other connections.

## Video source

The mod's encoder library in `ar_ldy_gnd` (`vrxmod/h264.so`, see [webcam.md](webcam.md#architecture)) encodes the display picture on hardware encoder channel 12 into a ring buffer, `/dev/shm/vrx_h264`. There is one producer and several readers:

```mermaid
flowchart LR
    h264["h264.so in ar_ldy_gnd"] --> enc["encoder channel 12"] --> ring[("/dev/shm/vrx_h264<br/>8 frames")]
    ring --> uvc["uvc_stream"] --> phone["USB webcam (phone)"]
    ring --> api["agent /api/video"] --> web["web app Live tab (WebSocket)"]
    ring --> rtsp["agent RTSP"] --> vlc["VLC, ffmpeg"]
```

- **Encoding happens once,** however many viewers there are. Each extra viewer only copies frames: about 3% of one core.
- **Readers don't affect each other.** They take frames by sequence number without removing them. A slow reader falls behind on its own and skips to the next keyframe.
- **Encoder on demand:** readers send a heartbeat; the encoder runs only while someone watches.
- **Stream:** 1280×720, about 6 Mbit/s, a keyframe every second, about 29.4 fps.
- **Only while the library is loaded:** in the USB modes `both` and `rtsp`. In `off`, `/api/video` and RTSP's `DESCRIBE` answer `503`.
- **No signal:** while the goggles show the 1920×1080 no-signal logo, the encoder pauses and no frames come.

**WebSocket format (`/api/video`):** one binary frame per H.264 access unit: a 12-byte header (`le32` sequence, `le16` width, `le16` height, `u8` keyframe, 3 zero bytes), then the Annex B data. It starts at a keyframe; a text frame `idr` asks for one. In the browser, WebCodecs' `VideoDecoder` decodes Annex B directly (codec `avc1.…`, no `description`).

## RTSP

The agent's RTSP server ([`rtsp.c`](../../tools/vrxmod_agent/rtsp.c)) replaces Caddx's built-in one ([rtsp-server.md](../stock/rtsp-server.md)). Same address (`rtsp://192.168.3.102/live.ch01`; any path works), different source:

| | Caddx's server | The agent's server |
|---|---|---|
| Runs in | `ar_ldy_gnd`: a crash stops the goggle video | Its own process per viewer: a crash ends only that viewer's stream |
| Encoder | The DVR's channel: **the DVR stops recording** while someone watches | Channel 12: **the DVR keeps recording** |
| Stream | 1280×720, 20 fps, about 10 Mbit/s | The same as the webcam's: 1280×720, about 29.4 fps, about 6 Mbit/s |

**What it supports:**
- **Methods:** `OPTIONS`, `DESCRIBE`, `SETUP`, `PLAY`, `PAUSE`, `TEARDOWN`, and `GET_PARAMETER`/`SET_PARAMETER` as keep-alives.
- **Transport:** RTP over UDP to the client's ports (VLC's default) or interleaved in the RTSP TCP connection (`--rtsp-tcp` in VLC, `-rtsp_transport tcp` in ffmpeg).
- **SDP:** `DESCRIBE` waits up to 3 s for a keyframe, to announce `profile-level-id` and `sprop-parameter-sets`.
- **RTP packing:** H.264 per RFC 6184, packetization mode 1: one NAL unit per packet up to 1400 bytes, larger ones as FU-A fragments, with the marker bit on a picture's last packet.
- **Timestamps:** the ring carries no capture time, so the server makes a smoothed 90 kHz clock. Each picture is one frame (33.3 ms) or more after the previous one, and the clock follows the real rate.
- **RTCP:** a sender report right after `PLAY` and then every 5 s, on the same clock.
- **Session lifetime:** the session lasts as long as the RTSP TCP connection. A client that connects but doesn't play is dropped after 60 s.

**Watching in VLC:** Media → Open Network Stream → `rtsp://192.168.3.102/live.ch01`. VLC buffers a second by default, which adds up to about 2 s of delay; set *Show more options* → *Caching* to about 150 ms for less. The air unit must be powered and linked, or there are no frames.

**Port 554 and an older install:** the manual install's launcher (`librtsp_start.so`, [manual-install.md](manual-install.md#rtsp-launcher)) and early web-app versions (`vrxmod_rtsp.so`) started Caddx's server, which then needs port 554. The agent leaves the port to it while such a launcher is preloaded (from the boot hook's `preload=` line in `/tmp/vrxmod/state`; until that file exists, an installed launcher counts as loaded), and logs that. The current hook deletes `vrxmod_rtsp.so`.

## Measured on the VRX

| Case | Result |
|---|---|
| Idle (no clients) | **0.058% of one core** (7 ticks in 120 s, with CPU sampling), 1 wake-up/s, 1.3 MB resident |
| Serial status request (upload + inotify + reply), PC side | 0.6–0.9 s end to end |
| `PUT` / `GET` of an 8 MB file | 0.5 s / 0.4 s (about 16 MB/s), CRC and content identical |
| WebSocket video viewer | 29.3–29.6 fps, 1280×720, about 6 Mbit/s, no sequence gaps; all frames decoded by ffmpeg without errors. About 2.5% of one core |
| Live tab in Edge | First picture 0.23 s after Start, 29–30 fps (WebCodecs) |
| RTSP on port 554, ffmpeg over TCP and UDP | About 30 fps; packet timestamps 33–37 ms apart, always increasing; recordings decode without errors |
| RTSP, VLC 3 over UDP and TCP | Plays within about 50 ms of connecting, no picture errors |
| Two RTSP viewers (TCP + UDP) and one WebSocket viewer at once | All at full rate (29.5–29.6 fps). Each RTSP viewer's process about 3% of one core, the agent's main process 0.1% |
| Terminal | pty, `TERM=xterm-256color`, resize, Ctrl-C interrupts (0.2 s), `exit` closes the WebSocket immediately; no processes left over |
| `exec` | Exit codes, stderr, timeout kill (`sleep 10` with `timeout=2`: 2.0 s), background job returned in 0.02 s |
| Refusals | No key / wrong key: 403. Missing file 404, directory and device 400, relative path 400 |

Dates: 2026-11-24 and 25; the agent ran from RAM at first, then installed by Patch (`test_on_device.py`: 30 of 30 checks). ffmpeg's own quirks, not the stream: it gives the first two pictures of any RTSP stream the same time (Caddx's server included), and copying the stream into mp4 stores time in 1/30 s units, which produces a few "non monotonically increasing dts" warnings.

Not tested yet: the webcam streamer and a network viewer at the same time; the inotify fallback (inotify is available).

How the idle cost stays low: the request file is noticed by inotify, not polling; the process watch checks the known PIDs once a second (one `kill(pid, 0)` each), with the full `/proc` scan every 10 s or when a known process is gone; the CPU sample is one read of `/proc/stat` in the same wake-up; the servers wait in `poll` until a client connects.

## Client: `tools/vrx_http.py`

```
python tools/vrx_http.py token                     # read the key over serial (cached)
python tools/vrx_http.py run "ps; df -h"           # exits with the command's exit code (124 on timeout)
python tools/vrx_http.py push <local> <remote> [mode]
python tools/vrx_http.py pull <remote> <local>
python tools/vrx_http.py term                      # interactive shell, Ctrl-] quits
python tools/vrx_http.py video out.h264 10         # 10 s of the encoder's H.264
```

It needs `pyserial` for the key, and the COM port free at that moment (disconnect the web app first). When the VRX refuses a cached key (after a reboot), it reads a new one over serial. The cache avoids repeating the upload.

To check every function of a running agent: `python tools/vrxmod_agent/test_on_device.py` (30 checks; RTSP needs ffmpeg, e.g. `pip install imageio-ffmpeg`).

## Running it by hand (testing)

From a shell on the VRX, a second copy can run from RAM without touching the installed one, with its own log folder and ports:

```
VRXMOD_VL=/tmp/vrxmod_test/vl VRXMOD_HTTP_PORT=8081 VRXMOD_RTSP_PORT=0 VRXMOD_REQ=/tmp/vrxmod_test/req setsid /tmp/vrxmod_test/agent </dev/null >/dev/null 2>&1 &
```

Only one agent runs per log folder (lock file). Setting `VRXMOD_RTSP_PORT` serves RTSP on that port even while Caddx's server is loaded; `0` turns RTSP off. Other overrides: `VRXMOD_VM` (the mod's folder), `VRXMOD_TTY`, `VRXMOD_SHM`.
