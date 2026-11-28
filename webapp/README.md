# Ascent VRX Mod (web app)

An offline React app for the Caddx **Ascent VRX** (the base model, not the Ascent Pro), firmware **18.21.10**. It can:
- **Patch** the VRX with the parts you choose: video over USB (phone webcam, RTSP, the Video tab), the network server for the Video and Terminal tabs, a DHCP server, the fan controller and the crash collector;
- **Restore** it to stock;
- switch the optional **Fan** controller on or off and edit its temperature curve;
- show the mod's **Status** (updated every second over the USB network, including the radio link) and logs, and re-enable the webcam or the video output if a crash safeguard has turned it off;
- show the video in its **Video** tab and a root terminal in its **Terminal** tab, over the USB network.

Everything runs in the page. It talks to the VRX over its USB serial port with Web Serial (or WebUSB on Android phones), using the same updater file-upload command the Caddx PC Tool uses (`0x73`, see [../docs/stock/upgrade-serial-protocol.md](../docs/stock/upgrade-serial-protocol.md)).

> **Disclaimer.** This is an unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could leave it unable to boot or show video. **Use it entirely at your own risk.** The software, scripts and information here are provided "as is", without warranty of any kind, and the authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from their use.

## What you need

- Chrome or Edge on a desktop computer, or Chrome on an Android phone (Patch, Restore, Fan, Status and Logs; see below).
- Your official `Ascent_G_Gnd_18_21_10.img` (for Patch and Restore).
- A USB cable to the VRX.

No driver install and no network setup for Patch, Restore, Fan and Status: they use only the VRX's USB serial port, and Windows installs that driver automatically. In the browser's port picker it's **"Sirius - CDC Abstract Control Model (ACM) (COMx)"**; Device Manager calls it "USB Serial Device (COMx)". The USB network (a one-time RNDIS driver step on Windows) is needed only for RTSP and the Video tab (see [After patching](#after-patching)).

**Android phones.** Chrome on Android has Web Serial, but before Android 17 it lists no USB serial ports, so its picker says *No compatible devices found*. On Android the app therefore drives the VRX's serial port (the CDC-ACM interfaces of the USB device `1d75:0101`) directly over WebUSB: the picker lists only the VRX, and Android asks once to allow Chrome to use it. Only the serial interfaces are claimed, not RNDIS or the webcam. Everything that uses the serial port works the same; the Video and Terminal tabs need the USB network, which phones usually don't support. New: tested against a simulated USB device, not yet on a phone. On desktops the app stays with Web Serial (there the OS's serial driver owns the port, so WebUSB couldn't open it).

## Use it

