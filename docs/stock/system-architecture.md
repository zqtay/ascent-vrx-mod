# VRX system architecture (firmware 18.21.10)

## Hardware

| Component | Details |
|---|---|
| Main SoC | Artosyn **AR9301** (AR9311 peripherals), codename "Sirius", 2× ARM Cortex-A53 (aarch64), 256 MB RAM (`mem=256m`) |
| Radio baseband | Artosyn **AR8030**, connected over SDIO (`artosyn_sdio.ko`, firmware `bb_demo_gnd_*.img`) |
| Storage | SPI-NAND (Macronix MX35LF1GE4AB driver present), UBI/UBIFS |
| HDMI | Lontium **LT9611** MIPI-DSI → HDMI bridge (I2C, reset GPIO 107, IRQ GPIO 106) |
| IMU | InvenSense MPU-6509 (SPI) |
| DVR | microSD, `/dev/mmcblk2p1`, vfat, mounted at `/usrdata/record` |

Device info reported over the serial protocol: `18.21.10 | Ascent_VRX | Ascent_G_Gnd_18_21_10 | 0387 | FPV-Ascent-Gnd-485-V1.2-1.0`. Board type 485, which the startup script maps to "CX11".

## Boot chain

SPL → ARM Trusted Firmware (bl31) → U-Boot → Linux 4.9.38 (`aarch64`, built Aug 14 2026, GCC 7.5).

Kernel command line (from `env0`):
```
console=ttyS0,1152000 ... mem=256m ubi.mtd=15,2048 ubi.block=0,0 root=/dev/ubiblock0_0
rootfstype=squashfs rootwait ro flagfile=/usrdata/sirius-clean-system-flag
```
Note the unusual 1,152,000-baud UART console, which has a `getty` login (root password unknown).

## Filesystems at runtime

| Mount | Device | Type | Writable | Notes |
|---|---|---|---|---|
| `/` | `ubiblock0_0` | squashfs | ❌ | Root filesystem from `userapp` (17.3 MB, full) |
| `/usrdata` | `ubi7_0` | UBIFS | ✅ | 15.2 MB, ~6.4 MB free. Holds the FPV apps and their start-up scripts (and the mod, see [../mods/device-modifications.md](../mods/device-modifications.md)) |
| `/tmp/fpvdata` | `ubi8_0` | UBIFS | ✅ | `GlassesUI` (from `fpv_data`) |
| `/factory` | `ubi10_0` | UBIFS | ✅ | Factory config (JSON files) |
| `/usrdata/record` | `mmcblk2p1` | vfat | ✅ | DVR SD card |
| `/tmp`, `/dev`, `/dev/shm` | tmpfs | RAM | ✅ | Cleared on reboot |

## Startup sequence

