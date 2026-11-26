# remoted

The mod's remote access over the USB network link: an HTTP/WebSocket API on port 8080 (`http://192.168.3.102:8080`) for the web app's Live tab (video and a root terminal) and for [`tools/device/vrx_http.py`](../../tools/device/vrx_http.py) (status, logs, files, commands). The boot hook starts it once per boot as root; on the VRX it is `/usrdata/fpv/mods/remoted`.

Every request needs an access key that `remoted` makes at every start and writes to `/tmp/mods/token`; the app gets it from `statusd`'s serial status, so only someone with the USB cable and the serial port gets in. API and access rules: [HTTP API](../../docs/mods/remoted.md#http-api), [Access](../../docs/mods/remoted.md#access).

## How it runs

```
remoted: main process (sleeps in poll until a client connects)
└─ child process per connection: one HTTP request, a terminal or a video session;
                                 exits when the connection closes
```

A slow command, a long terminal session, a stream or a crash only affects that child.

## Files

| File | Contents |
|---|---|
| `http.h` | Internals shared by the `http*.c` files and `ws.c` |
| `main.c` | Start-up, the access key |
| `http.c` | HTTP request parsing and replies, key check, routing to the endpoints; `/api/status` and `/api/dump` |
| `http_files.c` | `GET`/`PUT`/`DELETE /api/file` |
| `http_exec.c` | `POST /api/exec` |
| `http_term.c` | `/api/term`: shell on a pseudo-terminal over a WebSocket |
| `http_video.c` | `/api/video`: H.264 from the ring buffer over a WebSocket |
| `ws.c` | WebSocket handshake and frames |
| `../common/` | The listening socket and child processes (`net.c`), the ring reader (`ring.c`), the status payload (`status.c`), settings, log, helpers ([README](../common/README.md)) |

## Build

```
python mods/remoted/build.py
```

Same toolchain and outputs as the other daemons (`remoted` and `remoted.debug`, see [../statusd/README.md](../statusd/README.md#build)). Rebuild the web app afterwards.

## Test

```
python mods/test_on_device.py
```

It runs 30 checks: access, status, commands, files, terminal, video, and RTSP (`rtspd`) over TCP and UDP. Video and RTSP are skipped while the goggles show no signal. For manual use, `tools/device/vrx_http.py` has `token`, `status`, `run`, `push`, `pull`, `term` and `video`.
