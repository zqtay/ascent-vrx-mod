# vo_tap: the frame tap inside Caddx's video app

`vo_tap.so` is the only part of the mod that runs inside Caddx's video app `ar_ldy_gnd`, and the source of all the mod's video: the USB webcam, RTSP and the web app's Video tab. On the VRX it is `/usrdata/fpv/mods/vo_tap.so`. The boot hook preloads it (`LD_PRELOAD`) into `ar_ldy_gnd` whenever it is installed, together with `crashd` and something that shows its video (the webcam, `rtspd` or `remoted`), and its crash safeguard is not active. (Until 2026-11-25 it was called `h264.so`.)

## How it taps the display

`ar_ldy_gnd` shows each decoded frame by calling `AR_MPI_VO_SendFrame`, a function of Caddx's video-output library `libmpi_vo.so` (VO = video output; the stock pipeline is in [../../docs/stock/system-architecture.md](../../docs/stock/system-architecture.md#video-pipeline-inside-ar_ldy_gnd)). `vo_tap.so` defines a function with the same name. Because it is preloaded, the dynamic linker binds `ar_ldy_gnd`'s calls to it instead of to Caddx's (symbol interposition), so every display call goes through `vo_tap.so` first:

1. It looks up Caddx's real function once, with `dlsym(RTLD_NEXT, "AR_MPI_VO_SendFrame")`.
2. It calls it with the same arguments and returns its result: the display gets every frame, unchanged and first.
3. Only then, and only while a reader is watching, it hands every second frame (about 30 fps) to hardware encoder channel 12 with timeout 0, so the display thread never waits. The encoded H.264 goes into the ring.

Nothing is changed on disk: `ar_ldy_gnd` and `libmpi_vo.so` stay stock, and without the preload (not installed, its safeguard active, or after Restore) the call goes straight to Caddx's function again. The cost: the display path now runs through this code, and a crash here would stop `ar_ldy_gnd` and the goggle video. That is why it does as little as possible per frame and never blocks; the webcam streamer, `rtspd` and `remoted` are separate processes.

## Files

| File | What it is |
|---|---|
| [`vo_tap.c`](vo_tap.c) → `vo_tap.so` | The library described above. Logs to `/tmp/mods/vo_tap.log` |
| [`vo_tap_ring.h`](vo_tap_ring.h) | Layout of the ring buffer `/tmp/mods/vo_tap_h264` (8 slots, sequence numbers, keyframe flags, reader heartbeat). Also used by `../uvc/uvc_stream.c` and `../common/ring.c` (`rtspd`, `remoted`) |
| [`build.py`](build.py) | Builds `vo_tap.so`: `python mods/vo_tap/build.py` (needs `pip install ziglang`) |

Readers of the ring: `uvc_stream` (webcam), `rtspd` (RTSP), `remoted` (`/api/video`; `python tools/device/vrx_http.py video out.h264` saves it on the PC), and the legacy debug tool [`h264dump`](../../tools/legacy/h264dump/h264dump.c). They never remove frames, so any number can read; the encoder runs only while at least one of them sends a heartbeat.

History: the library started as `libvrx_jpeg.so`, meant to feed a JPEG encoder for an MJPEG webcam. The VRX has no usable JPEG encoder ([../../docs/stock/video-encoder.md](../../docs/stock/video-encoder.md#findings)), so it produces H.264. It was then `h264.so`, and is named after what it hooks since 2026-11-25.

Full description (stock and modded paths, the worker thread, the ring, cost, risks): [../../docs/mods/frame-tap.md](../../docs/mods/frame-tap.md).
