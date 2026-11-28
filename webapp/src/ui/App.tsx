import { useCallback, useEffect, useRef, useState } from "react";
import { OtraClient, type DeviceInfo } from "../core/otra";
import { connectVia, requestTransport, type SerialTransport } from "../core/connect";
import { loadFirmware, type LoadedFirmware } from "../core/stock";
import { SUPPORTED_VERSION, type WriteStep } from "../core/recipes";
import { ConnectCard } from "./ConnectCard";
import { FirmwareCard } from "./FirmwareCard";
import { PatchPanel } from "./PatchPanel";
import { RestorePanel } from "./RestorePanel";
import { FanPanel } from "./FanPanel";
import { RunView, type RunState } from "./RunView";
import { LogView, type LogLine } from "./LogView";
import { Guide, GUIDE_ANCHORS, type GuideTab } from "./Guide";
import { StatusPanel, type StatusdState } from "./StatusPanel";
import { LogsPanel } from "./LogsPanel";
import { RemotePanel } from "./RemotePanel";
import { APP_ICON, Ico, Notice, PAGE_ICONS, TAB_ICONS } from "./icons";
import { mergeReply, NoStatusdError, queryStatusd, type StatusdCommand, type StatusdReply } from "../core/statusd";
import { fetchStatus, httpsPage, INSECURE_CONTENT_HINT, netAccess, TokenRefusedError } from "../core/net";
import { COMPONENTS, componentState, installedFiles, runningNow } from "../core/components";

