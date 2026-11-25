# VRX load measurements (2026-11-23)

Read-only measurements over 15 s windows with the air unit linked (live 1280×720 @ 60 fps video).

Tools: [`tools/measure/vrx_snap.sh`](../../tools/measure/vrx_snap.sh) on the VRX (snapshot pair of `/proc/stat`, `/proc/<pid>/stat`, `/proc/interrupts`, temperature from `/etc/temp_ar9301.sh 1`, meminfo), [`tools/measure/analyze.py`](../../tools/measure/analyze.py) on the PC. Viewers: ffmpeg on the PC (`imageio-ffmpeg`) pulling RTSP over TCP, or the UVC webcam via DirectShow (`-f dshow -vcodec h264`).

## Results

| Case | CPU busy (2 cores) | `ar_ldy_gnd` (% of 1 core) | `irq-h26x` (video codec) | Other notable | Temp* |
|---|---|---|---|---|---|
| 1. Idle (decode + display only) | **27.6%** | 28.8 | 60/s | USB 13/s | 62.2 °C |
| 2. RTSP viewer | **33.9%** | 37.1 | 80/s | USB 1078/s (RNDIS) | 62.2 °C |
| 3. UVC H.264 viewer | **32.5%** | 34.5 (+`uvc_stream` 1.6) | 89/s | USB 764/s | 62.2 °C |
| 4. DVR recording only | **41.2%** | 45.2 | 120/s | SD (`dw-mci` #29) 1098/s, MemFree 31 MB, kswapd ~1% | 63.3 °C |
| 5. DVR + UVC viewer | **47.7%** | 51.7 | 149/s | SD 990/s, USB 736/s | 63.3 → 63.8 °C |

\*`/etc/temp_ar9301.sh 1` output read as 1/10 000 °C (boot waits for < 1 120 000 = 112 °C).

Steady background in all cases: `GlassesUI` (OSD) 13–19%, `daemon_sdio` (radio link) 8–12% of one core.

## Interpretation

- `irq-h26x` counts ≈ one interrupt per decoded or encoded frame: 60 (decode) + 20 (RTSP encode) / +30 (UVC encode) / +60 (DVR encode).
- **RTSP** encodes at **20 fps**, ~10.4 Mbit/s (firmware settings; measured 701 frames in 35 s). **UVC** encodes at **30 fps**, 6 Mbit/s (our settings). **DVR** encodes all **60 fps** at ~**43 Mbit/s** (84 MB in 15.6 s).
- RTSP costs slightly more CPU than UVC (network stack + RNDIS); UVC costs slightly more codec work only because of 30 vs 20 fps.
- **The DVR is the heaviest single load** (+14 CPU points, 60 fps encode, SD writes, page-cache pressure).
- **Worst case (DVR + UVC): ~48% CPU, codec doing 60 fps decode + 60 fps + 30 fps encode, and the display path kept 60 fps.** The frame tap counted 600 displayed frames per 10 s and `irq-70` (display) stayed at 60/s. The webcam encoder had 0 failed sends, and the DVR file kept growing.
- Watch: free RAM drops to ~31 MB while recording (mostly SD write cache; `kswapd` wakes up a little), and temperature rises slowly with the DVR. Long-duration (> 30 min) tests have not been done yet.

## Notes on method

- `top` snapshots are misleading (a single busybox `top -n1` showed 100% idle); use `/proc/stat` deltas.
- The "DVR only" case was measured with `uvc_stream` paused (`kill -STOP`) so the webcam encoder was idle without closing the UVC node (closing it would kill USB until a reboot).
- Windows' DirectShow accepted the UVC H.264 format but delivered no frames to ffmpeg/OpenCV, although the VRX was sending (USB interrupts 764/s). The VRX-side load is therefore real; the phone app displays this stream fine.
