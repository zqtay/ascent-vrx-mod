// Web Serial implementation of the Transport interface (Chrome / Edge on desktop).

import { BufferedTransport, usbLabel } from "./transport";

export const webSerialSupported = () => typeof navigator !== "undefined" && "serial" in navigator;

export class WebSerialTransport extends BufferedTransport {
  readonly via = "Web Serial";
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private loop: Promise<void> | null = null;
  private closed = false;

  private constructor(readonly port: SerialPort) {
    super();
  }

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
    return i.usbVendorId !== undefined ? usbLabel(i.usbVendorId, i.usbProductId ?? 0) : "serial port";
  }

  private start() {
    this.loop = (async () => {
      while (!this.closed && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value) this.push(value);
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
