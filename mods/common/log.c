/*
 * log.c - each daemon's own log (/tmp/mods/<prog_name>.log) and the size limit of all RAM logs.
 *
 * The RAM logs in /tmp/mods are written by several programs of the mod: the boot hook
 * (boot.log), the daemons (statusd.log, rtspd.log, remoted.log), the webcam start script and
 * streamer (uvc.log), the frame tap in ar_ldy_gnd (vo_tap.log), the DHCP server (dhcpd.log),
 * the crash collector (crashd.log) and the fan controller (fan.log). /tmp is RAM, so statusd
 * keeps each of them small. All writers append (O_APPEND), which is what makes trimming in
 * place safe: after the file is cut, they simply continue at the new end.
 */
#include "common.h"

#include <dirent.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define LOG_MAX (96 * 1024)  /* a RAM log above this ... */
#define LOG_KEEP (48 * 1024) /* ... is cut back to its newest LOG_KEEP bytes */

void log_msg(const char *fmt, ...)
{
    /* opened and closed per line: the daemons' child processes log too, and appends of
       one short line from several processes don't mix */
    char path[256], up[32];
    snprintf(path, sizeof(path), "%s/%s.log", cfg.ram_dir, prog_name);
    FILE *f = fopen(path, "a");
    if (!f) return;
    uptime_str(up, sizeof(up));
    fprintf(f, "[%s] ", up);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

/* Cuts one open log file back to its newest LOG_KEEP bytes, starting at a whole line, with a
 * note on the first line. */
static void trim_one(int fd, off_t size)
{
    char *keep = malloc(LOG_KEEP);
    ssize_t r = keep ? pread(fd, keep, LOG_KEEP, size - LOG_KEEP) : -1;
    if (r > 0) {
        char *nl = memchr(keep, '\n', (size_t)r); /* skip the partial first line */
        size_t off = nl ? (size_t)(nl - keep) + 1 : 0;
        static const char note[] = "[older lines removed by the mod\'s statusd]\n";
        if (ftruncate(fd, 0) == 0) {
            if (pwrite(fd, note, sizeof(note) - 1, 0) < 0 ||
                pwrite(fd, keep + off, (size_t)r - off, sizeof(note) - 1) < 0) { /* best effort */ }
        }
    }
    free(keep);
}

void logs_trim(void)
{
    DIR *d = opendir(cfg.ram_dir);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        size_t n = strlen(e->d_name);
        if (n < 5 || strcmp(e->d_name + n - 4, ".log")) continue;
        char path[512];
        snprintf(path, sizeof(path), "%s/%s", cfg.ram_dir, e->d_name);
        int fd = open(path, O_RDWR | O_CLOEXEC);
        if (fd < 0) continue;
        struct stat st;
        if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > LOG_MAX) trim_one(fd, st.st_size);
        close(fd);
    }
    closedir(d);
}
