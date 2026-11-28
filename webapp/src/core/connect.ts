// Picks how to reach the VRX's USB serial port: Web Serial where it lists USB serial ports (desktop
// Chrome and Edge), WebUSB where it doesn't (Chrome on Android: Web Serial exists there, but lists wired
// ports only from Android 17 on, so its picker says "No compatible devices found").

import { isAndroid, type BufferedTransport } from "./transport";
import { WebSerialTransport, webSerialSupported } from "./webserial";
import { WebUsbTransport, webUsbSupported } from "./webusb";

export type { BufferedTransport as SerialTransport } from "./transport";

/** "Web Serial", "WebUSB", or null: this browser can't reach the VRX. */
export function connectVia(): "Web Serial" | "WebUSB" | null {
  if (webUsbSupported() && (isAndroid() || !webSerialSupported())) return "WebUSB";
  if (webSerialSupported()) return "Web Serial";
  return null;
}

/** Shows the browser's picker and opens the port. Must be called from a user gesture. */
export async function requestTransport(): Promise<BufferedTransport> {
  return connectVia() === "WebUSB" ? WebUsbTransport.request() : WebSerialTransport.request();
}
