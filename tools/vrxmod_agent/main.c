/*
 * main.c - start-up and main loop of vrxmod_agent.
 *
 * The main process stays small and never does slow work itself:
 *   - it waits (poll) for a new network connection or an inotify event on the serial request
 *     file, and wakes up once a second for housekeeping;
 *   - network connections are handed to child processes (net.c), so a slow or crashing request
 *     can't hold up the serial status path;
 *   - a serial status request is answered here directly (it takes well under a second).
 * Measured on the VRX: 0.044% of one CPU core while idle, 1 wake-up per second.
 */
#include "agent.h"

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../uvc/vrx_shm.h"

struct agent_config cfg = {
    .vm = "/usrdata/fpv",
    .vl = "/tmp/vrxmod",
    .req = "/tmp/vrxmod_req",
    .tty = "/dev/ttyGS0",
    .shm = VRX_SHM_PATH,
    .http_port = 8080,
};

int lock_fd = -1, ino_fd = -1;

/* Applies the VRXMOD_* environment overrides (for testing). */
static void config_from_env(void)
{
    const char *v;
    if ((v = getenv("VRXMOD_VM"))) cfg.vm = v;
    if ((v = getenv("VRXMOD_VL"))) cfg.vl = v;
    if ((v = getenv("VRXMOD_REQ"))) cfg.req = v;
    if ((v = getenv("VRXMOD_TTY"))) cfg.tty = v;
    if ((v = getenv("VRXMOD_SHM"))) cfg.shm = v;
    if ((v = getenv("VRXMOD_HTTP_PORT"))) cfg.http_port = atoi(v);
}

/* Takes the single-instance lock (/tmp/vrxmod/agent.lock). Returns 0 if this is the only
 * agent using this RAM folder, -1 if another one already runs. The lock is released by the
 * kernel when the agent exits, so a crash never leaves a stale lock behind. */
static int take_lock(void)
{
    char path[256];
    snprintf(path, sizeof(path), "%s/agent.lock", cfg.vl);
    lock_fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    return lock_fd >= 0 && flock(lock_fd, LOCK_EX | LOCK_NB) == 0 ? 0 : -1;
}

int main(void)
{
    config_from_env();
    signal(SIGPIPE, SIG_IGN); /* a client that disconnects mid-reply must not kill us */
    signal(SIGHUP, SIG_IGN);
    mkdir(cfg.vl, 0755);
    if (take_lock() < 0) return 0; /* already running: nothing to do */

    token_create();
    log_msg("vrxmod_agent %s started (pid %d)", AGENT_VERSION, (int)getpid());
    procs_watch(1, 1);
    if (serial_watch_init() < 0) log_msg("inotify unavailable: checking for requests every 200 ms");

    int64_t last_watch = mono_ms(), last_full = last_watch, last_trim = 0, next_listen = 0;
    serial_check_request(); /* a request may be waiting already */

    for (;;) {
        /* (re)open the network listener; at boot the port may still be busy */
        int64_t now = mono_ms();
        if (cfg.http_port > 0 && net_listen_fd() < 0 && now >= next_listen && net_listen() < 0)
            next_listen = now + 5000;

        /* sleep until a connection, a change in the request folder, or the 1 s tick */
        struct pollfd pf[2];
        int np = 0, li = -1, ii = -1;
        if (net_listen_fd() >= 0) { li = np; pf[np++] = (struct pollfd){net_listen_fd(), POLLIN, 0}; }
        if (ino_fd >= 0) { ii = np; pf[np++] = (struct pollfd){ino_fd, POLLIN, 0}; }
        int check_req = ino_fd < 0; /* without inotify: look at every wake-up */
        if (poll(pf, (nfds_t)np, ino_fd >= 0 ? 1000 : 200) > 0) {
            if (ii >= 0 && (pf[ii].revents & POLLIN)) check_req |= serial_watch_drain();
            if (li >= 0 && (pf[li].revents & POLLIN)) net_accept();
        }
        net_reap();

        /* housekeeping */
        now = mono_ms();
        if (now - last_watch >= 1000) {
            last_watch = now;
            int full = now - last_full >= 10000; /* full /proc rescan every 10 s */
            if (full) last_full = now;
            procs_watch(full, 0);
            check_req = 1; /* safety net: look for a request once a second anyway (one stat) */
        }
        if (check_req) serial_check_request();
        if (now - last_trim >= 10000) {
            last_trim = now;
            logs_trim();
        }
    }
}
