import { useRef, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { SUPPORTED_VERSION } from "../core/recipes";
import { BUTTON_ICONS, CircleCheck, Ico, Lead } from "./icons";

interface Props {
  firmware: LoadedFirmware | null;
  error: string | null;
  loading: boolean;
  busy: boolean;
  onPick: (f: File) => void;
}

export function FirmwareCard({ firmware, error, loading, busy, onPick }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);

  return (
    <section className="card">
      <div className="card-head">
        <span className={`step ${firmware ? "ok" : ""}`}>2</span>
        <h2>Firmware image</h2>
      </div>
      <p className="muted">
        Official <code>Ascent_G_Gnd_{SUPPORTED_VERSION.replace(/\./g, "_")}.img</code> from Caddx, for Patch and Restore.
      </p>
      <div
        className={`drop ${drag ? "drag" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const f = e.dataTransfer.files[0];
          if (f && !busy) onPick(f);
        }}
      >
        <input
          ref={input}
          type="file"
          accept=".img"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onPick(f);
            e.target.value = "";
          }}
        />
        <button onClick={() => input.current?.click()} disabled={busy || loading}>
          <Lead icon={BUTTON_ICONS.chooseFile} />
          {loading ? "Reading…" : firmware ? "Choose another…" : "Choose .img file…"}
        </button>
        <span className="muted small">or drop it here</span>
      </div>
      {firmware && (
        <p className="good small with-icon">
          <Ico icon={CircleCheck} />
          <span>{firmware.fileName} verified</span>
        </p>
      )}
      {error && <p className="bad small">{error}</p>}
    </section>
  );
}
