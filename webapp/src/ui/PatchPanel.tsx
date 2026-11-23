import { useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { patchPlan, USB_MODES, type UsbMode, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";

interface Props {
  firmware: LoadedFirmware | null;
  canWrite: boolean;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
}

export function PatchPanel({ firmware, canWrite, onRun }: Props) {
  const [telnet, setTelnet] = useState(false);
  const [mode, setMode] = useState<UsbMode | "">("");
  const [ack, setAck] = useState(false);

  const plan = useMemo(() => (firmware ? patchPlan(firmware.stock, { telnet, usbMode: mode || null }) : null), [firmware, telnet, mode]);

  return (
    <div className="stack">
      <p className="muted">Adds a USB webcam, an RTSP stream and a DHCP server. Re-patching updates an existing install.</p>

      <div className="options">
        <label className="select">
          <b>USB mode</b>
          <select value={mode} onChange={(e) => setMode(e.target.value as UsbMode | "")}>
            <option value="">Keep current (default: Webcam + RTSP)</option>
            {USB_MODES.map((m) => (
              <option key={m.mode} value={m.mode}>
                {m.title}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={telnet} onChange={(e) => setTelnet(e.target.checked)} />
          <span>
            Telnet root shell <span className="muted">(port 23, no password)</span>
          </span>
        </label>
      </div>

      {plan ? (
        <>
          <PlanList steps={plan} />
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I understand this modifies the VRX's boot scripts. Restore undoes it.</span>
          </label>
          <div>
            <button className="primary" disabled={!canWrite || !ack} onClick={() => onRun("Patch", plan, "Power-cycle the VRX to apply. See “How it works” below to watch the video.")}>
              Patch VRX
            </button>
            {!canWrite && <span className="muted small hint">Connect the VRX first.</span>}
          </div>
        </>
      ) : (
        <p className="notice">Load the firmware image first.</p>
      )}
    </div>
  );
}
