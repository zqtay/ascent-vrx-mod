/*
 * common.h - declarations shared by the mod's daemons (README.md in this folder).
 *
 * The Ascent VRX Mod (web-app install) runs three small daemons, each a program of its own
 * that the boot hook in fpv_gnd_run.sh starts once per boot, if it is installed:
 *
 *   statusd   answers status/log requests over the USB serial port; keeps the RAM logs small and
 *             logs process starts/exits                                    ../statusd/
 *   rtspd     RTSP server: the video for VLC & co. on port 554             ../rtspd/
 *   remoted   HTTP/WebSocket API on port 8080: Live video, terminal, files, commands ../remoted/
 *
 * This folder holds what they share: settings, small helpers, the log, the status payload, the
 * listening socket with its child process per connection (rtspd, remoted) and the reader of the
 * frame tap's ring buffer (rtspd, remoted). Each program compiles in the files it uses. Every .c
 * file includes this first.
 */
#ifndef MODS_COMMON_H
#define MODS_COMMON_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE /* accept4, pipe2, strcasestr, posix_openpt, ... */
#endif
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#include "../vo_tap/vo_tap_ring.h" /* layout of the H.264 ring buffer written by vo_tap.so */

#define MODS_VERSION "7" /* reported in the status ("version="), by /api/hello and in RTSP replies.
                            3: RTSP. 4: folders /usrdata/fpv/mods and /tmp/mods.
                            5: the agent split into statusd, rtspd and remoted.
                            6: everything in RAM under /tmp/mods: request /tmp/mods/req/status,
                               frame ring /tmp/mods/vo_tap_h264.
                            7: no USB mode: the installed parts decide what runs (state video=, webcam=) */

/* ---- config.c: settings and process set-up --------------------------------------------- */

/* Set by each program's main.c: "statusd", "rtspd" or "remoted". Names its log
 * (/tmp/mods/<name>.log) and its single-instance lock (/tmp/mods/<name>.lock). */
extern const char *prog_name;

/* Paths and settings. The defaults are the real VRX paths; each can be overridden with an
 * environment variable for testing (in brackets), e.g. to run a second copy from /tmp. */
struct mods_config {
    const char *mod_dir; /* the mod's files in flash           /usrdata/fpv/mods [MODS_DIR]     */
    const char *ram_dir; /* RAM folder: logs, state, token, locks /tmp/mods       [MODS_RAM_DIR] */
    const char *req; /* serial request file (uploaded by app)   /tmp/mods/req/status [MODS_REQ]  */
    const char *tty; /* serial port the Caddx updater uses      /dev/ttyGS0       [MODS_TTY]     */
    const char *shm; /* H.264 ring buffer of the frame tap      /tmp/mods/vo_tap_h264 [MODS_SHM] */
    int http_port;   /* remoted's port, 0 = off                 8080   [MODS_HTTP_PORT] */
    int rtsp_port;   /* rtspd's port, 0 = off                   554    [MODS_RTSP_PORT] */
    int radio_port;  /* Caddx's radio daemon on 127.0.0.1, 0 = don't ask it  50000 [MODS_RADIO_PORT] */
};
extern struct mods_config cfg;

/* Applies the MODS_* environment overrides, ignores SIGPIPE and SIGHUP, and creates the RAM
 * folder. Call first in main. */
void mods_setup(void);

/* Takes the program's single-instance lock (/tmp/mods/<prog_name>.lock). Returns 0 if this is
 * the only copy using this RAM folder, -1 if another one already runs. The kernel releases the
 * lock when the program exits, so a crash never leaves a stale lock behind. */
int take_lock(void);
extern int lock_fd; /* the lock's descriptor (child processes close it), -1 before take_lock */

/* ---- util.c: small helpers ------------------------------------------------------------- */

/* Milliseconds of CLOCK_MONOTONIC: for timeouts and intervals (never jumps with the date). */
int64_t mono_ms(void);

/* Writes the system uptime in seconds ("612.66", from /proc/uptime) to out, "?" on error. */
void uptime_str(char *out, size_t n);

/* Growable byte buffer. Start with buf_t b = {0}; free with buf_free(&b). The content is
 * always followed by a 0 byte, so b.p can be used as a C string when it holds text.
 * On out-of-memory, appends are dropped silently (the program keeps running). */
