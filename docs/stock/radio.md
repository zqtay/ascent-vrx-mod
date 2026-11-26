# The radio (AR8030)

The VRX receives the drone's video with an Artosyn **AR8030** radio baseband chip. This page covers:
- how the VRX loads and talks to the radio;
- what its firmware offers for debugging;
- the vendor daemon that owns it.

Firmware 18.21.10. Everything was checked in the unpacked firmware and, where stated, read-only on a VRX (2026-11-26).

## Loading the radio

The AR8030 runs its own firmware, which the VRX loads at every boot from `/usrdata/fpv/boot_ar8030/`:

| File | What it is |
|---|---|
| `bb_demo_gnd_*.img` | AR8030 firmware, about 430 KB each, one per RF board. Header starts `30 80 52 41` (`0\x80RA`); not encrypted (its strings are readable) |
| `bb_config_gnd*.json` | Radio settings, one per RF board: role, power, LNA, channels, power calibration, MCS tables, the chip's UARTs, Ethernet bypass, sync |
| `artosyn_sdio.ko` | Kernel driver for the SDIO link; loads the firmware and config (`insmod artosyn_sdio.ko fw_name=… cfg_name=…`) and creates `/dev/artosyn_sdio` |
| `loop_boot_ar8030_sdio.sh` | Chooses the image by RF board type and loads the driver, with up to 7 tries before it reboots the VRX |

`run.sh` reads the RF board number with `ar_fpv_boardtype --rfboard` into `/tmp/rfboard`. The boot script uses its upper bits (`RF_BOARD >> 4`):

| Type | RF board | Image |
|---|---|---|
| 3 | CX420-RF-6500 | `bb_demo_gnd_cx420_6500.img` |
| 5 | CX422, 3.6 and 5.8 GHz | `bb_demo_gnd_cx422.img` (not in this firmware) |
| 6 | CX421-5500, 4 W | `bb_demo_gnd_cx421_5500.img` |
| 7 | CX426-RF, tri-band | `bb_demo_gnd_cx426.img` |
| 8, 10 | CX424, 3.6 and 5.8 GHz (v1.0, v1.1) | `bb_demo_gnd_cx424.img` |
| other | CX486-RF-2PA | `bb_demo_gnd_3v3.img` with `bb_config_gnd.json` |

The VRX checked reports `rfboard=16` (type 1), so it uses `bb_demo_gnd_3v3.img`.

`/usrdata/fpv/start_8030.sh`, which nothing calls, would load the firmware over **USB** instead: it waits for USB ID `4152:8030` and runs a loader. So the chip can also boot over USB.

## The radio daemon (`daemon_sdio`, TCP port 50000)

`fpv_gnd_run.sh` starts `daemon_sdio -i 1`. It owns `/dev/artosyn_sdio`, and other programs reach the radio through it over TCP.

- **Port 50000, on all interfaces** (`0.0.0.0`): read from `/proc/net/tcp` on the VRX. `ar_ldy_gnd` is connected to it from `127.0.0.1`.
- **Reachable from the PC:** because it listens on all interfaces, the daemon also answers at `192.168.3.102:50000` over the USB network. It has no authentication, so whatever is on that link can control the radio. This is the stock firmware's behaviour.

The open-source [ar8030-go-client](https://github.com/crosstyan/ar8030-go-client) is a Go client for this daemon, written for another product with the same chip. Its names and comments look translated from Artosyn's SDK headers. What it documents:

- **Message format:** `0xaa`, payload length (u32 little-endian), request ID (u32 big-endian), message ID (u32 BE), status (i32 BE), an XOR check byte over the header, the payload, then `0xbb`. A datagram variant uses `0xab` … `0xbc`.
- **Request ID:** a 24-bit request number plus an 8-bit domain: config 0, get 1, set 2, callback 3, socket 4, debug 5, RPC 10, RPC ioctl 11, platform control 12.
- **Events to subscribe to:**
  - link state, MCS change, channel change;
  - `BB_EVENT_PLOT_DATA`, signal-quality data for debugging plots;
  - frame start, offline, pairing result, and others.
- **Sockets:** user data channels over the radio link (open, write, read, close; TX limit). The client notes that ports 0 and 1 can't both be open, and port 2 only in the DEV role.
- **SDK constants:**
  - bands 150–1000 MHz, 1–4 GHz, 4–7 GHz;
  - channel widths 1.25, 2.5, 5, 10, 20, 40 MHz;
  - PHY MCS −2 to 22;
  - roles AP (sky) and DEV (ground);
  - `BB_REG_PAGE_NUM = 16` × `BB_REG_PAGE_SIZE = 256` (the baseband's register page table; there's no register read/write request in the client).

Talking to the VRX's daemon with this protocol hasn't been tried yet.

**What it could give the mod:** link quality (RSSI, SNR, MCS, channel) for the web app, a channel scan from the power sweep, and possibly a data channel to the air unit.

## What the radio firmware offers for debugging

The firmware's debug command line has 28 commands. Help lines of the form `name - description` are in `bb_demo_gnd_3v3.img`:

| Group | Commands |
|---|---|
| Statistics and status | `xinfo`, `xstats`, `sdio_stats`, `mac`, `bi`, `frame`, `eop` (received-signal statistics), `distc` (distance), `cfg`, `be` (baseband errors) |
| Debugging | `log`, `debug`, `mt` (message trace), `irq`, `ll` (link level), `echo` |
| Radio settings | `power`, `freq` (kHz ↔ register value), `bl` (byte-length calculation), `reset`, `sleep`, `reboot` |
| RF tests | `chan` (channel frequencies and a **power sweep**), `single_tone` (**transmits** a test tone) |

`ar_ldy_gnd` uses the radio through `bb_ioctl`. The VRX's programs and the firmware name 138 `BB_*` request types. The only ones that measure the radio are:
- status, MCS, power, channel and RF information (`BB_GET_STATUS`, `BB_GET_CHAN_INFO`, `BB_GET_RF`, …);
- the channel power sweeps `BB_USER_SWEEP` and `BB_USER_SWEEP_SHORT`, which give one power value per channel.

Nothing in the firmware, its command line, `bb_ioctl`, the SDIO driver or `daemon_sdio` captures raw radio samples: no I/Q, ADC dump or spectrum capture. The AR8030 looks like a fixed OFDM modem in hardware, run by a small control processor whose firmware sets channels, power and links and reads statistics. The demodulation itself isn't software.

## Listening TCP ports

Read on the VRX on 2026-11-26:

| Port | Program |
|---|---|
| 22 | dropbear SSH (stock `start_ssh.sh`) |
| 554, 8080 | the mod's agent (RTSP, HTTP) |
| 50000 | `daemon_sdio`, the radio daemon (all interfaces) |
| 2765, 2767, 5809, 6835 | Not identified ([open-questions.md](open-questions.md)) |
