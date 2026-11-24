/*
 * util.c - small helpers used throughout the agent: time, a growable buffer, file reading,
 * writing with a deadline, and signal reset for child processes.
 */
#include "agent.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

int64_t mono_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

void uptime_str(char *out, size_t n)
{
    snprintf(out, n, "?");
    FILE *f = fopen("/proc/uptime", "r");
    if (!f) return;
    if (fscanf(f, "%31s", out) != 1) snprintf(out, n, "?");
    fclose(f);
}

void buf_put(buf_t *b, const void *d, size_t n)
{
    if (b->n + n + 1 > b->cap) { /* grow by doubling; +1 for the trailing 0 byte */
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

void buf_printf(buf_t *b, const char *fmt, ...)
{
    char tmp[512]; /* longer output is cut: only used for short lines */
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n > 0) buf_put(b, tmp, (size_t)n < sizeof(tmp) ? (size_t)n : sizeof(tmp) - 1);
}

void buf_free(buf_t *b)
{
    free(b->p);
    b->p = NULL;
    b->n = b->cap = 0;
}

long read_tail(const char *path, size_t max, buf_t *out)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
        close(fd);
        return -1;
    }
    off_t start = st.st_size > (off_t)max ? st.st_size - (off_t)max : 0;
    char tmp[4096];
    ssize_t r;
    size_t got = 0;
    /* pread from a fixed start: other processes may append meanwhile; we take max bytes */
    while (got < max && (r = pread(fd, tmp, sizeof(tmp), start + (off_t)got)) > 0) {
        size_t k = (size_t)r;
        if (got + k > max) k = max - got;
        buf_put(out, tmp, k);
        got += k;
    }
    close(fd);
    return (long)st.st_size;
}

int write_all(int fd, const void *p, size_t n, int64_t deadline_ms)
{
    const char *c = p;
    while (n) {
        ssize_t w = write(fd, c, n);
        if (w > 0) {
            c += w;
            n -= (size_t)w;
            continue;
        }
        if (w < 0 && errno != EAGAIN && errno != EINTR) return -1;
        int left = (int)(deadline_ms - mono_ms());
        if (left <= 0) return -1;
        struct pollfd pf = {fd, POLLOUT, 0}; /* wait until fd can take more */
        poll(&pf, 1, left < 500 ? left : 500);
    }
    return 0;
}

void reset_signals(void)
{
    sigset_t s;
    sigemptyset(&s);
    sigprocmask(SIG_SETMASK, &s, NULL);
    for (int i = 1; i < 32; i++)
        if (i != SIGKILL && i != SIGSTOP) signal(i, SIG_DFL);
}
