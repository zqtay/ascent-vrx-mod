# Changes made on the VRX and how to revert them

All changes are in **internal flash**, in the `/usrdata` partition (UBIFS on `ubi7_0`, the `usr_data0` partition). Nothing is on the SD card.

Not modified:
- bootloader, ATF, kernel, device tree
- root filesystem (read-only squashfs)
- `/factory`, `fpv_data`
- any program binary

## Current state (2026-11-23)

| Path on VRX | Type | Purpose | Local copy |
|---|---|---|---|
| `/usrdata/fpv/fpv_sync_mp_cfg.sh` | **Modified original** (+3 lines near the top) | Starts the telnet root shell at boot | [modified](../tools/payloads/fpv_sync_mp_cfg.sh) / [original](../tools/payloads/fpv_sync_mp_cfg.sh.orig) |
| `/usrdata/fpv/fpv_gnd_run.sh` | **Modified original** (+18 lines around the `ar_ldy_gnd` line) | Starts the DHCP server; reads `usb_mode.txt` from the SD card; builds `LD_PRELOAD` for `ar_ldy_gnd` (`librtsp_start.so` for `both`/`rtsp`, `libvrx_jpeg.so` always if present); starts `uvc/uvc_start.sh` in the background | [modified](../tools/payloads/fpv_gnd_run.sh) / [original](../tools/payloads/fpv_gnd_run.sh.orig) |
| `/usrdata/fpv/uvc/` (`uvc_stream`, `uvc_gadget_on.sh`, `uvc_start.sh`) | **New** | USB webcam auto-start (for `both`/`uvc`) | [tools/uvc/](../tools/uvc/) |
| SD card `/usrdata/record/usb_mode.txt` | **New** (on the SD card) | USB output setting: `both` / `uvc` / `rtsp` / `off` | [template](../tools/uvc/usb_mode.txt) |
| `/usrdata/fpv/libvrx_jpeg.so` | **New** | Webcam producer inside `ar_ldy_gnd`: wraps `AR_MPI_VO_SendFrame`, H.264 on encoder channel 12, ring buffer `/dev/shm/vrx_h264`; idle unless the webcam streams. Deleting it disables live webcam video | [binary](../tools/uvc/libvrx_jpeg.so) / [source](../tools/uvc/vrx_jpeg.c) |
| `/usrdata/fpv/vrx_dhcpd` | **New** | DHCP server on `usb0` (hands out 192.168.3.20–29, no gateway/DNS); deleting it disables it | [binary](../tools/vrx_dhcpd/vrx_dhcpd) / [source](../tools/vrx_dhcpd/vrx_dhcpd.c) |
| `/usrdata/fpv/fpv_gnd_run.sh.orig` | **New** | On-device backup of the original | same as local `.orig` |
| `/usrdata/fpv/librtsp_start.so` | **New** | RTSP launcher; deleting it disables streaming | [binary](../tools/rtsp_start/librtsp_start.so) / [source](../tools/rtsp_start/rtsp_start.c) |

Temporary test files written to `/tmp` (RAM) during development disappeared at reboot.

**SD card (not internal flash):** `/usrdata/record/uvc/` holds the UVC webcam files (`uvc_stream`, scripts, `frames/`, logs, `reboot_on_fail`). They're only run when started manually over telnet. Remove with `rm -r /usrdata/record/uvc`.

Reference md5 of the originals: `fpv_gnd_run.sh` = `7b13408dff4d4b284fbc7d27a0abb0c2`.

## Reverting

### Disable streaming only (keep the shell)

```
python tools/vrx_sh.py "rm /usrdata/fpv/librtsp_start.so; sync"
```
Then reboot. The 3 hook lines in `fpv_gnd_run.sh` do nothing without the `.so`.

### Turn the webcam or RTSP off (no telnet needed)

Edit `usb_mode.txt` in the root of the SD card (card reader or telnet): `both`, `uvc`, `rtsp` or `off`, then power-cycle. `rtsp` (or `off`) is also the recovery setting if USB ever misbehaves.

### Remove the webcam completely

```
python tools/vrx_sh.py "rm -r /usrdata/fpv/uvc; rm /usrdata/fpv/libvrx_jpeg.so; sync"
```

### Disable live webcam video only

```
python tools/vrx_sh.py "rm /usrdata/fpv/libvrx_jpeg.so; sync"
```
Then reboot. The webcam (if started) then has no live frames.

### Disable the DHCP server only

```
python tools/vrx_sh.py "rm /usrdata/fpv/vrx_dhcpd; sync"
```

### Fully restore `fpv_gnd_run.sh`

```
python tools/vrx_sh.py "cp -p /usrdata/fpv/fpv_gnd_run.sh.orig /usrdata/fpv/fpv_gnd_run.sh; rm -rf /usrdata/fpv/uvc; rm -f /usrdata/fpv/librtsp_start.so /usrdata/fpv/libvrx_jpeg.so /usrdata/fpv/vrx_dhcpd /usrdata/fpv/fpv_gnd_run.sh.orig; sync"
```

### Remove the telnet shell (do this last, because it removes your access)

Either over the shell:
```
python tools/vrx_sh.py push tools/payloads/fpv_sync_mp_cfg.sh.orig /usrdata/fpv/fpv_sync_mp_cfg.sh 755
```
or without the shell, over the serial protocol:
```
python tools/otra_client.py COM7 put tools/payloads/fpv_sync_mp_cfg.sh.orig /usrdata/fpv/fpv_sync_mp_cfg.sh
```
Then wait 60 s and reboot.

### Complete reset

Flash the stock Caddx firmware with the official tool or method. The OTA image contains the full `usr_data` partition, which overwrites every modification.

## Effect of a stock firmware update

A Caddx firmware update most likely **removes all modifications**, because it rewrites `usr_data`. To re-apply them afterwards, check that the new firmware still has:
- the `0x73` path hole
- the same `fpv_sync_mp_cfg.sh` hook
- `main_rtsp` at the same address

The launcher's signature check makes it do nothing on a different build, but the address and expected bytes must be updated for a new firmware version.
