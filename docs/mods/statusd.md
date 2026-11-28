# `statusd`: status over the serial port

The mod's status daemon ([source](../../mods/statusd/README.md)), installed as `/usrdata/fpv/mods/statusd`. It answers the web app's status and log requests over the USB serial port, so the app's Connect, Status and Fan tabs work with no driver on the PC. It also hands out [`remoted`](remoted.md)'s access key, keeps the RAM logs small, and logs process starts and exits.

It's the daemon the app needs to see the mod at all: without it, the VRX looks unpatched. The other daemons: [daemons.md](daemons.md).

## Serial status

None of the Caddx updater's commands returns file contents ([upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md)). `statusd` answers anyway, over the same serial port; the updater itself is not modified or restarted.

1. The host uploads `/tmp/mods/req/status` (RAM) with the normal `0x72`/`0x73`/`0x74` sequence. The content is `mods-req 1 <hex nonce>\n<status|dump>\nend\n`.
2. `statusd` creates the folder `/tmp/mods/req` when it starts and watches it; nothing else goes in it, so only requests wake it. It notices the file through inotify. Without inotify it checks every 200 ms, and it also looks once a second as a safety net. Once the file is complete, it waits 300 ms (so the updater's `0x74` reply goes out first) and deletes the request.
3. It writes the answer straight to `/dev/ttyGS0`. The format is ASCII only, so tty output processing can't change it: `\r\nVMRSP1 <nonce> <length> <crc32 hex>\r\n`, then the payload in base64 with a CRLF every 76 characters, then `\r\nVMEND <nonce>\r\n`. The host sends nothing until the reply has arrived, so the updater stays idle meanwhile.
4. The payload is described [below](#the-payload).

A VRX without `statusd` has no folder `/tmp/mods/req`: the updater can't create the request and doesn't answer the open (`0x73`, pitfall 5 in [upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md#pitfalls-all-handled-by-otra_clientpy)). The web app waits 2 s for that answer, tries only once, and reports that the mod isn't installed. This is also what a VRX patched before version 6 looks like (its `statusd` reads `/tmp/mods_req`): patch again. If the folder exists but nothing answers (`statusd` stopped), the app gives up after 4 s. Each request is one upload, so it leaves one file handle open in the updater until power-off (pitfall 9 in [upgrade-serial-protocol.md](../stock/upgrade-serial-protocol.md#pitfalls-all-handled-by-otra_clientpy)). The app reads only on Connect and Refresh.

## The payload

`@file <name> <bytes sent> <file size>\n<bytes>\n` per file (at most the newest 64 KB of each), or `@missing <name>\n`. `remoted`'s `/api/status` and `/api/dump` send the same payload ([remoted.md](remoted.md#http-api)).

The first file is `status`, with `key=value` lines:
- from the boot hook's `/tmp/mods/state`: boot number, whether video and the webcam run this boot (`video`, `webcam`: `on` or `off`), the safeguard states, `LD_PRELOAD`. Until version 6 it reported a USB mode instead (`usb_mode`, `usb_mode_run`);
- `version` (5 since the split, 6 since everything in RAM moved under `/tmp/mods`, 7 since the USB mode was dropped), `from` (`statusd`, or `remoted` for `/api/status`) and `uptime`;
- from the fan controller's `/tmp/mods/fan`: `fan_temp_c`, `fan_pct`, `fan_mode` ([fan.md](fan.md#status-and-logs));
- `installed`: the mod's program files in `/usrdata/fpv/mods/`, each as `<name>:<size>:<crc32 hex>`, comma-separated (the app compares them with its own copies and shows which parts are installed and up to date); and `pending`: the file names of an upload waiting for the next power-on (from its complete manifest `/usrdata/fpv/mods_staged.lst`), only while there is one;
- process IDs of `ar_ldy_gnd`, `statusd`, `rtspd`, `remoted`, `uvc_stream`, `dhcpd`, `telnetd` and `ar_fpv_upgrade`;
- RTSP: `rtsp_server` (`rtspd` while port 554 listens, else `none`), `rtsp_port`, listening and client count (from `/proc/net/tcp`);
- whether the webcam is in the USB gadget;
- total and free memory (`mem_total_kb`, `mem_available_kb`: `MemTotal` and `MemAvailable` from `/proc/meminfo`; the total is what Linux manages, without the memory reserved at boot) and CPU use over the last 10 s (`cpu_busy`, percent of all cores together, with `cpu_window` and `cpu_cores`). `statusd` samples once a second and writes these three lines to `/tmp/mods/cpu` after each sample; `remoted`, which takes no samples, copies them from that file while it is at most 5 s old, and otherwise leaves them out. The load average (`loadavg`) is reported too, but it misleads on the VRX ([why](../stock/system-architecture.md#cpu-load-and-the-load-average));
- the radio link, read from Caddx's radio daemon `daemon_sdio` (TCP 50000 on `127.0.0.1`) while the status is built, with only read requests and at most 300 ms (`mods/common/radio.c`):
  - `radio_link`: `connected` (video link up), `searching` (no link: the VRX scans for the drone) or `unavailable` (the daemon didn't answer; then `radio_error` says where it stopped);
  - with the link up: `radio_freq_khz` and `radio_bw_khz` (the video channel), `radio_mcs` and `radio_kbps` (the video MCS and throughput), `radio_signal` (the signal level, probably −dBm: lower is stronger) and `radio_errors` (a count that rises with a weak signal);
  - always, when answered: `radio_tx_dbm`, the uplink's transmit power; and `radio_ms`, how long the read took (2–13 ms measured).
  The fields and what is known about them: [radio.md](../stock/radio.md#reading-the-status-tested-on-the-vrx-2026-11-26).
- `remoted`: `http_port`, `http_listening` (from `/proc/net/tcp`) and `http_token` (the access key, from `/tmp/mods/token`; empty without `remoted`).

`status` adds the two safeguard flags `uvc_fault.txt` and `vo_tap_fault.txt`, and the setting `fan_curve.txt` (from `/usrdata/fpv/mods`). `dump` also adds `events.log`, the crash reports `crash/*.txt` and every log in `/tmp/mods`.

`statusd` learns about the other daemons only from outside, so the status is right whichever of them are installed ([daemons.md](daemons.md)).

## Housekeeping

- **RAM logs:** every 10 s, each `*.log` in `/tmp/mods` above 96 KB is cut back to its newest 48 KB, at a line start, with a note at the top. All writers append, so cutting in place is safe.
- **Process watch:** process starts and exits go to `statusd.log`: a quick check of the known PIDs every second (one `kill(pid, 0)` each), a full `/proc` scan every 10 s or when a known process is gone. It's the only record if `ar_ldy_gnd` ever dies, since the stock script starts it in the background.
- **CPU samples:** one read of `/proc/stat` per second, for `cpu_busy`; the result also replaces `/tmp/mods/cpu` (written whole, then renamed) for `remoted`'s status.

## Measured on the VRX

On its own (2026-11-26, after the split): idle over 120 s, 8 ticks (0.067% of one core), 1 wake-up per second, 168 KB resident; a status request over serial took 0.8 s ([all daemons](daemons.md#measured-on-the-vrx)).

Measured on the agent, before the split (2026-11-24 and 25): the same code, in one process with the network servers.

| Case | Result |
|---|---|
| Idle (no clients) | **0.058% of one core** (7 ticks in 120 s, with CPU sampling), 1 wake-up/s, 1.3 MB resident |
| Serial status request (upload + inotify + reply), PC side | 0.6–0.9 s end to end |

How the idle cost stays low: the request file is noticed by inotify, not polling; the process watch and the CPU sample share the once-a-second wake-up.

Not tested yet: the inotify fallback (inotify is available).
