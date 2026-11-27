import { useEffect, useRef } from "react";
import { CircleX, Ico, TriangleAlert } from "./icons";

export interface LogLine { t: Date; text: string; level: "info" | "warn" | "error" }

export function LogView({ lines, onClear }: { lines: LogLine[]; onClear: () => void }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // keep the newest line in view (scroll only the log box, not the page)
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  return (
    <section className="card log">
      <div className="card-head">
        <h2>Log</h2>
        <span className="muted small">{lines.length}</span>
        {lines.length > 0 && (
          <button className="ghost small" onClick={onClear}>
            Clear
          </button>
        )}
      </div>
      <div className="log-body" ref={body}>
        {lines.length === 0 && <div className="muted small">Nothing yet.</div>}
        {lines.map((l, i) => (
          <div key={i} className={`log-line ${l.level}`}>
            <span className="log-time">{l.t.toLocaleTimeString()}</span>{" "}
            {l.level !== "info" && <Ico icon={l.level === "error" ? CircleX : TriangleAlert} size={14} />}
            {l.text}
          </div>
        ))}
      </div>
    </section>
  );
}
