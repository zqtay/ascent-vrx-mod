/*
 * rtsp.c - RTSP server: the webcam encoder's H.264 for VLC, ffmpeg and other players.
 *
 *   rtsp://192.168.3.102/live.ch01   (any path works; this is the address Caddx's server used)
 *
 * This replaces Caddx's built-in RTSP server (main_rtsp in ar_ldy_gnd, which the stock firmware
 * never starts; docs/stock/rtsp-server.md). The video is the same H.264 the webcam sends (1280x720, 30 fps), read from
 * the encoder's ring buffer (ring.c), so:
 *   - nothing new runs inside ar_ldy_gnd: a bug here ends one viewer's stream, never the
 *     goggle video;
 *   - the DVR keeps recording (Caddx's server took its stream from the DVR's encoder channel);
 *   - encoding happens once for webcam, RTSP and in-app video together.
 *
 * How an RTSP session goes (RFC 2326). The client sends text requests on one TCP connection:
 *   OPTIONS   which methods we support
 *   DESCRIBE  the stream description (SDP): one H.264 video track, with its SPS/PPS
 *   SETUP     how to deliver the packets: inside this TCP connection ("interleaved") or over
 *             UDP to two client ports (RTP and RTCP); we create the session here
 *   PLAY      start sending; GET_PARAMETER/OPTIONS keep the session alive; TEARDOWN ends it
 * The session lives as long as the TCP connection: when it closes, we stop.
 *
 * The video travels as RTP (RFC 3550) with the H.264 payload format (RFC 6184): each NAL unit
 * of an access unit goes in one packet if it fits, otherwise it is split into FU-A fragments.
 * The marker bit flags the last packet of a picture. Every 5 s an RTCP sender report maps
 * RTP time to wall-clock time (players use it for timing and statistics).
 *
 * Each client connection runs in its own child process (../common/net.c).
 */
#include "../common/common.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define RTP_PT 96             /* dynamic payload type for H.264, announced in the SDP */
#define RTP_MAX_PAYLOAD 1400  /* + RTP/UDP/IP headers stays under the 1500-byte MTU */
#define SESSION_TIMEOUT 60    /* s: announced; a client silent this long while not playing is dropped */
#define SR_INTERVAL_MS 5000   /* RTCP sender report interval */
#define DESCRIBE_WAIT_MS 3000 /* how long DESCRIBE waits for a keyframe to read SPS/PPS from */

/* One request, as parsed from its header lines. */
typedef struct {
    char method[24];
    char url[256];
    char cseq[16];       /* echoed in the reply; clients match replies by it */
    char transport[256]; /* SETUP: how the client wants the packets */
    long clen;           /* Content-Length (body is skipped) */
} rtsp_req;

/* One client connection and its (single) session. */
typedef struct {
    int fd;                      /* RTSP control connection (TCP) */
    struct sockaddr_in peer;     /* the client */
    char in[16384];              /* received, not yet handled */
    size_t n;
    char base[300];              /* Content-Base: the stream URL with a trailing '/' */
    char session[17];            /* session ID (hex), set by the first SETUP */
    int64_t last_rx;             /* mono_ms of the last request (idle timeout) */

    /* delivery, from SETUP */
    int tcp;                     /* 1: RTP inside the TCP connection, 0: UDP */
    int ch_rtp, ch_rtcp;         /* TCP: interleaved channel numbers */
    int udp_rtp, udp_rtcp;       /* UDP: our sockets (-1 if not used) */
    struct sockaddr_in to_rtp, to_rtcp; /* UDP: the client's ports */

    /* streaming, from PLAY */
    int playing;
    struct vo_tap_ring *ring;
    struct ring_reader rd;
    uint8_t *frame;              /* RING_FRAME_MAX bytes: the access unit being sent */
    uint32_t ssrc;               /* random stream identifier */
    uint16_t seq;                /* RTP sequence number, +1 per packet */
    uint32_t ts_base;            /* RTP timestamp at PLAY (random start, as RFC 3550 asks) */
    int64_t t0;                  /* mono_ms at PLAY */
    uint32_t last_ts;            /* RTP timestamp of the last picture sent */
    int64_t last_frame_ms;       /* mono_ms when it was sent */
    uint32_t packets, octets;    /* sent so far (for the sender reports) */
    int64_t last_sr;
    uint32_t frames;
} rtsp_sess;

