"""Extract Artosyn OTRA firmware (Caddx Ascent) -> per-chunk files + full flash image."""
import sys, struct, os, zlib

def lzo1x_decompress(src, out_len):
    ip = 0; out = bytearray(); n = len(src)
    def lit(cnt):
        nonlocal ip
        out.extend(src[ip:ip+cnt]); ip += cnt
    def mcopy(dist, cnt):
        start = len(out) - dist
        if start < 0: raise ValueError("bad back-ref at ip=%#x" % ip)
        if dist >= cnt: out.extend(out[start:start+cnt])
        else:
            for i in range(cnt): out.append(out[start+i])
    state = 0
    t = src[ip]
    if t > 17:
        ip += 1; lit(t - 17); state = 4 if t - 17 >= 4 else (t-17)
        t = src[ip]; ip += 1
        if t < 16:  # M1 after first literal run (state 4)
            dist = 1 + 0x800 + (t >> 2) + (src[ip] << 2); ip += 1
            mcopy(dist, 3); state = t & 3; lit(state)
            t = None
    else:
        t = None
    while True:
        if t is None:
            t = src[ip]; ip += 1
        if t < 16:
            if state == 0:
                if t == 0:
                    while src[ip] == 0: t += 255; ip += 1
                    t += 15 + src[ip]; ip += 1
                lit(t + 3); state = 4; t = None; continue
            elif state == 4:
                dist = 1 + 0x800 + (t >> 2) + (src[ip] << 2); ip += 1; ln = 3
            else:
                dist = 1 + (t >> 2) + (src[ip] << 2); ip += 1; ln = 2
            mcopy(dist, ln)
        elif t >= 64:
            dist = 1 + ((t >> 2) & 7) + (src[ip] << 3); ip += 1
            mcopy(dist, (t >> 5) + 1)
        elif t >= 32:
            ln = t & 31
            if ln == 0:
                while src[ip] == 0: ln += 255; ip += 1
                ln += 31 + src[ip]; ip += 1
            v = src[ip] | (src[ip+1] << 8); ip += 2
            mcopy(1 + (v >> 2), ln + 2); t = v
        else:  # 16..31 M4
            ln = t & 7
            if ln == 0:
                while src[ip] == 0: ln += 255; ip += 1
                ln += 7 + src[ip]; ip += 1
            v = src[ip] | (src[ip+1] << 8); ip += 2
            dist = ((t & 8) << 11) + (v >> 2)
            if dist == 0:  # EOF
                break
            mcopy(dist + 0x4000, ln + 2); t = v
        state = t & 3
        lit(state)
        t = None
        if ip >= n: break
    return bytes(out)

img, outdir = sys.argv[1], sys.argv[2]
d = open(img, 'rb').read()
os.makedirs(outdir, exist_ok=True)
BASE = 0x80
recs = []; o = 0x40578
while o < 0x407d8:
    recs.append(struct.unpack_from('<4Q', d, o)); o += 32
flash_end = max(fl + ds for _, fl, _, ds in recs)
flash = bytearray(b'\xff' * flash_end)
for i, (fo, fl, cs, ds) in enumerate(recs):
    comp = d[BASE+fo:BASE+fo+cs]
    try:
        raw = lzo1x_decompress(comp, ds); ok = len(raw) == ds
    except Exception as e:
        raw = b''; ok = False; print("  error:", e)
    name = os.path.join(outdir, "chunk%02d_flash_%08x.bin" % (i, fl))
    open(name, 'wb').write(raw)
    flash[fl:fl+len(raw)] = raw
    print("chunk %2d flash=%#010x comp=%#08x -> %#08x (%s) %s" % (i, fl, cs, len(raw), "OK" if ok else "SIZE MISMATCH, want %#x" % ds, raw[:8].hex()))
open(os.path.join(outdir, "flash_full.bin"), 'wb').write(flash)
print("wrote flash_full.bin", hex(len(flash)))
