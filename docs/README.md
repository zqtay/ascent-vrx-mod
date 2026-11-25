# Caddx Ascent VRX: firmware reverse engineering

Notes from reverse engineering the Caddx Ascent ground unit (VRX) firmware `Ascent_G_Gnd_18_21_10.img`. The goal is to show the goggle video on a phone over USB.

> **Disclaimer.** This is an unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could leave it unable to boot or show video. **Use it entirely at your own risk.** The software, scripts and information here are provided "as is", without warranty of any kind, and the authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from their use.

## Current status (2026-11-23)

| Milestone | Status |
|---|---|
| Firmware image unpacked (all partitions and filesystems) | ✅ Done |
| USB network link to the VRX (RNDIS, `192.168.3.102`) | ✅ Working |
| Root shell on the VRX | ✅ Telnet (port 23) on the manual install; the web app replaces it with the Live tab's terminal (token-protected) |
| Built-in RTSP server enabled, stream viewable in VLC on a PC | ✅ Working: `rtsp://192.168.3.102/live.ch01` |
| DVR recording and streaming at the same time | ✅ Via the UVC webcam route (own encoder channel 12). RTSP still stops the DVR |
| Stream on a phone via RTSP/RNDIS | ❌ The test phone has no RNDIS host support (DHCP server on the VRX works, but the phone never sends traffic) |
| **Stream on a phone via USB webcam (UVC)** | ✅ **Live FPV video (H.264 1280×720 @ 30 fps) on the Android phone**; the DVR keeps recording while streaming; **starts automatically at boot** |
| USB output selection | ✅ Web app USB mode tab (`both` = webcam + network video, default / `rtsp` = network video only / `off`), stored in internal flash (`/usrdata/fpv/vrxmod/usb_mode.txt`). The older manual install used `usb_mode.txt` on the SD card |
| Web app: patch / restore / USB mode | 🧪 Built and tested off-device ([webapp/](../webapp/README.md)); on-device test pending |
| Webcam crash safeguard, logs, status in the web app | ✅ Tested on the VRX (2026-11-25): after a streamer crash (signal 11) the next boot skips the webcam, serial and network work, the app shows the crash, and Re-enable webcam brings it back. The agent answers the app's Status tab over the serial port ([protocol](upgrade-serial-protocol.md#reading-back-the-mods-status-agent)) |
| Network servers in the agent: token-protected HTTP/WebSocket on port 8080 (commands, files, terminal, H.264 video), replacing telnet; RTSP on port 554 from the webcam encoder, replacing Caddx's RTSP (DVR keeps recording) | ✅ Installed by the web app's Patch and working on the VRX: all 30 device checks pass, including RTSP on port 554 in VLC and ffmpeg. The Live tab (video, terminal) was tested in Edge ([network-server.md](network-server.md)) |
| Web app layout: mod in its own folder `/usrdata/fpv/vrxmod/`, older flat installs migrated | ✅ Tested on the VRX: an older install was migrated and the new files installed at the first boot. Restore was tested in simulation only |
| Load measurements | ✅ Worst case (DVR + webcam) ~48% CPU, display kept 60 fps, see [performance.md](performance.md) |

## Documents

| File | Contents |
|---|---|
| [firmware-image-format.md](firmware-image-format.md) | Layout of the `.img` update file, the compression, the partition table, and how to extract it |
| [system-architecture.md](system-architecture.md) | Hardware, boot chain, flash partitions, running processes, video pipeline, GPIOs, USB/network |
| [upgrade-serial-protocol.md](upgrade-serial-protocol.md) | The `ar_fpv_upgrade` protocol on the USB serial port (COM port) and the unrestricted file-write it allows |
| [shell-access.md](shell-access.md) | How the telnet root shell was installed and how to use it |
| [rtsp-streaming.md](rtsp-streaming.md) | The built-in RTSP server, the launcher library, how to watch the stream, its behaviour and risks |
| [uvc-webcam.md](uvc-webcam.md) | **USB webcam mode with live H.264**: architecture, components, deployment, Artosyn f_uvc quirks, encoder findings, host compatibility |
| [network-server.md](network-server.md) | The agent's HTTP/WebSocket and RTSP servers: token, API, video, measurements, `vrx_http.py` client |
| [performance.md](performance.md) | CPU / codec / USB / temperature measurements: idle, RTSP, UVC, DVR, DVR + UVC |
| [phone-streaming.md](phone-streaming.md) | Android route: DHCP server on the VRX, phone test steps, troubleshooting, UVC fallback |
| [device-modifications.md](device-modifications.md) | Every file changed on the VRX, and how to revert to stock |
| [tooling.md](tooling.md) | Setting up the Python environment, and a reference for every script in `tools/` |
| [next-steps.md](next-steps.md) | Encoder capacity findings, DVR plus stream options (A/B), the phone plan, open questions |

## Quick start (device already modified)

To modify a VRX, use the [web app](../webapp/README.md). It needs only Chrome or Edge: the USB serial port it uses gets its driver from Windows automatically, so there's no driver or network setup.

1. **Stream on the phone:** plug the VRX into the phone (USB-C/OTG) and open a USB camera app (e.g. "USB Camera" by Shenyao). The webcam starts automatically at boot. Nothing to set up.
2. **PC network link (only for RTSP and the app's Live tab):** connect the VRX to the PC by USB. Windows shows a USB serial COM port (driver installed automatically) and an RNDIS device with no driver. Install its driver once: Device Manager → RNDIS → Update driver → Browse my computer → Let me pick → Network adapters → Microsoft → **Remote NDIS Compatible Device**.
3. **IP address:** the VRX's DHCP server (`vrx_dhcpd`) gives the PC an address in `192.168.3.20`–`.29`, so no static IP is needed. If the adapter gets no `192.168.3.x` address, set a static IP of `192.168.3.10`, mask `255.255.255.0`.
4. **Stream on the PC:** in the web app's **Live** tab, or in VLC: `rtsp://192.168.3.102/live.ch01` (set VLC's network caching to about 150 ms for less delay). The air unit must be powered and linked. (Windows camera apps can't show the H.264 webcam.)
5. **Shell:** the web app's **Live** tab → **Open terminal**, or `python tools/vrx_http.py term`. (The manual install has telnet instead: `telnet 192.168.3.102`.)
6. **USB output:** choose it in the web app's USB mode tab (Webcam + network video / Network video only / Off), then power-cycle. It's stored in internal flash; the SD card is not used. If the serial port or USB network keeps disappearing: set *Off* and power-cycle. If the webcam streamer crashes, the crash safeguard skips the webcam from the next power-on so the serial port stays reachable; the app's Status tab shows it and can re-enable the webcam.

## Safety summary

- Nothing in the boot chain was modified. The bootloader, kernel, root filesystem and signed partitions are stock.
- All changes are in the writable `/usrdata` partition in internal flash (see [device-modifications.md](device-modifications.md)), and all of them can be reverted.
- A stock Caddx firmware update rewrites `/usrdata` and removes all modifications.
- While a stream viewer is connected, DVR recording stops (Caddx's own code), and a crash in the streaming code would cut the goggle video until a power cycle. Don't connect a viewer during flights you depend on until a long bench test has passed.
