/*
 * agent.h - declarations shared by all source files of vrxmod_agent.
 *
 * vrxmod_agent is the helper program of the Ascent VRX USB Mod (web-app install). The boot
 * hook in fpv_gnd_run.sh starts it once per boot and it runs until power-off. It has these
 * jobs, all in one program (README.md in this folder has the overview and a file map):
 *
 *   serial status   answers status/log requests over the USB serial port   serial.c, status.c
 *   network server  HTTP/WebSocket API on port 8080 of the USB network     net.c, http*.c, ws.c
 *   RTSP server     the video for VLC & co. on port 554 of the USB network net.c, rtsp.c
 *   housekeeping    keeps the RAM logs small, logs process starts/exits    log.c, status.c
 *
 * Video for the network and RTSP servers comes from the webcam encoder's ring buffer
 * (ring.c). The sections below follow the source files. Every .c file includes this first.
 */
#ifndef VRXMOD_AGENT_H
#define VRXMOD_AGENT_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE /* accept4, pipe2, strcasestr, posix_openpt, ... */
#endif
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#include "../uvc/vrx_shm.h" /* layout of the H.264 ring buffer, shared with the webcam code */

#define AGENT_VERSION "3" /* reported in the status ("agent=") and by /api/hello. 3: RTSP */

/* ---- main.c: settings and process-wide state ----------------------------------------- */

/* Paths and settings. The defaults are the real VRX paths; each can be overridden with an
 * environment variable for testing (in brackets), e.g. to run a second copy from /tmp.
 * (VRXMOD_VM and VRXMOD_VL are named after the boot hook's shell variables $VM and $VL, which
 * hold the same two folders.) */
struct agent_config {
    const char *mod_dir; /* the mod's files in flash      /usrdata/fpv/vrxmod   [VRXMOD_VM]  */
    const char *ram_dir; /* RAM folder: logs, state, token, lock /tmp/vrxmod      [VRXMOD_VL]  */
    const char *req; /* serial request file (uploaded by app)   /tmp/vrxmod_req   [VRXMOD_REQ] */
    const char *tty; /* serial port the Caddx updater uses      /dev/ttyGS0       [VRXMOD_TTY] */
    const char *shm; /* H.264 ring buffer of the webcam encoder /dev/shm/vrx_h264 [VRXMOD_SHM] */
    int http_port;   /* network server port, 0 = off            8080   [VRXMOD_HTTP_PORT] */
    int rtsp_port;   /* RTSP server port, 0 = off               554    [VRXMOD_RTSP_PORT] */
    int rtsp_forced; /* 1 if VRXMOD_RTSP_PORT is set: serve RTSP even if Caddx's RTSP is loaded */
};
extern struct agent_config cfg;

/* File descriptors of the main process that the per-connection child processes must close
 * (see net.c). -1 when not open. */
extern int lock_fd; /* single-instance lock, held while the agent runs */
extern int ino_fd;  /* inotify watch for the serial request file */

/* ---- util.c: small helpers ------------------------------------------------------------- */

/* Milliseconds of CLOCK_MONOTONIC: for timeouts and intervals (never jumps with the date). */
int64_t mono_ms(void);

/* Writes the system uptime in seconds ("612.66", from /proc/uptime) to out, "?" on error. */
void uptime_str(char *out, size_t n);

/* Growable byte buffer. Start with buf_t b = {0}; free with buf_free(&b). The content is
 * always followed by a 0 byte, so b.p can be used as a C string when it holds text.
 * On out-of-memory, appends are dropped silently (the agent keeps running). */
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
 * blocked. Needed because ignored signals survive exec, and the boot hook starts the agent in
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

/* ---- log.c: the agent's own log and the RAM log limit --------------------------------- */

