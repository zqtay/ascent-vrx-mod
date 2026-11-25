/*
 * UVC gadget streamer for the Caddx Ascent VRX (Artosyn Linux 4.9 f_uvc, configfs gadget).
 *
 * Formats offered (must match mods_uvc_gadget.sh, in header link order):
 *   1 = H.264 (frame-based) 1280x720 - live video from vo_tap.so (mods/vo_tap) via /dev/shm/vo_tap_h264
 *   2 = MJPEG 1280x720               - test pattern (directory of .jpg files), for diagnosis
 *
 * Usage: uvc_stream [-d /dev/videoN] [-w] [dir_with_test_jpgs]
 *        -w = bench watchdog: exit if no host connects within 20 s (used by uvc_run.sh)
 * Build: python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o mods_uvc_stream uvc_stream.c
 *
 * Artosyn f_uvc notes: USB connects only once this program opens the video node and never
 * reconnects after it closes (reboot needed); BULK mode, so streaming starts on COMMIT (no
 * STREAMON event); dwMaxPayloadTransferSize must equal configfs streaming_maxpayload.
 *
 * A crash is reported by the mod's crash collector crashd (mods/crashd), which the kernel runs for
 * every crash; uvc_start.sh copies its report into the webcam's safeguard flag.
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/usb/ch9.h>
#include <linux/videodev2.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "../vo_tap/vo_tap_ring.h"

/* ---- f_uvc userspace ABI (drivers/usb/gadget/function/uvc.h in Linux 4.9) ---- */
#define UVC_EVENT_CONNECT    (V4L2_EVENT_PRIVATE_START + 0)
#define UVC_EVENT_DISCONNECT (V4L2_EVENT_PRIVATE_START + 1)
#define UVC_EVENT_STREAMON   (V4L2_EVENT_PRIVATE_START + 2)
#define UVC_EVENT_STREAMOFF  (V4L2_EVENT_PRIVATE_START + 3)
#define UVC_EVENT_SETUP      (V4L2_EVENT_PRIVATE_START + 4)
#define UVC_EVENT_DATA       (V4L2_EVENT_PRIVATE_START + 5)
struct uvc_request_data { int32_t length; uint8_t data[60]; };
struct uvc_event {
    union {
        int speed;
        struct usb_ctrlrequest req;
        struct uvc_request_data data;
    };
};
#define UVCIOC_SEND_RESPONSE _IOW('U', 1, struct uvc_request_data)

#define UVC_SET_CUR  0x01
#define UVC_GET_CUR  0x81
#define UVC_GET_MIN  0x82
#define UVC_GET_MAX  0x83
#define UVC_GET_RES  0x84
#define UVC_GET_LEN  0x85
#define UVC_GET_INFO 0x86
#define UVC_GET_DEF  0x87
#define UVC_VS_PROBE_CONTROL  1
#define UVC_VS_COMMIT_CONTROL 2

struct uvc_streaming_control {
    uint16_t bmHint;
    uint8_t  bFormatIndex;
    uint8_t  bFrameIndex;
    uint32_t dwFrameInterval;
    uint16_t wKeyFrameRate;
    uint16_t wPFrameRate;
    uint16_t wCompQuality;
    uint16_t wCompWindowSize;
    uint16_t wDelay;
    uint32_t dwMaxVideoFrameSize;
    uint32_t dwMaxPayloadTransferSize;
    uint32_t dwClockFrequency;
    uint8_t  bmFramingInfo;
    uint8_t  bPreferedVersion;
    uint8_t  bMinVersion;
    uint8_t  bMaxVersion;
} __attribute__((packed));

/* ---- configuration (must match mods_uvc_gadget.sh) ---- */
#define WIDTH  1280
#define HEIGHT 720
#define FMT_H264  1
#define FMT_MJPEG 2
#define NFORMATS  2
#define MJPEG_MAX_FRAME (WIDTH * HEIGHT * 2)
#define H264_MAX_FRAME  VO_TAP_SLOT_MAX
#define NBUFS 4
static const uint32_t intervals[] = {166666, 333333}; /* 60, 30 fps */
static uint32_t max_payload = 1024;

