/*
 * http.h - internals of the network server, shared by http*.c and ws.c.
 *
 * Everything declared here runs in a connection's child process (see net.c), one request
 * per connection ("Connection: close"): read the request, answer it, exit. The API itself
 * is documented in docs/network-server.md.
 *
 *   http.c        request parsing, replies, query parameters, token check, routing
 *   http_files.c  GET/PUT/DELETE /api/file
 *   http_exec.c   POST /api/exec
 *   http_term.c   GET /api/term   (WebSocket)
 *   http_video.c  GET /api/video  (WebSocket)
 *   ws.c          WebSocket handshake and framing
 */
#ifndef VRXMOD_HTTP_H
#define VRXMOD_HTTP_H

#include "agent.h"

/* One HTTP request. The header block is read into buf; anything after it that arrived in the
 * same reads is the start of the body (or the first WebSocket frames). */
typedef struct {
    int fd;              /* the client socket */
    char method[8];      /* "GET", "PUT", ... */
    char path[128];      /* "/api/file" (without the query) */
    char query[2048];    /* "path=%2Ftmp%2Fx&token=...", still URL-encoded */
    long long clen;      /* Content-Length, -1 if absent */
    int ws;              /* 1 if "Upgrade: websocket" */
    char ws_key[64];     /* Sec-WebSocket-Key */
    char buf[8192];      /* header block, then possibly the start of the body */
    size_t n;            /* bytes in buf */
    size_t body_off;     /* where the unread body bytes in buf start */
} http_req;

/* ---- http.c ---- */

/* Serves one connection: reads the request, checks the token, calls the endpoint handler.
 * Called in the connection's child process. */
void http_handle(int fd);

/* Reads the next up to n body bytes (first those already in r->buf, then from the socket).
 * Returns the count, 0 at the end of the connection, -1 on error or timeout. */
ssize_t http_body_read(http_req *r, void *dst, size_t n);

/* URL-decoded value of query parameter name. Returns 1 if found, 0 if absent, -1 if the value
 * is longer than cap - 1 or contains a 0 byte. */
int http_query(const char *query, const char *name, char *out, size_t cap);

/* Sends all n bytes on a socket (blocking, with the socket's send timeout). flags: extra
 * send() flags such as MSG_MORE. Returns 0 or -1. Never raises SIGPIPE. */
int send_all(int fd, const void *p, size_t n, int flags);

/* Sends a status line and headers (with CORS and "Connection: close"). ctype may be NULL;
 * len < 0 means no Content-Length; extra: more header lines ("Name: value\r\n"), or NULL. */
void http_head(int fd, int code, const char *ctype, long long len, const char *extra);

/* Sends a complete reply with a body of n bytes. */
void http_reply(int fd, int code, const char *ctype, const void *body, size_t n);

/* Sends a short plain-text error reply ("msg\n"). */
void http_error(int fd, int code, const char *msg);

/* Sends an error for a failed system call: "what: strerror(err)", with 404 for ENOENT,
 * 403 for EACCES/EPERM and 500 otherwise. */
void http_error_errno(int fd, const char *what, int err);

/* ---- endpoint handlers (each sends its own reply) ---- */

void api_file_get(http_req *r);    /* http_files.c */
void api_file_put(http_req *r);    /* http_files.c */
void api_file_delete(http_req *r); /* http_files.c */
void api_exec(http_req *r);        /* http_exec.c */
void api_term(http_req *r);        /* http_term.c */
void api_video(http_req *r);       /* http_video.c */

/* ---- ws.c: WebSocket (RFC 6455), server side ---- */

enum { WS_TEXT = 1, WS_BINARY = 2, WS_CLOSE = 8, WS_PING = 9, WS_PONG = 10 }; /* opcodes */

/* Incoming frames are collected here until complete. Frames from the client may be up to
 * about 256 KB (e.g. a large paste into the terminal). */
typedef struct {
    int fd;
    size_t n;                /* bytes waiting in b */
    uint8_t b[256 * 1024 + 16];
} ws_conn;

/* Called for each complete text or binary frame (data already unmasked). Return -1 to end
 * the connection, 0 to continue. Pings, pongs and close are handled by ws.c. */
typedef int (*ws_handler)(void *ctx, int opcode, uint8_t *data, size_t n);

/* Completes the WebSocket handshake for a request with "Upgrade: websocket". Returns the
 * connection (free it with ws_finish), or NULL after sending an error reply. */
ws_conn *ws_accept(http_req *r);

/* Handles all complete frames already received (e.g. sent together with the request).
 * Returns -1 when the connection should end. */
int ws_parse(ws_conn *w, ws_handler on, void *ctx);

/* Receives what is available on the socket (call when poll says it's readable), then
 * ws_parse. Returns -1 when the connection should end. */
int ws_pump(ws_conn *w, ws_handler on, void *ctx);

/* Sends one unfragmented frame. Returns 0 or -1. */
int ws_send(int fd, int opcode, const void *data, size_t n);

/* Sends a normal close frame (1000) and frees w. */
void ws_finish(ws_conn *w);

#endif
