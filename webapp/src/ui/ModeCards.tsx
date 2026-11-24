import { USB_MODES, type UsbMode } from "../core/recipes";

type Value<K extends boolean> = K extends true ? UsbMode | "" : UsbMode;

interface Props<K extends boolean> {
  /** radio group name, unique per instance */
  name: string;
  value: Value<K>;
  onChange: (v: Value<K>) => void;
  /** adds a first "Keep current" card with the value "" */
  withKeep?: K;
}

const KEEP = { mode: "" as const, title: "Keep current", detail: "Leaves the current USB mode as it is (default: Webcam + network video)." };

export function ModeCards<K extends boolean = false>({ name, value, onChange, withKeep }: Props<K>) {
  const options = withKeep ? [KEEP, ...USB_MODES] : USB_MODES;
  return (
    <div className="modes" role="radiogroup">
      {options.map((m) => (
        <label key={m.mode || "keep"} className={`mode ${m.mode === "" ? "wide" : ""} ${value === m.mode ? "selected" : ""}`}>
          <input type="radio" name={name} value={m.mode} checked={value === m.mode} onChange={() => onChange(m.mode as Value<K>)} />
          <span className="mode-title">{m.title}</span>
          <span className="mode-detail">{m.detail}</span>
        </label>
      ))}
    </div>
  );
}
