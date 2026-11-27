// The Logs tab: the mod's logs, the safeguard flags, the fan setting and the crash reports, read
// over serial with statusd's "dump" (status + every file), and saved as one text file.
import { useState } from "react";
import { MOD_DIR, RAM_LOGS } from "../core/recipes";
import type { StatusdState } from "./StatusPanel";
import { BUTTON_ICONS, Lead } from "./icons";

interface Props {
  statusd: StatusdState;
  connected: boolean;
  /** a query or an upload may run now */
  canQuery: boolean;
  blocked: string | null;
  onQuery: (cmd: "status" | "dump") => void;
  onHow: () => void;
}

/** Log files in the order shown, with a short description. */
const LOGS: [string, string][] = [
  ["status", "Live state, as statusd sees it now"],
  ["boot.log", "Boot hook: install, what runs, safeguards"],
  ["statusd.log", "Status daemon: processes starting and exiting, status requests"],
  ["rtspd.log", "RTSP server: viewers"],
  ["remoted.log", "Remote access: video viewers, terminal sessions, commands, files"],
  ["uvc.log", "Webcam start script and streamer"],
  ["vo_tap.log", "Frame tap and encoder inside ar_ldy_gnd"],
  ["dhcpd.log", "DHCP server"],
  ["crashd.log", "Crash collector: what it did with each crash"],
  ["fan.log", "Fan controller: temperature and speed changes"],
  ["events.log", "Event log in flash: every boot, installs, crashes"],
  ["uvc_fault.txt", "Webcam safeguard flag"],
  ["vo_tap_fault.txt", "Frame-tap safeguard flag"],
  ["fan_curve.txt", "Fan controller setting"],
];

export function LogsPanel({ statusd, connected, canQuery, blocked, onQuery, onHow }: Props) {
  const [log, setLog] = useState("boot.log");
  const { reply } = statusd;
  const hasLogs = !!reply && reply.files.has("boot.log");
  const file = reply?.files.get(log);
  // the crash collector's reports (mods/crash/<program>.txt), the latest per program
  const logs: [string, string][] = [
    ...LOGS,
    ...[...(reply?.files.keys() ?? [])]
      .filter((n) => n.startsWith("crash/"))
      .sort()
      .map((n): [string, string] => [n, `Crash report: ${n.slice(6, -4)}`]),
  ];

  const save = () => {
    if (!reply) return;
    const parts = logs.map(([name]) => {
      const f = reply.files.get(name);
      return `===== ${name}${f?.truncated ? ` (newest ${f.text.length} of ${f.size} bytes)` : ""} =====\n${f ? f.text : "(not present)"}\n`;
    });
    const at = reply.logsAt ?? reply.at;
    const blob = new Blob([`Ascent VRX Mod logs, read ${at.toISOString()}\n\n`, ...parts], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `mods-logs-${at.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  return (
    <div className="stack">
      <p className="muted">
        The mod's logs, its safeguard flags and crash reports, read over the serial port. Reading changes nothing on the VRX. Save them to report a
        problem.
      </p>

      <div>
        <button className="primary" disabled={!canQuery} onClick={() => onQuery("dump")}>
          <Lead icon={BUTTON_ICONS.refresh} />
          {statusd.loading ? "Reading…" : hasLogs ? "Refresh" : "Read logs"}
        </button>
        {!connected && blocked && <span className="muted small hint">{blocked}</span>}
        {hasLogs && reply?.logsAt && <span className="muted small hint">Read at {reply.logsAt.toLocaleTimeString()}</span>}
      </div>

      {hasLogs && reply && (
        <section className="logs">
          <div className="row">
            <select value={log} onChange={(e) => setLog(e.target.value)} aria-label="Log file">
              {logs.map(([name, what]) => (
                <option key={name} value={name}>
                  {name} — {what}
                  {reply.files.get(name) === null ? " (none)" : ""}
                </option>
              ))}
            </select>
            <button onClick={save}>
              <Lead icon={BUTTON_ICONS.download} />
              Save all logs
            </button>
          </div>
          <pre className="logtext">{file === null || file === undefined ? "(not present on the VRX)" : file.text || "(empty)"}</pre>
          {file?.truncated && (
            <p className="small muted">
              Newest {Math.round(file.text.length / 1024)} KB of {Math.round(file.size / 1024)} KB.
            </p>
          )}
          <p className="small muted">
            Logs in <code>{RAM_LOGS}</code> start fresh at every power-on; the event log, the safeguard flags and the crash reports are kept in <code>{MOD_DIR}</code>.{" "}
            <button className="link" onClick={onHow}>
              <Lead icon={BUTTON_ICONS.help} />
              More → How it works
            </button>
          </p>
        </section>
      )}
    </div>
  );
}
