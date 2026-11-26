/*
 * vo_tap.so - the mod's frame tap: an LD_PRELOAD library for ar_ldy_gnd (Caddx Ascent VRX,
 * firmware 18.21.10), installed as /usrdata/fpv/mods/vo_tap.so.
 *
 * It defines AR_MPI_VO_SendFrame, the display call of Caddx's libmpi_vo.so. Being preloaded, it
 * takes ar_ldy_gnd's calls (symbol interposition), passes each one on to the real function first
 * (found with dlsym(RTLD_NEXT)) and returns its result, so the display is unchanged.
 *
 * Crash safeguard: a crash of ar_ldy_gnd while this library is loaded is handled by the mod's crash
 * collector crashd (mods/crashd), which the kernel runs for every crash: it writes a crash report
 * and the flag vo_tap_fault.txt ("disabled"). This library adds no signal handlers to ar_ldy_gnd;
 * it only names its worker thread "vo_tap", so that a report can tell it apart. While that flag
 * says "disabled", the boot hook starts ar_ldy_gnd without this library (USB mode off), so the
 * goggles run stock.
 *
 * (It started as libvrx_jpeg.so, meant to feed a JPEG encoder for an MJPEG webcam. The VRX has no
 * usable JPEG encoder, so it produces H.264. It was called h264.so until 2026-11-25.)
 *
 * While a reader asks for frames (the webcam streamer uvc_stream, rtspd's RTSP viewers or remoted's
 * Live-video viewers; see vo_tap_ring.h):
 *   - taps every displayed frame by wrapping AR_MPI_VO_SendFrame (display unchanged),
 *   - hands ~30 fps of them (timeout 0, never blocking the display thread) to a dedicated
 *     hardware H.264 encoder channel (channel 12; DVR/RTSP use channel 0),
 *   - publishes the encoded access units in the shared-memory ring /dev/shm/vo_tap_h264.
 * Idle (no encoding) when nobody is watching.
 *
 * Build: python mods/vo_tap/build.py
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#include "vo_tap_ring.h"

#define ENC_CHN    12   /* free VENC channel (range 0..39; 0 = DVR/RTSP) */
#define VO_LAYER   0
#define VO_CHN     0
#define TARGET_FPS 30
#define KBPS       6000
#define GOP        30   /* keyframe every second */
#define OUT_W      1280 /* webcam frame size (uvc_gadget_on.sh / uvc_stream.c) = live video size */
#define OUT_H      720
/* Buffers handed to Artosyn's encoder calls. The structures are reverse engineered (0x78-byte
 * attributes, a status of about 0x80 bytes, a small stream header, 0x90-byte packs); the buffers
 * are much larger than that, so a library that writes a little more than we know of hits slack,
 * not the stack or the heap. */
#define ATTR_BUF   0x400
#define STATUS_BUF 0x1000
#define STREAM_BUF 0x1000
#define PACK_SIZE  0x90
#define PACK_SLACK 0x1000
#define MAX_PACKS  64   /* an encoded picture has a few packs (SPS, PPS, slices); more = bad data */

typedef int (*fn_create)(int, void *);
typedef int (*fn_start)(int, void *);
typedef int (*fn_send)(int, void *, int);
typedef int (*fn_query)(int, void *);
typedef int (*fn_get)(int, void *, int);
typedef int (*fn_rel)(int, void *);
typedef int (*fn_chn)(int);
typedef int (*fn_idr)(int, int);

static fn_create venc_create;
static fn_start venc_start;
static fn_send venc_send;
static fn_query venc_query;
static fn_get venc_get;
static fn_rel venc_release;
static fn_chn venc_stop, venc_destroy;
static fn_idr venc_idr;

static FILE *logf_;
static void lg(const char *fmt, ...)
{
    if (!logf_) return;
    va_list ap;
    va_start(ap, fmt);
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    fprintf(logf_, "[%ld.%03ld] ", (long)t.tv_sec, t.tv_nsec / 1000000);
    vfprintf(logf_, fmt, ap);
    fputc('\n', logf_);
    fflush(logf_);
    va_end(ap);
}

