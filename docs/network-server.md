# Network servers of the agent (HTTP on 8080, RTSP on 554)

The mod's agent ([`tools/vrxmod_agent/`](../tools/vrxmod_agent/README.md): source files, process model, build) has two servers on the USB network link (RNDIS, VRX at `192.168.3.102`):

| Server | Address | For |
|---|---|---|
| HTTP and WebSocket | `http://192.168.3.102:8080` | The web app and `tools/vrx_http.py`: status, logs, files, commands, a terminal (replacing telnet), H.264 video. Behind a token |
| RTSP | `rtsp://192.168.3.102/live.ch01` | VLC, ffmpeg and other players. Replaces Caddx's built-in RTSP server ([below](#rtsp)) |

The plan and its reasons are in [next-steps.md](next-steps.md#1-network-server-in-the-mod-decided-2026-11-24).

Status: **tested on the VRX** on 2026-11-24, running from `/tmp` without installing (results below). The web app doesn't use them yet.

The same process still answers the serial status requests ([upgrade-serial-protocol.md](upgrade-serial-protocol.md#reading-back-the-mods-status-agent)). Serial stays the path that needs no driver: Patch, Restore, USB mode and status. The servers need the RNDIS driver on Windows (see [tooling.md](tooling.md#host-network-setup-for-the-vrx)).

## Access

- **Token (HTTP only):** every request except `OPTIONS` and `/api/hello` needs `?token=<32 hex digits>`.
  - The agent makes a new random token (`/dev/urandom`) every time it starts, so at every boot.
  - It can only be read as `http_token=` in the serial status reply, or as root on the VRX (`/tmp/vrxmod/token`, mode 600).
  - So only someone with the USB cable and the serial port gets in.
- **Clients:** only `192.168.3.0/24` (the USB link) and `127.0.0.0/8`, for both servers. Others are refused at connect.
- **Why the token is needed:** WebSockets aren't covered by CORS, and a `file://` page has the origin `null`, which any site's sandboxed frame can also have. So any web page in the same browser could try to reach `192.168.3.102`. The token is what keeps those pages out.
- **RTSP has no token**, as Caddx's server had none: players such as VLC can't send one. It only gives out the video, and only on the USB cable.
- **CORS:** HTTP replies carry `Access-Control-Allow-Origin: *`, and the `OPTIONS` preflight answers Chrome's private-network check (`Access-Control-Allow-Private-Network: true`).

## HTTP API

| Request | What it does |
|---|---|
| `GET /api/hello` | `{"name":"vrxmod_agent","version":"3"}`, no token: shows that the server is there |
| `GET /api/status`, `GET /api/dump` | The same payload as the serial reply (`@file …` sections): status, or status plus all logs |
| `GET /api/file?path=/abs` | File contents. Regular files only (`/proc` files work) |
| `PUT /api/file?path=/abs[&mode=755]` | Writes the body to `<path>.vrxmod_part`, `fsync`, renames it over `<path>`. Atomic: a running program or library can be replaced safely. Keeps the old file's mode unless `mode=` is given. Reply `{"size":N,"crc32":"…"}`. Max 64 MB |
| `DELETE /api/file?path=/abs` | Deletes a file |
| `POST /api/exec[?timeout=30]` | Body = command for `/bin/sh -c`, run as root. Reply body: stdout+stderr (max 1 MB). Headers: `X-Exit-Code`, `X-Signal`, `X-Timed-Out`, `X-Truncated`. At the timeout (max 600 s), the command and its children are killed. Background jobs (`cmd &`) should redirect their output (`>/dev/null 2>&1`); the reply doesn't wait for them |
| `GET /api/term[?cols=&rows=]` | WebSocket: login shell on a pseudo-terminal. Binary frames carry terminal data both ways. A text frame `resize <cols> <rows>` resizes |
| `GET /api/video` | WebSocket: H.264 (Annex B) from the webcam encoder ([details](#video-source)). `503` if the encoder isn't running |

Each connection (HTTP or RTSP) runs in its own forked process (up to 10 at a time), so a slow or crashing request can't affect the serial status path or other connections.

## Video source

The H.264 library in `ar_ldy_gnd` (`vrxmod_h264.so`) encodes the display picture on hardware encoder channel 12 into a ring buffer, `/dev/shm/vrx_h264`. There is one producer and several readers:

```
vrxmod_h264.so (in ar_ldy_gnd) → encoder channel 12 → /dev/shm/vrx_h264 (8 frames)
                                                        ├─ uvc_stream        → USB webcam (phone)
                                                        ├─ agent /api/video  → web app (WebSocket)
                                                        └─ agent RTSP        → VLC, ffmpeg
```

- **Encoding happens once,** however many viewers there are. Each extra viewer only copies frames: about 3% of one core.
- **Readers don't affect each other.** They take frames by sequence number without removing them. A slow reader falls behind on its own and skips to the next keyframe.
- **Encoder on demand:** readers send a heartbeat; the encoder runs only while someone watches.
- **Stream:** 1280×720, about 6 Mbit/s, a keyframe every second, about 29.4 fps.
- **Only while the library is loaded:** today in the USB modes with the webcam (`both`, `uvc`). In the others, `/api/video` answers `503` and RTSP's `DESCRIBE` answers `503`.
- **No signal:** while the goggles show the 1920×1080 no-signal logo, the encoder pauses and no frames come.

**WebSocket format (`/api/video`):** one binary frame per H.264 access unit: a 12-byte header (`le32` sequence, `le16` width, `le16` height, `u8` keyframe, 3 zero bytes), then the Annex B data. It starts at a keyframe; a text frame `idr` asks for one. In the browser, WebCodecs' `VideoDecoder` decodes Annex B directly (codec `avc1.…`, no `description`).

## RTSP

The agent's RTSP server ([`rtsp.c`](../tools/vrxmod_agent/rtsp.c)) replaces Caddx's built-in one ([rtsp-streaming.md](rtsp-streaming.md)). Same address (`rtsp://192.168.3.102/live.ch01`; any path works), different source:

| | Caddx's server (older installs, `vrxmod_rtsp.so`) | The agent's server |
|---|---|---|
| Runs in | `ar_ldy_gnd`: a crash stops the goggle video | Its own process per viewer: a crash ends only that viewer's stream |
| Encoder | The DVR's channel: **the DVR stops recording** while someone watches | Channel 12, the webcam's: **the DVR keeps recording** |
| Stream | (see [rtsp-streaming.md](rtsp-streaming.md)) | The same as the webcam's: 1280×720, about 29.4 fps, about 6 Mbit/s |

**What it supports:**
- **Methods:** `OPTIONS`, `DESCRIBE`, `SETUP`, `PLAY`, `PAUSE`, `TEARDOWN`, and `GET_PARAMETER`/`SET_PARAMETER` as keep-alives.
- **Transport:** RTP over UDP to the client's ports (VLC's default) or interleaved in the RTSP TCP connection (`--rtsp-tcp` in VLC, `-rtsp_transport tcp` in ffmpeg).
- **SDP:** `DESCRIBE` waits up to 3 s for a keyframe, to announce `profile-level-id` and `sprop-parameter-sets`.
- **RTP packing:** H.264 per RFC 6184, packetization mode 1: one NAL unit per packet up to 1400 bytes, larger ones as FU-A fragments, with the marker bit on a picture's last packet.
- **Timestamps:** the ring carries no capture time, so the server makes a smoothed 90 kHz clock. Each picture is one frame (33.3 ms) or more after the previous one, and the clock follows the real rate.
- **RTCP:** a sender report right after `PLAY` and then every 5 s, on the same clock.
- **Session lifetime:** the session lasts as long as the RTSP TCP connection. A client that connects but doesn't play is dropped after 60 s.

**Port 554 while Caddx's server is loaded:** an older install preloads `vrxmod_rtsp.so` in the `both`/`rtsp` modes. Its server then needs port 554, so the agent leaves the port alone and logs that. It decides from the boot hook's `preload=` line in `/tmp/vrxmod/state`; until that file exists, an installed `vrxmod_rtsp.so` counts as loaded. The status reports who serves RTSP as `rtsp_server=agent|caddx|none`, along with `rtsp_port`.

## Measured on the VRX (2026-11-24)

| Case | Result |
|---|---|
| Idle (no clients) | **0.044% of one core** (4 ticks in 90.8 s), 1 wake-up/s, 1.3 MB resident |
| Serial status request (upload + inotify + reply), PC side | 0.6–0.9 s end to end |
| `PUT` / `GET` of an 8 MB file | 0.5 s / 0.4 s (about 16 MB/s), CRC and content identical |
| WebSocket video viewer | 29.3–29.6 fps, 1280×720, about 6 Mbit/s, no sequence gaps. 235 frames all decoded by ffmpeg with no errors. About 2.5% of one core |
| RTSP, ffmpeg over TCP and UDP | 29.8 fps; packet timestamps 33–37 ms apart, always increasing; recordings decode without errors |
| RTSP, VLC 3 over UDP and TCP | Plays within about 50 ms of connecting; 351–352 frames in 12 s, decoded without picture errors |
| Two RTSP viewers (TCP + UDP) and one WebSocket viewer at once | All at full rate (29.5–29.6 fps). Each RTSP viewer's process about 3% of one core, the agent's main process 0.1% |
| Terminal | pty, `TERM=xterm-256color`, resize, Ctrl-C interrupts (0.2 s), `exit` closes the WebSocket immediately; no processes left over |
| `exec` | Exit codes, stderr, timeout kill (`sleep 10` with `timeout=2`: 2.0 s), background job returned in 0.02 s |
| Refusals | No token / wrong token: 403. Missing file 404, directory and device 400, relative path 400 |
| Port 554 rule | With Caddx's RTSP loaded (old install), the agent logged it and left port 554 alone |

RTSP was tested on port 8554 (`VRXMOD_RTSP_PORT`), because Caddx's server still had 554 on the test VRX. ffmpeg's own quirks, not the stream:
- it gives the first two pictures of any RTSP stream the same time, Caddx's server included;
- copying the stream into mp4 stores time in 1/30 s units, which produces a few "non monotonically increasing dts" warnings.

Not tested yet:
- the agent started by the boot hook (it was started by hand from `/tmp`);
- the webcam streamer and a network viewer at the same time;
- RTSP on port 554 (needs Caddx's server out of the way: the web app step);
- the inotify fallback (inotify was available).

How the idle cost stays low:
- The request file is noticed by inotify, not by polling.
- The process watch checks the known PIDs once a second (one `kill(pid, 0)` each). The full `/proc` scan runs every 10 s, or at once when a known process is gone.
- The servers wait in `poll` with nothing to do until a client connects.

## Client: `tools/vrx_http.py`

```
python tools/vrx_http.py token                     # read the token over serial (cached)
python tools/vrx_http.py run "ps; df -h"           # exits with the command's exit code (124 on timeout)
python tools/vrx_http.py push <local> <remote> [mode]
python tools/vrx_http.py pull <remote> <local>
python tools/vrx_http.py term                      # interactive shell, Ctrl-] quits
python tools/vrx_http.py video out.h264 10         # 10 s of the webcam encoder's H.264
```

It needs `pyserial` for the token. When the VRX refuses a cached token (after a reboot), it reads a new one over serial. Every serial token read is one upload, so the updater leaks one file handle each time (pitfall 9 in [upgrade-serial-protocol.md](upgrade-serial-protocol.md)). The cache avoids repeating it.

To check every function of a running agent: `python tools/vrxmod_agent/test_on_device.py` (30 checks; RTSP needs ffmpeg, e.g. `pip install imageio-ffmpeg`).

## Running it by hand (testing)

From a telnet shell, without installing (RAM only, gone at power-off), with its own log folder so an installed agent isn't affected:

```
VRXMOD_VL=/tmp/vrxmod_test/vl VRXMOD_RTSP_PORT=8554 setsid /tmp/vrxmod_test/vrxmod_agent </dev/null >/dev/null 2>&1 &
```

Only one agent runs per log folder (lock file). Port 8080 is shared, so stop an installed agent first, or set `VRXMOD_HTTP_PORT`. Setting `VRXMOD_RTSP_PORT` serves RTSP on that port even while Caddx's server is loaded; `0` turns RTSP off. Other overrides: `VRXMOD_VM`, `VRXMOD_REQ`, `VRXMOD_TTY`, `VRXMOD_SHM`.