1. Build it once (below), or take an existing `dist/index.html`. Or use the hosted page on GitHub Pages, with one setting for the network features ([below](#hosted-page-github-pages)).
2. Open `dist/index.html` in **Chrome or Edge** on a desktop. Double-clicking the file is enough; no server and no internet needed.
3. **Connect:** pick the VRX's serial port. First close the Caddx PC Tool and any serial terminal. The app has three pages, in the header: **Install** (Patch, Restore), **Use** (Status, Fan, Video, Terminal, Logs) and **How it works**. After Connect it opens **Use → Status** on a patched VRX and **Install → Patch** on a stock one. In Use, a note says when this app has another version of the mod than the VRX, with a link to Install to update it.
4. **Firmware image** (Install only: Patch and Restore): choose your official `Ascent_G_Gnd_18_21_10.img`. The app takes the stock boot script `fpv_gnd_run.sh` from it and checks it by SHA-256.
5. On connect, the app reads the mod's status. If a crash safeguard is active (the webcam's, or the frame tap's after a crash of the video app), a banner says so; the **Status** tab shows the details and a **Re-enable webcam** or **Re-enable video output** button. The **Logs** tab reads the mod's logs, safeguard flags and crash reports over serial; **Save all logs** keeps a copy. On a VRX without the mod, Status reports that it isn't installed.
   The Status tab also shows the radio link (connected or searching, the video channel, MCS and throughput, the signal level and the uplink power), from Caddx's radio daemon on the VRX.
   While the Status tab is open, the status (not the logs) is updated every second over the USB network, from `remoted`'s `/api/status`; never over serial, where each read is an upload that costs the updater a file handle until power-off. It pauses while the page is hidden or an upload or serial read runs, and stops with a note when the VRX doesn't answer or has restarted. **Pause** stops it by hand. Without `remoted` or the USB network, **Refresh** reads over serial as before.
6. Run Patch, Restore or Fan. Before you confirm, each tab has a **What changes on the VRX** line (counts and size) that opens the exact file list for your options. **How it works → VRX patch** has the full file lists of Patch, Restore and Fan, and what the boot hook does at the next and every power-on. **How it works → Connection** explains the webcam, RTSP, the Video tab and the USB network, with screenshots. Both come from the user guide in [../docs/guide/](../docs/guide/connection.md). Wait for the 60 s countdown, then power-cycle the VRX.

## Hosted page (GitHub Pages)

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) tests and builds the app on every push that changes `webapp/`, `mods/` or `docs/guide/`, and publishes the same single file to GitHub Pages. Set it up once in the repository: *Settings → Pages → Build and deployment → Source: GitHub Actions*. The page bundles the mod's programs as committed in `mods/`, so commit rebuilt programs together with their source.

GitHub Pages serves the app over `https`, and the browser blocks an `https` page from talking to the VRX's `http://192.168.3.102` as *mixed content*:

| On the hosted page | |
|---|---|
| Install (Patch, Restore), Status, Fan, Logs: everything over the serial port | Works |
| Video and Terminal tabs, the Status tab's updates every second: everything over the USB network | Blocked until allowed |

To allow it, once per browser: click the icon left of the address bar → *Site settings* → *Insecure content* → *Allow*, then reload. The app says so when it can't reach the VRX from an `https` page. The offline file (`index.html`, opened from disk) needs no setting.

## After patching

How to watch the video (phone webcam, RTSP in VLC, the Video tab) and the one-time USB network setup on Windows are in the user guide, [../docs/guide/connection.md](../docs/guide/connection.md), which the app shows under **How it works**. In short: a phone needs only a USB camera app; a PC installs the RNDIS driver once, then opens `rtsp://192.168.3.102/live.ch01` in VLC or uses the Video tab. RTSP is served by the mod's `rtspd` from the same encoder as the webcam, so the DVR keeps recording while you watch.

## Choosing the parts

The Patch tab lists the mod's parts with a checkbox each ([`src/core/components.ts`](src/core/components.ts)):

| Part | Files | Needs |
|---|---|---|
| Status (`statusd`) | `statusd` | Always installed: the app needs it to see the mod |
| Video capture (frame tap) | `vo_tap.so` | Crash reports (its crash safeguard) |
| USB webcam | `uvc_stream`, `uvc_gadget.sh`, `uvc_start.sh` | Video capture |
| RTSP stream (`rtspd`) | `rtspd` | Video capture |
| Video and terminal in this app (`remoted`) | `remoted` | – |
| DHCP server | `dhcpd` | – |
| Fan controller | `fan_ctl.sh` | – |
| Crash reports (`crashd`) | `crashd` | – |

Parts are cards, selected or not. Selecting a part selects what it needs, and a part that a selected one needs stays selected and locked (for example video capture while the webcam or RTSP is selected). Two more layers check the same: the patch plan adds every required part whatever the list passes it (`stagedSteps` in `recipes.ts`), and the boot hook loads the frame tap only if `crashd` is installed and executable, since the frame tap's crash safeguard depends on it. On a patched VRX the list starts from what's installed (`installed=` in the status, with each file's size and CRC-32), and each part shows whether Patch keeps, updates, adds or removes it. What's installed is what runs: there's no separate switch (the USB mode of versions up to 6 is gone). To leave the webcam out, or all video, deselect it and patch again. Patch doesn't set the fan controller: it has its own tab, used after patching. The Fan tab, the Video tab and Status say when their part isn't installed, and Status says why video or the webcam is off.

At the next power-on the boot hook installs the uploaded parts and deletes the program files of the parts left out. Settings (`fan_curve.txt`), logs and crash reports stay; an old `usb_mode.txt` is deleted. It then decides from the installed parts and the two crash safeguards whether video and the webcam run (`video=` and `webcam=` in the status).

## What it writes

| Action | Files | Takes effect |
|---|---|---|
| Patch | The files of the parts you select (all 10 by default) as `/usrdata/fpv/mods_new_*`, then the manifest `mods_staged.lst` (name + size of each), then `fpv_gnd_run.sh` (stock + boot hook) | Next power-on: the hook creates `/usrdata/fpv/mods/`. If the manifest is complete and every size matches, it moves `mods_new_*` into the folder and deletes the program files of parts the manifest doesn't list; otherwise it discards the upload and keeps the installed version. Then it moves settings in and sets exec bits |
| Restore | `mods_stock_gnd_run.sh` (stock copy), `fpv_gnd_run.sh` (one-time cleanup + stock) | Next power-on: the cleanup deletes the folder `mods/` and any `mods_*` uploads, then moves the stock copy over itself. From then on the VRX is stock |
| Fan | `/usrdata/fpv/mods_set_fan_curve.txt` (internal flash): the curve, or `off` | Next power-on: moved to `mods/fan_curve.txt`; the hook starts the fan controller if the file is there and not `off`. Restore deletes it with the folder |
| Status | `/tmp/mods/req/status` (RAM): a request that `statusd` deletes when it answers over the serial port | Right away. Nothing in flash |
| Re-enable webcam | `/usrdata/fpv/mods_set_uvc_fault.txt` with `cleared` (only shown after a webcam crash) | Next power-on: the hook moves it over the flag, deletes it and starts the webcam again |
| Re-enable video output | `/usrdata/fpv/mods_set_vo_tap_fault.txt` with `cleared` (only shown after a crash of the video app) | Next power-on: the hook moves it over the flag, deletes it and loads the frame tap again |
| Video, Terminal | Nothing: video and terminal over the USB network, with the access key from the status | – |

While it runs, the mod itself writes `mods/events.log` (internal flash, one line per boot, under 16 KB), the safeguard flags after a crash, and logs and the access key in `/tmp/mods` (RAM). See [../docs/mods/device-modifications.md](../docs/mods/device-modifications.md).

Why it works this way:
- The updater can only create or overwrite files. It can't delete, create folders or set permissions, so the boot hook does those at the next power-on.
- Payloads go to staging names, so a re-patch never overwrites a library or script that's currently running.
- The manifest is written after the payloads, so an interrupted re-patch never installs a half-written file (the hook installs only a complete, size-checked set).
- The boot script is written after the payload, so an interrupted patch leaves the VRX booting as before. It is the only Caddx file Patch changes.

The app only ever sends `0x3c` (info), `0x72`, `0x73` and `0x74`. The frame builder refuses everything else, so it never sends `0x75` (flash) or `0x03` (reboot).

On the VRX, after patching:

| File | Source |
|---|---|
| `mods/statusd` | `mods/statusd/statusd` (status over serial, log trimming) |
| `mods/rtspd` | `mods/rtspd/rtspd` (RTSP) |
| `mods/remoted` | `mods/remoted/remoted` (Video and Terminal tabs; files, commands) |
| `mods/vo_tap.so` | `mods/vo_tap/vo_tap.so` (frame tap + video encoder) |
| `mods/dhcpd` | `mods/dhcpd/dhcpd` |
| `mods/crashd` | `mods/crashd/crashd` (crash collector) |
| `mods/uvc_stream` | `mods/uvc/uvc_stream` |
| `mods/uvc_gadget.sh` | `mods/uvc/uvc_gadget.sh` |
| `mods/uvc_start.sh` | `mods/uvc/uvc_start.sh` (web-app version with the crash safeguard) |

The H.264 library is preloaded in the `both` and `rtsp` modes (not in `off`); the webcam runs only in `both`. Caddx's RTSP launcher (`tools/legacy/rtsp_start`) is no longer installed: `rtspd` serves RTSP.

## No Caddx code inside

`scripts/gen-payload.mjs` bundles only our own files from `../mods`: the builds, and the boot hook's text from `../mods/hook`. The stock scripts come from the user's own firmware image at run time:
- `src/core/firmware.ts` parses the image: ASW/OTRA header, LZO1X chunks, the `usr_data0` partition, UBI, and a flat UBIFS node scan.
- `src/core/recipes.ts` generates the patched and restore versions from those stock scripts, with the hook text from `mods/hook/`.

## Third-party code

The built page includes [React](https://react.dev) (MIT), [xterm.js](https://xtermjs.org) (MIT) for the terminal, and icons from [Lucide](https://lucide.dev) (`lucide-react`, ISC license, copyright Lucide Icons and Contributors). Their license texts are in `node_modules/<package>/LICENSE`.

## Develop

```
npm install
npm test                 # core tests; add VRX_IMG=<path to .img> for the image tests
npm run build            # -> dist/index.html (single file, ~1.7 MB with the screenshots and xterm.js)
npm run dev              # dev server (http://localhost:5173, Web Serial works on localhost)
```

`npm audit` reports a moderate esbuild advisory. It only affects the Vite **dev server**, not the built file.

| Path | Purpose |
|---|---|
| `src/core/otra.ts` | Updater protocol client (port of `tools/device/otra_client.py`) |
| `src/core/transport.ts`, `webserial.ts`, `webusb.ts`, `connect.ts` | The serial port: the shared receive buffer, Web Serial (desktop), WebUSB driving the CDC-ACM interfaces (Android phones), and which one this browser uses |
| `src/core/lzo.ts`, `firmware.ts`, `stock.ts` | Reading and verifying the stock scripts from the `.img` |
| `src/core/recipes.ts` | Assembles the boot hook and the restore cleanup from `mods/hook/*.sh` into `fpv_gnd_run.sh`; write plans, the fan setting, crash safeguards |
| `src/core/statusd.ts` | Status/log requests to `statusd` over serial and parsing its replies |
| `src/core/net.ts`, `src/core/video.ts` | Video and Terminal tabs: network access from the status, WebSocket URLs; video decoding with WebCodecs. Status tab: the status once a second over the network |
| `src/core/radio.ts` | The Status tab's radio tile from the status's `radio_*` lines |
| `src/ui/StatusTiles.tsx` | The Status tab's overview: one tile per item, grouped (link and picture, outputs, VRX, mod), with its state, key figures and bars for CPU and fan speed |
| `src/ui/` | React UI. `Guide.tsx` is the "How it works" page: it shows `guide.gen.ts` and adds the file lists and boot actions from `recipes.ts` |
| `scripts/gen-guide.mjs`, `scripts/guide-md.mjs` | Build the "How it works" page from the user guide in `../docs/guide/*.md` (its text and screenshots) into `src/ui/guide.gen.ts`, which isn't committed. The guide's Markdown subset is described in `guide-md.mjs` |
| `scripts/gen-payload.mjs` | Bundles the mod's VRX files into `src/core/payload.gen.ts` (not committed) |
| `test/core.test.ts` | Protocol (byte-identical to the Python client, fake VRX), the WebUSB transport (fake USB device), image parsing, generated scripts (`sh -n`), boot-hook and restore logic simulated in a temp folder |
