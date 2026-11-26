import { USB_MODES, type UsbMode } from "../core/recipes";

interface Props {
  /** radio group name, unique per instance */
  name: string;
  value: UsbMode;
  onChange: (v: UsbMode) => void;
  /** the modes to offer (default: all), e.g. usbModesFor(the installed parts) */
  modes?: { mode: UsbMode; title: string; detail: string }[];
}

export function ModeCards({ name, value, onChange, modes = USB_MODES }: Props) {
  return (
    <div className="modes" role="radiogroup">
      {modes.map((m) => (
        <label key={m.mode} className={`mode ${value === m.mode ? "selected" : ""}`}>
          <input type="radio" name={name} value={m.mode} checked={value === m.mode} onChange={() => onChange(m.mode)} />
          <span className="mode-title">{m.title}</span>
          <span className="mode-detail">{m.detail}</span>
        </label>
      ))}
    </div>
  );
}
