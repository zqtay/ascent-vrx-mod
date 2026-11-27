# Tooling

## Environment setup (Windows)

The work was done with Windows 10, Git Bash and PowerShell, and Python 3.10. Recreate the Python environment with:

```powershell
python -m venv .venv
.venv\Scripts\pip install ubi_reader PySquashfsImage python-lzo lz4 capstone pyelftools pyserial ziglang
.venv\Scripts\pip install pillow opencv-python pygrabber imageio-ffmpeg   # test frames, capture tests, ffmpeg viewer
```

| Package | Used for |
|---|---|
| `python-lzo` | Verifying the LZO1X chunk decoder |
| `lz4` | Kernel (LZ4 frame) and squashfs (LZ4 block) |
| `ubi_reader` | UBI/UBIFS extraction |
| `PySquashfsImage` | squashfs extraction |
| `capstone`, `pyelftools` | AArch64 disassembly and ELF symbol handling |
| `pyserial` | COM port for `otra_client.py` |
| `ziglang` | Cross-compiling C for the VRX: `python -m ziglang cc -target aarch64-linux-gnu.2.25 ...` |

Git Bash tip: set `MSYS_NO_PATHCONV=1`, or Git Bash rewrites device paths like `/tmp/x` into Windows paths.

Security habit: run Python on extracted firmware with `-I` (isolated mode), and keep scripts outside the extracted directories.

## Host network setup for the VRX

- Install the RNDIS driver: Device Manager → RNDIS → Update driver → Browse → Let me pick → Network adapters → Microsoft → **Remote NDIS Compatible Device**.
- IP address: once the mod's DHCP server is installed (the web app's Patch; the manual install had it too), the adapter gets `192.168.3.20`–`.29` by DHCP. On a VRX without it (stock, or before it was added), give the adapter a static IP of `192.168.3.10`, mask `255.255.255.0`.
- None of this is needed for the serial port (`otra_client.py`, the web app): Windows installs the USB serial driver automatically.
- Test with `ping 192.168.3.102`.

## Scripts in `tools/`

Grouped by purpose in subfolders ([tools/README.md](../tools/README.md)); run them from the repository root.

### Firmware unpacking (`tools/firmware/`)

| Script | Purpose |
|---|---|
| [`extract.py`](../tools/firmware/extract.py) | Parse the chunk table, LZO1X-decompress every chunk (pure-Python decoder), write `flash_full.bin` |
| [`carve.py`](../tools/firmware/carve.py) | Verify the decoder against `python-lzo`, carve the active partitions using the partition table |
| [`unpack_fs.py`](../tools/firmware/unpack_fs.py) | `sqfs` / `ubifs` extraction with the Windows fixes (no-op `os.chown`, LZ4 block) |

### Device access (`tools/device/`)

| Script | Purpose |
|---|---|
| [`otra_client.py`](../tools/device/otra_client.py) | USB-serial protocol client: `info`, `put <local> <remote>` (see [upgrade-serial-protocol.md](stock/upgrade-serial-protocol.md)) |
| [`vrx_radio.py`](../tools/device/vrx_radio.py) | The radio's status from the stock radio daemon (TCP port 50000), read-only: `status` (link, video channel, MCS, throughput, signal level while linked, uplink and its transmit power), `watch [s]`, `channels` (the channel table), `info` (radio firmware versions), `raw`. Works on a stock VRX too ([radio.md](stock/radio.md#reading-the-status-tested-on-the-vrx-2026-11-26)) |
| [`vrx_http.py`](../tools/device/vrx_http.py) | Client for the mod's `remoted` ([remoted.md](mods/remoted.md)): `token` (read over serial), `status`, `logs`, `run`, `push`, `pull`, `rm`, `term` (interactive shell), `video` (save the webcam encoder's H.264). Needs `statusd` (for the key) and `remoted` on the VRX, and `pyserial` |

### Crash testing (`tools/crash/`)

| Script | Purpose |
|---|---|
| [`crash_test.py`](../tools/crash/crash_test.py) | Crash tests on the connected VRX: `check` (read-only), `dhcpd`, `stock`, `vo_tap`, `uvc` or `all`. Crashes things on purpose with `kill -SEGV`, checks what the mod's crash handling did (also across the power-cycles, which you do by hand), and saves a record of each test in `tools/crash/records/` ([crash-reports.md](mods/crash-reports.md#tested-on-the-vrx-2026-11-25)). `vo_tap` stops the goggle video until a power-cycle; `uvc` takes USB down until one |
| [`crash_symbolize.py`](../tools/crash/crash_symbolize.py) | Turns the addresses in a crash report of the mod's crash collector (`crash/<program>.txt`, `vo_tap_fault.txt`, `uvc_fault.txt`) into function names and source lines, using the mod's builds in `mods/` and the unpacked firmware ([crash-reports.md](mods/crash-reports.md)). `--core` does the same for a core dump. Needs `pyelftools` |
| [`records/`](../tools/crash/records/README.md) | The records of the crash tests: header, symbolized report, and the files the VRX wrote |

### Measurements (`tools/measure/`)

| Script | Purpose |
|---|---|
| [`measure/vrx_snap.sh`](../tools/measure/vrx_snap.sh), [`measure/analyze.py`](../tools/measure/analyze.py) | Read-only load measurement (CPU, per-process CPU, interrupts, temperature, memory), see [performance.md](mods/performance.md) |

### Legacy: manual install (`tools/legacy/`)

Not used by the web app; kept for reference and for emergency shell access ([README](../tools/legacy/README.md)).

