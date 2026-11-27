# VRX patch

What each action writes to the VRX, and what happens at power-on. The app has two views: Install (Patch, Restore) and Use (Status, Fan, Video, Terminal, Logs). After you connect, it opens Use on a patched VRX and Install on a stock one.

<!-- github -->
> In the app, each action below also lists the files it writes and what the boot hook does at the next and every power-on, generated from the same data the app writes with. The complete list of files is in [device-modifications.md](../mods/device-modifications.md).
<!-- /github -->

## How the files get onto the VRX

The app uses the VRX's updater over the USB serial port, the same file upload the Caddx PC Tool uses. It can only write files: it can't create folders, delete, rename or set permissions. So Patch uploads files under temporary names next to the mod's folder, plus a list of their sizes, then the boot script. At the next power-on a hook in the boot script creates the folder `/usrdata/fpv/mods` and moves the files in, but only if every file arrived complete. Settings (the fan, re-enabling the webcam or the video output) are uploaded the same way and moved in at the next power-on. The boot script is written after the files, so an interrupted upload leaves the VRX booting as before. Restore writes the stock script plus a one-time cleanup.

## Patch

Installs the parts of the mod you select, or updates them on a VRX that is already patched; parts you deselect are removed at the next power-on. What's installed is what runs: there's no separate switch. The fan controller is set in its own tab.

<!-- app: action patch -->

## Restore

Puts the stock boot script back. The mod files are removed at the next power-on, after which the VRX runs exactly as stock.

<!-- app: action restore -->

## Fan

Writes only the fan controller setting: Off (the stock 100 %), or the temperature curve.

<!-- app: action fan -->

## Status

Reads what the mod is doing and its logs. Runs automatically when you connect. Nothing is written to flash, except by **Re-enable webcam** or **Re-enable video output**, which appear only after a crash.

<!-- app: action status -->

## Status and logs

The updater can't send files back, so the mod includes a small status daemon (`mods/statusd`). The app uploads a short request to `/tmp/mods/req/status` (RAM). statusd sees it, deletes it, and writes the answer straight to the same serial port: the live state, the logs, and remoted's access key. The Caddx updater itself is not changed. A VRX without statusd never answers, and the app then reports that the mod isn't installed.

With that key, while the Status tab is open, the app reads the live state once a second from remoted over the USB network instead (the logs on demand, in the Logs tab). Over serial that would be one upload per second, and every upload keeps a file open in the updater until power-off. The live state includes the radio link, which the mod reads from Caddx's radio daemon on the VRX.

Two more daemons serve the USB network: rtspd the RTSP stream (port 554), and remoted the Video and Terminal tabs (port 8080). Each viewer or session runs in its own process, so a problem there can't affect the goggles or the serial port.

Logs are in `/tmp/mods` in RAM and start fresh at every power-on: the boot hook, the daemons (statusd: processes starting and exiting; rtspd and remoted: viewers and sessions), the webcam, the frame tap, the DHCP server, the crash collector and the fan controller. Each is kept under 96 KB. Kept in flash: `mods/events.log` (one line per boot, installs and crashes, under 16 KB) and the safeguard flags. The Logs tab reads them, and **Save all logs** keeps a copy, for example to report a problem.

## Webcam crash safeguard

The VRX's USB is one device with several functions: network, serial and, with the mod, the webcam. Once the webcam is part of it, the Artosyn webcam driver keeps all of USB connected only while the webcam streamer runs. If the streamer exits, USB disappears, serial included, until the next power-cycle. The goggles themselves keep working.

If that happens, the webcam start script writes `mods/uvc_fault.txt`. At every later power-on the boot hook skips the webcam, while RTSP and the Video tab keep working. The serial port therefore stays reachable. The app shows the crash (exit code, boot number, the last log lines) on connect, and **Re-enable webcam** tries the webcam again at the next power-on. Patching again also re-enables it. Stopping the streamer by a signal, as a reboot does, doesn't count as a crash.

The frame tap (`vo_tap.so`) runs inside the Caddx video app, so a crash there stops the goggle video until a power-cycle. It has its own safeguard: if the video app crashes while the frame tap is loaded, the mod's crash collector writes `mods/vo_tap_fault.txt`, and from the next power-on the VRX starts the video app without the frame tap, exactly as stock (no webcam, RTSP or video in the app). The app shows the crash on connect, and **Re-enable video output** loads the frame tap again at the next power-on.

Crash reports: the mod hands every crash dump to its crash collector (`crashd`). For the mod's own programs, and for the video app while the frame tap is loaded, it writes a short report (registers, code addresses, stack) to `mods/crash/` instead of a core dump of up to tens of MB in the small flash; every other program still gets its stock `core` file. The reports are listed with the logs in the Logs tab.

## Nothing else changes

The bootloader, kernel, system partition, `/factory` and every Caddx program stay stock, and no firmware is flashed. Everything the app and the mod write to flash is in `/usrdata/fpv` in the VRX's internal flash: the folder `mods` and the boot script `fpv_gnd_run.sh`. The SD card is not used. Logs and status requests are in `/tmp/mods` (RAM). A stock Caddx firmware update also removes the mod.
