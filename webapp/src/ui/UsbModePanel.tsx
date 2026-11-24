import { useState } from "react";
import { usbModeStep, type UsbMode, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";
import { ModeCards } from "./ModeCards";

interface Props {
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function UsbModePanel({ canWrite, blocked, onRun, onHow }: Props) {
  const [mode, setMode] = useState<UsbMode>("both");

  return (
    <div className="stack">
      <p className="muted">
        What a patched VRX outputs over USB. Saved as <code>usb_mode.txt</code> on the SD card. No firmware image needed.
      </p>
      <ModeCards name="usbmode" value={mode} onChange={setMode} />
      <PlanList steps={[usbModeStep(mode)]} onHow={onHow} />
      <div>
        <button
          className="primary"
          disabled={!canWrite}
          onClick={() => onRun(`USB mode: ${mode}`, [usbModeStep(mode)], "Power-cycle the VRX to switch. See “How it works” (top right) to watch the video.")}
        >
          Save USB mode
        </button>
        {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
      </div>
      <p className="muted small">If USB ever misbehaves, choose RTSP only.</p>
    </div>
  );
}
