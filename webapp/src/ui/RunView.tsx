import type { WriteStep } from "../core/recipes";

export interface RunState {
  title: string;
  steps: WriteStep[];
  current: number;
  bytes: number;
  total: number;
  phase: "writing" | "settling" | "done" | "failed";
  settleLeft?: number;
  error?: string;
  note: string;
}

export function RunView({ run, onClose }: { run: RunState | null; onClose: () => void }) {
  if (!run)
    return (
      <section className="card run idle" aria-live="polite">
        <div className="card-head">
          <h2>Progress</h2>
        </div>
        <p className="muted small">No upload yet. Progress appears here when you run Patch, Restore or USB mode.</p>
      </section>
    );
  const pct = run.total ? Math.round((run.bytes / run.total) * 100) : 0;
  return (
    <section className={`card run ${run.phase}`} aria-live="polite">
      <div className="card-head">
        <h2>{run.title}</h2>
        {(run.phase === "done" || run.phase === "failed") && (
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        )}
      </div>
      <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <ol className="run-steps">
        {run.steps.map((s, i) => {
          const state = i < run.current ? "done" : i === run.current && run.phase === "writing" ? "active" : i === run.current && run.phase === "failed" ? "failed" : "";
          return (
            <li key={s.path} className={state}>
              <span className="dot" />
              <code>{s.path.split("/").pop()}</code>
            </li>
          );
        })}
      </ol>
      {run.phase === "writing" && <p className="muted">Writing… {pct}%. Keep the VRX plugged in.</p>}
      {run.phase === "settling" && (
        <p className="notice">
          Saved. Wait <b>{run.settleLeft} s</b> before power-cycling.
        </p>
      )}
      {run.phase === "done" && <p className="good">✓ Done. {run.note}</p>}
      {run.phase === "failed" && (
        <p className="bad">
          {run.error}
          <br />
          Nothing was flashed. Reconnect and run it again.
        </p>
      )}
    </section>
  );
}
