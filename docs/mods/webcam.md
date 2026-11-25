# USB webcam (UVC): live FPV video on the phone

The VRX presents itself as a **USB webcam** next to RNDIS and serial, streaming the **live FPV video as H.264**. An Android phone shows it with a USB camera app (these apps include their own userspace driver and decoder), unlike the RTSP-over-RNDIS route, which needs RNDIS host support in the phone's kernel ([phone-streaming.md](phone-streaming.md)).

Status: works on the Android phone (H.264 1280×720 at 30 fps, the DVR keeps recording), starts at boot in the USB mode **Webcam + network video** (`both`), and has a crash safeguard tested on the VRX ([below](#crash-safeguard)).

## Architecture

```mermaid
flowchart LR
    subgraph app["ar_ldy_gnd (Caddx video app)"]
        loop["display loop"] -->|"AR_MPI_VO_SendFrame"| tap["h264.so wrapper<br/>(LD_PRELOAD)"]
        tap -->|"real VO_SendFrame first"| goggles["display → goggles"]
        tap -->|"every 2nd frame (≈30 fps), timeout 0,<br/>only while someone watches"| enc["hardware H.264 encoder<br/>channel 12, 6 Mbit/s, GOP 30"]
    end
    enc --> ring[("ring buffer /dev/shm/vrx_h264<br/>8 slots, keyframe flags")]
    subgraph readers["separate processes"]
        uvc["uvc_stream"]
        agent["agent"]
    end
    ring --> uvc -->|"/dev/video0 (f_uvc), USB"| phone["phone camera app"]
    ring --> agent -->|"RTSP, Live tab"| pc["VLC, web app"]
```

- **Display untouched:** the wrapper calls the real `AR_MPI_VO_SendFrame` first; the encoder hand-off never waits (timeout 0).
- **No DVR conflict:** channel 12, while the DVR uses channel 0 ([../stock/video-encoder.md](../stock/video-encoder.md#encoder-channels)). The DVR keeps recording while the webcam streams.
- **Idle when unused:** the producer only encodes while a reader sends a heartbeat. `uvc_stream` does so only while the host actually collects frames (`DQBUF` within 2 s), because in bulk mode the host never signals "stream off" ([../stock/usb-gadget.md](../stock/usb-gadget.md#artosyn-f_uvc-quirks)). The agent's viewers send their own heartbeat ([agent.md](agent.md#video-source)).
- **In-order H.264:** readers take the ring in order, start on a keyframe (asking the encoder for an IDR), and resync on a keyframe if they fall behind or the host pauses.
- **Size:** the channel is created once at 1280×720 (the live video size) and never re-created. Other source sizes (the 1920×1080 no-signal logo) are not encoded.

The webcam works within the Artosyn UVC driver's quirks: USB is disconnected until the video node is opened, and gone until a reboot once it's closed ([../stock/usb-gadget.md](../stock/usb-gadget.md#artosyn-f_uvc-quirks)). That is why the streamer must never exit, and why the crash safeguard exists.

## On the VRX (web-app install)

| File in `/usrdata/fpv/mods/` | Source | What it does |
|---|---|---|
| `h264.so` | [`mods/h264/h264.c`](../../mods/h264/h264.c) ([README](../../mods/h264/README.md)) | Frame tap, H.264 channel 12, ring publisher. Preloaded into `ar_ldy_gnd` in the USB modes `both` and `rtsp`. Logs to `/tmp/mods/h264.log` |
| `uvc_stream` | [`mods/uvc/uvc_stream.c`](../../mods/uvc/uvc_stream.c) → `mods_uvc_stream` | UVC gadget streamer: UVC events, PROBE/COMMIT, format 1 = H.264 (live), format 2 = MJPEG test pattern (only offered with an `offer_mjpeg` flag file) |
| `uvc_gadget.sh` | [`mods/uvc/mods_uvc_gadget.sh`](../../mods/uvc/mods_uvc_gadget.sh) | Adds `functions/uvc.usb0` (framebased H.264 1280×720 at 60/30) as `f3` next to `rndis` (`f1`) and `acm` (`f2`); composite/IAD class `0xEF/0x02/0x01` |
| `uvc_start.sh` | [`mods/uvc/mods_uvc_start.sh`](../../mods/uvc/mods_uvc_start.sh) | Started by the boot hook in mode `both`: waits for the ring (max 60 s), adds the webcam to the gadget, runs `uvc_stream`; writes the safeguard flag if the streamer exits. Logs to `/tmp/mods/uvc.log` |

Shared ring layout: [`mods/h264/vrx_shm.h`](../../mods/h264/vrx_shm.h). Debug tool: [`h264dump.c`](../../mods/h264/h264dump.c) dumps N seconds of the ring as Annex B `.h264` (pull it with `vrx_http.py pull` and decode on the PC). Build: `python mods/h264/build.py` (library and dump tool); the streamer with `python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o mods_uvc_stream uvc_stream.c`.

USB modes ([device-modifications.md](device-modifications.md)): `both` (default) = webcam in USB plus network video; `rtsp` = network video only, no webcam in USB; `off` = no video, USB as stock. The manual install's webcam files (`uvc_start.sh`, `uvc_run.sh`, `usb_mode.txt`, `testframes/` for the MJPEG test pattern, `uvc_restart.sh`, `uvc_gadget_off.sh`) are in `tools/legacy/uvc/` ([manual-install.md](manual-install.md#webcam)).

## Crash safeguard

If the streamer exits, USB (serial and network too) is gone until a power-cycle. [`mods_uvc_start.sh`](../../mods/uvc/mods_uvc_start.sh) then makes sure the next boot is reachable:
- It writes `/usrdata/fpv/mods/uvc_fault.txt`: first line `disabled`, then `boot=`, `rc=`, `uptime=` and the last lines of the webcam and encoder logs. It also adds a line to `mods/events.log`.
- While the flag says `disabled`, the boot hook skips the webcam: `both` runs as `rtsp`, so network video keeps working and serial stays reachable.
- The web app shows the crash on connect. Its **Re-enable webcam** button uploads `cleared`, which the hook moves over the flag and deletes at the next power-on. Installing a new patch also clears the flag.
- A stop by `SIGTERM`, `SIGHUP` or `SIGINT` (exit codes 143, 129, 130, e.g. at a reboot) is not treated as a crash.

### Tested on the VRX

2026-11-25, web-app install, mode `both`:

| Step | Result |
|---|---|
| Crash: `kill -SEGV $(pidof uvc_stream)` over the agent (delayed 2 s, so the reply arrives first) | USB (COM port and network) gone about 2 s later; goggles unaffected |
| Flag written before USB dropped | `disabled`, `boot=3`, `rc=139`, `uptime=292.73`, log tails with `Segmentation fault`; event log line `boot 3: webcam streamer exited (rc=139) … webcam disabled by the safeguard` |
| Next boot | Boot log `webcam skipped: disabled by the crash safeguard`; `usb_mode=both`, `usb_mode_run=rtsp`; gadget without `f3`; serial and network work; RTSP listening; the app shows the banner and the details |
| Re-enable webcam in the app, power-cycle | Boot log `new setting: uvc_fault.txt`, `webcam re-enabled by the app`; flag gone; `f3` back, streamer running |

## Verification and host compatibility

Bitstream check: a 4 s dump (`h264dump`) pulled to the PC decoded 118 of 118 frames at 1280×720, with the real camera picture. Load measurements: [performance.md](performance.md).

| Host | Result |
|---|---|
| **Android phone + USB camera app** | ✅ Live H.264 video (also worked with the MJPEG test pattern) |
| Windows Camera app | ❌ with H.264 only (`0xA00F4241 CameraSwitchFailed`; it only previews MJPEG/uncompressed cameras); with MJPEG offered it picks the MJPEG test pattern |
| Windows DirectShow (ffmpeg/OpenCV) | Negotiates H.264 and the VRX sends (USB 764 irq/s), but no frames reach the application. On a PC, use RTSP or the web app's Live tab instead |

App suggestions: "USB Camera – Connect EasyCap or USB WebCam" (Shenyao), CameraFi, USB Dual Camera. Move the cable between hosts **without power-cycling** the VRX; the streamer handles disconnect and connect.
