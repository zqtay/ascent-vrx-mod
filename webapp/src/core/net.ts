// The agent's network server on the USB network link (http://192.168.3.102:8080), used by the Live
// tab: video (WebSocket /api/video) and terminal (WebSocket /api/term). API: docs/network-server.md.
//
// Access needs the token the agent makes at every boot. The app gets it from the status it reads
// over the serial port (http_token=), so only someone with the USB cable and the serial port gets in.

import { VRX_IP } from "./recipes";

export interface NetAccess {
  /** "http://192.168.3.102:8080" */
  base: string;
  token: string;
}

/** Network access from the status the agent reported over serial; null for agents without a network server. */
export function netAccess(status: Record<string, string> | undefined): NetAccess | null {
  const port = Number(status?.http_port);
  const token = status?.http_token;
  if (!port || !token || !/^[0-9a-f]{32}$/.test(token)) return null;
  return { base: `http://${VRX_IP}:${port}`, token };
}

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

/** WebSocket URL of an API path, with the token. */
export function wsUrl(a: NetAccess, path: string, params: Record<string, string | number> = {}): string {
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), token: a.token });
  return `${a.base.replace(/^http/, "ws")}${path}?${q}`;
}

/** RTSP address of the agent's RTSP server (for VLC). */
export function rtspUrl(status: Record<string, string> | undefined): string {
  const port = Number(status?.rtsp_port) || 554;
  return `rtsp://${VRX_IP}${port === 554 ? "" : `:${port}`}/live.ch01`;
}
