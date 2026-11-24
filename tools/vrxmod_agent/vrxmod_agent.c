/*
 * vrxmod_agent - status, logs and network server of the Ascent VRX USB Mod (web-app install).
 *
 * Started at every boot by the boot hook in fpv_gnd_run.sh. It:
 *  1. answers status/log requests over the USB serial port. The Caddx updater on that port
 *     (ar_fpv_upgrade) can only write files, so the app uploads a request to /tmp/vrxmod_req
 *     with it. This agent notices the file (inotify), waits until the updater has sent its own
 *     reply, deletes the request and writes the answer straight to the same serial port
 *     (/dev/ttyGS0). The updater itself is not modified or restarted.
 *  2. serves HTTP on port 8080 of the USB network link (RNDIS, 192.168.3.102): status, logs,
 *     files, commands, a terminal and the webcam's H.264 video (see "HTTP API" below);
 *  3. keeps the RAM logs in /tmp/vrxmod small (cut back to the newest 48 KB above 96 KB);
 *  4. logs when the processes of the mod (and ar_ldy_gnd) start and exit (agent.log).
 *
 * Serial request (uploaded file):  "vrxmod-req 1 <nonce>\n<status|dump>\nend\n"
 * Serial reply (ASCII only, so tty output processing can't alter it):
 *   "\r\nVMRSP1 <nonce> <payload bytes> <crc32 hex>\r\n" <base64 payload, CRLF every 76 chars>
 *   "\r\nVMEND <nonce>\r\n"
 * Payload: "@file <name> <bytes sent> <file size>\n<bytes>\n" per file, "@missing <name>\n" for
 * absent ones. The first file is "status" (key=value lines).
 *
 * HTTP API. Every request except OPTIONS and /api/hello needs ?token=<http_token>. The token is
 * random, new at every start, and only readable over the serial port (status reply) or as root
 * on the VRX (/tmp/vrxmod/token). Only clients in 192.168.3.0/24 and 127.0.0.0/8 are accepted.
 *   GET    /api/hello                        {"name":"vrxmod_agent","version":"2"} (no token)
 *   GET    /api/status, /api/dump            the serial payload above, as the body
 *   GET    /api/file?path=/abs               file contents (regular files only)
 *   PUT    /api/file?path=/abs[&mode=755]    body -> <path>.vrxmod_part, fsync, rename over <path>
 *                                            (keeps the old file's mode unless mode= is given);
 *                                            reply {"size":N,"crc32":"hex"}
 *   DELETE /api/file?path=/abs               unlink
 *   POST   /api/exec[?timeout=30]            body = command for /bin/sh -c (stdin /dev/null);
 *                                            reply body = stdout+stderr (max 1 MB), headers
 *                                            X-Exit-Code, X-Signal, X-Timed-Out, X-Truncated.
 *                                            Background jobs should redirect their output.
 *   GET    /api/term[?cols=&rows=]           WebSocket: login shell on a pty. Binary frames are
 *                                            terminal data both ways; a text frame
 *                                            "resize <cols> <rows>" resizes.
 *   GET    /api/video                        WebSocket: H.264 (Annex B) from the webcam encoder
 *                                            ring /dev/shm/vrx_h264, one binary frame per access
 *                                            unit: le32 seq, le16 width, le16 height, u8 key,
 *                                            3 bytes 0, then the data. Starts at a keyframe.
 *                                            A text frame "idr" asks for a keyframe. 503 when the
 *                                            encoder isn't running (USB modes without the webcam).
 * Each connection is handled in its own forked process, so a stuck or crashing request can't
 * stop the serial status path.
 *
 * Overrides for testing: VRXMOD_VM, VRXMOD_VL, VRXMOD_REQ, VRXMOD_TTY, VRXMOD_SHM,
 * VRXMOD_HTTP_PORT (0 = no HTTP server).
 *
 * Build: python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -s -o vrxmod_agent vrxmod_agent.c
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include "../uvc/vrx_shm.h"

#define AGENT_VERSION "2"
#define LOG_MAX  (96 * 1024) /* a RAM log above this ... */
#define LOG_KEEP (48 * 1024) /* ... is cut back to its newest LOG_KEEP bytes */
#define FILE_MAX (64 * 1024) /* newest bytes of one file in a reply */
#define REQ_MAX  256
#define PUT_MAX  (64LL * 1024 * 1024) /* largest file upload over HTTP */
#define EXEC_OUT_MAX (1024 * 1024)    /* command output kept */
#define EXEC_CMD_MAX (64 * 1024)
#define MAX_CHILD 8                   /* concurrent HTTP connections */

static const char *VM = "/usrdata/fpv", *VL = "/tmp/vrxmod", *REQ = "/tmp/vrxmod_req", *TTY = "/dev/ttyGS0";
static const char *SHM = VRX_SHM_PATH;
static int http_port = 8080;
static char token[33];
static int listen_fd = -1, ino_fd = -1, lock_fd = -1, nchild;

/* ---- helpers ---- */

static int64_t mono_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void uptime(char *out, size_t n)
{
    snprintf(out, n, "?");
    FILE *f = fopen("/proc/uptime", "r");
    if (!f) return;
    if (fscanf(f, "%31s", out) != 1) snprintf(out, n, "?");
    fclose(f);
}

static void lg(const char *fmt, ...)
{
    char path[256], up[32];
    snprintf(path, sizeof(path), "%s/agent.log", VL);
    FILE *f = fopen(path, "a");
    if (!f) return;
    uptime(up, sizeof(up));
    fprintf(f, "[%s] ", up);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

typedef struct { char *p; size_t n, cap; } buf_t;
#define PUTL(b, lit) put(b, lit, sizeof(lit) - 1) /* string literal */

static void put(buf_t *b, const void *d, size_t n)
{
    if (b->n + n + 1 > b->cap) {
        size_t c = b->cap ? b->cap : 4096;
        while (c < b->n + n + 1) c *= 2;
        char *np = realloc(b->p, c);
        if (!np) return; /* out of memory: drop */
        b->p = np;
        b->cap = c;
    }
    memcpy(b->p + b->n, d, n);
    b->n += n;
    b->p[b->n] = 0;
}

static void putf(buf_t *b, const char *fmt, ...)
{
    char tmp[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n > 0) put(b, tmp, (size_t)n < sizeof(tmp) ? (size_t)n : sizeof(tmp) - 1);
}

/* reads up to max bytes from the end of a file; returns the file size or -1 */
static long read_tail(const char *path, size_t max, buf_t *out)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) { close(fd); return -1; }
    off_t start = st.st_size > (off_t)max ? st.st_size - (off_t)max : 0;
    char tmp[4096];
    ssize_t r;
    size_t got = 0;
    while (got < max && (r = pread(fd, tmp, sizeof(tmp), start + (off_t)got)) > 0) {
        size_t k = (size_t)r;
        if (got + k > max) k = max - got;
        put(out, tmp, k);
        got += k;
    }
    close(fd);
    return (long)st.st_size;
}