static int64_t now_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int resolve(void)
{
#define R(var, type, name) if (!(var = (type)dlsym(RTLD_DEFAULT, name))) { lg("missing symbol %s", name); return -1; }
    R(venc_create, fn_create, "AR_MPI_VENC_CreateChn");
    R(venc_start, fn_start, "AR_MPI_VENC_StartRecvFrame");
    R(venc_send, fn_send, "AR_MPI_VENC_SendFrame");
    R(venc_query, fn_query, "AR_MPI_VENC_QueryStatus");
    R(venc_get, fn_get, "AR_MPI_VENC_GetStream");
    R(venc_release, fn_rel, "AR_MPI_VENC_ReleaseStream");
    R(venc_stop, fn_chn, "AR_MPI_VENC_StopRecvFrame");
    R(venc_destroy, fn_chn, "AR_MPI_VENC_DestroyChn");
    R(venc_idr, fn_idr, "AR_MPI_VENC_RequestIDR");
#undef R
    return 0;
}

/* ---- frame tap: wrap AR_MPI_VO_SendFrame (ar_ldy_gnd imports it through the PLT) ---- */
static volatile int enc_ready;        /* encoder channel created and receiving */
static volatile int consumer_active;  /* from the shm heartbeat */
static volatile uint32_t tap_w, tap_h, tap_seen, tap_sent, tap_fail;
static volatile uint32_t chn_w, chn_h;
static volatile int64_t tap_last_ms;
static int (*real_vo_send)(int, int, void *, int);

int AR_MPI_VO_SendFrame(int layer, int chn, void *frame, int timeout)
{
    if (!real_vo_send)
        real_vo_send = (int (*)(int, int, void *, int))dlsym(RTLD_NEXT, "AR_MPI_VO_SendFrame");
    int ret = real_vo_send ? real_vo_send(layer, chn, frame, timeout) : -1;
    if (frame && layer == VO_LAYER && chn == VO_CHN) {
        /* frame layout (from fill_vo_one_frame): +0x04 width, +0x08 height */
        uint32_t w = ((uint32_t *)frame)[1], h = ((uint32_t *)frame)[2];
        tap_w = w;
        tap_h = h;
        tap_seen++;
        if (consumer_active && enc_ready && venc_send && w == chn_w && h == chn_h) {
            int64_t t = now_ms();
            if (t - tap_last_ms >= 1000 / TARGET_FPS - 3) {
                tap_last_ms = t;
                if (venc_send(ENC_CHN, frame, 0) == 0) tap_sent++; else tap_fail++;
            }
        }
    }
    return ret;
}

/* VENC channel attributes (0x78 bytes), H.264 template from ar_ldy_gnd's uav_ar_venc_create. */
static int create_enc_chn(uint32_t w, uint32_t h)
{
    uint8_t a[ATTR_BUF]; /* 0x78 bytes used */
    memset(a, 0, sizeof(a));
#define W32(off, v) (*(int32_t *)(a + (off)) = (int32_t)(v))
    W32(0x00, 96);                     /* PT_H264 */
    W32(0x04, 0x17);
    W32(0x08, w); W32(0x0c, h);        /* picture size */
    W32(0x10, KBPS * 1024 / 8 * 4);    /* stream buffer */
    W32(0x18, 1);                      /* by frame */
    W32(0x1c, w); W32(0x20, h);        /* max size */
    W32(0x28, 4);
    W32(0x4c, 1);                      /* rc mode used by the firmware for H.264 */
    W32(0x50, GOP);
    W32(0x54, 30);
    W32(0x58, TARGET_FPS);             /* source frame rate */
    W32(0x5c, TARGET_FPS);             /* output frame rate */
    W32(0x60, KBPS);
    W32(0x68, 0);
    W32(0x6c, -2);
#undef W32
    int r = venc_create(ENC_CHN, a);
    if (r) { lg("H.264 CreateChn(%d, %ux%u) failed 0x%x", ENC_CHN, w, h, r); return -1; }
    int32_t recv = -1; /* continuous */
    r = venc_start(ENC_CHN, &recv);
    if (r) { lg("StartRecvFrame failed 0x%x", r); venc_destroy(ENC_CHN); return -1; }
    lg("H.264 channel %d created %ux%u, %d kbps, gop %d", ENC_CHN, w, h, KBPS, GOP);
    return 0;
}

