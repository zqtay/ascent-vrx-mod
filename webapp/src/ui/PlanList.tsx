import type { BootActions, WriteStep } from "../core/recipes";

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

const GROUPS: { kind: WriteStep["kind"]; title: string }[] = [
  { kind: "modified", title: "Modified (existing files replaced)" },
  { kind: "added", title: "New files" },
  { kind: "sd", title: "SD card" },
  { kind: "temp", title: "Temporary (gone after the next power-on)" },
];

/** Full disclosure of what an action changes on the VRX. */
export function PlanList({ steps, boot }: { steps: WriteStep[]; boot?: BootActions }) {
  const total = steps.reduce((n, s) => n + s.data.length, 0);
  return (
    <details className="plan" open>
      <summary>
        What changes on the VRX <span className="muted">· {steps.length} uploads, {kb(total)}</span>
      </summary>
      <div className="plan-body">
        {GROUPS.map(({ kind, title }) => {
          const items = steps.filter((s) => s.kind === kind);
          if (!items.length) return null;
          return (
            <section key={kind}>
              <h4>{title}</h4>
              <ul className="files">
                {items.map((s) => (
                  <li key={s.path}>
                    <code className="file-path">{s.installAs ?? s.path}</code>
                    <span className="file-size">{kb(s.data.length)}</span>
                    <span className="file-note">
                      {s.label}
                      {s.installAs && (
                        <>
                          {" "}
                          · uploaded as <code>{s.path.split("/").pop()}</code>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {boot && (
          <>
            <section>
              <h4>At the next power-on</h4>
              <ul className="actions">
                {boot.nextBoot.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </section>
            <section>
              <h4>At every power-on</h4>
              <ul className="actions">
                {boot.everyBoot.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </section>
          </>
        )}
        <p className="muted small">
          Nothing else changes. The bootloader, kernel, system partition, <code>/factory</code> and every Caddx program stay stock, and no firmware is
          flashed.
        </p>
      </div>
    </details>
  );
}
