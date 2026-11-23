# Streaming to an Android phone

## Approach

```
VRX (USB device: RNDIS + serial)  ── USB-C OTG ──  Android phone (USB host)
  usb0 192.168.3.102                                 Ethernet interface, DHCP -> 192.168.3.20
  vrx_dhcpd (port 67)
  RTSP server (port 554)  ───────────────────────►  VLC: rtsp://192.168.3.102/live.ch01
```

The same RNDIS link that works with the PC is used. Android has no way to enter a static IP for USB Ethernet, so a small DHCP server was added to the VRX.

## VRX side: `vrx_dhcpd` (done)

- Source: [`tools/vrx_dhcpd/vrx_dhcpd.c`](../tools/vrx_dhcpd/vrx_dhcpd.c). Build:
  `python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o vrx_dhcpd vrx_dhcpd.c`
- Behaviour:
  - Bound to `usb0`; waits until the interface exists.
  - Hands out `192.168.3.20`–`.29`, one per MAC address.
  - Sends netmask `255.255.255.0` and a 24 h lease. **No router and no DNS**, so the phone keeps using Wi-Fi/mobile data for the internet.
  - Handles DISCOVER→OFFER, REQUEST→ACK/NAK, INFORM, RELEASE.
  - Test mode: a request from a source port other than 68 gets a unicast reply, so it can be tested from a PC that already has an IP.
- Started at boot from `fpv_gnd_run.sh` (only if `/usrdata/fpv/vrx_dhcpd` exists). Logs to `/tmp/dhcpd.log`.
- Verified from the PC: DISCOVER → OFFER `192.168.3.20`, REQUEST → ACK. After a reboot, it listens on UDP 67 alongside RTSP on TCP 554.

## Phone side: test procedure

1. Install **VLC for Android**.
2. Connect the phone to the VRX's USB port with a USB-C cable/OTG adapter, so the phone is the USB host. Prefer powering the VRX from its own supply, so it doesn't reboot when switching cables and the logs survive.
3. Wait about 30 s if the VRX rebooted.
4. Check that the phone got an address. Look for an Ethernet icon `<···>` in the status bar, or Settings → About phone → Status → IP address = `192.168.3.2x`.
5. VLC → More → New stream → `rtsp://192.168.3.102/live.ch01`.

### If it doesn't work

| Symptom | Likely cause | Next step |
|---|---|---|
| No Ethernet icon / no 192.168.3.x address | Phone kernel lacks RNDIS host support, or the phone doesn't supply power or act as host | Reconnect to the PC and check `/tmp/dhcpd.log` (did the phone ever send DISCOVER?) and `dmesg`. Fallback: USB webcam (UVC) mode |
| Got an IP, VLC can't connect | Android routes app traffic over the default network (Wi-Fi/mobile) | Temporarily turn off Wi-Fi and mobile data, then retry |
| VLC connects, black picture | UDP RTP blocked or lost | VLC → Settings → Advanced → custom libVLC options: `--rtsp-tcp`; check the air unit is linked |

## Test results (2026-11-23)

| Test | Result |
|---|---|
| Phone as USB host | ✅ The phone enumerates and configures the gadget (`new address 1`, `high-speed config #1: b` in the VRX `dmesg`). Cable and OTG are fine |
| DHCP | ❌ No request ever reached `vrx_dhcpd` |
| RNDIS host MAC | The default `host_addr` is random and locally administered (e.g. `be:ae:d9:…`), so Linux names the phone-side interface `usb0`, which Android's Ethernet service ignores (it manages only `ethN`). Changed at runtime to the globally administered `00:23:44:88:90:04` (unbind UDC → remove config links → set `functions/rndis.usb0/host_addr` → relink rndis then acm → rebind). **No change in the result.** The runtime change is lost at reboot |
| Traffic from the phone | ❌ During ~100 s on the phone, `usb0` rx stayed at 814 packets (the PC sends packets within seconds). VRX-side carrier goes up on config set regardless of the host driver, so carrier alone isn't diagnostic |

Conclusion: the phone never uses the RNDIS link. It most likely lacks an RNDIS host driver (or Android doesn't manage the interface). The RTSP-over-RNDIS route doesn't work with this phone.

Logger used: `/tmp/usblog.sh` on the VRX samples `usb0` carrier/operstate/rx/tx every 0.5 s for 10 min.

## Fallback: USB webcam (UVC) mode

Not started. The kernel has the UVC gadget function and `/etc/usb_gadget_configfs.sh` supports `uvc` modes. A new userspace program would have to feed encoder output (MJPEG or H.264) to the UVC gadget device. Android webcam apps use their own userspace UVC driver, so this works regardless of the phone's kernel. It's more work than the RTSP route.
