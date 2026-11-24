import { useState } from "react";
import { usbModeStep, usbModeTitle, type UsbMode, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";
import { ModeCards } from "./ModeCards";

interface Props {
  /** status read from the VRX's agent, if any */
  current?: Record<string, string>;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function UsbModePanel({ current, canWrite, blocked, onRun, onHow }: Props) {
  const [mode, setMode] = useState<UsbMode>("both");
  const title = usbModeTitle;

  return (
    <div className="stack">
      <p className="muted">
        What a patched VRX outputs over USB. Saved in the VRX's internal flash; no SD card or firmware image needed.
      </p>
      {current?.usb_mode && (
        <p className="small">
          On the VRX now: <b>{title(current.usb_mode)}</b>
          {current.usb_mode_run && current.usb_mode_run !== current.usb_mode && (
            <span className="bad"> (running as {title(current.usb_mode_run)}: webcam disabled after a crash, see Status)</span>
          )}
        </p>
      )}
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
      <p className="muted small">If the serial port or USB network keeps disappearing, choose <b>Off</b>: USB then works exactly as stock. A webcam crash is handled automatically (see Status).</p>
    </div>
  );
}
