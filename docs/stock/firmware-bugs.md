# Bugs in the stock firmware (18.21.10)

Defects in Caddx's own programs found while working on the mod. They are in the stock firmware: the mod doesn't add or call the faulty code.

## The video app can crash when the air unit links up

**Effect:** `ar_ldy_gnd`, Caddx's video app, can crash with `SIGSEGV` when it receives the air unit's camera configuration: at link-up after power-on, and again at every re-link after the link was lost. The goggle picture is then gone until the VRX is power-cycled. Whether a given call crashes depends on where the video app's memory happens to be laid out at that moment, so it is rare and not reproducible on demand.

**Seen:** once, on 2026-11-27, about 70 s after power-on, as the air unit linked up (VRX with the mod, frame tap loaded). Crash report and analysis: [tools/crash/records/2026-11-27_ar_ldy_gnd_frame_tap_link_up.txt](../../tools/crash/records/2026-11-27_ar_ldy_gnd_frame_tap_link_up.txt).

### The defect

In `ar_ldy_gnd` (not stripped; addresses and source lines from its symbols):

1. `fpv_bb_set_rf_path_b(path)` (`0x42f938`, `fpv_bb.c:2770–2792`) allocates **7 bytes** (`malloc(7)`, `fpv_bb.c:2777`), writes `0xCB` to byte 0 and `1, 1, path` to bytes 4–6, and passes the buffer to `bb_ioctl` as request `0x020000c8`. Its error message calls the request `BB_SET_PRJ_DISPATCH`. The buffer is never freed.
2. `ioctl_bb_ioctl` (`0x486868`, `session_ioctl.c:100–135`) doesn't take the input length from the caller: it looks it up per request in the video app's own table, `get_bb_ioctl_cmdiptlen` (`cmdtab` at `0x5e9820`, rows of `{request, input length, …}`). For `0x020000c8` the table says **256 bytes**.
3. `make_usbpack2buff` (`0x486cb0`, `usbpack.c:32–72`) builds the packet for the radio daemon: an 18-byte header, then `memcpy(packet + 0x12, input, 256)`.

So every call reads 249 bytes past the end of a 7-byte allocation. Usually those bytes belong to other heap data and nothing visible happens. The call crashes only when the allocation lies within 256 bytes of the end of the heap's mapped memory: the copy then runs into an unmapped page.

The crash report matches exactly: buffer at `0x2ea0f10`, copy length `0x100` (the length plus header, `0x113`, in `x21`), fault at `0x2ea1000`, the first unmapped byte, in `memcpy` called from `make_usbpack2buff+0x100`.

The length doesn't come from the radio daemon: it's fixed in the video app's table, so neither the daemon's replies nor other clients of the daemon play a part.

### When it runs

There is one call chain, triggered by the air unit:

1. The air unit sends `SKY_TO_GND_MSG_ID_SKY_CAM_CFG`, its camera configuration including its type (`sky_prj_name`).
2. `ar_ldy_gnd` logs "msg from sky: SKY_TO_GND_MSG_ID_SKY_CAM_CFG" (near `0x41f78c`), sets the flag `lg_skygnd` (`0x684e50`), and forwards the configuration to `GlassesUI` as `LDY_CMD_NOTIFY_RSV_SKY_CAM_CFG`. It does this every time the message arrives.
3. `GlassesUI` logs "RSV_SKY_CAM_CFG: sky_prj_name=…" (`0x486500`) and sends GUI message `0x40` (64) with the type back to `ar_ldy_gnd` (`0x486f80`), unconditionally.
4. `gui_msg_receive_cb`, case 64 (`fpv_msg_gnd_gui.c:786–801`), stores the type ("set sky_prj_name=%d"), switches DVR audio recording on or off for it, and calls `fpv_bb_gnd_compatible_sky_proc`. That calls `fpv_bb_set_rf_path_b(0)` for air unit types 4, 6 and 7, else `fpv_bb_set_rf_path_b(1)`.
5. `fxn_gnd_svr` sees the flag and acknowledges to the air unit (message `0x12`, `fpv_video_notify_gnd_rsved_sky_cam_setting`), logging "received sky cam cfg, spend time=%dms". When the link drops it logs "bb disconnect or gui reload, wait sky to reinit": the air unit sends its configuration again after it reconnects.

So the faulty function runs once per connection of the air unit: at link-up after power-on, at every re-link after a lost link, and after `GlassesUI` restarts. It may run a few times per connection if the air unit repeats its configuration before the acknowledgement arrives; that depends on the air unit's firmware, which isn't available. It doesn't run while the link stays up. Not yet counted on the VRX.

### What it means

- **In flight:** every re-link after a signal loss is another chance of a crash, at the moment the picture has just come back. A crash leaves the goggles without video until a power-cycle.
- **With the mod:** the frame tap (`vo_tap.so`) runs inside `ar_ldy_gnd` and allocates memory there (`calloc`, `fopen`), so it shifts the heap layout. It can't cause the bug, but it changes which calls happen to land at the end of the heap, in either direction. The mod's other programs (`statusd`, `rtspd`, `remoted`, including their radio reads) run in their own processes and can't touch `ar_ldy_gnd`'s memory.
- **A possible fix by the mod:** since the frame tap is loaded into `ar_ldy_gnd`, it could change the allocation in memory when it starts: the instruction `mov x0, #7` at `0x42f964` to `mov x0, #0x100`, so the 256-byte read stays inside its buffer. Not done; it would need the same checks as any change to Caddx's code in memory (the exact original bytes, this firmware version only).

### Open

- How often the air unit sends its configuration per connection, measured on the VRX.
- Other requests whose table length is large (`0x02000004`: 402 bytes, `0x02000064`: 260, `0x02000065`, `0x0200000a`, `0x020000c9`, `0x020000ca`, `0x020000cb`: 1024 each): whether their callers pass buffers that small too. Not checked.
