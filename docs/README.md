# Caddx Ascent VRX: firmware reverse engineering and USB video mod

Notes from reverse engineering the Caddx Ascent ground unit (VRX) firmware `Ascent_G_Gnd_18_21_10.img`, and the mod built on them: the goggle video over USB, on a phone or a PC.

> **Disclaimer.** This is an unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could leave it unable to boot or show video. **Use it entirely at your own risk.** The software, scripts and information here are provided "as is", without warranty of any kind, and the authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from their use.

The docs are in two folders:
- **[stock/](#stock-firmware-stock)**: the Caddx firmware as shipped: its format, architecture, protocols, behaviour and quirks.
- **[mods/](#the-mod-mods)**: everything about our mod: what it installs, how it works, how it was tested.

## Current status (2026-11-25)

| Milestone | Status |
|---|---|
| Firmware image unpacked (all partitions and filesystems) | ✅ Done |
| USB network link to the VRX (RNDIS, `192.168.3.102`) | ✅ Working; the mod's DHCP server gives the PC an address |
| **Phone via USB webcam (UVC)** | ✅ Live FPV video (H.264 1280×720 at 30 fps) in an Android USB camera app; the DVR keeps recording; starts at boot |
| PC via RTSP (VLC) and the web app's Live tab | ✅ Served by the mod's `rtspd` and `remoted` from the same encoder; the DVR keeps recording |
| Web app: Patch, Restore, USB mode, Fan, Status, Live | ✅ Tested on the VRX (2026-11-24/25), including Restore → Patch ([webapp/](../webapp/README.md)) |
| Webcam crash safeguard | ✅ Tested on the VRX: after a streamer crash the next boot skips the webcam so serial and network stay reachable; Re-enable brings it back |
| Frame-tap crash safeguard | ✅ Tested on the VRX: after a crash of the video app with the frame tap loaded, the next boots run it as stock; Re-enable brings the frame tap back ([frame-tap.md](mods/frame-tap.md#crash-safeguard)) |
| Crash collector `crashd` | ✅ Installed and tested on the VRX: reports for the mod's programs, stock core files for the rest, the frame-tap flag ([crash-reports.md](mods/crash-reports.md), records in [tools/crash/records/](../tools/crash/records/README.md)) |
| Shell on the VRX | ✅ `remoted`'s terminal (web app Live tab, `vrx_http.py term`), key-protected; telnet only as emergency access |
| Phone via RTSP over RNDIS | ❌ The test phone has no RNDIS host support |
| Load measurements | ✅ Worst case (DVR + webcam) about 48% CPU, display kept 60 fps; RTSP through `rtspd` still to measure |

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
| [usb-gadget.md](stock/usb-gadget.md) | USB gadget setup, the USB controller's endpoint/FIFO limits, the Artosyn UVC driver's quirks |
| [open-questions.md](stock/open-questions.md) | What isn't known yet (signature, root password, unknown ports, …) |

## The mod (`mods/`)

| File | Contents |
|---|---|
| [device-modifications.md](mods/device-modifications.md) | Every file the web app installs or the mod creates, and how to revert to stock |
| [daemons.md](mods/daemons.md) | The mod's three daemons at a glance: how they relate, running copies by hand, what changed when the agent was split |
| [statusd.md](mods/statusd.md) | `statusd`: status and logs over the serial port (protocol, payload), log trimming, process watch |
| [remoted.md](mods/remoted.md) | `remoted`: the key-protected HTTP/WebSocket API (Live tab: video, terminal; files, commands), the `vrx_http.py` client |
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

1. **Stream on the phone:** plug the VRX into the phone (USB-C/OTG) and open a USB camera app (e.g. "USB Camera" by Shenyao). The webcam starts automatically at boot.
2. **PC network link (only for RTSP and the Live tab):** Windows shows the VRX's network adapter as "RNDIS" with no driver. Install it once: Device Manager → RNDIS → Update driver → Browse my computer → Let me pick → Network adapters → Microsoft → **Remote NDIS Compatible Device**. The mod's DHCP server then gives the PC an address (`192.168.3.20`–`.29`); otherwise set `192.168.3.10` / `255.255.255.0`.
3. **Stream on the PC:** the web app's **Live** tab, or VLC: `rtsp://192.168.3.102/live.ch01` (set VLC's network caching to about 150 ms for less delay). The air unit must be powered and linked. Windows camera apps can't show the H.264 webcam.
4. **Shell:** the web app's **Live** tab → **Open terminal**, or `python tools/device/vrx_http.py term`.
5. **USB output:** the web app's USB mode tab (Webcam + network video / Network video only / Off), then power-cycle. If the serial port or USB network keeps disappearing, choose *Off*.
6. **Fan (optional):** the web app's Fan tab, after patching: *Temperature curve* runs the fan from the chip temperature, quieter when it's cool; *Off* keeps the stock 100 %. Power-cycle to apply ([mods/fan.md](mods/fan.md)).

## Safety summary

- Nothing in the boot chain is modified: the bootloader, kernel, root filesystem and signed partitions stay stock.
- All changes are in the writable `/usrdata` partition in internal flash ([mods/device-modifications.md](mods/device-modifications.md)), and the web app's Restore reverts them.
- A stock Caddx firmware update rewrites `/usrdata` and removes the mod.
- The mod's only code inside the Caddx video app is the small frame tap `vo_tap.so`, which takes over its display call ([mods/frame-tap.md](mods/frame-tap.md)); a crash there would stop the goggle video until a power-cycle, and its crash safeguard then starts the video app without it until re-enabled. The webcam and the daemons run as separate programs. A long bench test (over 30 minutes) is still to do.
