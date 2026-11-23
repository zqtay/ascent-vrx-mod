#!/bin/sh
function boot_8030()
{
        cd /usrdata/fpv/boot_ar8030
        ./sdio_cfg.sh
        sleep 0.1
        ./sd_cd_pulldown.sh
        sleep 1
        #./boot_ar8030_sdio.sh &
        ./loop_boot_ar8030_sdio.sh $RF_BOARD
}
board_type=$1
board_ver=$2
RF_BOARD=$3
HW_VER=$4

rm -rf /usrdata/fpv/daemon_log/*

cd /usrdata/fpv
boot_8030 $RF_BOARD
#sleep 2
cd /usrdata/fpv
./daemon_sdio -i 1 &


# --- added: DHCP server on usb0 so a phone gets 192.168.3.2x; delete the binary to disable ---
[ -x /usrdata/fpv/vrx_dhcpd ] && /usrdata/fpv/vrx_dhcpd usb0 </dev/null >/tmp/dhcpd.log 2>&1 &
# --- added: start built-in RTSP server (rtsp://192.168.3.102/live.ch01); delete the .so to disable ---
PRE=""
[ -f /usrdata/fpv/librtsp_start.so ] && PRE="/usrdata/fpv/librtsp_start.so"
# --- added: JPEG frames for the USB webcam (uvc_stream); delete the .so to disable ---
[ -f /usrdata/fpv/libvrx_jpeg.so ] && PRE="$PRE /usrdata/fpv/libvrx_jpeg.so"
[ -n "$PRE" ] && export LD_PRELOAD="$PRE"
nice -n -2 ./ar_ldy_gnd --board_type $board_type --board_ver $board_ver --rf_board $RF_BOARD &
unset LD_PRELOAD
sleep 1.5

#./usb_sw.sh  a
#sleep 0.3
#./start_8030.sh
#sleep 1

#nice -n -4 ./daemon &
#sleep 1

./ar_fpv_mp_service --board_type $board_type --hwver $HW_VER &
./gui_run.sh $board_type $board_ver $RF_BOARD &

