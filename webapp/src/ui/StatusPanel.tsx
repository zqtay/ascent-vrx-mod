import { useState } from "react";
import type { StatusdReply } from "../core/statusd";
import { MOD_DIR, RAM_LOGS, reenableTapStep, reenableWebcamStep, usbModeTitle, type WriteStep } from "../core/recipes";
import { COMPONENTS, componentState, installedFiles, pendingFiles } from "../core/components";
import { radioView } from "../core/radio";

export interface StatusdState {
  reply: StatusdReply | null;
  /** last query failed: the message, and whether it was simply "no statusd" (not patched) */
  error: string | null;
  noStatusd: boolean;
  loading: boolean;
}

interface Props {
  statusd: StatusdState;
  connected: boolean;
  /** a query or an upload may run now */
  canQuery: boolean;
  canWrite: boolean;
  blocked: string | null;
  onQuery: (cmd: "status" | "dump") => void;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  onHow: () => void;
  live: LiveInfo;
  /** pause (false) or resume (true) the updates; resuming also retries after an error */
  onLive: (on: boolean) => void;
  onHowNetwork: () => void;
}

/** The once-a-second status updates over the USB network. */
export interface LiveInfo {
  /** updating now */
  running: boolean;
  /** wanted (not paused) */
  on: boolean;
  /** why they stopped (refused key, no network) */
  error: string | null;
  /** why they can't run on this VRX (remoted missing or not started); null if they can */
  unavailable: string | null;
}

/** Log files in the order shown, with a short description. */
const LOGS: [string, string][] = [
  ["status", "Live state, as statusd sees it now"],
  ["boot.log", "Boot hook: install, USB mode, safeguard"],
  ["statusd.log", "Status daemon: processes starting and exiting, status requests"],
  ["rtspd.log", "RTSP server: viewers"],
  ["remoted.log", "Remote access: Live video viewers, terminal, commands, files"],
  ["uvc.log", "Webcam start script and streamer"],
  ["vo_tap.log", "Frame tap and encoder inside ar_ldy_gnd"],
  ["dhcpd.log", "DHCP server"],
  ["crashd.log", "Crash collector: what it did with each crash"],
  ["fan.log", "Fan controller: temperature and speed changes"],
  ["events.log", "Event log in flash: every boot, installs, crashes"],
  ["uvc_fault.txt", "Webcam safeguard flag"],
  ["vo_tap_fault.txt", "Frame-tap safeguard flag"],
  ["usb_mode.txt", "USB mode setting"],
  ["fan_curve.txt", "Fan controller setting"],
];

const modeTitle = usbModeTitle;

/** Why the USB mode runs as another one this boot. */
function runReason(s: Record<string, string>): string {
  if (s.tap_fault === "disabled") return "frame-tap safeguard";
  if (s.uvc_fault === "disabled" && s.usb_mode === "both") return "webcam safeguard";
  return "not all of its parts are installed";
}

const STATE_TEXT = { current: "up to date", different: "another version than this app's", partial: "incomplete", missing: "" } as const;
const running = (pid: string | undefined) => (pid && pid !== "0" ? <span className="good">running</span> : <span className="muted">not running</span>);

