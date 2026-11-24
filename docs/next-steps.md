# Next steps and open questions

## 1. Network server in the mod (decided 2026-11-24)

**Why:**
- the serial port can only upload files;
- telnet is an unauthenticated root shell;
- the RTSP server is Caddx code that runs inside `ar_ldy_gnd`, so a crash in it stops the goggle video.

**What:**
- **One process.** `vrxmod_agent` also serves HTTP on port 8080 of the USB network link (`192.168.3.102`). It keeps answering the serial request file, so status still works without the RNDIS driver.
- **Access:**
  - a random token, new at every boot;
  - the app reads it over serial (`http_token=` in the status reply), and every request must carry it;
  - only clients in `192.168.3.0/24` are accepted.
- **API:**
  - status and logs;
  - reading, writing (atomic) and deleting files;
  - running commands;
  - a WebSocket terminal (pty);
  - WebSocket H.264 video from the webcam encoder's frame buffer (`/dev/shm/vrx_h264`), decoded in the page with WebCodecs.
- **Replaces telnet.** Patch drops the telnet option and then modifies only `fpv_gnd_run.sh`. `tools/vrx_http.py` replaces `tools/vrx_sh.py`.
- **RTSP moves into the agent (decided later the same day).** The agent serves RTSP at the same address from the webcam encoder's ring, so Caddx's RTSP server and `vrxmod_rtsp.so` are no longer needed. Nothing new runs inside the video app, and the DVR doesn't pause. ✅ Built and tested on the device ([network-server.md](network-server.md#rtsp)).
- **Stays on serial** (no driver needed): Patch, Restore, USB mode, status, the staged install, `vrxmod_dhcpd`, the webcam, the crash safeguard and the logs.
- **Web app changes, alongside the above:**
  - the USB modes become 3 (decided after RTSP moved into the agent; the earlier idea of `uvc` as the default was dropped);
  - the recovery hint points to **Off**, not RTSP only.

**Order:**
1. ✅ The VRX side (`vrxmod_agent` version 3 with RTSP, `tools/vrx_http.py`). Tested on the device from `/tmp` without installing, 2026-11-24 ([results](network-server.md#measured-on-the-vrx-2026-11-24)).
2. ✅ The web app (2026-11-24):
   - the Live tab, with video (WebCodecs) and a terminal (xterm.js), using the key from the status;
   - telnet option removed;
   - `vrxmod_rtsp.so` no longer installed, and deleted by the hook;
   - the encoder is preloaded in `rtsp` mode too;
   - 3 USB modes (`both` = webcam + network video, `rtsp` = network video only, `off`; an old `uvc` counts as `both`);
   - the mod in its own folder `/usrdata/fpv/vrxmod/`, with older flat installs migrated;
   - recovery hint → Off.

   Tested: the boot hook in simulation (sh, dash); the UI in Edge, with the Live tab against the agent on the VRX (video 30 fps, first picture after 0.23 s; terminal).
3. ✅ **On the device (2026-11-24):** patched with the new app over the old flat install, then power-cycled.
   - **Migration:** the hook moved the old files into `vrxmod/` and installed the upload. It removed the Caddx RTSP launcher and telnet.
   - **At boot:** the agent, DHCP and the webcam started, with the agent on 8080 and 554.
   - **Checks:** `test_on_device.py` passed all 30, including RTSP on port 554 (ffmpeg TCP/UDP about 30 fps; VLC on `rtsp://192.168.3.102/live.ch01`).

   Not yet on the device: Restore, and the webcam crash safeguard (it needs a streamer crash, which takes USB down until a power-cycle).
4. **Measure later:** the load with RTSP served by the agent (with and without the DVR recording), to update [performance.md](performance.md). Keep air-unit-on time short: it overheats.

## 2. Hardening and cleanup

- **Long-duration test** (> 30 min) with DVR + webcam: temperature trend, free memory (~31 MB while recording, `kswapd` active), goggle smoothness.
- Remove the MJPEG test-pattern path and test frames once they're no longer needed for diagnosis (currently only offered with the `offer_mjpeg` flag).
- Rename `libvrx_jpeg.so` (it produces H.264), updating the boot hook at the same time.
- RTSP: the firmware's server stops the DVR. Options: leave as is (the webcam route keeps the DVR), or patch the RTSP functions to use their own channel (same technique as the webcam).
- Optional: also offer 60 fps or a lower bitrate in the webcam encoder; show the no-signal state (currently the stream just pauses while the source is the 1920×1080 logo).

## 3. Open questions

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
