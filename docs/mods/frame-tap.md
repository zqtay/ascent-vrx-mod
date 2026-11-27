# The frame tap (`vo_tap.so`): how the mod gets the video

All of the mod's video (the USB webcam, RTSP and the web app's Video tab) comes from one small library, `vo_tap.so` ([`mods/vo_tap/`](../../mods/vo_tap/README.md)). It is the only part of the mod that runs inside Caddx's video app `ar_ldy_gnd`. It takes over the app's display call, passes every frame on to the display unchanged, and sends a copy of every second frame to a spare hardware encoder channel. The encoded H.264 goes into a ring buffer in RAM, where the webcam streamer, `rtspd` and `remoted` read it.

The boot hook loads it whenever it's installed together with the crash collector `crashd` and something that shows its video (the webcam, `rtspd` or `remoted`), and its crash safeguard isn't active. Otherwise, and after Restore, `ar_ldy_gnd` runs exactly as stock. Until version 6 a USB mode setting could also turn it off; that setting is gone.

## Stock path and modded path

How the stock firmware shows the video ([../stock/system-architecture.md](../stock/system-architecture.md#video-pipeline-inside-ar_ldy_gnd)): the radio stream is decoded in hardware, and a loop in `ar_ldy_gnd` (`Fxn_frame_vdec_to_vo`) hands each decoded frame to the display with `AR_MPI_VO_SendFrame`, a function of Caddx's video-output library `libmpi_vo.so` (VO = video output). Only while the DVR (or Caddx's dormant RTSP server) runs, the same loop then gives the frame to encoder channel 0.

```mermaid
flowchart LR
    subgraph stock["Stock"]
        direction LR
        vdec1["VDEC<br/>decode"] --> loop1["Fxn_frame_vdec_to_vo"]
        loop1 -->|"Step 1: AR_MPI_VO_SendFrame"| vo1["libmpi_vo.so"] --> disp1["display → goggles"]
        loop1 -->|"Step 2: VENC_SendFrame(chn 0, 100 ms)<br/>only while recording"| dvr1["DVR (channel 0)"]
    end
```

With the mod, the only change is inside step 1: the call reaches `vo_tap.so` first, which forwards it and then hands the frame to channel 12 without waiting. Step 2 (the DVR) is unchanged.

```mermaid
flowchart LR
    subgraph modded["With vo_tap.so preloaded"]
        direction LR
        vdec2["VDEC<br/>decode"] --> loop2["Fxn_frame_vdec_to_vo"]
        loop2 -->|"Step 1: AR_MPI_VO_SendFrame"| tap["vo_tap.so"]
        tap -->|"a. same call, same frame"| vo2["libmpi_vo.so"] --> disp2["display → goggles"]
        tap -.->|"b. every 2nd frame, timeout 0,<br/>only while someone watches"| enc["encoder channel 12"]
        loop2 -->|"Step 2: VENC_SendFrame(chn 0, 100 ms)<br/>only while recording"| dvr2["DVR (channel 0)"]
        enc --> worker["vo_tap.so worker thread"] --> ring[("/tmp/mods/vo_tap_h264")]
    end
    ring --> readers["uvc_stream (webcam)<br/>rtspd (RTSP)<br/>remoted (Video tab)"]
```

## How the display call is taken over

`ar_ldy_gnd` doesn't contain `AR_MPI_VO_SendFrame`; it imports it from `libmpi_vo.so`, and the dynamic linker connects the two when the app starts. The linker takes the first loaded library that defines the name, and a library named in `LD_PRELOAD` is loaded before all others. `vo_tap.so` defines a function with the same name, so `ar_ldy_gnd`'s calls go to it instead (symbol interposition). On each call it:

1. looks up Caddx's real function, once, with `dlsym(RTLD_NEXT, "AR_MPI_VO_SendFrame")` (the next library after itself that defines the name);
2. calls it with the same arguments, so the display gets the frame first and unchanged;
3. only for the main video layer and channel (0, 0): notes the frame size and, if a reader is watching, the encoder channel is ready, the size matches and at least 30 ms have passed since the last one, calls `AR_MPI_VENC_SendFrame(12, frame, 0)`. Timeout 0 means the encoder takes the frame or refuses it at once; the display thread never waits. At 60 fps this is every second frame, about 30 fps;
4. returns the real function's result to `ar_ldy_gnd`.

That is all the code that runs in the display thread ([`vo_tap.c`](../../mods/vo_tap/vo_tap.c), `AR_MPI_VO_SendFrame`).

**Scope:**
- Nothing is changed on disk: `ar_ldy_gnd` and `libmpi_vo.so` stay stock. The takeover exists only in the memory of the running app.
- The boot hook exports `LD_PRELOAD` only for the line that starts `ar_ldy_gnd` and unsets it right after ([device-modifications.md](device-modifications.md)). The library's start-up code also checks that it is inside `ar_ldy_gnd` (`/proc/self/exe`) and otherwise starts nothing.
- Without the preload (not installed, its safeguard active, or after Restore) the call goes straight to Caddx's function again, from the next boot on.

## The worker thread

The rest happens in a thread of its own that `vo_tap.so` starts inside `ar_ldy_gnd`, away from the display thread:

1. **Start:** waits 10 s so the app can finish its own video set-up, opens its log (`/tmp/mods/vo_tap.log`), looks up the encoder functions (`AR_MPI_VENC_*`) in the libraries the app has already loaded, and creates the ring. If any of this fails it logs it and stops; the display call keeps forwarding frames as before.
2. **Idle unless someone watches:** it checks the readers' heartbeat in the ring (`want_ms`). If no reader has sent one in the last 2 s, it sleeps (50 ms steps) and the display call sends nothing to the encoder.
3. **Encoder channel:** on the first demand it creates H.264 channel 12 at the live size, 1280×720 (6 Mbit/s, 30 fps, a keyframe every 30 frames), once; it is never destroyed. Frames of another size, such as the 1920×1080 no-signal logo, are not encoded, because re-creating the channel at that size failed ([../stock/video-encoder.md](../stock/video-encoder.md#findings)). If creation fails it retries every 2 s.
4. **Keyframes on request:** when a reader sets `want_idr` (a new viewer needs a keyframe to start decoding), it calls `AR_MPI_VENC_RequestIDR`.
5. **Output:** it collects each encoded picture (`AR_MPI_VENC_QueryStatus`, `GetStream`, `ReleaseStream`) and copies it into the ring.
6. **Statistics:** every 10 s it logs frames published, frames seen and sent by the display call, failed sends and the source size.

The encoder's status, stream and attribute structures are reverse engineered, so the buffers handed to Artosyn's library are several times larger than the parts known to be used (4 KB instead of 0x100–0x180 bytes; 1 KB instead of 0x78), and a stream that reports more than 64 parts per picture is not read. A library that writes a little more than expected then hits spare room, not the thread's stack or the heap.

Channel 12 is the mod's own: Caddx uses channel 0 for the DVR and its RTSP server, so the DVR keeps recording while the mod streams ([../stock/video-encoder.md](../stock/video-encoder.md#encoder-channels)).

## The ring buffer (`/tmp/mods/vo_tap_h264`)

`/tmp` is a RAM filesystem: nothing goes to flash, and the ring is gone at power-off. Layout in [`vo_tap_ring.h`](../../mods/vo_tap/vo_tap_ring.h): 8 slots of up to 512 KB (4 MB), each holding one encoded picture with a sequence number, length, keyframe flag and size, plus the readers' `want_ms` heartbeat and `want_idr` request.

The kernel gives a mapped file its RAM only when a page is first written, and if it can't (the RAM filesystem full, memory short), the writing process gets `SIGBUS` and dies, which here would be `ar_ldy_gnd`. So the worker reserves the memory with `posix_fallocate` first, which reports a shortage as an error instead: the header page at start-up, the whole 4 MB on the first demand (a VRX where nobody watches doesn't spend it). If that fails, it logs it, encodes nothing and tries again every 2 s.

Why shared memory rather than a pipe or socket to each reader:
- **The writer can't be held up by a reader.** Writing a picture is a memory copy and two counter updates, with no system call that could wait. A pipe or socket fills up when a reader stalls, and the writer here lives inside the goggle video app. (Caddx's own encoder hand-off waits up to 100 ms per frame when the encoder backs up.)
- **Any number of readers, one copy.** Readers never remove frames; each keeps its own position. The webcam, RTSP viewers and the Video tab read the same stream, and the encoder runs once for all of them.
- **Readers can come and go.** A reader that crashes or disconnects changes nothing for the writer.
- **A return channel without system calls:** the heartbeat and keyframe request are fields in the same memory, which the worker reads.

Each H.264 picture depends on the ones before it, so readers take the ring in order, start at a keyframe, and if they fall more than a few frames behind they skip ahead to the next keyframe. To keep a reader from using a slot that is being rewritten, the writer sets the slot's sequence number to 0 before copying and to the new number after; readers check the number before and after their own copy.

## The readers

```mermaid
flowchart LR
    tap["vo_tap.so in ar_ldy_gnd"] --> enc["encoder channel 12"] --> ring[("/tmp/mods/vo_tap_h264<br/>8 frames")]
    ring --> uvc["uvc_stream"] --> phone["USB webcam (phone)"]
    ring --> api["remoted /api/video"] --> web["web app Video tab (WebSocket)"]
    ring --> rtsp["rtspd"] --> vlc["VLC, ffmpeg"]
```

| Reader | Sends the video to | Details |
|---|---|---|
| `uvc_stream` | The USB webcam (phone) | [webcam.md](webcam.md) |
| `rtspd` | RTSP players: VLC, ffmpeg | [rtspd.md](rtspd.md) |
| `remoted` | The web app's Video tab, `vrx_http.py video` | [remoted.md](remoted.md#video-websocket) |

- **Encoding happens once,** however many viewers there are. Each extra viewer only copies frames: about 3% of one core.
- **Readers don't affect each other.** They take frames by sequence number without removing them. A slow reader falls behind on its own and skips to the next keyframe.
- **Encoder on demand:** readers send a heartbeat; the encoder runs only while someone watches.
- **Stream:** 1280×720, about 6 Mbit/s, a keyframe every second, about 29.4 fps.
- **Only while the frame tap is loaded.** Without it, `/api/video` and RTSP's `DESCRIBE` answer `503`.
- **No signal:** while the goggles show the 1920×1080 no-signal logo, the encoder pauses and no frames come.

To save the stream on the PC: `python tools/device/vrx_http.py video out.h264`.

## Cost and measurements

- Per displayed frame in the display thread: the forwarded call, a few comparisons and, for every second frame while someone watches, one non-blocking encoder hand-off.
- With a webcam viewer, `ar_ldy_gnd` rose from about 29% to 35% of one core (encoding at 30 fps); with the DVR recording at the same time, total CPU was about 48% of the two cores and the display kept 60 fps. The frame tap counted 600 displayed frames per 10 s, and the webcam encoder had 0 failed sends ([performance.md](performance.md)).
- Stream: 1280×720, about 6 Mbit/s, a keyframe every second, about 29.4 fps ([the readers](#the-readers)). A 4 s recording decoded 118 of 118 frames ([webcam.md](webcam.md#verification-and-host-compatibility)).
- RAM: the 4 MB ring, reserved on the first demand and kept until power-off.

## Risks

- **The display path runs through this code.** A crash in `vo_tap.so` (in the display call or the worker thread) would stop `ar_ldy_gnd`, and with it the goggle video, until a power-cycle. This is why the per-frame code is minimal and never waits, and why everything else (USB, network, RTSP) runs in separate processes, where a crash stops only the webcam or a viewer.
- **Crash safeguard** ([below](#crash-safeguard)): a crash of `ar_ldy_gnd` while the frame tap is loaded costs the goggle video once, until a power-cycle; from the next boot on the video app runs as stock until the frame tap is re-enabled. A hang (the display freezing without a crash) is not detected.
- **Tied to firmware 18.21.10:** it relies on the frame layout (width and height at `+0x04`/`+0x08`) and the encoder's attribute and stream structures as found in this version. The web app writes only to a VRX that reports firmware 18.21.10 over the serial port, and Patch also checks the user's firmware image. If the real `AR_MPI_VO_SendFrame` couldn't be found, the call would return an error instead of showing the frame; that can't happen with `libmpi_vo.so` present, as it is in 18.21.10.
- **Not yet done:** a long test (over 30 minutes) with the DVR and the webcam ([next-steps.md](next-steps.md)).

## Crash safeguard

Like the webcam ([webcam.md](webcam.md#crash-safeguard)), the frame tap has a safeguard, so that a crash costs the goggle video once, not at every boot:

1. **Detection, outside `ar_ldy_gnd`:** the mod's crash collector `crashd` gets every crash dump from the kernel ([crash-reports.md](crash-reports.md)). If the crashed process has `vo_tap.so` loaded, the crash counts as one of the frame tap's, wherever in the app it happened: with the frame tap loaded, a crash elsewhere can't be told apart, and the safe reaction is the same. `vo_tap.so` itself adds no signal handlers to `ar_ldy_gnd`; it only names its worker thread `vo_tap`.
2. **On a crash** `crashd` writes `mods/vo_tap_fault.txt`: first line `disabled`, then `boot=`, `sig=` (the signal), `where=` (in `vo_tap.so`'s code, in its worker thread, called from `vo_tap.so`, or elsewhere in `ar_ldy_gnd`, with the thread's name), `uptime=`, `addr=` (the faulting address) and `pc=` (the crashing instruction, as `<file>+0x<offset>`), followed by the crash report: registers, backtrace, code addresses on the stack. The file is written whole and then renamed into place, so the hook never reads half of it. It also keeps the report as `mods/crash/ar_ldy_gnd.txt` and adds a line to `mods/events.log`. No core dump is written: it would hold about 19 MB of memory, with 6.1 MiB free on that partition. The crash itself goes ahead as it would have: the app ends, and the goggle video is gone until a power-cycle.
3. **Next boots:** while the flag says `disabled`, the boot hook runs without video: no preload, so `ar_ldy_gnd` runs exactly as stock, and no webcam, RTSP or video in the app. The status shows `tap_fault=disabled` and `video=off`.
4. **Re-enable:** the web app shows the crash (signal, where, boot, uptime) on connect, with **Re-enable video output** in the Status tab. That uploads `cleared`, which the hook moves over the flag and deletes at the next power-on. Patching again also clears it.

Not detected: a crash without a dump, i.e. the app killed with `SIGKILL` (e.g. by the kernel when memory runs out), and a hang. A crash of `ar_ldy_gnd` without the frame tap loaded keeps the stock behaviour: a `core` file in its working folder, if that can be written ([core dumps](../stock/system-architecture.md#core-dumps)).

**Tested on the VRX (2026-11-25)**, [record](../../tools/crash/records/2026-11-25_3_ar_ldy_gnd_frame_tap.txt):
1. `kill -SEGV $(pidof ar_ldy_gnd)`. The goggle video stopped, and `ar_ldy_gnd` was gone 1 s later. `crashd` wrote the flag, the report and the event line. No core file was written, and the agent (today `statusd`, `rtspd` and `remoted`), the webcam streamer and `GlassesUI` kept running.
2. After a power-cycle: `usb_mode_run=off`, `tap_fault=disabled`, and `ar_ldy_gnd` as stock (no `vo_tap.so` mapped, no `LD_PRELOAD`, no webcam). The goggles worked, and the web app showed the banner.
3. **Re-enable video output**, then a power-cycle: the flag was removed ("frame tap re-enabled by the app"), the frame tap was loaded again, and the webcam was back.
