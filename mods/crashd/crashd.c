/*
 * crashd - the mod's crash collector for the Caddx Ascent VRX (AArch64 Linux 4.9, glibc 2.25),
 * installed as /usrdata/fpv/mods/crashd.
 *
 * The boot hook sets
 *     /proc/sys/kernel/core_pattern   = |/usrdata/fpv/mods/crashd %p %s %c
 *     /proc/sys/kernel/core_pipe_limit = 4
 * so for every crashing process the kernel starts this program with the process's PID, signal and
 * core size limit, streams the core dump to its stdin, and keeps the crashed process (and with it
 * /proc/<pid>) until this program exits. Without the mod both settings are stock again at the next
 * power-on ("core" and 0).
 *
 * What it does with a crash:
 *   - a program of the mod (one in this program's folder: statusd, rtspd, remoted, dhcpd, uvc_stream): writes a crash
 *     report to crash/<program>.txt next to this program, and a copy to /tmp/mods/crash_<program>.txt
 *     (RAM; uvc_start.sh puts it into the webcam's safeguard flag). The dump itself is discarded.
 *   - a process with the frame tap vo_tap.so loaded (ar_ldy_gnd): the same report as
 *     crash/<program>.txt, plus the frame-tap safeguard flag vo_tap_fault.txt (the boot hook then
 *     starts ar_ldy_gnd without the frame tap). No dump: ar_ldy_gnd's would hold ~19 MB of memory,
 *     with ~6 MB free in its flash partition.
 *   - any other process (Caddx's programs, or ar_ldy_gnd without the frame tap): what the kernel does
 *     without the mod. The dump goes unchanged to a file "core" in the process's working folder,
 *     mode 0600, cut at the process's core size limit (none below one page); never-used memory
 *     is left as holes.
 * Each crash adds a line to events.log; what this program does is logged to /tmp/mods/crashd.log.
 * It gives up after 60 s, since the kernel waits for it.
 *
 * The report: the signal, the crashing thread, its registers (pc, lr, sp, x0-x30), a frame-pointer
 * backtrace, the code addresses found on its stack and the top of the stack. Every code address is
 * also given as <file>+0x<offset> (from /proc/<pid>/maps), which tools/crash/crash_symbolize.py turns into
 * a function name and source line.
 *
 * Build: python mods/crashd/build.py
 */
#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define RAM_DIR "/tmp/mods"
#define STACK_WINDOW (64 * 1024) /* stack read from the dump, from sp up: for the backtrace */
#define STACK_WORDS 48           /* top of the stack shown, and searched for code addresses */
#define FRAMES 16                /* backtrace depth */
#define NOTES_MAX (8 << 20)
#define CHUNK (64 * 1024)

#ifndef NT_SIGINFO
#define NT_SIGINFO 0x53494749
#endif

static char mod_dir[PATH_MAX], boot_no[16] = "?";
static int pid, sig;

/* ---- small helpers ---- */
static double uptime(void)
{
    double u = 0;
    FILE *f = fopen("/proc/uptime", "r");
    if (f) {
        if (fscanf(f, "%lf", &u) != 1) u = 0;
        fclose(f);
    }
    return u;
}

