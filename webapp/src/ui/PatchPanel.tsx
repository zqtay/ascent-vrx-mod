import { useEffect, useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { patchPlan, RUNTIME_FILES, type WriteStep } from "../core/recipes";
import { ALL_COMPONENTS, installedComponents, installedFiles, withRequirements, type ComponentId } from "../core/components";
import { PlanList } from "./PlanList";
import { ComponentList } from "./ComponentList";
import { BUTTON_ICONS, Lead, Notice } from "./icons";

interface Props {
  firmware: LoadedFirmware | null;
  /** status read from the VRX's statusd, if any: what's installed */
  status?: Record<string, string>;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function PatchPanel({ firmware, status, canWrite, blocked, onRun, onHow }: Props) {
  const installed = installedFiles(status);
  const [parts, setParts] = useState<Set<ComponentId>>(() => withRequirements(ALL_COMPONENTS));
  const [partsEdited, setPartsEdited] = useState(false);
  const [ack, setAck] = useState(false);

  // a re-patch starts from the parts on the VRX (all of them on a VRX without the mod, or with an older version)
  const installedKey = status?.installed;
  useEffect(() => {
    if (partsEdited || !installed) return;
    setParts(installed.size ? withRequirements(installedComponents(installed)) : withRequirements(ALL_COMPONENTS));
  }, [installedKey]);

  const plan = useMemo(() => (firmware ? patchPlan(firmware.stock, { components: [...parts] }) : null), [firmware, parts]);

  return (
    <div className="stack">
      <p className="muted">
        Installs the parts of the mod you select, and only those run. Re-patching updates them and removes the ones you deselect. The fan
        controller is set in its own tab, after patching.
      </p>

      <div className="select">
        <b>Parts</b>
        <ComponentList
          value={parts}
          installed={installed}
          onChange={(v) => {
            setParts(v);
            setPartsEdited(true);
          }}
        />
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
              <Lead icon={BUTTON_ICONS.patch} />
              Patch VRX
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
