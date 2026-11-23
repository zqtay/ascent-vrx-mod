import { useState } from "react";
import { SD_USB_MODE, USB_MODES, usbModeFile, type UsbMode, type WriteStep } from "../core/recipes";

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
      <div className="modes" role="radiogroup">
        {USB_MODES.map((m) => (
          <label key={m.mode} className={`mode ${mode === m.mode ? "selected" : ""}`}>
            <input type="radio" name="usbmode" value={m.mode} checked={mode === m.mode} onChange={() => setMode(m.mode)} />
            <span className="mode-title">{m.title}</span>
            <span className="mode-detail">{m.detail}</span>
          </label>
        ))}
      </div>
      <div>
        <button
          className="primary"
          disabled={!canWrite}
          onClick={() => onRun(`USB mode: ${mode}`, [{ label: `USB mode: ${mode}`, path: SD_USB_MODE, data: usbModeFile(mode) }], "Power-cycle the VRX to switch. See “How it works” below to watch the video.")}
        >
          Save USB mode
        </button>
        {!canWrite && <span className="muted small hint">Connect the VRX first.</span>}
      </div>
      <p className="muted small">If USB ever misbehaves, choose RTSP only.</p>
    </div>
  );
}
