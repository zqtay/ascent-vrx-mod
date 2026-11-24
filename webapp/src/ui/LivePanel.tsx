import { useCallback, useEffect, useRef, useState } from "react";
import { checkNet, netAccess, rtspUrl, wsUrl, type Reach } from "../core/net";
import { LiveVideo, webCodecsSupported, type VideoStats } from "../core/video";
import { VRX_IP } from "../core/recipes";
import { TerminalView } from "./TerminalView";

interface Props {
  /** status read from the VRX's agent over serial (has the network access token) */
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
  const videoMode = status?.usb_mode_run === "both" || status?.usb_mode_run === "rtsp";
  const rtsp = rtspUrl(status);

  if (!connected || !status)
    return (
      <div className="stack">
        <p className="muted">Live video and a terminal, over the VRX's USB network.</p>
        <p className="notice">Connect the VRX first. The app reads the network access key from the mod over the serial port.</p>
      </div>
    );
  if (!access)
    return (
      <div className="stack">
        <p className="muted">Live video and a terminal, over the VRX's USB network.</p>
        <p className="notice">The mod on this VRX has no network server. Patch it with this version of the app, then power-cycle.</p>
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
            <b>The PC can't reach the VRX over its USB network.</b> Windows needs the network driver for the VRX once; the mod's DHCP server then
            gives the PC an address. If Chrome or Edge asks to allow access to devices on your local network, allow it.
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
            {!videoMode && (
              <p className="notice">
                The USB mode is <b>Off</b>, so the VRX encodes no video. Choose a mode with video in the USB mode tab, then power-cycle.
              </p>
            )}
            {videoOn && stats?.message && <p className="small bad">{stats.message}</p>}
            <canvas ref={canvas} className="video" hidden={!videoOn} />
            <p className="small muted">
              The goggle picture without the OSD, 1280×720 at about 30 fps, decoded as it arrives (no player buffer). The DVR keeps recording.
            </p>
            {videoMode && (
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
              A root shell on the VRX, for development and debugging. It replaces telnet and needs the access key, so other programs and web pages
              can't open it. Careful: commands run as root.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