| Path | Purpose |
|---|---|
| [`enable_telnet.py`](../tools/legacy/enable_telnet.py) | Emergency shell access: `on` / `off` turns the telnet root shell on or off through the Caddx updater only (for when `remoted` isn't available). Then wait 60 s and power-cycle |
| [`vrx_sh.py`](../tools/legacy/vrx_sh.py) | Run commands over the telnet root shell; `push <local> <remote> [mode]` / `pull <remote> <local>` copy files (base64 through the shell), verified by md5. Replaced by `vrx_http.py` |
| `payloads/fpv_sync_mp_cfg.sh` (+ `.orig`) | Boot script with the telnetd line (and the stock original); used by `enable_telnet.py` |
| `payloads/fpv_gnd_run.sh` (+ `.orig`) | The manual install's boot script with its hook (and the stock original, also used by the web app's tests) |
| `h264dump/h264dump.c` | Debug tool run on the VRX: saves N seconds of the H.264 ring to a file. Replaced by `vrx_http.py video`; works without `remoted` |
| `rtsp_start/rtsp_start.c`, `librtsp_start.so` | Launcher of Caddx's built-in RTSP server, replaced by the mod's `rtspd` |

### Analysis helpers (`tools/analysis/`)

These were written during the investigation. They work on unstripped (symbols) or stripped AArch64 ELFs.

| Script | Usage | Purpose |
|---|---|---|
| `scan.py` | `scan.py <file>` | Entropy per MB, signature scan (squashfs/UBI/ELF/gzip/xz/...), strings |
| `table.py` | `table.py <img>` | Dump the chunk table |
| `parts.py` | `parts.py <img>` | Find partition names in the header |
| `dis.py` | `dis.py <elf> func1,func2` | Disassemble named functions (needs `.symtab`), annotating strings, PLT imports and symbols |
| `xref.py` | `xref.py <elf> name1,name2` | Find direct `bl`/`b` callers of functions or PLT imports |
| `ptrref.py` | `ptrref.py <elf> name1,...` | Find address-taken references (`adrp`+`add`, data pointers), e.g. thread entry points |
| `strref.py` | `strref.py <elf> find "a\|b"` / `dis <hexaddr>` | For **stripped** binaries: find code referencing strings, guess function starts, disassemble with annotations |
| `fieldref.py` | `fieldref.py <elf> <base_hex> <off1,off2>` | Find loads/stores to `base+offset`, e.g. struct fields of a global |

Run them with the venv's Python, e.g. `.venv\Scripts\python -I tools\analysis\dis.py extracted\fs\usr_data\fpv\ar_ldy_gnd main_rtsp`.

## The mod's VRX code (`mods/`)

What runs on the VRX: the web app bundles these builds and installs them in `/usrdata/fpv/mods/` under the same names ([mods/README.md](../mods/README.md)). Build all: `python mods/build_all.py`.

| Folder | Purpose |
|---|---|
| [`statusd/`](../mods/statusd/README.md), [`rtspd/`](../mods/rtspd/README.md), [`remoted/`](../mods/remoted/README.md), [`common/`](../mods/common/README.md) | The daemons ([daemons.md](mods/daemons.md)): status over the serial port and log trimming (`statusd`), RTSP on port 554 (`rtspd`), HTTP/WebSocket API on port 8080 for the Video and Terminal tabs (`remoted`); `common/` is their shared code. Build: `python mods/<name>/build.py`. Device check: `python mods/test_on_device.py` |
| [`vo_tap/`](../mods/vo_tap/README.md) | The frame tap `vo_tap.so` (takes over `AR_MPI_VO_SendFrame` in `ar_ldy_gnd`, encoder channel 12, ring buffer), the ring layout `vo_tap_ring.h`. Build: `python mods/vo_tap/build.py` |
| [`uvc/`](../mods/uvc/uvc_stream.c) | USB webcam: streamer `uvc_stream`, gadget script `uvc_gadget.sh`, start script `uvc_start.sh` with the crash safeguard ([webcam.md](mods/webcam.md)) |
| [`dhcpd/`](../mods/dhcpd/dhcpd.c) | DHCP server for the USB network ([phone-streaming.md](mods/phone-streaming.md#vrx-side-dhcpd-done)) |
| [`fan/`](../mods/fan/fan_ctl.sh) | Fan controller `fan_ctl.sh`: fan speed from the chip temperature along a curve ([fan.md](mods/fan.md)) |
| [`crashd/`](../mods/crashd/crashd.c) | Crash collector: the kernel hands it every crash dump; reports for the mod's programs and the frame tap, stock core files for the rest ([crash-reports.md](mods/crash-reports.md)) |
| [`hook/`](../mods/hook/README.md) | The boot hook's text, inserted into Caddx's `fpv_gnd_run.sh` by the web app |

## Key binaries for further work

| Binary | Notes |
|---|---|
| `extracted/fs/usr_data/fpv/ar_ldy_gnd` | Main video app, **has symbols**, non-PIE. RTSP, DVR, decode/display, encoder |
| `extracted/fs/userapp/usr/bin/ar_fpv_upgrade` | Stripped. USB-serial protocol handler at `0x438908`; session reset `0x435ff4` |
| `extracted/fs/fpv_data/bin/GlassesUI` | On-screen interface |
| `extracted/fs/userapp/usr/lib/libmpi_venc.so`, `libhal_venc.so` | Encoder API. Channel range `[0, 39]` |
| `extracted/fs/usr_data/fpv/boot_ar8030/` | Radio baseband images and per-RF-board JSON configs |
