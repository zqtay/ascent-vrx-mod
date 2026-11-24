# Network server (`vrxmod_agent`, port 8080)

The mod's agent ([`tools/vrxmod_agent/`](../tools/vrxmod_agent/README.md): source files, process model, build) serves HTTP and WebSocket on the USB network link (RNDIS). The address is `http://192.168.3.102:8080`. It is meant to replace telnet: commands, files and a terminal, all behind a token, plus the webcam's H.264 for viewing in the web app. The plan and its reasons are in [next-steps.md](next-steps.md#1-network-server-in-the-mod-decided-2026-11-24).

Status: **tested on the VRX** on 2026-11-24, running from `/tmp` without installing (results below). The web app doesn't use it yet.

The same process still answers the serial status requests ([upgrade-serial-protocol.md](upgrade-serial-protocol.md#reading-back-the-mods-status-agent)). Serial stays the path that needs no driver: Patch, Restore, USB mode and status. The server needs the RNDIS driver on Windows (see [tooling.md](tooling.md#host-network-setup-for-the-vrx)).

## Access

- **Token:** every request except `OPTIONS` and `/api/hello` needs `?token=<32 hex digits>`.
  - The agent makes a new random token (`/dev/urandom`) every time it starts, so at every boot.
  - It can only be read as `http_token=` in the serial status reply, or as root on the VRX (`/tmp/vrxmod/token`, mode 600).
  - So only someone with the USB cable and the serial port gets in.
- **Clients:** only `192.168.3.0/24` (the USB link) and `127.0.0.0/8`. Others are refused at connect.
- **Why the token is needed:** WebSockets aren't covered by CORS, and a `file://` page has the origin `null`, which any site's sandboxed frame can also have. So any web page in the same browser could try to reach `192.168.3.102`. The token is what keeps those pages out.
- **CORS:** replies carry `Access-Control-Allow-Origin: *`, and the `OPTIONS` preflight answers Chrome's private-network check (`Access-Control-Allow-Private-Network: true`).

## API

| Request | What it does |
|---|---|
| `GET /api/hello` | `{"name":"vrxmod_agent","version":"2"}`, no token: shows that the server is there |
| `GET /api/status`, `GET /api/dump` | The same payload as the serial reply (`@file …` sections): status, or status plus all logs |
| `GET /api/file?path=/abs` | File contents. Regular files only (`/proc` files work) |
| `PUT /api/file?path=/abs[&mode=755]` | Writes the body to `<path>.vrxmod_part`, `fsync`, renames it over `<path>`. Atomic: a running program or library can be replaced safely. Keeps the old file's mode unless `mode=` is given. Reply `{"size":N,"crc32":"…"}`. Max 64 MB |
| `DELETE /api/file?path=/abs` | Deletes a file |
| `POST /api/exec[?timeout=30]` | Body = command for `/bin/sh -c`, run as root. Reply body: stdout+stderr (max 1 MB). Headers: `X-Exit-Code`, `X-Signal`, `X-Timed-Out`, `X-Truncated`. At the timeout (max 600 s), the command and its children are killed. Background jobs (`cmd &`) should redirect their output (`>/dev/null 2>&1`); the reply doesn't wait for them |
| `GET /api/term[?cols=&rows=]` | WebSocket: login shell on a pseudo-terminal. Binary frames carry terminal data both ways. A text frame `resize <cols> <rows>` resizes |
| `GET /api/video` | WebSocket: H.264 (Annex B) from the webcam encoder ([details](#video)). `503` if the encoder isn't running |

Each connection runs in its own forked process (up to 8 at a time), so a slow or crashing request can't affect the serial status path or other connections.

## Video

The H.264 library in `ar_ldy_gnd` (`vrxmod_h264.so`) already encodes the display picture on encoder channel 12 into a ring buffer, `/dev/shm/vrx_h264`, for the webcam. The server reads the same ring. Readers take frames by sequence number without consuming them, so the webcam streamer and any number of video viewers can read at the same time.

- **One binary frame per H.264 access unit:** a 12-byte header (`le32` sequence, `le16` width, `le16` height, `u8` keyframe, 3 zero bytes), then the Annex B data.
- **Start and recovery:** it starts at a keyframe. If a viewer falls behind the 8-frame ring, the server skips to the next keyframe and requests one. A text frame `idr` also requests a keyframe.
- **Encoder on demand:** while a viewer is connected, the server keeps the encoder running through the ring's heartbeat, the same way the webcam streamer does when a phone reads it.
- **Encoder:** 1280×720, about 6 Mbit/s, a keyframe every second.
- **Only with the webcam encoder:** the H.264 library is loaded only in the USB modes with the webcam (`both`, `uvc`). In `rtsp` and `off` mode the server answers `503`.
- **No signal:** while the goggles show the 1920×1080 no-signal logo, the encoder pauses and no frames come.

In the browser, WebCodecs' `VideoDecoder` can decode Annex B directly (codec `avc1.…`, no `description`).

## Measured on the VRX (2026-11-24)

| Case | Result |
|---|---|
| Idle (no clients) | **0.044% of one core** (4 ticks in 90.8 s), 1 wake-up/s, 1.3 MB resident |
| Serial status request (upload + inotify + reply), PC side | 0.9 s end to end |
| `PUT` / `GET` of an 8 MB file | 0.5 s / 0.4 s (about 16 MB/s), CRC and content identical |
| Video viewer | 29.3–29.4 fps, 1280×720, about 6 Mbit/s, no sequence gaps. 235 frames all decoded by ffmpeg with no errors. The viewer process used about 2.5% of one core, the agent's main process 0 |
| Terminal | pty, `TERM=xterm-256color`, resize, Ctrl-C interrupts (0.2 s), `exit` closes the WebSocket immediately; no processes left over |
| `exec` | Exit codes, stderr, timeout kill (`sleep 10` with `timeout=2`: 2.1 s), background job returned in 0.15 s |
| Refusals | No token / wrong token: 403. Missing file 404, directory and device 400, relative path 400 |

Not tested yet:
- the agent started by the boot hook (it was started by hand from `/tmp`);
- the webcam streamer and a video viewer at the same time;
- the inotify fallback (inotify was available).

How the idle cost stays low:
- The request file is noticed by inotify, not by polling.
- The process watch checks the known PIDs once a second (one `kill(pid, 0)` each). The full `/proc` scan runs every 10 s, or at once when a known process is gone.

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

## Running it by hand (testing)

From a telnet shell, without installing (RAM only, gone at power-off), with its own log folder so an installed agent isn't affected:

```
VRXMOD_VL=/tmp/vrxmod_test/vl setsid /tmp/vrxmod_test/vrxmod_agent </dev/null >/dev/null 2>&1 &
```

Only one agent runs per log folder (lock file). Port 8080 is shared, so stop an installed agent first, or set `VRXMOD_HTTP_PORT`. Other overrides: `VRXMOD_VM`, `VRXMOD_REQ`, `VRXMOD_TTY`, `VRXMOD_SHM`.
