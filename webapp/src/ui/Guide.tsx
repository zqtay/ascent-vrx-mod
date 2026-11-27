// The "How it works" page. Its text comes from the user guide in docs/guide/*.md (guide.gen.ts,
// generated at build time by scripts/gen-guide.mjs), so the Markdown on GitHub and this page are
// the same text. Only what the app knows from its own data is added here: the file list and the
// boot actions of each action, at the guide's <!-- app: action ... --> markers.
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import {
  patchBootActions, patchOverview, RESTORE_BOOT_ACTIONS, restoreOverview, STATUS_BOOT_ACTIONS, statusOverview, FAN_BOOT_ACTIONS, fanOverview,
  type BootActions, type FileChange,
} from "../core/recipes";
import { BootList, FileGroups } from "./PlanList";
import { GUIDE_PAGES } from "./guide.gen";
import { GUIDE_ICONS, GUIDE_TAG_ICONS, Ico, ZoomIn } from "./icons";
import type { GuideBlock, GuideSection } from "./guideTypes";

/** the guide's pages: docs/guide/<id>.md */
export type GuideTab = "connection" | "patch";

export { GUIDE_ANCHORS } from "./guideTypes";

/** <!-- app: action <id> -->: what each action writes, and what the boot hook does with it. */
const ACTIONS: Record<string, () => { files: FileChange[]; boot: BootActions }> = {
  patch: () => ({ files: patchOverview(), boot: patchBootActions() }),
  restore: () => ({ files: restoreOverview(), boot: RESTORE_BOOT_ACTIONS }),
  fan: () => ({ files: fanOverview(), boot: FAN_BOOT_ACTIONS }),
  status: () => ({ files: statusOverview(), boot: STATUS_BOOT_ACTIONS }),
};

type Shot = Extract<GuideBlock, { kind: "image" }>;

/** The icon for a section's tag: its first word, "PC" or "Phone". */
const tagIcon = (tagHtml: string) => GUIDE_TAG_ICONS[tagHtml.split(" ")[0] as keyof typeof GUIDE_TAG_ICONS];

const Html = ({ html, as: Tag = "span", className }: { html: string; as?: "span" | "p" | "li" | "figcaption"; className?: string }) => (
  <Tag className={className} dangerouslySetInnerHTML={{ __html: html }} />
);

function Block({ b, onZoom }: { b: GuideBlock; onZoom: (s: Shot) => void }): ReactNode {
  switch (b.kind) {
    case "p":
      return <Html as="p" html={b.html} />;
    case "note":
      return <Html as="p" className="muted small" html={b.html} />;
    case "steps":
      return (
        <>
          <h4 className="steps-head">Steps</h4>
          <ol className="steps">
            {b.items.map((it, i) => (
              <Html key={i} as="li" html={it} />
            ))}
          </ol>
        </>
      );
    case "list":
      return (
        <ul>
          {b.items.map((it, i) => (
            <Html key={i} as="li" html={it} />
          ))}
        </ul>
      );
    case "image":
      return (
        <figure className="shot">
          <button className="shot-btn" onClick={() => onZoom(b)} aria-label={`Enlarge: ${b.alt}`}>
            <img src={b.src} alt={b.alt} />
            <span className="zoom-hint" aria-hidden="true">
              <Ico icon={ZoomIn} size={18} />
            </span>
          </button>
          <Html as="figcaption" className="muted small" html={b.caption} />
        </figure>
      );
    case "app": {
      const a = b.name === "action" ? ACTIONS[b.arg]?.() : undefined;
      return a ? (
        <>
          <FileGroups files={a.files} />
          <BootList boot={a.boot} />
        </>
      ) : null;
    }
  }
}

function Section({ s, onZoom }: { s: GuideSection; onZoom: (s: Shot) => void }) {
  return (
    <section id={`guide-${s.id}`} className="part">
      <div className="part-head">
        <h3>{s.title}</h3>
        {s.tag && (
          <span className="muted small part-tag">
            {tagIcon(s.tag) && <Ico icon={tagIcon(s.tag)!} />}
            <Html html={s.tag} />
          </span>
        )}
      </div>
      {s.blocks.map((b, i) => (
        <Block key={i} b={b} onZoom={onZoom} />
      ))}
    </section>
  );
}

export function Guide({ tab, onTab, onBack, focus }: { tab: GuideTab; onTab: (t: GuideTab) => void; onBack: () => void; focus?: string | null }) {
  const [zoom, setZoom] = useState<Shot | null>(null);
  /** a section to scroll to: from a link inside the guide, else the one the app opened the guide at */
  const [anchor, setAnchor] = useState<string | null>(null);
  const target = anchor ?? focus ?? null;
  useEffect(() => {
    if (target) document.getElementById(`guide-${target}`)?.scrollIntoView({ block: "start" });
  }, [tab, target]);
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setZoom(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom]);

  // links inside the guide's text ("connection#usb-network-..."): switch tab and scroll there
  const onLink = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a[data-guide-link]");
    if (!a) return;
    e.preventDefault();
    const [page, id] = (a.getAttribute("data-guide-link") ?? "").split("#");
    if (page && page !== tab) onTab(page as GuideTab);
    setAnchor(id || null);
    if (id) document.getElementById(`guide-${id}`)?.scrollIntoView({ block: "start" });
  };

  const page = GUIDE_PAGES.find((p) => p.id === tab) ?? GUIDE_PAGES[0];
  return (
    <section className="guide-page" aria-labelledby="guide-title">
      <h2 id="guide-title" className="guide-title">How it works</h2>
      <nav className="tabs" role="tablist">
        {GUIDE_PAGES.map((p) => (
          <button
            key={p.id}
            role="tab"
            aria-selected={tab === p.id}
            className={tab === p.id ? "tab active" : "tab"}
            onClick={() => {
              setAnchor(null);
              onTab(p.id as GuideTab);
            }}
          >
            {GUIDE_ICONS[p.id] && <Ico icon={GUIDE_ICONS[p.id]} />}
            {p.title}
          </button>
        ))}
      </nav>

      <Html as="p" className="muted" html={page.intro} />
      <div className="guide-body" onClick={onLink}>
        {page.sections.map((s) => (
          <Section key={s.id} s={s} onZoom={setZoom} />
        ))}
      </div>

      <div>
        <button onClick={onBack}>← Back to the app</button>
      </div>
      {zoom && (
        <div className="zoom" role="dialog" aria-modal="true" aria-label={zoom.alt} onClick={() => setZoom(null)}>
          <img src={zoom.src} alt={zoom.alt} />
          <p className="small">
            <Html html={zoom.caption} /> · click or press Esc to close
          </p>
        </div>
      )}
    </section>
  );
}
