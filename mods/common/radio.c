/*
 * radio.c - the radio link's state for the status, from Caddx's radio daemon.
 *
 * daemon_sdio (started by the stock fpv_gnd_run.sh) owns the AR8030 radio and answers requests
 * on TCP port 50000; ar_ldy_gnd is its main client. For each status this file opens a connection
 * to 127.0.0.1:50000, sends only read requests, and closes it again:
 *   list radios -> select the first -> status, MCS/throughput, transmit power, and link quality
 *   while the link is up.
 * Only requests already tested on the VRX, each with its known input length: requests with wrong
 * or short inputs have crashed the radio's firmware on other products (docs/stock/radio.md).
 *
 * The whole read has one deadline (RADIO_BUDGET_MS): a slow or missing daemon costs the status at
 * most that, and the status then says radio_link=unavailable.
 *
 * Frame (both ways): 0xAA | payload length u32 LE | request u32 BE | message u32 BE |
 *                    status i32 BE | XOR check byte | payload | 0xBB
 * Field offsets: docs/stock/radio.md, "Reading the status" (same as tools/device/vrx_radio.py).
 */
#include "common.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define RADIO_BUDGET_MS 300

#define BB_GET_STATUS   0x01000000u /* in: u16 user bitmap 0x3fff */
#define BB_GET_MCS      0x01000006u /* in: u16 1;  out: MCS+2 @0, throughput kbps u32 @4 */
#define BB_GET_POWER    0x01000008u /* in: u8 0 (transmit); out: direction, dBm */
#define BB_GET_QUALITY  0x0100006bu /* in: 4 bytes; status -1 while the link is down */
#define BB_RPC_GET_LIST 0x0a000000u /* out: u32 LE radio ("work") IDs */
#define BB_RPC_SEL_ID   0x0a000001u /* message = work ID: selects the radio for this connection */

#define HDR 18
#define MAX_PAYLOAD 4096

/* Waits until fd is ready for events, or the deadline passes. Returns 1 when ready, 0 otherwise. */
static int wait_fd(int fd, short events, int64_t deadline)
{
    for (;;) {
        int64_t left = deadline - mono_ms();
        if (left <= 0) return 0;
        struct pollfd p = {fd, events, 0};
        int r = poll(&p, 1, (int)left);
        if (r > 0) return 1;
        if (r < 0 && errno != EINTR) return 0;
    }
}

/* Reads exactly n bytes before the deadline. Returns 0 or -1. */
static int read_n(int fd, uint8_t *p, size_t n, int64_t deadline)
{
    while (n) {
        if (!wait_fd(fd, POLLIN, deadline)) return -1;
        ssize_t k = recv(fd, p, n, 0);
        if (k <= 0) {
            if (k < 0 && (errno == EAGAIN || errno == EINTR)) continue;
            return -1;
        }
        p += k;
        n -= (size_t)k;
    }
    return 0;
}

static void put_be32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 24), p[1] = (uint8_t)(v >> 16), p[2] = (uint8_t)(v >> 8), p[3] = (uint8_t)v;
}
static uint32_t get_be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint32_t get_le32(const uint8_t *p) { return (uint32_t)p[3] << 24 | (uint32_t)p[2] << 16 | (uint32_t)p[1] << 8 | p[0]; }

/* One request and its reply. Returns the reply's payload length (copied to out, at most cap
 * bytes) with *status set, or -1 if the daemon didn't answer properly before the deadline. */
static int call(int fd, uint32_t req, uint32_t msg, const void *in, uint32_t in_n, uint8_t *out, size_t cap,
                int32_t *status, int64_t deadline)
{
    uint8_t f[HDR + 8 + 1];
    f[0] = 0xaa;
    f[1] = (uint8_t)in_n, f[2] = (uint8_t)(in_n >> 8), f[3] = (uint8_t)(in_n >> 16), f[4] = (uint8_t)(in_n >> 24);
    put_be32(f + 5, req);
    put_be32(f + 9, msg);
    put_be32(f + 13, 0);
    uint8_t x = 0xff;
    for (int i = 0; i < 17; i++) x ^= f[i];
    f[17] = x;
    if (in_n > 8) return -1; /* every request here has a small, fixed input */
    if (in_n) memcpy(f + HDR, in, in_n);
    f[HDR + in_n] = 0xbb;
    if (write_all(fd, f, HDR + in_n + 1, deadline) < 0) return -1;

    for (;;) { /* skip anything that isn't the reply to this request (an event, a late reply) */
        uint8_t h[HDR];
        if (read_n(fd, h, HDR, deadline) < 0 || h[0] != 0xaa) return -1;
        uint32_t n = get_le32(h + 1);
        if (n > MAX_PAYLOAD) return -1;
        static uint8_t p[MAX_PAYLOAD + 1];
        if (read_n(fd, p, n + 1, deadline) < 0 || p[n] != 0xbb) return -1;
        if (get_be32(h + 5) != req) continue;
        *status = (int32_t)get_be32(h + 13);
        size_t k = n < cap ? n : cap;
        memcpy(out, p, k);
        return (int)n;
    }
}

