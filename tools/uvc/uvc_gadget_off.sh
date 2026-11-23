#!/bin/sh
# Remove the UVC function from the VRX USB gadget again (back to stock rndis + serial).
# Run detached:  setsid sh uvc_gadget_off.sh >/tmp/uvc_off.log 2>&1 &
G=/sys/kernel/config/usb_gadget/g1
UDC_NAME=$(ls /sys/class/udc | head -1)
killall uvc_stream 2>/dev/null
sleep 1
echo "" > $G/UDC
rm -f $G/configs/b.1/f1 $G/configs/b.1/f2 $G/configs/b.1/f3
if [ -f /tmp/gadget_class.orig ]; then
    set -- $(cat /tmp/gadget_class.orig)
    echo $1 > $G/bDeviceClass; echo $2 > $G/bDeviceSubClass; echo $3 > $G/bDeviceProtocol
fi
ln -s $G/functions/rndis.usb0 $G/configs/b.1/f1
ln -s $G/functions/acm.usb0 $G/configs/b.1/f2
echo "$UDC_NAME" > $G/UDC
sleep 1
ifconfig usb0 192.168.3.102 netmask 255.255.255.0 up
echo "UDC=$(cat $G/UDC) functions: $(ls $G/configs/b.1 | grep '^f' | tr '\n' ' ')"
