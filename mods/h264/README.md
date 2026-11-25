# h264: the mod's video encoder

`h264.so` is loaded into Caddx's video app `ar_ldy_gnd` (with `LD_PRELOAD`) and is the source of all the mod's video: the USB webcam, RTSP and the web app's Live tab. On the VRX it is `/usrdata/fpv/mods/h264.so`, preloaded in the USB modes `both` and `rtsp` (not in `off`).

| File | What it is |
|---|---|
| [`h264.c`](h264.c) → `mods_h264.so` | The library: wraps `AR_MPI_VO_SendFrame` (calls Caddx's real function first, with the same frame, and returns its result), then, only while someone watches, hands every second frame (about 30 fps, timeout 0) to hardware encoder channel 12 and publishes the H.264 in the ring. Logs to `/tmp/mods/h264.log` (`/tmp/mods_h264.log` if that folder is missing) |
| [`vrx_shm.h`](vrx_shm.h) | Layout of the ring buffer `/dev/shm/vrx_h264` (8 slots, sequence numbers, keyframe flags, reader heartbeat). Also used by `../uvc/uvc_stream.c` and `../agent/` |
| [`h264dump.c`](h264dump.c) → `mods_h264dump` | Debug tool: reads the ring in order from a keyframe and writes N seconds as Annex B `.h264` |
| [`build.py`](build.py) | Builds `mods_h264.so` and `mods_h264dump`: `python mods/h264/build.py` (needs `pip install ziglang`) |

Readers of the ring: `uvc_stream` (webcam), the agent (RTSP, `/api/video`), `h264dump`. They never remove frames, so any number can read; the encoder runs only while at least one of them sends a heartbeat.

History: the library started as `libvrx_jpeg.so`, meant to feed a JPEG encoder for an MJPEG webcam. The VRX has no usable JPEG encoder ([../../docs/stock/video-encoder.md](../../docs/stock/video-encoder.md#findings)), so it produces H.264; the manual install kept the old name.

Details: [../../docs/mods/webcam.md](../../docs/mods/webcam.md#architecture). How the display call is intercepted: the dynamic linker binds `ar_ldy_gnd`'s call to `AR_MPI_VO_SendFrame` (in `libmpi_vo.so`) to the first library that defines it, and a preloaded library comes first; the wrapper finds the real function with `dlsym(RTLD_NEXT, …)`.
