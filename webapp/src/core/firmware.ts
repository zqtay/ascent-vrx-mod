// Reads the official Caddx VRX firmware image (Ascent_G_Gnd_*.img) entirely in memory:
// ASW wrapper -> OTRA header -> partition table + LZO1X chunks -> partition -> UBI -> UBIFS file.
// Layout: docs/stock/firmware-image-format.md.

import { ascii, crc32Update } from "./bytes";
import { lzo1xDecompress } from "./lzo";

const OTRA_BASE = 0x80;
const PART_TABLE = 0x402a0;
const PART_ENTRY = 0x34;
const PART_COUNT = 14;
const CHUNK_TABLE = 0x40578;
const CHUNK_ENTRY = 0x20;
const CHUNK_COUNT = 19;

export interface Partition { name: string; offset: number; size: number; active: boolean }
export interface Chunk { fileOffset: number; flashAddr: number; compSize: number; size: number }

export interface FirmwareImage {
  data: Uint8Array;
  version: string; // from the ASW wrapper, e.g. "18.21.10"
  partitions: Partition[];
  chunks: Chunk[];
}

const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
const u64 = (d: Uint8Array, o: number) => {
  const hi = u32(d, o + 4);
  if (hi > 0x1fffff) throw new Error("64-bit value out of range");
  return hi * 0x100000000 + u32(d, o);
};
const be32 = (d: Uint8Array, o: number) => ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;

export function parseImage(data: Uint8Array): FirmwareImage {
  if (data.length < CHUNK_TABLE + CHUNK_ENTRY * CHUNK_COUNT) throw new Error("File is too small to be a VRX firmware image.");
  if (ascii(data, 0, 4) !== "ASW") throw new Error('Not a Caddx firmware image (no "ASW" header).');
  if (ascii(data, OTRA_BASE, OTRA_BASE + 4) !== "OTRA") throw new Error('Unexpected image format (no "OTRA" header at 0x80).');
  const version = [u32(data, 8), u32(data, 12), u32(data, 16)].join(".");

  const partitions: Partition[] = [];
  for (let i = 0; i < PART_COUNT; i++) {
    const o = PART_TABLE + i * PART_ENTRY;
    partitions.push({ name: ascii(data, o, o + 32), offset: u64(data, o + 32), size: u64(data, o + 40), active: u32(data, o + 48) === 1 });
  }
  const chunks: Chunk[] = [];
  for (let i = 0; i < CHUNK_COUNT; i++) {
    const o = CHUNK_TABLE + i * CHUNK_ENTRY;
    const c = { fileOffset: u64(data, o), flashAddr: u64(data, o + 8), compSize: u64(data, o + 16), size: u64(data, o + 24) };
    if (OTRA_BASE + c.fileOffset + c.compSize > data.length) throw new Error("Image is truncated (chunk outside the file).");
    if (c.size > 16 * 1024 * 1024) throw new Error("Unexpected chunk size.");
    chunks.push(c);
  }
  return { data, version, partitions, chunks };
}

