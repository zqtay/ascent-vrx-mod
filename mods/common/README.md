# common

Code shared by the mod's three daemons, [`statusd`](../statusd/README.md), [`rtspd`](../rtspd/README.md) and [`remoted`](../remoted/README.md). Not a program of its own: each daemon's `build.py` compiles in the files it uses. What the daemons do, and their protocols: [docs/mods/daemons.md](../../docs/mods/daemons.md).

| File | Contents | Used by |
|---|---|---|
| `common.h` | Declarations of everything here, grouped by file: read this first | all |
| `config.c` | Settings with their `MODS_*` overrides, `mods_setup` (signals, RAM folder), the single-instance lock `/tmp/mods/<name>.lock` | all |
| `util.c` | Time, growable buffer, file tail, write with deadline, send on sockets, random bytes, signal reset | all |
| `codec.c` | CRC-32, base64, SHA-1 | all |
| `log.c` | Each daemon's log `/tmp/mods/<name>.log`; trimming of all RAM logs (called by `statusd`) | all |
| `status.c` | What the status reports, the status/dump payload, the process watch, the CPU samples | `statusd`, `remoted` (`/api/status`) |
| `radio.c` | The radio link for the status, from Caddx's radio daemon (`daemon_sdio`, TCP 50000): one connection per status, read-only requests, at most 300 ms | `statusd`, `remoted` (`/api/status`) |
| `net.c` | One listening socket, the client filter (USB link and the VRX only), one child process per connection, and the server loop | `rtspd`, `remoted` |
| `ring.c` | Reading the frame tap's H.264 ring buffer `/tmp/mods/vo_tap_h264` | `rtspd`, `remoted` |
| `../vo_tap/vo_tap_ring.h` | Layout of the ring buffer, written by `vo_tap.so` ([README](../vo_tap/README.md)) | `ring.c` |

Conventions:
- Every `.c` file starts with a comment saying what it is for.
- Public functions are documented where they are declared (`common.h`, and each daemon's own header); file-local (`static`) functions where they are defined.
- Buffers grow with `buf_t` (`util.c`); fixed-size `char` arrays are only used for short, bounded strings.
- Each daemon defines `prog_name` ("statusd", "rtspd", "remoted"), which names its log and its lock.
- The builds use `-ffunction-sections -fdata-sections -Wl,--gc-sections`, so a daemon carries only the shared functions it calls.
