# `rtspd`: the RTSP server

The mod's RTSP server ([source](../../mods/rtspd/README.md)), installed as `/usrdata/fpv/mods/rtspd`. It sends the goggle video to VLC, ffmpeg and other players at `rtsp://192.168.3.102/live.ch01`, over the USB network link (RNDIS driver on Windows, see [tooling.md](../tooling.md#host-network-setup-for-the-vrx)). The other daemons: [daemons.md](daemons.md).

## Compared with Caddx's server

`rtspd` replaces Caddx's built-in RTSP server ([rtsp-server.md](../stock/rtsp-server.md)). Same address (any path works), different source:

| | Caddx's server | `rtspd` |
|---|---|---|
| Runs in | `ar_ldy_gnd`: a crash stops the goggle video | Its own process per viewer: a crash ends only that viewer's stream |
| Encoder | The DVR's channel: **the DVR stops recording** while someone watches | Channel 12: **the DVR keeps recording** |
| Stream | 1280×720, 20 fps, about 10 Mbit/s | The same as the webcam's: 1280×720, about 29.4 fps, about 6 Mbit/s |

The video comes from the frame tap's ring buffer: encoded once for the webcam, RTSP and the Video tab together, only while someone watches ([frame-tap.md](frame-tap.md#the-readers)). Without the frame tap (not installed, or turned off by its crash safeguard) `DESCRIBE` answers `503`.

## What it supports

- **Methods:** `OPTIONS`, `DESCRIBE`, `SETUP`, `PLAY`, `PAUSE`, `TEARDOWN`, and `GET_PARAMETER`/`SET_PARAMETER` as keep-alives.
- **Transport:** RTP over UDP to the client's ports (VLC's default) or interleaved in the RTSP TCP connection (`--rtsp-tcp` in VLC, `-rtsp_transport tcp` in ffmpeg).
- **SDP:** `DESCRIBE` waits up to 3 s for a keyframe, to announce `profile-level-id` and `sprop-parameter-sets`.
- **RTP packing:** H.264 per RFC 6184, packetization mode 1: one NAL unit per packet up to 1400 bytes, larger ones as FU-A fragments, with the marker bit on a picture's last packet.
- **Timestamps:** the ring carries no capture time, so the server makes a smoothed 90 kHz clock. Each picture is one frame (33.3 ms) or more after the previous one, and the clock follows the real rate.
- **RTCP:** a sender report right after `PLAY` and then every 5 s, on the same clock.
- **Session lifetime:** the session lasts as long as the RTSP TCP connection. A client that connects but doesn't play is dropped after 60 s.
- **Viewers:** each in its own forked process, up to 10 at a time. Idle, `rtspd` sleeps until a player connects, waking otherwise only every 30 s (every 5 s while port 554 can't be opened yet).

## Access

No key, as Caddx's server had none: players such as VLC can't send one. It only gives out the video, and only to clients on the USB link (`192.168.3.0/24`) or the VRX itself (`127.0.0.0/8`); others are refused at connect.

## Watching in VLC

Media → Open Network Stream → `rtsp://192.168.3.102/live.ch01`. VLC buffers a second by default, which adds up to about 2 s of delay; set *Show more options* → *Caching* to about 150 ms for less. The air unit must be powered and linked, or there are no frames.

## Measured on the VRX

On its own (2026-11-26, after the split): ffmpeg over TCP 29.0 fps and UDP 29.2 fps, timestamps at least one frame (33.3 ms) apart; idle over 120 s, 0 ticks and 4 wake-ups ([all daemons](daemons.md#measured-on-the-vrx)).

Measured on the agent, before the split (2026-11-24 and 25): the same code, in one process with the serial status and the server of the Video and Terminal tabs.

| Case | Result |
|---|---|
| ffmpeg over TCP and UDP | About 30 fps; packet timestamps 33–37 ms apart, always increasing; recordings decode without errors |
| VLC 3 over UDP and TCP | Plays within about 50 ms of connecting, no picture errors |
| Two RTSP viewers (TCP + UDP) and one WebSocket viewer at once | All at full rate (29.5–29.6 fps). Each RTSP viewer's process about 3% of one core |

ffmpeg's own quirks, not the stream: it gives the first two pictures of any RTSP stream the same time (Caddx's server included), and copying the stream into mp4 stores time in 1/30 s units, which produces a few "non monotonically increasing dts" warnings.

Not tested yet: the webcam streamer and an RTSP viewer at the same time; the load with the DVR recording ([performance.md](performance.md)).
