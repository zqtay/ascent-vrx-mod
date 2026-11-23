# Caddx Ascent VRX: firmware reverse engineering

Notes from reverse engineering the Caddx Ascent ground unit (VRX) firmware `Ascent_G_Gnd_18_21_10.img`. The goal is to show the goggle video on a phone over USB.

## Current status (2026-11-23)

| Milestone | Status |
|---|---|
| Firmware image unpacked (all partitions and filesystems) | ✅ Done |
| USB network link to the VRX (RNDIS, `192.168.3.102`) | ✅ Working |
| Root shell on the VRX (telnet, port 23) | ✅ Installed and working |
| Built-in RTSP server enabled, stream viewable in VLC on a PC | ✅ Working: `rtsp://192.168.3.102/live.ch01` |
| DVR recording and streaming at the same time | ✅ Via the UVC webcam route (own encoder channel 12). RTSP still stops the DVR |
| Stream on a phone via RTSP/RNDIS | ❌ The test phone has no RNDIS host support (DHCP server on the VRX works, but the phone never sends traffic) |
| **Stream on a phone via USB webcam (UVC)** | ✅ **Live FPV video (H.264 1280×720 @ 30 fps) on the Android phone**; the DVR keeps recording while streaming; **starts automatically at boot** |
| USB output selection | ✅ `usb_mode.txt` on the SD card: `both` (default) / `uvc` / `rtsp` / `off` |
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
| [performance.md](performance.md) | CPU / codec / USB / temperature measurements: idle, RTSP, UVC, DVR, DVR + UVC |
| [phone-streaming.md](phone-streaming.md) | Android route: DHCP server on the VRX, phone test steps, troubleshooting, UVC fallback |
| [device-modifications.md](device-modifications.md) | Every file changed on the VRX, and how to revert to stock |
| [tooling.md](tooling.md) | Setting up the Python environment, and a reference for every script in `tools/` |
| [next-steps.md](next-steps.md) | Encoder capacity findings, DVR plus stream options (A/B), the phone plan, open questions |

## Quick start (device already modified)

1. Connect the VRX to the PC by USB. Windows shows an RNDIS network adapter and a USB serial COM port.
2. Give the RNDIS adapter a static IP of `192.168.3.10`, mask `255.255.255.0`. The VRX runs no DHCP server.
3. Shell: `telnet 192.168.3.102` (PuTTY: connection type Telnet; press Enter if the screen stays black).
4. Stream on the PC: in VLC, open `rtsp://192.168.3.102/live.ch01`. The air unit must be powered and linked.
5. Stream on the phone: plug the VRX into the phone (USB-C/OTG) and open a USB camera app (e.g. "USB Camera" by Shenyao). The webcam starts automatically at boot.
6. Choose the USB output with `usb_mode.txt` in the root of the SD card (`both` / `uvc` / `rtsp` / `off`), then power-cycle. If USB ever misbehaves: set `rtsp` with a card reader and power-cycle.

## Safety summary

- Nothing in the boot chain was modified. The bootloader, kernel, root filesystem and signed partitions are stock.
- All changes are in the writable `/usrdata` partition in internal flash (see [device-modifications.md](device-modifications.md)), and all of them can be reverted.
- A stock Caddx firmware update rewrites `/usrdata` and removes all modifications.
- While a stream viewer is connected, DVR recording stops (Caddx's own code), and a crash in the streaming code would cut the goggle video until a power cycle. Don't connect a viewer during flights you depend on until a long bench test has passed.
