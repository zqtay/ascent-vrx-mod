/*
 * main.c - statusd: start-up and main loop.
 *
 * statusd answers the web app's status/log requests over the USB serial port (serial.c) and
 * does the mod's housekeeping: it keeps the RAM logs small and logs process starts and exits.
 * It's the daemon the app needs to see the mod at all, so the app always installs it.
 *
 * The main loop stays small and never does slow work:
 *   - it waits (poll) for an inotify event on the serial request file, and wakes up once a
 *     second for housekeeping;
 *   - a serial status request is answered here directly (it takes well under a second).
 * Measured on the VRX: 0.067% of one CPU core while idle, 1 wake-up per second.
 */
#include "statusd.h"

#include <stdio.h>
#include <unistd.h>

const char *prog_name = "statusd";

int main(void)
{
    mods_setup();
    if (take_lock() < 0) return 0; /* already running: nothing to do */

    log_msg("statusd %s started (pid %d)", MODS_VERSION, (int)getpid());
    procs_watch(1, 1);
    cpu_sample();
    int ino_fd = serial_watch_init();
    if (ino_fd < 0) log_msg("inotify unavailable: checking for requests every 200 ms");

    int64_t last_watch = mono_ms(), last_full = last_watch, last_trim = 0;
    serial_check_request(); /* a request may be waiting already */

    for (;;) {
        /* sleep until a change in the request folder, or the 1 s tick */
        int check_req = ino_fd < 0; /* without inotify: look at every wake-up */
        struct pollfd pf = {ino_fd, POLLIN, 0};
        if (poll(&pf, ino_fd >= 0 ? 1 : 0, ino_fd >= 0 ? 1000 : 200) > 0 && (pf.revents & POLLIN))
            check_req |= serial_watch_drain();

        /* housekeeping */
        int64_t now = mono_ms();
        if (now - last_watch >= 1000) {
            last_watch = now;
            int full = now - last_full >= 10000; /* full /proc rescan every 10 s */
            if (full) last_full = now;
            procs_watch(full, 0);
            cpu_sample(); /* for the status's CPU use (last 10 s) */
            check_req = 1; /* safety net: look for a request once a second anyway (one stat) */
        }
        if (check_req) serial_check_request();
        if (now - last_trim >= 10000) {
            last_trim = now;
            logs_trim();
        }
    }
}
