# rtspd

The mod's RTSP server: the goggle video for VLC, ffmpeg and other players at `rtsp://192.168.3.102/live.ch01` (port 554), over the USB network link. The boot hook starts it once per boot as root; on the VRX it is `/usrdata/fpv/mods/rtspd`. It replaces Caddx's built-in RTSP server, and the DVR keeps recording while someone watches. Details: [rtspd.md](../../docs/mods/rtspd.md).

## How it runs

```
rtspd: main process (sleeps in poll until a player connects)
└─ child process per viewer: RTSP session, RTP over UDP or TCP, RTCP;
                             exits when the connection closes
```

The video comes from the frame tap's ring buffer `/tmp/mods/vo_tap_h264`, written by `vo_tap.so` in `ar_ldy_gnd` ([../vo_tap/](../vo_tap/README.md)). Encoding happens once, for the webcam and all viewers together. Without the frame tap (not installed, or turned off by its crash safeguard) `DESCRIBE` answers `503`. RTSP has no access key (players can't send one); like `remoted`, it accepts only clients on the USB link.

## Files

| File | Contents |
|---|---|
| `main.c` | Start-up |
| `rtsp.c` | RTSP server: session handling, SDP, RTP packing of H.264 (RFC 6184), RTCP sender reports, smoothed timestamps |
| `../common/` | The listening socket and child processes (`net.c`), the ring reader (`ring.c`), settings, log, helpers ([README](../common/README.md)) |

## Build

```
python mods/rtspd/build.py
```

Same toolchain and outputs as the other daemons (`rtspd` and `rtspd.debug`, see [../statusd/README.md](../statusd/README.md#build)). Rebuild the web app afterwards.

## Test

`python mods/test_on_device.py` plays RTSP over TCP and UDP (needs ffmpeg: `pip install imageio-ffmpeg`), skipped while the goggles show no signal. By hand: VLC → Media → Open Network Stream.