/* ---- small helpers ---- */

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

/* Send time as an RTP timestamp: 90 kHz clock (the standard rate for video) counted from
 * PLAY. For live video this is when a picture was encoded, give or take a few ms; the
 * pictures' timestamps are smoothed from it (picture_ts). */
static uint32_t rtp_now(const rtsp_sess *s)
{
    return s->ts_base + (uint32_t)((mono_ms() - s->t0) * 90);
}

/* Finds the next NAL unit in an Annex B access unit (units are separated by the start codes
 * 00 00 01 or 00 00 00 01), searching from *pos. Returns the unit (without its start code) and
 * its length, and moves *pos to the following start code; NULL when there are no more. */
static const uint8_t *next_nal(const uint8_t *d, size_t n, size_t *pos, size_t *len)
{
    size_t i = *pos;
    while (i + 3 <= n && !(d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1)) i++;
    if (i + 3 > n) return NULL;
    size_t start = i + 3, j = start;
    while (j + 3 <= n && !(d[j] == 0 && d[j + 1] == 0 && d[j + 2] == 1)) j++;
    size_t end = j + 3 <= n ? j : n;
    *pos = end;
    while (end > start && d[end - 1] == 0) end--; /* first 0 of a 4-byte start code */
    *len = end - start;
    return d + start;
}

/* ---- sending RTP and RTCP ---- */

/* Sends one RTP packet whose payload is pre (pre_n bytes, may be 0) followed by data.
 * marker: last packet of the picture. Returns 0, or -1 if the TCP connection failed. */
static int send_rtp(rtsp_sess *s, const uint8_t *pre, size_t pre_n, const uint8_t *data, size_t n, uint32_t ts, int marker)
{
    uint8_t pkt[4 + 12 + RTP_MAX_PAYLOAD];
    uint8_t *p = pkt + 4; /* room for the TCP interleaving prefix */
    p[0] = 0x80;          /* RTP version 2, no padding/extension/CSRC */
    p[1] = (uint8_t)((marker ? 0x80 : 0) | RTP_PT);
    p[2] = (uint8_t)(s->seq >> 8);
    p[3] = (uint8_t)s->seq;
    put32(p + 4, ts);
    put32(p + 8, s->ssrc);
    memcpy(p + 12, pre, pre_n);
    memcpy(p + 12 + pre_n, data, n);
    size_t len = 12 + pre_n + n;
    s->seq++;
    s->packets++;
    s->octets += (uint32_t)(pre_n + n);
    if (s->tcp) { /* "$", channel, 16-bit length, packet */
        pkt[0] = '$';
        pkt[1] = (uint8_t)s->ch_rtp;
        pkt[2] = (uint8_t)(len >> 8);
        pkt[3] = (uint8_t)len;
        return send_all(s->fd, pkt, len + 4, 0);
    }
    /* UDP: a lost or refused packet is just lost (the TCP connection tells us if the client left) */
    sendto(s->udp_rtp, p, len, MSG_NOSIGNAL, (struct sockaddr *)&s->to_rtp, sizeof(s->to_rtp));
    return 0;
}

/* Sends one NAL unit: in one packet if it fits, else as FU-A fragments (RFC 6184 5.8): each
 * fragment starts with an FU indicator (the unit's NRI bits, type 28) and an FU header (start
 * and end flags, the unit's type); the unit's own first byte is not repeated. */
