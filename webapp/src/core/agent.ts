// Status and logs from a patched VRX, through the mod's agent (mods/agent).
//
// The Caddx updater on the serial port can only write files, so the app uploads a request to
// /tmp/mods_req (RAM) with it. The agent sees the file, deletes it and writes the answer
// straight to the same serial port, framed as ASCII:
//   "VMRSP1 <nonce> <payload bytes> <crc32 hex>" <base64 payload with line breaks> "VMEND <nonce>"
// Nothing is written to flash. A VRX without the agent (stock, or an older patch) never answers; an
// agent before version 4 watches /tmp/vrxmod_req instead, so it needs a new Patch.

import { crc32, fromBase64, textToBytes } from "./bytes";
import type { OtraClient, Transport } from "./otra";
import { AGENT_REQUEST, TAP_FAULT_FILE, UVC_FAULT_FILE } from "./recipes";

export type AgentCommand = "status" | "dump";

export class NoAgentError extends Error {}

export interface AgentFile {
  name: string;
  text: string;
  /** size of the file on the VRX (the reply holds at most its newest 64 KB) */
  size: number;
  truncated: boolean;
}

/** A crash-safeguard flag: uvc_fault.txt (webcam) or vo_tap_fault.txt (frame tap). */
export interface SafeguardFault {
  /** "disabled": the boot hook skips the part; "cleared": re-enabled, takes effect at the next power-on */
  state: "disabled" | "cleared";
  boot?: string;
  /** webcam: the streamer's exit code */
  rc?: string;
  /** frame tap: the signal, where it happened, the faulting address */
  sig?: string;
  where?: string;
  addr?: string;
  /** both: the crashing instruction as <file>+0x<offset> (from the crash report) */
  pc?: string;
  uptime?: string;
  /** everything after the key=value lines (log tails) */
  details: string;
}

export interface AgentReply {
  status: Record<string, string>;
  /** by name; null = the file does not exist on the VRX */
  files: Map<string, AgentFile | null>;
  /** webcam safeguard */
  fault: SafeguardFault | null;
  /** frame-tap safeguard */
  tapFault: SafeguardFault | null;
  at: Date;
}

export function agentRequestFile(nonce: string, cmd: AgentCommand): Uint8Array {
  return textToBytes(`mods-req 1 ${nonce}\n${cmd}\nend\n`);
}

const dec = new TextDecoder("utf-8");

/** "@file <name> <sent> <size>\n<sent bytes>\n" ... | "@missing <name>\n" */
export function parseAgentPayload(p: Uint8Array): Map<string, AgentFile | null> {
  const files = new Map<string, AgentFile | null>();
  let i = 0;
  const line = () => {
    const nl = p.indexOf(0x0a, i);
    if (nl < 0) throw new Error("agent reply: cut-off header");
    const s = dec.decode(p.subarray(i, nl));
    i = nl + 1;
    return s;
  };
  while (i < p.length) {
    const h = line();
    let m: RegExpMatchArray | null;
    if ((m = h.match(/^@missing (\S+)$/))) files.set(m[1], null);
    else if ((m = h.match(/^@file (\S+) (\d+) (\d+)$/))) {
      const sent = Number(m[2]);
      if (i + sent > p.length) throw new Error(`agent reply: ${m[1]} is cut off`);
      files.set(m[1], { name: m[1], text: dec.decode(p.subarray(i, i + sent)), size: Number(m[3]), truncated: sent < Number(m[3]) });
      i += sent + 1; // data + "\n"
    } else throw new Error(`agent reply: unexpected line "${h.slice(0, 40)}"`);
  }
  return files;
}

export function parseKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of text.split("\n")) {
    const k = l.indexOf("=");
    if (k > 0 && !l.startsWith("#")) out[l.slice(0, k)] = l.slice(k + 1);
  }
  return out;
}

export function parseFault(text: string | undefined): SafeguardFault | null {
  if (!text) return null;
  const lines = text.split("\n");
  const state = lines[0].trim();
  if (state !== "disabled" && state !== "cleared") return null;
  let k = 1;
  const kv: Record<string, string> = {};
  for (; k < lines.length; k++) {
    const m = lines[k].match(/^(\w+)=(.*)$/);
    if (!m) break;
    kv[m[1]] = m[2];
  }
  return { state, boot: kv.boot || undefined, rc: kv.rc, sig: kv.sig, where: kv.where, addr: kv.addr, pc: kv.pc, uptime: kv.uptime, details: lines.slice(k).join("\n").trim() };
}

/** Finds a complete reply for nonce in the received text; null while incomplete. Throws on a corrupt reply. */
export function extractReply(rx: string, nonce: string): Uint8Array | null {
  const start = rx.indexOf(`VMRSP1 ${nonce} `);
  if (start < 0) return null;
  const end = rx.indexOf(`VMEND ${nonce}`, start);
  if (end < 0) return null;
  const nl = rx.indexOf("\n", start);
  const m = rx.slice(start, nl).match(/^VMRSP1 \S+ (\d+) ([0-9a-f]{8})/);
  if (!m) throw new Error("agent reply: bad header");
  const payload = fromBase64(rx.slice(nl + 1, end).replace(/[\r\n\s]/g, ""));
  if (payload.length !== Number(m[1])) throw new Error(`agent reply: ${payload.length} bytes, expected ${m[1]}`);
  if (crc32(payload) !== parseInt(m[2], 16)) throw new Error("agent reply: CRC mismatch");
  return payload;
}

const latin1 = (d: Uint8Array) => {
  let s = "";
  for (let i = 0; i < d.length; i += 8192) s += String.fromCharCode(...d.subarray(i, i + 8192));
  return s;
};

/**
 * Asks the VRX's agent for its status (cmd "status": status + safeguard flag + USB mode) or for
 * everything ("dump": also every log). Throws NoAgentError if nothing answers within timeoutMs.
 */
export async function queryAgent(client: OtraClient, t: Transport, cmd: AgentCommand, timeoutMs = 4000): Promise<AgentReply> {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
  await client.putFile(AGENT_REQUEST, agentRequestFile(nonce, cmd), undefined, { quiet: true });
  // the agent checks every 200 ms and waits 300 ms before answering; a dump takes longer to send
  const deadline = Date.now() + timeoutMs;
  let rx = "";
  let started = false;
  for (;;) {
    const left = deadline - Date.now() + (started ? 15000 : 0);
    if (left <= 0) break;
    const chunk = await t.readAvailable(Math.min(left, 500));
    if (!chunk.length) continue;
    rx += latin1(chunk);
    started ||= rx.includes(`VMRSP1 ${nonce} `);
    const payload = extractReply(rx, nonce);
    if (payload) {
      const files = parseAgentPayload(payload);
      const fault = parseFault(files.get(UVC_FAULT_FILE.split("/").pop()!)?.text);
      const tapFault = parseFault(files.get(TAP_FAULT_FILE.split("/").pop()!)?.text);
      return { status: parseKeyValues(files.get("status")?.text ?? ""), files, fault, tapFault, at: new Date() };
    }
  }
  throw started
    ? new Error("The VRX's status reply was cut off. Try again.")
    : new NoAgentError("No status from the VRX: it isn't patched with this version, or it's still booting.");
}
