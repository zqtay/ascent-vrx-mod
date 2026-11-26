# statusd

The mod's status daemon. The boot hook in `fpv_gnd_run.sh` starts it once per boot as root; it runs until power-off. On the VRX it is `/usrdata/fpv/mods/statusd`.

| Job | What |
|---|---|
| **Serial status** | Answers the web app's status/log requests over the USB serial port, through files uploaded with the Caddx updater. Also hands out `remoted`'s access key. Needs no driver on the PC |
| **Housekeeping** | Keeps the RAM logs in `/tmp/mods` small; logs when the mod's processes and `ar_ldy_gnd` start or exit |

It's the daemon the web app needs to see the mod at all: without it, the app reports the VRX as not patched. Protocol: [serial status](../../docs/mods/statusd.md#serial-status).

## How it runs

```
statusd: one process, never does slow work
├─ waits (poll) for: an inotify event in /tmp/mods/req (the request folder it creates), the 1 s tick
├─ serial status:   answers a complete request file on /dev/ttyGS0 (well under 1 s)
└─ housekeeping:    process watch and CPU sample every 1 s, log trimming every 10 s
```

Idle cost measured on the VRX: 0.067% of one core, 1 wake-up per second, 168 KB resident.

## Files

| File | Contents |
|---|---|
| `statusd.h` | Declarations of `serial.c` |
| `main.c` | Start-up and the main loop |
| `serial.c` | Serial status: request file, inotify, framed reply on the serial port |
| `../common/` | Settings, log, the status payload and the process watch (`status.c`), helpers ([README](../common/README.md)) |

## Build

```
python mods/statusd/build.py
```

It cross-compiles with Zig (`pip install ziglang`) for AArch64 Linux with glibc 2.25, the VRX's version, as `statusd` (installed) and `statusd.debug` (for crash reports, [../README.md](../README.md#build)). The web app bundles the result (`webapp/scripts/gen-payload.mjs`), so rebuild the web app afterwards.

## Test

`python mods/test_on_device.py` checks all three daemons on the VRX (the status over serial first). Running a second copy by hand: [daemons.md](../../docs/mods/daemons.md#running-copies-by-hand-testing).
