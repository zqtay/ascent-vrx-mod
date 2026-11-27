# Caddx Ascent VRX: firmware reverse engineering and the Ascent VRX Mod

Notes from reverse engineering the Caddx Ascent ground unit (VRX) firmware `Ascent_G_Gnd_18_21_10.img`, and the mod built on them, the **Ascent VRX Mod**: what it does and how to start are on the [project's front page](../README.md). This page is the index of the docs.

> **Disclaimer.** This is an unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could leave it unable to boot or show video. **Use it entirely at your own risk.** The software, scripts and information here are provided "as is", without warranty of any kind, and the authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from their use.

The docs are in three folders:
- **[guide/](#user-guide-guide)**: the user guide: connecting, watching the video, what the app writes. The web app shows these pages as its **How it works**.
- **[stock/](#stock-firmware-stock)**: the Caddx firmware as shipped: its format, architecture, protocols, behaviour and quirks.
- **[mods/](#the-mod-mods)**: everything about our mod: what it installs, how it works, how it was tested.

## Current status (2026-11-27)

| Milestone | Status |
|---|---|
| Firmware image unpacked (all partitions and filesystems) | ✅ Done |
| USB network link to the VRX (RNDIS, `192.168.3.102`) | ✅ Working; the mod's DHCP server gives the PC an address |
| **Phone via USB webcam (UVC)** | ✅ Live FPV video (H.264 1280×720 at 30 fps) in an Android USB camera app; the DVR keeps recording; starts at boot |
| PC via RTSP (VLC) and the web app's Video tab | ✅ Served by the mod's `rtspd` and `remoted` from the same encoder; the DVR keeps recording |
| Web app: Install (Patch, Restore), Use (Status, Fan, Video, Terminal, Logs) | ✅ Tested on the VRX (2026-11-24/25), including Restore → Patch ([webapp/](../webapp/README.md)). Mod version 7 (optional parts, no USB mode) patched and tested on 2026-11-27: 30 of 30 device checks |
| Status in the app | ✅ The radio link, CPU, memory, temperature and fan, updated every second over the USB network ([statusd.md](mods/statusd.md#the-payload)); the radio read tested on the VRX with the link up |
| Fan controller | ✅ Running on the VRX along the user's curve ([fan.md](mods/fan.md)); a long thermal test is still to do |
| Webcam crash safeguard | ✅ Tested on the VRX: after a streamer crash the next boot skips the webcam so serial and network stay reachable; Re-enable brings it back |
| Frame-tap crash safeguard | ✅ Tested on the VRX: after a crash of the video app with the frame tap loaded, the next boots run it as stock; Re-enable brings the frame tap back ([frame-tap.md](mods/frame-tap.md#crash-safeguard)) |
| Crash collector `crashd` | ✅ Installed and tested on the VRX: reports for the mod's programs, stock core files for the rest, the frame-tap flag ([crash-reports.md](mods/crash-reports.md), records in [tools/crash/records/](../tools/crash/records/README.md)) |
| Shell on the VRX | ✅ `remoted`'s terminal (web app Terminal tab, `vrx_http.py term`), key-protected; telnet only as emergency access |
| Phone via RTSP over RNDIS | ❌ The test phone has no RNDIS host support |
| Video app crash at link-up | ⚠️ A bug in Caddx's own video app, in the stock firmware too, seen once ([firmware-bugs.md](stock/firmware-bugs.md)); a possible fix through the frame tap is not done |
| Load measurements | ✅ Worst case (DVR + webcam) about 48% CPU, display kept 60 fps; RTSP through `rtspd` still to measure |

## User guide (`guide/`)

| File | Contents |
|---|---|
| [connection.md](guide/connection.md) | Connecting the app; watching on a phone (webcam), in VLC (RTSP) or in the Video tab; the one-time USB network setup on Windows |
| [patch.md](guide/patch.md) | What Patch, Restore, Fan and Status write, how the files get onto the VRX, the status, the crash safeguards, and what stays stock |

These pages are the only copy of the user instructions: the web app builds its **How it works** page from them (`webapp/scripts/gen-guide.mjs`), screenshots included. They use a small Markdown subset, described at the top of [`webapp/scripts/guide-md.mjs`](../webapp/scripts/guide-md.mjs); the build fails on anything outside it. Developer details belong in `mods/` and `stock/`.

## Stock firmware (`stock/`)

| File | Contents |
|---|---|
| [firmware-image-format.md](stock/firmware-image-format.md) | Layout of the `.img` update file, the compression, the partition table, and how to extract it |
| [system-architecture.md](stock/system-architecture.md) | Hardware, boot chain, filesystems, startup sequence, processes, video pipeline, USB/network, remote access, GPIOs |
| [pwm.md](stock/pwm.md) | The PWM outputs: the buzzer (who beeps, and the updater's chirping after every upload), the fan (hard-coded 100 %), the LCD backlight |
| [upgrade-serial-protocol.md](stock/upgrade-serial-protocol.md) | The updater's protocol on the USB serial port (COM port), its pitfalls, and the unrestricted file write it allows |
| [rtsp-server.md](stock/rtsp-server.md) | The dormant RTSP server inside `ar_ldy_gnd`: call chain, stream, behaviour and risks |
| [video-encoder.md](stock/video-encoder.md) | Display and encoder API: channels, what works and what doesn't, attribute layout |
| [radio.md](stock/radio.md) | The AR8030 radio: firmware loading, the radio daemon on TCP port 50000 and its protocol, the firmware's debug commands, and that it has no raw sample capture |
| [firmware-bugs.md](stock/firmware-bugs.md) | Bugs in Caddx's programs: the video app can crash when the air unit links up (a 256-byte read from a 7-byte buffer), when that code runs, and what it means for flying |
| [usb-gadget.md](stock/usb-gadget.md) | USB gadget setup, the USB controller's endpoint/FIFO limits, the Artosyn UVC driver's quirks |
| [open-questions.md](stock/open-questions.md) | What isn't known yet (signature, root password, unknown ports, …) |

## The mod (`mods/`)

| File | Contents |
|---|---|
| [device-modifications.md](mods/device-modifications.md) | Every file the web app installs or the mod creates, and how to revert to stock |
| [daemons.md](mods/daemons.md) | The mod's three daemons at a glance: how they relate, running copies by hand, what changed when the agent was split |
| [statusd.md](mods/statusd.md) | `statusd`: status and logs over the serial port (protocol, payload), log trimming, process watch |
| [remoted.md](mods/remoted.md) | `remoted`: the key-protected HTTP/WebSocket API (Video and Terminal tabs; files, commands), the `vrx_http.py` client |
| [rtspd.md](mods/rtspd.md) | `rtspd`: the RTSP server (VLC), compared with Caddx's |
| [frame-tap.md](mods/frame-tap.md) | How the mod gets the video: `vo_tap.so` takes over the video app's display call, the stock and modded paths, the encoder thread, the ring buffer, cost and risks |
| [webcam.md](mods/webcam.md) | The USB webcam: architecture, files, crash safeguard and its test, host compatibility |
| [fan.md](mods/fan.md) | The fan controller: fan speed from the chip temperature along a curve (`fan_curve.txt`), its safety rules, status and test |
| [crash-reports.md](mods/crash-reports.md) | The crash collector `crashd`: crash reports (registers, backtrace, stack) for the mod's programs and the frame tap instead of core dumps in flash, stock core files for the rest, and how to read a report on the PC |
| [performance.md](mods/performance.md) | CPU, codec, USB and temperature measurements |
| [phone-streaming.md](mods/phone-streaming.md) | The RTSP-over-RNDIS attempt on an Android phone and the DHCP server |
| [manual-install.md](mods/manual-install.md) | History: the telnet shell, the RTSP launcher and the hand-installed webcam, before the web app |
| [next-steps.md](mods/next-steps.md) | Plans, decisions and what's left |

Shared: [tooling.md](tooling.md): the Python environment, the PC's network setup, every script in `tools/` (PC side), and the mod's VRX code in [`mods/`](../mods/README.md).

## Quick start

To modify a VRX, use the [web app](../webapp/README.md). It needs only Chrome or Edge: the USB serial port it uses gets its driver from Windows automatically.

1. **Watch the video** on a phone (webcam), in VLC (RTSP) or in the app's Video tab, and set up the PC's USB network once (only for RTSP and the Video tab): [guide/connection.md](guide/connection.md). The app shows the same guide under **How it works**.
2. **Shell:** the web app's **Terminal** tab → **Open terminal**, or `python tools/device/vrx_http.py term`.
3. **What runs:** the parts you choose in Patch. To leave something out, for example the webcam (then serial and the USB network no longer depend on it) or all video for a flight, deselect it and patch again.
4. **Fan (optional):** the web app's Fan tab, after patching: *Temperature curve* runs the fan from the chip temperature, quieter when it's cool; *Off* keeps the stock 100 %. Power-cycle to apply ([mods/fan.md](mods/fan.md)).

## Safety summary

- Nothing in the boot chain is modified: the bootloader, kernel, root filesystem and signed partitions stay stock.
- All changes are in the writable `/usrdata` partition in internal flash ([mods/device-modifications.md](mods/device-modifications.md)), and the web app's Restore reverts them.
- A stock Caddx firmware update rewrites `/usrdata` and removes the mod.
- The mod's only code inside the Caddx video app is the small frame tap `vo_tap.so`, which takes over its display call ([mods/frame-tap.md](mods/frame-tap.md)); a crash there would stop the goggle video until a power-cycle, and its crash safeguard then starts the video app without it until re-enabled. The webcam and the daemons run as separate programs. A long bench test (over 30 minutes) is still to do.
- Caddx's video app itself can crash when the air unit links up, stock firmware included ([stock/firmware-bugs.md](stock/firmware-bugs.md)). The mod doesn't cause it, but the frame tap shares the app's memory and so changes when it happens.
