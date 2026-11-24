import { useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { patchPlan, RUNTIME_FILES, type UsbMode, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";
import { ModeCards } from "./ModeCards";

interface Props {
  firmware: LoadedFirmware | null;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function PatchPanel({ firmware, canWrite, blocked, onRun, onHow }: Props) {
  const [mode, setMode] = useState<UsbMode | "">("");
  const [ack, setAck] = useState(false);

  const plan = useMemo(() => (firmware ? patchPlan(firmware.stock, { usbMode: mode || null }) : null), [firmware, mode]);

  return (
    <div className="stack">
      <p className="muted">Installs the mod: USB webcam, network video (VLC and the Live tab), a terminal and DHCP. Re-patching updates it.</p>

      <div className="options">
        <div className="select">
          <b>USB mode</b>
          <ModeCards name="patch-usbmode" value={mode} onChange={setMode} withKeep />
        </div>
      </div>

      {plan ? (
        <>
          <PlanList steps={plan} later={RUNTIME_FILES} onHow={onHow} />
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I understand this modifies the VRX's boot script (Restore undoes it), and I do this at my own risk.</span>
          </label>
          <div>
            <button className="primary" disabled={!canWrite || !ack} onClick={() => onRun("Patch", plan, "Power-cycle the VRX to apply.")}>
              Patch VRX
            </button>
            {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
          </div>
        </>
      ) : (
        <p className="notice">Load the firmware image first.</p>
      )}
    </div>
  );
}
