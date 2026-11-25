# Legacy tools (manual install)

Tools of the **manual development install**, from before the web app and its agent. The web app doesn't use any of them. They're kept for reference and for emergency shell access.

| Path | What it is |
|---|---|
| [`enable_telnet.py`](enable_telnet.py) | **Emergency shell access.** Turns the telnet root shell on or off through the Caddx updater alone, for when the mod's agent isn't available. `python tools/legacy/enable_telnet.py on` (or `off`), then wait 60 s and power-cycle |
| [`vrx_sh.py`](vrx_sh.py) | Telnet client: run commands, `push`/`pull` files (base64 through the shell). Replaced by [`../vrx_http.py`](../vrx_http.py), which uses the agent |
| [`payloads/`](payloads/) | The manual install's boot scripts and their stock originals: `fpv_sync_mp_cfg.sh` (+ the telnetd line; used by `enable_telnet.py`) and `fpv_gnd_run.sh` (with the manual RTSP/webcam/DHCP hook). The `.orig` files are firmware 18.21.10's stock copies; the web app's tests use `fpv_gnd_run.sh.orig` when no firmware image is given |
| [`rtsp_start/`](rtsp_start/) | `librtsp_start.so`: started Caddx's built-in RTSP server (`main_rtsp`) inside `ar_ldy_gnd`. Replaced by the agent's own RTSP server, which keeps the DVR recording ([../../docs/network-server.md](../../docs/network-server.md#rtsp)) |

About telnet: a root shell with no password, open to anything on the USB network link. Turn it off when done (`enable_telnet.py off`). Neither Patch nor Restore in the web app touches `fpv_sync_mp_cfg.sh`, so they don't remove it.
