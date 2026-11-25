# mods: the code that runs on the VRX

The mod's VRX side. The web app ([`../webapp/`](../webapp/README.md)) bundles these builds (`webapp/scripts/gen-payload.mjs`) and its Patch installs them in `/usrdata/fpv/mods/`. PC-side tools (firmware unpacking, `otra_client.py`, `vrx_http.py`, measurements, the old manual install) are in [`../tools/`](../docs/tooling.md).

Build outputs carry the prefix `mods_`; Patch uploads them as `mods_new_<name>` and the boot hook moves them into the folder under their short names.

| Folder | Build output | On the VRX (`/usrdata/fpv/`) | What it does |
|---|---|---|---|
| [`agent/`](agent/README.md) | `mods_agent` | `mods/agent` | Status over the serial port, HTTP/WebSocket API on port 8080 (Live tab: video, terminal), RTSP on port 554, log trimming |
| [`vo_tap/`](vo_tap/README.md) | `mods_vo_tap.so` | `mods/vo_tap.so` | Frame tap preloaded into `ar_ldy_gnd`: takes over its display call `AR_MPI_VO_SendFrame`, passes each frame on, and encodes H.264 on encoder channel 12 into the ring `/dev/shm/vo_tap_h264`, the source of all the mod's video. |
| [`uvc/`](../docs/mods/webcam.md#on-the-vrx-web-app-install) | `mods_uvc_stream` | `mods/uvc_stream` | USB webcam streamer (reads the ring) |
| | `mods_uvc_gadget.sh` | `mods/uvc_gadget.sh` | Adds the webcam to the USB gadget |
| | `mods_uvc_start.sh` | `mods/uvc_start.sh` | Starts the webcam at boot (mode `both`), with the crash safeguard |
| [`dhcpd/`](dhcpd/dhcpd.c) | `mods_dhcpd` | `mods/dhcpd` | DHCP server on the USB network (`usb0`) |
| [`crashd/`](crashd/crashd.c) | `mods_crashd` | `mods/crashd` | Crash collector: the kernel hands it every crash dump; reports for the mod's programs and the frame tap, stock core files for the rest ([crash-reports.md](../docs/mods/crash-reports.md)) |

The boot hook that installs and starts them is in [`hook/`](hook/README.md): shell text that the web app inserts into Caddx's `fpv_gnd_run.sh` at Patch time (not a file on the VRX); every file the mod writes is listed in [device-modifications.md](../docs/mods/device-modifications.md).

## Build

All are cross-compiled with Zig's C compiler (`pip install ziglang`) for AArch64 Linux with glibc 2.25, the VRX's version. All five programs at once:

```
python mods/build_all.py
```

or one of them with the `build.py` in its folder (`python mods/uvc/build.py`, …).

Each program is built twice, by [`build_common.py`](build_common.py):

| File | Debug information | Used for |
|---|---|---|
| `mods_<name>` | No | Installed on the VRX (the web app bundles it) |
| `mods_<name>.debug` | Yes | Stays on the PC: [`tools/crash_symbolize.py`](../tools/crash_symbolize.py) reads it to turn the addresses in a crash report into function names and source lines |

Debug information isn't loaded when the program runs; leaving it out makes the installed programs about a third of the size (107 KB instead of 226 KB for the five). The build checks that both files hold the same code and data at the same places (only the ELF header differs), and fails if not: a crash report from the installed copy has to match the `.debug` file. Keep both from the same build: commit them together.

Then rebuild the web app (`npm run build` in `webapp/`), which regenerates the bundled payload.

`agent/`, `vo_tap/` and `uvc/` share the ring layout `vo_tap/vo_tap_ring.h`, so they stay sibling folders.
