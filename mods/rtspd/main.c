/*
 * main.c - rtspd: start-up. The RTSP server itself is rtsp.c; the listening socket and the
 * child process per viewer are ../common/net.c.
 *
 * Idle, rtspd sleeps until a player connects. Each viewer is served by its own child process,
 * which reads the frame tap's ring buffer (../common/ring.c).
 */
#include "../common/common.h"

#include <unistd.h>

const char *prog_name = "rtspd";

/* rtsp.c: serves one RTSP client connection (in its own child process). */
void rtsp_handle(int fd);

int main(void)
{
    mods_setup();
    if (cfg.rtsp_port <= 0) return 0; /* MODS_RTSP_PORT=0: off */
    if (take_lock() < 0) return 0;    /* already running */
    log_msg("rtspd %s started (pid %d)", MODS_VERSION, (int)getpid());
    net_serve("rtsp", cfg.rtsp_port, rtsp_handle);
}