static int64_t mono_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int read_int_file(const char *p, int def)
{
    FILE *f = fopen(p, "r");
    int v = def;
    if (f) { if (fscanf(f, "%d", &v) != 1) v = def; fclose(f); }
    return v;
}

/* ---- test pattern (MJPEG) ---- */
static uint8_t **frames;
static size_t *frame_len;
static int nframes, cur_frame;

static int load_frames(const char *dir)
{
    DIR *d = opendir(dir);
    if (!d) { perror(dir); return -1; }
    struct dirent *e;
    char *names[512];
    int n = 0;
    while ((e = readdir(d)) && n < 512)
        if (strstr(e->d_name, ".jpg")) names[n++] = strdup(e->d_name);
    closedir(d);
    for (int i = 0; i < n; i++)
        for (int j = i + 1; j < n; j++)
            if (strcmp(names[i], names[j]) > 0) { char *t = names[i]; names[i] = names[j]; names[j] = t; }
    frames = calloc(n ? n : 1, sizeof(*frames));
    frame_len = calloc(n ? n : 1, sizeof(*frame_len));
    for (int i = 0; i < n; i++) {
        char p[512];
        snprintf(p, sizeof(p), "%s/%s", dir, names[i]);
        FILE *f = fopen(p, "rb");
        if (!f) continue;
        fseek(f, 0, SEEK_END);
        long sz = ftell(f);
        fseek(f, 0, SEEK_SET);
        if (sz <= 0 || sz > MJPEG_MAX_FRAME) { fclose(f); continue; }
        frames[nframes] = malloc(sz);
        frame_len[nframes] = fread(frames[nframes], 1, sz, f);
        fclose(f);
        nframes++;
    }
    printf("uvc_stream: loaded %d test frames from %s\n", nframes, dir);
    return 0;
}

/* ---- live H.264 ring ---- */
static struct vo_tap_ring *shm;
static int64_t shm_retry_ms;
/* Host-activity tracking: in BULK mode the host never sends "stream off" when an app stops
 * reading, so the producer heartbeat must follow actual buffer consumption (DQBUF). */
static int64_t last_progress_ms;
static int host_paused;
#define HOST_IDLE_MS 2000

static int host_reading(void)
{
    return mono_ms() - last_progress_ms < HOST_IDLE_MS;
}
static uint32_t h264_next;
static int h264_need_key;
static uint32_t h264_sent, h264_skipped;

