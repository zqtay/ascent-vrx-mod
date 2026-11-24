# `ar_fpv_upgrade` USB-serial protocol

The VRX exposes a USB serial port (CDC-ACM, `/dev/ttyGS0`; on Windows a "USB Serial Device", e.g. COM7). It is **not a shell**. It's owned by `/tmp/ar_fpv_upgrade`, which speaks a binary command protocol. **This is the protocol the official Caddx PC Tool uses** (confirmed from its .NET metadata, see [below](#official-use-caddx-pc-tool)).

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

Official names are from the `AR_COMMAND` enum in Caddx PC Tool.

| Cmd | Official name | Meaning | Payload | Notes |
|---|---|---|---|---|
| `0x3c` | `AR_COMMAND_FIND_DEVICE` | Device info | none | Reply contains firmware version, model, image name, serial, HW string, `OK` |
| `0x03` | `AR_COMMAND_REBOOT` | Enter clean/upgrade mode | — | Writes `/factory/sirius-clean-system-flag` and **reboots**. ⚠️ Don't use |
| `0x72` | `AR_COMMAND_REMOTE_UPGRADE` | Start upload session | none | Resets the session, including the byte counter. May start a beep timer (GPIO 108). **Must precede every upload** |
| `0x73` | `AR_CMD_SENDFILE_START` | Open file for writing | 0x148 bytes | `fopen(path, "wb+")`, see below |
| `0x74` | `AR_CMD_SENDFILE_DATA` | File data chunk | raw bytes | `fwrite` + `fflush`; reply has `+4 cursize, +8 imgsize, +0xc status, +0x10 "OK"` |
| `0x75` | `AR_CMD_SENDFILE_END` | End of file / start upgrade | — | ⚠️ Starts flashing after a firmware upload. Never sent |
| `0x76` | `AR_CMD_UPGRADE_STATUS` | Upgrade progress | — | Not investigated |
| `0x77` | `AR_COMMAND_SEND_TEXT` | Text message | — | Not investigated |
| `0x78`–`0x7a` | `AR_COMMAND_GET/SET/FACTRESET_BB_FREQ_CONFIG` | Baseband frequency table | — | Not investigated |
| 6-byte `7e 04 01 05 00 7e` | Alternative protocol entry | — | Not investigated |

### `0x73` payload (0x148 bytes)

| Offset | Size | Field |
|---|---|---|
| `0x00` | 0x32 | (unused by our client; copied into the session) |
| `0x40` | u32 | total file size |
| `0x44` | u32 | 0 |
| `0x48` | char[256] | **destination path**, passed straight to `fopen()` |

## Official use (Caddx PC Tool)

The Windows Caddx PC Tool (`%LOCALAPPDATA%\Programs\Caddx_PC_Tool\current\Caddx PC Tool.exe`, .NET) uses the same commands. Its methods send these destination paths with `0x73`:

| PC Tool method | Destination path |
|---|---|
| `FirmwareUpgradeFlowV2.Start`, `UpgradeProcessFSM.Start` | `/tmp/pc/<firmware file>` (then `0x75` flashes it) |
| `Upg_Gimbal.BulidFileDataStruct` | `/tmp/pc/...` |
| `UpgradeProcessFSM.SetFilePath_Json`, `SetFilePath_BBFreq` | `/factory/<file>` |
| `updateChannel.btn_UploadBB_Click` | `/factory/fpv_bb_freq.json` (custom channel table) |
| (sample menu item) | `/factory/msp_rc_cfg.json` |

So **uploading files to the VRX, including persistent config files in `/factory`, is an intended feature.** The tool picks the directory on the PC side. The device just accepts whatever path the client sends.

## Path handling: unrestricted file write as root

`0x73` copies the 256-byte path from the packet into `_upg_session.filepath` and calls `fopen(path, "wb+")`:
- no restriction to the directories the official tool uses (`/tmp/pc/`, `/factory/`)
- no `..` or absolute-path check
- no authentication (the service port is open to anything on USB)

`ar_fpv_upgrade` runs as root. So the official file-upload feature can create or overwrite **any file on a writable filesystem** (`/usrdata`, `/factory`, `/tmp`, the SD card). Uploading a file doesn't trigger flashing; that only happens with `0x75`. This is a trusting design for a USB service port (physical access required), not a memory-corruption bug.

That is how the root shell was installed (see [shell-access.md](shell-access.md)): one file uploaded to `/usrdata` instead of `/tmp/pc/` or `/factory/`.

## Pitfalls (all handled by `otra_client.py`)

