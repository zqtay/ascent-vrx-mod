// The mod's remoted on the USB network link (http://192.168.3.102:8080), used by the Video and Terminal tabs:
// video (WebSocket /api/video) and terminal (WebSocket /api/term), and by the Status tab for its
// once-a-second updates (/api/status). API: docs/mods/remoted.md.
//
// Access needs the token remoted makes at every boot. The app gets it from the status it reads
// over the serial port (http_token=), so only someone with the USB cable and the serial port gets in.

import { VRX_IP } from "./recipes";
import { replyFromPayload, type StatusdReply } from "./statusd";

export interface NetAccess {
  /** "http://192.168.3.102:8080" */
  base: string;
  token: string;
}

/** Network access from the status statusd reported over serial; null without remoted (no token). */
export function netAccess(status: Record<string, string> | undefined): NetAccess | null {
  const port = Number(status?.http_port);
  const token = status?.http_token;
  if (!port || !token || !/^[0-9a-f]{32}$/.test(token)) return null;
  return { base: `http://${VRX_IP}:${port}`, token };
}

/**
 * The page was opened over https (e.g. GitHub Pages). Chrome then blocks its http and ws requests to the VRX as
 * "mixed content" unless the site's "Insecure content" setting is Allow; the serial port works either way.
 */
export function httpsPage(): boolean {
  return typeof location !== "undefined" && location.protocol === "https:";
}

/** What to do when an https page can't reach the VRX: a sentence for the notices. */
export const INSECURE_CONTENT_HINT =
  "This page was opened over https, and the browser blocks its connections to the VRX's http address as insecure content. " +
  "Allow them once: click the icon left of the address bar → Site settings → Insecure content → Allow, then reload the page. " +
  "Or open the app's offline file (index.html) instead.";

/** "ok"; "refused": the token is no longer valid (the VRX restarted); "unreachable": no USB network link. */
export type Reach = "ok" | "refused" | "unreachable";

/** Checks the network link and the token with one small request. */
export async function checkNet(a: NetAccess, timeoutMs = 3000): Promise<Reach> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${a.base}/api/hello`, { signal: ctl.signal, cache: "no-store" });
    if (!r.ok) return "unreachable";
    const t = await fetch(`${a.base}/api/status?token=${a.token}`, { signal: ctl.signal, cache: "no-store" });
    return t.status === 403 ? "refused" : t.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/** remoted refused the token: the VRX restarted since the status was read over serial. */
export class TokenRefusedError extends Error {}

/**
 * The status from remoted's /api/status: the same payload as statusd's serial reply (status,
 * safeguard flags, settings; no logs). One request, nothing written on the VRX. Throws
 * TokenRefusedError on a refused token, another Error when the VRX doesn't answer in time.
 */
export async function fetchStatus(a: NetAccess, signal?: AbortSignal, timeoutMs = 2500): Promise<StatusdReply> {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal?.addEventListener("abort", stop);
  const timer = setTimeout(stop, timeoutMs);
  try {
    const r = await fetch(`${a.base}/api/status?token=${a.token}`, { signal: ctl.signal, cache: "no-store" });
    if (r.status === 403) throw new TokenRefusedError("The VRX refused the access key: it has restarted since the status was read.");
    if (!r.ok) throw new Error(`The VRX answered HTTP ${r.status}.`);
    return replyFromPayload(new Uint8Array(await r.arrayBuffer()));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** WebSocket URL of an API path, with the token. */
export function wsUrl(a: NetAccess, path: string, params: Record<string, string | number> = {}): string {
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), token: a.token });
  return `${a.base.replace(/^http/, "ws")}${path}?${q}`;
}

/** RTSP address of rtspd (for VLC). */
export function rtspUrl(status: Record<string, string> | undefined): string {
  const port = Number(status?.rtsp_port) || 554;
  return `rtsp://${VRX_IP}${port === 554 ? "" : `:${port}`}/live.ch01`;
}
