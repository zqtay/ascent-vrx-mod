/*
 * status.c - what the status reports, and the status/dump payload.
 *
 * The same payload answers both the serial request (serial.c) and GET /api/status and
 * /api/dump (http.c). The web app parses it in webapp/src/core/agent.ts (parseAgentPayload).
 *
 * Also here: the process watch. It writes a timeline of process starts and exits to
 * agent.log, which is the only record if ar_ldy_gnd (the video app, which runs the mod's
 * preloaded libraries) ever dies: the stock script starts it in the background and nothing
 * else notices.
 */
#include "agent.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define FILE_MAX (64 * 1024) /* newest bytes of one file in a payload */

/* ---- processes ---- */

/* Processes of interest, found by their name in /proc/<pid>/comm (cut to 15 characters). */
struct proc {
    const char *comm;  /* as in /proc/<pid>/comm */
    const char *label; /* in the log and the status ("proc_<label>=<pid>") */
    int pid;           /* last seen PID, 0 = not running */
};
static struct proc procs[] = {
    {"ar_ldy_gnd", "ar_ldy_gnd", 0},      /* Caddx video app: decoder, display, DVR */
    {"vrxmod_uvc_stre", "uvc_stream", 0}, /* webcam streamer */
    {"vrxmod_dhcpd", "dhcpd", 0},         /* DHCP server on the USB network */
    {"telnetd", "telnetd", 0},            /* optional telnet shell */
    {"ar_fpv_upgrade", "ar_fpv_upgrade", 0}, /* Caddx updater on the serial port */
};
#define NPROC (sizeof(procs) / sizeof(procs[0]))

/* Scans /proc once and stores the PID of each process of interest in found (0 if absent). */
static void scan_procs(int found[NPROC])
{
    memset(found, 0, sizeof(int) * NPROC);
    DIR *d = opendir("/proc");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!isdigit((unsigned char)e->d_name[0])) continue; /* only the PID folders */
        char path[64], comm[32] = {0};
        snprintf(path, sizeof(path), "/proc/%s/comm", e->d_name);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue; /* exited meanwhile */
        ssize_t r = read(fd, comm, sizeof(comm) - 1);
        close(fd);
        if (r <= 0) continue;
        comm[strcspn(comm, "\n")] = 0;
        for (size_t i = 0; i < NPROC; i++)
            if (!found[i] && !strcmp(comm, procs[i].comm)) found[i] = atoi(e->d_name);
    }
    closedir(d);
}

void procs_watch(int full, int first)
{
    /* The full scan reads every process's comm file (~300 system calls). Most seconds only
       the cheap check runs: kill(pid, 0) on the 5 known PIDs (signal 0 only tests existence). */
    if (!full) {
        for (size_t i = 0; i < NPROC; i++)
            if (procs[i].pid && kill(procs[i].pid, 0) < 0 && errno == ESRCH) {
                full = 1;
                break;
            }
        if (!full) return;
    }
    int now[NPROC];
    scan_procs(now);
    for (size_t i = 0; i < NPROC; i++) {
        if (now[i] == procs[i].pid) continue;
        if (procs[i].pid && !now[i]) log_msg("%s exited (was pid %d)", procs[i].label, procs[i].pid);
        else if (now[i]) log_msg("%s %s (pid %d)", procs[i].label, first ? "running" : "started", now[i]);
        procs[i].pid = now[i];
    }
}

/* ---- other live state ---- */

/* RTSP server on its port (554, whether ours or Caddx's): is it listening, and how many
 * viewers are connected? Read from /proc/net/tcp, where each line has "local IP:port" in hex
 * and a state (0A = listening, 01 = established). */
static void rtsp_state(int *listening, int *clients)
{
    unsigned want = cfg.rtsp_port > 0 ? (unsigned)cfg.rtsp_port : 554;
    *listening = *clients = 0;
    FILE *f = fopen("/proc/net/tcp", "r");
    if (!f) return;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        unsigned port, st;
        char *c = strchr(line, ':'); /* after the line number "  0:" */
        if (!c || !(c = strchr(c + 1, ':'))) continue; /* after the local IP */
        if (sscanf(c + 1, "%x %*s %x", &port, &st) != 2 || port != want) continue;
        if (st == 0x0a) *listening = 1;
        else if (st == 0x01) (*clients)++;
    }
    fclose(f);
}

