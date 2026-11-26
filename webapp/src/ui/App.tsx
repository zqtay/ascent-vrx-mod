import { useCallback, useEffect, useRef, useState } from "react";
import { OtraClient, type DeviceInfo } from "../core/otra";
import { WebSerialTransport, webSerialSupported } from "../core/webserial";
import { loadFirmware, type LoadedFirmware } from "../core/stock";
import { SUPPORTED_VERSION, type WriteStep } from "../core/recipes";
import { ConnectCard } from "./ConnectCard";
import { FirmwareCard } from "./FirmwareCard";
import { PatchPanel } from "./PatchPanel";
import { RestorePanel } from "./RestorePanel";
import { UsbModePanel } from "./UsbModePanel";
import { FanPanel } from "./FanPanel";
import { RunView, type RunState } from "./RunView";
import { LogView, type LogLine } from "./LogView";
import { Guide, type GuideTab } from "./Guide";
import { StatusPanel, type StatusdState } from "./StatusPanel";
import { LivePanel } from "./LivePanel";
import { NoStatusdError, queryStatusd, type StatusdCommand } from "../core/statusd";

type Tab = "patch" | "restore" | "mode" | "fan" | "status" | "live";
const NO_STATUSD: StatusdState = { reply: null, error: null, noStatusd: false, loading: false };
const SETTLE_SECONDS = 60;

