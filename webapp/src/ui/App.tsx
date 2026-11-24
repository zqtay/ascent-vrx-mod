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
import { RunView, type RunState } from "./RunView";
import { LogView, type LogLine } from "./LogView";
import { Guide } from "./Guide";

type Tab = "patch" | "restore" | "mode";
const SETTLE_SECONDS = 60;

export default function App() {
  const [transport, setTransport] = useState<WebSerialTransport | null>(null);
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [firmware, setFirmware] = useState<LoadedFirmware | null>(null);
  const [fwError, setFwError] = useState<string | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("patch");
  const [run, setRun] = useState<RunState | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const clientRef = useRef<OtraClient | null>(null);

  const addLog = useCallback((text: string, level: LogLine["level"] = "info") => {
    setLog((l) => [...l, { t: new Date(), text, level }]);
  }, []);

  const busy = run?.phase === "writing";
  const versionOk = info?.version === SUPPORTED_VERSION;

  const disconnect = useCallback(async () => {
    await transport?.close();
    clientRef.current = null;
    setTransport(null);
    setInfo(null);
  }, [transport]);

  const connect = async () => {
    try {
      const t = await WebSerialTransport.request();
      t.onDisconnect = () => {
        addLog("Serial port disconnected (VRX unplugged or rebooted).", "warn");
        clientRef.current = null;
        setTransport(null);
        setInfo(null);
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
      setTransport(t);
      setInfo(i);
      addLog(`Connected: ${i.words.join(" | ")}`);
      if (i.version !== SUPPORTED_VERSION) addLog(`This VRX runs firmware ${i.version ?? "?"}; only ${SUPPORTED_VERSION} is supported. Writing is disabled.`, "error");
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

  const canWrite = !!transport && versionOk && !busy && run?.phase !== "settling";

  return (
    <div className="page">
      <header className="masthead">
        <h1>Ascent VRX USB Mod</h1>
        <p className="lede">Live FPV video over USB for the Caddx Ascent VRX (not the Ascent Pro), firmware {SUPPORTED_VERSION}.</p>
      </header>

      {!webSerialSupported() && (
        <div className="banner error">
          This browser can't access serial ports. Open this page in <b>Chrome</b> or <b>Edge</b> on a computer.
        </div>
      )}

      <div className="setup">
        <ConnectCard transport={transport} info={info} versionOk={versionOk} busy={busy} onConnect={connect} onDisconnect={disconnect} />
        <FirmwareCard notNeeded={tab === "mode"} firmware={firmware}error={fwError} loading={fwLoading} busy={busy} onPick={pickFirmware} />
      </div>

      <nav className="tabs" role="tablist">
        {(
          [
            ["patch", "Patch"],
            ["restore", "Restore"],
            ["mode", "USB mode"],
          ] as [Tab, string][]
        ).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)} disabled={busy}>
            {label}
          </button>
        ))}
      </nav>

      <main className="panel">
        {tab === "patch" && <PatchPanel firmware={firmware} canWrite={canWrite} onRun={execute} />}
        {tab === "restore" && <RestorePanel firmware={firmware} canWrite={canWrite} onRun={execute} />}
        {tab === "mode" && <UsbModePanel canWrite={canWrite} onRun={execute} />}
      </main>

      {run && <RunView run={run} onClose={() => setRun(null)} />}

      <Guide />

      <LogView lines={log} onClear={() => setLog([])} />

      <footer className="foot">
        Runs offline. Writes only to <code>/usrdata/fpv</code> and the SD card; never flashes firmware.
      </footer>
    </div>
  );
}