static int send_nal(rtsp_sess *s, const uint8_t *nal, size_t len, uint32_t ts, int last_of_picture)
{
    if (len <= RTP_MAX_PAYLOAD) return send_rtp(s, NULL, 0, nal, len, ts, last_of_picture);
    uint8_t fu[2];
    fu[0] = (uint8_t)((nal[0] & 0xE0) | 28);
    for (size_t off = 1; off < len;) {
        size_t chunk = len - off < RTP_MAX_PAYLOAD - 2 ? len - off : RTP_MAX_PAYLOAD - 2;
        int first = off == 1, end = off + chunk == len;
        fu[1] = (uint8_t)((first ? 0x80 : 0) | (end ? 0x40 : 0) | (nal[0] & 0x1F));
        if (send_rtp(s, fu, 2, nal + off, chunk, ts, last_of_picture && end) < 0) return -1;
        off += chunk;
    }
    return 0;
}

/* The picture timestamp: a smoothed 90 kHz media clock.
 *
 * The ring carries no capture time, so the time a picture is sent stands in for it. Used raw,
 * it jitters by a few ms, and two pictures picked up in the same 5 ms pass would get the same
 * timestamp, which upsets players and recorders. So each picture advances the clock by one
 * frame (30 fps) plus 1/8 of how far the send time is ahead: steady spacing, and over time it
 * follows the real rate (about 29.4 fps). The step is never less than one frame: the encoder
 * makes at most 30 fps, and recorders that store time in 1/30 s units (ffmpeg's mp4 for this
 * stream) would otherwise round two pictures to the same time. After a pause (e.g. no signal)
 * the clock jumps to the send time. The sender reports (send_sr) read the same clock, so
 * players map it to wall-clock time consistently. */
#define FRAME_TICKS 3000 /* one frame at 30 fps, in 90 kHz ticks (33.3 ms) */
static uint32_t picture_ts(rtsp_sess *s)
{
    uint32_t sent = rtp_now(s);
    if (!s->frames) return sent;
    int32_t err = (int32_t)(sent - (s->last_ts + FRAME_TICKS)); /* > 0: later than expected */
    if (err > 10 * FRAME_TICKS) return sent;                       /* a pause: restart the clock */
    int32_t step = FRAME_TICKS + err / 8;
    if (step < FRAME_TICKS) step = FRAME_TICKS;
    if (step > 2 * FRAME_TICKS) step = 2 * FRAME_TICKS;
    return s->last_ts + (uint32_t)step;
}

/* The media clock now (for sender reports): the last picture's timestamp plus the time since. */
static uint32_t media_now(const rtsp_sess *s)
{
    return s->frames ? s->last_ts + (uint32_t)((mono_ms() - s->last_frame_ms) * 90) : rtp_now(s);
}

/* Sends one access unit (picture): every NAL unit, all with the same timestamp. */
static int send_frame(rtsp_sess *s, const struct ring_frame *f)
{
    uint32_t ts = picture_ts(s);
    s->last_ts = ts;
    s->last_frame_ms = mono_ms();
    size_t pos = 0, len, npos, nlen;
    const uint8_t *nal = next_nal(f->data, f->len, &pos, &len);
    while (nal) {
        npos = pos;
        const uint8_t *next = next_nal(f->data, f->len, &npos, &nlen); /* to know which is last */
        if (len && send_nal(s, nal, len, ts, next == NULL) < 0) return -1;
        nal = next;
        pos = npos;
        len = nlen;
    }
    s->frames++;
    return 0;
}

/* Sends an RTCP sender report: our wall-clock time (NTP format) and the matching RTP time,
 * plus how much we sent. */
