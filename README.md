# Ascent VRX Mod

Video over USB, fan control and live status for the Caddx **Ascent VRX** (the base model, not the Ascent Pro), firmware **18.21.10**. It's installed, set up and removed with an offline web app over the VRX's USB serial port. No firmware is flashed, and Restore puts the VRX back to stock.

![The web app's Use page: connected to a VRX on firmware 18.21.10, the Video tab playing the goggle picture live at 1280×720 and 30 fps, with the RTSP address for VLC below it](docs/guide/images/webapp-screenshot.png)

> **Disclaimer.** This is an unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could leave it unable to boot or show video. **Use it entirely at your own risk.** The software, scripts and information here are provided "as is", without warranty of any kind, and the authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from their use.

## What it does

- **Video over USB**, while the goggles and the DVR keep working as usual:
  - on a phone: the VRX shows up as a USB camera (H.264, 1280×720 at 30 fps) for any USB camera app;
  - on a PC: an RTSP stream for VLC, or the web app's **Video** tab, which has no player buffer.
- **Fan control:** the fan follows the chip temperature along a curve you set, instead of running at 100 % all the time.
- **Status:** the radio link (channel, MCS, throughput, signal), what runs, CPU, memory, temperature and fan, updated every second over the USB network. The logs and crash reports have a tab of their own.
- **A root terminal** in the Terminal tab, for development.
- **Crash safeguards:** if the webcam streamer crashes, or the video app crashes while the mod's frame tap is loaded, the next power-on skips that part, so the goggles and the USB link stay usable. The app shows what happened, with a crash report.
- **Optional parts:** install only what you need; what's installed is what runs. The fan curve is set later in its own tab.

## Getting started

You need Chrome or Edge on a computer (or Chrome on an Android phone, for everything but the Video and Terminal tabs), a USB cable, and your official firmware image `Ascent_G_Gnd_18_21_10.img` from Caddx. The app takes the stock boot script from it, so no Caddx files are in this repository.

1. Open the web app: build it (`cd webapp && npm install && npm run build`), then open `webapp/dist/index.html`. It's a single file that works offline. Or use the hosted page on this repository's GitHub Pages: for the Video and Terminal tabs, allow *Insecure content* for it once ([why](webapp/README.md#hosted-page-github-pages)).
2. **Connect** to the VRX's serial port, and choose the firmware image.
3. **Patch**, wait for the 60 s countdown, then power-cycle the VRX.

How to connect, watch the video on a phone or a PC, and set up the USB network: [docs/guide/connection.md](docs/guide/connection.md), also shown in the app under **How it works**. What each action writes to the VRX: [docs/guide/patch.md](docs/guide/patch.md). The app in detail: [webapp/README.md](webapp/README.md).

## How it works

The VRX's updater accepts file uploads over its USB serial port, as Caddx's PC Tool uses it. The web app uploads the mod's programs and a boot script with a small hook; at the next power-on the hook installs them, but only if every file arrived complete. A frame tap inside Caddx's video app sends each displayed frame to a spare hardware H.264 encoder; small daemons serve the webcam, RTSP, the Video tab and the status from it. Everything the mod writes to flash is in `/usrdata/fpv`; the bootloader, kernel, system partition and Caddx's programs stay stock.

## Repository

| Folder | Contents |
|---|---|
| [webapp/](webapp/README.md) | The web app: Install (Patch, Restore) and Use (Status, Fan, Video, Terminal, Logs), plus How it works (React, built into one offline HTML file; also deployable to GitHub Pages) |
| [mods/](mods/README.md) | What runs on the VRX: the boot hook, the daemons (`statusd`, `rtspd`, `remoted`), the frame tap, the webcam, the DHCP server, the crash collector and the fan controller |
| [docs/](docs/README.md) | The user guide, and the notes from reverse engineering the firmware and building the mod: the firmware format, the updater's protocol, the radio, the video encoder, measurements |
| [tools/](tools/README.md) | PC-side Python tools: unpacking the firmware, talking to the VRX (status, files, terminal, radio), crash tests and measurements |

The firmware image and anything unpacked from it are not part of the repository (`extracted/` is ignored); [docs/stock/firmware-image-format.md](docs/stock/firmware-image-format.md) describes how to unpack your own copy.

## Status

Tested on one VRX (firmware 18.21.10): the webcam on an Android phone, RTSP and the Video tab on a PC, Patch, Restore and the settings, the crash safeguards, and the fan controller. A long bench test (over 30 minutes) is still to do. Details, and what's next: [docs/README.md](docs/README.md#current-status-2026-11-27) and [docs/mods/next-steps.md](docs/mods/next-steps.md).

**Known firmware bug:** Caddx's own video app can crash when the air unit links up (at power-on, and at every re-link after a lost link), leaving the goggles without a picture until a power-cycle. It's in the stock firmware and happens with or without the mod; it was seen once. Details: [docs/stock/firmware-bugs.md](docs/stock/firmware-bugs.md).

## Credits

- **[ar8030-go-client](https://github.com/crosstyan/ar8030-go-client)** by crosstyan: a Go client for the Artosyn radio daemon, written for another product with the same AR8030 chip. The radio protocol that the mod's status and `tools/device/vrx_radio.py` use comes from it.
- **[MissingLynk](https://github.com/Missing-Lynk/MissingLynk)** and its **[ml-datasheets](https://github.com/Missing-Lynk/ml-datasheets)**: open firmware and documentation for Artosyn-based FPV devices. The radio's request codes and input lengths, the MCS coding, and the warning about which requests can crash the radio firmware come from them.
- **Third-party code in the web app:** React, xterm.js and Lucide icons; see [webapp/README.md](webapp/README.md#third-party-code) for their licenses.

Neither radio project is about Caddx; what they document was checked on the VRX before the mod relied on it ([docs/stock/radio.md](docs/stock/radio.md)).

This project was developed with **[Claude](https://www.anthropic.com/claude)**, Anthropic's AI assistant, through Claude Code. Claude helped with:
- reverse engineering the firmware;
- writing the mod's VRX programs, the web app and the PC tools;
- testing on the device and analysing crashes;
- writing these docs.

Every change was directed, reviewed and tested on real hardware by the project's author.

## License

[GPL-3.0-or-later](LICENSE)