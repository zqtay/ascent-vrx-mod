#!/bin/sh
# Webcam (UVC) start of the web-app install (/usrdata/fpv/mods/uvc_start.sh; the manual install's
# version is tools/legacy/uvc/uvc_start.sh). Started in the background by the boot hook in
# fpv_gnd_run.sh, only in the USB mode "both" (webcam + network video) and while the webcam is
# not disabled by the crash safeguard.
#
# Crash safeguard: once the webcam is part of the USB gadget, all of USB (serial and network too)
# works only while uvc_stream keeps the video node open (Artosyn f_uvc quirk). If it exits,
# USB stays down until the next power-cycle. This script then writes uvc_fault.txt (first
# line "disabled", then details). The boot hook skips the webcam while that file says "disabled",
# so the next boot has serial for the app, which shows the fault and can re-enable the webcam.
# Patching again also re-enables it.
VD=/usrdata/fpv/mods  # the mod's files
VL=/tmp/mods
L=$VL/uvc.log
mkdir -p $VL
exec >>"$L" 2>&1
up() { cut -d' ' -f1 /proc/uptime; }
log() { echo "[$(up)] uvc_start: $*"; }
BOOT=$(sed -n 's/^boot=//p' $VL/state 2>/dev/null)
# uvc_stream's crash report (registers, code addresses, stack): written by the mod's crash collector
# crashd before the crashed streamer ends (the kernel waits for crashd), so it is there when we read it
CR=$VL/crash_uvc_stream.txt
rm -f $CR
STOP=0
trap 'STOP=1' TERM INT HUP

# wait (max 60 s) for the webcam producer inside ar_ldy_gnd (vo_tap.so creates the ring)
i=0
while [ ! -e /dev/shm/vo_tap_h264 ] && [ $i -lt 60 ] && [ $STOP = 0 ]; do sleep 1; i=$((i + 1)); done
[ $STOP = 1 ] && exit 0
if [ -e /dev/shm/vo_tap_h264 ]; then log "producer ring found after $i s"; else log "warning: producer ring /dev/shm/vo_tap_h264 not found after 60 s, starting anyway"; fi

log "adding the webcam to the USB gadget"
sh "$VD/uvc_gadget.sh"
log "gadget setup done (rc=$?), starting the streamer"
"$VD/uvc_stream"
RC=$?

# stopped on purpose (reboot, or killed over telnet): not a crash
if [ $STOP = 1 ] || [ $RC -eq 143 ] || [ $RC -eq 129 ] || [ $RC -eq 130 ]; then
    log "streamer stopped by a signal (rc=$RC), safeguard not triggered"
    exit 0
fi

log "streamer exited (rc=$RC): USB stays down until the next power-cycle. Webcam disabled by the safeguard."
PC=$(sed -n 's/^pc=//p' $CR 2>/dev/null | head -n 1)
{
    echo disabled
    echo "boot=$BOOT"
    echo "rc=$RC"
    echo "uptime=$(up)"
    [ -n "$PC" ] && echo "pc=$PC"
    echo "# The webcam streamer exited, which takes all of USB down until a power-cycle."
    echo "# The boot hook skips the webcam while the first line is \"disabled\"."
    echo "# Re-enable it in the Ascent VRX USB Mod app (Status tab), or patch again."
    [ -f $CR ] && grep -v '^pc=' $CR
    echo "# --- last lines of /tmp/mods/uvc.log ---"
    tail -n 30 "$L"
    echo "# --- last lines of /tmp/mods/vo_tap.log ---"
    tail -n 10 $VL/vo_tap.log 2>/dev/null
} >$VD/uvc_fault.tmp
# written in full first, then renamed: the hook never sees a half-written flag
mv -f $VD/uvc_fault.tmp $VD/uvc_fault.txt
echo "boot $BOOT: webcam streamer exited (rc=$RC${PC:+, pc $PC}) at $(up) s; webcam disabled by the safeguard" >>$VD/events.log
sync
