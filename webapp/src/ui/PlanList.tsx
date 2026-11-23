import type { WriteStep } from "../core/recipes";

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

export function PlanList({ steps }: { steps: WriteStep[] }) {
  const total = steps.reduce((n, s) => n + s.data.length, 0);
  return (
    <details className="plan">
      <summary>
        {steps.length} files to write <span className="muted">· {kb(total)}</span>
      </summary>
      <ol>
        {steps.map((s) => (
          <li key={s.path}>
            <span className="plan-label">{s.label}</span>
            <code className="plan-path">{s.path}</code>
            <span className="plan-size">{kb(s.data.length)}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}
