# Caddx's built-in RTSP server (dormant, in `ar_ldy_gnd`)

`ar_ldy_gnd` contains a complete RTSP server that the ground firmware never starts. The mod doesn't use it: its agent serves RTSP from its own encoder channel ([../mods/agent.md](../mods/agent.md#rtsp)). The manual development install did start it, with a preloaded launcher ([../mods/manual-install.md](../mods/manual-install.md#rtsp-launcher)).

## The server

"miniRtspServer_fpv" (`src/rtspServ.c`). It supports:
- OPTIONS / DESCRIBE / SETUP / PLAY / PAUSE / TEARDOWN / GET_PARAMETER / SET_PARAMETER
- RTP over UDP, TCP-interleaved and multicast, plus HTTP tunnelling
- H.264/H.265 SPS/PPS/VPS handling

Call chain:
```mermaid
sequenceDiagram
    participant V as Viewer (VLC)
    participant S as RTSP server in ar_ldy_gnd
    participant D as DVR recording
    participant E as VENC channel 0
    Note over S: main_rtsp (0x4501b8), never called in the ground build:<br/>test_mini_rtsp → AR_RTSP_Init, AR_RTSP_Setup,<br/>AR_RTSP_AddRoute("/live.ch01"), AR_RTSP_StartService
    V->>S: connect (IPC_NET_RTSP_OPS_Open)
    S->>D: fpv_record_stop(): recording stops
    S->>E: live555_ar_stream_open: destroy channel 0 if running,<br/>uav_ar_venc_create(0, rec_w, rec_h, 20 / 10240 kbit/s / 60),<br/>uav_ar_venc_start(0)
    loop while playing
        S->>E: live555_ar_video_get → uav_ar_venc_stream_get(0)
        E-->>S: H.264
        S-->>V: RTP
    end
    V->>S: disconnect (IPC_NET_RTSP_OPS_Close)
    S->>E: live555_ar_stream_close → uav_ar_venc_destroy(0)
```
`ar_ldy_gnd` is non-PIE, so `main_rtsp` is always at `0x4501b8` in 18.21.10.

## The stream (when started)

`rtsp://192.168.3.102/live.ch01`: the decoded camera feed re-encoded as **H.264 High profile, level 3.1** (`profile-level-id=64001F`), 1280×720, **20 fps** (measured: 701 frames in 35 s), about 10 Mbit/s. The OSD is **not** included, because `GlassesUI` draws it on a separate framebuffer layer. It was confirmed working in VLC over the USB network link.

## Starting it

Nothing in the firmware calls `main_rtsp`, so starting the server means running code inside `ar_ldy_gnd`. That has to happen when it first starts: killing and restarting `ar_ldy_gnd` on a running system fails with `AR_MPI_VB_SetConf failed, ret = -1`, because the video buffer pools stay configured system-wide, and the goggles then have no video until a reboot.

## Behaviour and risks

| Aspect | Details |
|---|---|
| No viewer connected | Only an idle listening thread. The encoder isn't created, and the display path is identical to stock |
| **DVR while streaming** | **Recording stops when a viewer connects** (`fpv_record_stop`). Both use hard-coded encoder channel 0, and reading encoded data consumes it, so they can't share. **Recording does not restart when the viewer disconnects.** It only resumes on the normal triggers (`rec_start_stop`: arm/record button; resolution change) |
| Goggle stutter | The display gets each frame first, then the same thread calls `AR_MPI_VENC_SendFrame` with a 100 ms timeout. If the stream backs up (stalled viewer, sleeping phone with the connection open), the next frame can be delayed. The DVR has the same design with the SD card as the bottleneck |
| Crash risk | This server is dead code in the ground build, so Caddx probably never tested it there. A crash in `ar_ldy_gnd` means **no goggle video until a power cycle** |
| Encoder load | Same as DVR recording, because the stream replaces the recording ([../mods/performance.md](../mods/performance.md)) |
| Viewing | If VLC connects but shows no picture, Windows Firewall is probably dropping the incoming UDP RTP packets: use RTP over TCP (`--rtsp-tcp`) |
