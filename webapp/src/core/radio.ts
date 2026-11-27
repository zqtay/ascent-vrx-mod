// The radio link as the mod's status reports it (radio_* lines, mods/common/radio.c), read from
// Caddx's radio daemon on the VRX. Fields: docs/stock/radio.md, "Reading the status".

export interface RadioView {
  /** connected: video link up; searching: no link, the VRX scans for the drone; unavailable: the daemon didn't answer */
  state: "connected" | "searching" | "unavailable" | "other";
  /** short facts in display order, e.g. "5475 MHz, 20 MHz" */
  parts: string[];
  /** signal level as reported (probably −dBm: lower is stronger); undefined while the link is down */
  signal?: number;
  /** the same facts as values, for the Status tab's tile (undefined when not reported) */
  channel?: string;
  mcs?: string;
  mbps?: string;
  uplinkDbm?: string;
  /** why the radio daemon didn't answer (state unavailable) */
  error?: string;
}

const mhz = (khz: string | undefined) => {
  const v = Number(khz);
  return khz && Number.isFinite(v) ? `${+(v / 1000).toFixed(3)} MHz` : undefined;
};

/** The radio row, or null for a status without radio lines (a mod older than this app). */
export function radioView(s: Record<string, string>): RadioView | null {
  const link = s.radio_link;
  if (!link) return null;
  if (link === "unavailable") return { state: "unavailable", parts: s.radio_error ? [s.radio_error] : [], error: s.radio_error };
  const state = link === "connected" || link === "searching" ? link : "other";
  const parts: string[] = [];
  const freq = mhz(s.radio_freq_khz);
  const bw = mhz(s.radio_bw_khz);
  // while searching, the frequency is wherever the scan is at that moment: not worth showing
  const channel = state === "connected" && freq ? (bw ? `${freq}, ${bw}` : freq) : undefined;
  if (channel) parts.push(channel);
  const kbps = Number(s.radio_kbps);
  const mbps = s.radio_mcs !== undefined && s.radio_kbps && Number.isFinite(kbps) ? (kbps / 1000).toFixed(1) : undefined;
  if (s.radio_mcs !== undefined) parts.push(`MCS ${s.radio_mcs}${mbps ? `, ${mbps} Mbit/s` : ""}`);
  if (s.radio_tx_dbm !== undefined) parts.push(`uplink ${s.radio_tx_dbm} dBm`);
  const signal = s.radio_signal !== undefined && Number.isFinite(Number(s.radio_signal)) ? Number(s.radio_signal) : undefined;
  return { state, parts, signal, channel, mcs: s.radio_mcs, mbps, uplinkDbm: s.radio_tx_dbm };
}
