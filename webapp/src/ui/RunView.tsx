import type { WriteStep } from "../core/recipes";
import { CircleCheck, CircleX, Ico, Notice, StepIcon } from "./icons";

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
        <p className="muted small">Uploads to the VRX show their progress here.</p>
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
              <StepIcon state={state} />
              <code>{s.path.split("/").pop()}</code>
            </li>
          );
        })}
      </ol>
      {run.phase === "writing" && <p className="muted">Writing… {pct}%. Keep the VRX plugged in.</p>}
      {run.phase === "settling" && (
        <Notice kind="timer">
          Saved. Wait <b>{run.settleLeft} s</b> before <span className="nowrap">power-cycling</span>.
        </Notice>
      )}
      {run.phase === "done" && (
        <p className="good with-icon">
          <Ico icon={CircleCheck} />
          <span>Done. {run.note}</span>
        </p>
      )}
      {run.phase === "failed" && (
        <p className="bad with-icon">
          <Ico icon={CircleX} />
          <span>
            {run.error}
            <br />
            Nothing was flashed. Reconnect and run it again.
          </span>
        </p>
      )}
    </section>
  );
}