static void lg(const char *fmt, ...)
{
    FILE *f = fopen(RAM_DIR "/crashd.log", "a"); /* append: statusd trims RAM logs in place */
    if (!f) return;
    fprintf(f, "[%.2f] crashd: ", uptime());
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

static const char *base(const char *p)
{
    const char *s = strrchr(p, '/');
    return s && s[1] ? s + 1 : p;
}

static void read_line(const char *path, char *out, size_t n)
{
    out[0] = 0;
    FILE *f = fopen(path, "r");
    if (!f) return;
    if (fgets(out, (int)n, f)) out[strcspn(out, "\n")] = 0;
    fclose(f);
}

/* whole file written, synced, then renamed into place: readers see the old version or the new one */
static int write_file(const char *path, const char *data, size_t n, int sync)
{
    char tmp[PATH_MAX + 8];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return -1;
    ssize_t w = write(fd, data, n);
    if (sync) fsync(fd);
    close(fd);
    if (w != (ssize_t)n || rename(tmp, path)) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

static void append_event(const char *fmt, ...)
{
    char path[PATH_MAX + 16];
    snprintf(path, sizeof(path), "%s/events.log", mod_dir);
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return;
    char line[512];
    int n = snprintf(line, sizeof(line), "boot %s: ", boot_no);
    va_list ap;
    va_start(ap, fmt);
    n += vsnprintf(line + n, sizeof(line) - (size_t)n - 1, fmt, ap);
    va_end(ap);
    if (n > (int)sizeof(line) - 2) n = (int)sizeof(line) - 2;
    line[n++] = '\n';
    if (write(fd, line, (size_t)n) < 0) {}
    fsync(fd);
    close(fd);
}

/* ---- the crashed process's memory map (/proc/<pid>/maps) ---- */
struct map {
    unsigned long start, end, off;
    char perm[5];
    char path[200];
};
static struct map *maps;
static int nmaps;

static void read_maps(void)
{
    char p[64], line[512];
    snprintf(p, sizeof(p), "/proc/%d/maps", pid);
    FILE *f = fopen(p, "r");
    if (!f) return;
    int cap = 0;
    while (fgets(line, sizeof(line), f)) {
        if (nmaps == cap) {
            cap = cap ? cap * 2 : 256;
            struct map *m = realloc(maps, (size_t)cap * sizeof(*m));
            if (!m) break;
            maps = m;
        }
        struct map *m = &maps[nmaps];
        int consumed = 0;
        if (sscanf(line, "%lx-%lx %4s %lx %*s %*s %n", &m->start, &m->end, m->perm, &m->off, &consumed) < 4) continue;
        const char *path = consumed ? line + consumed : "";
        while (*path == ' ') path++;
        snprintf(m->path, sizeof(m->path), "%s", path);
        m->path[strcspn(m->path, "\n")] = 0;
        nmaps++;
    }
    fclose(f);
}

static const struct map *map_of(unsigned long a)
{
    for (int i = 0; i < nmaps; i++)
        if (a >= maps[i].start && a < maps[i].end) return &maps[i];
    return NULL;
}

static int is_code(unsigned long a)
{
    const struct map *m = map_of(a);
    return m && m->perm[2] == 'x';
}

/* "<file>+0x<offset>" of an address, or "?" */
static const char *where(unsigned long a)
{
    static char buf[4][240];
    static int k;
    char *b = buf[k++ & 3];
    const struct map *m = map_of(a);
    if (!m) snprintf(b, 240, "?");
    else snprintf(b, 240, "%s+0x%lx", m->path[0] ? base(m->path) : "anon", a - m->start + m->off);
    return b;
}

static int in_file(unsigned long a, const char *name)
{
    const struct map *m = map_of(a);
    return m && m->path[0] && !strcmp(base(m->path), name);
}

/* ---- reading the dump from stdin (a pipe: forward only) ---- */
static uint64_t pos;

static size_t rd(void *buf, size_t n)
{
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(0, (char *)buf + got, n - got);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        got += (size_t)r;
    }
    pos += got;
    return got;
}

static int skip_to(uint64_t off)
{
    static char junk[CHUNK];
    while (pos < off) {
        uint64_t n = off - pos;
        if (rd(junk, n < sizeof(junk) ? (size_t)n : sizeof(junk)) == 0) return -1;
    }
    return pos == off ? 0 : -1;
}

/* What the report needs from the dump */
struct crash {
    int have_regs, tid;
    unsigned long regs[31], sp, pc, pstate;
    int have_sig, sig_code, sig_pid;
    unsigned long sig_addr;
    unsigned char *stack; /* from sp up */
    size_t stack_len;
    char thread[32];
};

static void parse_notes(const unsigned char *p, size_t n, struct crash *c)
{
    size_t i = 0;
    while (i + 12 <= n) {
        uint32_t namesz, descsz, type;
        memcpy(&namesz, p + i, 4);
        memcpy(&descsz, p + i + 4, 4);
        memcpy(&type, p + i + 8, 4);
        size_t desc = i + 12 + ((namesz + 3) & ~3u);
        if (desc + descsz > n) break;
        const unsigned char *d = p + desc;
        if (type == NT_PRSTATUS && !c->have_regs && descsz >= 112 + 34 * 8) {
            /* elf_prstatus (AArch64): pr_pid at 32, pr_reg (x0-x30, sp, pc, pstate) at 112.
               The first one is the thread that crashed. */
            memcpy(&c->tid, d + 32, 4);
            memcpy(c->regs, d + 112, 31 * 8);
            memcpy(&c->sp, d + 112 + 31 * 8, 8);
            memcpy(&c->pc, d + 112 + 32 * 8, 8);
            memcpy(&c->pstate, d + 112 + 33 * 8, 8);
            c->have_regs = 1;
        } else if (type == NT_SIGINFO && !c->have_sig && descsz >= 24) {
            memcpy(&c->sig_code, d + 8, 4);
            memcpy(&c->sig_addr, d + 16, 8);
            memcpy(&c->sig_pid, d + 16, 4);
            c->have_sig = 1;
        }
        i = desc + ((descsz + 3) & ~3u);
    }
}

/* Reads the ELF core header, the notes and the stack window of the crashing thread. Stops there:
 * the rest of the dump is not needed (the kernel then simply stops writing it). */
static void read_dump(struct crash *c)
{
    Elf64_Ehdr eh;
    if (rd(&eh, sizeof(eh)) != sizeof(eh) || memcmp(eh.e_ident, ELFMAG, SELFMAG) || eh.e_type != ET_CORE) {
        lg("pid %d: stdin is not a core dump", pid);
        return;
    }
    if (eh.e_phnum == 0 || eh.e_phnum == PN_XNUM || eh.e_phentsize != sizeof(Elf64_Phdr) || skip_to(eh.e_phoff)) return;
    Elf64_Phdr *ph = calloc(eh.e_phnum, sizeof(*ph));
    if (!ph || rd(ph, eh.e_phnum * sizeof(*ph)) != eh.e_phnum * sizeof(*ph)) {
        free(ph);
        return;
    }
    /* the notes come first in the file */
    for (int i = 0; i < eh.e_phnum; i++) {
        if (ph[i].p_type != PT_NOTE || ph[i].p_filesz > NOTES_MAX || skip_to(ph[i].p_offset)) continue;
        unsigned char *notes = malloc(ph[i].p_filesz);
        if (notes && rd(notes, ph[i].p_filesz) == ph[i].p_filesz) parse_notes(notes, ph[i].p_filesz, c);
        free(notes);
        break;
    }
    if (c->have_regs) {
        for (int i = 0; i < eh.e_phnum; i++) {
            Elf64_Phdr *s = &ph[i];
            if (s->p_type != PT_LOAD || c->sp < s->p_vaddr || c->sp >= s->p_vaddr + s->p_filesz) continue;
            uint64_t off = s->p_offset + (c->sp - s->p_vaddr);
            size_t len = (size_t)(s->p_vaddr + s->p_filesz - c->sp);
            if (len > STACK_WINDOW) len = STACK_WINDOW;
            c->stack = malloc(len);
            if (c->stack && off >= pos && !skip_to(off)) c->stack_len = rd(c->stack, len);
            break;
        }
    }
    free(ph);
}

static unsigned long stack_word(const struct crash *c, unsigned long addr)
{
    unsigned long v = 0;
    if (addr >= c->sp && addr + 8 <= c->sp + c->stack_len) memcpy(&v, c->stack + (addr - c->sp), 8);
    return v;
}

static int backtrace(const struct crash *c, unsigned long *ret)
{
    /* frame chain: x29 points at {caller's x29, return address}, higher up the same stack */
    int n = 0;
    unsigned long fp = c->regs[29];
    while (n < FRAMES && fp >= c->sp && fp + 16 <= c->sp + c->stack_len && !(fp & 7)) {
        unsigned long next = stack_word(c, fp);
        ret[n++] = stack_word(c, fp + 8);
        if (next <= fp) break;
        fp = next;
    }
    return n;
}

/* ---- the report ---- */
struct out {
    char *p;
    size_t n, cap;
};

static void put(struct out *o, const char *fmt, ...)
{
    va_list ap;
    for (;;) {
        va_start(ap, fmt);
        int k = vsnprintf(o->p + o->n, o->cap - o->n, fmt, ap);
        va_end(ap);
        if (k < 0) return;
        if ((size_t)k < o->cap - o->n) {
            o->n += (size_t)k;
            return;
        }
        size_t cap = o->cap * 2 + (size_t)k;
        char *p = realloc(o->p, cap);
        if (!p) return;
        o->p = p;
        o->cap = cap;
    }
}

static const char *signame(int s)
{
    switch (s) {
    case SIGSEGV: return "SIGSEGV, invalid memory access";
    case SIGBUS: return "SIGBUS, bad memory access (alignment, or a mapped file without its memory)";
    case SIGILL: return "SIGILL, illegal instruction";
    case SIGFPE: return "SIGFPE, arithmetic error";
    case SIGABRT: return "SIGABRT, abort() (failed assertion, or the C library found corrupted memory)";
    case SIGQUIT: return "SIGQUIT";
    case SIGTRAP: return "SIGTRAP, breakpoint or trap";
    case SIGSYS: return "SIGSYS, bad system call";
    default: return "signal";
    }
}

static void report_block(struct out *o, const struct crash *c)
{
    put(o, "--- crash report (AArch64). <file>+0x<offset> = offset in that file: tools/crash/crash_symbolize.py ---\n");
    put(o, "signal %d (%s)", sig, signame(sig));
    if (c->have_sig) {
        if (c->sig_code <= 0) put(o, ", code %d (sent by process %d)\n", c->sig_code, c->sig_pid);
        else put(o, ", code %d, address 0x%lx\n", c->sig_code, c->sig_addr);
    } else {
        put(o, "\n");
    }
    if (!c->have_regs) {
        put(o, "(no registers in the dump)\n--- end of crash report ---\n");
        return;
    }
    put(o, "thread %d (%s)\n", c->tid, c->thread[0] ? c->thread : "?");
    put(o, "pc  0x%016lx  %s\n", c->pc, where(c->pc));
    put(o, "lr  0x%016lx  %s\n", c->regs[30], where(c->regs[30]));
    put(o, "sp  0x%016lx  %s\n", c->sp, where(c->sp));
    for (int i = 0; i < 31; i++) put(o, "%sx%02d 0x%016lx%s", i % 4 ? "  " : "", i, c->regs[i], i % 4 == 3 || i == 30 ? "\n" : "");
    put(o, "pstate 0x%08lx\n", c->pstate);

    unsigned long ret[FRAMES];
    int nf = backtrace(c, ret);
    put(o, "backtrace (frame pointers; stops at code built without them):\n");
    if (!nf) put(o, "  (none)\n");
    for (int i = 0; i < nf; i++) put(o, "  #%d 0x%lx  %s\n", i, ret[i], where(ret[i]));

    size_t words = c->stack_len / 8 < STACK_WORDS ? c->stack_len / 8 : STACK_WORDS;
    put(o, "code addresses on the stack (likely callers, nearest first):\n");
    int any = 0;
    for (size_t i = 0; i < words; i++) {
        unsigned long v = stack_word(c, c->sp + i * 8);
        if (!is_code(v)) continue;
        any = 1;
        put(o, "  sp+0x%03zx 0x%lx  %s\n", i * 8, v, where(v));
    }
    if (!any) put(o, "  (none)\n");
    put(o, "stack from sp%s:\n", words ? "" : ": not in the dump");
    for (size_t i = 0; i < words; i++) {
        if (i % 4 == 0) put(o, "  sp+0x%03zx", i * 8);
        put(o, " 0x%016lx", stack_word(c, c->sp + i * 8));
        if (i % 4 == 3 || i + 1 == words) put(o, "\n");
    }
    put(o, "--- end of crash report ---\n");
}

/* where in ar_ldy_gnd a crash with the frame tap loaded happened */
static const char *tap_where(const struct crash *c, const char *prog)
{
    static char b[200];
    if (!c->have_regs) return "unknown (no registers in the dump)";
    if (in_file(c->pc, "vo_tap.so")) return "vo_tap.so's code";
    if (!strcmp(c->thread, "vo_tap")) return "vo_tap worker thread";
    unsigned long ret[FRAMES];
    int nf = backtrace(c, ret);
    int called = in_file(c->regs[30], "vo_tap.so");
    for (int i = 0; i < nf && !called; i++) called = in_file(ret[i], "vo_tap.so");
    if (called) snprintf(b, sizeof(b), "called from vo_tap.so (thread %s)", c->thread);
    else snprintf(b, sizeof(b), "%s (not in vo_tap's own code; thread %s)", prog, c->thread);
    return b;
}

/* ---- stock behaviour: the dump as a file "core" in the process's working folder ---- */
static void write_core(unsigned long long limit, const char *prog)
{
    char cwd[PATH_MAX], path[64];
    snprintf(path, sizeof(path), "/proc/%d/cwd", pid);
    ssize_t k = readlink(path, cwd, sizeof(cwd) - 1);
    cwd[k > 0 ? k : 0] = 0;
    if (limit < 4096) { /* the kernel writes nothing below one page (ELF min_coredump) */
        lg("pid %d (%s): core size limit %llu, no core file (as stock)", pid, prog, limit);
        return;
    }
    /* through /proc/<pid>/cwd: the process's working folder even if its path has changed */
    snprintf(path, sizeof(path), "/proc/%d/cwd/core", pid);
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600);
    if (fd < 0) {
        lg("pid %d (%s): cannot create %s/core: %s", pid, prog, cwd, strerror(errno));
        append_event("%s crashed (signal %d); could not write %s/core", prog, sig, cwd);
        return;
    }
    static unsigned char buf[CHUNK];
    static const unsigned char zero[4096];
    unsigned long long total = 0;
    size_t n;
    int err = 0;
    while (!err && total < limit && (n = rd(buf, sizeof(buf))) > 0) {
        if (total + n > limit) n = (size_t)(limit - total);
        for (size_t i = 0; i < n && !err; i += sizeof(zero)) {
            size_t b = n - i < sizeof(zero) ? n - i : sizeof(zero);
            if (b == sizeof(zero) && !memcmp(buf + i, zero, b)) err = lseek(fd, (off_t)b, SEEK_CUR) < 0; /* hole */
            else err = write(fd, buf + i, b) != (ssize_t)b;
        }
        total += n;
    }
    if (ftruncate(fd, (off_t)total) < 0) err = 1;
    fsync(fd);
    close(fd);
    lg("pid %d (%s): signal %d, core file %s/core, %llu bytes%s", pid, prog, sig, cwd, total, err ? " (write error)" : "");
    append_event("%s crashed (signal %d); core file %s/core written as stock (%llu bytes)", prog, sig, cwd, total);
}