/* Appends free memory (MemAvailable) and the load averages. */
static void meminfo(buf_t *b)
{
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return;
    char line[128];
    long v;
    while (fgets(line, sizeof(line), f))
        if (sscanf(line, "MemAvailable: %ld", &v) == 1) buf_printf(b, "mem_available_kb=%ld\n", v);
    fclose(f);
    f = fopen("/proc/loadavg", "r");
    if (f) {
        char a[16], b5[16], c[16];
        if (fscanf(f, "%15s %15s %15s", a, b5, c) == 3) buf_printf(b, "loadavg=%s %s %s\n", a, b5, c);
        fclose(f);
    }
}

void status_build(buf_t *b)
{
    char up[32], path[256];
    uptime_str(up, sizeof(up));
    buf_printf(b, "agent=%s\nuptime=%s\n", AGENT_VERSION, up);

    /* what the boot hook decided this boot (boot number, USB mode, safeguard, preloads) */
    snprintf(path, sizeof(path), "%s/state", cfg.ram_dir);
    read_tail(path, 4096, b);
    if (b->n && b->p[b->n - 1] != '\n') BUF_PUTS(b, "\n");

    int now[NPROC];
    scan_procs(now);
    for (size_t i = 0; i < NPROC; i++) buf_printf(b, "proc_%s=%d\n", procs[i].label, now[i]);
    int l, c;
    rtsp_state(&l, &c);
    /* rtsp_server: who serves RTSP: "agent" (us), "caddx" (the older install's launcher
       running Caddx's server in ar_ldy_gnd) or "none" */
    const char *server = net_listen_fd(NET_RTSP) >= 0 ? "agent" : l ? "caddx" : "none";
    buf_printf(b, "rtsp_server=%s\nrtsp_port=%d\nrtsp_listening=%d\nrtsp_clients=%d\n", server,
               cfg.rtsp_port > 0 ? cfg.rtsp_port : 554, l, c);
    /* f3 is the webcam function's link in the USB gadget (added by the webcam script) */
    buf_printf(b, "webcam_in_usb=%d\n", access("/sys/kernel/config/usb_gadget/g1/configs/b.1/f3", F_OK) == 0);
    buf_printf(b, "http_port=%d\nhttp_listening=%d\nhttp_token=%s\n", cfg.http_port, net_listen_fd(NET_HTTP) >= 0,
               cfg.http_port ? http_token : "");
    meminfo(b);
}

/* ---- payload ---- */

/* Appends one "@file"/"@missing" section with the newest FILE_MAX bytes of a file. */
static void add_file(buf_t *out, const char *name, const char *path)
{
    buf_t d = {0};
    long size = read_tail(path, FILE_MAX, &d);
    if (size < 0) buf_printf(out, "@missing %s\n", name);
    else {
        buf_printf(out, "@file %s %zu %ld\n", name, d.n, size);
        buf_put(out, d.p ? d.p : "", d.n);
        BUF_PUTS(out, "\n");
    }
    buf_free(&d);
}

void reply_build(const char *cmd, buf_t *out)
{
    buf_t st = {0};
    status_build(&st);
    buf_printf(out, "@file status %zu %zu\n", st.n, st.n);
    buf_put(out, st.p ? st.p : "", st.n);
    BUF_PUTS(out, "\n");
    buf_free(&st);

    char path[256];
    static const char *flash[] = {"vrxmod_uvc_fault.txt", "vrxmod_usb_mode.txt", "vrxmod_events.log"};
    static const char *ram[] = {"boot.log", "agent.log", "uvc.log", "h264.log", "rtsp.log", "dhcpd.log"};
    for (size_t i = 0; i < sizeof(flash) / sizeof(flash[0]); i++) {
        if (!strcmp(cmd, "status") && i == 2) break; /* status: fault flag + mode only */
        snprintf(path, sizeof(path), "%s/%s", cfg.mod_dir, flash[i]);
        add_file(out, flash[i], path);
    }
    if (strcmp(cmd, "dump")) return;
    for (size_t i = 0; i < sizeof(ram) / sizeof(ram[0]); i++) {
        snprintf(path, sizeof(path), "%s/%s", cfg.ram_dir, ram[i]);
        add_file(out, ram[i], path);
    }
}
