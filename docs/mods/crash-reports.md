# Crash reports: the crash collector `crashd`

The stock firmware writes a core dump into the crashing program's working folder in flash ([core dumps](../stock/system-architecture.md#core-dumps)). For the video app that could be 19 MB or more in a partition with 6 MB free. The mod hands every crash dump to its own crash collector instead:
- **For the mod's crashes**, `crashd` writes a short crash report and discards the dump.
- **For every other program**, it writes the stock `core` file, so Caddx's programs behave as before.

## How it works

At every boot, before it starts the mod's programs, the boot hook sets two kernel settings, if `crashd` is installed:

```
/proc/sys/kernel/core_pattern    = |/usrdata/fpv/mods/crashd %p %s %c
/proc/sys/kernel/core_pipe_limit = 4
```

- **`core_pattern`:** a pattern starting with `|` makes the kernel start that program for every crashing process. It passes the process ID, the signal and the process's core size limit, and streams the core dump to the program's input instead of writing a file.
- **`core_pipe_limit`:** a value above 0 makes the kernel keep the crashed process, and with it `/proc/<pid>`, until `crashd` has finished. Up to 4 crashes can be handled at the same time.
- **Stock again without the mod:** both settings live in RAM and are stock (`core` and 0) at every power-on. Without the mod, or after Restore, nothing sets them.

`crashd` decides by the crashed process:

