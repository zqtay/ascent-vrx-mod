# Boot hook of the Ascent VRX Mod: the part BEFORE the ar_ldy_gnd start line of Caddx's
# /usrdata/fpv/fpv_gnd_run.sh. Not a file on the VRX: at Patch time the web app takes the stock
# fpv_gnd_run.sh from the user's firmware image and inserts this text inline, followed by the stock
# ar_ldy_gnd line and hook_post.sh (webapp/src/core/recipes.ts, patchedGndRun). See README.md.
#
# Everything above the first "#@ section" line (this header) is not shipped; the "#@ section"
# lines themselves aren't either. Sections are tested on their own by webapp/test/core.test.ts,
# and their order is fixed: head, dir, log, install, crash, programs, video, preload.
#@ section head
# >>> mods: Ascent VRX Mod (video over USB, fan control, status). Remove with the Ascent VRX Mod app's Restore.
VM=/usrdata/fpv
#@ section dir
VD=$VM/mods  # the mod's files
mkdir -p $VD
#@ section log
VL=/tmp/mods
mkdir -p $VL
VE=$VD/events.log  # internal flash: one line per boot + installs, crashes and safeguard changes
if [ -f $VE ] && [ $(wc -c <$VE) -gt 16384 ]; then tail -n 100 $VE >$VE.tmp && mv -f $VE.tmp $VE; fi
VM_BOOT=$(sed -n 's/^boot \([0-9][0-9]*\) .*/\1/p' $VE 2>/dev/null | tail -n 1)
VM_BOOT=$((${VM_BOOT:-0} + 1))
mods_log() { echo "[$(cut -d' ' -f1 /proc/uptime 2>/dev/null)] $*" >>$VL/boot.log; }
mods_log "boot $VM_BOOT: mods boot hook"
#@ section install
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
    # the manifest lists every part the app installs: a known program file not in it was unticked in the app
    # (agent: the program that statusd, rtspd and remoted replaced). Settings, logs and crash reports stay.
    for VM_N in agent statusd rtspd remoted vo_tap.so dhcpd crashd fan_ctl.sh uvc_stream uvc_gadget.sh uvc_start.sh; do
        if [ -f $VD/$VM_N ] && ! grep -q "^$VM_N " $VM/mods_staged.lst; then rm -f $VD/$VM_N && mods_log "removed $VM_N (not in this install)"; fi
    done
    rm -f $VD/uvc_fault.txt $VD/vo_tap_fault.txt  # new files: the webcam and the frame tap get another chance
    sync
    mods_log "installed the uploaded files; safeguards reset"
    echo "boot $VM_BOOT: installed the uploaded files; safeguards reset" >>$VE
elif [ -n "$VM_X" ]; then
    mods_log "discarded an incomplete upload; the installed files are kept"
    echo "boot $VM_BOOT: discarded an incomplete upload" >>$VE
