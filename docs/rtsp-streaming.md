# Live video stream over RTSP

> **Being replaced (2026-11-24).** The mod's agent now serves RTSP itself, at the same address. It sends the webcam encoder's stream, so nothing new runs inside `ar_ldy_gnd` and the DVR keeps recording. See [network-server.md](network-server.md#rtsp). This page documents Caddx's built-in server and its launcher, which older installs still use. Until the web app stops installing the launcher, the agent leaves port 554 to it.

## Result

```
rtsp://192.168.3.102/live.ch01
```
This is the decoded camera feed, re-encoded as **H.264 High profile, level 3.1** (`profile-level-id=64001F`), 1280×720 at 60 fps, about 10 Mbps. It's confirmed working in VLC on a PC over the USB RNDIS link. The OSD is **not** included, because `GlassesUI` draws it on a separate framebuffer layer.

## The built-in RTSP server

`ar_ldy_gnd` contains a complete RTSP server ("miniRtspServer_fpv", `src/rtspServ.c`). It supports:
- OPTIONS / DESCRIBE / SETUP / PLAY / PAUSE / TEARDOWN / GET_PARAMETER / SET_PARAMETER
- RTP over UDP, TCP-interleaved and multicast, plus HTTP tunnelling
- H.264/H.265 SPS/PPS/VPS handling

Call chain:
```
main_rtsp (0x4501b8)                       <- never called or referenced in the ground build
  test_mini_rtsp: AR_RTSP_Init, AR_RTSP_Setup, AR_RTSP_AddRoute("/live.ch01"), AR_RTSP_StartService
viewer connects -> IPC_NET_RTSP_OPS_Open
  fpv_record_stop()                        <- stops DVR recording
  live555_ar_stream_open: if venc chn 0 running -> destroy; uav_ar_venc_create(0, rec_w, rec_h, {20, 10240 kbps, 60}); uav_ar_venc_start(0)
  live555_ar_video_get -> uav_ar_venc_stream_get(0)
viewer disconnects -> IPC_NET_RTSP_OPS_Close -> live555_ar_stream_close -> uav_ar_venc_destroy(0)
```
`ar_ldy_gnd` is non-PIE, so `main_rtsp` is always at `0x4501b8` in 18.21.10.

## The launcher: `librtsp_start.so`

Source: [`tools/legacy/rtsp_start/rtsp_start.c`](../tools/legacy/rtsp_start/rtsp_start.c). Binary: `tools/legacy/rtsp_start/librtsp_start.so` (9 KB, aarch64, needs only GLIBC_2.17).

It's an `LD_PRELOAD` library. Its constructor:
1. Returns immediately unless `/proc/self/exe` contains `ar_ldy_gnd`.
2. Starts a detached thread that sleeps **8 s**, so the app can finish its own video initialisation.
3. Checks that the first 4 instruction words at `0x4501b8` are `a9bf7bfd 910003fd f0000c60 91212002` (main_rtsp in 18.21.10). On a mismatch it logs and does nothing.
4. Calls `main_rtsp()`.

Build (Zig's bundled clang targeting the device's glibc):
```
python -m ziglang cc -target aarch64-linux-gnu.2.25 -shared -fPIC -O2 -o librtsp_start.so rtsp_start.c -lpthread
```

### Why it must load at boot

Killing and restarting `ar_ldy_gnd` on a running system fails with `AR_MPI_VB_SetConf failed, ret = -1`, because the video buffer pools stay configured system-wide. The goggles then have no video until a reboot. The library must therefore be preloaded when `ar_ldy_gnd` first starts.

### Boot hook

`/usrdata/fpv/fpv_gnd_run.sh` has 3 lines added around the original `ar_ldy_gnd` line:
```sh
# --- added: start built-in RTSP server (rtsp://192.168.3.102/live.ch01); delete the .so to disable ---
[ -f /usrdata/fpv/librtsp_start.so ] && export LD_PRELOAD=/usrdata/fpv/librtsp_start.so
nice -n -2 ./ar_ldy_gnd --board_type $board_type --board_ver $board_ver --rf_board $RF_BOARD &
unset LD_PRELOAD
```
The `.so` file is the on/off switch.

### Installation (as done)

```powershell
cd tools/legacy
python vrx_sh.py "cp -p /usrdata/fpv/fpv_gnd_run.sh /usrdata/fpv/fpv_gnd_run.sh.orig"
python vrx_sh.py push rtsp_start/librtsp_start.so /usrdata/fpv/librtsp_start.so 755
python vrx_sh.py push payloads/fpv_gnd_run.sh /usrdata/fpv/fpv_gnd_run.sh 775
python vrx_sh.py "sync"
# then reboot the VRX (or: python vrx_sh.py "sync; (sleep 1; reboot) &")
```
Before overwriting, the device's `fpv_gnd_run.sh` was confirmed to match the extracted original by md5 (`7b13408d...`).

### Verifying it's running

```
python tools/legacy/vrx_sh.py 'P=$(pidof ar_ldy_gnd); tr "\0" "\n" < /proc/$P/environ | grep LD_PRE; grep -c librtsp /proc/$P/maps; grep ":022A " /proc/net/tcp'
```
Expect the `LD_PRELOAD=...` line, a non-zero count, and a socket listening on port 554 (`0x022A`).

## Watching the stream

- **VLC (PC):** Media → Open Network Stream → `rtsp://192.168.3.102/live.ch01`.
- If it connects but shows no picture, Windows Firewall is probably dropping the incoming UDP RTP packets. Use RTP over TCP: `vlc --rtsp-tcp rtsp://192.168.3.102/live.ch01`, or Preferences → All → Input/Codecs → Demuxers → RTP/RTSP → "Use RTP over RTSP (TCP)".
- For lower latency, set network caching to about 200 ms.
- The air unit must be powered and linked, or there are no frames.

## Behaviour and risks

| Aspect | Details |
|---|---|
| No viewer connected | Only an idle listening thread. The encoder isn't created, and the display path is identical to stock |
| **DVR while streaming** | **Recording stops when a viewer connects** (`fpv_record_stop` in Caddx's code). Both use hard-coded encoder channel 0, and reading encoded data consumes it, so they can't share. **Recording does not restart when the viewer disconnects.** It only resumes on the normal triggers (`rec_start_stop`: arm/record button; resolution change) |
| Goggle stutter | The display gets each frame first, then the same thread calls `AR_MPI_VENC_SendFrame` with a 100 ms timeout. If the stream backs up (stalled viewer, sleeping phone with the connection open), the next frame can be delayed. The DVR has the same design with the SD card as the bottleneck |
| Crash risk | This server is dead code in the ground build, so Caddx probably never tested it there. A crash in `ar_ldy_gnd` means **no goggle video until a power cycle** |
| Encoder load | Same as DVR recording, because the stream replaces the recording |

**Recommendation:** bench-test with a viewer connected for 30 minutes or more, with several connect/disconnect cycles, before relying on it. Don't keep a viewer connected during flights you depend on. To disable: `rm /usrdata/fpv/librtsp_start.so` and reboot.
