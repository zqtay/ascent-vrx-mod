# records: crash reports from tests on the VRX

Results of crash tests of the mod's crash handling ([docs/mods/crash-reports.md](../../../docs/mods/crash-reports.md)), named `<date>_<step>_<what>`. [`../crash_test.py`](../crash_test.py) runs the tests and writes these records (steps 1–4: `dhcpd`, `stock`, `vo_tap`, `uvc`). The 2026-11-25 records were written by hand, before the script existed. Real crashes seen while using the mod are kept here too, the same way, named `<date>_<what>` (for example `2026-11-27_ar_ldy_gnd_frame_tap_link_up`). Per test:

| File | What it is |
|---|---|
| `….txt` | Header (what was tested, the command, the result: log and event lines, files written or not), then the report run through [`crash_symbolize.py`](../crash_symbolize.py): each code address followed by a `->` line with the function and source line |
| `….report.txt` | The report exactly as `crashd` wrote it on the VRX (`mods/crash/<program>.txt`) |
| `….vo_tap_fault.txt`, `….uvc_fault.txt` | The safeguard flag as written on the VRX (`mods/vo_tap_fault.txt`, `mods/uvc_fault.txt`), for tests of a safeguard |
| `….core` | The core dump, for tests of the stock path only: `crashd` writes a real core file for programs that aren't the mod's. For the mod's own programs there is none; `crashd` keeps only the report. Read it with `python tools/crash_symbolize.py --core <file>` |

The symbolized lines are only right for the builds named in the header, the ones installed on the VRX at the time.
