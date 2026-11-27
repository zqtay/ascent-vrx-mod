# Next steps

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
  - WebSocket H.264 video from the webcam encoder's frame buffer (`/tmp/mods/vo_tap_h264`), decoded in the page with WebCodecs.
- **Replaces telnet.** Patch drops the telnet option and then modifies only `fpv_gnd_run.sh`. `tools/device/vrx_http.py` replaces `vrx_sh.py` (now in `tools/legacy/`, with `enable_telnet.py` for emergency access).
- **RTSP moves into the agent (decided later the same day).** The agent serves RTSP at the same address from the webcam encoder's ring, so Caddx's RTSP server and `vrxmod_rtsp.so` are no longer needed. Nothing new runs inside the video app, and the DVR doesn't pause. ✅ Built and tested on the device ([rtspd.md](rtspd.md)).
- **Stays on serial** (no driver needed): Patch, Restore, USB mode, status, the staged install, `vrxmod_dhcpd`, the webcam, the crash safeguard and the logs.
- **Web app changes, alongside the above:**
  - the USB modes become 3 (decided after RTSP moved into the agent; the earlier idea of `uvc` as the default was dropped);
  - the recovery hint points to **Off**, not RTSP only.

**Order:**
1. ✅ The VRX side (`vrxmod_agent` version 3 with RTSP, `tools/device/vrx_http.py`). Tested on the device from `/tmp` without installing, 2026-11-24 ([results](daemons.md#measured-on-the-vrx)).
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

   Since then: `fpv_sync_mp_cfg.sh` is no longer written by Patch or Restore, the Status tab shows real CPU use, and the app's texts were cleaned up.
4. ✅ **Device tests (2026-11-25):**
   - Restore, then Patch again: works;
   - phone webcam and the Live tab in the user's browser: work;
   - **webcam crash safeguard, end to end** (procedure and logs in [webcam.md](webcam.md#tested-on-the-vrx)):
     - streamer crashed with `kill -SEGV`, and USB (serial and network) dropped 2 s later as expected;
     - after the power-cycle: flag with `rc=139`, the webcam skipped, `both` running as `rtsp`, serial and network back, the app's banner and details shown;
     - Re-enable webcam + power-cycle brought the webcam back.
5. **Measure:** the load with RTSP served by the agent (with and without the DVR recording), to update [performance.md](performance.md). Keep air-unit-on time short: it overheats.
6. **Optional:** the Status tab's Refresh (status and logs) also reads over HTTP when the USB network is up, and over serial otherwise (faster, no leaked updater file handle, no 64 KB log limit). Done for the status alone (2026-11-26): the tab updates it every second over HTTP.

## 2. Hardening and cleanup

- **Long-duration test** (> 30 min) with DVR + webcam: temperature trend, free memory (~31 MB while recording, `kswapd` active), goggle smoothness. Limited by the air unit overheating on the bench: needs cooling (a fan) first.
- ✅ The MJPEG test-pattern path is removed (2026-11-25): the webcam offers H.264 only, as it already did without the `offer_mjpeg` flag.
- ✅ The mod's VRX code has its own top-level folder [`mods/`](../../mods/README.md) (agent, vo_tap, uvc, dhcpd), separate from the PC tools in `tools/`. The frame tap is `mods/vo_tap/vo_tap.c` → `vo_tap.so` (was `tools/uvc/vrx_jpeg.c`, then `h264.so`; renamed after the call it hooks); the manual install's webcam files moved to `tools/legacy/uvc/` (2026-11-25).
- ✅ The names on the VRX follow it (2026-11-25): folder `/usrdata/fpv/mods/` (was `vrxmod/`), uploads `mods_new_*` / `mods_set_*` / `mods_staged.lst`, RAM folder `/tmp/mods`, status request `/tmp/mods_req` (since version 6 `/tmp/mods/req/status`), build outputs `mods_*`, agent version 4. The hook migrates a `vrxmod/` install at its first boot. **Needs a Patch and an on-device check** (migration from the current install, Status, Live, webcam, RTSP).
- Optional: ship `uvc_stream` stripped (14 KB instead of 51 KB per Patch).
- ✅ Frame-tap hardening (2026-11-25): larger buffers for the encoder calls, the ring's memory reserved with `posix_fallocate` (no `SIGBUS` when RAM is short), and a crash safeguard: after a crash of `ar_ldy_gnd` with the frame tap loaded, the next boots run without it until re-enabled ([frame-tap.md](frame-tap.md#crash-safeguard)). Tested on the VRX with `crashd` (2026-11-25, [record](../../tools/crash/records/2026-11-25_3_ar_ldy_gnd_frame_tap.txt)).
- ✅ The boot hook and Restore handle only the current layout (2026-11-25): the migration of earlier development installs (`vrxmod/`, `vrxmod_*`, `h264.so`, the manual install) was removed before publishing; the hook text moved to [`mods/hook/`](../../mods/hook/README.md).
- ✅ Files in `mods/` carry their VRX names (2026-11-25): `agent`, `vo_tap.so`, `uvc_stream`, `uvc_gadget.sh`, `uvc_start.sh`, `dhcpd`, `crashd` (each build with a `.debug` twin), no `mods_` prefix. The upload names on the VRX (`mods_new_*`, `mods_set_*`) are unchanged.
- ✅ The agent is split into three daemons (2026-11-26): `statusd` (serial status, log trimming, process watch), `rtspd` (RTSP) and `remoted` (Live tab, terminal, files, commands), with shared code in `mods/common/` ([daemons.md](daemons.md)). First step towards choosing which parts to install. Patched and checked on the device the same day: 30 of 30 checks, no measurable idle cost ([daemons.md](daemons.md#measured-on-the-vrx)).
- Until the long test is done: for flying, Patch without *Video capture* (or Restore) keeps `ar_ldy_gnd` exactly stock.
- ✅ No USB mode any more (2026-11-27, version 7): what's installed runs. The setting duplicated the parts chosen in Patch; the boot hook now decides from the installed parts and the two crash safeguards (state `video=`, `webcam=`) and deletes an old `usb_mode.txt`. The web app has no USB mode tab. **Needs a Patch and an on-device check.**
- ✅ Tools only the manual install uses moved to `tools/legacy/` (`rtsp_start/`, `vrx_sh.py`, `payloads/`), with `enable_telnet.py` for emergency shell access (2026-11-25).
- Optional: 60 fps or a lower bitrate in the encoder; show the no-signal state (the stream pauses while the goggles show the 1920×1080 logo: the Live tab then waits, and VLC may time out).

Open questions about the stock firmware: [../stock/open-questions.md](../stock/open-questions.md).

## Done (for reference)

- RTSP stream on the PC ([rtsp-server.md](../stock/rtsp-server.md)).
- Phone via RNDIS: not possible with the test phone (no RNDIS host driver) ([phone-streaming.md](phone-streaming.md)).
- Phone via USB webcam with live H.264 ([webcam.md](webcam.md)), auto-started at boot, selectable with `usb_mode.txt` (default `both`).
- Caddx updater (serial / COM port) verified working with the webcam enabled (`otra_client.py COM7 info` OK in `both` mode).
- DVR + streaming at the same time via the webcam route; load measured ([performance.md](performance.md)).