/* zlib-compatible CRC-32; chain with crc32_upd(previous, ...) starting from 0 */
static uint32_t crc32_upd(uint32_t crc, const unsigned char *d, size_t n)
{
    static uint32_t t[256];
    if (!t[1])
        for (uint32_t i = 0; i < 256; i++) {
            uint32_t c = i;
            for (int k = 0; k < 8; k++) c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
            t[i] = c;
        }
    uint32_t c = crc ^ 0xffffffffu;
    for (size_t i = 0; i < n; i++) c = t[(c ^ d[i]) & 0xff] ^ (c >> 8);
    return c ^ 0xffffffffu;
}

static void b64enc(const unsigned char *s, size_t n, buf_t *o, int wrap)
{
    static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t col = 0;
    for (size_t i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)s[i] << 16;
        if (i + 1 < n) v |= (uint32_t)s[i + 1] << 8;
        if (i + 2 < n) v |= s[i + 2];
        char q[4] = {b64[v >> 18 & 63], b64[v >> 12 & 63], i + 1 < n ? b64[v >> 6 & 63] : '=', i + 2 < n ? b64[v & 63] : '='};
        put(o, q, 4);
        if (wrap && (col += 4) >= 76) { put(o, "\r\n", 2); col = 0; }
    }
}

static void sha1(const uint8_t *msg, size_t len, uint8_t out[20])
{
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    size_t total = ((len + 8) / 64 + 1) * 64;
    uint8_t *m = calloc(total, 1);
    if (!m) { memset(out, 0, 20); return; }
    memcpy(m, msg, len);
    m[len] = 0x80;
    uint64_t bits = (uint64_t)len * 8;
    for (int i = 0; i < 8; i++) m[total - 1 - i] = (uint8_t)(bits >> (8 * i));
    for (size_t off = 0; off < total; off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++)
            w[i] = (uint32_t)m[off + 4 * i] << 24 | (uint32_t)m[off + 4 * i + 1] << 16 | (uint32_t)m[off + 4 * i + 2] << 8 | m[off + 4 * i + 3];
        for (int i = 16; i < 80; i++) {
            uint32_t t = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
            w[i] = t << 1 | t >> 31;
        }
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6; }
            uint32_t t = (a << 5 | a >> 27) + f + e + k + w[i];
            e = d; d = c; c = b << 30 | b >> 2; b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    free(m);
    for (int i = 0; i < 5; i++) {
        out[4 * i] = (uint8_t)(h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(h[i] >> 8);
        out[4 * i + 3] = (uint8_t)h[i];
    }
}

/* ---- live state ---- */

struct proc { const char *comm; const char *label; int pid; };
static struct proc procs[] = {
    {"ar_ldy_gnd", "ar_ldy_gnd", 0},
    {"vrxmod_uvc_stre", "uvc_stream", 0}, /* comm is cut to 15 characters */
    {"vrxmod_dhcpd", "dhcpd", 0},
    {"telnetd", "telnetd", 0},
    {"ar_fpv_upgrade", "ar_fpv_upgrade", 0},
};
#define NPROC (sizeof(procs) / sizeof(procs[0]))

static void scan_procs(int found[NPROC])
{
    memset(found, 0, sizeof(int) * NPROC);
    DIR *d = opendir("/proc");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!isdigit((unsigned char)e->d_name[0])) continue;
        char path[64], comm[32] = {0};
        snprintf(path, sizeof(path), "/proc/%s/comm", e->d_name);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        ssize_t r = read(fd, comm, sizeof(comm) - 1);
        close(fd);
        if (r <= 0) continue;
        comm[strcspn(comm, "\n")] = 0;
        for (size_t i = 0; i < NPROC; i++)
            if (!found[i] && !strcmp(comm, procs[i].comm)) found[i] = atoi(e->d_name);
    }
    closedir(d);
}

/* Logs processes that started or exited since the last call. A quick check (one kill(pid, 0)
 * per known process) runs every second; the full /proc scan only when one of them is gone or
 * when full is set (every 10 s, to notice processes that started). */
static void watch_procs(int full, int first)
{
    if (!full) {
        for (size_t i = 0; i < NPROC; i++)
            if (procs[i].pid && kill(procs[i].pid, 0) < 0 && errno == ESRCH) { full = 1; break; }
        if (!full) return;
    }
    int now[NPROC];
    scan_procs(now);
    for (size_t i = 0; i < NPROC; i++) {
        if (now[i] == procs[i].pid) continue;
        if (procs[i].pid && !now[i]) lg("%s exited (was pid %d)", procs[i].label, procs[i].pid);
        else if (now[i]) lg("%s %s (pid %d)", procs[i].label, first ? "running" : "started", now[i]);
        procs[i].pid = now[i];
    }
}

/* RTSP server (port 554): listening?, established connections */
static void rtsp_state(int *listening, int *clients)
{
    *listening = *clients = 0;
    FILE *f = fopen("/proc/net/tcp", "r");
    if (!f) return;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        unsigned port, st;
        char *c = strchr(line, ':');
        if (!c || !(c = strchr(c + 1, ':'))) continue; /* local address "IP:PORT" */
        if (sscanf(c + 1, "%x %*s %x", &port, &st) != 2 || port != 554) continue;
        if (st == 0x0a) *listening = 1;
        else if (st == 0x01) (*clients)++;
    }
    fclose(f);
}

static void meminfo(buf_t *b)
{
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return;
    char line[128];
    long v;
    while (fgets(line, sizeof(line), f))
        if (sscanf(line, "MemAvailable: %ld", &v) == 1) putf(b, "mem_available_kb=%ld\n", v);
    fclose(f);
    f = fopen("/proc/loadavg", "r");
    if (f) {
        char a[16], b5[16], c[16];
        if (fscanf(f, "%15s %15s %15s", a, b5, c) == 3) putf(b, "loadavg=%s %s %s\n", a, b5, c);
        fclose(f);
    }
}

