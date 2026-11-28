// WebUSB implementation of the Transport interface: the VRX's USB serial port (CDC-ACM) driven
// directly, for browsers whose Web Serial can't list USB serial ports: Chrome on Android before
// Android 17. Desktop browsers use Web Serial (webserial.ts); there the OS's serial driver owns the port
// and WebUSB couldn't claim it anyway.
//
// The VRX's USB device (1d75:0101, "Sirius") is a composite gadget: RNDIS (interfaces 0-1), the ACM
// serial port (2-3, the updater's /dev/ttyGS0) and, with the mod's webcam, UVC (4-5). Only the ACM
// interfaces are claimed, so a USB camera app can keep the webcam (docs/stock/usb-gadget.md).

import { BufferedTransport, usbLabel } from "./transport";

export const webUsbSupported = () => typeof navigator !== "undefined" && "usb" in navigator;

/** The VRX, stock or patched: the picker lists nothing else. */
export const VRX_USB = { vendorId: 0x1d75, productId: 0x0101 };

const CLASS_CDC = 0x02;
const SUBCLASS_ACM = 0x02;
/** RNDIS's control interface also says CDC/ACM, with this vendor protocol */
const PROTO_VENDOR = 0xff;
const CLASS_CDC_DATA = 0x0a;
const SET_LINE_CODING = 0x20;
const SET_CONTROL_LINE_STATE = 0x22;
/** one transferIn: a multiple of the bulk packet size (512 at high speed, 64 at full speed) */
const READ_SIZE = 4096;

/** The parts of a USB configuration that findAcm looks at (a USBConfiguration, or a test's fake). */
export interface UsbConfigLike {
  interfaces: {
    interfaceNumber: number;
    alternates: {
      alternateSetting: number;
      interfaceClass: number;
      interfaceSubclass: number;
      interfaceProtocol: number;
      endpoints: { endpointNumber: number; direction: "in" | "out"; type: string; packetSize: number }[];
    }[];
  }[];
}

export interface AcmInterfaces {
  /** the ACM control interface, for the line settings; null if not found (the data interface is enough) */
  control: number | null;
  data: number;
  alternate: number;
  inEndpoint: number;
  outEndpoint: number;
}

/**
 * Finds the ACM serial port in the VRX's configuration: a CDC/ACM control interface that isn't RNDIS's
 * (vendor protocol), and its data interface, the next one: CDC data with a bulk endpoint each way.
 * RNDIS's data interface is also CDC data, which is why the control interface decides.
 */
export function findAcm(cfg: UsbConfigLike): AcmInterfaces {
  const dataOf = (n: number) => {
    const i = cfg.interfaces.find((x) => x.interfaceNumber === n);
    for (const a of i?.alternates ?? []) {
      if (a.interfaceClass !== CLASS_CDC_DATA) continue;
      const bulk = (dir: "in" | "out") => a.endpoints.find((e) => e.type === "bulk" && e.direction === dir);
      const inE = bulk("in");
      const outE = bulk("out");
      if (inE && outE) return { data: n, alternate: a.alternateSetting, inEndpoint: inE.endpointNumber, outEndpoint: outE.endpointNumber };
    }
    return null;
  };
  for (const i of cfg.interfaces) {
    const acm = i.alternates.some((a) => a.interfaceClass === CLASS_CDC && a.interfaceSubclass === SUBCLASS_ACM && a.interfaceProtocol !== PROTO_VENDOR);
    const d = acm ? dataOf(i.interfaceNumber + 1) : null;
    if (d) return { control: i.interfaceNumber, ...d };
  }
  throw new Error("This USB device has no serial port (CDC-ACM). Is it the VRX?");
}

/** SET_LINE_CODING data: 115200 baud, 1 stop bit, no parity, 8 data bits (the VRX's gadget ignores the rate). */
export function lineCoding(baud = 115200): Uint8Array {
  const b = new Uint8Array(7);
  new DataView(b.buffer).setUint32(0, baud, true);
  b[6] = 8;
  return b;
}

export class WebUsbTransport extends BufferedTransport {
  readonly via = "WebUSB";
  private loop: Promise<void> | null = null;
  private closed = false;
  private gone = false;
  private readonly onUsbDisconnect = (e: USBConnectionEvent) => {
    if (e.device === this.device) this.lost();
  };

  private constructor(
    readonly device: USBDevice,
    private readonly acm: AcmInterfaces,
  ) {
    super();
  }

