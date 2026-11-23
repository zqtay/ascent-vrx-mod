# Next steps and open questions

## 1. DVR recording and streaming at the same time

Today, connecting a stream viewer stops DVR recording (see [rtsp-streaming.md](rtsp-streaming.md)). Two options were considered:

| | Option A: second encoder channel | Option B: one encoder, output split |
|---|---|---|
| Idea | Stream uses encoder **channel 1**; DVR keeps channel 0 | One encode; each frame is copied to both the recorder and the stream |
| Patch points | Channel constant `0` → `1` in `live555_ar_stream_open`, `live555_ar_video_get`, `live555_ar_stream_close`; remove the `fpv_record_stop` call in `IPC_NET_RTSP_OPS_Open` | Replace `uav_ar_venc_stream_get` with a splitter (per-consumer bounded queues that drop rather than block); remove `fpv_record_stop`; make stream open/close reuse the running channel instead of destroying it; handle the recorder stopping/starting mid-stream; possibly force a keyframe on viewer join |
| Hardware load | +1 encode at 720p60 | Same as today |
| Code complexity | Small | Larger, multi-threaded, has to coordinate with the recorder's lifecycle |
| How it fails | Mostly cleanly: channel creation fails, so there's no stream and the DVR/goggles are unaffected. If throughput is short: possible goggle stutter, measurable on the bench | Rare timing bugs; a crash in `ar_ldy_gnd` means no goggle video until a power cycle |

### Encoder capacity check (done, read-only)

| Question | Finding | Verdict |
|---|---|---|
| Channel 1 allowed? | `libhal_venc.so`: "invalid channel id %d, id range is [0, 39]" → 40 logical channels | ✅ |
| Memory | Media memory (MMZ) 257 MB total, 91 MB used, **165 MB free**; channel 0 bitstream buffer `venc-bs-0` ≈ 9 MB | ✅ Plenty |
| Extra input buffers | Encoder input is the decoded frame already used for display (no copy) | ✅ Probably not a constraint |
| CPU | ~100% idle; encoding is in hardware | ✅ |
| Codec throughput | Decoder and encoder appear to share one video codec engine (`h26x-COMMON`). A would add a second 720p60 encode on top of decode plus the DVR encode | ❓ Must be measured |
| Caveat | Reference frames *might* come from the pre-sized `UserPool` (31 MB, 4 pools); if so, channel 1 creation would fail (clean failure) | — |
| `/proc/umap/hal_venc/*` | Read back empty (probably served by a userspace daemon on request) | — |

### Proposed plan: Option A bench test (not started)

1. Extend `librtsp_start.so` with an **opt-in flag file** (e.g. `/usrdata/fpv/rtsp_dual`). Only when it exists, patch in memory (via `mprotect`): the channel constant `0` → `1` in the RTSP functions, and skip `fpv_record_stop`. Without the flag, behaviour stays as now.
2. Confirm the full patch list from the disassembly before writing code.
3. Bench test: start DVR recording, connect VLC, watch the goggles for stutter for 10–15 minutes, and check that the DVR file keeps growing. Check the logs for `AR_MPI_VENC_SendFrame fail` and channel-create errors.
4. If it fails: delete the flag file and reboot.

`ar_ldy_gnd`'s stdout isn't logged by default. For debugging, redirect it in the boot hook (e.g. `>/tmp/ldy.log 2>&1`).

## 2. Stream on a phone

- **Android:** connect the VRX by USB (the phone acts as USB host). Requirements:
  - The phone's kernel must support RNDIS host (`rndis_host`/`cdc_ether`). This varies by phone.
  - The phone needs an IP on `192.168.3.0/24`, but the VRX has no DHCP server (busybox has no `udhcpd`) and Android usually doesn't allow a static IP for USB Ethernet. Options: add a small DHCP server on the VRX (cross-compile, or a busybox build with `udhcpd`), or use a phone/app that allows a static IP.
  - Then use VLC for Android with `rtsp://192.168.3.102/live.ch01`.
- **iPhone:** iOS doesn't support RNDIS, so this route is unlikely. A UVC (USB webcam) gadget would work on iPadOS 17+, but probably not on iPhone.
- **Alternative route, a UVC webcam gadget:** the kernel has the UVC gadget function and the gadget script has UVC modes. It needs a new userspace program that feeds encoder output (MJPEG/H.264) to `/dev/videoN`. It's more compatible with Android webcam apps, but it's more work.

## 3. Open questions

- **Image signature:** the 288 bytes at `0x180` don't verify against `/etc/artosyn_upgrade_public_rsa2048.pem` with standard padding. The verifier is `do_verify_image` in `ar_fpv_upgrade`/`artosyn_upgrade`. This would only matter for building modified full firmware images.
- **Root password:** the MD5-crypt hash `$1$SIkMVjLY$AH8zRE.jxuQ5NP3lYBDq..` isn't cracked. It isn't needed now that the telnet shell exists.
- **OSD in the stream:** the OSD is a separate framebuffer layer drawn by `GlassesUI`. Including it would mean capturing `/dev/fb0` (1920×1080 ARGB32) and compositing it, e.g. with the hardware blender/GE2D, before encoding.
- **Unknown ports:** 2765, 2767, 5809, 6835, 8060, 50000 (8060 appeared with RTSP enabled, probably its HTTP tunnel port).
- **Other upgrader commands** (`0x76`–`0x7a`, the `7e 04 01 05 00 7e` frame): not investigated.
