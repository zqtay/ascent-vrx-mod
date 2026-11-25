#!/bin/sh
# Production start of the USB webcam (UVC), called in the background from fpv_gnd_run.sh after
# ar_ldy_gnd has been started. Reads the USB output setting from the SD card:
#   /usrdata/record/usb_mode.txt : both (default) | uvc | rtsp | off
# The webcam runs for "both" and "uvc". Network (RNDIS) + serial always stay available.
#
# Failure policy: if uvc_stream ever exits, log it and do nothing else. The goggles are
# unaffected; USB stays down until the next power cycle (Artosyn f_uvc quirk). If USB ever
# misbehaves, write "rtsp" into usb_mode.txt with a card reader and power-cycle.
D=$(dirname "$0")
LOG=/tmp/uvc.log
exec >>"$LOG" 2>&1

MODE=both
if [ -f /usrdata/record/usb_mode.txt ]; then
    m=$(grep -v '^#' /usrdata/record/usb_mode.txt | tr -cd 'a-zA-Z\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1)
    [ -n "$m" ] && MODE=$m
fi
echo "==== $(cat /proc/uptime) uvc_start: usb_mode=$MODE"
case "$MODE" in
    both|uvc) ;;
    *) echo "webcam disabled by usb_mode"; exit 0 ;;
esac

# wait (max 60 s) for the webcam producer inside ar_ldy_gnd (libvrx_jpeg.so creates the ring)
i=0
while [ ! -e /dev/shm/vrx_h264 ] && [ $i -lt 60 ]; do sleep 1; i=$((i + 1)); done
[ -e /dev/shm/vrx_h264 ] || echo "warning: producer ring not found, starting anyway"

sh "$D/uvc_gadget_on.sh"
"$D/uvc_stream"
echo "$(cat /proc/uptime) uvc_stream exited rc=$? - USB stays down until the next power cycle"
