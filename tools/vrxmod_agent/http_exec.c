/*
 * http_exec.c - POST /api/exec: run one shell command and return its output.
 *
 *   POST /api/exec[?timeout=30]   body: the command, run with /bin/sh -c as root
 *
 * Reply body: stdout and stderr together, as the command wrote them (at most 1 MB).
 * Reply headers: X-Exit-Code (-1 if killed by a signal), X-Signal, X-Timed-Out, X-Truncated.
 *
 * The command runs in its own session (setsid), so on timeout the whole group, including
 * anything it started, is killed. Its stdin is /dev/null, so a command that asks for input
 * gets end-of-file instead of hanging.
 *
 * Background jobs ("cmd &") may outlive the request. The reply doesn't wait for them, but
 * they inherit the output pipe, which is closed once the reply is sent: they should redirect
 * their output ("cmd >/dev/null 2>&1 &") or they may be killed by SIGPIPE when they write.
 */
#include "http.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define CMD_MAX (64 * 1024)   /* longest command */
#define OUT_MAX (1024 * 1024) /* output kept */
#define TIMEOUT_DEFAULT 30    /* seconds */
#define TIMEOUT_MAX 600

/* Reads the command (the request body) into a new 0-terminated string. NULL after sending an
 * error reply. */
static char *read_command(http_req *r)
{
    if (r->clen <= 0 || r->clen > CMD_MAX) {
        http_error(r->fd, 400, "body must be the command (max 64 KB)");
        return NULL;
    }
    char *cmd = malloc((size_t)r->clen + 1);
    if (!cmd) {
        http_error(r->fd, 500, "out of memory");
        return NULL;
    }
    long long got = 0;
    while (got < r->clen) {
        ssize_t k = http_body_read(r, cmd + got, (size_t)(r->clen - got));
        if (k <= 0) break;
        got += k;
    }
    if (got != r->clen) {
        free(cmd);
        http_error(r->fd, 400, "command incomplete");
        return NULL;
    }
    cmd[got] = 0;
    return cmd;
}

/* Starts "/bin/sh -c cmd" with stdout and stderr on the write end of pipe p. */
static pid_t start_shell(const char *cmd, int p[2])
{
    pid_t pid = fork();
    if (pid == 0) {
        setsid(); /* own process group: the timeout kills everything it started */
        int nul = open("/dev/null", O_RDONLY);
        dup2(nul, 0);
        dup2(p[1], 1);
        dup2(p[1], 2);
        reset_signals();
        if (chdir("/")) { /* stays where it is */ }
        execl("/bin/sh", "sh", "-c", cmd, (char *)NULL);
        _exit(127);
    }
    return pid;
}

/* Result of collecting a command's output. */
struct run_result {
    buf_t out;     /* stdout + stderr */
    int status;    /* as from waitpid */
    int timed_out; /* killed at the timeout */
    int truncated; /* output beyond OUT_MAX was dropped */
};

/* Reads the command's output until the shell has exited and the pipe is drained, killing it
 * at the deadline. A background job that keeps the pipe open gets 200 ms after the shell
 * exits, then the reply goes out without waiting for it. */
static void collect(pid_t pid, int rd, int64_t deadline, struct run_result *res)
{
    int exited = 0, eof = 0;
    int64_t drain_until = 0;
    char b[16384];
    fcntl(rd, F_SETFL, O_NONBLOCK);
    while (!(exited && (eof || mono_ms() >= drain_until))) {
        int64_t now = mono_ms();
        if (!exited) {
            if (waitpid(pid, &res->status, WNOHANG) == pid) { /* shell finished */
                exited = 1;
                drain_until = now + 200;
                continue;
            }
            if (now >= deadline) {
                kill(-pid, SIGKILL); /* the whole process group */
                waitpid(pid, &res->status, 0);
                exited = res->timed_out = 1;
                drain_until = now + 100;
                continue;
            }
        }
        /* wait for output; re-check the shell every 100 ms */
        int wait = exited ? (int)(drain_until - now) : 100;
        if (wait < 0) wait = 0;
        if (eof) { /* pipe closed but the shell is still running (e.g. closed its stdout) */
            usleep((useconds_t)wait * 1000);
            continue;
        }
        struct pollfd pf = {rd, POLLIN, 0};
        if (poll(&pf, 1, wait) > 0) {
            ssize_t k = read(rd, b, sizeof(b));
            if (k > 0) {
                size_t room = OUT_MAX - res->out.n;
                if ((size_t)k > room) {
                    res->truncated = 1;
                    k = (ssize_t)room;
                }
                if (k > 0) buf_put(&res->out, b, (size_t)k);
            } else if (k == 0 || (errno != EAGAIN && errno != EINTR)) eof = 1;
        }
    }
}

void api_exec(http_req *r)
{
    char *cmd = read_command(r);
    if (!cmd) return;
    char ts[16];
    int timeout = TIMEOUT_DEFAULT;
    if (http_query(r->query, "timeout", ts, sizeof(ts)) == 1) timeout = atoi(ts);
    if (timeout < 1) timeout = 1;
    if (timeout > TIMEOUT_MAX) timeout = TIMEOUT_MAX;

    int p[2];
    if (pipe2(p, O_CLOEXEC) < 0) {
        free(cmd);
        http_error_errno(r->fd, "pipe", errno);
        return;
    }
    int64_t t0 = mono_ms();
    pid_t pid = start_shell(cmd, p);
    close(p[1]); /* only the shell writes; we must not hold the write end, or no EOF */
    if (pid < 0) {
        close(p[0]);
        free(cmd);
        http_error_errno(r->fd, "fork", errno);
        return;
    }
    struct run_result res = {0};
    collect(pid, p[0], t0 + (int64_t)timeout * 1000, &res);
    close(p[0]);

    int rc = WIFEXITED(res.status) ? WEXITSTATUS(res.status) : -1;
    int sig = WIFSIGNALED(res.status) ? WTERMSIG(res.status) : 0;
    log_msg("http: exec rc=%d%s in %.1f s: %.100s", rc, res.timed_out ? " (timed out)" : "",
            (mono_ms() - t0) / 1000.0, cmd);
    free(cmd);

    char extra[160];
    snprintf(extra, sizeof(extra), "X-Exit-Code: %d\r\nX-Signal: %d\r\nX-Timed-Out: %d\r\nX-Truncated: %d\r\n",
             rc, sig, res.timed_out, res.truncated);
    http_head(r->fd, 200, "application/octet-stream", (long long)res.out.n, extra);
    if (res.out.n) send_all(r->fd, res.out.p, res.out.n, 0);
    buf_free(&res.out);
}
