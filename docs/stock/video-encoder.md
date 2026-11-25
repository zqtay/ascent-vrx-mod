# Video output and the hardware encoder

How `ar_ldy_gnd` displays and encodes video, and what its media API allows. The pipeline overview is in [system-architecture.md](system-architecture.md#video-pipeline-inside-ar_ldy_gnd); the mod's frame tap, which wraps `AR_MPI_VO_SendFrame` and uses a second encoder channel, is in [../mods/frame-tap.md](../mods/frame-tap.md).

## Encoder channels

- The encoder API (`libmpi_venc.so`, `libhal_venc.so` in `userapp/usr/lib`) accepts channels `0`–`39`.
- Caddx uses **channel 0** for both the DVR and the dormant RTSP server ([rtsp-server.md](rtsp-server.md)). Reading encoded data consumes it, so the two can't run together.
- Frames reach the encoder from the display loop: after each `AR_MPI_VO_SendFrame`, the same thread calls `AR_MPI_VENC_SendFrame(chn 0, frame, 100 ms)`, but only while an encoder channel is running.

## Findings

| Item | Result |
|---|---|
| `AR_MPI_VO_GetChnFrame(0, 0, …)` | ❌ `0x800f830e`: VO doesn't keep frames the app pushed. `AR_MPI_VO_GetScreenFrame` is a stub returning 0 |
| **Wrapping `AR_MPI_VO_SendFrame`** (e.g. with `LD_PRELOAD`; `ar_ldy_gnd` imports it through the PLT) | ✅ Sees every displayed frame (60 fps). Frame struct: `+0x04` width, `+0x08` height, `+0x0c` 4, `+0x10` 0x17 (pixel format) |
| JPEG (type 26) / MJPEG (type 1002) encoder | ❌ `AR_MPI_VENC_CreateChn` → `0x8008800c` on every channel, size and buffer size, with 211 MB media memory free: **no usable JPEG encoder on this VRX** |
| A second H.264 channel (type 96, channel 12) | ✅ 1280×720 at 30 fps, 6 Mbit/s, 0 failed sends, keyframe every second, while the DVR records on channel 0 |
| Re-creating a channel at 1920×1080 | ❌ `0x8008800c` in testing (the no-signal logo is 1920×1080) |
| Keyframe on request | `AR_MPI_VENC_RequestIDR(chn, 1)` |

## VENC attribute layout

From `uav_ar_venc_create` / `uav_ar_jpg_venc_create` in `ar_ldy_gnd` (0x78 bytes):

| Offset | Field |
|---|---|
| `+0x00` | payload type (96 H.264, 265 H.265, 26 JPEG) |
| `+0x04` | 0x17 |
| `+0x08`, `+0x0c` | picture width, height |
| `+0x10` | buffer size |
| `+0x18` | 1 |
| `+0x1c`, `+0x20` | max width, height |
| `+0x28` | 4 (H.264) |
| `+0x4c` | rate-control mode (1 H.264, 10 H.265, 8 JPEG) |
| `+0x50` | GOP |
| `+0x54` | 30 |
| `+0x58`, `+0x5c` | source fps, output fps |
| `+0x60` | bitrate in kbit/s |
| `+0x68`, `+0x6c` | 0, −2 |

Stream struct: `+0x00` pack array (0x90 bytes each: `+0x08` data pointer, `+0x10` length, `+0x28` offset), `+0x08` pack count. Status struct: `+0x08` frames left, `+0x0c` current packs. `AR_MPI_VENC_StartRecvFrame(chn, &int32{-1})` starts continuous encoding.
