# Open questions about the stock firmware

None of these blocks the mod.

- **Image signature:** the 288 bytes at `0x180` of the `.img` don't verify against `/etc/artosyn_upgrade_public_rsa2048.pem` with standard padding ([firmware-image-format.md](firmware-image-format.md#signature-open-question)). The verifier is `do_verify_image` in `ar_fpv_upgrade`/`artosyn_upgrade`. Only matters for building full modified firmware images.
- **Root password:** the MD5-crypt hash `$1$SIkMVjLY$AH8zRE.jxuQ5NP3lYBDq..` isn't cracked (it guards SSH on port 22 and the UART `getty`). Not needed: the mod has its own shell.
- **OSD in the stream:** the OSD is a separate framebuffer layer drawn by `GlassesUI`; the encoded video has no OSD. Including it would mean compositing `/dev/fb0` before encoding.
- **Unknown ports:** 2765, 2767, 5809, 6835, 8060 (probably RTSP-over-HTTP). Port 50000 is the radio daemon `daemon_sdio` ([radio.md](radio.md#the-radio-daemon-daemon_sdio-tcp-port-50000)).
- **The radio chip's marking:** the firmware, its driver and the chip's own SDIO ID say AR8030 (`4152:8031` once running), but two stock scripts' comments and one log text say AR8032 ([radio.md](radio.md#ar8030-or-ar8032)). Reading the marking on the chip would settle which part it is; it's an 8030-family chip running 8030 firmware either way.
- **The link-up crash of the video app:** how often per connection the air unit sends its camera configuration (each one runs the faulty code), and whether other radio requests have the same short-buffer defect ([firmware-bugs.md](firmware-bugs.md#open)).
- **Other updater commands** (`0x76`–`0x7a`, the `7e 04 01 05 00 7e` frame): not investigated ([upgrade-serial-protocol.md](upgrade-serial-protocol.md#commands)).
- **Why JPEG is rejected:** `AR_MPI_VENC_CreateChn` returns `0x8008800c` for JPEG/MJPEG while H.264 works ([video-encoder.md](video-encoder.md#findings)). Probably no JPEG engine on this chip or build.
- **What the updater's other threads do:** besides the serial port, `ar_fpv_upgrade` has threads for a network (UDP) upgrade, a key-triggered upgrade, a USB connection monitor and the radio frequency table. Which of them run on the VRX hasn't been checked.
