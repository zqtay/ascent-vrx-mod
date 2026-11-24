/*
 * LD_PRELOAD helper for the Caddx Ascent VRX (firmware 18.21.10, ar_ldy_gnd).
 *
 * ar_ldy_gnd contains a complete RTSP server (rtsp://<ip>/live.ch01) whose entry point
 * main_rtsp() at 0x4501b8 is never called in the ground-unit build. This library, when
 * preloaded into ar_ldy_gnd, waits a few seconds and calls it from a background thread.
 *
 * Safety: does nothing unless the process is ar_ldy_gnd AND the code at 0x4501b8 matches
 * the expected instructions of main_rtsp from 18.21.10.
 *
 * Log: /tmp/vrxmod/rtsp.log (web-app install; the folder is created by the boot hook), else stderr.
 *
 * Build: python -m ziglang cc -target aarch64-linux-gnu.2.25 -shared -fPIC -O2 -o librtsp_start.so rtsp_start.c -lpthread
 */
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define MAIN_RTSP_ADDR 0x4501b8UL

/* first 4 instructions of main_rtsp in 18.21.10:
 *   stp x29, x30, [sp, #-0x10]! ; mov x29, sp ; adrp x0, 0x5df000 ; add x2, x0, #0x848 */
static const unsigned int expected[4] = {0xa9bf7bfd, 0x910003fd, 0xf0000c60, 0x91212002};

static void lg(const char *fmt, ...)
{
    FILE *f = fopen("/tmp/vrxmod/rtsp.log", "a");
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    va_list ap;
    va_start(ap, fmt);
    FILE *o = f ? f : stderr;
    fprintf(o, "[%ld.%03ld] [rtsp_start] ", (long)t.tv_sec, t.tv_nsec / 1000000);
    vfprintf(o, fmt, ap);
    fputc('\n', o);
    va_end(ap);
    if (f) fclose(f);
}

static void *starter(void *arg)
{
    (void)arg;
    lg("loaded into ar_ldy_gnd (pid %d), starting the RTSP server in 8 s", (int)getpid());
    sleep(8); /* let ar_ldy_gnd finish its own MPI / video initialisation first */
    const unsigned int *code = (const unsigned int *)MAIN_RTSP_ADDR;
    if (memcmp(code, expected, sizeof(expected)) != 0) {
        lg("main_rtsp signature mismatch (%08x %08x %08x %08x), not starting", code[0], code[1], code[2], code[3]);
        return NULL;
    }
    lg("calling main_rtsp() -> rtsp://192.168.3.102/live.ch01");
    int rc = ((int (*)(void))MAIN_RTSP_ADDR)();
    lg("main_rtsp() returned %d: the RTSP server has stopped", rc);
    return NULL;
}

__attribute__((constructor)) static void rtsp_start_init(void)
{
    char exe[256] = {0};
    ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (n <= 0 || !strstr(exe, "ar_ldy_gnd"))
        return; /* only act inside ar_ldy_gnd, never in nice/sh/etc. */
    pthread_t t;
    if (pthread_create(&t, NULL, starter, NULL) == 0)
        pthread_detach(t);
}
