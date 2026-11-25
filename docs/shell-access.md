# Root shell on the VRX

> **Today:** the web-app install has no telnet. Its shell is the agent's terminal: the web app's **Live** tab, or `python tools/vrx_http.py term` ([network-server.md](network-server.md)). Telnet is kept as **emergency access** for when the agent isn't available: `python tools/legacy/enable_telnet.py on`, wait 60 s, power-cycle; `… off` to remove it again ([tools/legacy](../tools/legacy/README.md)). This page documents how the shell was first installed on the manual development install.

## Result

A password-less **root shell over telnet** on port 23 of the USB network link:

```
telnet 192.168.3.102
/ # id
uid=0(root) gid=0
```

PuTTY: host `192.168.3.102`, connection type **Telnet**, port 23. The window can stay black until you press Enter.

## Why other routes didn't work

| Route | Result |
|---|---|
| USB serial (COM port) | Owned by `ar_fpv_upgrade` (binary protocol), not a shell |
| `usb_gadget_configfs.sh` appends `ttyGS0::askfirst:-/bin/sh` to `/etc/inittab` | Has no effect: the root filesystem is a read-only squashfs |
| SSH (dropbear, port 22) / UART `getty` | Need the root password. Only the MD5-crypt hash `$1$SIkMVjLY$AH8zRE.jxuQ5NP3lYBDq..` is known; about 30 common/vendor passwords didn't match |
| Reflashing modified firmware | Blocked by the unresolved image signature |

## How it was installed

1. `/usrdata/run.sh` runs `/usrdata/fpv/fpv_sync_mp_cfg.sh` early at every boot, before the updater and the video apps. `/usrdata` is writable UBIFS.
2. The unrestricted file write ([upgrade-serial-protocol.md](upgrade-serial-protocol.md)) was used to overwrite that script with the **original contents plus 3 lines** (comment, command, blank line) after the first two lines:
   ```sh
   # --- added: root shell via telnet on port 23 (USB RNDIS 192.168.3.102) ---
   /usr/sbin/telnetd -p 23 -l /bin/sh </dev/null >/dev/null 2>&1 &
   ```
   Overwriting the existing file kept its executable permission. `telnetd` is a busybox applet.
3. Steps:
   - Dry run to `/tmp` (RAM) first.
   - Then `python tools/otra_client.py COM7 put tools/legacy/payloads/fpv_sync_mp_cfg.sh /usrdata/fpv/fpv_sync_mp_cfg.sh`. The device confirmed 5273/5273 bytes.
   - Waited 60 s, then power-cycled.

Why it's safe: if the script were corrupted, `run.sh` would continue (it doesn't stop on errors). The updater would still start, and the file could be rewritten over COM7.

## Using the shell from scripts

[`tools/legacy/vrx_sh.py`](../tools/legacy/vrx_sh.py):
```
python tools/legacy/vrx_sh.py "ps; free; df -h"                          # run commands, print output
python tools/legacy/vrx_sh.py push <local_file> <remote_path> [mode]     # copy a file to the VRX, verified by md5
```
- `push` streams base64 through the telnet session into busybox `uudecode`. It doesn't need the COM port or any firewall rule.
- Busybox applets available for transfers: `uudecode`, `wget`, `tftp`, `od`. There's no `base64`, `nc` or `httpd`.

## Notes

- The shell has no login, so anyone on the USB network link gets root. It's only reachable over the USB cable (RNDIS); there's no Wi-Fi network exposed by this firmware as observed.
- PATH and library path for interactive work: `/etc/profile` sets `PATH=/bin:/sbin:/usr/bin:/usr/sbin:/local/bin/:/local/usr/bin/:/local/usr/sbin:/usrdata/bin:.`
- To remove the shell, see [device-modifications.md](device-modifications.md).