static void build_status(buf_t *b)
{
    char up[32], path[256];
    uptime(up, sizeof(up));
    putf(b, "agent=%s\nuptime=%s\n", AGENT_VERSION, up);
    snprintf(path, sizeof(path), "%s/state", VL); /* written by the boot hook */
    read_tail(path, 4096, b);
    if (b->n && b->p[b->n - 1] != '\n') put(b, "\n", 1);
    int now[NPROC];
    scan_procs(now);
    for (size_t i = 0; i < NPROC; i++) putf(b, "proc_%s=%d\n", procs[i].label, now[i]);
    int l, c;
    rtsp_state(&l, &c);
    putf(b, "rtsp_listening=%d\nrtsp_clients=%d\n", l, c);
    putf(b, "webcam_in_usb=%d\n", access("/sys/kernel/config/usb_gadget/g1/configs/b.1/f3", F_OK) == 0);
    putf(b, "http_port=%d\nhttp_listening=%d\nhttp_token=%s\n", http_port, listen_fd >= 0, http_port ? token : "");
    meminfo(b);
}

/* ---- serial requests ---- */

static void add_file(buf_t *out, const char *name, const char *path)
{
    buf_t d = {0};
    long size = read_tail(path, FILE_MAX, &d);
    if (size < 0) putf(out, "@missing %s\n", name);
    else {
        putf(out, "@file %s %zu %ld\n", name, d.n, size);
        put(out, d.p ? d.p : "", d.n);
        put(out, "\n", 1);
    }
    free(d.p);
}

static void build_reply(const char *cmd, buf_t *out)
{
    buf_t st = {0};
    build_status(&st);
    putf(out, "@file status %zu %zu\n", st.n, st.n);
    put(out, st.p ? st.p : "", st.n);
    put(out, "\n", 1);
    free(st.p);

    char path[256];
    static const char *flash[] = {"vrxmod_uvc_fault.txt", "vrxmod_usb_mode.txt", "vrxmod_events.log"};
    static const char *ram[] = {"boot.log", "agent.log", "uvc.log", "h264.log", "rtsp.log", "dhcpd.log"};
    for (size_t i = 0; i < sizeof(flash) / sizeof(flash[0]); i++) {
        if (!strcmp(cmd, "status") && i == 2) break; /* status: fault + mode only */
        snprintf(path, sizeof(path), "%s/%s", VM, flash[i]);
        add_file(out, flash[i], path);
    }
    if (strcmp(cmd, "dump")) return;
    for (size_t i = 0; i < sizeof(ram) / sizeof(ram[0]); i++) {
        snprintf(path, sizeof(path), "%s/%s", VL, ram[i]);
        add_file(out, ram[i], path);
    }
}

static int write_all(int fd, const char *p, size_t n, int64_t deadline)
{
    while (n) {
        ssize_t w = write(fd, p, n);
        if (w > 0) { p += w; n -= (size_t)w; continue; }
        if (w < 0 && errno != EAGAIN && errno != EINTR) return -1;
        int left = (int)(deadline - mono_ms());
        if (left <= 0) return -1;
        struct pollfd pf = {fd, POLLOUT, 0};
        poll(&pf, 1, left < 500 ? left : 500);
    }
    return 0;
}

static void send_reply(const char *nonce, const buf_t *payload)
{
    buf_t o = {0};
    const unsigned char *s = (const unsigned char *)(payload->p ? payload->p : "");
    putf(&o, "\r\nVMRSP1 %s %zu %08x\r\n", nonce, payload->n, crc32_upd(0, s, payload->n));
    b64enc(s, payload->n, &o, 1);
    putf(&o, "\r\nVMEND %s\r\n", nonce);

    int fd = open(TTY, O_WRONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) lg("cannot open %s: %s", TTY, strerror(errno));
    else {
        if (write_all(fd, o.p, o.n, mono_ms() + 15000) < 0) lg("reply %s not fully sent (%s)", nonce, strerror(errno));
        close(fd);
    }
    free(o.p);
}

/* "vrxmod-req 1 <nonce>\n<cmd>\nend\n" -> 1 and nonce/cmd, 0 if incomplete or invalid */
static int parse_req(char *t, char nonce[24], char cmd[16])
{
    char *l1 = strtok(t, "\n"), *l2 = strtok(NULL, "\n"), *l3 = strtok(NULL, "\n");
    if (!l1 || !l2 || !l3 || strcmp(l3, "end")) return 0;
    if (sscanf(l1, "vrxmod-req 1 %23s", nonce) != 1) return 0;
    for (char *c = nonce; *c; c++)
        if (!isxdigit((unsigned char)*c)) return 0;
    if (strcmp(l2, "status") && strcmp(l2, "dump")) return 0;
    snprintf(cmd, 16, "%s", l2);
    return 1;
}

static void check_request(void)
{
    static int64_t seen_ms;
    struct stat st;
    if (stat(REQ, &st) < 0) { seen_ms = 0; return; }
    if (!seen_ms) seen_ms = mono_ms();
    char t[REQ_MAX + 1] = {0}, nonce[24] = {0}, cmd[16] = {0};
    int ok = 0;
    if (st.st_size > 0 && st.st_size <= REQ_MAX) {
        int fd = open(REQ, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            ssize_t r = read(fd, t, REQ_MAX);
            close(fd);
            ok = r > 0 && t[r - 1] == '\n' && parse_req(t, nonce, cmd);
        }
    }
    if (!ok) {
        /* still being uploaded, or junk: drop it if it never completes */
        if (mono_ms() - seen_ms > 10000 || st.st_size > REQ_MAX) { unlink(REQ); seen_ms = 0; lg("dropped an invalid request file"); }
        return;
    }
    /* the updater sends its reply to the last data chunk right after writing it: let it go out first */
    usleep(300000);
    unlink(REQ);
    seen_ms = 0;
    buf_t p = {0};
    build_reply(cmd, &p);
    send_reply(nonce, &p);
    lg("answered %s request %s (%zu bytes)", cmd, nonce, p.n);
    free(p.p);
}

/* ---- log size limit ---- */

