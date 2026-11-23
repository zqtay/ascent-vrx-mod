#!/bin/sh
# Add a UVC webcam function (MJPEG 1280x720 @ 60/30 fps) to the VRX USB gadget, keeping
# RNDIS (f1) and serial (f2). Runtime only: a reboot restores the stock gadget.
# Run detached (the USB link drops while re-binding):  setsid sh uvc_gadget_on.sh >/tmp/uvc_on.log 2>&1 &
G=/sys/kernel/config/usb_gadget/g1
U=$G/functions/uvc.usb0
UDC_NAME=$(ls /sys/class/udc | head -1)

[ -f /tmp/gadget_class.orig ] || echo "$(cat $G/bDeviceClass) $(cat $G/bDeviceSubClass) $(cat $G/bDeviceProtocol)" > /tmp/gadget_class.orig
sleep 1
echo "" > $G/UDC
rm -f $G/configs/b.1/f1 $G/configs/b.1/f2 $G/configs/b.1/f3

if [ ! -d $U ]; then
    mkdir $U
    echo 2048 > $U/streaming_maxpacket
    echo "UVC Camera" > $U/control_interface_name
    echo "Video Streaming" > $U/streaming_interface_name

    mkdir $U/control/header/h
    ln -s $U/control/header/h $U/control/class/fs/h
    ln -s $U/control/header/h $U/control/class/ss/h

    F=$U/streaming/mjpeg/m/1
    mkdir -p $F
    printf '166666\n333333\n' > $F/dwFrameInterval
    echo 1280 > $F/wWidth
    echo 720 > $F/wHeight
    echo $((1280*720*80)) > $F/dwMinBitRate
    echo $((1280*720*160)) > $F/dwMaxBitRate
    echo $((1280*720*2)) > $F/dwMaxVideoFrameBufferSize
    echo 333333 > $F/dwDefaultFrameInterval

    # frame-based H.264 (live video), same frame/intervals; Artosyn configfs layout as in
    # /etc/usb_gadget_configfs.sh (default guidFormat of framebased/h264 is H.264)
    H=$U/streaming/framebased/h264/1
    mkdir -p $H
    printf '166666\n333333\n' > $H/dwFrameInterval
    echo 1280 > $H/wWidth
    echo 720 > $H/wHeight
    echo $((1280*720*80)) > $H/dwMinBitRate
    echo $((1280*720*160)) > $H/dwMaxBitRate
    echo 333333 > $H/dwDefaultFrameInterval

    # header link order = format index: 1 = H.264, 2 = MJPEG (test pattern).
    # MJPEG is only offered if the flag file 'offer_mjpeg' exists next to this script:
    # apps (e.g. Windows Camera) prefer MJPEG when offered and would show the test pattern.
    mkdir $U/streaming/header/h
    ln -s $U/streaming/framebased/h264 $U/streaming/header/h/h264
    [ -f "$(dirname "$0")/offer_mjpeg" ] && ln -s $U/streaming/mjpeg/m $U/streaming/header/h/m
    ln -s $U/streaming/header/h $U/streaming/class/fs/h
    ln -s $U/streaming/header/h $U/streaming/class/hs/h
    ln -s $U/streaming/header/h $U/streaming/class/ss/h
fi

# composite device with IAD (required for UVC next to other functions)
echo 0xEF > $G/bDeviceClass
echo 0x02 > $G/bDeviceSubClass
echo 0x01 > $G/bDeviceProtocol

ln -s $G/functions/rndis.usb0 $G/configs/b.1/f1
ln -s $G/functions/acm.usb0 $G/configs/b.1/f2
ln -s $U $G/configs/b.1/f3

if ! echo "$UDC_NAME" > $G/UDC; then
    echo "bind with UVC failed, restoring rndis+acm"
    echo "" > $G/UDC
    rm -f $G/configs/b.1/f3
    set -- $(cat /tmp/gadget_class.orig)
    echo $1 > $G/bDeviceClass; echo $2 > $G/bDeviceSubClass; echo $3 > $G/bDeviceProtocol
    echo "$UDC_NAME" > $G/UDC
fi
sleep 1
ifconfig usb0 192.168.3.102 netmask 255.255.255.0 up
echo "UDC=$(cat $G/UDC) functions: $(ls $G/configs/b.1 | grep '^f' | tr '\n' ' ')"
ls -la /dev/video* 2>&1
