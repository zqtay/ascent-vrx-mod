/*
 * http_video.c - GET /api/video: the webcam encoder's H.264 over a WebSocket.
 *
 * Source: the ring buffer /dev/shm/vrx_h264 (layout in tools/uvc/vrx_shm.h). The H.264
 * library preloaded into ar_ldy_gnd (vrxmod_h264.so, tools/uvc/vrx_jpeg.c) encodes the
 * display picture on encoder channel 12 and writes each access unit into one of 8 slots:
 *
 *   shm->written       frames written so far; frame number f is in slot f % 8
 *   slot.seq           f + 1 once the slot holds frame f completely, 0 while being written
 *   shm->want_ms       heartbeat from readers; the producer only encodes while it's fresh
 *   shm->want_idr      a reader asks for a keyframe
 *
 * Readers never consume or modify frames, so the webcam streamer and any number of viewers
 * can read at the same time. A reader copies a slot, then checks slot.seq again: if it
 * changed, the producer overwrote the slot meanwhile and the copy is discarded.
 *
 * Sent to the client: one binary frame per access unit, a 12-byte header then the H.264
 * (Annex B, start codes included):
 *   le32 sequence number, le16 width, le16 height, u8 keyframe (1/0), 3 bytes 0
 * The stream starts at a keyframe. A text frame "idr" from the client asks for a keyframe.
 * 503 if the encoder isn't running (USB modes without the webcam: the library isn't loaded).
 */
#include "http.h"

#include <fcntl.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../uvc/vrx_shm.h"

/* Maps the ring buffer. NULL if it doesn't exist (yet) or isn't initialised. */
static struct vrx_shm *map_ring(void)
{
    struct vrx_shm *shm = MAP_FAILED;
    int f = open(cfg.shm, O_RDWR | O_CLOEXEC);
    struct stat st;
    /* check the size first: touching a mapping beyond the end of the file would crash us */
    if (f >= 0 && fstat(f, &st) == 0 && st.st_size >= (off_t)sizeof(struct vrx_shm))
        shm = mmap(NULL, sizeof(struct vrx_shm), PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    if (f >= 0) close(f);
    if (shm == MAP_FAILED) return NULL;
    if (shm->magic != VRX_SHM_MAGIC) {
        munmap(shm, sizeof(struct vrx_shm));
        return NULL;
    }
    return shm;
}

/* Called for each frame from the client. */
static int on_frame(void *ctx, int op, uint8_t *d, size_t n)
{
    struct vrx_shm *shm = ctx;
    if (op == WS_TEXT && n == 3 && !memcmp(d, "idr", 3)) shm->want_idr = 1;
    return 0;
}

/* Position of one viewer in the ring. */
struct reader {
    uint32_t next; /* frame number to send next */
    int need_key;  /* skip frames until a keyframe (at the start and after falling behind) */
};

/* Copies the next frame in order into out (12-byte header + data). Returns its total
 * length, or 0 if no new frame is ready. */
static size_t take_frame(struct vrx_shm *shm, struct reader *rd, uint8_t *out)
{
    for (;;) {
        uint32_t written = shm->written;
        if (written == rd->next) return 0;
        if (written - rd->next >= VRX_SLOTS - 1) { /* fell behind: jump ahead, resync on a keyframe */
            rd->next = written - 1;
            rd->need_key = 1;
            shm->want_idr = 1;
        }
        struct vrx_slot *s = &shm->slot[rd->next % VRX_SLOTS];
        uint32_t want = rd->next + 1;
        if (s->seq != want) { /* slot being rewritten: frame lost */
            rd->next++;
            continue;
        }
        __sync_synchronize(); /* read the slot fields only after seeing seq */
        uint32_t len = s->len, key = s->key, w = s->width, h = s->height;
        if (len > VRX_SLOT_MAX || (rd->need_key && !key)) {
            rd->next++;
            continue;
        }
        memcpy(out + 12, shm->data[rd->next % VRX_SLOTS], len);
        __sync_synchronize();
        if (s->seq != want) { /* overwritten while we copied: discard */
            rd->next++;
            continue;
        }
        rd->next++;
        rd->need_key = 0;
        uint8_t hd[12] = {(uint8_t)want, (uint8_t)(want >> 8), (uint8_t)(want >> 16), (uint8_t)(want >> 24),
                          (uint8_t)w, (uint8_t)(w >> 8), (uint8_t)h, (uint8_t)(h >> 8), (uint8_t)(key ? 1 : 0), 0, 0, 0};
        memcpy(out, hd, 12);
        return 12 + len;
    }
}

void api_video(http_req *r)
{
    struct vrx_shm *shm = map_ring();
    if (!shm) {
        http_error(r->fd, 503, "no video: the webcam encoder runs only in the USB modes with the webcam");
        return;
    }
    uint8_t *frame = malloc(12 + VRX_SLOT_MAX); /* one frame at a time: header + up to 512 KB */
    if (!frame) http_error(r->fd, 500, "out of memory");
    ws_conn *w = frame ? ws_accept(r) : NULL;
    if (!w) {
        free(frame);
        munmap(shm, sizeof(struct vrx_shm));
        return;
    }
    log_msg("http: video viewer connected");

    struct reader rd = {shm->written, 1};
    shm->want_idr = 1; /* start with a keyframe soon instead of waiting up to a second */
    uint32_t sent = 0;
    int alive = ws_parse(w, on_frame, shm) == 0;
    while (alive) {
        shm->want_ms = (uint64_t)mono_ms(); /* heartbeat: keeps the encoder running */
        /* check the client every 5 ms (close, ping, "idr"); frames come every ~33 ms */
        struct pollfd pf = {r->fd, POLLIN, 0};
        if (poll(&pf, 1, 5) > 0 && ws_pump(w, on_frame, shm) < 0) break;
        size_t n;
        while ((n = take_frame(shm, &rd, frame)) > 0) { /* send everything new, in order */
            if (ws_send(r->fd, WS_BINARY, frame, n) < 0) {
                alive = 0;
                break;
            }
            sent++;
        }
    }
    ws_finish(w);
    log_msg("http: video viewer disconnected (%u frames sent)", sent);
    free(frame);
    munmap(shm, sizeof(struct vrx_shm));
}
