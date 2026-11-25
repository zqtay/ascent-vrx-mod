# Boot hook of the Ascent VRX USB Mod: the part AFTER the ar_ldy_gnd start line of Caddx's
# /usrdata/fpv/fpv_gnd_run.sh (see hook_pre.sh and README.md). The header above the first
# "#@ section" line is not shipped.
#@ section post
# >>> mods
unset LD_PRELOAD
[ "$USB_RUN" = both ] && [ -f $VD/uvc_start.sh ] && setsid sh $VD/uvc_start.sh </dev/null >/dev/null 2>&1 &
# <<< mods
