#!/bin/sh
# Enable the UVC webcam function and run the streamer (bench-test harness).
#
# IMPORTANT (Artosyn f_uvc behaviour, confirmed): the USB device stays disconnected until a
# program opens the UVC video node, and once that program closes it, USB never reconnects
# (not even the stock rndis+serial gadget) until the VRX reboots. So the streamer must keep
# running; if it ever exits we log why and, when /usrdata/record/uvc/reboot_on_fail exists,
# reboot the VRX so telnet comes back without a manual power cycle.
#
# Usage (run detached):  setsid sh /usrdata/record/uvc/uvc_run.sh >/dev/null 2>&1 </dev/null &
D=$(dirname "$0")
FRAMES=${1:-$D/frames}
LOG=$D/uvc_test.log

exec >>"$LOG" 2>&1
echo "==== $(cat /proc/uptime) uvc_run start"

# kernel messages -> SD card, synced every second, to diagnose hangs/crashes after a power cycle
( cat /proc/kmsg >> "$D/uvc_kmsg.log" & while true; do sync; sleep 1; done ) </dev/null >/dev/null 2>&1 &

sh "$D/uvc_gadget_on.sh"
sync
"$D/uvc_stream" -w "$FRAMES"
echo "$(cat /proc/uptime) uvc_stream exited rc=$? -> USB is now dead until reboot"
sync
if [ -f "$D/reboot_on_fail" ]; then
    echo "$(cat /proc/uptime) rebooting (reboot_on_fail)"
    sync; sleep 1; reboot
fi
