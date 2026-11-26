# tools: PC-side tools

Everything here runs on the PC. The code that runs on the VRX is in [`../mods/`](../mods/README.md). Each tool is described in more detail in [docs/tooling.md](../docs/tooling.md), together with the Python packages it needs.

| Folder | What's in it |
|---|---|
| [`firmware/`](firmware/) | Unpacking the official `.img` offline: `extract.py` (LZO chunks into a flash image), `carve.py` (the partitions), `unpack_fs.py` (squashfs and UBIFS). Steps in [docs/stock/firmware-image-format.md](../docs/stock/firmware-image-format.md#extraction-procedure) |
| [`device/`](device/) | Talking to a connected VRX: `otra_client.py` (the Caddx updater on the USB serial port), `vrx_http.py` (the mod's `remoted` over the USB network: status, logs, shell, files, video), `vrx_radio.py` (the radio's status from the stock radio daemon, read-only) |
| [`crash/`](crash/) | Crash reports: `crash_test.py` (crash tests on the connected VRX), `crash_symbolize.py` (addresses in a report or core dump to function names and source lines), and [`records/`](crash/records/README.md) with the test results |
| [`analysis/`](analysis/) | Disassembly helpers for the stock binaries (capstone) |
| [`measure/`](measure/) | Load measurements on the VRX (`vrx_snap.sh`) and their analysis (`analyze.py`) |
| [`legacy/`](legacy/README.md) | The manual install from before the web app, and emergency telnet access |

Run them from the repository root, for example `python tools/device/vrx_radio.py status`.
