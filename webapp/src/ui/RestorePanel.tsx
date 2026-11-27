import { useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { restorePlan, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";
import { BUTTON_ICONS, Lead, Notice } from "./icons";

interface Props {
  firmware: LoadedFirmware | null;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function RestorePanel({ firmware, canWrite, blocked, onRun, onHow }: Props) {
  const [ack, setAck] = useState(false);
  const plan = useMemo(() => (firmware ? restorePlan(firmware.stock) : null), [firmware]);

  return (
    <div className="stack">
      <p className="muted">Puts the stock boot script back. The mod's files are removed at the next power-on.</p>
      {plan ? (
        <>
          <PlanList steps={plan} onHow={onHow} />
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I understand this removes the mod, and I do this at my own risk.</span>
          </label>
          <div>
            <button className="primary" disabled={!canWrite || !ack} onClick={() => onRun("Restore", plan, "Power-cycle the VRX once to finish.")}>
              <Lead icon={BUTTON_ICONS.restore} />
              Restore VRX
            </button>
            {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
          </div>
        </>
      ) : (
        <Notice kind="info">Load the firmware image first.</Notice>
      )}
    </div>
  );
}