/** Rebuilds one partition (0xff where the image has no data). */
export function readPartition(img: FirmwareImage, name: string): Uint8Array {
  const p = img.partitions.find((x) => x.name === name && x.active);
  if (!p) throw new Error(`Partition "${name}" not found in the image.`);
  const out = new Uint8Array(p.size).fill(0xff);
  for (const c of img.chunks) {
    const s = Math.max(c.flashAddr, p.offset);
    const e = Math.min(c.flashAddr + c.size, p.offset + p.size);
    if (s >= e) continue;
    const raw = lzo1xDecompress(img.data.subarray(OTRA_BASE + c.fileOffset, OTRA_BASE + c.fileOffset + c.compSize), c.size);
    out.set(raw.subarray(s - c.flashAddr, e - c.flashAddr), s - p.offset);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// UBI + UBIFS: a flat scan of all nodes (no index walk), newest sequence number wins.

const UBIFS_MAGIC = 0x06101831;
const UBI_LAYOUT_VOL = 0x7fffefff;

interface Node { sqnum: bigint; off: number; len: number }

export class UbifsVolume {
  private dents = new Map<string, { sqnum: bigint; inum: number }>();
  private inodes = new Map<number, Node>();
  private datas = new Map<string, Node>();
  constructor(private d: Uint8Array) {}

  add(type: number, node: Node) {
    const d = this.d;
    const inum = u32(d, node.off + 24);
    const kv = u32(d, node.off + 28);
    if (type === 2) {
      const target = u64(d, node.off + 40);
      const nlen = d[node.off + 50] | (d[node.off + 51] << 8);
      const key = `${inum}/${ascii(d, node.off + 56, node.off + 56 + nlen)}`;
      const prev = this.dents.get(key);
      if (!prev || prev.sqnum < node.sqnum) this.dents.set(key, { sqnum: node.sqnum, inum: target });
    } else if (type === 0) {
      const prev = this.inodes.get(inum);
      if (!prev || prev.sqnum < node.sqnum) this.inodes.set(inum, node);
    } else if (type === 1) {
      const key = `${inum}:${kv & 0x1fffffff}`;
      const prev = this.datas.get(key);
      if (!prev || prev.sqnum < node.sqnum) this.datas.set(key, node);
    }
  }

  lookup(path: string): number | null {
    let inum = 1; // root directory
    for (const part of path.split("/").filter(Boolean)) {
      const e = this.dents.get(`${inum}/${part}`);
      if (!e || e.inum === 0) return null;
      inum = e.inum;
    }
    return inum;
  }

  async readFile(path: string): Promise<Uint8Array> {
    const inum = this.lookup(path);
    if (inum === null) throw new Error(`File /${path} not found in the firmware image.`);
    const ino = this.inodes.get(inum);
    if (!ino) throw new Error(`Inode for /${path} not found.`);
    const d = this.d;
    const size = u64(d, ino.off + 48);
    const out = new Uint8Array(size);
    for (let blk = 0; blk * 4096 < size; blk++) {
      const node = this.datas.get(`${inum}:${blk}`);
      if (!node) continue; // hole
      const usize = u32(d, node.off + 40);
      const compr = d[node.off + 44] | (d[node.off + 45] << 8);
      const comp = d.subarray(node.off + 48, node.off + node.len);
      let raw: Uint8Array;
      if (compr === 0) raw = comp;
      else if (compr === 1) raw = lzo1xDecompress(comp, usize);
      else if (compr === 2) raw = await inflateRaw(comp);
      else throw new Error(`Unsupported UBIFS compression type ${compr}.`);
      out.set(raw.subarray(0, Math.min(usize, size - blk * 4096)), blk * 4096);
    }
    return out;
  }
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Scans a UBI partition and returns its UBIFS volumes (by UBI volume id). */
export function scanUbi(part: Uint8Array): Map<number, UbifsVolume> {
  if (ascii(part, 0, 4) !== "UBI#") throw new Error("Partition is not UBI.");
  let peb = 0;
  for (let o = 0x1000; o < part.length; o += 0x1000) {
    if (ascii(part, o, o + 4) === "UBI#") {
      peb = o;
      break;
    }
  }
  if (!peb) throw new Error("Could not determine the UBI erase block size.");
  const vols = new Map<number, UbifsVolume>();
  let crcErrors = 0;
  for (let base = 0; base + peb <= part.length; base += peb) {
    if (ascii(part, base, base + 4) !== "UBI#") continue;
    const vid = base + be32(part, base + 16);
    const dat = base + be32(part, base + 20);
    if (ascii(part, vid, vid + 4) !== "UBI!") continue; // empty block
    const volId = be32(part, vid + 8);
    if (volId >= UBI_LAYOUT_VOL) continue;
    let vol = vols.get(volId);
    if (!vol) vols.set(volId, (vol = new UbifsVolume(part)));
    for (let o = dat; o + 24 <= base + peb; ) {
      if (u32(part, o) !== UBIFS_MAGIC) {
        o += 8;
        continue;
      }
      const len = u32(part, o + 16);
      if (len < 24 || o + len > base + peb) {
        o += 8;
        continue;
      }
      // UBIFS node CRC: crc32 with init 0xffffffff and no final inversion, over bytes 8..len
      if (crc32Update(0xffffffff, part.subarray(o + 8, o + len)) !== u32(part, o + 4)) {
        crcErrors++;
        o += 8;
        continue;
      }
      const lo = BigInt(u32(part, o + 8));
      const hi = BigInt(u32(part, o + 12));
      vol.add(part[o + 20], { sqnum: (hi << 32n) | lo, off: o, len });
      o += (len + 7) & ~7;
    }
  }
  if (crcErrors > 0) console.warn(`UBIFS scan: skipped ${crcErrors} node(s) with a bad CRC`);
  return vols;
}

/** Reads a file (path inside the UBIFS volume, e.g. "fpv/fpv_gnd_run.sh") from a UBI partition. */
export async function readUbifsFile(part: Uint8Array, path: string): Promise<Uint8Array> {
  let lastErr: unknown = null;
  for (const vol of scanUbi(part).values()) {
    try {
      return await vol.readFile(path);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error(`/${path} not found.`);
}