1. **The byte counter isn't reset by `0x73`.** Only `0x72` resets it. Without `0x72`, the count carries over from the previous upload, and every chunk past the declared file size is acknowledged but **silently not written**, leaving a truncated file. This caused the first failed write.
2. **The header is read with a single non-blocking `read(fd, hdr, 0x24)`** with no retry. If only part of a header has arrived, the frame is misparsed. The client sends the header and the payload as separate writes, with a short pause in between.
3. **A `0x74` chunk whose seq equals the previous chunk's seq is acknowledged but not written** (duplicate suppression). The client uses unique, increasing seq values.
4. The file stays open and is only `fflush`ed. Wait about 60 s before power-cycling so UBIFS commits the data to flash.
5. If `fopen` fails (e.g. a bad path), the device sends **no reply**, so the client times out.
6. Git Bash rewrites arguments that look like `/tmp/...` into Windows paths. Use `MSYS_NO_PATHCONV=1`, or run from PowerShell/cmd.
7. Only one program can open the COM port at a time. Close serial terminals first.
8. **The payload is read with a single blocking `read(fd, buf, len)`** right after the header (the handler only sets `O_NONBLOCK` around the header read, then restores the flags). A tty `read()` returns as soon as *some* data is there. If the payload arrives in pieces and the device starts reading before the last piece, it gets a short read. The CRC check over header + payload then fails, and the device writes nothing. It replies with the byte counter **unchanged** and status 1 at `+0x0c`. The rest of the payload stays in its input and is read (and rejected) as headers. Two consequences:
   - **Web Serial:** `port.open()` defaults to `bufferSize: 255`, which makes Chrome/Edge split a 512-byte chunk into several OS writes. That caused `0x74` failures from the web app on 2026-11-24 ("device reports 7680, expected 8192"). The web app opens the port with `bufferSize: 4096`.
   - **Recovery:** a chunk reported with the counter unchanged was not written and can be resent after a short pause (about 1 s), once the leftover bytes have drained. Anything ambiguous (no reply) is recovered by restarting the file: `0x72`, then `0x73`, which truncates the file. The web app does both. `otra_client.py` stops with an error instead.
9. **Every upload leaves its file open in the updater until power-off.** `0x73` calls `fopen` without closing the previous file, and the session reset at `0x435ff4` (`0x72`) only `memset`s the session struct, which includes the `FILE*` at `0x4fa978+0x10`. The only `fclose` is on the `0x75` path, which is never sent. Each uploaded file therefore costs the updater one file descriptor until the next power-off: a patch costs about 11, and a status read costs 1. That is far below the usual limit of 1024 per process, but don't poll the status in a loop.

## Reading back: the mod's status agent

None of the updater's commands returns file contents. `0x3c` returns fixed strings, and `0x78` returns the parsed `/factory/fpv_bb_freq.json`. A patched VRX (web-app install) answers anyway, through its own agent, [`vrxmod_agent`](../tools/vrxmod_agent/README.md) (`serial.c`). The boot hook starts it at every boot. The updater itself is not modified or restarted.

1. The host uploads `/tmp/vrxmod_req` (RAM) with the normal `0x72`/`0x73`/`0x74` sequence. The content is `vrxmod-req 1 <hex nonce>\n<status|dump>\nend\n`.
2. The agent notices the file through inotify. Without inotify it checks every 200 ms, and it also looks once a second as a safety net. Once the file is complete, it waits 300 ms (so the updater's `0x74` reply goes out first) and deletes the request.
3. It writes the answer straight to `/dev/ttyGS0`. The format is ASCII only, so tty output processing can't change it: `\r\nVMRSP1 <nonce> <length> <crc32 hex>\r\n`, then the payload in base64 with a CRLF every 76 characters, then `\r\nVMEND <nonce>\r\n`. The host sends nothing until the reply has arrived, so the updater stays idle meanwhile.
4. Payload: `@file <name> <bytes sent> <file size>\n<bytes>\n` per file (at most the newest 64 KB of each), or `@missing <name>\n`. The first file is `status`, with `key=value` lines:
   - from the boot hook's `/tmp/vrxmod/state`: boot number, USB mode setting and the mode running this boot, safeguard state, `LD_PRELOAD`;
   - process IDs of `ar_ldy_gnd`, `vrxmod_uvc_stream`, `vrxmod_dhcpd`, `telnetd` and `ar_fpv_upgrade`;
   - RTSP listening and client count (port 554, from `/proc/net/tcp`);
   - whether the webcam is in the USB gadget; free memory (`mem_available_kb`); CPU use over the last 10 s (`cpu_busy`, percent of all cores together, with `cpu_window` and `cpu_cores`; agent version 3 and later). The load average (`loadavg`) is reported too, but on the VRX it reads about 2.4 even when idle, because some Artosyn driver threads (NPU, `fusion_server`) always wait inside their drivers, and Linux counts those;
   - the network server: `http_port`, `http_listening` and `http_token` (agent version 2 and later);
   - who serves RTSP: `rtsp_server` (`agent`, `caddx` or `none`) and `rtsp_port` (version 3 and later).

   `status` adds `uvc_fault.txt` and `usb_mode.txt` (from `/usrdata/fpv/vrxmod`). `dump` also adds `events.log` and every log in `/tmp/vrxmod`.

Over serial, the agent reads only that fixed list of files. It also:
- cuts the RAM logs back to their newest 48 KB once they pass 96 KB;
- logs process starts and exits to `agent.log`;
- serves the token-protected network API: [network-server.md](network-server.md).

A VRX without the agent never answers. The web app gives up after 4 s and reports that the mod isn't installed.

Tested on the VRX on 2026-11-24 (agent version 2, started by hand from `/tmp`): a status request takes 0.9 s end to end, and the length and CRC check out. The web app's tests also cover the wire format against a simulated agent.

## Usage

```
python tools/otra_client.py COM7 info
python tools/otra_client.py COM7 put <local_file> <absolute_path_on_vrx>
```
`put` prints `done: N bytes in M chunk(s), device confirmed size` only if the device's byte counter matched after every chunk.

New files are created with mode 0666 & umask, which is **not executable**. Overwriting an existing file keeps its original permissions. That's why the shell was installed by overwriting an existing executable script.
