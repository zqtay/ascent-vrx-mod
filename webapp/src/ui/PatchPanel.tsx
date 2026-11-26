import { useMemo, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { DEFAULT_FAN_CURVE, patchPlan, RUNTIME_FILES, type FanPoint, type UsbMode, type WriteStep } from "../core/recipes";
import { FanCards, FanCurveEditor, type FanChoice } from "./FanCurveEditor";
import { fanSettingOf } from "./FanPanel";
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
  const [fan, setFan] = useState<FanChoice>("");
  const [curve, setCurve] = useState<FanPoint[]>(() => DEFAULT_FAN_CURVE.map((p) => ({ ...p })));
  const [ack, setAck] = useState(false);

  const fanSetting = fanSettingOf(fan, curve);
  const fanInvalid = fan === "on" && !fanSetting;
  const plan = useMemo(
    () => (firmware ? patchPlan(firmware.stock, { usbMode: mode || null, fan: fanSetting }) : null),
    // fanSetting is new at every render; its inputs are fan and curve
    [firmware, mode, fan, curve],
  );

  return (
    <div className="stack">
      <p className="muted">Installs the mod: USB webcam, network video (VLC and the Live tab), a terminal and DHCP. Re-patching updates it.</p>

      <div className="options">
        <div className="select">
          <b>USB mode</b>
          <ModeCards name="patch-usbmode" value={mode} onChange={setMode} withKeep />
        </div>
        <div className="select">
          <b>Fan controller</b>
          <FanCards name="patch-fan" value={fan} onChange={setFan} withKeep />
          {fan === "on" && <FanCurveEditor curve={curve} onChange={setCurve} />}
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
            <button className="primary" disabled={!canWrite || !ack || fanInvalid} onClick={() => onRun("Patch", plan, "Power-cycle the VRX to apply.")}>
              Patch VRX
            </button>
            {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
            {fanInvalid && <span className="muted small hint">Fix the fan curve first.</span>}
          </div>
        </>
      ) : (
        <p className="notice">Load the firmware image first.</p>
      )}
    </div>
  );
}
