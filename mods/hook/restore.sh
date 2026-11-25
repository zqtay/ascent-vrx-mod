# Restore of the Ascent VRX USB Mod: inserted after the first line (#!/bin/sh) of the stock
# /usrdata/fpv/fpv_gnd_run.sh, which Restore uploads together with a stock copy
# (mods_stock_gnd_run.sh). At the next boot it removes the mod and moves the stock copy into place,
# so it runs once. See README.md. The header above the first "#@ section" line is not shipped.
#@ section restore
# >>> mods restore (runs once at the next boot): remove the USB output mod, then put the stock script back
VM=/usrdata/fpv
if [ -f $VM/mods_stock_gnd_run.sh ]; then mv -f $VM/mods_stock_gnd_run.sh $VM/fpv_gnd_run.sh && chmod 755 $VM/fpv_gnd_run.sh; fi
rm -rf $VM/mods $VM/vrxmod $VM/uvc
rm -f $VM/mods_* $VM/vrxmod_* $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig
sync
# <<< mods restore
