# USB webcam (UVC) mode

The VRX presents itself as a **USB webcam** next to RNDIS and serial. Any Android phone can show it with a UVC camera app (these apps include their own userspace driver), unlike the RTSP-over-RNDIS route, which needs RNDIS host support in the phone's kernel (see [phone-streaming.md](phone-streaming.md)).

## Status

| Phase | Status |
|---|---|
| 1. UVC transport with a test pattern (MJPEG 1280×720 @ 30 fps) | ✅ Works on Windows (Camera device "UVC Camera", verified frame capture) and on the Android phone (USB camera app) |
| 2. Real FPV video as the frame source | ⏳ Next |
| 3. Start automatically at boot | ⏳ After phase 2 |

## Components (`tools/uvc/`)

| File | Purpose |
|---|---|
| [`uvc_stream.c`](../tools/uvc/uvc_stream.c) | UVC gadget streamer: handles UVC events and PROBE/COMMIT, queues MJPEG frames to `/dev/video0`. Phase 1 source: a directory of `.jpg` files, paced to the committed frame rate |
| [`uvc_gadget_on.sh`](../tools/uvc/uvc_gadget_on.sh) | Adds `functions/uvc.usb0` (MJPEG, 1280×720, intervals 166666/333333) as `f3` next to `rndis` (f1) and `acm` (f2); sets the composite/IAD device class `0xEF/0x02/0x01` |
| [`uvc_gadget_off.sh`](../tools/uvc/uvc_gadget_off.sh) | Back to stock rndis + acm (only useful **before** the video node was ever opened, see below) |
| [`uvc_run.sh`](../tools/uvc/uvc_run.sh) | Bench harness: kernel log → SD, gadget on, run the streamer; if the streamer exits, log it and reboot (when `reboot_on_fail` exists) |
| `uvc_restart.sh` | Obsolete. A restart without a reboot can't work (see quirk 2) |
| `testframes/` | 30 generated 1280×720 test JPEGs (colour bars, frame counter, moving box) |

Build: `python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o uvc_stream uvc_stream.c`

### Test deployment (current, nothing in internal flash)

Files live on the **SD card** in `/usrdata/record/uvc/` (binary, scripts, `frames/`, logs `uvc_test.log`, `uvc_kmsg.log`), so they survive reboots without touching internal flash. Start (after each boot):
```
python tools/vrx_sh.py 'setsid sh /usrdata/record/uvc/uvc_run.sh >/dev/null 2>&1 </dev/null &'
```
The USB link drops and is back after ~8 s with RNDIS + serial + UVC.

## Artosyn f_uvc quirks (all confirmed the hard way)

1. **USB stays disconnected until the UVC video node is opened.** `uvc_function_bind` deactivates the whole composite device, *including RNDIS and serial*. It connects only when a program opens `/dev/video0`. → Start the streamer in the same detached script right after binding. Never bind UVC and then try to start the streamer over telnet.
2. **Once the video node is closed, USB never reconnects until a reboot.** Closing it deactivates the gadget, and neither re-opening it nor re-binding the UDC (even with the stock rndis+acm configuration) brings USB back. → The streamer must never exit; deploying a new version means: push to the SD card → reboot over telnet → start. The streamer has a 20 s "no host connected" watchdog, and `uvc_run.sh` reboots the VRX if the streamer ever exits.
3. **Bulk transfer mode** (`dmesg: BULK transfer`). There is no `SET_INTERFACE(alt 1)`, so **no `UVC_EVENT_STREAMON`**: streaming must start when the host sends **COMMIT** (SET_CUR on `VS_COMMIT_CONTROL`), and restart on a re-commit.
4. **Payload size**: the driver sends `streaming_maxpayload` bytes per payload (1024, configfs attribute specific to Artosyn). The probe/commit `dwMaxPayloadTransferSize` **must equal it**; with 2048 the host merged payloads and every frame was corrupted after the first ~2 KB.
5. `streaming_maxpacket` reads back 1024 even after writing 2048.

Interface numbers with rndis+acm+uvc: RNDIS 0–1, ACM 2–3, UVC control 4, **UVC streaming 5** (read from `functions/uvc.usb0/streaming/bInterfaceNumber`).

## Windows test

Windows shows "UVC Camera" (class Camera) next to "Remote NDIS Compatible Device" and "USB Serial Device". Capture test with OpenCV + pygrabber (open the device **by name**, never by index, to avoid opening other webcams on the PC):
```python
names = FilterGraph().get_input_devices(); idx = names.index('UVC Camera')
cap = cv2.VideoCapture(idx, cv2.CAP_DSHOW)   # MJPG, 1280x720
```
Result: 183 frames in 6 s (30 fps), frames decode cleanly.

## Phone

Tested working with a USB camera app (e.g. "USB Camera – Connect EasyCap or USB WebCam" by Shenyao; alternatives: CameraFi, USB Dual Camera). Move the cable from the PC to the phone **without power-cycling** the VRX. The streamer keeps running and handles disconnect/connect.

## Phase 2 (real video): findings so far

Architecture: [`vrx_jpeg.c`](../tools/uvc/vrx_jpeg.c) → `libvrx_jpeg.so`, preloaded into `ar_ldy_gnd` at boot by the hook in `fpv_gnd_run.sh` (only if `/usrdata/fpv/libvrx_jpeg.so` exists). It publishes encoded frames in shared memory `/dev/shm/vrx_jpeg` ([`vrx_shm.h`](../tools/uvc/vrx_shm.h), seqlock + consumer heartbeat). `uvc_stream` reads them, falling back to the test pattern when there are no live frames. The producer is completely idle unless `uvc_stream` is streaming.

| Item | Result |
|---|---|
| `AR_MPI_VO_GetChnFrame(0, 0, …)` | ❌ `0x800f830e` (no frame kept; frames are pushed by the app with `VO_SendFrame`). `AR_MPI_VO_GetScreenFrame` is a stub returning 0 |
| **Frame tap by wrapping `AR_MPI_VO_SendFrame`** (LD_PRELOAD interposition, forwards to the real function first) | ✅ Works; sees every displayed frame. Frame struct: `+0x04` width, `+0x08` height, `+0x0c` 4, `+0x10` 0x17 (pixel format) |
| No-signal state | Only ~2 frames (the 1920×1080 logo) are sent; live video is 1280×720. The channel is recreated when the size changes |
| JPEG encoder (type 26) | ❌ `AR_MPI_VENC_CreateChn` → `0x8008800c` on every channel (1, 8, 12), size (1920×1080, 1280×720) and buffer size, with 211 MB of media memory free. Not a memory problem: JPEG is rejected outright |
| MJPEG (type 1002) | ❌ same error |
| **Second H.264 channel** (type 96, channel 12, firmware's own H.264 template) | ✅ Created and destroyed fine at 1920×1080 and 1280×720 |
| Kernel log / `ar_logcat` | Nothing about the failure |

Conclusion: **this VRX has no usable hardware JPEG encoder**, but it can run an extra H.264 encoder channel next to DVR/RTSP. Options are listed in [next-steps.md](next-steps.md).

Deploying a new `libvrx_jpeg.so`: push as `.so.new`, `mv` over the old one (the running process keeps the old mapping; overwriting in place could crash `ar_ldy_gnd`), `sync`, reboot.