static struct vo_tap_ring *shm;
static int shm_fd = -1;
static int ring_reserved; /* the ring's 4 MB of RAM are reserved (reserve_ring) */

/* The ring lives in /dev/shm (RAM). The kernel gives a mapped file RAM only when a page is first
 * written; if that fails (RAM filesystem full, memory short) the writer gets SIGBUS, which would
 * kill ar_ldy_gnd. So memory is reserved with posix_fallocate first, which reports a shortage as
 * an error instead: here for the header page, in reserve_ring for the rest. */
static int open_shm(void)
{
    int fd = open(VO_TAP_RING_PATH, O_RDWR | O_CREAT | O_CLOEXEC, 0666);
    if (fd < 0) { lg("open %s failed", VO_TAP_RING_PATH); return -1; }
    int r = 0;
    if (ftruncate(fd, sizeof(struct vo_tap_ring)) < 0 || (r = posix_fallocate(fd, 0, 4096)) != 0) {
        lg("ring: no memory for the header (%s)", strerror(r ? r : errno));
        close(fd);
        return -1;
    }
    shm = mmap(NULL, sizeof(struct vo_tap_ring), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (shm == MAP_FAILED) { shm = NULL; close(fd); return -1; }
    shm_fd = fd;
    memset((void *)shm, 0, sizeof(*shm) - sizeof(shm->data));
    shm->magic = VO_TAP_RING_MAGIC;
    return 0;
}

/* Reserves the whole ring before the first picture is written (on first demand, so a VRX where
 * nobody watches doesn't spend the 4 MB). Returns 0 when reserved, else the error number. */
static int reserve_ring(void)
{
    if (ring_reserved) return 0;
    int r = posix_fallocate(shm_fd, 0, sizeof(struct vo_tap_ring));
    if (r) return r;
    ring_reserved = 1;
    lg("ring: %u KB reserved", (unsigned)(sizeof(struct vo_tap_ring) / 1024));
    return 0;
}

static int has_idr(const uint8_t *p, uint32_t n)
{
    for (uint32_t i = 0; i + 4 < n && i < 4096; i++)
        if (p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1) {
            uint8_t t = p[i + 3] & 0x1f;
            if (t == 5 || t == 7) return 1;
        }
    return 0;
}

/* Fetch one encoded access unit and append it to the ring. Pack layout (0x90 bytes) from
 * uav_ar_jpg_snap: +0x08 data pointer, +0x10 length, +0x28 offset. Stream: +0x00 packs,
 * +0x08 pack count. Status: +0x08 left stream frames, +0x0c current packs. */
static int publish_one(uint32_t w, uint32_t h)
{
    static uint8_t st[STATUS_BUF], stream[STREAM_BUF]; /* only the worker thread uses them */
    memset(st, 0, sizeof(st));
    if (venc_query(ENC_CHN, st)) return -1;
    uint32_t left = *(uint32_t *)(st + 0x08), packs = *(uint32_t *)(st + 0x0c);
    if (!left || !packs) return 0;
    if (packs > MAX_PACKS) {
        static uint32_t bad;
        if (bad++ % 100 == 0) lg("encoder reports %u packs: not reading it (seen %u times)", packs, bad);
        return -1;
    }
    uint8_t *pk = calloc(1, (size_t)packs * PACK_SIZE + PACK_SLACK);
    if (!pk) return -1;
    memset(stream, 0, sizeof(stream));
    *(uint8_t **)(stream + 0x00) = pk;
    *(uint32_t *)(stream + 0x08) = packs;
    if (venc_get(ENC_CHN, stream, 0)) { free(pk); return -1; }

    uint32_t idx = shm->written, n = *(uint32_t *)(stream + 0x08), total = 0;
    if (n > packs) n = packs; /* never parse more packs than we made room for */
    struct vo_tap_slot *s = &shm->slot[idx % VO_TAP_SLOTS];
    uint8_t *dst = shm->data[idx % VO_TAP_SLOTS];
    s->seq = 0;
    __sync_synchronize();
    for (uint32_t i = 0; i < n; i++) {
        uint8_t *p = pk + i * PACK_SIZE;
        uint8_t *addr = *(uint8_t **)(p + 0x08);
        uint32_t len = *(uint32_t *)(p + 0x10), off = *(uint32_t *)(p + 0x28);
        if (!addr || off > len) continue;
        uint32_t chunk = len - off;
        if (total + chunk > VO_TAP_SLOT_MAX) { total = 0; break; } /* too big: drop frame */
        memcpy(dst + total, addr + off, chunk);
        total += chunk;
    }
    venc_release(ENC_CHN, stream);
    free(pk);
    if (!total) return 1;
    s->len = total;
    s->key = has_idr(dst, total);
    s->width = w;
    s->height = h;
    __sync_synchronize();
    s->seq = idx + 1;
    shm->written = idx + 1;
    return 1;
}

static void *worker(void *arg)
{
    (void)arg;
    /* the thread's name: a crash report of the mod's crash collector (crashd) shows it */
    prctl(PR_SET_NAME, "vo_tap", 0, 0, 0);
    sleep(10); /* let ar_ldy_gnd finish its own MPI / video initialisation */
    /* the web-app install's log folder (created by the boot hook), else a file of our own in /tmp */
    logf_ = fopen("/tmp/mods/vo_tap.log", "a");
    if (!logf_) logf_ = fopen("/tmp/mods_vo_tap.log", "a");
    lg("vo_tap (frame tap) starting");
    if (resolve() < 0 || open_shm() < 0) { lg("init failed, giving up"); return NULL; }

    uint32_t cw = 0, ch = 0, published = 0, fails = 0;
    int64_t last_stat = 0;
    for (;;) {
        int active = shm->want_ms && now_ms() - (int64_t)shm->want_ms <= 2000;
        consumer_active = active;
        if (!active) { usleep(50000); continue; }
        if (!tap_seen) { usleep(50000); continue; }

        uint32_t w = tap_w, h = tap_h;
        shm->width = w;
        shm->height = h;
        /* The channel is created once at the webcam size and never destroyed: other source
         * sizes (e.g. the 1920x1080 no-signal logo) are simply not encoded (the tap filters by
         * size). Re-creating channels at other sizes failed with 0x8008800c in testing. */
        if (!enc_ready) {
            if (w != OUT_W || h != OUT_H) { usleep(100000); continue; }
            int r = reserve_ring();
            if (r) {
                if (fails++ % 30 == 0)
                    lg("ring: can't reserve %u KB (%s), no video; retrying", (unsigned)(sizeof(struct vo_tap_ring) / 1024), strerror(r));
                sleep(2);
                continue;
            }
            if (create_enc_chn(w, h) < 0) {
                if (fails++ % 30 == 0) lg("encoder channel creation failed (%u tries), retrying", fails);
                sleep(2);
                continue;
            }
            cw = w; ch = h;
            chn_w = w; chn_h = h;
            enc_ready = 1;
            shm->want_idr = 1;
        }
        if (shm->want_idr) {
            shm->want_idr = 0;
            int r = venc_idr(ENC_CHN, 1);
            if (r) lg("RequestIDR failed 0x%x", r);
        }
        int got = 0;
        while (publish_one(cw, ch) > 0) { got++; published++; }
        if (now_ms() - last_stat > 10000) {
            last_stat = now_ms();
            lg("stats: published %u, tap seen %u sent %u failed %u, source %ux%u",
               published, tap_seen, tap_sent, tap_fail, tap_w, tap_h);
        }
        if (!got) usleep(3000);
    }
    return NULL;
}

__attribute__((constructor)) static void vrx_init(void)
{
    char exe[256] = {0};
    ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (n <= 0 || !strstr(exe, "ar_ldy_gnd")) return;
    pthread_t t;
    if (pthread_create(&t, NULL, worker, NULL) == 0) pthread_detach(t);
}
