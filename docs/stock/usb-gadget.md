# USB gadget, controller limits and the Artosyn UVC driver

The VRX is a USB device (gadget). This page collects how the stock firmware sets it up and the hardware and driver behaviour found while adding a webcam to it ([../mods/webcam.md](../mods/webcam.md)).

## Stock configuration

- Controller: DWC2 (`8000000.usb`) in device mode, configured with Linux configfs by `/etc/usb_gadget_configfs.sh`, called from `/usrdata/run.sh` with `rndis+serial`.
- Default gadget `g1`, configuration `b.1`: **RNDIS** (`f1`, network `usb0` = `192.168.3.102`) + **ACM serial** (`f2`, `/dev/ttyGS0`, owned by the updater). USB VID/PID `0x1d75:0x0101`, product string "Sirius" (the browser's port picker shows "Sirius - CDC Abstract Control Model (ACM)").
- The gadget script also supports UVC (webcam: MJPEG/H.264/H.265/NV12 up to 1080p/4K), UAC1 audio, mass storage and adbd modes. The kernel (4.9.38) has the UVC gadget function compiled in (`uvc_function_bind`); there are no NCM/ECM functions.

## Controller limits (DWC2)

Read on the VRX on 2026-11-24 from `dmesg` and `/sys/kernel/debug/8000000.usb/{hw_params,params,fifo}`:
- "EPs: 11, dedicated fifos, 2984 entries in SPRAM": endpoint 0 plus **10 usable endpoints**, each with its own TX FIFO for IN transfers.
- FIFO sizes (32-bit words), fixed by the device tree at boot: RX 768, non-periodic TX 32, TX FIFOs **768, 512, 512, 32, then 16 ×6** (3072, 2048, 2048, 128 and 64 bytes). About 264 words of FIFO memory are unused.
- A high-speed bulk IN endpoint needs a FIFO of at least its packet size, 512 bytes. **Only three FIFOs are that big**, so the gadget can have at most three bulk IN endpoints. RNDIS, ACM and UVC use exactly those three.
- Consequence: a fourth function with a bulk IN endpoint (for example a second ACM serial port) doesn't fit while the webcam is in the gadget. The driver hands out FIFOs when endpoints are enabled, and the webcam's endpoint is enabled last (when streaming starts), so the webcam would be the one to fail. Without UVC in the gadget, the third large FIFO is free.

## Artosyn f_uvc quirks

All confirmed on the VRX:

1. **USB stays disconnected until the UVC video node is opened.** `uvc_function_bind` deactivates the whole composite device, *including RNDIS and serial*. A program must open `/dev/video0` right after binding.
2. **Once the video node is closed, USB never reconnects until a reboot**, not even with a re-bind of the stock rndis+acm configuration. A streamer must therefore never exit; if it does (crash), serial and network are gone until a power-cycle.
3. **Bulk transfer mode** (`dmesg: BULK transfer`): no `SET_INTERFACE(alt 1)`, so no `UVC_EVENT_STREAMON`; streaming starts on **COMMIT** and restarts on a re-commit. The host never signals "stream off" either: it can only be noticed by buffers no longer being dequeued.
4. **Payload size**: the probe/commit `dwMaxPayloadTransferSize` must equal configfs `streaming_maxpayload` (1024). With 2048 the host merged payloads and frames were corrupted after about 2 KB.
5. `streaming_maxpacket` reads back 1024 even after writing 2048.

Interface numbers with rndis+acm+uvc: RNDIS 0–1, ACM 2–3, UVC control 4, **UVC streaming 5**.
