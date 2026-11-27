# The mod's daemons: overview

Three small programs that run in the background for as long as the VRX is on. The boot hook starts each at every boot from `/usrdata/fpv/mods/`, if it is installed. Each is a way in:

| Daemon | Channel | For | Details |
|---|---|---|---|
| `statusd` | The USB serial port, through files uploaded with the Caddx updater | The web app's Connect, Status and Fan tabs: status, logs, settings, `remoted`'s access key. Needs no driver on the PC. Also keeps the RAM logs small and logs process starts and exits | [statusd.md](statusd.md) |
| `remoted` | `http://192.168.3.102:8080` (HTTP and WebSocket) | The web app's Video and Terminal tabs and `tools/device/vrx_http.py`: status, logs, files, commands, a terminal, H.264 video. Behind a key | [remoted.md](remoted.md) |
| `rtspd` | `rtsp://192.168.3.102/live.ch01` | VLC, ffmpeg and other players | [rtspd.md](rtspd.md) |

The network channels need the USB network link (RNDIS driver on Windows, see [tooling.md](../tooling.md#host-network-setup-for-the-vrx)). Serial stays the path that needs no driver. The plan and its reasons are in [next-steps.md](next-steps.md#1-network-server-in-the-mod-decided-2026-11-24). `remoted` and `rtspd` read the video from the frame tap's ring buffer ([frame-tap.md](frame-tap.md#the-readers)).

**How they learn about each other:** they don't talk to each other. `statusd` sees the others from outside, so the status works whichever are installed: whether their ports listen (`/proc/net/tcp`), their process IDs (`/proc`), and `remoted`'s access key (the file `/tmp/mods/token`, which `remoted` writes at its start).

**Shared code:** [`mods/common/`](../../mods/common/README.md): settings, the log, the status payload (`statusd`, and `remoted`'s `/api/status`), the listening socket with a child process per connection (`rtspd`, `remoted`) and the reader of the ring buffer (`rtspd`, `remoted`). Each program compiles in only the shared files it uses.

**History:** until 2026-11-26 all three were one program, the *agent* (`mods/agent`, `/usrdata/fpv/mods/agent`). It was split so that each part can be left out of an install later, and named after what each part serves. The protocols, API and behaviour didn't change, apart from the names listed under [Changes in the split](#changes-in-the-split). At the first boot after a Patch with the split, the boot hook deletes the old `agent` file.

Status: installed by the web app's Patch and working on the VRX since 2026-11-26 ([measurements](#measured-on-the-vrx)).

## Measured on the VRX

**After the split (2026-11-26):** installed by Patch (boot 11: the upload was installed, the old `agent` deleted, no uploads left over). `python mods/test_on_device.py` passed 30 of 30 checks: access, status, commands, files, terminal, video (28.5 fps, no gaps) and RTSP over TCP and UDP (29.0 and 29.2 fps). Idle, with no clients, over 120 s:

| Daemon | CPU | Wake-ups | Resident memory |
|---|---|---|---|
| `statusd` | 8 ticks: **0.067% of one core** | 120 (1 per second) | 168 KB |
| `rtspd` | 0 ticks | 4 (the 30 s check) | 152 KB |
| `remoted` | 0 ticks | 3 (the 30 s check) | 1,148 KB (after the test's sessions) |

So the split costs nothing measurable at idle: the agent used 7 ticks in 120 s with 1 wake-up per second, all of it the work `statusd` does now.

The earlier measurements were taken on the agent, before the split, and are listed with the daemon each one belongs to: [statusd.md](statusd.md#measured-on-the-vrx), [remoted.md](remoted.md#measured-on-the-vrx), [rtspd.md](rtspd.md#measured-on-the-vrx).

## Running copies by hand (testing)

From a shell on the VRX, second copies can run from RAM without touching the installed ones, with their own log folder and ports. For example `remoted` on port 8081:

```
MODS_RAM_DIR=/tmp/mods/test/vl MODS_HTTP_PORT=8081 setsid /tmp/mods/test/remoted </dev/null >/dev/null 2>&1 &
```

The same settings apply to all three; each reads only the ones it uses:

| Variable | Default | Used by |
|---|---|---|
| `MODS_RAM_DIR` | `/tmp/mods` | all: logs, locks, the token, the boot hook's state |
| `MODS_DIR` | `/usrdata/fpv/mods` | `statusd`, `remoted` (status): settings, flags, crash reports |
| `MODS_REQ`, `MODS_TTY` | `/tmp/mods/req/status`, `/dev/ttyGS0` | `statusd` |
| `MODS_HTTP_PORT` | 8080 (`0`: `remoted` exits at once) | `remoted`, and the status's `http_*` lines |
| `MODS_RTSP_PORT` | 554 (`0`: `rtspd` exits at once) | `rtspd`, and the status's `rtsp_*` lines |
| `MODS_SHM` | `/tmp/mods/vo_tap_h264` | `rtspd`, `remoted` |
| `MODS_RADIO_PORT` | 50000, Caddx's radio daemon on `127.0.0.1` (`0`: the status leaves the radio out) | the status's `radio_*` lines |

Only one copy of each daemon runs per log folder (`<name>.lock`). A second `statusd` must get its own `MODS_REQ`, or two would answer the same request.

## Changes in the split

| Before (agent) | Now |
|---|---|
| `/usrdata/fpv/mods/agent` | `statusd`, `rtspd`, `remoted` |
| `agent.log`, `agent.lock` | `statusd.log`, `rtspd.log`, `remoted.log`, and a lock per daemon |
| Status `agent=4` | `version=5`, `from=statusd` (or `remoted`) |
| Status `rtsp_server=agent` | `rtsp_server=rtspd` |
| `http_listening` from the agent's own socket, `http_token` from memory | Both from outside: `/proc/net/tcp` and `/tmp/mods/token` |
| `/api/hello`: `mods_agent` | `mods_remoted` |
| RTSP `Server: mods_agent/4` | `Server: mods_rtspd/5` |
| Main process woke once a second | Only `statusd` does; `rtspd` and `remoted` sleep until a client connects (30 s safety check) |
| One build, 50.6 KB | 21.4 + 21.5 + 38.4 = 81.4 KB: each program has its own ELF overhead and its own copy of the shared code it uses ([sizes on flash](device-modifications.md#space-on-the-flash)) |
