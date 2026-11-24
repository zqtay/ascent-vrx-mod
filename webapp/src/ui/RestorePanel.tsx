import { useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { RESTORE_BOOT_ACTIONS, restorePlan, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";

interface Props {
  firmware: LoadedFirmware | null;
  canWrite: boolean;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
}

export function RestorePanel({ firmware, canWrite, onRun }: Props) {
  const [ack, setAck] = useState(false);
  const plan = useMemo(() => (firmware ? restorePlan(firmware.stock) : null), [firmware]);

  return (
    <div className="stack">
      <p className="muted">Puts the stock boot scripts back. All mod files, including telnet, are removed at the next power-on.</p>
      {plan ? (
        <>
          <PlanList steps={plan} boot={RESTORE_BOOT_ACTIONS} />
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I understand this removes the mod.</span>
          </label>
          <div>
            <button className="primary" disabled={!canWrite || !ack} onClick={() => onRun("Restore", plan, "Power-cycle the VRX once to finish.")}>
              Restore VRX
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
