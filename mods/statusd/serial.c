/*
 * serial.c - status requests over the USB serial port, through the Caddx updater.
 *
 * The updater (ar_fpv_upgrade) owns the serial port (/dev/ttyGS0) and can only write files;
 * it has no command that returns file contents. So the web app (or tools/device/vrx_http.py) asks
 * for the status like this, and the updater itself is never modified or restarted:
 *
 *   1. it uploads the request file /tmp/mods/req/status with the updater's normal upload
 *      commands (0x72, 0x73, 0x74). Content: "mods-req 1 <hex nonce>\n<status|dump>\nend\n".
 *      statusd creates the folder /tmp/mods/req at start, and nothing else goes in it. So the
 *      folder watch below wakes statusd only for requests, and on a VRX without statusd the
 *      updater can't open the file and doesn't answer: the app takes that as "no statusd";
 *   2. statusd notices the file (inotify), waits 300 ms so the updater's own reply to the
 *      last upload chunk goes out first, and deletes the request;
 *   3. it writes the answer straight to the same serial port:
 *        "\r\nVMRSP1 <nonce> <payload bytes> <crc32 hex>\r\n"
 *        <payload in base64, CRLF every 76 characters>
 *        "\r\nVMEND <nonce>\r\n"
 *      ASCII only, so the tty's output processing can't alter it. The payload is described
 *      in status.c (reply_build).
 *
 * The app sends nothing while it waits, so the updater stays idle meanwhile. The nonce lets
 * the app ignore a late answer to an earlier request.
 * Full protocol notes: docs/mods/statusd.md, "Serial status".
 */
#include "statusd.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

#define REQ_MAX 256 /* a valid request is far smaller; anything larger is junk */

static char req_name[128]; /* file name part of cfg.req, to filter inotify events */
static int ino_fd = -1;     /* the inotify watch, -1 without inotify */

int serial_watch_init(void)
{
    /* watch the folder (the file doesn't exist yet): creation, writes, renames into it */
    char dir[256];
    snprintf(dir, sizeof(dir), "%s", cfg.req);
    char *s = strrchr(dir, '/');
    if (!s) return -1;
    snprintf(req_name, sizeof(req_name), "%s", s + 1);
    if (s == dir) s[1] = 0; /* file in "/": keep the slash */
    else *s = 0;
    if (mkdir(dir, 0755) < 0 && errno != EEXIST) log_msg("cannot create %s: %s", dir, strerror(errno));
    int fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (fd < 0) return -1;
    if (inotify_add_watch(fd, dir, IN_CREATE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_TO) < 0) {
        close(fd);
        return -1;
    }
    ino_fd = fd;
    return fd;
}

int serial_watch_drain(void)
{
    char b[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    int hit = 0;
    ssize_t k;
    while ((k = read(ino_fd, b, sizeof(b))) > 0)
        for (char *p = b; p < b + k;) { /* variable-length records: header + name */
            struct inotify_event *e = (struct inotify_event *)p;
            if ((e->mask & IN_Q_OVERFLOW) || (e->len && !strcmp(e->name, req_name))) hit = 1;
            p += sizeof(*e) + e->len;
        }
    return hit;
}

/* Parses "mods-req 1 <nonce>\n<cmd>\nend\n" (modifies t). Returns 1 with nonce (hex
 * digits only) and cmd ("status" or "dump") filled in, 0 if incomplete or invalid. */
static int parse_req(char *t, char nonce[24], char cmd[16])
{
    char *l1 = strtok(t, "\n"), *l2 = strtok(NULL, "\n"), *l3 = strtok(NULL, "\n");
    if (!l1 || !l2 || !l3 || strcmp(l3, "end")) return 0;
    if (sscanf(l1, "mods-req 1 %23s", nonce) != 1) return 0;
    for (char *c = nonce; *c; c++)
        if (!isxdigit((unsigned char)*c)) return 0;
    if (strcmp(l2, "status") && strcmp(l2, "dump")) return 0;
    snprintf(cmd, 16, "%s", l2);
    return 1;
}

/* Frames the payload (header line, base64, end line) and writes it to the serial port. */
static void send_reply(const char *nonce, const buf_t *payload)
{
    buf_t o = {0};
    const char *s = payload->p ? payload->p : "";
    buf_printf(&o, "\r\nVMRSP1 %s %zu %08x\r\n", nonce, payload->n, crc32_update(0, s, payload->n));
    base64_encode(s, payload->n, &o, 1);
    buf_printf(&o, "\r\nVMEND %s\r\n", nonce);

    /* O_NOCTTY: never become the port's controlling process; O_NONBLOCK + write_all: never
       hang if the host stops reading (gives up after 15 s) */
    int fd = open(cfg.tty, O_WRONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) log_msg("cannot open %s: %s", cfg.tty, strerror(errno));
    else {
        if (write_all(fd, o.p, o.n, mono_ms() + 15000) < 0)
            log_msg("reply %s not fully sent (%s)", nonce, strerror(errno));
        close(fd);
    }
    buf_free(&o);
}

void serial_check_request(void)
{
    static int64_t seen_ms; /* when the current request file was first seen, 0 = none */
    struct stat st;
    if (stat(cfg.req, &st) < 0) {
        seen_ms = 0;
        return;
    }
    if (!seen_ms) seen_ms = mono_ms();

    char t[REQ_MAX + 1] = {0}, nonce[24] = {0}, cmd[16] = {0};
    int ok = 0;
    if (st.st_size > 0 && st.st_size <= REQ_MAX) {
        int fd = open(cfg.req, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            ssize_t r = read(fd, t, REQ_MAX);
            close(fd);
            ok = r > 0 && t[r - 1] == '\n' && parse_req(t, nonce, cmd);
        }
    }
    if (!ok) {
        /* still being uploaded, or junk: drop it if it never completes */
        if (mono_ms() - seen_ms > 10000 || st.st_size > REQ_MAX) {
            unlink(cfg.req);
            seen_ms = 0;
            log_msg("dropped an invalid request file");
        }
        return;
    }
    /* the updater replies to the last data chunk right after writing it: let that go first */
    usleep(300000);
    unlink(cfg.req);
    seen_ms = 0;
    buf_t p = {0};
    reply_build(cmd, &p);
    send_reply(nonce, &p);
    log_msg("answered %s request %s (%zu bytes)", cmd, nonce, p.n);
    buf_free(&p);
}
