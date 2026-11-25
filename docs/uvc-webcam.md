# USB webcam (UVC) mode: live FPV video on the phone

The VRX presents itself as a **USB webcam** next to RNDIS and serial, streaming the **live FPV video as H.264**. An Android phone shows it with a USB camera app (these apps include their own userspace driver and decoder), unlike the RTSP-over-RNDIS route, which needs RNDIS host support in the phone's kernel (see [phone-streaming.md](phone-streaming.md)).

## Status

| Phase | Status |
|---|---|
| 1. UVC transport with a test pattern (MJPEG) | ✅ Windows + Android phone |
| 2. Real FPV video | ✅ **Live H.264 1280×720 @ 30 fps works on the Android phone** (USB camera app). The DVR keeps recording while streaming (separate encoder channel). See [performance.md](performance.md) |
| 3. Start automatically at boot, selectable USB output | ✅ Starts at boot; chosen with `usb_mode.txt` on the SD card (see below) |

## Architecture

```
ar_ldy_gnd (video app)                                   separate process
  display loop ── AR_MPI_VO_SendFrame ─┐
                                       │ wrapped by libvrx_jpeg.so (LD_PRELOAD)
            real VO_SendFrame (goggles)◄┤
                                       └─► every 2nd frame (≈30 fps, timeout 0, only while a host reads)
                                            → hardware H.264 encoder, channel 12 (6 Mbit/s, GOP 30)
                                            → ring buffer /dev/shm/vrx_h264 (8 slots, keyframe flags)
                                                              │
                                                     uvc_stream ──► /dev/video0 (f_uvc) ──USB──► phone app
```

- **Display untouched:** the wrapper calls the real `AR_MPI_VO_SendFrame` first; the encoder hand-off never waits (timeout 0).
- **No DVR/RTSP conflict:** channel 12, while DVR/RTSP use channel 0. The DVR keeps recording while the webcam streams (unlike RTSP).
- **Idle when unused:** the producer only encodes while `uvc_stream` sends a heartbeat, and `uvc_stream` only does so while the host actually collects frames (`DQBUF` within 2 s). Needed because in bulk mode the host never signals "stream off".
- **In-order H.264:** `uvc_stream` reads the ring in order, starts on a keyframe (asks the encoder for an IDR via `AR_MPI_VENC_RequestIDR(chn, 1)`), and resyncs on a keyframe if it falls behind or the host pauses.
- **Size:** the channel is created once at 1280×720 (live video size) and never re-created. Other source sizes (the 1920×1080 no-signal logo) are not encoded; re-creating channels at 1080p failed with `0x8008800c` in testing.

## Components (`tools/uvc/`)

