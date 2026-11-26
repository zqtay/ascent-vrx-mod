/*
 * codec.c - CRC-32, base64 and SHA-1, written out here so the daemons need no extra libraries.
 *
 *   CRC-32  checks the serial reply and HTTP uploads (same values as zlib.crc32 in Python)
 *   base64  the serial reply is ASCII only, so tty output processing can't alter it
 *   SHA-1   the WebSocket handshake (RFC 6455) requires it; not used for anything secret
 */
#include "common.h"

#include <stdlib.h>
#include <string.h>

uint32_t crc32_update(uint32_t crc, const void *d, size_t n)
{
    static uint32_t table[256]; /* built on first use: reflected polynomial 0xEDB88320 */
    if (!table[1])
        for (uint32_t i = 0; i < 256; i++) {
            uint32_t c = i;
            for (int k = 0; k < 8; k++) c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
            table[i] = c;
        }
    const unsigned char *s = d;
    uint32_t c = crc ^ 0xffffffffu;
    for (size_t i = 0; i < n; i++) c = table[(c ^ s[i]) & 0xff] ^ (c >> 8);
    return c ^ 0xffffffffu;
}

void base64_encode(const void *d, size_t n, buf_t *out, int wrap76)
{
    static const char abc[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const unsigned char *s = d;
    size_t col = 0;
    for (size_t i = 0; i < n; i += 3) { /* 3 bytes -> 4 characters, '=' pads the last group */
        uint32_t v = (uint32_t)s[i] << 16;
        if (i + 1 < n) v |= (uint32_t)s[i + 1] << 8;
        if (i + 2 < n) v |= s[i + 2];
        char q[4] = {abc[v >> 18 & 63], abc[v >> 12 & 63], i + 1 < n ? abc[v >> 6 & 63] : '=',
                     i + 2 < n ? abc[v & 63] : '='};
        buf_put(out, q, 4);
        if (wrap76 && (col += 4) >= 76) {
            BUF_PUTS(out, "\r\n");
            col = 0;
        }
    }
}

void sha1(const void *msg, size_t len, uint8_t out[20])
{
    /* FIPS 180-4. The message is copied into a buffer with the standard padding: a 1 bit,
     * zeros, and the length in bits as a 64-bit big-endian number, to a multiple of 64 bytes. */
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    size_t total = ((len + 8) / 64 + 1) * 64;
    uint8_t *m = calloc(total, 1);
    if (!m) {
        memset(out, 0, 20);
        return;
    }
    memcpy(m, msg, len);
    m[len] = 0x80;
    uint64_t bits = (uint64_t)len * 8;
    for (int i = 0; i < 8; i++) m[total - 1 - i] = (uint8_t)(bits >> (8 * i));

    for (size_t off = 0; off < total; off += 64) { /* one 64-byte block per round */
        uint32_t w[80];
        for (int i = 0; i < 16; i++)
            w[i] = (uint32_t)m[off + 4 * i] << 24 | (uint32_t)m[off + 4 * i + 1] << 16 |
                   (uint32_t)m[off + 4 * i + 2] << 8 | m[off + 4 * i + 3];
        for (int i = 16; i < 80; i++) {
            uint32_t t = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
            w[i] = t << 1 | t >> 31;
        }
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) { /* 80 steps, 4 groups of 20 with their own f and k */
            uint32_t f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6; }
            uint32_t t = (a << 5 | a >> 27) + f + e + k + w[i];
            e = d;
            d = c;
            c = b << 30 | b >> 2;
            b = a;
            a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    free(m);
    for (int i = 0; i < 5; i++) { /* big-endian output */
        out[4 * i] = (uint8_t)(h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(h[i] >> 8);
        out[4 * i + 3] = (uint8_t)h[i];
    }
}