static void send_sr(rtsp_sess *s)
{
    struct timeval tv;
    gettimeofday(&tv, NULL);
    uint8_t p[4 + 28];
    uint8_t *r = p + 4;
    r[0] = 0x80; /* version 2, no report blocks */
    r[1] = 200;  /* SR */
    r[2] = 0;
    r[3] = 6; /* length in 32-bit words minus one */
    put32(r + 4, s->ssrc);
    put32(r + 8, (uint32_t)tv.tv_sec + 2208988800u);          /* NTP seconds since 1900 */
    put32(r + 12, (uint32_t)((double)tv.tv_usec * 4294.967296)); /* NTP fraction */
    put32(r + 16, media_now(s)); /* the same clock as the pictures' timestamps */
    put32(r + 20, s->packets);
    put32(r + 24, s->octets);
    if (s->tcp) {
        p[0] = '$';
        p[1] = (uint8_t)s->ch_rtcp;
        p[2] = 0;
        p[3] = 28;
        send_all(s->fd, p, sizeof(p), 0);
    } else
        sendto(s->udp_rtcp, r, 28, MSG_NOSIGNAL, (struct sockaddr *)&s->to_rtcp, sizeof(s->to_rtcp));
    s->last_sr = mono_ms();
}

/* ---- replies ---- */

static const char *reason(int code)
{
    switch (code) {
    case 200: return "OK";
    case 400: return "Bad Request";
    case 454: return "Session Not Found";
    case 455: return "Method Not Valid in This State";
    case 461: return "Unsupported Transport";
    case 501: return "Not Implemented";
    case 503: return "Service Unavailable";
    default: return "Internal Server Error";
    }
}

/* Sends a reply. extra: more header lines ("Name: value\r\n") or NULL; body: or NULL. */
static void reply(rtsp_sess *s, const rtsp_req *q, int code, const char *extra, const char *body)
{
    buf_t b = {0};
    buf_printf(&b, "RTSP/1.0 %d %s\r\nCSeq: %s\r\nServer: mods_rtspd/%s\r\n", code, reason(code), q->cseq, MODS_VERSION);
    if (s->session[0]) buf_printf(&b, "Session: %s;timeout=%d\r\n", s->session, SESSION_TIMEOUT);
    if (extra) buf_put(&b, extra, strlen(extra));
    if (body) {
        buf_printf(&b, "Content-Length: %zu\r\n\r\n", strlen(body));
        buf_put(&b, body, strlen(body));
    } else
        BUF_PUTS(&b, "\r\n");
    send_all(s->fd, b.p, b.n, 0);
    buf_free(&b);
}

/* ---- the methods ---- */

/* Builds the a=fmtp parameters from a keyframe's SPS and PPS: profile-level-id (3 bytes of the
 * SPS, in hex) and sprop-parameter-sets (both in base64). Players need these to set up the
 * decoder before the first picture. */
static void parameter_sets(const struct ring_frame *f, buf_t *out)
{
    const uint8_t *sps = NULL, *pps = NULL;
    size_t sps_n = 0, pps_n = 0, pos = 0, len;
    const uint8_t *nal;
    while ((nal = next_nal(f->data, f->len, &pos, &len)))
        if (len && (nal[0] & 0x1F) == 7) sps = nal, sps_n = len;
        else if (len && (nal[0] & 0x1F) == 8) pps = nal, pps_n = len;
    if (!sps || !pps || sps_n < 4) return;
    buf_printf(out, ";profile-level-id=%02X%02X%02X;sprop-parameter-sets=", sps[1], sps[2], sps[3]);
    base64_encode(sps, sps_n, out, 0);
    BUF_PUTS(out, ",");
    base64_encode(pps, pps_n, out, 0);
}

