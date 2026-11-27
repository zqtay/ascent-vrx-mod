import {
  COMPONENTS, componentState, dependents, toggleComponent, type ComponentId, type ComponentState, type InstalledFile,
} from "../core/components";
import { Ico, PART_ICONS } from "./icons";

interface Props {
  value: Set<ComponentId>;
  onChange: (v: Set<ComponentId>) => void;
  /** what the VRX reported as installed; null if unknown (not read, or an older version) */
  installed: Map<string, InstalledFile> | null;
}

/** What Patch does with a part, given what's on the VRX. */
function change(state: ComponentState | null, ticked: boolean): { text: string; cls: string } | null {
  if (state === null) return null;
  if (!ticked) return state === "missing" ? null : { text: "removed at the next power-on", cls: "bad" };
  if (state === "current") return { text: "installed, up to date", cls: "good" };
  if (state === "missing") return { text: "new", cls: "" };
  return { text: state === "partial" ? "incomplete: installed again" : "installed: updated", cls: "" };
}

const title = (id: ComponentId) => COMPONENTS.find((x) => x.id === id)!.title;

/** The mod's parts as selectable cards: selecting one also selects what it needs, and a part that a selected one
 * needs stays selected (locked) until those are deselected. */
export function ComponentList({ value, onChange, installed }: Props) {
  return (
    <div className="modes" role="group" aria-label="Parts to install">
      {COMPONENTS.map((c) => {
        const on = value.has(c.id);
        const st = change(installed ? componentState(c.id, installed) : null, on);
        const usedBy = on ? dependents(value, c.id) : [];
        const locked = !!c.always || usedBy.length > 0;
        const note = c.always
          ? "Always installed."
          : usedBy.length
            ? `Needed by ${usedBy.map((u) => u.title).join(", ")}.`
            : c.requires.length
              ? `Needs ${c.requires.map(title).join(", ")}.`
              : "";
        return (
          <label key={c.id} className={`mode part ${on ? "selected" : ""} ${locked ? "locked" : ""}`}>
            <input type="checkbox" checked={on} disabled={locked} onChange={(e) => onChange(toggleComponent(value, c.id, e.target.checked))} />
            <span className="mode-title">
              <span className="part-tick" aria-hidden="true">{on ? "✓" : ""}</span>
              <Ico icon={PART_ICONS[c.id]} />
              {c.title}
            </span>
            <span className="mode-detail">{c.detail}</span>
            {(note || st) && (
              <span className="mode-detail">
                {note}
                {st && (
                  <>
                    {note && " "}
                    <span className={st.cls}>{st.text[0].toUpperCase() + st.text.slice(1)}.</span>
                  </>
                )}
              </span>
            )}
          </label>
        );
      })}
    </div>
  );
}
