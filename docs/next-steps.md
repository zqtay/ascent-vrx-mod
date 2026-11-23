# Next steps and open questions

## 1. Hardening and cleanup

- **Long-duration test** (> 30 min) with DVR + webcam: temperature trend, free memory (~31 MB while recording, `kswapd` active), goggle smoothness.
- Remove the MJPEG test-pattern path and test frames once they're no longer needed for diagnosis (currently only offered with the `offer_mjpeg` flag).
- Rename `libvrx_jpeg.so` (it produces H.264), updating the boot hook at the same time.
- RTSP: the firmware's server stops the DVR. Options: leave as is (the webcam route keeps the DVR), or patch the RTSP functions to use their own channel (same technique as the webcam).
- Optional: also offer 60 fps or a lower bitrate in the webcam encoder; show the no-signal state (currently the stream just pauses while the source is the 1920×1080 logo).

## 2. Open questions

- **Image signature:** the 288 bytes at `0x180` don't verify against `/etc/artosyn_upgrade_public_rsa2048.pem` with standard padding. The verifier is `do_verify_image` in `ar_fpv_upgrade`/`artosyn_upgrade`. Only matters for building full modified firmware images.
- **Root password:** the MD5-crypt hash `$1$SIkMVjLY$AH8zRE.jxuQ5NP3lYBDq..` isn't cracked. Not needed (telnet shell).
- **OSD in the stream:** the OSD is a separate framebuffer layer drawn by `GlassesUI`; the stream carries the clean video. Including it would mean compositing `/dev/fb0` before encoding.
- **Unknown ports:** 2765, 2767, 5809, 6835, 8060 (probably RTSP-over-HTTP), 50000.
- **Other upgrader commands** (`0x76`–`0x7a`, the `7e 04 01 05 00 7e` frame): not investigated.
- **Why JPEG is rejected:** `AR_MPI_VENC_CreateChn` returns `0x8008800c` for JPEG/MJPEG while H.264 works. Probably no JPEG engine on this chip/build.

## Done (for reference)

- RTSP stream on the PC ([rtsp-streaming.md](rtsp-streaming.md)).
- Phone via RNDIS: not possible with the test phone (no RNDIS host driver) ([phone-streaming.md](phone-streaming.md)).
- Phone via USB webcam with live H.264 ([uvc-webcam.md](uvc-webcam.md)), auto-started at boot, selectable with `usb_mode.txt` (default `both`).
- Caddx updater (serial / COM port) verified working with the webcam enabled (`otra_client.py COM7 info` OK in `both` mode).
- DVR + streaming at the same time via the webcam route; load measured ([performance.md](performance.md)).
