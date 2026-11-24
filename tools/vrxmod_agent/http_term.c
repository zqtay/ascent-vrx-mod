/*
 * http_term.c - GET /api/term: an interactive root shell over a WebSocket (replaces telnet).
 *
 *   GET /api/term[?cols=80&rows=24]   (WebSocket)
 *   binary frames, both ways: terminal data (keystrokes in, screen output out)
 *   text frame "resize <cols> <rows>" from the client: the terminal window changed size
 *
 * The shell runs on a pseudo-terminal (pty): a pair of connected devices, where the shell
 * sees an ordinary terminal (the "slave" side, /dev/pts/N) and we read and write the other
 * end (the "master"). That is what makes line editing, Ctrl-C, colours and full-screen
 * programs such as top or vi work, unlike a plain pipe.
 *
 * The session ends when the shell exits (we read EIO from the master) or the client
 * disconnects. Closing the master hangs up the terminal, so the shell gets SIGHUP; anything
 * still left after 1 s is killed.
 */
#include "http.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

/* Called for each frame from the client: data goes to the shell, a text frame resizes. */
static int on_frame(void *ctx, int op, uint8_t *d, size_t n)
{
    int master = *(int *)ctx;
    if (op == WS_TEXT) {
        char t[64];
        size_t k = n < sizeof(t) - 1 ? n : sizeof(t) - 1;
        memcpy(t, d, k);
        t[k] = 0;
        unsigned cols, rows;
        if (sscanf(t, "resize %u %u", &cols, &rows) == 2 && cols && rows && cols < 1000 && rows < 1000) {
            struct winsize ws = {(unsigned short)rows, (unsigned short)cols, 0, 0};
            ioctl(master, TIOCSWINSZ, &ws); /* the shell's programs get SIGWINCH */
        }
        return 0;
    }
    return write_all(master, d, n, mono_ms() + 10000);
}

/* Starts a login shell on the slave side of the pty. Returns its PID (the leader of a new
 * session and process group), or -1. */
static pid_t start_shell(const char *slave)
{
    pid_t pid = fork();
    if (pid != 0) return pid;
    /* child */
    setsid(); /* new session: the pty becomes its controlling terminal (Ctrl-C, SIGHUP) */
    int s = open(slave, O_RDWR);
    if (s < 0) _exit(127);
    ioctl(s, TIOCSCTTY, 0);
    dup2(s, 0);
    dup2(s, 1);
    dup2(s, 2);
    if (s > 2) close(s);
    reset_signals();
    setenv("TERM", "xterm-256color", 1); /* what xterm.js and Windows terminals understand */
    if (chdir("/")) { /* stays where it is */ }
    execl("/bin/sh", "-sh", (char *)NULL); /* argv[0] "-sh": login shell, reads /etc/profile */
    _exit(127);
}

/* Reads an optional size parameter (1-999), else def. */
static unsigned short size_param(http_req *r, const char *name, unsigned short def)
{
    char v[16];
    if (http_query(r->query, name, v, sizeof(v)) == 1 && atoi(v) > 0 && atoi(v) < 1000) return (unsigned short)atoi(v);
    return def;
}

void api_term(http_req *r)
{
    /* create the pty pair */
    int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (master < 0 || grantpt(master) < 0 || unlockpt(master) < 0 || !ptsname(master)) {
        http_error_errno(r->fd, "pty", errno);
        return;
    }
    char slave[64];
    snprintf(slave, sizeof(slave), "%s", ptsname(master));
    struct winsize wsz = {size_param(r, "rows", 24), size_param(r, "cols", 80), 0, 0};
    ioctl(master, TIOCSWINSZ, &wsz);

    pid_t pid = start_shell(slave);
    if (pid < 0) {
        http_error_errno(r->fd, "fork", errno);
        return;
    }
    ws_conn *w = ws_accept(r);
    if (!w) {
        kill(-pid, SIGKILL);
        waitpid(pid, NULL, 0);
        return;
    }
    log_msg("http: terminal opened (shell pid %d)", pid);

    /* relay until the shell exits or the client goes away */
    char b[16384];
    int alive = ws_parse(w, on_frame, &master) == 0;
    while (alive) {
        struct pollfd pf[2] = {{r->fd, POLLIN, 0}, {master, POLLIN, 0}};
        if (poll(pf, 2, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pf[1].revents & (POLLIN | POLLHUP | POLLERR)) { /* shell output -> client */
            ssize_t k = read(master, b, sizeof(b));
            if (k <= 0 || ws_send(r->fd, WS_BINARY, b, (size_t)k) < 0) break; /* EIO: shell exited */
        }
        if ((pf[0].revents & (POLLIN | POLLHUP | POLLERR)) && ws_pump(w, on_frame, &master) < 0) break;
    }

    /* clean up: hang up the terminal, give the shell 1 s, then kill what's left */
    ws_finish(w);
    close(master);
    for (int i = 0; i < 20 && waitpid(pid, NULL, WNOHANG) == 0; i++) usleep(50000);
    if (waitpid(pid, NULL, WNOHANG) == 0) {
        kill(-pid, SIGKILL);
        waitpid(pid, NULL, 0);
    }
    log_msg("http: terminal closed");
}