static void on_describe(rtsp_sess *s, const rtsp_req *q)
{
    if (!s->ring) s->ring = ring_open();
    if (!s->ring) {
        log_msg("rtsp: no video: the frame tap isn't loaded this boot (not installed, or its crash safeguard)");
        reply(s, q, 503, NULL, NULL);
        return;
    }
    /* wait for a keyframe to read the SPS/PPS from (the encoder starts on our heartbeat) */
    struct ring_reader rd;
    struct ring_frame f = {.data = s->frame};
    buf_t fmtp = {0};
    ring_start(s->ring, &rd);
    for (int64_t end = mono_ms() + DESCRIBE_WAIT_MS; mono_ms() < end;) {
        ring_heartbeat(s->ring);
        if (ring_take(s->ring, &rd, &f) && f.key) {
            parameter_sets(&f, &fmtp);
            break;
        }
        usleep(10000);
    }
    /* without them (no signal yet) players take the SPS/PPS from the stream's first keyframe */

    struct sockaddr_in me;
    socklen_t ml = sizeof(me);
    getsockname(s->fd, (struct sockaddr *)&me, &ml);
    buf_t sdp = {0};
    buf_printf(&sdp, "v=0\r\no=- %u 1 IN IP4 %s\r\ns=VRX\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\n", s->ssrc, inet_ntoa(me.sin_addr));
    BUF_PUTS(&sdp, "a=control:*\r\na=range:npt=0-\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n");
    buf_printf(&sdp, "a=fmtp:96 packetization-mode=1%s\r\n", fmtp.p ? fmtp.p : "");
    BUF_PUTS(&sdp, "a=control:track0\r\n");
    char extra[400];
    snprintf(extra, sizeof(extra), "Content-Type: application/sdp\r\nContent-Base: %s\r\n", s->base);
    reply(s, q, 200, extra, sdp.p);
    buf_free(&fmtp);
    buf_free(&sdp);
}

/* Opens a UDP socket on a free port. Returns the socket (port in *port) or -1. */
static int open_udp(int *port)
{
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    socklen_t al = sizeof(a);
    if (fd < 0 || bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0 || getsockname(fd, (struct sockaddr *)&a, &al) < 0) {
        if (fd >= 0) close(fd);
        return -1;
    }
    *port = ntohs(a.sin_port);
    return fd;
}

static void close_udp(rtsp_sess *s)
{
    if (s->udp_rtp >= 0) close(s->udp_rtp);
    if (s->udp_rtcp >= 0) close(s->udp_rtcp);
    s->udp_rtp = s->udp_rtcp = -1;
}

static void on_setup(rtsp_sess *s, const rtsp_req *q)
{
    const char *t = q->transport;
    char extra[256];
    close_udp(s); /* a repeated SETUP replaces the previous choice */
    if (strstr(t, "RTP/AVP/TCP")) { /* packets inside this TCP connection */
        int a = 0, b = 1;
        const char *il = strstr(t, "interleaved=");
        if (il && sscanf(il + 12, "%d-%d", &a, &b) < 1) a = 0, b = 1;
        s->tcp = 1;
        s->ch_rtp = a & 0xFF;
        s->ch_rtcp = b & 0xFF;
        snprintf(extra, sizeof(extra), "Transport: RTP/AVP/TCP;unicast;interleaved=%d-%d;ssrc=%08X\r\n", s->ch_rtp, s->ch_rtcp, s->ssrc);
    } else { /* UDP to the client's ports */
        const char *cp = strstr(t, "client_port=");
        int a = 0, b = 0, sa = 0, sb = 0;
        if (strstr(t, "multicast") || !cp || sscanf(cp + 12, "%d-%d", &a, &b) < 1 || a <= 0) {
            reply(s, q, 461, NULL, NULL);
            return;
        }
        if (b <= 0) b = a + 1;
        s->udp_rtp = open_udp(&sa);
        s->udp_rtcp = open_udp(&sb);
        if (s->udp_rtp < 0 || s->udp_rtcp < 0) {
            close_udp(s);
            reply(s, q, 500, NULL, NULL);
            return;
        }
        s->tcp = 0;
        s->to_rtp = s->to_rtcp = s->peer;
        s->to_rtp.sin_port = htons((uint16_t)a);
        s->to_rtcp.sin_port = htons((uint16_t)b);
        snprintf(extra, sizeof(extra), "Transport: RTP/AVP;unicast;client_port=%d-%d;server_port=%d-%d;ssrc=%08X\r\n", a, b, sa, sb, s->ssrc);
    }
    if (!s->session[0]) {
        unsigned char r[8];
        random_bytes(r, sizeof(r));
        for (int i = 0; i < 8; i++) snprintf(s->session + 2 * i, 3, "%02X", r[i]);
    }
    reply(s, q, 200, extra, NULL);
}

