// Web Serial implementation of the Transport interface (Chrome / Edge on desktop).

import type { Transport } from "./otra";

export const webSerialSupported = () => typeof navigator !== "undefined" && "serial" in navigator;

export class WebSerialTransport implements Transport {
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private waiter: (() => void) | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private loop: Promise<void> | null = null;
  private closed = false;
  onDisconnect: (() => void) | null = null;

  private constructor(readonly port: SerialPort) {}

  /** Shows the browser's port picker. Must be called from a user gesture. */
  static async request(): Promise<WebSerialTransport> {
    const port = await navigator.serial.requestPort();
    const t = new WebSerialTransport(port);
    try {
      // bufferSize: the default (255) makes Chrome split a 512-byte chunk into several OS writes. The VRX
      // reads a chunk with one read() that returns after the first piece, so the chunk fails its CRC.
      await port.open({ baudRate: 115200, bufferSize: 4096 });
    } catch (e) {
      throw new Error(
        `Could not open the serial port: ${(e as Error).message}. Close other programs using it (Caddx PC Tool, serial terminals, other browser tabs) or replug the USB cable.`,
      );
    }
    t.start();
    return t;
  }

  get label(): string {
    const i = this.port.getInfo();
    return i.usbVendorId !== undefined ? `USB ${i.usbVendorId.toString(16).padStart(4, "0")}:${(i.usbProductId ?? 0).toString(16).padStart(4, "0")}` : "serial port";
  }

  private start() {
    this.loop = (async () => {
      while (!this.closed && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value && value.length) {
              this.chunks.push(value);
              this.buffered += value.length;
              this.waiter?.();
            }
          }
        } catch {
          // device unplugged or read error
          break;
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
      if (!this.closed) this.onDisconnect?.();
    })();
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.port.writable) throw new Error("The serial port is closed (VRX unplugged?).");
    const w = this.port.writable.getWriter();
    try {
      await w.write(data);
    } finally {
      w.releaseLock();
    }
  }

  private take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - o);
      out.set(c.subarray(0, k), o);
      o += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.buffered -= n;
    return out;
  }

  async read(n: number, timeoutMs: number): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    while (this.buffered < n) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Timed out waiting for the VRX.");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          resolve();
        }, left);
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = null;
          resolve();
        };
      });
    }
    return this.take(n);
  }

  async readAvailable(timeoutMs: number): Promise<Uint8Array> {
    if (!this.buffered) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          resolve();
        }, timeoutMs);
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = null;
          resolve();
        };
      });
    }
    return this.take(this.buffered);
  }

  discard(): void {
    this.chunks = [];
    this.buffered = 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.reader?.cancel();
    } catch {
      /* ignore */
    }
    await this.loop?.catch(() => {});
    try {
      await this.port.close();
    } catch {
      /* ignore */
    }
  }
}
