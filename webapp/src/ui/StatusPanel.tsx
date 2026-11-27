import type { StatusdReply } from "../core/statusd";
import { reenableTapStep, reenableWebcamStep, type WriteStep } from "../core/recipes";
import { BUTTON_ICONS, Ico, Lead, Notice, ShieldAlert } from "./icons";
import { StatusTiles, uptimeText } from "./StatusTiles";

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

export function StatusPanel({ statusd, connected, canQuery, canWrite, blocked, onQuery, onRun, live, onLive, onHowNetwork }: Props) {
  const { reply } = statusd;
  const s = reply?.status ?? {};
  const fault = reply?.fault ?? null;
  const tap = reply?.tapFault ?? null;
  return (
    <div className="stack">
      <p className="muted">What the mod on the VRX is doing. Reading changes nothing on the VRX. The logs are in the Logs tab.</p>

      <div>
        <button className="primary" disabled={!canQuery} onClick={() => onQuery("status")}>
          <Lead icon={BUTTON_ICONS.refresh} />
          {statusd.loading ? "Reading…" : reply ? "Refresh" : "Read status"}
        </button>
        {!connected && blocked && <span className="muted small hint">{blocked}</span>}
        {reply && (
          <span className="muted small hint">Status at {reply.at.toLocaleTimeString()}</span>
        )}
      </div>

      {reply &&
        connected &&
        (live.unavailable ? (
          <p className="small muted">{live.unavailable}</p>
        ) : live.error ? (
          <Notice kind="warn" between>
            <span>{live.error}</span>
            <span>
              <button className="link" onClick={onHowNetwork}>
                <Lead icon={BUTTON_ICONS.help} />
                USB network → How it works
              </button>{" "}
              <button onClick={() => onLive(true)}>
                <Lead icon={BUTTON_ICONS.refresh} />
                Try again
              </button>
            </span>
          </Notice>
        ) : (
          <p className="small muted live-line">
            {live.running ? (
              <>
                <span className="live-dot" aria-hidden="true" />
                Updated every second over the USB network.
              </>
            ) : live.on ? (
              "Updates every second resume when the VRX is free."
            ) : (
              "Updates every second paused."
            )}{" "}
            <button className="link" onClick={() => onLive(!live.on)}>
              <Lead icon={live.on ? BUTTON_ICONS.pause : BUTTON_ICONS.resume} />
              {live.on ? "Pause" : "Resume"}
            </button>
          </p>
        ))}

      {statusd.error && <Notice kind={statusd.noStatusd ? "info" : "error"}>{statusd.error}</Notice>}

      {tap?.state === "disabled" && (
        <div className="fault">
          <b className="with-icon">
            <Ico icon={ShieldAlert} size={18} />
            Video output off: the video app crashed while the frame tap was loaded
          </b>
          <p>
            The Caddx video app (ar_ldy_gnd) crashed{tap.sig ? ` (signal ${tap.sig})` : ""}
            {tap.boot ? ` on boot ${tap.boot}` : ""}
            {tap.uptime ? `, ${uptimeText(tap.uptime)} after power-on` : ""}, which stopped the goggle video until a power-cycle. The VRX now starts
            it without the frame tap (vo_tap.so), exactly as stock: no webcam, RTSP or video in the app.
            {tap.where ? ` Where: ${tap.where}${tap.pc ? `, at ${tap.pc}` : ""}.` : ""}
          </p>
          <p className="small muted">
            Save the logs (Logs tab) first if you want to report it{tap.pc ? ": the details below include a crash report (registers and code addresses)" : ""}. Re-enabling loads the frame tap again at the next power-on; if the video app crashes
            again, the safeguard turns it off again. Patching again also re-enables it.
          </p>
          <div>
            <button
              className="primary"
              disabled={!canWrite}
              onClick={() => onRun("Re-enable video output", [reenableTapStep()], "Power-cycle the VRX to load the frame tap again.")}
            >
              <Lead icon={BUTTON_ICONS.reenable} />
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
      {tap?.state === "cleared" && <Notice kind="done">Video output re-enabled: the frame tap loads again at the next power-on.</Notice>}

      {fault?.state === "disabled" && (
        <div className="fault">
          <b className="with-icon">
            <Ico icon={ShieldAlert} size={18} />
            Webcam disabled by the crash safeguard
          </b>
          <p>
            The webcam streamer exited{fault.rc ? ` (exit code ${fault.rc})` : ""}
            {fault.pc ? `, crashing at ${fault.pc}` : ""}
            {fault.boot ? ` on boot ${fault.boot}` : ""}
            {fault.uptime ? `, ${uptimeText(fault.uptime)} after power-on` : ""}. That takes all of USB down until a power-cycle, so the VRX now skips the
            webcam at power-on and the serial port stays reachable. RTSP and the Video tab keep working.
          </p>
          <p className="small muted">
            Save the logs (Logs tab) first if you want to report it{fault.pc ? ": the details below include a crash report (registers and code addresses)" : ""}. Re-enabling tries the webcam again at the next power-on; if it crashes again, the safeguard
            disables it again. Patching again also re-enables it.
          </p>
          <div>
            <button
              className="primary"
              disabled={!canWrite}
              onClick={() => onRun("Re-enable webcam", [reenableWebcamStep()], "Power-cycle the VRX to start the webcam again.")}
            >
              <Lead icon={BUTTON_ICONS.reenable} />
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
      {fault?.state === "cleared" && <Notice kind="done">Webcam re-enabled: it starts again at the next power-on.</Notice>}

      {reply && <StatusTiles s={s} />}

    </div>
  );
}
