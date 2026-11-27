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

### AR8030 or AR8032?

Two stock scripts call the chip **AR8032**: `run.sh` and `/etc/init.d/start_clean_system_fpv_upgrade.sh` have the comments `#gpioA_3, ar8032_rst` and `#gpioA_10, usb switch,0->dbg, 1->ar8032`. `ar_ldy_gnd` has one log text, `wait 8032 load end!!`. Everything that actually works with the chip says **8030**:

| Source | What it says |
|---|---|
| The chip, read on the VRX (2026-11-26) | SDIO vendor `0x4152` ("AR"), device `0x8031`: the ID it has once its firmware runs (`0x8030` in its boot ROM) |
| `artosyn_sdio.ko` | Accepts `sdio:…v4152d8030` and `…d8031`; built from `misc_ar8030/sample_sdio` |
| `bb_demo_gnd_*.img` | `psram_upgrade_8030_img`, `8030 enter sleep mode` |
| `ar_ldy_gnd` | Built against `pre_build_lib_ar8030` and `ar8030sw`; sources `app/ar8030/*.c` |
| Boot files | `boot_ar8030/`, `loop_boot_ar8030_sdio.sh`, `start_8030.sh` (USB ID `4152:8030`) |

So GPIO 3 (reset) and GPIO 10 (the USB switch, [system-architecture.md](system-architecture.md#useful-gpios-from-usrdatarunsh-unless-noted)) go to this same chip. These docs call it AR8030. "AR8032" may be a variant's name in the 8030 family, or a leftover from another board's script. Only the marking on the chip would settle it ([open-questions.md](open-questions.md)).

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

**What it could give the mod:** link quality (RSSI, SNR, MCS, channel) for the web app, a channel scan from the power sweep, and possibly a data channel to the air unit.

**What the mod uses:** the link state, video channel, MCS, throughput, uplink power and signal level, in its status ([../mods/statusd.md](../mods/statusd.md#the-payload)), shown in the web app's Status tab. `mods/common/radio.c` opens one connection to `127.0.0.1:50000` per status, sends the read requests listed below (list, select, status, MCS, power, and quality while the link is up) and closes it. Tested on the VRX with the link up (2026-11-27): 60 reads, one per second, each in 2–13 ms; `daemon_sdio` stayed at 14 open files, 2,204 kB of memory and 15 threads, and `ar_ldy_gnd` kept running.

### Reading the status (tested on the VRX, 2026-11-26)

[`tools/device/vrx_radio.py`](../../tools/device/vrx_radio.py) talks to the daemon from the PC over the USB network (`192.168.3.102:50000`). It sends only read-only requests:

| Request | ID | Message ID | Payload | Reply |
|---|---|---|---|---|
| Test | `0x0a000005` (RPC 5) | 0 | none | Status 0 |
| List radios ("work IDs") | `0x0a000000` (RPC 0) | 0 | none | u32 work IDs, little-endian. The VRX has one: `0` |
| Select a radio | `0x0a000001` (RPC 1) | work ID | none | Status 0. Selects the radio for this TCP connection; later requests carry the work ID as message ID |
| MAC | `0x0a000002` (RPC 2) | work ID | none | The text `testsdiomac`: a placeholder, not a MAC |
| System info | `0x01000069` (GET 0x69) | work ID | none | 136 bytes: uptime u64 in ms, then four 32-byte strings |
| Status | `0x01000000` (GET 0) | work ID | `0x3fff` as u16 LE (user bitmap) | 300 bytes (see below) |
| MCS and throughput | `0x01000006` (GET 6) | work ID | u16 LE `1` | 8 bytes: MCS + 2 at +0, **throughput in kbps** u32 at +4. Bytes 1–3 unknown |
| Transmit power | `0x01000008` (GET 8) | work ID | u8 `0` (transmit) | 2 bytes: direction, **dBm**. The VRX's uplink: 17 dBm |
| Channel table | `0x0100000a` (GET 10) | work ID | none | Count at +0 (42), current channel index at +3, then *count* u32 frequencies in kHz from +4. The rest is stale buffer content |
| Time | `0x0100000c` (GET 12) | work ID | none | 4 bytes, u32 15,169 on one reading; unit unknown |
| Link quality | `0x0100006b` (GET 0x6b) | work ID | 4 bytes, apparently ignored (0, 1, 8 and `0x3fff` gave the same) | 216 bytes, status 0 only **while the link is up**; status −1 without a link. See below |

System info on the VRX: software `1.2.01-01`, firmware `0.1.12`, hardware `486_0000` (matching the CX486 RF board), compiled 08/12/2026 17:03:23.

**The status reply.** Fields were identified by comparing readings with the link up and with the air unit switched off. Little-endian throughout:

| Offset | Field | Link up | Air unit off |
|---|---|---|---|
| 0 | Role: 0 = AP (sky), 1 = DEV (ground) | 1 | 1 |
| 1 | Mode: 0 = single user | 0 | 0 |
| 4, 5 | Configured / running slot bitmap | `0x01`, `0x01` | same |
| 6–9 | The radio's MAC | `65:1a:33:df` | same |
| 12 + 24·*n* | User *n*: transmit parameters (12 bytes), then receive parameters (12 bytes) | | |
| +0 | MCS | | |
| +5 | Bandwidth: 1 = 2.5, 2 = 5, 4 = 20 MHz (0 = 1.25, 3 = 10, 5 = 40 MHz per the SDK constants) | | |
| +6 | Unknown, changes with the link; probably a signal measure | `0x4e`, `0x51` | `0x2d` |
| +8 | Frequency, u32 in kHz | | |
| 12–23 | **User 0 transmit: the uplink to the drone** | 5475 MHz, 2.5 MHz, MCS 2 | 5475 MHz, 2.5 MHz, MCS 1 |
| 216–227 | **User 8 receive: the video downlink** | 5475 MHz, 20 MHz | 5 MHz, and a different frequency at each reading (6325, 6145 MHz): the VRX scans for the drone |
| 252 | **Link 0 state:** 2 = connected, 0 = not connected | 2 | 0 |
| 253 | **Link 0 receive MCS,** coded as MCS + 2; 25 = no link | 12 (MCS 10) | 25 |
| 254–257 | Link 0 peer | `66:00:00:00` | same |

- **Unused entries:** users 1–7 and 9 always show the same values (2100 MHz, MCS 25), so they look unused.
- **Stale data:** past about byte 260 the reply holds leftovers of the previous reply, for example the system info's text, and `a5` fill bytes. The status structure is shorter than 300 bytes, or laid out differently from what the Go client assumes, so only the fields above are known to be right.
- **The MCS coding** comes from [MissingLynk](https://github.com/Missing-Lynk/MissingLynk), whose GET_MCS reply uses the same codes: `0x0c` while associated, read as MCS 10, and `0x19` unassociated.

**More link data** (tested with the link up, 2026-11-26). The request codes and input lengths come from MissingLynk's command table:
- **GET_MCS** gives the same MCS as the status reply, plus the throughput. Two readings: MCS 6 at 15,659 kbps, and MCS 10 at 31.4 Mbit/s, so the throughput follows the MCS.
- **GET_POWER** gives the uplink's transmit power: 17 dBm with the link up, 11 dBm while searching.
- **GET_SCAN_RESULT** gives the radio's channel table: 42 frequencies from 4915 to 6394 MHz, mostly 30–40 MHz apart; index 15 is 5839 MHz, out of order. The current channel was index 16, 5475 MHz. The frequencies seen while the VRX searches for the drone are all in this table.
- **GET_1V1INFO** (`0x01000073`) is answered with status −2: not supported here.
- **Link quality** (`0x0100006b`, "GetQuality" in MissingLynk's datasheet) was worked out by logging it every second for 25 s, with the air unit's antenna covered by a hand from about 7 to 17 s. The link held MCS 10 and 31.4 Mbit/s throughout:

  | Offset | Uncovered | Covered | Uncovered again | Meaning |
  |---|---|---|---|---|
  | `0x52` | 25–26 | 44, then 60–70 | 23–24 | **Signal level**, most likely received power in −dBm (about −26 dBm with the air unit next to the VRX). Possibly a path-loss figure in dB instead; not proven |
  | `0x4c`, u32 | 580–750 | 860–1250 | 370–430 | Rises with a weak signal: probably errors per interval |
  | `0x54` | 12 | 12 | 12 | The video MCS code (MCS + 2) |
  | `0x55` | 16 | 16 | 16 | The current channel index |
  | `0x56` | 10 | 10 | 10 | The video MCS |
  | `0x09`, `0x0a`, `0x0c` | 16, 17, 5475000 | same | same | Channel index, probably the transmit power (17 dBm), frequency in kHz |
  | `0x00` u16, `0x14` u32, `0x60` i32 | vary around 9000, 550000, −4,200,000 | no clear change | | Unknown measurements |

  After about `0x68` the reply holds stale status data. The per-user byte at +6 of the status reply ("unknown, changes with the link") only flipped between 0 and 1 during this test, so it isn't the signal level.
- **Safety:** MissingLynk notes that requests with wrong or short inputs have crashed the radio firmware, so only requests with known input lengths are used. The link stayed up during all of them.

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

## Related projects

Both are about other products with the same Artosyn chips. Neither covers Caddx, and neither has a way to capture raw radio samples.

- **[ar8030-go-client](https://github.com/crosstyan/ar8030-go-client):** a Go client for the radio daemon. The protocol used by `tools/device/vrx_radio.py` comes from it.
- **[MissingLynk](https://github.com/Missing-Lynk/MissingLynk):** open firmware for Artosyn "ArtLynk" FPV devices (Proxima-9311 SoC and AR8030), built on BetaFPV VR04 goggles and P1 air units: mainline kernel, Alpine rootfs, its own link daemon. Its [ml-datasheets](https://github.com/Missing-Lynk/ml-datasheets) document much of what this page covers:
  - **The SDIO link:** framing between the SoC and the chip (`0xDD` and `0xCC` frames, `0xEE` acknowledgements), and the boot from the ROM loader (`4152:8030`, then `4152:8031`).
  - **Control requests:** `bb_ioctl` request codes with their payload lengths, for example `0x0100006b` link quality (8 bytes, mapping unconfirmed), `0x02000006` channel select, and `0x02000008` transmit power. Their notes warn that out-of-range values for RF settings have crashed the radio firmware.
  - **Video transport:** the video packet header (UDP port 10001, magic `0x12345678`).
  - **Other facts:** the race-band frequencies, and the MCS coding used above.
  - **The SDIO driver** (their GPL-2.0 `artosyn_sdio.c`):
    - `/dev/artosyn_sdio` has ioctls of type `'v'`: `ARSDIO_IOC_CMD` (`0xC0207600`, a 32-byte argument with opcode, arg, flags, retries and a 16-byte response), chip register read and write (`0x800C7601` / `0x400C7601`), mailbox message get and post, and SDIO CCCR register read and write.
    - Every SDIO transfer ends with a 4-byte trailer `00, type, length low, length high`. The type is `0xCC` for the IPv4 tunnel (the `sdio0` network interface, which carries the video), `0xDD` for command or response, and `0xEE` for a flow-control acknowledgement.
    - Firmware upload: a 64-byte header to address `0x2f0040`, then the SPL, troot and signature segments, then the config JSON over the troot placeholder, then a closing empty frame. All in frames with the magic `0x4453` ("SD"), a length and a 64-bit address.
    - The only debug output is a hex dump of each frame (module parameter `frame_log`). There's no sample capture.
  - **Root password:** on their goggles it's `artosyn`. That doesn't match this VRX's root password hash (tested offline).

## Listening TCP ports

Read on the VRX on 2026-11-26:

| Port | Program |
|---|---|
| 22 | dropbear SSH (stock `start_ssh.sh`) |
| 554, 8080 | the mod's `rtspd` (RTSP) and `remoted` (HTTP) |
| 50000 | `daemon_sdio`, the radio daemon (all interfaces) |
| 2765, 2767, 5809, 6835 | Not identified ([open-questions.md](open-questions.md)) |
