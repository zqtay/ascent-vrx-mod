#!/bin/sh
# Cleanly restart the UVC setup (e.g. after replacing uvc_stream with uvc_stream.new).
# The UVC video node must not be closed/re-opened while the gadget stays bound (Artosyn's
# f_uvc then never reconnects USB), so: stop supervisor -> stock gadget -> swap -> start fresh.
# Run detached:  setsid sh /tmp/uvc/uvc_restart.sh >/dev/null 2>&1 </dev/null &
D=$(dirname "$0")
for p in $(ps -o pid,args | grep -E "uvc_run.sh|cat /proc/kmsg|while true; do sync" | grep -v grep | awk '{print $1}'); do
    kill "$p" 2>/dev/null
done
sleep 1
sh "$D/uvc_gadget_off.sh" >> /tmp/uvc_restart.log 2>&1
[ -f "$D/uvc_stream.new" ] && mv "$D/uvc_stream.new" "$D/uvc_stream"
sleep 1
setsid sh "$D/uvc_run.sh" "${1:-$D/frames}" >/dev/null 2>&1 </dev/null &