function uptimeText(s: string | undefined) {
  const v = Number(s);
  if (!s || Number.isNaN(v)) return "?";
  const m = Math.floor(v / 60);
  return m < 1 ? `${Math.round(v)} s` : m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function StatusPanel({ statusd, connected, canQuery, canWrite, blocked, onQuery, onRun, onHow, live, onLive, onHowNetwork }: Props) {
  const [log, setLog] = useState("boot.log");
  const { reply } = statusd;
  const s = reply?.status ?? {};
  const fault = reply?.fault ?? null;
  const tap = reply?.tapFault ?? null;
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

  const files = installedFiles(s);
  const pending = pendingFiles(s);
  const radio = radioView(s);
  const notInstalled = (name: string) => files !== null && !files.has(name);

  const save = () => {
    if (!reply) return;
    const parts = logs.map(([name]) => {
      const f = reply.files.get(name);
      return `===== ${name}${f?.truncated ? ` (newest ${f.text.length} of ${f.size} bytes)` : ""} =====\n${f ? f.text : "(not present)"}\n`;
    });
    const blob = new Blob([`Ascent VRX USB Mod logs, read ${reply.at.toISOString()}\n\n`, ...parts], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `mods-logs-${reply.at.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  return (
    <div className="stack">
      <p className="muted">What the mod on the VRX is doing, and its logs. Reading changes nothing on the VRX.</p>

      <div>
        <button className="primary" disabled={!canQuery} onClick={() => onQuery("dump")}>
          {statusd.loading ? "Reading…" : hasLogs ? "Refresh" : "Read status and logs"}
        </button>
        {!connected && blocked && <span className="muted small hint">{blocked}</span>}
        {reply && (
          <span className="muted small hint">
            Status at {reply.at.toLocaleTimeString()}
            {reply.logsAt && reply.logsAt.getTime() !== reply.at.getTime() ? ` · logs at ${reply.logsAt.toLocaleTimeString()}` : ""}
          </span>
        )}
      </div>

      {reply &&
        connected &&
        (live.unavailable ? (
          <p className="small muted">{live.unavailable}</p>
        ) : live.error ? (
          <div className="notice row">
            <span>{live.error}</span>
            <span>
              <button className="link" onClick={onHowNetwork}>
                USB network → How it works
              </button>{" "}
              <button onClick={() => onLive(true)}>Try again</button>
            </span>
          </div>
        ) : (
          <p className="small muted live-line">
            {live.running ? (
              <>
                <span className="live-dot" aria-hidden="true" />
                Updated every second over the USB network. Logs update on Refresh.
              </>
            ) : live.on ? (
              "Updates every second resume when the VRX is free."
            ) : (
              "Updates every second paused."
            )}{" "}
            <button className="link" onClick={() => onLive(!live.on)}>
              {live.on ? "Pause" : "Resume"}
            </button>
          </p>
        ))}

      {statusd.error && <p className={statusd.noStatusd ? "notice" : "banner"}>{statusd.error}</p>}

      {tap?.state === "disabled" && (
        <div className="fault">
          <b>Video output off: the video app crashed while the frame tap was loaded</b>
          <p>
            The Caddx video app (ar_ldy_gnd) crashed{tap.sig ? ` (signal ${tap.sig})` : ""}
            {tap.boot ? ` on boot ${tap.boot}` : ""}
            {tap.uptime ? `, ${uptimeText(tap.uptime)} after power-on` : ""}, which stopped the goggle video until a power-cycle. The VRX now starts
            it without the frame tap (vo_tap.so), exactly as stock, so the USB mode runs as Off: no webcam, RTSP or Live video.
            {tap.where ? ` Where: ${tap.where}${tap.pc ? `, at ${tap.pc}` : ""}.` : ""}
          </p>
          <p className="small muted">
            Save the logs first if you want to report it{tap.pc ? ": the details below include a crash report (registers and code addresses)" : ""}. Re-enabling loads the frame tap again at the next power-on; if the video app crashes
            again, the safeguard turns it off again. Patching again also re-enables it.
          </p>
          <div>
            <button
              className="primary"
              disabled={!canWrite}
              onClick={() => onRun("Re-enable video output", [reenableTapStep()], "Power-cycle the VRX to load the frame tap again.")}
            >
              Re-enable video output
            </button>
            {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
          </div>
          {tap.details && (
            <details className="plan">
              <summary>Details saved at the crash</summary>
              <pre className="logtext">{[tap.addr ? `addr=${tap.addr}` : "", tap.pc ? `pc=${tap.pc}` : "", tap.details].filter(Boolean).join("\n")}</pre>
            </details>
          )}
        </div>
      )}
      {tap?.state === "cleared" && <p className="notice">Video output re-enabled: the frame tap loads again at the next power-on.</p>}

      {fault?.state === "disabled" && (
        <div className="fault">
          <b>Webcam disabled by the crash safeguard</b>
          <p>
            The webcam streamer exited{fault.rc ? ` (exit code ${fault.rc})` : ""}
            {fault.pc ? `, crashing at ${fault.pc}` : ""}
            {fault.boot ? ` on boot ${fault.boot}` : ""}
            {fault.uptime ? `, ${uptimeText(fault.uptime)} after power-on` : ""}. That takes all of USB down until a power-cycle, so the VRX now skips the
            webcam at power-on and the serial port stays reachable. Webcam + network video runs as Network video only.
          </p>
          <p className="small muted">
            Save the logs first if you want to report it{fault.pc ? ": the details below include a crash report (registers and code addresses)" : ""}. Re-enabling tries the webcam again at the next power-on; if it crashes again, the safeguard
            disables it again. Patching again also re-enables it.
          </p>
          <div>
            <button
              className="primary"
              disabled={!canWrite}
              onClick={() => onRun("Re-enable webcam", [reenableWebcamStep()], "Power-cycle the VRX to start the webcam again.")}
            >
              Re-enable webcam
            </button>
            {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
          </div>
          {fault.details && (
            <details className="plan">
              <summary>Details saved at the crash</summary>
              <pre className="logtext">{fault.details}</pre>
            </details>
          )}
        </div>
      )}
      {fault?.state === "cleared" && <p className="notice">Webcam re-enabled: it starts again at the next power-on.</p>}

      {reply && (
        <dl className="facts status-facts">
          <dt>Mod</dt>
          <dd>
            Installed · boot {s.boot ?? "?"} · up {uptimeText(s.uptime)}
          </dd>
          <dt>USB mode</dt>
          <dd>
            {modeTitle(s.usb_mode)}
            {s.usb_mode_run && s.usb_mode_run !== s.usb_mode && (
              <span className="bad">
                {" "}
                · running as {modeTitle(s.usb_mode_run)} ({runReason(s)})
              </span>
            )}
          </dd>
          {files && (
            <>
              <dt>Parts</dt>
              <dd>
                {COMPONENTS.filter((c) => componentState(c.id, files) !== "missing").map((c, i) => {
                  const st = componentState(c.id, files);
                  return (
                    <span key={c.id}>
                      {i > 0 && " · "}
                      {c.title}
                      {st !== "current" && <span className="bad"> ({STATE_TEXT[st]})</span>}
                    </span>
                  );
                })}
                {COMPONENTS.every((c) => componentState(c.id, files) === "current" || componentState(c.id, files) === "missing") && (
                  <span className="muted"> · all up to date</span>
                )}
                {pending.length > 0 && <div className="small notice">Uploaded, installed at the next power-on: {pending.join(", ")}</div>}
              </dd>
            </>
          )}
          <dt>Webcam</dt>
          <dd>
            {notInstalled("uvc_stream") ? (
              <span className="muted">not installed</span>
            ) : s.usb_mode_run === "both" ? (
              <>
                streamer {running(s.proc_uvc_stream)}
                {s.webcam_in_usb === "1" ? " · in the USB device" : ""}
              </>
            ) : (
              <span className="muted">off</span>
            )}
          </dd>
          <dt>RTSP</dt>
          <dd>
            {notInstalled("rtspd") ? (
              <span className="muted">not installed</span>
            ) : s.rtsp_listening === "1" ? (
              <>
                <span className="good">listening</span> · {s.rtsp_clients ?? 0} viewer{s.rtsp_clients === "1" ? "" : "s"}
              </>
            ) : (
              <span className="muted">not listening yet</span>
            )}
            {s.usb_mode_run === "off" && <span className="muted"> · no video in USB mode Off</span>}
          </dd>
          <dt>Remote access</dt>
          <dd>
            remoted{" "}
            {notInstalled("remoted") ? <span className="muted">not installed</span> : s.http_listening === "1" ? <span className="good">listening</span> : <span className="muted">not listening yet</span>} · DHCP{" "}
            {notInstalled("dhcpd") ? <span className="muted">not installed</span> : running(s.proc_dhcpd)}
          </dd>
          <dt>Fan</dt>
          <dd>
            {s.fan_mode === "curve" ? (
              <>
                {s.fan_pct} % · chip {s.fan_temp_c} °C <span className="muted">(fan controller)</span>
              </>
            ) : (
              <span className="muted">100 %, stock (fan controller {notInstalled("fan_ctl.sh") ? "not installed" : "off"})</span>
            )}
          </dd>
          {radio && (
            <>
              <dt>Radio</dt>
              <dd>
                {radio.state === "connected" ? (
                  <span className="good">connected</span>
                ) : radio.state === "searching" ? (
                  <span className="muted">no link: searching for the drone</span>
                ) : radio.state === "unavailable" ? (
                  <span className="muted">no answer from the radio daemon{radio.parts.length ? ` (${radio.parts.join(", ")})` : ""}</span>
                ) : (
                  <span className="muted">state unknown</span>
                )}
                {radio.state !== "unavailable" && radio.parts.map((p) => <span key={p}> · {p}</span>)}
                {radio.signal !== undefined && (
                  <span title="The radio's signal level, probably the received power in −dBm: lower is stronger. Around 25 with the air unit next to the VRX.">
                    {" "}
                    · signal {radio.signal} <span className="muted">(lower is stronger)</span>
                  </span>
                )}
              </dd>
            </>
          )}
          <dt>Video app</dt>
          <dd>ar_ldy_gnd {running(s.proc_ar_ldy_gnd)}</dd>
          {s.mem_available_kb && (
            <>
              <dt>System</dt>
              <dd>
                {Math.round(Number(s.mem_available_kb) / 1024)} MB free ·{" "}
                {s.cpu_busy !== undefined ? (
                  // real CPU use; the load average reads ~2.4 even when idle (driver threads that wait)
                  <>
                    CPU {s.cpu_busy}%{" "}
                    <span className="muted">
                      (last {s.cpu_window ?? 10} s, {s.cpu_cores ?? 2} cores together)
                    </span>
                  </>
                ) : (
                  <>load {s.loadavg ?? "?"}</>
                )}
              </dd>
            </>
          )}
        </dl>
      )}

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
            <button onClick={save}>Save all logs</button>
          </div>
          <pre className="logtext">
            {file === null || file === undefined ? "(not present on the VRX)" : file.text || "(empty)"}
          </pre>
          {file?.truncated && (
            <p className="small muted">
              Newest {Math.round(file.text.length / 1024)} KB of {Math.round(file.size / 1024)} KB.
            </p>
          )}
          <p className="small muted">
            Logs in <code>{RAM_LOGS}</code> start fresh at every power-on; the event log, the safeguard flags and the crash reports are kept in <code>{MOD_DIR}</code>.{" "}
            <button className="link" onClick={onHow}>
              More → How it works
            </button>
          </p>
        </section>
      )}
    </div>
  );
}
