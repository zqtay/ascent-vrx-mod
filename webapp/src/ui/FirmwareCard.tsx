import { useRef, useState } from "react";
import type { LoadedFirmware } from "../core/stock";
import { SUPPORTED_VERSION } from "../core/recipes";

interface Props {
  firmware: LoadedFirmware | null;
  error: string | null;
  loading: boolean;
  busy: boolean;
  onPick: (f: File) => void;
  /** The current tab doesn't use the image (USB mode). */
  notNeeded?: boolean;
}

export function FirmwareCard({ firmware, error, loading, busy, onPick, notNeeded }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);

  return (
    <section className={`card ${notNeeded && !firmware ? "dimmed" : ""}`}>
      <div className="card-head">
        <span className={`step ${firmware ? "ok" : ""}`}>2</span>
        <h2>Firmware image</h2>
        {notNeeded && <span className="badge">Not needed for USB mode</span>}
      </div>
      <p className="muted">
        Your official <code>Ascent_G_Gnd_{SUPPORTED_VERSION.replace(/\./g, "_")}.img</code> from Caddx, for Patch and Restore. It never leaves this computer.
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
          {loading ? "Reading…" : firmware ? "Choose another…" : "Choose .img file…"}
        </button>
        <span className="muted small">or drop it here</span>
      </div>
      {firmware && (
        <p className="good small">
          ✓ {firmware.fileName} verified
        </p>
      )}
      {error && <p className="bad small">{error}</p>}
    </section>
  );
}
