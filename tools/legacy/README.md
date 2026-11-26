# Legacy tools (manual install)

Tools of the **manual development install**, from before the web app and its agent. The web app doesn't use any of them. They're kept for reference and for emergency shell access.

| Path | What it is |
|---|---|
| [`enable_telnet.py`](enable_telnet.py) | **Emergency shell access.** Turns the telnet root shell on or off through the Caddx updater alone, for when the mod's agent isn't available. `python tools/legacy/enable_telnet.py on` (or `off`), then wait 60 s and power-cycle |
| [`vrx_sh.py`](vrx_sh.py) | Telnet client: run commands, `push`/`pull` files (base64 through the shell). Replaced by [`../device/vrx_http.py`](../device/vrx_http.py), which uses the agent |
| [`payloads/`](payloads/) | The manual install's boot scripts and their stock originals: `fpv_sync_mp_cfg.sh` (+ the telnetd line; used by `enable_telnet.py`) and `fpv_gnd_run.sh` (with the manual RTSP/webcam/DHCP hook). The `.orig` files are firmware 18.21.10's stock copies; the web app's tests use `fpv_gnd_run.sh.orig` when no firmware image is given |
| [`uvc/`](uvc/) | The manual install's webcam start script `uvc_start.sh`, the SD-card setting template `usb_mode.txt`, the bench harness `uvc_run.sh` (watchdog, reboot on failure), `uvc_restart.sh` (never worked: USB can't come back without a reboot), `uvc_gadget_off.sh`, and `testframes/` (JPEGs for the MJPEG test pattern that `uvc_stream` had until 2026-11-25). Replaced by `mods/uvc/uvc_start.sh` and the web app's USB mode |
| [`h264dump/`](h264dump/h264dump.c) | Debug tool run on the VRX: reads the H.264 ring `/dev/shm/vo_tap_h264` from a keyframe and writes N seconds as Annex B `.h264`. Replaced by `vrx_http.py video`, which reads it through the agent; this one needs no agent. Build command in the source |
| [`rtsp_start/`](rtsp_start/) | `librtsp_start.so`: started Caddx's built-in RTSP server (`main_rtsp`) inside `ar_ldy_gnd`. Replaced by the agent's own RTSP server, which keeps the DVR recording ([../../docs/mods/agent.md](../../docs/mods/agent.md#rtsp)) |

About telnet: a root shell with no password, open to anything on the USB network link. Turn it off when done (`enable_telnet.py off`). Neither Patch nor Restore in the web app touches `fpv_sync_mp_cfg.sh`, so they don't remove it.

## What the manual install changed

The development VRX's state on 2026-11-23, before the web app. Everything in internal flash (`/usrdata/fpv`), except the two SD-card items:

| Path on the VRX | What it was | Removed by |
|---|---|---|
| `fpv_sync_mp_cfg.sh` | Stock + one line starting `telnetd` | `enable_telnet.py off` |
| `fpv_gnd_run.sh` | Stock + a 17-line hook: DHCP server, USB mode from the SD card, `LD_PRELOAD` of `librtsp_start.so` (modes `both`/`rtsp`) and `libvrx_jpeg.so`, webcam start | Patching with the web app (replaces the file); Restore |
| `fpv_gnd_run.sh.orig` | On-device copy of the stock script | The web app's boot hook, at its first boot |
| `librtsp_start.so` | Launcher of Caddx's RTSP server (from `rtsp_start/`) | same |
| `libvrx_jpeg.so` | Webcam H.264 producer (today's `vo_tap.so`) | same |
| `vrx_dhcpd` | DHCP server (today's `dhcpd`) | same |
| `uvc/` (`uvc_stream`, `uvc_gadget_on.sh`, `uvc_start.sh`) | Webcam start at boot | same |
| SD card: `usb_mode.txt` | USB mode setting (`both`/`uvc`/`rtsp`/`off`) | By hand; the web app ignores it (its setting is in internal flash) |
| SD card: `uvc/` | Webcam bench files: scripts, test frames, logs (about 2.6 MB) | By hand |

To remove the SD-card items: a card reader, or `python tools/device/vrx_http.py run "rm -r /usrdata/record/uvc /usrdata/record/usb_mode.txt"`.

The stock originals in `payloads/` are firmware 18.21.10's files: `fpv_gnd_run.sh.orig` has MD5 `7b13408dff4d4b284fbc7d27a0abb0c2`.
