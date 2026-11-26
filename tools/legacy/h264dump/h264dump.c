/*
 * h264dump - debug tool: read the live H.264 ring (/dev/shm/vo_tap_h264) in order, starting at a
 * keyframe, and write N seconds of Annex-B H.264 to a file (playable with ffplay/VLC/OpenCV).
 * Usage (on the VRX): h264dump <out.h264> [seconds]
 *
 * Legacy: from the webcam work, before the agent. `python tools/device/vrx_http.py video out.h264` does
 * the same from the PC through the agent. Kept as a reader of the ring that needs no agent.
 * Build (from this folder):
 *   python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -Wall -o h264dump h264dump.c
 */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include "../../../mods/vo_tap/vo_tap_ring.h"

static long long ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

int main(int argc, char **argv)
{
    if (argc < 2) { fprintf(stderr, "usage: %s out.h264 [seconds]\n", argv[0]); return 1; }
    int secs = argc > 2 ? atoi(argv[2]) : 5;
    int fd = open(VO_TAP_RING_PATH, O_RDWR);
    if (fd < 0) { perror(VO_TAP_RING_PATH); return 1; }
    struct vo_tap_ring *s = mmap(NULL, sizeof(*s), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (s == MAP_FAILED) { perror("mmap"); return 1; }
    FILE *out = fopen(argv[1], "wb");
    if (!out) { perror(argv[1]); return 1; }
    static unsigned char buf[VO_TAP_SLOT_MAX];
    unsigned next = s->written, frames = 0, keys = 0, skipped = 0, bytes = 0;
    int need_key = 1;
    s->want_idr = 1;
    long long end = ms() + secs * 1000LL;
    while (ms() < end) {
        s->want_ms = ms();
        unsigned written = s->written;
        if (written == next) { usleep(2000); continue; }
        if (written - next >= VO_TAP_SLOTS - 1) { next = written - 1; need_key = 1; skipped++; }
        struct vo_tap_slot *sl = &s->slot[next % VO_TAP_SLOTS];
        unsigned want = next + 1;
        if (sl->seq != want) { next++; skipped++; continue; }
        unsigned len = sl->len, key = sl->key;
        if (len > sizeof(buf)) { next++; continue; }
        memcpy(buf, s->data[next % VO_TAP_SLOTS], len);
        if (sl->seq != want) { next++; skipped++; continue; }
        next++;
        if (need_key && !key) continue;
        need_key = 0;
        fwrite(buf, 1, len, out);
        frames++; keys += key; bytes += len;
    }
    fclose(out);
    printf("h264dump: %u frames (%u keyframes, %u skipped), %u bytes, %.1f kbit/s\n",
           frames, keys, skipped, bytes, bytes * 8.0 / 1000 / secs);
    return 0;
}
