/*
 * net.c - the network server's outer layer: access token, listening socket, and one child
 * process per connection.
 *
 * Process model: the main process only accepts connections. Each connection is handled by
 * its own forked child (http_handle in http.c), which exits when the connection closes. A
 * slow command, a long terminal session or a crash therefore only affects that one child;
 * the serial status path and other connections keep working. At most MAX_CHILD connections
 * are served at a time.
 *
 * Access: only clients on the USB network link (192.168.3.0/24) or the VRX itself
 * (127.0.0.0/8) are accepted. Every request except a few harmless ones also needs the token
 * (checked in http.c). Why both: docs/network-server.md, "Access".
 */
#include "agent.h"
#include "http.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_CHILD 8 /* concurrent connections */

char http_token[33];
static int listen_fd = -1;
static int nchild; /* running connection processes */

void token_create(void)
{
    unsigned char rnd[16] = {0};
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0 || read(fd, rnd, sizeof(rnd)) != (ssize_t)sizeof(rnd)) {
        /* should never happen; still unpredictable enough to keep out drive-by web pages */
        uint64_t x = (uint64_t)mono_ms() * 6364136223846793005ULL ^ (uint64_t)getpid() << 32 ^ (uint64_t)time(NULL);
        for (int i = 0; i < 16; i++) {
            x = x * 6364136223846793005ULL + 1442695040888963407ULL;
            rnd[i] ^= (unsigned char)(x >> 56);
        }
    }
    if (fd >= 0) close(fd);
    for (int i = 0; i < 16; i++) snprintf(http_token + 2 * i, 3, "%02x", rnd[i]);

    /* also readable by root on the VRX, e.g. for tools run in a shell there */
    char path[256];
    snprintf(path, sizeof(path), "%s/token", cfg.vl);
    int t = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (t >= 0) {
        fchmod(t, 0600);
        if (write(t, http_token, 32) != 32) { /* the serial status reply still has it */ }
        close(t);
    }
}

int net_listen(void)
{
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)); /* rebind after a restart */
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)cfg.http_port);
    /* any address: works before usb0 has its IP (the agent starts early in the boot);
       clients are filtered in net_accept */
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(fd, 8) < 0) {
        static int warned;
        if (!warned++) log_msg("http: cannot listen on port %d (%s), retrying every 5 s", cfg.http_port, strerror(errno));
        close(fd);
        return -1;
    }
    listen_fd = fd;
    log_msg("http: listening on port %d", cfg.http_port);
    return 0;
}

int net_listen_fd(void)
{
    return listen_fd;
}

/* Is the client on the USB network link or the VRX itself? */
static int peer_ok(const struct sockaddr_in *a)
{
    uint32_t ip = ntohl(a->sin_addr.s_addr);
    return (ip >> 24) == 127 || (ip >> 8) == 0xC0A803; /* 127.0.0.0/8, 192.168.3.0/24 */
}

void net_accept(void)
{
    for (;;) { /* the listening socket is non-blocking: stops when no connection waits */
        struct sockaddr_in a;
        socklen_t al = sizeof(a);
        int c = accept4(listen_fd, (struct sockaddr *)&a, &al, SOCK_CLOEXEC); /* blocking socket */
        if (c < 0) return;
        if (a.sin_family != AF_INET || !peer_ok(&a)) {
            log_msg("http: refused a connection from %s", inet_ntoa(a.sin_addr));
            close(c);
            continue;
        }
        if (nchild >= MAX_CHILD) {
            http_error(c, 503, "busy: too many connections");
            close(c);
            continue;
        }
        pid_t pid = fork();
        if (pid == 0) {
            /* child: drop the main process's descriptors (the lock must stay with the parent
               only, or a lingering terminal session would block a restarted agent) */
            close(listen_fd);
            if (ino_fd >= 0) close(ino_fd);
            if (lock_fd >= 0) close(lock_fd);
            http_handle(c);
            shutdown(c, SHUT_WR); /* send everything, then close */
            close(c);
            _exit(0);
        }
        if (pid > 0) nchild++;
        close(c); /* the child has its own copy */
    }
}

void net_reap(void)
{
    while (waitpid(-1, NULL, WNOHANG) > 0) nchild--;
}
