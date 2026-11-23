# `ar_fpv_upgrade` USB-serial protocol

The VRX exposes a USB serial port (CDC-ACM, `/dev/ttyGS0`; on Windows a "USB Serial Device", e.g. COM7). It is **not a shell**. It's owned by `/tmp/ar_fpv_upgrade`, which speaks a binary command protocol, presumably the one Caddx's PC update tool uses.

Reverse engineered from `usr/bin/ar_fpv_upgrade` (stripped; the handler thread is at `0x438908`, `AR_FPV_UPGRADE_TtycomThreadCreat_V1`). Client: [`tools/otra_client.py`](../tools/otra_client.py).

## Frame format

Every frame is a 0x24-byte little-endian header followed by `length` bytes of payload.

| Offset | Type | Field | Notes |
|---|---|---|---|
| `0x00` | char[4] | magic `OTRA` | **Not validated** by the device |
| `0x04` | u16 | `0x0cdc` | Constant in replies |
| `0x06` | u16 | `2` | Constant in replies |
| `0x08` | u16 | id | Echoed in replies |
| `0x0c` | u32 | **command** | |
| `0x10` | u16 | format | Must be `2` |
| `0x12` | u16 | 0 | |
| `0x14` | u32 | payload length | |
| `0x18` | u32 | seq | Echoed in replies |
| `0x1c` | u32 | 0 | |
| `0x20` | u32 | CRC32 | Standard `zlib.crc32` over the header (with this field zeroed) plus the payload |

The CRC algorithm was confirmed against a real device reply.

Error reply for an unknown command: command 0, payload `ff ff ff ff "unkonwn cmd"` (sic). This is what came back when plain text was typed into the port.

## Commands

| Cmd | Meaning | Payload | Notes |
|---|---|---|---|
| `0x3c` | Device info | none | Reply contains firmware version, model, image name, serial, HW string, `OK` |
| `0x03` | Enter clean/upgrade mode | — | Writes `/factory/sirius-clean-system-flag` and **reboots**. ⚠️ Don't use |
| `0x72` | Start upload session | none | Resets the session, including the byte counter. May start a beep timer (GPIO 108). **Must precede every upload** |
| `0x73` | Open file for writing | 0x148 bytes | `fopen(path, "wb+")`, see below |
| `0x74` | File data chunk | raw bytes | `fwrite` + `fflush`; reply has `+4 cursize, +8 imgsize, +0xc status, +0x10 "OK"` |
| `0x75` | Start upgrade | — | ⚠️ Starts flashing. Never sent |
| `0x76`–`0x7a` | OTA status, settings, RF test functions | — | Not investigated |
| 6-byte `7e 04 01 05 00 7e` | Alternative protocol entry | — | Not investigated |

### `0x73` payload (0x148 bytes)

| Offset | Size | Field |
|---|---|---|
| `0x00` | 0x32 | (unused by our client; copied into the session) |
| `0x40` | u32 | total file size |
| `0x44` | u32 | 0 |
| `0x48` | char[256] | **destination path**, passed straight to `fopen()` |

## Security finding: unrestricted file write as root

`0x73` copies the 256-byte path from the packet into `_upg_session.filepath` and calls `fopen(path, "wb+")`:
- no `/tmp/pc/` prefix
- no `..` or absolute-path check

`ar_fpv_upgrade` runs as root. So anyone with USB access can create or overwrite **any file on a writable filesystem** (`/usrdata`, `/factory`, `/tmp`, the SD card) with no authentication and no signature check. Uploading a file doesn't trigger flashing; that only happens with `0x75`.

That is how the root shell was installed (see [shell-access.md](shell-access.md)).

## Pitfalls (all handled by `otra_client.py`)

1. **The byte counter isn't reset by `0x73`.** Only `0x72` resets it. Without `0x72`, the count carries over from the previous upload, and every chunk past the declared file size is acknowledged but **silently not written**, leaving a truncated file. This caused the first failed write.
2. **The header is read with a single non-blocking `read(fd, hdr, 0x24)`** with no retry. If only part of a header has arrived, the frame is misparsed. The client sends the header and the payload as separate writes, with a short pause in between.
3. **A `0x74` chunk whose seq equals the previous chunk's seq is acknowledged but not written** (duplicate suppression). The client uses unique, increasing seq values.
4. The file stays open and is only `fflush`ed. Wait about 60 s before power-cycling so UBIFS commits the data to flash.
5. If `fopen` fails (e.g. a bad path), the device sends **no reply**, so the client times out.
6. Git Bash rewrites arguments that look like `/tmp/...` into Windows paths. Use `MSYS_NO_PATHCONV=1`, or run from PowerShell/cmd.
7. Only one program can open the COM port at a time. Close serial terminals first.

## Usage

```
python tools/otra_client.py COM7 info
python tools/otra_client.py COM7 put <local_file> <absolute_path_on_vrx>
```
`put` prints `done: N bytes in M chunk(s), device confirmed size` only if the device's byte counter matched after every chunk.

New files are created with mode 0666 & umask, which is **not executable**. Overwriting an existing file keeps its original permissions. That's why the shell was installed by overwriting an existing executable script.