/* ---- the mod's crashes: report (and the frame-tap flag) ---- */
static void write_report(const char *prog, int tap, struct crash *c)
{
    int up = (int)uptime();
    const char *tw = tap ? tap_where(c, prog) : NULL;
    struct out o = {malloc(8192), 0, 8192};
    if (!o.p) return;
    put(&o, "program=%s\nboot=%s\npid=%d\nthread=%s\nsig=%d\nuptime=%d\npc=%s\n", prog, boot_no, pid, c->thread[0] ? c->thread : "?", sig, up,
        c->have_regs ? where(c->pc) : "?");
    if (tw) put(&o, "where=%s\n", tw);
    put(&o, "# %s crashed; report by the mod's crash collector crashd (docs/mods/crash-reports.md).\n", prog);
    report_block(&o, c);

    char path[PATH_MAX + 64];
    snprintf(path, sizeof(path), "%s/crash", mod_dir);
    mkdir(path, 0755);
    snprintf(path, sizeof(path), "%s/crash/%s.txt", mod_dir, prog);
    if (write_file(path, o.p, o.n, 1)) lg("pid %d: cannot write %s", pid, path);
    snprintf(path, sizeof(path), RAM_DIR "/crash_%s.txt", prog);
    mkdir(RAM_DIR, 0755);
    write_file(path, o.p, o.n, 0);

    if (tap) {
        /* the frame-tap safeguard flag: key=value lines first (the boot hook reads the first line, the
           web app the key=value lines), then a note and the report */
        struct out f = {malloc(8192), 0, 8192};
        if (f.p) {
            put(&f, "disabled\nboot=%s\nsig=%d\nwhere=%s\nuptime=%d\naddr=0x%lx\npc=%s\n", boot_no, sig, tw, up,
                c->have_sig && c->sig_code > 0 ? c->sig_addr : 0UL, c->have_regs ? where(c->pc) : "?");
            put(&f, "# %s (the Caddx video app) crashed while the frame tap vo_tap.so was loaded;\n"
                    "# the goggle video stopped until a power-cycle. The boot hook starts the video app\n"
                    "# without the frame tap (USB mode off) while the first line is \"disabled\".\n"
                    "# Re-enable it in the Ascent VRX USB Mod app (Status tab), or patch again.\n",
                prog);
            report_block(&f, c);
            snprintf(path, sizeof(path), "%s/vo_tap_fault.txt", mod_dir);
            if (write_file(path, f.p, f.n, 1)) lg("pid %d: cannot write %s", pid, path);
            free(f.p);
        }
        append_event("%s crashed (signal %d, in %s, pc %s) at %d s; frame tap disabled by the safeguard; report in crash/%s.txt", prog, sig, tw,
                     c->have_regs ? where(c->pc) : "?", up, prog);
    } else {
        append_event("%s crashed (signal %d, pc %s) at %d s; report in crash/%s.txt", prog, sig, c->have_regs ? where(c->pc) : "?", up, prog);
    }
    lg("pid %d (%s): signal %d, pc %s, report written%s", pid, prog, sig, c->have_regs ? where(c->pc) : "?", tap ? ", frame tap disabled" : "");
    free(o.p);
}

