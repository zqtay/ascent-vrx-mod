// Client for the VRX updater protocol on the USB serial port (ar_fpv_upgrade, the same protocol
// the official Caddx PC Tool uses). Port of tools/device/otra_client.py; see docs/stock/upgrade-serial-protocol.md.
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
  /** Resolves with every byte received so far, waiting up to timeoutMs for at least one (empty on timeout). */
  readAvailable(timeoutMs: number): Promise<Uint8Array>;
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
/** Tries per chunk when the VRX reports it as not written (byte counter unchanged). */
const CHUNK_TRIES = 4;
/** Tries per file; a new try restarts the file (0x72 + 0x73 reopen with truncation). */
const FILE_TRIES = 3;

/** A failure after which restarting the file is safe. */
class RetryableError extends Error {}

/** The VRX didn't answer the open (0x73): the updater sends no reply when it can't create the file, e.g. because its folder doesn't exist. */
export class OpenError extends RetryableError {}

export interface PutFileOptions {
  /** don't log the write */
  quiet?: boolean;
  /** tries for the whole file (default 3); with 1 the original error is thrown */
  tries?: number;
  /** how long to wait for the reply to the open (default 5000 ms) */
  openTimeoutMs?: number;
}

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

export interface ClientOptions {
  /**
   * Pause before resending. A chunk the VRX read only partly leaves its remaining bytes in the
   * VRX's input, where they are read (and rejected) as headers; the pause lets that drain.
   */
  retryDelayMs?: number;
}

export class OtraClient {
  private seq: number;
  private retryDelayMs: number;
  constructor(private t: Transport, private log: (msg: string) => void = () => {}, opts: ClientOptions = {}) {
    this.retryDelayMs = opts.retryDelayMs ?? 800;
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

  /**
   * Sends one command and returns its reply: the frame with the same command and the same seq
   * (the updater copies both into its reply). Anything else that arrives first is a late reply
   * to an earlier command, for example to a chunk whose reply came after its timeout: it's
   * skipped, or it would be taken as this command's answer.
   */
  private async request(cmd: number, payload?: Uint8Array, timeoutMs = 5000): Promise<Reply> {
    this.t.discard();
    const seq = ++this.seq;
    await this.send(buildFrame(cmd, payload, seq));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.readReply(Math.max(1, deadline - Date.now()));
      // the device info reply (0x3c) isn't known to echo the seq: matched by command only
      if (r.cmd === cmd && (r.seq === seq || cmd === CMD_INFO)) return r;
      this.log(`ignored a late reply from the VRX (command 0x${r.cmd.toString(16)}, seq ${r.seq}; waiting for 0x${cmd.toString(16)}, seq ${seq})`);
      if (Date.now() >= deadline) throw new Error("timeout");
    }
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

  /**
   * Writes one file on the VRX and verifies the device's byte counter after every chunk.
   * A chunk the VRX reports as not written is resent; any other upload error restarts the file,
   * which is safe because opening it again truncates it.
   */
  async putFile(path: string, data: Uint8Array, onProgress?: (done: number, total: number) => void, opts: PutFileOptions = {}): Promise<void> {
    const p = new TextEncoder().encode(path);
    if (!path.startsWith("/") || p.length >= 256) throw new Error(`bad remote path ${path}`);
    if (data.length === 0) throw new Error("refusing to write an empty file");

    const tries = opts.tries ?? FILE_TRIES;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.putFileOnce(path, p, data, onProgress, opts.openTimeoutMs);
        if (!opts.quiet) this.log(`wrote ${path} (${data.length} bytes, confirmed by the VRX)`);
        return;
      } catch (e) {
        const msg = (e as Error).message;
        if (!(e instanceof RetryableError) || tries === 1) throw e;
        if (attempt >= tries) throw new Error(`Write of ${path} failed after ${tries} tries: ${msg}`);
        this.log(`${path}: ${msg} Restarting this file (try ${attempt + 1} of ${tries}).`);
        onProgress?.(0, data.length);
        await sleep(this.retryDelayMs * 2);
      }
    }
  }

  private async putFileOnce(path: string, p: Uint8Array, data: Uint8Array, onProgress?: (done: number, total: number) => void, openTimeoutMs?: number) {
    // 0x72 resets the session and the byte counter; without it the next file is silently truncated
    let s: Reply;
    try {
      s = await this.request(CMD_SESSION);
    } catch (e) {
      throw new RetryableError(`No reply to the upload session start (${(e as Error).message}).`);
    }
    if (s.cmd !== CMD_SESSION || !hasOK(s.payload)) throw new RetryableError("The VRX did not accept the upload session (0x72).");
    await sleep(50);

    const open = new Uint8Array(0x148);
    new DataView(open.buffer).setUint32(0x40, data.length, true);
    open.set(p, 0x48);
    let o: Reply;
    try {
      o = await this.request(CMD_OPEN, open, openTimeoutMs);
    } catch {
      throw new OpenError(`The VRX could not open ${path} for writing (no reply). Does the folder exist?`);
    }
    // the updater answers an open only with OK (or not at all, when fopen fails): anything else is a damaged reply
    if (!o.crcOk || !hasOK(o.payload)) throw new RetryableError(`The VRX's reply to opening ${path} wasn't OK.`);

    for (let off = 0; off < data.length; off += CHUNK) {
      const part = data.subarray(off, off + CHUNK);
      const want = off + part.length;
      for (let tryNo = 1; ; tryNo++) {
        await sleep(20);
        let r: Reply;
        try {
          r = await this.request(CMD_DATA, part);
        } catch (e) {
          // unknown whether the chunk was written: restart the file
          throw new RetryableError(`No reply for the chunk at byte ${off} (${(e as Error).message}).`);
        }
        const pv = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.length);
        const cur = r.payload.length >= 16 ? pv.getUint32(4, true) : -1;
        const status = r.payload.length >= 16 ? pv.getUint32(0x0c, true) : -1;
        if (r.crcOk && r.cmd === CMD_DATA && hasOK(r.payload) && cur === want) break;
        // counter unchanged: the VRX rejected this chunk (it arrived incomplete) and wrote nothing
        if (r.crcOk && r.cmd === CMD_DATA && cur === off && tryNo < CHUNK_TRIES) {
          this.log(`${path}: chunk at byte ${off} not written (status ${status}), resending.`);
          await sleep(this.retryDelayMs);
          continue;
        }
        throw new RetryableError(`Chunk at byte ${off}: device reports ${cur}, expected ${want} (status ${status}).`);
      }
      onProgress?.(want, data.length);
    }
  }
}
