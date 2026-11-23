// Client for the VRX updater protocol on the USB serial port (ar_fpv_upgrade, the same protocol
// the official Caddx PC Tool uses). Port of tools/otra_client.py; see docs/upgrade-serial-protocol.md.
//
// Only these commands are ever sent:
//   0x3c AR_COMMAND_FIND_DEVICE   device info
//   0x72 AR_COMMAND_REMOTE_UPGRADE start an upload session (resets the byte counter)
//   0x73 AR_CMD_SENDFILE_START    open a file for writing
//   0x74 AR_CMD_SENDFILE_DATA     file data
// Never 0x75 (SENDFILE_END = start flashing) and never 0x03 (reboot into clean mode).

import { concat, crc32, sleep } from "./bytes";

export interface Transport {
  write(data: Uint8Array): Promise<void>;
  /** Resolves with exactly n bytes, or rejects after timeoutMs. */
  read(n: number, timeoutMs: number): Promise<Uint8Array>;
  /** Drops any bytes received so far. */
  discard(): void;
}

const HDR = 0x24;
const CMD_INFO = 0x3c;
const CMD_SESSION = 0x72;
const CMD_OPEN = 0x73;
const CMD_DATA = 0x74;
const ALLOWED = new Set([CMD_INFO, CMD_SESSION, CMD_OPEN, CMD_DATA]);
const CHUNK = 512;

export interface Reply { cmd: number; seq: number; crcOk: boolean; payload: Uint8Array }

export function buildFrame(cmd: number, payload: Uint8Array = new Uint8Array(0), seq = 0, ident = 0): Uint8Array {
  if (!ALLOWED.has(cmd)) throw new Error(`refusing to send command 0x${cmd.toString(16)}`);
  const hdr = new Uint8Array(HDR);
  const v = new DataView(hdr.buffer);
  hdr.set([0x4f, 0x54, 0x52, 0x41], 0); // "OTRA"
  v.setUint16(4, 0x0cdc, true);
  v.setUint16(6, 2, true);
  v.setUint16(8, ident, true);
  v.setUint32(0x0c, cmd, true);
  v.setUint16(0x10, 2, true); // format: binary
  v.setUint32(0x14, payload.length, true);
  v.setUint32(0x18, seq >>> 0, true);
  v.setUint32(0x20, crc32(concat(hdr, payload)), true);
  return concat(hdr, payload);
}

function replyText(p: Uint8Array): string[] {
  const words: string[] = [];
  let cur = "";
  for (const b of p) {
    if (b >= 32 && b < 127) cur += String.fromCharCode(b);
    else {
      if (cur.length >= 2) words.push(cur);
      cur = "";
    }
  }
  if (cur.length >= 2) words.push(cur);
  return words;
}

const hasOK = (p: Uint8Array) => replyText(p).some((w) => w.includes("OK"));

export interface DeviceInfo { words: string[]; version: string | null; model: string | null }

export class OtraClient {
  private seq: number;
  constructor(private t: Transport, private log: (msg: string) => void = () => {}) {
    // unique, increasing sequence numbers: a 0x74 chunk whose seq equals the previous one is ignored
    this.seq = 0x10000 + Math.floor(Math.random() * 0xffff) * 0x100;
  }

  private async send(frame: Uint8Array) {
    // The device reads the 0x24-byte header with ONE non-blocking read(): send it on its own first.
    await this.t.write(frame.subarray(0, HDR));
    await sleep(30);
    if (frame.length > HDR) await this.t.write(frame.subarray(HDR));
  }

  private async readReply(timeoutMs: number): Promise<Reply> {
    const hdr = await this.t.read(HDR, timeoutMs);
    if (hdr[0] !== 0x4f || hdr[1] !== 0x54 || hdr[2] !== 0x52 || hdr[3] !== 0x41) {
      this.t.discard();
      throw new Error("Unexpected data on the serial port (not a VRX updater reply).");
    }
    const v = new DataView(hdr.buffer, hdr.byteOffset, HDR);
    const len = v.getUint32(0x14, true);
    if (len > 65536) throw new Error("Implausible reply length.");
    const payload = len ? await this.t.read(len, timeoutMs) : new Uint8Array(0);
    const z = hdr.slice();
    z.fill(0, 0x20, 0x24);
    return { cmd: v.getUint32(0x0c, true), seq: v.getUint32(0x18, true), crcOk: crc32(concat(z, payload)) === v.getUint32(0x20, true), payload };
  }

  private async request(cmd: number, payload?: Uint8Array, timeoutMs = 5000): Promise<Reply> {
    this.t.discard();
    await this.send(buildFrame(cmd, payload, ++this.seq));
    return this.readReply(timeoutMs);
  }

  async info(): Promise<DeviceInfo> {
    const r = await this.request(CMD_INFO);
    if (!r.crcOk) throw new Error("Device info reply failed its CRC check.");
    const words = replyText(r.payload);
    return {
      words,
      version: words.find((w) => /^\d+\.\d+\.\d+$/.test(w)) ?? null,
      model: words.find((w) => /ascent/i.test(w)) ?? null,
    };
  }

  /** Writes one file on the VRX; verifies the device's byte counter after every chunk. */
  async putFile(path: string, data: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<void> {
    const p = new TextEncoder().encode(path);
    if (!path.startsWith("/") || p.length >= 256) throw new Error(`bad remote path ${path}`);
    if (data.length === 0) throw new Error("refusing to write an empty file");

    // 0x72 resets the session and the byte counter; without it the next file is silently truncated
    const s = await this.request(CMD_SESSION);
    if (s.cmd !== CMD_SESSION || !hasOK(s.payload)) throw new Error("The VRX did not accept the upload session (0x72).");
    await sleep(50);

    const open = new Uint8Array(0x148);
    new DataView(open.buffer).setUint32(0x40, data.length, true);
    open.set(p, 0x48);
    let o: Reply;
    try {
      o = await this.request(CMD_OPEN, open);
    } catch (e) {
      throw new Error(`The VRX could not open ${path} for writing (no reply). Does the folder exist? For the SD card: is a card inserted?`);
    }
    if (!hasOK(o.payload)) throw new Error(`The VRX refused to open ${path}.`);

    for (let off = 0; off < data.length; off += CHUNK) {
      const part = data.subarray(off, off + CHUNK);
      await sleep(20);
      const r = await this.request(CMD_DATA, part);
      const cur = r.payload.length >= 16 ? new DataView(r.payload.buffer, r.payload.byteOffset).getUint32(4, true) : -1;
      if (!r.crcOk || r.cmd !== CMD_DATA || !hasOK(r.payload) || cur !== off + part.length)
        throw new Error(`Write of ${path} failed at byte ${off} (device reports ${cur}, expected ${off + part.length}).`);
      onProgress?.(off + part.length, data.length);
    }
    this.log(`wrote ${path} (${data.length} bytes, confirmed by the VRX)`);
  }
}
