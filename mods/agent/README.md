# agent

The helper program of the Ascent VRX USB Mod (web-app install). The boot hook in `fpv_gnd_run.sh` starts it once per boot as root; it runs until power-off. On the VRX it is `/usrdata/fpv/mods/agent`.

## What it does

One program with four jobs:

| Job | What | Needs |
|---|---|---|
| **Serial status** | Answers the web app's status/log requests over the USB serial port, through files uploaded with the Caddx updater. Also hands out the network server's token | Nothing (no driver on the PC) |
| **Network server** | HTTP/WebSocket API on port 8080: status, logs, files, commands, terminal, H.264 video. Token-protected | The USB network link (RNDIS driver on Windows) |
| **RTSP server** | The video for VLC and other players on port 554 (`rtsp://192.168.3.102/live.ch01`), from the webcam encoder: replaces Caddx's built-in RTSP server | The USB network link |
| **Housekeeping** | Keeps the RAM logs in `/tmp/mods` small; logs when the mod's processes and `ar_ldy_gnd` start or exit | – |

Protocol and API details: [serial status](../../docs/mods/agent.md#serial-status), [network servers](../../docs/mods/agent.md).

## Process model

```
agent: main process (small; never does slow work)
├─ waits (poll) for: an HTTP or RTSP connection, an inotify event on /tmp/mods_req, the 1 s tick
├─ serial status:   answers a complete request file on /dev/ttyGS0 (well under 1 s)
├─ housekeeping:    process watch every 1 s, log trimming every 10 s
└─ network:         accepts a connection and forks a child for it
    └─ child process per connection: one HTTP request, a terminal or video session,
                                     or one RTSP viewer; exits when the connection closes
```

Why the children: a slow command, a long terminal session, a stream or a crash only affects that child. The serial status path keeps working. Idle cost measured on the VRX: 0.044% of one core, 1 wake-up per second; each video or RTSP viewer about 3%.

Video for `/api/video` and RTSP comes from the webcam encoder's ring buffer `/dev/shm/vo_tap_h264`, written by `vo_tap.so` in `ar_ldy_gnd` ([../vo_tap/](../vo_tap/README.md)) (see `ring.c`). Encoding happens once, for the webcam and all viewers together.

## Files

| File | Contents |
|---|---|
| `agent.h` | Declarations shared by all files, grouped by file: read this first |
| `main.c` | Settings (with `MODS_*` overrides), single-instance lock, main loop |
| `serial.c` | Serial status: request file, inotify, framed reply on the serial port |
| `status.c` | What the status reports (processes, RTSP, webcam, memory), the status/dump payload, the process watch |
| `log.c` | `agent.log`, trimming of the RAM logs |
| `net.c` | Listening sockets (HTTP, RTSP), client filter, access token, one child process per connection; leaves port 554 to Caddx's RTSP while that is loaded |
| `rtsp.c` | RTSP server: session handling, SDP, RTP packing of H.264 (RFC 6184), RTCP sender reports, smoothed timestamps |
| `ring.c` | Reading the webcam encoder's H.264 ring buffer (shared by `/api/video` and RTSP) |
| `http.h` | Internals of the network server, shared by the `http*.c` files and `ws.c` |
| `http.c` | HTTP request parsing and replies, token check, routing to the endpoints |
| `http_files.c` | `GET`/`PUT`/`DELETE /api/file` |
| `http_exec.c` | `POST /api/exec` |
| `http_term.c` | `/api/term`: shell on a pseudo-terminal over a WebSocket |
| `http_video.c` | `/api/video`: H.264 from the ring buffer over a WebSocket |
| `ws.c` | WebSocket handshake and frames |
| `util.c` | Time, growable buffer, file tail, write with deadline, signal reset |
| `codec.c` | CRC-32, base64, SHA-1 |
| `../vo_tap/vo_tap_ring.h` | Layout of the H.264 ring buffer, written by `vo_tap.so` ([README](../vo_tap/README.md)) |

Conventions:
- Every `.c` file starts with a comment saying what it is for.
- Public functions are documented where they are declared (`agent.h`, `http.h`); file-local (`static`) functions where they are defined.
- Buffers grow with `buf_t` (`util.c`); fixed-size `char` arrays are only used for short, bounded strings.

## Build

```
python mods/agent/build.py
```

It cross-compiles all `.c` files with Zig (`pip install ziglang`) for AArch64 Linux with glibc 2.25, the VRX's version. The web app bundles the result (`webapp/scripts/gen-payload.mjs`), so rebuild the web app afterwards.

## Test on the VRX without installing

The agent can run as a second copy from RAM, with its own log folder. See [agent.md](../../docs/mods/agent.md#running-it-by-hand-testing). Then run:

```
python mods/agent/test_on_device.py
```

It runs 30 checks: access, status, commands, files, terminal, video, and RTSP over TCP and UDP. RTSP needs ffmpeg (`pip install imageio-ffmpeg`). Video and RTSP are skipped while the goggles show no signal. For manual use, [`tools/device/vrx_http.py`](../../tools/device/vrx_http.py) has `token`, `status`, `run`, `push`, `pull`, `term` and `video`; for RTSP, use VLC.
