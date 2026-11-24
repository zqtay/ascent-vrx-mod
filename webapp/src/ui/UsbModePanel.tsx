import { useState } from "react";
import { usbModeStep, type UsbMode, type WriteStep } from "../core/recipes";
import { PlanList } from "./PlanList";
import { ModeCards } from "./ModeCards";

interface Props {
  canWrite: boolean;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
}

export function UsbModePanel({ canWrite, onRun }: Props) {
  const [mode, setMode] = useState<UsbMode>("both");

  return (
    <div className="stack">
      <p className="muted">
        What a patched VRX outputs over USB. Saved as <code>usb_mode.txt</code> on the SD card. No firmware image needed.
      </p>
      <ModeCards name="usbmode" value={mode} onChange={setMode} />
      <PlanList steps={[usbModeStep(mode)]} />
      <div>
        <button
          className="primary"
          disabled={!canWrite}
          onClick={() => onRun(`USB mode: ${mode}`, [usbModeStep(mode)], "Power-cycle the VRX to switch. See “How it works” below to watch the video.")}
        >
          Save USB mode
        </button>
        {!canWrite && <span className="muted small hint">Connect the VRX first.</span>}
      </div>
      <p className="muted small">If USB ever misbehaves, choose RTSP only.</p>
    </div>
  );
}
