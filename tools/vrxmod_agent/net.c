/*
 * net.c - the outer layer of the agent's servers (HTTP on 8080, RTSP on 554): the listening
 * sockets, the client filter, the access token, and one child process per connection.
 *
 * Process model: the main process only accepts connections. Each connection is handled by
 * its own forked child (http_handle or rtsp_handle), which exits when the connection closes.
 * A slow command, a long terminal or video session, or a crash therefore only affects that
 * one child; the serial status path and other connections keep working. At most MAX_CHILD
 * connections are served at a time.
 *
 * Access: only clients on the USB network link (192.168.3.0/24) or the VRX itself
 * (127.0.0.0/8) are accepted. The HTTP API also needs the token (checked in http.c); RTSP
 * doesn't, because players such as VLC can't send one (it only gives out the video).
 * Details: docs/network-server.md, "Access".
 */
#include "agent.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAX_CHILD 10      /* concurrent connections (HTTP and RTSP together) */
#define RETRY_MS 5000     /* retry interval for a listener that couldn't open */

char http_token[33];
static int nchild; /* running connection processes */

/* ---- the servers ---- */

static int rtsp_allowed(void);

/* One server: a port, and the function that serves a connection to it. */
struct listener {
    const char *name;       /* for the log */
    int port;               /* 0 = disabled */
    void (*serve)(int fd);  /* handles one connection, in the child process */
    int (*allowed)(void);   /* may it listen now? NULL = always */
    int fd;                 /* listening socket, -1 while not listening */
    int64_t next_try;       /* mono_ms time of the next attempt to open it */
    int warned;             /* a failure (or "not allowed") was already logged */
};
static struct listener servers[NET_COUNT];

static void init_servers(void)
{
    static int done;
    if (done++) return;
    servers[NET_HTTP] = (struct listener){"http", cfg.http_port, http_handle, NULL, -1, 0, 0};
    servers[NET_RTSP] = (struct listener){"rtsp", cfg.rtsp_port, rtsp_handle, rtsp_allowed, -1, 0, 0};
}

/* Port 554 belongs to Caddx's own RTSP server while the older install's launcher
 * (vrxmod_rtsp.so) is preloaded into ar_ldy_gnd. Then the agent leaves the port alone.
 * The boot hook records the preloaded libraries in /tmp/vrxmod/state ("preload="); until that
 * file exists, the launcher being installed counts as loaded (the hook may still load it). Older
 * installs kept their files directly in /usrdata/fpv, the folder above mod_dir, so that is where
 * the launcher would be (the current hook deletes it). */
static int rtsp_allowed(void)
{
    if (cfg.rtsp_forced) return 1;
    char path[256];
    buf_t st = {0};
    snprintf(path, sizeof(path), "%s/state", cfg.ram_dir);
    int caddx;
    if (read_tail(path, 4096, &st) >= 0) caddx = st.p && strstr(st.p, "vrxmod_rtsp.so") != NULL;
    else {
        snprintf(path, sizeof(path), "%s/../vrxmod_rtsp.so", cfg.mod_dir);
        caddx = access(path, F_OK) == 0;
    }
    buf_free(&st);
    return !caddx;
}

void token_create(void)
{
    unsigned char rnd[16];
    random_bytes(rnd, sizeof(rnd));
    for (int i = 0; i < 16; i++) snprintf(http_token + 2 * i, 3, "%02x", rnd[i]);

    /* also readable by root on the VRX, e.g. for tools run in a shell there */
    char path[256];
    snprintf(path, sizeof(path), "%s/token", cfg.ram_dir);
    int t = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (t >= 0) {
        fchmod(t, 0600);
        if (write(t, http_token, 32) != 32) { /* the serial status reply still has it */ }
        close(t);
    }
}

/* ---- listening ---- */

/* Opens a listening socket on the server's port. Returns 0 or -1. */
static int open_listener(struct listener *l)
{
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)); /* rebind after a restart */
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)l->port);
    /* any address: works before usb0 has its IP (the agent starts early in the boot);
       clients are filtered in net_accept */
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(fd, 8) < 0) {
        if (!l->warned++)
            log_msg("%s: cannot listen on port %d (%s), retrying every 5 s", l->name, l->port, strerror(errno));
        close(fd);
        return -1;
    }
    l->fd = fd;
    l->warned = 0;
    log_msg("%s: listening on port %d", l->name, l->port);
    return 0;
}

void net_open(void)
{
    init_servers();
    int64_t now = mono_ms();
    for (int i = 0; i < NET_COUNT; i++) {
        struct listener *l = &servers[i];
        if (l->port <= 0 || l->fd >= 0 || now < l->next_try) continue;
        if (l->allowed && !l->allowed()) {
            if (!l->warned++)
                log_msg("%s: Caddx's RTSP server is loaded (vrxmod_rtsp.so): leaving port %d to it", l->name, l->port);
            l->next_try = now + RETRY_MS;
            continue;
        }
        if (open_listener(l) < 0) l->next_try = now + RETRY_MS;
    }
}

int net_pollfds(struct pollfd *pf, int *ids)
{
    init_servers();
    int n = 0;
    for (int i = 0; i < NET_COUNT; i++)
        if (servers[i].fd >= 0) {
            pf[n] = (struct pollfd){servers[i].fd, POLLIN, 0};
            ids[n++] = i;
        }
    return n;
}

int net_listen_fd(int id)
{
    init_servers();
    return servers[id].fd;
}

/* ---- connections ---- */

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

void net_accept(int id)
{
    struct listener *l = &servers[id];
    for (;;) { /* the listening socket is non-blocking: stops when no connection waits */
        struct sockaddr_in a;
        socklen_t al = sizeof(a);
        int c = accept4(l->fd, (struct sockaddr *)&a, &al, SOCK_CLOEXEC); /* blocking socket */
        if (c < 0) return;
        if (a.sin_family != AF_INET || !peer_ok(&a)) {
            log_msg("%s: refused a connection from %s", l->name, inet_ntoa(a.sin_addr));
            close(c);
            continue;
        }
        if (nchild >= MAX_CHILD) {
            log_msg("%s: refused a connection: %d connections already", l->name, nchild);
            close(c);
            continue;
        }
        pid_t pid = fork();
        if (pid == 0) {
            /* child: drop the main process's descriptors (the lock must stay with the parent
               only, or a lingering session would block a restarted agent) */
            for (int i = 0; i < NET_COUNT; i++)
                if (servers[i].fd >= 0) close(servers[i].fd);
            if (ino_fd >= 0) close(ino_fd);
            if (lock_fd >= 0) close(lock_fd);
            tune_socket(c);
            l->serve(c);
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
