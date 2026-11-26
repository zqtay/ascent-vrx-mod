# mods: the code that runs on the VRX

The mod's VRX side. The web app ([`../webapp/`](../webapp/README.md)) bundles these builds (`webapp/scripts/gen-payload.mjs`) and its Patch installs them in `/usrdata/fpv/mods/`. PC-side tools (firmware unpacking, `otra_client.py`, `vrx_http.py`, measurements, the old manual install) are in [`../tools/`](../docs/tooling.md).

Each file here has the name it gets on the VRX, in `/usrdata/fpv/mods/`. Patch uploads it next to that folder as `mods_new_<name>`, and the boot hook moves it in at the next power-on.

| Folder | Files installed (`/usrdata/fpv/mods/`) | What it does |
|---|---|---|
| [`statusd/`](statusd/README.md) | `statusd` | Status daemon: status and logs over the serial port, log trimming, process watch |
| [`rtspd/`](rtspd/README.md) | `rtspd` | RTSP server on port 554 (VLC) |
| [`remoted/`](remoted/README.md) | `remoted` | Remote access: HTTP/WebSocket API on port 8080 (Live tab: video, terminal; files, commands) |
| [`vo_tap/`](vo_tap/README.md) | `vo_tap.so` | Frame tap preloaded into `ar_ldy_gnd`: takes over its display call `AR_MPI_VO_SendFrame`, passes each frame on, and encodes H.264 on encoder channel 12 into the ring `/tmp/mods/vo_tap_h264`, the source of all the mod's video |
| [`uvc/`](../docs/mods/webcam.md#on-the-vrx-web-app-install) | `uvc_stream` | USB webcam streamer (reads the ring) |
| | `uvc_gadget.sh` | Adds the webcam to the USB gadget |
| | `uvc_start.sh` | Starts the webcam at boot (mode `both`), with the crash safeguard |
| [`dhcpd/`](dhcpd/dhcpd.c) | `dhcpd` | DHCP server on the USB network (`usb0`) |
| [`fan/`](fan/fan_ctl.sh) | `fan_ctl.sh` | Fan controller: fan speed from the chip temperature along a curve, instead of the stock 100 % ([fan.md](../docs/mods/fan.md)) |
| [`crashd/`](crashd/crashd.c) | `crashd` | Crash collector: the kernel hands it every crash dump; reports for the mod's programs and the frame tap, stock core files for the rest ([crash-reports.md](../docs/mods/crash-reports.md)) |

The web app's list of what it installs is `FILES` in [`webapp/scripts/gen-payload.mjs`](../webapp/scripts/gen-payload.mjs). Everything else in these folders (sources, `build.py`, the `.debug` files, READMEs) stays on the PC, as do [`common/`](common/README.md) (code shared by the three daemons, compiled into each) and [`test_on_device.py`](test_on_device.py) (checks the running daemons on the VRX). What the daemons do and their protocols: [daemons.md](../docs/mods/daemons.md).

The boot hook that installs and starts them is in [`hook/`](hook/README.md): shell text that the web app inserts into Caddx's `fpv_gnd_run.sh` at Patch time (not a file on the VRX); every file the mod writes is listed in [device-modifications.md](../docs/mods/device-modifications.md).

## Build

All are cross-compiled with Zig's C compiler (`pip install ziglang`) for AArch64 Linux with glibc 2.25, the VRX's version. All seven programs at once:

```
python mods/build_all.py
```

or one of them with the `build.py` in its folder (`python mods/uvc/build.py`, …).

Each program is built twice, by [`build_common.py`](build_common.py):

| File | Debug information | Used for |
|---|---|---|
| `<name>` | No | Installed on the VRX (the web app bundles it) |
| `<name>.debug` | Yes | Stays on the PC: [`tools/crash/crash_symbolize.py`](../tools/crash/crash_symbolize.py) reads it to turn the addresses in a crash report into function names and source lines |

Debug information isn't loaded when the program runs; leaving it out makes the installed programs about a third of the size (107 KB instead of 226 KB for the five programs before the daemons were split). The build checks that both files hold the same code and data at the same places (only the ELF header differs), and fails if not: a crash report from the installed copy has to match the `.debug` file. Keep both from the same build: commit them together.

Then rebuild the web app (`npm run build` in `webapp/`), which regenerates the bundled payload.

`common/` (for `rtspd` and `remoted`), `vo_tap/` and `uvc/` share the ring layout `vo_tap/vo_tap_ring.h`, so they stay sibling folders.