export default function App() {
  const [transport, setTransport] = useState<WebSerialTransport | null>(null);
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [firmware, setFirmware] = useState<LoadedFirmware | null>(null);
  const [fwError, setFwError] = useState<string | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("patch");
  const [view, setView] = useState<"app" | "guide">("app");
  const [guideTab, setGuideTab] = useState<GuideTab>("connection");
  const showView = (v: "app" | "guide") => {
    setView(v);
    window.scrollTo(0, 0);
  };
  /** section of the guide to scroll to when it opens (null: the top) */
  const [guideFocus, setGuideFocus] = useState<string | null>(null);
  const howConnect = () => {
    setGuideTab("connection");
    setGuideFocus(null);
    showView("guide");
  };
  const howNetwork = () => {
    setGuideTab("connection");
    setGuideFocus("usb-network");
    showView("guide");
  };
  const howPatch = () => {
    setGuideTab("patch");
    setGuideFocus(null);
    showView("guide");
  };
  const [run, setRun] = useState<RunState | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const [statusd, setStatusd] = useState<StatusdState>(NO_STATUSD);
  const clientRef = useRef<OtraClient | null>(null);
  const transportRef = useRef<WebSerialTransport | null>(null);

  const addLog = useCallback((text: string, level: LogLine["level"] = "info") => {
    setLog((l) => [...l, { t: new Date(), text, level }]);
  }, []);

  const busy = run?.phase === "writing";
  const versionOk = info?.version === SUPPORTED_VERSION;

  const disconnect = useCallback(async () => {
    await transport?.close();
    clientRef.current = null;
    transportRef.current = null;
    setTransport(null);
    setInfo(null);
    setStatusd(NO_STATUSD);
  }, [transport]);

  /** Asks the mod's statusd on the VRX for its status (and logs, for "dump"). */
  const query = useCallback(
    async (cmd: StatusdCommand) => {
      const c = clientRef.current;
      const t = transportRef.current;
      if (!c || !t) return;
      setStatusd((a) => ({ ...a, loading: true, error: null }));
      try {
        const reply = await queryStatusd(c, t, cmd);
        setStatusd({ reply, error: null, noStatusd: false, loading: false });
        const s = reply.status;
        addLog(`Status: mod installed, boot ${s.boot ?? "?"}, USB mode ${s.usb_mode ?? "?"}${s.usb_mode_run !== s.usb_mode ? ` (running as ${s.usb_mode_run})` : ""}.`);
        if (reply.tapFault?.state === "disabled")
          addLog("The video app crashed while the frame tap was loaded; the frame-tap safeguard has turned video output off. See the Status tab.", "warn");
        if (reply.fault?.state === "disabled") addLog("The webcam crash safeguard has disabled the webcam. See the Status tab.", "warn");
      } catch (e) {
        const noStatusd = e instanceof NoStatusdError;
        setStatusd({ reply: null, error: (e as Error).message, noStatusd, loading: false });
        addLog(`Status: ${(e as Error).message}`, noStatusd ? "info" : "error");
      }
    },
    [addLog],
  );

  const connect = async () => {
    try {
      const t = await WebSerialTransport.request();
      t.onDisconnect = () => {
        addLog("Serial port disconnected (VRX unplugged or rebooted).", "warn");
        clientRef.current = null;
        transportRef.current = null;
        setTransport(null);
        setInfo(null);
        setStatusd(NO_STATUSD);
      };
      const c = new OtraClient(t, (m) => addLog(m));
      let i: DeviceInfo;
      try {
        i = await c.info();
      } catch (e) {
        await t.close();
        throw new Error(`No reply from the VRX updater on this port (${(e as Error).message}). Pick the VRX's serial port, and make sure the VRX has finished booting.`);
      }
      clientRef.current = c;
      transportRef.current = t;
      setTransport(t);
      setInfo(i);
      setStatusd(NO_STATUSD);
      addLog(`Connected: ${i.words.join(" | ")}`);
      if (i.version !== SUPPORTED_VERSION) addLog(`This VRX runs firmware ${i.version ?? "?"}; only ${SUPPORTED_VERSION} is supported. Writing is disabled.`, "error");
      else await query("status"); // shows a webcam crash right away
    } catch (e) {
      if ((e as Error).name === "NotFoundError") return; // picker cancelled
      addLog((e as Error).message, "error");
    }
  };

  const pickFirmware = async (file: File) => {
    setFwLoading(true);
    setFwError(null);
    setFirmware(null);
    try {
      const fw = await loadFirmware(file.name, new Uint8Array(await file.arrayBuffer()));
      setFirmware(fw);
      addLog(`Firmware image ${file.name}: version ${fw.version}, stock scripts verified.`);
    } catch (e) {
      setFwError((e as Error).message);
      addLog(`Firmware image ${file.name}: ${(e as Error).message}`, "error");
    } finally {
      setFwLoading(false);
    }
  };

  const execute = async (title: string, steps: WriteStep[], doneNote: string) => {
    const c = clientRef.current;
    if (!c || !versionOk) return;
    const total = steps.reduce((n, s) => n + s.data.length, 0);
    let base = 0;
    setRun({ title, steps, current: 0, bytes: 0, total, phase: "writing", note: doneNote });
    addLog(`${title}: writing ${steps.length} file(s), ${total} bytes`);
    try {
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        setRun((r) => r && { ...r, current: i });
        await c.putFile(s.path, s.data, (done) => setRun((r) => r && { ...r, bytes: base + done }));
        base += s.data.length;
      }
      setRun((r) => r && { ...r, current: steps.length, bytes: total, phase: "settling", settleLeft: SETTLE_SECONDS });
      addLog(`${title}: all files written and confirmed. Wait ${SETTLE_SECONDS} s, then power-cycle the VRX.`);
      if (statusd.reply) await query("status"); // e.g. shows the safeguard flag as cleared
    } catch (e) {
      setRun((r) => r && { ...r, phase: "failed", error: (e as Error).message });
      addLog(`${title} failed: ${(e as Error).message}`, "error");
    }
  };

  // countdown until the written data has certainly reached the flash
  useEffect(() => {
    if (run?.phase !== "settling") return;
    const id = setInterval(() => {
      setRun((r) => {
        if (!r || r.phase !== "settling") return r;
        const left = (r.settleLeft ?? 0) - 1;
        return left <= 0 ? { ...r, phase: "done", settleLeft: 0 } : { ...r, settleLeft: left };
      });
    }, 1000);
    return () => clearInterval(id);
  }, [run?.phase]);

  // warn before closing the tab while writing
  useEffect(() => {
    if (!busy) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [busy]);

  // one conversation with the VRX at a time: no upload while a status read runs, and the reverse
  const canWrite = !!transport && versionOk && !busy && !statusd.loading && run?.phase !== "settling";
  const canQuery = !!transport && versionOk && !busy && !statusd.loading;
  const webcamFault = statusd.reply?.fault?.state === "disabled";
  const tapFault = statusd.reply?.tapFault?.state === "disabled";
  // why writing is disabled, shown next to the action button (nothing while an upload runs)
  const blocked = !transport ? "Connect the VRX first." : !versionOk ? `Needs a VRX with firmware ${SUPPORTED_VERSION}.` : null;

  return (
    <div className="page">
      <header className="masthead">
        <button className="guide-btn" aria-pressed={view === "guide"} onClick={() => showView(view === "guide" ? "app" : "guide")}>
          {view === "guide" ? "← Back to the app" : "How it works"}
        </button>
        <h1>Ascent VRX USB Mod</h1>
        <p className="lede">Live FPV video over USB for the Caddx Ascent VRX (not the Ascent Pro), firmware {SUPPORTED_VERSION}.</p>
      </header>

      {!webSerialSupported() && (
        <div className="banner error">
          This browser can't access serial ports. Open this page in <b>Chrome</b> or <b>Edge</b> on a computer.
        </div>
      )}

      {view === "guide" && <Guide tab={guideTab} onTab={setGuideTab} onBack={() => showView("app")} focus={guideFocus} />}

      {/* hidden, not unmounted, while the guide shows: keeps the connection, options and a running upload */}
      <div className="layout" hidden={view !== "app"}>
        <div className="main-col">
          <div className="setup">
            <ConnectCard transport={transport} info={info} versionOk={versionOk} busy={busy} onConnect={connect} onDisconnect={disconnect} onHelp={howConnect} />
            <FirmwareCard notNeeded={tab === "mode" || tab === "fan" || tab === "status" || tab === "live"} firmware={firmware} error={fwError} loading={fwLoading} busy={busy} onPick={pickFirmware} />
          </div>

          {tapFault && tab !== "status" && (
            <div className="notice row">
              <span>
                <b>Video output off after a crash of the video app.</b> The VRX now starts it without the frame tap, as stock.
              </span>
              <button className="link" onClick={() => setTab("status")} disabled={busy}>
                Details → Status
              </button>
            </div>
          )}
          {webcamFault && tab !== "status" && (
            <div className="notice row">
              <span>
                <b>Webcam disabled after a crash.</b> The VRX skips it at power-on so USB stays reachable.
              </span>
              <button className="link" onClick={() => setTab("status")} disabled={busy}>
                Details → Status
              </button>
            </div>
          )}

          <nav className="tabs" role="tablist">
            {(
              [
                ["patch", "Patch"],
                ["restore", "Restore"],
                ["mode", "USB mode"],
                ["fan", "Fan"],
                ["status", "Status"],
                ["live", "Live"],
              ] as [Tab, string][]
            ).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)} disabled={busy}>
                {label}
                {id === "status" && (webcamFault || tapFault) && <span className="tab-dot" aria-label="safeguard active" />}
              </button>
            ))}
          </nav>

          <main className="panel">
            {tab === "patch" && <PatchPanel firmware={firmware} status={statusd.reply?.status} canWrite={canWrite} blocked={blocked} onRun={execute} onHow={howPatch} />}
            {tab === "restore" && <RestorePanel firmware={firmware} canWrite={canWrite} blocked={blocked} onRun={execute} onHow={howPatch} />}
            {tab === "mode" && <UsbModePanel current={statusd.reply?.status} canWrite={canWrite} blocked={blocked} onRun={execute} onHow={howPatch} />}
            {tab === "fan" && (
              <FanPanel
                current={statusd.reply?.status}
                installed={statusd.reply ? (f => (f === undefined ? undefined : f === null ? null : f.text))(statusd.reply.files.get("fan_curve.txt")) : undefined}
                canWrite={canWrite}
                blocked={blocked}
                onRun={execute}
                onHow={howPatch}
              />
            )}
            {tab === "status" && (
              <StatusPanel
                statusd={statusd}
                connected={!!transport}
                canQuery={canQuery}
                canWrite={canWrite}
                blocked={blocked}
                onQuery={query}
                onRun={execute}
                onHow={howPatch}
              />
            )}
            {tab === "live" && (
              <LivePanel status={statusd.reply?.status} connected={!!transport} onRefresh={() => query("status")} canRefresh={canQuery} onHowNetwork={howNetwork} />
            )}
          </main>
        </div>

        <aside className="side-col">
          <RunView run={run} onClose={() => setRun(null)} />
          <LogView lines={log} onClear={() => setLog([])} />
        </aside>
      </div>

      <footer className="foot">
        <p>
          Runs offline. Writes only to <code>/usrdata/fpv</code> in the VRX's internal flash, and never flashes firmware.
        </p>
        <p className="disclaimer">
          <b>Disclaimer:</b> unofficial project, not affiliated with or endorsed by Caddx or Artosyn. Modifying your VRX may void its warranty and could
          leave it unable to boot or show video. Use it entirely at your own risk. This software is provided “as is”, without warranty of any kind, and
          its authors are not responsible or liable for any damage to your equipment, loss of data, or any other loss arising from its use.
        </p>
      </footer>
    </div>
  );
}
