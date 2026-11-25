/* Shared-memory H.264 frame ring: written by vo_tap.so (in ar_ldy_gnd), read by uvc_stream (webcam),
 * the agent (RTSP, Live video) and the legacy debug tool h264dump. Readers never remove frames, so any number can read.
 * H.264 frames depend on each other, so a reader reads frames in order from a ring
 * (not just "the latest"), and resynchronises on a keyframe if it falls behind. */
#ifndef VRX_SHM_H
#define VRX_SHM_H
#include <stdint.h>

#define VRX_SHM_PATH  "/dev/shm/vrx_h264"
#define VRX_SHM_MAGIC 0x34363248u /* "H264" */
#define VRX_SLOTS     8
#define VRX_SLOT_MAX  (512 * 1024)

struct vrx_slot {
    volatile uint32_t seq;    /* frame number + 1 once complete; 0 while being written */
    volatile uint32_t len;
    volatile uint32_t key;    /* 1 = IDR (with SPS/PPS) */
    volatile uint16_t width, height;
};

struct vrx_shm {
    volatile uint32_t magic;
    volatile uint32_t written;    /* number of frames written so far */
    volatile uint64_t want_ms;    /* consumer heartbeat (CLOCK_MONOTONIC ms); producer idles if stale */
    volatile uint32_t want_idr;   /* consumer asks for a keyframe */
    volatile uint32_t width, height; /* current source size */
    volatile uint32_t pad;
    struct vrx_slot slot[VRX_SLOTS];
    uint8_t data[VRX_SLOTS][VRX_SLOT_MAX];
};
#endif
