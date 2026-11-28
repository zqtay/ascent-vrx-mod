# Connection

How to connect, and how to watch the video.

## Connecting this app

*PC or Android phone · Chrome or Edge · needed for everything in this app*

The app talks to the VRX's updater over its USB serial port (Web Serial), the same port the Caddx PC Tool uses. Windows installs the driver for it automatically, and only one program can use the port at a time.

1. Plug the VRX into the PC and wait for it to boot.
2. Close the Caddx PC Tool and any serial terminal.
3. Click *Connect…* in this app.
4. Pick **Sirius - CDC Abstract Control Model (ACM) (COMx)** → *Connect*. The COM number varies by PC.

Not listed? Replug the USB cable and wait for the VRX to boot. “Access denied”: another program or browser tab still has the port open. In Device Manager the same port shows up as *Ports → USB Serial Device (COMx)*.

**On an Android phone** (Chrome): the app reaches the same port over WebUSB, because Chrome on Android lists no USB serial ports before Android 17. Plug the VRX into the phone, tap *Connect…*, pick **Sirius**, and allow Chrome to use it when Android asks. Patch, Restore, Fan, Status and Logs work this way; the Video and Terminal tabs need the USB network, which phones usually lack. This is new and not yet tested on a phone.

![Browser dialog: wants to connect to a serial port, listing Sirius - CDC Abstract Control Model (ACM) (COM7)](images/comport.png "Step 4: the browser's port picker (here COM7)")

## USB network (Windows setup + DHCP)

*PC · only for RTSP, the Video and Terminal tabs and the Status tab's updates every second*

The VRX is also a USB network adapter (RNDIS) at `192.168.3.102`. Windows doesn't load a driver for it by itself, so it shows up as *RNDIS* under *Other devices*. The patch's DHCP server gives the PC an address (`192.168.3.20`–`.29`), so no manual IP is needed. No gateway or DNS is sent, so the PC's internet is unaffected.

1. Plug in the VRX and wait for it to boot.
2. Open Device Manager (Win+X → *Device Manager*).
3. Under *Other devices*, right-click *RNDIS* → *Update driver*.
4. *Browse my computer for drivers*.
5. *Let me pick from a list of available drivers on my computer*.
6. Device type: *Network adapters* → *Next*.
7. Manufacturer *Microsoft*, model *Remote NDIS Compatible Device* → *Next*.
8. Confirm the driver warning with *Yes*. The VRX now appears under *Network adapters*.

One-time only. If the PC then gets no `192.168.3.x` address, set `192.168.3.10/24` on the adapter by hand.

![Device Manager with RNDIS under Other devices, and the Update Drivers dialog with Microsoft and Remote NDIS Compatible Device selected](images/rndis.png "Step 7: Microsoft → Remote NDIS Compatible Device (RNDIS is still under Other devices on the left)")

## USB webcam (UVC)

*Phone · needs the parts USB webcam and Video capture*

The VRX shows up as a standard USB camera. Android camera apps bring their own webcam driver, so this works on any phone with USB-C/OTG. A small library inside the Caddx video app sends each frame to a spare hardware H.264 encoder, so the DVR keeps recording. The same encoder feeds RTSP and the Video tab, and it only runs while someone watches.

1. Plug the VRX into the phone with a USB-C/OTG cable.
2. Open a USB camera app (e.g. “USB Camera”) and allow it to use the VRX.

No setup needed. Windows camera apps can't show H.264, so use RTSP on a PC.

## RTSP stream

*PC · needs the parts RTSP stream and Video capture, and the USB network*

The mod's RTSP server (rtspd) serves the video as an RTSP stream over the VRX's USB network link (RNDIS): the same H.264 as the webcam, 1280×720 at about 30 fps. It runs in its own program, not inside the Caddx video app, and the DVR keeps recording while you watch.

1. Set up the USB network once (see [USB network](#usb-network-windows-setup--dhcp) above).
2. In VLC: *Media* → *Open Network Stream*.
3. Enter `rtsp://192.168.3.102/live.ch01` → *Play*.

VLC buffers a second by default, which adds up to about 2 s of delay. For less, set *Show more options* → *Caching* to about 150 ms. The Video tab has no buffer at all.

![VLC: Media menu, Open Network Stream, with the network URL rtsp://192.168.3.102/live.ch01 entered](images/vlc.png "Steps 2–3: VLC → Media → Open Network Stream")

## Video tab

*PC · Chrome or Edge · needs the USB network*

The Video tab shows the goggle picture right in this app, decoded as it arrives with no player buffer. It talks to the mod's remoted over the USB network. remoted makes a new access key at every boot, and the app reads it over the serial port, so other programs and web pages on the PC can't use it.

1. Set up the USB network once (see [USB network](#usb-network-windows-setup--dhcp) above).
2. Connect this app to the VRX as usual (serial port). It reads the access key from the mod's status.
3. Open *Use* → *Video* → *Start video*.

If the browser asks to allow access to devices on your local network, allow it: that is the VRX on the USB cable. The video stops when you leave the tab, and the VRX encodes nothing while nobody watches.

## Terminal tab

*PC · Chrome or Edge · needs the USB network*

A root shell on the VRX, for development and debugging, through remoted with the same access key as the Video tab. Commands run as root, so be careful.

1. Set up the USB network and connect, as for the Video tab.
2. Open *Use* → *Terminal* → *Open terminal*.

The session stays open while you look at the other tabs, until you close it or disconnect.
