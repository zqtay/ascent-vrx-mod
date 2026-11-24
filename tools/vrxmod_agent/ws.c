/*
 * ws.c - WebSocket (RFC 6455), server side: the handshake and the frame format.
 *
 * A WebSocket starts as an HTTP request with "Upgrade: websocket". The server proves it
 * understood by answering 101 with Sec-WebSocket-Accept = base64(SHA-1(key + fixed GUID)).
 * After that, both sides exchange frames:
 *
 *   byte 0      FIN bit (0x80) + opcode (1 text, 2 binary, 8 close, 9 ping, 10 pong)
 *   byte 1      MASK bit (0x80) + length: 0-125, or 126 (+2 bytes) or 127 (+8 bytes)
 *   [4 bytes]   masking key: present in every client-to-server frame, never server-to-client
 *   payload     (client frames: each byte XORed with the key)
 *
 * Fragmented messages aren't used by browsers for our message sizes and aren't supported.
 */
#include "http.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>

ws_conn *ws_accept(http_req *r)
{
    if (!r->ws || !r->ws_key[0]) {
        http_error(r->fd, 400, "WebSocket upgrade expected");
        return NULL;
    }
    ws_conn *w = calloc(1, sizeof(ws_conn));
    if (!w) {
        http_error(r->fd, 500, "out of memory");
        return NULL;
    }
    w->fd = r->fd;
    if (r->n > r->body_off) { /* frames that arrived together with the request */
        w->n = r->n - r->body_off;
        memcpy(w->b, r->buf + r->body_off, w->n);
    }

    char cat[128];
    snprintf(cat, sizeof(cat), "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", r->ws_key);
    uint8_t digest[20];
    sha1(cat, strlen(cat), digest);
    buf_t h = {0};
    BUF_PUTS(&h, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                 "Sec-WebSocket-Accept: ");
    base64_encode(digest, 20, &h, 0);
    BUF_PUTS(&h, "\r\n\r\n");
    int rc = send_all(r->fd, h.p, h.n, 0);
    buf_free(&h);
    if (rc < 0) {
        free(w);
        return NULL;
    }
    return w;
}

int ws_send(int fd, int op, const void *d, size_t n)
{
    uint8_t h[10];
    size_t k = 0;
    h[k++] = (uint8_t)(0x80 | op); /* FIN: always a complete message */
    if (n < 126) h[k++] = (uint8_t)n;
    else if (n < 65536) {
        h[k++] = 126;
        h[k++] = (uint8_t)(n >> 8);
        h[k++] = (uint8_t)n;
    } else {
        h[k++] = 127;
        for (int i = 7; i >= 0; i--) h[k++] = (uint8_t)((uint64_t)n >> (8 * i));
    }
    if (send_all(fd, h, k, n ? MSG_MORE : 0) < 0) return -1;
    return n ? send_all(fd, d, n, 0) : 0;
}

int ws_parse(ws_conn *w, ws_handler on, void *ctx)
{
    for (;;) { /* one complete frame per round; stop when the next is incomplete */
        if (w->n < 2) return 0;
        int op = w->b[0] & 15, masked = w->b[1] & 0x80;
        uint64_t len = w->b[1] & 127;
        size_t hl = 2; /* header length so far */
        if (len == 126) {
            if (w->n < 4) return 0;
            len = (uint64_t)w->b[2] << 8 | w->b[3];
            hl = 4;
        } else if (len == 127) {
            if (w->n < 10) return 0;
            len = 0;
            for (int i = 0; i < 8; i++) len = len << 8 | w->b[2 + i];
            hl = 10;
        }
        if (!masked || len > sizeof(w->b) - 14) return -1; /* protocol error, or too big */
        if (w->n < hl + 4 + len) return 0;                  /* rest not received yet */

        uint8_t *key = w->b + hl, *d = w->b + hl + 4;
        for (size_t i = 0; i < len; i++) d[i] ^= key[i & 3];
        if (op == WS_CLOSE) { /* answer with a close (echoing the status code), then end */
            ws_send(w->fd, WS_CLOSE, d, len >= 2 ? 2 : 0);
            w->close_sent = 1;
            return -1;
        }
        if (op == WS_PING) ws_send(w->fd, WS_PONG, d, (size_t)len);
        else if (op != WS_PONG && on(ctx, op, d, (size_t)len) < 0) return -1;

        size_t used = hl + 4 + (size_t)len; /* drop the frame from the buffer */
        memmove(w->b, w->b + used, w->n - used);
        w->n -= used;
    }
}

int ws_pump(ws_conn *w, ws_handler on, void *ctx)
{
    ssize_t k = recv(w->fd, w->b + w->n, sizeof(w->b) - w->n, 0);
    if (k <= 0) return -1; /* closed, error, or buffer full of an incomplete huge frame */
    w->n += (size_t)k;
    return ws_parse(w, on, ctx);
}

void ws_finish(ws_conn *w)
{
    /* a second close frame is a protocol error (browsers report "Close received after close") */
    if (!w->close_sent) ws_send(w->fd, WS_CLOSE, "\x03\xe8", 2); /* status 1000: normal closure */
    free(w);
}