  /** Shows the browser's USB device picker (the VRX only). Must be called from a user gesture. */
  static async request(): Promise<WebUsbTransport> {
    const device = await navigator.usb.requestDevice({ filters: [VRX_USB] });
    return WebUsbTransport.open(device);
  }

  static async open(device: USBDevice): Promise<WebUsbTransport> {
    try {
      await device.open();
      if (!device.configuration) await device.selectConfiguration(1);
    } catch (e) {
      throw new Error(`Could not open the VRX over USB: ${(e as Error).message}. Replug the USB cable and try again.`);
    }
    let acm: AcmInterfaces;
    try {
      acm = findAcm(device.configuration!);
      // The control interface first: a phone's own serial driver (Linux cdc_acm) binds to it and holds the
      // data interface with it. Chrome may detach that driver for a CDC/ACM control interface (its
      // detach allowlist), never for a data interface; freeing the control interface frees both.
      // Optional otherwise: the VRX ignores the line settings sent on it.
      let controlError: unknown = null;
      if (acm.control !== null) {
        try {
          await device.claimInterface(acm.control);
        } catch (e) {
          controlError = e;
          acm = { ...acm, control: null };
        }
      }
      try {
        await device.claimInterface(acm.data);
      } catch (e) {
        throw new Error(
          `Could not take the VRX's serial port (interface ${acm.data}: ${(e as Error).message}` +
            (controlError ? `; control interface: ${(controlError as Error).message}` : "") +
            "). Most likely this phone's own USB serial driver holds it, and this Chrome can't take it over. Replug the USB cable and try again; if it keeps failing, use a computer.",
        );
      }
      if (acm.alternate) await device.selectAlternateInterface(acm.data, acm.alternate);
    } catch (e) {
      await device.close().catch(() => {});
      throw e;
    }
    const t = new WebUsbTransport(device, acm);
    await t.setLine();
    navigator.usb.addEventListener("disconnect", t.onUsbDisconnect);
    t.start();
    return t;
  }

  /** The ACM line settings and DTR/RTS, as a serial driver sends them on open, on the control interface
   * (claimed in open()). Optional: the VRX's serial gadget ignores them, so a failure here doesn't stop the connection. */
  private async setLine() {
    const c = this.acm.control;
    if (c === null) return;
    try {
      const setup = (request: number, value: number): USBControlTransferParameters => ({ requestType: "class", recipient: "interface", request, value, index: c });
      await this.device.controlTransferOut(setup(SET_LINE_CODING, 0), lineCoding());
      await this.device.controlTransferOut(setup(SET_CONTROL_LINE_STATE, 0x03), undefined);
    } catch {
      /* not needed by the VRX */
    }
  }

  get label(): string {
    return usbLabel(this.device.vendorId, this.device.productId);
  }

  /** The port went away on its own: tell the app once. */
  private lost() {
    if (this.closed || this.gone) return;
    this.gone = true;
    navigator.usb.removeEventListener("disconnect", this.onUsbDisconnect);
    this.onDisconnect?.();
  }

  private start() {
    this.loop = (async () => {
      while (!this.closed && !this.gone) {
        try {
          const r = await this.device.transferIn(this.acm.inEndpoint, READ_SIZE);
          if (r.status === "stall") {
            await this.device.clearHalt("in", this.acm.inEndpoint);
            continue;
          }
          // a copy: the browser may reuse the buffer behind r.data
          if (r.data && r.data.byteLength) this.push(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength).slice());
        } catch {
          // unplugged, or close() aborted the transfer
          break;
        }
      }
      this.lost();
    })();
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed || this.gone) throw new Error("The serial port is closed (VRX unplugged?).");
    // one transfer for the whole chunk, like Web Serial's large bufferSize: the VRX reads a chunk with one read()
    const r = await this.device.transferOut(this.acm.outEndpoint, data);
    if (r.status === "stall") {
      await this.device.clearHalt("out", this.acm.outEndpoint).catch(() => {});
      throw new Error("The VRX's serial port refused the data (USB stall).");
    }
    if (r.bytesWritten !== data.length) throw new Error(`Only ${r.bytesWritten} of ${data.length} bytes reached the VRX.`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    navigator.usb.removeEventListener("disconnect", this.onUsbDisconnect);
    // closing the device aborts the pending transferIn, which ends the read loop
    try {
      await this.device.close();
    } catch {
      /* already gone */
    }
    await this.loop?.catch(() => {});
  }
}
