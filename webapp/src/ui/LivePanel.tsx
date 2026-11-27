import { useCallback, useEffect, useRef, useState } from "react";
import { checkNet, netAccess, rtspUrl, wsUrl, type Reach } from "../core/net";
import { LiveVideo, webCodecsSupported, type VideoStats } from "../core/video";
import { VRX_IP } from "../core/recipes";
import { installedFiles, runningNow } from "../core/components";
import { TerminalView } from "./TerminalView";

interface Props {
  /** status read from the VRX's statusd over serial (has remoted's access token) */
  status?: Record<string, string>;
  connected: boolean;
  /** reads the status again (new token after a VRX restart) */
  onRefresh: () => void;
  canRefresh: boolean;
  /** opens How it works at the USB network section */
  onHowNetwork: () => void;
}

const STATE_TEXT: Record<VideoStats["state"], string> = {
  connecting: "Connecting…",
  waiting: "Waiting for the first picture… (the goggles must show live video, not the no-signal logo)",
  playing: "Playing",
  closed: "Stopped",
  error: "Error",
};

export function LivePanel({ status, connected, onRefresh, canRefresh, onHowNetwork }: Props) {
  const access = netAccess(status);
  const [reach, setReach] = useState<Reach | "checking" | null>(null);
  const [videoOn, setVideoOn] = useState(false);
  const [stats, setStats] = useState<VideoStats | null>(null);
  const [termOn, setTermOn] = useState(false);
  const [termNote, setTermNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<LiveVideo | null>(null);

  const check = useCallback(async () => {
    if (!access) return;
    setReach("checking");
    setReach(await checkNet(access));
  }, [access?.base, access?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    check();
  }, [check]);

  // stop everything when the access goes away (disconnected, new token) or the tab closes
  useEffect(() => {
    if (reach !== "ok") {
      setVideoOn(false);
      setTermOn(false);
    }
  }, [reach]);
  useEffect(() => () => player.current?.stop(), []);

  useEffect(() => {
    if (!videoOn || !access || !canvas.current) {
      player.current?.stop();
      return;
    }
    const p = new LiveVideo(canvas.current, setStats);
    player.current = p;
    p.start(wsUrl(access, "/api/video"));
    return () => p.stop();
  }, [videoOn, access?.base, access?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  const termClosed = useCallback((why: string) => setTermNote(why), []);
  const run = status ? runningNow(status) : null;
  const videoMode = !!run?.video;
  const rtsp = rtspUrl(status);
  const files = installedFiles(status);
  const hasRtsp = files ? files.has("rtspd") : true;

  if (!connected || !status)
    return (
      <div className="stack">
        <p className="muted">Live video and a terminal, over the VRX's USB network.</p>
        <p className="notice">Connect the VRX first: the app reads the access key over the serial port.</p>
      </div>
    );
  if (files && !files.has("remoted"))
    return (
      <div className="stack">
        <p className="muted">Live video and a terminal, over the VRX's USB network.</p>
        <p className="notice">
          The Live tab's server (remoted) isn't installed on this VRX. To use this tab, Patch with <b>Live tab and remote terminal</b> ticked, then
          power-cycle.{hasRtsp && videoMode ? <> RTSP for VLC is installed: <code>{rtsp}</code></> : null}
        </p>
      </div>
    );
  if (!access)
    return (
      <div className="stack">
        <p className="muted">Live video and a terminal, over the VRX's USB network.</p>
        <p className="notice">
          {files
            ? "The Live tab's server (remoted) is installed but hasn't started yet, or failed to start (see its log in the Status tab). Refresh the status in a moment."
            : "The mod on this VRX has no network server. Patch it with this version of the app, then power-cycle."}
        </p>
      </div>
    );

  return (
    <div className="stack">
      <p className="muted">
        Live video and a terminal, over the VRX's USB network (<code>{VRX_IP}</code>). Needs the{" "}
        <button className="link" onClick={onHowNetwork}>
          network driver
        </button>{" "}
        on the PC, once.
      </p>

      {reach === "checking" && <p className="muted small">Checking the USB network…</p>}
      {reach === "unreachable" && (
        <div className="notice">
          <p>
            <b>The PC can't reach the VRX over its USB network.</b> Install the network driver once. If the browser asks to allow access to
            devices on your local network, allow it.
          </p>
          <div className="row">
            <button onClick={check}>Check again</button>
            <button className="link" onClick={onHowNetwork}>
              USB network setup → How it works
            </button>
          </div>
        </div>
      )}
      {reach === "refused" && (
        <div className="notice">
          <p>
            <b>The VRX has restarted since its status was read</b>, so the access key changed.
          </p>
          <button onClick={onRefresh} disabled={!canRefresh}>
            Read the status again
          </button>
        </div>
      )}

      {reach === "ok" && (
        <>
          <section className="live-card">
            <div className="row">
              <h3>Video</h3>
              <button className={videoOn ? "" : "primary"} onClick={() => setVideoOn((v) => !v)} disabled={!webCodecsSupported() || !videoMode}>
                {videoOn ? "Stop" : "Start video"}
              </button>
              {videoOn && stats && (
                <span className="muted small">
                  {STATE_TEXT[stats.state]}
                  {stats.state === "playing" && ` · ${stats.width}×${stats.height} · ${stats.fps} fps`}
                  {stats.drops > 0 && ` · ${stats.drops} resync${stats.drops === 1 ? "" : "s"}`}
                </span>
              )}
            </div>
            {!webCodecsSupported() && <p className="notice">This browser can't decode video (WebCodecs). Use a current Chrome or Edge.</p>}
            {run && !run.video && (
              <p className="notice">
                No video on the VRX this boot: {run.videoWhy}. {run.videoWhy?.includes("safeguard") ? "Re-enable it in the Status tab, then power-cycle." : "Patch with Video capture to add it."}
              </p>
            )}
            {videoOn && stats?.message && <p className="small bad">{stats.message}</p>}
            <canvas ref={canvas} className="video" hidden={!videoOn} />
            <p className="small muted">
              The goggle picture without the OSD, about 30 fps, with almost no delay. The DVR keeps recording.
            </p>
            {videoMode && hasRtsp && (
              <p className="small">
                In VLC: <code>{rtsp}</code>{" "}
                <button
                  className="link"
                  onClick={async () => {
                    await navigator.clipboard?.writeText(rtsp);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? "copied" : "copy"}
                </button>
                <span className="muted"> · for less delay, set VLC's network caching to about 150 ms</span>
              </p>
            )}
          </section>

          <section className="live-card">
            <div className="row">
              <h3>Terminal</h3>
              <button
                className={termOn ? "" : "primary"}
                onClick={() => {
                  setTermNote(null);
                  setTermOn((v) => !v);
                }}
              >
                {termOn ? "Close" : "Open terminal"}
              </button>
              {termNote && <span className="muted small">{termNote}</span>}
            </div>
            {termOn && <TerminalView url={wsUrl(access, "/api/term")} onClosed={termClosed} />}
            <p className="small muted">
              A root shell on the VRX, for development and debugging. Commands run as root: be careful.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
