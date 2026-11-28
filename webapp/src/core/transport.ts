// What the app connects through: the VRX's USB serial port, opened with Web Serial (desktop) or, where
// the browser can't list USB serial ports (Chrome on Android before Android 17), with WebUSB.
// Both buffer what arrives the same way; only opening, writing and closing differ.

import type { Transport } from "./otra";

export abstract class BufferedTransport implements Transport {
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private waiter: (() => void) | null = null;
  /** Called once when the port goes away on its own (unplugged, VRX rebooted), not after close(). */
  onDisconnect: (() => void) | null = null;

  /** How the port was opened, for the Connect card. */
  abstract readonly via: "Web Serial" | "WebUSB";
  /** e.g. "USB 1d75:0101" */
  abstract readonly label: string;
  abstract write(data: Uint8Array): Promise<void>;
  abstract close(): Promise<void>;

  /** For the subclass: bytes received from the VRX. */
  protected push(data: Uint8Array) {
    if (!data.length) return;
    this.chunks.push(data);
    this.buffered += data.length;
    this.waiter?.();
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

  /** Waits until something arrives or ms pass. */
  private wait(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve();
      }, ms);
      this.waiter = () => {
        clearTimeout(timer);
        this.waiter = null;
        resolve();
      };
    });
  }

  async read(n: number, timeoutMs: number): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    while (this.buffered < n) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Timed out waiting for the VRX.");
      await this.wait(left);
    }
    return this.take(n);
  }

  async readAvailable(timeoutMs: number): Promise<Uint8Array> {
    if (!this.buffered) await this.wait(timeoutMs);
    return this.take(this.buffered);
  }

  discard(): void {
    this.chunks = [];
    this.buffered = 0;
  }
}

export const usbLabel = (vendorId: number, productId: number) =>
  `USB ${vendorId.toString(16).padStart(4, "0")}:${productId.toString(16).padStart(4, "0")}`;

/** Chrome on Android: Web Serial exists there, but lists USB serial ports only from Android 17 on. */
export const isAndroid = () => typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