static void on_play(rtsp_sess *s, const rtsp_req *q)
{
    if (!s->session[0]) {
        reply(s, q, 455, NULL, NULL); /* PLAY before SETUP */
        return;
    }
    if (!s->ring) s->ring = ring_open();
    if (!s->ring) {
        reply(s, q, 503, NULL, NULL);
        return;
    }
    int starting = !s->playing;
    if (starting) {
        ring_start(s->ring, &s->rd);
        s->t0 = mono_ms();
        s->playing = 1;
        log_msg("rtsp: %s playing over %s", inet_ntoa(s->peer.sin_addr), s->tcp ? "TCP" : "UDP");
    }
    char extra[400];
    snprintf(extra, sizeof(extra), "Range: npt=0.000-\r\nRTP-Info: url=%strack0;seq=%u;rtptime=%u\r\n", s->base, s->seq, media_now(s));
    reply(s, q, 200, extra, NULL);
    /* a sender report before the first picture: players can then place it in time right away
       (ffmpeg otherwise gives the first picture no timestamp) */
    if (starting) send_sr(s);
}

/* Handles one request. Returns -1 when the session should end (TEARDOWN). */
static int dispatch(rtsp_sess *s, const rtsp_req *q)
{
    const char *m = q->method;
    s->last_rx = mono_ms();
    if (!s->base[0] || !strcmp(m, "DESCRIBE")) { /* the stream URL, with a trailing '/' */
        size_t n = strlen(q->url);
        snprintf(s->base, sizeof(s->base), "%s%s", q->url, n && q->url[n - 1] == '/' ? "" : "/");
    }
    if (!strcmp(m, "OPTIONS"))
        reply(s, q, 200, "Public: OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN, GET_PARAMETER, SET_PARAMETER\r\n", NULL);
    else if (!strcmp(m, "DESCRIBE")) on_describe(s, q);
    else if (!strcmp(m, "SETUP")) on_setup(s, q);
    else if (!strcmp(m, "PLAY")) on_play(s, q);
    else if (!strcmp(m, "PAUSE")) {
        s->playing = 0;
        reply(s, q, 200, NULL, NULL);
    } else if (!strcmp(m, "TEARDOWN")) {
        reply(s, q, 200, NULL, NULL);
        return -1;
    } else if (!strcmp(m, "GET_PARAMETER") || !strcmp(m, "SET_PARAMETER"))
        reply(s, q, 200, NULL, NULL); /* keep-alive */
    else
        reply(s, q, 501, NULL, NULL);
    return 0;
}

/* ---- receiving ---- */

/* Parses a request's header block (0-terminated). Returns 0 or -1 if malformed. */
static int parse_request(char *head, rtsp_req *q)
{
    memset(q, 0, sizeof(*q));
    char *line = strtok(head, "\r\n");
    if (!line || sscanf(line, "%23s %255s", q->method, q->url) != 2) return -1;
    while ((line = strtok(NULL, "\r\n"))) {
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = 0;
        char *v = colon + 1;
        while (*v == ' ' || *v == '\t') v++;
        if (!strcasecmp(line, "CSeq")) snprintf(q->cseq, sizeof(q->cseq), "%s", v);
        else if (!strcasecmp(line, "Transport")) snprintf(q->transport, sizeof(q->transport), "%s", v);
        else if (!strcasecmp(line, "Content-Length")) q->clen = atol(v);
    }
    return 0;
}

