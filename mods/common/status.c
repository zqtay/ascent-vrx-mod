/*
 * status.c - what the status reports, and the status/dump payload.
 *
 * The same payload answers both the serial request (statusd/serial.c) and remoted's GET
 * /api/status and /api/dump (remoted/http.c). The web app parses it in
 * webapp/src/core/agent.ts (parseAgentPayload).
 *
 * The status learns about the other daemons only from outside, so it works whichever of them
 * are installed: whether a port is listening (/proc/net/tcp), their process IDs (/proc), and
 * remoted's access token (the file it writes, /tmp/mods/token).
 *
 * Also here: the process watch (statusd). It writes a timeline of process starts and exits to
 * statusd.log, which is the only record if ar_ldy_gnd (the video app, which runs the mod's
 * preloaded frame tap) ever dies: the stock script starts it in the background and nothing
 * else notices.
 */
#include "common.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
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
    {"statusd", "statusd", 0},           /* the mod's daemons */
    {"rtspd", "rtspd", 0},
    {"remoted", "remoted", 0},
    {"uvc_stream", "uvc_stream", 0},     /* webcam streamer */
    {"dhcpd", "dhcpd", 0},               /* DHCP server on the USB network */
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
       the cheap check runs: kill(pid, 0) on the known PIDs (signal 0 only tests existence). */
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

/* A server's TCP port: is something listening, and how many clients are connected? Read from
 * /proc/net/tcp, where each line has "local IP:port" in hex and a state (0A = listening,
 * 01 = established). */
static void port_state(int port, int *listening, int *clients)
{
    unsigned want = (unsigned)port;
    *listening = *clients = 0;
    if (port <= 0) return;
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

/* ---- installed parts ---- */

/* The mod's program files, as the app installs them. Keep in step with the hook's list (removal of
 * unticked parts) and webapp/scripts/gen-payload.mjs. */
static const char *const parts[] = {"statusd", "rtspd", "remoted", "vo_tap.so", "dhcpd", "crashd",
                                    "fan_ctl.sh", "uvc_stream", "uvc_gadget.sh", "uvc_start.sh"};

/* Appends "installed=<name>:<size>:<crc32>,..." for each part in the mod's folder, so the app can
 * tell which parts are there and whether each matches its own copy; and "pending=<name>,..."
 * while an upload waits in /usrdata/fpv for the next power-on (from its manifest, once complete). */
static void installed(buf_t *b)
{
    char path[256];
    BUF_PUTS(b, "installed=");
    int first = 1;
    for (size_t i = 0; i < sizeof(parts) / sizeof(parts[0]); i++) {
        snprintf(path, sizeof(path), "%s/%s", cfg.mod_dir, parts[i]);
        buf_t d = {0};
        long size = read_tail(path, 1 << 20, &d);
        if (size >= 0 && (size_t)size == d.n) {
            buf_printf(b, "%s%s:%ld:%08x", first ? "" : ",", parts[i], size, crc32_update(0, d.p ? d.p : "", d.n));
            first = 0;
        }
        buf_free(&d);
    }
    BUF_PUTS(b, "\n");

    /* the manifest sits next to the mod's folder: /usrdata/fpv/mods_staged.lst */
    snprintf(path, sizeof(path), "%s", cfg.mod_dir);
    char *slash = strrchr(path, '/');
    if (!slash) return;
    snprintf(slash + 1, sizeof(path) - (size_t)(slash + 1 - path), "mods_staged.lst");
    buf_t m = {0};
    if (read_tail(path, 4096, &m) > 0 && m.p && strstr(m.p, "\nend\n")) {
        BUF_PUTS(b, "pending=");
        first = 1;
        for (char *l = m.p; *l;) {
            char *nl = strchr(l, '\n');
            if (!nl) break;
            size_t n = strcspn(l, " \n");
            if (n == 3 && !strncmp(l, "end", 3)) break;
            if (n) {
                buf_printf(b, "%s%.*s", first ? "" : ",", (int)n, l);
                first = 0;
            }
            l = nl + 1;
        }
        BUF_PUTS(b, "\n");
    }
    buf_free(&m);
}

/* ---- CPU use ----
 *
 * The load average misleads on the VRX: Artosyn's NPU threads and fusion_server wait inside
 * their drivers all the time, and Linux counts such waiting tasks in the load, so it sits at
 * about 2.4 even when the CPU is nearly idle. Real use comes from /proc/stat: its first line
 * counts, for all cores together, the time spent busy and idle since boot (in 10 ms ticks).
 * The main loop takes a sample every second (cpu_sample); the status reports the busy share
 * between the newest sample and one CPU_WINDOW seconds older. */

#define CPU_WINDOW 10 /* seconds averaged */

struct cpu_ticks { uint64_t busy, total; };
static struct cpu_ticks cpu_hist[CPU_WINDOW + 1]; /* ring of the last samples */
static int cpu_count, cpu_next;                    /* samples stored, where the next one goes */

/* Reads the all-cores line of /proc/stat. Returns 0 or -1. */
static int read_cpu(struct cpu_ticks *t)
{
    unsigned long long v[8] = {0}; /* user nice system idle iowait irq softirq steal */
    FILE *f = fopen("/proc/stat", "r");
    if (!f) return -1;
    int n = fscanf(f, "cpu %llu %llu %llu %llu %llu %llu %llu %llu", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &v[6], &v[7]);
    fclose(f);
    if (n < 4) return -1;
    uint64_t idle = v[3] + v[4]; /* waiting for I/O counts as idle: the CPU could run something else */
    t->busy = v[0] + v[1] + v[2] + v[5] + v[6] + v[7];
    t->total = t->busy + idle;
    return 0;
}

static void cpu_lines(buf_t *b);

/* The figure statusd shares with remoted, whose own copy of this code takes no samples:
 * <ram>/cpu, the same lines as in the status, replaced after every sample. */
#define CPU_FILE_MAX_AGE 5 /* seconds; older means statusd stopped sampling: no CPU line */

static void cpu_publish(void)
{
    buf_t o = {0};
    cpu_lines(&o);
    if (!o.n) return;
    char path[256], tmp[260];
    snprintf(path, sizeof(path), "%s/cpu", cfg.ram_dir);
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd >= 0) {
        int ok = write(fd, o.p, o.n) == (ssize_t)o.n;
        close(fd);
        if (!ok || rename(tmp, path) < 0) unlink(tmp); /* written whole, then renamed: never half a file */
    }
    buf_free(&o);
}

