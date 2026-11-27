# USB webcam (UVC): live FPV video on the phone

The VRX presents itself as a **USB webcam** next to RNDIS and serial, streaming the **live FPV video as H.264**. An Android phone shows it with a USB camera app (these apps include their own userspace driver and decoder), unlike the RTSP-over-RNDIS route, which needs RNDIS host support in the phone's kernel ([phone-streaming.md](phone-streaming.md)).

Status: works on the Android phone (H.264 1280×720 at 30 fps, the DVR keeps recording), starts at boot whenever the parts *USB webcam* and *Video capture* are installed, and has a crash safeguard tested on the VRX ([below](#crash-safeguard)).

## Architecture

```mermaid
flowchart LR
    subgraph app["ar_ldy_gnd (Caddx video app)"]
        loop["display loop"] -->|"AR_MPI_VO_SendFrame"| tap["vo_tap.so<br/>(frame tap)"]
        tap -->|"same call first"| goggles["display → goggles"]
        tap -->|"every 2nd frame (≈30 fps), timeout 0,<br/>only while someone watches"| enc["hardware H.264 encoder<br/>channel 12, 6 Mbit/s, GOP 30"]
    end
    enc --> ring[("ring buffer /tmp/mods/vo_tap_h264<br/>8 slots, keyframe flags")]
    subgraph readers["separate processes"]
        uvc["uvc_stream"]
        rtspd["rtspd"]
        remoted["remoted"]
    end
    ring --> uvc -->|"/dev/video0 (f_uvc), USB"| phone["phone camera app"]
    ring --> rtspd -->|"RTSP"| vlc["VLC"]
    ring --> remoted -->|"Video tab"| web["web app"]
```

- **Video source:** the frame tap `vo_tap.so`, preloaded into `ar_ldy_gnd`, takes over its display call, passes every frame on to the display first, and encodes a copy on channel 12 into the ring. How it works, its cost and its risks: [frame-tap.md](frame-tap.md).
- **No DVR conflict:** channel 12, while the DVR uses channel 0 ([../stock/video-encoder.md](../stock/video-encoder.md#encoder-channels)). The DVR keeps recording while the webcam streams.
- **Idle when unused:** the producer only encodes while a reader sends a heartbeat. `uvc_stream` does so only while the host actually collects frames (`DQBUF` within 2 s), because in bulk mode the host never signals "stream off" ([../stock/usb-gadget.md](../stock/usb-gadget.md#artosyn-f_uvc-quirks)). `rtspd`'s and `remoted`'s viewers send their own heartbeat ([frame-tap.md](frame-tap.md#the-readers)).
- **In-order H.264:** readers take the ring in order, start on a keyframe (asking the encoder for an IDR), and resync on a keyframe if they fall behind or the host pauses.

The webcam works within the Artosyn UVC driver's quirks: USB is disconnected until the video node is opened, and gone until a reboot once it's closed ([../stock/usb-gadget.md](../stock/usb-gadget.md#artosyn-f_uvc-quirks)). That is why the streamer must never exit, and why the crash safeguard exists.

## On the VRX (web-app install)

| File in `/usrdata/fpv/mods/` | Source | What it does |
|---|---|---|
| `vo_tap.so` | [`mods/vo_tap/vo_tap.c`](../../mods/vo_tap/vo_tap.c) ([README](../../mods/vo_tap/README.md)) | Frame tap, H.264 channel 12, ring publisher ([frame-tap.md](frame-tap.md)). Preloaded into `ar_ldy_gnd` while video capture is installed (with `crashd`) and its safeguard isn't active. Logs to `/tmp/mods/vo_tap.log` |
| `uvc_stream` | [`mods/uvc/uvc_stream.c`](../../mods/uvc/uvc_stream.c) → `uvc_stream` | UVC gadget streamer: UVC events, PROBE/COMMIT, one format: H.264 (live). The MJPEG test pattern of the bring-up was removed on 2026-11-25 (the VRX can't encode JPEG) |
| `uvc_gadget.sh` | [`mods/uvc/uvc_gadget.sh`](../../mods/uvc/uvc_gadget.sh) | Adds `functions/uvc.usb0` (framebased H.264 1280×720 at 60/30) as `f3` next to `rndis` (`f1`) and `acm` (`f2`); composite/IAD class `0xEF/0x02/0x01` |
| `uvc_start.sh` | [`mods/uvc/uvc_start.sh`](../../mods/uvc/uvc_start.sh) | Started by the boot hook in mode `both`: waits for the ring (max 60 s), adds the webcam to the gadget, runs `uvc_stream`; writes the safeguard flag if the streamer exits. Logs to `/tmp/mods/uvc.log` |

Shared ring layout: [`mods/vo_tap/vo_tap_ring.h`](../../mods/vo_tap/vo_tap_ring.h). To save the stream on the PC: `python tools/device/vrx_http.py video out.h264` (reads the ring through `remoted`). The older on-device tool [`h264dump`](../../tools/legacy/h264dump/h264dump.c) does the same without it. Build: `python mods/vo_tap/build.py` (the frame tap); the streamer with `python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o uvc_stream uvc_stream.c`.

USB modes ([device-modifications.md](device-modifications.md)): `both` (default) = webcam in USB plus network video; `rtsp` = network video only, no webcam in USB; `off` = no video, USB as stock. The manual install's webcam files (`uvc_start.sh`, `uvc_run.sh`, `usb_mode.txt`, `testframes/` for the MJPEG test pattern, `uvc_restart.sh`, `uvc_gadget_off.sh`) are in `tools/legacy/uvc/` ([manual-install.md](manual-install.md#webcam)).

## Crash safeguard

If the streamer exits, USB (serial and network too) is gone until a power-cycle. [`uvc_start.sh`](../../mods/uvc/uvc_start.sh) then makes sure the next boot is reachable:
- A crash of the streamer gives a crash report from the mod's crash collector `crashd` instead of a core dump in `/usrdata/fpv` ([crash-reports.md](crash-reports.md)). The safeguard test on 2026-11-25, which came before `crashd`, left a 372 KB `/usrdata/fpv/core`, since deleted.
- It writes `/usrdata/fpv/mods/uvc_fault.txt`: first line `disabled`, then `boot=`, `rc=`, `uptime=`, after a crash `pc=` and the crash report that `crashd` wrote to `/tmp/mods/crash_uvc_stream.txt` (it's there before the script sees the streamer end, because the kernel waits for `crashd`), and the last lines of the webcam and encoder logs. It also adds a line to `mods/events.log`.
- While the flag says `disabled`, the boot hook skips the webcam: `both` runs as `rtsp`, so network video keeps working and serial stays reachable.
- The web app shows the crash on connect. Its **Re-enable webcam** button uploads `cleared`, which the hook moves over the flag and deletes at the next power-on. Installing a new patch also clears the flag.
- A stop by `SIGTERM`, `SIGHUP` or `SIGINT` (exit codes 143, 129, 130, e.g. at a reboot) is not treated as a crash.

### Tested on the VRX

2026-11-25, web-app install, mode `both`:

| Step | Result |
|---|---|
| Crash: `kill -SEGV $(pidof uvc_stream)` over the agent, today `remoted` (delayed 2 s, so the reply arrives first) | USB (COM port and network) gone about 2 s later; goggles unaffected |
| Flag written before USB dropped | `disabled`, `boot=3`, `rc=139`, `uptime=292.73`, log tails with `Segmentation fault`; event log line `boot 3: webcam streamer exited (rc=139) … webcam disabled by the safeguard` |
| Next boot | Boot log `webcam skipped: disabled by the crash safeguard`; `usb_mode=both`, `usb_mode_run=rtsp`; gadget without `f3`; serial and network work; RTSP listening; the app shows the banner and the details |
| Re-enable webcam in the app, power-cycle | Boot log `new setting: uvc_fault.txt`, `webcam re-enabled by the app`; flag gone; `f3` back, streamer running |

## Verification and host compatibility

Bitstream check: a 4 s dump (`h264dump`) pulled to the PC decoded 118 of 118 frames at 1280×720, with the real camera picture. Load measurements: [performance.md](performance.md).

| Host | Result |
|---|---|
| **Android phone + USB camera app** | ✅ Live H.264 video (also worked with the MJPEG test pattern) |
| Windows Camera app | ❌ with H.264 only (`0xA00F4241 CameraSwitchFailed`; it only previews MJPEG/uncompressed cameras); with MJPEG offered it picks the MJPEG test pattern |
| Windows DirectShow (ffmpeg/OpenCV) | Negotiates H.264 and the VRX sends (USB 764 irq/s), but no frames reach the application. On a PC, use RTSP or the web app's Video tab instead |

App suggestions: "USB Camera – Connect EasyCap or USB WebCam" (Shenyao), CameraFi, USB Dual Camera. Move the cable between hosts **without power-cycling** the VRX; the streamer handles disconnect and connect.
