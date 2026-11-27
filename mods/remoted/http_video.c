/*
 * http_video.c - GET /api/video: the webcam encoder's H.264 over a WebSocket, for the web app.
 *
 * Source: the ring buffer read through ring.c (one more reader next to the webcam streamer
 * and RTSP viewers; see ring.c for how readers share it).
 *
 * Sent to the client: one binary frame per access unit, a 12-byte header then the H.264
 * (Annex B, start codes included):
 *   le32 sequence number, le16 width, le16 height, u8 keyframe (1/0), 3 bytes 0
 * The stream starts at a keyframe. A text frame "idr" from the client asks for a keyframe.
 * 503 if the encoder isn't running (no video this boot: the frame tap isn't loaded).
 * In the browser, WebCodecs' VideoDecoder decodes Annex B directly.
 */
#include "http.h"

#include <stdlib.h>
#include <string.h>

/* Called for each frame from the client. */
static int on_frame(void *ctx, int op, uint8_t *d, size_t n)
{
    if (op == WS_TEXT && n == 3 && !memcmp(d, "idr", 3)) ring_want_keyframe(ctx);
    return 0;
}

void api_video(http_req *r)
{
    struct vo_tap_ring *ring = ring_open();
    if (!ring) {
        http_error(r->fd, 503, "no video: the frame tap isn't loaded this boot (not installed, or its crash safeguard)");
        return;
    }
    uint8_t *msg = malloc(12 + RING_FRAME_MAX); /* one message: header + up to 512 KB of H.264 */
    if (!msg) http_error(r->fd, 500, "out of memory");
    ws_conn *w = msg ? ws_accept(r) : NULL;
    if (!w) {
        free(msg);
        ring_close(ring);
        return;
    }
    log_msg("http: video viewer connected");

    struct ring_reader rd;
    ring_start(ring, &rd);
    struct ring_frame f = {.data = msg + 12};
    uint32_t sent = 0;
    int alive = ws_parse(w, on_frame, ring) == 0;
    while (alive) {
        ring_heartbeat(ring);
        /* check the client every 5 ms (close, ping, "idr"); frames come every ~33 ms */
        struct pollfd pf = {r->fd, POLLIN, 0};
        if (poll(&pf, 1, 5) > 0 && ws_pump(w, on_frame, ring) < 0) break;
        while (ring_take(ring, &rd, &f)) { /* send everything new, in order */
            uint8_t hd[12] = {(uint8_t)f.seq, (uint8_t)(f.seq >> 8), (uint8_t)(f.seq >> 16), (uint8_t)(f.seq >> 24),
                              (uint8_t)f.width, (uint8_t)(f.width >> 8), (uint8_t)f.height, (uint8_t)(f.height >> 8),
                              (uint8_t)f.key, 0, 0, 0};
            memcpy(msg, hd, 12);
            if (ws_send(r->fd, WS_BINARY, msg, 12 + f.len) < 0) {
                alive = 0;
                break;
            }
            sent++;
        }
    }
    ws_finish(w);
    log_msg("http: video viewer disconnected (%u frames sent)", sent);
    free(msg);
    ring_close(ring);
}
