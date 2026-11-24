/*
 * vrxmod_agent - status and log reader for the Ascent VRX USB Mod (web-app install).
 *
 * Started at every boot by the boot hook in fpv_gnd_run.sh. It:
 *  1. answers status/log requests from the web app. The Caddx updater on the USB serial port
 *     (ar_fpv_upgrade) can only write files, so the app uploads a request to /tmp/vrxmod_req
 *     with it. This agent notices the file, waits until the updater has sent its own reply,
 *     deletes the request and writes the answer straight to the same serial port (/dev/ttyGS0).
 *     The app sends nothing while it waits, so the updater stays idle meanwhile. The updater
 *     itself is not modified or restarted.
 *  2. keeps the RAM logs in /tmp/vrxmod small (cut back to the newest 48 KB above 96 KB);
 *  3. logs when the processes of the mod (and ar_ldy_gnd) start and exit (agent.log).
 *
 * It only reads a fixed list of files, runs no commands, and writes only /tmp/vrxmod/agent.log,
 * the RAM logs it trims, and the serial port.
 *
 * Request (uploaded file):  "vrxmod-req 1 <nonce>\n<status|dump>\nend\n"
 * Reply (on the serial port, ASCII only, so tty output processing can't alter it):
 *   "\r\nVMRSP1 <nonce> <payload bytes> <crc32 hex>\r\n" <base64 payload, CRLF every 76 chars>
 *   "\r\nVMEND <nonce>\r\n"
 * Payload: "@file <name> <bytes sent> <file size>\n<bytes>\n" per file, "@missing <name>\n" for
 * absent ones. The first file is "status" (key=value lines).
 *
 * Paths can be overridden for testing: VRXMOD_VM, VRXMOD_VL, VRXMOD_REQ, VRXMOD_TTY.
 *
 * Build: python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -s -o vrxmod_agent vrxmod_agent.c
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define AGENT_VERSION "1"
#define LOG_MAX  (96 * 1024) /* a RAM log above this ... */
#define LOG_KEEP (48 * 1024) /* ... is cut back to its newest LOG_KEEP bytes */
#define FILE_MAX (64 * 1024) /* newest bytes of one file in a reply */
#define REQ_MAX  256

static const char *VM = "/usrdata/fpv", *VL = "/tmp/vrxmod", *REQ = "/tmp/vrxmod_req", *TTY = "/dev/ttyGS0";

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
    int fd = open(path, O_RDONLY);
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

static uint32_t crc32_of(const unsigned char *d, size_t n)
{
    static uint32_t t[256];
    if (!t[1])
        for (uint32_t i = 0; i < 256; i++) {
            uint32_t c = i;
            for (int k = 0; k < 8; k++) c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
            t[i] = c;
        }
    uint32_t c = 0xffffffffu;
    for (size_t i = 0; i < n; i++) c = t[(c ^ d[i]) & 0xff] ^ (c >> 8);
    return c ^ 0xffffffffu;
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
        int fd = open(path, O_RDONLY);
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

/* logs processes that started or exited since the last call */
static void watch_procs(int first)
{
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
    meminfo(b);
}

/* ---- requests ---- */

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
    static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    buf_t o = {0};
    const unsigned char *s = (const unsigned char *)(payload->p ? payload->p : "");
    putf(&o, "\r\nVMRSP1 %s %zu %08x\r\n", nonce, payload->n, crc32_of(s, payload->n));
    size_t col = 0;
    for (size_t i = 0; i < payload->n; i += 3) {
        uint32_t v = (uint32_t)s[i] << 16;
        if (i + 1 < payload->n) v |= (uint32_t)s[i + 1] << 8;
        if (i + 2 < payload->n) v |= s[i + 2];
        char q[4] = {b64[v >> 18 & 63], b64[v >> 12 & 63], i + 1 < payload->n ? b64[v >> 6 & 63] : '=', i + 2 < payload->n ? b64[v & 63] : '='};
        put(&o, q, 4);
        if ((col += 4) >= 76) { put(&o, "\r\n", 2); col = 0; }
    }
    putf(&o, "\r\nVMEND %s\r\n", nonce);

    int fd = open(TTY, O_WRONLY | O_NOCTTY | O_NONBLOCK);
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
        int fd = open(REQ, O_RDONLY);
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
        int fd = open(path, O_RDWR);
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

int main(void)
{
    const char *v;
    if ((v = getenv("VRXMOD_VM"))) VM = v;
    if ((v = getenv("VRXMOD_VL"))) VL = v;
    if ((v = getenv("VRXMOD_REQ"))) REQ = v;
    if ((v = getenv("VRXMOD_TTY"))) TTY = v;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    mkdir(VL, 0755);

    char path[256];
    snprintf(path, sizeof(path), "%s/agent.lock", VL);
    int lock = open(path, O_RDWR | O_CREAT, 0644);
    if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) < 0) return 0; /* already running */

    lg("vrxmod_agent %s started (pid %d)", AGENT_VERSION, (int)getpid());
    watch_procs(1);
    int64_t last_watch = mono_ms(), last_trim = 0;
    for (;;) {
        usleep(200000);
        check_request();
        int64_t now = mono_ms();
        if (now - last_watch >= 1000) { last_watch = now; watch_procs(0); }
        if (now - last_trim >= 10000) { last_trim = now; trim_logs(); }
    }
}