static void shm_try_open(void)
{
    if (shm || mono_ms() < shm_retry_ms) return;
    shm_retry_ms = mono_ms() + 1000;
    int f = open(VO_TAP_RING_PATH, O_RDWR);
    if (f < 0) return;
    void *p = mmap(NULL, sizeof(struct vo_tap_ring), PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    close(f);
    if (p == MAP_FAILED) return;
    shm = p;
    printf("uvc_stream: live source %s attached\n", VO_TAP_RING_PATH);
}

static void h264_reset(void)
{
    shm_try_open();
    if (!shm) return;
    h264_next = shm->written;
    h264_need_key = 1;
    shm->want_idr = 1;
}

/* Copy the next in-order H.264 access unit into dst. Returns length, 0 if none yet. */
static size_t h264_take(uint8_t *dst, size_t cap)
{
    shm_try_open();
    if (!shm || shm->magic != VO_TAP_RING_MAGIC) return 0;
    if (host_reading()) shm->want_ms = (uint64_t)mono_ms(); /* heartbeat: keep the producer encoding */
    for (;;) {
        uint32_t written = shm->written;
        if (written == h264_next) return 0;
        if (written - h264_next >= VO_TAP_SLOTS - 1) { /* fell behind: resync on a keyframe */
            h264_next = written - 1;
            h264_need_key = 1;
            shm->want_idr = 1;
            h264_skipped++;
        }
        struct vo_tap_slot *s = &shm->slot[h264_next % VO_TAP_SLOTS];
        uint32_t want = h264_next + 1;
        if (s->seq != want) { h264_next++; h264_skipped++; continue; }
        __sync_synchronize();
        uint32_t len = s->len, key = s->key, w = s->width, h = s->height;
        if (w != WIDTH || h != HEIGHT || len > cap) { h264_next++; h264_skipped++; continue; }
        if (h264_need_key && !key) { h264_next++; continue; }
        memcpy(dst, shm->data[h264_next % VO_TAP_SLOTS], len);
        __sync_synchronize();
        if (s->seq != want) { h264_next++; h264_skipped++; continue; } /* overwritten meanwhile */
        h264_next++;
        if (key && h264_need_key) printf("uvc_stream: H.264 keyframe, streaming live\n");
        h264_need_key = 0;
        h264_sent++;
        return len;
    }
}

/* ---- UVC state ---- */
static int fd = -1;
static struct uvc_streaming_control probe, commit;
static int pending_control;
static int streaming_intf = 1, connected, watchdog;
static struct { void *mem; size_t len; } bufs[NBUFS];
static int nbufs, streaming, streamon_done;
static int free_bufs[NBUFS], nfree;
static int cur_format = FMT_MJPEG;
static long frame_ns = 33333333;
static struct timespec next_t;

static void fill_ctrl(struct uvc_streaming_control *c, int format, int interval_idx)
{
    memset(c, 0, sizeof(*c));
    c->bmHint = 1;
    c->bFormatIndex = format;
    c->bFrameIndex = 1;
    c->dwFrameInterval = intervals[interval_idx];
    c->dwMaxVideoFrameSize = format == FMT_H264 ? H264_MAX_FRAME : MJPEG_MAX_FRAME;
    c->dwMaxPayloadTransferSize = max_payload;
    c->bmFramingInfo = 3;
    c->bPreferedVersion = 1;
    c->bMinVersion = 1;
    c->bMaxVersion = 1;
}

static uint32_t clamp_interval(uint32_t want)
{
    for (unsigned i = 0; i < sizeof(intervals) / sizeof(intervals[0]); i++)
        if (want && intervals[i] >= want) return intervals[i];
    return intervals[1];
}

static void handle_setup(const struct usb_ctrlrequest *req, struct uvc_request_data *resp)
{
    uint8_t cs = req->wValue >> 8;
    uint16_t len = req->wLength;
    resp->length = -EL2HLT; /* stall unless handled */
    if ((req->bRequestType & USB_TYPE_MASK) != USB_TYPE_CLASS) return;
    if ((req->wIndex & 0xff) != streaming_intf || (req->wIndex >> 8) != 0) return;
    if (cs != UVC_VS_PROBE_CONTROL && cs != UVC_VS_COMMIT_CONTROL) return;
    struct uvc_streaming_control *c = (cs == UVC_VS_PROBE_CONTROL) ? &probe : &commit;
    size_t sz = len < sizeof(*c) ? len : sizeof(*c);
    struct uvc_streaming_control t;
    switch (req->bRequest) {
    case UVC_SET_CUR:  pending_control = cs; resp->length = len; break;
    case UVC_GET_CUR:  memcpy(resp->data, c, sz); resp->length = sz; break;
    case UVC_GET_MIN:
    case UVC_GET_DEF:  fill_ctrl(&t, probe.bFormatIndex ? probe.bFormatIndex : FMT_H264, 1);
                       memcpy(resp->data, &t, sz); resp->length = sz; break;
    case UVC_GET_MAX:  fill_ctrl(&t, probe.bFormatIndex ? probe.bFormatIndex : FMT_H264, 0);
                       memcpy(resp->data, &t, sz); resp->length = sz; break;
    case UVC_GET_RES:  memset(resp->data, 0, sz); resp->length = sz; break;
    case UVC_GET_LEN:  resp->data[0] = sizeof(*c) & 0xff; resp->data[1] = 0; resp->length = 2; break;
    case UVC_GET_INFO: resp->data[0] = 0x03; resp->length = 1; break;
    }
}

static void stream_stop(void);
static int stream_start(void);

static void handle_data(const struct uvc_request_data *d)
{
    struct uvc_streaming_control *target = pending_control == UVC_VS_COMMIT_CONTROL ? &commit : &probe;
    struct uvc_streaming_control in;
    memset(&in, 0, sizeof(in));
    memcpy(&in, d->data, d->length < (int)sizeof(in) ? d->length : (int)sizeof(in));
    int fmt = (in.bFormatIndex >= 1 && in.bFormatIndex <= NFORMATS) ? in.bFormatIndex : FMT_H264;
    fill_ctrl(target, fmt, 1);
    target->dwFrameInterval = clamp_interval(in.dwFrameInterval);
    int was_commit = pending_control == UVC_VS_COMMIT_CONTROL;
    pending_control = 0;
    if (was_commit) {
        frame_ns = (long)commit.dwFrameInterval * 100;
        cur_format = commit.bFormatIndex;
        printf("uvc_stream: commit format %s, interval %u (%.1f fps)\n",
               cur_format == FMT_H264 ? "H.264" : "MJPEG", commit.dwFrameInterval, 1e7 / commit.dwFrameInterval);
        /* BULK mode: no STREAMON event, streaming starts on COMMIT; restart on re-commit */
        stream_stop();
        stream_start();
    }
}

static void stream_stop(void)
{
    if (!streaming) return;
    int type = V4L2_BUF_TYPE_VIDEO_OUTPUT;
    if (streamon_done) ioctl(fd, VIDIOC_STREAMOFF, &type);
    for (int i = 0; i < nbufs; i++) munmap(bufs[i].mem, bufs[i].len);
    struct v4l2_requestbuffers rb = {0};
    rb.type = V4L2_BUF_TYPE_VIDEO_OUTPUT; rb.memory = V4L2_MEMORY_MMAP; rb.count = 0;
    ioctl(fd, VIDIOC_REQBUFS, &rb);
    nbufs = 0; nfree = 0; streaming = 0; streamon_done = 0;
    printf("uvc_stream: stream off (H.264 sent %u, skipped %u)\n", h264_sent, h264_skipped);
}

static int stream_start(void)
{
    if (streaming) return 0;
    struct v4l2_format fmt = {0};
    fmt.type = V4L2_BUF_TYPE_VIDEO_OUTPUT;
    fmt.fmt.pix.width = WIDTH;
    fmt.fmt.pix.height = HEIGHT;
    fmt.fmt.pix.pixelformat = cur_format == FMT_H264 ? V4L2_PIX_FMT_H264 : V4L2_PIX_FMT_MJPEG;
    fmt.fmt.pix.field = V4L2_FIELD_NONE;
    fmt.fmt.pix.sizeimage = cur_format == FMT_H264 ? H264_MAX_FRAME : MJPEG_MAX_FRAME;
    if (ioctl(fd, VIDIOC_S_FMT, &fmt) < 0) perror("VIDIOC_S_FMT");

    struct v4l2_requestbuffers rb = {0};
    rb.type = V4L2_BUF_TYPE_VIDEO_OUTPUT; rb.memory = V4L2_MEMORY_MMAP; rb.count = NBUFS;
    if (ioctl(fd, VIDIOC_REQBUFS, &rb) < 0) { perror("VIDIOC_REQBUFS"); return -1; }
    nbufs = rb.count;
    nfree = 0;
    for (int i = 0; i < nbufs; i++) {
        struct v4l2_buffer b = {0};
        b.type = V4L2_BUF_TYPE_VIDEO_OUTPUT; b.memory = V4L2_MEMORY_MMAP; b.index = i;
        if (ioctl(fd, VIDIOC_QUERYBUF, &b) < 0) { perror("VIDIOC_QUERYBUF"); return -1; }
        bufs[i].len = b.length;
        bufs[i].mem = mmap(NULL, b.length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, b.m.offset);
        if (bufs[i].mem == MAP_FAILED) { perror("mmap"); return -1; }
        free_bufs[nfree++] = i;
    }
    streaming = 1;
    streamon_done = 0;
    last_progress_ms = mono_ms(); /* grace period until the host starts reading */
    host_paused = 0;
    if (cur_format == FMT_H264) h264_reset();
    clock_gettime(CLOCK_MONOTONIC, &next_t);
    printf("uvc_stream: stream start (%s), %d buffers of %zu bytes\n",
           cur_format == FMT_H264 ? "H.264" : "MJPEG", nbufs, bufs[0].len);
    return 0;
}

static void queue_buf(int idx, size_t len)
{
    struct v4l2_buffer b = {0};
    b.type = V4L2_BUF_TYPE_VIDEO_OUTPUT; b.memory = V4L2_MEMORY_MMAP; b.index = idx;
    b.bytesused = len;
    if (ioctl(fd, VIDIOC_QBUF, &b) < 0) { perror("VIDIOC_QBUF"); free_bufs[nfree++] = idx; return; }
    if (!streamon_done) {
        int type = V4L2_BUF_TYPE_VIDEO_OUTPUT;
        if (ioctl(fd, VIDIOC_STREAMON, &type) < 0) perror("VIDIOC_STREAMON");
        else { streamon_done = 1; printf("uvc_stream: STREAMON\n"); }
    }
}

static void ts_add(struct timespec *t, long ns)
{
    t->tv_nsec += ns;
    while (t->tv_nsec >= 1000000000) { t->tv_nsec -= 1000000000; t->tv_sec++; }
}

/* Fill free buffers with the next frames of the committed format. */
static void service(void)
{
    if (!streaming) return;
    while (nfree > 0) {
        int idx = free_bufs[nfree - 1];
        size_t n = 0;
        if (cur_format == FMT_H264) {
            n = h264_take(bufs[idx].mem, bufs[idx].len);
            if (!n) return; /* wait for the next encoded frame */
        } else {
            struct timespec now;
            clock_gettime(CLOCK_MONOTONIC, &now);
            if (streamon_done && (now.tv_sec < next_t.tv_sec || (now.tv_sec == next_t.tv_sec && now.tv_nsec < next_t.tv_nsec)))
                return; /* pace the test pattern to the committed frame rate */
            ts_add(&next_t, frame_ns);
            if (!nframes) return;
            n = frame_len[cur_frame];
            if (n > bufs[idx].len) n = bufs[idx].len;
            memcpy(bufs[idx].mem, frames[cur_frame], n);
            cur_frame = (cur_frame + 1) % nframes;
        }
        nfree--;
        queue_buf(idx, n);
    }
}

static void handle_event(void)
{
    struct v4l2_event ev;
    if (ioctl(fd, VIDIOC_DQEVENT, &ev) < 0) { perror("VIDIOC_DQEVENT"); return; }
    struct uvc_event *uev = (struct uvc_event *)&ev.u.data;
    struct uvc_request_data resp;
    memset(&resp, 0, sizeof(resp));
    switch (ev.type) {
    case UVC_EVENT_CONNECT:    printf("uvc_stream: connect\n"); connected = 1; return;
    case UVC_EVENT_DISCONNECT: printf("uvc_stream: disconnect\n"); stream_stop(); return;
    case UVC_EVENT_STREAMON:   stream_start(); return;
    case UVC_EVENT_STREAMOFF:  stream_stop(); return;
    case UVC_EVENT_SETUP:      handle_setup(&uev->req, &resp); break;
    case UVC_EVENT_DATA:       handle_data(&uev->data); return;
    default: return;
    }
    if (ioctl(fd, UVCIOC_SEND_RESPONSE, &resp) < 0) perror("UVCIOC_SEND_RESPONSE");
}

int main(int argc, char **argv)
{
    const char *dev = NULL, *dir = NULL;
    setvbuf(stdout, NULL, _IOLBF, 0);
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-d") && i + 1 < argc) dev = argv[++i];
        else if (!strcmp(argv[i], "-w")) watchdog = 1;
        else dir = argv[i];
    }
    if (dir) load_frames(dir);

    char path[64];
    if (!dev) {
        for (int i = 0; i < 16 && !dev; i++) {
            snprintf(path, sizeof(path), "/dev/video%d", i);
            if (access(path, F_OK) == 0) dev = path;
        }
    }
    if (!dev) { fprintf(stderr, "uvc_stream: no /dev/video* (is the UVC gadget bound?)\n"); return 1; }
    fd = open(dev, O_RDWR | O_NONBLOCK);
    if (fd < 0) { perror(dev); return 1; }
    struct v4l2_capability cap;
    if (ioctl(fd, VIDIOC_QUERYCAP, &cap) == 0)
        printf("uvc_stream: %s driver=%s card=%s\n", dev, cap.driver, cap.card);

    unsigned evs[] = {UVC_EVENT_CONNECT, UVC_EVENT_DISCONNECT, UVC_EVENT_STREAMON,
                      UVC_EVENT_STREAMOFF, UVC_EVENT_SETUP, UVC_EVENT_DATA};
    for (unsigned i = 0; i < sizeof(evs) / sizeof(evs[0]); i++) {
        struct v4l2_event_subscription sub = {0};
        sub.type = evs[i];
        if (ioctl(fd, VIDIOC_SUBSCRIBE_EVENT, &sub) < 0) perror("VIDIOC_SUBSCRIBE_EVENT");
    }
    const char *U = "/sys/kernel/config/usb_gadget/g1/functions/uvc.usb0";
    snprintf(path, sizeof(path), "%s/streaming/bInterfaceNumber", U);
    streaming_intf = read_int_file(path, 5);
    snprintf(path, sizeof(path), "%s/streaming_maxpayload", U);
    max_payload = read_int_file(path, 1024);
    fill_ctrl(&probe, FMT_H264, 1);
    fill_ctrl(&commit, FMT_H264, 1);
    printf("uvc_stream: streaming interface %d, max payload %u, formats 1=H.264 2=MJPEG(test), waiting for host\n",
           streaming_intf, max_payload);

    /* Bench watchdog (-w): if no host connects in 20 s, exit so uvc_run.sh can reboot the VRX.
     * Not used in production: the VRX often boots with nothing plugged in, and exiting would
     * leave USB dead until the next power cycle (Artosyn f_uvc quirk). */
    time_t t_start = time(NULL);
    for (;;) {
        if (watchdog && !connected && time(NULL) - t_start > 20) {
            printf("uvc_stream: no host connection within 20 s, exiting\n");
            return 2;
        }
        struct pollfd p = {fd, POLLPRI | (streaming ? POLLOUT : 0), 0};
        int r = poll(&p, 1, streaming ? 3 : 1000);
        if (r < 0) { if (errno == EINTR) continue; perror("poll"); break; }
        if (p.revents & POLLPRI) handle_event();
        if (streaming && (p.revents & POLLOUT)) {
            struct v4l2_buffer b = {0};
            b.type = V4L2_BUF_TYPE_VIDEO_OUTPUT; b.memory = V4L2_MEMORY_MMAP;
            while (nfree < nbufs && ioctl(fd, VIDIOC_DQBUF, &b) == 0) {
                free_bufs[nfree++] = b.index;
                if (host_paused) {
                    /* host resumed reading after a pause: continuity is broken, resync on a keyframe */
                    host_paused = 0;
                    if (cur_format == FMT_H264) h264_reset();
                    printf("uvc_stream: host reading again, resync on keyframe\n");
                }
                last_progress_ms = mono_ms();
            }
        }
        if (streaming && !host_paused && !host_reading()) {
            host_paused = 1;
            printf("uvc_stream: host stopped reading, encoder idle (H.264 sent %u)\n", h264_sent);
        }
        if (streaming && cur_format == FMT_H264 && shm && host_reading())
            shm->want_ms = (uint64_t)mono_ms();
        service();
    }
    return 0;
}
