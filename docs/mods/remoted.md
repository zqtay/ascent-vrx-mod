# `remoted`: remote access over the USB network

The mod's remote-access daemon ([source](../../mods/remoted/README.md)), installed as `/usrdata/fpv/mods/remoted`. It serves an HTTP and WebSocket API at `http://192.168.3.102:8080` for the web app's Live tab (video and a root terminal) and for [`tools/device/vrx_http.py`](#client-toolsdevicevrx_httppy) (status, logs, files, commands). Everything except a "hello" needs an access key. The other daemons: [daemons.md](daemons.md).

It needs the USB network link (RNDIS driver on Windows, see [tooling.md](../tooling.md#host-network-setup-for-the-vrx)), and [`statusd`](statusd.md) to hand the key to the app. Without `remoted`, the Live tab and `vrx_http.py` don't work; Status, RTSP, the webcam and the app's other tabs still do.

## Access

- **Key:** every request except `OPTIONS` and `/api/hello` needs `?token=<32 hex digits>`.
  - `remoted` makes a new random key (`/dev/urandom`) every time it starts, so at every boot, and writes it to `/tmp/mods/token` (mode 600).
  - It can only be read as `http_token=` in `statusd`'s serial status reply, or as root on the VRX.
  - So only someone with the USB cable and the serial port gets in.
- **Clients:** only `192.168.3.0/24` (the USB link) and `127.0.0.0/8`. Others are refused at connect.
- **Why the key is needed:** WebSockets aren't covered by CORS, and a `file://` page has the origin `null`, which any site's sandboxed frame can also have. So any web page in the same browser could try to reach `192.168.3.102`. The key is what keeps those pages out.
- **CORS:** replies carry `Access-Control-Allow-Origin: *`, and the `OPTIONS` preflight answers Chrome's private-network check (`Access-Control-Allow-Private-Network: true`).

## HTTP API

| Request | What it does |
|---|---|
| `GET /api/hello` | `{"name":"mods_remoted","version":"6"}`, no key: shows that the server is there |
| `GET /api/status`, `GET /api/dump` | The same payload as `statusd`'s serial reply ([statusd.md](statusd.md#the-payload)): status, or status plus all logs. Built by `remoted` itself (`from=remoted`), so without CPU use |
| `GET /api/file?path=/abs` | File contents. Regular files only (`/proc` files work) |
| `PUT /api/file?path=/abs[&mode=755]` | Writes the body to `<path>.mods_part`, `fsync`, renames it over `<path>`. Atomic: a running program or library can be replaced safely. Keeps the old file's mode unless `mode=` is given. Reply `{"size":N,"crc32":"…"}`. Max 64 MB |
| `DELETE /api/file?path=/abs` | Deletes a file |
| `POST /api/exec[?timeout=30]` | Body = command for `/bin/sh -c`, run as root. Reply body: stdout+stderr (max 1 MB). Headers: `X-Exit-Code`, `X-Signal`, `X-Timed-Out`, `X-Truncated`. At the timeout (max 600 s), the command and its children are killed. Background jobs (`cmd &`) should redirect their output (`>/dev/null 2>&1`); the reply doesn't wait for them |
| `GET /api/term[?cols=&rows=]` | WebSocket: login shell on a pseudo-terminal. Binary frames carry terminal data both ways. A text frame `resize <cols> <rows>` resizes |
| `GET /api/video` | WebSocket: H.264 (Annex B) from the frame tap's ring buffer ([format](#video-websocket)). `503` if the frame tap isn't loaded (USB mode `off`) |

Each connection runs in its own forked process (up to 10 at a time), so a slow or crashing request can't affect other connections, the other daemons or the serial status path. Idle, `remoted` sleeps until a client connects, waking otherwise only every 30 s (every 5 s while its port can't be opened yet).

## Video WebSocket

The video is the same H.264 the webcam and RTSP send, read from the frame tap's ring buffer: encoded once for all viewers, only while someone watches ([frame-tap.md](frame-tap.md#the-readers)).

One binary frame per H.264 access unit: a 12-byte header (`le32` sequence, `le16` width, `le16` height, `u8` keyframe, 3 zero bytes), then the Annex B data. It starts at a keyframe; a text frame `idr` asks for one. In the browser, WebCodecs' `VideoDecoder` decodes Annex B directly (codec `avc1.…`, no `description`).

## Client: `tools/device/vrx_http.py`

```
python tools/device/vrx_http.py token                     # read the key over serial (cached)
python tools/device/vrx_http.py run "ps; df -h"           # exits with the command's exit code (124 on timeout)
python tools/device/vrx_http.py push <local> <remote> [mode]
python tools/device/vrx_http.py pull <remote> <local>
python tools/device/vrx_http.py term                      # interactive shell, Ctrl-] quits
python tools/device/vrx_http.py video out.h264 10         # 10 s of the encoder's H.264
```

It needs `pyserial` for the key, and the COM port free at that moment (disconnect the web app first). When the VRX refuses a cached key (after a reboot), it reads a new one over serial. The cache avoids repeating the upload.

To check every function of the running daemons: `python mods/test_on_device.py` (30 checks; RTSP needs ffmpeg, e.g. `pip install imageio-ffmpeg`).

## Measured on the VRX

On its own (2026-11-26, after the split): every check of `test_on_device.py` passed (video 28.5 fps, no gaps); idle over 120 s, 0 ticks and 3 wake-ups ([all daemons](daemons.md#measured-on-the-vrx)).

Measured on the agent, before the split (2026-11-24 and 25; first from RAM, then installed by Patch, `test_on_device.py` 30 of 30): the same code, in one process with the serial status and RTSP.

| Case | Result |
|---|---|
| `PUT` / `GET` of an 8 MB file | 0.5 s / 0.4 s (about 16 MB/s), CRC and content identical |
| WebSocket video viewer | 29.3–29.6 fps, 1280×720, about 6 Mbit/s, no sequence gaps; all frames decoded by ffmpeg without errors. About 2.5% of one core |
| Live tab in Edge | First picture 0.23 s after Start, 29–30 fps (WebCodecs) |
| One WebSocket viewer and two RTSP viewers at once | All at full rate (29.5–29.6 fps); the main process 0.1% of one core |
| Terminal | pty, `TERM=xterm-256color`, resize, Ctrl-C interrupts (0.2 s), `exit` closes the WebSocket immediately; no processes left over |
| `exec` | Exit codes, stderr, timeout kill (`sleep 10` with `timeout=2`: 2.0 s), background job returned in 0.02 s |
| Refusals | No key / wrong key: 403. Missing file 404, directory and device 400, relative path 400 |

Not tested yet: the webcam streamer and a network viewer at the same time.
