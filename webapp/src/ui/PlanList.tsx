import type { BootActions, FileChange, WriteStep } from "../core/recipes";
import { BUTTON_ICONS, Lead } from "./icons";

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
const sizeOf = (f: FileChange) => ("data" in f ? (f as WriteStep).data.length : f.size);

const GROUPS: { kind: FileChange["kind"]; title: string; short: string }[] = [
  { kind: "modified", title: "Modified (existing files replaced)", short: "modified" },
  { kind: "added", title: "New files", short: "new" },
  { kind: "temp", title: "Temporary (gone after the next power-on)", short: "temporary" },
  { kind: "runtime", title: "Created by the mod while it runs", short: "created later" },
];

/** Files grouped by kind of change, with what each one is. */
export function FileGroups({ files }: { files: FileChange[] }) {
  return (
    <>
      {GROUPS.map(({ kind, title }) => {
        const items = files.filter((f) => f.kind === kind);
        if (!items.length) return null;
        return (
          <section key={kind} className="file-group">
            <h4>{title}</h4>
            <ul className="files">
              {items.map((f) => {
                const size = sizeOf(f);
                return (
                  <li key={f.path}>
                    <code className="file-path">{f.installAs ?? f.path}</code>
                    <span className="file-size">{size !== undefined ? kb(size) : ""}</span>
                    <span className="file-note">
                      {f.label}
                      {f.installAs && (
                        <>
                          {" "}
                          · uploaded as <code>{f.path.split("/").pop()}</code>
                        </>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </>
  );
}

/** What the boot hook does after the upload. */
export function BootList({ boot }: { boot: BootActions }) {
  return (
    <>
      {boot.nextBoot.length > 0 && (
        <section className="file-group">
          <h4>At the next power-on</h4>
          <ul className="actions">
            {boot.nextBoot.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </section>
      )}
      <section className="file-group">
        <h4>At every power-on</h4>
        <ul className="actions">
          {boot.everyBoot.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** Collapsed summary of what an action writes, shown next to its button. */
export function PlanList({ steps, later = [], onHow }: { steps: WriteStep[]; later?: FileChange[]; onHow: () => void }) {
  const total = steps.reduce((n, s) => n + s.data.length, 0);
  const all: FileChange[] = [...steps, ...later];
  const counts = GROUPS.map((g) => [all.filter((s) => s.kind === g.kind).length, g.short] as const)
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${n} ${label}`)
    .join(", ");
  return (
    <details className="plan">
      <summary>
        What changes on the VRX{" "}
        <span className="muted">
          · {counts} · {kb(total)}
        </span>
      </summary>
      <div className="plan-body">
        <FileGroups files={all} />
        <p className="small">
          <button className="link" onClick={onHow}>
            <Lead icon={BUTTON_ICONS.help} />
            What happens at power-on, and what stays untouched → How it works
          </button>
        </p>
      </div>
    </details>
  );
}