static void trim_logs(void)
{
    DIR *d = opendir(VL);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        size_t n = strlen(e->d_name);
        if (n < 5 || strcmp(e->d_name + n - 4, ".log")) continue;
        char path[512];
        snprintf(path, sizeof(path), "%s/%s", VL, e->d_name);
        int fd = open(path, O_RDWR | O_CLOEXEC);
        if (fd < 0) continue;
        struct stat st;
        if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > LOG_MAX) {
            char *keep = malloc(LOG_KEEP);
            ssize_t r = keep ? pread(fd, keep, LOG_KEEP, st.st_size - LOG_KEEP) : -1;
            if (r > 0) {
                char *nl = memchr(keep, '\n', (size_t)r); /* start at a whole line */
                size_t off = nl ? (size_t)(nl - keep) + 1 : 0;
                static const char note[] = "[older lines removed by vrxmod_agent]\n";
                /* the writers append (O_APPEND), so they continue at the new end */
                if (ftruncate(fd, 0) == 0) {
                    if (pwrite(fd, note, sizeof(note) - 1, 0) < 0 ||
                        pwrite(fd, keep + off, (size_t)r - off, sizeof(note) - 1) < 0) { /* best effort */ }
                }
            }
            free(keep);
        }
        close(fd);
    }
    closedir(d);
}

/* ---- HTTP ---- */

typedef struct {
    int fd;
    char method[8], path[128], query[2048];
    long long clen;
    int ws;
    char ws_key[64];
    char buf[8192];
    size_t n, hdr_end; /* bytes in buf; where the body starts */
} req_t;

static int send_all(int fd, const void *p, size_t n, int flags)
{
    const char *c = p;
    while (n) {
        ssize_t w = send(fd, c, n, MSG_NOSIGNAL | flags);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return -1;
        c += w;
        n -= (size_t)w;
    }
    return 0;
}

static void http_head(int fd, int code, const char *ctype, long long len, const char *extra)
{
    const char *reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 400 ? "Bad Request"
                       : code == 403 ? "Forbidden" : code == 404 ? "Not Found" : code == 405 ? "Method Not Allowed"
                       : code == 413 ? "Payload Too Large" : code == 503 ? "Service Unavailable" : "Internal Server Error";
    buf_t h = {0};
    putf(&h, "HTTP/1.1 %d %s\r\nAccess-Control-Allow-Origin: *\r\n", code, reason);
    PUTL(&h, "Access-Control-Expose-Headers: X-Exit-Code, X-Signal, X-Timed-Out, X-Truncated\r\n");
    PUTL(&h, "Cache-Control: no-store\r\nConnection: close\r\n");
    if (ctype) putf(&h, "Content-Type: %s\r\n", ctype);
    if (len >= 0) putf(&h, "Content-Length: %lld\r\n", len);
    if (extra) put(&h, extra, strlen(extra));
    PUTL(&h, "\r\n");
    send_all(fd, h.p, h.n, len > 0 ? MSG_MORE : 0);
    free(h.p);
}

static void http_body(int fd, int code, const char *ctype, const char *body, size_t n)
{
    http_head(fd, code, ctype, (long long)n, NULL);
    if (n) send_all(fd, body, n, 0);
}

static void http_error(int fd, int code, const char *msg)
{
    char t[512];
    int n = snprintf(t, sizeof(t), "%s\n", msg);
    http_body(fd, code, "text/plain; charset=utf-8", t, (size_t)n < sizeof(t) ? (size_t)n : sizeof(t) - 1);
}

static void http_errno(int fd, const char *what, int err)
{
    char t[400];
    snprintf(t, sizeof(t), "%s: %s", what, strerror(err));
    http_error(fd, err == ENOENT ? 404 : err == EACCES || err == EPERM ? 403 : 500, t);
}