typedef struct {
    char *p;    /* data (NULL while empty) */
    size_t n;   /* bytes used */
    size_t cap; /* bytes allocated */
} buf_t;
void buf_put(buf_t *b, const void *d, size_t n);
void buf_printf(buf_t *b, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
#define BUF_PUTS(b, lit) buf_put((b), (lit), sizeof(lit) - 1) /* append a string literal */
void buf_free(buf_t *b);

/* Appends the last max bytes of a regular file to out (the whole file if it is smaller).
 * Returns the file's full size, or -1 if it can't be opened or isn't a regular file. */
long read_tail(const char *path, size_t max, buf_t *out);

/* Writes all n bytes to fd, also when fd is non-blocking (waits with poll). Gives up at
 * deadline_ms (mono_ms time). Returns 0 when everything was written, -1 otherwise. */
int write_all(int fd, const void *p, size_t n, int64_t deadline_ms);

/* Sends all n bytes on a socket (blocking, limited by the socket's send timeout). flags: extra
 * send() flags such as MSG_MORE. Returns 0 or -1. Never raises SIGPIPE. */
int send_all(int fd, const void *p, size_t n, int flags);

/* For processes we start (shells, commands): default handling for every signal and nothing
 * blocked. Needed because ignored signals survive exec, and the boot hook starts the daemons in
 * the background of a script, which ignores SIGINT: without this, Ctrl-C would do nothing. */
void reset_signals(void);

/* Fills buf with n random bytes from /dev/urandom (a time/PID mix if that fails). */
void random_bytes(void *buf, size_t n);

/* ---- codec.c: checksums and encodings --------------------------------------------------- */

/* CRC-32 as in zlib. Start with crc = 0; to checksum data in pieces, pass the previous result. */
uint32_t crc32_update(uint32_t crc, const void *d, size_t n);

/* Appends the base64 of d to out. wrap76: insert CRLF after every 76 characters. */
void base64_encode(const void *d, size_t n, buf_t *out, int wrap76);

/* SHA-1 digest of d (needed only for the WebSocket handshake). */
void sha1(const void *d, size_t n, uint8_t out[20]);

/* ---- log.c: the program's own log and the RAM log limit ------------------------------- */

/* Appends "[uptime] message" to /tmp/mods/<prog_name>.log (printf-style). Safe from any process. */
void log_msg(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* Cuts every *.log in /tmp/mods above 96 KB back to its newest 48 KB (whole lines). statusd
 * calls it every 10 s. */
void logs_trim(void);

/* ---- status.c: what the status reports (statusd, and remoted's /api/status) ------------ */

/* Logs processes of interest that started or exited since the last call (statusd.log).
 * full = 0: cheap check of the known PIDs only (rescans if one is gone);
 * full = 1: rescan /proc to also notice newly started processes.
 * first = 1 on the first call: logs "running" instead of "started". */
void procs_watch(int full, int first);

/* Takes a CPU-time sample from /proc/stat. statusd calls it once a second: the status reports
 * the share of time the cores were busy over the last 10 s ("cpu_busy="). Each sample also
 * replaces /tmp/mods/cpu with those lines; a program that doesn't sample (remoted) reports the
 * figure from that file while it is at most 5 s old, else no CPU use. */
void cpu_sample(void);

/* ---- radio.c: the radio link, from Caddx's radio daemon (daemon_sdio, TCP 50000) ------------ */

/* Appends radio_link= (connected, searching, unavailable) and, as far as known, the video
 * frequency and bandwidth, MCS, throughput, uplink transmit power and signal level, plus
 * radio_ms= (how long the read took). Read-only requests; at most 300 ms. */
void radio_status(buf_t *b);

/* Appends the status as key=value lines (version, uptime, boot hook state, fan, process IDs,
 * RTSP, webcam, network server and token, memory, CPU use, radio link). */
void status_build(buf_t *out);

/* Builds the reply payload for "status" or "dump": a sequence of
 *   "@file <name> <bytes sent> <file size>\n<bytes>\n"  or  "@missing <name>\n"
 * sections. The first is "status"; "status" adds the two safeguard flags and the settings
 * (fan curve), "dump" also the event log, the crash reports and every RAM log
 * (newest 64 KB of each). */
void reply_build(const char *cmd, buf_t *out);

/* ---- net.c: one server's listening socket and its connections (rtspd, remoted) -------- */

/* Runs a server for ever: listens on port (retrying every 5 s while that fails, e.g. port still
 * busy at boot), accepts only clients on the USB network link or the VRX itself, and serves
 * each connection with serve(fd) in its own child process (at most 10 at a time). name is for
 * the log. Never returns. */
void net_serve(const char *name, int port, void (*serve)(int fd));

/* ---- ring.c: reading the frame tap's H.264 ring buffer (rtspd, remoted) ---------------- */

/* A reader's position in the ring. Each reader (video viewer, RTSP viewer) has its own. */
struct ring_reader {
    uint32_t next; /* frame number to read next */
    int need_key;  /* skip frames until a keyframe (at the start and after falling behind) */
};

/* One frame taken from the ring: an H.264 access unit in Annex B format (with start codes). */
struct ring_frame {
    uint32_t seq;      /* frame number + 1 (as in the ring) */
    uint16_t width, height;
    int key;           /* 1 = keyframe (IDR, with SPS and PPS in front) */
    size_t len;        /* bytes in data */
    uint8_t *data;     /* caller's buffer of RING_FRAME_MAX bytes */
};
#define RING_FRAME_MAX VO_TAP_SLOT_MAX

/* Maps the ring buffer. NULL if it doesn't exist or isn't initialised (the frame tap isn't
 * loaded: no video this boot). Release with ring_close. */
struct vo_tap_ring *ring_open(void);
void ring_close(struct vo_tap_ring *ring);

/* Starts a reader at the newest frame, waiting for a keyframe (and asking for one). */
void ring_start(struct vo_tap_ring *ring, struct ring_reader *rd);

/* Tells the producer someone is watching. It encodes only while this happens at least every
 * ~2 s, so call it at least once a second while a viewer is connected. */
void ring_heartbeat(struct vo_tap_ring *ring);

/* Asks the producer for a keyframe soon. */
void ring_want_keyframe(struct vo_tap_ring *ring);

/* Copies the next frame in order into f->data. Returns 1 with f filled in, 0 if no new frame
 * is ready yet. A reader that fell behind skips ahead to the next keyframe. */
int ring_take(struct vo_tap_ring *ring, struct ring_reader *rd, struct ring_frame *f);

#endif