| Crashed process | What `crashd` does | Core file |
|---|---|---|
| A program of the mod: one in `/usrdata/fpv/mods/` (`statusd`, `rtspd`, `remoted`, `dhcpd`, `uvc_stream`) | Writes the report to `mods/crash/<program>.txt`, and a copy to `/tmp/mods/crash_<program>.txt` (RAM). `uvc_start.sh` puts the webcam's copy into its safeguard flag | None |
| Any process with the frame tap `vo_tap.so` loaded (`ar_ldy_gnd` in the `both`/`rtsp` modes) | Writes the report to `mods/crash/ar_ldy_gnd.txt`, and the frame-tap safeguard flag `mods/vo_tap_fault.txt` with the report ([frame-tap.md](frame-tap.md#crash-safeguard)) | None: it would hold about 19 MB of memory, with 6 MB free in that flash |
| Anything else: Caddx's programs, and `ar_ldy_gnd` without the frame tap | What the kernel does without the mod: the dump unchanged, as `core` in the process's working folder | Yes, as stock: mode `0600`, cut at the process's core size limit (none below one page), never-used memory left as holes |

Every crash also adds a line to `mods/events.log`. What `crashd` did is logged to `/tmp/mods/crashd.log` (RAM).

`crashd` gives up after 60 s, because the kernel waits for it. For a report it reads only the start of the dump, up to the crashing thread's stack, then stops: the kernel then stops writing the rest.

**Still stock:**
- Crashes before the boot hook runs (early in boot: the updater, `servicemanager`, the radio start-up) still write their `core` file directly. The hook runs near the end of the boot.
- If `crashd` itself fails, the kernel writes nothing: no report and no dump.

## What is in a report

`crashd` reads everything about the process first: its program and memory map from `/proc/<pid>`, and the crashing thread's name. Then it reads from the dump:
- the registers of the crashing thread (the dump lists it first);
- the signal details;
- up to 64 KB of the crashing thread's stack.

The report:
- **Header lines:** `program=`, `boot=`, `pid=`, `thread=`, `sig=`, `uptime=`, `pc=` (and `where=` for the frame tap), then a comment line.
- **The signal:** its number and meaning, and either the faulting memory address or, for a signal sent by a process (`kill`, `abort`), that process's ID.
- **Thread:** the crashing thread's ID and name. The frame tap names its worker thread `vo_tap`.
- **`pc`, `lr`, `sp`:**
  - `pc` is the instruction that crashed.
  - `lr` is the return address, usually in the function that called the crashing one.
  - `sp` is the stack pointer.
- **Registers:** all 31 general registers (`x00`–`x30`) and `pstate`.
- **Backtrace:** the frame-pointer chain, up to 16 calls. It stops at code built without frame pointers, which can include parts of Caddx's code.
- **Code addresses on the stack:** every value in the top 48 stack words that points into code. These are likely callers, and they're the fallback where the backtrace stops.
- **The top of the stack:** 48 words (384 bytes), raw.

Every code address is also written as `<file>+0x<offset>`: the file it belongs to and the offset in that file. That makes it independent of where the file was loaded, which changes at every start. A report is about 3–4 KB.

**Where it shows up:**
- **Status tab:** the `pc` in the fault box, and the whole report under **Details saved at the crash**.
- **Logs tab:** the reports in `mods/crash/` are listed with the logs. **Save all logs** keeps a copy.

## Reading a report on the PC

[`tools/crash/crash_symbolize.py`](../../tools/crash/crash_symbolize.py) turns the `<file>+0x<offset>` addresses into function names and, for the mod's own builds, source files and lines:

```
python tools/crash/crash_symbolize.py vo_tap_fault.txt
```

- **Where it looks for files:**
  - the mod's builds in `mods/` (`vo_tap.so`, `uvc_stream`, `statusd`, `rtspd`, `remoted`, `dhcpd`, `crashd`);
  - everything else (`ar_ldy_gnd`, `libc-2.25.so`, Artosyn's libraries) in the unpacked firmware in `extracted/fs/` ([firmware-image-format.md](../stock/firmware-image-format.md)).
- **The mod's builds must match.** For the mod's programs it reads the `mods_<name>.debug` files: the same build as the installed copies, with debug information ([mods/README.md](../../mods/README.md#build)). They must come from the build that was installed on the VRX, or the lines are wrong. `--bin <name>=<path>` points it at another file.
- **Return addresses:** for these (everything except `pc`), it shows the line of the call, i.e. the instruction before the address.
- **Core dumps:** `--core <file>` reads a core dump instead, for example the stock `core` file of a Caddx program. It first turns the dump into a report in the same format: process, signal, the `pc` of every thread, and the crashed thread's registers, backtrace and stack. Then it symbolizes it.
- **Requirements:** it needs `pyelftools`.

## Tested on the VRX (2026-11-25)

`crashd` and a test program that crashes on purpose, two calls deep, ran from `/tmp` (RAM). The kernel settings were changed for the test and set back afterwards.

| Case | Result |
|---|---|
| Program in `crashd`'s folder (treated as the mod's), `SIGSEGV` | Report and event line, no core file. Symbolized: `inner` line 32 ← `outer` line 38 ← `main` ← `__libc_start_main` ← `_start` |
| Same, with core size limit 0 (`ulimit -c 0`) | Report still written: the kernel ignores the limit when it hands the dump to a program |
| Same, signal sent by `raise` (as `kill`) | `pc` in libc's `raise`, signal "sent by process …" |
| Program elsewhere (treated as stock), `SIGSEGV` | `core` file in its working folder, a valid ELF core, with holes (248 KB, 120 KB used) |
| Same, core size limit 0 | No core file, as stock |
| Stock program with 400 MB reserved, 7 MB used | 1.0 s from crash to exit; `core` 400 MB with holes, 7.3 MB used |
| Program elsewhere with `vo_tap.so` preloaded (as `ar_ldy_gnd` with the frame tap), `SIGSEGV` and `abort()` | No core file; report, `vo_tap_fault.txt` in the right format, event line |

A crash re-raised from inside a program's own signal handler still shows the original crash location: the kernel delivers the re-raised signal after the handler returns.

Installed by a Patch and tested on the VRX the same day. Each test's report, symbolized output and files are in [`tools/crash/records/`](../../tools/crash/records/README.md). [`tools/crash/crash_test.py`](../../tools/crash/crash_test.py) repeats these tests (`check`, `dhcpd`, `stock`, `vo_tap`, `uvc`, `all`) and writes the same records:

| Test | Result |
|---|---|
| Boot hook | `core_pattern` = `|/usrdata/fpv/mods/crashd %p %s %c`, `core_pipe_limit` = 4, set before the daemons start ("crash dumps go to crashd" in `boot.log`) |
| `kill -SEGV` of `dhcpd` (a program of the mod) | Report `crash/dhcpd.txt` and event line, no core file. Symbolized: `pc` in libc, `lr` in `main`, `dhcpd.c:123` (waiting for a packet) |
| `kill -SEGV` of busybox `sleep` in `/tmp` (stock) | `/tmp/ct2/core` as the kernel writes it (mode `0600`, with holes), event line "written as stock", no report |
| `kill -SEGV` of `ar_ldy_gnd` (frame tap loaded) | Gone after 1 s; report and `vo_tap_fault.txt`, no core file. Next boot as stock; Re-enable restored the frame tap ([frame-tap.md](frame-tap.md#crash-safeguard)) |
| `kill -SEGV` of `uvc_stream` (webcam) | USB down at once, as expected. Before that: report `crash/uvc_stream.txt`, and `uvc_fault.txt` with `rc=139`, `pc=` and `crashd`'s report; no core file. Next boot skipped the webcam (`usb_mode_run=rtsp`). Symbolized: `poll()` in the main loop, `uvc_stream.c:400` |

## Not covered

- **`SIGKILL`:** for example the kernel ending a program when memory runs out. It never produces a dump.
- **Hangs:** a program that stops responding without crashing isn't detected.
- **Caddx's code:** functions built without frame pointers break the backtrace. The list of code addresses on the stack then shows likely callers, but it can include stale values.
- **The daemons (`statusd`, `rtspd`, `remoted`) and `dhcpd`** get reports but no safeguard: nothing restarts them after a crash. A crash of one no longer takes the others down, since the split.

A real crash seen with the mod installed (2026-11-27) turned out to be a bug in Caddx's video app, triggered at link-up: [../stock/firmware-bugs.md](../stock/firmware-bugs.md#the-video-app-can-crash-when-the-air-unit-links-up).