/* Appends "[uptime] message" to /tmp/vrxmod/agent.log (printf-style). Safe from any process. */
void log_msg(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* Cuts every *.log in /tmp/vrxmod above 96 KB back to its newest 48 KB (whole lines). */
void logs_trim(void);

/* ---- status.c: what the status reports ------------------------------------------------ */

/* Logs processes of interest that started or exited since the last call (agent.log).
 * full = 0: cheap check of the known PIDs only (rescans if one is gone);
 * full = 1: rescan /proc to also notice newly started processes.
 * first = 1 on the first call: logs "running" instead of "started". */
void procs_watch(int full, int first);

/* Takes a CPU-time sample from /proc/stat. Call once a second from the main loop: the status
 * reports the share of time the cores were busy over the last 10 s ("cpu_busy="). */
void cpu_sample(void);

/* Appends the status as key=value lines (agent version, uptime, boot hook state, process IDs,
 * RTSP, webcam, network server and token, memory, CPU use). */
void status_build(buf_t *out);

/* Builds the reply payload for "status" or "dump": a sequence of
 *   "@file <name> <bytes sent> <file size>\n<bytes>\n"  or  "@missing <name>\n"
 * sections. The first is "status"; "status" adds the safeguard flag and the USB mode setting,
 * "dump" also the event log and every RAM log (newest 64 KB of each). */
void reply_build(const char *cmd, buf_t *out);

/* ---- serial.c: status requests over the USB serial port ------------------------------- */

/* Starts watching the request file's folder with inotify. Returns the inotify fd (also
 * stored in ino_fd), or -1 if inotify isn't available (the main loop then polls). */
int serial_watch_init(void);

/* Reads the pending inotify events. Returns 1 if one of them concerns the request file. */
int serial_watch_drain(void);

/* Looks at the request file: if it is complete and valid, answers it on the serial port and
 * deletes it; if it stays incomplete or invalid for 10 s, deletes it. Cheap when absent. */
void serial_check_request(void);

/* ---- net.c: listening sockets and connections ----------------------------------------- */

enum { NET_HTTP, NET_RTSP, NET_COUNT }; /* the servers, in net.c's listener table */

/* Access token for the HTTP API: 32 lowercase hex digits, new at every start. */
extern char http_token[33];

/* Creates the token and saves it to /tmp/vrxmod/token (mode 600). */
void token_create(void);

/* Opens every enabled server's listening socket that isn't open yet. A failed attempt is
 * retried after 5 s (e.g. port still busy at boot). Call from the main loop. */
void net_open(void);

/* Adds a pollfd (POLLIN) for each open listening socket to pf (room for NET_COUNT), stores
 * the server of each in ids, and returns how many were added. */
int net_pollfds(struct pollfd *pf, int *ids);

/* Accepts every waiting connection of a server and hands each to its own child process. */
void net_accept(int id);

/* The listening socket of a server, or -1 while not listening. */
int net_listen_fd(int id);

/* Collects child processes that have finished (call regularly from the main loop). */
void net_reap(void);

/* ---- ring.c: reading the webcam encoder's H.264 ring buffer --------------------------- */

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
#define RING_FRAME_MAX VRX_SLOT_MAX

/* Maps the ring buffer. NULL if it doesn't exist or isn't initialised (the H.264 library
 * isn't loaded: USB modes without the webcam). Release with ring_close. */
struct vrx_shm *ring_open(void);
void ring_close(struct vrx_shm *ring);

/* Starts a reader at the newest frame, waiting for a keyframe (and asking for one). */
void ring_start(struct vrx_shm *ring, struct ring_reader *rd);

/* Tells the producer someone is watching. It encodes only while this happens at least every
 * ~2 s, so call it at least once a second while a viewer is connected. */
void ring_heartbeat(struct vrx_shm *ring);

/* Asks the producer for a keyframe soon. */
void ring_want_keyframe(struct vrx_shm *ring);

/* Copies the next frame in order into f->data. Returns 1 with f filled in, 0 if no new frame
 * is ready yet. A reader that fell behind skips ahead to the next keyframe. */
int ring_take(struct vrx_shm *ring, struct ring_reader *rd, struct ring_frame *f);

/* ---- rtsp.c: RTSP server ---------------------------------------------------------------- */

/* Serves one RTSP client connection (in its own child process, see net.c). */
void rtsp_handle(int fd);

/* ---- http.c: network server ------------------------------------------------------------- */

/* Serves one HTTP connection (in its own child process, see net.c). */
void http_handle(int fd);

#endif
