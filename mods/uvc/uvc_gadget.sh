#!/bin/sh
# Add a UVC webcam function to the VRX USB gadget, keeping RNDIS (f1) and serial (f2): H.264
# (frame-based) 1280x720, frame intervals for 60 and 30 fps (default 30; the frame tap delivers ~30).
# H.264 is the only format: the VRX has no usable JPEG encoder for MJPEG.
# Runtime only: a reboot restores the stock gadget.
# Run by uvc_start.sh (/usrdata/fpv/mods/uvc_gadget.sh), detached, as the USB link drops while re-binding.
G=/sys/kernel/config/usb_gadget/g1
U=$G/functions/uvc.usb0
UDC_NAME=$(ls /sys/class/udc | head -1)

[ -f /tmp/mods/gadget_class.orig ] || echo "$(cat $G/bDeviceClass) $(cat $G/bDeviceSubClass) $(cat $G/bDeviceProtocol)" > /tmp/mods/gadget_class.orig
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

    # frame-based H.264 (live video); Artosyn configfs layout as in /etc/usb_gadget_configfs.sh
    # (default guidFormat of framebased/h264 is H.264)
    H=$U/streaming/framebased/h264/1
    mkdir -p $H
    printf '166666\n333333\n' > $H/dwFrameInterval
    echo 1280 > $H/wWidth
    echo 720 > $H/wHeight
    echo $((1280*720*80)) > $H/dwMinBitRate
    echo $((1280*720*160)) > $H/dwMaxBitRate
    echo 333333 > $H/dwDefaultFrameInterval

    # the streaming header lists the formats: H.264 only (format index 1)
    mkdir $U/streaming/header/h
    ln -s $U/streaming/framebased/h264 $U/streaming/header/h/h264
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
    set -- $(cat /tmp/mods/gadget_class.orig)
    echo $1 > $G/bDeviceClass; echo $2 > $G/bDeviceSubClass; echo $3 > $G/bDeviceProtocol
    echo "$UDC_NAME" > $G/UDC
fi
sleep 1
ifconfig usb0 192.168.3.102 netmask 255.255.255.0 up
echo "UDC=$(cat $G/UDC) functions: $(ls $G/configs/b.1 | grep '^f' | tr '\n' ' ')"
ls -la /dev/video* 2>&1