/** Two views: using a patched VRX (Status, Fan, Video, Terminal), and installing or removing the mod (Patch, Restore). */
type Mode = "use" | "install";
type Tab = "patch" | "restore" | "fan" | "status" | "video" | "terminal" | "logs";
const MODE_TABS: Record<Mode, [Tab, string][]> = {
  use: [
    ["status", "Status"],
    ["fan", "Fan"],
    ["video", "Video"],
    ["terminal", "Terminal"],
    ["logs", "Logs"],
  ],
  install: [
    ["patch", "Patch"],
    ["restore", "Restore"],
  ],
};
// in the order they're used: install the mod, then use it
const MODES: [Mode, string, string][] = [
  ["install", "Install", "Patch · Restore"],
  ["use", "Use", "Status · Fan · Video · Terminal · Logs"],
];
const NO_STATUSD: StatusdState = { reply: null, error: null, noStatusd: false, loading: false };
const SETTLE_SECONDS = 60;
/** Status tab: one status read over the USB network per second; it stops after this many failures in a row */
const LIVE_INTERVAL_MS = 1000;
const LIVE_MAX_FAILS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function App() {
  const [transport, setTransport] = useState<SerialTransport | null>(null);
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [firmware, setFirmware] = useState<LoadedFirmware | null>(null);
  const [fwError, setFwError] = useState<string | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  // before Connect: Install, where a new VRX starts; after Connect the app picks the view (see connect)
  const [mode, setMode] = useState<Mode>("install");
  /** the tab shown in each view: each view remembers its own */
  const [tabs, setTabs] = useState<Record<Mode, Tab>>({ use: "status", install: "patch" });
  const tab = tabs[mode];
  const setTab = (t: Tab) => setTabs((x) => ({ ...x, [mode]: t }));
  const openTab = (m: Mode, t: Tab) => {
    setMode(m);
    setTabs((x) => ({ ...x, [m]: t }));
  };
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
    setGuideFocus(GUIDE_ANCHORS.usbNetwork);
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
  const transportRef = useRef<SerialTransport | null>(null);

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
    async (cmd: StatusdCommand): Promise<StatusdReply | null> => {
      const c = clientRef.current;
      const t = transportRef.current;
      if (!c || !t) return null;
      setStatusd((a) => ({ ...a, loading: true, error: null }));
      try {
        const reply = await queryStatusd(c, t, cmd);
        // a status-only read keeps the logs of the last read (the Logs tab); a dump replaces them
        setStatusd((x) => ({ reply: x.reply ? mergeReply(x.reply, reply) : reply, error: null, noStatusd: false, loading: false }));
        const s = reply.status;
        const run = runningNow(s);
        addLog(`Status: mod installed, boot ${s.boot ?? "?"}, video ${run.video ? "on" : "off"}, webcam ${run.webcam ? "on" : "off"}.`);
        if (reply.tapFault?.state === "disabled")
          addLog("The video app crashed while the frame tap was loaded; the frame-tap safeguard has turned video output off. See the Status tab.", "warn");
        if (reply.fault?.state === "disabled") addLog("The webcam crash safeguard has disabled the webcam. See the Status tab.", "warn");
        return reply;
      } catch (e) {
        const noStatusd = e instanceof NoStatusdError;
        setStatusd({ reply: null, error: (e as Error).message, noStatusd, loading: false });
        addLog(`Status: ${(e as Error).message}`, noStatusd ? "info" : "error");
        return null;
      }
    },
    [addLog],
  );

  const connect = async () => {
    try {
      const t = await requestTransport();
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
      addLog(`Connected${t.via === "WebUSB" ? " over WebUSB" : ""}: ${i.words.join(" | ")}`);
      if (i.version !== SUPPORTED_VERSION) {
        addLog(`This VRX runs firmware ${i.version ?? "?"}; only ${SUPPORTED_VERSION} is supported. Writing is disabled.`, "error");
        setMode("install");
      } else {
        // a patched VRX opens on Status (which also shows a crash right away), a stock one on Patch
        const r = await query("status");
        if (r) openTab("use", "status");
        else openTab("install", "patch");
      }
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
        // the total now, not inside the state update: React runs that later, possibly after base has
        // moved on to the next file, which made the bar jump ahead by a whole file and back
        const start = base;
        await c.putFile(s.path, s.data, (done) => {
          const bytes = start + done;
          setRun((r) => r && { ...r, bytes });
        });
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

  // Status tab: the status once a second over the USB network (remoted's /api/status), never over
  // serial (each serial read is an upload, which costs the updater a file handle until power-off).
  // Only while the tab shows and nothing else talks to the VRX; the logs stay as last read.
  const [liveOn, setLiveOn] = useState(true);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const h = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", h);
    return () => document.removeEventListener("visibilitychange", h);
  }, []);
  const access = netAccess(statusd.reply?.status);
  const accessKey = access ? `${access.base} ${access.token}` : "";
  useEffect(() => setLiveError(null), [accessKey]); // a new key (status read again over serial): try again
  const liveRunning = mode === "use" && tab === "status" && view === "app" && pageVisible && liveOn && !liveError && !!access && !!transport && !busy && !statusd.loading;
  useEffect(() => {
    if (!liveRunning || !access) return;
    const ctl = new AbortController();
    (async () => {
      let fails = 0;
      while (!ctl.signal.aborted) {
        const t0 = Date.now();
        try {
          const r = await fetchStatus(access, ctl.signal);
          if (ctl.signal.aborted) return;
          fails = 0;
          setStatusd((s) => (s.reply ? { ...s, reply: mergeReply(s.reply, r) } : s));
        } catch (e) {
          if (ctl.signal.aborted) return;
          if (e instanceof TokenRefusedError) {
            setLiveError(`${e.message} Read the status again to continue.`);
            return;
          }
          if (++fails >= LIVE_MAX_FAILS) {
            setLiveError(`No answer over the USB network, so the status isn't updated every second.${httpsPage() ? ` ${INSECURE_CONTENT_HINT}` : ""}`);
            return;
          }
        }
        await sleep(Math.max(0, LIVE_INTERVAL_MS - (Date.now() - t0)));
      }
    })();
    return () => ctl.abort();
  }, [liveRunning, accessKey]); // not access: it's rebuilt every render; accessKey stands for it
  const files = installedFiles(statusd.reply?.status ?? {});
  const live = {
    running: liveRunning,
    on: liveOn,
    error: liveError,
    unavailable: !statusd.reply
      ? null
      : files && !files.has("remoted")
        ? "Updating every second needs the server for the Video and Terminal tabs (remoted), which isn't installed. Refresh reads the status over serial."
        : !access
          ? "Updating every second needs remoted, which hasn't started yet."
          : null,
  };
  const setLive = (on: boolean) => {
    setLiveError(null);
    setLiveOn(on);
  };
  const webcamFault = statusd.reply?.fault?.state === "disabled";
  const tapFault = statusd.reply?.tapFault?.state === "disabled";
  const onStatus = mode === "use" && tab === "status";
  // the VRX runs another version of an installed part than this app has: Install -> Patch updates it
  const outdated = !!files && COMPONENTS.some((c) => ["different", "partial"].includes(componentState(c.id, files)));
  // why writing is disabled, shown next to the action button (nothing while an upload runs)
  const blocked = !transport ? "Connect the VRX first." : !versionOk ? `Needs a VRX with firmware ${SUPPORTED_VERSION}.` : null;

  return (
    <div className="page">
      <header className="masthead">
        <div className="masthead-top">
          <h1>
            <Ico icon={APP_ICON} size={28} className="app-icon" />
            Ascent VRX Mod
          </h1>
          {/* the app's pages; the tabs inside a page are a level below */}
          <nav className="site-nav" aria-label="Pages">
            {MODES.map(([m, label, sub]) => {
              const here = view === "app" && mode === m;
              return (
                <button
                  key={m}
                  className={here ? "nav-item active" : "nav-item"}
                  aria-current={here ? "page" : undefined}
                  title={sub}
                  onClick={() => {
                    setMode(m);
                    showView("app");
                  }}
                  disabled={busy && mode !== m}
                >
                  <Ico icon={PAGE_ICONS[m]} />
                  {label}
                  {m === "use" && (webcamFault || tapFault) && <span className="tab-dot" aria-label="safeguard active" />}
                </button>
              );
            })}
            <button
              className={view === "guide" ? "nav-item active" : "nav-item"}
              aria-current={view === "guide" ? "page" : undefined}
              onClick={() => showView("guide")}
            >
              <Ico icon={PAGE_ICONS.guide} />
              How it works
            </button>
          </nav>
        </div>
        <p className="lede">
          Video over USB, fan control and live status for the Caddx Ascent VRX (not the Ascent Pro), firmware {SUPPORTED_VERSION}. Nothing is flashed;
          Restore removes it.
        </p>
      </header>

      {!connectVia() && (
        <Notice kind="error">
          This browser can't access the VRX's USB serial port. Open this page in <b>Chrome</b> or <b>Edge</b> on a computer, or in <b>Chrome</b> on Android.
        </Notice>
      )}

      {view === "guide" && <Guide tab={guideTab} onTab={setGuideTab} onBack={() => showView("app")} focus={guideFocus} />}

      {/* hidden, not unmounted, while the guide shows: keeps the connection, options and a running upload */}
      <div className="layout" hidden={view !== "app"}>
        <div className="main-col">
          <div className={mode === "install" ? "setup" : "setup single"}>
            <ConnectCard transport={transport} info={info} versionOk={versionOk} busy={busy} onConnect={connect} onDisconnect={disconnect} onHelp={howConnect} />
            {mode === "install" && <FirmwareCard firmware={firmware} error={fwError} loading={fwLoading} busy={busy} onPick={pickFirmware} />}
          </div>

          {mode === "use" && outdated && (
            <Notice kind="warn" between>
              <span>
                <b>This app has another version of the mod than the VRX.</b> Patching updates it; your settings stay.
              </span>
              <button className="link" onClick={() => openTab("install", "patch")} disabled={busy}>
                Update → Install
              </button>
            </Notice>
          )}

          {tapFault && !onStatus && (
            <Notice kind="safeguard" between>
              <span>
                <b>Video output off after a crash of the video app.</b> The VRX now starts it without the frame tap, as stock.
              </span>
              <button className="link" onClick={() => openTab("use", "status")} disabled={busy}>
                Details → Status
              </button>
            </Notice>
          )}
          {webcamFault && !onStatus && (
            <Notice kind="safeguard" between>
              <span>
                <b>Webcam disabled after a crash.</b> The VRX skips it at power-on so USB stays reachable.
              </span>
              <button className="link" onClick={() => openTab("use", "status")} disabled={busy}>
                Details → Status
              </button>
            </Notice>
          )}

          <nav className="tabs" role="tablist">
            {MODE_TABS[mode].map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)} disabled={busy}>
                <Ico icon={TAB_ICONS[id]} />
                {label}
                {id === "status" && (webcamFault || tapFault) && <span className="tab-dot" aria-label="safeguard active" />}
              </button>
            ))}
          </nav>

          <main className="panel">
            {tab === "patch" && <PatchPanel firmware={firmware} status={statusd.reply?.status} canWrite={canWrite} blocked={blocked} onRun={execute} onHow={howPatch} />}
            {tab === "restore" && <RestorePanel firmware={firmware} canWrite={canWrite} blocked={blocked} onRun={execute} onHow={howPatch} />}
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
                live={live}
                onLive={setLive}
                onHowNetwork={howNetwork}
              />
            )}
            {tab === "video" && (
              <RemotePanel part="video" status={statusd.reply?.status} connected={!!transport} onRefresh={() => query("status")} canRefresh={canQuery} onHowNetwork={howNetwork} />
            )}
            {tab === "logs" && (
              <LogsPanel statusd={statusd} connected={!!transport} canQuery={canQuery} blocked={blocked} onQuery={query} onHow={howPatch} />
            )}
            {/* kept mounted while hidden: an open shell survives a look at another tab */}
            <div hidden={!(mode === "use" && tab === "terminal")}>
              <RemotePanel part="terminal" status={statusd.reply?.status} connected={!!transport} onRefresh={() => query("status")} canRefresh={canQuery} onHowNetwork={howNetwork} />
            </div>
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
