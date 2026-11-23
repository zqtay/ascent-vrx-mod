import { useEffect, useRef } from "react";

export interface LogLine { t: Date; text: string; level: "info" | "warn" | "error" }

export function LogView({ lines, onClear }: { lines: LogLine[]; onClear: () => void }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // braces matter: newer Chromium returns a Promise from scrollIntoView, which React would treat as a cleanup function
    void end.current?.scrollIntoView({ block: "nearest" });
  }, [lines.length]);
  return (
    <details className="log" open={lines.some((l) => l.level === "error")}>
      <summary>
        Log <span className="muted small">({lines.length})</span>
      </summary>
      <div className="log-body">
        {lines.length === 0 && <div className="muted small">Nothing yet.</div>}
        {lines.map((l, i) => (
          <div key={i} className={`log-line ${l.level}`}>
            <span className="log-time">{l.t.toLocaleTimeString()}</span> {l.text}
          </div>
        ))}
        <div ref={end} />
      </div>
      {lines.length > 0 && (
        <button className="ghost small" onClick={onClear}>
          Clear log
        </button>
      )}
    </details>
  );
}
