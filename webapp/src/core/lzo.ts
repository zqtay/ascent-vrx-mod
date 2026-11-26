// LZO1X decompressor (raw stream, no header). Used for both the firmware image chunks and the
// UBIFS data nodes. Port of tools/firmware/extract.py, with bounds checks.

export function lzo1xDecompress(src: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen);
  const n = src.length;
  let ip = 0;
  let op = 0;

  const byte = (): number => {
    if (ip >= n) throw new Error("LZO: input overrun");
    return src[ip++];
  };
  const literal = (cnt: number) => {
    if (ip + cnt > n || op + cnt > outLen) throw new Error("LZO: literal overrun");
    out.set(src.subarray(ip, ip + cnt), op);
    ip += cnt;
    op += cnt;
  };
  const match = (dist: number, cnt: number) => {
    const s = op - dist;
    if (s < 0) throw new Error("LZO: bad back-reference");
    if (op + cnt > outLen) throw new Error("LZO: output overrun");
    if (dist >= cnt) {
      out.copyWithin(op, s, s + cnt);
      op += cnt;
    } else {
      for (let i = 0; i < cnt; i++) out[op++] = out[s + i];
    }
  };

  let state = 0; // number of literals after the last match (4 = "long literal run")
  if (src[0] > 17) {
    const cnt = byte() - 17;
    literal(cnt);
    state = cnt >= 4 ? 4 : cnt;
  }

  for (;;) {
    let t = byte();
    if (t < 16) {
      if (state === 0) {
        // literal run
        if (t === 0) {
          while (src[ip] === 0) {
            t += 255;
            ip++;
          }
          t += 15 + byte();
        }
        literal(t + 3);
        state = 4;
        continue;
      }
      if (state === 4) match(1 + 0x800 + (t >> 2) + (byte() << 2), 3);
      else match(1 + (t >> 2) + (byte() << 2), 2);
    } else if (t >= 64) {
      match(1 + ((t >> 2) & 7) + (byte() << 3), (t >> 5) + 1);
    } else if (t >= 32) {
      let len = t & 31;
      if (len === 0) {
        while (src[ip] === 0) {
          len += 255;
          ip++;
        }
        len += 31 + byte();
      }
      const v = byte() | (byte() << 8);
      match(1 + (v >> 2), len + 2);
      t = v;
    } else {
      let len = t & 7;
      if (len === 0) {
        while (src[ip] === 0) {
          len += 255;
          ip++;
        }
        len += 7 + byte();
      }
      const v = byte() | (byte() << 8);
      const dist = ((t & 8) << 11) + (v >> 2);
      if (dist === 0) break; // end of stream
      match(dist + 0x4000, len + 2);
      t = v;
    }
    state = t & 3;
    literal(state);
    if (ip >= n) break;
  }
  if (op !== outLen) throw new Error(`LZO: decompressed ${op} bytes, expected ${outLen}`);
  return out;
}
