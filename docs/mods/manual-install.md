# Manual install (history, 2026-11-23)

Before the web app existed, the mod was installed by hand on the development VRX: a telnet shell first, then Caddx's RTSP server, then the webcam. The web app replaced all of it on 2026-11-24 (its first boot deletes this install's files in internal flash). The list of files this install changed, and how each is removed, is in [tools/legacy/README.md](../../tools/legacy/README.md#what-the-manual-install-changed); the tools are in `tools/legacy/`.

## Telnet shell

The first way in: a password-less **root shell over telnet** on port 23 of the USB network link (`telnet 192.168.3.102`; PuTTY: connection type Telnet, port 23, press Enter if the window stays black).

How it was installed:
1. `/usrdata/run.sh` runs `/usrdata/fpv/fpv_sync_mp_cfg.sh` early at every boot, before the updater and the video apps ([../stock/system-architecture.md](../stock/system-architecture.md#startup-sequence)). `/usrdata` is writable UBIFS.
2. The updater's unrestricted file write ([../stock/upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md#path-handling-unrestricted-file-write-as-root)) overwrote that script with the **original contents plus 3 lines** (comment, command, blank line) after the first two lines:
   ```sh
   # --- added: root shell via telnet on port 23 (USB RNDIS 192.168.3.102) ---
   /usr/sbin/telnetd -p 23 -l /bin/sh </dev/null >/dev/null 2>&1 &
   ```
   Overwriting the existing file kept its executable permission. `telnetd` is a BusyBox applet.
3. A dry run to `/tmp` (RAM) first, then `python tools/device/otra_client.py COM7 put tools/legacy/payloads/fpv_sync_mp_cfg.sh /usrdata/fpv/fpv_sync_mp_cfg.sh` (the device confirmed 5273/5273 bytes), 60 s wait, power-cycle.

Why it was safe: if the script were corrupted, `run.sh` would continue, the updater would still start, and the file could be rewritten over the serial port.

[`tools/legacy/vrx_sh.py`](../../tools/legacy/vrx_sh.py) ran commands and copied files through it (`push`/`pull`, base64 through the shell into BusyBox `uudecode`, checked by MD5).

**Today:** the web-app install has no telnet; its shell is `remoted`'s terminal ([remoted.md](remoted.md)). Telnet remains the **emergency access** for when `remoted` isn't available: `python tools/legacy/enable_telnet.py on` (or `off`), wait 60 s, power-cycle. It has no login, so anyone on the USB network link gets root: turn it off when done.

## RTSP launcher

`librtsp_start.so` ([`tools/legacy/rtsp_start/`](../../tools/legacy/rtsp_start/rtsp_start.c), 9 KB, needs only GLIBC_2.17) started Caddx's dormant RTSP server ([../stock/rtsp-server.md](../stock/rtsp-server.md)). It's an `LD_PRELOAD` library. Its constructor:
1. returns immediately unless `/proc/self/exe` contains `ar_ldy_gnd`;
2. starts a detached thread that sleeps **8 s**, so the app can finish its own video initialisation;
3. checks that the first 4 instruction words at `0x4501b8` are `a9bf7bfd 910003fd f0000c60 91212002` (`main_rtsp` in 18.21.10), and otherwise logs and does nothing;
4. calls `main_rtsp()`.

It had to be preloaded when `ar_ldy_gnd` first starts (it can't be restarted), so the boot script `fpv_gnd_run.sh` exported `LD_PRELOAD` around the `ar_ldy_gnd` line; the `.so` file was the on/off switch. It was pushed with `vrx_sh.py` after confirming the device's `fpv_gnd_run.sh` matched the stock copy by MD5 (`7b13408d…`), and checked by looking for `LD_PRELOAD` in `ar_ldy_gnd`'s environment, the library in its memory map, and a socket on port 554.

It worked in VLC, but the DVR stopped while someone watched, and a crash in that code would have stopped the goggle video. The mod's own RTSP server, today `rtspd`, replaced it ([rtspd.md](rtspd.md)).

## Webcam

The webcam ([webcam.md](webcam.md)) was first deployed by hand:
- `libvrx_jpeg.so` (today's `vo_tap.so`) in `/usrdata/fpv/`, always preloaded by the boot hook if present; `uvc_stream`, `uvc_gadget_on.sh` and [`uvc_start.sh`](../../tools/legacy/uvc/uvc_start.sh) in `/usrdata/fpv/uvc/`; logs in `/tmp/uvc.log`.
- The USB output was chosen with `usb_mode.txt` in the root of the SD card ([template](../../tools/legacy/uvc/usb_mode.txt)): `both`, `uvc`, `rtsp` or `off` (missing or invalid file = `both`). `rtsp` was the recovery setting, changed with a card reader.
- If `uvc_stream` exited, `uvc_start.sh` only logged it: no safeguard, so USB stayed down until a power-cycle.
- Bench harness on the SD card (`/usrdata/record/uvc/`): [`uvc_run.sh`](../../tools/legacy/uvc/uvc_run.sh) with a 20 s watchdog and reboot-on-fail, test frames, logs. Never started automatically.

The web-app install moved the setting into internal flash, added the crash safeguard, and put the files in `/usrdata/fpv/vrxmod/` ([device-modifications.md](device-modifications.md)).
