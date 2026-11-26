/* Shared-memory H.264 frame ring: written by vo_tap.so (in ar_ldy_gnd), read by uvc_stream (webcam),
 * rtspd (RTSP), remoted (Live video) and the legacy debug tool h264dump. Readers never remove frames, so any number can read.
 * H.264 frames depend on each other, so a reader reads frames in order from a ring
 * (not just "the latest"), and resynchronises on a keyframe if it falls behind. */
#ifndef VO_TAP_RING_H
#define VO_TAP_RING_H
#include <stdint.h>

#define VO_TAP_RING_PATH  "/tmp/mods/vo_tap_h264"
#define VO_TAP_RING_MAGIC 0x34363248u /* "H264" */
#define VO_TAP_SLOTS     8
#define VO_TAP_SLOT_MAX  (512 * 1024)

struct vo_tap_slot {
    volatile uint32_t seq;    /* frame number + 1 once complete; 0 while being written */
    volatile uint32_t len;
    volatile uint32_t key;    /* 1 = IDR (with SPS/PPS) */
    volatile uint16_t width, height;
};

struct vo_tap_ring {
    volatile uint32_t magic;
    volatile uint32_t written;    /* number of frames written so far */
    volatile uint64_t want_ms;    /* consumer heartbeat (CLOCK_MONOTONIC ms); producer idles if stale */
    volatile uint32_t want_idr;   /* consumer asks for a keyframe */
    volatile uint32_t width, height; /* current source size */
    volatile uint32_t pad;
    struct vo_tap_slot slot[VO_TAP_SLOTS];
    uint8_t data[VO_TAP_SLOTS][VO_TAP_SLOT_MAX];
};
#endif
