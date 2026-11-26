/*
 * ring.c - reading the frame tap's H.264 ring buffer (/tmp/mods/vo_tap_h264).
 *
 * The producer is the H.264 library preloaded into ar_ldy_gnd (vo_tap.so, source
 * mods/vo_tap/vo_tap.c). It encodes the display picture on hardware encoder channel 12 and
 * writes each access unit (one picture) into one of 8 slots. Layout: mods/vo_tap/vo_tap_ring.h.
 *
 *   ring->written     frames written so far; frame number f goes into slot f % 8
 *   slot.seq          f + 1 once the slot holds frame f completely, 0 while being written
 *   ring->want_ms     heartbeat from readers (CLOCK_MONOTONIC ms): the producer only
 *                     encodes while it is fresh, so nothing is encoded while nobody watches
 *   ring->want_idr    a reader asks for a keyframe; every reader gets it
 *
 * There is one producer and any number of readers: the webcam streamer (uvc_stream), and in
 * remoted each video (WebSocket) viewer, in rtspd each RTSP viewer. Readers never remove or modify frames,
 * and the producer never waits for them. A slow reader falls behind on its own and skips
 * ahead to the next keyframe; nobody else notices.
 *
 * Reading without locks: copy the slot, then check slot.seq again. If it changed, the
 * producer reused the slot meanwhile and the copy is discarded. The memory barriers make
 * sure the slot's fields are read after seq, and seq is checked after the copy.
 */
#include "common.h"

#include <fcntl.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

struct vo_tap_ring *ring_open(void)
{
    struct vo_tap_ring *ring = MAP_FAILED;
    int f = open(cfg.shm, O_RDWR | O_CLOEXEC);
    struct stat st;
    /* check the size first: touching a mapping beyond the end of the file would crash us */
    if (f >= 0 && fstat(f, &st) == 0 && st.st_size >= (off_t)sizeof(struct vo_tap_ring))
        ring = mmap(NULL, sizeof(struct vo_tap_ring), PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    if (f >= 0) close(f);
    if (ring == MAP_FAILED) return NULL;
    if (ring->magic != VO_TAP_RING_MAGIC) {
        munmap(ring, sizeof(struct vo_tap_ring));
        return NULL;
    }
    return ring;
}

void ring_close(struct vo_tap_ring *ring)
{
    if (ring) munmap(ring, sizeof(struct vo_tap_ring));
}

void ring_start(struct vo_tap_ring *ring, struct ring_reader *rd)
{
    rd->next = ring->written;
    rd->need_key = 1;
    ring->want_idr = 1; /* start soon instead of waiting up to a second for the next one */
}

void ring_heartbeat(struct vo_tap_ring *ring)
{
    ring->want_ms = (uint64_t)mono_ms();
}

void ring_want_keyframe(struct vo_tap_ring *ring)
{
    ring->want_idr = 1;
}

int ring_take(struct vo_tap_ring *ring, struct ring_reader *rd, struct ring_frame *f)
{
    for (;;) {
        uint32_t written = ring->written;
        if (written == rd->next) return 0; /* nothing new */
        if (written - rd->next >= VO_TAP_SLOTS - 1) { /* fell behind: jump ahead, resync on a keyframe */
            rd->next = written - 1;
            rd->need_key = 1;
            ring->want_idr = 1;
        }
        struct vo_tap_slot *s = &ring->slot[rd->next % VO_TAP_SLOTS];
        uint32_t want = rd->next + 1;
        if (s->seq != want) { /* slot already being rewritten: this frame is lost */
            rd->next++;
            continue;
        }
        __sync_synchronize(); /* read the slot's fields only after seeing seq */
        uint32_t len = s->len, key = s->key;
        uint16_t w = s->width, h = s->height;
        if (len > RING_FRAME_MAX || (rd->need_key && !key)) {
            rd->next++;
            continue;
        }
        memcpy(f->data, ring->data[rd->next % VO_TAP_SLOTS], len);
        __sync_synchronize(); /* check seq only after the copy */
        if (s->seq != want) { /* overwritten while we copied: discard */
            rd->next++;
            continue;
        }
        rd->next++;
        rd->need_key = 0;
        f->seq = want;
        f->width = w;
        f->height = h;
        f->key = key ? 1 : 0;
        f->len = len;
        return 1;
    }
}
