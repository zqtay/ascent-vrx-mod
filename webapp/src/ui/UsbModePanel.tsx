import { useEffect, useState } from "react";
import { USB_MODES, usbModesFor, usbModeStep, usbModeTitle, type UsbMode, type WriteStep } from "../core/recipes";
import { installedComponents, installedFiles } from "../core/components";
import { PlanList } from "./PlanList";
import { ModeCards } from "./ModeCards";

interface Props {
  /** status read from the VRX's statusd, if any */
  current?: Record<string, string>;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

export function UsbModePanel({ current, canWrite, blocked, onRun, onHow }: Props) {
  const files = installedFiles(current);
  // what the installed parts support; all modes while unknown (not read yet, or an older version)
  const modes = files ? usbModesFor(installedComponents(files)) : USB_MODES;
  const [mode, setMode] = useState<UsbMode>(modes[0]?.mode ?? "off");
  useEffect(() => {
    if (modes.length && !modes.some((m) => m.mode === mode)) setMode(modes[0].mode);
  }, [modes.map((m) => m.mode).join()]);
  const title = usbModeTitle;

  if (!modes.length)
    return (
      <div className="stack">
        <p className="muted">What a patched VRX outputs over USB.</p>
        <p className="notice">
          This VRX has no video parts installed, so USB works as stock and there's no USB mode to choose. To add them, Patch with <b>Video capture</b>{" "}
          and the webcam, RTSP or Live tab ticked.
        </p>
      </div>
    );

  return (
    <div className="stack">
      <p className="muted">What a patched VRX outputs over USB.</p>
      {current?.usb_mode && (
        <p className="small">
          On the VRX now: <b>{title(current.usb_mode)}</b>
          {current.usb_mode_run && current.usb_mode_run !== current.usb_mode && (
            <span className="bad"> (running as {title(current.usb_mode_run)}: see Status)</span>
          )}
        </p>
      )}
      <ModeCards name="usbmode" value={mode} onChange={setMode} modes={modes} />
      <PlanList steps={[usbModeStep(mode)]} onHow={onHow} />
      <div>
        <button
          className="primary"
          disabled={!canWrite}
          onClick={() => onRun(`USB mode: ${mode}`, [usbModeStep(mode)], "Power-cycle the VRX to switch.")}
        >
          Save USB mode
        </button>
        {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
      </div>
      <p className="muted small">
        If the serial port or USB network keeps disappearing, choose <b>Off</b>.
      </p>
    </div>
  );
}