/* Receives from the control connection and handles every complete message. Besides requests,
 * a TCP-interleaved client also sends its RTCP reports here ('$' blocks), which we skip.
 * Returns -1 when the session should end (closed, error, TEARDOWN). */
static int receive(rtsp_sess *s)
{
    ssize_t k = recv(s->fd, s->in + s->n, sizeof(s->in) - s->n, 0);
    if (k <= 0) return -1;
    s->n += (size_t)k;
    for (;;) {
        size_t used;
        int end = 0;
        if (s->n && s->in[0] == '$') { /* interleaved binary block: '$', channel, 16-bit length */
            if (s->n < 4) break;
            used = 4 + ((size_t)(uint8_t)s->in[2] << 8 | (uint8_t)s->in[3]);
            if (s->n < used) break;
        } else {
            char *hend = memmem(s->in, s->n, "\r\n\r\n", 4);
            if (!hend) {
                if (s->n == sizeof(s->in)) return -1; /* a request larger than 16 KB: give up */
                break;
            }
            size_t hl = (size_t)(hend - s->in) + 4;
            char head[sizeof(s->in) + 1];
            memcpy(head, s->in, hl);
            head[hl] = 0;
            rtsp_req q;
            if (parse_request(head, &q) < 0) return -1;
            used = hl + (q.clen > 0 ? (size_t)q.clen : 0);
            if (s->n < used) break; /* body not complete yet */
            end = dispatch(s, &q) < 0;
        }
        memmove(s->in, s->in + used, s->n - used);
        s->n -= used;
        if (end) return -1;
        if (!s->n) break;
    }
    return 0;
}

/* ---- the connection ---- */

void rtsp_handle(int fd)
{
    rtsp_sess *s = calloc(1, sizeof(rtsp_sess));
    if (!s) return;
    s->fd = fd;
    s->udp_rtp = s->udp_rtcp = -1;
    socklen_t pl = sizeof(s->peer);
    getpeername(fd, (struct sockaddr *)&s->peer, &pl);
    s->frame = malloc(RING_FRAME_MAX);
    random_bytes(&s->ssrc, sizeof(s->ssrc));
    random_bytes(&s->seq, sizeof(s->seq));
    random_bytes(&s->ts_base, sizeof(s->ts_base));
    s->last_rx = mono_ms();
    char who[INET_ADDRSTRLEN];
    snprintf(who, sizeof(who), "%s", inet_ntoa(s->peer.sin_addr));
    log_msg("rtsp: client %s connected", who);

    struct ring_frame f = {.data = s->frame};
    while (s->frame) {
        /* while playing, wake every 5 ms to pick up new frames (~every 33 ms); else just wait
           for the next request */
        struct pollfd pf[2] = {{fd, POLLIN, 0}, {s->udp_rtcp, POLLIN, 0}};
        int np = s->udp_rtcp >= 0 ? 2 : 1;
        if (poll(pf, (nfds_t)np, s->playing ? 5 : 1000) > 0) {
            if (pf[0].revents && receive(s) < 0) break;
            if (np == 2 && (pf[1].revents & POLLIN)) { /* the client's RTCP reports: read and drop */
                char junk[1500];
                while (recv(s->udp_rtcp, junk, sizeof(junk), MSG_DONTWAIT) > 0) {}
            }
        }
        if (s->playing) {
            ring_heartbeat(s->ring);
            int failed = 0;
            while (!failed && ring_take(s->ring, &s->rd, &f)) failed = send_frame(s, &f) < 0;
            if (failed) break;
            if (mono_ms() - s->last_sr >= SR_INTERVAL_MS) send_sr(s);
        } else if (mono_ms() - s->last_rx > SESSION_TIMEOUT * 1000)
            break; /* connected but idle */
    }
    log_msg("rtsp: client %s disconnected (%u frames, %u packets sent)", who, s->frames, s->packets);
    close_udp(s);
    ring_close(s->ring);
    free(s->frame);
    free(s);
}