void cpu_sample(void)
{
    if (read_cpu(&cpu_hist[cpu_next]) < 0) return;
    cpu_next = (cpu_next + 1) % (CPU_WINDOW + 1);
    if (cpu_count < CPU_WINDOW + 1) cpu_count++;
    cpu_publish();
}

/* CPU use for the status: this program's own samples (statusd), else statusd's file while it
 * is fresh (remoted). Neither: no CPU line. */
static void cpu_use(buf_t *b)
{
    if (cpu_count >= 2) {
        cpu_lines(b);
        return;
    }
    char path[256];
    snprintf(path, sizeof(path), "%s/cpu", cfg.ram_dir);
    struct stat st;
    if (stat(path, &st) < 0) return;
    /* both are wall-clock times; if the date jumps, the next sample fixes it within a second */
    long age = (long)(time(NULL) - st.st_mtime);
    if (age < -CPU_FILE_MAX_AGE || age > CPU_FILE_MAX_AGE) return;
    read_tail(path, 256, b);
}

/* Appends "cpu_busy=<percent of all cores>", "cpu_window=<seconds>" and "cpu_cores=", if two
 * samples exist. */
static void cpu_lines(buf_t *b)
{
    if (cpu_count < 2) return;
    const struct cpu_ticks *newest = &cpu_hist[(cpu_next + CPU_WINDOW) % (CPU_WINDOW + 1)];
    const struct cpu_ticks *oldest = &cpu_hist[cpu_count <= CPU_WINDOW ? 0 : cpu_next];
    uint64_t total = newest->total - oldest->total;
    if (!total) return;
    unsigned pct = (unsigned)((newest->busy - oldest->busy) * 100 + total / 2) / (unsigned)total;
    long cores = sysconf(_SC_NPROCESSORS_ONLN);
    buf_printf(b, "cpu_busy=%u\ncpu_window=%d\ncpu_cores=%ld\n", pct, cpu_count - 1, cores > 0 ? cores : 1);
}