fi
rm -f $VM/mods_new_* $VM/mods_staged.lst  # installed, or an incomplete upload
# half-written files (power lost while crashd, uvc_start.sh or the event log trim was writing): the
# complete file is only ever renamed into place, so these are never needed
rm -f $VD/*.tmp $VD/crash/*.tmp
# settings from the app (fan, safeguard re-enable): uploaded next to the folder, moved in now
for f in $VM/mods_set_*; do [ -f "$f" ] || continue; VM_N=${f#$VM/mods_set_}; mv -f "$f" "$VD/$VM_N" && mods_log "new setting: $VM_N"; done
# the USB mode setting of earlier versions: what runs now follows from the installed parts alone
if [ -f $VD/usb_mode.txt ]; then rm -f $VD/usb_mode.txt; mods_log "removed usb_mode.txt: no USB mode any more, the installed parts decide what runs"; fi
for f in $VD/statusd $VD/rtspd $VD/remoted $VD/dhcpd $VD/uvc_stream $VD/crashd; do if [ -f $f ] && [ ! -x $f ]; then chmod 755 $f; fi; done
#@ section crash
# crashes: the kernel streams every crash dump to the mod's crash collector crashd, which writes a report for the
# mod's programs (and the frame-tap flag for ar_ldy_gnd with vo_tap.so) and the stock core file for all others.
# Both settings live in RAM: "core" and 0 again at every power-on, so without the mod nothing changes.
VK=/proc/sys/kernel
if [ -x $VD/crashd ]; then echo 4 >$VK/core_pipe_limit && echo "|$VD/crashd %p %s %c" >$VK/core_pattern && mods_log "crash dumps go to crashd"; fi
#@ section programs
# the daemons: status over serial (statusd), RTSP (rtspd), the Video and Terminal tabs and remote access (remoted)
[ -x $VD/statusd ] && setsid $VD/statusd </dev/null >>$VL/statusd.log 2>&1 &
[ -x $VD/rtspd ] && setsid $VD/rtspd </dev/null >>$VL/rtspd.log 2>&1 &
[ -x $VD/remoted ] && setsid $VD/remoted </dev/null >>$VL/remoted.log 2>&1 &
[ -x $VD/dhcpd ] && $VD/dhcpd usb0 </dev/null >>$VL/dhcpd.log 2>&1 &
# fan speed from the chip temperature along fan_curve.txt (set in the app), always;
# no fan_curve.txt: the controller is off and the fan stays at the stock 100 %
[ -f $VD/fan_ctl.sh ] && [ -f $VD/fan_curve.txt ] && setsid sh $VD/fan_ctl.sh </dev/null >/dev/null 2>&1 &
#@ section video
# what runs follows from the installed parts (the app's Patch chooses them) and the two crash safeguards.
# webcam crash safeguard: uvc_start.sh writes "disabled" when the streamer exits (USB is then down until
# a power-cycle). Skip the webcam until the app re-enables it (writes "cleared") or a patch is installed.
VM_FAULT=none
if [ -f $VD/uvc_fault.txt ]; then
    if [ "$(head -n 1 $VD/uvc_fault.txt)" = disabled ]; then VM_FAULT=disabled
    else rm -f $VD/uvc_fault.txt; mods_log "webcam re-enabled by the app"; echo "boot $VM_BOOT: webcam re-enabled by the app" >>$VE; fi
fi
# frame-tap crash safeguard: crashd writes "disabled" when ar_ldy_gnd crashes with vo_tap.so loaded (the goggle
# video is then gone until a power-cycle). No video (no preload: ar_ldy_gnd as stock) until the app re-enables it.
VM_TAP=none
if [ -f $VD/vo_tap_fault.txt ]; then
    if [ "$(head -n 1 $VD/vo_tap_fault.txt)" = disabled ]; then VM_TAP=disabled
    else rm -f $VD/vo_tap_fault.txt; mods_log "frame tap re-enabled by the app"; echo "boot $VM_BOOT: frame tap re-enabled by the app" >>$VE; fi
fi
# video: the frame tap in the video app, the source of the webcam, RTSP and the Video tab
VIDEO=off
if [ -f $VD/vo_tap.so ]; then
    if [ $VM_TAP = disabled ]; then mods_log "video skipped: frame tap disabled by the crash safeguard (vo_tap_fault.txt)"
    # only with crashd: its crash safeguard (vo_tap_fault.txt) is written by crashd, and without it a crash of
    # the video app with the frame tap loaded would stop the goggle video again at every boot
    elif [ ! -x $VD/crashd ]; then mods_log "video skipped: the frame tap needs the crash collector (crashd), which isn't installed"
    else VIDEO=on; fi
fi
WEBCAM=off
if [ $VIDEO = on ] && [ -f $VD/uvc_start.sh ]; then
    if [ $VM_FAULT = disabled ]; then mods_log "webcam skipped: disabled by the crash safeguard (uvc_fault.txt)"
    else WEBCAM=on; fi
fi
# the frame tap only if something reads its video: the webcam, rtspd (RTSP) or remoted (the Video tab)
if [ $VIDEO = on ] && [ $WEBCAM = off ] && [ ! -f $VD/rtspd ] && [ ! -f $VD/remoted ]; then
    VIDEO=off
    mods_log "video skipped: nothing installed shows it (no webcam, RTSP or Video tab)"
fi
#@ section preload
# the frame tap with its video encoder (the webcam, RTSP and the Video tab read it): idle until someone watches
PRE=""
[ $VIDEO = on ] && PRE="$VD/vo_tap.so"
printf 'boot=%s\nvideo=%s\nwebcam=%s\nuvc_fault=%s\ntap_fault=%s\npreload=%s\n' "$VM_BOOT" "$VIDEO" "$WEBCAM" "$VM_FAULT" "$VM_TAP" "$PRE" >$VL/state
echo "boot $VM_BOOT video=$VIDEO webcam=$WEBCAM webcam_fault=$VM_FAULT tap_fault=$VM_TAP" >>$VE
mods_log "video=$VIDEO webcam=$WEBCAM LD_PRELOAD=$PRE"
if [ -n "$PRE" ]; then export LD_PRELOAD="$PRE"; fi
# <<< mods