static int hexv(int c)
{
    return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

/* URL-decoded value of a query parameter: 1 found, 0 absent, -1 too long or contains NUL */
static int qparam(const char *q, const char *name, char *out, size_t cap)
{
    size_t nl = strlen(name);
    for (const char *p = q; p && *p;) {
        const char *amp = strchr(p, '&'), *end = amp ? amp : p + strlen(p);
        if ((size_t)(end - p) > nl && !strncmp(p, name, nl) && p[nl] == '=') {
            size_t o = 0;
            for (const char *s = p + nl + 1; s < end; s++) {
                int c = (unsigned char)*s;
                if (c == '%' && end - s >= 3 && hexv(s[1]) >= 0 && hexv(s[2]) >= 0) {
                    c = hexv(s[1]) * 16 + hexv(s[2]);
                    s += 2;
                }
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

static int read_request(req_t *r)
{
    char *e;
    for (;;) {
        if (r->n >= sizeof(r->buf) - 1) return -1;
        ssize_t k = recv(r->fd, r->buf + r->n, sizeof(r->buf) - 1 - r->n, 0);
        if (k <= 0) return -1;
        r->n += (size_t)k;
        r->buf[r->n] = 0;
        if ((e = strstr(r->buf, "\r\n\r\n"))) break;
    }
    r->hdr_end = (size_t)(e - r->buf) + 4;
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
    r->clen = -1;
    for (char *h = nl + 2; h < r->buf + r->hdr_end - 2;) {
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

/* copies up to n body bytes into dst (from what read_request already received, then the socket) */
static ssize_t body_read(req_t *r, void *dst, size_t n)
{
    if (r->n > r->hdr_end) {
        size_t k = r->n - r->hdr_end < n ? r->n - r->hdr_end : n;
        memcpy(dst, r->buf + r->hdr_end, k);
        r->hdr_end += k;
        return (ssize_t)k;
    }
    ssize_t k;
    do k = recv(r->fd, dst, n, 0); while (k < 0 && errno == EINTR);
    return k;
}

static int token_ok(const req_t *r)
{
    char t[64];
    if (qparam(r->query, "token", t, sizeof(t)) != 1 || strlen(t) != 32) return 0;
    unsigned d = 0;
    for (int i = 0; i < 32; i++) d |= (unsigned)(t[i] ^ token[i]);
    return d == 0;
}

static int get_path(req_t *r, char *path, size_t cap)
{
    if (qparam(r->query, "path", path, cap) != 1 || path[0] != '/') {
        http_error(r->fd, 400, "path= must be an absolute path");
        return -1;
    }
    return 0;
}

static void api_file_get(req_t *r)
{
    char path[1024];
    if (get_path(r, path, sizeof(path)) < 0) return;
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) { http_errno(r->fd, path, errno); return; }
    struct stat st;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
        close(fd);
        http_error(r->fd, 400, S_ISDIR(st.st_mode) ? "is a directory" : "not a regular file");
        return;
    }
    char b[65536];
    if (st.st_size > 0) {
        http_head(r->fd, 200, "application/octet-stream", (long long)st.st_size, NULL);
        for (off_t left = st.st_size; left > 0;) {
            ssize_t k = read(fd, b, left < (off_t)sizeof(b) ? (size_t)left : sizeof(b));
            if (k <= 0 || send_all(r->fd, b, (size_t)k, 0) < 0) break; /* short body: the client sees it */
            left -= k;
        }
    } else { /* /proc and /sys files report size 0: read to the end first */
        buf_t d = {0};
        ssize_t k;
        while (d.n < 16 * 1024 * 1024 && (k = read(fd, b, sizeof(b))) > 0) put(&d, b, (size_t)k);
        http_body(r->fd, 200, "application/octet-stream", d.p ? d.p : "", d.n);
        free(d.p);
    }
    close(fd);
}

static void fsync_dir(const char *path)
{
    char dir[1024];
    snprintf(dir, sizeof(dir), "%s", path);
    char *s = strrchr(dir, '/');
    if (!s) return;
    if (s == dir) s[1] = 0;
    else *s = 0;
    int fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd >= 0) { fsync(fd); close(fd); }
}

static void api_file_put(req_t *r)
{
    char path[1024], tmp[1100], ms[16];
    if (get_path(r, path, sizeof(path)) < 0) return;
    if (r->clen < 0) { http_error(r->fd, 400, "Content-Length required"); return; }
    if (r->clen > PUT_MAX) { http_error(r->fd, 413, "file too large (max 64 MB)"); return; }
    long mode = -1;
    if (qparam(r->query, "mode", ms, sizeof(ms)) == 1) {
        char *end;
        mode = strtol(ms, &end, 8);
        if (*end || mode < 0 || mode > 07777) { http_error(r->fd, 400, "mode= must be octal, e.g. 755"); return; }
    }
    struct stat old;
    if (mode < 0 && stat(path, &old) == 0 && S_ISREG(old.st_mode)) mode = old.st_mode & 07777;
    snprintf(tmp, sizeof(tmp), "%s.vrxmod_part", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) { http_errno(r->fd, tmp, errno); return; }
    char b[65536];
    long long got = 0;
    uint32_t crc = 0;
    int werr = 0;
    while (got < r->clen) {
        size_t want = r->clen - got < (long long)sizeof(b) ? (size_t)(r->clen - got) : sizeof(b);
        ssize_t k = body_read(r, b, want);
        if (k <= 0) break;
        if (!werr && write_all(fd, b, (size_t)k, mono_ms() + 30000) < 0) werr = errno ? errno : EIO;
        crc = crc32_upd(crc, (unsigned char *)b, (size_t)k);
        got += k;
    }
    if (!werr && mode >= 0 && fchmod(fd, (mode_t)mode) < 0) werr = errno;
    if (!werr && fsync(fd) < 0) werr = errno;
    close(fd);
    if (got != r->clen || werr) {
        unlink(tmp);
        if (werr) http_errno(r->fd, "write", werr);
        else http_error(r->fd, 400, "upload incomplete");
        return;
    }
    if (rename(tmp, path) < 0) {
        int e = errno;
        unlink(tmp);
        http_errno(r->fd, "rename", e);
        return;
    }
    fsync_dir(path);
    lg("http: wrote %s (%lld bytes)", path, got);
    char j[128];
    int n = snprintf(j, sizeof(j), "{\"size\":%lld,\"crc32\":\"%08x\"}\n", got, crc);
    http_body(r->fd, 200, "application/json", j, (size_t)n);
}

static void api_file_delete(req_t *r)
{
    char path[1024];
    if (get_path(r, path, sizeof(path)) < 0) return;
    if (unlink(path) < 0) { http_errno(r->fd, path, errno); return; }
    lg("http: deleted %s", path);
    static const char j[] = "{\"deleted\":true}\n";
    http_body(r->fd, 200, "application/json", j, sizeof(j) - 1);
}

/* For shells we start: default signal handling and no blocked signals. Ignored signals are
 * inherited through exec, and the boot hook starts the agent in the background of a
 * non-interactive script, which ignores SIGINT/SIGQUIT: without this, Ctrl-C would do nothing. */
static void reset_signals(void)
{
    sigset_t s;
    sigemptyset(&s);
    sigprocmask(SIG_SETMASK, &s, NULL);
    for (int i = 1; i < 32; i++)
        if (i != SIGKILL && i != SIGSTOP) signal(i, SIG_DFL);
}

static void api_exec(req_t *r)
{
    if (r->clen <= 0 || r->clen > EXEC_CMD_MAX) { http_error(r->fd, 400, "body must be the command (max 64 KB)"); return; }
    char *cmd = malloc((size_t)r->clen + 1);
    if (!cmd) { http_error(r->fd, 500, "out of memory"); return; }
    long long got = 0;
    while (got < r->clen) {
        ssize_t k = body_read(r, cmd + got, (size_t)(r->clen - got));
        if (k <= 0) break;
        got += k;
    }
    if (got != r->clen) { free(cmd); http_error(r->fd, 400, "command incomplete"); return; }
    cmd[got] = 0;
    char ts[16];
    int timeout = 30;
    if (qparam(r->query, "timeout", ts, sizeof(ts)) == 1) timeout = atoi(ts);
    if (timeout < 1) timeout = 1;
    if (timeout > 600) timeout = 600;

    int p[2];
    if (pipe2(p, O_CLOEXEC) < 0) { free(cmd); http_errno(r->fd, "pipe", errno); return; }
    int64_t t0 = mono_ms();
    pid_t pid = fork();
    if (pid == 0) {
        setsid();
        int nul = open("/dev/null", O_RDONLY);
        dup2(nul, 0);
        dup2(p[1], 1);
        dup2(p[1], 2);
        reset_signals();
        if (chdir("/")) { /* stays where it is */ }
        execl("/bin/sh", "sh", "-c", cmd, (char *)NULL);
        _exit(127);
    }
    close(p[1]);
    if (pid < 0) { close(p[0]); free(cmd); http_errno(r->fd, "fork", errno); return; }
    fcntl(p[0], F_SETFL, O_NONBLOCK);

    buf_t out = {0};
    int status = 0, exited = 0, eof = 0, timed_out = 0, truncated = 0;
    int64_t deadline = t0 + (int64_t)timeout * 1000, drain_until = 0;
    char b[16384];
    /* reads output until the shell has exited and the pipe is drained; background jobs that
       keep the pipe open get 200 ms, then the reply goes out without waiting for them */
    while (!(exited && (eof || mono_ms() >= drain_until))) {
        int64_t now = mono_ms();
        if (!exited) {
            if (waitpid(pid, &status, WNOHANG) == pid) { exited = 1; drain_until = now + 200; continue; }
            if (now >= deadline) {
                kill(-pid, SIGKILL);
                waitpid(pid, &status, 0);
                exited = timed_out = 1;
                drain_until = now + 100;
                continue;
            }
        }
        int wait = exited ? (int)(drain_until - now) : 100;
        if (wait < 0) wait = 0;
        if (eof) { usleep((useconds_t)wait * 1000); continue; }
        struct pollfd pf = {p[0], POLLIN, 0};
        if (poll(&pf, 1, wait) > 0) {
            ssize_t k = read(p[0], b, sizeof(b));
            if (k > 0) {
                size_t room = EXEC_OUT_MAX - out.n;
                if ((size_t)k > room) { truncated = 1; k = (ssize_t)room; }
                if (k > 0) put(&out, b, (size_t)k);
            } else if (k == 0 || (errno != EAGAIN && errno != EINTR)) eof = 1;
        }
    }
    close(p[0]);
    int rc = WIFEXITED(status) ? WEXITSTATUS(status) : -1, sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
    lg("http: exec rc=%d%s in %.1f s: %.100s", rc, timed_out ? " (timed out)" : "", (mono_ms() - t0) / 1000.0, cmd);
    free(cmd);
    char extra[160];
    snprintf(extra, sizeof(extra), "X-Exit-Code: %d\r\nX-Signal: %d\r\nX-Timed-Out: %d\r\nX-Truncated: %d\r\n", rc, sig, timed_out, truncated);
    http_head(r->fd, 200, "application/octet-stream", (long long)out.n, extra);
    if (out.n) send_all(r->fd, out.p, out.n, 0);
    free(out.p);
}

/* ---- WebSocket ---- */

typedef struct {
    int fd;
    size_t n;
    uint8_t b[256 * 1024 + 16];
} ws_t;

typedef int (*ws_cb)(void *ctx, int op, uint8_t *d, size_t n);

static int ws_handshake(req_t *r)
{
    if (!r->ws || !r->ws_key[0]) { http_error(r->fd, 400, "WebSocket upgrade expected"); return -1; }
    char cat[128];
    snprintf(cat, sizeof(cat), "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", r->ws_key);
    uint8_t dg[20];
    sha1((const uint8_t *)cat, strlen(cat), dg);
    buf_t h = {0};
    PUTL(&h, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ");
    b64enc(dg, 20, &h, 0);
    PUTL(&h, "\r\n\r\n");
    int rc = send_all(r->fd, h.p, h.n, 0);
    free(h.p);
    return rc;
}

static int ws_send(int fd, int op, const void *d, size_t n)
{
    uint8_t h[10];
    size_t k = 0;
    h[k++] = (uint8_t)(0x80 | op);
    if (n < 126) h[k++] = (uint8_t)n;
    else if (n < 65536) { h[k++] = 126; h[k++] = (uint8_t)(n >> 8); h[k++] = (uint8_t)n; }
    else { h[k++] = 127; for (int i = 7; i >= 0; i--) h[k++] = (uint8_t)((uint64_t)n >> (8 * i)); }
    if (send_all(fd, h, k, n ? MSG_MORE : 0) < 0) return -1;
    return n ? send_all(fd, d, n, 0) : 0;
}

/* handles every complete frame in the buffer; -1 when the connection should end */
static int ws_parse(ws_t *w, ws_cb on, void *ctx)
{
    for (;;) {
        if (w->n < 2) return 0;
        int op = w->b[0] & 15, masked = w->b[1] & 0x80;
        uint64_t len = w->b[1] & 127;
        size_t hl = 2;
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
        if (!masked || len > sizeof(w->b) - 14) return -1; /* clients must mask; frame too big */
        if (w->n < hl + 4 + len) return 0;
        uint8_t *mk = w->b + hl, *d = w->b + hl + 4;
        for (size_t i = 0; i < len; i++) d[i] ^= mk[i & 3];
        if (op == 8) { ws_send(w->fd, 8, d, len >= 2 ? 2 : 0); return -1; }
        if (op == 9) ws_send(w->fd, 10, d, (size_t)len);
        else if (op != 10 && on(ctx, op, d, (size_t)len) < 0) return -1;
        size_t used = hl + 4 + (size_t)len;
        memmove(w->b, w->b + used, w->n - used);
        w->n -= used;
    }
}

static int ws_pump(ws_t *w, ws_cb on, void *ctx)
{
    ssize_t k = recv(w->fd, w->b + w->n, sizeof(w->b) - w->n, 0);
    if (k <= 0) return -1;
    w->n += (size_t)k;
    return ws_parse(w, on, ctx);
}

static ws_t *ws_start(req_t *r)
{
    ws_t *w = calloc(1, sizeof(ws_t));
    if (!w) return NULL;
    w->fd = r->fd;
    if (r->n > r->hdr_end) { /* frames that arrived with the request */
        w->n = r->n - r->hdr_end;
        memcpy(w->b, r->buf + r->hdr_end, w->n);
    }
    return w;
}

static int term_on(void *ctx, int op, uint8_t *d, size_t n)
{
    int master = *(int *)ctx;
    if (op == 1) { /* text frame: control */
        char t[64];
        size_t k = n < sizeof(t) - 1 ? n : sizeof(t) - 1;
        memcpy(t, d, k);
        t[k] = 0;
        unsigned c, rw;
        if (sscanf(t, "resize %u %u", &c, &rw) == 2 && c && rw && c < 1000 && rw < 1000) {
            struct winsize ws = {(unsigned short)rw, (unsigned short)c, 0, 0};
            ioctl(master, TIOCSWINSZ, &ws);
        }
        return 0;
    }
    return write_all(master, (const char *)d, n, mono_ms() + 10000);
}

static void api_term(req_t *r)
{
    char v[16];
    unsigned short cols = 80, rows = 24;
    if (qparam(r->query, "cols", v, sizeof(v)) == 1 && atoi(v) > 0 && atoi(v) < 1000) cols = (unsigned short)atoi(v);
    if (qparam(r->query, "rows", v, sizeof(v)) == 1 && atoi(v) > 0 && atoi(v) < 1000) rows = (unsigned short)atoi(v);
    int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (master < 0 || grantpt(master) < 0 || unlockpt(master) < 0 || !ptsname(master)) {
        http_errno(r->fd, "pty", errno);
        return;
    }
    char slave[64];
    snprintf(slave, sizeof(slave), "%s", ptsname(master));
    struct winsize wsz = {rows, cols, 0, 0};
    ioctl(master, TIOCSWINSZ, &wsz);
    pid_t pid = fork();
    if (pid < 0) { http_errno(r->fd, "fork", errno); return; }
    if (pid == 0) {
        setsid();
        int s = open(slave, O_RDWR);
        if (s < 0) _exit(127);
        ioctl(s, TIOCSCTTY, 0);
        dup2(s, 0);
        dup2(s, 1);
        dup2(s, 2);
        if (s > 2) close(s);
        reset_signals();
        setenv("TERM", "xterm-256color", 1);
        if (chdir("/")) { /* stays where it is */ }
        execl("/bin/sh", "-sh", (char *)NULL); /* "-": login shell, reads /etc/profile */
        _exit(127);
    }
    ws_t *w = ws_start(r);
    if (!w || ws_handshake(r) < 0) { kill(-pid, SIGKILL); waitpid(pid, NULL, 0); return; }
    lg("http: terminal opened (shell pid %d)", pid);
    char b[16384];
    int alive = ws_parse(w, term_on, &master) == 0;
    while (alive) {
        struct pollfd pf[2] = {{r->fd, POLLIN, 0}, {master, POLLIN, 0}};
        if (poll(pf, 2, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pf[1].revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t k = read(master, b, sizeof(b));
            if (k <= 0 || ws_send(r->fd, 2, b, (size_t)k) < 0) break; /* EIO: the shell exited */
        }
        if (pf[0].revents & (POLLIN | POLLHUP | POLLERR) && ws_pump(w, term_on, &master) < 0) break;
    }
    ws_send(r->fd, 8, "\x03\xe8", 2); /* close, 1000 */
    close(master); /* hangs up the terminal: the shell gets SIGHUP */
    for (int i = 0; i < 20 && waitpid(pid, NULL, WNOHANG) == 0; i++) usleep(50000);
    if (waitpid(pid, NULL, WNOHANG) == 0) { kill(-pid, SIGKILL); waitpid(pid, NULL, 0); }
    free(w);
    lg("http: terminal closed");
}

static int video_on(void *ctx, int op, uint8_t *d, size_t n)
{
    struct vrx_shm *shm = ctx;
    if (op == 1 && n == 3 && !memcmp(d, "idr", 3)) shm->want_idr = 1;
    return 0;
}

static void api_video(req_t *r)
{
    struct vrx_shm *shm = MAP_FAILED;
    int f = open(SHM, O_RDWR | O_CLOEXEC);
    struct stat st;
    if (f >= 0 && fstat(f, &st) == 0 && st.st_size >= (off_t)sizeof(struct vrx_shm))
        shm = mmap(NULL, sizeof(struct vrx_shm), PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    if (f >= 0) close(f);
    if (shm == MAP_FAILED || shm->magic != VRX_SHM_MAGIC) {
        http_error(r->fd, 503, "no video: the webcam encoder runs only in the USB modes with the webcam");
        return;
    }
    uint8_t *fb = malloc(12 + VRX_SLOT_MAX);
    ws_t *w = ws_start(r);
    if (!fb || !w || ws_handshake(r) < 0) { free(fb); free(w); return; }
    lg("http: video viewer connected");
    uint32_t next = shm->written, frames = 0;
    int need_key = 1;
    shm->want_idr = 1;
    int alive = ws_parse(w, video_on, shm) == 0;
    while (alive) {
        shm->want_ms = (uint64_t)mono_ms(); /* heartbeat: keeps the producer encoding */
        struct pollfd pf = {r->fd, POLLIN, 0};
        if (poll(&pf, 1, 5) > 0 && ws_pump(w, video_on, shm) < 0) break;
        for (;;) { /* send every frame written since the last pass, in order */
            uint32_t written = shm->written;
            if (written == next) break;
            if (written - next >= VRX_SLOTS - 1) { /* fell behind: resync on a keyframe */
                next = written - 1;
                need_key = 1;
                shm->want_idr = 1;
            }
            struct vrx_slot *s = &shm->slot[next % VRX_SLOTS];
            uint32_t want = next + 1;
            if (s->seq != want) { next++; continue; }
            __sync_synchronize();
            uint32_t len = s->len, key = s->key, fw = s->width, fh = s->height;
            if (len > VRX_SLOT_MAX || (need_key && !key)) { next++; continue; }
            memcpy(fb + 12, shm->data[next % VRX_SLOTS], len);
            __sync_synchronize();
            if (s->seq != want) { next++; continue; } /* overwritten meanwhile */
            next++;
            need_key = 0;
            uint8_t hd[12] = {(uint8_t)want, (uint8_t)(want >> 8), (uint8_t)(want >> 16), (uint8_t)(want >> 24),
                              (uint8_t)fw, (uint8_t)(fw >> 8), (uint8_t)fh, (uint8_t)(fh >> 8), (uint8_t)(key ? 1 : 0), 0, 0, 0};
            memcpy(fb, hd, 12);
            if (ws_send(r->fd, 2, fb, 12 + len) < 0) { alive = 0; break; }
            frames++;
        }
    }
    ws_send(r->fd, 8, "\x03\xe8", 2);
    lg("http: video viewer disconnected (%u frames sent)", frames);
    free(fb);
    free(w);
}

static void handle_conn(int fd)
{
    struct timeval tv = {30, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    int one = 1, idle = 20, intvl = 5, cnt = 3; /* notice an unplugged client within ~35 s */
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    req_t *r = calloc(1, sizeof(req_t));
    if (!r) return;
    r->fd = fd;
    if (read_request(r) < 0) { http_error(fd, 400, "bad request"); free(r); return; }
    const char *m = r->method, *p = r->path;
    if (!strcmp(m, "OPTIONS")) /* CORS / private-network preflight */
        http_head(fd, 204, NULL, 0, "Access-Control-Allow-Methods: GET, PUT, POST, DELETE, OPTIONS\r\n"
                                    "Access-Control-Allow-Headers: Content-Type\r\n"
                                    "Access-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n");
    else if (!strcmp(p, "/api/hello")) {
        static const char j[] = "{\"name\":\"vrxmod_agent\",\"version\":\"" AGENT_VERSION "\"}\n";
        http_body(fd, 200, "application/json", j, sizeof(j) - 1);
    } else if (!token_ok(r)) {
        lg("http: refused %s %s (missing or wrong token)", m, p);
        http_error(fd, 403, "missing or wrong token");
    } else if (!strcmp(p, "/api/status") || !strcmp(p, "/api/dump")) {
        buf_t b = {0};
        build_reply(p + 5, &b);
        http_body(fd, 200, "application/octet-stream", b.p ? b.p : "", b.n);
        free(b.p);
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

static int peer_ok(const struct sockaddr_in *a)
{
    uint32_t ip = ntohl(a->sin_addr.s_addr);
    return (ip >> 24) == 127 || (ip >> 8) == 0xC0A803; /* 127.0.0.0/8, 192.168.3.0/24 */
}

static int open_listener(void)
{
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)http_port);
    a.sin_addr.s_addr = htonl(INADDR_ANY); /* clients are checked in accept_conns */
    if (bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(fd, 8) < 0) {
        static int warned;
        if (!warned++) lg("http: cannot listen on port %d (%s), retrying every 5 s", http_port, strerror(errno));
        close(fd);
        return -1;
    }
    listen_fd = fd;
    lg("http: listening on port %d", http_port);
    return 0;
}

static void accept_conns(void)
{
    for (;;) {
        struct sockaddr_in a;
        socklen_t al = sizeof(a);
        int c = accept4(listen_fd, (struct sockaddr *)&a, &al, SOCK_CLOEXEC);
        if (c < 0) return;
        if (a.sin_family != AF_INET || !peer_ok(&a)) {
            lg("http: refused a connection from %s", inet_ntoa(a.sin_addr));
            close(c);
            continue;
        }
        if (nchild >= MAX_CHILD) {
            http_error(c, 503, "busy: too many connections");
            close(c);
            continue;
        }
        pid_t pid = fork();
        if (pid == 0) {
            close(listen_fd);
            if (ino_fd >= 0) close(ino_fd);
            if (lock_fd >= 0) close(lock_fd); /* the parent's copy keeps the lock */
            handle_conn(c);
            shutdown(c, SHUT_WR);
            close(c);
            _exit(0);
        }
        if (pid > 0) nchild++;
        close(c);
    }
}

static void make_token(void)
{
    unsigned char rnd[16] = {0};
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0 || read(fd, rnd, sizeof(rnd)) != (ssize_t)sizeof(rnd)) {
        /* should not happen; still unpredictable enough to stop drive-by web pages */
        uint64_t x = (uint64_t)mono_ms() * 6364136223846793005ULL ^ (uint64_t)getpid() << 32 ^ (uint64_t)time(NULL);
        for (int i = 0; i < 16; i++) { x = x * 6364136223846793005ULL + 1442695040888963407ULL; rnd[i] ^= (unsigned char)(x >> 56); }
    }
    if (fd >= 0) close(fd);
    for (int i = 0; i < 16; i++) snprintf(token + 2 * i, 3, "%02x", rnd[i]);
    char path[256];
    snprintf(path, sizeof(path), "%s/token", VL);
    int t = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (t >= 0) {
        fchmod(t, 0600);
        if (write(t, token, 32) != 32) { /* the serial status reply still has it */ }
        close(t);
    }
}

/* ---- main loop ---- */

static char req_name[128];

static int setup_inotify(void)
{
    char dir[256];
    snprintf(dir, sizeof(dir), "%s", REQ);
    char *s = strrchr(dir, '/');
    if (!s) return -1;
    snprintf(req_name, sizeof(req_name), "%s", s + 1);
    if (s == dir) s[1] = 0;
    else *s = 0;
    int fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (fd < 0) return -1;
    if (inotify_add_watch(fd, dir, IN_CREATE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_TO) < 0) { close(fd); return -1; }
    return fd;
}

/* 1 if an event concerns the request file */
static int drain_inotify(void)
{
    char b[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    int hit = 0;
    ssize_t k;
    while ((k = read(ino_fd, b, sizeof(b))) > 0)
        for (char *p = b; p < b + k;) {
            struct inotify_event *e = (struct inotify_event *)p;
            if ((e->mask & IN_Q_OVERFLOW) || (e->len && !strcmp(e->name, req_name))) hit = 1;
            p += sizeof(*e) + e->len;
        }
    return hit;
}

int main(void)
{
    const char *v;
    if ((v = getenv("VRXMOD_VM"))) VM = v;
    if ((v = getenv("VRXMOD_VL"))) VL = v;
    if ((v = getenv("VRXMOD_REQ"))) REQ = v;
    if ((v = getenv("VRXMOD_TTY"))) TTY = v;
    if ((v = getenv("VRXMOD_SHM"))) SHM = v;
    if ((v = getenv("VRXMOD_HTTP_PORT"))) http_port = atoi(v);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    mkdir(VL, 0755);

    char path[256];
    snprintf(path, sizeof(path), "%s/agent.lock", VL);
    lock_fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (lock_fd < 0 || flock(lock_fd, LOCK_EX | LOCK_NB) < 0) return 0; /* already running */

    make_token();
    lg("vrxmod_agent %s started (pid %d)", AGENT_VERSION, (int)getpid());
    watch_procs(1, 1);
    ino_fd = setup_inotify();
    if (ino_fd < 0) lg("inotify unavailable: checking for requests every 200 ms");
    int64_t last_watch = mono_ms(), last_full = last_watch, last_trim = 0, next_listen = 0;
    check_request(); /* one may be waiting already */
    for (;;) {
        int64_t now = mono_ms();
        if (http_port > 0 && listen_fd < 0 && now >= next_listen && open_listener() < 0) next_listen = now + 5000;
        struct pollfd pf[2];
        int np = 0, li = -1, ii = -1;
        if (listen_fd >= 0) { li = np; pf[np++] = (struct pollfd){listen_fd, POLLIN, 0}; }
        if (ino_fd >= 0) { ii = np; pf[np++] = (struct pollfd){ino_fd, POLLIN, 0}; }
        int req_event = ino_fd < 0; /* without inotify: check at every wake-up */
        if (poll(pf, (nfds_t)np, ino_fd >= 0 ? 1000 : 200) > 0) {
            if (ii >= 0 && (pf[ii].revents & POLLIN)) req_event |= drain_inotify();
            if (li >= 0 && (pf[li].revents & POLLIN)) accept_conns();
        }
        while (waitpid(-1, NULL, WNOHANG) > 0) nchild--;
        now = mono_ms();
        if (now - last_watch >= 1000) {
            last_watch = now;
            int full = now - last_full >= 10000;
            if (full) last_full = now;
            watch_procs(full, 0);
            req_event = 1; /* safety net: look for a request once a second anyway (one stat) */
        }
        if (req_event) check_request();
        if (now - last_trim >= 10000) { last_trim = now; trim_logs(); }
    }
}
