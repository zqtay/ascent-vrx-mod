"""Emergency shell access: turns the telnet root shell on or off, through the Caddx updater only.

For when the mod's agent (and with it the Live terminal and tools/device/vrx_http.py) isn't available,
e.g. it fails to start. Needs nothing on the VRX but its stock updater on the USB serial port.

Usage:
  python tools/legacy/enable_telnet.py on  [COMx]   telnet on  (from the next power-on)
  python tools/legacy/enable_telnet.py off [COMx]   telnet off (stock script back)

  The port is found by itself (USB vendor 0x1d75) unless given. Close the web app's connection
  and the Caddx PC Tool first. After "done", wait 60 s (the write must reach the flash), then
  power-cycle the VRX.

How it works: the stock boot script /usrdata/fpv/fpv_sync_mp_cfg.sh runs early at every boot. "on"
uploads payloads/fpv_sync_mp_cfg.sh, which is the stock script plus one line that starts
telnetd on port 23; "off" uploads the stock original (payloads/fpv_sync_mp_cfg.sh.orig). Both are
checked by SHA-256 first, and only fit firmware 18.21.10.

Telnet then gives a root shell with no password at 192.168.3.102 port 23, over the USB network
(RNDIS driver needed on the PC): `telnet 192.168.3.102`, or tools/legacy/vrx_sh.py. Anyone on
the USB network can use it, so turn it off again when done. The web app neither adds nor
removes this line (Patch and Restore don't touch fpv_sync_mp_cfg.sh): use "off".
"""
import hashlib
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "device"))  # tools/device/, for otra_client
import otra_client as otra  # noqa: E402

REMOTE = "/usrdata/fpv/fpv_sync_mp_cfg.sh"
FILES = {  # local file, its SHA-256 (firmware 18.21.10)
    "on": ("payloads/fpv_sync_mp_cfg.sh", "7e30778ff618e6e938d3128bce2f537a07e1f9f4b27704e9a78d760e2590353e"),
    "off": ("payloads/fpv_sync_mp_cfg.sh.orig", "1d6427d013cb5b6e38c75af5ddbbd6fde001cb84c11f9a81aad322751f7a3755"),
}


def find_port():
    import serial.tools.list_ports
    return next((p.device for p in serial.tools.list_ports.comports() if p.vid == 0x1D75), None)


def main(args):
    if not args or args[0] not in FILES:
        sys.exit(__doc__)
    local, want = FILES[args[0]]
    path = os.path.join(HERE, local)
    if hashlib.sha256(open(path, "rb").read()).hexdigest() != want:
        sys.exit("%s has changed (SHA-256 mismatch): refusing to upload it" % path)
    import serial  # pyserial
    dev = args[1] if len(args) > 1 else find_port()
    if not dev:
        sys.exit("VRX serial port not found: plug in the VRX, or give the port (e.g. COM7)")
    try:
        port = serial.Serial(dev, 115200, timeout=5)
    except serial.SerialException as e:
        sys.exit("cannot open %s: %s\nClick Disconnect in the web app and close the Caddx PC Tool, then try again." % (dev, e))
    with port:
        port.reset_input_buffer()
        otra.cmd_put(port, path, REMOTE)  # exits with a message if the VRX doesn't confirm every chunk
    print("telnet %s from the next power-on: wait 60 s, then power-cycle the VRX." % args[0])


if __name__ == "__main__":
    main(sys.argv[1:])
