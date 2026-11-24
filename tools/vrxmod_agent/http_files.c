/*
 * http_files.c - /api/file: read, write and delete files on the VRX.
 *
 *   GET    /api/file?path=/abs              file contents (regular files only)
 *   PUT    /api/file?path=/abs[&mode=755]   body becomes the file (atomic replace)
 *   DELETE /api/file?path=/abs              delete the file
 *
 * Paths must be absolute. There is no path restriction: the agent runs as root, and the token
 * holder can already run any command (/api/exec), so a restriction here would add nothing.
 */
#include "http.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define PUT_MAX (64LL * 1024 * 1024)       /* largest upload */
#define PROC_READ_MAX (16 * 1024 * 1024)   /* cap for files that report size 0 */

/* Reads the path= parameter into path. Sends a 400 reply and returns -1 if it is missing,
 * invalid or not absolute. */
static int get_path(http_req *r, char *path, size_t cap)
{
    if (http_query(r->query, "path", path, cap) != 1 || path[0] != '/') {
        http_error(r->fd, 400, "path= must be an absolute path");
        return -1;
    }
    return 0;
}

void api_file_get(http_req *r)
{
    char path[1024];
    if (get_path(r, path, sizeof(path)) < 0) return;
    /* O_NONBLOCK: opening a FIFO must not hang; we refuse anything but regular files anyway */
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        http_error_errno(r->fd, path, errno);
        return;
    }
    struct stat st;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
        close(fd);
        http_error(r->fd, 400, S_ISDIR(st.st_mode) ? "is a directory" : "not a regular file");
        return;
    }
    char b[65536];
    if (st.st_size > 0) {
        /* stream it: the size is known, so the client can tell if the body comes up short
           (e.g. the file shrank while being sent) */
        http_head(r->fd, 200, "application/octet-stream", (long long)st.st_size, NULL);
        for (off_t left = st.st_size; left > 0;) {
            ssize_t k = read(fd, b, left < (off_t)sizeof(b) ? (size_t)left : sizeof(b));
            if (k <= 0 || send_all(r->fd, b, (size_t)k, 0) < 0) break;
            left -= k;
        }
    } else {
        /* /proc and /sys files report size 0 but have content: read to the end first */
        buf_t d = {0};
        ssize_t k;
        while (d.n < PROC_READ_MAX && (k = read(fd, b, sizeof(b))) > 0) buf_put(&d, b, (size_t)k);
        http_reply(r->fd, 200, "application/octet-stream", d.p ? d.p : "", d.n);
        buf_free(&d);
    }
    close(fd);
}

/* fsync of the folder that contains path, so a rename in it is on flash too. */
static void fsync_dir(const char *path)
{
    char dir[1024];
    snprintf(dir, sizeof(dir), "%s", path);
    char *s = strrchr(dir, '/');
    if (!s) return;
    if (s == dir) s[1] = 0;
    else *s = 0;
    int fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd >= 0) {
        fsync(fd);
        close(fd);
    }
}

void api_file_put(http_req *r)
{
    /* The body goes to "<path>.vrxmod_part" first, then is renamed over the target. A rename
     * is atomic: readers see the old or the new file, never half of one, and a program or
     * library that is running keeps its (old) copy until it exits. An interrupted upload
     * leaves the target untouched. */
    char path[1024], tmp[1100], ms[16];
    if (get_path(r, path, sizeof(path)) < 0) return;
    if (r->clen < 0) {
        http_error(r->fd, 400, "Content-Length required");
        return;
    }
    if (r->clen > PUT_MAX) {
        http_error(r->fd, 413, "file too large (max 64 MB)");
        return;
    }

    /* mode: as given (octal), else that of the file being replaced, else 644 */
    long mode = -1;
    if (http_query(r->query, "mode", ms, sizeof(ms)) == 1) {
        char *end;
        mode = strtol(ms, &end, 8);
        if (*end || mode < 0 || mode > 07777) {
            http_error(r->fd, 400, "mode= must be octal, e.g. 755");
            return;
        }
    }
    struct stat old;
    if (mode < 0 && stat(path, &old) == 0 && S_ISREG(old.st_mode)) mode = old.st_mode & 07777;

    snprintf(tmp, sizeof(tmp), "%s.vrxmod_part", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) {
        http_error_errno(r->fd, tmp, errno);
        return;
    }

    /* copy the body, computing its CRC-32 for the reply; keep reading after a write error
       so the client gets the error reply instead of a broken connection */
    char b[65536];
    long long got = 0;
    uint32_t crc = 0;
    int werr = 0;
    while (got < r->clen) {
        size_t want = r->clen - got < (long long)sizeof(b) ? (size_t)(r->clen - got) : sizeof(b);
        ssize_t k = http_body_read(r, b, want);
        if (k <= 0) break;
        if (!werr && write_all(fd, b, (size_t)k, mono_ms() + 30000) < 0) werr = errno ? errno : EIO;
        crc = crc32_update(crc, b, (size_t)k);
        got += k;
    }
    if (!werr && mode >= 0 && fchmod(fd, (mode_t)mode) < 0) werr = errno;
    if (!werr && fsync(fd) < 0) werr = errno; /* on flash before the rename makes it visible */
    close(fd);
    if (got != r->clen || werr) {
        unlink(tmp);
        if (werr) http_error_errno(r->fd, "write", werr);
        else http_error(r->fd, 400, "upload incomplete");
        return;
    }
    if (rename(tmp, path) < 0) {
        int e = errno;
        unlink(tmp);
        http_error_errno(r->fd, "rename", e);
        return;
    }
    fsync_dir(path);
    log_msg("http: wrote %s (%lld bytes)", path, got);
    char j[128];
    int n = snprintf(j, sizeof(j), "{\"size\":%lld,\"crc32\":\"%08x\"}\n", got, crc);
    http_reply(r->fd, 200, "application/json", j, (size_t)n);
}

void api_file_delete(http_req *r)
{
    char path[1024];
    if (get_path(r, path, sizeof(path)) < 0) return;
    if (unlink(path) < 0) { /* files only; folders need /api/exec ("rm -r") */
        http_error_errno(r->fd, path, errno);
        return;
    }
    log_msg("http: deleted %s", path);
    static const char j[] = "{\"deleted\":true}\n";
    http_reply(r->fd, 200, "application/json", j, sizeof(j) - 1);
}