1. `/etc/inittab` → `/etc/init.d/rcS` → `mount_fs.sh` → `start.sh`. `start.sh` sources `start_common.sh`, `start_ssh.sh` (dropbear, port 22) and `start_app.sh`, then runs `/usrdata/run.sh &`, then `start_network.sh`.
2. `/usrdata/run.sh`:
   - waits for the temperature to be OK
   - runs **`/usrdata/fpv/fpv_sync_mp_cfg.sh`** (writable, early, before the updater; it doesn't stop `run.sh` if it fails)
   - sets up GPIOs and the backlight PWM
   - starts `servicemanager`
   - configures the USB gadget: `/etc/usb_gadget_configfs.sh rndis+serial ...` → `usb0` = `192.168.3.102`
   - boots the AR8030 radio
   - starts `/tmp/ar_fpv_upgrade -c 1 ...` (the updater listening on the USB serial port)
   - loads the framebuffer at 1920×1080 ARGB32
   - mounts the SD card
   - runs `fpv_gnd_run.sh`
3. `/usrdata/fpv/fpv_gnd_run.sh` (writable; the mod's boot hook goes around its `ar_ldy_gnd` line):
   - `daemon_sdio`
   - **`ar_ldy_gnd`** (the main video app)
   - `ar_fpv_mp_service`
   - `gui_run.sh` → `GlassesUI` (the on-screen interface)

## Main processes

| Process | Role |
|---|---|
| `ar_ldy_gnd` | Main receiver app: radio stream parse → H.264/H.265 decode → display (VO/HDMI), DVR recording, (dormant) RTSP server ([rtsp-server.md](rtsp-server.md)), MAVLink/UART bridge. **Not stripped** (has symbols), non-PIE (`ET_EXEC`, base `0x400000`) |
| `GlassesUI` | On-screen interface, drawn on the framebuffer (`/dev/fb0`). A separate layer, so the OSD is **not** in the encoded video |
| `ar_fpv_upgrade` | Updater and USB-serial command protocol on `/dev/ttyGS0` ([upgrade-serial-protocol.md](upgrade-serial-protocol.md)) |
| `daemon_sdio` | AR8030 radio link daemon |
| `ar_fpv_mp_service` | Production/settings service |
| `dropbear` | SSH server, port 22 (root password unknown) |

`ar_ldy_gnd` can't be restarted on a running system: a new instance fails with `AR_MPI_VB_SetConf failed, ret = -1` (the video buffer pools stay configured system-wide), and the goggles have no video until a reboot.

Run-time resources measured while idle: ~130 MB RAM free; media memory (MMZ) 257 MB total, 91 MB used.

### CPU load and the load average

The load average misleads on the VRX: it reads about **2.4 even when the CPU is nearly idle**. Artosyn's NPU threads (`npu_high_thread`, `npu_normal_thread`) and `fusion_server` always wait inside their drivers (state `D`), and Linux counts such tasks in the load. Real CPU use comes from `/proc/stat`: about 4% with no video, about 28% while decoding and displaying live video ([../mods/performance.md](../mods/performance.md)). Measured on 2026-11-24: one core kept fully busy raised the load average only from 2.52 to 2.65.

## Video pipeline (inside `ar_ldy_gnd`)

```mermaid
flowchart TD
    radio["AR8030 radio"] --> sdio["daemon_sdio"] --> parser["ar_ldy_gnd stream parser<br/>Fxn_bb_rsv_video_stream"]
    parser --> vdec["VDEC<br/>hardware H.264/H.265 decode"]
    vdec --> loop["Fxn_frame_vdec_to_vo loop<br/>(for each frame)"]
    loop -->|"Step 1: AR_MPI_VO_SendFrame"| display["display → LT9611<br/>HDMI / goggles"]
    loop -->|"Step 2: AR_MPI_VENC_SendFrame(chn 0, timeout 100 ms)<br/>only while an encoder channel runs"| venc["VENC channel 0"]
    venc -->|"uav_ar_venc_stream_get(0)"| dvr["DVR: fxn_rec_read_data<br/>MP4 on the SD card"]
    venc -.->|"or"| rtsp["RTSP: live555_ar_video_get<br/>(dormant server)"]
```

- The display gets each frame **before** the encoder does. A backed-up encoder can stall the loop for up to 100 ms per frame.
- The video app logs `ch0=[1280,720,60]` at start-up, i.e. a 1280×720 stream at 60 fps.
- DVR files go to `/usrdata/record/AscentGNNNN.mp4`, with `.osd` and `.srt` sidecar files.
- Encoder API details and findings: [video-encoder.md](video-encoder.md).
- Where the mod taps in: its library `vo_tap.so` takes over the `AR_MPI_VO_SendFrame` call (step 1), forwards it unchanged, and encodes a copy on channel 12; step 2 stays as is ([../mods/frame-tap.md](../mods/frame-tap.md)).

## USB and network

- USB device mode with RNDIS (network) + ACM serial; details, controller limits and the UVC driver's quirks: [usb-gadget.md](usb-gadget.md).
- `usb0`: IP `192.168.3.102/24`, MAC `00:23:44:88:90:03`, IPv6 disabled, no DHCP server (the PC needs a static IP, e.g. `192.168.3.10`).
- GPIO 9 = USB ID (1 = device), GPIO 10 = USB mux (0 = external debug port, 1 = AR8032).
- Listening ports: 22 (SSH), 8060, plus 2765, 2767, 5809, 6835, 50000 (internal services, not investigated).

## Remote access

| Route | Result |
|---|---|
| USB serial (COM port) | Owned by `ar_fpv_upgrade` (binary protocol), not a shell. It can write any file, though ([upgrade-serial-protocol.md](upgrade-serial-protocol.md#path-handling-unrestricted-file-write-as-root)) |
| `usb_gadget_configfs.sh` appends `ttyGS0::askfirst:-/bin/sh` to `/etc/inittab` | No effect: the root filesystem is a read-only squashfs |
| SSH (dropbear, port 22) / UART `getty` | Need the root password. Only the MD5-crypt hash `$1$SIkMVjLY$AH8zRE.jxuQ5NP3lYBDq..` is known; about 30 common/vendor passwords didn't match |
| Reflashing modified firmware | Blocked by the unresolved image signature ([firmware-image-format.md](firmware-image-format.md#signature-open-question)) |

BusyBox has `telnetd`, `uudecode`, `wget`, `tftp` and `od`, but no `base64`, `nc` or `httpd`. `/etc/profile` sets `PATH=/bin:/sbin:/usr/bin:/usr/sbin:/local/bin/:/local/usr/bin/:/local/usr/sbin:/usrdata/bin:.`. How the mod gets a shell: [../mods/agent.md](../mods/agent.md) (today) and [../mods/manual-install.md](../mods/manual-install.md#telnet-shell) (first, over telnet).

## Useful GPIOs (from `/usrdata/run.sh`)

| GPIO | Function |
|---|---|
| 2 | Pair button (1 = released, 0 = pressed) |
| 3 | AR8032 reset |
| 4, 5, 6 | Hardware ID bits |
| 9 | USB ID (0 host, 1 device) |
| 10 | USB switch (0 debug, 1 AR8032) |
| 14 | SD1 write-protect / SDIO1 power enable |
| 41 | RF enable |
| 42 | Wi-Fi power enable |
| 103 | LED enable (0 = on) |
| 104 | 3V3 Wi-Fi enable |
| 105, 106 | LCD up/down, LCD L/R + LT9611 INT |
| 107 | LT9611 reset / LCD standby |
| 108 | Buzzer/beep (used by the upgrader) |
| PWM 0 | Startup beep; PWM 5 = LCD backlight (50 kHz) |
