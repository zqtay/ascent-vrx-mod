/*
 * http.c - the HTTP layer of the network server: reading a request, sending replies, query
 * parameters, the token check, and routing to the endpoint handlers.
 *
 * Deliberately minimal: one request per connection, "Connection: close", no chunked
 * encoding, no keep-alive. That is all the web app and tools/vrx_http.py need, and it keeps
 * the parser small. Requests come only from the USB network link (net.c).
 *
 * CORS: the web app is a file:// page, so the browser treats every request as cross-origin.
 * Every reply allows any origin ("Access-Control-Allow-Origin: *"), and OPTIONS answers the
 * browser's preflight, including Chrome's private-network check. That is safe only because
 * every real endpoint needs the token, which web pages can't know.
 */
#include "http.h"

#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

/* ---- sending ---- */

int send_all(int fd, const void *p, size_t n, int flags)
{
    const char *c = p;
    while (n) {
        ssize_t w = send(fd, c, n, MSG_NOSIGNAL | flags);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return -1; /* error, or the send timeout (SO_SNDTIMEO) expired */
        c += w;
        n -= (size_t)w;
    }
    return 0;
}

static const char *reason(int code)
{
    switch (code) {
    case 200: return "OK";
    case 204: return "No Content";
    case 400: return "Bad Request";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 413: return "Payload Too Large";
    case 503: return "Service Unavailable";
    default: return "Internal Server Error";
    }
}

void http_head(int fd, int code, const char *ctype, long long len, const char *extra)
{
    buf_t h = {0};
    buf_printf(&h, "HTTP/1.1 %d %s\r\nAccess-Control-Allow-Origin: *\r\n", code, reason(code));
    /* the exec reply's result headers must be readable by the web page */
    BUF_PUTS(&h, "Access-Control-Expose-Headers: X-Exit-Code, X-Signal, X-Timed-Out, X-Truncated\r\n");
    BUF_PUTS(&h, "Cache-Control: no-store\r\nConnection: close\r\n");
    if (ctype) buf_printf(&h, "Content-Type: %s\r\n", ctype);
    if (len >= 0) buf_printf(&h, "Content-Length: %lld\r\n", len);
    if (extra) buf_put(&h, extra, strlen(extra));
    BUF_PUTS(&h, "\r\n");
    send_all(fd, h.p, h.n, len > 0 ? MSG_MORE : 0); /* MSG_MORE: same TCP packet as the body */
    buf_free(&h);
}

void http_reply(int fd, int code, const char *ctype, const void *body, size_t n)
{
    http_head(fd, code, ctype, (long long)n, NULL);
    if (n) send_all(fd, body, n, 0);
}

void http_error(int fd, int code, const char *msg)
{
    char t[512];
    int n = snprintf(t, sizeof(t), "%s\n", msg);
    http_reply(fd, code, "text/plain; charset=utf-8", t, (size_t)n < sizeof(t) ? (size_t)n : sizeof(t) - 1);
}

void http_error_errno(int fd, const char *what, int err)
{
    char t[400];
    snprintf(t, sizeof(t), "%s: %s", what, strerror(err));
    http_error(fd, err == ENOENT ? 404 : err == EACCES || err == EPERM ? 403 : 500, t);
}

/* ---- reading ---- */

