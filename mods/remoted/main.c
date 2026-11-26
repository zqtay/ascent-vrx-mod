/*
 * main.c - remoted: start-up and the access token. The HTTP server itself is http*.c and ws.c;
 * the listening socket and the child process per connection are ../common/net.c.
 *
 * remoted makes a new random access token at every start and writes it to /tmp/mods/token
 * (mode 600). statusd reads that file and hands the token to the web app in the serial status,
 * so only someone with the USB cable and the serial port gets in.
 */
#include "http.h"

#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

const char *prog_name = "remoted";

char http_token[33];

/* Creates the token and saves it to /tmp/mods/token (mode 600), written to a temporary file
 * and renamed, so statusd never reads half a token. */
static void token_create(void)
{
    unsigned char rnd[16];
    random_bytes(rnd, sizeof(rnd));
    for (int i = 0; i < 16; i++) snprintf(http_token + 2 * i, 3, "%02x", rnd[i]);

    char path[256], tmp[260];
    snprintf(path, sizeof(path), "%s/token", cfg.ram_dir);
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    int t = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (t < 0) {
        log_msg("cannot write %s: the app won't get the access token", path);
        return;
    }
    fchmod(t, 0600);
    int ok = write(t, http_token, 32) == 32;
    close(t);
    if (!ok || rename(tmp, path) < 0) log_msg("cannot write %s: the app won't get the access token", path);
}

int main(void)
{
    mods_setup();
    if (cfg.http_port <= 0) return 0; /* MODS_HTTP_PORT=0: off */
    if (take_lock() < 0) return 0;    /* already running */
    token_create();
    log_msg("remoted %s started (pid %d)", MODS_VERSION, (int)getpid());
    net_serve("http", cfg.http_port, http_handle);
}
