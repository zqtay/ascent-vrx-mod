/*
 * net.c - the outer layer of a network daemon (rtspd on 554, remoted on 8080): the listening
 * socket, the client filter, and one child process per connection.
 *
 * Process model: the main process only accepts connections. Each connection is handled by
 * its own forked child (rtsp_handle or http_handle), which exits when the connection closes.
 * A slow command, a long terminal or video session, or a crash therefore only affects that
 * one child; other connections keep working. At most MAX_CHILD connections are served at a time.
 *
 * Idle, the main process sleeps in poll until a client connects: no periodic wake-ups, except a
 * check every 30 s (and every 5 s while the port can't be opened yet).
 *
 * Access: only clients on the USB network link (192.168.3.0/24) or the VRX itself
 * (127.0.0.0/8) are accepted. remoted also needs the token (checked in remoted/http.c); rtspd
 * doesn't, because players such as VLC can't send one (it only gives out the video).
 * Details: docs/mods/remoted.md and rtspd.md, "Access".
 */
#include "common.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAX_CHILD 10       /* concurrent connections */
#define RETRY_MS 5000      /* retry interval while the port can't be opened */
#define IDLE_CHECK_MS 30000 /* safety net: collect finished children at least this often */

static int nchild; /* running connection processes */

/* Opens a listening socket on port. Returns it, or -1 (logged once until it works). */
static int open_listener(const char *name, int port, int *warned)
{
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)); /* rebind after a restart */
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)port);
    /* any address: works before usb0 has its IP (the daemons start early in the boot);
       clients are filtered in accept_all */
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(fd, 8) < 0) {
        if (!(*warned)++) log_msg("%s: cannot listen on port %d (%s), retrying every 5 s", name, port, strerror(errno));
        close(fd);
        return -1;
    }
    *warned = 0;
    log_msg("%s: listening on port %d", name, port);
    return fd;
}

/* Is the client on the USB network link or the VRX itself? */
static int peer_ok(const struct sockaddr_in *a)
{
    uint32_t ip = ntohl(a->sin_addr.s_addr);
    return (ip >> 24) == 127 || (ip >> 8) == 0xC0A803; /* 127.0.0.0/8, 192.168.3.0/24 */
}

/* Socket settings for a client connection. */
static void tune_socket(int fd)
{
    /* a client that stops reading or sending for 30 s is dropped (blocking calls return) */
    struct timeval tv = {30, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    /* notice an unplugged client within ~35 s even when nothing is being sent (terminal) */
    int one = 1, idle = 20, intvl = 5, cnt = 3;
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
    /* send small writes at once: keystroke echo in the terminal */
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
}

/* Accepts every waiting connection and hands each to its own child process. */
static void accept_all(const char *name, int lfd, void (*serve)(int fd))
{
    for (;;) { /* the listening socket is non-blocking: stops when no connection waits */
        struct sockaddr_in a;
        socklen_t al = sizeof(a);
        int c = accept4(lfd, (struct sockaddr *)&a, &al, SOCK_CLOEXEC); /* blocking socket */
        if (c < 0) return;
        if (a.sin_family != AF_INET || !peer_ok(&a)) {
            log_msg("%s: refused a connection from %s", name, inet_ntoa(a.sin_addr));
            close(c);
            continue;
        }
        if (nchild >= MAX_CHILD) {
            log_msg("%s: refused a connection: %d connections already", name, nchild);
            close(c);
            continue;
        }
        pid_t pid = fork();
        if (pid == 0) {
            /* child: default SIGCHLD again (its own commands and shells are waited for normally),
               and drop the main process's descriptors (the lock must stay with the parent only,
               or a lingering session would block a restarted daemon) */
            signal(SIGCHLD, SIG_DFL);
            close(lfd);
            if (lock_fd >= 0) close(lock_fd);
            tune_socket(c);
            serve(c);
            shutdown(c, SHUT_WR); /* send everything, then close */
            close(c);
            _exit(0);
        }
        if (pid > 0) nchild++;
        close(c); /* the child has its own copy */
    }
}

/* SIGCHLD only has to interrupt poll, so finished children are collected right away. */
static void on_child(int sig) { (void)sig; }

void net_serve(const char *name, int port, void (*serve)(int fd))
{
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_child; /* no SA_RESTART: poll returns with EINTR */
    sigaction(SIGCHLD, &sa, NULL);

    int lfd = -1, warned = 0;
    for (;;) {
        if (lfd < 0) lfd = open_listener(name, port, &warned);
        struct pollfd pf = {lfd, POLLIN, 0};
        int r = poll(&pf, lfd >= 0 ? 1 : 0, lfd >= 0 ? IDLE_CHECK_MS : RETRY_MS);
        while (waitpid(-1, NULL, WNOHANG) > 0) nchild--;
        if (r > 0 && (pf.revents & POLLIN)) accept_all(name, lfd, serve);
    }
}