static int hex_value(int c)
{
    return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

int http_query(const char *q, const char *name, char *out, size_t cap)
{
    size_t nl = strlen(name);
    for (const char *p = q; p && *p;) { /* "a=1&b=2": one "name=value" pair per round */
        const char *amp = strchr(p, '&'), *end = amp ? amp : p + strlen(p);
        if ((size_t)(end - p) > nl && !strncmp(p, name, nl) && p[nl] == '=') {
            size_t o = 0;
            for (const char *s = p + nl + 1; s < end; s++) {
                int c = (unsigned char)*s;
                if (c == '%' && end - s >= 3 && hex_value(s[1]) >= 0 && hex_value(s[2]) >= 0) {
                    c = hex_value(s[1]) * 16 + hex_value(s[2]); /* "%2F" -> '/' */
                    s += 2;
                }
                /* '+' stays '+': the clients encode spaces as %20 (encodeURIComponent) */
                if (!c || o + 1 >= cap) return -1;
                out[o++] = (char)c;
            }
            out[o] = 0;
            return 1;
        }
        p = amp ? amp + 1 : NULL;
    }
    return 0;
}

/* Reads and parses the request line and headers. Returns 0, or -1 if the request is
 * malformed, its headers exceed 8 KB, or the client is too slow (30 s receive timeout). */
static int read_request(http_req *r)
{
    char *end;
    for (;;) { /* read until the blank line that ends the headers */
        if (r->n >= sizeof(r->buf) - 1) return -1;
        ssize_t k = recv(r->fd, r->buf + r->n, sizeof(r->buf) - 1 - r->n, 0);
        if (k <= 0) return -1;
        r->n += (size_t)k;
        r->buf[r->n] = 0;
        if ((end = strstr(r->buf, "\r\n\r\n"))) break;
    }
    r->body_off = (size_t)(end - r->buf) + 4;

    /* request line: "GET /api/file?path=... HTTP/1.1" */
    char *nl = strstr(r->buf, "\r\n"), target[2300];
    *nl = 0;
    if (sscanf(r->buf, "%7s %2299s", r->method, target) != 2) return -1;
    char *q = strchr(target, '?');
    if (q) {
        *q++ = 0;
        snprintf(r->query, sizeof(r->query), "%s", q);
    }
    if (strlen(target) >= sizeof(r->path)) return -1;
    strcpy(r->path, target);

    /* headers: only the few we use */
    r->clen = -1;
    for (char *h = nl + 2; h < r->buf + r->body_off - 2;) {
        char *eol = strstr(h, "\r\n");
        if (!eol) break;
        *eol = 0;
        char *colon = strchr(h, ':');
        if (colon) {
            *colon = 0;
            char *v = colon + 1;
            while (*v == ' ' || *v == '\t') v++;
            if (!strcasecmp(h, "content-length")) r->clen = atoll(v);
            else if (!strcasecmp(h, "upgrade") && strcasestr(v, "websocket")) r->ws = 1;
            else if (!strcasecmp(h, "sec-websocket-key")) snprintf(r->ws_key, sizeof(r->ws_key), "%s", v);
        }
        h = eol + 2;
    }
    return 0;
}

ssize_t http_body_read(http_req *r, void *dst, size_t n)
{
    if (r->n > r->body_off) { /* body bytes that came in with the headers */
        size_t k = r->n - r->body_off < n ? r->n - r->body_off : n;
        memcpy(dst, r->buf + r->body_off, k);
        r->body_off += k;
        return (ssize_t)k;
    }
    ssize_t k;
    do k = recv(r->fd, dst, n, 0);
    while (k < 0 && errno == EINTR);
    return k;
}

/* Is ?token= present and equal to http_token? Compared in constant time, so the reply time
 * reveals nothing about how many leading characters were right. */
static int token_ok(const http_req *r)
{
    char t[64];
    if (http_query(r->query, "token", t, sizeof(t)) != 1 || strlen(t) != 32) return 0;
    unsigned diff = 0;
    for (int i = 0; i < 32; i++) diff |= (unsigned)(t[i] ^ http_token[i]);
    return diff == 0;
}

/* ---- serving one connection ---- */

/* Socket settings for a client connection. */
static void tune_socket(int fd)
{
    /* a client that stops reading or sending for 30 s is dropped (blocking calls return) */
    struct timeval tv = {30, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    /* notice an unplugged client within ~35 s even when nothing is being sent (terminal) */
    int one = 1, idle = 20, intvl = 5, cnt = 3;
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
    /* send small writes at once: keystroke echo in the terminal */
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
}

void http_handle(int fd)
{
    tune_socket(fd);
    http_req *r = calloc(1, sizeof(http_req)); /* ~10 KB: on the heap */
    if (!r) return;
    r->fd = fd;
    if (read_request(r) < 0) {
        http_error(fd, 400, "bad request");
        free(r);
        return;
    }
    const char *m = r->method, *p = r->path;

    /* no token needed: the browser's preflight, and a "is the server there?" check */
    if (!strcmp(m, "OPTIONS"))
        http_head(fd, 204, NULL, 0,
                  "Access-Control-Allow-Methods: GET, PUT, POST, DELETE, OPTIONS\r\n"
                  "Access-Control-Allow-Headers: Content-Type\r\n"
                  "Access-Control-Allow-Private-Network: true\r\n"
                  "Access-Control-Max-Age: 600\r\n");
    else if (!strcmp(p, "/api/hello")) {
        static const char j[] = "{\"name\":\"vrxmod_agent\",\"version\":\"" AGENT_VERSION "\"}\n";
        http_reply(fd, 200, "application/json", j, sizeof(j) - 1);
    }

    /* everything else needs the token */
    else if (!token_ok(r)) {
        log_msg("http: refused %s %s (missing or wrong token)", m, p);
        http_error(fd, 403, "missing or wrong token");
    } else if (!strcmp(p, "/api/status") || !strcmp(p, "/api/dump")) {
        buf_t b = {0};
        reply_build(p + 5, &b); /* "status" or "dump" */
        http_reply(fd, 200, "application/octet-stream", b.p ? b.p : "", b.n);
        buf_free(&b);
    } else if (!strcmp(p, "/api/file")) {
        if (!strcmp(m, "GET")) api_file_get(r);
        else if (!strcmp(m, "PUT")) api_file_put(r);
        else if (!strcmp(m, "DELETE")) api_file_delete(r);
        else http_error(fd, 405, "GET, PUT or DELETE");
    } else if (!strcmp(p, "/api/exec")) {
        if (!strcmp(m, "POST")) api_exec(r);
        else http_error(fd, 405, "POST");
    } else if (!strcmp(p, "/api/term")) api_term(r);
    else if (!strcmp(p, "/api/video")) api_video(r);
    else http_error(fd, 404, "unknown endpoint");
    free(r);
}
