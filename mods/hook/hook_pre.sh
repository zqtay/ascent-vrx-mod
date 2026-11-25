# Boot hook of the Ascent VRX USB Mod: the part BEFORE the ar_ldy_gnd start line of Caddx's
# /usrdata/fpv/fpv_gnd_run.sh. Not a file on the VRX: at Patch time the web app takes the stock
# fpv_gnd_run.sh from the user's firmware image and inserts this text inline, followed by the stock
# ar_ldy_gnd line and hook_post.sh (webapp/src/core/recipes.ts, patchedGndRun). See README.md.
#
# Everything above the first "#@ section" line (this header) is not shipped; the "#@ section"
# lines themselves aren't either. Sections are tested on their own by webapp/test/core.test.ts,
# and their order is fixed: head, dir, log, install, crash, programs, mode, preload.
#@ section head
# >>> mods: USB output mod (webcam / network video / DHCP). Remove with the Ascent VRX USB Mod app's Restore.
VM=/usrdata/fpv
#@ section dir
VD=$VM/mods  # the mod's files
mkdir -p $VD
VM_MOVED=
# the folder of older versions was vrxmod: move its files over (they replace older copies), once
if [ -d $VM/vrxmod ]; then
    for f in $VM/vrxmod/*; do [ -f "$f" ] && mv -f "$f" $VD/; done
    rmdir $VM/vrxmod 2>/dev/null && VM_MOVED=" vrxmod/"
fi
# before the folder, an install kept its files directly in $VM: move them in, once
for n in agent dhcpd h264.so uvc_stream uvc_gadget.sh uvc_start.sh usb_mode.txt uvc_fault.txt events.log; do
    [ -f $VM/vrxmod_$n ] && mv -f $VM/vrxmod_$n $VD/$n && VM_MOVED="$VM_MOVED $n"
done
rm -f $VM/vrxmod_rtsp.so  # Caddx's RTSP launcher of older installs: the agent serves RTSP now
#@ section log
VL=/tmp/mods
mkdir -p $VL
VE=$VD/events.log  # internal flash: one line per boot + installs, crashes and safeguard changes
if [ -f $VE ] && [ $(wc -c <$VE) -gt 16384 ]; then tail -n 100 $VE >$VE.tmp && mv -f $VE.tmp $VE; fi
VM_BOOT=$(sed -n 's/^boot \([0-9][0-9]*\) .*/\1/p' $VE 2>/dev/null | tail -n 1)
VM_BOOT=$((${VM_BOOT:-0} + 1))
mods_log() { echo "[$(cut -d' ' -f1 /proc/uptime 2>/dev/null)] $*" >>$VL/boot.log; }
mods_log "boot $VM_BOOT: mods boot hook"
[ -n "$VM_MOVED" ] && mods_log "moved an older install into $VD:$VM_MOVED" && echo "boot $VM_BOOT: moved an older install into $VD" >>$VE
#@ section install
rm -f $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig; rm -rf $VM/uvc  # old manual install
# install files uploaded by the app, but only if the upload finished: the manifest is written last
mods_staged_ok() {
    grep -qx end $VM/mods_staged.lst 2>/dev/null || return 1
    while read VM_N VM_S; do
        [ "$VM_N" = end ] && return 0
        [ -f "$VM/mods_new_$VM_N" ] || return 1
        VM_Z=$(wc -c < "$VM/mods_new_$VM_N")
        [ $VM_Z -eq "$VM_S" ] 2>/dev/null || return 1
    done < $VM/mods_staged.lst
    return 1
}
VM_X=; [ -f $VM/mods_staged.lst ] && VM_X=1; for f in $VM/mods_new_*; do [ -f "$f" ] && VM_X=1; done
if mods_staged_ok; then
    for f in $VM/mods_new_*; do [ -f "$f" ] && mv -f "$f" "$VD/${f#$VM/mods_new_}"; done
    rm -f $VD/uvc_fault.txt $VD/vo_tap_fault.txt  # new files: the webcam and the frame tap get another chance
    sync
    mods_log "installed the uploaded files; safeguards reset"
    echo "boot $VM_BOOT: installed the uploaded files; safeguards reset" >>$VE
elif [ -n "$VM_X" ]; then
    mods_log "discarded an incomplete upload; the installed files are kept"
    echo "boot $VM_BOOT: discarded an incomplete upload" >>$VE