/* Appends total and free memory (MemTotal, MemAvailable), CPU use and the load averages. */
static void meminfo(buf_t *b)
{
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return;
    char line[128];
    long v;
    while (fgets(line, sizeof(line), f)) {
        if (sscanf(line, "MemTotal: %ld", &v) == 1) buf_printf(b, "mem_total_kb=%ld\n", v);
        else if (sscanf(line, "MemAvailable: %ld", &v) == 1) buf_printf(b, "mem_available_kb=%ld\n", v);
    }
    fclose(f);
    cpu_use(b);
    f = fopen("/proc/loadavg", "r"); /* kept for reference; see the note on CPU use above */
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
    buf_printf(b, "version=%s\nfrom=%s\nuptime=%s\n", MODS_VERSION, prog_name, up);

    /* what the boot hook decided this boot (boot number, video and webcam on or off, safeguards, preload) */
    snprintf(path, sizeof(path), "%s/state", cfg.ram_dir);
    read_tail(path, 4096, b);
    if (b->n && b->p[b->n - 1] != '\n') BUF_PUTS(b, "\n");
    /* the fan controller's last cycle: fan_temp_c, fan_pct, fan_mode (fan_ctl.sh) */
    snprintf(path, sizeof(path), "%s/fan", cfg.ram_dir);
    read_tail(path, 512, b);
    if (b->n && b->p[b->n - 1] != '\n') BUF_PUTS(b, "\n");
    installed(b);

    int now[NPROC];
    scan_procs(now);
    for (size_t i = 0; i < NPROC; i++) buf_printf(b, "proc_%s=%d\n", procs[i].label, now[i]);
    int l, c;
    port_state(cfg.rtsp_port, &l, &c);
    /* rtsp_server: "rtspd" while it listens on the RTSP port, else "none" */
    buf_printf(b, "rtsp_server=%s\nrtsp_port=%d\nrtsp_listening=%d\nrtsp_clients=%d\n", l ? "rtspd" : "none",
               cfg.rtsp_port > 0 ? cfg.rtsp_port : 554, l, c);
    /* f3 is the webcam function's link in the USB gadget (added by the webcam script) */
    buf_printf(b, "webcam_in_usb=%d\n", access("/sys/kernel/config/usb_gadget/g1/configs/b.1/f3", F_OK) == 0);
    /* remoted: its port, and the access token it made at its start (empty without remoted) */
    char token[33] = {0};
    snprintf(path, sizeof(path), "%s/token", cfg.ram_dir);
    buf_t t = {0};
    if (cfg.http_port > 0 && read_tail(path, 64, &t) == 32 && strspn(t.p, "0123456789abcdef") == 32) memcpy(token, t.p, 32);
    buf_free(&t);
    port_state(cfg.http_port, &l, &c);
    buf_printf(b, "http_port=%d\nhttp_listening=%d\nhttp_token=%s\n", cfg.http_port, l, token);
    meminfo(b);
    radio_status(b); /* last: it talks to another program, with its own time limit */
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
    /* in mod_dir: the two safeguard flags and the fan curve (status), plus the event log (dump) */
    static const char *flash[] = {"uvc_fault.txt", "vo_tap_fault.txt", "fan_curve.txt", "events.log"};
    static const char *ram[] = {"boot.log", "statusd.log", "rtspd.log", "remoted.log", "uvc.log", "vo_tap.log",
                                "dhcpd.log", "crashd.log", "fan.log"}; /* in ram_dir */
    for (size_t i = 0; i < sizeof(flash) / sizeof(flash[0]); i++) {
        if (!strcmp(cmd, "status") && !strcmp(flash[i], "events.log")) break; /* status: flags + settings only */
        snprintf(path, sizeof(path), "%s/%s", cfg.mod_dir, flash[i]);
        add_file(out, flash[i], path);
    }
    if (strcmp(cmd, "dump")) return;
    /* the crash collector's reports, the latest per program: sent as "crash/<program>.txt" */
    snprintf(path, sizeof(path), "%s/crash", cfg.mod_dir);
    DIR *d = opendir(path);
    if (d) {
        struct dirent *e;
        while ((e = readdir(d))) {
            size_t n = strlen(e->d_name);
            if (n < 5 || n > 100 || strcmp(e->d_name + n - 4, ".txt") || strchr(e->d_name, ' ')) continue;
            char name[128];
            snprintf(name, sizeof(name), "crash/%s", e->d_name);
            snprintf(path, sizeof(path), "%s/crash/%s", cfg.mod_dir, e->d_name);
            add_file(out, name, path);
        }
        closedir(d);
    }
    for (size_t i = 0; i < sizeof(ram) / sizeof(ram[0]); i++) {
        snprintf(path, sizeof(path), "%s/%s", cfg.ram_dir, ram[i]);
        add_file(out, ram[i], path);
    }
}