| File | Purpose |
|---|---|
| [`vrx_jpeg.c`](../tools/uvc/vrx_jpeg.c) → `libvrx_jpeg.so` | Producer inside `ar_ldy_gnd` (name kept from the JPEG attempt so the boot hook stays the same): frame tap, H.264 channel 12, ring publisher. Logs to `/tmp/vrx_jpeg.log` |
| [`vrx_shm.h`](../tools/uvc/vrx_shm.h) | Shared-memory ring layout |
| [`uvc_stream.c`](../tools/uvc/uvc_stream.c) | UVC gadget streamer: UVC events, PROBE/COMMIT, format 1 = H.264 (live), format 2 = MJPEG test pattern (only offered with `offer_mjpeg`) |
| [`uvc_gadget_on.sh`](../tools/uvc/uvc_gadget_on.sh) | Adds `functions/uvc.usb0` (framebased H.264 1280×720 @ 60/30; MJPEG only with the `offer_mjpeg` flag file) as `f3` next to `rndis` (f1) and `acm` (f2); composite/IAD class `0xEF/0x02/0x01` |
| [`uvc_gadget_off.sh`](../tools/uvc/uvc_gadget_off.sh) | Back to stock rndis + acm (only useful **before** the video node was ever opened) |
| [`uvc_start.sh`](../tools/uvc/uvc_start.sh) | **Production start** at boot (from `fpv_gnd_run.sh`): reads `usb_mode.txt`, waits for the producer, gadget on, runs `uvc_stream`; logs to `/tmp/uvc.log`, never reboots |
| [`usb_mode.txt`](../tools/uvc/usb_mode.txt) | Template of the SD-card setting file |
| [`uvc_run.sh`](../tools/uvc/uvc_run.sh) | Bench harness: kernel log → SD, gadget on, run the streamer with the 20 s watchdog (`-w`); if it exits, log and reboot (with `reboot_on_fail`) |
| [`h264dump.c`](../tools/uvc/h264dump.c) | Debug: dump N seconds of the live ring as Annex-B `.h264` (pull with `vrx_http.py pull`, play/decode on the PC) |
| `testframes/` | 30 generated 1280×720 test JPEGs (colour bars, frame counter, moving box) |
| `uvc_restart.sh` | Obsolete (restart without reboot can't work, see quirk 2) |

Build (Zig via `ziglang`):
```
python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o uvc_stream uvc_stream.c
python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -shared -fPIC -o libvrx_jpeg.so vrx_jpeg.c -lpthread -ldl
```

## USB output setting: `usb_mode.txt` on the SD card

File `/usrdata/record/usb_mode.txt` (= root of the DVR SD card; template [`tools/uvc/usb_mode.txt`](../tools/uvc/usb_mode.txt)). Read at power-on; lines starting with `#` are comments; the first of `both`, `uvc`, `rtsp`, `off` wins (case, spaces, CRLF and a UTF-8 BOM are tolerated). Missing or invalid file = `both`.

| Value | USB webcam (UVC) | RTSP server | USB functions |
|---|---|---|---|
| `both` (default) | ✅ | ✅ | RNDIS + serial + UVC |
| `uvc` | ✅ | — | RNDIS + serial + UVC |
| `rtsp` | — | ✅ | RNDIS + serial (stock) |
| `off` | — | — | RNDIS + serial (stock) |

RNDIS (telnet, DHCP) and serial (Caddx updater) are always present. Tested: `both` → webcam + RTSP, and the Caddx updater answers on the serial port (`otra_client.py COM7 info`); `rtsp` → no camera on Windows, RTSP listening.

Note: on Windows, only one program can open the COM port. A browser-based (Web Serial) terminal left connected blocks it ("Access denied" / `mode COM7`: "not currently available"); disconnect it or replug the USB cable.

## Deployment (production, current)

| Item | Location |
|---|---|
| `libvrx_jpeg.so` | **Internal flash** `/usrdata/fpv/`, always preloaded by the `fpv_gnd_run.sh` hook (if present); idle unless the webcam streams. Update: push `.so.new`, `mv` over the old one (the running process keeps the old mapping; overwriting in place could crash `ar_ldy_gnd`), `sync`, reboot |
| `uvc_stream`, `uvc_gadget_on.sh`, [`uvc_start.sh`](../tools/uvc/uvc_start.sh) | **Internal flash** `/usrdata/fpv/uvc/` |
| `usb_mode.txt` | **SD card** root |
| Log | `/tmp/uvc.log` (RAM) |

Boot sequence: `fpv_gnd_run.sh` reads `usb_mode.txt` (RTSP preload only for `both`/`rtsp`), starts `ar_ldy_gnd`, then runs `uvc_start.sh` in the background. For `both`/`uvc` it waits for the producer's ring `/dev/shm/vrx_h264` (max 60 s), binds the UVC gadget and runs `uvc_stream` (no watchdog: it waits for a host indefinitely).

**Failure policy (manual install):** if `uvc_stream` ever exits, `uvc_start.sh` only logs it. The goggles are unaffected, and USB stays down until the next power cycle (quirk 2). **Recovery if USB misbehaves:** put `rtsp` in `usb_mode.txt` with a card reader and power-cycle.

**Web-app install:**
- **Where it lives:** the webcam files are in `/usrdata/fpv/vrxmod/` (`uvc_stream`, `uvc_gadget.sh`, `uvc_start.sh` from [`vrxmod_uvc_start.sh`](../tools/uvc/vrxmod_uvc_start.sh)).
- **USB modes:**
  - `both` (default): webcam in USB plus network video;
  - `rtsp`: network video only, no webcam in USB;
  - `off`.

  The encoder library is preloaded in `both` and `rtsp`, because RTSP and the Live tab read the same ring.

**Crash safeguard (web-app install):** the start script handles a streamer exit differently from the manual install:
- It writes `/usrdata/fpv/vrxmod/uvc_fault.txt`: first line `disabled`, then `boot=`, `rc=`, `uptime=` and the last lines of the webcam and encoder logs. It also adds a line to `vrxmod/events.log`.
- While the flag says `disabled`, the boot hook skips the webcam: `both` runs as `rtsp`, so network video keeps working. Serial therefore stays reachable from the next power-on, without the SD card.
- The web app shows the crash on connect. Its **Re-enable webcam** button uploads `cleared`, which the hook moves over the flag and deletes at the next power-on. Installing a new patch also clears the flag.
- A stop by `SIGTERM`, `SIGHUP` or `SIGINT` (exit codes 143, 129, 130; for example a reboot, or `kill` over telnet) is not treated as a crash.

#### Crash safeguard tested on the VRX

Tested on 2026-11-25 with the web-app install, mode `both`:

| Step | Result |
|---|---|
| Crash: `kill -SEGV $(pidof uvc_stream)` over the agent (delayed 2 s, so the reply arrives first) | USB (COM port and network) gone about 2 s later; goggles unaffected |
| Flag written before USB dropped | `disabled`, `boot=3`, `rc=139`, `uptime=292.73`, log tails with `Segmentation fault`; event log line `boot 3: webcam streamer exited (rc=139) … webcam disabled by the safeguard` |
| Next boot | Boot log `webcam skipped: disabled by the crash safeguard`; `usb_mode=both`, `usb_mode_run=rtsp`; gadget without `f3`; serial and network work; RTSP listening; the app shows the banner and the details |
| Re-enable webcam in the app, power-cycle | Boot log `new setting: uvc_fault.txt`, `webcam re-enabled by the app`; flag gone; `f3` back, streamer running |

The logs are in `/tmp/vrxmod/uvc.log` and `h264.log`. The web app's Status tab reads them through the mod's agent (see [upgrade-serial-protocol.md](upgrade-serial-protocol.md#reading-back-the-mods-status-agent)).

Bench harness (development only, not started automatically): files on the SD card in `/usrdata/record/uvc/` (`uvc_run.sh` with the 20 s watchdog `-w` and reboot-on-fail, test frames, logs).

## Artosyn f_uvc quirks (all confirmed the hard way)

1. **USB stays disconnected until the UVC video node is opened.** `uvc_function_bind` deactivates the whole composite device, *including RNDIS and serial*. → Start the streamer in the same detached script right after binding.
2. **Once the video node is closed, USB never reconnects until a reboot**, not even with a re-bind of the stock rndis+acm configuration. → The streamer must never exit; new versions need a reboot. The streamer exits (and `uvc_run.sh` reboots) if no host connects within 20 s.
3. **Bulk transfer mode** (`dmesg: BULK transfer`): no `SET_INTERFACE(alt 1)`, so no `UVC_EVENT_STREAMON`; streaming starts on **COMMIT**, restarts on re-commit. The host also never signals "stream off": detect it by buffers no longer being dequeued.
4. **Payload size**: the probe/commit `dwMaxPayloadTransferSize` must equal configfs `streaming_maxpayload` (1024). With 2048 the host merged payloads and frames were corrupted after ~2 KB.
5. `streaming_maxpacket` reads back 1024 even after writing 2048.

Interface numbers with rndis+acm+uvc: RNDIS 0–1, ACM 2–3, UVC control 4, **UVC streaming 5**.

## Encoder findings (phase 2)

| Item | Result |
|---|---|
| `AR_MPI_VO_GetChnFrame(0, 0, …)` | ❌ `0x800f830e` (VO doesn't keep app-pushed frames). `AR_MPI_VO_GetScreenFrame` is a stub returning 0 |
| **Frame tap by wrapping `AR_MPI_VO_SendFrame`** | ✅ Sees every displayed frame (60 fps). Frame struct: `+0x04` width, `+0x08` height, `+0x0c` 4, `+0x10` 0x17 (pixel format) |
| JPEG (type 26) / MJPEG (type 1002) encoder | ❌ `AR_MPI_VENC_CreateChn` → `0x8008800c` on every channel/size/buffer size, with 211 MB media memory free: **no usable JPEG encoder on this VRX** |
| Second H.264 channel (type 96, channel 12) | ✅ 1280×720 at 30 fps, 6 Mbit/s, 0 failed sends, keyframe every second |
| Bitstream check | 4 s dump (`h264dump`) pulled to the PC: 118/118 frames decoded at 1280×720, real camera picture |

VENC attribute layout (0x78 bytes, from `uav_ar_venc_create`/`uav_ar_jpg_venc_create`): `+0x00` payload type (96 H.264, 265 H.265, 26 JPEG), `+0x04` 0x17, `+0x08/+0x0c` picture w/h, `+0x10` buffer size, `+0x18` 1, `+0x1c/+0x20` max w/h, `+0x28` 4 (H.264), `+0x4c` rc mode (1 H.264, 10 H.265, 8 JPEG), `+0x50` GOP, `+0x54` 30, `+0x58` src fps, `+0x5c` dst fps, `+0x60` kbit/s, `+0x68` 0, `+0x6c` −2. Stream: `+0x00` pack array (0x90 bytes each: `+0x08` data ptr, `+0x10` len, `+0x28` offset), `+0x08` pack count. Status: `+0x08` left frames, `+0x0c` current packs. `AR_MPI_VENC_StartRecvFrame(chn, &int32{-1})` = continuous.

## Host compatibility

| Host | Result |
|---|---|
| **Android phone + USB camera app** | ✅ Live H.264 video (also worked with the MJPEG test pattern) |
| Windows Camera app | ❌ with H.264 only (`0xA00F4241 CameraSwitchFailed`; it only previews MJPEG/uncompressed cameras); with MJPEG offered it picks the MJPEG test pattern |
| Windows DirectShow (ffmpeg/OpenCV) | Negotiates H.264 and the VRX sends (USB 764 irq/s), but no frames are delivered to the application. On the PC, use RTSP in VLC instead |

App suggestions: "USB Camera – Connect EasyCap or USB WebCam" (Shenyao), CameraFi, USB Dual Camera. Move the cable between hosts **without power-cycling** the VRX; the streamer handles disconnect/connect.