fi
rm -f $VM/mods_new_* $VM/mods_staged.lst  # installed, or an incomplete upload
# the frame tap was called h264.so until 2026-11-25: keep the newer vo_tap.so, else rename the old one
if [ -f $VD/h264.so ]; then if [ -f $VD/vo_tap.so ]; then rm -f $VD/h264.so; else mv -f $VD/h264.so $VD/vo_tap.so; fi; fi
rm -f $VM/vrxmod_new_* $VM/vrxmod_staged.lst  # uploads under the names of older versions
rm -f $VD/vo_tap_fault.tmp  # half of a frame-tap flag (power lost while writing it)
# settings from the app (USB mode, webcam re-enable): uploaded next to the folder, moved in now
# (vrxmod_set_*: the name used by older versions of the app; mods_set_* comes second, so it wins)
for f in $VM/vrxmod_set_* $VM/mods_set_*; do [ -f "$f" ] || continue; VM_N=${f#$VM/vrxmod_set_}; VM_N=${VM_N#$VM/mods_set_}; mv -f "$f" "$VD/$VM_N" && mods_log "new setting: $VM_N"; done
for f in $VD/agent $VD/dhcpd $VD/uvc_stream $VD/crashd; do if [ -f $f ] && [ ! -x $f ]; then chmod 755 $f; fi; done
#@ section crash
# crashes: the kernel streams every crash dump to the mod's crash collector crashd, which writes a report for the
# mod's programs (and the frame-tap flag for ar_ldy_gnd with vo_tap.so) and the stock core file for all others.
# Both settings live in RAM: "core" and 0 again at every power-on, so without the mod nothing changes.
VK=/proc/sys/kernel
if [ -x $VD/crashd ]; then echo 4 >$VK/core_pipe_limit && echo "|$VD/crashd %p %s %c" >$VK/core_pattern && mods_log "crash dumps go to crashd"; fi
#@ section programs
[ -x $VD/agent ] && setsid $VD/agent </dev/null >>$VL/agent.log 2>&1 &
[ -x $VD/dhcpd ] && $VD/dhcpd usb0 </dev/null >>$VL/dhcpd.log 2>&1 &
#@ section mode
USB_MODE=both
if [ -f $VD/usb_mode.txt ]; then
    m=$(grep -v '^#' $VD/usb_mode.txt | tr -cd 'a-zA-Z\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1)
    [ -n "$m" ] && USB_MODE=$m
fi
[ "$USB_MODE" = uvc ] && USB_MODE=both  # "webcam only" of older versions: the network video costs nothing until watched
# webcam crash safeguard: uvc_start.sh writes "disabled" when the streamer exits (USB is then down until
# a power-cycle). Skip the webcam until the app re-enables it (writes "cleared") or a patch is installed.
VM_FAULT=none
if [ -f $VD/uvc_fault.txt ]; then
    if [ "$(head -n 1 $VD/uvc_fault.txt)" = disabled ]; then VM_FAULT=disabled
    else rm -f $VD/uvc_fault.txt; mods_log "webcam re-enabled by the app"; echo "boot $VM_BOOT: webcam re-enabled by the app" >>$VE; fi
fi
USB_RUN=$USB_MODE
if [ $VM_FAULT = disabled ]; then
    [ "$USB_MODE" = both ] && USB_RUN=rtsp
    mods_log "webcam skipped: disabled by the crash safeguard (uvc_fault.txt)"
fi
# frame-tap crash safeguard: crashd writes "disabled" when ar_ldy_gnd crashes with vo_tap.so loaded (the goggle
# video is then gone until a power-cycle). Run as off (no preload: ar_ldy_gnd as stock) until the app re-enables it.
VM_TAP=none
if [ -f $VD/vo_tap_fault.txt ]; then
    if [ "$(head -n 1 $VD/vo_tap_fault.txt)" = disabled ]; then VM_TAP=disabled
    else rm -f $VD/vo_tap_fault.txt; mods_log "frame tap re-enabled by the app"; echo "boot $VM_BOOT: frame tap re-enabled by the app" >>$VE; fi
fi
if [ $VM_TAP = disabled ]; then
    USB_RUN=off
    mods_log "video skipped: frame tap disabled by the crash safeguard (vo_tap_fault.txt)"
fi
#@ section preload
# the frame tap with its video encoder (webcam, RTSP and Live video read it): idle until someone watches
PRE=""
case "$USB_RUN" in both|rtsp) [ -f $VD/vo_tap.so ] && PRE="$VD/vo_tap.so" ;; esac
printf 'boot=%s\nusb_mode=%s\nusb_mode_run=%s\nuvc_fault=%s\ntap_fault=%s\npreload=%s\n' "$VM_BOOT" "$USB_MODE" "$USB_RUN" "$VM_FAULT" "$VM_TAP" "$PRE" >$VL/state
echo "boot $VM_BOOT mode=$USB_MODE run=$USB_RUN webcam_fault=$VM_FAULT tap_fault=$VM_TAP" >>$VE
mods_log "usb_mode=$USB_MODE running=$USB_RUN LD_PRELOAD=$PRE"
if [ -n "$PRE" ]; then export LD_PRELOAD="$PRE"; fi
# <<< mods
