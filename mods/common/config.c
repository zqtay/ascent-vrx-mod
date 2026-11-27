/*
 * config.c - settings (defaults and MODS_* overrides) and process set-up shared by the daemons.
 */
#include "common.h"

#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

struct mods_config cfg = {
    .mod_dir = "/usrdata/fpv/mods",
    .ram_dir = "/tmp/mods",
    .req = "/tmp/mods/req/status",
    .tty = "/dev/ttyGS0",
    .shm = VO_TAP_RING_PATH,
    .http_port = 8080,
    .rtsp_port = 554, /* the standard RTSP port, as Caddx's server used */
    .radio_port = 50000, /* daemon_sdio */
};

int lock_fd = -1;

void mods_setup(void)
{
    const char *v;
    if ((v = getenv("MODS_DIR"))) cfg.mod_dir = v;
    if ((v = getenv("MODS_RAM_DIR"))) cfg.ram_dir = v;
    if ((v = getenv("MODS_REQ"))) cfg.req = v;
    if ((v = getenv("MODS_TTY"))) cfg.tty = v;
    if ((v = getenv("MODS_SHM"))) cfg.shm = v;
    if ((v = getenv("MODS_HTTP_PORT"))) cfg.http_port = atoi(v);
    if ((v = getenv("MODS_RTSP_PORT"))) cfg.rtsp_port = atoi(v);
    if ((v = getenv("MODS_RADIO_PORT"))) cfg.radio_port = atoi(v);
    signal(SIGPIPE, SIG_IGN); /* a client that disconnects mid-reply must not kill us */
    signal(SIGHUP, SIG_IGN);
    mkdir(cfg.ram_dir, 0755);
}

int take_lock(void)
{
    char path[256];
    snprintf(path, sizeof(path), "%s/%s.lock", cfg.ram_dir, prog_name);
    lock_fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    return lock_fd >= 0 && flock(lock_fd, LOCK_EX | LOCK_NB) == 0 ? 0 : -1;
}