int main(int argc, char **argv)
{
    if (argc < 4) {
        fprintf(stderr, "crashd: started by the kernel for a crash (core_pattern \"|crashd %%p %%s %%c\"), not by hand\n");
        return 2;
    }
    alarm(60); /* the kernel waits for this program: never hold a crashed process for long */
    pid = atoi(argv[1]);
    sig = atoi(argv[2]);
    unsigned long long limit = strtoull(argv[3], NULL, 10);

    char self[PATH_MAX], exe[PATH_MAX], path[64];
    ssize_t k = readlink("/proc/self/exe", self, sizeof(self) - 1);
    self[k > 0 ? k : 0] = 0;
    snprintf(mod_dir, sizeof(mod_dir), "%s", self);
    char *slash = strrchr(mod_dir, '/');
    if (slash) *slash = 0;

    snprintf(path, sizeof(path), "/proc/%d/exe", pid);
    k = readlink(path, exe, sizeof(exe) - 1);
    exe[k > 0 ? k : 0] = 0;
    char *del = strstr(exe, " (deleted)");
    if (del) *del = 0;
    char prog[64];
    snprintf(prog, sizeof(prog), "%s", exe[0] ? base(exe) : "unknown");

    char line[64];
    FILE *st = fopen(RAM_DIR "/state", "r");
    if (st) {
        while (fgets(line, sizeof(line), st))
            if (!strncmp(line, "boot=", 5)) {
                line[strcspn(line, "\n")] = 0;
                snprintf(boot_no, sizeof(boot_no), "%s", line + 5);
            }
        fclose(st);
    }

    read_maps();
    int mine = exe[0] && (strlen(exe) > strlen(mod_dir)) && !strncmp(exe, mod_dir, strlen(mod_dir)) && exe[strlen(mod_dir)] == '/' &&
               !strchr(exe + strlen(mod_dir) + 1, '/');
    int tap = 0;
    for (int i = 0; i < nmaps && !tap; i++) tap = maps[i].path[0] && !strcmp(base(maps[i].path), "vo_tap.so");

    if (!mine && !tap) {
        write_core(limit, prog);
        return 0;
    }
    struct crash c;
    memset(&c, 0, sizeof(c));
    read_dump(&c);
    if (c.have_regs) {
        snprintf(path, sizeof(path), "/proc/%d/task/%d/comm", pid, c.tid);
        read_line(path, c.thread, sizeof(c.thread));
    }
    write_report(prog, tap, &c);
    return 0;
}