/* Connects to the daemon on this VRX, non-blocking, before the deadline. Returns the socket or -1. */
static int radio_connect(int64_t deadline)
{
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)cfg.radio_port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&a, sizeof(a)) < 0) {
        int err = 0;
        socklen_t len = sizeof(err);
        if (errno != EINPROGRESS || !wait_fd(fd, POLLOUT, deadline) || getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) < 0 || err) {
            close(fd);
            return -1;
        }
    }
    return fd;
}

/* Channel bandwidth codes of the status reply, in kHz. */
static const unsigned bw_khz[] = {1250, 2500, 5000, 10000, 20000, 40000};

void radio_status(buf_t *b)
{
    if (cfg.radio_port <= 0) return;
    int64_t t0 = mono_ms(), deadline = t0 + RADIO_BUDGET_MS;
    int fd = radio_connect(deadline);
    const char *fail = fd < 0 ? "no connection" : NULL;
    uint8_t p[300];
    int32_t sta = -1;
    int n;
    uint32_t id = 0;

    if (!fail) { /* the first radio the daemon lists (the VRX has one, ID 0), selected for this connection */
        n = call(fd, BB_RPC_GET_LIST, 0, NULL, 0, p, sizeof(p), &sta, deadline);
        if (n < 4 || sta < 0) fail = "no radio listed";
        else id = get_le32(p);
    }
    if (!fail && (call(fd, BB_RPC_SEL_ID, id, NULL, 0, p, sizeof(p), &sta, deadline) < 0 || sta < 0)) fail = "radio not selected";

    static const uint8_t users[2] = {0xff, 0x3f}; /* u16 LE 0x3fff */
    if (!fail && ((n = call(fd, BB_GET_STATUS, id, users, 2, p, sizeof(p), &sta, deadline)) < 258 || sta < 0)) fail = "no status";
    if (fail) {
        if (fd >= 0) close(fd);
        buf_printf(b, "radio_link=unavailable\nradio_error=%s\nradio_ms=%lld\n", fail, (long long)(mono_ms() - t0));
        return;
    }

    /* link 0 (the video from the drone): state at 252 (2 = connected), receive MCS + 2 at 253;
       user 8's receive parameters at 216: bandwidth code at +5, frequency in kHz at +8 */
    int link = p[252], code = p[253], bw = p[216 + 5];
    uint32_t khz = get_le32(p + 216 + 8);
    buf_printf(b, "radio_link=%s\nradio_freq_khz=%u\n", link == 2 ? "connected" : link == 0 ? "searching" : "other", khz);
    if (bw >= 0 && bw < (int)(sizeof(bw_khz) / sizeof(bw_khz[0]))) buf_printf(b, "radio_bw_khz=%u\n", bw_khz[bw]);
    if (link == 2 && code >= 2 && code < 25) buf_printf(b, "radio_mcs=%d\n", code - 2);

    static const uint8_t one[2] = {1, 0}; /* u16 LE 1 */
    if (link == 2 && call(fd, BB_GET_MCS, id, one, 2, p, sizeof(p), &sta, deadline) >= 8 && sta >= 0)
        buf_printf(b, "radio_kbps=%u\n", get_le32(p + 4));
    static const uint8_t tx = 0; /* direction: transmit (the uplink to the drone) */
    if (call(fd, BB_GET_POWER, id, &tx, 1, p, sizeof(p), &sta, deadline) >= 2 && sta >= 0) buf_printf(b, "radio_tx_dbm=%d\n", p[1]);
    static const uint8_t zero4[4] = {0};
    /* link quality, only answered while the link is up: 0x52 the signal level (probably -dBm),
       0x4c a count that rises with a weak signal (errors per interval?) */
    if (link == 2 && call(fd, BB_GET_QUALITY, id, zero4, 4, p, sizeof(p), &sta, deadline) >= 0x54 && sta >= 0)
        buf_printf(b, "radio_signal=%d\nradio_errors=%u\n", p[0x52], get_le32(p + 0x4c));
    close(fd);
    buf_printf(b, "radio_ms=%lld\n", (long long)(mono_ms() - t0));
}
